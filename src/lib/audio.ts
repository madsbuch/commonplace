// ---------------------------------------------------------------------------
// The audio library's I/O (AUD-1 to AUD-13): preparing a recording's script
// here (a paper's text by its sections, cut into chunks for the script model;
// or a summary of several papers, written whole), then Rust makes it as it's
// listened to (src-tauri/src/audio/render.rs): each chunk written when it's
// reached, each passage spoken into a piece of its own, `audio.lead` ahead of
// the listener; or all of it at once when asked (AUD-13).
// ---------------------------------------------------------------------------

import { messageOf, note } from "./diagnostics";
import { asWork } from "./work";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useSyncExternalStore } from "react";
import { z } from "zod";
import { getApiKey } from "./aiSettings";
import {
  DEFAULT_LOCAL_TTS_INSTRUCT,
  DEFAULT_SCRIPT_MODEL,
  DEFAULT_SPEECH_MODEL,
  DEFAULT_VOICE,
  isBibliography,
  MAX_SCRIPT_CHUNK,
  cut,
  parseSummary,
  passages,
  slicePreservingParagraphs,
  startOf,
  summaryPrompt,
  SUMMARY_FORMAT,
  timeline,
  titleWords,
} from "./audioModel";
import { deleteSetting, getSetting, nowIso, setSetting, store } from "./db";
import { derivedId, newId } from "./ids";
import { bytesOf, getItem, hasHtml, LIBRARY_TABLES, readFile, readHtml, removeItem, saveHtml, type LibraryItem } from "./library";
import { notifyTablesChanged } from "./live";
import { chatJson, errorMessage } from "./openrouter";
import {
  AudioEventSchema,
  ListeningRowSchema,
  LocalSpeechTestResultSchema,
  LocalTtsEventSchema,
  LocalTtsStatusSchema,
  parseCommandFlag,
  parseRecording,
  parseSqlRow,
  parseSqlRows,
  PieceRowSchema,
  RecordingMadeSchema,
  type ChapterMade,
  StudioSnapshotSchema,
  type LocalSpeechTestResult,
  type LocalTtsStatus,
  type Provenance,
  type Recording,
  type Script,
  type StudioScriptMode,
  type StudioSnapshot,
  type TocEntry,
} from "./schemas";
import { SETTING_KEYS } from "./settings";
import { summaryItemId, summaryRecordingId, summaryToc, summaryToHtml, withSummaryChapterKeys } from "./summaryHtml";
import { getSyncStatus } from "./sync";

export const AUDIO_TABLES = ["recordings", "recording_pieces", "recording_files", "listening"];

// Spec: AUD-5
export const SPEECH_MODEL_KEY = "speech_model";
export const VOICE_KEY = "speech_voice";
export const SCRIPT_MODEL_KEY = "audio_script_model";

export async function getSpeechModel(): Promise<string> {
  return (await getSetting(SPEECH_MODEL_KEY)) || DEFAULT_SPEECH_MODEL;
}
export async function getVoice(): Promise<string> {
  return (await getSetting(VOICE_KEY)) || DEFAULT_VOICE;
}
export async function getScriptModel(): Promise<string> {
  return (await getSetting(SCRIPT_MODEL_KEY)) || DEFAULT_SCRIPT_MODEL;
}
export async function saveAudioSetting(key: string, value: string): Promise<void> {
  await setSetting(key, value);
  notifyTablesChanged(["settings"]);
}

export interface LocalTtsConfig {
  enabled: boolean;
  instruct: string;
}

// Spec: AUD-5
/** Reads this computer's on-device Qwen3-TTS settings (never synced). */
export async function getLocalTtsConfig(): Promise<LocalTtsConfig> {
  const [enabled, instruct] = await Promise.all([
    getSetting(SETTING_KEYS.localTtsEnabled),
    getSetting(SETTING_KEYS.localTtsInstruct),
  ]);
  return {
    enabled: enabled === "1" || enabled === "true",
    instruct: instruct ?? DEFAULT_LOCAL_TTS_INSTRUCT,
  };
}

// Spec: AUD-5
/** Saves this computer's on-device Qwen3-TTS settings (device-local; never synced). */
export async function saveLocalTtsConfig(cfg: LocalTtsConfig): Promise<void> {
  const trimmed = cfg.instruct.trim();
  await Promise.all([
    cfg.enabled ? setSetting(SETTING_KEYS.localTtsEnabled, "1") : deleteSetting(SETTING_KEYS.localTtsEnabled),
    trimmed ? setSetting(SETTING_KEYS.localTtsInstruct, trimmed) : deleteSetting(SETTING_KEYS.localTtsInstruct),
  ]);
}

let localTtsState: LocalTtsStatus | null = null;
let localTtsProblem: string | null = null;
const localTtsWatchers = new Set<() => void>();
let followingLocalTts = false;

function setLocalTts(next: LocalTtsStatus | null, problem: string | null = localTtsProblem): void {
  localTtsState = next;
  localTtsProblem = problem;
  for (const w of [...localTtsWatchers]) w();
}

