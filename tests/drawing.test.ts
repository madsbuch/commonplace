import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  argbOf,
  breadthAt,
  did,
  erasedAlong,
  flatPoints,
  isEraserEnd,
  layerPoints,
  layerRect,
  layerWidth,
  lineLength,
  lineOnSheet,
  mapPoint,
  mayDraw,
  NO_HISTORY,
  PEN_WIDTHS,
  pointsOf,
  pressureOf,
  redo,
  SHEET_RATIO,
  TAP_MOST,
  strokePath,
  touches,
  undo,
  withPending,
  type Stroke,
} from "../src/lib/drawingModel";
import { parseJson, parseStrokePoints } from "../src/lib/schemas";

const spec = z
  .object({ values: z.array(z.object({ id: z.string(), value: z.unknown() })) })
  .parse(parseJson(readFileSync(join(import.meta.dir, "../.spec/book/blocks/drawing.json"), "utf8")));
const value = (id: string) => spec.values.find((v) => v.id === id)?.value;

// Spec: DRAW-1, DRAW-3
describe("a drawing's named values", () => {
  test("the sheet and the pens follow the spec", () => {
    expect(SHEET_RATIO).toBe(Number(value("drawing.sheet-ratio")));
    expect(PEN_WIDTHS.fine).toBe(Number(value("drawing.width-fine")));
    expect(PEN_WIDTHS.medium).toBe(Number(value("drawing.width-medium")));
    expect(PEN_WIDTHS.broad).toBe(Number(value("drawing.width-broad")));
  });
});

// Spec: DRAW-2
describe("a stroke as kept", () => {
  test("points round-trip through the flat list, rounded", () => {
    const flat = flatPoints([
      { x: 10.04, y: 20.06, p: 0.5049 },
      { x: 11, y: 22, p: 1 },
    ]);
    expect(flat).toEqual([10, 20.1, 0.5, 11, 22, 1]);
    expect(pointsOf(flat)).toEqual([
      { x: 10, y: 20.1, p: 0.5 },
      { x: 11, y: 22, p: 1 },
    ]);
  });
  test("a trailing part that isn't a whole point is left out", () => {
    expect(pointsOf([1, 2, 0.5, 3, 4])).toEqual([{ x: 1, y: 2, p: 0.5 }]);
  });
  test("points that don't parse are none", () => {
    expect(parseStrokePoints("[1,2,0.5]")).toEqual([1, 2, 0.5]);
    expect(parseStrokePoints("not json")).toEqual([]);
    expect(parseStrokePoints('["a"]')).toEqual([]);
  });
});

// Spec: DRAW-3
describe("drawing a stroke", () => {
  test("only a pen's pressure counts", () => {
    expect(pressureOf("mouse", 0.5)).toBe(0.5);
    expect(pressureOf("touch", 1)).toBe(0.5);
    expect(pressureOf("pen", 0)).toBe(0.5);
    expect(pressureOf("pen", 0.9)).toBe(0.9);
    expect(pressureOf("pen", 0.01)).toBe(0.05);
  });
  test("a stroke is a closed path; harder is broader", () => {
    const line = (p: number) => [0, 1, 2, 3, 4, 5].map((i) => ({ x: 100 + i * 20, y: 100, p }));
    const soft = strokePath(line(0.2), 6);
    const hard = strokePath(line(1), 6);
    expect(soft.startsWith("M")).toBe(true);
    expect(soft.endsWith("Z")).toBe(true);
    const spread = (d: string) => {
      const ys = [...d.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0])).filter((_, i) => i % 2 === 1);
      return Math.max(...ys) - Math.min(...ys);
    };
    expect(spread(hard)).toBeGreaterThan(spread(soft));
    expect(strokePath([], 6)).toBe("");
  });
});

// Spec: DRAW-4
describe("the eraser", () => {
  const s = (id: string, pts: [number, number][]): Stroke => ({ id, width: 6, points: pts.map(([x, y]) => ({ x, y, p: 0.5 })) });
  const a = s("a", [
    [0, 0],
    [100, 0],
  ]);
  const b = s("b", [
    [0, 200],
    [100, 200],
  ]);
  test("touches a stroke near its line, its breadth included", () => {
    expect(touches(a, { x: 50, y: 15 })).toBe(true);
    expect(touches(a, { x: 50, y: 30 })).toBe(false);
    expect(touches(s("dot", [[10, 10]]), { x: 20, y: 10 })).toBe(true);
  });
  test("a quick move takes every stroke it crossed", () => {
    expect(erasedAlong([a, b], { x: 50, y: -100 }, { x: 50, y: 300 })).toEqual(["a", "b"]);
    expect(erasedAlong([a, b], { x: 200, y: -100 }, { x: 200, y: 300 })).toEqual([]);
  });
  test("a stylus's eraser end erases", () => {
    expect(isEraserEnd("pen", 5, 32)).toBe(true);
    expect(isEraserEnd("pen", -1, 32)).toBe(true);
    expect(isEraserEnd("pen", 0, 1)).toBe(false);
    expect(isEraserEnd("mouse", 5, 32)).toBe(false);
  });
});

// Spec: DRAW-5
describe("undo and redo", () => {
  test("undoing a stroke erases it, redoing brings it back", () => {
    const h = did(NO_HISTORY, { kind: "drew", id: "s1" });
    const u = undo(h);
    expect(u?.effect).toEqual({ erase: ["s1"], restore: [] });
    const r = u ? redo(u.history) : null;
    expect(r?.effect).toEqual({ erase: [], restore: ["s1"] });
    expect(r?.history.done).toHaveLength(1);
  });
  test("undoing an erasing brings the strokes back", () => {
    const h = did(NO_HISTORY, { kind: "erased", ids: ["a", "b"] });
    expect(undo(h)?.effect).toEqual({ erase: [], restore: ["a", "b"] });
  });
  test("a new step drops what was undone", () => {
    const u = undo(did(NO_HISTORY, { kind: "drew", id: "s1" }));
    const h = u ? did(u.history, { kind: "drew", id: "s2" }) : NO_HISTORY;
    expect(h.undone).toEqual([]);
    expect(redo(h)).toBeNull();
    expect(undo(NO_HISTORY)).toBeNull();
  });
});

