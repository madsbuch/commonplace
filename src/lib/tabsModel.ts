// ---------------------------------------------------------------------------
// Pure tab and split-pane workspace state management (APP-21, APP-22, APP-23):
// opening internal links in background tabs without duplicating an already-open
// screen across panes, queuing consecutive background opens in reading order,
// splitting into left/right tab groups, dragging/reordering tabs within and
// between panes, collapsing when a pane's last tab closes, and disambiguating
// duplicate page titles.
// ---------------------------------------------------------------------------

import { viewOfPath } from "./currentView";
import type { SavedTabs } from "./schemas";

export type PaneId = "left" | "right";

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

export const DEFAULT_SPLIT_RATIO = 0.5;
export const MIN_SPLIT_RATIO = 0.25;
export const MAX_SPLIT_RATIO = 0.75;

// Spec: APP-23
export interface WorkspaceState {
  left: TabState;
  right: TabState | null;
  focusedPane: PaneId;
  /** Fraction of horizontal workspace width allocated to the left pane when split (`0.25`..`0.75`). */
  splitRatio: number;
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  return Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, Math.round(ratio * 1000) / 1000));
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

// ---------------------------------------------------------------------------
// Two-pane split workspace model (APP-22, APP-23)
// ---------------------------------------------------------------------------

function makeSingleTabGroup(tab: Tab): TabState {
  return {
    tabs: [tab],
    activeId: tab.id,
    queuedFromId: null,
    lastQueuedId: null,
  };
}

// Spec: APP-21, APP-23
/** Restores a `WorkspaceState` from saved device settings (either single-pane or split-pane), deduplicating screens across panes. */
export function createWorkspaceState(saved: SavedTabs | null, fallbackId = "tab_1"): WorkspaceState {
  if (!saved) {
    return {
      left: createTabState([], undefined, fallbackId),
      right: null,
      focusedPane: "left",
      splitRatio: DEFAULT_SPLIT_RATIO,
    };
  }

  const leftSource = saved.left ?? (saved.tabs ? { tabs: saved.tabs, activeId: saved.activeId ?? "" } : null);
  const left = createTabState(leftSource?.tabs ?? [], leftSource?.activeId, fallbackId);
  const usedIds = new Set(left.tabs.map((t) => t.id));
  const usedScreens = new Set(left.tabs.map((t) => screenKeyOf(t.address)));

  let right: TabState | null = null;
  if (saved.right && saved.right.tabs.length > 0) {
    const filteredRight = saved.right.tabs.filter((raw) => {
      if (!raw.id || usedIds.has(raw.id)) return false;
      const screen = screenKeyOf(raw.address);
      if (screen !== "/" && usedScreens.has(screen)) return false;
      usedIds.add(raw.id);
      usedScreens.add(screen);
      return true;
    });
    if (filteredRight.length > 0) {
      right = createTabState(filteredRight, saved.right.activeId, `${fallbackId}_r`);
    }
  }

  return {
    left,
    right,
    focusedPane: right !== null && saved.focusedPane === "right" ? "right" : "left",
    splitRatio: clampSplitRatio(saved.splitRatio ?? DEFAULT_SPLIT_RATIO),
  };
}

export function paneStateOf(ws: WorkspaceState, pane: PaneId): TabState {
  return pane === "right" && ws.right !== null ? ws.right : ws.left;
}

export function effectivePaneOf(ws: WorkspaceState, pane?: PaneId): PaneId {
  const wanted = pane ?? ws.focusedPane;
  return wanted === "right" && ws.right !== null ? "right" : "left";
}

export function totalWorkspaceTabCount(ws: WorkspaceState): number {
  return ws.left.tabs.length + (ws.right?.tabs.length ?? 0);
}

export function focusPaneModel(ws: WorkspaceState, pane: PaneId): WorkspaceState {
  const next = effectivePaneOf(ws, pane);
  return next === ws.focusedPane ? ws : { ...ws, focusedPane: next };
}

export function setSplitRatioModel(ws: WorkspaceState, ratio: number): WorkspaceState {
  const clamped = clampSplitRatio(ratio);
  return clamped === ws.splitRatio ? ws : { ...ws, splitRatio: clamped };
}

// Spec: APP-10, APP-21, APP-23
export function syncPaneAddressModel(ws: WorkspaceState, pane: PaneId, address: string): WorkspaceState {
  if (pane === "right") {
    if (ws.right === null) return ws;
    const nextRight = syncActiveAddressModel(ws.right, address);
    return nextRight === ws.right ? ws : { ...ws, right: nextRight };
  }
  const nextLeft = syncActiveAddressModel(ws.left, address);
  return nextLeft === ws.left ? ws : { ...ws, left: nextLeft };
}

