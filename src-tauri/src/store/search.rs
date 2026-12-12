//! Full-text (FTS5) and compact semantic vector search for the library
//! (SRCH-1 to SRCH-5).
//!
//! `library_fts` is device-local (never synced) and lazily kept in sync with
//! `library_items`, `library_text`, `library_html`, `thread_comments` and
//! `institutions` whenever `sync_state.seq` advances. `library_text` (PDF pages
//! extracted by computers) and `library_embeddings` (quantized int8 passage
//! vectors computed by computers) are synced tables read here.

use base64::Engine as _;
use diesel::prelude::*;
use diesel::sql_types::{BigInt, Double, Text};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use std::collections::{HashMap, HashSet};

use crate::schema::*;

/// Device setting recording the `(device_id, seq)` stamp the local FTS5 index reflects.
const FTS_STAMP_KEY: &str = "library_fts_stamp";

fn invalid_data(msg: impl Into<String>) -> diesel::result::Error {
    diesel::result::Error::DeserializationError(Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, msg.into())))
}

// ---------------------------------------------------------------------------
// Extracted PDF text (`library_text`, synced)
// ---------------------------------------------------------------------------

// Spec: SRCH-3
pub fn save_library_text(c: &mut SqliteConnection, item_id: &str, pages: &str, at: &str) -> QueryResult<usize> {
    diesel::insert_into(library_text::table)
        .values((
            library_text::item_id.eq(item_id),
            library_text::pages.eq(pages),
            library_text::extracted_at.eq(at),
        ))
        .on_conflict(library_text::item_id)
        .do_update()
        .set((library_text::pages.eq(pages), library_text::extracted_at.eq(at)))
        .execute(c)
}

pub fn get_library_text(c: &mut SqliteConnection, item_id: &str) -> QueryResult<Option<String>> {
    library_text::table.find(item_id).select(library_text::pages).first(c).optional()
}

#[derive(Debug, QueryableByName)]
struct IdOnly {
    #[diesel(sql_type = Text)]
    id: String,
}

// Spec: SRCH-3
/// Library items that have a PDF file on this device but no extracted page text yet, newest first.
pub fn items_missing_text(c: &mut SqliteConnection) -> QueryResult<Vec<String>> {
    let rows: Vec<IdOnly> = diesel::sql_query(
        "SELECT i.id AS id
         FROM library_items i
         JOIN library_files f ON f.item_id = i.id
         LEFT JOIN library_text t ON t.item_id = i.id
         WHERE t.item_id IS NULL
         ORDER BY i.added_at DESC",
    )
    .load(c)?;
    Ok(rows.into_iter().map(|r| r.id).collect())
}

