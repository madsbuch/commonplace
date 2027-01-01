// ---------------------------------------------------------------------------
// Per-device open tabs and split-pane workspace store (APP-21, APP-22, APP-23,
// HOME-1): holds the left and optional right tab groups, focused pane, and
// divider ratio in memory, syncs each pane's active tab address with its router
// and scroll fragment, and persists to `device_settings` (`open_tabs`).
// ---------------------------------------------------------------------------

import { useSyncExternalStore } from "react";
import { onAddressReplaced, onRightPaneFragmentReplaced } from "./address";
import { setAddress, setPath } from "./currentView";
import { getSetting, setSetting } from "./db";
import { flushOpenEditor } from "./editorBridge";
import { parseSavedTabsJson } from "./schemas";
import { SETTING_KEYS } from "./settings";
import {
  activeTabOf,
  closeWorkspaceTabModel,
  createTabState,
  createWorkspaceState,
  DEFAULT_SPLIT_RATIO,
  effectivePaneOf,
  focusPaneModel,
  isNewTabEvent,
  jumpWorkspaceTabNumberModel,
  moveWorkspaceTabModel,
  normalizeTabAddress,
  openInWorkspaceNewTabModel,
  openNewHomeTabInWorkspaceModel,
  paneStateOf,
  replaceRightFragmentModel,
  setSplitRatioModel,
  splitTabToEdgeModel,
  splitWorkspaceRightModel,
  stepWorkspaceTabModel,
  switchWorkspaceTabModel,
  syncPaneAddressModel,
  type PaneId,
  type TabState,
  type WorkspaceState,
} from "./tabsModel";

type PaneNavigate = (to: string, opts?: { replace?: boolean }) => void;

let nextSeq = 1;
function freshTabId(): string {
  return `tab_${Date.now().toString(36)}_${(nextSeq++).toString(36)}`;
}

function bootAddress(): string {
  if (typeof window === "undefined") return "/";
  return normalizeTabAddress(`${window.location.pathname}${window.location.search}${window.location.hash}`);
}

function pathnameOfAddress(address: string): string {
  const noHash = normalizeTabAddress(address).split("#")[0] ?? "/";
  return noHash.split("?")[0] ?? "/";
}

const bootInitial = bootAddress();
let workspace: WorkspaceState = {
  left: createTabState([{ id: freshTabId(), address: bootInitial }]),
  right: null,
  focusedPane: "left",
  splitRatio: DEFAULT_SPLIT_RATIO,
};

let leftNavigateFn: PaneNavigate = (to) => {
  if (typeof window !== "undefined") window.location.assign(to);
};
let rightNavigateFn: PaneNavigate | null = null;

let userTouchedBeforeHydrate = false;
let hydrated = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const watchers = new Set<() => void>();

function notify(): void {
  for (const w of watchers) w();
}

function syncCurrentViewFromFocusedPane(): void {
  const group = paneStateOf(workspace, workspace.focusedPane);
  const active = activeTabOf(group);
  setPath(pathnameOfAddress(active.address), active.address);
}

function persistTabs(immediate = false): void {
  if (!hydrated) return;
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const write = () => {
    saveTimer = null;
    const leftTabs = workspace.left.tabs.map((t) => ({ id: t.id, address: t.address }));
    const payload = JSON.stringify({
      tabs: leftTabs,
      activeId: workspace.left.activeId,
      left: { tabs: leftTabs, activeId: workspace.left.activeId },
      right: workspace.right
        ? {
            tabs: workspace.right.tabs.map((t) => ({ id: t.id, address: t.address })),
            activeId: workspace.right.activeId,
          }
        : null,
      focusedPane: workspace.focusedPane,
      splitRatio: workspace.splitRatio,
    });
    void setSetting(SETTING_KEYS.openTabs, payload).catch(() => undefined);
  };
  if (immediate) write();
  else saveTimer = setTimeout(write, 250);
}