export async function localTtsModelStatus(): Promise<LocalTtsStatus> {
  const status = LocalTtsStatusSchema.parse(await invoke("local_tts_model_status"));
  setLocalTts(status);
  return status;
}

function followLocalTts(): void {
  if (followingLocalTts) return;
  followingLocalTts = true;
  void listen("local-tts-model", (e) => {
    const ev = LocalTtsEventSchema.safeParse(e.payload);
    if (!ev.success || !localTtsState) return;
    const problem = ev.data.downloading ? null : (ev.data.error ?? null);
    setLocalTts(
      {
        ...localTtsState,
        received: ev.data.received,
        bytes: ev.data.bytes,
        downloading: ev.data.downloading,
        present: ev.data.present ?? localTtsState.present,
      },
      problem,
    );
  }).catch(() => {
    followingLocalTts = false;
  });
}

// Spec: AUD-5
/** Whether the on-device Qwen3-TTS model is downloaded on this computer, kept current while downloading. */
export function useLocalTtsModel(): { status: LocalTtsStatus | null; problem: string | null } {
  const status = useSyncExternalStore(
    (fn) => {
      localTtsWatchers.add(fn);
      return () => localTtsWatchers.delete(fn);
    },
    () => localTtsState,
  );
  const problem = useSyncExternalStore(
    (fn) => {
      localTtsWatchers.add(fn);
      return () => localTtsWatchers.delete(fn);
    },
    () => localTtsProblem,
  );
  useEffect(() => {
    followLocalTts();
    void localTtsModelStatus().catch(() => undefined);
  }, []);
  return { status, problem };
}

export async function downloadLocalTtsModel(): Promise<void> {
  followLocalTts();
  if (localTtsState) setLocalTts({ ...localTtsState, downloading: true }, null);
  try {
    await invoke("local_tts_model_download");
    await localTtsModelStatus();
  } catch (e) {
    setLocalTts(localTtsState ? { ...localTtsState, downloading: false } : null, messageOf(e));
  }
}

export async function removeLocalTtsModel(): Promise<void> {
  await invoke("local_tts_model_remove");
  await deleteSetting(SETTING_KEYS.localTtsEnabled);
  await localTtsModelStatus();
}

// Spec: AUD-5
/** Speaks a short sample through this computer's built-in Rust Qwen3-TTS engine and returns WAV bytes + timing. */
export async function testLocalSpeech(sample?: string, instruct?: string): Promise<LocalSpeechTestResult> {
  return LocalSpeechTestResultSchema.parse(
    await invoke("audio_test_local_speech", {
      sample: sample?.trim() || null,
      instruct: instruct?.trim() || null,
    }),
  );
}

// Spec: AUD-1
export async function listRecordings(): Promise<Recording[]> {
  return parseSqlRows(await store({ op: "recordings" })).map(parseRecording);
}

export async function getRecording(id: string): Promise<Recording | null> {
  const row = parseSqlRow(await store({ op: "recording", id }));
  return row ? parseRecording(row) : null;
}

async function myDevice(): Promise<string> {
  try {
    return (await getSyncStatus()).deviceId;
  } catch {
    return "this-device";
  }
}

/** Adds a recording (unless it's there: an item's reading may be started on two devices at once). */
async function create(id: string, kind: "verbatim" | "summary", title: string, items: string[], minutes: number | null, voice?: string): Promise<void> {
  const at = nowIso();
  await store({
    op: "add_recording",
    recording: {
      id,
      kind,
      title,
      items: JSON.stringify(items),
      minutes,
      voice: voice ?? (await getVoice()),
      speechModel: await getSpeechModel(),
      device: await myDevice(),
      at,
    },
  });
  notifyTablesChanged(AUDIO_TABLES);
}

// Spec: AUD-2
/** An item's reading's id: derived from the item's, so every device makes the same one. */
export function readingId(itemId: string): Promise<string> {
  return derivedId("recordings", `reading:${itemId}`);
}

// Spec: AUD-2, AUD-4
/** An item's reading (or an AI Summary item's own summary recording), if it has one. */
export async function getReading(itemId: string): Promise<Recording | null> {
  const item = await getItem(itemId);
  const sumRecId = item ? summaryRecordingId(item) : null;
  if (sumRecId) return getRecording(sumRecId);
  return getRecording(await readingId(itemId));
}

// Spec: AUD-2, AUD-4, AUD-15
/**
 * An item's reading, started if it has none (in `voice`, else the voice
 * chosen in Settings), its script prepared. For an AI Summary item, returns
 * its summary recording directly.
 */
