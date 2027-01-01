// ---------------------------------------------------------------------------
// Pure tab state management (APP-21, APP-22): opening internal links in
// background tabs without duplicating an already-open screen, queuing consecutive
// background opens in reading order after the active tab, stepping/jumping/closing
// tabs, and disambiguating duplicate page titles.
// ---------------------------------------------------------------------------

import { viewOfPath } from "./currentView";

export interface Tab {
  id: string;
  address: string;
}

export interface TabState {
  tabs: readonly Tab[];
  activeId: string;
  /** Tracks consecutive background opens from the same active tab so queued tabs stay in click order. */
  queuedFromId: string | null;
  lastQueuedId: string | null;
}

/** Normalises an internal app address (leading `/`, defaulting empty to `/`). */
export function normalizeTabAddress(address: string): string {
  const trimmed = address.trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  return trimmed;
}

/** True when `href` is an internal app route (starts with `/` and not `//`). */
export function isInternalHref(href: string | null | undefined): href is string {
  return typeof href === "string" && href.startsWith("/") && !href.startsWith("//");
}

/**
 * The screen identity of an address for tab deduplication: its normalised pathname
 * without query or scroll fragment (so `/page/p1#blk_a` and `/page/p1#blk_b`, or
 * `/library/i1#page=2` and `/library/i1#page=8`, count as the same open screen).
 */
export function screenKeyOf(address: string): string {
  const norm = normalizeTabAddress(address);
  const noHash = norm.split("#")[0] ?? "/";
  const rawPath = noHash.split("?")[0] ?? "/";
  if (rawPath === "/") return "/";
  const stripped = rawPath.replace(/\/+$/, "");
  if (stripped === "/sync") return "/settings/sync";
  if (stripped === "/costs") return "/settings/costs";
  return stripped || "/";
}

/** True when a click/key event asks to open a link in a new tab (`Ctrl`/`⌘` without `Alt`, or middle mouse button). */
export function isNewTabEvent(event: {
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  button?: number;
}): boolean {
  if (event.button === 1) return true;
  if (event.button !== undefined && event.button !== 0) return false;
  return Boolean((event.ctrlKey || event.metaKey) && !event.altKey);
}

// Spec: APP-21
/** Builds a valid `TabState` from persisted or initial tabs, ensuring at least one tab and a valid `activeId`. */
export function createTabState(
  initial: readonly { id: string; address: string }[],
  preferredActiveId?: string,
  fallbackId = "tab_1",
): TabState {
  const seenIds = new Set<string>();
  const seenScreens = new Set<string>();
  const tabs: Tab[] = [];
  for (const raw of initial) {
    if (!raw.id || seenIds.has(raw.id)) continue;
    const address = normalizeTabAddress(raw.address);
    const screen = screenKeyOf(address);
    if (seenScreens.has(screen)) continue;
    seenIds.add(raw.id);
    seenScreens.add(screen);
    tabs.push({ id: raw.id, address });
  }
  if (tabs.length === 0) {
    return {
      tabs: [{ id: fallbackId, address: "/" }],
      activeId: fallbackId,
      queuedFromId: null,
      lastQueuedId: null,
    };
  }
  const active =
    preferredActiveId && tabs.some((t) => t.id === preferredActiveId)
      ? preferredActiveId
      : (tabs[0]?.id ?? fallbackId);
  return {
    tabs,
    activeId: active,
    queuedFromId: null,
    lastQueuedId: null,
  };
}

export function activeTabIndex(state: TabState): number {
  const idx = state.tabs.findIndex((t) => t.id === state.activeId);
  return idx >= 0 ? idx : 0;
}

export function activeTabOf(state: TabState): Tab {
  return state.tabs[activeTabIndex(state)] ?? { id: state.activeId, address: "/" };
}