// ---------------------------------------------------------------------------
// Semantic embeddings (`library_embeddings`, synced)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingState {
    pub item_id: String,
    pub content_hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchCoverage {
    pub total_items: i64,
    pub pdf_items: i64,
    pub pdf_text_items: i64,
    pub embedded_items: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveEmbeddingsArgs {
    pub item_id: String,
    pub model: String,
    pub content_hash: String,
    pub dims: i64,
    pub chunks: String,
    pub vectors_b64: String,
    pub at: String,
}

// Spec: SRCH-4, SRCH-5
pub fn save_library_embeddings(c: &mut SqliteConnection, args: &SaveEmbeddingsArgs) -> QueryResult<usize> {
    if args.dims <= 0 || args.dims > 4096 {
        return Err(invalid_data(format!("invalid embedding dimension: {}", args.dims)));
    }
    let vectors = base64::engine::general_purpose::STANDARD
        .decode(args.vectors_b64.trim())
        .map_err(|e| invalid_data(format!("invalid embedding vectors: {e}")))?;
    let stride = 4usize + args.dims as usize;
    if vectors.len() % stride != 0 {
        return Err(invalid_data("embedding vector length doesn't match dims"));
    }
    diesel::insert_into(library_embeddings::table)
        .values((
            library_embeddings::item_id.eq(&args.item_id),
            library_embeddings::model.eq(&args.model),
            library_embeddings::content_hash.eq(&args.content_hash),
            library_embeddings::dims.eq(args.dims),
            library_embeddings::chunks.eq(&args.chunks),
            library_embeddings::vectors.eq(&vectors),
            library_embeddings::updated_at.eq(&args.at),
        ))
        .on_conflict(library_embeddings::item_id)
        .do_update()
        .set((
            library_embeddings::model.eq(&args.model),
            library_embeddings::content_hash.eq(&args.content_hash),
            library_embeddings::dims.eq(args.dims),
            library_embeddings::chunks.eq(&args.chunks),
            library_embeddings::vectors.eq(&vectors),
            library_embeddings::updated_at.eq(&args.at),
        ))
        .execute(c)
}

pub fn library_embedding_states(c: &mut SqliteConnection, model: &str) -> QueryResult<Vec<EmbeddingState>> {
    let rows: Vec<(String, String)> = library_embeddings::table
        .filter(library_embeddings::model.eq(model))
        .select((library_embeddings::item_id, library_embeddings::content_hash))
        .load(c)?;
    Ok(rows
        .into_iter()
        .map(|(item_id, content_hash)| EmbeddingState { item_id, content_hash })
        .collect())
}

#[derive(Debug, QueryableByName)]
struct CountRow {
    #[diesel(sql_type = BigInt)]
    n: i64,
}

// Spec: SRCH-7
pub fn search_coverage(c: &mut SqliteConnection, model: &str) -> QueryResult<SearchCoverage> {
    let total_items: i64 = library_items::table.count().get_result(c)?;
    let pdf_items = diesel::sql_query(
        "SELECT count(*) AS n FROM library_items i JOIN library_files f ON f.item_id = i.id",
    )
    .load::<CountRow>(c)?
    .into_iter()
    .next()
    .map_or(0, |r| r.n);
    let pdf_text_items = diesel::sql_query(
        "SELECT count(*) AS n FROM library_items i JOIN library_text t ON t.item_id = i.id",
    )
    .load::<CountRow>(c)?
    .into_iter()
    .next()
    .map_or(0, |r| r.n);
    let embedded_items = diesel::sql_query(
        "SELECT count(*) AS n FROM library_items i JOIN library_embeddings e ON e.item_id = i.id WHERE e.model = ?1",
    )
    .bind::<Text, _>(model)
    .load::<CountRow>(c)?
    .into_iter()
    .next()
    .map_or(0, |r| r.n);
    Ok(SearchCoverage { total_items, pdf_items, pdf_text_items, embedded_items })
}

// ---------------------------------------------------------------------------
// FTS5 indexing (local per device, lazily kept fresh on `sync_state.seq`)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct TocNode {
    #[serde(default)]
    title: String,
    #[serde(default)]
    children: Vec<TocNode>,
}

fn flatten_toc(toc_json: &str) -> String {
    let Ok(nodes) = serde_json::from_str::<Vec<TocNode>>(toc_json) else {
        return String::new();
    };
    fn walk(nodes: &[TocNode], out: &mut Vec<String>) {
        for n in nodes {
            let t = n.title.trim();
            if !t.is_empty() {
                out.push(t.to_string());
            }
            walk(&n.children, out);
        }
    }
    let mut out = Vec::new();
    walk(&nodes, &mut out);
    out.join(" · ")
}

fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '&' {
            out.push(ch);
            continue;
        }
        let mut ent = String::new();
        let mut closed = false;
        while let Some(&next) = chars.peek() {
            if next == ';' {
                chars.next();
                closed = true;
                break;
            }
            if next.is_whitespace() || next == '&' || ent.len() > 10 {
                break;
            }
            ent.push(next);
            chars.next();
        }
        if !closed {
            out.push('&');
            out.push_str(&ent);
            continue;
        }
        let decoded = match ent.as_str() {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            "ndash" => Some('–'),
            "mdash" => Some('—'),
            _ if ent.starts_with("#x") || ent.starts_with("#X") => u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32),
            _ if ent.starts_with('#') => ent[1..].parse::<u32>().ok().and_then(char::from_u32),
            _ => None,
        };
        if let Some(c) = decoded {
            out.push(c);
        } else {
            out.push('&');
            out.push_str(&ent);
            out.push(';');
        }
    }
    out
}

