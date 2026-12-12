// ---------------------------------------------------------------------------
// The book and the library, read-only: everything the assistant may read,
// and nothing that writes (ATL-5). Assistant modules reach the data through
// here only; ESLint keeps them from importing the data modules themselves.
// ---------------------------------------------------------------------------

import { loadBlock, loadPage, loadPageTree, pageMarkdown, pageOfBlock, plainText, searchLinkTargets, type LinkTarget } from "./book";
import { flattenTree, parseContent, parseProps, titleOf, type DocBlock } from "./bookModel";
import { imageToMarkdown } from "./imageModel";
import { readImageDataUrl } from "./images";
import { getItem, readFile, readHtml, type LibraryItem } from "./library";
import { getLibraryText, searchLibraryHybrid } from "./librarySearch";
import { searchLinkChoices, type LinkChoice, type LinkChoiceTarget } from "./linkMenu";
import type { PdfDocument } from "./pdf";
import { institutionView, itemAuthors, personView, type ItemAuthor } from "./people";
import { normalizeTablePropsAndContent, tableToMarkdown } from "./tableModel";

export type { LibraryItem, LinkTarget, ItemAuthor, LinkChoice, LinkChoiceTarget };
export { pageMarkdown, searchLinkTargets, searchLinkChoices, getItem, itemAuthors, personView, institutionView };

// Spec: ATL-8
/** `assistant.screenshot-width` in the spec: max pixel width for rendered PDF page images. */
export const SCREENSHOT_WIDTH = 1280;

/** Every page, depth first: id, title, and depth in the tree. */
export async function pageList(): Promise<{ id: string; title: string; depth: number }[]> {
  return flattenTree(await loadPageTree()).map(({ node, depth }) => ({ id: node.id, title: node.title, depth }));
}

/** A page's title, or null when there's no such page. */
export async function pageTitle(id: string): Promise<string | null> {
  const loaded = await loadPage(id);
  return loaded ? loaded.title : null;
}

/** Every populated image block on `pageId` (in document order), for change detection. */
export async function pageImages(pageId: string): Promise<{ blockId: string; imageId: string; caption: string }[]> {
  const loaded = await loadPage(pageId);
  if (!loaded) return [];
  const out: { blockId: string; imageId: string; caption: string }[] = [];
  const walk = (blocks: readonly DocBlock[]) => {
    for (const b of blocks) {
      if (b.type === "image") {
        const imageId = typeof b.props["imageId"] === "string" ? b.props["imageId"] : "";
        const caption = typeof b.props["caption"] === "string" ? b.props["caption"] : "";
        if (imageId) out.push({ blockId: b.id, imageId, caption });
      }
      if (b.children.length > 0) walk(b.children);
    }
  };
  walk(loaded.blocks);
  return out;
}

/** A block: its page and its text (for a page: its title; for an image: its caption and reference). */
export async function blockInfo(id: string): Promise<{ pageId: string | null; type: string; text: string } | null> {
  const row = await loadBlock(id);
  if (!row || row.deletedAt !== null) return null;
  if (row.type === "page") return { pageId: row.id, type: "page", text: titleOf(parseProps(row.props)) };
  if (row.type === "image") {
    const props = parseProps(row.props);
    const imageId = typeof props["imageId"] === "string" ? props["imageId"] : "";
    const caption = typeof props["caption"] === "string" ? props["caption"] : "";
    return { pageId: await pageOfBlock(id), type: row.type, text: imageToMarkdown(row.id, imageId, caption) };
  }
  if (row.type === "table") {
    const data = normalizeTablePropsAndContent(parseProps(row.props), parseContent(row.content));
    return { pageId: await pageOfBlock(id), type: row.type, text: tableToMarkdown(data) };
  }
  return { pageId: await pageOfBlock(id), type: row.type, text: plainText(parseContent(row.content)) };
}

// Spec: ATL-8, ATL-13
/** Reads an image block's metadata and (when requested) its downscaled image data URL. */
export async function readBlockImage(
  blockId: string,
  opts?: { maxWidth?: number; includeImage?: boolean },
): Promise<{
  pageId: string | null;
  imageId: string;
  caption: string;
  image: string | null;
} | null> {
  const row = await loadBlock(blockId);
  if (!row || row.deletedAt !== null || row.type !== "image") return null;
  const props = parseProps(row.props);
  const imageId = typeof props["imageId"] === "string" ? props["imageId"] : "";
  const caption = typeof props["caption"] === "string" ? props["caption"] : "";
  const pageId = await pageOfBlock(blockId);
  const includeImage = opts?.includeImage ?? true;
  const image = includeImage && imageId ? await readImageDataUrl(imageId, opts?.maxWidth ?? SCREENSHOT_WIDTH) : null;
  return { pageId, imageId, caption, image };
}

