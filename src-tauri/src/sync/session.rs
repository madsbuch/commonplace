//! One sync between two devices, and pairing a new device into a book.
//!
//! A sync, after the encrypted handshake:
//!
//! ```text
//! client                              server
//!   Hello  ───────────────────────────▶       both check: same book, same
//!          ◀─────────────────────────── Hello  schema, a key the book knows
//!   Pull{since} ──────────────────────▶
//!          ◀─────────────────────────── Batch  …until the batch says done
//!   Want{rows} ───────────────────────▶        large rows it lacks (SYN-28)
//!          ◀─────────────────────────── Rows   …until it has them all
//!   YourTurn ─────────────────────────▶
//!          ◀─────────────────────────── Pull{since}
//!   Batch ────────────────────────────▶        …until done
//!          ◀─────────────────────────── Finished
//!   Digest ───────────────────────────▶
//!          ◀─────────────────────────── Digest  both record whether they match
//! ```
//!
//! Pairing: the host shows a QR code ([`PairingOffer`]) holding its address,
//! its key and a one-time token. The joiner connects with that token (Noise
//! XXpsk3), checks the host is who the code said, empties itself, introduces
//! itself (`Join`), and is added to the book's device list under the key it
//! proved in the handshake. The same connection then carries on as a sync,
//! which brings everything over.
//!
//! The other way round ([`JoinAsk`]), for a device that can't take in a code:
//! it shows one of its own, holding its address, the key it will join under
//! and a one-time token. A device of the book scans it and connects
//! (`PURPOSE_INVITE`, Noise XXpsk3 with that token), checks the key, and from
//! there it's the same: the joiner says `Join`, the book's device welcomes
//! it, and the sync brings everything over, on the connection the book's
//! device opened.

use super::engine::{self, ApplyStats, Batch, Digest, RowKey};
use super::progress::{Direction, Meter};
use super::wire::{self, Channel, PURPOSE_INVITE, PURPOSE_PAIR, PURPOSE_SYNC};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use crate::db::Db;
use crate::schema::{book_devices, book_revocations, device_settings, sync_epochs, sync_peers, sync_state};
use diesel::prelude::*;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpStream};

pub type Result<T> = std::result::Result<T, String>;

pub const PROTOCOL: u32 = 1;
/// Rows and bytes per batch over the wire: big enough to move along, small
/// enough that one transaction never holds the database for long.
const BATCH_ROWS: i64 = 500;
const BATCH_BYTES: usize = 4 * 1024 * 1024;
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(4);
/// How long a QR code works.
// Spec: tandem.SYN-9
/// `tandem.pairing-lifetime` in the spec.
pub const PAIRING_TTL: Duration = Duration::from_secs(10 * 60);
// Spec: DEV-4
/// The TCP port tried first; any free one if it's taken. Development builds
/// use 47842 so they never take the release app's 47832 on the same computer.
pub const RELEASE_PORT: u16 = 47832;
pub const DEV_PORT: u16 = 47842;
pub const PREFERRED_PORT: u16 = if cfg!(debug_assertions) { DEV_PORT } else { RELEASE_PORT };
/// The most a device may send before it's known to belong to the book.
const PRE_AUTH_LIMIT: usize = 64 * 1024;
/// Connections handled at once; more are turned away at the door.
const MAX_CONNECTIONS: usize = 8;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Hello {
    pub protocol: u32,
    pub device_id: String,
    pub name: String,
    pub platform: String,
    pub schema: i64,
    pub book_id: Option<String>,
    /// This device's current epoch (see `sync_epochs` in schema.ts).
    pub epoch: String,
    /// "dev" for a development build, "release" otherwise (absent, from a
    /// version before this existed: a release). The two never sync.
    #[serde(default)]
    pub build: String,
    /// Understands [`Msg::SkipDigest`] (absent from older versions, which
    /// then always get the full comparison).
    #[serde(default)]
    pub skips_idle_digest: bool,
    /// Takes large rows held back and asks for those it lacks (SYN-28;
    /// absent from older versions, which are sent every row whole).
    #[serde(default)]
    pub asks_for_large_rows: bool,
}

/// What kind of build this is, for [`Hello::build`].
pub fn build_kind() -> &'static str {
    if cfg!(debug_assertions) {
        "dev"
    } else {
        "release"
    }
}

// Spec: tandem.SYN-19
/// Whether two builds may sync: a development build never touches the real
/// app's data, whatever database it was given — unfinished code's mistakes
/// would otherwise reach every device.
fn same_build(a: &str, b: &str) -> bool {
    let norm = |k: &str| if k.is_empty() { "release" } else { k }.to_string();
    norm(a) == norm(b)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Msg {
    Hello(Hello),
    Join { device_id: String, name: String, platform: String },
    Welcome { book_id: String },
    /// What the sender knows of the receiver's history: how far it has
    /// pulled from it, and the epoch it last saw it in. Further than the
    /// receiver has recorded, or an epoch it never had, means the receiver
    /// is an older copy of itself (restored from a backup) — see
    /// [`check_not_stale`].
    Seen { pulled_from_you: i64, last_epoch: Option<String> },
    Pull { since: i64 },
    Batch(Batch),
    /// The large rows of a batch that this device lacks (SYN-28).
    Want { rows: Vec<RowKey> },
    /// Their current versions, as many as fit a batch: `answered` of the rows
    /// wanted, from the first (one it no longer has is left out).
    Rows { changes: Vec<engine::Change>, answered: usize },
    YourTurn,
    Finished,
    Digest(Digest),
    /// Nothing moved either way and the last sync ended identical: they still
    /// are, so the full comparison (a pass over every table) is skipped.
    SkipDigest,
    Refused { reason: String },
}

/// Who this device is, for sync.
#[derive(Debug, Clone)]
pub struct Identity {
    pub device_id: String,
    pub book_id: Option<String>,
    pub secret: Vec<u8>,
    pub public: Vec<u8>,
    pub name: String,
    pub platform: String,
}

pub fn platform() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else {
        "desktop"
    }
}