// Spec: APP-10, APP-23
export function replaceRightFragmentModel(ws: WorkspaceState, path: string, fragment: string): WorkspaceState {
  if (ws.right === null) return ws;
  const active = activeTabOf(ws.right);
  const base = active.address.split("#")[0] ?? "/";
  if (screenKeyOf(base) !== screenKeyOf(path)) return ws;
  const nextAddr = fragment ? `${base}#${fragment}` : base;
  return syncPaneAddressModel(ws, "right", nextAddr);
}

function findScreenInGroup(group: TabState, targetScreen: string): number {
  return group.tabs.findIndex((t) => screenKeyOf(t.address) === targetScreen);
}

// Spec: APP-21, APP-23
/**
 * Opens `address` in `targetPane`, deduplicating across both panes so the same
 * screen isn't duplicated. When `activate` is `true`, focuses the pane holding
 * the tab and switches to it.
 */
export function openInWorkspaceNewTabModel(
  ws: WorkspaceState,
  targetPane: PaneId,
  address: string,
  newId: string,
  activate = false,
): { state: WorkspaceState; navigatedPane: PaneId | null; navigatedAddress: string | null } {
  const norm = normalizeTabAddress(address);
  const targetScreen = screenKeyOf(norm);

  const leftIdx = findScreenInGroup(ws.left, targetScreen);
  if (leftIdx >= 0) {
    const existing = ws.left.tabs[leftIdx];
    if (!existing) return { state: ws, navigatedPane: null, navigatedAddress: null };
    const addressChanged = existing.address !== norm;
    const activeChanged = activate && ws.left.activeId !== existing.id;
    const nextLeft = openInNewTabModel(ws.left, norm, newId, activate);
    const nextFocused: PaneId = activate ? "left" : ws.focusedPane;
    const nextState =
      nextLeft === ws.left && nextFocused === ws.focusedPane
        ? ws
        : { ...ws, left: nextLeft, focusedPane: nextFocused };
    const shouldNavigate = activate ? activeChanged || addressChanged : ws.left.activeId === existing.id && addressChanged;
    return {
      state: nextState,
      navigatedPane: shouldNavigate ? "left" : null,
      navigatedAddress: shouldNavigate ? norm : null,
    };
  }

  if (ws.right !== null) {
    const rightIdx = findScreenInGroup(ws.right, targetScreen);
    if (rightIdx >= 0) {
      const existing = ws.right.tabs[rightIdx];
      if (!existing) return { state: ws, navigatedPane: null, navigatedAddress: null };
      const addressChanged = existing.address !== norm;
      const activeChanged = activate && ws.right.activeId !== existing.id;
      const nextRight = openInNewTabModel(ws.right, norm, newId, activate);
      const nextFocused: PaneId = activate ? "right" : ws.focusedPane;
      const nextState =
        nextRight === ws.right && nextFocused === ws.focusedPane
          ? ws
          : { ...ws, right: nextRight, focusedPane: nextFocused };
      const shouldNavigate = activate ? activeChanged || addressChanged : ws.right.activeId === existing.id && addressChanged;
      return {
        state: nextState,
        navigatedPane: shouldNavigate ? "right" : null,
        navigatedAddress: shouldNavigate ? norm : null,
      };
    }
  }

  const pane = effectivePaneOf(ws, targetPane);
  if (pane === "right" && ws.right !== null) {
    const nextRight = openInNewTabModel(ws.right, norm, newId, activate);
    return {
      state: {
        ...ws,
        right: nextRight,
        focusedPane: activate ? "right" : ws.focusedPane,
      },
      navigatedPane: activate ? "right" : null,
      navigatedAddress: activate ? norm : null,
    };
  }

  const nextLeft = openInNewTabModel(ws.left, norm, newId, activate);
  return {
    state: {
      ...ws,
      left: nextLeft,
      focusedPane: activate ? "left" : ws.focusedPane,
    },
    navigatedPane: activate ? "left" : null,
    navigatedAddress: activate ? norm : null,
  };
}

// Spec: APP-22, APP-23
export function openNewHomeTabInWorkspaceModel(
  ws: WorkspaceState,
  newId: string,
): { state: WorkspaceState; navigatedPane: PaneId } {
  const pane = effectivePaneOf(ws);
  if (pane === "right" && ws.right !== null) {
    return {
      state: { ...ws, right: openNewHomeTabModel(ws.right, newId), focusedPane: "right" },
      navigatedPane: "right",
    };
  }
  return {
    state: { ...ws, left: openNewHomeTabModel(ws.left, newId), focusedPane: "left" },
    navigatedPane: "left",
  };
}

