// ---------------------------------------------------------------------------
// Per-device open tabs store (APP-21, APP-22, HOME-1): holds the open tabs in
// memory, syncs the active tab's address with the router and scroll fragment,
// and saves open tabs to `device_settings` (`open_tabs`).
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from "react";
import { onAddressReplaced } from "./address";
import { getSetting, setSetting } from "./db";
import { flushOpenEditor } from "./editorBridge";
import { go } from "./navigation";
import { parseSavedTabsJson } from "./schemas";
import { SETTING_KEYS } from "./settings";
import {
  closeTabModel,
  createTabState,
  isNewTabEvent,
  jumpToTabNumberModel,
  normalizeTabAddress,
  openInNewTabModel,
  openNewHomeTabModel,
  stepTabModel,
  switchTabModel,
  syncActiveAddressModel,
  activeTabOf,
  type TabState,
} from "./tabsModel";

let nextSeq = 1;
function freshTabId(): string {
  return `tab_${Date.now().toString(36)}_${(nextSeq++).toString(36)}`;
}

function bootAddress(): string {
  if (typeof window === "undefined") return "/";
  return normalizeTabAddress(`${window.location.pathname}${window.location.search}${window.location.hash}`);
}

const bootInitial = bootAddress();
let state: TabState = createTabState([{ id: freshTabId(), address: bootInitial }]);
let userTouchedBeforeHydrate = false;
let hydrated = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const watchers = new Set<() => void>();

function notify(): void {
  for (const w of watchers) w();
}

function persistTabs(immediate = false): void {
  if (!hydrated) return;
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const write = () => {
    saveTimer = null;
    const payload = JSON.stringify({
      tabs: state.tabs.map((t) => ({ id: t.id, address: t.address })),
      activeId: state.activeId,
    });
    void setSetting(SETTING_KEYS.openTabs, payload).catch(() => undefined);
  };
  if (immediate) write();
  else saveTimer = setTimeout(write, 250);
}

export function getTabState(): TabState {
  return state;
}

export function useTabState(): TabState {
  return useSyncExternalStore(
    (fn) => {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
    getTabState,
    getTabState,
  );
}

// Spec: APP-21, HOME-1
/**
 * Restores tabs saved on this device on startup. When the app started on `/`
 * (normal Tauri launch), navigates to the saved active tab; when opened at an
 * explicit deep URL (a reload or direct address), keeps that address active.
 */
export async function hydrateSavedTabs(replaceNavigate: (to: string) => void): Promise<void> {
  if (hydrated) return;
  const raw = await getSetting(SETTING_KEYS.openTabs).catch(() => null);
  hydrated = true;
  if (userTouchedBeforeHydrate) {
    persistTabs(true);
    return;
  }
  const saved = parseSavedTabsJson(raw);
  if (!saved || saved.tabs.length === 0) return;

  const restored = createTabState(saved.tabs, saved.activeId, freshTabId());
  const currentNow = bootAddress();
  if (currentNow === "/" && bootInitial === "/") {
    state = restored;
    notify();
    const active = activeTabOf(restored);
    if (active.address !== "/") replaceNavigate(active.address);
    return;
  }

  // Direct URL navigation or reload on a non-root screen: keep restored tabs and make sure currentNow is active.
  state = openInNewTabModel(restored, currentNow, freshTabId(), true);
  notify();
  persistTabs(true);
}

// Spec: APP-10, APP-21
/** Keeps the active tab's stored address in sync with router navigation and scroll fragments. */
export function syncActiveTabAddress(address: string): void {
  const next = syncActiveAddressModel(state, address);
  if (next === state) return;
  if (!hydrated && normalizeTabAddress(address) !== bootInitial) {
    userTouchedBeforeHydrate = true;
  }
  state = next;
  notify();
  persistTabs(false);
}

onAddressReplaced(syncActiveTabAddress);

// Spec: APP-21
/** Opens `address` in a new tab (background by default for Ctrl/⌘+click and middle-click). */
export function openInNewTab(address: string, opts?: { activate?: boolean }): void {
  userTouchedBeforeHydrate = true;
  const activate = opts?.activate ?? false;
  const prevActive = state.activeId;
  const next = openInNewTabModel(state, address, freshTabId(), activate);
  if (next === state) return;
  state = next;
  notify();
  persistTabs(true);
  if (activate) {
    const target = activeTabOf(next);
    if (next.activeId !== prevActive || bootAddress() !== target.address) {
      void flushOpenEditor().finally(() => go(target.address));
    }
  }
}

// Spec: APP-22
/** `Ctrl+T` / `⌘T`: opens a new tab on Home (`/`) and switches to it. */
export function openNewHomeTab(): void {
  userTouchedBeforeHydrate = true;
  state = openNewHomeTabModel(state, freshTabId());
  notify();
  persistTabs(true);
  void flushOpenEditor().finally(() => go("/"));
}

/** Switches to an open tab by `tabId`. */
export function switchToTab(tabId: string): void {
  userTouchedBeforeHydrate = true;
  const next = switchTabModel(state, tabId);
  if (next === state) return;
  state = next;
  notify();
  persistTabs(true);
  const target = activeTabOf(next);
  void flushOpenEditor().finally(() => go(target.address));
}

// Spec: APP-22
/** `Ctrl+Tab` / `Ctrl+Shift+Tab`: steps forward or backward through open tabs. */
export function stepActiveTab(delta: 1 | -1): boolean {
  if (state.tabs.length <= 1) return false;
  const next = stepTabModel(state, delta);
  if (next === state) return false;
  userTouchedBeforeHydrate = true;
  state = next;
  notify();
  persistTabs(true);
  const target = activeTabOf(next);
  void flushOpenEditor().finally(() => go(target.address));
  return true;
}

// Spec: APP-22
/** `Ctrl+1`..`9` / `⌘1`..`9`: jumps to tab `1`..`8`, or the last tab for `9`. */
export function jumpToTabNumber(digit: number): boolean {
  if (state.tabs.length <= 1) return false;
  const next = jumpToTabNumberModel(state, digit);
  if (next === state) return false;
  userTouchedBeforeHydrate = true;
  state = next;
  notify();
  persistTabs(true);
  const target = activeTabOf(next);
  void flushOpenEditor().finally(() => go(target.address));
  return true;
}

// Spec: APP-21, APP-22
/** Closes `tabId` (or the active tab when omitted) if 2+ tabs are open. Returns `true` if a tab was closed. */
export function closeTabById(tabId = state.activeId): boolean {
  if (state.tabs.length <= 1) return false;
  const { state: next, switchedTo } = closeTabModel(state, tabId);
  if (next === state) return false;
  userTouchedBeforeHydrate = true;
  state = next;
  notify();
  persistTabs(true);
  if (switchedTo !== null) {
    void flushOpenEditor().finally(() => go(switchedTo));
  }
  return true;
}

// Spec: APP-21
/** Opens `to` in a background tab on `Ctrl`/`⌘`+click or middle-click, or navigates the active tab otherwise. */
export function openAddressFromEvent(
  to: string,
  event?: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; button?: number },
): void {
  if (event && isNewTabEvent(event)) {
    openInNewTab(to, { activate: false });
    return;
  }
  go(to);
}
