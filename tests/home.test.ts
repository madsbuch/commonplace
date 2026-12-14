import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  contributionGrid,
  dayKey,
  editedLabel,
  finished,
  GRID_LEVELS,
  GRID_WEEKS,
  HOME_LISTENING,
  levelOf,
  listeningProgress,
  pagesWithin,
  positionAtEnd,
  positionMovedTo,
  timeLeft,
  totals,
  weekStart,
  type PinRow,
} from "../src/lib/homeModel";
import { parseJson, parseRecording } from "../src/lib/schemas";

const spec = z
  .object({ values: z.array(z.object({ id: z.string(), value: z.unknown() })) })
  .parse(parseJson(readFileSync(join(import.meta.dir, "../.spec/home.json"), "utf8")));
const value = (id: string) => spec.values.find((v) => v.id === id)?.value;

describe("the start page's named values", () => {
  test("follow the spec", () => {
    expect(HOME_LISTENING).toBe(Number(value("home.listening")));
    expect(GRID_WEEKS).toBe(Number(value("home.grid-weeks")));
    expect(GRID_LEVELS).toBe(Number(value("home.grid-levels")));
  });
});

// Spec: HOME-6, HOME-7
describe("totals", () => {
  const today = new Date(2026, 11, 16, 15); // a Wednesday
  test("add up every day, say when it began, and count this week from Monday", () => {
    const t = totals(
      [
        { day: "2025-03-03", count: 4 },
        { day: "2026-12-13", count: 7 }, // Sunday: last week
        { day: "2026-12-14", count: 2 },
        { day: "2026-12-16", count: 5 },
      ],
      today,
    );
    expect(t).toEqual({ total: 18, since: "2025-03-03", thisWeek: 7 });
  });
  test("a book without any says so", () => {
    expect(totals([], today)).toEqual({ total: 0, since: null, thisWeek: 0 });
  });
});

// Spec: HOME-8
describe("the grid", () => {
  const today = new Date(2026, 11, 16, 15);
  test("weeks start on Monday", () => {
    expect(dayKey(weekStart(today))).toBe("2026-12-14");
    expect(dayKey(weekStart(new Date(2026, 11, 20, 9)))).toBe("2026-12-14");
    expect(dayKey(weekStart(new Date(2026, 11, 21, 9)))).toBe("2026-12-21");
  });

  test("is a year of weeks, the last one this week, today marked and the days after it empty", () => {
    const g = contributionGrid([{ day: "2026-12-15", count: 3 }], today);
    expect(g.weeks).toHaveLength(GRID_WEEKS);
    for (const w of g.weeks) expect(w).toHaveLength(7);
    const last = g.weeks[GRID_WEEKS - 1] ?? [];
    expect(last.map((d) => d.day)).toEqual(["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"]);
    expect(last[1]?.count).toBe(3);
    expect(last[2]?.today).toBe(true);
    expect(last.slice(3).every((d) => d.future && d.count === 0)).toBe(true);
    expect(g.weeks[0]?.[0]?.day).toBe("2025-12-15");
  });

  test("days run without a gap or a repeat across a change of clock", () => {
    const g = contributionGrid([], new Date(2026, 9, 28, 12));
    const all = g.weeks.flat().map((d) => d.day);
    expect(new Set(all).size).toBe(all.length);
  });

  test("shades days in steps against the busiest one", () => {
    expect(levelOf(0, 10)).toBe(0);
    expect(levelOf(1, 10)).toBe(1);
    expect(levelOf(5, 10)).toBe(2);
    expect(levelOf(10, 10)).toBe(GRID_LEVELS);
    const g = contributionGrid(
      [
        { day: "2026-12-14", count: 1 },
        { day: "2026-12-15", count: 20 },
      ],
      today,
    );
    const last = g.weeks[GRID_WEEKS - 1] ?? [];
    expect(last.map((d) => d.level).slice(0, 2)).toEqual([1, GRID_LEVELS]);
  });

  test("names each month once, over its first week", () => {
    const g = contributionGrid([], today);
    const names = g.months.map((m) => m.month);
    expect(names).toHaveLength(12);
    expect(new Set(names).size).toBe(12);
    const dec = g.months.find((m) => m.month === 11 && m.week > 0);
    expect(g.weeks[dec?.week ?? -1]?.[0]?.day.slice(5, 7)).toBe("12");
  });
});

