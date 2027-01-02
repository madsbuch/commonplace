//! What the frontend reads and writes, as typed operations on the database
//! through diesel's query builder (`crate::schema`). The frontend sends a
//! [`Request`] (`store` in lib.rs) and gets its rows back as JSON keyed by
//! column, and the synced tables the request changed, so the screens showing
//! them refresh.
//!
//! The queries the builder can't say (walks up and down the block tree,
//! grouping by a local day) are SQL with typed binds and typed rows.

// Spec: keel.ENG-1

mod book;
pub(crate) mod drawing;
pub(crate) mod home;
pub(crate) mod library;
pub(crate) mod marks;
pub(crate) mod misc;
pub mod models;
pub(crate) mod search;

use crate::db::{self, Conn};
use crate::schema::{sync_rows, sync_state};
use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[diesel::declare_sql_function]
extern "SQL" {
    /// SQLite's `json_extract`, for a value that's text (or null).
    #[sql_name = "json_extract"]
    fn json_text(json: diesel::sql_types::Text, path: diesel::sql_types::Text) -> diesel::sql_types::Nullable<diesel::sql_types::Text>;
}

/// One thing the frontend asks of the database.
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum Request {
    // Settings
    Setting { key: String, device: bool },
    SetSetting { key: String, value: String, device: bool },
    DeleteSetting { key: String, device: bool },
    // The usage ledger
    AddUsage { usage: misc::Usage },
    UsageByDay,
    // Diagnostics
    AddDiagnostics { entries: Vec<models::NewDiagnostic> },
    TrimDiagnostics { before: i64, most: i64 },
    Diagnostics { failures_only: bool, limit: i64 },
    FailuresSince { since: i64 },
    EmptyDiagnostics,
    // Chats and memory
    Chats,
    Chat { id: String },
    AddChat { id: String, title: String, at: String },
    SaveChat { id: String, title: String, messages: String, at: String },
    DeleteChat { id: String },
    ChatVersion { id: String },
    Memory,
    AddMemory { id: String, kind: String, text: String, at: String },
    UpdateMemory { id: String, kind: String, text: String, at: String },
    DeleteMemory { id: String },
    // Lean
    LeanCheck { block_id: String },
    LeanBlocks,
    // The book
    Skeleton,
    Block { id: String },
    PageRows { page_id: String },
    NestedBlocks { id: String },
    PageTitles,
    PageOfBlock { block_id: String },
    LinkingBlocks { like: String },
    PagesMatching { like: String, limit: i64 },
    BlocksMatching { like: String, limit: i64 },
    AddRevision { revision: models::Revision },
    UpsertBlock { block: book::BlockWrite, at: String },
    MarkDeleted { id: String, at: String },
    Children { parent_id: Option<String> },
    SetProps { id: String, props: String, at: String },
    MoveBlock { id: String, parent_id: Option<String>, position: String, at: String },
    PageRevisions { page_id: String },
    // Library items
    Items,
    SearchItems { like: String, limit: i64 },
    Item { id: String },
    HasFile { item_id: String },
    SaveHtml { item_id: String, html: String, source_url: Option<String>, at: String },
    HasHtml { item_id: String },
    Html { item_id: String },
    ItemByArxiv { arxiv_id: String },
    ItemBySource { address: String },
    AddItem { item: models::NewItem },
    UpdateItem { id: String, details: library::Details, at: String },
    SetToc { id: String, toc: String },
    UpdateToc { id: String, toc: String, at: String },
    Retitle { id: String, title: String, was: String, at: String },
    RemoveItem { id: String },
    ItemLines { ids: Vec<String> },
    SetAuthorsLine { id: String, line: String },
    SetTeaser { id: String, teaser: String },
    // People and institutions
    People,
    Institutions,
    AddPerson { id: String, name: String, at: String },
    AddInstitution { id: String, name: String, at: String },
    RenamePerson { id: String, name: String, at: String },
    RenameInstitution { id: String, name: String, at: String },
    MergePerson { id: String, into: String, at: String },
    MergeInstitution { id: String, into: String, at: String },
    AuthorshipsOf { item_ids: Vec<String> },
    AffiliationsOf { authorship_ids: Vec<String> },
    RemoveAuthorships { item_id: String },
    AddAuthorship { id: String, item_id: String, person_id: String, position: i64, at: String },
    LastPosition { item_id: String },
    RemoveAuthorship { id: String },
    AddAffiliation { id: String, authorship_id: String, institution_id: String },
    RemoveAffiliation { id: String },
    ItemsOfPeople { person_ids: Vec<String> },
    ItemsOfInstitutions { institution_ids: Vec<String> },
    PeopleCounts,
    InstitutionCounts,
    // Recordings
    Recordings,
    Recording { id: String },
    AddRecording { recording: library::NewRecording },
    Revoice { id: String, voice: String, speech_model: String, at: String },
    RecordingFailed { id: String, error: String, at: String },
    RecordingWriting { id: String, at: String },
    SetProvenance { id: String, provenance: String },
    SetRecordingTitle { id: String, title: String },
    SetScript { id: String, script: String, at: String },
    RemoveRecording { id: String },
    HasRecordingFile { id: String },
    Pieces { id: String },
    RecordingsMade,
    Listening { id: String },
    SaveListening { id: String, position: f64, piece: Option<String>, at: String },
    // Library search and indexing (SRCH-1 to SRCH-5)
    SaveLibraryText { item_id: String, pages: String, at: String },
    LibraryText { item_id: String },
    ItemsMissingText,
    SaveLibraryEmbeddings { args: search::SaveEmbeddingsArgs },
    LibraryEmbeddingStates { model: String },
    LibrarySearchCoverage { model: String },
    SearchLibraryFts { query: String, kind: Option<String>, limit: i64 },
    SearchLibraryVectors { model: String, query: Vec<f32>, kind: Option<String>, limit: i64 },
    // Threads
    Thread { item_id: String },
    Comments { item_id: String },
    Texts { item_id: String },
    FindThread { site: String, story_id: String },
    AddTexts { rows: Vec<models::CommentText> },
    PutComments { rows: Vec<models::Comment> },
    PutThread { thread: models::Thread },
    // The start page
    Pins,
    Pin { id: String, page_id: String, position: String, at: String },
    Unpin { id: String },
    MovePin { id: String, position: String },
    PagesChanged { page_ids: Vec<String> },
    Contributions,
    // Drawings
    Strokes { block_id: String },
    AddStroke { stroke: models::NewStroke },
    EraseStrokes { ids: Vec<String>, at: String },
    UneraseStrokes { ids: Vec<String> },
    // Passages marked to revisit
    LibraryMarks { item_id: String },
    MarksToRevisit,
    MarkPassage { mark: models::LibraryMark },
    NoteMark { id: String, note: Option<String>, at: String },
    ClearMark { id: String },
}

