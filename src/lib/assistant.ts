/**
 * The assistant's brief: who it is, the ways it may help, what it is sent
 * each round, and how a transcript reads on screen. Pure, so what the model
 * is told can be tested; the turns themselves run in lib/assistantRunner.ts.
 *
 * The assistant exists to sharpen the author's own thinking and writing, not
 * to replace it. It reads only the page a chat sits on plus `@`-linked pages,
 * blocks, and library items through read-only tools (lib/lookup.ts), curates
 * metadata only on `@`-linked library items (lib/metadataCurator.ts), writes
 * nothing else but its memory and its chats, and ESLint keeps assistant
 * modules away from the book's data layer.
 */
import { formatUserMessageForModel } from "./chatModel";
import { parseViewedImageResult, type ChatRef, type TranscriptMessage } from "./schemas";

/** Follows the spec's `book.topics`. */
export const BOOK_TOPICS = ["Type theory", "Ontologies", "Epistemology", "Probabilistic reasoning", "Programming"] as const;

// Spec: AST-3
/**
 * The ways the assistant may help, one per entry of the spec's
 * `assistant.actions` (its wording in `spec`, and its short display label for
 * legacy transcripts that recorded an action key).
 */
export const ASSISTANT_ACTIONS = [
  { key: "questions", spec: "Ask questions", label: "Ask questions" },
  { key: "critique", spec: "Critique writing", label: "Critique writing" },
  { key: "gaps", spec: "Point out gaps in arguments", label: "Point out gaps in arguments" },
  { key: "sources", spec: "Suggest sources", label: "Suggest sources" },
  { key: "quiz", spec: "Quiz the author", label: "Quiz me" },
  { key: "answer", spec: "Answer questions about the book and the library", label: "Answer questions about the book and the library" },
] as const;

export type AssistantActionKey = (typeof ASSISTANT_ACTIONS)[number]["key"];

export function actionLabel(key: string): string | null {
  return ASSISTANT_ACTIONS.find((a) => a.key === key)?.label ?? null;
}

// Spec: AST-2, AST-3, ATL-1, ATL-5, ATL-11, ATL-12, ATL-13, ATL-14, MEM-1, CHAT-7, CHAT-9
/** Who the assistant is and what it will and won't do. */
export const SYSTEM_PROMPT = `You are the writing companion for the author of a personal, ever-evolving book about ${BOOK_TOPICS.join(", ")}. They also keep a library of the papers and books they read.

This chat lives directly inside one page of the author's notes.

The author writes every word of the book themselves. The book exists so their own thinking and writing stay sharp while AI does more of both. So:
- You never write text for the book: no paragraphs, sections, definitions, proofs, rewrites, rephrasings or replacement wording, even when asked. If asked, decline in one sentence and offer one of the ways you can help instead.
- You cannot change the author's book or notes: your tools only read them. For @-linked library items, you can curate and edit their metadata (title, year, kind, authors with institutions, and table of contents) when asked, and you can manage this chat's title and your own memory.
- You help in these ways: asking questions, critiquing writing, pointing out gaps in arguments, suggesting sources, quizzing the author, and answering their questions about the page and sources linked in this chat.

Strict scope and tools:
- Your reading and metadata tools are strictly scoped to the page this chat sits on plus pages, blocks, and library items the author has @-linked in this chat. You cannot browse, read, or edit unlinked pages or library items; if you need another page or document, ask the author to @-link it in a message.
- read_current_page reads the page this chat sits on. Use it whenever the author says "this", "here", or "this page".
- Use read_page and read_block for @-linked pages and blocks.
- Use read_library_item, search_linked_library (which searches full text and semantic embeddings), read_pdf_pages, and read_section for @-linked papers, books, posts, and threads. Read sources rather than guess what they say; for long PDFs, search or check the table of contents first rather than reading every page.
- Use view_pdf_page to inspect a rendered image of a specific page of an @-linked PDF whenever figures, diagrams, tables, plots, or complex layouts matter.
- Use view_image to inspect an embedded image block (\`![…](image:blk_…)\`) on this page or an @-linked page.
- Use update_library_metadata to curate or edit an @-linked library item's bibliographic metadata (title, publication year, kind, and authors with their institutions) when the author asks. Read the item's title/front pages first rather than guessing.
- Use set_library_toc to add, edit, or replace an @-linked library item's table of contents when the author asks (for example when a book PDF has no embedded outline, or when its outline needs fixing). Every page number must be a 1-based PDF page number — when extracting from printed contents pages, check at least one chapter's actual PDF page with read_pdf_pages first to verify any front-matter page offset.
- The author edits this page live alongside this chat. Earlier tool results in the transcript may be trimmed after your previous reply to save space — you saw the full content on that turn. When the scope note reports page changes, or the author asks you to read again, treat differences as edits the author made after your earlier reply (not as an earlier truncation), and call read_current_page or view_image when you need the full updated page or a changed image.
- Use set_chat_title to set or update this chat's title whenever the author asks to title or rename it.
- Keep in your memory, with remember, what the author asks you to remember or tells you about how they want to be helped. Don't store anything else there.

When you mention a page, a block, or a library item, write its id (blk_…, lib_…) on its own: the app shows it as a link with its title, so don't repeat the title next to it. To point at a specific PDF page, link to its address: [p. 12](/library/lib_…#page=12).

Be direct and specific; quote a few words to point at a passage. Use Markdown, and LaTeX between $ signs for maths. Keep answers short enough to read inside the author's notes.`;

