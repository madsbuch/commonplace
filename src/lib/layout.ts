// ---------------------------------------------------------------------------
// Unified responsive layout solver: one single source of truth for panel
// widths and trigger points across the app (sidebar, main content, side-by-side
// chat pane, and library Contents panel).
//
// Rather than scattering independent `@media (max-width: ...)` thresholds that
// can leave multiple panels pinned at once and crush `<main>`, `computeLayout`
// budgets the available viewport width against explicit minimum widths so every
// visible column always has room to breathe.
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from "react";

/** Physical panel dimensions and minimum comfortable widths (in CSS pixels). */
export const LAYOUT = {
  /** Left navigation sidebar width when pinned. */
  sidebarWidth: 264,
  /** Below or at this viewport width, the app uses compact/phone layout. */
  phoneMaxWidth: 760,
  /** Minimum comfortable width for `<main>` (notes editor or PDF) beside a chat pane. */
  minMainWithChat: 520,
  /** Side-by-side chat pane width bounds. */
  chatPaneMin: 340,
  chatPaneDefault: 420,
  chatPaneMax: 720,
  /** Width of the library Contents panel when pinned beside a PDF/article. */
  tocWidth: 280,
  /** Minimum `<main>` width required to pin the library Contents panel beside the reader. */
  minMainWithToc: 760,
  /** Minimum comfortable width for each pane when two tab groups stand side by side (APP-23). */
  minSplitPaneWidth: 360,
} as const;

/** Minimum horizontal workspace budget needed to show two tab panes side by side. */
export const SPLIT_TABS_MIN_MAIN_WIDTH = 2 * LAYOUT.minSplitPaneWidth;

/** Minimum viewport width to show `<main>` + side-by-side chat (with sidebar as drawer). */
export const SPLIT_CHAT_MIN_WIDTH = LAYOUT.minMainWithChat + LAYOUT.chatPaneMin;

/** Minimum viewport width to pin sidebar + `<main>` + side-by-side chat all at once. */
export const THREE_PANE_MIN_WIDTH = LAYOUT.sidebarWidth + LAYOUT.minMainWithChat + LAYOUT.chatPaneMin;

/** CSS media query matching `LAYOUT.phoneMaxWidth` (for non-panel phone affordances). */
export const COMPACT_MEDIA_QUERY = `(max-width: ${LAYOUT.phoneMaxWidth}px)`;

export type SidebarMode = "pinned" | "drawer";
export type ChatPaneMode = "none" | "side" | "overlay";
export type TocMode = "pinned" | "overlay";

export interface LayoutInput {
  /** Whether a chat block is currently popped out into the chat pane. */
  chatPaneOpen: boolean;
  /** Desired chat pane width (e.g. saved from the author's resize drag). */
  desiredChatWidth?: number;
  /** Whether the author put the sidebar away (APP-20): it's a drawer then, whatever the width. */
  sidebarAway?: boolean;
  /** Whether two tab groups are currently open side by side (APP-23). */
  splitTabsOpen?: boolean;
}

export interface LayoutState {
  viewportWidth: number;
  /** Compact/phone-sized viewport (`viewportWidth <= LAYOUT.phoneMaxWidth`). */
  compact: boolean;
  /** Whether expanding a chat block fits side by side with `<main>`. */
  canSplitChat: boolean;
  /** Whether `<main>` (collapsing sidebar to drawer if needed) fits two side-by-side tab groups. */
  canSplitTabs: boolean;
  /** How the navigation sidebar is placed. */
  sidebarMode: SidebarMode;
  /** How the chat pane is placed (`"none"` when closed). */
  chatPaneMode: ChatPaneMode;
  /** Rendered width of the chat pane when `chatPaneMode === "side"`, else 0. */
  chatPaneWidth: number;
  /** Maximum width the author may drag the chat pane to at this viewport width. */
  chatPaneMaxWidth: number;
  /** Exact remaining horizontal budget for `<main>`. */
  mainWidth: number;
  /** How the library Contents panel is placed inside `<main>`. */
  tocMode: TocMode;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(n)));
}

// Spec: CHAT-3
/**
 * Pure width-budget solver: given the viewport width and whether a chat pane
 * is open, picks consistent modes and exact widths for every panel.
 *
 * Guarantees:
 * - When `chatPaneMode === "side"`, `mainWidth >= LAYOUT.minMainWithChat`
 *   and `chatPaneWidth >= LAYOUT.chatPaneMin`.
 * - Between `SPLIT_CHAT_MIN_WIDTH` and `THREE_PANE_MIN_WIDTH`, opening a chat
 *   side by side automatically moves the sidebar into its drawer instead of
 *   crushing `<main>`.
 * - Library Contents only pins beside the reader when `mainWidth >= LAYOUT.minMainWithToc`.
 */
