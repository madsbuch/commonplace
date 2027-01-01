import { useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { setPath } from "../lib/currentView";
import { useAppLayout, useOpenChatPane } from "../lib/chatPane";
import { setNavigate } from "../lib/navigation";
import { setSidebarAway, useSidebarAway } from "../lib/sidebar";
import { takeShares } from "../lib/share";
import {
  closeTabById,
  hydrateSavedTabs,
  jumpToTabNumber,
  openInNewTab,
  openNewHomeTab,
  stepActiveTab,
  syncActiveTabAddress,
} from "../lib/tabs";
import { isInternalHref, isNewTabEvent } from "../lib/tabsModel";
import { startUpdateChecks } from "../lib/updater";
import { ChatSidePane } from "./ChatSidePane";
import { HeadphonesIcon, HomeIcon, LibraryIcon, SearchIcon, SettingsIcon } from "./Icons";
import { LastSync } from "./LastSync";
import { MiniPlayer } from "./MiniPlayer";
import { Logo } from "./Logo";
import { PageTree } from "./PageTree";
import { QUICK_OPEN_KEYS, QuickOpen } from "./QuickOpen";
import { TabBar } from "./TabBar";
import { ThemeSwitch } from "./ThemeSwitch";
import { UpdateNotice } from "./UpdateNotice";

/** The sidebar (the book's pages, the other screens, the theme) and the screen beside it. */
export function Layout() {
  const [open, setOpen] = useState(false);
  const [quick, setQuick] = useState(false);
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const chatPane = useOpenChatPane();
  const onChatScreen = location.pathname.startsWith("/chats/");
  const layout = useAppLayout(onChatScreen);
  const showChatPane = chatPane !== null && !onChatScreen;
  const away = useSidebarAway();
  useEffect(() => {
    if (layout.sidebarMode === "pinned") setOpen(false);
  }, [layout.sidebarMode]);
  useEffect(() => setNavigate((to) => void navigate(to)), [navigate]);
  // Spec: APP-21, HOME-1
  useEffect(() => {
    void hydrateSavedTabs((to) => void navigate(to, { replace: true }));
  }, [navigate]);
  // Spec: LIB-30
  // After navigate is set: what was shared opens the Library.
  useEffect(() => takeShares(), []);
  // Spec: APP-14
  useEffect(() => startUpdateChecks(), []);
  // Spec: APP-10, APP-21
  useEffect(() => {
    const full = `${location.pathname}${location.search}${location.hash}`;
    setPath(location.pathname, full);
    syncActiveTabAddress(full);
  }, [location.pathname, location.search, location.hash]);
  // Spec: APP-7, APP-22
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Tab") {
        if (stepActiveTab(e.shiftKey ? -1 : 1)) e.preventDefault();
        return;
      }
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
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
  }, []);

  // Spec: APP-21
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
      openInNewTab(href, { activate: false });
    };
    const onAuxClick = (e: MouseEvent) => {
      if (e.button !== 1) return;
      const href = internalAnchor(e.target);
      if (href === null) return;
      e.preventDefault();
      e.stopPropagation();
      openInNewTab(href, { activate: false });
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

  return (
    <div
      ref={layoutRef}
      className={open ? "layout sidebar-open" : "layout"}
      data-sidebar={layout.sidebarMode}
      data-chat-pane={layout.chatPaneMode}
      data-toc={layout.tocMode}
      data-compact={layout.compact ? "true" : "false"}
    >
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
      <div className="main-column">
        <TabBar />
        <main className="main">
          <Outlet />
        </main>
      </div>
      <MiniPlayer />
      {showChatPane ? <ChatSidePane pane={chatPane} layout={layout} /> : null}
      <QuickOpen open={quick} onClose={() => setQuick(false)} />
    </div>
  );
}
