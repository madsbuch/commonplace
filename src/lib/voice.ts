// ---------------------------------------------------------------------------
// Voice notes' I/O (VOICE-1 to VOICE-8): the microphone, heard in the web
// view and handed to Rust half a second at a time (src-tauri/src/voice/),
// which keeps the recording as Opus and transcribes it with the speech
// model this device downloaded.
//
// What a voice note is doing lives here, outside React, by block: the
// editor re-creates its blocks whenever the page is shown afresh (a change
// from another device), and a recording or a transcription under way must
// outlive that, and the page being left. What it yields (the recording's
// length, the transcript) is handed to the block's component when one is
// up, which writes it through the editor; with none up, it's written to the
// block's row.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useSyncExternalStore } from "react";
import { writeVoiceNote } from "./book";
import { messageOf, note } from "./diagnostics";
import { flushOpenEditor } from "./editorBridge";
import { notifyTablesChanged } from "./live";
import { bytesOf } from "./library";
import {
  VoiceModelEventSchema,
  VoiceModelStatusSchema,
  VoiceProgressSchema,
  VoiceTranscriptSchema,
  type VoiceModelStatus,
} from "./schemas";
import { loudness, mergeChange, pcm16, toBase64, type VoiceChange } from "./voiceModel";
import { z } from "zod";

export const VOICE_TABLES = ["voice_audio"];

/** What a voice note is doing on this device right now. */
export type VoiceState =
  | { phase: "idle" }
  | { phase: "recording"; since: number; level: number }
  | { phase: "saving" }
  | { phase: "transcribing"; progress: number }
  | { phase: "failed"; message: string };

const IDLE: VoiceState = { phase: "idle" };
const states = new Map<string, VoiceState>();
const watchers = new Set<() => void>();
/** What a block's recording or transcription yielded, not yet written. */
const yielded = new Map<string, VoiceChange>();
/** The block's component, while one is up to write through the editor. */
const takers = new Map<string, (change: VoiceChange) => void>();

function setState(blockId: string, state: VoiceState): void {
  if (state.phase === "idle") states.delete(blockId);
  else states.set(blockId, state);
  for (const w of [...watchers]) w();
}

function watch(fn: () => void): () => void {
  watchers.add(fn);
  return () => watchers.delete(fn);
}

/** What block `blockId` (the row's id) is doing. */
export function useVoice(blockId: string): VoiceState {
  return useSyncExternalStore(watch, () => states.get(blockId) ?? IDLE);
}

/** The block that's recording, if one is. */
export function recordingBlock(): string | null {
  for (const [id, s] of states) if (s.phase === "recording") return id;
  return null;
}

/**
 * The block's component takes what its voice note yields from here on, and
 * what it yielded while no component was up. Returns how to stop.
 */
export function takeVoice(blockId: string, fn: (change: VoiceChange) => void): () => void {
  takers.set(blockId, fn);
  const waiting = yielded.get(blockId);
  if (waiting) {
    yielded.delete(blockId);
    fn(waiting);
  }
  return () => {
    if (takers.get(blockId) === fn) takers.delete(blockId);
    // A recording nobody can see or stop any more (its page left, its block
    // removed) ends, and is kept; the editor re-creating the block isn't that.
    setTimeout(() => {
      if (!takers.has(blockId) && states.get(blockId)?.phase === "recording") void stopRecording(blockId);
    }, UNSEEN_MS);
  };
}

/** A recording goes on this long with its block out of sight before it's ended. */
const UNSEEN_MS = 1500;

/** Hands a block what its voice note yielded: to its component, else to its row. */
async function hand(blockId: string, change: VoiceChange): Promise<void> {
  const taker = takers.get(blockId);
  if (taker) {
    taker(change);
    return;
  }
  const all = mergeChange(yielded.get(blockId), change);
  yielded.set(blockId, all);
  try {
    // The block may be so new its page hasn't saved it yet.
    await flushOpenEditor();
    if (await writeVoiceNote(blockId, all)) yielded.delete(blockId);
  } catch (e) {
    note("warning", "voice", `A voice note's transcript is kept for when its page opens: ${messageOf(e)}`);
  }
}

// ---------------------------------------------------------------------------
// The microphone
// ---------------------------------------------------------------------------

/** The page's own module that hands over what the microphone hears (public/voice-worklet.js). */
const WORKLET = "/voice-worklet.js";
/** Samples go to Rust about this often. */
const SEND_EVERY_SECONDS = 0.5;

