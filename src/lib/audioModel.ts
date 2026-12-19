// ---------------------------------------------------------------------------
// The audio library without I/O: voices, lengths and speeds, passages, the
// sections a verbatim recording leaves out, and the prompts and answers of
// the script model (formulas into speech; summaries). Tested in
// tests/audio.test.ts.
// ---------------------------------------------------------------------------

import { z } from "zod";
import type { RecordingChapter, Script, TocEntry } from "./schemas";

// Spec: AUD-5
/** `audio.speech-model` and `audio.voice` in the spec. */
export const DEFAULT_SPEECH_MODEL = "google/gemini-3.1-flash-tts-preview";
export const DEFAULT_VOICE = "Charon";
/** `audio.script-model` in the spec. */
export const DEFAULT_SCRIPT_MODEL = "anthropic/claude-haiku-5.5";

/** On-device Qwen3-TTS model downloaded and run directly by Commonplace on computers (AUD-5). */
export const LOCAL_TTS_MODEL = "Qwen3-TTS-12Hz-1.7B-VoiceDesign";

/** Default natural, gently upbeat narrator description for on-device Qwen3-TTS VoiceDesign. */
export const DEFAULT_LOCAL_TTS_INSTRUCT =
  "A warm, natural American male narrator in his mid-30s, speaking like an engaging, thoughtful science podcast host. Gently upbeat, clear, and conversational at a steady brisk pace, relaxed and never theatrical.";

/** One-click voice description presets for on-device Qwen3-TTS VoiceDesign. */
export const LOCAL_TTS_PRESETS: readonly { label: string; instruct: string }[] = [
  {
    label: "Warm US male",
    instruct: DEFAULT_LOCAL_TTS_INSTRUCT,
  },
  {
    label: "Crisp UK male",
    instruct:
      "An articulate British male narrator in his late 30s with a pleasant medium-warm baritone. Lightly upbeat, confident, and conversational like a modern science documentary host, clear diction at a steady brisk pace.",
  },
  {
    label: "Warm US female",
    instruct:
      "A warm, intelligent American female narrator in her early 30s with a clear, friendly conversational voice. Naturally upbeat and grounded, speaking at a comfortable brisk podcast pace.",
  },
];

/** Formats a multi-gigabyte model download size cleanly for the Settings UI. */
export function formatModelBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
  return `${Math.round(bytes / 1_000_000)} MB`;
}

/** The speech model's voices, and what each sounds like. */
export const VOICES: readonly { name: string; character: string }[] = [
  { name: "Charon", character: "informative" },
  { name: "Rasalgethi", character: "informative" },
  { name: "Sadaltager", character: "knowledgeable" },
  { name: "Iapetus", character: "clear" },
  { name: "Erinome", character: "clear" },
  { name: "Schedar", character: "even" },
  { name: "Kore", character: "firm" },
  { name: "Orus", character: "firm" },
  { name: "Alnilam", character: "firm" },
  { name: "Algieba", character: "smooth" },
  { name: "Despina", character: "smooth" },
  { name: "Gacrux", character: "mature" },
  { name: "Sulafat", character: "warm" },
  { name: "Vindemiatrix", character: "gentle" },
  { name: "Achernar", character: "soft" },
  { name: "Achird", character: "friendly" },
  { name: "Umbriel", character: "easy-going" },
  { name: "Callirrhoe", character: "easy-going" },
  { name: "Zubenelgenubi", character: "casual" },
  { name: "Aoede", character: "breezy" },
  { name: "Enceladus", character: "breathy" },
  { name: "Algenib", character: "gravelly" },
  { name: "Pulcherrima", character: "forward" },
  { name: "Zephyr", character: "bright" },
  { name: "Autonoe", character: "bright" },
  { name: "Puck", character: "upbeat" },
  { name: "Laomedeia", character: "upbeat" },
  { name: "Leda", character: "youthful" },
  { name: "Sadachbia", character: "lively" },
  { name: "Fenrir", character: "excitable" },
];

