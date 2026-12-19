import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { LocalSpeechTestResultSchema, LocalTtsStatusSchema, StudioSnapshotSchema, type Script, type TocEntry } from "../src/lib/schemas";
import { DEVICE_SETTING_KEYS, SETTING_KEYS } from "../src/lib/settings";
import {
  lastListenedLabel,
  pieceSuffixOf,
  summaryChapterAnchor,
  summaryChapterKey,
  summaryItemId,
  summaryRecordingId,
  summaryToc,
  summaryToHtml,
  withSummaryChapterKeys,
} from "../src/lib/summaryHtml";
import {
  beginningEntry,
  buildStudioChapterTree,
  chapterAt,
  CHARS_PER_SECOND,
  clock,
  cut,
  DEFAULT_LOCAL_TTS_INSTRUCT,
  estimateOpusBytes,
  formatDurationRough,
  formatModelBytes,
  isBibliography,
  isSkippableBookSection,
  listenEntries,
  LOCAL_TTS_MODEL,
  LOCAL_TTS_PRESETS,
  MAX_PASSAGE,
  parseSummary,
  passages,
  pieceId,
  slicePreservingParagraphs,
  slotAt,
  startOf,
  subtreeChapterIndices,
  summaryPrompt,
  timeline,
  timeOfFragment,
  titleWords,
  VOICES,
  barParts,
  madeOfAll,
} from "../src/lib/audioModel";

/** What the script model is told for a verbatim recording: Rust's prompt (src-tauri/src/audio/verbatim.md). */
const VERBATIM_PROMPT = readFileSync(new URL("../src-tauri/src/audio/verbatim.md", import.meta.url), "utf8");

describe("passages for the speech model", () => {
  test("paragraphs stay whole when they fit, and short ones go together", () => {
    expect(cut("One.\n\nTwo.", 100)).toEqual(["One.\n\nTwo."]);
    expect(cut("One.\n\nTwo.", 6)).toEqual(["One.", "Two."]);
  });
  test("long ones are cut at sentences, then words", () => {
    const long = "First sentence here. Second sentence here. Third sentence here.";
    expect(cut(long, 45)).toEqual(["First sentence here. Second sentence here.", "Third sentence here."]);
    expect(cut("a".repeat(5) + " " + "b".repeat(5), 6)).toEqual(["aaaaa", "bbbbb"]);
  });
  test("each paragraph is its own passage, none too long", () => {
    const ps = passages(["Short.", "x ".repeat(1000)]);
    expect(ps[0]).toBe("Short.");
    expect(ps.every((p) => p.length <= MAX_PASSAGE)).toBe(true);
  });
});

// Spec: AUD-3
describe("verbatim recordings", () => {
  test("leave out the bibliography", () => {
    expect(isBibliography("References")).toBe(true);
    expect(isBibliography("7 References")).toBe(true);
    expect(isBibliography("Bibliography")).toBe(true);
    expect(isBibliography("A. References")).toBe(true);
    expect(isBibliography("References to prior work in logic")).toBe(false);
    expect(isBibliography("2.1 Attention")).toBe(false);
  });
});

// Spec: AUD-4
describe("summaries", () => {
  test("ask for the words the length needs", () => {
    expect(summaryPrompt(5)).toContain("About 750 words");
    expect(summaryPrompt(30)).toContain("About 4500 words");
  });
  // Spec: AUD-3, AUD-4
  test("neither a summary nor a reading says who wrote the work", () => {
    expect(summaryPrompt(15)).toContain("never who wrote them");
    expect(VERBATIM_PROMPT).toContain("Drop what isn't read aloud: the authors' names, their institutions");
  });
  test("come back as chapters", () => {
    expect(parseSummary({ title: "Attention", parts: [{ title: "The question", paragraphs: ["Why."] }, { title: "Empty", paragraphs: [] }] })).toEqual({
      title: "Attention",
      chapters: [{ title: "The question", paragraphs: ["Why."] }],
    });
  });
});

describe("the player", () => {
  test("clock times", () => {
    expect(clock(0)).toBe("0:00");
    expect(clock(65.4)).toBe("1:05");
    expect(clock(3729)).toBe("1:02:09");
  });
  test("the chapter playing", () => {
    const chapters = [{ start: 0 }, { start: 10 }, { start: 30 }];
    expect(chapterAt(chapters, 0)).toBe(0);
    expect(chapterAt(chapters, 9.99)).toBe(1);
    expect(chapterAt(chapters, 45)).toBe(2);
  });
  // Spec: AUD-12
  test("the moment in an address", () => {
    expect(timeOfFragment("#t=125.5")).toBe(125.5);
    expect(timeOfFragment("#t=7")).toBe(7);
    expect(timeOfFragment("#page=2")).toBeNull();
  });
  test("thirty voices, each with what it sounds like", () => {
    expect(VOICES.length).toBe(30);
    expect(new Set(VOICES.map((v) => v.name)).size).toBe(30);
  });
});

