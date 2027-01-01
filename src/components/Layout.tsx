import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPath, Link, NavLink, Router, RouterProvider, type Navigator } from "react-router-dom";
import { useAppLayout, useOpenChatPane } from "../lib/chatPane";
import { flushOpenEditor } from "../lib/editorBridge";
import { LAYOUT, type TocMode } from "../lib/layout";
import { setNavigate } from "../lib/navigation";
import { PaneContext } from "../lib/paneContext";
import { takeShares } from "../lib/share";
import { setSidebarAway, useSidebarAway } from "../lib/sidebar";
import {
  closeTabById,
  hydrateSavedTabs,
  jumpToTabNumber,
  moveWorkspaceTab,
  navigateFocusedPane,
  openInNewTab,
  openNewHomeTab,
  paneFromEventTarget,
  setFocusedPane,
  setLeftPaneNavigate,
  setSplitRatio,
  splitTabRight,
  splitTabToWorkspaceEdge,
  stepActiveTab,
  syncPaneTabAddress,
  useWorkspaceTabs,
} from "../lib/tabs";
import {
  activeTabOf,
  effectivePaneOf,
  isInternalHref,
  isNewTabEvent,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  normalizeTabAddress,
  paneStateOf,
  screenKeyOf,
  type PaneId,
} from "../lib/tabsModel";
import { startUpdateChecks } from "../lib/updater";
import { router } from "../router";
import { ChatSidePane } from "./ChatSidePane";
import { HeadphonesIcon, HomeIcon, LibraryIcon, SearchIcon, SettingsIcon } from "./Icons";
import { LastSync } from "./LastSync";
import { Logo } from "./Logo";
import { MiniPlayer } from "./MiniPlayer";
import { PageTree } from "./PageTree";
import { QUICK_OPEN_KEYS, QuickOpen } from "./QuickOpen";
import { RightPaneRouter } from "./RightPaneRouter";
import { TabBar } from "./TabBar";
import { ThemeSwitch } from "./ThemeSwitch";
import { UpdateNotice } from "./UpdateNotice";

const TAB_DRAG_DISTANCE_PX = 6;

const chromeNavigator: Navigator = {
  createHref(to) {
    return typeof to === "string" ? to : createPath(to);
  },
  go(delta) {
    void router.navigate(delta);
  },
  push(to, _state, opts) {
    const addr = typeof to === "string" ? to : createPath(to);
    void flushOpenEditor().finally(() =>
      navigateFocusedPane(addr, opts?.replace ? { replace: true } : undefined),
    );
  },
  replace(to) {
    const addr = typeof to === "string" ? to : createPath(to);
    void flushOpenEditor().finally(() => navigateFocusedPane(addr, { replace: true }));
  },
};

type TabDropTarget =
  | { kind: "bar"; pane: PaneId; slotIndex: number; indicatorLeftPx: number }
  | { kind: "edge"; side: PaneId }
  | null;

interface ActiveTabDrag {
  fromPane: PaneId;
  tabId: string;
  target: TabDropTarget;
}

function measureBarDropTarget(barEl: Element, clientX: number): { slotIndex: number; indicatorLeftPx: number } {
  const scroller = barEl.querySelector(".tab-bar-scroll");
  const host = scroller instanceof HTMLElement ? scroller : barEl instanceof HTMLElement ? barEl : null;
  if (!host) return { slotIndex: 0, indicatorLeftPx: 4 };
  const hostRect = host.getBoundingClientRect();
  const tabEls = Array.from(host.querySelectorAll<HTMLElement>("[data-tab-id]"));
  if (tabEls.length === 0) return { slotIndex: 0, indicatorLeftPx: 4 };

  let slotIndex = 0;
  let indicatorLeftPx = Math.max(2, (tabEls[0]?.getBoundingClientRect().left ?? hostRect.left) - hostRect.left + host.scrollLeft);
  for (let i = 0; i < tabEls.length; i++) {
    const el = tabEls[i];
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (clientX > r.left + r.width / 2) {
      slotIndex = i + 1;
      indicatorLeftPx = r.right - hostRect.left + host.scrollLeft;
    } else {
      indicatorLeftPx = Math.max(2, r.left - hostRect.left + host.scrollLeft);
      break;
    }
  }
  return { slotIndex, indicatorLeftPx: Math.round(indicatorLeftPx) };
}

