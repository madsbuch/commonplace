//! The library's queries: items, their HTML versions, authors and
//! institutions, recordings and threads (src/lib/library.ts, people.ts,
//! audio.ts and threads.ts decide; this reads and writes).

use super::models::*;
use crate::schema::*;
use diesel::prelude::*;
use std::collections::HashMap;

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

/// Every item, newest first.
pub fn items(c: &mut SqliteConnection) -> QueryResult<Vec<Item>> {
    library_items::table.order(library_items::added_at.desc()).select(Item::as_select()).load(c)
}

/// Items whose title or authors match `like`, newest first.
pub fn search_items(c: &mut SqliteConnection, like: &str, limit: i64) -> QueryResult<Vec<Item>> {
    library_items::table
        .filter(library_items::title.like(like).escape('\\').or(library_items::authors.like(like).escape('\\')))
        .order(library_items::added_at.desc())
        .limit(limit.max(1))
        .select(Item::as_select())
        .load(c)
}

pub fn item(c: &mut SqliteConnection, id: &str) -> QueryResult<Option<Item>> {
    library_items::table.find(id).select(Item::as_select()).first(c).optional()
}

pub fn has_file(c: &mut SqliteConnection, item_id: &str) -> QueryResult<bool> {
    diesel::select(diesel::dsl::exists(library_files::table.find(item_id))).get_result(c)
}

pub fn save_html(c: &mut SqliteConnection, item_id: &str, html: &str, source_url: Option<&str>, at: &str) -> QueryResult<usize> {
    diesel::insert_into(library_html::table)
        .values((
            library_html::item_id.eq(item_id),
            library_html::html.eq(html),
            library_html::source_url.eq(source_url),
            library_html::fetched_at.eq(at),
        ))
        .on_conflict(library_html::item_id)
        .do_update()
        .set((library_html::html.eq(html), library_html::source_url.eq(source_url), library_html::fetched_at.eq(at)))
        .execute(c)
}

pub fn has_html(c: &mut SqliteConnection, item_id: &str) -> QueryResult<bool> {
    diesel::select(diesel::dsl::exists(library_html::table.find(item_id))).get_result(c)
}

pub fn html(c: &mut SqliteConnection, item_id: &str) -> QueryResult<Option<String>> {
    library_html::table.find(item_id).select(library_html::html).first(c).optional()
}

/// The item that came from arXiv as `arxiv_id`.
pub fn by_arxiv(c: &mut SqliteConnection, arxiv_id: &str) -> QueryResult<Option<String>> {
    library_items::table.filter(library_items::arxiv_id.eq(arxiv_id)).select(library_items::id).first(c).optional()
}

/// The item whose HTML version was read at `address`.
pub fn by_source(c: &mut SqliteConnection, address: &str) -> QueryResult<Option<String>> {
    library_html::table
        .inner_join(library_items::table.on(library_items::id.eq(library_html::item_id)))
        .filter(library_html::source_url.eq(address))
        .select(library_items::id)
        .first(c)
        .optional()
}

pub fn add_item(c: &mut SqliteConnection, item: &NewItem) -> QueryResult<usize> {
    diesel::insert_into(library_items::table).values(item).execute(c)
}

/// An item's details, as the author or the model gave them.
#[derive(Debug, serde::Deserialize)]
pub struct Details {
    pub kind: String,
    pub title: String,
    pub authors: String,
    pub year: Option<i64>,
}

pub fn update_item(c: &mut SqliteConnection, id: &str, d: &Details, at: &str) -> QueryResult<usize> {
    diesel::update(library_items::table.find(id))
        .set((
            library_items::kind.eq(&d.kind),
            library_items::title.eq(&d.title),
            library_items::authors.eq(&d.authors),
            library_items::year.eq(d.year),
            library_items::updated_at.eq(at),
        ))
        .execute(c)
}

/// Stores a table of contents an item doesn't have yet.
pub fn set_toc(c: &mut SqliteConnection, id: &str, toc: &str) -> QueryResult<usize> {
    diesel::update(library_items::table.find(id).filter(library_items::toc.is_null())).set(library_items::toc.eq(toc)).execute(c)
}

/// Replaces an item's table of contents and updates `updated_at` so search and sync pick it up.
pub fn update_toc(c: &mut SqliteConnection, id: &str, toc: &str, at: &str) -> QueryResult<usize> {
    diesel::update(library_items::table.find(id))
        .set((library_items::toc.eq(toc), library_items::updated_at.eq(at)))
        .execute(c)
}

