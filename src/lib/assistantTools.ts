// ---------------------------------------------------------------------------
// The assistant's tools: strictly scoped to the page a chat sits on plus the
// pages, blocks, and library items explicitly `@`-linked in the chat (ATL-1),
// plus curating metadata on `@`-linked library items (ATL-14), setting the
// chat title (ATL-12), and keeping its own memory (MEM-4). Reading goes
// through lib/lookup.ts (read-only), metadata curation goes through
// lib/metadataCurator.ts, and nothing ever edits the author's book (ATL-5).
// ---------------------------------------------------------------------------

import { capToolResult } from "./assistant";
import type { ChatScope } from "./chatModel";
import {
  blockInfo,
  getItem,
  htmlSections,
  htmlSectionText,
  itemAuthors,
  itemPdfText,
  pageMarkdown,
  readBlockImage,
  renderPdfPageImage,
  SCREENSHOT_WIDTH,
  searchScopedLibrary,
} from "./lookup";
import { addMemory, deleteMemory, isMemoryKind, updateMemory } from "./memory";
import {
  CURATABLE_KINDS,
  curateLibraryMetadata,
  curateLibraryToc,
  type CuratableKind,
  type CuratedAuthor,
  type LibraryMetadataPatch,
} from "./metadataCurator";
import type { ToolDef } from "./openrouter";
import type { TocEntry } from "./schemas";

// Spec: ATL-3
/** `assistant.pdf-pages-per-read` in the spec. */
export const PDF_PAGES_PER_READ = 10;

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

function tocEntrySchema(depth: number): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    title: str("Heading, part, chapter, or section title."),
    page: {
      type: ["integer", "null"],
      description:
        "1-based PDF page number where this section starts (null if unknown). Verify printed-vs-PDF page offset before saving.",
    },
  };
  if (depth > 0) {
    properties["children"] = {
      type: "array",
      description: "Nested subsections under this entry.",
      items: tocEntrySchema(depth - 1),
    };
  }
  return obj(properties, ["title"]);
}

