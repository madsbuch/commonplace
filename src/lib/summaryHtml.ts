// ---------------------------------------------------------------------------
// Pure model helpers for AI Summary library documents (AUD-4, AUD-16, LIB-1):
// turning a summary's structured script into clean semantic HTML with section
// anchors (`ch-0`, `ch-1`, …) matching the recording's chapter keys (`html:ch-0`)
// and paragraph `data-piece` tags matching `recording_pieces` keys (`0.0.0`).
// ---------------------------------------------------------------------------

import { chunksOf } from "./audioModel";
import { derivedId, parseTypeId } from "./ids";
import type { Script, TocEntry } from "./schemas";

/** Anchor id for chapter `index` of an AI summary HTML document. */
export function summaryChapterAnchor(index: number): string {
  return `ch-${index}`;
}

/** Section key stored on each summary chapter so `Contents` matches `HtmlReader`. */
export function summaryChapterKey(index: number): string {
  return `html:${summaryChapterAnchor(index)}`;
}

/** Deterministic Library item id for a summary recording (sync-safe across devices). */
export function summaryItemId(recordingId: string): Promise<string> {
  return derivedId("library_items", `summary:${recordingId}`);
}

/** Recording id referenced by an AI Summary library item (`filename`), or null. */
export function summaryRecordingId(item: { kind: string; filename: string }): string | null {
  if (item.kind !== "summary") return null;
  return parseTypeId(item.filename)?.prefix === "recording" ? item.filename : null;
}

/** Ensures every chapter of a summary script carries its `html:ch-<index>` key. */
export function withSummaryChapterKeys(script: Script): { script: Script; changed: boolean } {
  let changed = false;
  const chapters = script.chapters.map((ch, i) => {
    const want = summaryChapterKey(i);
    if (ch.key === want) return ch;
    changed = true;
    return { ...ch, key: want };
  });
  return { script: changed ? { ...script, chapters } : script, changed };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Spec: AUD-4
/**
 * Renders a summary's `Script` into clean, readable HTML whose `<section id="ch-N">`
 * elements drive the Library `Contents` ToC and whose `<p data-piece="C.K.P">`
 * paragraphs link one-to-one with `recording_pieces` for live highlight and click-to-play.
 */
export function summaryToHtml(script: Script): string {
  const sections = script.chapters.map((ch, c) => {
    const anchor = summaryChapterAnchor(c);
    const body = chunksOf(ch)
      .flatMap((chunk, k) =>
        (chunk.passages ?? []).flatMap((text, p) => {
          const clean = text.trim();
          if (!clean) return [];
          return [`<p data-piece="${c}.${k}.${p}">${escapeHtml(clean)}</p>`];
        }),
      )
      .join("\n");
    return `<section id="${anchor}">\n<h2>${escapeHtml(ch.title)}</h2>\n${body}\n</section>`;
  });
  return `<article class="summary-document">\n${sections.join("\n")}\n</article>`;
}

/** Table of contents entries for a summary's chapters (matches `summaryToHtml`). */
export function summaryToc(script: Script): TocEntry[] {
  return script.chapters.map((ch, i) => ({
    title: ch.title,
    page: null,
    anchor: summaryChapterAnchor(i),
    children: [],
  }));
}

/** Extracts the `"C.K.P"` piece suffix from a full piece id (`<recordingId>.C.K.P`), or null. */
export function pieceSuffixOf(recordingId: string, fullPieceId: string | null): string | null {
  if (!fullPieceId) return null;
  const prefix = `${recordingId}.`;
  if (!fullPieceId.startsWith(prefix)) return null;
  const suffix = fullPieceId.slice(prefix.length);
  return /^\d+\.\d+\.\d+$/.test(suffix) ? suffix : null;
}

/** Relative human label for when a recording was last listened to. */
export function lastListenedLabel(iso: string | null, nowMs: number = Date.now()): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "Just listened";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `Listened ${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Listened ${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "Listened yesterday";
  if (days < 14) return `Listened ${days} days ago`;
  return `Listened ${new Date(ms).toLocaleDateString()}`;
}