export interface LibraryLookupHit {
  item: LibraryItem;
  label?: string;
  loc?: string;
  snippet?: string;
}

function snippetAround(haystack: string, needle: string): string {
  const idx = haystack.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return haystack.slice(0, 220).trim();
  const start = Math.max(0, idx - 80);
  const end = Math.min(haystack.length, idx + needle.length + 140);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < haystack.length ? "…" : "";
  return `${prefix}${haystack.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

async function fallbackHitInItem(item: LibraryItem, query: string): Promise<LibraryLookupHit | null> {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (terms.length === 0) return null;

  const meta = `${item.title} ${item.authors} ${item.year ?? ""}`;
  if (terms.every((t) => meta.toLowerCase().includes(t))) {
    return { item, label: "Details", snippet: meta.trim() };
  }

  const pages = await getLibraryText(item.id).catch(() => null);
  if (pages && pages.length > 0) {
    for (let i = 0; i < pages.length; i++) {
      const pageText = pages[i] ?? "";
      const lower = pageText.toLowerCase();
      if (terms.every((t) => lower.includes(t))) {
        return {
          item,
          loc: `page:${i + 1}`,
          label: `p. ${i + 1}`,
          snippet: snippetAround(pageText, terms[0] ?? query),
        };
      }
    }
  }

  const sections = await htmlSections(item.id).catch(() => null);
  if (sections && sections.length > 0) {
    for (const sec of sections) {
      const content = await htmlSectionText(item.id, sec.id).catch(() => null);
      if (!content) continue;
      const lower = content.text.toLowerCase();
      if (terms.every((t) => lower.includes(t))) {
        return {
          item,
          loc: `section:${sec.id}`,
          label: sec.title || content.title || sec.id,
          snippet: snippetAround(content.text, terms[0] ?? query),
        };
      }
    }
  }
  return null;
}

// Spec: ATL-1, ATL-3, SRCH-1, SRCH-4
/**
 * Searches strictly within the given linked library item ids using FTS5 and
 * on-device semantic embeddings (when available), with a per-item scan
 * fallback so linked items are never crowded out by unlinked library hits.
 */
export async function searchScopedLibrary(
  query: string,
  allowedItemIds: ReadonlySet<string>,
): Promise<{ hits: LibraryLookupHit[]; semanticUsed: boolean }> {
  if (allowedItemIds.size === 0) return { hits: [], semanticUsed: false };
  const loaded = await Promise.all([...allowedItemIds].map((id) => getItem(id)));
  const allowedItems = loaded.filter((item): item is LibraryItem => item !== null);
  if (allowedItems.length === 0) return { hits: [], semanticUsed: false };

  const q = query.trim();
  if (q === "") {
    return { hits: allowedItems.map((item) => ({ item })), semanticUsed: false };
  }

  const byId = new Map(allowedItems.map((i) => [i.id, i]));
  const hits: LibraryLookupHit[] = [];
  const seen = new Set<string>();
  let semanticUsed = false;

  try {
    const hybrid = await searchLibraryHybrid(q, { limit: 200 });
    semanticUsed = hybrid.semanticUsed;
    for (const m of hybrid.matches) {
      const item = byId.get(m.itemId);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      const cleanSnippet = m.snippet.replace(/[\u0001\u0002]/g, "").trim();
      hits.push({
        item,
        ...(m.label ? { label: m.label } : {}),
        ...(m.loc ? { loc: m.loc } : {}),
        ...(cleanSnippet ? { snippet: cleanSnippet } : {}),
      });
    }
  } catch {
    // Fall through to direct per-item text scan below.
  }

  for (const item of allowedItems) {
    if (seen.has(item.id)) continue;
    const extra = await fallbackHitInItem(item, q);
    if (extra) {
      seen.add(item.id);
      hits.push(extra);
    }
  }

  return { hits, semanticUsed };
}

/** The text of pages `from`..`to` (1-based, inclusive) of an open PDF. */
export async function pdfText(doc: PdfDocument, from: number, to: number): Promise<{ page: number; text: string }[]> {
  const out: { page: number; text: string }[] = [];
  for (let n = Math.max(1, from); n <= Math.min(to, doc.numPages); n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    out.push({ page: n, text: content.items.map((i) => ("str" in i ? i.str + (i.hasEOL ? "\n" : " ") : "")).join("").trim() });
  }
  return out;
}

/** The text of pages of a library item's PDF, and how many pages it has. */
export async function itemPdfText(itemId: string, from: number, to: number): Promise<{ pages: number; text: { page: number; text: string }[] }> {
  // Spec: SRCH-3
  // Use already-extracted text when present so phones and quick reads avoid opening pdf.js.
  const cached = await getLibraryText(itemId).catch(() => null);
  if (cached && cached.length > 0) {
    const start = Math.max(1, from);
    const end = Math.min(to, cached.length);
    const text: { page: number; text: string }[] = [];
    for (let n = start; n <= end; n++) {
      text.push({ page: n, text: cached[n - 1] ?? "" });
    }
    return { pages: cached.length, text };
  }
  const { openPdf } = await import("./pdf");
  const pdf = await openPdf((await readFile(itemId)).slice());
  try {
    return { pages: pdf.doc.numPages, text: await pdfText(pdf.doc, from, to) };
  } finally {
    pdf.close();
  }
}

// Spec: ATL-8, ATL-11
/** Renders one 1-based page of a PDF item to a JPEG data URL, capped at `maxWidth` pixels wide. */
export async function renderPdfPageImage(
  itemId: string,
  pageNumber: number,
  maxWidth = SCREENSHOT_WIDTH,
): Promise<{ image: string; pages: number; width: number; height: number }> {
  const { openPdf } = await import("./pdf");
  const bytes = await readFile(itemId);
  const pdf = await openPdf(bytes.slice());
  try {
    const pages = pdf.doc.numPages;
    if (pageNumber < 1 || pageNumber > pages) {
      throw new Error(`Page ${pageNumber} is out of range: this PDF has ${pages} ${pages === 1 ? "page" : "pages"}.`);
    }
    const page = await pdf.doc.getPage(pageNumber);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(2, maxWidth / Math.max(base.width, 1));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.min(maxWidth, Math.round(viewport.width)));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    await page.render({ canvas, viewport }).promise;
    return {
      image: canvas.toDataURL("image/jpeg", 0.85),
      pages,
      width: canvas.width,
      height: canvas.height,
    };
  } finally {
    pdf.close();
  }
}

// Spec: ATL-10
/** An item's HTML version as a document to read from, or null when it has none. */
async function htmlRoot(itemId: string): Promise<Element | null> {
  const html = await readHtml(itemId);
  if (html === null) return null;
  const { sanitizePaper } = await import("./paperHtml");
  const doc = new DOMParser().parseFromString(sanitizePaper(html), "text/html");
  return doc.body;
}

// Spec: ATL-10
/** An item's HTML sections, in reading order, with their depth: what can be read a section at a time. */
export async function htmlSections(itemId: string): Promise<{ id: string; title: string; depth: number }[] | null> {
  const root = await htmlRoot(itemId);
  if (!root) return null;
  const { sectionsOf } = await import("./paperHtml");
  const out: { id: string; title: string; depth: number }[] = [];
  const walk = (entries: ReturnType<typeof sectionsOf>, depth: number) => {
    for (const e of entries) {
      if (e.anchor) out.push({ id: e.anchor, title: e.title, depth });
      walk(e.children, depth + 1);
    }
  };
  walk(sectionsOf(root), 0);
  return out;
}

// Spec: ATL-10
/** One section of an item's HTML version as text, maths as LaTeX; the start of the paper for `null`. */
export async function htmlSectionText(itemId: string, sectionId: string | null): Promise<{ title: string; text: string } | null> {
  const root = await htmlRoot(itemId);
  if (!root) return null;
  const { textOf } = await import("./paperHtml");
  const el = sectionId === null ? root : root.querySelector(`[id="${CSS.escape(sectionId)}"]`);
  if (!el) return null;
  const heading = el.querySelector("h1, h2, h3, h4, h5, h6");
  return { title: (heading?.textContent ?? "").replace(/\s+/g, " ").trim(), text: textOf(el) };
}
