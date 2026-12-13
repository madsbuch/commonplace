/**
 * Note-embedded chats, driven outside React (CHAT-4): a per-chat state map
 * that owns each chat's transcript, keeps turns running while no screen shows
 * them, saves after every round, and can retry a turn that failed. Multiple
 * chat blocks on the same page subscribe independently to their own `chatId`.
 */
import { useEffect, useSyncExternalStore } from "react";
import {
  ANSWERING_ELSEWHERE_MS,
  answeringElsewhereUntil,
  awaitsAnswer,
  compactTranscript,
  detectPageChanges,
  formatPageChangeNote,
  lastCurrentPageRead,
  lastViewedImages,
  systemMessages,
  actionLabel,
  forStorage,
} from "./assistant";
import { getApiKey, getAssistantModel, loadCachedModels } from "./aiSettings";
import { TOOLS, runTool, toolLabel } from "./assistantTools";
import { buildChatScope, type ChatScope } from "./chatModel";
import { chatVersion, deleteChat, getChat, nextChatTitle, saveChat } from "./chats";
import { flushOpenEditor } from "./editorBridge";
import { onTablesChanged } from "./live";
import { pageImages, pageMarkdown, pageTitle } from "./lookup";
import { listMemory, memoryNote } from "./memory";
import { chatRound, errorMessage } from "./openrouter";
import { parseToolArgs, type ChatRef, type TranscriptMessage } from "./schemas";
import { note } from "./diagnostics";
import { beginWork } from "./work";

/** Rounds of tool use one turn may take before it must answer. */
const MAX_ROUNDS = 16;

export type RunStatus = "idle" | "running" | "error" | "elsewhere" | "no-key";

export interface ChatSessionState {
  chatId: string;
  title: string;
  messages: TranscriptMessage[];
  status: RunStatus;
  /** True once the model has started writing answer text for the current round. */
  writing: boolean;
  /** The tools used so far in the running turn. */
  activeTools: string[];
  error: string | null;
  loaded: boolean;
}

export interface ChatTurnContext {
  pageId: string | null;
  initialRefs?: readonly ChatRef[];
}

interface SessionEntry {
  state: ChatSessionState;
  listeners: Set<() => void>;
  controller: AbortController | null;
  elsewhereTimer: ReturnType<typeof setTimeout> | null;
  loadPromise: Promise<void> | null;
}

const EMPTY_SESSION: ChatSessionState = {
  chatId: "",
  title: "",
  messages: [],
  status: "idle",
  writing: false,
  activeTools: [],
  error: null,
  loaded: false,
};

const sessions = new Map<string, SessionEntry>();

function entryFor(chatId: string): SessionEntry {
  let entry = sessions.get(chatId);
  if (!entry) {
    entry = {
      state: {
        chatId,
        title: "",
        messages: [],
        status: "idle",
        writing: false,
        activeTools: [],
        error: null,
        loaded: false,
      },
      listeners: new Set(),
      controller: null,
      elsewhereTimer: null,
      loadPromise: null,
    };
    sessions.set(chatId, entry);
  }
  return entry;
}

function update(chatId: string, patch: Partial<ChatSessionState>): void {
  const entry = entryFor(chatId);
  entry.state = { ...entry.state, ...patch };
  for (const fn of entry.listeners) fn();
}

export function subscribeChatSession(chatId: string | null, fn: () => void): () => void {
  if (!chatId) return () => undefined;
  const entry = entryFor(chatId);
  entry.listeners.add(fn);
  return () => {
    entry.listeners.delete(fn);
  };
}

export function getChatSessionState(chatId: string | null): ChatSessionState {
  if (!chatId) return EMPTY_SESSION;
  return entryFor(chatId).state;
}

/** Subscribes a React component to one chat's live transcript and run state. */
export function useChatSession(chatId: string | null): ChatSessionState {
  const snapshot = useSyncExternalStore(
    (fn) => subscribeChatSession(chatId, fn),
    () => getChatSessionState(chatId),
  );
  useEffect(() => {
    if (!chatId) return;
    const entry = entryFor(chatId);
    if (!entry.state.loaded && !entry.loadPromise) {
      void loadChatSession(chatId);
    }
  }, [chatId]);
  return snapshot;
}

// Spec: CHAT-5
/** Whether another device saved this chat's open question recently enough to be answering it now. */
async function answeredElsewhere(chatId: string, messages: readonly TranscriptMessage[]): Promise<number> {
  if (!awaitsAnswer(messages)) return 0;
  const v = await chatVersion(chatId);
  if (!v || v.byThisDevice) return 0;
  const until = answeringElsewhereUntil(v.hlc);
  return until > Date.now() ? until : 0;
}