/// Renames an item, if its title is still `was`.
pub fn retitle(c: &mut SqliteConnection, id: &str, title: &str, was: &str, at: &str) -> QueryResult<usize> {
    diesel::update(library_items::table.find(id).filter(library_items::title.eq(was)))
        .set((library_items::title.eq(title), library_items::updated_at.eq(at)))
        .execute(c)
}

// Spec: LIB-8
/// An item and what's kept with it: its PDF or EPUB, its HTML version, extracted text, embeddings, a thread's comments.
pub fn remove_item(c: &mut SqliteConnection, id: &str) -> QueryResult<()> {
    diesel::delete(library_files::table.find(id)).execute(c)?;
    diesel::delete(library_epubs::table.find(id)).execute(c)?;
    diesel::delete(library_html::table.find(id)).execute(c)?;
    diesel::delete(library_text::table.find(id)).execute(c)?;
    diesel::delete(library_embeddings::table.find(id)).execute(c)?;
    super::search::remove_indexed_item(c, id)?;
    diesel::delete(thread_comment_versions::table.filter(thread_comment_versions::item_id.eq(id))).execute(c)?;
    diesel::delete(thread_comments::table.filter(thread_comments::item_id.eq(id))).execute(c)?;
    diesel::delete(threads::table.find(id)).execute(c)?;
    diesel::delete(library_marks::table.filter(library_marks::item_id.eq(id))).execute(c)?;
    diesel::delete(library_items::table.find(id)).execute(c)?;
    Ok(())
}

/// Short lines about items, latest year first.
pub fn item_lines(c: &mut SqliteConnection, ids: &[String]) -> QueryResult<Vec<ItemLine>> {
    let mut lines: Vec<ItemLine> = library_items::table
        .filter(library_items::id.eq_any(ids))
        .select((library_items::id, library_items::title, library_items::year, library_items::kind))
        .load(c)?;
    lines.sort_by(|a, b| b.year.unwrap_or(0).cmp(&a.year.unwrap_or(0)).then_with(|| a.title.cmp(&b.title)));
    Ok(lines)
}

/// Sets an item's line of authors, when it differs.
pub fn set_authors_line(c: &mut SqliteConnection, id: &str, line: &str) -> QueryResult<usize> {
    diesel::update(library_items::table.find(id).filter(library_items::authors.ne(line))).set(library_items::authors.eq(line)).execute(c)
}

// ---------------------------------------------------------------------------
// People and institutions
// ---------------------------------------------------------------------------

pub fn people_all(c: &mut SqliteConnection) -> QueryResult<Vec<Named>> {
    people::table.select((people::id, people::name, people::merged_into)).load(c)
}

pub fn institutions_all(c: &mut SqliteConnection) -> QueryResult<Vec<Named>> {
    institutions::table.select((institutions::id, institutions::name, institutions::merged_into)).load(c)
}

pub fn add_person(c: &mut SqliteConnection, id: &str, name: &str, at: &str) -> QueryResult<usize> {
    diesel::insert_into(people::table)
        .values((people::id.eq(id), people::name.eq(name), people::merged_into.eq(None::<String>), people::created_at.eq(at), people::updated_at.eq(at)))
        .execute(c)
}

pub fn add_institution(c: &mut SqliteConnection, id: &str, name: &str, at: &str) -> QueryResult<usize> {
    diesel::insert_into(institutions::table)
        .values((
            institutions::id.eq(id),
            institutions::name.eq(name),
            institutions::merged_into.eq(None::<String>),
            institutions::created_at.eq(at),
            institutions::updated_at.eq(at),
        ))
        .execute(c)
}

/// Renames a person, when the name differs.
pub fn rename_person(c: &mut SqliteConnection, id: &str, name: &str, at: &str) -> QueryResult<usize> {
    diesel::update(people::table.find(id).filter(people::name.ne(name))).set((people::name.eq(name), people::updated_at.eq(at))).execute(c)
}

pub fn rename_institution(c: &mut SqliteConnection, id: &str, name: &str, at: &str) -> QueryResult<usize> {
    diesel::update(institutions::table.find(id).filter(institutions::name.ne(name)))
        .set((institutions::name.eq(name), institutions::updated_at.eq(at)))
        .execute(c)
}

