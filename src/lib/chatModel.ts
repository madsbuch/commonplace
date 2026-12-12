// ---------------------------------------------------------------------------
// Pure model for note-embedded chats (CHAT-1, CHAT-9, ATL-1, US-35):
// - converting between stored `blocks.props.refs` (`libraryLink`/`pageLink`)
//   and chat scope references (`ChatRef`),
// - computing the strict read scope of a chat (current page + `@`-linked
//   pages, blocks, and library items),
// - formatting user messages for the model with explicit linked IDs,
// - detecting `@query` in the chat composer,
// - recovering references from pre-rework `look_at_screen` transcripts.
// ---------------------------------------------------------------------------

import {
  parseLegacyToolResultRefs,
  parseToolArgs,
  type BlockRef,
  type ChatRef,
  type TranscriptMessage,
} from "./schemas";

/** Everything a chat is allowed to read: the page it sits on plus `@`-linked items. */
export interface ChatScope {
  currentPageId: string | null;
  pageIds: ReadonlySet<string>;
  blockIds: ReadonlySet<string>;
  libraryItemIds: ReadonlySet<string>;
  /** Deduplicated `@`-linked references (initial block refs + message refs), in order. */
  refs: readonly ChatRef[];
}

/** Stable deduplication key for a chat reference. */
export function chatRefKey(ref: ChatRef): string {
  if (ref.kind === "library") return `lib:${ref.itemId}`;
  return ref.blockId ? `blk:${ref.pageId}:${ref.blockId}` : `page:${ref.pageId}`;
}

/** Deduplicates references while keeping first-seen order (prefers a richer title if the first was "Untitled"). */
export function dedupeChatRefs(refs: readonly ChatRef[]): ChatRef[] {
  const byKey = new Map<string, ChatRef>();
  const order: string[] = [];
  for (const ref of refs) {
    const key = chatRefKey(ref);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, ref);
      order.push(key);
    } else if ((existing.title === "" || existing.title === "Untitled") && ref.title !== "" && ref.title !== "Untitled") {
      byKey.set(key, ref);
    }
  }
  return order.flatMap((k) => {
    const r = byKey.get(k);
    return r ? [r] : [];
  });
}

// Spec: CHAT-9
/** Converts stored `blocks.props.refs` entries into `ChatRef` objects. */
export function blockRefsToChatRefs(refs: readonly BlockRef[]): ChatRef[] {
  const out: ChatRef[] = [];
  for (const r of refs) {
    if (r.type === "libraryLink") {
      if (!r.props.itemId) continue;
      out.push({ kind: "library", itemId: r.props.itemId, title: r.props.title ?? "" });
    } else {
      if (!r.props.pageId) continue;
      out.push({
        kind: "page",
        pageId: r.props.pageId,
        ...(r.props.blockId ? { blockId: r.props.blockId } : {}),
        title: r.props.title ?? "",
      });
    }
  }
  return dedupeChatRefs(out);
}

// Spec: CHAT-9
/** Converts `ChatRef` objects to `blocks.props.refs` format (`libraryLink` matches Rust backlinks). */
export function chatRefsToBlockRefs(refs: readonly ChatRef[]): BlockRef[] {
  return dedupeChatRefs(refs).map((r): BlockRef => {
    if (r.kind === "library") {
      return {
        type: "libraryLink",
        props: r.title ? { itemId: r.itemId, title: r.title } : { itemId: r.itemId },
      };
    }
    return {
      type: "pageLink",
      props: r.title
        ? { pageId: r.pageId, blockId: r.blockId ?? "", title: r.title }
        : { pageId: r.pageId, blockId: r.blockId ?? "" },
    };
  });
}

/** Encodes `ChatRef[]` as JSON for the editor's string prop. */
export function encodeBlockRefs(refs: readonly ChatRef[]): string {
  const blocks = chatRefsToBlockRefs(refs);
  return blocks.length === 0 ? "[]" : JSON.stringify(blocks);
}

