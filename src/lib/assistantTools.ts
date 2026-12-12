// ---------------------------------------------------------------------------
// The assistant's tools: strictly scoped to the page a chat sits on plus the
// pages, blocks, and library items explicitly `@`-linked in the chat (ATL-1),
// plus keeping its own memory (MEM-4). Every reading tool goes through
// lib/lookup.ts, which has no writes (ATL-5).
// ---------------------------------------------------------------------------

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
import type { ToolDef } from "./openrouter";
import type { TocEntry } from "./schemas";

// Spec: ATL-3
/** `assistant.pdf-pages-per-read` in the spec. */
export const PDF_PAGES_PER_READ = 10;
/** Longer results are cut, with a note saying so. */
const MAX_RESULT_CHARS = 24_000;

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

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
  set_chat_title: "chat title",
  remember: "memory",
  update_memory: "memory",
  forget: "memory",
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

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function num(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function out(value: unknown): string {
  const s = typeof value === "string" ? value : JSON.stringify(value, null, 1);
  return s.length > MAX_RESULT_CHARS ? `${s.slice(0, MAX_RESULT_CHARS)}\n…(cut: the result was longer than ${MAX_RESULT_CHARS} characters)` : s;
}

// Spec: ATL-9
/** A table of contents as lines, "  2.1 Title (p. 14)", indented by depth: compact for the model. */
function contentsLines(toc: readonly TocEntry[], depth = 0): string[] {
  return toc.flatMap((e) => [`${"  ".repeat(depth)}${e.title}${e.page !== null ? ` (p. ${e.page})` : ""}`, ...contentsLines(e.children, depth + 1)]);
}

/** Injectable lookup/memory operations (defaults to the live read-only lookup gateway). */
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
    contents: item.toc === null ? "not read yet" : item.toc.length === 0 ? "the PDF has none" : contentsLines(item.toc).join("\n"),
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

/** Normalizes a chat title into a concise single line (empty string if blank). */
export function cleanChatTitle(raw: string): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (!singleLine) return "";
  return singleLine.length > MAX_CHAT_TITLE_CHARS ? `${singleLine.slice(0, MAX_CHAT_TITLE_CHARS - 1).trimEnd()}…` : singleLine;
}

function unlinkedError(kind: string, id: string): string {
  return `Access denied: ${kind} ${id || "(missing id)"} is not linked in this chat. Ask the author to @-link it if you need to read it.`;
}

// Spec: ATL-1, ATL-2, ATL-3, ATL-5, ATL-7, ATL-8, ATL-9, ATL-10, ATL-11, ATL-13, MEM-4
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
            caption: info.caption,
            picture: "The image from this block follows this result.",
          }),
          image: info.image,
          imageCaption: info.caption
            ? `Image from block ${id} (${info.caption}), for view_image.`
            : `Image from block ${id}, for view_image.`,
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