export async function startReading(itemId: string, voice?: string): Promise<string> {
  const item = await getItem(itemId);
  if (!item) throw new Error("No such item in the library.");
  const sumRecId = summaryRecordingId(item);
  if (sumRecId) {
    const rec = await getRecording(sumRecId);
    if (!rec) throw new Error("This summary's audio recording is missing.");
    if (rec.script === null) await prepareScript(sumRecId);
    else if (rec.status === "writing") await preparing.get(sumRecId);
    return sumRecId;
  }
  const id = await readingId(itemId);
  if (!(await getRecording(id))) await create(id, "verbatim", item.title, [itemId], null, voice);
  const rec = await getRecording(id);
  if (rec && rec.script === null) await prepareScript(id);
  else if (rec?.status === "writing") await preparing.get(id);
  else await refreshReading(id).catch((e: unknown) => note("warning", "audio", `Preparing a reading again failed: ${errorMessage(e)}`));
  return id;
}

// Spec: AUD-4
/** Where a specific passage (`"C.K.P"`) starts in a recording's timeline, in seconds, or null. */
export async function pieceStart(id: string, pieceSuffix: string): Promise<number | null> {
  const rec = await getRecording(id);
  if (!rec?.script) return null;
  return startOf(timeline(id, rec.script, await recordingPieces(id)), `${id}.${pieceSuffix}`);
}

// Spec: AUD-4, AUD-16
/**
 * Ensures an AI Summary recording has its companion `summary` Library item and
 * clean HTML document in `library_html` (idempotent via deterministic TypeID).
 */
export function ensureSummaryLibraryItem(rec: Recording): Promise<string | null> {
  // One at a time per recording: it's asked for at start, when a summary is
  // written and when its screen opens, and two at once would both find no
  // item and both add it.
  const before = publishing.get(rec.id) ?? Promise.resolve(null);
  const next = before.catch(() => null).then(() => publishSummary(rec));
  publishing.set(rec.id, next);
  void next.finally(() => {
    if (publishing.get(rec.id) === next) publishing.delete(rec.id);
  }).catch(() => undefined);
  return next;
}

const publishing = new Map<string, Promise<string | null>>();

async function publishSummary(rec: Recording): Promise<string | null> {
  if (rec.kind !== "summary" || !rec.script) return null;
  const itemId = await summaryItemId(rec.id);
  const { script, changed } = withSummaryChapterKeys(rec.script);
  if (changed) {
    await store({ op: "set_script", id: rec.id, script: JSON.stringify(script), at: nowIso() });
  }
  const html = summaryToHtml(script);
  const toc = summaryToc(script);
  const existing = await getItem(itemId);
  let touchedLibrary = false;
  if (!existing) {
    const madeDate = rec.provenance?.made ?? rec.createdAt;
    const year = new Date(madeDate).getFullYear();
    await store({
      op: "add_item",
      item: {
        id: itemId,
        kind: "summary",
        title: rec.title,
        authors: "",
        year: Number.isFinite(year) && year > 1900 ? year : null,
        filename: rec.id,
        fileSize: html.length,
        pages: null,
        toc: JSON.stringify(toc),
        arxivId: null,
        addedAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      },
    });
    touchedLibrary = true;
  } else if (existing.title !== rec.title) {
    await store({ op: "retitle", id: itemId, title: rec.title, was: existing.title, at: nowIso() });
    touchedLibrary = true;
  }
  const currentHtml = await readHtml(itemId);
  if (currentHtml !== html) {
    await saveHtml(itemId, html, null);
    touchedLibrary = true;
  }
  if (touchedLibrary) notifyTablesChanged(LIBRARY_TABLES);
  return itemId;
}

// Spec: AUD-4, AUD-16
/** Every AI Summary generated from `sourceItemId` (newest first). */
export async function summariesForItem(sourceItemId: string): Promise<{ recordingId: string; itemId: string; title: string }[]> {
  const all = await listRecordings();
  const matching = all.filter(
    (r) =>
      r.kind === "summary" &&
      r.script !== null &&
      (r.items.includes(sourceItemId) || (r.provenance?.sources.some((s) => s.itemId === sourceItemId) ?? false)),
  );
  return Promise.all(
    matching.map(async (r) => ({
      recordingId: r.id,
      itemId: await summaryItemId(r.id),
      title: r.title,
    })),
  );
}

/**
 * A reading's script from its item's sections, cut into chunks for the
 * script model; a chunk `before` has written already (the same source) keeps
 * what was written, and the model that wrote it.
 */
function scriptOf(sources: readonly SourceChapter[], before: Script | null): Script {
  const written = new Map<string, { passages: string[]; model?: string }>();
  for (const ch of before?.chapters ?? []) {
    for (const k of ch.chunks ?? []) if (k.source !== undefined && k.passages) written.set(k.source, { passages: k.passages, ...(k.model ? { model: k.model } : {}) });
  }
  return {
    chapters: sources.map((s) => ({
      title: s.title,
      key: s.key,
      chunks: cut(`${s.title}\n\n${s.text}`, MAX_SCRIPT_CHUNK).map((source) => {
        const w = written.get(source);
        return { source, passages: w?.passages ?? null, ...(w?.model ? { model: w.model } : {}) };
      }),
    })),
  };
}

// Spec: AUD-17
/**
 * Prepares a reading again from its item's text when what it was prepared
 * from has changed (a fresher HTML version, a better way of reading it into
 * chapters); Rust lays the reading over it, keeping what was made of what
 * didn't change. Whether it changed.
 */
