// ---------------------------------------------------------------------------
// The library: papers, books and blog posts, each a PDF, an HTML version or
// both, with a few details. The details live in `library_items`; the PDF's bytes in
// `library_files`, the HTML in `library_html` and the EPUB an item was added
// from in `library_epubs`, kept apart so listing the library never reads
// megabytes. All sync like the rest of the database (LIB-7, LIB-38). The
// bytes go through Rust commands (src-tauri/src/library.rs) as base64: IPC
// passes JSON values, and raw IPC bodies don't reach Rust on Android.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import { containing, nowIso, store } from "./db";
import { newId } from "./ids";
import { parseCommandFlag, parseOptionalId, parseToc, type TocEntry } from "./schemas";
import { notifyTablesChanged } from "./live";
import { removeItemAuthors } from "./people";
import { isEpubFile } from "./epubModel";
import { summaryRecordingId } from "./summaryHtml";

// Spec: LIB-3
/** `library.kinds` in the spec, as stored. */
export const KINDS = ["paper", "book", "post", "thread", "summary"] as const;
export type Kind = (typeof KINDS)[number];
export const KIND_NAMES: Record<Kind, string> = {
  paper: "Paper",
  book: "Book",
  post: "Blog post",
  thread: "Thread",
  summary: "AI Summary",
};

export function isKind(x: unknown): x is Kind {
  return KINDS.some((k) => k === x);
}

// Spec: LIB-2
/** `library.max-file-size` in the spec. */
export const MAX_FILE_MB = 100;
export const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024;

/** A PDF this long or longer is guessed to be a book when added (the author can change it). */
const BOOK_PAGES = 120;

export const LIBRARY_TABLES = ["library_items", "library_files", "library_html", "library_epubs"] as const;

const ItemSchema = z
  .object({
    id: z.string(),
    kind: z.string(),
    title: z.string(),
    authors: z.string(),
    year: z.number().nullable(),
    filename: z.string(),
    file_size: z.number(),
    pages: z.number().nullable(),
    toc: z.string().nullable(),
    arxiv_id: z.string().nullable(),
    teaser: z.string().nullable(),
    added_at: z.string(),
    updated_at: z.string(),
  })
  .transform((r) => ({
    id: r.id,
    kind: isKind(r.kind) ? r.kind : "paper",
    title: r.title,
    authors: r.authors,
    year: r.year,
    filename: r.filename,
    fileSize: r.file_size,
    pages: r.pages,
    /** The table of contents; null until it's been taken from the PDF, `[]` when the PDF has none. */
    toc: parseToc(r.toc),
    arxivId: r.arxiv_id,
    // Spec: LIB-41
    /** A line of its text for the list; null until taken, "" where its text gives none. */
    teaser: r.teaser,
    addedAt: r.added_at,
    updatedAt: r.updated_at,
  }));
export type LibraryItem = z.output<typeof ItemSchema>;

// Spec: LIB-1
/** Every item, newest first. */
export async function listItems(): Promise<LibraryItem[]> {
  return z.array(ItemSchema).parse(await store({ op: "items" }));
}

// Spec: LNK-4
/** Items whose title or authors contain `query`, most recently added first: what a link can point at. */
export async function searchItems(query: string, limit: number): Promise<LibraryItem[]> {
  return z.array(ItemSchema).parse(await store({ op: "search_items", like: containing(query), limit: Math.max(1, Math.floor(limit)) }));
}

export async function getItem(id: string): Promise<LibraryItem | null> {
  return ItemSchema.nullable().parse(await store({ op: "item", id }));
}

/** Whether this device has the item's PDF (it may still be on its way from another device). */
export async function hasFile(id: string): Promise<boolean> {
  return parseCommandFlag(await store({ op: "has_file", itemId: id }));
}

function isPdf(file: File): boolean {
  return file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
}

function isHtml(file: File): boolean {
  return file.type === "text/html" || /\.html?$/i.test(file.name);
}

/** Why `file` can't be added, or null. */
export function problemWith(file: File): string | null {
  if (!isPdf(file) && !isHtml(file) && !isEpubFile(file)) return `${file.name} isn't a PDF, an EPUB or an HTML file.`;
  if (file.size > MAX_FILE_BYTES) return `${file.name} is larger than ${MAX_FILE_MB} MB.`;
  return null;
}

/** "Some Paper.pdf" → "Some Paper". */
function fromFilename(name: string): string {
  return name.replace(/\.(pdf|epub|html?)$/i, "").replace(/[_]+/g, " ").trim() || "Untitled";
}

/** Details known before the model reads anything (arXiv's listing). */
export interface KnownDetails {
  title: string;
  authors: string[];
  year: number | null;
}

/** What comes with a PDF from elsewhere (arXiv). */
export interface Extra {
  known?: KnownDetails;
  arxivId?: string;
  html?: { html: string; sourceUrl: string | null };
}

