// ---------------------------------------------------------------------------
// Voice notes, without I/O: what the microphone heard on its way to Rust
// (samples as 16-bit bytes, as base64), how loud it is for the meter, and
// how a recording's length, a language and a download's size are worded.
// ---------------------------------------------------------------------------

/** Samples (-1 to 1) as 16-bit little-endian bytes. */
export function pcm16(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  samples.forEach((s, i) => {
    const c = Math.max(-1, Math.min(1, s));
    view.setInt16(i * 2, Math.round(c < 0 ? c * 32768 : c * 32767), true);
  });
  return out;
}

/** Bytes as base64, the way they cross to Rust. */
export function toBase64(bytes: Uint8Array): string {
  let text = "";
  const SLICE = 0x8000;
  for (let i = 0; i < bytes.length; i += SLICE) text += String.fromCharCode(...bytes.subarray(i, i + SLICE));
  return btoa(text);
}

/** How loud samples are, 0 to 1, for the meter: speech sits around the middle. */
export function loudness(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const s of samples) sum += s * s;
  const rms = Math.sqrt(sum / samples.length);
  if (rms <= 0) return 0;
  // -60 dB and below is nothing; -12 dB and above is full.
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db + 60) / 48));
}

/** "0:07", "12:40", "1:02:05". */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

// Spec: VOICE-5
/** A language as the speech model names it ("da") in words ("Danish"). */
export function languageName(code: string): string {
  if (!code) return "";
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** "574 MB", "1.2 GB": a download's size, in the decimal units it's advertised in. */
export function megabytes(bytes: number): string {
  const mb = bytes / 1_000_000;
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** What a voice note's block holds beyond its text. */
export interface VoiceChange {
  /** The recording's length. */
  seconds?: number;
  /** The transcript. */
  text?: string;
  language?: string;
  /** The speech model that wrote the transcript. */
  model?: string;
}

/** Two changes as one: the later wins where both say. */
export function mergeChange(a: VoiceChange | undefined, b: VoiceChange): VoiceChange {
  return { ...(a ?? {}), ...b };
}

// Spec: VOICE-7
/**
 * How a voice note stands, from what its block holds: nothing recorded yet,
 * recorded and waiting for a transcript, or transcribed (a transcript the
 * model found nothing to write in is still one).
 */
export function standing(block: { seconds: number; text: string; model: string }): "empty" | "untranscribed" | "transcribed" {
  if (block.text !== "" || block.model !== "") return "transcribed";
  return block.seconds > 0 ? "untranscribed" : "empty";
}
