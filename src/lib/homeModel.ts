// ---------------------------------------------------------------------------
// The start page's decisions, without I/O (HOME-*): the grid of contributions,
// the totals above it, how far a recording has been listened to, and where a
// pin goes when it's added or dragged.
// ---------------------------------------------------------------------------

import { generateKeyBetween } from "fractional-indexing";
import { chunksOf, startOf, timeline } from "./audioModel";
import type { PageNode } from "./bookModel";
import type { Recording } from "./schemas";

// Spec: HOME-3
/** The most recordings offered to carry on with (`home.listening`). */
export const HOME_LISTENING = 3;
// Spec: HOME-8
/** Weeks in the grid (`home.grid-weeks`). */
export const GRID_WEEKS = 53;
/** Shades a day with contributions can take (`home.grid-levels`). */
export const GRID_LEVELS = 4;

/** Contributions on one local day, `YYYY-MM-DD`. */
export interface ContributionDay {
  day: string;
  count: number;
}

/** A local day as `YYYY-MM-DD`. */
export function dayKey(d: Date): string {
  const m = `${d.getMonth() + 1}`.padStart(2, "0");
  const day = `${d.getDate()}`.padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

/** The day `n` days after `d` (before, for a negative `n`), at noon, so a change of clock never skips one. */
function addDays(d: Date, n: number): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12);
}

/** Monday of the week `d` is in: weeks start on Monday. */
export function weekStart(d: Date): Date {
  return addDays(d, -((d.getDay() + 6) % 7));
}

// Spec: HOME-6, HOME-7
export interface Totals {
  total: number;
  /** The first day with a contribution, or null for a book without any. */
  since: string | null;
  thisWeek: number;
}

export function totals(days: readonly ContributionDay[], today: Date): Totals {
  const monday = dayKey(weekStart(today));
  let total = 0;
  let thisWeek = 0;
  let since: string | null = null;
  for (const d of days) {
    if (d.count <= 0) continue;
    total += d.count;
    if (since === null || d.day < since) since = d.day;
    if (d.day >= monday) thisWeek += d.count;
  }
  return { total, since, thisWeek };
}

// Spec: HOME-8
export interface GridDay {
  day: string;
  count: number;
  /** 0 for none, else 1 to `GRID_LEVELS`. */
  level: number;
  today: boolean;
  /** After today: shown as nothing. */
  future: boolean;
}

export interface Grid {
  /** A column a week, Monday first, the oldest week first. */
  weeks: GridDay[][];
  /** Where a month's name goes: the first week that starts in it. */
  months: { week: number; month: number }[];
}

/**
 * The shade of a day: its count against the busiest day shown, in
 * `GRID_LEVELS` equal steps, so the grid reads the same whether the author
 * writes a little or a lot.
 */
export function levelOf(count: number, most: number): number {
  if (count <= 0 || most <= 0) return 0;
  return Math.min(GRID_LEVELS, Math.max(1, Math.ceil((count / most) * GRID_LEVELS)));
}

export function contributionGrid(days: readonly ContributionDay[], today: Date, weeks: number = GRID_WEEKS): Grid {
  const counts = new Map(days.map((d) => [d.day, d.count]));
  const first = addDays(weekStart(today), -7 * (weeks - 1));
  const todayKey = dayKey(today);
  const cells: GridDay[][] = [];
  let most = 0;
  for (let w = 0; w < weeks; w++) {
    const col: GridDay[] = [];
    for (let i = 0; i < 7; i++) {
      const day = dayKey(addDays(first, w * 7 + i));
      const future = day > todayKey;
      const count = future ? 0 : (counts.get(day) ?? 0);
      most = Math.max(most, count);
      col.push({ day, count, level: 0, today: day === todayKey, future });
    }
    cells.push(col);
  }
  for (const col of cells) for (const c of col) c.level = levelOf(c.count, most);
  const months: Grid["months"] = [];
  let last = -1;
  cells.forEach((col, w) => {
    const start = col[0];
    if (!start) return;
    const month = Number(start.day.slice(5, 7)) - 1;
    if (month !== last) {
      // A month whose first week is the grid's first, cut short, gets no name: the next would crowd it.
      if (w > 0 || Number(start.day.slice(8, 10)) <= 7) months.push({ week: w, month });
      last = month;
    }
  });
  return { weeks: cells, months };
}

