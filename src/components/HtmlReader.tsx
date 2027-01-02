// ---------------------------------------------------------------------------
// An item's HTML version, read as text that fits the screen (LIB-25): made
// safe again as it's shown, its sections handed up as contents, the section
// at the top of the view kept in the address (LIB-26) and told to the
// assistant (ATL-10). Links within the paper move within it, and Back returns
// to where each was followed from (LIB-46); links out open in the system
// browser. A passage can be marked to revisit, with a note (LIB-47). On a
// phone, reading down puts what's around it away (LIB-19), as the PDF viewer
// does. In the e-ink theme it's read a screenful at a time (LIB-42, LIB-43).
// ---------------------------------------------------------------------------

import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useReplaceFragment } from "../lib/address";
import { holdBack } from "../lib/backSteps";
import { setHtmlInView } from "../lib/currentView";
import { messageOf, note } from "../lib/diagnostics";
import { prefixOf } from "../lib/ids";
import { isCompactViewport } from "../lib/layout";
import { EINK_PAGE_OVERLAP, usePaging } from "../lib/paging";
import { linesHeight, textTurn } from "../lib/pagingModel";
import { readablePaper, sectionsOf } from "../lib/paperHtml";
import { drawMarks, MARK_CLASS, markPassage, passageOfRange, useMarks } from "../lib/passageMarks";
import type { TocEntry } from "../lib/schemas";
import { useEink } from "../lib/theme";
import { UndoIcon } from "./Icons";
import { PassageMarkPopover, placeBar, type PopoverPlace } from "./PassageMarkPopover";

const isPhone = () => isCompactViewport();
const isMark = (anchor: string) => prefixOf(anchor) === "mark";
/** How long a selection just let go of is still offered for marking: a tap on the button may come after it. */
const PICK_GRACE_MS = 300;
const PICK_WIDTH = 170;

function anchors(toc: readonly TocEntry[], out: string[] = []): string[] {
  for (const e of toc) {
    if (e.anchor) out.push(e.anchor);
    anchors(e.children, out);
  }
  return out;
}