// Spec: LIB-24
export async function saveHtml(itemId: string, html: string, sourceUrl: string | null): Promise<void> {
  await store({ op: "save_html", itemId, html, sourceUrl, at: nowIso() });
}

/** Whether this device has the item's HTML version. */
export async function hasHtml(id: string): Promise<boolean> {
  return parseCommandFlag(await store({ op: "has_html", itemId: id }));
}

/** An item's HTML version, as stored (made safe again where it's shown). */
export async function readHtml(id: string): Promise<string | null> {
  return z.string().nullable().parse(await store({ op: "html", itemId: id }));
}

// Spec: LIB-23
/** The item that came from arXiv as `arxivId`, if the library has it. */
export async function findByArxiv(arxivId: string): Promise<string | null> {
  return parseOptionalId(await store({ op: "item_by_arxiv", arxivId }));
}

// Spec: LIB-28
/** The item whose HTML version came from `address`, if the library has it. */
export async function findBySource(address: string): Promise<string | null> {
  return parseOptionalId(await store({ op: "item_by_source", address }));
}

/** A blog post as read from its page (LIB-28). */
export interface Post {
  /** Where it was read, after redirects: kept as its HTML version's source and its file name. */
  address: string;
  title: string;
  authors: string[];
  year: number | null;
  /** Its HTML version, self-contained and safe. */
  html: string;
  toc: TocEntry[];
}

// Spec: LIB-28
/** Adds a blog post as an item of its own, its HTML version as read. Returns its id. */
export async function addPost(post: Post): Promise<string> {
  const id = newId("library_items");
  const at = nowIso();
  // The HTML first: a device that syncs the item before it shows it as on its way.
  await saveHtml(id, post.html, post.address);
  await store({
    op: "add_item",
    item: {
      id,
      kind: "post",
      title: post.title,
      authors: post.authors.join(", "),
      year: post.year,
      filename: post.address,
      fileSize: new TextEncoder().encode(post.html).length,
      pages: null,
      toc: JSON.stringify(post.toc),
      arxivId: null,
      addedAt: at,
      updatedAt: at,
    },
  });
  notifyTablesChanged(LIBRARY_TABLES);
  return id;
}

// Spec: LIB-24
/** Adds an HTML file as an item of its own; its details are read from its text. */
async function addHtmlFile(file: File): Promise<string> {
  const { paperOf, sanitizePaper, sectionsOf, textOf } = await import("./paperHtml");
  const { root, title } = paperOf(await file.text());
  const html = sanitizePaper(root.outerHTML);
  const id = newId("library_items");
  const at = nowIso();
  await saveHtml(id, html, null);
  await store({
    op: "add_item",
    item: {
      id,
      kind: "paper",
      title: title ?? fromFilename(file.name),
      authors: "",
      year: null,
      filename: file.name,
      fileSize: file.size,
      pages: null,
      toc: JSON.stringify(sectionsOf(root)),
      arxivId: null,
      addedAt: at,
      updatedAt: at,
    },
  });
  notifyTablesChanged(LIBRARY_TABLES);
  void import("./libraryDetails").then(({ readDetails }) => readDetails(id, { text: textOf(root) }));
  return id;
}

// Spec: LIB-2, LIB-37, LIB-38, LIB-39, LIB-40
/**
 * Adds an EPUB as an item of its own: its HTML version made from it, the
 * EPUB itself kept beside it, its details from its metadata, the model
 * reading the rest. A locked one is refused, and nothing is added.
 */
async function addEpubFile(file: File): Promise<string> {
  const data = await base64Of(file);
  const { convertEpub, unpackEpub } = await import("./epub");
  // Spec: LIB-40
  // A locked one fails here, saying so, before anything is written.
  const book = convertEpub(await unpackEpub(data), MAX_FILE_BYTES);
  const id = newId("library_items");
  const at = nowIso();
  // The files first: a device that syncs the item before them shows them as on their way.
  await invoke("library_save_epub", { itemId: id, data });
  await saveHtml(id, book.html, null);
  await store({
    op: "add_item",
    item: {
      id,
      kind: "book",
      title: book.title ?? fromFilename(file.name),
      authors: book.authors.join(", "),
      year: book.year,
      filename: file.name,
      fileSize: file.size,
      pages: null,
      toc: JSON.stringify(book.toc),
      arxivId: null,
      addedAt: at,
      updatedAt: at,
    },
  });
  notifyTablesChanged(LIBRARY_TABLES);
  const epub = { title: book.title, authors: book.authors, year: book.year };
  void import("./libraryDetails").then(({ readDetails }) =>
    readDetails(id, { text: book.text, metadataAuthors: book.authors.length > 0 ? book.authors.join(", ") : null, epub }),
  );
  return id;
}

// Spec: LIB-2, LIB-4, LIB-23
/**
 * Adds a PDF (or an EPUB, or an HTML file) to the library, with the details it carries,
 * and what came with it from elsewhere. Returns the new item's id.
 */
