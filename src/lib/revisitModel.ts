// ---------------------------------------------------------------------------
// Pure model for inline "revisit later" marks (`??phrase??`, BLK-11, HOME-9):
// input-rule matching, word-at-cursor expansion, context-snippet extraction
// from stored block content, and page title normalisation when promoting a
// marked phrase into a page.
// ---------------------------------------------------------------------------

import { fieldsOf } from "./guards";

/**
 * Matches `??phrase??` at the end of typed input when preceded by start-of-line,
 * whitespace, or an opening bracket/quote, and when `phrase` neither starts nor
 * ends with whitespace or `?` (so `"Why??"`, `"???"`, and URLs with `?` stay plain text).
 */
export const REVISIT_INPUT_PATTERN = /(?:^|[\s([{'"“‘])\?\?([^\s?]|[^\s?][^?\n]*?[^\s?])\?\?$/;

export interface RevisitSnippet {
  /** The marked word or phrase itself. */
  phrase: string;
  /** Surrounding text immediately before `phrase` in the block (with leading `…` if truncated). */
  before: string;
  /** Surrounding text immediately after `phrase` in the block (with trailing `…` if truncated). */
  after: string;
}

export interface RevisitEntry extends RevisitSnippet {
  blockId: string;
  pageId: string;
}

const CONTEXT_BEFORE_CHARS = 48;
const CONTEXT_AFTER_CHARS = 64;

function trimBefore(raw: string, maxChars = CONTEXT_BEFORE_CHARS): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  const tail = collapsed.slice(collapsed.length - maxChars);
  const spaceIdx = tail.indexOf(" ");
  const clean = spaceIdx >= 0 && spaceIdx < 16 ? tail.slice(spaceIdx + 1) : tail;
  return `…${clean}`;
}

function trimAfter(raw: string, maxChars = CONTEXT_AFTER_CHARS): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  const head = collapsed.slice(0, maxChars);
  const spaceIdx = head.lastIndexOf(" ");
  const clean = spaceIdx > maxChars - 18 ? head.slice(0, spaceIdx) : head;
  return `${clean}…`;
}

interface FlatSegment {
  text: string;
  revisit: boolean;
}

function collectSegmentsFromRuns(
  content: unknown,
  resolvePageTitle?: (pageId: string) => string | undefined,
): FlatSegment[] {
  if (!Array.isArray(content)) return [];
  const raw: FlatSegment[] = [];
  const push = (text: string, revisit: boolean) => {
    if (!text) return;
    const prev = raw[raw.length - 1];
    if (prev && prev.revisit === revisit) {
      prev.text += text;
      return;
    }
    raw.push({ text, revisit });
  };

  for (const run of content) {
    const f = fieldsOf(run);
    if (!f) continue;
    const type = typeof f["type"] === "string" ? f["type"] : "";
    if (type === "text") {
      const text = typeof f["text"] === "string" ? f["text"] : "";
      const styles = fieldsOf(f["styles"]);
      const isRevisit = styles?.["revisit"] === true;
      push(text, isRevisit);
    } else if (type === "link") {
      for (const seg of collectSegmentsFromRuns(f["content"], resolvePageTitle)) {
        push(seg.text, seg.revisit);
      }
    } else if (type === "math") {
      const props = fieldsOf(f["props"]);
      const latex = typeof props?.["latex"] === "string" ? props["latex"] : "";
      if (latex) push(`$${latex}$`, false);
    } else if (type === "pageLink") {
      const props = fieldsOf(f["props"]);
      const pageId = typeof props?.["pageId"] === "string" ? props["pageId"] : "";
      push(resolvePageTitle?.(pageId) ?? "page", false);
    } else if (type === "libraryLink") {
      push("@source", false);
    }
  }
  return raw;
}

// Spec: BLK-11, HOME-9
/**
 * Extracts every `revisit`-marked phrase and its surrounding sentence context
 * from a block's stored `content` JSON value (inline run array or 2D table cells).
 */
export function extractRevisitSnippets(
  content: unknown,
  resolvePageTitle?: (pageId: string) => string | undefined,
): RevisitSnippet[] {
  // Table blocks store a 2D array of cell inline-run arrays.
  if (Array.isArray(content) && content.length > 0 && Array.isArray(content[0])) {
    const out: RevisitSnippet[] = [];
    for (const row of content) {
      if (!Array.isArray(row)) continue;
      for (const cell of row) {
        out.push(...extractRevisitSnippets(cell, resolvePageTitle));
      }
    }
    return out;
  }

  const segments = collectSegmentsFromRuns(content, resolvePageTitle);
  if (!segments.some((s) => s.revisit)) return [];

  const fullText = segments.map((s) => s.text).join("");
  const out: RevisitSnippet[] = [];
  let offset = 0;
  for (const seg of segments) {
    const start = offset;
    const end = start + seg.text.length;
    offset = end;
    if (!seg.revisit) continue;
    const phrase = seg.text.trim();
    if (!phrase) continue;
    out.push({
      phrase,
      before: trimBefore(fullText.slice(0, start)),
      after: trimAfter(fullText.slice(end)),
    });
  }
  return out;
}

// Spec: BLK-11
/** Finds the `[start, end]` character offsets of the word touching `offset` inside `line`, or `null` on whitespace/punctuation. */
export function wordRangeAtOffset(line: string, offset: number): { start: number; end: number } | null {
  if (!line || offset < 0 || offset > line.length) return null;
  const isWordChar = (ch: string | undefined): boolean => Boolean(ch && /[\p{L}\p{N}_'-]/u.test(ch));
  let probe = offset;
  if (!isWordChar(line[probe])) {
    if (probe > 0 && isWordChar(line[probe - 1])) probe -= 1;
    else return null;
  }
  let start = probe;
  while (start > 0 && isWordChar(line[start - 1])) start -= 1;
  let end = probe + 1;
  while (end < line.length && isWordChar(line[end])) end += 1;
  return start < end ? { start, end } : null;
}

// Spec: BLK-11
/** Formats a marked phrase into a clean page title (capitalising the first letter if all-lowercase, keeping existing capitals/acronyms). */
export function pageTitleForRevisitPhrase(phrase: string): string {
  const clean = phrase.replace(/\s+/g, " ").trim();
  if (!clean) return "Untitled";
  const first = clean[0];
  if (!first) return "Untitled";
  // Preserve explicit casing like "BPE" or "kl divergence -> KL..." if user already capitalized anything; capitalise leading lowercase letter.
  if (first === first.toLowerCase() && first !== first.toUpperCase()) {
    return first.toUpperCase() + clean.slice(1);
  }
  return clean;
}

/** Finds an existing live page whose title matches `phrase` case-insensitively. */
export function findMatchingPageByTitle(
  titles: ReadonlyMap<string, string>,
  phrase: string,
): { pageId: string; title: string } | null {
  const target = phrase.replace(/\s+/g, " ").trim().toLowerCase();
  if (!target) return null;
  for (const [pageId, title] of titles) {
    if (title.replace(/\s+/g, " ").trim().toLowerCase() === target) {
      return { pageId, title };
    }
  }
  return null;
}
