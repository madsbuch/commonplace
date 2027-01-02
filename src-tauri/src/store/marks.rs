//! Passages of the library's texts marked to revisit (`library_marks`): what
//! an item's text shows marked, and what the start page lists.

use super::models::{LibraryMark, ListedMark};
use crate::schema::{library_items, library_marks};
use diesel::prelude::*;
use diesel::SqliteConnection;
use std::collections::HashMap;

// Spec: LIB-47
/// An item's marked passages, oldest first.
pub fn marks(c: &mut SqliteConnection, item_id: &str) -> QueryResult<Vec<LibraryMark>> {
    library_marks::table
        .filter(library_marks::item_id.eq(item_id))
        .order((library_marks::created_at, library_marks::id))
        .select(LibraryMark::as_select())
        .load(c)
}

// Spec: HOME-9
/// Every marked passage whose item is still there, the latest changed first.
pub fn marks_to_revisit(c: &mut SqliteConnection) -> QueryResult<Vec<ListedMark>> {
    let marks: Vec<LibraryMark> = library_marks::table
        .order((library_marks::updated_at.desc(), library_marks::id))
        .select(LibraryMark::as_select())
        .load(c)?;
    let ids: Vec<&str> = marks.iter().map(|m| m.item_id.as_str()).collect();
    let titles: HashMap<String, String> = library_items::table
        .filter(library_items::id.eq_any(&ids))
        .select((library_items::id, library_items::title))
        .load::<(String, String)>(c)?
        .into_iter()
        .collect();
    Ok(marks
        .into_iter()
        .filter_map(|mark| {
            let item_title = titles.get(&mark.item_id)?.clone();
            Some(ListedMark { mark, item_title })
        })
        .collect())
}

// Spec: LIB-47
/// Marks a passage. Its id is made where it was marked, so marking it again is the same row.
pub fn mark_passage(c: &mut SqliteConnection, mark: &LibraryMark) -> QueryResult<usize> {
    diesel::insert_into(library_marks::table).values(mark).on_conflict(library_marks::id).do_nothing().execute(c)
}

// Spec: LIB-47
/// Writes a mark's note (none clears it), when it differs.
pub fn note_mark(c: &mut SqliteConnection, id: &str, note: Option<&str>, at: &str) -> QueryResult<usize> {
    diesel::update(library_marks::table.find(id).filter(library_marks::note.is_not(note)))
        .set((library_marks::note.eq(note), library_marks::updated_at.eq(at)))
        .execute(c)
}

// Spec: LIB-47
/// Clears a mark.
pub fn clear_mark(c: &mut SqliteConnection, id: &str) -> QueryResult<usize> {
    diesel::delete(library_marks::table.find(id)).execute(c)
}
