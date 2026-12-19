// ---------------------------------------------------------------------------
// Reading a screenful at a time in the e-ink theme (LIB-42, LIB-43): where a
// tap turns, and where a turn goes. Pure; `paging.ts` wires it to the readers.
// ---------------------------------------------------------------------------

export type Turn = "back" | "forward";

/** Where a scroller stands: how far down, how tall its view, and how far it can go. */
export interface ScrollAt {
  top: number;
  view: number;
  max: number;
}

// Spec: LIB-43
/** What a tap `x` pixels into a view `width` wide does: the left third turns back, the right third forward, the middle nothing. */
export function tapTurn(x: number, width: number): Turn | null {
  if (!(width > 0)) return null;
  if (x < width / 3) return "back";
  if (x > (width * 2) / 3) return "forward";
  return null;
}

const clamp = (v: number, max: number) => Math.round(Math.min(Math.max(v, 0), Math.max(max, 0)));

// Spec: LIB-42
/** Where a text turns to: a screenful on, keeping `overlap` pixels (its last lines) of the one before in view. */
export function textTurn(at: ScrollAt, overlap: number, turn: Turn): number {
  const step = Math.max(at.view - Math.max(overlap, 0), at.view / 2);
  return clamp(turn === "forward" ? at.top + step : at.top - step, at.max);
}

// Spec: LIB-42
/**
 * Where a PDF turns to: the next page's top (`pageTops`, in scroll positions,
 * in order), or a screenful on where a page is taller than the view (zoomed
 * in); back, the page before's top, or a screenful back within a tall page.
 */
export function pdfTurn(at: ScrollAt, pageTops: readonly number[], turn: Turn): number {
  if (turn === "forward") {
    const next = pageTops.find((t) => t > at.top + 2);
    return clamp(Math.min(at.top + at.view, next ?? Infinity), at.max);
  }
  const before = pageTops.filter((t) => t < at.top - 2);
  const prev = before.length > 0 ? before[before.length - 1] : undefined;
  return clamp(Math.max(at.top - at.view, prev ?? 0), at.max);
}

// Spec: LIB-42, LIB-44
/** Which page (0-based) a scroll position `top` is in, from the pages' tops (in scroll positions, in order). */
export function pageAt(pageTops: readonly number[], top: number): number {
  let at = 0;
  pageTops.forEach((t, i) => {
    if (t <= top + 2) at = i;
  });
  return at;
}

/** How many CSS pixels `lines` lines of text take, from an element's computed font size and line height. */
export function linesHeight(lines: number, style: { fontSize: string; lineHeight: string }): number {
  const size = parseFloat(style.fontSize) || 16;
  const line = parseFloat(style.lineHeight);
  const per = style.lineHeight.endsWith("px") && line > 0 ? line : line > 0 && line < 5 ? line * size : size * 1.5;
  return lines * per;
}