// Spec: HOME-3
describe("listening", () => {
  const row = {
    id: "recording_1",
    kind: "verbatim",
    title: "Attention",
    items: '["lib_1"]',
    section: null,
    minutes: null,
    voice: "v",
    speech_model: "m",
    status: "listening",
    progress: 0,
    error: null,
    script: JSON.stringify({
      chapters: [
        { title: "Front", key: "front", chunks: [{ source: "x", passages: ["a".repeat(100), "b".repeat(100)] }] },
        { title: "Model architecture", key: "html:S3", chunks: [{ source: "y", passages: ["c".repeat(100), "d".repeat(100)] }] },
      ],
    }),
    chapters: null,
    duration_seconds: null,
    device: "dev",
    created_at: "2026-12-01T10:00:00.000Z",
    updated_at: "2026-12-01T10:00:00.000Z",
    last_listened_at: "2026-12-14T10:00:00.000Z",
    listening_position: 4,
    listening_piece: "recording_1.1.0.0",
  };
  const made = new Map([
    ["recording_1.0.0.0", 10],
    ["recording_1.0.0.1", 10],
    ["recording_1.1.0.0", 10],
    ["recording_1.1.0.1", 10],
  ]);

  test("places where it was left in its timeline, with the chapter reached", () => {
    const p = listeningProgress(parseRecording(row), made);
    expect(p).toEqual({ position: 24, duration: 40, chapter: "Model architecture", chapterNumber: 2 });
    expect(p && finished(p)).toBe(true);
  });

  test("one not started isn't offered", () => {
    expect(listeningProgress(parseRecording({ ...row, listening_position: null, listening_piece: null }), made)).toBeNull();
  });

  test("a recording kept as one file is placed by its seconds", () => {
    const one = parseRecording({ ...row, script: null, duration_seconds: 3600, chapters: '[{"title":"One","start":0},{"title":"Two","start":1800}]', listening_position: 2000, listening_piece: null });
    const p = listeningProgress(one, new Map());
    expect(p).toEqual({ position: 2000, duration: 3600, chapter: "Two", chapterNumber: 2 });
    expect(p && finished(p)).toBe(false);
    expect(p && timeLeft(p)).toBe("27 min left");
  });

  test("says what's left in words", () => {
    const at = (position: number, duration: number) => timeLeft({ position, duration, chapter: null, chapterNumber: null });
    expect(at(0, 20)).toBe("Under a minute left");
    expect(at(0, 3900)).toBe("1 h 5 min left");
    expect(at(0, 7200)).toBe("2 h left");
  });
});

// Spec: HOME-4
describe("pins", () => {
  const pins: PinRow[] = [
    { id: "pin_a", pageId: "blk_a", position: "a0" },
    { id: "pin_b", pageId: "blk_b", position: "a1" },
    { id: "pin_c", pageId: "blk_c", position: "a2" },
  ];
  const order = (moved: string, position: string | null) =>
    pins
      .map((p) => (p.id === moved && position ? { ...p, position } : p))
      .sort((x, y) => (x.position < y.position ? -1 : 1))
      .map((p) => p.id);

  test("a new pin goes last", () => {
    expect(positionAtEnd(pins) > "a2").toBe(true);
    expect(typeof positionAtEnd([])).toBe("string");
  });

  test("a dragged pin lands between its new neighbours", () => {
    expect(order("pin_c", positionMovedTo(pins, "pin_c", 0))).toEqual(["pin_c", "pin_a", "pin_b"]);
    expect(order("pin_a", positionMovedTo(pins, "pin_a", 1))).toEqual(["pin_b", "pin_a", "pin_c"]);
    expect(order("pin_a", positionMovedTo(pins, "pin_a", 2))).toEqual(["pin_b", "pin_c", "pin_a"]);
    expect(positionMovedTo(pins, "pin_none", 0)).toBeNull();
  });

  test("pins pinned at once elsewhere with the same position still move", () => {
    const tied: PinRow[] = [
      { id: "pin_a", pageId: "blk_a", position: "a0" },
      { id: "pin_b", pageId: "blk_b", position: "a1" },
      { id: "pin_c", pageId: "blk_c", position: "a1" },
    ];
    expect(() => positionMovedTo(tied, "pin_a", 1)).not.toThrow();
  });
});

describe("pages", () => {
  test("count the pages within one, at every depth", () => {
    const leaf = (id: string) => ({ id, title: id, parentPageId: null, children: [] });
    expect(pagesWithin({ id: "p", title: "p", parentPageId: null, children: [leaf("a"), { ...leaf("b"), children: [leaf("c")] }] })).toBe(3);
  });

  test("say when they last changed", () => {
    const now = new Date(2026, 11, 16, 15);
    expect(editedLabel(null, now)).toBeNull();
    expect(editedLabel(new Date(2026, 11, 16, 14, 59, 30).toISOString(), now)).toBe("edited just now");
    expect(editedLabel(new Date(2026, 11, 16, 14, 30).toISOString(), now)).toBe("edited 30 min ago");
    expect(editedLabel(new Date(2026, 11, 16, 9).toISOString(), now)).toBe("edited 6 h ago");
    expect(editedLabel(new Date(2026, 11, 15, 23).toISOString(), now)).toBe("edited yesterday");
    expect(editedLabel(new Date(2026, 11, 12, 9).toISOString(), now)).toBe("edited 4 days ago");
    expect(editedLabel(new Date(2026, 2, 12, 9).toISOString(), now)).toBe("edited 12 Mar");
    expect(editedLabel(new Date(2025, 2, 12, 9).toISOString(), now)).toBe("edited 12 Mar 2025");
  });
});