/// This device's identity, making its key pair the first time.
pub async fn identity(pool: &Db) -> Result<Identity> {
    let (device_id, book_id, secret, public): (String, Option<String>, Option<Vec<u8>>, Option<Vec<u8>>) = pool.with(|c| {
        sync_state::table
            .find(1)
            .select((sync_state::device_id, sync_state::book_id, sync_state::secret_key, sync_state::public_key))
            .first(c)
    })?;
    let (secret, public) = match (secret, public) {
        (Some(s), Some(p)) => (s, p),
        _ => {
            let (s, p) = wire::generate_keypair();
            pool.with(|c| diesel::update(sync_state::table.find(1)).set((sync_state::secret_key.eq(&s), sync_state::public_key.eq(&p))).execute(c))?;
            (s, p)
        }
    };
    let name: Option<String> = pool.with(|c| device_settings::table.find("sync_device_name").select(device_settings::value).first(c).optional())?;
    let name = name
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| if platform() == "android" { "Phone".into() } else { "Computer".into() });
    Ok(Identity { device_id, book_id, secret, public, name, platform: platform().into() })
}

async fn hello(pool: &Db, me: &Identity) -> Result<Hello> {
    Ok(Hello {
        protocol: PROTOCOL,
        device_id: me.device_id.clone(),
        name: me.name.clone(),
        platform: me.platform.clone(),
        schema: engine::schema_version(pool).await?,
        book_id: me.book_id.clone(),
        epoch: current_epoch(pool).await?,
        build: build_kind().into(),
        skips_idle_digest: true,
        asks_for_large_rows: true,
    })
}

/// The epoch to introduce this device with: the latest, or a new one if
/// anything has been written since it began. Peers remember it; a copy of
/// this database from before it — restored from a backup, a folder copied
/// back — never had it, and the first peer to meet that copy says so.
async fn current_epoch(pool: &Db) -> Result<String> {
    let seq = engine::local_state(pool).await?.seq;
    // The newest is the one written last: `rowid` order, which the builder can't name.
    let latest: Option<(String, i64)> = pool.with(|c| {
        sync_epochs::table
            .select((sync_epochs::epoch, sync_epochs::seq))
            .order(diesel::dsl::sql::<diesel::sql_types::BigInt>("rowid").desc())
            .first(c)
            .optional()
    })?;
    match latest {
        Some((epoch, at)) if at >= seq => Ok(epoch),
        _ => {
            let epoch = super::new_uuid();
            pool.with(|c| {
                diesel::insert_into(sync_epochs::table)
                    .values((sync_epochs::epoch.eq(&epoch), sync_epochs::seq.eq(seq), sync_epochs::created_at.eq(now_iso())))
                    .execute(c)
            })?;
            Ok(epoch)
        }
    }
}

async fn last_epoch_of(pool: &Db, peer: &str) -> Result<Option<String>> {
    Ok(pool.with(|c| sync_peers::table.find(peer).select(sync_peers::last_epoch).first::<Option<String>>(c).optional())?.flatten())
}

// Spec: tandem.SYN-8
/// Before anything else is read from an incoming connection: whether the key
/// it proved belongs to a device of this book (and isn't revoked). A
/// stranger is turned away before it can send anything of size.
async fn key_known(pool: &Db, key: &[u8]) -> Result<bool> {
    let k = hex::encode(key);
    let listed = pool.with(|c| diesel::select(diesel::dsl::exists(book_devices::table.filter(book_devices::public_key.eq(&k)))).get_result::<bool>(c))?;
    Ok(listed && !revoked(pool, &k)?)
}

/// Whether the key was taken out of the book.
fn revoked(pool: &Db, key: &str) -> Result<bool> {
    pool.with(|c| diesel::select(diesel::dsl::exists(book_revocations::table.find(key))).get_result(c))
}

/// The refusal when two devices run different versions, which reads right on
/// either of them and says which one to update.
fn older_version(older: &str, newer: &str) -> String {
    format!("{older} has an older version of Commonplace than {newer}: update {older} and they'll sync again")
}

// Spec: tandem.SYN-8, tandem.SYN-19
/// Whether `theirs` may sync with this device: the same book, the same
/// schema, a key the book lists and hasn't revoked — or, while joining (the
/// device list is still empty here), the key the QR code named.
///
/// A device is known by its key; its id can change (a restored copy takes a
/// new one, see `instance.rs`), and the new id arrives with the sync itself.
async fn check_peer(pool: &Db, me: &Hello, theirs: &Hello, proven_key: &[u8], vouched: Option<&[u8]>) -> Result<()> {
    // These refusals are also sent to the other device, which shows them as
    // they are: so they name both devices and never say "this" or "you".
    if theirs.protocol != me.protocol || theirs.schema != me.schema {
        let they_are_older = (theirs.protocol, theirs.schema) < (me.protocol, me.schema);
        let (older, newer) = if they_are_older { (theirs, me) } else { (me, theirs) };
        return Err(older_version(&older.name, &newer.name));
    }
    if !same_build(&me.build, &theirs.build) {
        let (dev, real) = if me.build == "dev" { (me, theirs) } else { (theirs, me) };
        return Err(format!(
            "{} is a development build and {} the real app: development builds never sync with the real app",
            dev.name, real.name
        ));
    }
    if me.book_id.is_none() || theirs.book_id != me.book_id {
        return Err("not in the same book".into());
    }
    if theirs.device_id == me.device_id {
        return Err("the other device has this device's id: one of them is a copy".into());
    }
    if let Some(k) = vouched {
        return if k == proven_key { Ok(()) } else { Err("the host's key changed mid-pairing".into()) };
    }
    let key = hex::encode(proven_key);
    if revoked(pool, &key)? {
        return Err(format!("{} was removed from this book", theirs.name));
    }
    let listed: Option<String> = pool.with(|c| book_devices::table.find(&theirs.device_id).select(book_devices::public_key).first(c).optional())?;
    match listed {
        Some(k) if k == key => Ok(()),
        Some(_) => Err(format!("{} presented a key the book doesn't know it by", theirs.name)),
        None if key_known(pool, proven_key).await? => Ok(()),
        None => Err(format!("{} isn't (or is no longer) in this book", theirs.name)),
    }
}