export function switchWorkspaceTabModel(
  ws: WorkspaceState,
  pane: PaneId,
  tabId: string,
): { state: WorkspaceState; switchedAddress: string | null } {
  if (pane === "right") {
    if (ws.right === null) return { state: ws, switchedAddress: null };
    const nextRight = switchTabModel(ws.right, tabId);
    if (nextRight === ws.right) {
      return { state: focusPaneModel(ws, "right"), switchedAddress: null };
    }
    return {
      state: { ...ws, right: nextRight, focusedPane: "right" },
      switchedAddress: activeTabOf(nextRight).address,
    };
  }
  const nextLeft = switchTabModel(ws.left, tabId);
  if (nextLeft === ws.left) {
    return { state: focusPaneModel(ws, "left"), switchedAddress: null };
  }
  return {
    state: { ...ws, left: nextLeft, focusedPane: "left" },
    switchedAddress: activeTabOf(nextLeft).address,
  };
}

// Spec: APP-22, APP-23
export function stepWorkspaceTabModel(
  ws: WorkspaceState,
  delta: 1 | -1,
): { state: WorkspaceState; pane: PaneId; switchedAddress: string | null } {
  const pane = effectivePaneOf(ws);
  if (pane === "right" && ws.right !== null) {
    const nextRight = stepTabModel(ws.right, delta);
    if (nextRight === ws.right) return { state: ws, pane, switchedAddress: null };
    return {
      state: { ...ws, right: nextRight },
      pane: "right",
      switchedAddress: activeTabOf(nextRight).address,
    };
  }
  const nextLeft = stepTabModel(ws.left, delta);
  if (nextLeft === ws.left) return { state: ws, pane: "left", switchedAddress: null };
  return {
    state: { ...ws, left: nextLeft },
    pane: "left",
    switchedAddress: activeTabOf(nextLeft).address,
  };
}

// Spec: APP-22, APP-23
export function jumpWorkspaceTabNumberModel(
  ws: WorkspaceState,
  digit: number,
): { state: WorkspaceState; pane: PaneId; switchedAddress: string | null } {
  const pane = effectivePaneOf(ws);
  if (pane === "right" && ws.right !== null) {
    const nextRight = jumpToTabNumberModel(ws.right, digit);
    if (nextRight === ws.right) return { state: ws, pane, switchedAddress: null };
    return {
      state: { ...ws, right: nextRight },
      pane: "right",
      switchedAddress: activeTabOf(nextRight).address,
    };
  }
  const nextLeft = jumpToTabNumberModel(ws.left, digit);
  if (nextLeft === ws.left) return { state: ws, pane: "left", switchedAddress: null };
  return {
    state: { ...ws, left: nextLeft },
    pane: "left",
    switchedAddress: activeTabOf(nextLeft).address,
  };
}

function reorderWithinGroup(group: TabState, tabId: string, slotIndex?: number): TabState {
  const fromIdx = group.tabs.findIndex((t) => t.id === tabId);
  if (fromIdx < 0) return group;
  const rawSlot = slotIndex ?? group.tabs.length;
  const clampedSlot = Math.max(0, Math.min(group.tabs.length, rawSlot));
  if (clampedSlot === fromIdx || clampedSlot === fromIdx + 1) return group;
  const moving = group.tabs[fromIdx];
  if (!moving) return group;
  const without = group.tabs.filter((_, i) => i !== fromIdx);
  const insertAt = clampedSlot > fromIdx ? clampedSlot - 1 : clampedSlot;
  const tabs = [...without.slice(0, insertAt), moving, ...without.slice(insertAt)];
  return { ...group, tabs };
}

function insertIntoGroup(group: TabState, tab: Tab, slotIndex?: number, activate = true): TabState {
  const clamped = Math.max(0, Math.min(group.tabs.length, slotIndex ?? group.tabs.length));
  const tabs = [...group.tabs.slice(0, clamped), tab, ...group.tabs.slice(clamped)];
  return {
    tabs,
    activeId: activate ? tab.id : group.activeId,
    queuedFromId: null,
    lastQueuedId: null,
  };
}

// Spec: APP-23
/**
 * Reorders a tab within a pane (`fromPane === toPane`) or moves a tab between
 * `left` and `right` (`insertIndex` is the `0..tabs.length` slot in `toPane`).
 * Moving a pane's only tab into the other pane collapses back to one pane.
 */
