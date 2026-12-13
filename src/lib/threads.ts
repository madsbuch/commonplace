// ---------------------------------------------------------------------------
// Discussion threads in the library (LIB-31 to LIB-35): a Hacker News thread
// fetched whole by Rust (`hn_thread`, src-tauri/src/hn.rs: only its id goes
// out), kept as `threads`, `thread_comments` and `thread_comment_versions`
// (all synced), and fetched again when it's opened or asked (LIB-33). What
// a fetch changes is decided in threadModel.ts; here it's written, a batch
// of rows to a statement.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import { nowIso, store, type CommentWrite } from "./db";
import { newId } from "./ids";
import { notifyTablesChanged } from "./live";
import { LIBRARY_TABLES } from "./library";
import { parseHnThread, parseOptionalId } from "./schemas";
import { isGone, parseHnId, planThread, type SeenText, type StoredComment, type StoredThread, type ThreadPlan } from "./threadModel";
import { asWork } from "./work";
import { note } from "./diagnostics";

export const THREAD_TABLES = ["threads", "thread_comments", "thread_comment_versions"] as const;

/** How many rows go in one request. */
const BATCH = 50;

const ThreadRowSchema = z
  .object({
    item_id: z.string(),
    site: z.string(),
    story_id: z.string(),
    url: z.string().nullable(),
    site_title: z.string(),
    score: z.number().nullable(),
    comment_count: z.number().nullable(),
    checked_at: z.string(),
  })
  .transform(
    (r): StoredThread => ({
      itemId: r.item_id,
      site: "hn",
      storyId: r.story_id,
      url: r.url,
      siteTitle: r.site_title,
      score: r.score,
      commentCount: r.comment_count,
      checkedAt: r.checked_at,
    }),
  );

const CommentRowSchema = z
  .object({
    id: z.string(),
    item_id: z.string(),
    source_id: z.string(),
    parent_id: z.string().nullable(),
    rank: z.number(),
    author: z.string().nullable(),
    posted_at: z.string().nullable(),
    text: z.string().nullable(),
    gone: z.string().nullable(),
    gone_at: z.string().nullable(),
    first_seen_at: z.string(),
    updated_at: z.string(),
  })
  .transform(
    (r): StoredComment => ({
      id: r.id,
      itemId: r.item_id,
      sourceId: r.source_id,
      parentId: r.parent_id,
      rank: r.rank,
      author: r.author,
      postedAt: r.posted_at,
      text: r.text,
      gone: isGone(r.gone) ? r.gone : null,
      goneAt: r.gone_at,
      firstSeenAt: r.first_seen_at,
      updatedAt: r.updated_at,
    }),
  );

const TextRowSchema = z
  .object({ comment_id: z.string(), text: z.string(), seen_at: z.string() })
  .transform((r): SeenText => ({ commentId: r.comment_id, text: r.text, seenAt: r.seen_at }));

export async function getThread(itemId: string): Promise<StoredThread | null> {
  return ThreadRowSchema.nullable().parse(await store({ op: "thread", itemId }));
}

/** A thread's story and comments, and every text they had (LIB-35). */
export async function readThread(itemId: string): Promise<{ thread: StoredThread | null; comments: StoredComment[]; texts: SeenText[] }> {
  const [thread, comments, texts] = await Promise.all([
    getThread(itemId),
    store({ op: "comments", itemId }).then((r) => z.array(CommentRowSchema).parse(r)),
    store({ op: "texts", itemId }).then((r) => z.array(TextRowSchema).parse(r)),
  ]);
  return { thread, comments, texts };
}

/** The library item that keeps the thread of `storyId` on `site`, if there is one. */
export async function findThread(site: string, storyId: string): Promise<string | null> {
  return parseOptionalId(await store({ op: "find_thread", site, storyId }));
}

