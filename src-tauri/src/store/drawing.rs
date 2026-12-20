//! What a drawing block's sheet reads and writes: its strokes, a row each
//! (`drawing_strokes`), never removed; erasing marks them.

use super::models::{NewStroke, Stroke};
use crate::schema::drawing_strokes;
use diesel::prelude::*;
use diesel::SqliteConnection;

// Spec: DRAW-2
/// A drawing's strokes not erased, in the order they were drawn.
pub fn strokes(c: &mut SqliteConnection, block_id: &str) -> QueryResult<Vec<Stroke>> {
    drawing_strokes::table
        .filter(drawing_strokes::block_id.eq(block_id))
        .filter(drawing_strokes::erased_at.is_null())
        .order((drawing_strokes::created_at, drawing_strokes::id))
        .select(Stroke::as_select())
        .load(c)
}

// Spec: DRAW-2
/// Adds a stroke. Its id is made where it was drawn, so adding it again is the same row.
pub fn add_stroke(c: &mut SqliteConnection, stroke: &NewStroke) -> QueryResult<usize> {
    diesel::insert_into(drawing_strokes::table)
        .values(stroke)
        .on_conflict(drawing_strokes::id)
        .do_nothing()
        .execute(c)
}

// Spec: DRAW-4, DRAW-5
/// Erases strokes (undoing one drawn is erasing it too): marked, not removed.
pub fn erase_strokes(c: &mut SqliteConnection, ids: &[String], at: &str) -> QueryResult<usize> {
    diesel::update(drawing_strokes::table.filter(drawing_strokes::id.eq_any(ids)).filter(drawing_strokes::erased_at.is_null()))
        .set(drawing_strokes::erased_at.eq(at))
        .execute(c)
}

// Spec: DRAW-5
/// Brings erased strokes back (undoing an erase, or redoing what was drawn).
pub fn unerase_strokes(c: &mut SqliteConnection, ids: &[String]) -> QueryResult<usize> {
    diesel::update(drawing_strokes::table.filter(drawing_strokes::id.eq_any(ids)).filter(drawing_strokes::erased_at.is_not_null()))
        .set(drawing_strokes::erased_at.eq(None::<String>))
        .execute(c)
}