export function moveWorkspaceTabModel(
  ws: WorkspaceState,
  fromPane: PaneId,
  tabId: string,
  toPane: PaneId,
  insertIndex?: number,
): { state: WorkspaceState; leftSwitchedTo: string | null; rightSwitchedTo: string | null } {
  if (fromPane === toPane) {
    if (fromPane === "right") {
      if (ws.right === null) return { state: ws, leftSwitchedTo: null, rightSwitchedTo: null };
      const reordered = reorderWithinGroup(ws.right, tabId, insertIndex);
      const switched = switchTabModel(reordered, tabId);
      const addrChanged = switched.activeId !== ws.right.activeId ? activeTabOf(switched).address : null;
      return {
        state: { ...ws, right: switched, focusedPane: "right" },
        leftSwitchedTo: null,
        rightSwitchedTo: addrChanged,
      };
    }
    const reordered = reorderWithinGroup(ws.left, tabId, insertIndex);
    const switched = switchTabModel(reordered, tabId);
    const addrChanged = switched.activeId !== ws.left.activeId ? activeTabOf(switched).address : null;
    return {
      state: { ...ws, left: switched, focusedPane: "left" },
      leftSwitchedTo: addrChanged,
      rightSwitchedTo: null,
    };
  }

  if (fromPane === "left" && toPane === "right") {
    const tab = ws.left.tabs.find((t) => t.id === tabId);
    if (!tab) return { state: ws, leftSwitchedTo: null, rightSwitchedTo: null };

    if (ws.right === null) {
      if (ws.left.tabs.length <= 1) return { state: ws, leftSwitchedTo: null, rightSwitchedTo: null };
      const closedLeft = closeTabModel(ws.left, tab.id);
      return {
        state: {
          ...ws,
          left: closedLeft.state,
          right: makeSingleTabGroup(tab),
          focusedPane: "right",
        },
        leftSwitchedTo: closedLeft.switchedTo,
        rightSwitchedTo: tab.address,
      };
    }

    const nextRight = insertIntoGroup(ws.right, tab, insertIndex, true);
    if (ws.left.tabs.length <= 1) {
      return {
        state: {
          ...ws,
          left: nextRight,
          right: null,
          focusedPane: "left",
        },
        leftSwitchedTo: null,
        rightSwitchedTo: null,
      };
    }

    const closedLeft = closeTabModel(ws.left, tab.id);
    return {
      state: {
        ...ws,
        left: closedLeft.state,
        right: nextRight,
        focusedPane: "right",
      },
      leftSwitchedTo: closedLeft.switchedTo,
      rightSwitchedTo: tab.address,
    };
  }

  // fromPane === "right" && toPane === "left"
  if (ws.right === null) return { state: ws, leftSwitchedTo: null, rightSwitchedTo: null };
  const tab = ws.right.tabs.find((t) => t.id === tabId);
  if (!tab) return { state: ws, leftSwitchedTo: null, rightSwitchedTo: null };

  const nextLeft = insertIntoGroup(ws.left, tab, insertIndex, true);
  if (ws.right.tabs.length <= 1) {
    return {
      state: {
        ...ws,
        left: nextLeft,
        right: null,
        focusedPane: "left",
      },
      leftSwitchedTo: tab.address,
      rightSwitchedTo: null,
    };
  }

  const closedRight = closeTabModel(ws.right, tab.id);
  return {
    state: {
      ...ws,
      left: nextLeft,
      right: closedRight.state,
      focusedPane: "left",
    },
    leftSwitchedTo: tab.address,
    rightSwitchedTo: closedRight.switchedTo,
  };
}

// Spec: APP-22, APP-23
/**
 * Splits a tab into the right pane (or moves the focused pane's active tab to
 * the opposite pane when already split and the focused pane has 2+ tabs).
 * When unsplit with only 1 tab open, opens Home (`/`) in the new right pane.
 */
export function splitWorkspaceRightModel(
  ws: WorkspaceState,
  newId: string,
  sourceTabId?: string,
): { state: WorkspaceState; leftSwitchedTo: string | null; rightSwitchedTo: string | null } {
  if (ws.right === null) {
    if (ws.left.tabs.length >= 2) {
      const targetId = sourceTabId ?? ws.left.activeId;
      return moveWorkspaceTabModel(ws, "left", targetId, "right");
    }
    const homeTab: Tab = { id: newId, address: "/" };
    return {
      state: {
        ...ws,
        right: makeSingleTabGroup(homeTab),
        focusedPane: "right",
      },
      leftSwitchedTo: null,
      rightSwitchedTo: "/",
    };
  }

  if (sourceTabId && ws.left.tabs.some((t) => t.id === sourceTabId) && ws.left.tabs.length >= 2) {
    return moveWorkspaceTabModel(ws, "left", sourceTabId, "right");
  }
  if (ws.focusedPane === "left" && ws.left.tabs.length >= 2) {
    return moveWorkspaceTabModel(ws, "left", ws.left.activeId, "right");
  }
  if (ws.focusedPane === "right" && ws.right.tabs.length >= 2) {
    return moveWorkspaceTabModel(ws, "right", ws.right.activeId, "left");
  }
  return {
    state: focusPaneModel(ws, ws.focusedPane === "left" ? "right" : "left"),
    leftSwitchedTo: null,
    rightSwitchedTo: null,
  };
}