// Spec: AUD-4
/** `audio.summary-lengths` in the spec, in minutes. */
export const SUMMARY_MINUTES = [5, 15, 30] as const;
/** How fast the narrator reads, for a summary's length in words. */
export const WORDS_PER_MINUTE = 150;

// Spec: AUD-8
/** `audio.speeds` in the spec. */
export const SPEEDS = [0.8, 1, 1.25, 1.5, 1.75, 2] as const;

/** A passage the speech model is given at once: long enough to sound whole, short enough to come back quickly. */
export const MAX_PASSAGE = 900;
/** Text the script model is given at once. */
export const MAX_SCRIPT_CHUNK = 6000;

/** Text cut where it reads naturally: at paragraphs, then sentences, then words. */
export function cut(text: string, max: number): string[] {
  const out: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) out.push(current.trim());
    current = "";
  };
  for (const para of text.split(/\n\s*\n/)) {
    const p = para.replace(/\s+/g, " ").trim();
    if (!p) continue;
    if (p.length <= max) {
      if (current && current.length + p.length + 2 > max) push();
      current = current ? `${current}\n\n${p}` : p;
      continue;
    }
    push();
    const sentences = p.match(/[^.!?]+(?:[.!?]+["')\]]*\s*|$)/g) ?? [p];
    for (const s of sentences) {
      if (s.length > max) {
        push();
        for (const w of s.split(" ")) {
          if (current.length + w.length + 1 > max) push();
          current = current ? `${current} ${w}` : w;
        }
        continue;
      }
      if (current.length + s.length > max) push();
      current += s;
    }
    push();
  }
  push();
  return out;
}

/** What the speech model is given: one paragraph at a time, long ones cut at sentences. */
export function passages(paragraphs: readonly string[]): string[] {
  return paragraphs.flatMap((p) => cut(p, MAX_PASSAGE).flatMap((c) => c.split(/\n\n/)));
}

// Spec: AUD-3
/** The sections a verbatim recording of a whole paper leaves out. */
export function isBibliography(title: string): boolean {
  return /^(?:[\dA-Z.]+\s+)?(references|bibliography|works cited|literature cited|citations)\s*$/i.test(title.trim());
}

// Spec: AUD-21
/**
 * Sections unchecked by default in Audio Studio's "Recommended" preset for whole books:
 * front matter, copyright/colophon, ToC, lists of figures/tables, indices, glossaries,
 * solutions, and bibliographies (still selectable if the author wants them).
 */
export function isSkippableBookSection(title: string, key?: string | null): boolean {
  if (key === "front") return true;
  if (isBibliography(title)) return true;
  const cleaned = title
    .trim()
    .replace(/^(?:(?:chapter|part|appendix|section)\s+[\dIVXA-Z.]+[:.\-\s]+)/i, "")
    .replace(/^(?:\d+(?:\.\d+)*\.?|[A-Z]\.\d+(?:\.\d+)*\.?|[A-Z]\.|[IVX]+\.)\s+/, "")
    .trim();
  return /^(cover|title\s*page|half\s*title|copyright|colophon|imprint|contents|table\s+of\s+contents|brief\s+contents|list\s+of\s+(figures|tables|illustrations|algorithms|symbols|abbreviations|notations)|notation|symbols|dedication|acknowledg(e)?ments?|epigraph|about\s+the\s+authors?|contributors|index|author\s+index|subject\s+index|name\s+index|symbol\s+index|glossary|solutions?|answers?\s+to\s+(exercises|problems)|selected\s+solutions|hints?\s+and\s+solutions|errata|further\s+reading|credits|permissions)\s*$/i.test(
    cleaned,
  );
}

/**
 * Slices `text` from `startNeedle` up to `endNeedle` (matched case-insensitively across
 * arbitrary whitespace) while preserving the original paragraph breaks (`\n\n`) intact.
 */
export function slicePreservingParagraphs(text: string, startNeedle: string, endNeedle?: string): string {
  const normChars: string[] = [];
  const normToOrig: number[] = [];
  let inSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (/\s/.test(ch)) {
      if (!inSpace && normChars.length > 0) {
        normChars.push(" ");
        normToOrig.push(i);
      }
      inSpace = true;
    } else {
      normChars.push(ch.toLowerCase());
      normToOrig.push(i);
      inSpace = false;
    }
  }
  const normalized = normChars.join("");
  const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const sNeedle = squash(startNeedle);
  const startNorm = sNeedle ? normalized.indexOf(sNeedle) : -1;
  const origStart = startNorm >= 0 ? (normToOrig[startNorm] ?? 0) : 0;

  let origEnd = text.length;
  if (endNeedle) {
    const eNeedle = squash(endNeedle);
    if (eNeedle) {
      const searchFrom = startNorm >= 0 ? startNorm + sNeedle.length : 0;
      const endNorm = normalized.indexOf(eNeedle, searchFrom);
      if (endNorm > searchFrom) {
        origEnd = normToOrig[endNorm] ?? text.length;
      }
    }
  }
  return text.slice(origStart, Math.max(origStart, origEnd)).trim();
}

/** Formats a duration estimate for Studio cards: "4h 15m", "18 min", "45 s". */
export function formatDurationRough(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const totalMin = Math.round(s / 60);
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/** Approximate Opus-in-WebM size at `audio.bitrate` (24 kbit/s ≈ 3.15 KB/s with container framing). */
export function estimateOpusBytes(seconds: number): number {
  return Math.max(0, Math.round(seconds * 3_150));
}

// Spec: AUD-4
export function summaryPrompt(minutes: number): string {
  const words = minutes * WORDS_PER_MINUTE;
  return `You write a spoken summary of the papers or books you're given, read by one narrator to a listener who knows the field and wants to know what these works say before reading them.

- About ${words} words in all (${minutes} minutes read aloud). Spend them on what matters: the question, the ideas, the main results and how they're reached, and how the works relate to each other.
- Written to be heard: plain sentences, no lists, no headings read out, no visual references ("as shown in the figure"). Formulas said the way a mathematician reads them aloud, and only where they help.
- What the works say, never who wrote them: name a work by its title, and never its authors, their institutions or anyone's role in writing it.
- In parts of a few paragraphs each, each with a short title: these are the recording's chapters. Begin with what the recording is about.`;
}

export const SUMMARY_FORMAT = {
  name: "spoken_summary",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["title", "parts"],
    properties: {
      title: { type: "string" },
      parts: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["title", "paragraphs"],
          properties: { title: { type: "string" }, paragraphs: { type: "array", items: { type: "string" } } },
        },
      },
    },
  },
} as const;

