// ---------------------------------------------------------------------------
// Passages of a library text marked to revisit (LIB-47, HOME-9), without the
// DOM: the text read as one string with its whitespace collapsed (so a text
// fetched again, laid out differently, reads the same), a passage described
// by its words and a little on either side, found again by them, and the
// line the start page shows for it.
// ---------------------------------------------------------------------------

/** How much of the text on either side of a passage is kept to tell it apart from the same words elsewhere. */
export const PASSAGE_CONTEXT = 32;

/** The text of several pieces (a document's text nodes) as one, whitespace collapsed. */
export interface TextIndex {
  text: string;
  /** For each piece, where its characters begin in `text`. */
  starts: number[];
  /** For each piece, the offset within it of each of its characters kept in `text`. */
  offsets: number[][];
}

const SPACE = /\s/;

// Spec: LIB-47
/** Reads `pieces` as one text, each run of whitespace (within a piece or across pieces) as one space, none at the start. */
export function indexText(pieces: readonly string[]): TextIndex {
  let text = "";
  let spaced = true;
  const starts: number[] = [];
  const offsets: number[][] = [];
  for (const piece of pieces) {
    starts.push(text.length);
    const kept: number[] = [];
    for (let i = 0; i < piece.length; i++) {
      const ch = piece.charAt(i);
      if (SPACE.test(ch)) {
        if (spaced) continue;
        spaced = true;
        text += " ";
      } else {
        spaced = false;
        text += ch;
      }
      kept.push(i);
    }
    offsets.push(kept);
  }
  return { text, starts, offsets };
}

/** Where in `text` the offset `offset` of piece `piece` falls: the first of its characters at or after it. */
export function positionOf(index: TextIndex, piece: number, offset: number): number {
  const kept = index.offsets[piece] ?? [];
  let n = 0;
  while (n < kept.length && (kept[n] ?? 0) < offset) n++;
  return (index.starts[piece] ?? index.text.length) + n;
}

export interface PassageSelector {
  exact: string;
  prefix: string;
  suffix: string;
}

// Spec: LIB-47
/** The passage from `start` to `end` of `text`, without the spaces at its ends, and its context; null when it's only space. */
export function selectorOf(text: string, start: number, end: number): PassageSelector | null {
  let s = Math.max(0, start);
  let e = Math.min(text.length, end);
  while (s < e && SPACE.test(text.charAt(s))) s++;
  while (e > s && SPACE.test(text.charAt(e - 1))) e--;
  if (s >= e) return null;
  return {
    exact: text.slice(s, e),
    prefix: text.slice(Math.max(0, s - PASSAGE_CONTEXT), s),
    suffix: text.slice(e, e + PASSAGE_CONTEXT),
  };
}

function sharedEnd(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a.charAt(a.length - 1 - n) === b.charAt(b.length - 1 - n)) n++;
  return n;
}

function sharedStart(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a.charAt(n) === b.charAt(n)) n++;
  return n;
}

// Spec: LIB-47
/**
 * Where the passage is in `text`: of the places its words are, the one whose
 * surroundings agree most with its context (the first, when none agrees
 * more). Null when its words are nowhere.
 */
export function findPassage(text: string, passage: PassageSelector): { start: number; end: number } | null {
  if (passage.exact === "") return null;
  let best: { start: number; score: number } | null = null;
  for (let at = text.indexOf(passage.exact); at >= 0; at = text.indexOf(passage.exact, at + 1)) {
    const end = at + passage.exact.length;
    const score =
      sharedEnd(text.slice(Math.max(0, at - passage.prefix.length), at), passage.prefix) +
      sharedStart(text.slice(end, end + passage.suffix.length), passage.suffix);
    if (!best || score > best.score) best = { start: at, score };
    if (score === passage.prefix.length + passage.suffix.length) break;
  }
  return best ? { start: best.start, end: best.start + passage.exact.length } : null;
}

/** The longest a passage shows on the start page before it's cut off. */
export const PASSAGE_SHOWN = 160;

/** What the start page shows of a passage: itself (cut off when long) and its context, cut to whole words. */
export function passageSnippet(passage: PassageSelector): { phrase: string; before: string; after: string } {
  const phrase = passage.exact.length > PASSAGE_SHOWN ? `${passage.exact.slice(0, PASSAGE_SHOWN).replace(/\s+\S*$/, "")}…` : passage.exact;
  const full = passage.prefix.length < PASSAGE_CONTEXT;
  let before = passage.prefix.trimStart();
  if (!full) {
    const cut = before.indexOf(" ");
    before = `…${cut >= 0 && cut < before.length - 1 ? before.slice(cut + 1) : before}`;
  }
  let after = passage.suffix.trimEnd();
  if (passage.suffix.length >= PASSAGE_CONTEXT) {
    const cut = after.lastIndexOf(" ");
    after = `${cut > 0 ? after.slice(0, cut) : after}…`;
  }
  return { phrase, before: before.trimEnd(), after: after.trimStart() };
}
