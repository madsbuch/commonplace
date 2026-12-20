//! The sync engine: what one device sends another, and how a device takes in
//! what it's sent. No networking here — two databases in one process sync
//! through these functions in the tests, and the transport only carries
//! [`Batch`]es between them.
//!
//! The model (see the sync migration, 0001_sync.sql):
//! - Every row of every synced table has a current version in `sync_rows`
//!   (hybrid-logical-clock time `hlc`, writing device `origin`, tombstone
//!   flag) and a version vector in `sync_vv` (how many changes each device has
//!   made to it). Triggers keep both current for every local write.
//! - A device pulls "everything you've recorded since seq N" from a peer.
//! - An incoming version whose vector has seen everything the local one has
//!   simply replaces it; one the local version has already seen is ignored.
//! - Two versions made without either seeing the other (concurrent): the one
//!   with the later clock wins, and both devices end up with the same row and
//!   the merged vector. A block edited on two devices keeps both edits all
//!   the same: every save also writes a `revisions` row of its own, and those
//!   never conflict. Chats are the exception to the clock alone: a
//!   conversation continued on two devices at once is split, the losing side
//!   kept as a new chat, so no turn is lost.
//! - A row that collides with a different row on a unique column keeps the
//!   lower id; the other is deleted everywhere.
//!
//! Every decision depends only on the two versions involved, so every device
//! reaches the same result whatever order changes arrive in.
//!
//! The engine's own bookkeeping (`sync_state`, `sync_rows`, `sync_vv`,
//! `sync_peers`) goes through diesel's query builder. The synced tables' rows
//! are SQL (`crate::db`'s helpers): the engine knows those tables only at run
//! time, from the schema. So is the clock's arithmetic, which is the
//! triggers' own (scripts/sync-triggers.ts), written the same way.

use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use crate::db::{self, Conn, Db, TextError as _};
use crate::schema::{sync_peers, sync_rows, sync_state, sync_vv};
use diesel::prelude::*;
use std::collections::{BTreeMap, HashMap};

pub type Result<T> = std::result::Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// One column value, as SQLite stores it.
pub use db::Value;

/// A row's version as one device holds it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Change {
    pub tbl: String,
    pub pk: String,
    pub hlc: String,
    pub origin: String,
    pub deleted: bool,
    pub vv: BTreeMap<String, i64>,
    /// Column → value; `None` for a tombstone, or for a row held back.
    pub data: Option<Vec<(String, Value)>>,
    /// The size of the row's data, when it was held back for being large
    /// (SYN-28): the version is offered, and the row sent only when asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_back: Option<u64>,
}

/// A row by table and primary key.
pub type RowKey = (String, String);

// Spec: SYN-28
/// `sync.large-row` in the spec: from this size up a row's data is held back
/// until the device pulling asks for it, which it does only when it lacks it.
/// With several devices passing changes on, a large file would otherwise
/// reach each device once from every other.
pub const LARGE_ROW: usize = 64 * 1024;

/// A slice of a device's changes, in the order it recorded them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Batch {
    pub changes: Vec<Change>,
    /// Pull from here next time: every change up to this seq is covered.
    pub upto: i64,
    /// Nothing after `upto` yet.
    pub done: bool,
    /// About how many changes are left after `upto` (absent from older versions).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left: Option<i64>,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ApplyStats {
    /// Versions taken over as they came.
    pub applied: usize,
    /// Versions this device already had, or had already moved past.
    pub skipped: usize,
    /// Versions made concurrently with this device's own, settled by clock.
    pub conflicts: usize,
    /// Chats split because both sides had continued them.
    pub forks: usize,
    /// Rows dropped for colliding with another on a unique column.
    pub unique_merges: usize,
}

impl ApplyStats {
    fn add(&mut self, o: ApplyStats) {
        self.applied += o.applied;
        self.skipped += o.skipped;
        self.conflicts += o.conflicts;
        self.forks += o.forks;
        self.unique_merges += o.unique_merges;
    }
}

/// How a synced table is shaped.
#[derive(Debug, Clone)]
pub struct TableInfo {
    pub name: String,
    pub pk: String,
    pub columns: Vec<String>,
    /// Columns declared BLOB: the digest reads their length, not their bytes.
    pub blob_columns: Vec<String>,
    /// Column sets of the unique indexes other than the primary key.
    pub uniques: Vec<Vec<String>>,
    /// (column, parent table, parent column) of foreign keys that cascade on delete.
    pub cascades: Vec<(String, String, String)>,
}

