import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { GripIcon, PauseIcon, PlayIcon } from "../components/Icons";
import { InfoButton } from "../components/InfoButton";
import { createPage } from "../lib/book";
import { UNTITLED } from "../lib/bookModel";
import { getSetting } from "../lib/db";
import {
  movePin,
  useContinueListening,
  useContributions,
  usePagesChanged,
  usePins,
  useRevisitEntries,
  type ListeningCard,
} from "../lib/home";
import {
  contributionGrid,
  editedLabel,
  findPage,
  GRID_LEVELS,
  pagesWithin,
  timeLeft,
  totals,
  type GridDay,
  type PinRow,
} from "../lib/homeModel";
import { pagePath } from "../lib/navigation";
import { passageSnippet } from "../lib/passageMarkModel";
import { markPath, useMarksToRevisit, type ListedPassageMark } from "../lib/passageMarks";
import { breadcrumbs, usePageIndex, usePageIndexLoaded } from "../lib/pageIndex";
import { load, toggle, usePlayer } from "../lib/player";
import type { RevisitEntry } from "../lib/revisitModel";
import { SETTING_KEYS } from "../lib/settings";
import { openInNewTab } from "../lib/tabs";
import { isNewTabEvent } from "../lib/tabsModel";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const REVISIT_KEYS = isMac ? "⌘⇧M" : "Ctrl+Shift+M";

/** A `YYYY-MM-DD` local day as a date. */
function dateOf(day: string): Date {
  const [y = 1970, m = 1, d = 1] = day.split("-").map(Number);
  return new Date(y, m - 1, d, 12);
}

// Spec: HOME-1
/** The start page: where the author left off, what they keep at hand, and how the book has grown. */
export default function HomePage() {
  const navigate = useNavigate();
  const index = usePageIndex();
  const loaded = usePageIndexLoaded();
  const pins = usePins();
  const revisitEntries = useRevisitEntries(index.titles);
  const markedPassages = useMarksToRevisit();
  const [lastPage, setLastPage] = useState<string | null>(null);
  useEffect(() => {
    void getSetting(SETTING_KEYS.lastPage).then(setLastPage);
  }, []);
  const lastOpen = lastPage !== null && index.titles.has(lastPage) ? lastPage : null;
  // Spec: HOME-4
  // A pin of a page that's gone (deleted, or not here yet) isn't shown.
  const livePins = (pins ?? []).filter((p) => index.titles.has(p.pageId));
  const changed = usePagesChanged([...livePins.map((p) => p.pageId), ...(lastOpen ? [lastOpen] : [])]);
  const now = new Date();

  return (
    <div className="screen home-screen">
      <div className="home-head">
        <div>
          <h1>Commonplace</h1>
          <p className="home-date">{now.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })}</p>
        </div>
        <button type="button" onClick={() => void createPage(null).then((id) => navigate(pagePath(id)))}>
          New page
        </button>
      </div>

      {loaded && index.tree.length === 0 ? <p>The book is empty. Start with a first page.</p> : null}

      {/* Spec: HOME-2 */}
      {lastOpen ? (
        <section className="home-section">
          <h2>Pick up where you left off</h2>
          <div className="home-row">
            <PageTile id={lastOpen} subtitle={[breadcrumbs(index, lastOpen).slice(0, -1).map((c) => c.title).join(" / "), editedLabel(changed.get(lastOpen) ?? null, now)]} accent />
          </div>
        </section>
      ) : null}

      <ToRevisit entries={revisitEntries} passages={markedPassages} />

      <ContinueListening />

      <section className="home-section">
        <h2 className="home-h2-with-info">
          Pinned
          <InfoButton title="Pinned pages">
            <p>Pin a page from its ⋯ menu to keep it here. Pins sync, so every device shows the same pages in the same order.</p>
            <p>Drag a pinned page by its handle to change the order.</p>
          </InfoButton>
        </h2>
        {pins === null ? null : livePins.length === 0 ? (
          <p className="muted">No pages pinned yet.</p>
        ) : (
          <PinnedPages
            pins={livePins}
            subtitle={(pageId) => {
              const node = findPage(index.tree, pageId);
              const within = node ? pagesWithin(node) : 0;
              return [within > 0 ? `${within} page${within === 1 ? "" : "s"}` : null, editedLabel(changed.get(pageId) ?? null, now)];
            }}
          />
        )}
      </section>

      <Contributions />
    </div>
  );
}