function useLeftRouterLocation() {
  return useSyncExternalStore(
    (onStoreChange) => router.subscribe(() => onStoreChange()),
    () => router.state.location,
    () => router.state.location,
  );
}

/**
 * The top-level workspace shell: renders the sidebar, left and optional right
 * split panes (each with its own sibling `<RouterProvider>`, never nested), and
 * floating chrome synced to whichever pane currently holds focus.
 */
export function Layout() {
  const [open, setOpen] = useState(false);
  const [quick, setQuick] = useState(false);
  const [resizingSplit, setResizingSplit] = useState(false);
  const [tabDrag, setTabDrag] = useState<ActiveTabDrag | null>(null);
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const workspacePanesRef = useRef<HTMLDivElement | null>(null);
  const pendingTabDragRef = useRef<{ fromPane: PaneId; tabId: string; x: number; y: number } | null>(null);
  const suppressTabClickRef = useRef(false);

  const location = useLeftRouterLocation();
  const workspace = useWorkspaceTabs();
  const chatPane = useOpenChatPane();
  const rightActiveTab = workspace.right ? activeTabOf(workspace.right) : null;
  const onChatScreen =
    location.pathname.startsWith("/chats/") ||
    (rightActiveTab !== null && screenKeyOf(rightActiveTab.address).startsWith("/chats/"));
  const layout = useAppLayout(onChatScreen);
  const showSplit = workspace.right !== null && layout.canSplitTabs;
  const showChatPane = chatPane !== null && !onChatScreen;
  const away = useSidebarAway();

  const focusedPane: PaneId = showSplit ? effectivePaneOf(workspace) : "left";
  const chromeAddress =
    focusedPane === "right" && rightActiveTab !== null
      ? normalizeTabAddress(rightActiveTab.address)
      : normalizeTabAddress(`${location.pathname}${location.search}${location.hash}`);

  useEffect(() => {
    if (layout.sidebarMode === "pinned") setOpen(false);
  }, [layout.sidebarMode]);

  useEffect(() => {
    if (!showSplit && workspace.focusedPane === "right") {
      setFocusedPane("left");
    }
  }, [showSplit, workspace.focusedPane]);

  useEffect(() => {
    setLeftPaneNavigate((to, opts) => {
      if (opts?.replace) void router.navigate(to, { replace: true });
      else void router.navigate(to);
    });
    setNavigate((to) => navigateFocusedPane(to));
  }, []);

  // Spec: APP-21, APP-23, HOME-1
  useEffect(() => {
    void hydrateSavedTabs((to) => void router.navigate(to, { replace: true }));
  }, []);

  // Spec: LIB-30
  // After navigate is set: what was shared opens the Library.
  useEffect(() => takeShares(), []);
  // Spec: APP-14
  useEffect(() => startUpdateChecks(), []);

  // Spec: APP-10, APP-21, APP-23
  useEffect(() => {
    const full = `${location.pathname}${location.search}${location.hash}`;
    syncPaneTabAddress("left", full);
  }, [location.pathname, location.search, location.hash]);

  // Spec: APP-7, APP-22, APP-23
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Tab") {
        if (stepActiveTab(e.shiftKey ? -1 : 1)) e.preventDefault();
        return;
      }
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (e.shiftKey && (e.key === "\\" || e.key === "|" || e.code === "Backslash")) {
        if (layout.canSplitTabs) {
          e.preventDefault();
          splitTabRight();
        }
        return;
      }
      const key = e.key.toLowerCase();
      if (!e.shiftKey && key === "k") {
        e.preventDefault();
        setQuick((q) => !q);
        return;
      }
      if (!e.shiftKey && key === "t") {
        e.preventDefault();
        openNewHomeTab();
        return;
      }
      if (!e.shiftKey && key === "w") {
        if (closeTabById()) e.preventDefault();
        return;
      }
      if (!e.shiftKey && /^[1-9]$/.test(e.key)) {
        if (jumpToTabNumber(Number(e.key))) e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [layout.canSplitTabs]);

  // Spec: APP-21, APP-23
  // Ctrl/⌘+click and middle-click on any internal `<a href="/…">` open a background tab.
  useEffect(() => {
    const root = layoutRef.current;
    if (!root) return;
    const internalAnchor = (target: EventTarget | null): string | null => {
      if (!(target instanceof Element)) return null;
      if (target.closest(".app-tab")) return null;
      const a = target.closest("a[href]");
      const href = a?.getAttribute("href");
      return isInternalHref(href) ? href : null;
    };
    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 1 && internalAnchor(e.target) !== null) e.preventDefault();
    };
    const onClick = (e: MouseEvent) => {
      if (!isNewTabEvent(e)) return;
      const href = internalAnchor(e.target);
      if (href === null) return;
      e.preventDefault();
      e.stopPropagation();
      const clickedPane = paneFromEventTarget(e.target);
      openInNewTab(href, clickedPane ? { activate: false, pane: clickedPane } : { activate: false });
    };
    const onAuxClick = (e: MouseEvent) => {
      if (e.button !== 1) return;
      const href = internalAnchor(e.target);
      if (href === null) return;
      e.preventDefault();
      e.stopPropagation();
      const clickedPane = paneFromEventTarget(e.target);
      openInNewTab(href, clickedPane ? { activate: false, pane: clickedPane } : { activate: false });
    };
    root.addEventListener("mousedown", onMouseDown, true);
    root.addEventListener("click", onClick, true);
    root.addEventListener("auxclick", onAuxClick, true);
    return () => {
      root.removeEventListener("mousedown", onMouseDown, true);
      root.removeEventListener("click", onClick, true);
      root.removeEventListener("auxclick", onAuxClick, true);
    };
  }, []);

  // Spec: APP-23
  // Pointer drag-and-drop for tabs: reorder within a bar, drag across bars, or drop on workspace halves to split.
  const onTabPointerDown = (pane: PaneId, tabId: string, e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey) return;
    pendingTabDragRef.current = { fromPane: pane, tabId, x: e.clientX, y: e.clientY };

    const computeTarget = (clientX: number, clientY: number, fromPane: PaneId): TabDropTarget => {
      const hit = document.elementFromPoint(clientX, clientY);
      const barEl = hit?.closest("[data-tab-bar]");
      const barPaneAttr = barEl?.getAttribute("data-tab-bar");
      if (barEl && (barPaneAttr === "left" || barPaneAttr === "right")) {
        const { slotIndex, indicatorLeftPx } = measureBarDropTarget(barEl, clientX);
        return { kind: "bar", pane: barPaneAttr, slotIndex, indicatorLeftPx };
      }

      const panesEl = workspacePanesRef.current;
      if (!panesEl || !layout.canSplitTabs) return null;
      const rect = panesEl.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        return null;
      }

      if (!showSplit) {
        if (paneStateOf(workspace, "left").tabs.length < 2) return null;
        const rx = (clientX - rect.left) / Math.max(1, rect.width);
        if (rx >= 0.52) return { kind: "edge", side: "right" };
        if (rx <= 0.48) return { kind: "edge", side: "left" };
        return null;
      }

      const splitX = rect.left + rect.width * workspace.splitRatio;
      const overSide: PaneId = clientX >= splitX ? "right" : "left";
      if (overSide === fromPane) return null;
      return { kind: "edge", side: overSide };
    };

    let active: ActiveTabDrag | null = null;

    const onMove = (ev: PointerEvent) => {
      const pending = pendingTabDragRef.current;
      if (!active) {
        if (!pending) return;
        if (Math.hypot(ev.clientX - pending.x, ev.clientY - pending.y) < TAB_DRAG_DISTANCE_PX) return;
        active = {
          fromPane: pending.fromPane,
          tabId: pending.tabId,
          target: computeTarget(ev.clientX, ev.clientY, pending.fromPane),
        };
        document.documentElement.classList.add("tab-dragging");
        setTabDrag(active);
        return;
      }
      const target = computeTarget(ev.clientX, ev.clientY, active.fromPane);
      active = { ...active, target };
      setTabDrag(active);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      pendingTabDragRef.current = null;
      document.documentElement.classList.remove("tab-dragging");
      if (!active) return;
      const finished = active;
      active = null;
      setTabDrag(null);
      suppressTabClickRef.current = true;
      setTimeout(() => {
        suppressTabClickRef.current = false;
      }, 0);
      if (!finished.target) return;
      if (finished.target.kind === "bar") {
        moveWorkspaceTab(finished.fromPane, finished.tabId, finished.target.pane, finished.target.slotIndex);
      } else {
        splitTabToWorkspaceEdge(finished.fromPane, finished.tabId, finished.target.side);
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  // Spec: APP-23
  // Draggable vertical divider between left and right split panes.
  const onDividerPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const panesEl = workspacePanesRef.current;
    if (!panesEl) return;
    e.preventDefault();
    setResizingSplit(true);
    let latestRatio = workspace.splitRatio;

    const clampForContainer = (clientX: number): number => {
      const rect = panesEl.getBoundingClientRect();
      const total = Math.max(1, rect.width);
      const minFrac = Math.min(0.5, Math.max(MIN_SPLIT_RATIO, LAYOUT.minSplitPaneWidth / total));
      const maxFrac = Math.max(0.5, Math.min(MAX_SPLIT_RATIO, 1 - minFrac));
      const raw = (clientX - rect.left) / total;
      return Math.max(minFrac, Math.min(maxFrac, raw));
    };

    const onMove = (ev: PointerEvent) => {
      latestRatio = clampForContainer(ev.clientX);
      setSplitRatio(latestRatio, false);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setResizingSplit(false);
      setSplitRatio(latestRatio, true);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const leftPaneWidth = showSplit ? Math.round(layout.mainWidth * workspace.splitRatio) : layout.mainWidth;
  const rightPaneWidth = showSplit ? Math.max(0, layout.mainWidth - leftPaneWidth) : null;
  const leftTocMode: TocMode = leftPaneWidth >= LAYOUT.minMainWithToc ? "pinned" : "overlay";
  const rightTocMode: TocMode = (rightPaneWidth ?? 0) >= LAYOUT.minMainWithToc ? "pinned" : "overlay";

  const leftContext = useMemo(
    () => ({ paneId: "left" as const, paneWidth: showSplit ? leftPaneWidth : null }),
    [leftPaneWidth, showSplit],
  );
  const rightContext = useMemo(
    () => ({ paneId: "right" as const, paneWidth: rightPaneWidth }),
    [rightPaneWidth],
  );

  const leftIndicator =
    tabDrag?.target?.kind === "bar" && tabDrag.target.pane === "left"
      ? tabDrag.target.indicatorLeftPx
      : null;
  const rightIndicator =
    tabDrag?.target?.kind === "bar" && tabDrag.target.pane === "right"
      ? tabDrag.target.indicatorLeftPx
      : null;
  const edgeDropSide = tabDrag?.target?.kind === "edge" ? tabDrag.target.side : null;

  return (
    <div
      ref={layoutRef}
      className={open ? "layout sidebar-open" : "layout"}
      data-sidebar={layout.sidebarMode}
      data-chat-pane={layout.chatPaneMode}
      data-toc={layout.tocMode}
      data-split={showSplit ? "true" : "false"}
      data-compact={layout.compact ? "true" : "false"}
    >
      <Router location={chromeAddress} navigator={chromeNavigator}>
        <button type="button" className="sidebar-toggle" aria-label="Pages" onClick={() => setOpen((o) => !o)}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
            <path d="M4 7h16M4 12h16M4 17h16" />
          </svg>
        </button>
        <div className="sidebar-scrim" onClick={() => setOpen(false)} />
        <nav
          className="sidebar"
          onClick={(e) => {
            if (e.target instanceof HTMLElement && e.target.closest("a")) setOpen(false);
          }}
        >
          <div className="brand">
            {/* Spec: APP-3 */}
            <Link to="/" className="brand-link">
              <Logo size={28} />
              <span className="brand-name">Commonplace</span>
            </Link>
            {/* Spec: APP-20 */}
            {/* Beside the screen it can be put away; put away, opened over the screen, it can come back. */}
            {layout.sidebarMode === "pinned" || (away && !layout.compact) ? (
              <button
                type="button"
                className="sidebar-away"
                aria-label={away ? "Keep the sidebar beside the screen" : "Put the sidebar away"}
                title={away ? "Keep the sidebar beside the screen" : "Put the sidebar away"}
                onClick={() => {
                  setOpen(false);
                  setSidebarAway(!away);
                }}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
                  <path d="M9.5 4.5v15" />
                  {away ? <path d="M13.5 10l2 2-2 2" /> : <path d="M16 10l-2 2 2 2" />}
                </svg>
              </button>
            ) : null}
          </div>
          <button type="button" className="quick-open-button" onClick={() => setQuick(true)}>
            <SearchIcon />
            <span>Go to a page</span>
            <kbd>{QUICK_OPEN_KEYS}</kbd>
          </button>
          <div className="nav-main">
            {/* Spec: HOME-1 */}
            <NavLink to="/" end>
              <HomeIcon />
              Home
            </NavLink>
            <NavLink to="/library">
              <LibraryIcon />
              Library
            </NavLink>
            {/* Spec: AUD-1 */}
            <NavLink to="/audio">
              <HeadphonesIcon />
              Audio
            </NavLink>
          </div>
          <PageTree />
          <div className="sidebar-footer">
            <NavLink to="/settings">
              <SettingsIcon />
              Settings
            </NavLink>
            <LastSync />
            <UpdateNotice />
            <ThemeSwitch />
          </div>
        </nav>
      </Router>
      <div className="main-column">
        <div
          ref={workspacePanesRef}
          className={resizingSplit ? "workspace-panes resizing" : "workspace-panes"}
        >
          <div
            className={showSplit && workspace.focusedPane === "left" ? "workspace-pane focused" : "workspace-pane"}
            data-pane-id="left"
            data-toc={leftTocMode}
            style={
              showSplit
                ? { flex: `0 0 calc(${(workspace.splitRatio * 100).toFixed(2)}% - 2.5px)` }
                : undefined
            }
            onMouseDownCapture={() => setFocusedPane("left")}
            onFocusCapture={() => setFocusedPane("left")}
          >
            <PaneContext.Provider value={leftContext}>
              <TabBar
                pane="left"
                isSplit={showSplit}
                canSplit={layout.canSplitTabs}
                focused={!showSplit || workspace.focusedPane === "left"}
                draggingTabId={tabDrag?.tabId ?? null}
                dropIndicatorLeftPx={leftIndicator}
                onTabPointerDown={onTabPointerDown}
                suppressClickRef={suppressTabClickRef}
              />
              <main className="main">
                <RouterProvider router={router} />
              </main>
            </PaneContext.Provider>
          </div>
          {showSplit && rightActiveTab !== null ? (
            <>
              <div
                className={resizingSplit ? "pane-divider dragging" : "pane-divider"}
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label="Resize split panes"
                aria-valuemin={Math.round(MIN_SPLIT_RATIO * 100)}
                aria-valuemax={Math.round(MAX_SPLIT_RATIO * 100)}
                aria-valuenow={Math.round(workspace.splitRatio * 100)}
                title="Drag to resize panes (double-click to reset)"
                onPointerDown={onDividerPointerDown}
                onDoubleClick={() => setSplitRatio(0.5, true)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft") {
                    e.preventDefault();
                    setSplitRatio(workspace.splitRatio - 0.05, true);
                  } else if (e.key === "ArrowRight") {
                    e.preventDefault();
                    setSplitRatio(workspace.splitRatio + 0.05, true);
                  }
                }}
              />
              <div
                className={workspace.focusedPane === "right" ? "workspace-pane focused" : "workspace-pane"}
                data-pane-id="right"
                data-toc={rightTocMode}
                onMouseDownCapture={() => setFocusedPane("right")}
                onFocusCapture={() => setFocusedPane("right")}
              >
                <PaneContext.Provider value={rightContext}>
                  <TabBar
                    pane="right"
                    isSplit
                    canSplit={layout.canSplitTabs}
                    focused={workspace.focusedPane === "right"}
                    draggingTabId={tabDrag?.tabId ?? null}
                    dropIndicatorLeftPx={rightIndicator}
                    onTabPointerDown={onTabPointerDown}
                    suppressClickRef={suppressTabClickRef}
                  />
                  <div className="main" role="region" aria-label="Right split pane">
                    <RightPaneRouter
                      activeTabId={rightActiveTab.id}
                      activeAddress={rightActiveTab.address}
                    />
                  </div>
                </PaneContext.Provider>
              </div>
            </>
          ) : null}
          {edgeDropSide !== null ? (
            <div className={`split-drop-preview ${edgeDropSide}`} aria-hidden />
          ) : null}
        </div>
      </div>
      <Router location={chromeAddress} navigator={chromeNavigator}>
        <MiniPlayer />
        {showChatPane ? <ChatSidePane pane={chatPane} layout={layout} /> : null}
        <QuickOpen open={quick} onClose={() => setQuick(false)} />
      </Router>
    </div>
  );
}
