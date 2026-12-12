#!/usr/bin/env python3
"""
Local OpenAI-compatible speech server for Commonplace powered by Qwen3-TTS.

Designed for a desktop NVIDIA GPU (e.g. RTX 4060 Ti 16 GB) so Commonplace can
synthesize scientific papers and AI summaries asynchronously at $0 and sync the
finished Opus pieces to your phone over LAN. Automatically releases GPU VRAM
after `--idle-unload` seconds of inactivity (default: 180s) and reloads on the
next request.

One-time setup (isolated venv via uv, keeps system Python and this repo clean):

    uv venv --python 3.12 ~/.local/share/qwen3-tts-venv
    uv pip install --python ~/.local/share/qwen3-tts-venv/bin/python torch torchaudio --index-url https://download.pytorch.org/whl/cu124
    uv pip install --python ~/.local/share/qwen3-tts-venv/bin/python qwen-tts fastapi uvicorn soundfile numpy

Run with VoiceDesign (default — sculpt any narrator via Commonplace's Style instruction):

    ~/.local/share/qwen3-tts-venv/bin/python scripts/qwen3-tts-server.py

Or lock a favorite 5-30s WAV clip into Qwen3-TTS-Base for 100% consistent narration:

    ~/.local/share/qwen3-tts-venv/bin/python scripts/qwen3-tts-server.py \\
      --model Qwen/Qwen3-TTS-12Hz-1.7B-Base \\
      --ref-audio /path/to/voice.wav --ref-text /path/to/voice.txt

Then in Commonplace → Settings → AI and models → Local speech server (this computer):
click "Use Qwen3-TTS defaults" and "Test voice".
"""

from __future__ import annotations

import argparse
import asyncio
from contextlib import asynccontextmanager
import gc
import io
import logging
from pathlib import Path
import struct
import time
from typing import Any

import numpy as np
import torch
import uvicorn
from fastapi import FastAPI, HTTPException, Response
from pydantic import BaseModel, Field

logging.basicConfig(level=logging.INFO, format="%(asctime)s [qwen3-tts] %(levelname)s %(message)s")
log = logging.getLogger("qwen3-tts")

DEFAULT_MODEL = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
DEFAULT_VOICE = "narrator"
DEFAULT_LANGUAGE = "English"
DEFAULT_INSTRUCT = (
    "A warm, natural American male narrator in his mid-30s, speaking like an engaging, thoughtful "
    "science podcast host. Gently upbeat, clear, and conversational at a steady brisk pace, relaxed and never theatrical."
)


class SpeechRequest(BaseModel):
    model: str | None = None
    input: str = Field(..., min_length=1)
    voice: str | None = None
    instructions: str | None = None
    instruct: str | None = None
    language: str | None = None
    response_format: str = "wav"