// Spec: AUD-6, AUD-8
describe("a recording made as it's listened to", () => {
  const script = {
    chapters: [
      { title: "One", chunks: [{ source: "a", passages: ["First passage.", "", "Second."] }, { source: "x".repeat(300), passages: null }] },
      { title: "Two", chunks: [{ source: "c", passages: ["Third."] }] },
    ],
  };

  test("is its passages in order, and its chunks not yet written, each where it starts", () => {
    const tl = timeline("rec", script, new Map([[pieceId("rec", 0, 0, 0), 4]]));
    expect(tl.slots.map((s) => s.id)).toEqual(["rec.0.0.0", "rec.0.0.2", "rec.0.1.0", "rec.1.0.0"]);
    expect(tl.slots.map((s) => s.made)).toEqual([true, false, false, false]);
    expect(tl.slots[2]?.passage).toBeNull();
    // Made: as it is; the rest at the pace of what's made ("First passage." is 14 characters in 4 s).
    expect(tl.slots[1]?.start).toBe(4);
    expect(tl.slots[1]?.seconds).toBeCloseTo(7 / (14 / 4));
    expect(tl.madeSeconds).toBe(4);
    expect(tl.chapters.map((c) => c.title)).toEqual(["One", "Two"]);
    expect(tl.chapters[1]?.start).toBeCloseTo(tl.slots[3]?.start ?? -1);
    expect(tl.duration).toBeCloseTo((tl.slots[3]?.start ?? 0) + (tl.slots[3]?.seconds ?? 0));
  });

  // Spec: AUD-18
  test("each chapter says how much of it is made", () => {
    const none = timeline("rec", script, new Map());
    expect(none.made).toEqual([
      { chapter: 0, key: null, made: 0 },
      { chapter: 1, key: null, made: 0 },
    ]);
    const some = timeline("rec", script, new Map([["rec.0.0.0", 4], ["rec.1.0.0", 1]]));
    expect(some.made[0]?.made).toBeGreaterThan(0);
    expect(some.made[0]?.made).toBeLessThan(1);
    expect(some.made[1]).toEqual({ chapter: 1, key: null, made: 1 });
  });

  test("before any is made, its text gives its length", () => {
    const tl = timeline("rec", script, new Map());
    expect(tl.slots[0]?.seconds).toBeCloseTo(14 / CHARS_PER_SECOND);
    expect(tl.madeSeconds).toBe(0);
  });

  test("a moment is a slot and how far into it; a piece, where it starts", () => {
    const tl = timeline("rec", script, new Map([["rec.0.0.0", 4], ["rec.0.0.2", 2]]));
    expect(slotAt(tl, 0)).toEqual({ index: 0, offset: 0 });
    expect(slotAt(tl, 5)).toEqual({ index: 1, offset: 1 });
    expect(slotAt(tl, 6.5)?.index).toBe(2);
    expect(startOf(tl, "rec.0.0.2")).toBe(4);
    expect(startOf(tl, "rec.9.0.0")).toBeNull();
  });

  test("a recording made before reads as one written chunk a chapter", () => {
    const tl = timeline("old", { chapters: [{ title: "A", paragraphs: ["One.", "Two."] }] }, new Map());
    expect(tl.slots.map((s) => s.id)).toEqual(["old.0.0.0", "old.0.0.1"]);
  });
});

