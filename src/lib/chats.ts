// Chats with the assistant (CHAT-1): one row each, the transcript as JSON,
// rewritten after every round. They sync; a chat continued on two devices at
// once is split by sync, so no turn is lost (SYN-20).

import { z } from "zod";
import { getSetting, nowIso, setSetting, store } from "./db";
import { SETTING_KEYS } from "./settings";
import { newId } from "./ids";
import { parseTranscript, type TranscriptMessage } from "./schemas";

export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: string;
}

const SummarySchema = z
  .object({ id: z.string(), title: z.string(), updated_at: z.string() })
  .transform((r): ChatSummary => ({ id: r.id, title: r.title, updatedAt: r.updated_at }));

export const CHAT_TABLES = ["chats"] as const;
export const NEW_CHAT_TITLE = "New chat";

export async function listChats(): Promise<ChatSummary[]> {
  return z.array(SummarySchema).parse(await store({ op: "chats" }));
}

export async function getChat(id: string): Promise<{ summary: ChatSummary; messages: TranscriptMessage[] } | null> {
  const r = z
    .object({ id: z.string(), title: z.string(), updated_at: z.string(), messages: z.string() })
    .nullable()
    .parse(await store({ op: "chat", id }));
  if (!r) return null;
  return { summary: { id: r.id, title: r.title, updatedAt: r.updated_at }, messages: parseTranscript(r.messages) ?? [] };
}

export async function createChat(): Promise<string> {
  const id = newId("chats");
  await store({ op: "add_chat", id, title: NEW_CHAT_TITLE, at: nowIso() });
  return id;
}

/** A chat's title from its first question: its first line, shortened. */
export function titleFrom(messages: readonly TranscriptMessage[], actionLabel: (key: string) => string | null): string {
  const first = messages.find((m) => m.role === "user");
  if (!first || first.role !== "user") return NEW_CHAT_TITLE;
  const label = first.action ? actionLabel(first.action) : null;
  const line = (label ?? first.content).split("\n")[0]?.trim() ?? "";
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line || NEW_CHAT_TITLE;
}

// Spec: ATL-12
/** Preserves an existing or explicitly set chat title; only derives from the first question while still untitled. */
export function nextChatTitle(
  currentTitle: string,
  messages: readonly TranscriptMessage[],
  actionLabel: (key: string) => string | null,
): string {
  const trimmed = currentTitle.trim();
  if (trimmed !== "" && trimmed !== NEW_CHAT_TITLE) return trimmed;
  return titleFrom(messages, actionLabel);
}

export async function saveChat(id: string, title: string, messages: readonly TranscriptMessage[]): Promise<void> {
  await store({ op: "save_chat", id, title, messages: JSON.stringify(messages), at: nowIso() });
}

export async function deleteChat(id: string): Promise<void> {
  await store({ op: "delete_chat", id });
}

// Spec: CHAT-5
/** Who last wrote a chat, and when (from sync's bookkeeping); null before sync has set up. */
export async function chatVersion(id: string): Promise<{ hlc: string; byThisDevice: boolean } | null> {
  try {
    const r = z.object({ hlc: z.string(), mine: z.boolean() }).nullable().parse(await store({ op: "chat_version", id }));
    return r ? { hlc: r.hlc, byThisDevice: r.mine } : null;
  } catch {
    return null;
  }
}

/** The chat last open on this device (CHAT-3). */
export async function lastChatId(): Promise<string | null> {
  return getSetting(SETTING_KEYS.lastChat);
}

export async function rememberLastChat(id: string): Promise<void> {
  await setSetting(SETTING_KEYS.lastChat, id);
}