/** Loads `chatId`'s stored transcript into its session entry. */
export async function loadChatSession(chatId: string): Promise<void> {
  const entry = entryFor(chatId);
  if (entry.state.status === "running") return;
  const p = (async () => {
    const chat = await getChat(chatId);
    if (!sessions.has(chatId)) return;
    if (entry.state.status === "running") return;
    if (!chat) {
      update(chatId, { title: "", messages: [], status: "idle", writing: false, activeTools: [], error: null, loaded: true });
      return;
    }
    const until = await answeredElsewhere(chatId, chat.messages);
    if (entry.elsewhereTimer) clearTimeout(entry.elsewhereTimer);
    entry.elsewhereTimer = null;
    if (until > 0) {
      entry.elsewhereTimer = setTimeout(() => void loadChatSession(chatId), Math.min(until - Date.now() + 500, ANSWERING_ELSEWHERE_MS));
    }
    const unanswered = until === 0 && awaitsAnswer(chat.messages);
    update(chatId, {
      title: chat.summary.title,
      messages: chat.messages,
      status: until > 0 ? "elsewhere" : unanswered ? "error" : "idle",
      error: unanswered ? (entry.state.status === "error" && entry.state.error ? entry.state.error : "This question wasn't answered.") : null,
      writing: false,
      activeTools: [],
      loaded: true,
    });
  })();
  entry.loadPromise = p;
  try {
    await p;
  } finally {
    if (entry.loadPromise === p) entry.loadPromise = null;
  }
}

async function ensureLoaded(chatId: string): Promise<void> {
  const entry = entryFor(chatId);
  if (entry.loadPromise) {
    await entry.loadPromise;
    return;
  }
  if (!entry.state.loaded) {
    await loadChatSession(chatId);
  }
}

export async function removeChat(chatId: string): Promise<void> {
  const entry = sessions.get(chatId);
  if (entry) {
    entry.controller?.abort();
    if (entry.elsewhereTimer) clearTimeout(entry.elsewhereTimer);
    update(chatId, { title: "", messages: [], status: "idle", writing: false, activeTools: [], error: null, loaded: true });
    sessions.delete(chatId);
  }
  await deleteChat(chatId);
}

async function persist(chatId: string, messages: TranscriptMessage[]): Promise<void> {
  const current = sessions.get(chatId)?.state.title ?? "";
  const title = nextChatTitle(current, messages, actionLabel);
  // Spec: ATL-7, ATL-12
  await saveChat(chatId, title, forStorage(messages));
  if (sessions.has(chatId)) update(chatId, { title });
}

async function buildScopeNote(scope: ChatScope, messages: readonly TranscriptMessage[]): Promise<string> {
  const lines: string[] = [
    "Scope for this chat (the ONLY page, blocks, and library items your tools may read, and the ONLY library items whose metadata you may curate):",
  ];
  if (scope.currentPageId) {
    const title = (await pageTitle(scope.currentPageId).catch(() => null)) ?? "Untitled";
    lines.push(`- Current page: ${title} (${scope.currentPageId})`);
    const needsCheck = lastCurrentPageRead(messages) !== null || lastViewedImages(messages).size > 0;
    if (needsCheck) {
      const [md, imgs] = await Promise.all([
        pageMarkdown(scope.currentPageId).catch(() => null),
        pageImages(scope.currentPageId).catch(() => []),
      ]);
      if (md !== null) {
        const changes = detectPageChanges(messages, md, imgs);
        if (changes) lines.push(formatPageChangeNote(changes));
      }
    }
  } else {
    lines.push("- Current page: none (detached chat)");
  }
  const linkedPages = scope.refs.filter((r) => r.kind === "page");
  if (linkedPages.length > 0) {
    lines.push("- Linked pages / blocks:");
    for (const r of linkedPages) {
      if (r.kind !== "page") continue;
      const loc = r.blockId ? `block ${r.blockId} on page ${r.pageId}` : r.pageId;
      lines.push(`  - ${r.title || "Untitled"} (${loc})`);
    }
  }
  const linkedItems = scope.refs.filter((r) => r.kind === "library");
  if (linkedItems.length > 0) {
    lines.push("- Linked library items:");
    for (const r of linkedItems) {
      if (r.kind !== "library") continue;
      lines.push(`  - ${r.title || "Untitled"} (${r.itemId})`);
    }
  }
  if (linkedPages.length === 0 && linkedItems.length === 0) {
    lines.push("- Linked items: none yet. Ask the author to @-link any other page or library document you need.");
  }
  return lines.join("\n");
}

