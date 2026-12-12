// ---------------------------------------------------------------------------
// Note-embedded chat lifecycle helpers (CHAT-1, CHAT-3, CHAT-9):
// - idempotent, sync-safe migration of pre-rework standalone chats into an
//   "Earlier chats" page as collapsed chat blocks (using deterministic ids);
// - "Discuss in a note" shortcut from a library item;
// - resolving which page and block own a given chatId (for full-screen view).
// ---------------------------------------------------------------------------

import {
  createBlockWithId,
  createPage,
  createPageWithId,
  loadBlock,
  loadPage,
  loadSkeleton,
  pageOfBlock,
} from "./book";
import { parseProps } from "./bookModel";
import { blockRefsToChatRefs, chatRefsToBlockRefs, recoverRefsFromLegacyMessages } from "./chatModel";
import { createChat, getChat, listChats } from "./chats";
import { getSetting, setSetting } from "./db";
import { derivedId, newId } from "./ids";
import { parseBlockRefsValue, type ChatRef } from "./schemas";
import { SETTING_KEYS } from "./settings";

export const EARLIER_CHATS_TITLE = "Earlier chats";
export const EARLIER_CHATS_PAGE_KEY = "earlier-chats-page";

export function chatBlockMigrationKey(chatId: string): string {
  return `chat-block:${chatId}`;
}

export interface ChatOwner {
  pageId: string;
  pageTitle: string;
  blockId: string;
  refs: ChatRef[];
}

/** Finds the live page and `chat` block that own `chatId`, or null if none does. */
export async function findChatOwner(chatId: string): Promise<ChatOwner | null> {
  const skeleton = await loadSkeleton();
  for (const s of skeleton) {
    if (s.type !== "chat") continue;
    const row = await loadBlock(s.id);
    if (!row || row.deletedAt !== null) continue;
    const props = parseProps(row.props);
    if (props["chatId"] !== chatId) continue;
    const pageId = await pageOfBlock(row.id);
    if (!pageId) continue;
    const page = await loadPage(pageId);
    const refs = blockRefsToChatRefs(parseBlockRefsValue(props["refs"]));
    return {
      pageId,
      pageTitle: page?.title ?? "Untitled",
      blockId: row.id,
      refs,
    };
  }
  return null;
}

// Spec: CHAT-3, CHAT-9
/** Creates a new note page ("Notes on <title>") containing a chat block pre-linked to a library item. */
export async function createNoteWithChatForItem(item: {
  id: string;
  title: string;
}): Promise<{ pageId: string; blockId: string; chatId: string }> {
  const title = item.title.trim() || "Untitled";
  const pageId = await createPage(null, `Notes on ${title}`);
  const chatId = await createChat();
  const blockId = newId("blocks");
  const refs = chatRefsToBlockRefs([{ kind: "library", itemId: item.id, title }]);
  await createBlockWithId({
    id: blockId,
    type: "chat",
    parentId: pageId,
    pageId,
    props: { chatId, collapsed: false, refs },
    content: "",
  });
  return { pageId, blockId, chatId };
}

// Spec: CHAT-1
/**
 * Moves any pre-existing standalone chats into a top-level "Earlier chats"
 * page as collapsed `chat` blocks. Deterministic ids make this idempotent
 * across offline devices syncing later, and deleted migrated rows are never
 * recreated.
 */
export async function migrateStandaloneChats(): Promise<{ migrated: number; pageId: string | null }> {
  if ((await getSetting(SETTING_KEYS.chatsMigrated)) === "1") {
    return { migrated: 0, pageId: null };
  }

  const summaries = await listChats();
  if (summaries.length === 0) {
    await setSetting(SETTING_KEYS.chatsMigrated, "1");
    return { migrated: 0, pageId: null };
  }

  const skeleton = await loadSkeleton();
  const attached = new Set<string>();
  for (const s of skeleton) {
    if (s.type !== "chat") continue;
    const row = await loadBlock(s.id);
    if (!row || row.deletedAt !== null) continue;
    const id = parseProps(row.props)["chatId"];
    if (typeof id === "string" && id) attached.add(id);
  }

  const standalone: NonNullable<Awaited<ReturnType<typeof getChat>>>[] = [];
  for (const s of summaries) {
    if (attached.has(s.id)) continue;
    const full = await getChat(s.id);
    if (full && full.messages.length > 0) standalone.push(full);
  }

  if (standalone.length === 0) {
    await setSetting(SETTING_KEYS.chatsMigrated, "1");
    return { migrated: 0, pageId: null };
  }

  const pageId = await derivedId("blocks", EARLIER_CHATS_PAGE_KEY);
  const existingPage = await loadBlock(pageId);
  if (existingPage && existingPage.deletedAt !== null) {
    await setSetting(SETTING_KEYS.chatsMigrated, "1");
    return { migrated: 0, pageId: null };
  }
  if (!existingPage) {
    await createPageWithId(pageId, null, EARLIER_CHATS_TITLE);
  }

  let migrated = 0;
  for (const chat of standalone) {
    const blockId = await derivedId("blocks", chatBlockMigrationKey(chat.summary.id));
    const refs = chatRefsToBlockRefs(recoverRefsFromLegacyMessages(chat.messages));
    const created = await createBlockWithId({
      id: blockId,
      type: "chat",
      parentId: pageId,
      pageId,
      props: { chatId: chat.summary.id, collapsed: true, refs },
      content: "",
    });
    if (created) migrated += 1;
  }

  await setSetting(SETTING_KEYS.chatsMigrated, "1");
  return { migrated, pageId };
}