// Spec: tandem.SYN-16
/// After the hellos, each side says what it knows of the other's history. A
/// device that's been pulled from further than it has ever recorded, or seen
/// in an epoch it never had, is an older copy of itself: it takes a new id
/// (`instance::rotate`) and the sync stops here — the next one starts clean.
async fn check_not_stale(pool: &Db, pulled_from_me: i64, last_epoch: Option<String>) -> Result<()> {
    let mine = engine::local_state(pool).await?.seq;
    let unknown_epoch = match &last_epoch {
        Some(e) => !pool.with(|c| diesel::select(diesel::dsl::exists(sync_epochs::table.find(e))).get_result::<bool>(c))?,
        None => false,
    };
    if pulled_from_me > mine || unknown_epoch {
        super::instance::rotate(pool).await?;
        return Err("this device's database is an older copy of itself (restored?); it has taken a new id and will sync from scratch".into());
    }
    Ok(())
}

/// What a finished sync did.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Outcome {
    pub peer_id: String,
    pub peer_name: String,
    /// What this device took in.
    pub received: Received,
    /// Whether both devices ended holding exactly the same data.
    pub complete: bool,
    /// Tables that differed, when not.
    pub differences: Vec<String>,
    /// Nothing moved and the last sync had ended identical, so the full
    /// comparison was skipped.
    pub digest_skipped: bool,
    /// The address this device reached the other at; none when the other reached this one.
    pub via: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
pub struct Received {
    pub applied: usize,
    pub conflicts: usize,
    pub unique_merges: usize,
}

impl Received {
    fn add(&mut self, s: ApplyStats) {
        self.applied += s.applied;
        self.conflicts += s.conflicts;
        self.unique_merges += s.unique_merges;
    }
    pub fn changed_anything(&self) -> bool {
        self.applied + self.conflicts + self.unique_merges > 0
    }
}

use super::now_iso;

async fn record_outcome(pool: &Db, peer: &str, epoch: &str, addr: Option<SocketAddr>, complete: bool) -> Result<()> {
    let now = now_iso();
    pool.with(|c| {
        c.immediate_transaction(|c| {
            // An address and a completion stand until there's a new one.
            let before: Option<(Option<String>, Option<String>)> =
                sync_peers::table.find(peer).select((sync_peers::last_addr, sync_peers::last_complete_at)).first(c).optional()?;
            let (addr_before, complete_before) = before.unwrap_or_default();
            let last_addr = addr.map(|a| a.to_string()).or(addr_before);
            let last_complete_at = if complete { Some(now.clone()) } else { complete_before };
            let values = (
                sync_peers::last_addr.eq(&last_addr),
                sync_peers::last_sync_at.eq(&now),
                sync_peers::complete.eq(i64::from(complete)),
                sync_peers::last_complete_at.eq(&last_complete_at),
                sync_peers::last_epoch.eq(epoch),
            );
            diesel::insert_into(sync_peers::table)
                .values((sync_peers::device_id.eq(peer), values))
                .on_conflict(sync_peers::device_id)
                .do_update()
                .set(values)
                .execute(c)
        })
    })?;
    Ok(())
}

async fn expect(ch: &mut Channel) -> Result<Msg> {
    match ch.recv::<Msg>().await? {
        Msg::Refused { reason } => Err(reason),
        m => Ok(m),
    }
}

/// Pulls from the far side until it says it's done.
async fn pull(ch: &mut Channel, pool: &Db, peer: &str) -> Result<Received> {
    if let Some(m) = &ch.meter {
        m.phase(Direction::Receiving);
    }
    let mut got = Received::default();
    loop {
        let since = engine::pulled_from(pool, peer).await?;
        ch.send(&Msg::Pull { since }).await?;
        let Msg::Batch(mut batch) = expect(ch).await? else {
            return Err("expected a batch".into());
        };
        let moved = batch.changes.len() as u64;
        // Spec: SYN-28
        // Large rows come as their versions alone: those this device lacks
        // are asked for, and taken in first, without moving the cursor, so a
        // sync cut short meanwhile asks again next time.
        let (offered, whole): (Vec<_>, Vec<_>) = batch.changes.drain(..).partition(|c| c.held_back.is_some());
        batch.changes = whole;
        let mut wanted = engine::lacking(pool, &offered).await?;
        while !wanted.is_empty() {
            ch.send(&Msg::Want { rows: wanted.clone() }).await?;
            let Msg::Rows { changes, answered } = expect(ch).await? else {
                return Err("expected the rows asked for".into());
            };
            if answered == 0 || answered > wanted.len() || changes.iter().any(|c| c.held_back.is_some()) {
                return Err("the rows asked for came back wrong".into());
            }
            wanted.drain(..answered);
            let fetched = Batch { changes, upto: since, done: false, left: None };
            got.add(applied(ch, engine::apply(pool, peer, &fetched).await).await?);
        }
        got.add(applied(ch, engine::apply(pool, peer, &batch).await).await?);
        if let Some(m) = &ch.meter {
            m.rows(Direction::Receiving, moved, batch.left.map(|l| l.max(0) as u64));
        }
        if batch.done {
            return Ok(got);
        }
    }
}

/// What applying took in; when it failed, the far side is told why first.
async fn applied(ch: &mut Channel, r: Result<ApplyStats>) -> Result<ApplyStats> {
    if let Err(e) = &r {
        let _ = ch.send(&Msg::Refused { reason: format!("couldn't apply: {e}") }).await;
    }
    r
}