// Spec: HOME-3
export interface ListeningProgress {
  /** Seconds into the recording. */
  position: number;
  duration: number;
  /** The chapter it's in, if it has chapters. */
  chapter: string | null;
  /** The chapter's number, from 1. */
  chapterNumber: number | null;
}

/** Where a recording was left, against its length, or null when it wasn't started or is a reading it can't place. */
export function listeningProgress(rec: Recording, made: ReadonlyMap<string, number>): ListeningProgress | null {
  if (rec.listeningPosition === null) return null;
  if (rec.durationSeconds !== null) {
    const position = rec.listeningPosition;
    const i = rec.chapters.reduce((at, ch, j) => (ch.start <= position ? j : at), -1);
    const ch = i >= 0 ? rec.chapters[i] : undefined;
    return { position, duration: rec.durationSeconds, chapter: ch?.title ?? null, chapterNumber: ch ? i + 1 : null };
  }
  if (!rec.script || rec.script.chapters.every((c) => chunksOf(c).length === 0)) return null;
  const tl = timeline(rec.id, rec.script, made);
  const base = rec.listeningPiece ? startOf(tl, rec.listeningPiece) : 0;
  if (base === null) return null;
  const position = Math.min(tl.duration, base + rec.listeningPosition);
  const i = tl.chapters.reduce((at, ch, j) => (ch.start <= position ? j : at), -1);
  const ch = i >= 0 ? tl.chapters[i] : undefined;
  return { position, duration: tl.duration, chapter: ch?.title ?? null, chapterNumber: ch && tl.chapters.length > 1 ? i + 1 : null };
}

/** Within this of the end, a recording counts as heard. */
export const HEARD_WITHIN_SECONDS = 20;

export function finished(p: ListeningProgress): boolean {
  return p.duration > 0 && p.position >= p.duration - HEARD_WITHIN_SECONDS;
}

/** "14 min left", "1 h 5 min left", "Under a minute left". */
export function timeLeft(p: ListeningProgress): string {
  const mins = Math.round(Math.max(0, p.duration - p.position) / 60);
  if (mins < 1) return "Under a minute left";
  if (mins < 60) return `${mins} min left`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h} h left` : `${h} h ${m} min left`;
}

// Spec: HOME-4
/** A pin as the start page lists it. */
export interface PinRow {
  id: string;
  pageId: string;
  position: string;
}

/** Where a new pin goes: after the last. */
export function positionAtEnd(pins: readonly PinRow[]): string {
  const last = pins[pins.length - 1];
  return generateKeyBetween(last?.position ?? null, null);
}

/** Where a pin dragged to `to` (its index once moved) goes, between its new neighbours. */
export function positionMovedTo(pins: readonly PinRow[], id: string, to: number): string | null {
  const others = pins.filter((p) => p.id !== id);
  if (others.length === pins.length) return null;
  const at = Math.max(0, Math.min(to, others.length));
  const before = others[at - 1]?.position ?? null;
  const after = others[at]?.position ?? null;
  // Two pins pinned at once on two devices can share a position: keys between equal ones don't exist.
  if (before !== null && after !== null && before >= after) return generateKeyBetween(before, null);
  return generateKeyBetween(before, after);
}

/** The pages within a page, at every depth. */
export function pagesWithin(node: PageNode): number {
  return node.children.reduce((n, c) => n + 1 + pagesWithin(c), 0);
}

/** A page in the tree by its id. */
export function findPage(nodes: readonly PageNode[], id: string): PageNode | null {
  for (const n of nodes) {
    if (n.id === id) return n;
    const inner = findPage(n.children, id);
    if (inner) return inner;
  }
  return null;
}

/** "edited 2 h ago", "edited yesterday", "edited 12 Mar": when a page last changed. */
export function editedLabel(iso: string | null, now: Date): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const s = Math.max(0, (now.getTime() - ms) / 1000);
  if (s < 60) return "edited just now";
  if (s < 3600) return `edited ${Math.floor(s / 60)} min ago`;
  const then = new Date(ms);
  const days = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(then.getFullYear(), then.getMonth(), then.getDate()).getTime()) / 86_400_000);
  if (days === 0) return `edited ${Math.floor(s / 3600)} h ago`;
  if (days === 1) return "edited yesterday";
  if (days < 7) return `edited ${days} days ago`;
  const sameYear = then.getFullYear() === now.getFullYear();
  return `edited ${then.toLocaleDateString("en-GB", sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" })}`;
}