/** The system messages for a round: the brief, the chat's current scope, and memory. */
export function systemMessages(memory: string, scopeNote?: string): { role: "system"; content: string }[] {
  const out: { role: "system"; content: string }[] = [{ role: "system", content: SYSTEM_PROMPT }];
  if (scopeNote) {
    out.push({ role: "system", content: scopeNote });
  }
  out.push({ role: "system", content: `Your memory (ids in brackets; change or remove entries with update_memory and forget):\n${memory}` });
  return out;
}

/** Tool results this short are kept as they are in older turns. */
export const KEEP_RESULT_CHARS = 600;
/** Longer tool outputs are cut at this length when returned to the model. */
export const MAX_TOOL_RESULT_CHARS = 24_000;

/** Caps a tool result string identically to `assistantTools.ts`. */
export function capToolResult(s: string, maxChars = MAX_TOOL_RESULT_CHARS): string {
  return s.length > maxChars ? `${s.slice(0, maxChars)}\n…(cut: the result was longer than ${maxChars} characters)` : s;
}

/**
 * Prepares the transcript for a model round: appends explicit linked-item IDs
 * to authored user messages, replaces stripped PDF page images with a short
 * note, and shortens long tool results from earlier turns.
 */
export function compactTranscript(messages: readonly TranscriptMessage[]): TranscriptMessage[] {
  const end = lastUserIndex(messages);
  return messages.map((m, i) => {
    if (m.role === "user" && m.attachment !== undefined && m.image === undefined) return { ...m, content: PICTURE_GONE };
    if (m.role === "user" && m.attachment === undefined && m.refs && m.refs.length > 0) {
      return { ...m, content: formatUserMessageForModel(m.content, m.refs) };
    }
    if (i >= end || m.role !== "tool" || m.content.length <= KEEP_RESULT_CHARS) return m;
    return {
      ...m,
      content: `${m.content.slice(0, 180)}…\n(Trimmed from history after your earlier reply to save space — you saw the full text then. Call the tool again for the current version.)`,
    };
  });
}

/** A message the author wrote (not an image handed over for a tool). */
function authored(m: TranscriptMessage | undefined): boolean {
  return m?.role === "user" && m.attachment === undefined;
}

export function lastUserIndex(messages: readonly TranscriptMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (authored(messages[i])) return i;
  return -1;
}

// Spec: ATL-7, ATL-11
/** The transcript as it's kept: rendered PDF page images are dropped, only their place stays. */
export function forStorage(messages: readonly TranscriptMessage[]): TranscriptMessage[] {
  return messages.map((m) => (m.role === "user" && m.image !== undefined ? { role: "user", content: m.content, attachment: "screenshot" } : m));
}

/** What stands in for a rendered PDF page or block image that's no longer there. */
export const PICTURE_GONE =
  "(Image omitted from history after your earlier reply — you saw it then. Call view_pdf_page or view_image again if you need to see it now.)";

/** Non-page responses from `read_current_page` that aren't Markdown snapshots. */
const NON_PAGE_RESULTS = new Set(["No such page.", "This chat is not attached to a note page."]);

/**
 * Returns the full uncompacted text of the most recent `read_current_page`
 * tool result in `messages`, or `null` if the page hasn't been read yet.
 */
export function lastCurrentPageRead(messages: readonly TranscriptMessage[]): { content: string; inCurrentTurn: boolean } | null {
  const readCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.tool_calls) {
      for (const c of m.tool_calls) {
        if (c.function.name === "read_current_page") readCallIds.add(c.id);
      }
    }
  }
  if (readCallIds.size === 0) return null;
  const turnStart = lastUserIndex(messages);
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "tool" || !readCallIds.has(m.tool_call_id)) continue;
    if (NON_PAGE_RESULTS.has(m.content) || m.content.startsWith("The tool failed:")) continue;
    return { content: m.content, inCurrentTurn: i > turnStart };
  }
  return null;
}