export const TOOLS: ToolDef[] = [
  {
    name: "read_current_page",
    description:
      "Reads the page this chat sits on, as Markdown with title first. Use it whenever the author refers to 'this', 'here', or 'this page', or uses an action button.",
    parameters: obj({}),
  },
  {
    name: "read_page",
    description: "Reads one @-linked page of the book as Markdown, title first. Only pages in this chat's scope may be read.",
    parameters: obj({ page_id: str("The page's id (blk_…).") }, ["page_id"]),
  },
  {
    name: "read_block",
    description: "Reads one block's text when that block (or its page) is in this chat's scope.",
    parameters: obj({ block_id: str("The block's id (blk_…).") }, ["block_id"]),
  },
  {
    name: "read_library_item",
    description:
      "Details of an @-linked paper, book, blog post, or thread: title, authors with institutions, year, kind, page count, table of contents (use to pick pages for read_pdf_pages or view_pdf_page), and HTML text_sections.",
    parameters: obj({ item_id: str("The linked item's id (lib_…).") }, ["item_id"]),
  },
  {
    name: "search_linked_library",
    description:
      "Searches strictly across the library items @-linked in this chat using the full-text and semantic embeddings index, returning matching pages, sections, and excerpts.",
    parameters: obj({ query: str("Words or concepts to search for inside the linked library items.") }, ["query"]),
  },
  {
    name: "read_pdf_pages",
    description: `The extracted text of pages of an @-linked PDF, at most ${PDF_PAGES_PER_READ} pages per call.`,
    parameters: obj(
      { item_id: str("The linked item's id (lib_…)."), from_page: int("First page, from 1."), to_page: int("Last page, inclusive.") },
      ["item_id", "from_page", "to_page"],
    ),
  },
  {
    name: "read_section",
    description:
      "One section of an @-linked item's HTML version (when read_library_item lists text_sections), as text with maths in LaTeX.",
    parameters: obj({ item_id: str("The linked item's id (lib_…)."), section_id: str("A section's id, from text_sections.") }, ["item_id", "section_id"]),
  },
  {
    name: "view_pdf_page",
    description:
      "Renders a visual screenshot of one page of an @-linked PDF (for diagrams, figures, plots, tables, or complex equations that extracted text loses).",
    parameters: obj({ item_id: str("The linked PDF item's id (lib_…)."), page: int("1-based page number to render.") }, ["item_id", "page"]),
  },
  {
    name: "view_image",
    description:
      "Views an embedded image block (`![…](image:blk_…)`) on the current page or an @-linked page to inspect figures, sketches, or screenshots.",
    parameters: obj({ block_id: str("The image block's id (blk_…).") }, ["block_id"]),
  },
  {
    name: "update_library_metadata",
    description:
      "Updates bibliographic metadata of an @-linked library item: title, publication year, kind (paper, book, or post), and/or authors with their institutions. Only fields you pass are changed. When passing authors, include the full ordered author list (call read_library_item first if keeping existing authors); names automatically link to existing people and institutions. Threads and AI summaries keep their kind, and AI summaries have no authors.",
    parameters: obj(
      {
        item_id: str("The linked library item's id (lib_…)."),
        title: str("Full title of the work (including subtitle after a colon when present)."),
        year: {
          type: ["integer", "null"],
          description: "Publication year (e.g. 2024), or null to clear.",
        },
        kind: {
          type: "string",
          enum: [...CURATABLE_KINDS],
          description: "Item kind: paper, book, or post.",
        },
        authors: {
          type: "array",
          description: "Full ordered list of authors, each with optional institutions (replaces existing authors).",
          items: obj(
            {
              name: str("Author's full name without titles (Dr., Prof.) or footnote marks."),
              institutions: {
                type: "array",
                description: "Institutions the author is listed with on this work (full university, institute, or company names).",
                items: str("Institution name."),
              },
            },
            ["name"],
          ),
        },
      },
      ["item_id"],
    ),
  },
  {
    name: "set_library_toc",
    description:
      "Sets or replaces the hierarchical table of contents of an @-linked library item (paper, book, or post). Every page must be a 1-based PDF page number (not necessarily the printed book page number — books often have cover/front matter that shifts page numbers by a fixed offset; check at least one chapter's PDF page with read_pdf_pages first). Pass an empty array only to clear the table of contents. Automatically refreshes any existing audio reading's chapters.",
    parameters: obj(
      {
        item_id: str("The linked library item's id (lib_…)."),
        entries: {
          type: "array",
          description: "Top-level table of contents entries in reading order, with nested subsections in children.",
          items: tocEntrySchema(3),
        },
      },
      ["item_id", "entries"],
    ),
  },
  {
    name: "set_chat_title",
    description:
      "Sets or updates the title of this chat (shown on the chat block header in the note). Use when the author asks to give this chat a title or rename it.",
    parameters: obj({ title: str("A concise, single-line title for this chat (at most 80 characters).") }, ["title"]),
  },
  {
    name: "remember",
    description:
      "Keep something in your memory for every future chat: how the author wants to be helped (preference), what they're working on (focus), or another note. Only what the author asked you to remember or told you about how they want to be helped.",
    parameters: obj({ kind: { type: "string", enum: ["preference", "focus", "note"] }, text: str("What to remember, in one or two sentences.") }, [
      "kind",
      "text",
    ]),
  },
  {
    name: "update_memory",
    description: "Change one memory entry.",
    parameters: obj({ memory_id: str("The entry's id (memory_…)."), text: str("Its new text.") }, ["memory_id", "text"]),
  },
  {
    name: "forget",
    description: "Remove one memory entry.",
    parameters: obj({ memory_id: str("The entry's id (memory_…).") }, ["memory_id"]),
  },
];

/** Short names for the tools, for "Checked this page · a PDF" under an answer (includes legacy tool names for migrated chats). */
const TOOL_LABELS: Record<string, string> = {
  read_current_page: "this page",
  read_page: "a linked page",
  read_block: "a block",
  read_library_item: "a linked source",
  search_linked_library: "linked sources",
  read_pdf_pages: "a PDF",
  read_section: "a section",
  view_pdf_page: "a PDF page image",
  view_image: "an image",
  update_library_metadata: "updated library metadata",
  set_library_toc: "updated table of contents",
  set_chat_title: "updated chat title",
  remember: "updated memory",
  update_memory: "updated memory",
  forget: "updated memory",
  // Display-only labels for historical transcripts migrated into "Earlier chats".
  look_at_screen: "the screen",
  list_pages: "pages",
  search_book: "the book",
  search_library: "the library",
  read_person: "people",
  read_institution: "institutions",
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name;
}

const UPDATED_LABEL_PREFIX = "updated ";

