// ---------------------------------------------------------------------------
// A drawing block's sheet (DRAW-1 to DRAW-6), without I/O: the sheet's size,
// how strokes are written down and drawn, what the eraser touches, undo and
// redo, and which pointer may draw. `drawing.ts` reads and writes the strokes;
// `DrawingSheet.tsx` draws them.
// ---------------------------------------------------------------------------

import { getStroke } from "perfect-freehand";

// Spec: DRAW-1
/** `drawing.sheet-ratio` in the spec: the sheet's height over its width (A4, upright). */
export const SHEET_RATIO = 1.4142;
/** The sheet's width in its own units: strokes are kept in thousandths of it. */
export const SHEET_WIDTH = 1000;
export const SHEET_HEIGHT = SHEET_WIDTH * SHEET_RATIO;

// Spec: DRAW-3
/** `drawing.width-fine`, `-medium` and `-broad` in the spec, in thousandths of the sheet's width. */
export const PEN_WIDTHS = { fine: 3, medium: 6, broad: 12 } as const;
export type PenWidth = keyof typeof PEN_WIDTHS;
/** The pens, finest first. */
export const PENS: readonly PenWidth[] = ["fine", "medium", "broad"];

/** How far round the eraser's point it takes strokes, in the sheet's units. */
export const ERASER_RADIUS = 12;

/** A point of a stroke: where on the sheet, and how hard the pen pressed (0 to 1). */
export interface Point {
  x: number;
  y: number;
  p: number;
}

export interface Stroke {
  id: string;
  points: Point[];
  width: number;
}

const round = (v: number, places: number) => {
  const k = 10 ** places;
  return Math.round(v * k) / k;
};

// Spec: DRAW-2
/** A stroke's points as kept: one flat list, x and y to a tenth of a unit, pressure to a hundredth. */
export function flatPoints(points: readonly Point[]): number[] {
  return points.flatMap((pt) => [round(pt.x, 1), round(pt.y, 1), round(pt.p, 2)]);
}

// Spec: DRAW-2
/** The points of a kept flat list (a trailing part that isn't a whole point is left out). */
export function pointsOf(flat: readonly number[]): Point[] {
  const out: Point[] = [];
  for (let i = 0; i + 2 < flat.length; i += 3) {
    const [x, y, p] = [flat[i], flat[i + 1], flat[i + 2]];
    if (x === undefined || y === undefined || p === undefined) break;
    out.push({ x, y, p });
  }
  return out;
}

/** A pointer's pressure as a pen's: a mouse or a device that says none (0 or 0.5 while pressed) counts as an even press. */
export function pressureOf(pointerType: string, pressure: number): number {
  if (pointerType !== "pen" || !(pressure > 0)) return 0.5;
  return Math.min(Math.max(pressure, 0.05), 1);
}

/** A stroke's breadth at an even press, over its pen's width; and how much a light press thins it. */
const SIZE_FACTOR = 1.6;
const THINNING = 0.6;

// Spec: DRAW-3
/**
 * How broad a stroke is where pressed with `pressure`, in the sheet's units:
 * the same breadth `strokePath` gives it, so the ink drawn while the pen
 * moves matches the stroke it becomes.
 */
export function breadthAt(width: number, pressure: number): number {
  return 2 * width * SIZE_FACTOR * (0.5 - THINNING * (0.5 - pressure));
}

// Spec: DRAW-3
/**
 * A stroke's outline as an SVG path: broader where it was pressed harder,
 * `width` at an even press. A single point is a dot.
 */
export function strokePath(points: readonly Point[], width: number): string {
  if (points.length === 0) return "";
  const outline = getStroke(
    points.map((pt) => [pt.x, pt.y, pt.p]),
    { size: width * SIZE_FACTOR, thinning: THINNING, smoothing: 0.5, streamline: 0.4, simulatePressure: false, last: true },
  );
  if (outline.length === 0) return "";
  const [first, ...rest] = outline;
  if (!first) return "";
  const r = (v: number | undefined) => round(v ?? 0, 1);
  // Quadratic curves through the outline's midpoints: smooth, and small.
  let d = `M${r(first[0])} ${r(first[1])}`;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const b = rest[i + 1] ?? first;
    if (!a) continue;
    d += ` Q${r(a[0])} ${r(a[1])} ${r((a[0] + (b[0] ?? 0)) / 2)} ${r((a[1] + (b[1] ?? 0)) / 2)}`;
  }
  return `${d} Z`;
}