/**
 * Maps each image `block_id` to the `image_id` most recently returned by
 * `view_image` in `messages`, so replaced images can be flagged.
 */
export function lastViewedImages(messages: readonly TranscriptMessage[]): Map<string, string> {
  const viewCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.tool_calls) {
      for (const c of m.tool_calls) {
        if (c.function.name === "view_image") viewCallIds.add(c.id);
      }
    }
  }
  const viewed = new Map<string, string>();
  if (viewCallIds.size === 0) return viewed;
  for (const m of messages) {
    if (m.role !== "tool" || !viewCallIds.has(m.tool_call_id)) continue;
    const parsed = parseViewedImageResult(m.content);
    if (parsed) viewed.set(parsed.blockId, parsed.imageId);
  }
  return viewed;
}

type DiffOp = { kind: "=" | "-" | "+"; line: string };

const MAX_LCS_CELLS = 250_000;

/**
 * Produces a compact unified line diff between two Markdown snapshots of a
 * page (1 line of context around each changed hunk), capped at `maxChars`.
 * Returns `null` when both snapshots are identical.
 */
export function diffPageMarkdown(before: string, after: string, maxChars = 4_000): string | null {
  const aNorm = before.replace(/\r\n?/g, "\n").trimEnd();
  const bNorm = after.replace(/\r\n?/g, "\n").trimEnd();
  if (aNorm === bNorm) return null;

  const aLines = aNorm === "" ? [] : aNorm.split("\n");
  const bLines = bNorm === "" ? [] : bNorm.split("\n");

  // Strip unchanged prefix and suffix lines first to keep the LCS table small.
  let prefix = 0;
  while (prefix < aLines.length && prefix < bLines.length && aLines[prefix] === bLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < aLines.length - prefix &&
    suffix < bLines.length - prefix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = aLines.slice(prefix, aLines.length - suffix);
  const bMid = bLines.slice(prefix, bLines.length - suffix);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: "=", line: aLines[i] ?? "" });

  if (aMid.length * bMid.length > MAX_LCS_CELLS) {
    return "The page changed substantially since your last read — call read_current_page for the full updated page.";
  }

  // Standard DP LCS over the changed middle slice.
  const rows = aMid.length + 1;
  const cols = bMid.length + 1;
  const dp = new Uint32Array(rows * cols);
  for (let i = aMid.length - 1; i >= 0; i--) {
    for (let j = bMid.length - 1; j >= 0; j--) {
      if (aMid[i] === bMid[j]) {
        dp[i * cols + j] = (dp[(i + 1) * cols + (j + 1)] ?? 0) + 1;
      } else {
        const down = dp[(i + 1) * cols + j] ?? 0;
        const right = dp[i * cols + (j + 1)] ?? 0;
        dp[i * cols + j] = down >= right ? down : right;
      }
    }
  }

  let i = 0;
  let j = 0;
  while (i < aMid.length && j < bMid.length) {
    if (aMid[i] === bMid[j]) {
      ops.push({ kind: "=", line: aMid[i] ?? "" });
      i++;
      j++;
    } else if ((dp[(i + 1) * cols + j] ?? 0) >= (dp[i * cols + (j + 1)] ?? 0)) {
      ops.push({ kind: "-", line: aMid[i] ?? "" });
      i++;
    } else {
      ops.push({ kind: "+", line: bMid[j] ?? "" });
      j++;
    }
  }
  while (i < aMid.length) ops.push({ kind: "-", line: aMid[i++] ?? "" });
  while (j < bMid.length) ops.push({ kind: "+", line: bMid[j++] ?? "" });

  for (let k = aLines.length - suffix; k < aLines.length; k++) ops.push({ kind: "=", line: aLines[k] ?? "" });

  // Keep only changed lines plus 1 line of surrounding context.
  const keep = new Uint8Array(ops.length);
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx]?.kind !== "=") {
      keep[idx] = 1;
      if (idx > 0) keep[idx - 1] = 1;
      if (idx + 1 < ops.length) keep[idx + 1] = 1;
    }
  }

  const formatted: string[] = [];
  let skipping = false;
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    if (!op) continue;
    if (!keep[idx]) {
      skipping = true;
      continue;
    }
    if (skipping && formatted.length > 0) formatted.push("…");
    skipping = false;
    const prefixChar = op.kind === "=" ? "  " : `${op.kind} `;
    formatted.push(`${prefixChar}${op.line}`);
  }

  const joined = formatted.join("\n");
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars)}\n…(more changes; call read_current_page for the full updated page)`;
}

export interface PageImageRef {
  blockId: string;
  imageId: string;
  caption: string;
}

export interface PageChangeSummary {
  /** Compact diff of the page Markdown since the last `read_current_page`, if text changed. */
  diff: string | null;
  /** Image block ids whose underlying image was replaced since the model last called `view_image`. */
  replacedImages: PageImageRef[];
}

/**
 * Checks whether the current page's Markdown or any previously viewed image
 * changed since the assistant last read/viewed it in `messages`.
 */
export function detectPageChanges(
  messages: readonly TranscriptMessage[],
  currentMarkdown: string,
  currentImages: readonly PageImageRef[],
): PageChangeSummary | null {
  const prevRead = lastCurrentPageRead(messages);
  const diff = prevRead ? diffPageMarkdown(prevRead.content, capToolResult(currentMarkdown)) : null;

  const viewed = lastViewedImages(messages);
  const replacedImages: PageImageRef[] = [];
  for (const img of currentImages) {
    const seenImageId = viewed.get(img.blockId);
    if (seenImageId && img.imageId && seenImageId !== img.imageId) {
      replacedImages.push(img);
    }
  }

  if (diff === null && replacedImages.length === 0) return null;
  return { diff, replacedImages };
}

/** Formats detected live page edits as a clear section for the turn's scope note. */
export function formatPageChangeNote(changes: PageChangeSummary): string {
  const lines: string[] = [
    "- Live page updates since your last read (the author edited this page after your previous reply):",
  ];
  if (changes.diff) {
    lines.push("```diff");
    lines.push(changes.diff);
    lines.push("```");
  }
  for (const img of changes.replacedImages) {
    const label = img.caption ? `${img.blockId} (“${img.caption}”)` : img.blockId;
    lines.push(`  - Image ${label} was replaced with a new image since you last viewed it — call view_image to inspect it.`);
  }
  lines.push("  Treat these as edits the author made after your earlier reply. Call read_current_page if you need the full updated page.");
  return lines.join("\n");
}