fn json<T: Serialize>(v: T) -> QueryResult<Value> {
    serde_json::to_value(v).map_err(|e| diesel::result::Error::SerializationError(Box::new(e)))
}

/// Does what `r` asks; its answer as JSON.
pub fn handle(c: &mut Conn, r: Request) -> QueryResult<Value> {
    use Request as R;
    match r {
        R::Setting { key, device } => json(misc::setting(c, &key, device)?),
        R::Pins => json(home::pins_all(c)?),
        R::Pin { id, page_id, position, at } => json(home::pin(c, &id, &page_id, &position, &at)?),
        R::Unpin { id } => json(home::unpin(c, &id)?),
        R::MovePin { id, position } => json(home::move_pin(c, &id, &position)?),
        R::PagesChanged { page_ids } => json(home::pages_changed(c, &page_ids)?),
        R::Contributions => json(home::contributions(c)?),
        R::Strokes { block_id } => json(drawing::strokes(c, &block_id)?),
        R::AddStroke { stroke } => json(drawing::add_stroke(c, &stroke)?),
        R::EraseStrokes { ids, at } => json(drawing::erase_strokes(c, &ids, &at)?),
        R::UneraseStrokes { ids } => json(drawing::unerase_strokes(c, &ids)?),
        R::LibraryMarks { item_id } => json(marks::marks(c, &item_id)?),
        R::MarksToRevisit => json(marks::marks_to_revisit(c)?),
        R::MarkPassage { mark } => json(marks::mark_passage(c, &mark)?),
        R::NoteMark { id, note, at } => json(marks::note_mark(c, &id, note.as_deref(), &at)?),
        R::ClearMark { id } => json(marks::clear_mark(c, &id)?),
        R::SetSetting { key, value, device } => json(misc::set_setting(c, &key, &value, device)?),
        R::DeleteSetting { key, device } => json(misc::delete_setting(c, &key, device)?),
        R::AddUsage { usage } => json(misc::add_usage(c, &usage)?),
        R::UsageByDay => json(misc::usage_by_day(c)?),
        R::AddDiagnostics { entries } => json(misc::add_diagnostics(c, &entries)?),
        R::TrimDiagnostics { before, most } => json(misc::trim_diagnostics(c, before, most)?),
        R::Diagnostics { failures_only, limit } => json(misc::diagnostics_list(c, failures_only, limit)?),
        R::FailuresSince { since } => json(misc::failures_since(c, since)?),
        R::EmptyDiagnostics => json(misc::empty_diagnostics(c)?),
        R::Chats => json(misc::chats_all(c)?),
        R::Chat { id } => json(misc::chat(c, &id)?),
        R::AddChat { id, title, at } => json(misc::add_chat(c, &id, &title, &at)?),
        R::SaveChat { id, title, messages, at } => json(misc::save_chat(c, &id, &title, &messages, &at)?),
        R::DeleteChat { id } => json(misc::delete_chat(c, &id)?),
        R::ChatVersion { id } => json(misc::chat_version(c, &id)?),
        R::Memory => json(misc::memory_all(c)?),
        R::AddMemory { id, kind, text, at } => json(misc::add_memory(c, &id, &kind, &text, &at)?),
        R::UpdateMemory { id, kind, text, at } => json(misc::update_memory(c, &id, &kind, &text, &at)?),
        R::DeleteMemory { id } => json(misc::delete_memory(c, &id)?),
        R::LeanCheck { block_id } => json(misc::lean_check(c, &block_id)?),
        R::LeanBlocks => json(misc::lean_blocks(c)?),
        R::Skeleton => json(book::skeleton(c)?),
        R::Block { id } => json(book::block(c, &id)?),
        R::PageRows { page_id } => json(book::page_rows(c, &page_id)?),
        R::NestedBlocks { id } => json(book::nested_blocks(c, &id)?),
        R::PageTitles => json(book::page_titles(c)?),
        R::PageOfBlock { block_id } => json(book::page_of_block(c, &block_id)?),
        R::LinkingBlocks { like } => json(book::linking_blocks(c, &like)?),
        R::PagesMatching { like, limit } => json(book::pages_matching(c, &like, limit)?),
        R::BlocksMatching { like, limit } => json(book::blocks_matching(c, &like, limit)?),
        R::AddRevision { revision } => json(book::add_revision(c, &revision)?),
        R::UpsertBlock { block, at } => json(book::upsert(c, &block, &at)?),
        R::MarkDeleted { id, at } => json(book::mark_deleted(c, &id, &at)?),
        R::Children { parent_id } => json(book::children(c, parent_id.as_deref())?),
        R::SetProps { id, props, at } => json(book::set_props(c, &id, &props, &at)?),
        R::MoveBlock { id, parent_id, position, at } => json(book::move_to(c, &id, parent_id.as_deref(), &position, &at)?),
        R::PageRevisions { page_id } => json(book::page_revisions(c, &page_id)?),
        R::Items => json(library::items(c)?),
        R::SearchItems { like, limit } => json(library::search_items(c, &like, limit)?),
        R::Item { id } => json(library::item(c, &id)?),
        R::HasFile { item_id } => json(library::has_file(c, &item_id)?),
        R::SaveHtml { item_id, html, source_url, at } => json(library::save_html(c, &item_id, &html, source_url.as_deref(), &at)?),
        R::HasHtml { item_id } => json(library::has_html(c, &item_id)?),
        R::Html { item_id } => json(library::html(c, &item_id)?),
        R::ItemByArxiv { arxiv_id } => json(library::by_arxiv(c, &arxiv_id)?),
        R::ItemBySource { address } => json(library::by_source(c, &address)?),
        R::AddItem { item } => json(library::add_item(c, &item)?),
        R::UpdateItem { id, details, at } => json(library::update_item(c, &id, &details, &at)?),
        R::SetToc { id, toc } => json(library::set_toc(c, &id, &toc)?),
        R::UpdateToc { id, toc, at } => json(library::update_toc(c, &id, &toc, &at)?),
        R::Retitle { id, title, was, at } => json(library::retitle(c, &id, &title, &was, &at)?),
        R::RemoveItem { id } => json(library::remove_item(c, &id)?),
        R::ItemLines { ids } => json(library::item_lines(c, &ids)?),
        R::SetAuthorsLine { id, line } => json(library::set_authors_line(c, &id, &line)?),
        R::SetTeaser { id, teaser } => json(library::set_teaser(c, &id, &teaser)?),
        R::People => json(library::people_all(c)?),
        R::Institutions => json(library::institutions_all(c)?),
        R::AddPerson { id, name, at } => json(library::add_person(c, &id, &name, &at)?),
        R::AddInstitution { id, name, at } => json(library::add_institution(c, &id, &name, &at)?),
        R::RenamePerson { id, name, at } => json(library::rename_person(c, &id, &name, &at)?),
        R::RenameInstitution { id, name, at } => json(library::rename_institution(c, &id, &name, &at)?),
        R::MergePerson { id, into, at } => json(library::merge_person(c, &id, &into, &at)?),
        R::MergeInstitution { id, into, at } => json(library::merge_institution(c, &id, &into, &at)?),
        R::AuthorshipsOf { item_ids } => json(library::authorships_of(c, &item_ids)?),
        R::AffiliationsOf { authorship_ids } => json(library::affiliations_of(c, &authorship_ids)?),
        R::RemoveAuthorships { item_id } => json(library::remove_authorships(c, &item_id)?),
        R::AddAuthorship { id, item_id, person_id, position, at } => json(library::add_authorship(c, &id, &item_id, &person_id, position, &at)?),
        R::LastPosition { item_id } => json(library::last_position(c, &item_id)?),
        R::RemoveAuthorship { id } => json(library::remove_authorship(c, &id)?),
        R::AddAffiliation { id, authorship_id, institution_id } => json(library::add_affiliation(c, &id, &authorship_id, &institution_id)?),
        R::RemoveAffiliation { id } => json(library::remove_affiliation(c, &id)?),
        R::ItemsOfPeople { person_ids } => json(library::items_of_people(c, &person_ids)?),
        R::ItemsOfInstitutions { institution_ids } => json(library::items_of_institutions(c, &institution_ids)?),
        R::PeopleCounts => json(library::people_counts(c)?),
        R::InstitutionCounts => json(library::institution_counts(c)?),
        R::Recordings => json(library::recordings_all(c)?),
        R::Recording { id } => json(library::recording(c, &id)?),
        R::AddRecording { recording } => json(library::add_recording(c, &recording)?),
        R::Revoice { id, voice, speech_model, at } => json(library::revoice(c, &id, &voice, &speech_model, &at)?),
        R::RecordingFailed { id, error, at } => json(library::recording_failed(c, &id, &error, &at)?),
        R::RecordingWriting { id, at } => json(library::recording_writing(c, &id, &at)?),
        R::SetProvenance { id, provenance } => json(library::set_provenance(c, &id, &provenance)?),
        R::SetRecordingTitle { id, title } => json(library::set_recording_title(c, &id, &title)?),
        R::SetScript { id, script, at } => json(library::set_script(c, &id, &script, &at)?),
        R::RemoveRecording { id } => json(library::remove_recording(c, &id)?),
        R::HasRecordingFile { id } => json(library::has_recording_file(c, &id)?),
        R::Pieces { id } => json(library::pieces(c, &id)?),
        R::RecordingsMade => json(library::recordings_made(c)?),
        R::Listening { id } => json(library::listening_at(c, &id)?),
        R::SaveListening { id, position, piece, at } => json(library::save_listening(c, &id, position, piece.as_deref(), &at)?),
        R::SaveLibraryText { item_id, pages, at } => json(search::save_library_text(c, &item_id, &pages, &at)?),
        R::LibraryText { item_id } => json(search::get_library_text(c, &item_id)?),
        R::ItemsMissingText => json(search::items_missing_text(c)?),
        R::SaveLibraryEmbeddings { args } => json(search::save_library_embeddings(c, &args)?),
        R::LibraryEmbeddingStates { model } => json(search::library_embedding_states(c, &model)?),
        R::LibrarySearchCoverage { model } => json(search::search_coverage(c, &model)?),
        R::SearchLibraryFts { query, kind, limit } => json(search::search_library_fts(c, &query, kind.as_deref(), limit)?),
        R::SearchLibraryVectors { model, query, kind, limit } => json(search::search_library_vectors(c, &model, &query, kind.as_deref(), limit)?),
        R::Thread { item_id } => json(library::thread(c, &item_id)?),
        R::Comments { item_id } => json(library::comments(c, &item_id)?),
        R::Texts { item_id } => json(library::texts(c, &item_id)?),
        R::FindThread { site, story_id } => json(library::find_thread(c, &site, &story_id)?),
        R::AddTexts { rows } => json(library::add_texts(c, &rows)?),
        R::PutComments { rows } => json(library::put_comments(c, &rows)?),
        R::PutThread { thread } => json(library::put_thread(c, &thread)?),
    }
}

