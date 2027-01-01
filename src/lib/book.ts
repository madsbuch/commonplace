// ---------------------------------------------------------------------------
// The book in the database: reading pages and the page tree, saving a page's
// blocks with a revision for every change, creating, renaming and moving
// pages and blocks, and reading a page as it was. The decisions live in
// lib/bookModel.ts; this file does the queries.
//
// Every write to a block also writes its revision (BOOK-5). Each request to
// the store is a transaction of its own, none spans two, so a revision is
// written right after its block.
// ---------------------------------------------------------------------------

import { z } from "zod";
import { containing, nowIso, store } from "./db";
import { parseOptionalId } from "./schemas";
import { newId } from "./ids";
import { normalizeTablePropsAndContent, tablePlainText } from "./tableModel";
import {
  blockLibraryLinks,
  bySiblingOrder,
  canonical,
  keyBetween,
  contentTree,
  groupItemLinks,
  inlineMarkdown,
  PAGE_TYPE,
  pageTree,
  parseContent,
  parseProps,
  snapshotOf,
  titleOf,
  UNTITLED,
  toMarkdown,
  type BlockRow,
  type DocBlock,
  type ItemLink,
  type PageNode,
  type RevisionRow,
  type RowWrite,
  type Skeleton,
  type Snapshot,
} from "./bookModel";

const BlockRowSchema = z
  .object({
    id: z.string(),
    type: z.string(),
    parent_id: z.string().nullable(),
    position: z.string(),
    props: z.string(),
    content: z.string(),
    created_at: z.string(),
    updated_at: z.string(),
    deleted_at: z.string().nullable(),
  })
  .transform(
    (r): BlockRow => ({
      id: r.id,
      type: r.type,
      parentId: r.parent_id,
      position: r.position,
      props: r.props,
      content: r.content,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      deletedAt: r.deleted_at,
    }),
  );

const RevisionRowSchema = z
  .object({
    id: z.string(),
    block_id: z.string(),
    page_id: z.string().nullable(),
    type: z.string(),
    parent_id: z.string().nullable(),
    position: z.string(),
    props: z.string(),
    content: z.string(),
    deleted: z.number(),
    created_at: z.string(),
  })
  .transform(
    (r): RevisionRow => ({
      id: r.id,
      blockId: r.block_id,
      pageId: r.page_id,
      type: r.type,
      parentId: r.parent_id,
      position: r.position,
      props: r.props,
      content: r.content,
      deleted: r.deleted,
      createdAt: r.created_at,
    }),
  );

const SkeletonSchema = z.object({
  id: z.string(),
  type: z.string(),
  parent_id: z.string().nullable(),
  position: z.string(),
  title: z.string().nullable(),
});

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Every live block's skeleton row (id, type, parentId, position, title). */
export async function loadSkeleton(): Promise<Skeleton[]> {
  const rows = await store({ op: "skeleton" });
  return z
    .array(SkeletonSchema)
    .parse(rows)
    .map((r) => ({ id: r.id, type: r.type, parentId: r.parent_id, position: r.position, title: r.title }));
}

/** The book's pages as a tree. */
export async function loadPageTree(): Promise<PageNode[]> {
  return pageTree(await loadSkeleton());
}

/** One block's row, deleted or not. */
export async function loadBlock(id: string): Promise<BlockRow | null> {
  return BlockRowSchema.nullable().parse(await store({ op: "block", id }));
}

/** A page's row and every live block of its content (not its subpages' content). */
export async function loadPageRows(pageId: string): Promise<{ page: BlockRow | null; rows: BlockRow[] }> {
  const rows = z.array(BlockRowSchema).parse(await store({ op: "page_rows", pageId }));
  const page = rows.find((r) => r.id === pageId) ?? null;
  return { page, rows: rows.filter((r) => r.id !== pageId) };
}

/** A loaded page: its title, its content tree and what a save compares against. */
export interface LoadedPage {
  page: BlockRow;
  title: string;
  blocks: DocBlock[];
  snapshot: Map<string, Snapshot>;
}

export async function loadPage(pageId: string): Promise<LoadedPage | null> {
  const { page, rows } = await loadPageRows(pageId);
  if (!page || page.type !== PAGE_TYPE) return null;
  return {
    page,
    title: titleOf(parseProps(page.props)),
    blocks: contentTree(pageId, rows),
    snapshot: snapshotOf(pageId, rows),
  };
}