// Spec: AUD-2, AUD-18
describe("listening from an item's contents", () => {
  const entry = (title: string, extra: { anchor?: string; page?: number | null } = {}, children: TocEntry[] = []): TocEntry => ({
    title,
    page: extra.page ?? null,
    ...(extra.anchor ? { anchor: extra.anchor } : {}),
    children,
  });
  const html = [entry("1 Introduction", { anchor: "S1" }), entry("2 Model", { anchor: "S2" }, [entry("2.1 Attention", { anchor: "S2.SS1" })]), entry("References", { anchor: "bib" }, [entry("Further", { anchor: "bib2" })])];

  test("before there's a reading, every section but the bibliography can be listened from", () => {
    expect(listenEntries(html, null, null)).toEqual([
      { key: "html:S1", made: null },
      { key: "html:S2", made: null },
      { key: "html:S2.SS1", made: null },
      null,
      null,
    ]);
    expect(beginningEntry(null, null)).toEqual({ key: "front", made: null });
  });

  test("with a reading, a section is its chapter, by key, with how much of it is made", () => {
    const script = {
      chapters: [
        { title: "Attention", key: "front", chunks: [] },
        { title: "1 Introduction", key: "html:S1", chunks: [] },
        { title: "2 Model", key: "html:S2", chunks: [] },
        { title: "2.1 Attention", key: "html:S2.SS1", chunks: [] },
      ],
    };
    const made = new Map([
      [0, 1],
      [1, 0.5],
    ]);
    expect(listenEntries(html, script, made)).toEqual([{ key: "html:S1", made: 0.5 }, { key: "html:S2", made: 0 }, { key: "html:S2.SS1", made: 0 }, null, null]);
    expect(beginningEntry(script, made)).toEqual({ key: "front", made: 1 });
    expect(beginningEntry({ chapters: [] }, made)).toBeNull();
  });

  test("a PDF's contents beside a reading of the HTML version match by title", () => {
    const pdf = [entry("Introduction", { page: 1 }), entry("2.1. Attention", { page: 3 }), entry("Acknowledgements", { page: 9 })];
    const script = { chapters: [{ title: "1 Introduction", key: "html:S1", chunks: [] }, { title: "2.1 Attention", key: "html:S2.SS1", chunks: [] }] };
    expect(listenEntries(pdf, script, new Map())).toEqual([{ key: "html:S1", made: 0 }, { key: "html:S2.SS1", made: 0 }, null]);
    // A reading of the PDF: its keys count entries with a page.
    expect(listenEntries([entry("Contents"), ...pdf], null, null).map((e) => e?.key ?? null)).toEqual([null, "toc:0", "toc:1", "toc:2"]);
  });

  test("a title's numbering isn't part of it", () => {
    expect(titleWords("2.1 Attention")).toBe("attention");
    expect(titleWords("2.1. Attention")).toBe("attention");
    expect(titleWords("A.1 Proofs")).toBe("proofs");
    expect(titleWords("IV. Results")).toBe("results");
    expect(titleWords("A short note")).toBe("a short note");
    expect(titleWords("Hybrid KV Cache (Global Sharing)")).toBe("hybrid kv cache global sharing");
  });
});