export async function refreshReading(id: string): Promise<boolean> {
  const rec = await getRecording(id);
  const itemId = rec?.items[0];
  if (!rec?.script || rec.kind !== "verbatim" || rec.durationSeconds !== null || rec.status === "writing" || !itemId) return false;
  const item = await getItem(itemId);
  if (!item) return false;
  const script = scriptOf((await htmlChapters(item, null)) ?? (await pdfChapters(item, null)), rec.script);
  const shape = (s: Script) => JSON.stringify(s.chapters.map((c) => [c.title, c.key ?? null, (c.chunks ?? []).map((k) => k.source ?? null)]));
  if (shape(script) === shape(rec.script)) return false;
  await invoke("audio_reshape", { id, script: JSON.stringify(script) });
  note("info", "audio", `“${rec.title}” was prepared again from its text`);
  notifyTablesChanged(AUDIO_TABLES);
  return true;
}

// Spec: AUD-18
/** Makes a chapter of a recording (by its place in the script), all of it, now. */
export async function makeChapter(id: string, chapter: number): Promise<void> {
  await invoke("audio_make_chapter", { id, chapter });
  notifyTablesChanged(["recording_pieces", "recordings"]);
}

// Spec: AUD-18
/** Makes multiple chapters of a recording (e.g. a parent chapter and all its subsections), all of them, now. */
export async function makeChapters(id: string, chapters: readonly number[]): Promise<void> {
  if (chapters.length === 0) return;
  if (chapters.length === 1 && chapters[0] !== undefined) {
    return makeChapter(id, chapters[0]);
  }
  await invoke("audio_make_chapters", { id, chapters: [...chapters] });
  notifyTablesChanged(["recording_pieces", "recordings"]);
}

// ---------------------------------------------------------------------------
// Audio Studio queue (AUD-21): device-local persistent batch production
// ---------------------------------------------------------------------------

let studioState: StudioSnapshot | null = null;
const studioWatchers = new Set<() => void>();
let followingStudio = false;

function setStudio(next: StudioSnapshot): void {
  studioState = next;
  for (const w of [...studioWatchers]) w();
}

function followStudio(): void {
  if (followingStudio) return;
  followingStudio = true;
  void listen("audio-studio", (e) => {
    const parsed = StudioSnapshotSchema.safeParse(e.payload);
    if (parsed.success) setStudio(parsed.data);
  }).catch(() => {
    followingStudio = false;
  });
}

export async function studioStatus(): Promise<StudioSnapshot> {
  const snap = StudioSnapshotSchema.parse(await invoke("audio_studio_status"));
  setStudio(snap);
  return snap;
}

// Spec: AUD-21
/** Live Audio Studio production queue state for this device. */
export function useStudio(): StudioSnapshot | null {
  const snap = useSyncExternalStore(
    (fn) => {
      studioWatchers.add(fn);
      return () => studioWatchers.delete(fn);
    },
    () => studioState,
  );
  useEffect(() => {
    followStudio();
    void studioStatus().catch(() => undefined);
  }, []);
  return snap;
}

export async function enqueueStudioJob(args: {
  recordingId: string;
  itemId: string;
  title: string;
  chapters: readonly number[];
  mode: StudioScriptMode;
}): Promise<StudioSnapshot> {
  followStudio();
  const snap = StudioSnapshotSchema.parse(
    await invoke("audio_studio_enqueue", {
      recordingId: args.recordingId,
      itemId: args.itemId,
      title: args.title,
      chapters: [...args.chapters],
      mode: args.mode,
    }),
  );
  setStudio(snap);
  notifyTablesChanged(["recordings"]);
  return snap;
}

export async function setStudioPaused(paused: boolean): Promise<StudioSnapshot> {
  const snap = StudioSnapshotSchema.parse(await invoke("audio_studio_pause", { paused }));
  setStudio(snap);
  return snap;
}

export async function removeStudioJob(recordingId: string): Promise<StudioSnapshot> {
  const snap = StudioSnapshotSchema.parse(await invoke("audio_studio_remove", { recordingId }));
  setStudio(snap);
  return snap;
}

export async function reorderStudioJob(recordingId: string, delta: number): Promise<StudioSnapshot> {
  const snap = StudioSnapshotSchema.parse(await invoke("audio_studio_reorder", { recordingId, delta }));
  setStudio(snap);
  return snap;
}

export async function retryStudioJob(recordingId: string): Promise<StudioSnapshot> {
  const snap = StudioSnapshotSchema.parse(await invoke("audio_studio_retry", { recordingId }));
  setStudio(snap);
  return snap;
}

export async function clearDoneStudioJobs(): Promise<StudioSnapshot> {
  const snap = StudioSnapshotSchema.parse(await invoke("audio_studio_clear_done"));
  setStudio(snap);
  return snap;
}