fn collapse_ws(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = true;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

/// Extracts an attribute value (`id="..."` or `alttext='...'`) from an HTML tag's inner text.
fn attr_value(tag_inner: &str, name: &str) -> Option<String> {
    let lower = tag_inner.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let needle = name.as_bytes();
    let mut i = 0;
    while i + needle.len() < bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let before_ok = i == 0 || bytes[i - 1].is_ascii_whitespace();
            let mut j = i + needle.len();
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if before_ok && j < bytes.len() && bytes[j] == b'=' {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j >= bytes.len() {
                    return None;
                }
                let rest = tag_inner.get(j..)?;
                let mut chars = rest.chars();
                let first = chars.next()?;
                if first == '"' || first == '\'' {
                    let val: String = chars.take_while(|&c| c != first).collect();
                    return Some(decode_entities(&val));
                }
                let val: String = std::iter::once(first)
                    .chain(chars.take_while(|c| !c.is_whitespace() && *c != '/'))
                    .collect();
                return Some(decode_entities(&val));
            }
        }
        i += 1;
    }
    None
}

fn tag_name(tag_inner: &str) -> (bool, String) {
    let trimmed = tag_inner.trim();
    let (closing, rest) = match trimmed.strip_prefix('/') {
        Some(r) => (true, r.trim_start()),
        None => (false, trimmed),
    };
    let name: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == ':')
        .collect::<String>()
        .to_ascii_lowercase();
    (closing, name)
}

fn is_block_tag(name: &str) -> bool {
    matches!(
        name,
        "p" | "div" | "li" | "tr" | "td" | "th" | "br" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "section" | "article" | "blockquote" | "pre" | "figcaption"
    )
}

fn is_heading_tag(name: &str) -> bool {
    matches!(name, "h1" | "h2" | "h3" | "h4" | "h5" | "h6")
}

/// Strips HTML tags and entities to plain text (for Hacker News comments, etc.).
pub(crate) fn strip_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len() / 2);
    let mut in_tag = false;
    let mut skip_depth: usize = 0;
    let mut tag = String::new();
    for ch in html.chars() {
        if in_tag {
            if ch == '>' {
                in_tag = false;
                let (closing, name) = tag_name(&tag);
                if matches!(name.as_str(), "script" | "style" | "noscript") {
                    if closing {
                        skip_depth = skip_depth.saturating_sub(1);
                    } else if !tag.trim_end().ends_with('/') {
                        skip_depth += 1;
                    }
                } else if skip_depth == 0 && is_block_tag(&name) {
                    out.push(' ');
                }
                tag.clear();
            } else if tag.len() < 512 {
                tag.push(ch);
            }
        } else if ch == '<' {
            in_tag = true;
            tag.clear();
        } else if skip_depth == 0 {
            out.push(ch);
        }
    }
    collapse_ws(&decode_entities(&out))
}

#[derive(Debug, PartialEq)]
pub(crate) struct HtmlSection {
    pub anchor: String,
    pub label: String,
    pub text: String,
}

