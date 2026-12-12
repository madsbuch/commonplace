//! The book's queries (src/lib/book.ts decides; this reads and writes).

use super::models::*;
use super::json_text;
use crate::schema::{blocks, revisions};
use diesel::prelude::*;
use diesel::sql_types::Text;

/// A page is a block of this type.
pub const PAGE_TYPE: &str = "page";
/// The inline node a block's content holds for a link to a library item.
const LIBRARY_LINK: &str = "libraryLink";

/// Every live block, with its title when it's a page: the page tree's skeleton.
pub fn skeleton(c: &mut SqliteConnection) -> QueryResult<Vec<Skeleton>> {
    let rows: Vec<(String, String, Option<String>, String, Option<String>)> = blocks::table
        .filter(blocks::deleted_at.is_null())
        .select((blocks::id, blocks::type_, blocks::parent_id, blocks::position, json_text(blocks::props, "$.title")))
        .load(c)?;
    Ok(rows
        .into_iter()
        .map(|(id, type_, parent_id, position, title)| Skeleton {
            title: if type_ == PAGE_TYPE { title } else { None },
            id,
            type_,
            parent_id,
            position,
        })
        .collect())
}

/// One block's row, deleted or not.
pub fn block(c: &mut SqliteConnection, id: &str) -> QueryResult<Option<Block>> {
    blocks::table.find(id).select(Block::as_select()).first(c).optional()
}

/// Every live block nested in `id`, through blocks but not into pages; with `id` itself when `with_root`.
fn nested(c: &mut SqliteConnection, id: &str, with_root: bool) -> QueryResult<Vec<Block>> {
    // A walk down the tree: diesel's DSL has no recursive queries, so this is
    // SQL with typed binds and a typed row.
    diesel::sql_query(format!(
        "WITH RECURSIVE t(id, type) AS (
           SELECT id, type FROM blocks WHERE parent_id = ?1 AND deleted_at IS NULL
           UNION ALL
           SELECT b.id, b.type FROM blocks b JOIN t ON b.parent_id = t.id
           WHERE t.type != '{PAGE_TYPE}' AND b.deleted_at IS NULL
         )
         SELECT id, type AS type_, parent_id, position, props, content, created_at, updated_at, deleted_at
         FROM blocks WHERE id IN (SELECT id FROM t){}",
        if with_root { " OR id = ?1" } else { "" }
    ))
    .bind::<Text, _>(id)
    .load(c)
}

/// A page's row and every live block of its content (not its subpages' content).
pub fn page_rows(c: &mut SqliteConnection, page_id: &str) -> QueryResult<Vec<Block>> {
    nested(c, page_id, true)
}

/// Every live block nested in a block (not into pages).
pub fn nested_blocks(c: &mut SqliteConnection, id: &str) -> QueryResult<Vec<Block>> {
    nested(c, id, false)
}

/// Every page's props, deleted ones too: titles for links.
pub fn page_titles(c: &mut SqliteConnection) -> QueryResult<Vec<IdProps>> {
    blocks::table.filter(blocks::type_.eq(PAGE_TYPE)).select((blocks::id, blocks::props)).load(c)
}

/// The page a block is on: the nearest page above it.
pub fn page_of_block(c: &mut SqliteConnection, block_id: &str) -> QueryResult<Option<String>> {
    let rows: Vec<IdRow> = diesel::sql_query(format!(
        "WITH RECURSIVE up(id, parent_id, type) AS (
           SELECT id, parent_id, type FROM blocks WHERE id = ?1
           UNION ALL
           SELECT b.id, b.parent_id, b.type FROM blocks b JOIN up ON b.id = up.parent_id
           WHERE up.id = ?1 OR up.type != '{PAGE_TYPE}'
         )
         SELECT id FROM up WHERE type = '{PAGE_TYPE}' AND id != ?1 LIMIT 1"
    ))
    .bind::<Text, _>(block_id)
    .load(c)?;
    Ok(rows.into_iter().next().map(|r| r.id))
}

// Spec: LNK-5, LNK-6, QUOTE-3
/// Live blocks whose content or props (a quote's attribution) holds a link to
/// a library item and matches `like`, with the page each is on and whether
/// anything above it is deleted.
pub fn linking_blocks(c: &mut SqliteConnection, like: &str) -> QueryResult<Vec<LinkingBlock>> {
    diesel::sql_query(format!(
        "WITH RECURSIVE up(start, id, parent_id, type, dead, depth) AS (
           SELECT id, id, parent_id, type, 0, 0 FROM blocks
           WHERE deleted_at IS NULL AND type != '{PAGE_TYPE}'
             AND (
               (content LIKE '%\"{LIBRARY_LINK}\"%' AND content LIKE ?1 ESCAPE '\\')
               OR (props LIKE '%\"{LIBRARY_LINK}\"%' AND props LIKE ?1 ESCAPE '\\')
             )
           UNION ALL
           SELECT up.start, b.id, b.parent_id, b.type, b.deleted_at IS NOT NULL, up.depth + 1
           FROM blocks b JOIN up ON b.id = up.parent_id
           WHERE up.depth < 64
         )
         SELECT b.id, b.props, b.content,
           (SELECT u.id FROM up u WHERE u.start = b.id AND u.type = '{PAGE_TYPE}' ORDER BY u.depth LIMIT 1) AS page_id,
           (SELECT max(u.dead) FROM up u WHERE u.start = b.id) AS dead
         FROM blocks b WHERE b.id IN (SELECT start FROM up)"
    ))
    .bind::<Text, _>(like)
    .load(c)
}