/// Answers the far side's pulls until it hands the turn back with `end`.
/// Returns how many changes it sent. Large rows are held back for a peer
/// that asks for the ones it lacks (SYN-28).
async fn serve_pulls(ch: &mut Channel, pool: &Db, peer: &str, end: &Msg, hold_back: bool) -> Result<usize> {
    if let Some(m) = &ch.meter {
        m.phase(Direction::Sending);
    }
    let mut sent = 0;
    loop {
        match expect(ch).await? {
            Msg::Pull { since } => {
                let batch = engine::export(pool, since, peer, BATCH_ROWS, BATCH_BYTES, hold_back).await?;
                let (n, left) = (batch.changes.len(), batch.left);
                sent += n;
                ch.send(&Msg::Batch(batch)).await?;
                if let Some(m) = &ch.meter {
                    m.rows(Direction::Sending, n as u64, left.map(|l| l.max(0) as u64));
                }
            }
            // Spec: SYN-28
            Msg::Want { rows } if hold_back && !rows.is_empty() => {
                let (changes, answered) = engine::current(pool, rows, BATCH_BYTES).await?;
                ch.send(&Msg::Rows { changes, answered }).await?;
            }
            m if &m == end => return Ok(sent),
            other => return Err(format!("unexpected message: {}", kind(&other))),
        }
    }
}

/// A message's kind, for an error (never its rows).
fn kind(m: &Msg) -> &'static str {
    match m {
        Msg::Hello(_) => "Hello",
        Msg::Join { .. } => "Join",
        Msg::Welcome { .. } => "Welcome",
        Msg::Seen { .. } => "Seen",
        Msg::Pull { .. } => "Pull",
        Msg::Batch(_) => "Batch",
        Msg::Want { .. } => "Want",
        Msg::Rows { .. } => "Rows",
        Msg::YourTurn => "YourTurn",
        Msg::Finished => "Finished",
        Msg::Digest(_) => "Digest",
        Msg::SkipDigest => "SkipDigest",
        Msg::Refused { .. } => "Refused",
    }
}

async fn compare_digests(pool: &Db, theirs: &Digest) -> Result<(bool, Vec<String>)> {
    let mine = engine::digest(pool).await?;
    let diff = engine::digest_differences(&mine, theirs);
    Ok((diff.is_empty(), diff))
}

async fn client_session(
    ch: &mut Channel,
    pool: &Db,
    me: &Hello,
    addr: Option<SocketAddr>,
    vouched: Option<&[u8]>,
) -> Result<Outcome> {
    ch.send(&Msg::Hello(me.clone())).await?;
    let Msg::Hello(theirs) = (match ch.recv_limited::<Msg>(PRE_AUTH_LIMIT).await? {
        Msg::Refused { reason } => return Err(reason),
        m => m,
    }) else {
        return Err("expected a hello".into());
    };
    check_peer(pool, me, &theirs, &ch.remote_key, vouched).await?;
    // Spec: SYN-29
    ch.meter = Some(Meter::new(&me.device_id, &theirs.device_id, &theirs.name));
    ch.send(&Msg::Seen {
        pulled_from_you: engine::pulled_from(pool, &theirs.device_id).await?,
        last_epoch: last_epoch_of(pool, &theirs.device_id).await?,
    })
    .await?;
    let Msg::Seen { pulled_from_you, last_epoch } = expect(ch).await? else {
        return Err("expected how far it has pulled".into());
    };
    check_not_stale(pool, pulled_from_you, last_epoch).await?;
    let received = pull(ch, pool, &theirs.device_id).await?;
    ch.send(&Msg::YourTurn).await?;
    let sent = serve_pulls(ch, pool, &theirs.device_id, &Msg::Finished, theirs.asks_for_large_rows).await?;
    // A sync that moved nothing, after one that ended identical: still
    // identical. Skipping the comparison makes the frequent idle syncs cheap.
    let idle = !received.changed_anything()
        && sent == 0
        && me.skips_idle_digest
        && theirs.skips_idle_digest
        && was_complete(pool, &theirs.device_id).await?;
    if idle {
        ch.send(&Msg::SkipDigest).await?;
        record_outcome(pool, &theirs.device_id, &theirs.epoch, addr, true).await?;
        return Ok(Outcome {
            peer_id: theirs.device_id,
            peer_name: theirs.name,
            received,
            complete: true,
            differences: vec![],
            digest_skipped: true,
            via: addr.map(|a| a.to_string()),
        });
    }
    ch.send(&Msg::Digest(engine::digest(pool).await?)).await?;
    let Msg::Digest(their_digest) = expect(ch).await? else {
        return Err("expected a digest".into());
    };
    let (complete, differences) = compare_digests(pool, &their_digest).await?;
    record_outcome(pool, &theirs.device_id, &theirs.epoch, addr, complete).await?;
    engine::remove_orphans(pool).await?;
    Ok(Outcome { peer_id: theirs.device_id, peer_name: theirs.name, received, complete, differences, digest_skipped: false, via: addr.map(|a| a.to_string()) })
}

/// Whether the last finished sync with `peer` ended with both identical.
async fn was_complete(pool: &Db, peer: &str) -> Result<bool> {
    Ok(pool.with(|c| sync_peers::table.find(peer).select(sync_peers::complete).first::<i64>(c).optional())? == Some(1))
}

async fn server_session(ch: &mut Channel, pool: &Db, me: &Hello, theirs: Hello) -> Result<Outcome> {
    if let Err(reason) = check_peer(pool, me, &theirs, &ch.remote_key, None).await {
        let _ = ch.send(&Msg::Refused { reason: reason.clone() }).await;
        return Err(reason);
    }
    ch.send(&Msg::Hello(me.clone())).await?;
    // Spec: SYN-29
    ch.meter = Some(Meter::new(&me.device_id, &theirs.device_id, &theirs.name));
    let Msg::Seen { pulled_from_you, last_epoch } = expect(ch).await? else {
        return Err("expected how far it has pulled".into());
    };
    ch.send(&Msg::Seen {
        pulled_from_you: engine::pulled_from(pool, &theirs.device_id).await?,
        last_epoch: last_epoch_of(pool, &theirs.device_id).await?,
    })
    .await?;
    check_not_stale(pool, pulled_from_you, last_epoch).await?;
    serve_pulls(ch, pool, &theirs.device_id, &Msg::YourTurn, theirs.asks_for_large_rows).await?;
    let received = pull(ch, pool, &theirs.device_id).await?;
    ch.send(&Msg::Finished).await?;
    let their_digest = match expect(ch).await? {
        Msg::Digest(d) => d,
        // The client saw nothing move after a sync that ended identical.
        Msg::SkipDigest if me.skips_idle_digest => {
            record_outcome(pool, &theirs.device_id, &theirs.epoch, None, true).await?;
            return Ok(Outcome {
                peer_id: theirs.device_id,
                peer_name: theirs.name,
                received,
                complete: true,
                differences: vec![],
                digest_skipped: true,
                via: None,
            });
        }
        _ => return Err("expected a digest".into()),
    };
    ch.send(&Msg::Digest(engine::digest(pool).await?)).await?;
    let (complete, differences) = compare_digests(pool, &their_digest).await?;
    record_outcome(pool, &theirs.device_id, &theirs.epoch, None, complete).await?;
    engine::remove_orphans(pool).await?;
    Ok(Outcome { peer_id: theirs.device_id, peer_name: theirs.name, received, complete, differences, digest_skipped: false, via: None })
}