def float_to_pcm16(wav: np.ndarray) -> bytes:
    arr = np.asarray(wav, dtype=np.float32)
    if arr.ndim > 1:
        arr = arr.mean(axis=-1)
    clipped = np.clip(arr, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype("<i2")
    return pcm.tobytes()


def pcm16_to_wav(pcm_bytes: bytes, sample_rate: int) -> bytes:
    data_size = len(pcm_bytes)
    buf = io.BytesIO()
    buf.write(b"RIFF")
    buf.write(struct.pack("<I", 36 + data_size))
    buf.write(b"WAVE")
    buf.write(b"fmt ")
    buf.write(struct.pack("<IHHIIHH", 16, 1, 1, sample_rate, sample_rate * 2, 2, 16))
    buf.write(b"data")
    buf.write(struct.pack("<I", data_size))
    buf.write(pcm_bytes)
    return buf.getvalue()


def pick_attn_implementation() -> str:
    try:
        import flash_attn  # noqa: F401

        return "flash_attention_2"
    except Exception:
        return "sdpa"


def detect_mode(model_id: str, ref_audio: str | None) -> str:
    if ref_audio:
        return "voice_clone"
    low = model_id.lower()
    if "voicedesign" in low:
        return "voice_design"
    if low.endswith("-base") or "/base" in low:
        return "voice_clone"
    return "custom_voice"


def create_app(
    model_id: str,
    device: str,
    dtype_name: str,
    default_voice: str,
    default_language: str,
    default_instruct: str,
    ref_audio: str | None = None,
    ref_text: str | None = None,
    idle_unload_secs: float = 180.0,
    lazy: bool = False,
) -> FastAPI:
    from qwen_tts import Qwen3TTSModel

    mode = detect_mode(model_id, ref_audio)
    if mode == "voice_clone" and not ref_audio:
        raise ValueError("Voice cloning mode requires --ref-audio <path.wav>")

    dtype_map = {
        "bfloat16": torch.bfloat16,
        "float16": torch.float16,
        "float32": torch.float32,
    }
    dtype = dtype_map[dtype_name]
    attn_impl = pick_attn_implementation()

    state: dict[str, Any] = {
        "tts": None,
        "clone_prompt": None,
        "supported_speakers": [default_voice] if mode != "custom_voice" else [],
        "speaker_lookup": {},
        "last_used": 0.0,
    }

    def load_model_sync() -> None:
        if state["tts"] is not None:
            return
        log.info("Loading %s [mode=%s] on %s (%s, attn=%s)...", model_id, mode, device, dtype_name, attn_impl)
        t0 = time.perf_counter()
        tts = Qwen3TTSModel.from_pretrained(
            model_id,
            device_map=device,
            dtype=dtype,
            attn_implementation=attn_impl,
        )
        supported_speakers: list[str]
        clone_prompt: Any = None
        if mode == "custom_voice":
            try:
                supported_speakers = list(tts.get_supported_speakers() or [])
            except Exception:
                supported_speakers = ["Ryan", "Aiden", "Vivian", "Serena", "Dylan", "Eric", "Uncle_Fu", "Ono_Anna", "Sohee"]
        elif mode == "voice_clone" and ref_audio:
            clean_ref_text = (ref_text or "").strip() or None
            log.info("Building voice clone prompt from %s (transcript=%s)...", ref_audio, "yes" if clean_ref_text else "x-vector only")
            clone_prompt = tts.create_voice_clone_prompt(
                ref_audio=ref_audio,
                ref_text=clean_ref_text,
                x_vector_only_mode=clean_ref_text is None,
            )
            supported_speakers = [default_voice]
        else:
            supported_speakers = [default_voice]

        state["tts"] = tts
        state["clone_prompt"] = clone_prompt
        state["supported_speakers"] = supported_speakers
        state["speaker_lookup"] = {s.lower(): s for s in supported_speakers}
        state["last_used"] = time.monotonic()
        log.info("Loaded in %.1f s [mode=%s]. Speakers: %s", time.perf_counter() - t0, mode, ", ".join(supported_speakers))

    def unload_model_sync() -> None:
        if state["tts"] is None:
            return
        log.info("Idle for %.0f s — unloading model to free GPU VRAM.", idle_unload_secs)
        state["tts"] = None
        state["clone_prompt"] = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    if not lazy:
        load_model_sync()

    gpu_lock = asyncio.Lock()

    async def idle_watcher() -> None:
        if idle_unload_secs <= 0:
            return
        interval = max(5.0, min(30.0, idle_unload_secs / 4.0))
        while True:
            await asyncio.sleep(interval)
            if state["tts"] is None:
                continue
            if time.monotonic() - state["last_used"] < idle_unload_secs:
                continue
            async with gpu_lock:
                if state["tts"] is not None and time.monotonic() - state["last_used"] >= idle_unload_secs:
                    await asyncio.to_thread(unload_model_sync)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        watcher = asyncio.create_task(idle_watcher())
        try:
            yield
        finally:
            watcher.cancel()
            try:
                await watcher
            except asyncio.CancelledError:
                pass

    app = FastAPI(title="Commonplace Qwen3-TTS Server", lifespan=lifespan)

    def resolve_speaker(requested: str | None) -> str:
        if mode != "custom_voice":
            return (requested or default_voice).strip() or default_voice
        lookup: dict[str, str] = state["speaker_lookup"]
        if requested:
            exact = lookup.get(requested.strip().lower())
            if exact:
                return exact
            log.info("Voice %r not in Qwen3-TTS speakers; falling back to %s", requested, default_voice)
        return lookup.get(default_voice.lower(), default_voice)

    def synthesize_sync(text: str, requested_voice: str | None, language: str, instruct: str) -> tuple[bytes, int, float, str]:
        load_model_sync()
        tts = state["tts"]
        speaker = resolve_speaker(requested_voice)
        with torch.inference_mode():
            if mode == "voice_design":
                wavs, sr = tts.generate_voice_design(
                    text=text,
                    language=language,
                    instruct=instruct or default_instruct,
                )
            elif mode == "voice_clone":
                wavs, sr = tts.generate_voice_clone(
                    text=text,
                    language=language,
                    voice_clone_prompt=state["clone_prompt"],
                    non_streaming_mode=True,
                )
            else:
                wavs, sr = tts.generate_custom_voice(
                    text=text,
                    language=language,
                    speaker=speaker,
                    instruct=instruct,
                )
        first = wavs[0]
        if hasattr(first, "detach"):
            first = first.detach().cpu().float().numpy()
        pcm = float_to_pcm16(first)
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        state["last_used"] = time.monotonic()
        sr_int = int(sr)
        audio_secs = len(pcm) / (2.0 * sr_int) if sr_int > 0 else 0.0
        return pcm, sr_int, audio_secs, speaker

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {
            "ok": True,
            "model": model_id,
            "mode": mode,
            "loaded": state["tts"] is not None,
            "idle_unload_secs": idle_unload_secs,
            "device": device,
            "attn": attn_impl,
            "default_voice": default_voice,
            "speakers": state["supported_speakers"],
        }

    @app.post("/v1/audio/speech")
    async def speech(req: SpeechRequest) -> Response:
        text = req.input.strip()
        if not text:
            raise HTTPException(status_code=400, detail="input must not be empty")
        language = (req.language or default_language).strip() or default_language
        instruct = req.instructions if req.instructions is not None else req.instruct
        if instruct is None:
            instruct = default_instruct
        instruct = instruct.strip()

        started = time.perf_counter()
        async with gpu_lock:
            try:
                pcm, sr, audio_secs, speaker = await asyncio.to_thread(synthesize_sync, text, req.voice, language, instruct)
            except Exception as exc:
                log.exception("TTS generation failed")
                raise HTTPException(status_code=500, detail=f"Qwen3-TTS error: {exc}") from exc
        elapsed = time.perf_counter() - started
        rtf = audio_secs / elapsed if elapsed > 0 else 0.0
        log.info(
            "Spoke %d chars -> %.1fs audio in %.1fs (%.2fx RT) [speaker=%s]",
            len(text),
            audio_secs,
            elapsed,
            rtf,
            speaker,
        )

        headers = {
            "X-Audio-Seconds": f"{audio_secs:.3f}",
            "X-Generation-Seconds": f"{elapsed:.3f}",
            "X-Speaker": speaker,
        }
        fmt = req.response_format.strip().lower()
        if fmt == "pcm":
            return Response(content=pcm, media_type=f"audio/pcm;rate={sr};channels=1", headers=headers)
        wav_bytes = pcm16_to_wav(pcm, sr)
        return Response(content=wav_bytes, media_type="audio/wav", headers=headers)

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Local OpenAI-compatible Qwen3-TTS server for Commonplace.")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8880, help="Bind port (default: 8880)")
    parser.add_argument("--model", default=DEFAULT_MODEL, help=f"Hugging Face model id (default: {DEFAULT_MODEL})")
    parser.add_argument("--device", default="cuda:0" if torch.cuda.is_available() else "cpu", help="Torch device (default: cuda:0)")
    parser.add_argument("--dtype", choices=["bfloat16", "float16", "float32"], default="bfloat16", help="Model precision (default: bfloat16)")
    parser.add_argument("--default-voice", default=DEFAULT_VOICE, help=f"Fallback speaker (default: {DEFAULT_VOICE})")
    parser.add_argument("--language", default=DEFAULT_LANGUAGE, help=f"Default language (default: {DEFAULT_LANGUAGE})")
    parser.add_argument("--default-instruct", default=DEFAULT_INSTRUCT, help="Default narrator style/voice-design instruction")
    parser.add_argument("--ref-audio", default=None, help="Reference WAV path for Qwen3-TTS-Base voice cloning")
    parser.add_argument("--ref-text", default=None, help="Transcript of --ref-audio (or path to a .txt file)")
    parser.add_argument("--idle-unload", type=float, default=180.0, help="Unload from VRAM after N idle seconds (0 disables; default: 180)")
    parser.add_argument("--lazy", action="store_true", help="Wait for the first request before loading weights onto GPU")
    args = parser.parse_args()

    ref_text = args.ref_text
    if ref_text and ref_text.endswith(".txt"):
        p = Path(ref_text)
        if p.is_file():
            ref_text = p.read_text(encoding="utf-8").strip()

    app = create_app(
        model_id=args.model,
        device=args.device,
        dtype_name=args.dtype,
        default_voice=args.default_voice,
        default_language=args.language,
        default_instruct=args.default_instruct,
        ref_audio=args.ref_audio,
        ref_text=ref_text,
        idle_unload_secs=args.idle_unload,
        lazy=args.lazy,
    )
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
