import { describe, expect, test } from "bun:test";
import { drawing } from "../src/blocks/drawing";
import { voice } from "../src/blocks/voice";
import { toMarkdown } from "../src/lib/bookModel";
import { clock, languageName, loudness, megabytes, mergeChange, pcm16, standing, toBase64 } from "../src/lib/voiceModel";

// Spec: VOICE-1
describe("what the microphone heard, on its way to Rust", () => {
  test("samples become 16-bit little-endian bytes, clipped", () => {
    const bytes = pcm16(new Float32Array([0, 1, -1, 0.5, 2, -2]));
    const view = new DataView(bytes.buffer);
    expect([0, 1, 2, 3, 4, 5].map((i) => view.getInt16(i * 2, true))).toEqual([0, 32767, -32768, 16384, 32767, -32768]);
  });
  test("bytes cross as base64, however many", () => {
    expect(toBase64(new Uint8Array([1, 2, 3]))).toBe("AQID");
    const many = new Uint8Array(100_000).map((_, i) => i % 251);
    expect(Uint8Array.from(atob(toBase64(many)), (c) => c.charCodeAt(0))).toEqual(many);
  });
  test("the meter: silence is nothing, speech is somewhere in between, loud is full", () => {
    expect(loudness(new Float32Array(480))).toBe(0);
    expect(loudness(new Float32Array(0))).toBe(0);
    const speech = loudness(new Float32Array(480).fill(0.05));
    expect(speech).toBeGreaterThan(0.3);
    expect(speech).toBeLessThan(0.9);
    expect(loudness(new Float32Array(480).fill(0.9))).toBe(1);
  });
});

describe("how a voice note is worded", () => {
  test("lengths", () => {
    expect(clock(0)).toBe("0:00");
    expect(clock(7.4)).toBe("0:07");
    expect(clock(760)).toBe("12:40");
    expect(clock(3725)).toBe("1:02:05");
  });
  // Spec: VOICE-5
  test("languages, as the speech model names them", () => {
    expect(languageName("da")).toBe("Danish");
    expect(languageName("en")).toBe("English");
    expect(languageName("")).toBe("");
  });
  test("sizes", () => {
    expect(megabytes(574_041_195)).toBe("574 MB");
    expect(megabytes(2_100_000_000)).toBe("2.1 GB");
  });
});

// Spec: VOICE-7
describe("how a voice note stands", () => {
  test("nothing recorded, waiting for a transcript, transcribed", () => {
    expect(standing({ seconds: 0, text: "", model: "" })).toBe("empty");
    expect(standing({ seconds: 12, text: "", model: "" })).toBe("untranscribed");
    expect(standing({ seconds: 12, text: "Hej", model: "whisper" })).toBe("transcribed");
    // The model found nothing to write: still transcribed.
    expect(standing({ seconds: 12, text: "", model: "whisper" })).toBe("transcribed");
  });
  test("what it yields adds up, the later winning", () => {
    expect(mergeChange({ seconds: 3 }, { text: "Hej", language: "da" })).toEqual({ seconds: 3, text: "Hej", language: "da" });
    expect(mergeChange(undefined, { seconds: 4 })).toEqual({ seconds: 4 });
    expect(mergeChange({ text: "a" }, { text: "b" })).toEqual({ text: "b" });
  });
});

// Spec: VOICE-6
describe("a voice note as a block", () => {
  test("its transcript is the stored content; the editor holds it as a prop", () => {
    const inEditor = voice.toEditor({ type: "voice", props: { seconds: 12.5, language: "da", model: "whisper" }, content: "Det var det." });
    expect(inEditor).toEqual({ type: "voice", props: { text: "Det var det.", seconds: 12.5, language: "da", model: "whisper", collapsed: false }, content: undefined });
    expect(voice.fromEditor(inEditor)).toEqual({ type: "voice", props: { seconds: 12.5, language: "da", model: "whisper" }, content: "Det var det." });
  });
  test("a row that holds less still reads", () => {
    expect(voice.toEditor({ type: "voice", props: {}, content: null }).props).toEqual({ text: "", seconds: 0, language: "", model: "", collapsed: false });
  });
  // Spec: BLK-8
  test("folded, it says so in its row; unfolded, the row is as it was before there was folding", () => {
    const row = { type: "voice", props: { seconds: 3, language: "da", model: "whisper", collapsed: true }, content: "Hej" };
    expect(voice.toEditor(row).props["collapsed"]).toBe(true);
    expect(voice.fromEditor(voice.toEditor(row))).toEqual(row);
    expect(drawing.fromEditor(drawing.toEditor({ type: "drawing", props: { collapsed: true }, content: [] })).props).toEqual({ collapsed: true });
    expect(drawing.fromEditor(drawing.toEditor({ type: "drawing", props: {}, content: [] })).props).toEqual({});
  });
  test("the assistant reads what was said, as a quote", () => {
    const block = (props: Record<string, unknown>, content: unknown) => ({ id: "blk_1", type: "voice", props, content, children: [] });
    expect(toMarkdown([block({ seconds: 12.4 }, "Første tanke.\n\nAnden tanke.")], () => "")).toBe("> (Voice note, 12 s) Første tanke.\n> Anden tanke.");
    expect(toMarkdown([block({ seconds: 12 }, "")], () => "")).toBe("> (Voice note, 12 s, not transcribed yet)");
    expect(toMarkdown([block({}, "")], () => "")).toBe("> (Voice note, nothing recorded yet)");
  });
});