// Spec: AUD-2
/** Where a section of an item starts in its reading, in seconds, by its key or else its title; null if it isn't one of its chapters. */
export async function sectionStart(id: string, sectionKey: string, title?: string): Promise<number | null> {
  const rec = await getRecording(id);
  if (!rec?.script) return null;
  let c = rec.script.chapters.findIndex((ch) => ch.key === sectionKey);
  if (c < 0 && title !== undefined) c = rec.script.chapters.findIndex((ch) => titleWords(ch.title) === titleWords(title));
  if (c < 0) return null;
  return timeline(id, rec.script, await recordingPieces(id)).slots.find((s) => s.chapter === c)?.start ?? null;
}

// Spec: AUD-15
/** Reads a reading in another voice: what was spoken goes; its prepared text, and where it was left, stay. */
export async function readInVoice(id: string, voice: string): Promise<void> {
  await invoke("audio_forget", { id }).catch(() => undefined);
  await store({ op: "revoice", id, voice, speechModel: await getSpeechModel(), at: nowIso() });
  notifyTablesChanged(AUDIO_TABLES);
}

// Spec: AUD-4
export async function recordSummary(itemIds: string[], minutes: number): Promise<string> {
  const items = (await Promise.all(itemIds.map(getItem))).filter((i): i is LibraryItem => i !== null);
  if (items.length === 0) throw new Error("Choose a paper or book to summarize.");
  const title = items.length === 1 ? `Summary: ${items[0]?.title ?? ""}` : `Summary of ${items.length} works`;
  const id = newId("recordings");
  await create(id, "summary", title, items.map((i) => i.id), minutes);
  void prepareScript(id);
  return id;
}

// ---------------------------------------------------------------------------
// The text to read: an item's sections, from its HTML version or its PDF
// ---------------------------------------------------------------------------

interface SourceChapter {
  title: string;
  text: string;
  /** The item's section it is: `html:<anchor>`, `toc:<i>`, or `front`. */
  key: string;
}

interface Flat {
  entry: TocEntry;
  depth: number;
}

function flatten(entries: readonly TocEntry[], depth = 0, out: Flat[] = []): Flat[] {
  for (const entry of entries) {
    out.push({ entry, depth });
    flatten(entry.children, depth + 1, out);
  }
  return out;
}

/** The entries a recording covers: all (the bibliography left out), or one and those within it. */
function scope(flat: readonly Flat[], from: number | null): Flat[] {
  if (from === null) {
    const out: Flat[] = [];
    let skipping: number | null = null;
    for (const f of flat) {
      if (skipping !== null && f.depth > skipping) continue;
      skipping = null;
      // Spec: AUD-3
      if (isBibliography(f.entry.title)) {
        skipping = f.depth;
        continue;
      }
      out.push(f);
    }
    return out;
  }
  const first = flat[from];
  if (!first) return [];
  const out = [first];
  for (const f of flat.slice(from + 1)) {
    if (f.depth <= first.depth) break;
    out.push(f);
  }
  return out;
}

// Spec: AUD-2, AUD-3
/**
 * The sections of an item's HTML version a recording reads, each without
 * the sections within it: a `section` element's own text, or, where the
 * sections are only headings (a blog post, an HTML file), a heading and what
 * follows it up to the next. The front matter comes first, without authors.
 */
async function htmlChapters(item: LibraryItem, section: string | null): Promise<SourceChapter[] | null> {
  const html = await readHtml(item.id);
  if (html === null) return null;
  const { between, hasSections, sanitizePaper, sectionsOf, textOf, withoutAuthors } = await import("./paperHtml");
  const root = new DOMParser().parseFromString(sanitizePaper(html), "text/html").body;
  const flat = flatten(sectionsOf(root));
  const anchor = section?.startsWith("html:") ? section.slice(5) : null;
  const from = anchor === null ? null : flat.findIndex((f) => f.entry.anchor === anchor);
  const sectioned = hasSections(root);
  const at = (f: Flat | undefined): Element | null => (f?.entry.anchor ? root.querySelector(`[id="${CSS.escape(f.entry.anchor)}"]`) : null);
  const chapters: SourceChapter[] = [];
  const own = (f: Flat): string => {
    const el = at(f);
    if (!el) return "";
    if (!sectioned) return textOf(between(root, el, at(flat[flat.indexOf(f) + 1])));
    const copy = el.cloneNode(true);
    if (!(copy instanceof Element)) return "";
    for (const nested of copy.querySelectorAll("section[id]")) nested.remove();
    return textOf(copy);
  };
  if (from === null) {
    // What comes before the first section: the title and the abstract, or a post's opening.
    let front: Element | null = null;
    if (sectioned) {
      const copy = root.cloneNode(true);
      if (copy instanceof Element) {
        for (const s of copy.querySelectorAll("section[id]")) s.remove();
        front = copy;
      }
    } else {
      front = between(root, null, at(flat[0]));
    }
    if (front) {
      // Spec: AUD-3
      withoutAuthors(front);
      const text = textOf(front);
      if (text.trim()) chapters.push({ title: item.title, text, key: "front" });
    }
  }
  for (const f of scope(flat, from === -1 ? null : from)) {
    if (f.entry.anchor && at(f)) chapters.push({ title: f.entry.title, text: own(f), key: `html:${f.entry.anchor}` });
  }
  return chapters;
}