/** Every page's title, for writing a page out. */
async function allTitles(): Promise<Map<string, string>> {
  const rows = z
    .array(z.object({ id: z.string(), props: z.string() }))
    .parse(await store({ op: "page_titles" }));
  return new Map(rows.map((r) => [r.id, titleOf(parseProps(r.props))]));
}

/** A page as Markdown, title first. */
export async function pageMarkdown(pageId: string): Promise<string> {
  const loaded = await loadPage(pageId);
  if (!loaded) return "";
  const titles = await allTitles();
  const body = toMarkdown(loaded.blocks, (id) => titles.get(id) ?? "Untitled");
  return `# ${loaded.title}\n\n${body}`.trim();
}

/** The page a block is on: the nearest page above it. */
export async function pageOfBlock(blockId: string): Promise<string | null> {
  return parseOptionalId(await store({ op: "page_of_block", blockId }));
}

/** A block's text, for showing a link to it. */
export function plainText(content: unknown): string {
  if (Array.isArray(content) && content.length > 0 && Array.isArray(content[0])) {
    return tablePlainText(normalizeTablePropsAndContent({}, content));
  }
  return inlineMarkdown(content, () => "", () => "").replace(/[*_~`]|\?\?/g, "");
}

// Spec: LNK-5, LNK-6, QUOTE-3
/**
 * Where the book links to library items (to `itemId` alone, when given): per
 * item, each live block holding a link on a live page, by the page's title.
 */
export async function linksToLibrary(itemId?: string): Promise<Map<string, ItemLink[]>> {
  const rows = z
    .array(z.object({ id: z.string(), props: z.string(), content: z.string(), page_id: z.string().nullable(), dead: z.number() }))
    .parse(
      await store({ op: "linking_blocks", like: itemId ? containing(itemId) : "%" }),
    );
  const titles = await allTitles();
  return groupItemLinks(
    rows.flatMap((r) =>
      r.dead || r.page_id === null
        ? []
        : [{ pageId: r.page_id, pageTitle: titles.get(r.page_id) ?? UNTITLED, blockId: r.id, itemIds: blockLibraryLinks(parseContent(r.content), parseProps(r.props)) }],
    ),
    itemId,
  );
}

export interface LinkTarget {
  pageId: string;
  blockId: string | null;
  title: string;
  /** The block's text, for a link to a block. */
  snippet: string | null;
}

// Spec: LNK-1, LNK-2
/** Pages whose title, and blocks whose text, contain `query`: what a link can point at. */
export async function searchLinkTargets(query: string): Promise<LinkTarget[]> {
  const like = containing(query);
  const pages = z
    .array(z.object({ id: z.string(), props: z.string() }))
    .parse(
      await store({ op: "pages_matching", like, limit: 8 }),
    );
  const out: LinkTarget[] = pages.map((p) => ({ pageId: p.id, blockId: null, title: titleOf(parseProps(p.props)), snippet: null }));
  if (query.trim().length < 2) return out;

  const blocks = z
    .array(z.object({ id: z.string(), content: z.string() }))
    .parse(
      await store({ op: "blocks_matching", like, limit: 8 }),
    );
  const titles = await allTitles();
  for (const b of blocks) {
    const text = plainText(parseContent(b.content));
    if (!text.toLowerCase().includes(query.toLowerCase())) continue;
    const pageId = await pageOfBlock(b.id);
    if (!pageId) continue;
    out.push({ pageId, blockId: b.id, title: titles.get(pageId) ?? "Untitled", snippet: text.slice(0, 80) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

// Spec: BOOK-5, SYN-14
/** Records a block as it now is: one revision per saved change. */
async function writeRevision(blockId: string, pageId: string | null, s: Snapshot, deleted: boolean, at: string): Promise<void> {
  await store({
    op: "add_revision",
    revision: {
      id: newId("revisions"),
      blockId,
      pageId,
      type: s.type,
      parentId: s.parentId,
      position: s.position,
      props: s.props,
      content: s.content,
      deleted: deleted ? 1 : 0,
      createdAt: at,
    },
  });
}

async function upsertBlock(w: RowWrite, at: string): Promise<void> {
  await store({
    op: "upsert_block",
    block: { id: w.id, type: w.type, parentId: w.parentId, position: w.position, props: w.props, content: w.content },
    at,
  });
}

// Spec: BOOK-11, BLK-4
/**
 * Writes a save planned by `planSave`: changed blocks and their revisions,
 * and removed blocks marked deleted (with a revision saying so). Returns the
 * snapshot to compare the next save against.
 */
export async function applySave(
  pageId: string,
  before: ReadonlyMap<string, Snapshot>,
  plan: { writes: readonly RowWrite[]; removed: readonly string[] },
): Promise<Map<string, Snapshot>> {
  const at = nowIso();
  const next = new Map(before);
  for (const w of plan.writes) {
    await upsertBlock(w, at);
    const s: Snapshot = { type: w.type, parentId: w.parentId, position: w.position, props: w.props, content: w.content };
    await writeRevision(w.id, pageId, s, false, at);
    next.set(w.id, s);
  }
  for (const id of plan.removed) {
    const s = before.get(id);
    await store({ op: "mark_deleted", id, at });
    if (s) await writeRevision(id, pageId, s, true, at);
    next.delete(id);
  }
  return next;
}

// Spec: VOICE-6
/**
 * Writes what a voice note yielded (its recording's length, its transcript)
 * to its block's row, with a revision, when no editor holds the block to
 * write it through. False when the block isn't there (not saved yet, or gone).
 */
export async function writeVoiceNote(
  blockId: string,
  change: { seconds?: number; text?: string; language?: string; model?: string },
): Promise<boolean> {
  const row = await loadBlock(blockId);
  if (!row || row.type !== "voice" || row.deletedAt) return false;
  const props = { ...parseProps(row.props) };
  if (change.seconds !== undefined) props["seconds"] = change.seconds;
  if (change.language !== undefined) props["language"] = change.language;
  if (change.model !== undefined) props["model"] = change.model;
  const s: Snapshot = {
    type: row.type,
    parentId: row.parentId,
    position: row.position,
    props: canonical(props),
    content: change.text !== undefined ? canonical(change.text) : row.content,
  };
  if (s.props === row.props && s.content === row.content) return true;
  const at = nowIso();
  await upsertBlock({ ...s, id: blockId, isNew: false }, at);
  await writeRevision(blockId, await pageOfBlock(blockId), s, false, at);
  return true;
}

/** The position after the last live child of `parentId`. */
async function endPosition(parentId: string | null): Promise<string> {
  const rows = z
    .array(z.object({ id: z.string(), position: z.string() }))
    .parse(
      await store({ op: "children", parentId }),
    );
  const sorted = rows.sort(bySiblingOrder);
  const last = sorted[sorted.length - 1];
  return keyBetween(last?.position ?? null, null);
}

function snapshotOfRow(r: BlockRow): Snapshot {
  return { type: r.type, parentId: r.parentId, position: r.position, props: r.props, content: r.content };
}

// Spec: PAGE-1
/** A new page at the end of `parentPageId` (or of the top level). Returns its id. */
export async function createPage(parentPageId: string | null, title = ""): Promise<string> {
  const id = newId("blocks");
  await createPageWithId(id, parentPageId, title);
  return id;
}

/** Creates a page with a specific id if no row with that id exists (deleted or live). */
export async function createPageWithId(id: string, parentPageId: string | null, title: string): Promise<boolean> {
  const existing = await loadBlock(id);
  if (existing !== null) return false;
  const at = nowIso();
  const w: RowWrite = {
    id,
    isNew: true,
    type: PAGE_TYPE,
    parentId: parentPageId,
    position: await endPosition(parentPageId),
    props: canonical({ title }),
    content: "[]",
  };
  await upsertBlock(w, at);
  await writeRevision(id, parentPageId, w, false, at);
  return true;
}

/** Creates a non-page block with a specific id at the end of `parentId` if no row with that id exists. */
export async function createBlockWithId(opts: {
  id: string;
  type: string;
  parentId: string;
  pageId: string;
  props: Record<string, unknown>;
  content: unknown;
}): Promise<boolean> {
  const existing = await loadBlock(opts.id);
  if (existing !== null) return false;
  const at = nowIso();
  const w: RowWrite = {
    id: opts.id,
    isNew: true,
    type: opts.type,
    parentId: opts.parentId,
    position: await endPosition(opts.parentId),
    props: canonical(opts.props),
    content: canonical(opts.content),
  };
  await upsertBlock(w, at);
  await writeRevision(opts.id, opts.pageId, w, false, at);
  return true;
}

// Spec: CHAT-1, CHAT-9
/** Updates a `chat` block's stored props outside the editor (e.g. from the full-screen chat view). */
export async function updateChatBlockProps(
  blockId: string,
  patch: { chatId?: string; collapsed?: boolean; refs?: unknown[] },
): Promise<boolean> {
  const row = await loadBlock(blockId);
  if (!row || row.type !== "chat" || row.deletedAt !== null) return false;
  const props = { ...parseProps(row.props) };
  if (patch.chatId !== undefined) props["chatId"] = patch.chatId;
  if (patch.collapsed !== undefined) props["collapsed"] = patch.collapsed;
  if (patch.refs !== undefined) props["refs"] = patch.refs;
  const nextProps = canonical(props);
  if (nextProps === canonical(parseProps(row.props))) return true;
  const at = nowIso();
  const s: Snapshot = { ...snapshotOfRow(row), props: nextProps };
  await store({ op: "set_props", id: blockId, props: nextProps, at });
  await writeRevision(blockId, await pageOfBlock(blockId), s, false, at);
  return true;
}

/** Gives a page a new title. */
export async function renamePage(pageId: string, title: string): Promise<void> {
  const row = await loadBlock(pageId);
  if (!row || row.type !== PAGE_TYPE) return;
  const props = canonical({ ...parseProps(row.props), title });
  if (props === canonical(parseProps(row.props))) return;
  const at = nowIso();
  await store({ op: "set_props", id: pageId, props, at });
  await writeRevision(pageId, await pageOfBlock(pageId), { ...snapshotOfRow(row), props }, false, at);
}

/** The positions of `parentId`'s live children, in order. */
async function siblings(parentId: string | null): Promise<{ id: string; position: string }[]> {
  const rows = z
    .array(z.object({ id: z.string(), position: z.string() }))
    .parse(
      await store({ op: "children", parentId }),
    );
  return rows.sort(bySiblingOrder);
}

// Spec: PAGE-4, PAGE-5
/**
 * Moves a page under `newParentPageId` (null: the top level), just before
 * `beforeId` or at the end. Only the page's own row changes: its content,
 * revisions and the links to it stay as they are.
 */
export async function movePage(pageId: string, newParentPageId: string | null, beforeId: string | null): Promise<void> {
  const row = await loadBlock(pageId);
  if (!row || row.type !== PAGE_TYPE || pageId === newParentPageId) return;
  const list = (await siblings(newParentPageId)).filter((s) => s.id !== pageId);
  const at = list.findIndex((s) => s.id === beforeId);
  const lower = at === -1 ? (list[list.length - 1]?.position ?? null) : (list[at - 1]?.position ?? null);
  const upper = at === -1 ? null : (list[at]?.position ?? null);
  const position = keyBetween(lower, upper);
  const now = nowIso();
  await store({ op: "move_block", id: pageId, parentId: newParentPageId, position, at: now });
  await writeRevision(pageId, newParentPageId, { ...snapshotOfRow(row), parentId: newParentPageId, position }, false, now);
}

// Spec: BLK-4
/**
 * Moves a block (with what is nested in it) to the end of another page. Its
 * nested blocks' rows don't change, but each gets a revision on the new page,
 * so the old page reads as it was without them.
 */
export async function moveBlockToPage(blockId: string, targetPageId: string): Promise<void> {
  const row = await loadBlock(blockId);
  if (!row || row.deletedAt !== null || blockId === targetPageId) return;
  const position = await endPosition(targetPageId);
  const now = nowIso();
  await store({ op: "move_block", id: blockId, parentId: targetPageId, position, at: now });
  await writeRevision(blockId, targetPageId, { ...snapshotOfRow(row), parentId: targetPageId, position }, false, now);
  if (row.type === PAGE_TYPE) return;
  const nested = z.array(BlockRowSchema).parse(await store({ op: "nested_blocks", id: blockId }));
  for (const n of nested) await writeRevision(n.id, targetPageId, snapshotOfRow(n), false, now);
}

/** Deletes a page: it leaves the book, its revisions stay. */
export async function deletePage(pageId: string): Promise<void> {
  const row = await loadBlock(pageId);
  if (!row || row.deletedAt !== null) return;
  const now = nowIso();
  const parentPage = await pageOfBlock(pageId);
  await store({ op: "mark_deleted", id: pageId, at: now });
  await writeRevision(pageId, parentPage, snapshotOfRow(row), true, now);
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

// Spec: BOOK-6
/** Every revision of every block that was ever on the page, and of the page itself. */
export async function pageRevisions(pageId: string): Promise<RevisionRow[]> {
  return z.array(RevisionRowSchema).parse(await store({ op: "page_revisions", pageId }));
}
