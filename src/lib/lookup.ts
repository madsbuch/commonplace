// ---------------------------------------------------------------------------
// The book and the library, read-only: everything the assistant may read,
// and nothing that writes (ATL-5). Assistant modules reach the data through
// here only; ESLint keeps them from importing the data modules themselves.
// ---------------------------------------------------------------------------

import { loadBlock, loadPage, loadPageTree, pageMarkdown, pageOfBlock, plainText, searchLinkTargets, type LinkTarget } from "./book";
import { flattenTree, parseContent, parseProps, titleOf } from "./bookModel";
import { getItem, listItems, readFile, readHtml, type LibraryItem } from "./library";
import { getLibraryText, searchLibraryFts } from "./librarySearch";
import type { PdfDocument } from "./pdf";
import { institutionView, itemAuthors, personView, type ItemAuthor } from "./people";

export type { LibraryItem, LinkTarget, ItemAuthor };
export { pageMarkdown, searchLinkTargets, getItem, itemAuthors, personView, institutionView };

/** Every page, depth first: id, title, and depth in the tree. */
export async function pageList(): Promise<{ id: string; title: string; depth: number }[]> {
  return flattenTree(await loadPageTree()).map(({ node, depth }) => ({ id: node.id, title: node.title, depth }));
}

/** A page's title, or null when there's no such page. */
export async function pageTitle(id: string): Promise<string | null> {
  const loaded = await loadPage(id);
  return loaded ? loaded.title : null;
}

/** A block: its page and its text (for a page: its title). */
export async function blockInfo(id: string): Promise<{ pageId: string | null; type: string; text: string } | null> {
  const row = await loadBlock(id);
  if (!row || row.deletedAt !== null) return null;
  if (row.type === "page") return { pageId: row.id, type: "page", text: titleOf(parseProps(row.props)) };
  return { pageId: await pageOfBlock(id), type: row.type, text: plainText(parseContent(row.content)) };
}

export interface LibraryLookupHit {
  item: LibraryItem;
  label?: string;
  loc?: string;
  snippet?: string;
}

// Spec: SRCH-1, ATL-3
/** Full-text search over library titles, authors, institutions and document contents (all items, newest first, when empty). */
export async function searchLibrary(query: string): Promise<LibraryLookupHit[]> {
  const q = query.trim();
  const items = await listItems();
  if (q === "") return items.map((item) => ({ item }));
  try {
    const fts = await searchLibraryFts(q, "all", 40);
    if (fts.length > 0) {
      const byId = new Map(items.map((i) => [i.id, i]));
      const out: LibraryLookupHit[] = [];
      for (const h of fts) {
        const item = byId.get(h.itemId);
        if (!item) continue;
        const cleanSnippet = h.snippet.replace(/[\u0001\u0002]/g, "").trim();
        out.push({
          item,
          ...(h.label ? { label: h.label } : {}),
          ...(h.loc ? { loc: h.loc } : {}),
          ...(cleanSnippet ? { snippet: cleanSnippet } : {}),
        });
      }
      if (out.length > 0) return out;
    }
  } catch {
    // Fall back to metadata substring search if FTS isn't available.
  }
  const lower = q.toLowerCase();
  return items
    .filter((i) => `${i.title} ${i.authors} ${i.year ?? ""}`.toLowerCase().includes(lower))
    .map((item) => ({ item }));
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
  const pdf = await openPdf(await readFile(itemId));
  try {
    return { pages: pdf.doc.numPages, text: await pdfText(pdf.doc, from, to) };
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