export interface ScriptChapter {
  title: string;
  paragraphs: string[];
}

/** The script model's summary: its title and parts (empty ones dropped). */
export function parseSummary(raw: unknown): { title: string; chapters: ScriptChapter[] } {
  const r = z
    .object({ title: z.string().default(""), parts: z.array(z.object({ title: z.string().default(""), paragraphs: z.array(z.string()).default([]) })).default([]) })
    .safeParse(raw);
  if (!r.success) return { title: "", chapters: [] };
  return {
    title: r.data.title.trim(),
    chapters: r.data.parts
      .map((p) => ({ title: p.title.trim(), paragraphs: p.paragraphs.map((x) => x.trim()).filter((x) => x !== "") }))
      .filter((p) => p.paragraphs.length > 0),
  };
}

/** "12:05", "1:02:09". */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** The chapter playing at `t` seconds: the last that starts at or before it. */
export function chapterAt(chapters: readonly { start: number }[], t: number): number {
  let at = 0;
  chapters.forEach((c, i) => {
    if (c.start <= t + 0.05) at = i;
  });
  return at;
}

// Spec: AUD-12
/** The moment an address names, `#t=125.5`. */
export function timeOfFragment(hash: string): number | null {
  const m = /^#?t=(\d+(?:\.\d+)?)$/.exec(hash);
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------------------
// A recording made as it's listened to: its timeline
// ---------------------------------------------------------------------------

// Spec: AUD-6
/** How fast a passage is read before any is made, in characters a second (as Rust's `CHARS_PER_SECOND`). */
export const CHARS_PER_SECOND = 15;

/** A place in a recording: a passage (made or not), or a chunk of its script not yet written. */
export interface Slot {
  /** The piece's id, `<recording>.<chapter>.<chunk>.<passage>`; for a chunk not yet written, its first passage's. */
  id: string;
  chapter: number;
  chunk: number;
  /** Null for a chunk not yet written. */
  passage: number | null;
  /** When it starts, in seconds: what's made counts as it is, the rest as it will likely be. */
  start: number;
  seconds: number;
  made: boolean;
}

export interface Timeline {
  slots: Slot[];
  chapters: RecordingChapter[];
  /** For each of `chapters`: the script's chapter it is (and its section's key), and how much of it is made, 0 to 1 (AUD-18). */
  made: { chapter: number; key: string | null; made: number }[];
  /** The whole length, as likely as it can be said. */
  duration: number;
  /** How much of it is made. */
  madeSeconds: number;
}

/** A script's chunks, a chapter's; a chapter of a recording made before is one, written. */
export function chunksOf(chapter: Script["chapters"][number]): { source?: string; passages: string[] | null }[] {
  return chapter.chunks ?? (chapter.paragraphs ? [{ passages: chapter.paragraphs }] : []);
}

export function pieceId(recordingId: string, chapter: number, chunk: number, passage: number): string {
  return `${recordingId}.${chapter}.${chunk}.${passage}`;
}

// Spec: AUD-6, AUD-8
/**
 * Where everything in a recording is, given which pieces are made (`made`:
 * id → seconds). A passage not yet made, or a chunk not yet written, takes
 * as long as its text at the pace of what's made (or `CHARS_PER_SECOND`).
 */
export function timeline(recordingId: string, script: Script, made: ReadonlyMap<string, number>): Timeline {
  const places: { id: string; chapter: number; chunk: number; passage: number | null; chars: number }[] = [];
  script.chapters.forEach((ch, c) =>
    chunksOf(ch).forEach((k, i) => {
      if (k.passages === null) {
        places.push({ id: pieceId(recordingId, c, i, 0), chapter: c, chunk: i, passage: null, chars: k.source?.length ?? 0 });
        return;
      }
      k.passages.forEach((text, p) => {
        if (text.trim() !== "") places.push({ id: pieceId(recordingId, c, i, p), chapter: c, chunk: i, passage: p, chars: text.length });
      });
    }),
  );
  let chars = 0;
  let secs = 0;
  for (const p of places) {
    const s = p.passage === null ? undefined : made.get(p.id);
    if (s !== undefined) {
      chars += p.chars;
      secs += s;
    }
  }
  const pace = chars > 0 && secs > 1 ? chars / secs : CHARS_PER_SECOND;
  const slots: Slot[] = [];
  let at = 0;
  let madeSeconds = 0;
  for (const p of places) {
    const s = p.passage === null ? undefined : made.get(p.id);
    const seconds = s ?? p.chars / pace;
    slots.push({ id: p.id, chapter: p.chapter, chunk: p.chunk, passage: p.passage, start: at, seconds, made: s !== undefined });
    if (s !== undefined) madeSeconds += s;
    at += seconds;
  }
  const chapters = script.chapters.flatMap((ch, c) => {
    const first = slots.find((s) => s.chapter === c);
    return first ? [{ title: ch.title, start: first.start }] : [];
  });
  // Spec: AUD-18
  const madeOf = script.chapters.flatMap((_, c) => {
    const own = slots.filter((s) => s.chapter === c);
    if (own.length === 0) return [];
    const all = own.reduce((n, s) => n + s.seconds, 0);
    const done = own.reduce((n, s) => n + (s.made ? s.seconds : 0), 0);
    return [{ chapter: c, key: script.chapters[c]?.key ?? null, made: own.every((s) => s.made) ? 1 : all > 0 ? Math.min(0.99, done / all) : 0 }];
  });
  return { slots, chapters, made: madeOf, duration: at, madeSeconds };
}

/** The slot playing at `t` seconds, and how far into it: the last that starts at or before it. */
export function slotAt(tl: Timeline, t: number): { index: number; offset: number } | null {
  if (tl.slots.length === 0) return null;
  let index = 0;
  tl.slots.forEach((s, i) => {
    if (s.start <= t + 0.001) index = i;
  });
  const slot = tl.slots[index];
  return slot ? { index, offset: Math.max(0, Math.min(t - slot.start, slot.seconds)) } : null;
}

/** When a piece starts in the recording, if it's in it. */
export function startOf(tl: Timeline, id: string): number | null {
  return tl.slots.find((s) => s.id === id)?.start ?? null;
}

// ---------------------------------------------------------------------------
// Listening from an item's contents (AUD-2, AUD-18)
// ---------------------------------------------------------------------------

/** Contents in reading order, as the contents panel shows them. */
export function flatContents(toc: readonly TocEntry[], depth = 0, out: { entry: TocEntry; depth: number }[] = []): { entry: TocEntry; depth: number }[] {
  for (const entry of toc) {
    out.push({ entry, depth });
    flatContents(entry.children, depth + 1, out);
  }
  return out;
}

/** A title's words without its numbering, to match a section by: "2.1 Attention" and "Attention" are one. */
export function titleWords(title: string): string {
  return title
    .trim()
    .replace(/^(?:\d+(?:\.\d+)*\.?|[A-Z]\.\d+(?:\.\d+)*\.?|[A-Z]\.|[IVX]+\.)\s+/, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** What an entry of the contents is in an item's reading: its chapter's key, and how much of it is made (null before there's a reading). */
export interface ListenEntry {
  key: string;
  made: number | null;
}

/** A section's key as a reading's chapters name it: `html:<anchor>`, or `toc:<i>` among the contents' entries with a page. */
function keysOf(flat: readonly { entry: TocEntry }[]): (string | null)[] {
  let page = -1;
  return flat.map(({ entry }) => {
    if (entry.anchor) return `html:${entry.anchor}`;
    if (entry.page !== null) return `toc:${++page}`;
    return null;
  });
}

// Spec: AUD-2, AUD-18
/**
 * For each entry of the contents, in reading order: what it is in the
 * item's reading, or null where it isn't read aloud (the bibliography and
 * what's in it; an entry that leads nowhere). With a reading, an entry is
 * its chapter by key, or else by title (a PDF's contents beside a reading of
 * the HTML version); `made` is chapter index → how much of it is made.
 */
export function listenEntries(toc: readonly TocEntry[], script: Script | null, made: ReadonlyMap<number, number> | null): (ListenEntry | null)[] {
  const flat = flatContents(toc);
  const keys = keysOf(flat);
  if (!script) {
    let skipping: number | null = null;
    return flat.map(({ entry, depth }, i) => {
      if (skipping !== null && depth > skipping) return null;
      skipping = null;
      // Spec: AUD-3
      if (isBibliography(entry.title)) {
        skipping = depth;
        return null;
      }
      const key = keys[i];
      return key ? { key, made: null } : null;
    });
  }
  const byKey = new Map<string, number>();
  const byTitle = new Map<string, number>();
  script.chapters.forEach((c, i) => {
    if (c.key) byKey.set(c.key, i);
    if (!byTitle.has(titleWords(c.title))) byTitle.set(titleWords(c.title), i);
  });
  return flat.map(({ entry }, i) => {
    const key = keys[i];
    const c = (key ? byKey.get(key) : undefined) ?? byTitle.get(titleWords(entry.title));
    const chapter = c === undefined ? undefined : script.chapters[c];
    if (c === undefined || !chapter) return null;
    return { key: chapter.key ?? key ?? `chapter:${c}`, made: made?.get(c) ?? 0 };
  });
}

// Spec: AUD-2
/** What comes before an item's first section, in its reading (its key is `front`); null when the reading has none. */
export function beginningEntry(script: Script | null, made: ReadonlyMap<number, number> | null): ListenEntry | null {
  if (!script) return { key: "front", made: null };
  const c = script.chapters.findIndex((ch) => ch.key === "front");
  return c < 0 ? null : { key: "front", made: made?.get(c) ?? 0 };
}

// Spec: AUD-18, AUD-21
/**
 * Every chapter index in `script` belonging to the ToC section `key` and all of
 * its nested subsections (`depth > start.depth`). Falls back to the single
 * chapter matching `key` (or `title`) when not present in `toc`.
 */
export function subtreeChapterIndices(toc: readonly TocEntry[], script: Script, key: string, title?: string): number[] {
  const flat = flatContents(toc);
  const entries = listenEntries(toc, script, null);
  const byKey = new Map<string, number>();
  const byTitle = new Map<string, number>();
  script.chapters.forEach((ch, idx) => {
    if (ch.key) byKey.set(ch.key, idx);
    const tw = titleWords(ch.title);
    if (!byTitle.has(tw)) byTitle.set(tw, idx);
  });

  const startPos = entries.findIndex((e) => e?.key === key);
  if (startPos >= 0) {
    const startDepth = flat[startPos]?.depth ?? 0;
    const out: number[] = [];
    const seen = new Set<number>();
    const add = (idx: number | undefined) => {
      if (idx !== undefined && !seen.has(idx)) {
        seen.add(idx);
        out.push(idx);
      }
    };
    for (let i = startPos; i < flat.length; i++) {
      const f = flat[i];
      if (!f) break;
      if (i > startPos && f.depth <= startDepth) break;
      const e = entries[i];
      if (!e) continue;
      add(byKey.get(e.key) ?? byTitle.get(titleWords(f.entry.title)));
    }
    if (out.length > 0) return out;
  }

  const single = byKey.get(key) ?? (title !== undefined ? byTitle.get(titleWords(title)) : undefined);
  return single !== undefined ? [single] : [];
}

/** One selectable chapter row in Audio Studio's book chapter tree. */
export interface StudioChapterNode {
  chapterIndex: number;
  key: string;
  title: string;
  depth: number;
  /** This chapter index plus all nested subsection chapter indices underneath it. */
  subtreeIndices: number[];
  estimatedSeconds: number;
  made: number;
  chunksCount: number;
  unwrittenChunks: number;
  recommended: boolean;
}

// Spec: AUD-21
/**
 * Builds the indented chapter tree for Audio Studio from a recording's script
 * (and optional ToC for nesting depth), including estimated length, already-made
 * fraction, unwritten chunk count, and smart `recommended` default selection.
 */
export function buildStudioChapterTree(
  toc: readonly TocEntry[],
  script: Script,
  madePieces: ReadonlyMap<string, number>,
  recordingId: string,
): StudioChapterNode[] {
  const tl = timeline(recordingId, script, madePieces);
  const madeByChapter = new Map(tl.made.map((m) => [m.chapter, m.made]));
  const secsByChapter = new Map<number, number>();
  for (const slot of tl.slots) {
    secsByChapter.set(slot.chapter, (secsByChapter.get(slot.chapter) ?? 0) + slot.seconds);
  }

  // Map chapter index → ToC depth when available.
  const flat = flatContents(toc);
  const entries = listenEntries(toc, script, null);
  const depthByKey = new Map<string, number>();
  const depthByTitle = new Map<string, number>();
  flat.forEach((f, i) => {
    const e = entries[i];
    if (e && !depthByKey.has(e.key)) depthByKey.set(e.key, f.depth);
    const tw = titleWords(f.entry.title);
    if (!depthByTitle.has(tw)) depthByTitle.set(tw, f.depth);
  });

  const rawNodes = script.chapters.map((ch, idx) => {
    const key = ch.key ?? `chapter:${idx}`;
    const chunks = chunksOf(ch);
    const depth = ch.key === "front" ? 0 : (depthByKey.get(key) ?? depthByTitle.get(titleWords(ch.title)) ?? 0);
    const estimatedSeconds = secsByChapter.get(idx) ?? 0;
    const made = madeByChapter.get(idx) ?? 0;
    const unwrittenChunks = chunks.filter((k) => k.passages === null).length;
    return {
      chapterIndex: idx,
      key,
      title: ch.key === "front" ? "Front matter / Beginning" : ch.title,
      depth,
      subtreeIndices: [idx],
      estimatedSeconds,
      made,
      chunksCount: chunks.length,
      unwrittenChunks,
      recommended: !isSkippableBookSection(ch.title, ch.key),
    };
  });

  // Populate subtreeIndices and propagate skippable status down to nested children (e.g. Index subsections).
  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i];
    if (!node) continue;
    const sub = [node.chapterIndex];
    for (let j = i + 1; j < rawNodes.length; j++) {
      const child = rawNodes[j];
      if (!child || child.depth <= node.depth) break;
      sub.push(child.chapterIndex);
      if (!node.recommended) child.recommended = false;
    }
    node.subtreeIndices = sub;
  }

  // If every chapter looked skippable (e.g. a short paper with only a `front` chapter), recommend all of them.
  if (rawNodes.length > 0 && rawNodes.every((n) => !n.recommended)) {
    for (const n of rawNodes) n.recommended = true;
  }
  return rawNodes;
}

// ---------------------------------------------------------------------------
// The bar of a recording's chapters (AUD-22)
// ---------------------------------------------------------------------------

/** The most fragments a bar shows: past this, neighbouring chapters share one, so each stays wide enough to see. */
export const BAR_MOST = 60;

/** A fragment of a recording's bar: one chapter, or neighbouring ones sharing it. */
export interface BarPart {
  title: string;
  length: number;
  made: number;
}

// Spec: AUD-22
/**
 * A recording's chapters as its bar's fragments: each as long as its
 * chapter, made as far as it is. Past `most`, neighbouring chapters share a
 * fragment (as long as they are together, made as far as they are, named
 * from first to last), each holding about as much of the whole.
 */
export function barParts(chapters: readonly { title: string; length: number; made: number }[], most = BAR_MOST): BarPart[] {
  const shown = chapters.filter((c) => c.length > 0);
  if (shown.length <= most) return shown.map((c) => ({ title: c.title, length: c.length, made: c.made }));
  const total = shown.reduce((n, c) => n + c.length, 0);
  const share = total / most;
  const parts: BarPart[] = [];
  let group: { title: string; length: number; made: number }[] = [];
  const close = () => {
    const first = group[0];
    const last = group[group.length - 1];
    if (!first || !last) return;
    const length = group.reduce((n, c) => n + c.length, 0);
    const done = group.reduce((n, c) => n + c.length * c.made, 0);
    const all = group.every((c) => c.made >= 1);
    parts.push({
      title: first === last ? first.title : `${first.title} – ${last.title}`,
      length,
      made: all ? 1 : Math.min(0.99, done / length),
    });
    group = [];
  };
  for (const c of shown) {
    const now = group.reduce((n, g) => n + g.length, 0);
    if (group.length > 0 && now + c.length / 2 > share) close();
    group.push(c);
  }
  close();
  return parts;
}

// Spec: AUD-22
/** How much of the whole is made, 0 to 1: 1 only when every chapter is. */
export function madeOfAll(chapters: readonly { length: number; made: number }[]): number {
  const total = chapters.reduce((n, c) => n + c.length, 0);
  if (chapters.length > 0 && chapters.every((c) => c.made >= 1)) return 1;
  return total > 0 ? Math.min(0.99, chapters.reduce((n, c) => n + c.length * c.made, 0) / total) : 0;
}