// Spec: APP-10, APP-21
/** Updates the active tab's address in place when navigating or scrolling within it. */
export function syncActiveAddressModel(state: TabState, address: string): TabState {
  const norm = normalizeTabAddress(address);
  const idx = activeTabIndex(state);
  const current = state.tabs[idx];
  if (!current || current.address === norm) return state;
  const sameScreen = screenKeyOf(current.address) === screenKeyOf(norm);
  const tabs = state.tabs.map((t, i) => (i === idx ? { ...t, address: norm } : t));
  return {
    tabs,
    activeId: current.id,
    queuedFromId: sameScreen ? state.queuedFromId : null,
    lastQueuedId: sameScreen ? state.lastQueuedId : null,
  };
}

// Spec: APP-21
/**
 * Opens `address` in a new tab after the active tab (or after previously queued
 * background tabs from the same active tab). If a tab for the target screen is
 * already open, keeps that tab (updating its address if `address` carries a new
 * fragment/query) without creating a duplicate.
 */
export function openInNewTabModel(
  state: TabState,
  address: string,
  newId: string,
  activate = false,
): TabState {
  const norm = normalizeTabAddress(address);
  const targetScreen = screenKeyOf(norm);
  const existingIdx = state.tabs.findIndex((t) => screenKeyOf(t.address) === targetScreen);
  if (existingIdx >= 0) {
    const existing = state.tabs[existingIdx];
    if (!existing) return state;
    const updatedTabs =
      existing.address === norm
        ? state.tabs
        : state.tabs.map((t, i) => (i === existingIdx ? { ...t, address: norm } : t));
    if (activate) {
      return {
        tabs: updatedTabs,
        activeId: existing.id,
        queuedFromId: null,
        lastQueuedId: null,
      };
    }
    return updatedTabs === state.tabs ? state : { ...state, tabs: updatedTabs };
  }

  const curIdx = activeTabIndex(state);
  let insertAt = curIdx + 1;
  if (!activate && state.queuedFromId === state.activeId && state.lastQueuedId !== null) {
    const queuedIdx = state.tabs.findIndex((t) => t.id === state.lastQueuedId);
    if (queuedIdx >= 0) insertAt = queuedIdx + 1;
  }

  const nextTab: Tab = { id: newId, address: norm };
  const tabs = [...state.tabs.slice(0, insertAt), nextTab, ...state.tabs.slice(insertAt)];
  if (activate) {
    return {
      tabs,
      activeId: newId,
      queuedFromId: null,
      lastQueuedId: null,
    };
  }
  return {
    tabs,
    activeId: state.activeId,
    queuedFromId: state.activeId,
    lastQueuedId: newId,
  };
}

// Spec: APP-22
/** `Ctrl+T` / `⌘T`: always opens a fresh tab on Home (`/`) after the active tab and switches to it. */
export function openNewHomeTabModel(state: TabState, newId: string): TabState {
  const insertAt = activeTabIndex(state) + 1;
  const nextTab: Tab = { id: newId, address: "/" };
  const tabs = [...state.tabs.slice(0, insertAt), nextTab, ...state.tabs.slice(insertAt)];
  return {
    tabs,
    activeId: newId,
    queuedFromId: null,
    lastQueuedId: null,
  };
}

export function switchTabModel(state: TabState, tabId: string): TabState {
  if (tabId === state.activeId || !state.tabs.some((t) => t.id === tabId)) return state;
  return {
    tabs: state.tabs,
    activeId: tabId,
    queuedFromId: null,
    lastQueuedId: null,
  };
}

// Spec: APP-22
export function stepTabModel(state: TabState, delta: 1 | -1): TabState {
  if (state.tabs.length <= 1) return state;
  const cur = activeTabIndex(state);
  const nextIdx = (cur + delta + state.tabs.length) % state.tabs.length;
  const nextTab = state.tabs[nextIdx];
  return nextTab ? switchTabModel(state, nextTab.id) : state;
}

// Spec: APP-22
/** `1`..`8` jump to that 1-based tab index; `9` jumps to the last tab. */
export function jumpToTabNumberModel(state: TabState, digit: number): TabState {
  if (state.tabs.length <= 1 || digit < 1 || digit > 9) return state;
  const targetIdx = digit === 9 ? state.tabs.length - 1 : digit - 1;
  const target = state.tabs[targetIdx];
  return target ? switchTabModel(state, target.id) : state;
}