/// Splits an item's HTML version into searchable sections keyed by their DOM `id`.
pub(crate) fn extract_html_sections(html: &str) -> Vec<HtmlSection> {
    let mut sections: Vec<HtmlSection> = Vec::new();
    let mut cur_anchor = String::new();
    let mut cur_label = String::new();
    let mut cur_text = String::new();
    let mut in_tag = false;
    let mut tag = String::new();
    let mut skip_depth: usize = 0;
    let mut in_heading = false;
    let mut heading_buf = String::new();

    let flush = |sections: &mut Vec<HtmlSection>, anchor: &str, label: &str, text: &mut String| {
        let cleaned = collapse_ws(&decode_entities(text));
        text.clear();
        if !cleaned.is_empty() {
            sections.push(HtmlSection {
                anchor: anchor.to_string(),
                label: collapse_ws(label),
                text: cleaned,
            });
        }
    };

    for ch in html.chars() {
        if in_tag {
            if ch == '>' {
                in_tag = false;
                let (closing, name) = tag_name(&tag);
                if matches!(name.as_str(), "script" | "style" | "noscript") {
                    if closing {
                        skip_depth = skip_depth.saturating_sub(1);
                    } else if !tag.trim_end().ends_with('/') {
                        skip_depth += 1;
                    }
                } else if skip_depth == 0 {
                    if !closing && name == "section" {
                        if let Some(id) = attr_value(&tag, "id").filter(|s| !s.is_empty()) {
                            flush(&mut sections, &cur_anchor, &cur_label, &mut cur_text);
                            cur_anchor = id;
                            cur_label.clear();
                        }
                    } else if !closing && is_heading_tag(&name) {
                        if let Some(id) = attr_value(&tag, "id").filter(|s| !s.is_empty()) {
                            flush(&mut sections, &cur_anchor, &cur_label, &mut cur_text);
                            cur_anchor = id;
                            cur_label.clear();
                        }
                        in_heading = true;
                        heading_buf.clear();
                        cur_text.push(' ');
                    } else if closing && is_heading_tag(&name) {
                        in_heading = false;
                        if cur_label.is_empty() {
                            cur_label = collapse_ws(&decode_entities(&heading_buf));
                        }
                        heading_buf.clear();
                        cur_text.push(' ');
                    } else if !closing && name == "math" {
                        if let Some(tex) = attr_value(&tag, "alttext").filter(|s| !s.is_empty()) {
                            cur_text.push(' ');
                            cur_text.push_str(&tex);
                            cur_text.push(' ');
                        }
                    } else if is_block_tag(&name) {
                        cur_text.push(' ');
                    }
                }
                tag.clear();
            } else if tag.len() < 4096 {
                tag.push(ch);
            }
        } else if ch == '<' {
            in_tag = true;
            tag.clear();
        } else if skip_depth == 0 {
            cur_text.push(ch);
            if in_heading {
                heading_buf.push(ch);
            }
        }
    }
    flush(&mut sections, &cur_anchor, &cur_label, &mut cur_text);
    sections
}

fn current_sync_stamp(c: &mut SqliteConnection) -> QueryResult<Option<String>> {
    let state: Option<(String, i64)> = sync_state::table
        .find(1)
        .select((sync_state::device_id, sync_state::seq))
        .first(c)
        .optional()?;
    Ok(state.map(|(dev, seq)| format!("{dev}:{seq}")))
}

fn insert_fts_row(c: &mut SqliteConnection, item_id: &str, loc: &str, label: &str, title: &str, body: &str) -> QueryResult<usize> {
    diesel::sql_query("INSERT INTO library_fts (item_id, loc, label, title, body) VALUES (?1, ?2, ?3, ?4, ?5)")
        .bind::<Text, _>(item_id)
        .bind::<Text, _>(loc)
        .bind::<Text, _>(label)
        .bind::<Text, _>(title)
        .bind::<Text, _>(body)
        .execute(c)
}

fn delete_fts_item(c: &mut SqliteConnection, item_id: &str) -> QueryResult<()> {
    diesel::sql_query("DELETE FROM library_fts WHERE item_id = ?1").bind::<Text, _>(item_id).execute(c)?;
    diesel::delete(library_index_state::table.find(item_id)).execute(c)?;
    Ok(())
}

/// Removes an item from the local FTS5 index when deleted via `store::library::remove_item`.
pub fn remove_indexed_item(c: &mut SqliteConnection, item_id: &str) -> QueryResult<()> {
    delete_fts_item(c, item_id)
}

