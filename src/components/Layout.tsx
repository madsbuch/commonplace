import { useEffect, useState } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { setPath } from "../lib/currentView";
import { useAppLayout, useOpenChatPane } from "../lib/chatPane";
import { setNavigate } from "../lib/navigation";
import { setSidebarAway, useSidebarAway } from "../lib/sidebar";
import { takeShares } from "../lib/share";
import { startUpdateChecks } from "../lib/updater";
import { ChatSidePane } from "./ChatSidePane";
import { HeadphonesIcon, HomeIcon, LibraryIcon, SearchIcon, SettingsIcon } from "./Icons";
import { LastSync } from "./LastSync";
import { MiniPlayer } from "./MiniPlayer";
import { Logo } from "./Logo";
import { PageTree } from "./PageTree";
import { QUICK_OPEN_KEYS, QuickOpen } from "./QuickOpen";
import { ThemeSwitch } from "./ThemeSwitch";
import { UpdateNotice } from "./UpdateNotice";

/** The sidebar (the book's pages, the other screens, the theme) and the screen beside it. */
export function Layout() {
  const [open, setOpen] = useState(false);
  const [quick, setQuick] = useState(false);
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
  // Spec: LIB-30
  // After navigate is set: what was shared opens the Library.
  useEffect(() => takeShares(), []);
  // Spec: APP-14
  useEffect(() => startUpdateChecks(), []);
  // Spec: APP-10
  useEffect(() => setPath(location.pathname, `${location.pathname}${location.search}${location.hash}`), [location.pathname, location.search, location.hash]);
  // Spec: APP-7
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setQuick((q) => !q);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div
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
      <main className="main">
        <Outlet />
      </main>
      <MiniPlayer />
      {showChatPane ? <ChatSidePane pane={chatPane} layout={layout} /> : null}
      <QuickOpen open={quick} onClose={() => setQuick(false)} />
    </div>
  );
}
