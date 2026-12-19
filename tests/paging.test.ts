import { describe, expect, test } from "bun:test";
import { linesHeight, pageAt, pdfTurn, tapTurn, textTurn } from "../src/lib/pagingModel";

describe("paging in the e-ink theme", () => {
  // Spec: LIB-43
  test("the left third turns back, the right third forward, the middle neither", () => {
    expect(tapTurn(10, 900)).toBe("back");
    expect(tapTurn(299, 900)).toBe("back");
    expect(tapTurn(450, 900)).toBeNull();
    expect(tapTurn(601, 900)).toBe("forward");
    expect(tapTurn(890, 900)).toBe("forward");
    expect(tapTurn(10, 0)).toBeNull();
  });

  // Spec: LIB-42
  test("a text turns a screenful, keeping its last lines in view", () => {
    const at = { top: 1000, view: 800, max: 5000 };
    expect(textTurn(at, 56, "forward")).toBe(1744);
    expect(textTurn(at, 56, "back")).toBe(256);
    expect(textTurn({ ...at, top: 100 }, 56, "back")).toBe(0);
    expect(textTurn({ ...at, top: 4800 }, 56, "forward")).toBe(5000);
  });

  // Spec: LIB-42
  test("a PDF fitted to the view turns a page at a time", () => {
    const tops = [0, 812, 1624, 2436];
    const at = { top: 812, view: 812, max: 2436 };
    expect(pdfTurn(at, tops, "forward")).toBe(1624);
    expect(pdfTurn(at, tops, "back")).toBe(0);
    expect(pdfTurn({ ...at, top: 2436 }, tops, "forward")).toBe(2436);
    expect(pdfTurn({ ...at, top: 0 }, tops, "back")).toBe(0);
  });

  // Spec: LIB-42
  test("a page taller than the view, zoomed in, turns a screenful within it, then to the next page", () => {
    const tops = [0, 2000, 4000];
    const at = { top: 0, view: 800, max: 5200 };
    expect(pdfTurn(at, tops, "forward")).toBe(800);
    expect(pdfTurn({ ...at, top: 1600 }, tops, "forward")).toBe(2000);
    expect(pdfTurn({ ...at, top: 2900 }, tops, "back")).toBe(2100);
    expect(pdfTurn({ ...at, top: 2400 }, tops, "back")).toBe(2000);
  });

  // Spec: LIB-44
  test("the page a turn put at the top is the one kept there as the view changes size", () => {
    const tops = [0, 812, 1624, 2436];
    expect(pageAt(tops, 0)).toBe(0);
    expect(pageAt(tops, 1624)).toBe(2);
    expect(pageAt(tops, 1623)).toBe(2);
    expect(pageAt(tops, 2000)).toBe(2);
    expect(pageAt(tops, 9999)).toBe(3);
  });

  test("lines are measured from the text's own line height", () => {
    expect(linesHeight(2, { fontSize: "17px", lineHeight: "28.05px" })).toBeCloseTo(56.1);
    expect(linesHeight(2, { fontSize: "16px", lineHeight: "1.5" })).toBe(48);
    expect(linesHeight(2, { fontSize: "16px", lineHeight: "normal" })).toBe(48);
  });
});