// Spec: tandem.SYN-10
/// The synced tables, read from the database itself: a table is synced when
/// it carries the sync insert trigger (see scripts/sync-triggers.ts).
pub fn synced_tables(conn: &mut Conn) -> Result<BTreeMap<String, TableInfo>> {
    let names: Vec<String> = db::scalars(conn, "SELECT tbl_name FROM sqlite_master WHERE type = 'trigger' AND name = 'sync_' || tbl_name || '_ai' ORDER BY tbl_name", &[])?;
    let mut out = BTreeMap::new();
    for name in names {
        let cols: Vec<(String, i64, String)> =
            db::all(conn, "SELECT name, pk, upper(type) FROM pragma_table_info(?) ORDER BY cid", &[&name])?;
        let pk = cols
            .iter()
            .find(|(_, p, _)| *p == 1)
            .map(|(c, _, _)| c.clone())
            .ok_or_else(|| format!("{name}: no primary key"))?;
        let blob_columns = cols.iter().filter(|(_, _, t)| t == "BLOB").map(|(c, _, _)| c.clone()).collect();
        let indexes: Vec<(String, String)> =
            db::all(conn, "SELECT name, origin FROM pragma_index_list(?) WHERE \"unique\" = 1", &[&name])?;
        let mut uniques = Vec::new();
        for (idx, origin) in indexes {
            if origin == "pk" {
                continue;
            }
            let cols: Vec<String> = db::scalars(conn, "SELECT name FROM pragma_index_info(?) ORDER BY seqno", &[&idx])?;
            if cols.iter().any(|c| c == &pk) && cols.len() == 1 {
                continue;
            }
            uniques.push(cols);
        }
        let fks: Vec<(String, String, String, String)> = db::all(conn, "SELECT \"from\", \"table\", \"to\", on_delete FROM pragma_foreign_key_list(?)", &[&name])?;
        let cascades = fks
            .into_iter()
            .filter(|(_, _, _, d)| d.eq_ignore_ascii_case("cascade"))
            .map(|(f, t, to, _)| (f, t, to))
            .collect();
        out.insert(
            name.clone(),
            TableInfo { name, pk, columns: cols.into_iter().map(|(c, _, _)| c).collect(), blob_columns, uniques, cascades },
        );
    }
    Ok(out)
}

fn quote(ident: &str) -> String {
    format!("\"{}\"", ident.replace('"', "\"\""))
}

/// The newest migration applied: two devices only sync on the same schema.
pub async fn schema_version(pool: &Db) -> Result<i64> {
    db::schema_version(&mut *pool.get()?)
}

#[derive(Debug, Clone, PartialEq)]
pub struct LocalState {
    pub device_id: String,
    pub book_id: Option<String>,
    pub seq: i64,
}

pub async fn local_state(pool: &Db) -> Result<LocalState> {
    let (device_id, book_id, seq): (String, Option<String>, i64) =
        pool.with(|c| sync_state::table.find(1).select((sync_state::device_id, sync_state::book_id, sync_state::seq)).first(c))?;
    Ok(LocalState { device_id, book_id, seq })
}

// ---------------------------------------------------------------------------
// Reading rows
// ---------------------------------------------------------------------------

fn read_row(conn: &mut Conn, t: &TableInfo, pk: &str) -> Result<Option<Vec<(String, Value)>>> {
    let sql = format!("SELECT * FROM {} WHERE {} = ?", quote(&t.name), quote(&t.pk));
    Ok(db::rows(conn, &sql, &[&pk])?.into_iter().next())
}

fn vv_of(conn: &mut Conn, tbl: &str, pk: &str) -> Result<BTreeMap<String, i64>> {
    let rows: Vec<(String, i64)> =
        sync_vv::table.filter(sync_vv::tbl.eq(tbl)).filter(sync_vv::pk.eq(pk)).select((sync_vv::device, sync_vv::counter)).load(conn).text()?;
    Ok(rows.into_iter().collect())
}

