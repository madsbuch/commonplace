// ---------------------------------------------------------------------------
// An item's teaser (LIB-41): the line of its text the library's list shows
// under its title. Its abstract where it has one, else its opening. Pure:
// `teaser.ts` finds the text (the HTML version's paragraphs, the PDF's
// pages, a thread's story) and keeps what's picked here.
// ---------------------------------------------------------------------------

/** The most kept: the list shows one line, cut off where it ends, so a few sentences are plenty. */
export const TEASER_MOST = 300;

/** A paragraph shorter than this is a title, a byline or a caption rather than the text's opening. */
const MIN_PROSE = 60;

/** Where an abstract in a PDF's text ends: the first section, or the keywords after it. */
const ABSTRACT_END = /\n\s*(?:(?:\d+|[IVX]+)\.?\s+)?(?:introduction|keywords|key words|index terms|ccs concepts|acm reference format)\b/i;

/** "Abstract", "ABSTRACT.", "Abstract—" and the like, at the start of a line or of the text. */
const ABSTRACT_LABEL = /(?:^|\n)\s*abstract\b\s*[.:—–-]?\s*/i;

// Spec: LIB-41
/** One line of text: whitespace collapsed, an "Abstract" label dropped, cut at a word near `TEASER_MOST`. */
export function cleanTeaser(text: string): string {
  const flat = text
    .replace(/(\w)-\n(\w)/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^abstract\b\s*[.:—–-]?\s*/i, "");
  if (flat.length <= TEASER_MOST) return flat;
  const cut = flat.slice(0, TEASER_MOST);
  const space = cut.lastIndexOf(" ");
  return `${(space > TEASER_MOST / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.—–-]+$/, "")}…`;
}

/** Whether a paragraph reads as prose: long enough, with words in lower case. */
function isProse(text: string): boolean {
  return text.length >= MIN_PROSE && /[a-z]{3,}/.test(text) && text.includes(" ");
}

// Spec: LIB-41
/**
 * From an HTML version: its abstract (`abstract`, the element's text) where
 * it has one, else its first paragraph of prose, else its first paragraph
 * at all; "" for none.
 */
export function teaserFromParagraphs(abstract: string | null, paragraphs: readonly string[]): string {
  const fromAbstract = abstract === null ? "" : cleanTeaser(abstract);
  if (fromAbstract.length >= 20) return fromAbstract;
  const cleaned = paragraphs.map(cleanTeaser).filter((p) => p !== "");
  return cleaned.find(isProse) ?? cleaned[0] ?? "";
}

// Spec: LIB-41
/**
 * From a PDF's text, a page a string with a line a line: what follows
 * "Abstract" up to the first section, else from its first line of prose
 * on; "" for none.
 */
export function teaserFromPages(pages: readonly string[]): string {
  const text = pages.slice(0, 3).join("\n");
  const label = ABSTRACT_LABEL.exec(text);
  if (label) {
    const rest = text.slice(label.index + label[0].length);
    const end = ABSTRACT_END.exec(rest);
    const abstract = cleanTeaser(end ? rest.slice(0, end.index) : rest.slice(0, TEASER_MOST * 3));
    if (abstract.length >= 20) return abstract;
  }
  const lines = text.split("\n");
  const first = lines.findIndex((l) => isProse(l.trim()));
  if (first < 0) return cleanTeaser(lines.find((l) => l.trim() !== "") ?? "");
  return cleanTeaser(lines.slice(first, first + 12).join("\n"));
}