// Spec: DRAW-6
describe("who draws", () => {
  test("in a page a stylus or mouse draws, a finger scrolls", () => {
    expect(mayDraw("pen", "page", false)).toBe(true);
    expect(mayDraw("mouse", "page", false)).toBe(true);
    expect(mayDraw("touch", "page", false)).toBe(false);
  });
  test("full screen a finger draws until a stylus has", () => {
    expect(mayDraw("touch", "full", false)).toBe(true);
    expect(mayDraw("touch", "full", true)).toBe(false);
    expect(mayDraw("pen", "full", true)).toBe(true);
  });
});

// Spec: DRAW-3
describe("the ink while the pen moves", () => {
  test("is as broad as the stroke it becomes", () => {
    const d = strokePath(
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => ({ x: 100 + i * 20, y: 100, p: 0.5 })),
      10,
    );
    const ys = [...d.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0])).filter((_, i) => i % 2 === 1);
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(breadthAt(10, 0.5), 0);
    expect(breadthAt(10, 1)).toBeGreaterThan(breadthAt(10, 0.5));
    expect(breadthAt(10, 0.5)).toBeGreaterThan(breadthAt(10, 0.1));
  });
  test("points map through a matrix", () => {
    expect(mapPoint({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 20 }, 3, 4)).toEqual({ x: 16, y: 28 });
  });
});

// Spec: DRAW-2
describe("strokes not written yet", () => {
  test("show beside the stored ones, once each", () => {
    const s = (id: string): Stroke => ({ id, width: 6, points: [] });
    expect(withPending([s("a")], [s("a"), s("b")]).map((x) => x.id)).toEqual(["a", "b"]);
    expect(withPending([], []).map((x) => x.id)).toEqual([]);
  });
});

// Spec: DRAW-9
describe("a Boox's pen layer", () => {
  test("draws only where the paper shows, in the web view's pixels", () => {
    expect(layerRect({ left: 10.2, top: 50, right: 400.7, bottom: 700 }, { width: 412, height: 600 }, 2)).toEqual({ left: 21, top: 100, right: 801, bottom: 1200 });
    expect(layerRect({ left: 0, top: 700, right: 400, bottom: 900 }, { width: 412, height: 600 }, 2)).toBeNull();
  });

  test("its line is as broad as the sheet's at an even press", () => {
    // The medium pen on a sheet 500 CSS pixels wide at a ratio of 2: 1.6 × 6 thousandths of 1000 pixels.
    expect(layerWidth("medium", 500, 2)).toBeCloseTo(breadthAt(PEN_WIDTHS.medium, 0.5));
    expect(layerWidth("broad", 500, 2)).toBeCloseTo(2 * layerWidth("medium", 500, 2));
  });

  test("its points become the screen's, in CSS pixels, with their pressure", () => {
    const limit = { left: 0, top: 100, right: 800, bottom: 1200 };
    expect(layerPoints([100, 200, 0.5, 300, 400, 1.4, Number.NaN, 1, 1], 2, { x: 0, y: 48 }, limit)).toEqual([
      { x: 50, y: 100, p: 0.5 },
      { x: 150, y: 200, p: 1 },
    ]);
  });

  test("points in the screen's pixels are moved by where the web view sits", () => {
    const limit = { left: 0, top: 0, right: 800, bottom: 100 };
    // The web view starts 48 pixels down: points at 110 to 140 lie outside the limit as they are, inside once moved.
    expect(layerPoints([10, 110, 0.5, 20, 140, 0.5], 2, { x: 0, y: 48 }, limit)).toEqual([
      { x: 5, y: 31, p: 0.5 },
      { x: 10, y: 46, p: 0.5 },
    ]);
  });

  test("it draws in the text's colour, as Android's ARGB", () => {
    expect(argbOf("rgb(0, 0, 0)")).toBe(0xff000000);
    expect(argbOf("rgb(255, 255, 255)")).toBe(0xffffffff);
    expect(argbOf("rgba(16, 32, 48, 0.5)")).toBe(0x80102030);
    expect(argbOf("currentColor")).toBe(0xff000000);
  });
});

// Spec: DRAW-10
describe("a line below a page's end", () => {
  test("a tap is no line", () => {
    expect(lineLength([{ x: 10, y: 10 }])).toBe(0);
    expect(lineLength([{ x: 10, y: 10 }, { x: 13, y: 14 }])).toBe(5);
    expect(lineLength([{ x: 10, y: 10 }, { x: 13, y: 14 }])).toBeLessThan(TAP_MOST);
    expect(lineLength([{ x: 0, y: 0 }, { x: 30, y: 40 }, { x: 30, y: 50 }])).toBe(60);
  });

  test("it lies on the sheet where it lay in the space it was drawn in", () => {
    const line = lineOnSheet([{ x: 150, y: 400, p: 0.5 }, { x: 350, y: 450, p: 0.8 }], { left: 50, top: 300, width: 400 });
    expect(line).toEqual([
      { x: 250, y: 250, p: 0.5 },
      { x: 750, y: 375, p: 0.8 },
    ]);
    expect(lineOnSheet([{ x: 1, y: 1, p: 1 }], { left: 0, top: 0, width: 0 })).toEqual([]);
  });
});