// Spec: AUD-1, AUD-4, AUD-16, LIB-1
describe("AI Summary library documents", () => {
  const script = {
    chapters: [
      { title: "What This Recording Covers", chunks: [{ passages: ["Opening overview.", "Second paragraph with <math> & symbols."] }] },
      { title: "Results on Self-Improvement", chunks: [{ passages: ["Key result one."] }] },
    ],
  };

  test("adds stable html:ch-N chapter keys and generates ToC + paragraph-tagged HTML", () => {
    const first = withSummaryChapterKeys(script);
    expect(first.changed).toBe(true);
    expect(first.script.chapters.map((c) => c.key)).toEqual([summaryChapterKey(0), summaryChapterKey(1)]);
    expect(withSummaryChapterKeys(first.script).changed).toBe(false);

    const html = summaryToHtml(first.script);
    expect(html).toContain(`<section id="${summaryChapterAnchor(0)}">`);
    expect(html).toContain("<h2>What This Recording Covers</h2>");
    expect(html).toContain('<p data-piece="0.0.0">Opening overview.</p>');
    expect(html).toContain('<p data-piece="0.0.1">Second paragraph with &lt;math&gt; &amp; symbols.</p>');
    expect(html).toContain('<section id="ch-1">');
    expect(html).toContain('<p data-piece="1.0.0">Key result one.</p>');

    const toc = summaryToc(first.script);
    expect(toc).toEqual([
      { title: "What This Recording Covers", page: null, anchor: "ch-0", children: [] },
      { title: "Results on Self-Improvement", page: null, anchor: "ch-1", children: [] },
    ]);

    // Contents matching connects every summary chapter directly via html:ch-N.
    const entries = listenEntries(toc, first.script, new Map([[0, 1], [1, 0.4]]));
    expect(entries).toEqual([
      { key: "html:ch-0", made: 1 },
      { key: "html:ch-1", made: 0.4 },
    ]);
  });

  test("derives a deterministic Library item id per summary recording and parses back", async () => {
    const recId = "recording_01h455vb4pex5vsknk084sn02q";
    const a = await summaryItemId(recId);
    const b = await summaryItemId(recId);
    expect(a).toBe(b);
    expect(a.startsWith("lib_")).toBe(true);
    expect(summaryRecordingId({ kind: "summary", filename: recId })).toBe(recId);
    expect(summaryRecordingId({ kind: "paper", filename: recId })).toBeNull();
    expect(summaryRecordingId({ kind: "summary", filename: "not-a-recording" })).toBeNull();
  });

  test("extracts passage suffixes and formats last-listened labels", () => {
    expect(pieceSuffixOf("recording_abc", "recording_abc.2.0.5")).toBe("2.0.5");
    expect(pieceSuffixOf("recording_abc", "recording_other.2.0.5")).toBeNull();
    expect(pieceSuffixOf("recording_abc", null)).toBeNull();

    const now = Date.parse("2026-12-12T16:00:00Z");
    expect(lastListenedLabel("2026-12-12T15:59:30Z", now)).toBe("Just listened");
    expect(lastListenedLabel("2026-12-12T15:45:00Z", now)).toBe("Listened 15 min ago");
    expect(lastListenedLabel("2026-12-12T13:00:00Z", now)).toBe("Listened 3 h ago");
    expect(lastListenedLabel("2026-12-11T12:00:00Z", now)).toBe("Listened yesterday");
    expect(lastListenedLabel(null, now)).toBeNull();
  });

  test("chapter row CSS scopes full-width flex rule to first button so MadeRing never squishes titles", () => {
    const css = readFileSync(new URL("../src/App.css", import.meta.url), "utf8");
    expect(css).not.toMatch(/\.recording-chapters\s+li\s*>\s*button\s*,/);
    expect(css).toContain(".recording-chapters li > button:first-child");
  });

  // Spec: AUD-5, tandem.SYN-15
  test("on-device Qwen3-TTS settings are strictly device-local and schemas/presets are valid", () => {
    expect(DEVICE_SETTING_KEYS.has(SETTING_KEYS.localTtsEnabled)).toBe(true);
    expect(DEVICE_SETTING_KEYS.has(SETTING_KEYS.localTtsInstruct)).toBe(true);
    expect(LOCAL_TTS_MODEL).toContain("Qwen3-TTS");
    expect(DEFAULT_LOCAL_TTS_INSTRUCT.length).toBeGreaterThan(20);
    expect(LOCAL_TTS_PRESETS.length).toBeGreaterThanOrEqual(3);
    expect(formatModelBytes(4_520_159_099)).toBe("4.5 GB");
    expect(formatModelBytes(445_000_000)).toBe("445 MB");
    expect(
      LocalTtsStatusSchema.parse({
        name: LOCAL_TTS_MODEL,
        present: false,
        bytes: 4_520_159_099,
        received: 0,
        downloading: false,
        supported: true,
        accelerator: "cuda",
      }).accelerator,
    ).toBe("cuda");
    expect(
      LocalSpeechTestResultSchema.parse({
        wavBase64: "UklGRg==",
        seconds: 4.2,
        elapsedMs: 2900,
        voice: "cuda",
        model: LOCAL_TTS_MODEL,
      }).model,
    ).toBe(LOCAL_TTS_MODEL);
  });

  // Spec: AUD-21
  test("Audio Studio classifies front/back matter, preserves PDF paragraphs, resolves subtrees, and builds chapter trees", () => {
    expect(isSkippableBookSection("Title", "front")).toBe(true);
    expect(isSkippableBookSection("Table of Contents")).toBe(true);
    expect(isSkippableBookSection("List of Figures")).toBe(true);
    expect(isSkippableBookSection("Index")).toBe(true);
    expect(isSkippableBookSection("Glossary")).toBe(true);
    expect(isSkippableBookSection("Bibliography")).toBe(true);
    expect(isSkippableBookSection("Chapter 1: Foundations")).toBe(false);
    expect(isSkippableBookSection("2.1 Scaled Dot-Product Attention")).toBe(false);

    // Paragraph-preserving slicing keeps \n\n intact while finding headings across arbitrary whitespace.
    const rawPdf = "Header\n\n1   Introduction\nFirst paragraph line one.\n\nSecond paragraph here.\n\n2 Methods\nNext section.";
    const sliced = slicePreservingParagraphs(rawPdf, "1 Introduction", "2 Methods");
    expect(sliced).toContain("\n\nSecond paragraph here.");
    expect(sliced).not.toContain("2 Methods");

    const bookToc: TocEntry[] = [
      {
        title: "Chapter 1 Foundations",
        page: 5,
        children: [
          { title: "1.1 Probability", page: 6, children: [] },
          { title: "1.2 Entropy", page: 12, children: [] },
        ],
      },
      { title: "Chapter 2 Inference", page: 20, children: [] },
      { title: "Index", page: 380, children: [] },
    ];
    const bookScript: Script = {
      chapters: [
        { title: "My Book", key: "front", chunks: [{ source: "Copyright 2026", passages: null }] },
        { title: "Chapter 1 Foundations", key: "toc:0", chunks: [{ source: "Ch1 intro ".repeat(60), passages: null }] },
        { title: "1.1 Probability", key: "toc:1", chunks: [{ source: "Prob text ".repeat(150), passages: ["Prob done."] }] },
        { title: "1.2 Entropy", key: "toc:2", chunks: [{ source: "Ent text ".repeat(120), passages: null }] },
        { title: "Chapter 2 Inference", key: "toc:3", chunks: [{ source: "Inf text ".repeat(180), passages: null }] },
        { title: "Index", key: "toc:4", chunks: [{ source: "A, 12; B, 44", passages: null }] },
      ],
    };

    // Clicking Chapter 1 queues Chapter 1 + 1.1 + 1.2 together, stopping before Chapter 2.
    expect(subtreeChapterIndices(bookToc, bookScript, "toc:0")).toEqual([1, 2, 3]);
    expect(subtreeChapterIndices(bookToc, bookScript, "toc:3")).toEqual([4]);

    const tree = buildStudioChapterTree(bookToc, bookScript, new Map([["rec_1.2.0.0", 20]]), "rec_1");
    expect(tree.map((n) => n.recommended)).toEqual([false, true, true, true, true, false]);
    expect(tree[1]?.subtreeIndices).toEqual([1, 2, 3]);
    expect(tree[2]?.depth).toBe(1);
    expect(tree[2]?.made).toBe(1);

    expect(formatDurationRough(45)).toBe("45 s");
    expect(formatDurationRough(18 * 60)).toBe("18 min");
    expect(formatDurationRough(4 * 3600 + 15 * 60)).toBe("4h 15m");
    expect(estimateOpusBytes(3600)).toBeGreaterThan(10_000_000);

    expect(
      StudioSnapshotSchema.parse({
        paused: false,
        engine: "cuda",
        jobs: [
          {
            recordingId: "rec_1",
            itemId: "lib_1",
            title: "My Book",
            chapters: [1, 2, 3, 4],
            mode: "direct",
            state: "running",
            error: null,
            addedAt: "2026-12-13T08:00:00Z",
            doneChapters: 1,
            totalChapters: 4,
            doneSeconds: 600,
            totalSeconds: 3600,
            progress: 0.25,
            unwrittenChunks: 3,
            activeChapter: "1.2 Entropy",
            rateRt: 2.1,
            etaSeconds: 1428,
          },
        ],
      }).jobs[0]?.mode,
    ).toBe("direct");
  });
});