/// A request's answer, and the synced tables it changed.
#[derive(Debug, Serialize)]
pub struct Answer {
    pub value: Value,
    pub changed: Vec<String>,
}

/// The change counter the sync triggers bump for every real change to a synced table.
fn seq(c: &mut Conn) -> QueryResult<Option<i64>> {
    sync_state::table.find(1).select(sync_state::seq).first(c).optional()
}

impl Request {
    /// Whether handling this request may write to the database (including
    /// device-local tables like the FTS5 index). Write requests use
    /// `BEGIN IMMEDIATE` so SQLite's `busy_timeout` queues concurrent writers
    /// instead of failing immediately on a read→write lock upgrade deadlock.
    fn writes(&self) -> bool {
        use Request as R;
        match self {
            R::Setting { .. }
            | R::UsageByDay
            | R::Diagnostics { .. }
            | R::FailuresSince { .. }
            | R::Chats
            | R::Chat { .. }
            | R::ChatVersion { .. }
            | R::Memory
            | R::LeanCheck { .. }
            | R::LeanBlocks
            | R::Skeleton
            | R::Block { .. }
            | R::PageRows { .. }
            | R::NestedBlocks { .. }
            | R::PageTitles
            | R::PageOfBlock { .. }
            | R::LinkingBlocks { .. }
            | R::PagesMatching { .. }
            | R::BlocksMatching { .. }
            | R::Children { .. }
            | R::PageRevisions { .. }
            | R::Items
            | R::SearchItems { .. }
            | R::Item { .. }
            | R::HasFile { .. }
            | R::HasHtml { .. }
            | R::Html { .. }
            | R::ItemByArxiv { .. }
            | R::ItemBySource { .. }
            | R::ItemLines { .. }
            | R::People
            | R::Institutions
            | R::AuthorshipsOf { .. }
            | R::AffiliationsOf { .. }
            | R::LastPosition { .. }
            | R::ItemsOfPeople { .. }
            | R::ItemsOfInstitutions { .. }
            | R::PeopleCounts
            | R::InstitutionCounts
            | R::Recordings
            | R::Recording { .. }
            | R::HasRecordingFile { .. }
            | R::Pieces { .. }
            | R::RecordingsMade
            | R::Listening { .. }
            | R::LibraryText { .. }
            | R::ItemsMissingText
            | R::LibraryEmbeddingStates { .. }
            | R::LibrarySearchCoverage { .. }
            | R::SearchLibraryVectors { .. }
            | R::Thread { .. }
            | R::Comments { .. }
            | R::Texts { .. }
            | R::FindThread { .. }
            | R::Pins
            | R::Strokes { .. }
            | R::LibraryMarks { .. }
            | R::MarksToRevisit
            | R::PagesChanged { .. }
            | R::Contributions => false,

            R::SetSetting { .. }
            | R::DeleteSetting { .. }
            | R::AddUsage { .. }
            | R::AddDiagnostics { .. }
            | R::TrimDiagnostics { .. }
            | R::EmptyDiagnostics
            | R::AddChat { .. }
            | R::SaveChat { .. }
            | R::DeleteChat { .. }
            | R::AddMemory { .. }
            | R::UpdateMemory { .. }
            | R::DeleteMemory { .. }
            | R::AddRevision { .. }
            | R::UpsertBlock { .. }
            | R::MarkDeleted { .. }
            | R::SetProps { .. }
            | R::MoveBlock { .. }
            | R::SaveHtml { .. }
            | R::AddItem { .. }
            | R::UpdateItem { .. }
            | R::SetToc { .. }
            | R::UpdateToc { .. }
            | R::Retitle { .. }
            | R::RemoveItem { .. }
            | R::SetAuthorsLine { .. }
            | R::SetTeaser { .. }
            | R::AddPerson { .. }
            | R::AddInstitution { .. }
            | R::RenamePerson { .. }
            | R::RenameInstitution { .. }
            | R::MergePerson { .. }
            | R::MergeInstitution { .. }
            | R::RemoveAuthorships { .. }
            | R::AddAuthorship { .. }
            | R::RemoveAuthorship { .. }
            | R::AddAffiliation { .. }
            | R::RemoveAffiliation { .. }
            | R::AddRecording { .. }
            | R::Revoice { .. }
            | R::RecordingFailed { .. }
            | R::RecordingWriting { .. }
            | R::SetProvenance { .. }
            | R::SetRecordingTitle { .. }
            | R::SetScript { .. }
            | R::RemoveRecording { .. }
            | R::SaveListening { .. }
            | R::SaveLibraryText { .. }
            | R::SaveLibraryEmbeddings { .. }
            | R::SearchLibraryFts { .. }
            | R::AddTexts { .. }
            | R::PutComments { .. }
            | R::PutThread { .. }
            | R::Pin { .. }
            | R::Unpin { .. }
            | R::MovePin { .. }
            | R::AddStroke { .. }
            | R::EraseStrokes { .. }
            | R::UneraseStrokes { .. }
            | R::MarkPassage { .. }
            | R::NoteMark { .. }
            | R::ClearMark { .. } => true,
        }
    }
}