/** The sections of an item's PDF a recording reads, by its contents' pages (and titles, where a section starts mid-page). */
async function pdfChapters(item: LibraryItem, section: string | null): Promise<SourceChapter[]> {
  const { openPdf } = await import("./pdf");
  const pdf = await openPdf(await readFile(item.id));
  const pages: string[] = [];
  try {
    for (let i = 1; i <= pdf.doc.numPages; i++) {
      const content = await (await pdf.doc.getPage(i)).getTextContent();
      pages.push(content.items.map((t) => ("str" in t ? t.str + (t.hasEOL ? "\n" : " ") : "")).join(""));
    }
  } finally {
    pdf.close();
  }
  const flat = flatten(item.toc ?? []).filter((f) => f.entry.page !== null);
  if (flat.length === 0) {
    // Long outline-less books split into navigable 10-page sections so Studio can select, pause, and resume cleanly.
    const PAGES_PER_SECTION = 10;
    if (pages.length > 15) {
      const out: SourceChapter[] = [];
      for (let start = 0; start < pages.length; start += PAGES_PER_SECTION) {
        const end = Math.min(pages.length, start + PAGES_PER_SECTION);
        const text = pages.slice(start, end).join("\n\n").trim();
        if (text) {
          out.push({ title: `Pages ${start + 1}–${end}`, text, key: `pages:${start + 1}-${end}` });
        }
      }
      if (out.length > 0) return out;
    }
    return [{ title: item.title, text: pages.join("\n\n"), key: "front" }];
  }
  const index = section?.startsWith("toc:") ? Number(section.slice(4)) : null;
  const chosen = scope(flat, index !== null && Number.isInteger(index) ? index : null);
  const textOf = (f: Flat): string => {
    const at = flat.indexOf(f);
    const next = flat[at + 1];
    const start = (f.entry.page ?? 1) - 1;
    const end = next?.entry.page ? next.entry.page - 1 : pages.length - 1;
    const joined = pages.slice(start, Math.max(start, end) + 1).join("\n\n");
    // Preserve paragraph breaks (`\n\n`) while slicing from this title up to the next section's title.
    return slicePreservingParagraphs(joined, f.entry.title, next?.entry.title);
  };
  const chapters: SourceChapter[] = [];
  if (index === null) {
    const first = flat[0];
    const front = first?.entry.page ? pages.slice(0, first.entry.page).join("\n\n") : "";
    const text = first ? slicePreservingParagraphs(front, "", first.entry.title) : "";
    // Only keep front matter if `first.entry.title` was actually found inside `front`.
    if (first && text && text.length < front.trim().length) {
      chapters.push({ title: item.title, text, key: "front" });
    }
  }
  for (const f of chosen) chapters.push({ title: f.entry.title, text: textOf(f), key: `toc:${flat.indexOf(f)}` });
  return chapters;
}

/** An item's whole text, for a summary: its HTML version's, or its PDF's; and which it was. */
async function wholeText(item: LibraryItem, budget: number): Promise<{ text: string; from: "html" | "pdf" }> {
  const html = await readHtml(item.id);
  if (html !== null) {
    const { sanitizePaper, textOf, withoutAuthors } = await import("./paperHtml");
    const body = new DOMParser().parseFromString(sanitizePaper(html), "text/html").body;
    // Spec: AUD-4
    withoutAuthors(body);
    return { text: textOf(body).slice(0, budget), from: "html" };
  }
  return { text: (await pdfChapters(item, null)).map((c) => `${c.title}\n\n${c.text}`).join("\n\n").slice(0, budget), from: "pdf" };
}

// ---------------------------------------------------------------------------
// Preparing the script; then Rust makes it as it's listened to
// ---------------------------------------------------------------------------

/** What a summary can read of its sources in all, in characters. */
const SUMMARY_BUDGET = 90_000;

/** Scripts being prepared, to wait for. */
const preparing = new Map<string, Promise<void>>();

async function fail(id: string, message: string): Promise<void> {
  await store({ op: "recording_failed", id, error: message, at: nowIso() });
  notifyTablesChanged(["recordings"]);
}

// Spec: AUD-3, AUD-4, AUD-6
/**
 * Prepares a recording's script: a verbatim recording's text, by its
 * sections, cut into chunks the script model writes as they're reached (in
 * Rust); a summary written whole, here. Then it's made as it's listened to.
 */
export function prepareScript(id: string): Promise<void> {
  const running = preparing.get(id);
  if (running) return running;
  const p = prepare(id).finally(() => preparing.delete(id));
  preparing.set(id, p);
  return p;
}

