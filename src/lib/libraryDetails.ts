// ---------------------------------------------------------------------------
// Reading a library item's details with a model: its first pages' text (or
// images of them, for a scan) go to OpenRouter, and the title, authors with
// their institutions, year and kind come back as JSON. Done when an item is
// added and when the author asks again; otherwise never (LIB-11).
// ---------------------------------------------------------------------------

import { beginWork } from "./work";
import { useSyncExternalStore } from "react";
import { getSetting, setSetting } from "./db";
import { getApiKey } from "./aiSettings";
import { getItem, hasFile, isKind, LIBRARY_TABLES, readFile, readHtml, updateItem, type KnownDetails } from "./library";
import { hostOf } from "./webModel";
import { notifyTablesChanged } from "./live";
import { chatJson, errorMessage } from "./openrouter";
import { DETAILS_FORMAT, detailsMessages, EPUB_DETAILS_FORMAT, parseDetails, type EpubGiven, type PostDetails } from "./libraryDetailsModel";
import { openPdf, type OpenPdf } from "./pdf";
import { itemAuthors, setItemAuthors } from "./people";
import { splitAuthors } from "./peopleModel";
import { DEFAULT_DETAILS_MODEL, DETAILS_MODEL_KEY } from "./settings";

// Spec: LIB-12
/** `library.details-pages` in the spec. */
export const DETAILS_PAGES = 3;
/** Fewer letters than this on the first pages means a scan: send images instead. */
const MIN_TEXT = 200;
/** Enough of the first pages for the title page, the abstract and the author notes. */
const MAX_TEXT = 16_000;
const IMAGE_WIDTH = 1400;

// Spec: LIB-10
export async function getDetailsModel(): Promise<string> {
  return (await getSetting(DETAILS_MODEL_KEY))?.trim() || DEFAULT_DETAILS_MODEL;
}

export async function saveDetailsModel(id: string): Promise<void> {
  await setSetting(DETAILS_MODEL_KEY, id);
}

// ---------------------------------------------------------------------------
// Which items are being read, live (this device only, in memory)
// ---------------------------------------------------------------------------

export type DetailsStatus = { state: "reading" } | { state: "failed"; message: string } | { state: "no-key" };

const statuses = new Map<string, DetailsStatus>();
const listeners = new Set<() => void>();

function setStatus(id: string, s: DetailsStatus | null): void {
  if (s) statuses.set(id, s);
  else statuses.delete(id);
  for (const l of listeners) l();
}

/** Whether `id`'s details are being read, or why reading them failed. */
export function useDetailsStatus(id: string): DetailsStatus | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => statuses.get(id) ?? null,
  );
}

// ---------------------------------------------------------------------------
// What the model sees and answers
// ---------------------------------------------------------------------------

// Spec: LIB-12
/** The text of the first pages, or images of them when they hold no text. */
export async function firstPages(pdf: OpenPdf): Promise<{ text: string } | { images: string[] }> {
  const n = Math.min(DETAILS_PAGES, pdf.doc.numPages);
  const texts: string[] = [];
  for (let i = 1; i <= n; i++) {
    const content = await (await pdf.doc.getPage(i)).getTextContent();
    const line = content.items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "")).join("");
    texts.push(`--- page ${i} ---\n${line.trim()}`);
  }
  const text = texts.join("\n\n");
  if (text.replace(/[\s-]|page \d+/g, "").length >= MIN_TEXT) return { text: text.slice(0, MAX_TEXT) };

  const images: string[] = [];
  for (let i = 1; i <= n; i++) {
    const page = await pdf.doc.getPage(i);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: IMAGE_WIDTH / base.width });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await page.render({ canvas, viewport }).promise;
    images.push(canvas.toDataURL("image/jpeg", 0.85));
  }
  return { images };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

// Spec: LIB-9
/** The PDF's own author line as the item's authors, if it has none yet. */
async function fallBack(itemId: string, metadataAuthors: string | null): Promise<void> {
  if (!metadataAuthors || (await itemAuthors(itemId)).length > 0) return;
  await setItemAuthors(
    itemId,
    splitAuthors(metadataAuthors).map((name) => ({ name, institutions: [] })),
  );
}

// Spec: LIB-4, LIB-10, LIB-11, LIB-12
/**
 * Reads an item's details with the model and puts them on the item, its
 * authors and their institutions linked to existing people and institutions.
 * Where no model can be asked, the PDF's own author line is used instead.
 * Returns whether the model's details were applied.
 */
