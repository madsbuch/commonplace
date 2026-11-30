// Spec: keel.ENG-1
// The database is SQLite in Rust, through diesel (src-tauri/src/db.rs): these
// helpers send SQL and its parameters over IPC and get rows back. Parameters
// are `?` (or `$1`, `$2`…, bound by their number).

import { invoke } from "@tauri-apps/api/core";
import { DEVICE_SETTING_KEYS } from "./settings";
import { notifyTablesChanged, writtenTable } from "./live";
import { parseCommandCount, parseSettingValue, parseSqlRows } from "./schemas";

/** Hooks run once the database is open, before anything else touches it. */
const openHooks: (() => Promise<void>)[] = [];

/** Runs `hook` when the database first opens (before any query). Call at module load. */
export function onDatabaseOpen(hook: () => Promise<void>): void {
  openHooks.push(hook);
}

let opening: Promise<void> | null = null;

function opened(): Promise<void> {
  opening ??= invoke("db_open").then(async () => {
    for (const hook of openHooks) {
      try {
        await hook();
      } catch (e) {
        console.warn("A database open hook failed", e);
      }
    }
  });
  return opening;
}

/** Opens the database (Rust runs the pending migrations). */
export function getDb(): Promise<void> {
  return opened();
}

/** Runs a statement. A write tells the screens about its table. */
export async function execute(query: string, params: unknown[] = []): Promise<void> {
  await opened();
  parseCommandCount(await invoke("db_execute", { query, values: params }));
  await noteWrite(query);
}

/** Runs a query; rows still to be parsed, keyed by column in the order selected. */
export async function select(query: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  await opened();
  return parseSqlRows(await invoke("db_select", { query, values: params }));
}

/** Sync's change counter as last seen here (see `noteWrite`). */
let lastSeq: number | null = null;

/**
 * Tells the screens (lib/live.ts) that a write changed `query`'s table, when
 * it really changed something. The sync triggers bump `sync_state.seq` only
 * for a real change to a synced table, so a write that changed nothing wakes
 * nobody. Before sync exists (no `sync_state`), every write counts.
 */
async function noteWrite(query: string): Promise<void> {
  const table = writtenTable(query);
  if (!table) return;
  try {
    const rows = await select("SELECT seq FROM sync_state WHERE id = 1");
    const raw = rows[0]?.["seq"];
    const seq = typeof raw === "number" ? raw : null;
    if (seq === null) {
      notifyTablesChanged([table]);
    } else if (lastSeq === null || seq > lastSeq) {
      lastSeq = seq;
      notifyTablesChanged([table]);
    }
  } catch {
    notifyTablesChanged([table]);
  }
}

/** Now, as the app writes timestamps: UTC ISO 8601, to the millisecond. */
export function nowIso(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** The table a key lives in: this device's own, or the book's (synced). */
function settingsTable(key: string): "device_settings" | "settings" {
  return DEVICE_SETTING_KEYS.has(key) ? "device_settings" : "settings";
}

export async function getSetting(key: string): Promise<string | null> {
  const rows = await select(`SELECT value FROM ${settingsTable(key)} WHERE key = ?`, [key]);
  return parseSettingValue(rows[0]?.["value"]);
}

export async function setSetting(key: string, value: string): Promise<void> {
  await execute(
    `INSERT INTO ${settingsTable(key)} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [key, value],
  );
}

export async function deleteSetting(key: string): Promise<void> {
  await execute(`DELETE FROM ${settingsTable(key)} WHERE key = ?`, [key]);
}