async function prepare(id: string): Promise<void> {
  try {
    const rec = await getRecording(id);
    if (!rec) return;
    // Spec: WORK-1, DIAG-1
    await asWork("audio", `Writing the script for “${rec.title}”`, async () => {
      const items = (await Promise.all(rec.items.map(getItem))).filter((i): i is LibraryItem => i !== null);
      if (items.length === 0) throw new Error("Its papers are no longer in the library.");
      await store({ op: "recording_writing", id, at: nowIso() });
      let script: Script;
      if (rec.kind === "summary") {
        const key = await getApiKey();
        if (!key) throw new Error("There's no OpenRouter key (Settings → AI and models).");
        const budget = Math.floor(SUMMARY_BUDGET / items.length);
        // Spec: AUD-4
        // What they say, not who wrote them: no authors go to the model.
        const texts = await Promise.all(items.map((i) => wholeText(i, budget)));
        const works = items.map((i, n) => `Work ${n + 1}: "${i.title}"${i.year ? ` (${i.year})` : ""}\n\n${texts[n]?.text ?? ""}`);
        const model = await getScriptModel();
        const instructions = summaryPrompt(rec.minutes ?? 15);
        const raw = await chatJson(key, model, [{ role: "system", content: instructions }, { role: "user", content: works.join("\n\n---\n\n") }], SUMMARY_FORMAT, {
          feature: "audio_script",
        });
        // Spec: AUD-16
        const provenance: Provenance = {
          made: nowIso(),
          device: await myDevice(),
          scriptModel: model,
          instructions,
          minutes: rec.minutes,
          speechModel: rec.speechModel,
          voice: rec.voice,
          sources: items.map((i, n) => ({ itemId: i.id, title: i.title, year: i.year, text: texts[n]?.from ?? "pdf", characters: texts[n]?.text.length ?? 0 })),
        };
        await store({ op: "set_provenance", id, provenance: JSON.stringify(provenance) });
        const summary = parseSummary(raw);
        if (summary.chapters.length === 0) throw new Error("The script model wrote nothing to read.");
        script = withSummaryChapterKeys({
          chapters: summary.chapters.map((c) => ({ title: c.title, chunks: [{ passages: passages(c.paragraphs) }] })),
        }).script;
        if (summary.title) await store({ op: "set_recording_title", id, title: summary.title });
      } else {
        const item = items[0];
        if (!item) throw new Error("Its paper is no longer in the library.");
        script = scriptOf((await htmlChapters(item, rec.section)) ?? (await pdfChapters(item, rec.section)), null);
        if (script.chapters.every((c) => (c.chunks ?? []).length === 0)) throw new Error("There's no text to read in it.");
      }
      await store({ op: "set_script", id, script: JSON.stringify(script), at: nowIso() });
      if (rec.kind === "summary") {
        const updated = await getRecording(id);
        if (updated) await ensureSummaryLibraryItem(updated);
      }
      notifyTablesChanged(["recordings"]);
    });
  } catch (e) {
    await fail(id, errorMessage(e));
  } finally {
    preparing.delete(id);
  }
}

// Spec: AUD-6
/** The listener is at `piece` of a recording (its start when null): Rust makes `audio.lead` ahead of there. */
export function listenAt(id: string, piece: string | null, speed?: number): void {
  void invoke("audio_listen", { id, piece, speed: speed ?? null })
    // What's made arrives as `audio-piece`; anything made before the answer is looked for now.
    .then(() => notifyTablesChanged(["recording_pieces"]))
    .catch((e: unknown) => note("warning", "audio", `Couldn't ask for a recording to be made ahead: ${errorMessage(e)}`));
}

// Spec: AUD-13
/** Makes the rest of a recording at once, on this device. */
export async function makeAll(id: string): Promise<void> {
  await invoke("audio_make_all", { id });
  notifyTablesChanged(["recordings"]);
}

// Spec: AUD-6
/** Tries a recording that failed again: its script, if that's what failed; else what was being made. */
export async function retryRecording(rec: Recording): Promise<void> {
  if (rec.script === null) return prepareScript(rec.id);
  note("info", "audio", `Trying “${rec.title}” again, from what was already made`);
  if (rec.status === "failed") return makeAll(rec.id);
  listenAt(rec.id, null);
}

// Spec: APP-12
/** Removes only the recording row and its audio pieces (used when deleting a companion Library summary item). */
export async function removeRecordingOnly(id: string): Promise<void> {
  await invoke("audio_forget", { id }).catch(() => undefined);
  await store({ op: "remove_recording", id });
  notifyTablesChanged(AUDIO_TABLES);
}

// Spec: APP-12
export async function removeRecording(id: string): Promise<void> {
  const rec = await getRecording(id);
  await removeRecordingOnly(id);
  if (rec?.kind === "summary") {
    const itemId = await summaryItemId(id);
    if (await getItem(itemId)) await removeItem(itemId);
  }
}

// Spec: AUD-7
/** Whether this device has a recording made before as one file (it may still be on its way). */
export async function hasAudio(id: string): Promise<boolean> {
  return parseCommandFlag(await store({ op: "has_recording_file", id }));
}

export async function recordingAudio(id: string): Promise<Uint8Array> {
  return bytesOf(z.string().parse(await invoke("audio_read", { id })));
}

