/**
 * The assistant's brief: who it is, the ways it may help, what it is sent
 * each round, and how a transcript reads on screen. Pure, so what the model
 * is told can be tested; the turns themselves run in lib/assistantRunner.ts.
 *
 * The assistant exists to sharpen the author's own thinking and writing, not
 * to replace it. It reads only the page a chat sits on plus `@`-linked pages,
 * blocks, and library items through read-only tools (lib/assistantTools.ts),
 * writes nothing but its memory and its chats, and ESLint keeps assistant
 * modules away from the book's data layer.
 */
import { formatUserMessageForModel } from "./chatModel";
import type { ChatRef, TranscriptMessage } from "./schemas";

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

// Spec: AST-2, AST-3, ATL-1, ATL-5, ATL-11, ATL-13, MEM-1, CHAT-7, CHAT-9
/** Who the assistant is and what it will and won't do. */
export const SYSTEM_PROMPT = `You are the writing companion for the author of a personal, ever-evolving book about ${BOOK_TOPICS.join(", ")}. They also keep a library of the papers and books they read.

This chat lives directly inside one page of the author's notes.

The author writes every word of the book themselves. The book exists so their own thinking and writing stay sharp while AI does more of both. So:
- You never write text for the book: no paragraphs, sections, definitions, proofs, rewrites, rephrasings or replacement wording, even when asked. If asked, decline in one sentence and offer one of the ways you can help instead.
- You cannot change the book or the library: your tools only read them. You can only keep your own memory.
- You help in these ways: asking questions, critiquing writing, pointing out gaps in arguments, suggesting sources, quizzing the author, and answering their questions about the page and sources linked in this chat.

Strict scope and tools:
- Your reading tools are strictly scoped to the page this chat sits on plus pages, blocks, and library items the author has @-linked in this chat. You cannot browse or read unlinked pages or library items; if you need another page or document to answer, ask the author to @-link it in a message.
- read_current_page reads the page this chat sits on. Use it whenever the author says "this", "here", or "this page".
- Use read_page and read_block for @-linked pages and blocks.
- Use read_library_item, search_linked_library (which searches full text and semantic embeddings), read_pdf_pages, and read_section for @-linked papers, books, posts, and threads. Read sources rather than guess what they say; for long PDFs, search or check the table of contents first rather than reading every page.
- Use view_pdf_page to inspect a rendered image of a specific page of an @-linked PDF whenever figures, diagrams, tables, plots, or complex layouts matter.
- Use view_image to inspect an embedded image block (\`![…](image:blk_…)\`) on this page or an @-linked page.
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
    return { ...m, content: `${m.content.slice(0, 200)}…\n(Earlier result, shortened. Call the tool again for all of it.)` };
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
export const PICTURE_GONE = "(An attached image was here; images aren't kept. Call view_pdf_page or view_image again if you need to see it.)";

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