// ---------------------------------------------------------------------------
// One sync at a time, per process
// ---------------------------------------------------------------------------

/// Devices (by id) with a sync running in this process. Keyed by device
/// rather than one lock for the process, so the tests can run two devices in
/// one process; in the app there's one device, and the background sync on
/// Android shares this with the app when both are alive.
static BUSY: Mutex<std::collections::BTreeSet<String>> = Mutex::new(std::collections::BTreeSet::new());

struct Busy(String);

impl Drop for Busy {
    fn drop(&mut self) {
        if let Ok(mut b) = BUSY.lock() {
            b.remove(&self.0);
        }
    }
}

fn try_busy(device: &str) -> Option<Busy> {
    let mut b = BUSY.lock().ok()?;
    b.insert(device.to_string()).then(|| Busy(device.to_string()))
}

// Spec: tandem.SYN-1, tandem.SYN-4
/// Syncs with the device at `addr`. `Ok(None)` when a sync is already running
/// here (it'll come round again).
pub async fn sync_with(pool: &Db, addrs: &[SocketAddr]) -> Result<Option<Outcome>> {
    let me = identity(pool).await?;
    let Some(_guard) = try_busy(&me.device_id) else {
        return Ok(None);
    };
    // Spec: tandem.SYN-5, tandem.SYN-24
    // Every address the device is known at, at once (as Murmur does): the first to answer wins.
    let (stream, addr) = super::check::connect_any(&super::check::candidates(addrs)).await.map_err(|tried| tried.join("; "))?;
    let mut ch = Channel::initiate(stream, PURPOSE_SYNC, &me.secret, None).await?;
    // Whoever answered at a discovered address has to be one of the book's
    // devices before this one sends or reads anything more.
    if !key_known(pool, &ch.remote_key).await? {
        return Err(format!("{addr}: answered by a device outside the book"));
    }
    let hello = hello(pool, &me).await?;
    match client_session(&mut ch, pool, &hello, Some(addr), None).await {
        // The other side is mid-sync with someone (or just finishing with
        // us): not a failure, just another time.
        Err(e) if e == "busy" => Ok(None),
        r => r.map(Some),
    }
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

// Spec: tandem.SYN-9
/// What the QR code carries.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PairingOffer {
    pub book_id: String,
    pub host_id: String,
    pub host_name: String,
    #[serde(with = "serde_bytes")]
    pub host_key: Vec<u8>,
    pub token: [u8; 32],
    pub addrs: Vec<String>,
}

const OFFER_PREFIX: &str = "mybook-pair:1:";

