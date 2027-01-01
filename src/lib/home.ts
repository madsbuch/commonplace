// ---------------------------------------------------------------------------
// The start page's reads and writes (HOME-*); the decisions are in
// `homeModel.ts`.
// ---------------------------------------------------------------------------

import { useEffect, useState } from "react";
import { listRecordings, recordingPieces } from "./audio";
import { pageOfBlock } from "./book";
import { parseContent } from "./bookModel";
import { containing, nowIso, store } from "./db";
import { messageOf, note } from "./diagnostics";
import {
  finished,
  HOME_LISTENING,
  listeningProgress,
  positionAtEnd,
  positionMovedTo,
  type ContributionDay,
  type ListeningProgress,
  type PinRow,
} from "./homeModel";
import { derivedId } from "./ids";
import { useTablesVersion } from "./live";
import { extractRevisitSnippets, type RevisitEntry } from "./revisitModel";
import {
  ContributionRowsSchema,
  MatchingBlockRowsSchema,
  PageChangedRowsSchema,
  PinRowsSchema,
  type Recording,
} from "./schemas";

// Spec: HOME-4, HOME-5
export const PIN_TABLES = ["pins"] as const;

export async function listPins(): Promise<PinRow[]> {
  return PinRowsSchema.parse(await store({ op: "pins" })).map((p) => ({ id: p.id, pageId: p.page_id, position: p.position }));
}

/** A page's pin id: the same on every device, so pinning it twice pins it once. */
export function pinId(pageId: string): Promise<string> {
  return derivedId("pins", `page:${pageId}`);
}

export async function pinPage(pageId: string): Promise<void> {
  const pins = await listPins();
  if (pins.some((p) => p.pageId === pageId)) return;
  await store({ op: "pin", id: await pinId(pageId), pageId, position: positionAtEnd(pins), at: nowIso() });
}

export async function unpinPage(pageId: string): Promise<void> {
  const pins = await listPins();
  for (const p of pins.filter((x) => x.pageId === pageId)) await store({ op: "unpin", id: p.id });
}

/** Moves a pin so it's at `to` among the pins. */
export async function movePin(id: string, to: number): Promise<void> {
  const position = positionMovedTo(await listPins(), id, to);
  if (position !== null) await store({ op: "move_pin", id, position });
}

/** The pins, live. */
export function usePins(): PinRow[] | null {
  const version = useTablesVersion(PIN_TABLES);
  const [pins, setPins] = useState<PinRow[] | null>(null);
  useEffect(() => {
    let live = true;
    void listPins().then(
      (p) => {
        if (live) setPins(p);
      },
      (e: unknown) => note("error", "home", "Couldn't read the pins", messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [version]);
  return pins;
}

// Spec: HOME-2, HOME-4
/** When each page last changed, live. */
export function usePagesChanged(pageIds: readonly string[]): Map<string, string> {
  const version = useTablesVersion(["revisions"]);
  const key = [...pageIds].sort().join(",");
  const [changed, setChanged] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    let live = true;
    const ids = key === "" ? [] : key.split(",");
    if (ids.length === 0) {
      setChanged(new Map());
      return;
    }
    void store({ op: "pages_changed", pageIds: ids }).then(
      (raw) => {
        if (live) setChanged(new Map(PageChangedRowsSchema.parse(raw).map((r) => [r.page_id, r.changed_at])));
      },
      (e: unknown) => note("error", "home", "Couldn't read when pages changed", messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [key, version]);
  return changed;
}

// Spec: HOME-6
/** The book's contributions per local day, live. */
export function useContributions(): ContributionDay[] | null {
  const version = useTablesVersion(["revisions"]);
  const [days, setDays] = useState<ContributionDay[] | null>(null);
  useEffect(() => {
    let live = true;
    void store({ op: "contributions" }).then(
      (raw) => {
        if (live) setDays(ContributionRowsSchema.parse(raw));
      },
      (e: unknown) => note("error", "home", "Couldn't count the contributions", messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [version]);
  return days;
}

// Spec: HOME-3
export interface ListeningCard {
  recording: Recording;
  progress: ListeningProgress;
}

/** The recordings started and not finished, newest first, at most `HOME_LISTENING`. */
export async function continueListening(): Promise<ListeningCard[]> {
  const out: ListeningCard[] = [];
  // Newest listened to first: `recordings` lists them so.
  for (const rec of await listRecordings()) {
    if (out.length >= HOME_LISTENING) break;
    if (rec.lastListenedAt === null || rec.listeningPosition === null) continue;
    const made = rec.durationSeconds === null ? await recordingPieces(rec.id) : new Map<string, number>();
    const progress = listeningProgress(rec, made);
    if (progress && !finished(progress)) out.push({ recording: rec, progress });
  }
  return out;
}

export function useContinueListening(): ListeningCard[] | null {
  const version = useTablesVersion(["listening", "recordings", "recording_pieces"]);
  const [cards, setCards] = useState<ListeningCard[] | null>(null);
  useEffect(() => {
    let live = true;
    void continueListening().then(
      (c) => {
        if (live) setCards(c);
      },
      (e: unknown) => note("error", "home", "Couldn't read what's being listened to", messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [version]);
  return cards;
}

// Spec: HOME-9, BLK-11
/** Lists every live `revisit`-marked phrase across the book, most recently edited blocks first. */
export async function listRevisitEntries(
  pageTitles: ReadonlyMap<string, string>,
): Promise<RevisitEntry[]> {
  const rows = MatchingBlockRowsSchema.parse(
    await store({ op: "blocks_matching", like: containing('"revisit"'), limit: 120 }),
  );
  const out: RevisitEntry[] = [];
  for (const row of rows) {
    const snippets = extractRevisitSnippets(parseContent(row.content), (id) => pageTitles.get(id));
    if (snippets.length === 0) continue;
    const pageId = await pageOfBlock(row.id);
    if (!pageId) continue;
    if (pageTitles.size > 0 && !pageTitles.has(pageId)) continue;
    for (const s of snippets) {
      out.push({
        blockId: row.id,
        pageId,
        phrase: s.phrase,
        before: s.before,
        after: s.after,
      });
    }
  }
  return out;
}

/** Live list of phrases marked to revisit across the book. */
export function useRevisitEntries(pageTitles: ReadonlyMap<string, string>): RevisitEntry[] | null {
  const version = useTablesVersion(["blocks"]);
  const [entries, setEntries] = useState<RevisitEntry[] | null>(null);
  useEffect(() => {
    let live = true;
    void listRevisitEntries(pageTitles).then(
      (list) => {
        if (live) setEntries(list);
      },
      (e: unknown) => note("error", "home", "Couldn't read items to revisit", messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [pageTitles, version]);
  return entries;
}