interface Capture {
  blockId: string;
  stop: () => Promise<void>;
}

let capture: Capture | null = null;

function microphoneProblem(e: unknown): string {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "The microphone isn't allowed for Commonplace: allow it in the system's settings.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found.";
  return `The microphone couldn't be used: ${messageOf(e)}`;
}

/** Keeps the screen on while it records: the web view stops hearing when the screen turns off. */
async function keepAwake(): Promise<() => void> {
  try {
    const lock = await navigator.wakeLock.request("screen");
    return () => void lock.release().catch(() => undefined);
  } catch {
    return () => undefined;
  }
}

// Spec: VOICE-1
/** Starts recording into block `blockId`. One voice note records at a time. */
export async function startRecording(blockId: string): Promise<void> {
  if (capture) throw new Error("Another voice note is recording.");
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    const message = microphoneProblem(e);
    setState(blockId, { phase: "failed", message });
    note("warning", "voice", message);
    return;
  }
  const release = () => stream.getTracks().forEach((t) => t.stop());
  if (capture) {
    release();
    throw new Error("Another voice note is recording.");
  }
  const context = new AudioContext();
  // Each send waits for the one before: the samples arrive in order.
  let sending: Promise<void> = Promise.resolve();
  let failure: string | null = null;
  let held: Float32Array[] = [];
  let heldSamples = 0;
  const since = Date.now();
  const send = () => {
    if (heldSamples === 0) return;
    const all = new Float32Array(heldSamples);
    let at = 0;
    for (const h of held) {
      all.set(h, at);
      at += h.length;
    }
    held = [];
    heldSamples = 0;
    const data = toBase64(pcm16(all));
    const rate = Math.round(context.sampleRate);
    sending = sending.then(async () => {
      if (failure) return;
      try {
        await invoke("voice_push", { blockId, rate, data });
      } catch (e) {
        failure = messageOf(e);
      }
    });
  };
  try {
    await invoke("voice_begin", { blockId });
    await context.audioWorklet.addModule(WORKLET);
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, "voice-capture", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
    node.port.onmessage = (e: MessageEvent<unknown>) => {
      if (!(e.data instanceof Float32Array)) return;
      held.push(e.data);
      heldSamples += e.data.length;
      const now = states.get(blockId);
      if (now?.phase === "recording") setState(blockId, { ...now, level: loudness(e.data) });
      if (heldSamples >= context.sampleRate * SEND_EVERY_SECONDS) send();
    };
    // Through a silent gain to the output: some web views only run what leads there.
    const silent = context.createGain();
    silent.gain.value = 0;
    source.connect(node);
    node.connect(silent);
    silent.connect(context.destination);
    if (context.state === "suspended") await context.resume();
    const wake = await keepAwake();
    capture = {
      blockId,
      stop: async () => {
        wake();
        node.port.onmessage = null;
        source.disconnect();
        release();
        send();
        await context.close().catch(() => undefined);
        await sending;
        if (failure) throw new Error(failure);
      },
    };
    setState(blockId, { phase: "recording", since, level: 0 });
    note("info", "voice", `Recording a voice note (the microphone at ${Math.round(context.sampleRate)} Hz).`);
  } catch (e) {
    release();
    await context.close().catch(() => undefined);
    await invoke("voice_cancel", { blockId }).catch(() => undefined);
    const message = `Recording couldn't start: ${messageOf(e)}`;
    setState(blockId, { phase: "failed", message });
    note("error", "voice", message);
  }
}

// Spec: VOICE-2, VOICE-3
/** Ends the recording: it's kept, and transcribed here if this device has the model. */
export async function stopRecording(blockId: string): Promise<void> {
  const c = capture;
  if (!c || c.blockId !== blockId) return;
  capture = null;
  setState(blockId, { phase: "saving" });
  try {
    await c.stop();
    const seconds = z.number().parse(await invoke("voice_finish", { blockId }));
    // Rust wrote the recording: say so to what shows it.
    notifyTablesChanged(VOICE_TABLES);
    await hand(blockId, { seconds });
  } catch (e) {
    await invoke("voice_cancel", { blockId }).catch(() => undefined);
    const message = `The recording wasn't kept: ${messageOf(e)}`;
    setState(blockId, { phase: "failed", message });
    note("error", "voice", message);
    return;
  }
  const model = await voiceModelStatus().catch(() => null);
  if (model?.present) await transcribe(blockId);
  else setState(blockId, IDLE);
}