export async function addFile(file: File, extra: Extra = {}): Promise<string> {
  const problem = problemWith(file);
  if (problem) throw new Error(problem);
  if (isHtml(file)) return addHtmlFile(file);
  if (isEpubFile(file)) return addEpubFile(file);
  const bytes = new Uint8Array(await file.arrayBuffer());
  // pdf.js loads when first needed, and takes over the buffer it's given: hand it a copy.
  const { openPdf, pdfDetails, pdfOutline } = await import("./pdf");
  const pdf = await openPdf(bytes.slice());
  const details = await pdfDetails(pdf.doc);
  // Spec: LIB-14
  const toc = await pdfOutline(pdf.doc);
  pdf.close();

  const id = newId("library_items");
  const at = nowIso();
  const known = extra.known;
  // The files first: a device that syncs the item before them shows them as on their way.
  await invoke("library_save_file", { itemId: id, mediaType: "application/pdf", data: await base64Of(file) });
  if (extra.html) await saveHtml(id, extra.html.html, extra.html.sourceUrl);
  await store({
    op: "add_item",
    item: {
      id,
      kind: known ? "paper" : details.pages >= BOOK_PAGES ? "book" : "paper",
      title: known?.title ?? details.title ?? fromFilename(file.name),
      authors: known ? known.authors.join(", ") : (details.authors ?? ""),
      year: known ? known.year : details.year,
      filename: file.name,
      fileSize: file.size,
      pages: details.pages,
      toc: JSON.stringify(toc),
      arxivId: extra.arxivId ?? null,
      addedAt: at,
      updatedAt: at,
    },
  });
  notifyTablesChanged(LIBRARY_TABLES);
  // The model reads the rest in the background; the item is there meanwhile.
  const metadataAuthors = known ? known.authors.join(", ") : details.authors;
  void import("./libraryDetails").then(({ readDetails }) => readDetails(id, { bytes, metadataAuthors, ...(known ? { known } : {}) }));
  // Spec: SRCH-3
  // Computers extract full per-page PDF text in the background so every device searches inside it.
  void import("./librarySearch").then(({ extractAndSavePdfText }) => extractAndSavePdfText(id, bytes)).catch(() => undefined);
  return id;
}

// Spec: LIB-5
/** Changes an item's details. */
export async function updateItem(id: string, patch: { kind?: Kind; title?: string; authors?: string; year?: number | null }): Promise<void> {
  const item = await getItem(id);
  if (!item) return;
  const next = { ...item, ...patch };
  if (next.kind === item.kind && next.title === item.title && next.authors === item.authors && next.year === item.year) return;
  await store({
    op: "update_item",
    id,
    details: { kind: next.kind, title: next.title.trim() || item.title, authors: next.authors.trim(), year: next.year },
    at: nowIso(),
  });
}

// Spec: LIB-16
/** Stores a table of contents taken from the item's PDF (for items added before they were taken). */
export async function saveToc(id: string, toc: readonly TocEntry[]): Promise<void> {
  await store({ op: "set_toc", id, toc: JSON.stringify(toc) });
}

// Spec: ATL-14, LIB-14
/** Replaces an item's stored table of contents and updates `updated_at` so search and sync pick it up. */
export async function updateToc(id: string, toc: readonly TocEntry[]): Promise<void> {
  await store({ op: "update_toc", id, toc: JSON.stringify(toc), at: nowIso() });
}

// Spec: LIB-8
/** Removes an item and its files, its PDF or EPUB and its HTML version (or a thread's comments, or an AI summary's recording) from the library, on every device. */
export async function removeItem(id: string): Promise<void> {
  const existing = await getItem(id);
  const summaryRecId = existing ? summaryRecordingId(existing) : null;
  await removeItemAuthors(id);
  // Spec: LIB-31
  // A thread's comments go with it.
  await store({ op: "remove_item", id });
  if (summaryRecId) {
    await import("./audio").then(({ removeRecordingOnly }) => removeRecordingOnly(summaryRecId));
  }
}

/** A file's bytes as base64, encoded by the browser rather than in a JS loop. */
function base64Of(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("The file couldn't be read"));
    reader.onload = () => {
      const url = typeof reader.result === "string" ? reader.result : "";
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** Bytes from base64, a slice at a time so a book-sized PDF doesn't build one huge string. */
export function bytesOf(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((clean.length / 4) * 3 - pad);
  const CHUNK = 4 * 65_536;
  let at = 0;
  for (let i = 0; i < clean.length; i += CHUNK) {
    const bin = atob(clean.slice(i, i + CHUNK));
    for (let j = 0; j < bin.length; j++) out[at++] = bin.charCodeAt(j);
  }
  return out;
}

// Spec: LIB-6
/** An item's PDF, as stored. */
export async function readFile(id: string): Promise<Uint8Array> {
  const raw: unknown = await invoke("library_read_file", { itemId: id });
  return bytesOf(z.string().parse(raw));
}

/** "2.4 MB". */
export function sizeText(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