export function computeLayout(viewportWidth: number, input: LayoutInput): LayoutState {
  const vw = Math.max(0, Math.round(viewportWidth));
  const compact = vw <= LAYOUT.phoneMaxWidth;
  const canSplitChat = vw >= SPLIT_CHAT_MIN_WIDTH;
  const desired = input.desiredChatWidth ?? LAYOUT.chatPaneDefault;
  // Spec: APP-20
  const canPin = !input.sidebarAway;

  if (!input.chatPaneOpen) {
    const wantsDrawerForSplit = Boolean(input.splitTabsOpen && vw >= SPLIT_TABS_MIN_MAIN_WIDTH && vw - LAYOUT.sidebarWidth < SPLIT_TABS_MIN_MAIN_WIDTH);
    const sidebarMode: SidebarMode = compact || !canPin || wantsDrawerForSplit ? "drawer" : "pinned";
    const sidebarUsed = sidebarMode === "pinned" ? LAYOUT.sidebarWidth : 0;
    const mainWidth = Math.max(0, vw - sidebarUsed);
    return {
      viewportWidth: vw,
      compact,
      canSplitChat,
      canSplitTabs: !compact && vw >= SPLIT_TABS_MIN_MAIN_WIDTH,
      sidebarMode,
      chatPaneMode: "none",
      chatPaneWidth: 0,
      chatPaneMaxWidth: canSplitChat
        ? Math.min(LAYOUT.chatPaneMax, Math.max(LAYOUT.chatPaneMin, vw - (canPin && vw >= THREE_PANE_MIN_WIDTH ? LAYOUT.sidebarWidth : 0) - LAYOUT.minMainWithChat))
        : 0,
      mainWidth,
      tocMode: mainWidth >= LAYOUT.minMainWithToc ? "pinned" : "overlay",
    };
  }

  if (!canSplitChat) {
    const sidebarMode: SidebarMode = compact || !canPin ? "drawer" : "pinned";
    const sidebarUsed = sidebarMode === "pinned" ? LAYOUT.sidebarWidth : 0;
    const mainWidth = Math.max(0, vw - sidebarUsed);
    return {
      viewportWidth: vw,
      compact,
      canSplitChat: false,
      canSplitTabs: !compact && mainWidth >= SPLIT_TABS_MIN_MAIN_WIDTH,
      sidebarMode,
      chatPaneMode: "overlay",
      chatPaneWidth: 0,
      chatPaneMaxWidth: 0,
      mainWidth,
      tocMode: mainWidth >= LAYOUT.minMainWithToc ? "pinned" : "overlay",
    };
  }

  const wantsDrawerForSplitWithChat = Boolean(
    input.splitTabsOpen &&
      vw - LAYOUT.chatPaneMin >= SPLIT_TABS_MIN_MAIN_WIDTH &&
      vw - LAYOUT.sidebarWidth - LAYOUT.chatPaneMin < SPLIT_TABS_MIN_MAIN_WIDTH,
  );
  const sidebarMode: SidebarMode = canPin && !wantsDrawerForSplitWithChat && vw >= THREE_PANE_MIN_WIDTH ? "pinned" : "drawer";
  const sidebarUsed = sidebarMode === "pinned" ? LAYOUT.sidebarWidth : 0;
  const minMainNeeded = input.splitTabsOpen && vw - sidebarUsed - LAYOUT.chatPaneMin >= SPLIT_TABS_MIN_MAIN_WIDTH
    ? SPLIT_TABS_MIN_MAIN_WIDTH
    : LAYOUT.minMainWithChat;
  const chatPaneMaxWidth = Math.min(LAYOUT.chatPaneMax, Math.max(LAYOUT.chatPaneMin, vw - sidebarUsed - minMainNeeded));
  const chatPaneWidth = clamp(desired, LAYOUT.chatPaneMin, chatPaneMaxWidth);
  const mainWidth = Math.max(0, vw - sidebarUsed - chatPaneWidth);

  return {
    viewportWidth: vw,
    compact,
    canSplitChat: true,
    canSplitTabs: !compact && mainWidth >= SPLIT_TABS_MIN_MAIN_WIDTH,
    sidebarMode,
    chatPaneMode: "side",
    chatPaneWidth,
    chatPaneMaxWidth,
    mainWidth,
    tocMode: mainWidth >= LAYOUT.minMainWithToc ? "pinned" : "overlay",
  };
}

// ---------------------------------------------------------------------------
// Live viewport width subscription (single shared resize listener)
// ---------------------------------------------------------------------------

let currentWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
const widthWatchers = new Set<() => void>();
let listening = false;

function readWindowWidth(): number {
  return typeof window !== "undefined" ? window.innerWidth : 1280;
}

function ensureResizeListener(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  currentWidth = readWindowWidth();
  window.addEventListener("resize", () => {
    const next = readWindowWidth();
    if (next === currentWidth) return;
    currentWidth = next;
    for (const w of widthWatchers) w();
  });
}

export function getViewportWidth(): number {
  ensureResizeListener();
  return readWindowWidth();
}

export function useViewportWidth(): number {
  ensureResizeListener();
  return useSyncExternalStore(
    (fn) => {
      widthWatchers.add(fn);
      return () => widthWatchers.delete(fn);
    },
    () => currentWidth,
    () => 1280,
  );
}

/** Whether the current viewport is phone/compact width (`<= LAYOUT.phoneMaxWidth`). */
export function isCompactViewport(): boolean {
  return getViewportWidth() <= LAYOUT.phoneMaxWidth;
}