/** Stops the recording and keeps nothing of it. */
export async function discardRecording(blockId: string): Promise<void> {
  const c = capture;
  if (!c || c.blockId !== blockId) return;
  capture = null;
  await c.stop().catch(() => undefined);
  await invoke("voice_cancel", { blockId }).catch(() => undefined);
  setState(blockId, IDLE);
}

/** Puts a failure away. */
export function dismissVoiceProblem(blockId: string): void {
  if (states.get(blockId)?.phase === "failed") setState(blockId, IDLE);
}

// ---------------------------------------------------------------------------
// Transcribing
// ---------------------------------------------------------------------------

let following = false;

/** Rust says how far each transcription is. */
function followProgress(): void {
  if (following) return;
  following = true;
  void listen("voice-progress", (e) => {
    const p = VoiceProgressSchema.safeParse(e.payload);
    if (!p.success) return;
    if (states.get(p.data.blockId)?.phase === "transcribing") setState(p.data.blockId, { phase: "transcribing", progress: p.data.progress });
  }).catch(() => {
    following = false;
  });
}

// Spec: VOICE-3, VOICE-7
/** Transcribes block `blockId`'s recording on this device; the transcript becomes the block's text. */
export async function transcribe(blockId: string): Promise<void> {
  if (states.get(blockId)?.phase === "transcribing") return;
  followProgress();
  setState(blockId, { phase: "transcribing", progress: 0 });
  try {
    const t = VoiceTranscriptSchema.parse(await invoke("voice_transcribe", { blockId }));
    await hand(blockId, { text: t.text, language: t.language, model: t.model, seconds: t.seconds });
    setState(blockId, IDLE);
  } catch (e) {
    // Rust noted it in the diagnostics.
    setState(blockId, { phase: "failed", message: `It couldn't be transcribed: ${messageOf(e)}` });
  }
}

// Spec: VOICE-2
/** A voice note's recording, to play: WebM Opus. */
export async function voiceAudio(blockId: string): Promise<Uint8Array> {
  return bytesOf(z.string().parse(await invoke("voice_audio", { blockId })));
}

// ---------------------------------------------------------------------------
// The speech model
// ---------------------------------------------------------------------------

let model: VoiceModelStatus | null = null;
let modelProblem: string | null = null;
const modelWatchers = new Set<() => void>();
let followingModel = false;

function setModel(next: VoiceModelStatus | null, problem: string | null = modelProblem): void {
  model = next;
  modelProblem = problem;
  for (const w of [...modelWatchers]) w();
}

export async function voiceModelStatus(): Promise<VoiceModelStatus> {
  const status = VoiceModelStatusSchema.parse(await invoke("voice_model_status"));
  setModel(status);
  return status;
}

function followModel(): void {
  if (followingModel) return;
  followingModel = true;
  void listen("voice-model", (e) => {
    const ev = VoiceModelEventSchema.safeParse(e.payload);
    if (!ev.success || !model) return;
    const problem = ev.data.downloading ? null : (ev.data.error ?? null);
    setModel({ ...model, received: ev.data.received, bytes: ev.data.bytes, downloading: ev.data.downloading, present: ev.data.present ?? model.present }, problem);
  }).catch(() => {
    followingModel = false;
  });
}

// Spec: VOICE-4, VOICE-8
/** Whether the speech model is on this device, kept current while it downloads; null until known. */
export function useVoiceModel(): { status: VoiceModelStatus | null; problem: string | null } {
  const status = useSyncExternalStore(
    (fn) => {
      modelWatchers.add(fn);
      return () => modelWatchers.delete(fn);
    },
    () => model,
  );
  const problem = useSyncExternalStore(
    (fn) => {
      modelWatchers.add(fn);
      return () => modelWatchers.delete(fn);
    },
    () => modelProblem,
  );
  useEffect(() => {
    followModel();
    void voiceModelStatus().catch(() => undefined);
  }, []);
  return { status, problem };
}

// Spec: VOICE-4
/** Downloads the speech model to this device. */
export async function downloadVoiceModel(): Promise<void> {
  followModel();
  if (model) setModel({ ...model, downloading: true }, null);
  try {
    await invoke("voice_model_download");
    // How it stands now: under way, or already here.
    await voiceModelStatus();
  } catch (e) {
    setModel(model ? { ...model, downloading: false } : null, messageOf(e));
  }
}

/** Removes the speech model from this device. */
export async function removeVoiceModel(): Promise<void> {
  await invoke("voice_model_remove");
  await voiceModelStatus();
}
