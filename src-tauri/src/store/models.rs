//! Rows as diesel reads and writes them. What the frontend gets back is the
//! row as JSON keyed by its columns' names, as SQL gave it before.

use crate::schema::*;
use diesel::prelude::*;
use diesel::sql_types::{BigInt, Nullable, Text};
use serde::{Deserialize, Serialize};

/// A block: a page, or a block of one (`blocks`).
#[derive(Debug, Clone, Queryable, Selectable, QueryableByName, Serialize)]
#[diesel(table_name = blocks, check_for_backend(diesel::sqlite::Sqlite))]
pub struct Block {
    pub id: String,
    #[serde(rename = "type")]
    pub type_: String,
    pub parent_id: Option<String>,
    pub position: String,
    pub props: String,
    pub content: String,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
}

/// A block as the page tree needs it: a page's title, nothing else of its props.
#[derive(Debug, Serialize)]
pub struct Skeleton {
    pub id: String,
    #[serde(rename = "type")]
    pub type_: String,
    pub parent_id: Option<String>,
    pub position: String,
    pub title: Option<String>,
}

#[derive(Debug, Queryable, Serialize)]
pub struct IdProps {
    pub id: String,
    pub props: String,
}

#[derive(Debug, Queryable, Serialize)]
pub struct IdContent {
    pub id: String,
    pub content: String,
}

#[derive(Debug, Queryable, Serialize)]
pub struct IdPosition {
    pub id: String,
    pub position: String,
}

/// A block that links to a library item, with the page it's on and whether anything above it is deleted.
#[derive(Debug, QueryableByName, Serialize)]
pub struct LinkingBlock {
    #[diesel(sql_type = Text)]
    pub id: String,
    #[diesel(sql_type = Text)]
    pub props: String,
    #[diesel(sql_type = Text)]
    pub content: String,
    #[diesel(sql_type = Nullable<Text>)]
    pub page_id: Option<String>,
    #[diesel(sql_type = BigInt)]
    pub dead: i64,
}

#[derive(Debug, QueryableByName)]
pub struct IdRow {
    #[diesel(sql_type = Text)]
    pub id: String,
}

/// One saved state of a block (`revisions`).
#[derive(Debug, Queryable, Selectable, Insertable, Serialize, Deserialize)]
#[diesel(table_name = revisions, check_for_backend(diesel::sqlite::Sqlite))]
#[serde(rename_all(deserialize = "camelCase"))]
pub struct Revision {
    pub id: String,
    pub block_id: String,
    pub page_id: Option<String>,
    #[serde(rename = "type")]
    pub type_: String,
    pub parent_id: Option<String>,
    pub position: String,
    pub props: String,
    pub content: String,
    pub deleted: i64,
    pub created_at: String,
}

/// A library item (`library_items`).
#[derive(Debug, Queryable, Selectable, Serialize)]
#[diesel(table_name = library_items, check_for_backend(diesel::sqlite::Sqlite))]
pub struct Item {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub authors: String,
    pub year: Option<i64>,
    pub filename: String,
    pub file_size: i64,
    pub pages: Option<i64>,
    pub added_at: String,
    pub updated_at: String,
    pub toc: Option<String>,
    pub arxiv_id: Option<String>,
    // Spec: LIB-41
    pub teaser: Option<String>,
}

/// A library item as it's added.
#[derive(Debug, Insertable, Deserialize)]
#[diesel(table_name = library_items)]
#[serde(rename_all = "camelCase")]
pub struct NewItem {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub authors: String,
    pub year: Option<i64>,
    pub filename: String,
    pub file_size: i64,
    pub pages: Option<i64>,
    pub toc: Option<String>,
    pub arxiv_id: Option<String>,
    pub added_at: String,
    pub updated_at: String,
}

/// A short line about an item.
#[derive(Debug, Queryable, Serialize)]
pub struct ItemLine {
    pub id: String,
    pub title: String,
    pub year: Option<i64>,
    pub kind: String,
}

/// A person or an institution: its name, and the record it was merged into.
#[derive(Debug, Queryable, Serialize)]
pub struct Named {
    pub id: String,
    pub name: String,
    pub merged_into: Option<String>,
}

#[derive(Debug, Queryable, Serialize)]
pub struct AuthorshipRow {
    pub id: String,
    pub item_id: String,
    pub person_id: String,
    pub position: i64,
}