/** Formats folded tool labels into a natural activity line (e.g. "Checked a PDF · updated table of contents"). */
export function formatActivitySummary(labels: readonly string[], mode: "done" | "busy" = "done"): string {
  const checked: string[] = [];
  const updated: string[] = [];
  for (const label of labels) {
    if (label.startsWith(UPDATED_LABEL_PREFIX)) updated.push(label.slice(UPDATED_LABEL_PREFIX.length));
    else checked.push(label);
  }
  const parts: string[] = [];
  if (checked.length > 0) {
    parts.push(`${mode === "busy" ? "Checking" : "Checked"} ${checked.join(" · ")}`);
  }
  if (updated.length > 0) {
    const verb = mode === "busy" ? (parts.length > 0 ? "updating" : "Updating") : parts.length > 0 ? "updated" : "Updated";
    parts.push(`${verb} ${updated.join(" · ")}`);
  }
  const joined = parts.join(" · ");
  return mode === "busy" && joined ? `${joined}…` : joined;
}

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function num(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function out(value: unknown): string {
  const s = typeof value === "string" ? value : JSON.stringify(value, null, 1);
  return capToolResult(s);
}

// Spec: ATL-9
/** A table of contents as lines, "  2.1 Title (p. 14)", indented by depth: compact for the model. */
function contentsLines(toc: readonly TocEntry[], depth = 0): string[] {
  return toc.flatMap((e) => [`${"  ".repeat(depth)}${e.title}${e.page !== null ? ` (p. ${e.page})` : ""}`, ...contentsLines(e.children, depth + 1)]);
}

/** Injectable lookup/curation/memory operations (defaults to the live gateways). */
export interface ToolDeps {
  pageMarkdown: typeof pageMarkdown;
  blockInfo: typeof blockInfo;
  getItem: typeof getItem;
  itemAuthors: typeof itemAuthors;
  htmlSections: typeof htmlSections;
  htmlSectionText: typeof htmlSectionText;
  itemPdfText: typeof itemPdfText;
  searchScopedLibrary: typeof searchScopedLibrary;
  readBlockImage: typeof readBlockImage;
  renderPdfPageImage: typeof renderPdfPageImage;
  curateLibraryMetadata: typeof curateLibraryMetadata;
  curateLibraryToc: typeof curateLibraryToc;
  addMemory: typeof addMemory;
  updateMemory: typeof updateMemory;
  deleteMemory: typeof deleteMemory;
}

const DEFAULT_DEPS: ToolDeps = {
  pageMarkdown,
  blockInfo,
  getItem,
  itemAuthors,
  htmlSections,
  htmlSectionText,
  itemPdfText,
  searchScopedLibrary,
  readBlockImage,
  renderPdfPageImage,
  curateLibraryMetadata,
  curateLibraryToc,
  addMemory,
  updateMemory,
  deleteMemory,
};

async function itemDetails(id: string, deps: ToolDeps) {
  const item = await deps.getItem(id);
  if (!item) return null;
  const authors = await deps.itemAuthors(id);
  return {
    id: item.id,
    title: item.title,
    year: item.year,
    kind: item.kind,
    pages: item.pages,
    authors: authors.map((a) => ({
      person_id: a.personId,
      name: a.name,
      institutions: a.institutions.map((i) => ({ institution_id: i.id, name: i.name })),
    })),
    contents:
      item.toc === null
        ? "not read yet"
        : item.toc.length === 0
          ? "none yet (can be populated with set_library_toc)"
          : contentsLines(item.toc).join("\n"),
    ...(item.arxivId ? { arxiv_id: item.arxivId } : {}),
    // Spec: ATL-10
    text_sections: (await deps.htmlSections(id)) ?? "none: it has no HTML version",
  };
}

/** What a tool hands back: text for the model, and optionally a rendered PDF page image. */
export interface ToolResult {
  content: string;
  image?: string;
  imageCaption?: string;
}

export interface ToolContext {
  canSeeImages: boolean;
  scope: ChatScope;
  /** Updates the current chat's title (persisted in `chats.title`). */
  setChatTitle?: (title: string) => Promise<void>;
  deps?: Partial<ToolDeps>;
}

const MAX_CHAT_TITLE_CHARS = 80;
const MAX_ITEM_TITLE_CHARS = 400;
const MAX_TOC_DEPTH = 6;
const MAX_TOC_ENTRIES = 500;

/** Normalizes a chat title into a concise single line (empty string if blank). */
export function cleanChatTitle(raw: string): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  return singleLine.length > MAX_CHAT_TITLE_CHARS ? `${singleLine.slice(0, MAX_CHAT_TITLE_CHARS - 1).trimEnd()}…` : singleLine;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isUnknownArray(v: unknown): v is unknown[] {
  return Array.isArray(v);
}

function isCuratableKind(v: unknown): v is CuratableKind {
  return CURATABLE_KINDS.some((k) => k === v);
}

function cleanLine(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

// Spec: ATL-14
/** Validates and normalizes a `update_library_metadata` argument object against an item's current kind. */
export function validateLibraryMetadataPatch(
  args: Record<string, unknown>,
  currentKind: string,
): { ok: true; patch: LibraryMetadataPatch; fields: string[] } | { ok: false; error: string } {
  const hasTitle = "title" in args && args["title"] !== undefined;
  const hasYear = "year" in args && args["year"] !== undefined;
  const hasKind = "kind" in args && args["kind"] !== undefined;
  const hasAuthors = "authors" in args && args["authors"] !== undefined;

  if (!hasTitle && !hasYear && !hasKind && !hasAuthors) {
    return { ok: false, error: "No metadata fields provided. Pass at least one of: title, year, kind, or authors." };
  }

  const patch: LibraryMetadataPatch = {};
  const fields: string[] = [];

  if (hasTitle) {
    const raw = args["title"];
    if (typeof raw !== "string") return { ok: false, error: "Invalid title: must be a non-empty string." };
    const cleaned = cleanLine(raw);
    if (!cleaned) return { ok: false, error: "Invalid title: title cannot be empty." };
    if (cleaned.length > MAX_ITEM_TITLE_CHARS) {
      return { ok: false, error: `Invalid title: exceeds ${MAX_ITEM_TITLE_CHARS} characters.` };
    }
    patch.title = cleaned;
    fields.push("title");
  }

  if (hasYear) {
    const raw = args["year"];
    if (raw === null || (typeof raw === "string" && raw.trim() === "")) {
      patch.year = null;
      fields.push("year");
    } else if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 9999) {
      patch.year = raw;
      fields.push("year");
    } else if (typeof raw === "string" && /^\d{1,4}$/.test(raw.trim())) {
      const parsed = Number(raw.trim());
      if (parsed >= 1 && parsed <= 9999) {
        patch.year = parsed;
        fields.push("year");
      } else {
        return { ok: false, error: "Invalid year: provide an integer year (1–9999) or null to clear." };
      }
    } else {
      return { ok: false, error: "Invalid year: provide an integer year (e.g. 2024) or null to clear." };
    }
  }

  if (hasKind) {
    const raw = args["kind"];
    if (currentKind === "thread" || currentKind === "summary") {
      if (raw !== currentKind) {
        return { ok: false, error: `Cannot change kind of a ${currentKind}: threads and AI summaries keep their kind.` };
      }
    } else if (isCuratableKind(raw)) {
      patch.kind = raw;
      fields.push("kind");
    } else {
      return { ok: false, error: `Invalid kind: must be one of ${CURATABLE_KINDS.map((k) => `"${k}"`).join(", ")}.` };
    }
  }

  if (hasAuthors) {
    if (currentKind === "summary") {
      return { ok: false, error: "Cannot set authors on an AI summary." };
    }
    const raw = args["authors"];
    if (!isUnknownArray(raw)) {
      return { ok: false, error: "Invalid authors: must be an array of { name, institutions? } objects." };
    }
    const cleanedAuthors: CuratedAuthor[] = [];
    for (let i = 0; i < raw.length; i++) {
      const entry: unknown = raw[i];
      if (!isPlainObject(entry) || typeof entry["name"] !== "string") {
        return { ok: false, error: `Invalid author at index ${i}: each author must be an object with a non-empty name.` };
      }
      const name = cleanLine(entry["name"]);
      if (!name) {
        return { ok: false, error: `Invalid author at index ${i}: author name cannot be empty.` };
      }
      const rawInsts = entry["institutions"];
      const institutions: string[] = [];
      if (rawInsts !== undefined && rawInsts !== null) {
        if (!isUnknownArray(rawInsts)) {
          return { ok: false, error: `Invalid institutions for author “${name}”: must be an array of strings.` };
        }
        const seen = new Set<string>();
        for (const inst of rawInsts) {
          if (typeof inst !== "string") {
            return { ok: false, error: `Invalid institution for author “${name}”: every institution must be a string.` };
          }
          const cleanedInst = cleanLine(inst);
          if (!cleanedInst) continue;
          const key = cleanedInst.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          institutions.push(cleanedInst);
        }
      }
      cleanedAuthors.push({ name, institutions });
    }
    patch.authors = cleanedAuthors;
    fields.push("authors");
  }

  if (fields.length === 0) {
    return { ok: false, error: "No metadata changes to apply." };
  }

  return { ok: true, patch, fields };
}

// Spec: ATL-14
/** Validates and normalizes a hierarchical table of contents tree for `set_library_toc`. */
export function validateCuratedToc(
  rawEntries: unknown,
  maxPages: number | null,
): { ok: true; toc: TocEntry[]; totalEntries: number } | { ok: false; error: string } {
  if (!isUnknownArray(rawEntries)) {
    return { ok: false, error: "Invalid entries: must be an array of table-of-contents objects." };
  }

  let totalEntries = 0;

  const parseList = (list: unknown[], depth: number): { ok: true; entries: TocEntry[] } | { ok: false; error: string } => {
    if (depth > MAX_TOC_DEPTH) {
      return { ok: false, error: `Table of contents is nested too deeply (at most ${MAX_TOC_DEPTH} levels).` };
    }
    const out: TocEntry[] = [];
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      if (!isPlainObject(raw)) {
        return { ok: false, error: `Invalid table-of-contents entry at index ${i}: must be an object with title and optional page/children.` };
      }
      const rawTitle = raw["title"];
      if (typeof rawTitle !== "string") {
        return { ok: false, error: `Table-of-contents entry at index ${i} is missing a string title.` };
      }
      const title = cleanLine(rawTitle);
      if (!title) {
        return { ok: false, error: `Table-of-contents entry at index ${i} has an empty title.` };
      }

      totalEntries++;
      if (totalEntries > MAX_TOC_ENTRIES) {
        return { ok: false, error: `Table of contents has too many entries (at most ${MAX_TOC_ENTRIES}).` };
      }

      const rawPage = raw["page"];
      let page: number | null = null;
      if (rawPage === undefined || rawPage === null) {
        page = null;
      } else if (typeof rawPage === "number") {
        if (!Number.isInteger(rawPage) || rawPage < 1) {
          return { ok: false, error: `Entry “${title}” has invalid page ${rawPage}: page must be a positive 1-based integer or null.` };
        }
        page = rawPage;
      } else if (typeof rawPage === "string" && /^\d+$/.test(rawPage.trim())) {
        const parsed = Number(rawPage.trim());
        if (!Number.isInteger(parsed) || parsed < 1) {
          return { ok: false, error: `Entry “${title}” has invalid page “${rawPage}”: page must be a positive 1-based integer or null.` };
        }
        page = parsed;
      } else {
        return { ok: false, error: `Entry “${title}” has invalid page: page must be a positive 1-based integer or null.` };
      }

      if (page !== null && maxPages !== null && page > maxPages) {
        return {
          ok: false,
          error: `Entry “${title}” points to page ${page}, which exceeds this PDF's ${maxPages} pages. Use 1-based PDF page numbers.`,
        };
      }

      const rawAnchor = raw["anchor"];
      let anchor: string | undefined;
      if (rawAnchor !== undefined && rawAnchor !== null) {
        if (typeof rawAnchor !== "string") {
          return { ok: false, error: `Entry “${title}” has an invalid anchor: must be a string.` };
        }
        const trimmedAnchor = rawAnchor.trim();
        if (trimmedAnchor) anchor = trimmedAnchor;
      }

      const rawChildren = raw["children"];
      let children: TocEntry[] = [];
      if (rawChildren !== undefined && rawChildren !== null) {
        if (!isUnknownArray(rawChildren)) {
          return { ok: false, error: `Entry “${title}” has invalid children: must be an array.` };
        }
        const sub = parseList(rawChildren, depth + 1);
        if (!sub.ok) return sub;
        children = sub.entries;
      }

      out.push({ title, page, ...(anchor ? { anchor } : {}), children });
    }
    return { ok: true, entries: out };
  };

  const parsed = parseList(rawEntries, 1);
  if (!parsed.ok) return parsed;
  return { ok: true, toc: parsed.entries, totalEntries };
}

