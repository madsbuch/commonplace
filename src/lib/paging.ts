// ---------------------------------------------------------------------------
// Reading a screenful at a time in the e-ink theme (LIB-42, LIB-43): a tap on
// the left or right third of a reader turns back or forward, as do the page
// and arrow keys and the wheel on a computer. The reader says where a turn
// goes (`pagingModel.ts`); its scroller doesn't scroll by itself meanwhile
// (`.paged` in App.css).
// ---------------------------------------------------------------------------

import { useEffect, useRef, type MouseEvent, type RefObject } from "react";
import { tapTurn, type Turn } from "./pagingModel";

// Spec: LIB-42
/** `eink.page-overlap` in the spec: lines of one screenful of text kept at the top of the next. */
export const EINK_PAGE_OVERLAP = 2;

/** A wheel's travel that turns a page, and how soon after one turn another may follow. */
const WHEEL_TURN = 40;
const WHEEL_SETTLE_MS = 350;

const FORWARD_KEYS = new Set(["PageDown", "ArrowDown", "ArrowRight", " "]);
const BACK_KEYS = new Set(["PageUp", "ArrowUp", "ArrowLeft"]);

/** Whether a click landed on something with its own use: a link, a control, something editable. */
function ownUse(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("a[href], button, input, textarea, select, label, [contenteditable='true'], mark.passage-mark, .passage-popover") !== null;
}

function typing(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

// Spec: LIB-42, LIB-43
/**
 * Turns `scroller` a screenful at a time while `on`: hand the returned
 * handler to the scroller's `onClickCapture`. A tap in the middle third, on
 * a link or a control, or that ends a selection, is left to the reader.
 */
export function usePaging(scroller: RefObject<HTMLElement | null>, on: boolean, turn: (t: Turn) => void): (e: MouseEvent) => void {
  const turnRef = useRef(turn);
  turnRef.current = turn;

  useEffect(() => {
    const s = scroller.current;
    if (!on || !s) return;
    let travel = 0;
    let last = 0;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return; // A zoom (LIB-18).
      e.preventDefault();
      travel += Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      const now = Date.now();
      if (Math.abs(travel) < WHEEL_TURN || now - last < WHEEL_SETTLE_MS) return;
      turnRef.current(travel > 0 ? "forward" : "back");
      travel = 0;
      last = now;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || typing(e.target)) return;
      const t: Turn | null = e.key === " " && e.shiftKey ? "back" : FORWARD_KEYS.has(e.key) ? "forward" : BACK_KEYS.has(e.key) ? "back" : null;
      if (!t) return;
      e.preventDefault();
      turnRef.current(t);
    };
    s.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKey);
    return () => {
      s.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
    };
  }, [scroller, on]);

  return (e: MouseEvent) => {
    const s = scroller.current;
    if (!on || !s || e.button !== 0 || ownUse(e.target)) return;
    if ((window.getSelection()?.toString() ?? "").trim() !== "") return;
    const r = s.getBoundingClientRect();
    const t = tapTurn(e.clientX - r.left, r.width);
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    turnRef.current(t);
  };
}