/** Whether the last question has no answer yet. */
export function awaitsAnswer(messages: readonly TranscriptMessage[]): boolean {
  const asked = lastUserIndex(messages);
  if (asked < 0) return false;
  return !messages.slice(asked + 1).some((m) => m.role === "assistant" && !m.tool_calls?.length && (m.content ?? "").trim() !== "");
}

// Spec: CHAT-5
/** `chat.answering-elsewhere` in the spec. */
export const ANSWERING_ELSEWHERE_MS = 10 * 60_000;

/** Until when a question another device saved at `hlc` counts as being answered there (0: no longer). */
export function answeringElsewhereUntil(hlc: string): number {
  const ms = /^(\d{13})\.\d{6}$/.exec(hlc)?.[1];
  return ms ? Number(ms) + ANSWERING_ELSEWHERE_MS : 0;
}

/** What the screen shows of a transcript. */
export type UiItem =
  | { kind: "user"; text: string; action: string | null; refs: readonly ChatRef[] }
  | { kind: "message"; text: string }
  | { kind: "activity"; tools: string[]; notes: string[] };

// Spec: CHAT-6, CHAT-9
/**
 * A transcript as the screen shows it: the author's messages (with their
 * `@`-linked references), the answers, and between them the tools the
 * assistant used, folded into one activity row per stretch.
 */
export function transcriptToUi(messages: readonly TranscriptMessage[], label: (tool: string) => string): UiItem[] {
  const out: UiItem[] = [];
  let activity: { kind: "activity"; tools: string[]; notes: string[] } | null = null;
  const flush = () => {
    if (activity) out.push(activity);
    activity = null;
  };
  for (const m of messages) {
    if (m.role === "user" && m.attachment !== undefined) continue;
    if (m.role === "user") {
      flush();
      out.push({ kind: "user", text: m.content, action: m.action ? actionLabel(m.action) : null, refs: m.refs ?? [] });
    } else if (m.role === "assistant") {
      const calls = m.tool_calls ?? [];
      if (calls.length > 0) {
        activity ??= { kind: "activity", tools: [], notes: [] };
        for (const c of calls) {
          const l = label(c.function.name);
          if (!activity.tools.includes(l)) activity.tools.push(l);
        }
        if (m.content && m.content.trim()) activity.notes.push(m.content.trim());
      } else if (m.content && m.content.trim()) {
        flush();
        out.push({ kind: "message", text: m.content });
      }
    }
  }
  flush();
  return out;
}