fn data_size(data: &Option<Vec<(String, Value)>>) -> usize {
    data.as_ref().map_or(16, |d| {
        d.iter()
            .map(|(c, v)| {
                c.len()
                    + match v {
                        Value::Text(s) => s.len(),
                        Value::Blob(b) => b.len(),
                        _ => 9,
                    }
            })
            .sum()
    })
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

// Spec: tandem.SYN-2
/// The changes recorded after `since`, for `peer`: at most `max_rows`, and
/// stopping once about `max_bytes` of row data is in (always at least one).
/// Versions that came from `peer` itself, unchanged since, aren't sent back.
/// With `hold_back`, rows of `LARGE_ROW` or more go without their data
/// (`held_back`), for the peer to ask for with [`current`] if it lacks them.
pub async fn export(pool: &Db, since: i64, peer: &str, max_rows: i64, max_bytes: usize, hold_back: bool) -> Result<Batch> {
    let peer = peer.to_string();
    // One read transaction, so the rows and their versions agree.
    pool.run(move |c| db::transaction(c, |c| export_in(c, since, &peer, max_rows, max_bytes, hold_back))).await
}

fn export_in(
    conn: &mut Conn,
    since: i64,
    peer: &str,
    max_rows: i64,
    max_bytes: usize,
    hold_back: bool,
) -> Result<Batch> {
    let tables = synced_tables(conn)?;
    let rows: Vec<(String, String, String, String, i64, i64, Option<String>)> = sync_rows::table
        .filter(sync_rows::seq.gt(since))
        .order(sync_rows::seq)
        .limit(max_rows + 1)
        .select((sync_rows::tbl, sync_rows::pk, sync_rows::hlc, sync_rows::origin, sync_rows::deleted, sync_rows::seq, sync_rows::from_peer))
        .load(conn)
        .text()?;
    let more = rows.len() as i64 > max_rows;
    let mut changes = Vec::new();
    let mut upto = since;
    let mut bytes = 0usize;
    let mut stopped_early = false;
    for (tbl, pk, hlc, origin, deleted, seq, from_peer) in rows.into_iter().take(max_rows as usize) {
        if bytes >= max_bytes && !changes.is_empty() {
            stopped_early = true;
            break;
        }
        upto = seq;
        if from_peer.as_deref() == Some(peer) {
            continue;
        }
        let Some(t) = tables.get(&tbl) else {
            // A table no longer synced on this side: nothing to send.
            continue;
        };
        let data = if deleted != 0 {
            None
        } else {
            match read_row(conn, t, &pk)? {
                Some(d) => Some(d),
                // Recorded as live but gone: not ours to invent a deletion for.
                None => continue,
            }
        };
        let size = data_size(&data);
        let vv = vv_of(conn, &tbl, &pk)?;
        // Spec: SYN-28
        if hold_back && data.is_some() && size >= LARGE_ROW {
            // Only the version goes now: small, whatever the row's size.
            bytes += 256;
            changes.push(Change { tbl, pk, hlc, origin, deleted: false, vv, data: None, held_back: Some(size as u64) });
            continue;
        }
        bytes += size;
        changes.push(Change { tbl, pk, hlc, origin, deleted: deleted != 0, vv, data, held_back: None });
    }
    let left: i64 = sync_rows::table.filter(sync_rows::seq.gt(upto)).count().get_result(conn).text()?;
    Ok(Batch { changes, upto, done: !more && !stopped_early, left: Some(left) })
}

// Spec: SYN-28
/// Of the rows a peer held back, those this device lacks: it holds neither
/// the version offered nor one that has seen it.
pub async fn lacking(pool: &Db, offered: &[Change]) -> Result<Vec<RowKey>> {
    let offered: Vec<(RowKey, BTreeMap<String, i64>)> = offered.iter().map(|c| ((c.tbl.clone(), c.pk.clone()), c.vv.clone())).collect();
    pool.run(move |c| {
        let mut out = Vec::new();
        for ((tbl, pk), vv) in offered {
            let held = match local_version(c, &tbl, &pk)? {
                None => false,
                Some(local) => matches!(compare_vv(&vv, &local.vv), Order::Equal | Order::Older),
            };
            if !held {
                out.push((tbl, pk));
            }
        }
        Ok(out)
    })
    .await
}

// Spec: SYN-28
/// The current versions of `rows`, in order, stopping once about `max_bytes`
/// is in (always at least one), with how many of `rows` that answers. A row
/// this device doesn't have (any more) is answered by leaving it out.
pub async fn current(pool: &Db, rows: Vec<RowKey>, max_bytes: usize) -> Result<(Vec<Change>, usize)> {
    pool.run(move |c| {
        db::transaction(c, |c| {
            let tables = synced_tables(c)?;
            let (mut out, mut bytes, mut answered) = (Vec::new(), 0usize, 0usize);
            for (tbl, pk) in rows {
                if bytes >= max_bytes && answered > 0 {
                    break;
                }
                answered += 1;
                let (Some(t), Some(v)) = (tables.get(&tbl), local_version(c, &tbl, &pk)?) else { continue };
                let data = if v.deleted {
                    None
                } else {
                    match read_row(c, t, &pk)? {
                        Some(d) => Some(d),
                        None => continue,
                    }
                };
                bytes += data_size(&data);
                out.push(Change { tbl, pk, hlc: v.hlc, origin: v.origin, deleted: v.deleted, vv: v.vv, data, held_back: None });
            }
            Ok((out, answered))
        })
    })
    .await
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Order {
    Equal,
    /// The incoming version has seen everything the local one has, and more.
    Newer,
    /// The local version has seen everything the incoming one has.
    Older,
    Concurrent,
}

fn compare_vv(incoming: &BTreeMap<String, i64>, local: &BTreeMap<String, i64>) -> Order {
    let mut greater = false;
    let mut less = false;
    for k in incoming.keys().chain(local.keys()) {
        let a = incoming.get(k).copied().unwrap_or(0);
        let b = local.get(k).copied().unwrap_or(0);
        if a > b {
            greater = true;
        }
        if a < b {
            less = true;
        }
    }
    match (greater, less) {
        (false, false) => Order::Equal,
        (true, false) => Order::Newer,
        (false, true) => Order::Older,
        (true, true) => Order::Concurrent,
    }
}

fn merge_vv(a: &BTreeMap<String, i64>, b: &BTreeMap<String, i64>) -> BTreeMap<String, i64> {
    let mut out = a.clone();
    for (k, v) in b {
        let e = out.entry(k.clone()).or_insert(0);
        *e = (*e).max(*v);
    }
    out
}

struct LocalVersion {
    hlc: String,
    origin: String,
    deleted: bool,
    vv: BTreeMap<String, i64>,
}

fn local_version(conn: &mut Conn, tbl: &str, pk: &str) -> Result<Option<LocalVersion>> {
    let row: Option<(String, String, i64)> =
        sync_rows::table.find((tbl, pk)).select((sync_rows::hlc, sync_rows::origin, sync_rows::deleted)).first(conn).optional().text()?;
    match row {
        None => Ok(None),
        Some((hlc, origin, deleted)) => {
            let vv = vv_of(conn, tbl, pk)?;
            Ok(Some(LocalVersion { hlc, origin, deleted: deleted != 0, vv }))
        }
    }
}

/// Takes the next local seq.
fn next_seq(conn: &mut Conn) -> Result<i64> {
    diesel::update(sync_state::table.find(1)).set(sync_state::seq.eq(sync_state::seq + 1)).returning(sync_state::seq).get_result(conn).text()
}

/// Moves this device's clock past a time it has seen, so its next change is
/// ordered after it (the hybrid logical clock's receive rule).
fn observe_hlc(conn: &mut Conn, hlc: &str) -> Result<()> {
    let (ms, counter) = parse_hlc(hlc)?;
    let limit = wall_ms() + MAX_CLOCK_LEAD_MS;
    let (ms, counter) = if ms > limit { (limit, 0) } else { (ms, counter) };
    db::execute(conn, "UPDATE sync_state SET
           hlc_counter = CASE WHEN ?1 > hlc_ms THEN ?2 WHEN ?1 = hlc_ms THEN max(hlc_counter, ?2) ELSE hlc_counter END,
           hlc_ms = max(hlc_ms, ?1)
         WHERE id = 1", &[&ms, &counter])?;
    Ok(())
}

/// "<13 digits>.<6 digits>": the only shape that sorts correctly as text.
fn parse_hlc(hlc: &str) -> Result<(i64, i64)> {
    let bad = || format!("bad clock value {hlc:?}");
    let (ms, counter) = hlc.split_once('.').ok_or_else(bad)?;
    if ms.len() != 13 || counter.len() != 6 || !ms.bytes().chain(counter.bytes()).all(|b| b.is_ascii_digit()) {
        return Err(bad());
    }
    Ok((ms.parse().map_err(err)?, counter.parse().map_err(err)?))
}

fn wall_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// How far ahead of this device's own clock a peer's may pull it along: a
/// peer with a clock years ahead must not pin every device's clock there.
const MAX_CLOCK_LEAD_MS: i64 = 24 * 3600 * 1000;

/// A fresh local clock value, as the triggers make them.
fn tick(conn: &mut Conn) -> Result<String> {
    db::scalar(conn, "UPDATE sync_state SET
           hlc_counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > hlc_ms THEN 0
                              WHEN hlc_counter >= 999999 THEN 0 ELSE hlc_counter + 1 END,
           hlc_ms = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > hlc_ms
                           THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER)
                         WHEN hlc_counter >= 999999 THEN hlc_ms + 1 ELSE hlc_ms END
         WHERE id = 1
         RETURNING printf('%013d.%06d', hlc_ms, hlc_counter)", &[])
}

fn device_id(conn: &mut Conn) -> Result<String> {
    sync_state::table.find(1).select(sync_state::device_id).first(conn).text()
}

/// Records `version` as this device's current one for a row.
fn record(
    conn: &mut Conn,
    tbl: &str,
    pk: &str,
    hlc: &str,
    origin: &str,
    deleted: bool,
    vv: &BTreeMap<String, i64>,
    from_peer: Option<&str>,
) -> Result<()> {
    let seq = next_seq(conn)?;
    let version = (
        sync_rows::hlc.eq(hlc),
        sync_rows::origin.eq(origin),
        sync_rows::deleted.eq(i64::from(deleted)),
        sync_rows::seq.eq(seq),
        sync_rows::from_peer.eq(from_peer),
    );
    diesel::insert_into(sync_rows::table)
        .values((sync_rows::tbl.eq(tbl), sync_rows::pk.eq(pk), version))
        .on_conflict((sync_rows::tbl, sync_rows::pk))
        .do_update()
        .set(version)
        .execute(conn)
        .text()?;
    diesel::delete(sync_vv::table.filter(sync_vv::tbl.eq(tbl)).filter(sync_vv::pk.eq(pk))).execute(conn).text()?;
    for (device, counter) in vv {
        diesel::insert_into(sync_vv::table)
            .values((sync_vv::tbl.eq(tbl), sync_vv::pk.eq(pk), sync_vv::device.eq(device), sync_vv::counter.eq(counter)))
            .execute(conn)
            .text()?;
    }
    Ok(())
}

/// Deletes a row on this device's own authority (a unique-column merge), with
/// a version that supersedes `seen` — so the deletion travels to the peers.
fn delete_locally(
    conn: &mut Conn,
    t: &TableInfo,
    pk: &str,
    seen: &BTreeMap<String, i64>,
) -> Result<()> {
    let me = device_id(conn)?;
    let hlc = tick(conn)?;
    let (ms, counter) = parse_hlc(&hlc)?;
    let mut vv = seen.clone();
    // As the triggers do: this device's entry is the clock of its latest change.
    let e = vv.entry(me.clone()).or_insert(0);
    *e = (*e + 1).max(ms * 1_000_000 + counter);
    db::execute(conn, &format!("DELETE FROM {} WHERE {} = ?", quote(&t.name), quote(&t.pk)), &[&pk])?;
    record(conn, &t.name, pk, &hlc, &me, true, &vv, None)
}

fn write_row(conn: &mut Conn, t: &TableInfo, data: &[(String, Value)]) -> Result<()> {
    let cols: Vec<String> = data.iter().map(|(c, _)| quote(c)).collect();
    let updates: Vec<String> = data
        .iter()
        .filter(|(c, _)| c != &t.pk)
        .map(|(c, _)| format!("{0} = excluded.{0}", quote(c)))
        .collect();
    let sql = format!(
        "INSERT INTO {} ({}) VALUES ({}) ON CONFLICT ({}) DO {}",
        quote(&t.name),
        cols.join(", "),
        vec!["?"; cols.len()].join(", "),
        quote(&t.pk),
        if updates.is_empty() { "NOTHING".to_string() } else { format!("UPDATE SET {}", updates.join(", ")) },
    );
    let values: Vec<&dyn db::ToValue> = data.iter().map(|(_, v)| v as &dyn db::ToValue).collect();
    db::execute(conn, &sql, &values)?;
    Ok(())
}

fn value_of<'a>(data: &'a [(String, Value)], col: &str) -> Option<&'a Value> {
    data.iter().find(|(c, _)| c == col).map(|(_, v)| v)
}

/// Another row holding the same values as `data` in one of the table's
/// unique indexes, if there is one.
fn unique_clash(conn: &mut Conn, t: &TableInfo, pk: &str, data: &[(String, Value)]) -> Result<Option<String>> {
    for cols in &t.uniques {
        let values: Vec<&Value> = cols.iter().filter_map(|c| value_of(data, c)).collect();
        // A NULL never clashes in a unique index.
        if values.len() != cols.len() || values.iter().any(|v| matches!(v, Value::Null)) {
            continue;
        }
        let cond: Vec<String> = cols.iter().map(|c| format!("{} = ?", quote(c))).collect();
        let sql = format!(
            "SELECT {} FROM {} WHERE {} AND {} <> ? LIMIT 1",
            quote(&t.pk),
            quote(&t.name),
            cond.join(" AND "),
            quote(&t.pk)
        );
        let mut params: Vec<&dyn db::ToValue> = values.iter().map(|v| *v as &dyn db::ToValue).collect();
        params.push(&pk);
        if let Some(other) = db::opt_scalar::<String>(conn, &sql, &params)? {
            return Ok(Some(other));
        }
    }
    Ok(None)
}

// Spec: tandem.SYN-13
/// Writes `data` as row `pk`, settling a clash on a unique column by keeping
/// the lower id. False when the incoming row lost and wasn't written.
fn write_settling_clashes(
    conn: &mut Conn,
    t: &TableInfo,
    pk: &str,
    data: &[(String, Value)],
    incoming_vv: &BTreeMap<String, i64>,
    stats: &mut ApplyStats,
) -> Result<bool> {
    while let Some(other) = unique_clash(conn, t, pk, data)? {
        stats.unique_merges += 1;
        if other.as_str() < pk {
            // The existing row keeps its place; the incoming one is deleted
            // everywhere, by a version that has seen it.
            delete_locally(conn, t, pk, incoming_vv)?;
            return Ok(false);
        }
        let seen = vv_of(conn, &t.name, &other)?;
        delete_locally(conn, t, &other, &seen)?;
    }
    write_row(conn, t, data)?;
    Ok(true)
}

// Spec: tandem.SYN-11, tandem.SYN-12
// Spec: SYN-20
/// The deterministic id of the chat split off from `pk` at `hlc`/`origin`:
/// a UUIDv8 from the SHA-256 of what identifies the split, spelled as a
/// `chat_` TypeID like every other chat id (src/lib/ids.ts).
fn fork_id(pk: &str, hlc: &str, origin: &str) -> String {
    let d = Sha256::digest(format!("chat-fork:{pk}:{hlc}:{origin}").as_bytes());
    let mut b = [0u8; 16];
    b.copy_from_slice(&d[..16]);
    b[6] = 0x80 | (b[6] & 0x0f);
    b[8] = 0x80 | (b[8] & 0x3f);
    crate::type_id::type_id("chat", b)
}

// Spec: SYN-20
/// Keeps the losing side of a chat continued on two devices as a chat of its
/// own. Its id, title and version follow from the losing version alone, so
/// both devices create exactly the same one.
fn fork_chat(
    conn: &mut Conn,
    t: &TableInfo,
    pk: &str,
    loser_hlc: &str,
    loser_origin: &str,
    loser_vv: &BTreeMap<String, i64>,
    loser_data: &[(String, Value)],
) -> Result<()> {
    let id = fork_id(pk, loser_hlc, loser_origin);
    // The title follows from the losing version alone, not from anything
    // devices might see differently (like what each calls the others), or
    // two devices would make the same chat under two titles, forever.
    let data: Vec<(String, Value)> = loser_data
        .iter()
        .map(|(c, v)| match (c.as_str(), v) {
            (c, _) if c == t.pk => (c.to_string(), Value::Text(id.clone())),
            ("title", Value::Text(title)) => (c.to_string(), Value::Text(format!("{title} (continued in parallel)"))),
            _ => (c.clone(), v.clone()),
        })
        .collect();
    if local_version(conn, &t.name, &id)?.is_some() {
        return Ok(());
    }
    write_row(conn, t, &data)?;
    record(conn, &t.name, &id, loser_hlc, loser_origin, false, loser_vv, None)
}

fn apply_one(
    conn: &mut Conn,
    tables: &BTreeMap<String, TableInfo>,
    from_peer: &str,
    c: &Change,
) -> Result<ApplyStats> {
    let mut stats = ApplyStats::default();
    let t = tables.get(&c.tbl).ok_or_else(|| format!("not a synced table: {:?}", c.tbl))?;
    parse_hlc(&c.hlc)?;
    // Revocations only ever grow: a deletion of one — which no device of
    // this app makes — is ignored, however new it claims to be.
    if t.name == "book_revocations" && c.deleted {
        return Ok(ApplyStats { skipped: 1, ..Default::default() });
    }
    if let Some(data) = &c.data {
        // Only this table's own columns, all of them, and the key must match.
        let mut got: Vec<&str> = data.iter().map(|(k, _)| k.as_str()).collect();
        got.sort_unstable();
        let mut want: Vec<&str> = t.columns.iter().map(String::as_str).collect();
        want.sort_unstable();
        if got != want {
            return Err(format!("{}: columns {:?} don't match this schema {:?}", t.name, got, want));
        }
        if value_of(data, &t.pk) != Some(&Value::Text(c.pk.clone())) {
            return Err(format!("{}: row key doesn't match its version's", t.name));
        }
    } else if !c.deleted {
        return Err(format!("{} {}: a live version without data", t.name, c.pk));
    }
    observe_hlc(conn, &c.hlc)?;

    let local = local_version(conn, &c.tbl, &c.pk)?;
    let order = local.as_ref().map_or(Order::Newer, |l| compare_vv(&c.vv, &l.vv));
    match order {
        Order::Equal | Order::Older => {
            stats.skipped += 1;
        }
        Order::Newer => {
            if c.deleted {
                db::execute(conn, &format!("DELETE FROM {} WHERE {} = ?", quote(&t.name), quote(&t.pk)), &[&c.pk])?;
            } else if !write_settling_clashes(conn, t, &c.pk, c.data.as_deref().unwrap_or(&[]), &c.vv, &mut stats)? {
                return Ok(stats);
            }
            record(conn, &c.tbl, &c.pk, &c.hlc, &c.origin, c.deleted, &c.vv, Some(from_peer))?;
            stats.applied += 1;
        }
        Order::Concurrent => {
            let l = local.expect("concurrent implies a local version");
            stats.conflicts += 1;
            let incoming_wins = (c.hlc.as_str(), c.origin.as_str()) > (l.hlc.as_str(), l.origin.as_str());
            let merged = merge_vv(&c.vv, &l.vv);

            // Spec: SYN-20
            if t.name == "chats" {
                let local_data = if l.deleted { None } else { read_row(conn, t, &c.pk)? };
                let (loser_hlc, loser_origin, loser_vv, loser_data) = if incoming_wins {
                    (&l.hlc, &l.origin, &l.vv, local_data.clone())
                } else {
                    (&c.hlc, &c.origin, &c.vv, c.data.clone())
                };
                let winner_data = if incoming_wins { c.data.clone() } else { local_data };
                if let Some(loser) = loser_data {
                    if winner_data.as_ref() != Some(&loser) {
                        fork_chat(conn, t, &c.pk, loser_hlc, loser_origin, loser_vv, &loser)?;
                        stats.forks += 1;
                    }
                }
            }

            let (hlc, origin, deleted) = if incoming_wins {
                if c.deleted {
                    db::execute(conn, &format!("DELETE FROM {} WHERE {} = ?", quote(&t.name), quote(&t.pk)), &[&c.pk])?;
                } else if !write_settling_clashes(conn, t, &c.pk, c.data.as_deref().unwrap_or(&[]), &merged, &mut stats)? {
                    return Ok(stats);
                }
                (c.hlc.as_str(), c.origin.as_str(), c.deleted)
            } else {
                (l.hlc.as_str(), l.origin.as_str(), l.deleted)
            };
            // The merged vector is a state neither side had: send it on, to
            // the peer it came from as well.
            record(conn, &c.tbl, &c.pk, hlc, origin, deleted, &merged, None)?;
        }
    }
    Ok(stats)
}

/// Takes in a batch pulled from `peer` in one transaction, and records that
/// everything up to `batch.upto` has been pulled — both or neither.
pub async fn apply(pool: &Db, peer: &str, batch: &Batch) -> Result<ApplyStats> {
    // A connection of its own: foreign keys are off while it applies (a child
    // may arrive before its parent's newest version), and that must not leak
    // into the pool.
    let (peer, batch) = (peer.to_string(), batch.clone());
    pool.run_dedicated(move |c| {
        db::batch(c, "PRAGMA foreign_keys = OFF")?;
        apply_in(c, &peer, &batch)
    })
    .await
}

fn apply_in(conn: &mut Conn, peer: &str, batch: &Batch) -> Result<ApplyStats> {
    db::immediate(conn, |conn| {
        set_applying(conn, true)?;
        let tables = synced_tables(conn)?;
        let mut stats = ApplyStats::default();
        for c in &batch.changes {
            if c.held_back.is_some() {
                return Err(format!("{} {}: held back, not sent", c.tbl, c.pk));
            }
            stats.add(apply_one(conn, &tables, peer, c).map_err(|e| format!("{} {}: {e}", c.tbl, c.pk))?);
        }
        // Pulled this far: never back.
        let before: Option<i64> = sync_peers::table.find(peer).select(sync_peers::last_pulled_seq).first(conn).optional().text()?;
        let upto = before.map_or(batch.upto, |b| b.max(batch.upto));
        diesel::insert_into(sync_peers::table)
            .values((sync_peers::device_id.eq(peer), sync_peers::last_pulled_seq.eq(upto)))
            .on_conflict(sync_peers::device_id)
            .do_update()
            .set(sync_peers::last_pulled_seq.eq(upto))
            .execute(conn)
            .text()?;
        set_applying(conn, false)?;
        Ok(stats)
    })
}

/// While sync writes, the triggers record its writes as the peer's, not as this device's own.
fn set_applying(conn: &mut Conn, applying: bool) -> Result<()> {
    diesel::update(sync_state::table.find(1)).set(sync_state::applying.eq(i64::from(applying))).execute(conn).text()?;
    Ok(())
}

/// How far this device has pulled from `peer`.
pub async fn pulled_from(pool: &Db, peer: &str) -> Result<i64> {
    Ok(pool.with(|c| sync_peers::table.find(peer).select(sync_peers::last_pulled_seq).first::<i64>(c).optional())?.unwrap_or(0))
}

#[cfg_attr(not(test), allow(dead_code))]
/// Pulls everything `from` has that `into` hasn't, batch by batch. Used by
/// the tests directly and by the transport over the wire.
pub async fn pull_all(into: &Db, from: &Db, batch_rows: i64, batch_bytes: usize) -> Result<ApplyStats> {
    let into_id = local_state(into).await?.device_id;
    let from_id = local_state(from).await?.device_id;
    let mut stats = ApplyStats::default();
    loop {
        let since = pulled_from(into, &from_id).await?;
        let batch = export(from, since, &into_id, batch_rows, batch_bytes, false).await?;
        stats.add(apply(into, &from_id, &batch).await?);
        if batch.done {
            return Ok(stats);
        }
    }
}

// ---------------------------------------------------------------------------
// After a sync
// ---------------------------------------------------------------------------

/// Removes rows whose parent was deleted on another device while they were
/// being added here, where the parent's deletion would have taken them along
/// (`ON DELETE CASCADE`). Done as ordinary local deletes, so they sync.
///
/// Only a parent known to be deleted (a tombstone here) counts. A parent
/// that simply hasn't arrived yet — a pull cut off between a child and its
/// parent's newest version — is not a deletion, and treating it as one
/// would delete the child on every device.
pub async fn remove_orphans(pool: &Db) -> Result<u64> {
    pool.run(remove_orphans_in).await
}

fn remove_orphans_in(conn: &mut Conn) -> Result<u64> {
    let tables = synced_tables(conn)?;
    let mut removed = 0;
    for t in tables.values() {
        for (col, parent, parent_col) in &t.cascades {
            let sql = format!(
                "DELETE FROM {t} WHERE {col} IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM {p} WHERE {p}.{pc} = {t}.{col})
                   AND EXISTS (SELECT 1 FROM sync_rows r WHERE r.tbl = ? AND r.pk = {t}.{col} AND r.deleted = 1)",
                t = quote(&t.name),
                col = quote(col),
                p = quote(parent),
                pc = quote(parent_col),
            );
            removed += db::execute(conn, &sql, &[&parent])? as u64;
        }
    }
    Ok(removed)
}

/// A fingerprint of everything a device holds, table by table. Two devices
/// whose digests are equal hold the same rows with the same values and the
/// same versions — that's what "the backup is complete" means.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TableDigest {
    /// Rows in the table.
    pub rows: i64,
    /// Live versions recorded for it; equal to `rows` unless tracking broke.
    pub tracked: i64,
    /// SHA-256 over every row's values and version, in key order.
    pub hash: String,
}