export function setLeftPaneNavigate(fn: PaneNavigate): void {
  leftNavigateFn = fn;
}

export function setRightPaneNavigate(fn: PaneNavigate | null): void {
  rightNavigateFn = fn;
}

export function navigatePane(pane: PaneId, to: string, opts?: { replace?: boolean }): void {
  if (pane === "right" && workspace.right !== null && rightNavigateFn !== null) {
    rightNavigateFn(to, opts);
    return;
  }
  leftNavigateFn(to, opts);
}

// Spec: APP-23
/** Navigates whichever tab pane currently holds focus. */
export function navigateFocusedPane(to: string, opts?: { replace?: boolean }): void {
  navigatePane(effectivePaneOf(workspace), to, opts);
}

function applyNavigations(leftTo: string | null, rightTo: string | null): void {
  if (leftTo === null && rightTo === null) return;
  void flushOpenEditor().finally(() => {
    if (leftTo !== null) navigatePane("left", leftTo);
    if (rightTo !== null) navigatePane("right", rightTo);
  });
}

export function getWorkspaceTabs(): WorkspaceState {
  return workspace;
}

export function useWorkspaceTabs(): WorkspaceState {
  return useSyncExternalStore(
    (fn) => {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
    getWorkspaceTabs,
    getWorkspaceTabs,
  );
}

export function getTabState(): TabState {
  return workspace.left;
}

export function useTabState(): TabState {
  return useWorkspaceTabs().left;
}

export function usePaneTabState(pane: PaneId): TabState {
  const ws = useWorkspaceTabs();
  return paneStateOf(ws, pane);
}

export function isSplitWorkspaceOpen(): boolean {
  return workspace.right !== null;
}

// Spec: APP-23
export function setFocusedPane(pane: PaneId): void {
  const next = focusPaneModel(workspace, pane);
  if (next === workspace) return;
  workspace = next;
  syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(false);
}

// Spec: APP-23
export function setSplitRatio(ratio: number, persistImmediate = false): void {
  const next = setSplitRatioModel(workspace, ratio);
  if (next === workspace) {
    if (persistImmediate) persistTabs(true);
    return;
  }
  userTouchedBeforeHydrate = true;
  workspace = next;
  notify();
  persistTabs(persistImmediate);
}

// Spec: APP-21, APP-23, HOME-1
/**
 * Restores tabs and split panes saved on this device on startup. When the app
 * started on `/` (normal Tauri launch), navigates to the saved left active tab;
 * when opened at an explicit deep URL, keeps that address active.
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
  if (!saved) return;

  const restored = createWorkspaceState(saved, freshTabId());
  const currentNow = bootAddress();
  if (currentNow === "/" && bootInitial === "/") {
    workspace = restored;
    syncCurrentViewFromFocusedPane();
    notify();
    const leftActive = activeTabOf(restored.left);
    if (leftActive.address !== "/") replaceNavigate(leftActive.address);
    return;
  }

  // Direct URL navigation or reload on a non-root screen: keep restored tabs and make sure currentNow is active.
  const opened = openInWorkspaceNewTabModel(restored, "left", currentNow, freshTabId(), true);
  workspace = opened.state;
  syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(true);
}

// Spec: APP-10, APP-21, APP-23
/** Keeps `pane`'s active tab stored address in sync with router navigation and scroll fragments. */
export function syncPaneTabAddress(pane: PaneId, address: string): void {
  const next = syncPaneAddressModel(workspace, pane, address);
  if (effectivePaneOf(next) === pane) {
    setPath(pathnameOfAddress(address), address);
  }
  if (next === workspace) return;
  if (!hydrated && pane === "left" && normalizeTabAddress(address) !== bootInitial) {
    userTouchedBeforeHydrate = true;
  }
  workspace = next;
  notify();
  persistTabs(false);
}

export function syncActiveTabAddress(address: string): void {
  syncPaneTabAddress("left", address);
}

onAddressReplaced((address) => syncPaneTabAddress("left", address));
onRightPaneFragmentReplaced((path, fragment) => {
  const next = replaceRightFragmentModel(workspace, path, fragment);
  if (next === workspace) return;
  workspace = next;
  if (workspace.focusedPane === "right" && workspace.right !== null) {
    setAddress(activeTabOf(workspace.right).address);
  }
  notify();
  persistTabs(false);
});

// Spec: APP-21, APP-23
/** Opens `address` in a new tab (background by default for Ctrl/⌘+click and middle-click). */
export function openInNewTab(address: string, opts?: { activate?: boolean; pane?: PaneId }): void {
  userTouchedBeforeHydrate = true;
  const activate = opts?.activate ?? false;
  const targetPane = effectivePaneOf(workspace, opts?.pane);
  const { state: next, navigatedPane, navigatedAddress } = openInWorkspaceNewTabModel(
    workspace,
    targetPane,
    address,
    freshTabId(),
    activate,
  );
  if (next === workspace && navigatedPane === null) return;
  workspace = next;
  if (activate) syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(true);
  if (navigatedPane !== null && navigatedAddress !== null) {
    applyNavigations(
      navigatedPane === "left" ? navigatedAddress : null,
      navigatedPane === "right" ? navigatedAddress : null,
    );
  }
}

// Spec: APP-22, APP-23
/** `Ctrl+T` / `⌘T`: opens a new tab on Home (`/`) in the focused pane and switches to it. */
export function openNewHomeTab(): void {
  userTouchedBeforeHydrate = true;
  const { state: next, navigatedPane } = openNewHomeTabInWorkspaceModel(workspace, freshTabId());
  workspace = next;
  syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(true);
  applyNavigations(navigatedPane === "left" ? "/" : null, navigatedPane === "right" ? "/" : null);
}

/** Switches to an open tab by `tabId` inside `pane` and focuses `pane`. */
export function switchToPaneTab(pane: PaneId, tabId: string): void {
  userTouchedBeforeHydrate = true;
  const { state: next, switchedAddress } = switchWorkspaceTabModel(workspace, pane, tabId);
  if (next === workspace && switchedAddress === null) return;
  workspace = next;
  syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(true);
  if (switchedAddress !== null) {
    applyNavigations(pane === "left" ? switchedAddress : null, pane === "right" ? switchedAddress : null);
  }
}

export function switchToTab(tabId: string): void {
  const inRight = workspace.right?.tabs.some((t) => t.id === tabId) ?? false;
  switchToPaneTab(inRight ? "right" : "left", tabId);
}

// Spec: APP-22, APP-23
/** `Ctrl+Tab` / `Ctrl+Shift+Tab`: steps forward or backward through the focused pane's tabs. */
export function stepActiveTab(delta: 1 | -1): boolean {
  const { state: next, pane, switchedAddress } = stepWorkspaceTabModel(workspace, delta);
  if (next === workspace || switchedAddress === null) return false;
  userTouchedBeforeHydrate = true;
  workspace = next;
  syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(true);
  applyNavigations(pane === "left" ? switchedAddress : null, pane === "right" ? switchedAddress : null);
  return true;
}

// Spec: APP-22, APP-23
/** `Ctrl+1`..`9` / `⌘1`..`9`: jumps to tab `1`..`8`, or the last tab for `9`, in the focused pane. */
export function jumpToTabNumber(digit: number): boolean {
  const { state: next, pane, switchedAddress } = jumpWorkspaceTabNumberModel(workspace, digit);
  if (next === workspace || switchedAddress === null) return false;
  userTouchedBeforeHydrate = true;
  workspace = next;
  syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(true);
  applyNavigations(pane === "left" ? switchedAddress : null, pane === "right" ? switchedAddress : null);
  return true;
}

// Spec: APP-22, APP-23
/** Splits a tab into the right pane (or moves the active tab across panes when already split). */
export function splitTabRight(sourceTabId?: string): boolean {
  userTouchedBeforeHydrate = true;
  const { state: next, leftSwitchedTo, rightSwitchedTo } = splitWorkspaceRightModel(
    workspace,
    freshTabId(),
    sourceTabId,
  );
  if (next === workspace) return false;
  workspace = next;
  syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(true);
  applyNavigations(leftSwitchedTo, rightSwitchedTo);
  return true;
}

// Spec: APP-23
/** Reorders a tab within a tab bar or drags it from one pane's tab bar into the other. */
export function moveWorkspaceTab(
  fromPane: PaneId,
  tabId: string,
  toPane: PaneId,
  insertIndex?: number,
): void {
  userTouchedBeforeHydrate = true;
  const { state: next, leftSwitchedTo, rightSwitchedTo } = moveWorkspaceTabModel(
    workspace,
    fromPane,
    tabId,
    toPane,
    insertIndex,
  );
  if (next === workspace) return;
  workspace = next;
  syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(true);
  applyNavigations(leftSwitchedTo, rightSwitchedTo);
}

// Spec: APP-23
/** Drops a tab onto the left or right side of the workspace content area to split or move it. */
export function splitTabToWorkspaceEdge(fromPane: PaneId, tabId: string, side: PaneId): void {
  userTouchedBeforeHydrate = true;
  const { state: next, leftSwitchedTo, rightSwitchedTo } = splitTabToEdgeModel(
    workspace,
    fromPane,
    tabId,
    side,
  );
  if (next === workspace) return;
  workspace = next;
  syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(true);
  applyNavigations(leftSwitchedTo, rightSwitchedTo);
}

// Spec: APP-21, APP-22, APP-23
/** Closes `tabId` in `pane`. Closing a split pane's last tab collapses back to one pane. */
export function closePaneTab(pane: PaneId, tabId?: string): boolean {
  const group = paneStateOf(workspace, pane);
  const targetId = tabId ?? group.activeId;
  const { state: next, closed, leftSwitchedTo, rightSwitchedTo } = closeWorkspaceTabModel(
    workspace,
    pane,
    targetId,
  );
  if (!closed || next === workspace) return false;
  userTouchedBeforeHydrate = true;
  workspace = next;
  syncCurrentViewFromFocusedPane();
  notify();
  persistTabs(true);
  applyNavigations(leftSwitchedTo, rightSwitchedTo);
  return true;
}

export function closeTabById(tabId?: string): boolean {
  if (tabId !== undefined) {
    if (workspace.right?.tabs.some((t) => t.id === tabId)) return closePaneTab("right", tabId);
    return closePaneTab("left", tabId);
  }
  return closePaneTab(effectivePaneOf(workspace));
}

export function paneFromEventTarget(target: EventTarget | null | undefined): PaneId | null {
  if (!(target instanceof Element)) return null;
  const paneEl = target.closest("[data-pane-id]");
  const attr = paneEl?.getAttribute("data-pane-id");
  if (attr === "left" || attr === "right") return attr;
  return null;
}

// Spec: APP-21, APP-23
/** Opens `to` in a background tab on `Ctrl`/`⌘`+click or middle-click, or navigates the clicked/focused pane otherwise. */
export function openAddressFromEvent(
  to: string,
  event?: {
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    button?: number;
    target?: EventTarget | null;
    currentTarget?: EventTarget | null;
  },
): void {
  const clickedPane = paneFromEventTarget(event?.currentTarget ?? event?.target);
  if (event && isNewTabEvent(event)) {
    openInNewTab(to, clickedPane ? { activate: false, pane: clickedPane } : { activate: false });
    return;
  }
  if (clickedPane !== null) {
    setFocusedPane(clickedPane);
    void flushOpenEditor().finally(() => navigatePane(clickedPane, to));
    return;
  }
  void flushOpenEditor().finally(() => navigateFocusedPane(to));
}
