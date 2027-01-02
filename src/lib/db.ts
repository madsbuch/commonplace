// Spec: keel.ENG-1
// The database is SQLite in Rust, through diesel (src-tauri/src/store/): the
// frontend asks for what it needs as typed requests, one `StoreRequest` each,
// and gets its rows back keyed by column. What a request changed in the
// synced tables comes back with it, and the screens showing them refresh.

import { invoke } from "@tauri-apps/api/core";
import { DEVICE_SETTING_KEYS } from "./settings";
import { notifyTablesChanged } from "./live";
import { parseSettingValue, parseStoreAnswer } from "./schemas";

/** A block as it's written: everything but its timestamps. */
export interface BlockWrite {
  id: string;
  type: string;
  parentId: string | null;
  position: string;
  props: string;
  content: string;
}

/** One saved state of a block. */
export interface RevisionWrite {
  id: string;
  blockId: string;
  pageId: string | null;
  type: string;
  parentId: string | null;
  position: string;
  props: string;
  content: string;
  deleted: number;
  createdAt: string;
}

/** A library item as it's added. */
export interface ItemWrite {
  id: string;
  kind: string;
  title: string;
  authors: string;
  year: number | null;
  filename: string;
  fileSize: number;
  pages: number | null;
  toc: string | null;
  arxivId: string | null;
  addedAt: string;
  updatedAt: string;
}

/** A thread's story or comment as it's kept. */
export interface CommentWrite {
  id: string;
  itemId: string;
  sourceId: string;
  parentId: string | null;
  rank: number;
  author: string | null;
  postedAt: string | null;
  text: string | null;
  gone: string | null;
  goneAt: string | null;
  firstSeenAt: string;
  updatedAt: string;
}

/** A thread as it's kept. */
export interface ThreadWrite {
  itemId: string;
  site: string;
  storyId: string;
  url: string | null;
  siteTitle: string;
  score: number | null;
  commentCount: number | null;
  checkedAt: string;
}