impl PairingOffer {
    pub fn encode(&self) -> String {
        let bytes = rmp_serde::to_vec(self).expect("serializable");
        format!("{OFFER_PREFIX}{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
    }

    pub fn decode(s: &str) -> Result<PairingOffer> {
        let body = s.trim().strip_prefix(OFFER_PREFIX).ok_or("not a Commonplace pairing code")?;
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(body)
            .map_err(|_| "the pairing code is damaged")?;
        rmp_serde::from_slice(&bytes).map_err(|_| "the pairing code is damaged".into())
    }
}

/// A QR code on screen, waiting to be scanned: a pairing code, or (with
/// `asking`) this device's own code asking to join. One at a time.
#[derive(Clone)]
pub struct PendingPairing {
    pub token: [u8; 32],
    pub expires: Instant,
    pub asking: Option<Asking>,
}

// Spec: SYN-27
/// What this device needs while its own code asks to join a book.
#[derive(Clone)]
pub struct Asking {
    /// The key it joins under, which the code names: fresh, as a joining device's is.
    secret: Vec<u8>,
    public: Vec<u8>,
    /// Where to save a copy of what it holds first, when the author agreed to
    /// replace it; none: it joins only while it holds nothing.
    backup_to: Option<std::path::PathBuf>,
    /// How the join went, once a device of the book scanned the code.
    pub done: AskDone,
}

/// The join an ask ended in: what it took in and where the copy of what was
/// here went, or why it failed.
pub type AskDone = Arc<Mutex<Option<Result<(Outcome, Option<String>)>>>>;

pub type PairingSlot = Arc<Mutex<Option<PendingPairing>>>;

// Spec: tandem.SYN-25
/// The tag a device advertises (mDNS) while it shows a code, so the device
/// that scans it finds it on the network: derived from the code's secret,
/// which it doesn't give away.
pub fn pair_tag(token: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(b"mybook-pair-tag:");
    h.update(token);
    hex::encode(&h.finalize()[..8])
}

/// Puts this device in a book of its own if it isn't in one, listing itself
/// as its first device.
pub async fn ensure_book(pool: &Db) -> Result<Identity> {
    let me = identity(pool).await?;
    if me.book_id.is_some() {
        // Make sure this device is listed (it would be, unless removed).
        list_device(pool, &me.device_id, &me.name, &hex::encode(&me.public), &me.platform)?;
        return Ok(me);
    }
    let book = super::new_uuid();
    pool.with(|c| diesel::update(sync_state::table.find(1)).set(sync_state::book_id.eq(&book)).execute(c))?;
    Box::pin(ensure_book(pool)).await
}

/// Lists a device in the book, unless it's listed already.
fn list_device(pool: &Db, id: &str, name: &str, key: &str, platform: &str) -> Result<()> {
    pool.with(|c| {
        diesel::insert_into(book_devices::table)
            .values((
                book_devices::id.eq(id),
                book_devices::name.eq(name),
                book_devices::public_key.eq(key),
                book_devices::platform.eq(platform),
                book_devices::added_at.eq(now_iso()),
            ))
            .on_conflict(book_devices::id)
            .do_nothing()
            .execute(c)
    })?;
    Ok(())
}

/// Starts a pairing: a fresh one-time token, and the code to show.
pub async fn offer(pool: &Db, slot: &PairingSlot, addrs: Vec<String>) -> Result<PairingOffer> {
    let me = ensure_book(pool).await?;
    let token: [u8; 32] = rand::random();
    *slot.lock().map_err(|e| e.to_string())? = Some(PendingPairing { token, expires: Instant::now() + PAIRING_TTL, asking: None });
    Ok(PairingOffer {
        book_id: me.book_id.expect("ensured"),
        host_id: me.device_id,
        host_name: me.name,
        host_key: me.public,
        token,
        addrs,
    })
}

/// Joins the book `offer` came from. Without `replace` this device must hold
/// none of the author's data; with it, whatever it holds is replaced by the
/// book's (the caller saves a copy first — see `service::backup_before_join`).
/// Ends with everything the host has.
pub async fn join(pool: &Db, offer: &PairingOffer, found: &[SocketAddr], replace: bool) -> Result<Outcome> {
    let held = engine::data_tables(pool).await?;
    if !held.is_empty() && !replace {
        return Err(format!(
            "this device already holds data ({}), so it can't join — only an empty device can",
            held.join(", ")
        ));
    }
    let me = identity(pool).await?;
    let Some(_guard) = try_busy(&me.device_id) else {
        return Err("a sync is running; try again in a moment".into());
    };
    // A fresh key for a fresh member: a device once removed (its key revoked)
    // can be paired again, and a key never outlives the device's place. Kept
    // in memory until the host lets this device in: a failed join changes
    // nothing here.
    let (secret, public) = wire::generate_keypair();
    // Spec: tandem.SYN-25, tandem.SYN-24
    // Where the host was found showing this code (mDNS, every address it
    // has), and the addresses the code holds: all at once, the first to
    // answer wins; each one's failure says what it means.
    let mut addrs: Vec<SocketAddr> = found.to_vec();
    addrs.extend(offer.addrs.iter().filter_map(|a| a.parse::<SocketAddr>().ok()));
    addrs.dedup();
    if addrs.is_empty() {
        return Err(format!("couldn't reach {}: the code holds no address, and it wasn't found nearby", offer.host_name));
    }
    let (stream, addr) = super::check::connect_any(&super::check::candidates(&addrs))
        .await
        .map_err(|tried| format!("couldn't reach {}: {}", offer.host_name, tried.join("; ")))?;
    let mut ch = match Channel::initiate(stream, PURPOSE_PAIR, &secret, Some(&offer.token)).await {
        Ok(ch) => ch,
        Err(_) => return Err("the code has expired or was already used; show a new one".into()),
    };
    if ch.remote_key != offer.host_key {
        return Err("the device that answered isn't the one that showed the code".into());
    }
    enter(&mut ch, pool, &me, (&secret, &public), Some(&offer.book_id), replace, Some(addr)).await
}

/// The joining side, once it knows who it's talking to: asks to be let in
/// under `keys` (the ones it proved in the handshake), and only once it has
/// been, empties out — a refusal leaves this device exactly as it was — and
/// syncs everything over. `book`: the book it expects, when it knows.
async fn enter(
    ch: &mut Channel,
    pool: &Db,
    me: &Identity,
    keys: (&[u8], &[u8]),
    book: Option<&str>,
    replace: bool,
    addr: Option<SocketAddr>,
) -> Result<Outcome> {
    let new_id = super::new_uuid();
    ch.send(&Msg::Join { device_id: new_id.clone(), name: me.name.clone(), platform: me.platform.clone() }).await?;
    let book_id = match expect(ch).await? {
        Msg::Welcome { book_id } if book.is_none_or(|b| b == book_id) => book_id,
        _ => return Err("the host didn't let this device in".into()),
    };
    engine::reset_for_join(pool, &book_id, &new_id, Some(keys), replace).await?;
    let me = identity(pool).await?;
    let hello = hello(pool, &me).await?;
    let host_key = ch.remote_key.clone();
    client_session(ch, pool, &hello, addr, Some(&host_key)).await
}

/// The book's side of a join, from the joining device's first message: lets
/// it in under the key it proved in the handshake, whatever it claims, then
/// syncs everything over to it.
async fn admit(ch: &mut Channel, pool: &Db, first: Msg) -> Result<Outcome> {
    let (device_id, name, platform) = match first {
        Msg::Join { device_id, name, platform } => (device_id, name, platform),
        Msg::Refused { reason } => return Err(reason),
        _ => return Err("expected a join".into()),
    };
    let me = ensure_book(pool).await?;
    let key = hex::encode(&ch.remote_key);
    let taken: Option<String> = pool.with(|c| book_devices::table.find(&device_id).select(book_devices::public_key).first(c).optional())?;
    if revoked(pool, &key)? || taken.is_some_and(|k| k != key) {
        let _ = ch.send(&Msg::Refused { reason: "that device can't join".into() }).await;
        return Err("refused a join under another device's id or a revoked key".into());
    }
    // Listed under the key it proved, whatever it claims.
    list_device(pool, &device_id, &name, &key, &platform)?;
    ch.send(&Msg::Welcome { book_id: me.book_id.clone().expect("ensured") }).await?;
    let Msg::Hello(theirs) = expect(ch).await? else {
        return Err("expected a hello".into());
    };
    let hello = hello(pool, &me).await?;
    server_session(ch, pool, &hello, theirs).await
}

// ---------------------------------------------------------------------------
// Joining the other way round: this device shows a code, the book's scans it
// ---------------------------------------------------------------------------

// Spec: SYN-27
/// What a code asking to join carries: who shows it, the key it will join
/// under, a one-time token and where it listens.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JoinAsk {
    pub name: String,
    #[serde(with = "serde_bytes")]
    pub key: Vec<u8>,
    pub token: [u8; 32],
    pub addrs: Vec<String>,
}