/// Live pages whose title matches `like`, latest first.
pub fn pages_matching(c: &mut SqliteConnection, like: &str, limit: i64) -> QueryResult<Vec<IdProps>> {
    let title = || json_text(blocks::props, "$.title");
    let q = blocks::table
        .filter(blocks::type_.eq(PAGE_TYPE))
        .filter(blocks::deleted_at.is_null())
        .into_boxed();
    // A page without a title has the empty one: a pattern of `%`s alone matches it.
    let q = if like.chars().all(|ch| ch == '%') {
        q.filter(title().like(like).escape('\\').or(title().is_null()))
    } else {
        q.filter(title().like(like).escape('\\'))
    };
    q.order(blocks::updated_at.desc())
        .limit(limit)
        .select((blocks::id, blocks::props))
        .load(c)
}

/// Live blocks (not pages) whose content matches `like`, latest first.
pub fn blocks_matching(c: &mut SqliteConnection, like: &str, limit: i64) -> QueryResult<Vec<IdContent>> {
    blocks::table
        .filter(blocks::type_.ne(PAGE_TYPE))
        .filter(blocks::deleted_at.is_null())
        .filter(blocks::content.like(like).escape('\\'))
        .order(blocks::updated_at.desc())
        .limit(limit)
        .select((blocks::id, blocks::content))
        .load(c)
}

/// Records a block as it now is.
pub fn add_revision(c: &mut SqliteConnection, r: &Revision) -> QueryResult<usize> {
    diesel::insert_into(revisions::table).values(r).execute(c)
}

/// A block as it's written: everything but its timestamps.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockWrite {
    pub id: String,
    #[serde(rename = "type")]
    pub type_: String,
    pub parent_id: Option<String>,
    pub position: String,
    pub props: String,
    pub content: String,
}

/// Writes a block as it is now, alive (again).
pub fn upsert(c: &mut SqliteConnection, w: &BlockWrite, at: &str) -> QueryResult<usize> {
    diesel::insert_into(blocks::table)
        .values((
            blocks::id.eq(&w.id),
            blocks::type_.eq(&w.type_),
            blocks::parent_id.eq(&w.parent_id),
            blocks::position.eq(&w.position),
            blocks::props.eq(&w.props),
            blocks::content.eq(&w.content),
            blocks::created_at.eq(at),
            blocks::updated_at.eq(at),
            blocks::deleted_at.eq(None::<String>),
        ))
        .on_conflict(blocks::id)
        .do_update()
        .set((
            blocks::type_.eq(&w.type_),
            blocks::parent_id.eq(&w.parent_id),
            blocks::position.eq(&w.position),
            blocks::props.eq(&w.props),
            blocks::content.eq(&w.content),
            blocks::updated_at.eq(at),
            blocks::deleted_at.eq(None::<String>),
        ))
        .execute(c)
}

/// Marks a live block deleted.
pub fn mark_deleted(c: &mut SqliteConnection, id: &str, at: &str) -> QueryResult<usize> {
    diesel::update(blocks::table.find(id).filter(blocks::deleted_at.is_null()))
        .set((blocks::deleted_at.eq(at), blocks::updated_at.eq(at)))
        .execute(c)
}

/// The positions of `parent_id`'s live children (the top level's when None).
pub fn children(c: &mut SqliteConnection, parent_id: Option<&str>) -> QueryResult<Vec<IdPosition>> {
    let q = blocks::table.filter(blocks::deleted_at.is_null()).select((blocks::id, blocks::position)).into_boxed();
    match parent_id {
        Some(p) => q.filter(blocks::parent_id.eq(p)).load(c),
        None => q.filter(blocks::parent_id.is_null()).load(c),
    }
}

pub fn set_props(c: &mut SqliteConnection, id: &str, props: &str, at: &str) -> QueryResult<usize> {
    diesel::update(blocks::table.find(id)).set((blocks::props.eq(props), blocks::updated_at.eq(at))).execute(c)
}

/// Moves a block under `parent_id` at `position`.
pub fn move_to(c: &mut SqliteConnection, id: &str, parent_id: Option<&str>, position: &str, at: &str) -> QueryResult<usize> {
    diesel::update(blocks::table.find(id))
        .set((blocks::parent_id.eq(parent_id), blocks::position.eq(position), blocks::updated_at.eq(at)))
        .execute(c)
}

/// Every revision of every block that was ever on the page, and of the page itself.
pub fn page_revisions(c: &mut SqliteConnection, page_id: &str) -> QueryResult<Vec<Revision>> {
    let others = diesel::alias!(revisions as others);
    let on_page = others.filter(others.field(revisions::page_id).eq(page_id)).select(others.field(revisions::block_id)).distinct();
    revisions::table
        .filter(revisions::block_id.eq(page_id).or(revisions::block_id.eq_any(on_page)))
        .order((revisions::created_at, revisions::id))
        .select(Revision::as_select())
        .load(c)
}