/// Brings the device-local `library_fts` index up to date with any local or synced library changes.
pub fn ensure_fts_fresh(c: &mut SqliteConnection) -> QueryResult<()> {
    let stamp = current_sync_stamp(c)?;
    if let Some(ref cur) = stamp {
        let prev: Option<String> = device_settings::table
            .find(FTS_STAMP_KEY)
            .select(device_settings::value)
            .first(c)
            .optional()?;
        if prev.as_deref() == Some(cur.as_str()) {
            return Ok(());
        }
    }

    let items: Vec<(String, String, String, String, Option<i64>, Option<String>, Option<String>, String)> = library_items::table
        .select((
            library_items::id,
            library_items::kind,
            library_items::title,
            library_items::authors,
            library_items::year,
            library_items::toc,
            library_items::arxiv_id,
            library_items::updated_at,
        ))
        .load(c)?;

    let text_dates: HashMap<String, String> = library_text::table
        .select((library_text::item_id, library_text::extracted_at))
        .load::<(String, String)>(c)?
        .into_iter()
        .collect();

    let html_dates: HashMap<String, String> = library_html::table
        .select((library_html::item_id, library_html::fetched_at))
        .load::<(String, String)>(c)?
        .into_iter()
        .collect();

    let thread_dates: HashMap<String, String> = threads::table
        .select((threads::item_id, threads::checked_at))
        .load::<(String, String)>(c)?
        .into_iter()
        .collect();

    #[derive(Debug, QueryableByName)]
    struct ItemInst {
        #[diesel(sql_type = Text)]
        item_id: String,
        #[diesel(sql_type = Text)]
        name: String,
    }
    let inst_pairs: Vec<ItemInst> = diesel::sql_query(
        "SELECT s.item_id AS item_id, inst.name AS name
         FROM affiliations a
         JOIN authorships s ON s.id = a.authorship_id
         JOIN institutions inst ON inst.id = a.institution_id",
    )
    .load(c)?;
    let mut item_insts: HashMap<String, Vec<String>> = HashMap::new();
    for row in inst_pairs {
        item_insts.entry(row.item_id).or_default().push(row.name);
    }
    for list in item_insts.values_mut() {
        list.sort();
        list.dedup();
    }

    let indexed: HashMap<String, String> = library_index_state::table
        .select((library_index_state::item_id, library_index_state::fingerprint))
        .load::<(String, String)>(c)?
        .into_iter()
        .collect();

    let live_ids: HashSet<&str> = items.iter().map(|i| i.0.as_str()).collect();
    for old_id in indexed.keys() {
        if !live_ids.contains(old_id.as_str()) {
            delete_fts_item(c, old_id)?;
        }
    }

    for (id, kind, title, authors, year, toc, arxiv_id, updated_at) in &items {
        let insts = item_insts.get(id).map(Vec::as_slice).unwrap_or(&[]);
        let text_at = text_dates.get(id).map(String::as_str).unwrap_or("");
        let html_at = html_dates.get(id).map(String::as_str).unwrap_or("");
        let thread_at = thread_dates.get(id).map(String::as_str).unwrap_or("");
        let mut hasher = Sha256::new();
        for part in [
            "v1",
            kind.as_str(),
            title.as_str(),
            authors.as_str(),
            &year.map_or_else(String::new, |y| y.to_string()),
            toc.as_deref().unwrap_or(""),
            arxiv_id.as_deref().unwrap_or(""),
            updated_at.as_str(),
            &insts.join(";"),
            text_at,
            html_at,
            thread_at,
        ] {
            hasher.update(part.as_bytes());
            hasher.update(b"\x1f");
        }
        let fp = hex::encode(hasher.finalize());
        if indexed.get(id).map(String::as_str) == Some(fp.as_str()) {
            continue;
        }

        diesel::sql_query("DELETE FROM library_fts WHERE item_id = ?1").bind::<Text, _>(id).execute(c)?;

        // 1. Item metadata row (title, authors, institutions, year, arXiv ID, TOC).
        let mut meta_parts: Vec<String> = Vec::new();
        if !authors.trim().is_empty() {
            meta_parts.push(authors.trim().to_string());
        }
        if !insts.is_empty() {
            meta_parts.push(insts.join(", "));
        }
        if let Some(y) = year {
            meta_parts.push(y.to_string());
        }
        if let Some(ax) = arxiv_id.as_deref().filter(|s| !s.is_empty()) {
            meta_parts.push(ax.to_string());
        }
        if let Some(toc_str) = toc.as_deref() {
            let flat = flatten_toc(toc_str);
            if !flat.is_empty() {
                meta_parts.push(flat);
            }
        }
        insert_fts_row(c, id, "", "", title, &meta_parts.join(" · "))?;

        // 2. Document body: HTML sections when available, else extracted PDF pages.
        if !html_at.is_empty() {
            if let Some(raw_html) = library_html::table.find(id).select(library_html::html).first::<String>(c).optional()? {
                for sec in extract_html_sections(&raw_html) {
                    let loc = if sec.anchor.is_empty() {
                        "sec:".to_string()
                    } else {
                        format!("sec:{}", sec.anchor)
                    };
                    insert_fts_row(c, id, &loc, &sec.label, "", &sec.text)?;
                }
            }
        } else if !text_at.is_empty() {
            if let Some(pages_json) = library_text::table.find(id).select(library_text::pages).first::<String>(c).optional()? {
                if let Ok(pages) = serde_json::from_str::<Vec<String>>(&pages_json) {
                    for (idx, page) in pages.iter().enumerate() {
                        let cleaned = collapse_ws(page);
                        if !cleaned.is_empty() {
                            let n = idx + 1;
                            insert_fts_row(c, id, &format!("page:{n}"), &format!("p. {n}"), "", &cleaned)?;
                        }
                    }
                }
            }
        }

        // 3. Discussion thread comments.
        if !thread_at.is_empty() || kind == "thread" {
            let rows: Vec<(String, Option<String>, Option<String>)> = thread_comments::table
                .filter(thread_comments::item_id.eq(id))
                .select((thread_comments::source_id, thread_comments::author, thread_comments::text))
                .load(c)?;
            for (source_id, author, text) in rows {
                let plain = text.as_deref().map(strip_html).unwrap_or_default();
                let who = author.unwrap_or_default();
                if plain.is_empty() && who.is_empty() {
                    continue;
                }
                let body = if who.is_empty() { plain } else if plain.is_empty() { who.clone() } else { format!("{who}: {plain}") };
                insert_fts_row(c, id, &format!("c{source_id}"), &who, "", &body)?;
            }
        }

        diesel::insert_into(library_index_state::table)
            .values((library_index_state::item_id.eq(id), library_index_state::fingerprint.eq(&fp)))
            .on_conflict(library_index_state::item_id)
            .do_update()
            .set(library_index_state::fingerprint.eq(&fp))
            .execute(c)?;
    }

    if let Some(cur) = stamp {
        diesel::insert_into(device_settings::table)
            .values((device_settings::key.eq(FTS_STAMP_KEY), device_settings::value.eq(&cur)))
            .on_conflict(device_settings::key)
            .do_update()
            .set(device_settings::value.eq(&cur))
            .execute(c)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// FTS5 query building and searching
// ---------------------------------------------------------------------------

/// Turns arbitrary user input into a safe FTS5 MATCH expression combining stemmed
/// whole-word matches with prefix matches (so both "computed"->"computable" and
/// live typing "comp"->"computable" work without syntax errors).
pub(crate) fn fts_query(raw: &str) -> Option<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in raw.chars() {
        if ch.is_alphanumeric() {
            cur.push(ch);
        } else if !cur.is_empty() {
            tokens.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    if tokens.is_empty() {
        return None;
    }
    let expr = tokens
        .into_iter()
        .take(16)
        .map(|t| {
            let escaped = t.replace('"', "\"\"");
            format!("(\"{escaped}\" OR \"{escaped}\"*)")
        })
        .collect::<Vec<_>>()
        .join(" AND ");
    Some(expr)
}

#[derive(Debug, QueryableByName)]
struct FtsRawRow {
    #[diesel(sql_type = Text)]
    item_id: String,
    #[diesel(sql_type = Text)]
    loc: String,
    #[diesel(sql_type = Text)]
    label: String,
    #[diesel(sql_type = Text)]
    body_snip: String,
    #[diesel(sql_type = Double)]
    rank: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FtsHit {
    pub item_id: String,
    pub loc: String,
    pub label: String,
    pub snippet: String,
    pub score: f64,
}

// Spec: SRCH-1, SRCH-2
pub fn search_library_fts(c: &mut SqliteConnection, query: &str, kind: Option<&str>, limit: i64) -> QueryResult<Vec<FtsHit>> {
    ensure_fts_fresh(c)?;
    let Some(match_expr) = fts_query(query) else {
        return Ok(Vec::new());
    };
    let cap = limit.clamp(1, 200);
    // Fetch enough passage rows to cover `cap` distinct items even when one item matches many pages.
    let fetch_limit = (cap * 6).min(600);
    let rows: Vec<FtsRawRow> = match kind {
        Some(k) => diesel::sql_query(
            "SELECT library_fts.item_id AS item_id, library_fts.loc AS loc, library_fts.label AS label,
               snippet(library_fts, 4, char(1), char(2), '…', 20) AS body_snip,
               bm25(library_fts, 0.0, 0.0, 0.0, 5.0, 1.0) AS rank
             FROM library_fts
             JOIN library_items i ON i.id = library_fts.item_id
             WHERE library_fts MATCH ?1 AND i.kind = ?2
             ORDER BY rank ASC
             LIMIT ?3",
        )
        .bind::<Text, _>(&match_expr)
        .bind::<Text, _>(k)
        .bind::<BigInt, _>(fetch_limit)
        .load(c)?,
        None => diesel::sql_query(
            "SELECT library_fts.item_id AS item_id, library_fts.loc AS loc, library_fts.label AS label,
               snippet(library_fts, 4, char(1), char(2), '…', 20) AS body_snip,
               bm25(library_fts, 0.0, 0.0, 0.0, 5.0, 1.0) AS rank
             FROM library_fts
             JOIN library_items i ON i.id = library_fts.item_id
             WHERE library_fts MATCH ?1
             ORDER BY rank ASC
             LIMIT ?2",
        )
        .bind::<Text, _>(&match_expr)
        .bind::<BigInt, _>(fetch_limit)
        .load(c)?,
    };

    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut hits: Vec<FtsHit> = Vec::new();
    for r in rows {
        let score = -r.rank;
        let has_mark = r.body_snip.contains('\u{0001}');
        let snippet = if has_mark { r.body_snip } else { String::new() };
        if let Some(&idx) = seen.get(&r.item_id) {
            // If the top hit for this item was a bare title match (no snippet) and a passage
            // inside the document also matched, attach that passage's location and snippet.
            if hits[idx].loc.is_empty() && hits[idx].snippet.is_empty() && !r.loc.is_empty() && !snippet.is_empty() {
                hits[idx].loc = r.loc;
                hits[idx].label = r.label;
                hits[idx].snippet = snippet;
            }
            continue;
        }
        if hits.len() >= cap as usize {
            continue;
        }
        seen.insert(r.item_id.clone(), hits.len());
        hits.push(FtsHit { item_id: r.item_id, loc: r.loc, label: r.label, snippet, score });
    }
    Ok(hits)
}

// ---------------------------------------------------------------------------
// Compact int8 semantic vector search (in-Rust dot product)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct StoredChunk {
    #[serde(default)]
    loc: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    excerpt: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorHit {
    pub item_id: String,
    pub loc: String,
    pub label: String,
    pub excerpt: String,
    pub score: f64,
}

/// Computes the best cosine similarity and chunk index across an item's packed `[f32_le scale, i8 * dims]` vectors.
pub(crate) fn best_quantized_chunk(query: &[f32], packed: &[u8]) -> Option<(usize, f32)> {
    let dims = query.len();
    if dims == 0 {
        return None;
    }
    let stride = 4 + dims;
    let count = packed.len() / stride;
    if count == 0 {
        return None;
    }
    let mut best: Option<(usize, f32)> = None;
    for chunk_idx in 0..count {
        let base = chunk_idx * stride;
        let scale = f32::from_le_bytes([packed[base], packed[base + 1], packed[base + 2], packed[base + 3]]);
        if !scale.is_finite() || scale <= 0.0 {
            continue;
        }
        let q_bytes = &packed[base + 4..base + stride];
        let mut dot = 0.0f32;
        for (&b, &q) in q_bytes.iter().zip(query.iter()) {
            dot += f32::from(b as i8) * q;
        }
        let sim = dot * scale;
        if sim.is_finite() && best.is_none_or(|(_, s)| sim > s) {
            best = Some((chunk_idx, sim));
        }
    }
    best
}

// Spec: SRCH-4, SRCH-5
pub fn search_library_vectors(
    c: &mut SqliteConnection,
    model: &str,
    query: &[f32],
    kind: Option<&str>,
    limit: i64,
) -> QueryResult<Vec<VectorHit>> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let norm = query.iter().map(|&v| v * v).sum::<f32>().sqrt();
    if !norm.is_finite() || norm <= 0.0 {
        return Ok(Vec::new());
    }
    let unit: Vec<f32> = query.iter().map(|&v| v / norm).collect();
    let want_dims = unit.len() as i64;
    let cap = limit.clamp(1, 200) as usize;

    let rows: Vec<(String, String, Vec<u8>)> = match kind {
        Some(k) => library_embeddings::table
            .inner_join(library_items::table.on(library_items::id.eq(library_embeddings::item_id)))
            .filter(library_embeddings::model.eq(model))
            .filter(library_embeddings::dims.eq(want_dims))
            .filter(library_items::kind.eq(k))
            .select((library_embeddings::item_id, library_embeddings::chunks, library_embeddings::vectors))
            .load(c)?,
        None => library_embeddings::table
            .inner_join(library_items::table.on(library_items::id.eq(library_embeddings::item_id)))
            .filter(library_embeddings::model.eq(model))
            .filter(library_embeddings::dims.eq(want_dims))
            .select((library_embeddings::item_id, library_embeddings::chunks, library_embeddings::vectors))
            .load(c)?,
    };

    struct Scored {
        item_id: String,
        chunks_json: String,
        chunk_idx: usize,
        score: f32,
    }

    let mut scored: Vec<Scored> = Vec::with_capacity(rows.len());
    for (item_id, chunks_json, vectors) in rows {
        if let Some((chunk_idx, score)) = best_quantized_chunk(&unit, &vectors) {
            if score > 0.0 {
                scored.push(Scored { item_id, chunks_json, chunk_idx, score });
            }
        }
    }
    scored.sort_by(|a, b| b.score.total_cmp(&a.score));
    scored.truncate(cap);

    let mut out = Vec::with_capacity(scored.len());
    for s in scored {
        let chunk = serde_json::from_str::<Vec<StoredChunk>>(&s.chunks_json)
            .ok()
            .and_then(|mut v| if s.chunk_idx < v.len() { Some(v.swap_remove(s.chunk_idx)) } else { None });
        let (loc, label, excerpt) = match chunk {
            Some(ch) => (ch.loc, ch.label, ch.excerpt),
            None => (String::new(), String::new(), String::new()),
        };
        out.push(VectorHit { item_id: s.item_id, loc, label, excerpt, score: f64::from(s.score) });
    }
    Ok(out)
}