pub type Digest = BTreeMap<String, TableDigest>;

pub async fn digest(pool: &Db) -> Result<Digest> {
    pool.run(|c| db::transaction(c, digest_in)).await
}

fn digest_in(conn: &mut Conn) -> Result<Digest> {
    let tables = synced_tables(conn)?;
    let mut out = BTreeMap::new();
    for t in tables.values() {
        let versions: HashMap<String, (String, String)> = sync_rows::table
            .filter(sync_rows::tbl.eq(&t.name))
            .filter(sync_rows::deleted.eq(0))
            .select((sync_rows::pk, sync_rows::hlc, sync_rows::origin))
            .load::<(String, String, String)>(conn)
            .text()?
            .into_iter()
        .map(|(pk, h, o)| (pk, (h, o)))
        .collect();
        let tombstones: Vec<(String, String, String)> = sync_rows::table
            .filter(sync_rows::tbl.eq(&t.name))
            .filter(sync_rows::deleted.eq(1))
            .order(sync_rows::pk)
            .select((sync_rows::pk, sync_rows::hlc, sync_rows::origin))
            .load(conn)
            .text()?;
        let mut cols: Vec<&String> = t.columns.iter().collect();
        cols.sort();
        // A blob is represented by its length: hashing every blob on every
        // sync would read all of them each time. The rows around them are
        // covered by their versions.
        let select: Vec<String> = cols
            .iter()
            .map(|c| if t.blob_columns.contains(c) { format!("length({0}) AS {0}", quote(c)) } else { quote(c) })
            .collect();
        let sql = format!("SELECT {} FROM {} ORDER BY {}", select.join(", "), quote(&t.name), quote(&t.pk));
        let mut h = Sha256::new();
        let mut count = 0i64;
        // One row at a time: memory stays flat however big the table.
        db::each(conn, &sql, &[], |values| {
            count += 1;
            let pk = match value_of(&values, &t.pk) {
                Some(Value::Text(s)) => s.clone(),
                other => format!("{other:?}"),
            };
            h.update(pk.as_bytes());
            if let Some((hlc, origin)) = versions.get(&pk) {
                h.update(hlc.as_bytes());
                h.update(origin.as_bytes());
            }
            h.update(rmp_serde::to_vec(&values).map_err(err)?);
            Ok(())
        })?;
        for (pk, hlc, origin) in &tombstones {
            h.update(b"\x00deleted");
            h.update(pk.as_bytes());
            h.update(hlc.as_bytes());
            h.update(origin.as_bytes());
        }
        out.insert(
            t.name.clone(),
            TableDigest { rows: count, tracked: versions.len() as i64, hash: hex::encode(h.finalize()) },
        );
    }
    Ok(out)
}

