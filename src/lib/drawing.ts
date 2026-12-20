// ---------------------------------------------------------------------------
// A drawing block's strokes in the database (DRAW-2, DRAW-4, DRAW-5): read,
// added, erased and brought back, through the store. Writes go one after
// another, in the order they were made (an undo right after a stroke erases
// it after it's written, not before), and a stroke is shown from the moment
// it's drawn until the database has it. The decisions are in
// `drawingModel.ts`.
// ---------------------------------------------------------------------------

import { nowIso, store } from "./db";
import { note } from "./diagnostics";
import { flatPoints, pointsOf, strokePath, withPending, type Point, type Stroke } from "./drawingModel";
import { newId } from "./ids";
import { parseStrokePoints, StrokeRowsSchema } from "./schemas";

/** The tables a drawing is drawn from: the screens showing one refresh when they change (here or by sync). */
export const DRAWING_TABLES = ["drawing_strokes"] as const;

/** Strokes drawn here and not written yet, by block. */
const pending = new Map<string, Map<string, Stroke>>();

/** The writes, one after another. */
let writes: Promise<void> = Promise.resolve();

function inTurn(what: string, write: () => Promise<void>): Promise<void> {
  writes = writes.then(write).catch((e: unknown) => {
    note("error", "drawing", `Couldn't ${what}`, e instanceof Error ? e.message : String(e));
  });
  return writes;
}

// Spec: DRAW-2
/** A drawing's strokes, in the order they were drawn. `blockId` is the block's row id (`blk_…`). */
export async function loadStrokes(blockId: string): Promise<Stroke[]> {
  const rows = StrokeRowsSchema.parse(await store({ op: "strokes", blockId }));
  const stored = rows.map((r) => ({ id: r.id, width: r.width, points: pointsOf(parseStrokePoints(r.points)) }));
  return withPending(stored, [...(pending.get(blockId)?.values() ?? [])]);
}

/** A new stroke's id, made here, so it's the same row wherever it syncs to. */
export function newStrokeId(): string {
  return newId("drawing_strokes");
}

// Spec: DRAW-2
/** Writes a stroke just drawn; until it's written, `loadStrokes` gives it anyway. */
export function addStroke(blockId: string, stroke: Stroke): Promise<void> {
  const mine = pending.get(blockId) ?? new Map<string, Stroke>();
  pending.set(blockId, mine);
  mine.set(stroke.id, stroke);
  return inTurn("keep a stroke", async () => {
    await store({ op: "add_stroke", stroke: { id: stroke.id, blockId, points: JSON.stringify(flatPoints(stroke.points)), width: stroke.width, createdAt: nowIso() } });
    mine.delete(stroke.id);
  });
}

// Spec: DRAW-4, DRAW-5
export function eraseStrokes(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return writes;
  return inTurn("erase strokes", () => store({ op: "erase_strokes", ids: [...ids], at: nowIso() }).then(() => undefined));
}

// Spec: DRAW-5
export function restoreStrokes(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return writes;
  return inTurn("bring strokes back", () => store({ op: "unerase_strokes", ids: [...ids] }).then(() => undefined));
}

/** Strokes' outlines, worked out once each: a stroke never changes once drawn. */
const outlines = new Map<string, string>();

/** A stroke's outline as an SVG path, from the cache when it's been drawn before. */
export function outlineOf(stroke: Stroke): string {
  const known = outlines.get(stroke.id);
  if (known !== undefined) return known;
  const d = strokePath(stroke.points, stroke.width);
  if (outlines.size > 20000) outlines.clear();
  outlines.set(stroke.id, d);
  return d;
}

/** Lines drawn below a page's last block, in the sheet's units, for the drawings made of them. */
const handedOver = new Map<string, Point[]>();

// Spec: DRAW-10
/** Hands a line drawn below a page's end to the drawing block just made for it, to keep once its sheet shows. */
export function handOverLine(blockId: string, line: Point[]): void {
  handedOver.set(blockId, line);
}

/** The line handed to this drawing, once. */
export function takeHandedLine(blockId: string): Point[] | null {
  const line = handedOver.get(blockId) ?? null;
  handedOver.delete(blockId);
  return line;
}