const ASK_PREFIX: &str = "mybook-ask:1:";

impl JoinAsk {
    pub fn encode(&self) -> String {
        let bytes = rmp_serde::to_vec(self).expect("serializable");
        format!("{ASK_PREFIX}{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
    }

    pub fn decode(s: &str) -> Result<JoinAsk> {
        let body = s.trim().strip_prefix(ASK_PREFIX).ok_or("not a Commonplace code asking to join")?;
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(body).map_err(|_| "the code is damaged")?;
        rmp_serde::from_slice(&bytes).map_err(|_| "the code is damaged".into())
    }
}

/// Shows a code asking to join (in place of any code on screen): a fresh key
/// to join under, a fresh one-time token. With `backup_to`, the author has
/// agreed that what this device holds is replaced, a copy saved there first;
/// without, it joins only while it holds nothing. `done` hears how it went.
pub async fn ask(pool: &Db, slot: &PairingSlot, addrs: Vec<String>, backup_to: Option<std::path::PathBuf>) -> Result<(JoinAsk, AskDone)> {
    let me = identity(pool).await?;
    let (secret, public) = wire::generate_keypair();
    let token: [u8; 32] = rand::random();
    let done: AskDone = Arc::default();
    let asking = Asking { secret, public: public.clone(), backup_to, done: done.clone() };
    *slot.lock().map_err(|e| e.to_string())? = Some(PendingPairing { token, expires: Instant::now() + PAIRING_TTL, asking: Some(asking) });
    Ok((JoinAsk { name: me.name, key: public, token, addrs }, done))
}

/// Lets in the device that showed `ask`: connects to it (where it was found
/// showing the code, and the addresses the code holds, all at once), checks
/// it's the device the code named, and brings it everything this book has.
/// This device starts a book of its own if it isn't in one.
pub async fn invite(pool: &Db, ask: &JoinAsk, found: &[SocketAddr]) -> Result<Outcome> {
    let me = ensure_book(pool).await?;
    let Some(_guard) = try_busy(&me.device_id) else {
        return Err("a sync is running; try again in a moment".into());
    };
    let mut addrs: Vec<SocketAddr> = found.to_vec();
    addrs.extend(ask.addrs.iter().filter_map(|a| a.parse::<SocketAddr>().ok()));
    addrs.dedup();
    if addrs.is_empty() {
        return Err(format!("couldn't reach {}: the code holds no address, and it wasn't found nearby", ask.name));
    }
    let (stream, addr) = super::check::connect_any(&super::check::candidates(&addrs))
        .await
        .map_err(|tried| format!("couldn't reach {}: {}", ask.name, tried.join("; ")))?;
    let expired = || format!("the code on {} has expired or was already used; show a new one there", ask.name);
    let mut ch = Channel::initiate(stream, PURPOSE_INVITE, &me.secret, Some(&ask.token)).await.map_err(|_| expired())?;
    if ch.remote_key != ask.key {
        return Err("the device that answered isn't the one that showed the code".into());
    }
    // The token is proven only by the handshake's last message, which the
    // other side checks: a wrong one shows here, as the connection closing.
    let first = ch.recv_limited::<Msg>(PRE_AUTH_LIMIT).await.map_err(|_| expired())?;
    let mut outcome = admit(&mut ch, pool, first).await?;
    outcome.via = Some(addr.to_string());
    Ok(outcome)
}

/// The joining side of an invite, on the connection the book's device
/// opened: refuses while it holds data the author didn't agree to replace,
/// saves a copy of it when they did, and joins.
async fn joined_by(ch: &mut Channel, pool: &Db, asking: &Asking) -> Result<(Outcome, Option<String>)> {
    let me = identity(pool).await?;
    let held = engine::data_tables(pool).await?;
    let backup = match (&asking.backup_to, held.is_empty()) {
        (_, true) => None,
        (Some(dir), false) => Some(super::service::backup_before_join(pool, dir).await?.to_string_lossy().into_owned()),
        (None, false) => {
            let reason = format!("{} holds data now, so it can't join as it is; show the code there again", me.name);
            let _ = ch.send(&Msg::Refused { reason: reason.clone() }).await;
            return Err(reason);
        }
    };
    let outcome = enter(ch, pool, &me, (&asking.secret, &asking.public), None, asking.backup_to.is_some(), None).await?;
    Ok((outcome, backup))
}

// ---------------------------------------------------------------------------
// The listening side
// ---------------------------------------------------------------------------

/// Handles one incoming connection: a sync, a device joining with the
/// code currently on screen, or a device of a book letting this one in.
pub async fn serve(pool: &Db, mut stream: TcpStream, slot: &PairingSlot) -> Result<Outcome> {
    let me = identity(pool).await?;
    match Channel::purpose(&mut stream).await? {
        PURPOSE_SYNC => {
            let mut ch = Channel::respond(stream, &me.secret, None).await?;
            if !key_known(pool, &ch.remote_key).await? {
                return Err("a device outside the book knocked".into());
            }
            let Msg::Hello(theirs) = ch.recv_limited::<Msg>(PRE_AUTH_LIMIT).await? else {
                return Err("expected a hello".into());
            };
            let Some(_guard) = try_busy(&me.device_id) else {
                let _ = ch.send(&Msg::Refused { reason: "busy".into() }).await;
                return Err("busy".into());
            };
            let hello = hello(pool, &me).await?;
            server_session(&mut ch, pool, &hello, theirs).await
        }
        PURPOSE_PAIR => {
            let token = {
                let slot = slot.lock().map_err(|e| e.to_string())?;
                match slot.as_ref() {
                    Some(p) if p.expires > Instant::now() && p.asking.is_none() => p.token,
                    _ => return Err("no pairing code is showing".into()),
                }
            };
            let mut ch = Channel::respond(stream, &me.secret, Some(&token)).await?;
            // Busy: say so before the code is used up, so it can be scanned again.
            let Some(_guard) = try_busy(&me.device_id) else {
                let _ = ch.send(&Msg::Refused { reason: "busy; scan again in a moment".into() }).await;
                return Err("busy".into());
            };
            // The token is good for one device only.
            use_up(slot, &token)?;
            let first = ch.recv_limited::<Msg>(PRE_AUTH_LIMIT).await?;
            admit(&mut ch, pool, first).await
        }
        // Spec: SYN-27
        PURPOSE_INVITE => {
            let (token, asking) = {
                let slot = slot.lock().map_err(|e| e.to_string())?;
                match slot.as_ref() {
                    Some(PendingPairing { token, expires, asking: Some(a) }) if *expires > Instant::now() => (*token, a.clone()),
                    _ => return Err("no code asking to join is showing".into()),
                }
            };
            // Keyed with the code's token, under the key the code named.
            let mut ch = Channel::respond(stream, &asking.secret, Some(&token)).await?;
            let Some(_guard) = try_busy(&me.device_id) else {
                let _ = ch.send(&Msg::Refused { reason: "busy; scan again in a moment".into() }).await;
                return Err("busy".into());
            };
            use_up(slot, &token)?;
            let result = joined_by(&mut ch, pool, &asking).await;
            if let Ok(mut done) = asking.done.lock() {
                *done = Some(result.clone());
            }
            result.map(|(outcome, _)| outcome)
        }
        _ => Err("not a Commonplace connection".into()),
    }
}

/// Takes the code on screen down once a device has used it: it's good for one.
fn use_up(slot: &PairingSlot, token: &[u8; 32]) -> Result<()> {
    let mut slot = slot.lock().map_err(|e| e.to_string())?;
    match slot.as_ref() {
        Some(p) if &p.token == token => {
            *slot = None;
            Ok(())
        }
        _ => Err("pairing code already used".into()),
    }
}

/// Listens for other devices, on [`PREFERRED_PORT`] if it's free. Each
/// connection is handled on its own task; `on_outcome` hears how it went.
pub async fn listen<F>(pool: Db, slot: PairingSlot, bind_ip: &str, on_outcome: F) -> Result<(u16, tokio::task::JoinHandle<()>)>
where
    F: Fn(Result<Outcome>) + Send + Sync + 'static,
{
    let listener = if bind_ip == "0.0.0.0" {
        // Spec: tandem.SYN-5
        // IPv6 and IPv4 on one socket, as Murmur listens: a device may be
        // reachable over one and not the other.
        match dual_stack(PREFERRED_PORT).or_else(|_| dual_stack(0)) {
            Ok(l) => l,
            Err(_) => match TcpListener::bind((bind_ip, PREFERRED_PORT)).await {
                Ok(l) => l,
                Err(_) => TcpListener::bind((bind_ip, 0)).await.map_err(|e| e.to_string())?,
            },
        }
    } else {
        match TcpListener::bind((bind_ip, PREFERRED_PORT)).await {
            Ok(l) => l,
            Err(_) => TcpListener::bind((bind_ip, 0)).await.map_err(|e| e.to_string())?,
        }
    };
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let on_outcome = Arc::new(on_outcome);
    let permits = Arc::new(tokio::sync::Semaphore::new(MAX_CONNECTIONS));
    let handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else { continue };
            let Ok(permit) = permits.clone().try_acquire_owned() else {
                drop(stream);
                continue;
            };
            let (pool, slot, on_outcome) = (pool.clone(), slot.clone(), on_outcome.clone());
            tokio::spawn(async move {
                on_outcome(serve(&pool, stream, &slot).await);
                drop(permit);
            });
        }
    });
    Ok((port, handle))
}