function unlinkedError(kind: string, id: string): string {
  return `Access denied: ${kind} ${id || "(missing id)"} is not linked in this chat. Ask the author to @-link it first.`;
}

// Spec: ATL-1, ATL-2, ATL-3, ATL-5, ATL-7, ATL-8, ATL-9, ATL-10, ATL-11, ATL-12, ATL-13, ATL-14, MEM-4
/** Runs one tool call strictly within `ctx.scope`; errors return as text so the model can recover. */
export async function runTool(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const deps: ToolDeps = { ...DEFAULT_DEPS, ...ctx.deps };
  const { scope } = ctx;

  try {
    switch (name) {
      case "read_current_page": {
        if (!scope.currentPageId) return { content: "This chat is not attached to a note page." };
        const md = await deps.pageMarkdown(scope.currentPageId);
        return { content: md ? out(md) : "No such page." };
      }
      case "read_page": {
        const id = text(args["page_id"]);
        if (!id || !scope.pageIds.has(id)) return { content: unlinkedError("page", id) };
        const md = await deps.pageMarkdown(id);
        return { content: md ? out(md) : "No such page." };
      }
      case "read_block": {
        const id = text(args["block_id"]);
        if (!id) return { content: unlinkedError("block", id) };
        const info = await deps.blockInfo(id);
        if (!info) return { content: "No such block." };
        const allowed = scope.blockIds.has(id) || (info.pageId !== null && scope.pageIds.has(info.pageId));
        if (!allowed) return { content: unlinkedError("block", id) };
        return { content: out({ block_id: id, page_id: info.pageId, type: info.type, text: info.text }) };
      }
      case "read_library_item": {
        const id = text(args["item_id"]);
        if (!id || !scope.libraryItemIds.has(id)) return { content: unlinkedError("library item", id) };
        return { content: out((await itemDetails(id, deps)) ?? "No such item in the library.") };
      }
      case "search_linked_library": {
        if (scope.libraryItemIds.size === 0) {
          return { content: "No library items are linked in this chat yet. Ask the author to @-link a paper, book, or post first." };
        }
        const query = text(args["query"]);
        const { hits, semanticUsed } = await deps.searchScopedLibrary(query, scope.libraryItemIds);
        return {
          content: out({
            search_mode: semanticUsed ? "full-text + semantic" : "full-text",
            linked_items: scope.libraryItemIds.size,
            results: hits.slice(0, 40).map((h) => ({
              item_id: h.item.id,
              title: h.item.title,
              authors: h.item.authors,
              year: h.item.year,
              kind: h.item.kind,
              ...(h.label ? { where: h.label } : {}),
              ...(h.loc ? { loc: h.loc } : {}),
              ...(h.snippet ? { excerpt: h.snippet } : {}),
            })),
          }),
        };
      }
      case "read_pdf_pages": {
        const id = text(args["item_id"]);
        if (!id || !scope.libraryItemIds.has(id)) return { content: unlinkedError("library item", id) };
        const from = Math.max(1, num(args["from_page"], 1));
        const to = Math.min(num(args["to_page"], from), from + PDF_PAGES_PER_READ - 1);
        const r = await deps.itemPdfText(id, from, to);
        return { content: out({ item_id: id, pages_in_pdf: r.pages, pages: r.text }) };
      }
      // Spec: ATL-10
      case "read_section": {
        const id = text(args["item_id"]);
        if (!id || !scope.libraryItemIds.has(id)) return { content: unlinkedError("library item", id) };
        const s = await deps.htmlSectionText(id, text(args["section_id"]) || null);
        return { content: s ? out(s) : "No such section: read_library_item lists an item's text_sections." };
      }
      // Spec: ATL-7, ATL-8, ATL-11
      case "view_pdf_page": {
        const id = text(args["item_id"]);
        if (!id || !scope.libraryItemIds.has(id)) return { content: unlinkedError("library item", id) };
        const page = Math.max(1, num(args["page"], 1));
        if (!ctx.canSeeImages) {
          return {
            content: out({
              item_id: id,
              page,
              picture: "Your model can't read images, so no rendered page was attached. Use read_pdf_pages for the text instead.",
            }),
          };
        }
        const rendered = await deps.renderPdfPageImage(id, page, SCREENSHOT_WIDTH);
        return {
          content: out({
            item_id: id,
            page,
            pages_in_pdf: rendered.pages,
            width: rendered.width,
            height: rendered.height,
            picture: "A rendered image of this PDF page follows this result.",
          }),
          image: rendered.image,
          imageCaption: `Rendered image of PDF page ${page} of ${id}, for view_pdf_page.`,
        };
      }
      // Spec: ATL-7, ATL-8, ATL-13
      case "view_image": {
        const id = text(args["block_id"]);
        if (!id) return { content: unlinkedError("image block", id) };
        const info = await deps.readBlockImage(id, { maxWidth: SCREENSHOT_WIDTH, includeImage: ctx.canSeeImages });
        if (!info) return { content: "No such image block." };
        const allowed = scope.blockIds.has(id) || (info.pageId !== null && scope.pageIds.has(info.pageId));
        if (!allowed) return { content: unlinkedError("image block", id) };
        if (!info.imageId) return { content: "This image block has no image yet." };
        if (!ctx.canSeeImages) {
          return {
            content: out({
              block_id: id,
              caption: info.caption,
              picture: "Your model can't read images, so no image was attached.",
            }),
          };
        }
        if (!info.image) {
          return {
            content: out({
              block_id: id,
              caption: info.caption,
              picture: "This image hasn't reached this device yet.",
            }),
          };
        }
        return {
          content: out({
            block_id: id,
            image_id: info.imageId,
            caption: info.caption,
            picture: "The image from this block follows this result.",
          }),
          image: info.image,
          imageCaption: info.caption
            ? `Image from block ${id} (${info.caption}), for view_image.`
            : `Image from block ${id}, for view_image.`,
        };
      }
      // Spec: ATL-14
      case "update_library_metadata": {
        const id = text(args["item_id"]);
        if (!id || !scope.libraryItemIds.has(id)) return { content: unlinkedError("library item", id) };
        const existing = await deps.getItem(id);
        if (!existing) return { content: "No such item in the library." };
        const validated = validateLibraryMetadataPatch(args, existing.kind);
        if (!validated.ok) return { content: validated.error };
        await deps.curateLibraryMetadata(id, validated.patch);
        const updated = await itemDetails(id, deps);
        return {
          content: out({
            item_id: id,
            updated_fields: validated.fields,
            ...(updated ? { item: updated } : {}),
          }),
        };
      }
      // Spec: ATL-14
      case "set_library_toc": {
        const id = text(args["item_id"]);
        if (!id || !scope.libraryItemIds.has(id)) return { content: unlinkedError("library item", id) };
        const existing = await deps.getItem(id);
        if (!existing) return { content: "No such item in the library." };
        if (existing.kind === "thread" || existing.kind === "summary") {
          return { content: `Cannot set table of contents on a ${existing.kind}: its structure is managed automatically.` };
        }
        const validated = validateCuratedToc(args["entries"], existing.pages);
        if (!validated.ok) return { content: validated.error };
        const { readingRefreshed } = await deps.curateLibraryToc(id, validated.toc);
        return {
          content: out({
            item_id: id,
            entries_saved: validated.totalEntries,
            top_level_entries: validated.toc.length,
            reading_refreshed: readingRefreshed,
            contents: validated.toc.length === 0 ? "cleared" : contentsLines(validated.toc).join("\n"),
          }),
        };
      }
      // Spec: ATL-12
      case "set_chat_title": {
        const cleaned = cleanChatTitle(text(args["title"]));
        if (!cleaned) return { content: "Cannot set chat title: the title was empty." };
        if (!ctx.setChatTitle) return { content: "Cannot set chat title: no active chat." };
        await ctx.setChatTitle(cleaned);
        return { content: `Chat title updated to “${cleaned}”.` };
      }
      case "remember": {
        const kind = args["kind"];
        const what = text(args["text"]);
        if (!what) return { content: "Nothing to remember: the text was empty." };
        return { content: `Remembered as ${await deps.addMemory(isMemoryKind(kind) ? kind : "note", what)}.` };
      }
      case "update_memory":
        return { content: (await deps.updateMemory(text(args["memory_id"]), { text: text(args["text"]) })) ? "Updated." : "No such memory entry." };
      case "forget":
        return { content: (await deps.deleteMemory(text(args["memory_id"]))) ? "Forgotten." : "No such memory entry." };
      default:
        return { content: `There is no tool called ${name}.` };
    }
  } catch (e) {
    return { content: `The tool failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}