/// Does what `r` asks in one transaction, and says which synced tables changed.
pub fn run(c: &mut Conn, r: Request) -> db::Result<Answer> {
    if !r.writes() {
        return db::transaction(c, |c| {
            let value = handle(c, r).map_err(|e| e.to_string())?;
            Ok(Answer { value, changed: Vec::new() })
        });
    }
    db::immediate(c, |c| {
        let before = seq(c).map_err(|e| e.to_string())?;
        let value = handle(c, r).map_err(|e| e.to_string())?;
        let changed = match before {
            Some(before) if seq(c).map_err(|e| e.to_string())? > Some(before) => sync_rows::table
                .filter(sync_rows::seq.gt(before))
                .select(sync_rows::tbl)
                .distinct()
                .load(c)
                .map_err(|e| e.to_string())?,
            _ => Vec::new(),
        };
        Ok(Answer { value, changed })
    })
}

#[cfg(feature = "store-server")]
/// Answers requests read from `input`, a JSON line each (`{"id": n, "request": …}`),
/// with a line each on `output`: what the browser checks run the store through.
pub fn serve(c: &mut Conn, input: impl std::io::BufRead, mut output: impl std::io::Write) -> std::io::Result<()> {
    #[derive(Deserialize)]
    struct Line {
        id: u64,
        request: Value,
    }
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Line>(&line) {
            Err(e) => serde_json::json!({ "id": null, "err": e.to_string() }),
            Ok(Line { id, request }) => match serde_json::from_value::<Request>(request).map_err(|e| e.to_string()).and_then(|r| run(c, r)) {
                Ok(answer) => serde_json::json!({ "id": id, "ok": answer }),
                Err(e) => serde_json::json!({ "id": id, "err": e }),
            },
        };
        writeln!(output, "{reply}")?;
        output.flush()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