pub fn merge_person(c: &mut SqliteConnection, id: &str, into: &str, at: &str) -> QueryResult<usize> {
    diesel::update(people::table.find(id)).set((people::merged_into.eq(into), people::updated_at.eq(at))).execute(c)
}

pub fn merge_institution(c: &mut SqliteConnection, id: &str, into: &str, at: &str) -> QueryResult<usize> {
    diesel::update(institutions::table.find(id))
        .set((institutions::merged_into.eq(into), institutions::updated_at.eq(at)))
        .execute(c)
}

/// The authorships of items, in order.
pub fn authorships_of(c: &mut SqliteConnection, item_ids: &[String]) -> QueryResult<Vec<AuthorshipRow>> {
    authorships::table
        .filter(authorships::item_id.eq_any(item_ids))
        .order((authorships::position, authorships::id))
        .select((authorships::id, authorships::item_id, authorships::person_id, authorships::position))
        .load(c)
}

pub fn affiliations_of(c: &mut SqliteConnection, authorship_ids: &[String]) -> QueryResult<Vec<AffiliationRow>> {
    affiliations::table
        .filter(affiliations::authorship_id.eq_any(authorship_ids))
        .order(affiliations::id)
        .select((affiliations::id, affiliations::authorship_id, affiliations::institution_id))
        .load(c)
}

/// An item's authorships, and their affiliations.
pub fn remove_authorships(c: &mut SqliteConnection, item_id: &str) -> QueryResult<()> {
    let ships = authorships::table.filter(authorships::item_id.eq(item_id)).select(authorships::id);
    diesel::delete(affiliations::table.filter(affiliations::authorship_id.eq_any(ships))).execute(c)?;
    diesel::delete(authorships::table.filter(authorships::item_id.eq(item_id))).execute(c)?;
    Ok(())
}

pub fn add_authorship(c: &mut SqliteConnection, id: &str, item_id: &str, person_id: &str, position: i64, at: &str) -> QueryResult<usize> {
    diesel::insert_into(authorships::table)
        .values((
            authorships::id.eq(id),
            authorships::item_id.eq(item_id),
            authorships::person_id.eq(person_id),
            authorships::position.eq(position),
            authorships::created_at.eq(at),
        ))
        .execute(c)
}

/// The last position among an item's authors.
pub fn last_position(c: &mut SqliteConnection, item_id: &str) -> QueryResult<Option<i64>> {
    authorships::table.filter(authorships::item_id.eq(item_id)).select(diesel::dsl::max(authorships::position)).first(c)
}

/// An authorship, and its affiliations.
pub fn remove_authorship(c: &mut SqliteConnection, id: &str) -> QueryResult<()> {
    diesel::delete(affiliations::table.filter(affiliations::authorship_id.eq(id))).execute(c)?;
    diesel::delete(authorships::table.find(id)).execute(c)?;
    Ok(())
}

pub fn add_affiliation(c: &mut SqliteConnection, id: &str, authorship_id: &str, institution_id: &str) -> QueryResult<usize> {
    diesel::insert_into(affiliations::table)
        .values((affiliations::id.eq(id), affiliations::authorship_id.eq(authorship_id), affiliations::institution_id.eq(institution_id)))
        .execute(c)
}

pub fn remove_affiliation(c: &mut SqliteConnection, id: &str) -> QueryResult<usize> {
    diesel::delete(affiliations::table.find(id)).execute(c)
}

/// The items any of these people wrote.
pub fn items_of_people(c: &mut SqliteConnection, person_ids: &[String]) -> QueryResult<Vec<String>> {
    authorships::table.filter(authorships::person_id.eq_any(person_ids)).select(authorships::item_id).distinct().load(c)
}

/// The items with an author from any of these institutions.
pub fn items_of_institutions(c: &mut SqliteConnection, institution_ids: &[String]) -> QueryResult<Vec<String>> {
    affiliations::table
        .inner_join(authorships::table.on(authorships::id.eq(affiliations::authorship_id)))
        .filter(affiliations::institution_id.eq_any(institution_ids))
        .select(authorships::item_id)
        .distinct()
        .load(c)
}

/// How many items each person wrote.
pub fn people_counts(c: &mut SqliteConnection) -> QueryResult<Vec<PersonCount>> {
    authorships::table
        .group_by(authorships::person_id)
        .select((authorships::person_id, diesel::dsl::count(authorships::item_id).aggregate_distinct()))
        .load(c)
}