function PageTile(props: { id: string; subtitle: (string | null)[]; accent?: boolean }) {
  const index = usePageIndex();
  const title = index.titles.get(props.id) ?? UNTITLED;
  const line = props.subtitle.filter((s): s is string => !!s).join(" · ");
  return (
    <Link to={pagePath(props.id)} className={props.accent ? "home-tile home-tile-accent" : "home-tile"}>
      <span className="home-tile-mark" aria-hidden>
        {(title.trim()[0] ?? "¶").toUpperCase()}
      </span>
      <span className="home-tile-text">
        <span className="home-tile-title">{title}</span>
        {line ? <span className="home-tile-sub">{line}</span> : null}
      </span>
    </Link>
  );
}

// Spec: HOME-4
/** The pinned pages, dragged into order by their handles (with a finger too: pointer events). */
function PinnedPages(props: { pins: PinRow[]; subtitle: (pageId: string) => (string | null)[] }) {
  const [order, setOrder] = useState<PinRow[] | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const tiles = useRef(new Map<string, HTMLElement>());
  const shown = order ?? props.pins;

  function startDrag(e: ReactPointerEvent<HTMLButtonElement>, id: string): void {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(id);
    setOrder(props.pins);
  }

  function moveDrag(e: ReactPointerEvent<HTMLButtonElement>): void {
    if (!dragging || !order) return;
    // The tile whose middle is nearest the pointer is where it goes.
    let best = -1;
    let bestDist = Infinity;
    order.forEach((p, i) => {
      const r = tiles.current.get(p.id)?.getBoundingClientRect();
      if (!r) return;
      const d = Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    const from = order.findIndex((p) => p.id === dragging);
    const moving = order[from];
    if (best < 0 || from < 0 || best === from || !moving) return;
    const next = order.filter((p) => p.id !== dragging);
    next.splice(best, 0, moving);
    setOrder(next);
  }

  function endDrag(): void {
    if (dragging && order) {
      const to = order.findIndex((p) => p.id === dragging);
      const was = props.pins.findIndex((p) => p.id === dragging);
      if (to >= 0 && to !== was) void movePin(dragging, to).finally(() => setOrder(null));
      else setOrder(null);
    }
    setDragging(null);
  }

  return (
    <div className="home-row">
      {shown.map((p) => (
        <div
          key={p.id}
          className={dragging === p.id ? "home-pin dragging" : "home-pin"}
          ref={(el) => {
            if (el) tiles.current.set(p.id, el);
            else tiles.current.delete(p.id);
          }}
        >
          <PageTile id={p.pageId} subtitle={props.subtitle(p.pageId)} />
          <button
            type="button"
            className="home-pin-grip"
            aria-label="Drag to reorder"
            title="Drag to reorder"
            onPointerDown={(e) => startDrag(e, p.id)}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
          >
            <GripIcon />
          </button>
        </div>
      ))}
    </div>
  );
}

/** The text around a marked phrase or passage, with the mark in it. */
function InContext(props: { before: string; phrase: string; after: string }) {
  const { before, phrase, after } = props;
  if (before === "" && after === "") return null;
  const spaceBefore = before !== "" && !/[(\[{“‘'"-]$/.test(before);
  const spaceAfter = after !== "" && !/^[,.;:!?)\]}]/.test(after);
  return (
    <span className="home-revisit-context">
      {before ? `${before}${spaceBefore ? " " : ""}` : null}
      <mark className="revisit-mark">{phrase}</mark>
      {after ? `${spaceAfter ? " " : ""}${after}` : null}
    </span>
  );
}

// Spec: HOME-9, LIB-47
function PassageCard(props: { mark: ListedPassageMark }) {
  const { mark } = props;
  const s = passageSnippet(mark);
  return (
    <Link to={markPath(mark.itemId, mark.id)} className="home-revisit-card">
      <span className="home-revisit-head">
        <span className="home-revisit-phrase">{s.phrase}</span>
        <span className="home-revisit-page">{mark.itemTitle}</span>
      </span>
      <InContext before={s.before} phrase={s.phrase} after={s.after} />
      {mark.note ? <span className="home-revisit-note">{mark.note}</span> : null}
    </Link>
  );
}

// Spec: HOME-9, BLK-11, LIB-47
function ToRevisit(props: { entries: readonly RevisitEntry[] | null; passages: readonly ListedPassageMark[] | null }) {
  const index = usePageIndex();
  const entries = props.entries ?? [];
  const passages = props.passages ?? [];
  if (entries.length === 0 && passages.length === 0) return null;
  return (
    <section className="home-section">
      <h2 className="home-h2-with-info">
        To revisit
        <span className="home-revisit-count">{entries.length + passages.length}</span>
        <InfoButton title="Marked to revisit">
          <p>
            Wrap a word or phrase in <code>??…??</code> while writing — or press{" "}
            <code>{REVISIT_KEYS}</code> / use the selection toolbar — to mark a concept for later
            without breaking your flow.
          </p>
          <p>
            Click an item here to jump straight to that block, then click the marked phrase to turn
            it into a page, ask the assistant, or clear the mark.
          </p>
          <p>
            In a library item read as text, select a passage and choose Mark to revisit (or press{" "}
            <code>{REVISIT_KEYS}</code>) to keep it here, with a note if you like. Click the marked
            passage in the text to change its note or clear it.
          </p>
        </InfoButton>
      </h2>
      <div className="home-revisit-list">
        {entries.map((entry, i) => {
          const crumbs = breadcrumbs(index, entry.pageId).map((c) => c.title);
          const pageLabel = crumbs.length > 0 ? crumbs.join(" / ") : UNTITLED;
          return (
            <Link
              key={`${entry.blockId}:${i}:${entry.phrase}`}
              to={pagePath(entry.pageId, entry.blockId)}
              className="home-revisit-card"
            >
              <span className="home-revisit-head">
                <span className="home-revisit-phrase">{entry.phrase}</span>
                <span className="home-revisit-page">{pageLabel}</span>
              </span>
              <InContext before={entry.before} phrase={entry.phrase} after={entry.after} />
            </Link>
          );
        })}
        {passages.map((mark) => (
          <PassageCard key={mark.id} mark={mark} />
        ))}
      </div>
    </section>
  );
}

// Spec: HOME-3
function ContinueListening() {
  const cards = useContinueListening();
  if (!cards || cards.length === 0) return null;
  return (
    <section className="home-section">
      <h2>
        Continue listening <Link to="/audio">Audio</Link>
      </h2>
      <div className="home-row">
        {cards.map((c) => (
          <ListeningTile key={c.recording.id} card={c} />
        ))}
      </div>
    </section>
  );
}

function ListeningTile({ card }: { card: ListeningCard }) {
  const player = usePlayer();
  const navigate = useNavigate();
  const rec = card.recording;
  const current = player.recordingId === rec.id;
  // While it plays here, the player knows better where it is.
  const progress = current && player.duration > 0 ? { ...card.progress, position: player.position, duration: player.duration } : card.progress;
  const where = progress.chapter ? (progress.chapterNumber !== null ? `${progress.chapterNumber} · ${progress.chapter}` : progress.chapter) : null;
  const playing = current && player.playing;
  const to = `/audio/${rec.id}`;
  return (
    <div
      className="home-tile home-listen"
      role="link"
      tabIndex={0}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
      onClick={(e) => {
        if (isNewTabEvent(e)) openInNewTab(to, { activate: false });
        else void navigate(to);
      }}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          openInNewTab(to, { activate: false });
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          if (isNewTabEvent(e)) openInNewTab(to, { activate: false });
          else void navigate(to);
        }
      }}
    >
      <button
        type="button"
        className={current && player.waiting ? "home-play waiting" : "home-play"}
        aria-label={playing ? `Pause ${rec.title}` : `Play ${rec.title}`}
        onClick={(e) => {
          e.stopPropagation();
          if (current) toggle();
          else void load(rec, { play: true });
        }}
      >
        {playing ? <PauseIcon /> : <PlayIcon />}
      </button>
      <span className="home-tile-text">
        <span className="home-tile-title">{rec.title}</span>
        <span className="home-tile-sub">{[where, timeLeft(progress)].filter(Boolean).join(" · ")}</span>
        <span className="home-bar" aria-hidden>
          <i style={{ width: `${Math.min(100, (progress.position / Math.max(1, progress.duration)) * 100)}%` }} />
        </span>
      </span>
    </div>
  );
}