/// The tables where two digests differ, and any where tracking is off.
pub fn digest_differences(a: &Digest, b: &Digest) -> Vec<String> {
    let mut out = Vec::new();
    for name in a.keys().chain(b.keys()) {
        if out.contains(name) {
            continue;
        }
        match (a.get(name), b.get(name)) {
            (Some(x), Some(y)) if x == y && x.rows == x.tracked => {}
            _ => out.push(name.clone()),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Joining a book
// ---------------------------------------------------------------------------

/// Tables a fresh install may already have rows in without holding anything
/// of the author's: preferences and the book's devices.
const JOIN_EXEMPT: &[&str] = &["settings", "book_devices"];

/// Whether this device has nothing of its own to lose by joining a book —
/// the condition for joining at all. Returns the tables holding data if not.
pub async fn data_tables(pool: &Db) -> Result<Vec<String>> {
    Ok(held_data(pool).await?.into_iter().map(|(t, _)| t).collect())
}

/// The tables holding the author's data here, and how many rows each.
pub async fn held_data(pool: &Db) -> Result<Vec<(String, i64)>> {
    pool.run(held_data_in).await
}

fn data_tables_in(conn: &mut Conn) -> Result<Vec<String>> {
    Ok(held_data_in(conn)?.into_iter().map(|(t, _)| t).collect())
}

fn held_data_in(conn: &mut Conn) -> Result<Vec<(String, i64)>> {
    let tables = synced_tables(conn)?;
    let mut with_data = Vec::new();
    for t in tables.keys() {
        if JOIN_EXEMPT.contains(&t.as_str()) {
            continue;
        }
        let n: i64 = db::scalar(conn, &format!("SELECT count(*) FROM {}", quote(t)), &[])?;
        if n > 0 {
            with_data.push((t.clone(), n));
        }
    }
    Ok(with_data)
}

/// Empties every synced table and the sync bookkeeping, and gives this device
/// the id `new_id` and the book's — ready to receive the book's data.
/// Refuses if any of the author's data is here, checked in the same
/// transaction that empties it, so nothing written meanwhile can be lost —
/// unless `replace`, for which the caller has saved a copy first.
pub async fn reset_for_join(
    pool: &Db,
    book_id: &str,
    new_id: &str,
    keys: Option<(&[u8], &[u8])>,
    replace: bool,
) -> Result<()> {
    let (book_id, new_id) = (book_id.to_string(), new_id.to_string());
    let keys = keys.map(|(s, p)| (s.to_vec(), p.to_vec()));
    pool.run_dedicated(move |conn| {
        db::batch(conn, "PRAGMA foreign_keys = OFF")?;
        db::immediate(conn, |conn| reset_in(conn, &book_id, &new_id, keys, replace))
    })
    .await
}

fn reset_in(conn: &mut Conn, book_id: &str, new_id: &str, keys: Option<(Vec<u8>, Vec<u8>)>, replace: bool) -> Result<()> {
    {
        let held = data_tables_in(conn)?;
        if !held.is_empty() && !replace {
            return Err(format!("this device already holds data ({}); joining needs an empty one", held.join(", ")));
        }
        set_applying(conn, true)?;
        let tables = synced_tables(conn)?;
        for t in tables.keys() {
            db::execute(conn, &format!("DELETE FROM {}", quote(t)), &[])?;
        }
        diesel::delete(sync_rows::table).execute(conn).text()?;
        diesel::delete(sync_vv::table).execute(conn).text()?;
        diesel::delete(sync_peers::table).execute(conn).text()?;
        diesel::update(sync_state::table.find(1))
            .set((sync_state::device_id.eq(new_id), sync_state::book_id.eq(book_id), sync_state::seq.eq(0), sync_state::applying.eq(0)))
            .execute(conn)
            .text()?;
        if let Some((secret, public)) = keys {
            diesel::update(sync_state::table.find(1))
                .set((sync_state::secret_key.eq(secret), sync_state::public_key.eq(public)))
                .execute(conn)
                .text()?;
        }
        Ok(())
    }
}