async function sha16(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Writes what a fetch changes: the texts first, then the comments, then the thread's own row. */
async function writePlan(plan: ThreadPlan): Promise<void> {
  const rows = await Promise.all(
    plan.texts.map(async (t) => ({ id: `${t.commentId}.${await sha16(t.text)}`, commentId: t.commentId, itemId: plan.thread.itemId, text: t.text, seenAt: t.seenAt })),
  );
  for (let i = 0; i < rows.length; i += BATCH) await store({ op: "add_texts", rows: rows.slice(i, i + BATCH) });
  const comments: readonly CommentWrite[] = plan.comments;
  for (let i = 0; i < comments.length; i += BATCH) await store({ op: "put_comments", rows: comments.slice(i, i + BATCH) });
  await store({ op: "put_thread", thread: plan.thread });
}

/** The site's thread, fetched whole by Rust. */
async function fetchHn(id: number) {
  const fetched = parseHnThread(await invoke("hn_thread", { id }));
  if (fetched.failed.length > 0) note("warning", "library", `${fetched.failed.length} items of Hacker News thread ${fetched.story} couldn't be fetched; they're left as they were.`);
  return fetched;
}

/** Folds a fetch into the thread kept as `itemId`. */
async function fold(itemId: string, fetched: Awaited<ReturnType<typeof fetchHn>>): Promise<ThreadPlan> {
  const kept = await readThread(itemId);
  const plan = planThread({ itemId, fetched, existing: kept.comments, texts: kept.texts, thread: kept.thread, now: nowIso() });
  await writePlan(plan);
  // The site's title changed, and the author hadn't given it one of their own: it follows.
  if (kept.thread && plan.thread.siteTitle && plan.thread.siteTitle !== kept.thread.siteTitle)
    await store({ op: "retitle", id: itemId, title: plan.thread.siteTitle, was: kept.thread.siteTitle, at: nowIso() });
  notifyTablesChanged([...THREAD_TABLES, ...LIBRARY_TABLES]);
  return plan;
}

// Spec: LIB-31
/**
 * Adds the Hacker News thread `input` names (its story's address or one of
 * its comments') to the library, or finds it there and brings it up to date.
 * Returns the item and the comment to open at, when a comment was named.
 */
export async function importHnThread(input: string, onStep: (step: string) => void = () => undefined): Promise<{ itemId: string; comment: string | null }> {
  const id = parseHnId(input);
  if (id === null) throw new Error(`"${input.trim()}" isn't a Hacker News address.`);
  // Spec: WORK-1, DIAG-1
  return asWork("library", "Adding a thread from Hacker News", async (work) => {
    onStep("Fetching the thread from Hacker News…");
    const fetched = await fetchHn(id);
    const comment = fetched.asked !== fetched.story ? String(fetched.asked) : null;
    const existing = await findThread("hn", String(fetched.story));
    if (existing) {
      await fold(existing, fetched);
      return { itemId: existing, comment };
    }
    const story = fetched.items.find((i) => i.id === fetched.story);
    const title = story?.title?.trim() || `Hacker News thread ${fetched.story}`;
    work.rename(`Adding “${title}” from Hacker News`);
    onStep(`Keeping ${fetched.items.length - 1} comments…`);
    const itemId = newId("library_items");
    // The comments first: a device that syncs the item before them shows them as on their way.
    await fold(itemId, fetched);
    const at = nowIso();
    const year = story?.time !== undefined ? new Date(story.time * 1000).getUTCFullYear() : null;
    await store({
      op: "add_item",
      item: {
        id: itemId,
        kind: "thread",
        title,
        authors: "",
        year,
        filename: `https://news.ycombinator.com/item?id=${fetched.story}`,
        fileSize: 0,
        pages: null,
        toc: "[]",
        arxivId: null,
        addedAt: at,
        updatedAt: at,
      },
    });
    notifyTablesChanged(LIBRARY_TABLES);
    return { itemId, comment };
  });
}

const refreshing = new Map<string, Promise<ThreadPlan>>();

// Spec: LIB-33
/** Fetches the thread again and keeps what's new, edited or gone. One fetch a thread at a time. */
export function refreshThread(itemId: string): Promise<ThreadPlan> {
  const running = refreshing.get(itemId);
  if (running) return running;
  const p = (async () => {
    const thread = await getThread(itemId);
    if (!thread) throw new Error("This thread hasn't fully reached this device yet.");
    return asWork("library", "Looking for new comments on Hacker News", async () => fold(itemId, await fetchHn(Number(thread.storyId))));
  })().finally(() => refreshing.delete(itemId));
  refreshing.set(itemId, p);
  return p;
}
