//! The rest of what the frontend keeps: settings, the usage ledger, the
//! diagnostics, chats, the assistant's memory and Lean verdicts.

use super::json_text;
use super::models::*;
use crate::schema::*;
use diesel::prelude::*;

// ---------------------------------------------------------------------------
// Settings: the book's (synced) and this device's own
// ---------------------------------------------------------------------------

pub fn setting(c: &mut SqliteConnection, key: &str, device: bool) -> QueryResult<Option<String>> {
    if device {
        device_settings::table.find(key).select(device_settings::value).first(c).optional()
    } else {
        settings::table.find(key).select(settings::value).first(c).optional()
    }
}

pub fn set_setting(c: &mut SqliteConnection, key: &str, value: &str, device: bool) -> QueryResult<usize> {
    if device {
        diesel::insert_into(device_settings::table)
            .values((device_settings::key.eq(key), device_settings::value.eq(value)))
            .on_conflict(device_settings::key)
            .do_update()
            .set(device_settings::value.eq(value))
            .execute(c)
    } else {
        diesel::insert_into(settings::table)
            .values((settings::key.eq(key), settings::value.eq(value)))
            .on_conflict(settings::key)
            .do_update()
            .set(settings::value.eq(value))
            .execute(c)
    }
}

pub fn delete_setting(c: &mut SqliteConnection, key: &str, device: bool) -> QueryResult<usize> {
    if device {
        diesel::delete(device_settings::table.find(key)).execute(c)
    } else {
        diesel::delete(settings::table.find(key)).execute(c)
    }
}

// ---------------------------------------------------------------------------
// The usage ledger
// ---------------------------------------------------------------------------

/// One response's reported cost.
#[derive(Debug, Insertable, serde::Deserialize)]
#[diesel(table_name = ai_usage)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub id: String,
    pub feature: String,
    pub model: String,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub cost: f64,
    pub created_at: String,
}

pub fn add_usage(c: &mut SqliteConnection, u: &Usage) -> QueryResult<usize> {
    diesel::insert_into(ai_usage::table).values(u).execute(c)
}

