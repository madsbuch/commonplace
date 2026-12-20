// ---------------------------------------------------------------------------
// A drawing block's strokes in the database (DRAW-2, DRAW-4, DRAW-5): read,
// added, erased and brought back, through the store. The decisions are in
// `drawingModel.ts`.
// ---------------------------------------------------------------------------

import { nowIso, store } from "./db";
import { flatPoints, pointsOf, type Stroke } from "./drawingModel";
import { newId } from "./ids";
import { parseStrokePoints, StrokeRowsSchema } from "./schemas";

/** The tables a drawing is drawn from: the screens showing one refresh when they change (here or by sync). */
export const DRAWING_TABLES = ["drawing_strokes"] as const;

// Spec: DRAW-2
/** A drawing's strokes, in the order they were drawn. `blockId` is the block's row id (`blk_…`). */
export async function loadStrokes(blockId: string): Promise<Stroke[]> {
  return StrokeRowsSchema.parse(await store({ op: "strokes", blockId })).map((r) => ({ id: r.id, width: r.width, points: pointsOf(parseStrokePoints(r.points)) }));
}

/** A new stroke's id, made here, so it's the same row wherever it syncs to. */
export function newStrokeId(): string {
  return newId("drawing_strokes");
}

// Spec: DRAW-2
export async function addStroke(blockId: string, stroke: Stroke): Promise<void> {
  await store({ op: "add_stroke", stroke: { id: stroke.id, blockId, points: JSON.stringify(flatPoints(stroke.points)), width: stroke.width, createdAt: nowIso() } });
}

// Spec: DRAW-4, DRAW-5
export async function eraseStrokes(ids: readonly string[]): Promise<void> {
  if (ids.length > 0) await store({ op: "erase_strokes", ids: [...ids], at: nowIso() });
}

// Spec: DRAW-5
export async function restoreStrokes(ids: readonly string[]): Promise<void> {
  if (ids.length > 0) await store({ op: "unerase_strokes", ids: [...ids] });
}
