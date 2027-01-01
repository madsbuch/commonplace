// ---------------------------------------------------------------------------
// Side-by-side chat pane state (CHAT-3): tracks whichever chat block the
// author has popped out beside `<main>`, plus their preferred pane width.
// All trigger points and width clamping come from `lib/layout.ts`.
// ---------------------------------------------------------------------------

import { useMemo, useSyncExternalStore } from "react";
import { computeLayout, getViewportWidth, LAYOUT, useViewportWidth, type LayoutState } from "./layout";
import { usePaneContext } from "./paneContext";
import type { ChatRef } from "./schemas";
import { getSidebarAway, useSidebarAway } from "./sidebar";
import { isSplitWorkspaceOpen, useWorkspaceTabs } from "./tabs";

const WIDTH_KEY = "chat-side-pane-width";

export interface OpenChatPane {
  chatId: string;
  pageId: string | null;
  blockId: string | null;
  refs: ChatRef[];
}

function loadSavedWidth(): number {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    if (!raw) return LAYOUT.chatPaneDefault;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(LAYOUT.chatPaneMin, Math.min(LAYOUT.chatPaneMax, Math.round(n))) : LAYOUT.chatPaneDefault;
  } catch {
    return LAYOUT.chatPaneDefault;
  }
}

let active: OpenChatPane | null = null;
let desiredWidth: number = typeof window !== "undefined" ? loadSavedWidth() : LAYOUT.chatPaneDefault;
const paneWatchers = new Set<() => void>();
const widthWatchers = new Set<() => void>();

function emitPane(): void {
  for (const w of paneWatchers) w();
}

function emitWidth(): void {
  for (const w of widthWatchers) w();
}

export function getOpenChatPane(): OpenChatPane | null {
  return active;
}

export function openChatPane(pane: OpenChatPane): void {
  active = { ...pane, refs: [...pane.refs] };
  emitPane();
}

export function updateChatPaneRefs(chatId: string, refs: readonly ChatRef[]): void {
  if (!active || active.chatId !== chatId) return;
  active = { ...active, refs: [...refs] };
  emitPane();
}

export function closeChatPane(onlyChatId?: string): void {
  if (!active) return;
  if (onlyChatId !== undefined && active.chatId !== onlyChatId) return;
  active = null;
  emitPane();
}

export function useOpenChatPane(): OpenChatPane | null {
  return useSyncExternalStore(
    (fn) => {
      paneWatchers.add(fn);
      return () => paneWatchers.delete(fn);
    },
    getOpenChatPane,
    getOpenChatPane,
  );
}

export function getDesiredChatPaneWidth(): number {
  return desiredWidth;
}

export function setDesiredChatPaneWidth(width: number, persist = false): void {
  const next = Math.max(LAYOUT.chatPaneMin, Math.min(LAYOUT.chatPaneMax, Math.round(width)));
  if (next !== desiredWidth) {
    desiredWidth = next;
    emitWidth();
  }
  if (persist) {
    try {
      localStorage.setItem(WIDTH_KEY, String(next));
    } catch {
      // Convenience only.
    }
  }
}

export function resetDesiredChatPaneWidth(): void {
  setDesiredChatPaneWidth(LAYOUT.chatPaneDefault, true);
}

export function useDesiredChatPaneWidth(): number {
  return useSyncExternalStore(
    (fn) => {
      widthWatchers.add(fn);
      return () => widthWatchers.delete(fn);
    },
    getDesiredChatPaneWidth,
    getDesiredChatPaneWidth,
  );
}

/** Whether expanding a chat right now fits side by side with `<main>`. */
export function canSplitChatNow(): boolean {
  return computeLayout(getViewportWidth(), {
    chatPaneOpen: false,
    sidebarAway: getSidebarAway(),
    splitTabsOpen: isSplitWorkspaceOpen(),
  }).canSplitChat;
}

/** Single reactive layout state shared by `Layout`, `ChatSidePane`, `ChatBlock`, `ChatPage`, and `LibraryItemPage`. */
export function useAppLayout(suppressChatPane = false): LayoutState {
  const viewportWidth = useViewportWidth();
  const pane = useOpenChatPane();
  const preferred = useDesiredChatPaneWidth();
  const sidebarAway = useSidebarAway();
  const splitTabsOpen = useWorkspaceTabs().right !== null;
  const { paneWidth } = usePaneContext();
  const chatPaneOpen = !suppressChatPane && pane !== null;
  return useMemo(() => {
    const base = computeLayout(viewportWidth, {
      chatPaneOpen,
      desiredChatWidth: preferred,
      sidebarAway,
      splitTabsOpen,
    });
    if (paneWidth === null) return base;
    return {
      ...base,
      mainWidth: paneWidth,
      tocMode: paneWidth >= LAYOUT.minMainWithToc ? "pinned" : "overlay",
    };
  }, [viewportWidth, chatPaneOpen, preferred, sidebarAway, splitTabsOpen, paneWidth]);
}