export async function readDetails(
  itemId: string,
  opts: { bytes?: Uint8Array; text?: string; metadataAuthors?: string | null; known?: KnownDetails; post?: PostDetails; epub?: EpubGiven } = {},
): Promise<boolean> {
  let metadataAuthors = opts.metadataAuthors ?? null;
  let epub = opts.epub;
  const key = await getApiKey();
  if (!key) {
    setStatus(itemId, { state: "no-key" });
    await fallBack(itemId, metadataAuthors);
    notifyTablesChanged(LIBRARY_TABLES);
    return false;
  }
  setStatus(itemId, { state: "reading" });
  const item = await getItem(itemId);
  // Spec: LIB-28
  // A post stays a post, its title as it stands, when it's read again.
  // An EPUB the model took for a post is read as an EPUB again (LIB-39): only a post read from its address has a site.
  const post =
    opts.post ?? (item?.kind === "post" && /^https?:\/\//i.test(item.filename) ? { title: item.title, authors: [], year: null, site: hostOf(item.filename) } : undefined);
  // Spec: WORK-1, DIAG-1
  const work = beginWork("library", `Reading the details of “${item?.title ?? itemId}”`);
  try {
    let pages: { text: string } | { images: string[] };
    if (opts.text !== undefined) {
      // Spec: LIB-24
      // An HTML version: its text, as far as the first pages of a PDF would go.
      pages = { text: opts.text.slice(0, MAX_TEXT) };
    } else if (!opts.bytes && !(await hasFile(itemId))) {
      // Spec: LIB-24
      // No PDF: the HTML version's text.
      const html = await readHtml(itemId);
      if (html === null) throw new Error("Neither its PDF nor its text is on this device yet.");
      // Spec: LIB-39
      // Read again, what the EPUB it came from says of itself still stands.
      if (!epub && !post) {
        const { itemEpubDetails } = await import("./epub");
        epub = (await itemEpubDetails(itemId)) ?? undefined;
        if (epub && epub.authors.length > 0) metadataAuthors = epub.authors.join(", ");
      }
      const { textOf } = await import("./paperHtml");
      pages = { text: textOf(new DOMParser().parseFromString(html, "text/html").body).slice(0, MAX_TEXT) };
    } else {
      const bytes = opts.bytes ?? (await readFile(itemId));
      const pdf = await openPdf(bytes.slice());
      try {
        pages = await firstPages(pdf);
      } finally {
        pdf.close();
      }
    }
    const raw = await chatJson(key, await getDetailsModel(), detailsMessages(pages, opts.known, post, epub), epub ? EPUB_DETAILS_FORMAT : DETAILS_FORMAT, {
      feature: "library_details",
    });
    const details = parseDetails(raw);
    if (!(await getItem(itemId))) return false;
    // Spec: LIB-23, LIB-28, LIB-39
    // What arXiv says, what a post's page or an EPUB's metadata gives of itself, stands over what the model read.
    const known = opts.known;
    const title = epub?.title ?? details.title.trim();
    await updateItem(itemId, {
      ...(known
        ? { title: known.title, year: known.year }
        : post
          ? { title: post.title, year: post.year ?? details.year }
          : title
            ? { title, year: epub?.year ?? details.year }
            : { year: details.year }),
      ...(isKind(details.kind) && !known && !post ? { kind: details.kind } : {}),
    });
    // Those authors stand; the model gives their institutions when it read the same authors.
    const given = known?.authors ?? (post && post.authors.length > 0 ? post.authors : null) ?? (epub && epub.authors.length > 0 ? epub.authors : null);
    const authors = given
      ? given.map((name, i) => ({
          name,
          institutions: (details.authors.length === given.length ? details.authors[i]?.institutions : undefined) ?? [],
        }))
      : details.authors.filter((a) => a.name.trim() !== "");
    if (authors.length > 0) await setItemAuthors(itemId, authors);
    else await fallBack(itemId, metadataAuthors);
    setStatus(itemId, null);
    notifyTablesChanged(["library_items", "people", "institutions", "authorships", "affiliations"]);
    work.done();
    return true;
  } catch (e) {
    work.failed(e);
    setStatus(itemId, { state: "failed", message: errorMessage(e) });
    await fallBack(itemId, metadataAuthors).catch(() => undefined);
    notifyTablesChanged(LIBRARY_TABLES);
    return false;
  } finally {
    work.done();
  }
}