#[derive(Debug, Queryable, Serialize)]
pub struct AffiliationRow {
    pub id: String,
    pub authorship_id: String,
    pub institution_id: String,
}

#[derive(Debug, Queryable, Serialize)]
pub struct PersonCount {
    pub person_id: String,
    pub n: i64,
}

#[derive(Debug, Queryable, Serialize)]
pub struct InstitutionCount {
    pub institution_id: String,
    pub n: i64,
}

/// A recording (`recordings`).
#[derive(Debug, Queryable, Selectable, Serialize)]
#[diesel(table_name = recordings, check_for_backend(diesel::sqlite::Sqlite))]
pub struct Recording {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub items: String,
    pub section: Option<String>,
    pub minutes: Option<i64>,
    pub voice: String,
    pub speech_model: String,
    pub status: String,
    pub progress: f64,
    pub error: Option<String>,
    pub script: Option<String>,
    pub chapters: Option<String>,
    pub duration_seconds: Option<f64>,
    pub device: String,
    pub created_at: String,
    pub updated_at: String,
    pub provenance: Option<String>,
}

/// A recording listed in the audio library, enriched with where and when it was last listened to.
#[derive(Debug, Serialize)]
pub struct RecordingListed {
    #[serde(flatten)]
    pub recording: Recording,
    pub last_listened_at: Option<String>,
    pub listening_position: Option<f64>,
    pub listening_piece: Option<String>,
}

#[derive(Debug, Queryable, Serialize)]
pub struct PieceSeconds {
    pub id: String,
    pub seconds: f64,
}

#[derive(Debug, Queryable, Serialize)]
pub struct Listening {
    pub position: f64,
    pub piece: Option<String>,
}

/// A Hacker News thread kept in the library (`threads`).
#[derive(Debug, Queryable, Selectable, Insertable, AsChangeset, Serialize, Deserialize)]
#[diesel(table_name = threads, check_for_backend(diesel::sqlite::Sqlite), treat_none_as_null = true)]
#[serde(rename_all(deserialize = "camelCase"))]
pub struct Thread {
    pub item_id: String,
    pub site: String,
    pub story_id: String,
    pub url: Option<String>,
    pub site_title: String,
    pub score: Option<i64>,
    pub comment_count: Option<i64>,
    pub checked_at: String,
}

/// A thread's story or one of its comments (`thread_comments`).
#[derive(Debug, Queryable, Selectable, Insertable, AsChangeset, Serialize, Deserialize)]
#[diesel(table_name = thread_comments, check_for_backend(diesel::sqlite::Sqlite), treat_none_as_null = true)]
#[serde(rename_all(deserialize = "camelCase"))]
pub struct Comment {
    pub id: String,
    pub item_id: String,
    pub source_id: String,
    pub parent_id: Option<String>,
    pub rank: i64,
    pub author: Option<String>,
    pub posted_at: Option<String>,
    pub text: Option<String>,
    pub gone: Option<String>,
    pub gone_at: Option<String>,
    pub first_seen_at: String,
    pub updated_at: String,
}

/// A text a comment had (`thread_comment_versions`).
#[derive(Debug, Insertable, Deserialize)]
#[diesel(table_name = thread_comment_versions)]
#[serde(rename_all = "camelCase")]
pub struct CommentText {
    pub id: String,
    pub comment_id: String,
    pub item_id: String,
    pub text: String,
    pub seen_at: String,
}

#[derive(Debug, Queryable, Serialize)]
pub struct SeenText {
    pub comment_id: String,
    pub text: String,
    pub seen_at: String,
}

#[derive(Debug, Queryable, Serialize)]
pub struct ChatSummary {
    pub id: String,
    pub title: String,
    pub updated_at: String,
}

#[derive(Debug, Queryable, Serialize)]
pub struct Chat {
    pub id: String,
    pub title: String,
    pub updated_at: String,
    pub messages: String,
}

#[derive(Debug, Queryable, Serialize)]
pub struct Memory {
    pub id: String,
    pub kind: String,
    pub text: String,
    pub created_at: String,
    pub updated_at: String,
}

/// A Lean block's verdict (`lean_checks`).
#[derive(Debug, Queryable, Selectable, Insertable, AsChangeset, Serialize)]
#[diesel(table_name = lean_checks, check_for_backend(diesel::sqlite::Sqlite))]
pub struct LeanCheck {
    pub block_id: String,
    pub source_hash: String,
    pub deps: String,
    pub status: String,
    pub messages: String,
    pub lean_version: String,
    pub device: String,
    pub checked_at: String,
}

