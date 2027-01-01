// ---------------------------------------------------------------------------
// An item's HTML version, read as text that fits the screen (LIB-25): made
// safe again as it's shown, its sections handed up as contents, the section
// at the top of the view kept in the address (LIB-26) and told to the
// assistant (ATL-10). Links within the paper move within it; links out open
// in the system browser. On a phone, reading down puts what's around it away
// (LIB-19), as the PDF viewer does. In the e-ink theme it's read a screenful
// at a time (LIB-42, LIB-43).
// ---------------------------------------------------------------------------

import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { useReplaceFragment } from "../lib/address";
import { setHtmlInView } from "../lib/currentView";
import { isCompactViewport } from "../lib/layout";
import { EINK_PAGE_OVERLAP, usePaging } from "../lib/paging";
import { linesHeight, textTurn } from "../lib/pagingModel";
import { readablePaper, sectionsOf } from "../lib/paperHtml";
import type { TocEntry } from "../lib/schemas";
import { useEink } from "../lib/theme";

const isPhone = () => isCompactViewport();

function anchors(toc: readonly TocEntry[], out: string[] = []): string[] {
  for (const e of toc) {
    if (e.anchor) out.push(e.anchor);
    anchors(e.children, out);
  }
  return out;
}

// Spec: LIB-19, LIB-25, LIB-26, LIB-42, LIB-43, ATL-10, AUD-4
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
  const goTo = (anchor: string) => (anchor === "" ? scroller.current?.scrollTo({ top: 0 }) : find(anchor)?.scrollIntoView({ block: "start" }));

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
    if (jump) goTo(jump.anchor);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump]);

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
    <div className={eink ? "html-pages paged" : "html-pages"} ref={scroller} onScroll={onScroll} onClickCapture={onTap}>
      {beforeArticle ? <div className="html-reader-head">{beforeArticle}</div> : null}
      <article
        className={onPickPiece ? "html-reader html-reader-interactive" : "html-reader"}
        ref={content}
        dangerouslySetInnerHTML={{ __html: safe }}
        onClick={(e) => {
          const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
          if (a) {
            const href = a.getAttribute("href") ?? "";
            e.preventDefault();
            if (href.startsWith("#")) goTo(decodeURIComponent(href.slice(1)));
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
    </div>
  );
}