// Spec: APP-21, APP-22
/**
 * Closes `tabId` when two or more tabs are open. Returns the next state and, if
 * the active tab changed, the address to navigate to (`switchedTo`).
 */
export function closeTabModel(
  state: TabState,
  tabId: string,
): { state: TabState; switchedTo: string | null } {
  if (state.tabs.length <= 1) return { state, switchedTo: null };
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return { state, switchedTo: null };
  const remaining = state.tabs.filter((t) => t.id !== tabId);
  if (tabId !== state.activeId) {
    return {
      state: {
        tabs: remaining,
        activeId: state.activeId,
        queuedFromId: state.queuedFromId,
        lastQueuedId: state.lastQueuedId === tabId ? null : state.lastQueuedId,
      },
      switchedTo: null,
    };
  }
  const nextActive = remaining[Math.min(idx, remaining.length - 1)];
  if (!nextActive) return { state, switchedTo: null };
  return {
    state: {
      tabs: remaining,
      activeId: nextActive.id,
      queuedFromId: null,
      lastQueuedId: null,
    },
    switchedTo: nextActive.address,
  };
}

/** Static title for built-in screens, or `null` when the title comes from an entity (`id`). */
export function staticTitleForAddress(address: string): string | null {
  const path = screenKeyOf(address);
  const v = viewOfPath(path);
  switch (v.kind) {
    case "home":
      return "Home";
    case "library":
      return "Library";
    case "audio":
      return "Audio";
    case "memory":
      return "Memory";
    case "settings":
      return "Settings";
    case "ai-settings":
      return "AI and models";
    case "lean-settings":
      return "Lean";
    case "voice-settings":
      return "Voice notes";
    case "search-settings":
      return "Library search";
    case "sync":
      return "Sync";
    case "costs":
      return "AI costs";
    case "updates":
      return "Updates";
    case "diagnostics":
      return "Diagnostics";
    case "other":
      return path.startsWith("/drawing/") ? "Drawing" : "Commonplace";
    case "page":
    case "page-history":
    case "library-item":
    case "person":
    case "institution":
    case "recording":
    case "chat":
      return null;
  }
}

export interface TabTitleLookup {
  pageTitle: (pageId: string) => string | undefined;
  parentPageTitle?: (pageId: string) => string | undefined;
  entityTitle?: (kind: string, id: string) => string | undefined;
}

/** Resolves human-readable titles for all open tabs, disambiguating duplicate page titles with their parent page. */
export function resolveTabTitles(tabs: readonly Tab[], lookup: TabTitleLookup): string[] {
  const raw = tabs.map((tab) => {
    const staticTitle = staticTitleForAddress(tab.address);
    if (staticTitle !== null) return { title: staticTitle, pageId: null };
    const v = viewOfPath(screenKeyOf(tab.address));
    const id = v.id ?? "";
    if (v.kind === "page") {
      return { title: lookup.pageTitle(id) || "Untitled", pageId: id };
    }
    if (v.kind === "page-history") {
      return { title: `${lookup.pageTitle(id) || "Untitled"} · History`, pageId: id };
    }
    const entity = lookup.entityTitle?.(v.kind, id);
    if (entity) return { title: entity, pageId: null };
    switch (v.kind) {
      case "library-item":
        return { title: "Library item", pageId: null };
      case "person":
        return { title: "Person", pageId: null };
      case "institution":
        return { title: "Institution", pageId: null };
      case "recording":
        return { title: "Recording", pageId: null };
      case "chat":
        return { title: "Chat", pageId: null };
      default:
        return { title: "Commonplace", pageId: null };
    }
  });

  const counts = new Map<string, number>();
  for (const r of raw) {
    const k = r.title.toLowerCase();
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }

  return raw.map((r) => {
    if (!r.pageId || (counts.get(r.title.toLowerCase()) ?? 0) <= 1) return r.title;
    const parent = lookup.parentPageTitle?.(r.pageId);
    return parent ? `${r.title} (${parent})` : r.title;
  });
}