/** How far `pt` is from the segment `a`–`b`. */
function toSegment(pt: { x: number; y: number }, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = dx * dx + dy * dy;
  const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / len));
  return Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy));
}

// Spec: DRAW-4
/** Whether the eraser at `at` touches the stroke: within `radius` of its line, its own breadth included. */
export function touches(stroke: Stroke, at: { x: number; y: number }, radius = ERASER_RADIUS): boolean {
  const reach = radius + stroke.width;
  const [first] = stroke.points;
  if (!first) return false;
  if (stroke.points.length === 1) return Math.hypot(at.x - first.x, at.y - first.y) <= reach;
  for (let i = 1; i < stroke.points.length; i++) {
    const a = stroke.points[i - 1];
    const b = stroke.points[i];
    if (a && b && toSegment(at, a, b) <= reach) return true;
  }
  return false;
}

// Spec: DRAW-4
/** The strokes the eraser moving from `from` to `to` touches (checked along the way, so a quick move misses none). */
export function erasedAlong(strokes: readonly Stroke[], from: { x: number; y: number }, to: { x: number; y: number }, radius = ERASER_RADIUS): string[] {
  const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / radius));
  const out: string[] = [];
  for (const s of strokes) {
    for (let i = 0; i <= steps; i++) {
      const at = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
      if (touches(s, at, radius)) {
        out.push(s.id);
        break;
      }
    }
  }
  return out;
}

// Spec: DRAW-5
/** One step of what was done since the drawing was opened: a stroke drawn, or strokes erased. */
export type Step = { kind: "drew"; id: string } | { kind: "erased"; ids: string[] };

export interface History {
  done: Step[];
  undone: Step[];
}

export const NO_HISTORY: History = { done: [], undone: [] };

/** What undoing or redoing a step does to the strokes: which to erase, which to bring back. */
export interface Effect {
  erase: string[];
  restore: string[];
}

// Spec: DRAW-5
/** A new step: it can be undone, and what was undone before can't be redone any more. */
export function did(h: History, step: Step): History {
  return { done: [...h.done, step], undone: [] };
}

// Spec: DRAW-5
/** Undoes the last step: a stroke drawn is erased, strokes erased come back. */
export function undo(h: History): { history: History; effect: Effect } | null {
  const step = h.done[h.done.length - 1];
  if (!step) return null;
  const effect: Effect = step.kind === "drew" ? { erase: [step.id], restore: [] } : { erase: [], restore: step.ids };
  return { history: { done: h.done.slice(0, -1), undone: [...h.undone, step] }, effect };
}

// Spec: DRAW-5
/** Does the last undone step again. */
export function redo(h: History): { history: History; effect: Effect } | null {
  const step = h.undone[h.undone.length - 1];
  if (!step) return null;
  const effect: Effect = step.kind === "drew" ? { erase: [], restore: [step.id] } : { erase: step.ids, restore: [] };
  return { history: { done: [...h.done, step], undone: h.undone.slice(0, -1) }, effect };
}

// Spec: DRAW-6
/**
 * Whether a pointer may draw: in a page, a stylus or a mouse (a finger
 * scrolls past); in full screen, a finger too, until a stylus has drawn
 * there, after which only the stylus.
 */
export function mayDraw(pointerType: string, where: "page" | "full", stylusSeen: boolean): boolean {
  if (pointerType === "pen" || pointerType === "mouse") return true;
  if (pointerType === "touch") return where === "full" && !stylusSeen;
  return false;
}

// Spec: DRAW-4
/** Whether a pointer event comes from a stylus's eraser end (its eraser button, as Pointer Events report it). */
export function isEraserEnd(pointerType: string, button: number, buttons: number): boolean {
  return pointerType === "pen" && (button === 5 || (buttons & 32) !== 0);
}

/** An affine map, as SVG's and DOM's matrices give it: x' = a·x + c·y + e, y' = b·x + d·y + f. */
export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

/** Where `(x, y)` goes under `m`. */
export function mapPoint(m: Affine, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
}

// Spec: DRAW-2
/**
 * What a drawing shows: its strokes as the database has them, with those
 * drawn here whose writing hasn't landed yet (a read that started before
 * can't take them away).
 */
export function withPending(stored: readonly Stroke[], pending: readonly Stroke[]): Stroke[] {
  const have = new Set(stored.map((s) => s.id));
  return [...stored, ...pending.filter((s) => !have.has(s.id))];
}