/// The ledger summed per local day, feature and model, oldest first.
pub fn usage_by_day(c: &mut SqliteConnection) -> QueryResult<Vec<UsageDay>> {
    // The local day is SQLite's `date(…, 'localtime')`, which the DSL can't
    // group by: SQL with a typed row.
    diesel::sql_query(
        "SELECT date(created_at, 'localtime') AS day, feature, model,
           count(*) AS requests,
           coalesce(sum(prompt_tokens), 0) AS prompt_tokens,
           coalesce(sum(completion_tokens), 0) AS completion_tokens,
           coalesce(sum(cost), 0.0) AS cost_usd
         FROM ai_usage
         GROUP BY day, feature, model
         ORDER BY day",
    )
    .load(c)
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

pub fn add_diagnostics(c: &mut SqliteConnection, entries: &[NewDiagnostic]) -> QueryResult<usize> {
    diesel::insert_into(diagnostics::table).values(entries).execute(c)
}

/// Lets go of entries before `before`, and of all but the newest `most`.
pub fn trim_diagnostics(c: &mut SqliteConnection, before: i64, most: i64) -> QueryResult<usize> {
    let newest: Option<i64> = diagnostics::table.select(diesel::dsl::max(diagnostics::id)).first(c)?;
    let cut = newest.map_or(i64::MIN, |n| n - most);
    diesel::delete(diagnostics::table.filter(diagnostics::at.lt(before).or(diagnostics::id.le(cut)))).execute(c)
}

pub fn diagnostics_list(c: &mut SqliteConnection, failures_only: bool, limit: i64) -> QueryResult<Vec<DiagnosticEntry>> {
    let q = diagnostics::table.order((diagnostics::at.desc(), diagnostics::id.desc())).limit(limit).into_boxed();
    let q = if failures_only { q.filter(diagnostics::level.eq_any(["error", "warning"])) } else { q };
    q.load(c)
}

/// How many things failed since `since`.
pub fn failures_since(c: &mut SqliteConnection, since: i64) -> QueryResult<i64> {
    diagnostics::table.filter(diagnostics::level.eq("error")).filter(diagnostics::at.ge(since)).count().get_result(c)
}

pub fn empty_diagnostics(c: &mut SqliteConnection) -> QueryResult<usize> {
    diesel::delete(diagnostics::table).execute(c)
}

// ---------------------------------------------------------------------------
// Chats and the assistant's memory
// ---------------------------------------------------------------------------

pub fn chats_all(c: &mut SqliteConnection) -> QueryResult<Vec<ChatSummary>> {
    chats::table.order(chats::updated_at.desc()).select((chats::id, chats::title, chats::updated_at)).load(c)
}

pub fn chat(c: &mut SqliteConnection, id: &str) -> QueryResult<Option<Chat>> {
    chats::table.find(id).select((chats::id, chats::title, chats::updated_at, chats::messages)).first(c).optional()
}

pub fn add_chat(c: &mut SqliteConnection, id: &str, title: &str, at: &str) -> QueryResult<usize> {
    diesel::insert_into(chats::table)
        .values((chats::id.eq(id), chats::title.eq(title), chats::messages.eq("[]"), chats::created_at.eq(at), chats::updated_at.eq(at)))
        .execute(c)
}

pub fn save_chat(c: &mut SqliteConnection, id: &str, title: &str, messages: &str, at: &str) -> QueryResult<usize> {
    diesel::update(chats::table.find(id)).set((chats::title.eq(title), chats::messages.eq(messages), chats::updated_at.eq(at))).execute(c)
}

pub fn delete_chat(c: &mut SqliteConnection, id: &str) -> QueryResult<usize> {
    diesel::delete(chats::table.find(id)).execute(c)
}

/// Who last wrote a chat, and when, from sync's bookkeeping.
#[derive(Debug, serde::Serialize)]
pub struct ChatVersion {
    pub hlc: String,
    pub mine: bool,
}

pub fn chat_version(c: &mut SqliteConnection, id: &str) -> QueryResult<Option<ChatVersion>> {
    let me: Option<String> = sync_state::table.find(1).select(sync_state::device_id).first(c).optional()?;
    let Some(me) = me else { return Ok(None) };
    let row: Option<(String, String)> = sync_rows::table.find(("chats", id)).select((sync_rows::hlc, sync_rows::origin)).first(c).optional()?;
    Ok(row.map(|(hlc, origin)| ChatVersion { hlc, mine: origin == me }))
}

pub fn memory_all(c: &mut SqliteConnection) -> QueryResult<Vec<Memory>> {
    assistant_memory::table
        .order(assistant_memory::created_at)
        .select((assistant_memory::id, assistant_memory::kind, assistant_memory::text, assistant_memory::created_at, assistant_memory::updated_at))
        .load(c)
}

pub fn add_memory(c: &mut SqliteConnection, id: &str, kind: &str, text: &str, at: &str) -> QueryResult<usize> {
    diesel::insert_into(assistant_memory::table)
        .values((
            assistant_memory::id.eq(id),
            assistant_memory::kind.eq(kind),
            assistant_memory::text.eq(text),
            assistant_memory::created_at.eq(at),
            assistant_memory::updated_at.eq(at),
        ))
        .execute(c)
}

pub fn update_memory(c: &mut SqliteConnection, id: &str, kind: &str, text: &str, at: &str) -> QueryResult<usize> {
    diesel::update(assistant_memory::table.find(id))
        .set((assistant_memory::kind.eq(kind), assistant_memory::text.eq(text), assistant_memory::updated_at.eq(at)))
        .execute(c)
}

/// Forgets an entry; whether there was one.
pub fn delete_memory(c: &mut SqliteConnection, id: &str) -> QueryResult<bool> {
    Ok(diesel::delete(assistant_memory::table.find(id)).execute(c)? > 0)
}

// ---------------------------------------------------------------------------
// Lean
// ---------------------------------------------------------------------------

pub fn lean_check(c: &mut SqliteConnection, block_id: &str) -> QueryResult<Option<LeanCheck>> {
    lean_checks::table.find(block_id).select(LeanCheck::as_select()).first(c).optional()
}

/// The book's live Lean blocks: their names and sources, by id.
pub fn lean_blocks(c: &mut SqliteConnection) -> QueryResult<Vec<LeanBlock>> {
    blocks::table
        .filter(blocks::type_.eq("lean"))
        .filter(blocks::deleted_at.is_null())
        .order(blocks::id)
        .select((blocks::id, json_text(blocks::props, "$.name"), json_text(blocks::content, "$")))
        .load(c)
}