// Spec: HOME-6, HOME-7, HOME-8
function Contributions() {
  const days = useContributions();
  const today = new Date();
  const todayKey = today.toDateString();
  // Recomputed when the counts or the day change.
  const grid = useMemo(() => (days ? contributionGrid(days, new Date()) : null), [days, todayKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const sum = days ? totals(days, today) : null;
  const scroller = useRef<HTMLDivElement | null>(null);
  const [tip, setTip] = useState<{ day: GridDay; x: number; y: number } | null>(null);

  // On a phone the grid is wider than the screen: it opens on the latest weeks.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [grid]);

  function show(e: ReactPointerEvent<HTMLElement>, day: GridDay): void {
    const card = e.currentTarget.closest(".home-grid-card");
    if (!card) return;
    const c = card.getBoundingClientRect();
    const r = e.currentTarget.getBoundingClientRect();
    setTip({ day, x: r.left + r.width / 2 - c.left, y: r.top - c.top });
  }

  return (
    <section className="home-section">
      <h2>Contributions</h2>
      <div className="home-count">
        <b>{sum ? sum.total.toLocaleString("en-US") : "–"}</b>
        <span>contribution{sum?.total === 1 ? "" : "s"}</span>
        <InfoButton title="Contributions">
          <p>A contribution is a block you wrote, changed, moved or deleted, counted once for each day you touched it, on any of your devices.</p>
          <p>Typing a paragraph over an afternoon is one contribution that day; coming back to it tomorrow is another.</p>
        </InfoButton>
      </div>
      {sum ? (
        <p className="home-since">
          {sum.since
            ? `Since ${dateOf(sum.since).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })} · ${sum.thisWeek.toLocaleString("en-US")} this week`
            : "None yet"}
        </p>
      ) : null}
      {grid ? (
        <div className="home-grid-card" onPointerLeave={() => setTip(null)}>
          <div className="home-grid-head">
            <span>Last 12 months</span>
            <span className="home-legend" aria-hidden>
              Less
              {Array.from({ length: GRID_LEVELS + 1 }, (_, l) => (
                <i key={l} className="home-day" data-level={l} />
              ))}
              More
            </span>
          </div>
          <div className="home-grid-scroll" ref={scroller}>
            <div className="home-grid" style={{ gridTemplateColumns: `auto repeat(${grid.weeks.length}, var(--day))` }}>
              <span />
              {grid.weeks.map((_, w) => {
                const m = grid.months.find((x) => x.week === w);
                return (
                  <span key={`m${w}`} className="home-month">
                    {m ? MONTHS[m.month] : ""}
                  </span>
                );
              })}
              {[0, 1, 2, 3, 4, 5, 6].map((row) => (
                <RowOfDays key={row} row={row} weeks={grid.weeks} onShow={show} />
              ))}
            </div>
          </div>
          {tip ? (
            <div className="home-tip" style={{ left: tip.x, top: tip.y }}>
              {dateOf(tip.day.day).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" })} ·{" "}
              {tip.day.count === 0 ? "No contributions" : `${tip.day.count} contribution${tip.day.count === 1 ? "" : "s"}`}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

const DAY_NAMES = ["Mon", "", "Wed", "", "Fri", "", ""];

function RowOfDays(props: { row: number; weeks: GridDay[][]; onShow: (e: ReactPointerEvent<HTMLElement>, day: GridDay) => void }) {
  return (
    <>
      <span className="home-weekday">{DAY_NAMES[props.row]}</span>
      {props.weeks.map((week, w) => {
        const day = week[props.row];
        if (!day || day.future) return <span key={w} />;
        return (
          <span
            key={w}
            className={day.today ? "home-day today" : "home-day"}
            data-level={day.level}
            role="img"
            aria-label={`${day.day}: ${day.count}`}
            onPointerEnter={(e) => props.onShow(e, day)}
            onPointerDown={(e) => props.onShow(e, day)}
          />
        );
      })}
    </>
  );
}