// Spec: CHAT-9
/** All unique `@`-linked references on a chat: initial block refs plus every user message's refs. */
export function collectChatRefs(initialRefs: readonly ChatRef[], messages: readonly TranscriptMessage[]): ChatRef[] {
  const all: ChatRef[] = [...initialRefs];
  for (const m of messages) {
    if (m.role === "user" && m.refs && m.refs.length > 0) {
      all.push(...m.refs);
    }
  }
  return dedupeChatRefs(all);
}

// Spec: ATL-1, CHAT-9
/** Builds the strict read scope enforced by assistant tools for a chat turn. */
export function buildChatScope(
  currentPageId: string | null,
  initialRefs: readonly ChatRef[],
  messages: readonly TranscriptMessage[],
): ChatScope {
  const refs = collectChatRefs(initialRefs, messages);
  const pageIds = new Set<string>();
  const blockIds = new Set<string>();
  const libraryItemIds = new Set<string>();
  if (currentPageId) pageIds.add(currentPageId);
  for (const ref of refs) {
    if (ref.kind === "library") {
      libraryItemIds.add(ref.itemId);
    } else {
      pageIds.add(ref.pageId);
      if (ref.blockId) blockIds.add(ref.blockId);
    }
  }
  return { currentPageId, pageIds, blockIds, libraryItemIds, refs };
}

// Spec: CHAT-9, ATL-1
/** Appends explicit linked entity IDs to a user message when sending to the model (not stored in display text). */
export function formatUserMessageForModel(content: string, refs?: readonly ChatRef[]): string {
  if (!refs || refs.length === 0) return content;
  const parts = dedupeChatRefs(refs).map((r) => {
    const label = r.title.trim() || "Untitled";
    if (r.kind === "library") return `${label} (${r.itemId})`;
    if (r.blockId) return `${label} (block ${r.blockId} on page ${r.pageId})`;
    return `${label} (${r.pageId})`;
  });
  return `${content}\n\n[Linked in this message: ${parts.join(", ")}]`;
}

// Spec: CHAT-9
/**
 * Finds an active `@query` right before the cursor in a chat input.
 * `@` triggers at the start of text or after whitespace / opening punctuation,
 * so email addresses like `a@b` do not open the mention menu.
 */
export function chatMentionQueryAt(textBeforeCursor: string): { query: string; offset: number } | null {
  const match = /(?:^|[\s([—–-])@([^\n@]*)$/.exec(textBeforeCursor);
  if (!match) return null;
  const query = match[1] ?? "";
  if (query.length > 60) return null;
  const offset = textBeforeCursor.length - query.length - 1;
  return { query, offset };
}

/**
 * Recovers library and page references from historical pre-rework transcripts
 * (`look_at_screen`, `read_library_item`, `read_page`) for migrating old
 * standalone chats into "Earlier chats".
 */
export function recoverRefsFromLegacyMessages(messages: readonly TranscriptMessage[]): ChatRef[] {
  const callById = new Map<string, { name: string; args: Record<string, unknown> }>();
  const recovered: ChatRef[] = [];

  for (const m of messages) {
    if (m.role === "user" && m.refs) {
      recovered.push(...m.refs);
    } else if (m.role === "assistant" && m.tool_calls) {
      for (const call of m.tool_calls) {
        callById.set(call.id, { name: call.function.name, args: parseToolArgs(call.function.arguments) });
      }
    } else if (m.role === "tool") {
      const call = callById.get(m.tool_call_id);
      if (!call) continue;
      if (call.name === "look_at_screen" || call.name === "read_library_item") {
        recovered.push(...parseLegacyToolResultRefs(m.content, call.name));
      } else if (call.name === "read_page") {
        const pageId = typeof call.args["page_id"] === "string" ? call.args["page_id"].trim() : "";
        if (pageId && m.content !== "No such page.") {
          const heading = m.content.split("\n")[0]?.replace(/^#+\s*/, "").trim();
          recovered.push({ kind: "page", pageId, title: heading || "Untitled" });
        }
      }
    }
  }
  return dedupeChatRefs(recovered);
}