// Spec: AUD-6, AUD-7
/** The pieces of a recording this device has: id → seconds. */
export async function recordingPieces(id: string): Promise<Map<string, number>> {
  // Pieces kept aside for a chunk to be written again (AUD-17) aren't in its timeline.
  const rows = z.array(PieceRowSchema).parse(await store({ op: "pieces", id }));
  return new Map(rows.map((r) => [r.id, r.seconds]));
}

// Spec: AUD-22
/** Every recording's chapters, as its bar shows them: recording id → its chapters. */
export async function recordingsMade(): Promise<Map<string, ChapterMade[]>> {
  const rows = z.array(RecordingMadeSchema).parse(await store({ op: "recordings_made" }));
  return new Map(rows.map((r) => [r.recording_id, r.chapters]));
}

/** A piece's audio. */
export async function pieceAudio(pieceId: string): Promise<Uint8Array> {
  return bytesOf(z.string().parse(await invoke("audio_piece", { id: pieceId })));
}

// Spec: AUD-9
/** Where a recording was left: seconds into its piece, or into the recording when it's one file. */
export async function getListening(id: string): Promise<{ position: number; piece: string | null } | null> {
  return ListeningRowSchema.nullable().parse(await store({ op: "listening", id }));
}

export async function saveListening(id: string, position: number, piece: string | null): Promise<void> {
  await store({ op: "save_listening", id, position, piece, at: nowIso() });
}

/** On start: this device's recordings whose script was being prepared carry on (Rust carries on with those being made at once). */
export async function resumeRecordings(): Promise<void> {
  const me = await myDevice();
  const all = await listRecordings();
  for (const r of all) if (r.status === "writing" && r.device === me) void prepareScript(r.id);
  await adoptEarlier(all).catch((e: unknown) => note("warning", "audio", `Taking earlier recordings into their readings failed: ${errorMessage(e)}`));
  // Spec: AUD-4
  // Existing summary recordings become AI Summary documents in the library automatically.
  for (const r of all) {
    if (r.kind === "summary" && r.script) {
      await ensureSummaryLibraryItem(r).catch((e: unknown) => note("warning", "audio", `Publishing summary “${r.title}” to the library failed: ${errorMessage(e)}`));
    }
  }
  // Spec: AUD-17
  // Readings of HTML versions follow their text (reading a PDF again costs more: that's done when one is listened to).
  for (const r of await listRecordings()) {
    const item = r.items[0];
    if (r.kind !== "verbatim" || r.durationSeconds !== null || !item || !(await hasHtml(item))) continue;
    await refreshReading(r.id).catch((e: unknown) => note("warning", "audio", `Preparing “${r.title}” again failed: ${errorMessage(e)}`));
  }
}

// Spec: AUD-14
/**
 * An item's recordings from before it had one reading (a section, the whole
 * of it) become part of its reading, in the voice of the latest of them:
 * what they made is taken in (in Rust), and they go. Recordings made at once
 * as one file stay as they are.
 */
async function adoptEarlier(all: readonly Recording[]): Promise<void> {
  const byItem = new Map<string, Recording[]>();
  for (const r of all) {
    const item = r.items[0];
    if (r.kind !== "verbatim" || r.durationSeconds !== null || r.items.length !== 1 || !item) continue;
    if (r.id === (await readingId(item))) continue;
    byItem.set(item, [...(byItem.get(item) ?? []), r]);
  }
  for (const [item, earlier] of byItem) {
    const latest = earlier.reduce((a, b) => (a.createdAt > b.createdAt ? a : b));
    const reading = await startReading(item, latest.voice).catch(() => null);
    if (!reading) continue;
    await invoke("audio_adopt", { reading, old: earlier.map((r) => r.id) });
    notifyTablesChanged(AUDIO_TABLES);
  }
}

/** What Rust makes refreshes what shows recordings. */
export function followAudio(): void {
  const refresh = (payload: unknown) => {
    if (AudioEventSchema.safeParse(payload).success) notifyTablesChanged(["recordings", "recording_pieces", "recording_files"]);
  };
  void listen("audio-progress", (e) => refresh(e.payload)).catch(() => undefined);
  void listen("audio-changed", (e) => refresh(e.payload)).catch(() => undefined);
  void listen("audio-piece", (e) => refresh(e.payload)).catch(() => undefined);
}

/** An item's sections a recording can cover, as the record dialog offers them. */
export async function recordableSections(item: LibraryItem): Promise<{ key: string; title: string; depth: number }[]> {
  const html = await readHtml(item.id);
  if (html !== null) {
    const { sanitizePaper, sectionsOf } = await import("./paperHtml");
    const toc = sectionsOf(new DOMParser().parseFromString(sanitizePaper(html), "text/html").body);
    return flatten(toc).flatMap((f) => (f.entry.anchor ? [{ key: `html:${f.entry.anchor}`, title: f.entry.title, depth: f.depth }] : []));
  }
  return flatten(item.toc ?? [])
    .filter((f) => f.entry.page !== null)
    .map((f, i) => ({ key: `toc:${i}`, title: f.entry.title, depth: f.depth }));
}