/** What the frontend can ask of the database: `Request` in src-tauri/src/store/mod.rs. */
export type StoreRequest =
  // Settings
  | { op: "setting"; key: string; device: boolean }
  | { op: "set_setting"; key: string; value: string; device: boolean }
  | { op: "delete_setting"; key: string; device: boolean }
  // The usage ledger
  | {
      op: "add_usage";
      usage: { id: string; feature: string; model: string; promptTokens: number; completionTokens: number; cost: number; createdAt: string };
    }
  | { op: "usage_by_day" }
  // Diagnostics
  | {
      op: "add_diagnostics";
      entries: { at: number; level: string; source: string; message: string; details: string | null; screen: string | null }[];
    }
  | { op: "trim_diagnostics"; before: number; most: number }
  | { op: "diagnostics"; failuresOnly: boolean; limit: number }
  | { op: "failures_since"; since: number }
  | { op: "empty_diagnostics" }
  // Chats and memory
  | { op: "chats" }
  | { op: "chat"; id: string }
  | { op: "add_chat"; id: string; title: string; at: string }
  | { op: "save_chat"; id: string; title: string; messages: string; at: string }
  | { op: "delete_chat"; id: string }
  | { op: "chat_version"; id: string }
  | { op: "memory" }
  | { op: "add_memory"; id: string; kind: string; text: string; at: string }
  | { op: "update_memory"; id: string; kind: string; text: string; at: string }
  | { op: "delete_memory"; id: string }
  // Lean
  | { op: "lean_check"; blockId: string }
  | { op: "lean_blocks" }
  // The book
  | { op: "skeleton" }
  | { op: "block"; id: string }
  | { op: "page_rows"; pageId: string }
  | { op: "nested_blocks"; id: string }
  | { op: "page_titles" }
  | { op: "page_of_block"; blockId: string }
  | { op: "linking_blocks"; like: string }
  | { op: "pages_matching"; like: string; limit: number }
  | { op: "blocks_matching"; like: string; limit: number }
  | { op: "add_revision"; revision: RevisionWrite }
  | { op: "upsert_block"; block: BlockWrite; at: string }
  | { op: "mark_deleted"; id: string; at: string }
  | { op: "children"; parentId: string | null }
  | { op: "set_props"; id: string; props: string; at: string }
  | { op: "move_block"; id: string; parentId: string | null; position: string; at: string }
  | { op: "page_revisions"; pageId: string }
  // Library items
  | { op: "items" }
  | { op: "search_items"; like: string; limit: number }
  | { op: "item"; id: string }
  | { op: "has_file"; itemId: string }
  | { op: "save_html"; itemId: string; html: string; sourceUrl: string | null; at: string }
  | { op: "has_html"; itemId: string }
  | { op: "html"; itemId: string }
  | { op: "item_by_arxiv"; arxivId: string }
  | { op: "item_by_source"; address: string }
  | { op: "add_item"; item: ItemWrite }
  | { op: "update_item"; id: string; details: { kind: string; title: string; authors: string; year: number | null }; at: string }
  | { op: "set_toc"; id: string; toc: string }
  | { op: "update_toc"; id: string; toc: string; at: string }
  | { op: "retitle"; id: string; title: string; was: string; at: string }
  | { op: "remove_item"; id: string }
  | { op: "item_lines"; ids: string[] }
  | { op: "set_authors_line"; id: string; line: string }
  | { op: "set_teaser"; id: string; teaser: string }
  // People and institutions
  | { op: "people" }
  | { op: "institutions" }
  | { op: "add_person"; id: string; name: string; at: string }
  | { op: "add_institution"; id: string; name: string; at: string }
  | { op: "rename_person"; id: string; name: string; at: string }
  | { op: "rename_institution"; id: string; name: string; at: string }
  | { op: "merge_person"; id: string; into: string; at: string }
  | { op: "merge_institution"; id: string; into: string; at: string }
  | { op: "authorships_of"; itemIds: string[] }
  | { op: "affiliations_of"; authorshipIds: string[] }
  | { op: "remove_authorships"; itemId: string }
  | { op: "add_authorship"; id: string; itemId: string; personId: string; position: number; at: string }
  | { op: "last_position"; itemId: string }
  | { op: "remove_authorship"; id: string }
  | { op: "add_affiliation"; id: string; authorshipId: string; institutionId: string }
  | { op: "remove_affiliation"; id: string }
  | { op: "items_of_people"; personIds: string[] }
  | { op: "items_of_institutions"; institutionIds: string[] }
  | { op: "people_counts" }
  | { op: "institution_counts" }
  // Recordings
  | { op: "recordings" }
  | { op: "recording"; id: string }
  | {
      op: "add_recording";
      recording: { id: string; kind: string; title: string; items: string; minutes: number | null; voice: string; speechModel: string; device: string; at: string };
    }
  | { op: "revoice"; id: string; voice: string; speechModel: string; at: string }
  | { op: "recording_failed"; id: string; error: string; at: string }
  | { op: "recording_writing"; id: string; at: string }
  | { op: "set_provenance"; id: string; provenance: string }
  | { op: "set_recording_title"; id: string; title: string }
  | { op: "set_script"; id: string; script: string; at: string }
  | { op: "remove_recording"; id: string }
  | { op: "has_recording_file"; id: string }
  | { op: "pieces"; id: string }
  | { op: "recordings_made" }
  | { op: "listening"; id: string }
  | { op: "save_listening"; id: string; position: number; piece: string | null; at: string }
  // The start page
  | { op: "pins" }
  | { op: "pin"; id: string; pageId: string; position: string; at: string }
  | { op: "unpin"; id: string }
  | { op: "move_pin"; id: string; position: string }
  | { op: "pages_changed"; pageIds: string[] }
  | { op: "contributions" }
  // Drawings
  | { op: "strokes"; blockId: string }
  | { op: "add_stroke"; stroke: { id: string; blockId: string; points: string; width: number; createdAt: string } }
  | { op: "erase_strokes"; ids: string[]; at: string }
  | { op: "unerase_strokes"; ids: string[] }
  // Passages of the library's texts marked to revisit
  | { op: "library_marks"; itemId: string }
  | { op: "marks_to_revisit" }
  | {
      op: "mark_passage";
      mark: { id: string; itemId: string; exact: string; prefix: string; suffix: string; note: string | null; createdAt: string; updatedAt: string };
    }
  | { op: "note_mark"; id: string; note: string | null; at: string }
  | { op: "clear_mark"; id: string }
  // Library search and indexing
  | { op: "save_library_text"; itemId: string; pages: string; at: string }
  | { op: "library_text"; itemId: string }
  | { op: "items_missing_text" }
  | {
      op: "save_library_embeddings";
      args: { itemId: string; model: string; contentHash: string; dims: number; chunks: string; vectorsB64: string; at: string };
    }
  | { op: "library_embedding_states"; model: string }
  | { op: "library_search_coverage"; model: string }
  | { op: "search_library_fts"; query: string; kind: string | null; limit: number }
  | { op: "search_library_vectors"; model: string; query: number[]; kind: string | null; limit: number }
  // Threads
  | { op: "thread"; itemId: string }
  | { op: "comments"; itemId: string }
  | { op: "texts"; itemId: string }
  | { op: "find_thread"; site: string; storyId: string }
  | { op: "add_texts"; rows: { id: string; commentId: string; itemId: string; text: string; seenAt: string }[] }
  | { op: "put_comments"; rows: CommentWrite[] }
  | { op: "put_thread"; thread: ThreadWrite };

/** Hooks run once the database is open, before anything else touches it. */
const openHooks: (() => Promise<void>)[] = [];

/** Runs `hook` when the database first opens (before any request). Call at module load. */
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

/**
 * Asks the database for one thing; its answer, still to be parsed. The
 * synced tables it changed are announced to the screens (lib/live.ts): the
 * sync triggers count only real changes, so a write that changed nothing
 * wakes nobody.
 */
export async function store(request: StoreRequest): Promise<unknown> {
  await opened();
  const answer = parseStoreAnswer(await invoke("store", { request }));
  if (answer.changed.length > 0) notifyTablesChanged(answer.changed);
  return answer.value;
}

/** Now, as the app writes timestamps: UTC ISO 8601, to the millisecond. */
export function nowIso(): string {
  return new Date().toISOString();
}

/** A LIKE pattern for text containing `query` (with `\` escaping LIKE's own characters). */
export function containing(query: string): string {
  return `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getSetting(key: string): Promise<string | null> {
  return parseSettingValue(await store({ op: "setting", key, device: DEVICE_SETTING_KEYS.has(key) }));
}

export async function setSetting(key: string, value: string): Promise<void> {
  await store({ op: "set_setting", key, value, device: DEVICE_SETTING_KEYS.has(key) });
}

export async function deleteSetting(key: string): Promise<void> {
  await store({ op: "delete_setting", key, device: DEVICE_SETTING_KEYS.has(key) });
}
