// ---------------------------------------------------------------------------
// Pure model for standout blocks (STAND-1, STAND-2, STAND-3): the supported
// tones (`standout.tones` in the spec), their display labels, and validation.
// ---------------------------------------------------------------------------

import { isOneOf } from "./guards";

// Spec: STAND-2
/** `standout.tones` in the spec. */
export const STANDOUT_TONES = ["note", "insight", "question", "warning"] as const;

export type StandoutTone = (typeof STANDOUT_TONES)[number];

/** The default tone when a standout block is created or holds an unknown value. */
export const DEFAULT_STANDOUT_TONE: StandoutTone = STANDOUT_TONES[0];

export const STANDOUT_TONE_LABELS: Record<StandoutTone, string> = {
  note: "Note",
  insight: "Insight",
  question: "Question",
  warning: "Warning",
};

/** Narrows an arbitrary stored tone value to a known tone, defaulting to `note`. */
export function standoutToneOf(raw: unknown): StandoutTone {
  return isOneOf(STANDOUT_TONES, raw) ? raw : DEFAULT_STANDOUT_TONE;
}

// Spec: STAND-2
/** Returns the next (or previous, when `delta` is `-1`) tone in `STANDOUT_TONES`, wrapping around. */
export function nextStandoutTone(current: StandoutTone, delta: 1 | -1 = 1): StandoutTone {
  const index = STANDOUT_TONES.indexOf(current);
  const next = (index + delta + STANDOUT_TONES.length) % STANDOUT_TONES.length;
  return STANDOUT_TONES[next] ?? DEFAULT_STANDOUT_TONE;
}