// Spec: CHAT-4, ATL-1, ATL-5, ATL-7, ATL-11, MEM-2
/** Runs `chatId`'s current turn until the assistant answers, saving after every round. */
async function runTurn(chatId: string, ctx: ChatTurnContext): Promise<void> {
  const entry = entryFor(chatId);
  await flushOpenEditor().catch(() => undefined);
  const key = await getApiKey();
  if (!key) {
    note("warning", "assistant", "A question waits: there's no OpenRouter key (Settings → AI and models).");
    update(chatId, { status: "no-key", error: null });
    return;
  }
  const model = await getAssistantModel();
  // Spec: ATL-7
  // A model the list says takes only text gets no pictures; one it doesn't know is tried with them.
  const listed = (await loadCachedModels().catch(() => null))?.models.find((m) => m.id === model);
  const modalities = listed?.architecture?.input_modalities;
  const canSeeImages = modalities ? modalities.includes("image") : true;
  const controller = new AbortController();
  entry.controller = controller;
  const signal = controller.signal;
  let messages = [...entry.state.messages];
  update(chatId, { status: "running", writing: false, activeTools: [], error: null });
  // Spec: WORK-1, DIAG-1
  const work = beginWork("assistant", `Answering “${nextChatTitle(entry.state.title, messages, actionLabel)}” (${model})`);
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const scope = buildChatScope(ctx.pageId, ctx.initialRefs ?? [], messages);
      const [memory, scopeNote] = await Promise.all([listMemory().then(memoryNote), buildScopeNote(scope, messages)]);
      const result = await chatRound(
        key,
        model,
        [...systemMessages(memory, scopeNote), ...compactTranscript(messages)],
        round === MAX_ROUNDS - 1 ? [] : TOOLS,
        {
          feature: "assistant",
          signal,
          onText: (text) => {
            if (text.trim().length > 0 && sessions.has(chatId) && !entry.state.writing) {
              update(chatId, { writing: true });
            }
          },
        },
      );
      if (result.toolCalls.length === 0) {
        messages = [...messages, { role: "assistant", content: result.text }];
        await persist(chatId, messages);
        if (sessions.has(chatId)) update(chatId, { messages, status: "idle", writing: false, activeTools: [] });
        work.done();
        return;
      }
      messages = [...messages, { role: "assistant", content: result.text.trim() || null, tool_calls: result.toolCalls }];
      const pictures: { image: string; caption: string }[] = [];
      for (const call of result.toolCalls) {
        if (sessions.has(chatId)) {
          update(chatId, { activeTools: [...new Set([...entry.state.activeTools, toolLabel(call.function.name)])], writing: false });
        }
        const r = await runTool(call.function.name, parseToolArgs(call.function.arguments), {
          canSeeImages,
          scope,
          setChatTitle: async (nextTitle) => {
            if (sessions.has(chatId)) update(chatId, { title: nextTitle });
            await saveChat(chatId, nextTitle, forStorage(messages));
          },
        });
        messages = [...messages, { role: "tool", tool_call_id: call.id, content: r.content }];
        if (r.image) {
          pictures.push({ image: r.image, caption: r.imageCaption ?? "Rendered PDF page image, for view_pdf_page." });
        }
      }
      // Spec: ATL-7, ATL-11
      // Rendered PDF page images go after the tool results and are never persisted.
      for (const pic of pictures) {
        messages = [...messages, { role: "user", content: pic.caption, attachment: "screenshot", image: pic.image }];
      }
      await persist(chatId, messages);
      if (sessions.has(chatId)) update(chatId, { messages, activeTools: [], writing: false });
      if (signal.aborted) throw new Error("Stopped");
    }
  } catch (e) {
    if (signal.aborted) work.stopped();
    else work.failed(e);
    await persist(chatId, messages).catch(() => undefined);
    if (sessions.has(chatId)) {
      update(chatId, {
        messages,
        status: "error",
        writing: false,
        activeTools: [],
        error: signal.aborted ? "Stopped." : errorMessage(e),
      });
    }
  } finally {
    work.done();
    if (entry.controller === controller) entry.controller = null;
  }
}

// Spec: CHAT-1, CHAT-4, CHAT-9
/** Sends the author's message (with optional `@`-linked refs or action) in `chatId`. */
export async function sendInChat(
  chatId: string,
  text: string,
  opts: ChatTurnContext & { action?: string; refs?: readonly ChatRef[] },
): Promise<void> {
  await ensureLoaded(chatId);
  const entry = entryFor(chatId);
  if (entry.state.status === "running" || entry.state.status === "elsewhere") return;
  const refs = opts.refs && opts.refs.length > 0 ? [...opts.refs] : undefined;
  const message: TranscriptMessage = {
    role: "user",
    content: text,
    ...(opts.action ? { action: opts.action } : {}),
    ...(refs ? { refs } : {}),
  };
  const messages = [...entry.state.messages, message];
  update(chatId, { messages });
  await persist(chatId, messages);
  await runTurn(chatId, opts);
}

// Spec: CHAT-4
/** Runs the unanswered question in `chatId` again. */
export async function retryInChat(chatId: string, ctx: ChatTurnContext): Promise<void> {
  await ensureLoaded(chatId);
  const entry = entryFor(chatId);
  if (entry.state.status === "running" || !awaitsAnswer(entry.state.messages)) return;
  await runTurn(chatId, ctx);
}

export function stopInChat(chatId: string): void {
  sessions.get(chatId)?.controller?.abort();
}

// Another device's rounds arrive through sync: refresh every tracked idle session.
onTablesChanged(["chats"], () => {
  for (const [chatId, entry] of sessions) {
    if (entry.state.status !== "running") void loadChatSession(chatId);
  }
});