/// How many items have an author from each institution.
pub fn institution_counts(c: &mut SqliteConnection) -> QueryResult<Vec<InstitutionCount>> {
    affiliations::table
        .inner_join(authorships::table.on(authorships::id.eq(affiliations::authorship_id)))
        .group_by(affiliations::institution_id)
        .select((affiliations::institution_id, diesel::dsl::count(authorships::item_id).aggregate_distinct()))
        .load(c)
}

// ---------------------------------------------------------------------------
// Recordings
// ---------------------------------------------------------------------------

// Spec: AUD-1
/// Every recording, ordered by most recently listened (falling back to most recently updated/created).
pub fn recordings_all(c: &mut SqliteConnection) -> QueryResult<Vec<RecordingListed>> {
    let recs: Vec<Recording> = recordings::table.select(Recording::as_select()).load(c)?;
    let heard: HashMap<String, (f64, Option<String>, String)> = listening::table
        .select((listening::recording_id, listening::position, listening::piece, listening::updated_at))
        .load::<(String, f64, Option<String>, String)>(c)?
        .into_iter()
        .map(|(id, pos, piece, at)| (id, (pos, piece, at)))
        .collect();
    let mut out: Vec<RecordingListed> = recs
        .into_iter()
        .map(|recording| {
            let (listening_position, listening_piece, last_listened_at) = match heard.get(&recording.id) {
                Some((pos, piece, at)) => (Some(*pos), piece.clone(), Some(at.clone())),
                None => (None, None, None),
            };
            RecordingListed {
                recording,
                last_listened_at,
                listening_position,
                listening_piece,
            }
        })
        .collect();
    out.sort_by(|a, b| {
        let ka = a.last_listened_at.as_deref().unwrap_or(&a.recording.updated_at);
        let kb = b.last_listened_at.as_deref().unwrap_or(&b.recording.updated_at);
        kb.cmp(ka).then_with(|| b.recording.created_at.cmp(&a.recording.created_at))
    });
    Ok(out)
}

pub fn recording(c: &mut SqliteConnection, id: &str) -> QueryResult<Option<Recording>> {
    recordings::table.find(id).select(Recording::as_select()).first(c).optional()
}

/// A recording as it's started.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewRecording {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub items: String,
    pub minutes: Option<i64>,
    pub voice: String,
    pub speech_model: String,
    pub device: String,
    pub at: String,
}

/// Starts a recording, unless it's there already.
pub fn add_recording(c: &mut SqliteConnection, r: &NewRecording) -> QueryResult<usize> {
    diesel::insert_or_ignore_into(recordings::table)
        .values((
            recordings::id.eq(&r.id),
            recordings::kind.eq(&r.kind),
            recordings::title.eq(&r.title),
            recordings::items.eq(&r.items),
            recordings::section.eq(None::<String>),
            recordings::minutes.eq(r.minutes),
            recordings::voice.eq(&r.voice),
            recordings::speech_model.eq(&r.speech_model),
            recordings::status.eq("writing"),
            recordings::progress.eq(0.0),
            recordings::device.eq(&r.device),
            recordings::created_at.eq(&r.at),
            recordings::updated_at.eq(&r.at),
        ))
        .execute(c)
}

/// A recording read again in another voice: its pieces go, its text stays.
pub fn revoice(c: &mut SqliteConnection, id: &str, voice: &str, speech_model: &str, at: &str) -> QueryResult<()> {
    diesel::delete(recording_pieces::table.filter(recording_pieces::recording_id.eq(id))).execute(c)?;
    diesel::update(recordings::table.find(id))
        .set((
            recordings::voice.eq(voice),
            recordings::speech_model.eq(speech_model),
            recordings::status.eq("listening"),
            recordings::progress.eq(0.0),
            recordings::error.eq(None::<String>),
            recordings::updated_at.eq(at),
        ))
        .execute(c)?;
    Ok(())
}

pub fn recording_failed(c: &mut SqliteConnection, id: &str, error: &str, at: &str) -> QueryResult<usize> {
    diesel::update(recordings::table.find(id))
        .set((recordings::status.eq("failed"), recordings::error.eq(error), recordings::updated_at.eq(at)))
        .execute(c)
}

pub fn recording_writing(c: &mut SqliteConnection, id: &str, at: &str) -> QueryResult<usize> {
    diesel::update(recordings::table.find(id))
        .set((recordings::status.eq("writing"), recordings::error.eq(None::<String>), recordings::updated_at.eq(at)))
        .execute(c)
}