// Spec: LIB-19, LIB-25, LIB-26, LIB-42, LIB-43, LIB-46, LIB-47, ATL-10, AUD-4
export function HtmlReader(props: {
  itemId: string;
  html: string;
  /** The section to open at (the address's). */
  initialAnchor: string | null;
  /** A section to go to; `seq` makes going to the same one twice a new request. */
  jump: { anchor: string; seq: number } | null;
  onContents: (toc: TocEntry[]) => void;
  onSection: (anchor: string | null) => void;
  /** Currently playing passage suffix (`"C.K.P"`) for synced paragraph highlight. */
  activePiece?: string | null;
  /** When true, smoothly keeps the active spoken paragraph in view. */
  followPiece?: boolean;
  /** Clicking a `[data-piece]` paragraph jumps playback to that passage. */
  onPickPiece?: (pieceSuffix: string) => void;
  /** Optional header content rendered above the article inside the scroll container. */
  beforeArticle?: ReactNode;
}) {
  const { itemId, initialAnchor, jump, onContents, onSection, activePiece, followPiece, onPickPiece, beforeArticle } = props;
  const safe = useMemo(() => readablePaper(props.html), [props.html]);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLElement>(null);
  const order = useRef<string[]>([]);
  const current = useRef<string | null>(null);
  const eink = useEink();
  const replaceFragmentInPane = useReplaceFragment();

  // Spec: LIB-42, LIB-43
  // On e-ink: a screenful at a time, keeping the last lines of the one before.
  const onTap = usePaging(scroller, eink, (turn) => {
    const s = scroller.current;
    const text = content.current;
    if (!s || !text) return;
    const overlap = linesHeight(EINK_PAGE_OVERLAP, getComputedStyle(text));
    s.scrollTop = textTurn({ top: s.scrollTop, view: s.clientHeight, max: s.scrollHeight - s.clientHeight }, overlap, turn);
  });

  const find = (anchor: string): Element | null => content.current?.querySelector(`[id="${CSS.escape(anchor)}"]`) ?? null;
  // An empty anchor is the beginning.
  const goTo = (anchor: string) =>
    anchor === "" ? scroller.current?.scrollTo({ top: 0 }) : find(anchor)?.scrollIntoView({ block: isMark(anchor) ? "center" : "start" });

  // The contents, and the place to open at, once the text is laid out.
  useLayoutEffect(() => {
    const root = content.current;
    if (!root) return;
    const toc = sectionsOf(root);
    order.current = anchors(toc);
    onContents(toc);
    if (initialAnchor) goTo(initialAnchor);
    // Opening counts once: later moves come by `jump`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safe]);

  useEffect(() => {
    if (!jump) return;
    if (isMark(jump.anchor) && !find(jump.anchor)) awaiting.current = jump.anchor;
    else goTo(jump.anchor);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump]);

  // Spec: LIB-47
  // The passages marked to revisit, drawn over the text; a mark the address
  // names is gone to once it's drawn.
  const marks = useMarks(itemId);
  const awaiting = useRef<string | null>(initialAnchor && isMark(initialAnchor) ? initialAnchor : null);
  useLayoutEffect(() => {
    const root = content.current;
    if (!root || !marks) return;
    drawMarks(root, marks);
    const want = awaiting.current;
    awaiting.current = null;
    if (want && find(want)) goTo(want);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safe, marks]);

  /** Where `rect` (on the screen) is in the scroller's content. */
  const placeOf = (rect: DOMRect): PopoverPlace | null => {
    const s = scroller.current;
    if (!s) return null;
    const box = s.getBoundingClientRect();
    return { left: rect.left - box.left, top: rect.top - box.top + s.scrollTop, bottom: rect.bottom - box.top + s.scrollTop, width: rect.width };
  };

  // What's selected in the text, offered for marking.
  const [picked, setPicked] = useState<{ range: Range; place: PopoverPlace } | null>(null);
  const [opened, setOpened] = useState<{ id: string; place: PopoverPlace } | null>(null);
  useEffect(() => {
    let frame = 0;
    let letGo: ReturnType<typeof setTimeout> | undefined;
    const onChange = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const root = content.current;
        const sel = window.getSelection();
        const range = sel && sel.rangeCount > 0 && !sel.isCollapsed ? sel.getRangeAt(0) : null;
        clearTimeout(letGo);
        if (!root || !range || !root.contains(range.commonAncestorContainer) || range.toString().trim() === "") {
          letGo = setTimeout(() => setPicked(null), PICK_GRACE_MS);
          return;
        }
        const place = placeOf(range.getBoundingClientRect());
        if (place) setPicked({ range: range.cloneRange(), place });
      });
    };
    document.addEventListener("selectionchange", onChange);
    return () => {
      document.removeEventListener("selectionchange", onChange);
      cancelAnimationFrame(frame);
      clearTimeout(letGo);
    };
  }, []);
  /** Marks what's selected; whether there was something to mark. */
  const markPicked = (): boolean => {
    const root = content.current;
    if (!root || !picked) return false;
    const passage = passageOfRange(root, picked.range);
    window.getSelection()?.removeAllRanges();
    setPicked(null);
    if (!passage) return true;
    const place = picked.place;
    void markPassage(itemId, passage).then(
      (id) => setOpened({ id, place }),
      (e: unknown) => note("error", "library", "Couldn't mark the passage", messageOf(e)),
    );
    return true;
  };
  const markKey = useRef(markPicked);
  markKey.current = markPicked;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Only with text selected here: elsewhere the keys are the editor's (BLK-11).
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "m" && markKey.current()) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Spec: LIB-46
  // Where each link in the text was followed from, the latest last: Back
  // (the button over the text, or the phone's) returns there.
  const [returns, setReturns] = useState<number[]>([]);
  const follow = (anchor: string) => {
    const s = scroller.current;
    if (!s || (anchor !== "" && !find(anchor))) return;
    const from = s.scrollTop;
    setReturns((r) => [...r, from]);
    goTo(anchor);
  };
  const goBack = () => {
    const top = returns[returns.length - 1];
    if (top === undefined) return;
    setReturns(returns.slice(0, -1));
    scroller.current?.scrollTo({ top });
  };
  const back = useRef(goBack);
  back.current = goBack;
  const holding = returns.length > 0;
  useEffect(() => (holding ? holdBack(() => back.current()) : undefined), [holding]);

  // Spec: AUD-4, AUD-19
  // Highlight the active spoken paragraph and smoothly scroll it into view in Follow mode.
  useEffect(() => {
    const root = content.current;
    if (!root) return;
    for (const prev of root.querySelectorAll("[data-piece].piece-active")) {
      prev.classList.remove("piece-active");
    }
    if (!activePiece) return;
    const el = root.querySelector(`[data-piece="${CSS.escape(activePiece)}"]`);
    if (el instanceof HTMLElement) {
      el.classList.add("piece-active");
      if (followPiece) {
        // Spec: APP-17
        el.scrollIntoView({ block: "center", behavior: eink ? "auto" : "smooth" });
      }
    }
  }, [activePiece, followPiece, safe, eink]);

  useEffect(() => () => setHtmlInView(null), []);

  // Spec: LIB-19
  // Hides or shows what's around the text, keeping the text where it is on screen.
  const lastTop = useRef(0);
  const settled = useRef(0);
  const showChrome = (show: boolean) => {
    const s = scroller.current;
    const root = document.documentElement;
    if (!s || root.classList.contains("pdf-reading") === !show) return;
    const before = s.getBoundingClientRect().top;
    root.classList.toggle("pdf-reading", !show);
    s.scrollTop += s.getBoundingClientRect().top - before;
    lastTop.current = s.scrollTop;
    settled.current = Date.now();
  };
  useEffect(() => () => document.documentElement.classList.remove("pdf-reading"), []);

  // The section at the top of the view: in the address, the contents and the assistant's view.
  const frame = useRef(0);
  const onScroll = () => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const s = scroller.current;
      if (!s) return;
      const line = s.getBoundingClientRect().top + 12;
      let at: string | null = null;
      for (const a of order.current) {
        const el = find(a);
        if (el && el.getBoundingClientRect().top <= line) at = a;
      }
      if (s.scrollTop < 20) at = null;
      const dy = s.scrollTop - lastTop.current;
      lastTop.current = s.scrollTop;
      // The scroll that hiding causes isn't the reader's.
      if (isPhone() && Date.now() - settled.current > 150) {
        if (dy > 12 && s.scrollTop > 60) showChrome(false);
        else if (dy < -12) showChrome(true);
      }
      if (at === current.current) return;
      current.current = at;
      onSection(at);
      setHtmlInView({ itemId, anchor: at });
      replaceFragmentInPane(at ?? "");
    });
  };
  useEffect(() => setHtmlInView({ itemId, anchor: current.current }), [itemId]);

  return (
    <>
      <div className={eink ? "html-pages paged" : "html-pages"} ref={scroller} onScroll={onScroll} onClickCapture={onTap}>
        {beforeArticle ? <div className="html-reader-head">{beforeArticle}</div> : null}
        <article
          className={onPickPiece ? "html-reader html-reader-interactive" : "html-reader"}
          ref={content}
          dangerouslySetInnerHTML={{ __html: safe }}
          onClick={(e) => {
            const marked = e.target instanceof Element ? e.target.closest(`mark.${MARK_CLASS}`) : null;
            const id = marked?.getAttribute("data-mark");
            if (marked && id && (window.getSelection()?.toString() ?? "").trim() === "") {
              const place = placeOf(marked.getBoundingClientRect());
              if (place) setOpened({ id, place });
              return;
            }
            const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
            if (a) {
              const href = a.getAttribute("href") ?? "";
              e.preventDefault();
              if (href.startsWith("#")) follow(decodeURIComponent(href.slice(1)));
              else if (/^https?:\/\//.test(href)) void openUrl(href);
              return;
            }
            if (!onPickPiece) return;
            if ((window.getSelection()?.toString() ?? "").trim() !== "") return;
            const pieceEl = e.target instanceof Element ? e.target.closest("[data-piece]") : null;
            const piece = pieceEl?.getAttribute("data-piece");
            if (piece) onPickPiece(piece);
          }}
        />
        {picked && !opened ? (
          <button
            type="button"
            className="passage-pick revisit-popover-btn primary"
            style={placeBar(picked.place, PICK_WIDTH, scroller.current?.clientWidth ?? PICK_WIDTH)}
            title={`Mark to revisit (${/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘⇧M" : "Ctrl+Shift+M"})`}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => markPicked()}
          >
            Mark to revisit
          </button>
        ) : null}
        {opened ? (
          <PassageMarkPopover
            key={opened.id}
            markId={opened.id}
            note={marks?.find((m) => m.id === opened.id)?.note ?? null}
            place={opened.place}
            room={scroller.current?.clientWidth ?? 360}
            onClose={() => setOpened(null)}
          />
        ) : null}
      </div>
      {holding ? (
        <button type="button" className="reader-back" onClick={goBack} title="Back to where you were">
          <UndoIcon />
          <span>Back</span>
        </button>
      ) : null}
    </>
  );
}