// Spec: APP-23
/** Drops a dragged tab onto the left or right half of the workspace content area to split or move it there. */
export function splitTabToEdgeModel(
  ws: WorkspaceState,
  fromPane: PaneId,
  tabId: string,
  side: PaneId,
): { state: WorkspaceState; leftSwitchedTo: string | null; rightSwitchedTo: string | null } {
  if (ws.right === null) {
    if (ws.left.tabs.length < 2) return { state: ws, leftSwitchedTo: null, rightSwitchedTo: null };
    const tab = ws.left.tabs.find((t) => t.id === tabId);
    if (!tab) return { state: ws, leftSwitchedTo: null, rightSwitchedTo: null };
    if (side === "right") {
      return moveWorkspaceTabModel(ws, "left", tabId, "right");
    }
    const closed = closeTabModel(ws.left, tabId);
    return {
      state: {
        ...ws,
        left: makeSingleTabGroup(tab),
        right: closed.state,
        focusedPane: "left",
      },
      leftSwitchedTo: ws.left.activeId === tab.id ? null : tab.address,
      rightSwitchedTo: activeTabOf(closed.state).address,
    };
  }

  if (fromPane !== side) {
    return moveWorkspaceTabModel(ws, fromPane, tabId, side);
  }
  const switched = switchWorkspaceTabModel(ws, side, tabId);
  return {
    state: switched.state,
    leftSwitchedTo: side === "left" ? switched.switchedAddress : null,
    rightSwitchedTo: side === "right" ? switched.switchedAddress : null,
  };
}

// Spec: APP-21, APP-22, APP-23
/**
 * Closes `tabId` in `pane`. Closing a split pane's last tab collapses back to
 * a single pane (promoting `right` to `left` when `left`'s last tab closes).
 */
export function closeWorkspaceTabModel(
  ws: WorkspaceState,
  pane: PaneId,
  tabId: string,
): { state: WorkspaceState; closed: boolean; leftSwitchedTo: string | null; rightSwitchedTo: string | null } {
  if (ws.right === null) {
    if (pane !== "left" || ws.left.tabs.length <= 1) {
      return { state: ws, closed: false, leftSwitchedTo: null, rightSwitchedTo: null };
    }
    const closedLeft = closeTabModel(ws.left, tabId);
    if (closedLeft.state === ws.left) {
      return { state: ws, closed: false, leftSwitchedTo: null, rightSwitchedTo: null };
    }
    return {
      state: { ...ws, left: closedLeft.state },
      closed: true,
      leftSwitchedTo: closedLeft.switchedTo,
      rightSwitchedTo: null,
    };
  }

  if (pane === "right") {
    if (!ws.right.tabs.some((t) => t.id === tabId)) {
      return { state: ws, closed: false, leftSwitchedTo: null, rightSwitchedTo: null };
    }
    if (ws.right.tabs.length <= 1) {
      return {
        state: { ...ws, right: null, focusedPane: "left" },
        closed: true,
        leftSwitchedTo: null,
        rightSwitchedTo: null,
      };
    }
    const closedRight = closeTabModel(ws.right, tabId);
    return {
      state: { ...ws, right: closedRight.state },
      closed: true,
      leftSwitchedTo: null,
      rightSwitchedTo: closedRight.switchedTo,
    };
  }

  if (!ws.left.tabs.some((t) => t.id === tabId)) {
    return { state: ws, closed: false, leftSwitchedTo: null, rightSwitchedTo: null };
  }
  if (ws.left.tabs.length <= 1) {
    const promoted = activeTabOf(ws.right).address;
    return {
      state: { ...ws, left: ws.right, right: null, focusedPane: "left" },
      closed: true,
      leftSwitchedTo: promoted,
      rightSwitchedTo: null,
    };
  }
  const closedLeft = closeTabModel(ws.left, tabId);
  return {
    state: { ...ws, left: closedLeft.state },
    closed: true,
    leftSwitchedTo: closedLeft.switchedTo,
    rightSwitchedTo: null,
  };
}
