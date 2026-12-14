//! What the start page reads and writes: pinned pages, when pages last
//! changed, and the book's contributions per local day.

use super::models::{ContributionDay, PageChanged, Pin};
use crate::schema::{pins, revisions};
use diesel::dsl::max;
use diesel::prelude::*;
use diesel::SqliteConnection;
use std::collections::HashMap;

// Spec: HOME-4, HOME-5
/// The pinned pages, in the author's order.
pub fn pins_all(c: &mut SqliteConnection) -> QueryResult<Vec<Pin>> {
    pins::table.order((pins::position, pins::id)).select(Pin::as_select()).load(c)
}

/// Pins a page. The id is derived from the page's, so pinning it again (here
/// or on another device) is the same row: one already there stays as it is.
pub fn pin(c: &mut SqliteConnection, id: &str, page_id: &str, position: &str, at: &str) -> QueryResult<usize> {
    diesel::insert_into(pins::table)
        .values((pins::id.eq(id), pins::page_id.eq(page_id), pins::position.eq(position), pins::created_at.eq(at)))
        .on_conflict(pins::id)
        .do_nothing()
        .execute(c)
}

pub fn unpin(c: &mut SqliteConnection, id: &str) -> QueryResult<usize> {
    diesel::delete(pins::table.find(id)).execute(c)
}

pub fn move_pin(c: &mut SqliteConnection, id: &str, position: &str) -> QueryResult<usize> {
    diesel::update(pins::table.find(id)).set(pins::position.eq(position)).execute(c)
}

// Spec: HOME-2, HOME-4
/// When each of `page_ids` last changed: its own latest revision (its title)
/// or the latest of a block on it, whichever is later. Pages never changed
/// are left out.
pub fn pages_changed(c: &mut SqliteConnection, page_ids: &[String]) -> QueryResult<Vec<PageChanged>> {
    let on: Vec<(Option<String>, Option<String>)> = revisions::table
        .filter(revisions::page_id.eq_any(page_ids))
        .group_by(revisions::page_id)
        .select((revisions::page_id, max(revisions::created_at)))
        .load(c)?;
    let own: Vec<(String, Option<String>)> = revisions::table
        .filter(revisions::block_id.eq_any(page_ids))
        .group_by(revisions::block_id)
        .select((revisions::block_id, max(revisions::created_at)))
        .load(c)?;
    let mut latest: HashMap<String, String> = HashMap::new();
    for (page, at) in on.into_iter().filter_map(|(p, at)| Some((p?, at?))).chain(own.into_iter().filter_map(|(p, at)| Some((p, at?)))) {
        let e = latest.entry(page).or_insert_with(|| at.clone());
        if at > *e {
            *e = at;
        }
    }
    let mut out: Vec<PageChanged> = latest.into_iter().map(|(page_id, changed_at)| PageChanged { page_id, changed_at }).collect();
    out.sort_by(|a, b| a.page_id.cmp(&b.page_id));
    Ok(out)
}

// Spec: HOME-6
/// The book's contributions per local day, oldest first: the blocks touched
/// that day, each once. The local day is SQLite's `date(…, 'localtime')`,
/// which the DSL can't group by: SQL with a typed row.
pub fn contributions(c: &mut SqliteConnection) -> QueryResult<Vec<ContributionDay>> {
    diesel::sql_query(
        "SELECT date(created_at, 'localtime') AS day, count(DISTINCT block_id) AS count
         FROM revisions
         GROUP BY day
         ORDER BY day",
    )
    .load(c)
}