#[derive(Debug, Queryable, Serialize)]
pub struct LeanBlock {
    pub id: String,
    pub name: Option<String>,
    pub source: Option<String>,
}

/// An entry of this device's log (`diagnostics`).
#[derive(Debug, Queryable, Serialize)]
pub struct DiagnosticEntry {
    pub id: i64,
    pub at: i64,
    pub level: String,
    pub source: String,
    pub message: String,
    pub details: Option<String>,
    pub screen: Option<String>,
}

#[derive(Debug, Insertable, Deserialize)]
#[diesel(table_name = diagnostics)]
pub struct NewDiagnostic {
    pub at: i64,
    pub level: String,
    pub source: String,
    pub message: String,
    pub details: Option<String>,
    pub screen: Option<String>,
}

/// The usage ledger summed per local day, feature and model.
#[derive(Debug, QueryableByName, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDay {
    #[diesel(sql_type = Text)]
    pub day: String,
    #[diesel(sql_type = Text)]
    pub feature: String,
    #[diesel(sql_type = Text)]
    pub model: String,
    #[diesel(sql_type = BigInt)]
    pub requests: i64,
    #[diesel(sql_type = BigInt)]
    pub prompt_tokens: i64,
    #[diesel(sql_type = BigInt)]
    pub completion_tokens: i64,
    #[diesel(sql_type = diesel::sql_types::Double)]
    pub cost_usd: f64,
}

/// A page pinned to the start page (`pins`).
#[derive(Debug, Queryable, Selectable, Serialize)]
#[diesel(table_name = pins, check_for_backend(diesel::sqlite::Sqlite))]
pub struct Pin {
    pub id: String,
    pub page_id: String,
    pub position: String,
    pub created_at: String,
}

/// When a page last changed: the latest revision of it or of a block on it.
#[derive(Debug, Serialize)]
pub struct PageChanged {
    pub page_id: String,
    pub changed_at: String,
}

/// The blocks touched on one local day.
#[derive(Debug, QueryableByName, Serialize)]
pub struct ContributionDay {
    #[diesel(sql_type = Text)]
    pub day: String,
    #[diesel(sql_type = BigInt)]
    pub count: i64,
}

// Spec: AUD-22
/// A chapter of a recording in its bar: how long it is (characters, or
/// seconds for a recording made before as one file) and how much is made.
#[derive(Debug, Serialize, PartialEq)]
pub struct ChapterMade {
    pub title: String,
    pub length: f64,
    /// 0 to 1; 1 only when all of it is made.
    pub made: f64,
}

/// A recording's chapters, as its bar shows them.
#[derive(Debug, Serialize, PartialEq)]
pub struct RecordingMade {
    pub recording_id: String,
    pub chapters: Vec<ChapterMade>,
}

/// A stroke of a drawing block's pen (`drawing_strokes`).
#[derive(Debug, Queryable, Selectable, Serialize)]
#[diesel(table_name = drawing_strokes, check_for_backend(diesel::sqlite::Sqlite))]
pub struct Stroke {
    pub id: String,
    pub block_id: String,
    pub points: String,
    pub width: f64,
    pub created_at: String,
}

/// A stroke as the frontend adds it.
#[derive(Debug, Insertable, Deserialize)]
#[diesel(table_name = drawing_strokes)]
#[serde(rename_all = "camelCase")]
pub struct NewStroke {
    pub id: String,
    pub block_id: String,
    pub points: String,
    pub width: f64,
    pub created_at: String,
}

/// A passage of a library item's text marked to revisit (`library_marks`).
#[derive(Debug, Queryable, Selectable, Insertable, Serialize, Deserialize)]
#[diesel(table_name = library_marks, check_for_backend(diesel::sqlite::Sqlite))]
#[serde(rename_all(deserialize = "camelCase"))]
pub struct LibraryMark {
    pub id: String,
    pub item_id: String,
    pub exact: String,
    pub prefix: String,
    pub suffix: String,
    pub note: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// A marked passage as the start page lists it, with its item's title.
#[derive(Debug, Serialize)]
pub struct ListedMark {
    #[serde(flatten)]
    pub mark: LibraryMark,
    pub item_title: String,
}
