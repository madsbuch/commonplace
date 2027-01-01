import { useEffect, useMemo, useRef, useState } from "react";
import { getRecording } from "../lib/audio";
import { getChat } from "../lib/chats";
import { viewOfPath } from "../lib/currentView";
import { getItem } from "../lib/library";
import { useTablesVersion } from "../lib/live";
import { institutionView, personView } from "../lib/lookup";
import { usePageIndex } from "../lib/pageIndex";
import { closeTabById, switchToTab, useTabState } from "../lib/tabs";
import { resolveTabTitles, screenKeyOf, type Tab } from "../lib/tabsModel";
import { ChatIcon, HeadphonesIcon, HomeIcon, LibraryIcon, SettingsIcon, SubpageIcon } from "./Icons";

const TAB_ENTITY_TABLES = ["library_items", "people", "institutions", "recordings", "chats"];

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

// Spec: APP-21
/**
 * Top tab bar shown whenever two or more tabs are open; hides automatically
 * when back down to a single tab so reading stays clean.
 */
export function TabBar() {
  const { tabs, activeId } = useTabState();
  const pageIndex = usePageIndex();
  const entityVersion = useTablesVersion(TAB_ENTITY_TABLES);
  const [entityTitles, setEntityTitles] = useState<ReadonlyMap<string, string>>(() => new Map());
  const activeElRef = useRef<HTMLDivElement | null>(null);

  const entityTargets = useMemo(() => {
    const out: { key: string; kind: string; id: string }[] = [];
    for (const tab of tabs) {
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
  }, [tabs]);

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

  const titles = useMemo(
    () =>
      resolveTabTitles(tabs, {
        pageTitle: (id) => pageIndex.titles.get(id),
        parentPageTitle: (id) => {
          const parentId = pageIndex.parents.get(id);
          return parentId ? pageIndex.titles.get(parentId) : undefined;
        },
        entityTitle: (kind, id) => entityTitles.get(`${kind}:${id}`),
      }),
    [entityTitles, pageIndex.parents, pageIndex.titles, tabs],
  );

  if (tabs.length < 2) return null;

  return (
    <div className="tab-bar" role="tablist" aria-label="Open tabs">
      {tabs.map((tab: Tab, i: number) => {
        const active = tab.id === activeId;
        const title = titles[i] ?? "Commonplace";
        return (
          <div
            key={tab.id}
            ref={active ? activeElRef : undefined}
            role="tab"
            tabIndex={0}
            aria-selected={active}
            title={title}
            className={active ? "app-tab active" : "app-tab"}
            onMouseDown={(e) => {
              if (e.button === 1) e.preventDefault();
            }}
            onClick={() => switchToTab(tab.id)}
            onAuxClick={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                closeTabById(tab.id);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                switchToTab(tab.id);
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
              onClick={(e) => {
                e.stopPropagation();
                closeTabById(tab.id);
              }}
            >
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