pub fn set_provenance(c: &mut SqliteConnection, id: &str, provenance: &str) -> QueryResult<usize> {
    diesel::update(recordings::table.find(id)).set(recordings::provenance.eq(provenance)).execute(c)
}

pub fn set_recording_title(c: &mut SqliteConnection, id: &str, title: &str) -> QueryResult<usize> {
    diesel::update(recordings::table.find(id)).set(recordings::title.eq(title)).execute(c)
}

/// A recording's script is written: it's listened to from here.
pub fn set_script(c: &mut SqliteConnection, id: &str, script: &str, at: &str) -> QueryResult<usize> {
    diesel::update(recordings::table.find(id))
        .set((recordings::script.eq(script), recordings::status.eq("listening"), recordings::progress.eq(0.0), recordings::updated_at.eq(at)))
        .execute(c)
}

/// A recording and everything made of it.
pub fn remove_recording(c: &mut SqliteConnection, id: &str) -> QueryResult<()> {
    diesel::delete(recording_pieces::table.filter(recording_pieces::recording_id.eq(id))).execute(c)?;
    diesel::delete(recording_files::table.find(id)).execute(c)?;
    diesel::delete(listening::table.find(id)).execute(c)?;
    diesel::delete(recordings::table.find(id)).execute(c)?;
    Ok(())
}

pub fn has_recording_file(c: &mut SqliteConnection, id: &str) -> QueryResult<bool> {
    diesel::select(diesel::dsl::exists(recording_files::table.find(id))).get_result(c)
}

/// A recording's pieces in its timeline (not those kept aside), and how long each is.
pub fn pieces(c: &mut SqliteConnection, id: &str) -> QueryResult<Vec<PieceSeconds>> {
    recording_pieces::table
        .filter(recording_pieces::recording_id.eq(id))
        .filter(recording_pieces::chapter.ge(0))
        .select((recording_pieces::id, recording_pieces::seconds))
        .load(c)
}

// Spec: AUD-22
/// How much of each chapter of every recording is made: a chapter as long
/// as its text (what's written of it, else its source), made as far as its
/// passages are; a recording made before as one file is all made, its
/// chapters as long as they play.
pub fn recordings_made(c: &mut SqliteConnection) -> QueryResult<Vec<RecordingMade>> {
    let recs: Vec<(String, Option<String>, Option<String>, Option<f64>)> = recordings::table
        .select((recordings::id, recordings::script, recordings::chapters, recordings::duration_seconds))
        .load(c)?;
    let mut made: HashMap<String, std::collections::HashSet<(i64, i64, i64)>> = HashMap::new();
    for (rec, chapter, chunk, passage) in recording_pieces::table
        .filter(recording_pieces::chapter.ge(0))
        .select((recording_pieces::recording_id, recording_pieces::chapter, recording_pieces::chunk, recording_pieces::passage))
        .load::<(String, i64, i64, i64)>(c)?
    {
        made.entry(rec).or_default().insert((chapter, chunk, passage));
    }
    let none = std::collections::HashSet::new();
    Ok(recs
        .into_iter()
        .map(|(id, script, chapters, duration)| {
            let chapters = match duration {
                Some(total) => one_file_chapters(chapters.as_deref(), total),
                None => script
                    .as_deref()
                    .and_then(|s| serde_json::from_str::<crate::audio::plan::Script>(s).ok())
                    .map(|script| chapters_made(&script, made.get(&id).unwrap_or(&none)))
                    .unwrap_or_default(),
            };
            RecordingMade { recording_id: id, chapters }
        })
        .collect())
}

/// A script's chapters, each as long as its text and made as far as its passages are.
pub(crate) fn chapters_made(script: &crate::audio::plan::Script, made: &std::collections::HashSet<(i64, i64, i64)>) -> Vec<ChapterMade> {
    let index = |n: usize| i64::try_from(n).unwrap_or(i64::MAX);
    script
        .chapters
        .iter()
        .enumerate()
        .map(|(c, chapter)| {
            let (mut length, mut done, mut all) = (0usize, 0usize, true);
            for (k, chunk) in chapter.chunks().iter().enumerate() {
                match &chunk.passages {
                    Some(passages) => {
                        for (p, text) in passages.iter().enumerate() {
                            let n = text.chars().count();
                            length += n;
                            if made.contains(&(index(c), index(k), index(p))) {
                                done += n;
                            } else {
                                all = false;
                            }
                        }
                    }
                    None => {
                        length += chunk.source.as_deref().map_or(0, |s| s.chars().count());
                        all = false;
                    }
                }
            }
            let made = if all { 1.0 } else if length > 0 { (done as f64 / length as f64).min(0.99) } else { 0.0 };
            ChapterMade { title: chapter.title.clone(), length: length as f64, made }
        })
        .collect()
}

