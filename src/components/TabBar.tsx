import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { getRecording } from "../lib/audio";
import { getChat } from "../lib/chats";
import { viewOfPath } from "../lib/currentView";
import { getItem } from "../lib/library";
import { useTablesVersion } from "../lib/live";
import { institutionView, personView } from "../lib/lookup";
import { usePageIndex } from "../lib/pageIndex";
import {
  closePaneTab,
  moveWorkspaceTab,
  splitTabRight,
  switchToPaneTab,
  usePaneTabState,
  useWorkspaceTabs,
} from "../lib/tabs";
import { resolveTabTitles, screenKeyOf, type PaneId, type Tab } from "../lib/tabsModel";
import { ChatIcon, HeadphonesIcon, HomeIcon, LibraryIcon, SettingsIcon, SubpageIcon } from "./Icons";

const TAB_ENTITY_TABLES = ["library_items", "people", "institutions", "recordings", "chats"];
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const SPLIT_SHORTCUT_LABEL = isMac ? "⌘⇧\\" : "Ctrl+Shift+\\";

function SplitRightIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M12 4.5v15" />
    </svg>
  );
}

function TabKindIcon(props: { address: string }) {
  const { kind } = viewOfPath(screenKeyOf(props.address));
  switch (kind) {
    case "home":
      return <HomeIcon />;
    case "library":
    case "library-item":
    case "person":
    case "institution":
      return <LibraryIcon />;
    case "audio":
    case "recording":
      return <HeadphonesIcon />;
    case "chat":
      return <ChatIcon />;
    case "settings":
    case "ai-settings":
    case "lean-settings":
    case "voice-settings":
    case "search-settings":
    case "sync":
    case "costs":
    case "updates":
    case "diagnostics":
    case "memory":
      return <SettingsIcon />;
    case "page":
    case "page-history":
    case "other":
      return <SubpageIcon />;
  }
}

async function fetchEntityTitle(kind: string, id: string): Promise<string | null> {
  if (!id) return null;
  if (kind === "library-item") {
    const item = await getItem(id);
    return item ? item.title || "Untitled" : null;
  }
  if (kind === "person") {
    const v = await personView(id);
    return v ? v.person.name : null;
  }
  if (kind === "institution") {
    const v = await institutionView(id);
    return v ? v.institution.name : null;
  }
  if (kind === "recording") {
    const rec = await getRecording(id);
    return rec ? rec.title || "Recording" : null;
  }
  if (kind === "chat") {
    const chat = await getChat(id);
    return chat ? chat.summary.title || "Chat" : null;
  }
  return null;
}

export interface TabBarProps {
  pane?: PaneId;
  isSplit?: boolean;
  canSplit?: boolean;
  focused?: boolean;
  draggingTabId?: string | null;
  dropIndicatorLeftPx?: number | null;
  onTabPointerDown?: (pane: PaneId, tabId: string, e: ReactPointerEvent<HTMLDivElement>) => void;
  suppressClickRef?: { readonly current: boolean };
}

// Spec: APP-21, APP-23
/**
 * Top tab bar for a pane: shown whenever two or more tabs are open, or on both
 * panes while split screen is open; hides automatically when unsplit with one
 * tab so reading stays clean.
 */