// Spec: AUD-22
describe("a recording's bar", () => {
  const ch = (title: string, length: number, made: number) => ({ title, length, made });

  test("is a fragment a chapter, as long as it is, made as far as it is", () => {
    expect(barParts([ch("One", 10, 1), ch("Two", 30, 0.5), ch("Empty", 0, 0)])).toEqual([ch("One", 10, 1), ch("Two", 30, 0.5)]);
  });

  test("past the most, neighbouring chapters share a fragment, about as long as each other", () => {
    const many = Array.from({ length: 200 }, (_, i) => ch(`S${i}`, 10, i < 100 ? 1 : 0));
    const parts = barParts(many, 20);
    expect(parts.length).toBe(20);
    expect(parts.every((p) => p.length === 100)).toBe(true);
    expect(parts[0]).toEqual({ title: "S0 – S9", length: 100, made: 1 });
    expect(parts[19]?.made).toBe(0);
    const mixed = barParts([...many.slice(95, 105), ...many.slice(0, 190)], 20);
    expect(mixed[0]?.made).toBe(0.5);
  });

  test("the whole is made only when every chapter is", () => {
    expect(madeOfAll([ch("a", 10, 1), ch("b", 10, 1)])).toBe(1);
    expect(madeOfAll([ch("a", 10, 1), ch("b", 10, 0.995)])).toBe(0.99);
    expect(madeOfAll([ch("a", 30, 1), ch("b", 10, 0)])).toBe(0.75);
    expect(madeOfAll([])).toBe(0);
  });
});