/// A recording made as one file: its chapters, as long as they play, all made.
fn one_file_chapters(chapters: Option<&str>, total: f64) -> Vec<ChapterMade> {
    #[derive(serde::Deserialize)]
    struct Start {
        title: String,
        start: f64,
    }
    let starts: Vec<Start> = chapters.and_then(|s| serde_json::from_str(s).ok()).unwrap_or_default();
    if starts.is_empty() {
        return vec![ChapterMade { title: String::new(), length: total, made: 1.0 }];
    }
    starts
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let end = starts.get(i + 1).map_or(total, |n| n.start);
            ChapterMade { title: s.title.clone(), length: (end - s.start).max(0.0), made: 1.0 }
        })
        .collect()
}

// Spec: LIB-41
/// Keeps an item's line for the list ("" where its text gives none).
pub fn set_teaser(c: &mut SqliteConnection, id: &str, teaser: &str) -> QueryResult<usize> {
    diesel::update(library_items::table.find(id)).set(library_items::teaser.eq(teaser)).execute(c)
}

pub fn listening_at(c: &mut SqliteConnection, id: &str) -> QueryResult<Option<Listening>> {
    listening::table.find(id).select((listening::position, listening::piece)).first(c).optional()
}

pub fn save_listening(c: &mut SqliteConnection, id: &str, position: f64, piece: Option<&str>, at: &str) -> QueryResult<usize> {
    diesel::insert_into(listening::table)
        .values((listening::recording_id.eq(id), listening::position.eq(position), listening::piece.eq(piece), listening::updated_at.eq(at)))
        .on_conflict(listening::recording_id)
        .do_update()
        .set((listening::position.eq(position), listening::piece.eq(piece), listening::updated_at.eq(at)))
        .execute(c)
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

pub fn thread(c: &mut SqliteConnection, item_id: &str) -> QueryResult<Option<Thread>> {
    threads::table.find(item_id).select(Thread::as_select()).first(c).optional()
}

pub fn comments(c: &mut SqliteConnection, item_id: &str) -> QueryResult<Vec<Comment>> {
    thread_comments::table.filter(thread_comments::item_id.eq(item_id)).select(Comment::as_select()).load(c)
}

pub fn texts(c: &mut SqliteConnection, item_id: &str) -> QueryResult<Vec<SeenText>> {
    thread_comment_versions::table
        .filter(thread_comment_versions::item_id.eq(item_id))
        .select((thread_comment_versions::comment_id, thread_comment_versions::text, thread_comment_versions::seen_at))
        .load(c)
}

/// The item that keeps the thread of `story_id` on `site`.
pub fn find_thread(c: &mut SqliteConnection, site: &str, story_id: &str) -> QueryResult<Option<String>> {
    threads::table
        .inner_join(library_items::table.on(library_items::id.eq(threads::item_id)))
        .filter(threads::site.eq(site))
        .filter(threads::story_id.eq(story_id))
        .select(threads::item_id)
        .first(c)
        .optional()
}

/// Texts comments had, each once.
pub fn add_texts(c: &mut SqliteConnection, rows: &[CommentText]) -> QueryResult<()> {
    for r in rows {
        diesel::insert_into(thread_comment_versions::table).values(r).on_conflict(thread_comment_versions::id).do_nothing().execute(c)?;
    }
    Ok(())
}

/// Comments as they now are.
pub fn put_comments(c: &mut SqliteConnection, rows: &[Comment]) -> QueryResult<()> {
    for r in rows {
        diesel::insert_into(thread_comments::table).values(r).on_conflict(thread_comments::id).do_update().set(r).execute(c)?;
    }
    Ok(())
}

pub fn put_thread(c: &mut SqliteConnection, t: &Thread) -> QueryResult<usize> {
    diesel::insert_into(threads::table).values(t).on_conflict(threads::item_id).do_update().set(t).execute(c)
}