export function TabBar(props: TabBarProps) {
  const pane: PaneId = props.pane ?? "left";
  const isSplit = props.isSplit ?? false;
  const canSplit = props.canSplit ?? false;
  const focused = props.focused ?? true;
  const { tabs, activeId } = usePaneTabState(pane);
  const workspace = useWorkspaceTabs();
  const pageIndex = usePageIndex();
  const entityVersion = useTablesVersion(TAB_ENTITY_TABLES);
  const [entityTitles, setEntityTitles] = useState<ReadonlyMap<string, string>>(() => new Map());
  const activeElRef = useRef<HTMLDivElement | null>(null);

  const allWorkspaceTabs = useMemo(
    () => (workspace.right ? [...workspace.left.tabs, ...workspace.right.tabs] : workspace.left.tabs),
    [workspace.left.tabs, workspace.right],
  );

  const entityTargets = useMemo(() => {
    const out: { key: string; kind: string; id: string }[] = [];
    for (const tab of allWorkspaceTabs) {
      const v = viewOfPath(screenKeyOf(tab.address));
      if (
        v.id &&
        (v.kind === "library-item" ||
          v.kind === "person" ||
          v.kind === "institution" ||
          v.kind === "recording" ||
          v.kind === "chat")
      ) {
        out.push({ key: `${v.kind}:${v.id}`, kind: v.kind, id: v.id });
      }
    }
    return out;
  }, [allWorkspaceTabs]);

  useEffect(() => {
    if (entityTargets.length === 0) return;
    let live = true;
    void Promise.all(
      entityTargets.map(async (t) => ({
        key: t.key,
        title: await fetchEntityTitle(t.kind, t.id).catch(() => null),
      })),
    ).then((entries) => {
      if (!live) return;
      setEntityTitles((prev) => {
        const next = new Map(prev);
        let changed = false;
        for (const e of entries) {
          if (e.title !== null && next.get(e.key) !== e.title) {
            next.set(e.key, e.title);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
    return () => {
      live = false;
    };
  }, [entityTargets, entityVersion]);

  useEffect(() => {
    activeElRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId]);

  const titles = useMemo(() => {
    const allTitles = resolveTabTitles(allWorkspaceTabs, {
      pageTitle: (id) => pageIndex.titles.get(id),
      parentPageTitle: (id) => {
        const parentId = pageIndex.parents.get(id);
        return parentId ? pageIndex.titles.get(parentId) : undefined;
      },
      entityTitle: (kind, id) => entityTitles.get(`${kind}:${id}`),
    });
    if (!workspace.right) return allTitles;
    const leftLen = workspace.left.tabs.length;
    return pane === "left" ? allTitles.slice(0, leftLen) : allTitles.slice(leftLen);
  }, [allWorkspaceTabs, entityTitles, pageIndex.parents, pageIndex.titles, pane, workspace.left.tabs.length, workspace.right]);

  if (!isSplit && tabs.length < 2) return null;

  const showSplitAction = (!isSplit && canSplit) || (isSplit && tabs.length >= 2);
  const splitActionLabel = !isSplit
    ? `Split tab right (${SPLIT_SHORTCUT_LABEL})`
    : pane === "left"
      ? "Move active tab to right pane"
      : "Move active tab to left pane";

  return (
    <div
      className={focused ? "tab-bar focused" : "tab-bar"}
      data-tab-bar={pane}
    >
      <div
        className="tab-bar-scroll"
        role="tablist"
        aria-label={isSplit ? (pane === "left" ? "Left pane tabs" : "Right pane tabs") : "Open tabs"}
      >
        {tabs.map((tab: Tab, i: number) => {
          const active = tab.id === activeId;
          const dragging = props.draggingTabId === tab.id;
          const title = titles[i] ?? "Commonplace";
          const cls = [
            "app-tab",
            active ? "active" : "",
            dragging ? "dragging" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <div
              key={tab.id}
              ref={active ? activeElRef : undefined}
              data-tab-id={tab.id}
              role="tab"
              tabIndex={0}
              aria-selected={active}
              title={title}
              className={cls}
              onPointerDown={(e) => {
                props.onTabPointerDown?.(pane, tab.id, e);
              }}
              onMouseDown={(e) => {
                if (e.button === 1) e.preventDefault();
              }}
              onClick={() => {
                if (props.suppressClickRef?.current) return;
                switchToPaneTab(pane, tab.id);
              }}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  closePaneTab(pane, tab.id);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  switchToPaneTab(pane, tab.id);
                }
              }}
            >
              <span className="app-tab-icon" aria-hidden>
                <TabKindIcon address={tab.address} />
              </span>
              <span className="app-tab-title">{title}</span>
              <button
                type="button"
                className="app-tab-close"
                aria-label={`Close ${title}`}
                title="Close tab"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  closePaneTab(pane, tab.id);
                }}
              >
                ×
              </button>
            </div>
          );
        })}
        {props.dropIndicatorLeftPx !== null && props.dropIndicatorLeftPx !== undefined ? (
          <div
            className="tab-drop-indicator"
            style={{ left: `${props.dropIndicatorLeftPx}px` }}
            aria-hidden
          />
        ) : null}
      </div>
      {showSplitAction ? (
        <div className="tab-bar-actions">
          <button
            type="button"
            className="tab-bar-split"
            aria-label={splitActionLabel}
            title={splitActionLabel}
            onClick={() => {
              if (!isSplit) splitTabRight();
              else moveWorkspaceTab(pane, activeId, pane === "left" ? "right" : "left");
            }}
          >
            <SplitRightIcon />
          </button>
        </div>
      ) : null}
    </div>
  );
}
