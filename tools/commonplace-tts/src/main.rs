//! On-device Qwen3-TTS inference worker for Commonplace.
//!
//! Spawned on demand by Commonplace's Rust backend and stopped automatically
//! after idle so GPU VRAM returns to 0 MiB when not generating audio.
//! Protocol: JSON-lines over stdin/stdout (logs go exclusively to stderr).

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use candle_core::{DType, Device};
use qwen_tts::model::loader::{LoaderConfig, ModelLoader};
use qwen_tts::model::options::VoiceDesignOptions;
use serde::{Deserialize, Serialize};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;

const DEFAULT_INSTRUCT: &str = "A warm, natural American male narrator in his mid-30s, speaking like an engaging, thoughtful science podcast host. Gently upbeat, clear, and conversational at a steady brisk pace, relaxed and never theatrical.";

#[derive(Deserialize)]
struct SpeakRequest {
    text: String,
    #[serde(default)]
    instruct: Option<String>,
    #[serde(default)]
    language: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadyMessage {
    ready: bool,
    device: &'static str,
    dtype: &'static str,
    sample_rate: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SpeakResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    rate: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pcm_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn pick_device() -> (Device, DType, &'static str, &'static str) {
    #[cfg(feature = "cuda")]
    {
        match Device::new_cuda(0) {
            Ok(dev) => return (dev, DType::BF16, "cuda", "bf16"),
            Err(err) => eprintln!("[commonplace-tts] CUDA init failed ({err}); falling back to CPU"),
        }
    }
    #[cfg(feature = "metal")]
    {
        match Device::new_metal(0) {
            Ok(dev) => return (dev, DType::BF16, "metal", "bf16"),
            Err(err) => eprintln!("[commonplace-tts] Metal init failed ({err}); falling back to CPU"),
        }
    }
    (Device::Cpu, DType::F32, "cpu", "f32")
}

fn parse_model_dir() -> Result<PathBuf, String> {
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--model-dir" {
            let dir = args.next().ok_or_else(|| "missing value after --model-dir".to_string())?;
            return Ok(PathBuf::from(dir));
        }
    }
    Err("usage: commonplace-tts --model-dir <PATH>".to_string())
}

fn write_json<T: Serialize>(out: &mut io::StdoutLock<'_>, value: &T) -> io::Result<()> {
    let line = serde_json::to_string(value).map_err(io::Error::other)?;
    out.write_all(line.as_bytes())?;
    out.write_all(b"\n")?;
    out.flush()
}

fn run() -> Result<(), String> {
    let model_dir = parse_model_dir()?;
    let (device, dtype, device_name, dtype_name) = pick_device();
    eprintln!(
        "[commonplace-tts] Loading model from {} on {} ({})...",
        model_dir.display(),
        device_name,
        dtype_name
    );

    let loader = ModelLoader::from_local_dir(&model_dir).map_err(|e| format!("couldn't read Qwen3-TTS model config: {e}"))?;
    let loader_config = LoaderConfig {
        dtype,
        load_tokenizer: true,
        load_text_tokenizer: true,
        load_generate_config: true,
        use_flash_attn: false,
    };
    let model = loader
        .load_tts_model(&device, &loader_config)
        .map_err(|e| format!("couldn't load Qwen3-TTS model weights: {e}"))?;
    if !model.has_text_processor() {
        return Err("Qwen3-TTS text tokenizer failed to load from model directory".to_string());
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    write_json(
        &mut out,
        &ReadyMessage {
            ready: true,
            device: device_name,
            dtype: dtype_name,
            sample_rate: model.sample_rate(),
        },
    )
    .map_err(|e| format!("couldn't announce worker readiness: {e}"))?;

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(e) => return Err(format!("stdin read failed: {e}")),
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: SpeakRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let _ = write_json(
                    &mut out,
                    &SpeakResponse {
                        ok: false,
                        rate: None,
                        pcm_base64: None,
                        device: Some(device_name),
                        error: Some(format!("invalid request JSON: {e}")),
                    },
                );
                continue;
            }
        };

        let text = req.text.trim();
        if text.is_empty() {
            let _ = write_json(
                &mut out,
                &SpeakResponse {
                    ok: false,
                    rate: None,
                    pcm_base64: None,
                    device: Some(device_name),
                    error: Some("input text is empty".to_string()),
                },
            );
            continue;
        }

        let instruct = req
            .instruct
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(DEFAULT_INSTRUCT);
        let language = req
            .language
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("english")
            .to_lowercase();

        // Cap max_new_tokens proportionally to passage length (~3× headroom at 12.5 Hz)
        // so short headings/captions can never hang in a 2048-token babble loop.
        let estimated_cap = (text.chars().count().saturating_mul(3)).clamp(180, 2048);
        let options = VoiceDesignOptions {
            max_new_tokens: Some(estimated_cap),
            non_streaming_mode: Some(true),
            ..Default::default()
        };

        let response = match model.generate_voice_design_from_text(text, instruct, &language, Some(options)) {
            Ok(result) => {
                let pcm_result = result
                    .audio
                    .flatten_all()
                    .and_then(|t| t.to_dtype(DType::F32))
                    .and_then(|t| t.to_vec1::<f32>());
                match pcm_result {
                    Ok(samples) if !samples.is_empty() => {
                        let mut pcm_bytes = Vec::with_capacity(samples.len() * 2);
                        for s in samples {
                            let sample_i16 = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
                            pcm_bytes.extend_from_slice(&sample_i16.to_le_bytes());
                        }
                        SpeakResponse {
                            ok: true,
                            rate: Some(result.sample_rate as u32),
                            pcm_base64: Some(BASE64.encode(&pcm_bytes)),
                            device: Some(device_name),
                            error: None,
                        }
                    }
                    Ok(_) => SpeakResponse {
                        ok: false,
                        rate: None,
                        pcm_base64: None,
                        device: Some(device_name),
                        error: Some("Qwen3-TTS generated zero audio samples".to_string()),
                    },
                    Err(e) => SpeakResponse {
                        ok: false,
                        rate: None,
                        pcm_base64: None,
                        device: Some(device_name),
                        error: Some(format!("couldn't read generated audio tensor: {e}")),
                    },
                }
            }
            Err(e) => SpeakResponse {
                ok: false,
                rate: None,
                pcm_base64: None,
                device: Some(device_name),
                error: Some(format!("Qwen3-TTS synthesis failed: {e}")),
            },
        };

        write_json(&mut out, &response).map_err(|e| format!("stdout write failed: {e}"))?;
    }

    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("[commonplace-tts] fatal: {e}");
        std::process::exit(1);
    }
}