/// A listener on every IPv6 and IPv4 address at once.
fn dual_stack(port: u16) -> std::io::Result<TcpListener> {
    use socket2::{Domain, Protocol, Socket, Type};
    let s = Socket::new(Domain::IPV6, Type::STREAM, Some(Protocol::TCP))?;
    s.set_only_v6(false)?;
    s.set_reuse_address(true)?;
    s.bind(&SocketAddr::from((std::net::Ipv6Addr::UNSPECIFIED, port)).into())?;
    s.listen(16)?;
    s.set_nonblocking(true)?;
    TcpListener::from_std(s.into())
}

/// This device's addresses on the local network, for the QR code.
pub fn local_addrs(port: u16) -> Vec<String> {
    let mut out: Vec<String> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback())
        .filter_map(|i| match i.addr {
            // Spec: tandem.SYN-23
            // A lone address (/32) is a VPN's or a gateway's, not a local network another device is on.
            if_addrs::IfAddr::V4(v4) if v4.netmask == std::net::Ipv4Addr::BROADCAST => None,
            if_addrs::IfAddr::V4(v4) if v4.ip.is_private() || v4.ip.is_link_local() => Some(format!("{}:{port}", v4.ip)),
            // Spec: tandem.SYN-5
            // IPv6 too: unique-local and global ones as they are, link-local
            // ones without a scope (the scanning device tries each of its own).
            if_addrs::IfAddr::V6(v6) if v6.prefixlen < 128 && (v6.ip.is_unique_local() || v6.ip.is_unicast_link_local() || (v6.ip.segments()[0] & 0xe000) == 0x2000) => {
                Some(format!("[{}]:{port}", v6.ip))
            }
            _ => None,
        })
        .collect();
    out.sort();
    out.dedup();
    // Every IPv4 address, and at most a few IPv6 ones, local ones first: the code stays small enough to scan.
    let (v4, mut v6): (Vec<String>, Vec<String>) = out.into_iter().partition(|a| !a.starts_with('['));
    v6.sort_by_key(|a| if a.starts_with("[fd") || a.starts_with("[fc") { 0 } else if a.starts_with("[fe8") { 1 } else { 2 });
    v4.into_iter().chain(v6.into_iter().take(3)).collect()
}

// Spec: tandem.SYN-6
/// A short tag for the book, for discovery: devices of other books on the
/// same network ignore each other without learning the book's id.
pub fn book_tag(book_id: &str) -> String {
    hex::encode(&Sha256::digest(format!("mybook-book:{book_id}").as_bytes())[..8])
}

#[cfg(test)]
mod tests;
