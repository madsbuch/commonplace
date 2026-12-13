//! Making a recording (AUD-5, AUD-6, AUD-7, AUD-13). A recording is made as
//! it's listened to: a worker per recording keeps `audio.lead` ahead of where
//! the listener is (`listen`: from the web view's player on a computer, from
//! the native player's state on Android, asked here every few seconds so it
//! goes on with the app in the background), writing a chunk of the script
//! when it's reached (script.rs) and speaking its passages a few at once, each
//! a piece of its own: Opus in WebM in `recording_pieces`, which syncs, so
//! nothing is made twice and any device plays what's made. Paused, it stops
//! once the lead is made. `make_all` makes the rest at once instead, on the
//! device that asked, carrying on when the app starts again.
//!
//! On Android, Rust also sets what the native player plays (the made pieces
//! around where it starts, a file each) and adds pieces to it as they're made.

use super::encode::{resample, OpusStream};
use super::local_tts::{self, LocalTtsService};
use super::plan::{self, Next, PieceKey, Script, Slot};
use super::script as writer;
use super::speech::{speak, SpeakError};
use crate::diagnostics::{self, Level};
use futures_util::StreamExt;
use serde_json::json;
use sha2::{Digest, Sha256};
use crate::db::Db;
use crate::schema::{ai_usage, device_settings, listening, recording_files, recording_pieces, recordings, settings, speech_clips};
use diesel::prelude::*;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_audio_player::{AudioPlayerExt, Queue, QueueItem};
use tauri_plugin_http::reqwest;
use tokio::sync::Notify;

type Result<T> = std::result::Result<T, String>;

/// Passages spoken at once.
const PARALLEL: usize = 3;
// Spec: WORK-4
/// Seconds to wait before each try again when the network fails: three minutes
/// in all (`work.network-patience`). A refusal that won't change is tried once
/// more; an answer that can't be read, twice.
const NETWORK_WAITS: [u64; 7] = [2, 5, 10, 20, 30, 45, 68];
const REFUSED_WAITS: [u64; 1] = [2];
const UNUSABLE_WAITS: [u64; 2] = [1, 2];
/// Retry interval (seconds) after `NETWORK_WAITS` when actively playing on mobile
/// through a longer signal dead zone; woken immediately when connectivity returns.
const DEAD_ZONE_RETRY_SECS: u64 = 30;
/// With nothing to make, a worker waits this long for the listener to move on, then stops.
const IDLE: Duration = Duration::from_secs(10 * 60);
/// How often, while the native player has a recording, Rust asks it where it is.
const POLL: Duration = Duration::from_secs(3);
/// How often, while playing, where the native player is is kept.
const SAVE_EVERY: Duration = Duration::from_secs(10);

/// What a recording's worker is to make.
#[derive(Clone)]
struct Target {
    /// Where the listener is; the start when not known.
    from: Option<PieceKey>,
    /// All of it at once (AUD-13), not just ahead of the listener.
    all: bool,
    /// Current playback speed (scales rolling lead so listener keeps 5 min real time ahead).
    speed: f64,
    /// True while Android's `PlaybackService` is actively playing or recovering from underrun:
    /// holds wake lock in `PlaybackService` instead of restarting `WorkService` from background.
    native_active: bool,
    /// Chapters asked to be made now, all of each (AUD-18), after what's ahead of the listener.
    chapters: std::collections::BTreeSet<usize>,
    /// When it last changed.
    at: Instant,
    wake: Arc<Notify>,
}

/// What the native player has: a recording's pieces up to `last`, plus any pending chapter skip.
struct Native {
    recording: String,
    last: Option<PieceKey>,
    speed: f64,
    jump_to_chapter: Option<usize>,
}

#[derive(Default)]
pub struct AudioService {
    targets: Mutex<HashMap<String, Target>>,
    running: Mutex<HashSet<String>>,
    native: Mutex<Option<Native>>,
    polling: Mutex<bool>,
    /// Notified when Android reports network connectivity returned (wakes retry sleeps).
    network_wake: Arc<Notify>,
    /// Held while a recording's script is written back.
    scripts: tokio::sync::Mutex<()>,
}

/// A passage's key, as recordings made before kept their PCM: the model, the voice and the text.
pub fn clip_key(model: &str, voice: &str, text: &str) -> String {
    hex::encode(Sha256::digest(format!("{model}\u{1}{voice}\u{1}{text}").as_bytes()))
}

// Spec: AUD-14
/// A piece's key: what it is (the speech model, the voice, the passage), never where it falls; the same in every recording.
pub fn speech_key(model: &str, voice: &str, text: &str) -> String {
    hex::encode(Sha256::digest(format!("piece/1\u{1}{model}\u{1}{voice}\u{1}{text}").as_bytes()))
}

/// A TypeID for a ledger row, time-ordered as the app's own are.
fn ledger_id() -> String {
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let mut b: [u8; 16] = rand::random();
    b[..6].copy_from_slice(&ms.to_be_bytes()[2..]);
    b[6] = 0x70 | (b[6] & 0x0f);
    b[8] = 0x80 | (b[8] & 0x3f);
    crate::type_id::type_id("ai_usage", b)
}

fn work_id(id: &str) -> String {
    format!("audio:{id}")
}

async fn set_status(pool: &Db, id: &str, status: &str, error: Option<&str>) -> Result<()> {
    pool.with(|c| {
        diesel::update(recordings::table.find(id))
            .set((recordings::status.eq(status), recordings::error.eq(error), recordings::updated_at.eq(crate::sync::now_iso())))
            .execute(c)
    })?;
    Ok(())
}

async fn setting(pool: &Db, key: &str) -> Option<String> {
    pool.with(|c| settings::table.find(key).select(settings::value).first::<String>(c).optional()).ok().flatten().filter(|v| !v.trim().is_empty())
}

async fn device_setting(pool: &Db, key: &str) -> Option<String> {
    pool.with(|c| device_settings::table.find(key).select(device_settings::value).first::<String>(c).optional())
        .ok()
        .flatten()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// How a passage is synthesized: OpenRouter cloud TTS or on-device Rust Qwen3-TTS.
#[derive(Clone, Copy)]
enum SpeechBackend<'a> {
    OpenRouter { key: &'a str },
    OnDevice { instruct: Option<&'a str> },
}

/// Device-local on-device Qwen3-TTS configuration (computers only; never synced).
#[derive(Clone, Debug)]
pub(crate) struct LocalTtsConfig {
    pub(crate) instruct: Option<String>,
}

/// Reads this device's on-device Qwen3-TTS settings when enabled and downloaded.
pub(crate) async fn local_tts_config(app: &AppHandle, pool: &Db) -> Option<LocalTtsConfig> {
    let enabled = device_setting(pool, "local_tts_enabled").await?;
    if enabled != "1" && !enabled.eq_ignore_ascii_case("true") {
        return None;
    }
    if !app.state::<Arc<LocalTtsService>>().is_ready(app) {
        return None;
    }
    let instruct = device_setting(pool, "local_tts_instruct").await;
    Some(LocalTtsConfig { instruct })
}

/// Which speech backend this device will use right now (`"cuda"`, `"metal"`, `"cpu"`, or `"openrouter"`).
pub(crate) async fn active_engine_label(app: &AppHandle, pool: &Db) -> String {
    if local_tts_config(app, pool).await.is_some() {
        app.state::<Arc<LocalTtsService>>()
            .model_status(app)
            .map(|s| s.accelerator.to_string())
            .unwrap_or_else(|_| "cpu".to_string())
    } else {
        "openrouter".to_string()
    }
}

/// Speaks one short sample sentence through the built-in Rust Qwen3-TTS engine for Settings preview.
pub async fn test_local_speech(app: &AppHandle, pool: &Db, sample: &str, instruct_override: Option<&str>) -> Result<serde_json::Value> {
    let instruct = match instruct_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => Some(s.to_string()),
        None => device_setting(pool, "local_tts_instruct").await,
    };
    let svc = app.state::<Arc<LocalTtsService>>().inner().clone();
    svc.test_voice(app, sample, instruct.as_deref()).await
}

pub(crate) async fn api_key(pool: &Db) -> Result<String> {
    setting(pool, "openrouter_api_key").await.ok_or_else(|| "There's no OpenRouter key (Settings → AI and models).".to_string())
}

/// A recording as the maker needs it.
pub(crate) struct Row {
    pub(crate) title: String,
    pub(crate) voice: String,
    pub(crate) model: String,
    pub(crate) status: String,
    pub(crate) script: Option<Script>,
}

pub(crate) async fn row(pool: &Db, id: &str) -> Result<Option<Row>> {
    let r: Option<(String, String, String, String, Option<String>)> = pool.with(|c| {
        recordings::table
            .find(id)
            .select((recordings::title, recordings::voice, recordings::speech_model, recordings::status, recordings::script))
            .first(c)
            .optional()
    })?;
    let Some((title, voice, model, status, script)) = r else { return Ok(None) };
    let script = match script {
        Some(s) => Some(serde_json::from_str::<Script>(&s).map_err(|e| format!("its script can't be read: {e}"))?),
        None => None,
    };
    Ok(Some(Row { title, voice, model, status, script }))
}

/// The pieces made of a recording, and their lengths.
pub(crate) async fn made(pool: &Db, id: &str) -> Result<HashMap<PieceKey, f64>> {
    let rows: Vec<(String, f64)> =
        pool.with(|c| recording_pieces::table.filter(recording_pieces::recording_id.eq(id)).select((recording_pieces::id, recording_pieces::seconds)).load(c))?;
    Ok(rows.into_iter().filter_map(|(piece, s)| PieceKey::parse(&piece, id).map(|k| (k, s))).collect())
}

/// Whether a recording was made before, at once, as one file (only those have a length of their own).
async fn kept_as_file(pool: &Db, id: &str) -> bool {
    pool.with(|c| diesel::select(diesel::dsl::exists(recordings::table.find(id).filter(recordings::duration_seconds.is_not_null()))).get_result(c))
        .unwrap_or(false)
}

/// Where a recording's pieces are written as files, for Android's player.
fn pieces_dir(app: &AppHandle, id: &str) -> Result<PathBuf> {
    let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("recordings").join(safe))
}

/// Writes `bytes` to `path` unless it's there already: beside it, then moved, so a player never sees half a file.
fn write_once(path: &PathBuf, bytes: &[u8]) -> Result<()> {
    if std::fs::metadata(path).map(|m| m.len()).ok() == Some(bytes.len() as u64) {
        return Ok(());
    }
    let part = path.with_extension("webm.part");
    std::fs::write(&part, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&part, path).map_err(|e| e.to_string())
}

// Spec: AUD-10
/**
 * A recording made before as one file, as a file for Android's player
 * (Media3 plays files, not bytes): written to the app's data folder once,
 * and again if it changed.
 */
pub async fn file_path(app: &AppHandle, pool: &Db, id: &str) -> Result<String> {
    let bytes: Vec<u8> = pool
        .with(|c| recording_files::table.find(id).select(recording_files::data).first(c).optional())?
        .ok_or("this recording hasn't reached this device yet")?;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("recordings");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let safe: String = id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
    let path = dir.join(format!("{safe}.webm"));
    write_once(&path, &bytes)?;
    Ok(path.to_string_lossy().into_owned())
}

/// Pieces as files, for Android's player.
async fn piece_files(app: &AppHandle, pool: &Db, id: &str, keys: &[PieceKey]) -> Result<Vec<QueueItem>> {
    let dir = pieces_dir(app, id)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for k in keys {
        let piece = k.id(id);
        let path = dir.join(format!("{piece}.webm"));
        if !path.exists() {
            let bytes: Vec<u8> = pool.with(|c| recording_pieces::table.find(&piece).select(recording_pieces::data).first(c))?;
            write_once(&path, &bytes)?;
        }
        out.push(QueueItem { id: piece, path: path.to_string_lossy().into_owned() });
    }
    Ok(out)
}

/// A passage spoken (tried again while the network fails), as PCM at `SAMPLE_RATE`; logged in the ledger.
#[allow(clippy::too_many_arguments)]
async fn spoken(
    app: &AppHandle,
    pool: &Db,
    client: &reqwest::Client,
    backend: SpeechBackend<'_>,
    model: &str,
    voice: &str,
    text: &str,
    service: &AudioService,
    recording_id: &str,
) -> Result<Vec<i16>> {
    let mut attempt = 0;
    loop {
        attempt += 1;
        let outcome = match backend {
            SpeechBackend::OpenRouter { key } => speak(client, key, model, voice, text).await,
            SpeechBackend::OnDevice { instruct } => {
                let svc = app.state::<Arc<LocalTtsService>>().inner().clone();
                svc.speak(app, text, instruct)
                    .await
                    .map(|(speech, _device)| speech)
                    .map_err(|message| SpeakError { message, transient: false })
            }
        };
        match outcome {
            Ok(speech) => {
                // Spec: AUD-5
                // OpenRouter doesn't price speech: the ledger counts its characters.
                pool.with(|c| {
                    diesel::insert_into(ai_usage::table)
                        .values((
                            ai_usage::id.eq(ledger_id()),
                            ai_usage::feature.eq("speech"),
                            ai_usage::model.eq(model),
                            ai_usage::prompt_tokens.eq(text.chars().count() as i64),
                            ai_usage::completion_tokens.eq(0),
                            ai_usage::cost.eq(0.0),
                            ai_usage::created_at.eq(crate::sync::now_iso()),
                        ))
                        .execute(c)
                })?;
                return Ok(resample(&speech.pcm, speech.rate));
            }
            Err(e) => {
                let target = service.target(recording_id);
                if target.is_none() {
                    return Err("recording stopped".into());
                }
                let keep_trying = target.is_some_and(|t| t.native_active);
                let wait = if e.transient {
                    NETWORK_WAITS.get(attempt - 1).copied().or_else(|| keep_trying.then_some(DEAD_ZONE_RETRY_SECS))
                } else {
                    REFUSED_WAITS.get(attempt - 1).copied()
                };
                let Some(wait) = wait else { return Err(e.message) };
                // Spec: DIAG-1
                let preview: String = text.chars().take(80).collect();
                diagnostics::report_with(
                    app,
                    Level::Warning,
                    "audio",
                    &format!("Speaking a passage failed (try {attempt}); trying again in {wait} s: {}", e.message),
                    Some(&format!("model {model}, voice {voice}, {} characters: \"{preview}…\"", text.chars().count())),
                );
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(wait)) => {}
                    _ = service.network_wake.notified() => {}
                }
            }
        }
    }
}

/// What a piece is made of.
struct PieceJob {
    key: PieceKey,
    text: String,
}

/// A piece kept aside by a reading prepared again: its passage isn't placed yet (its chunk is to be written again), so it's kept to use when it is.
fn parked_id(id: &str, speech: &str) -> String {
    format!("{id}.parked.{}", &speech[..speech.len().min(32)])
}

async fn keep_piece(pool: &Db, id: &str, key: &PieceKey, seconds: f64, webm: Vec<u8>, speech: &str) -> Result<()> {
    // Placed now: a piece kept aside for it isn't needed any more.
    pool.with(|c| diesel::delete(recording_pieces::table.find(parked_id(id, speech))).execute(c))?;
    put_piece(pool, &key.id(id), id, (key.chapter as i64, key.chunk as i64, key.passage as i64), seconds, &webm, speech)
}

/// Writes a piece, over one of the same id.
fn put_piece(pool: &Db, piece: &str, id: &str, (chapter, chunk, passage): (i64, i64, i64), seconds: f64, webm: &[u8], speech: &str) -> Result<()> {
    pool.with(|c| {
        diesel::replace_into(recording_pieces::table)
            .values((
                recording_pieces::id.eq(piece),
                recording_pieces::recording_id.eq(id),
                recording_pieces::chapter.eq(chapter),
                recording_pieces::chunk.eq(chunk),
                recording_pieces::passage.eq(passage),
                recording_pieces::seconds.eq(seconds),
                recording_pieces::data.eq(webm),
                recording_pieces::created_at.eq(crate::sync::now_iso()),
                recording_pieces::speech_key.eq(speech),
            ))
            .execute(c)
    })?;
    Ok(())
}

// Spec: AUD-14
/// The same passage, spoken in the same voice for any recording (this one included): its audio and length.
async fn spoken_before(pool: &Db, speech: &str) -> Result<Option<(Vec<u8>, f64)>> {
    pool.with(|c| {
        recording_pieces::table
            .filter(recording_pieces::speech_key.eq(speech))
            .select((recording_pieces::data, recording_pieces::seconds))
            .first(c)
            .optional()
    })
}

/// Result of synthesizing one passage before Opus encoding (used by Studio's overlapped pipeline).
pub(crate) enum SynthesizedPiece {
    Reused,
    Fresh { pcm: Vec<i16>, speech: String, clip: String },
}

/// Synthesizes one passage (or reuses an identical already-spoken piece) without Opus encoding,
/// so the Studio pipeline can overlap CPU Opus encoding + SQLite writes with the next GPU passage.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn synthesize_for_studio(
    app: &AppHandle,
    pool: &Db,
    client: &reqwest::Client,
    local: Option<&LocalTtsConfig>,
    rec_model: &str,
    rec_voice: &str,
    id: &str,
    key: PieceKey,
    text: &str,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<SynthesizedPiece> {
    let cloud_key = match local {
        Some(_) => None,
        None => Some(api_key(pool).await?),
    };
    let (model, voice): (&str, &str) = match local {
        Some(loc) => (local_tts::NAME, loc.instruct.as_deref().unwrap_or(local_tts::DEFAULT_INSTRUCT)),
        None => (rec_model, rec_voice),
    };
    let speech = speech_key(model, voice, text);
    if let Some((webm, seconds)) = spoken_before(pool, &speech).await? {
        keep_piece(pool, id, &key, seconds, webm, &speech).await?;
        let _ = app.emit("audio-piece", json!({ "id": id, "piece": key.id(id) }));
        return Ok(SynthesizedPiece::Reused);
    }
    let clip = clip_key(model, voice, text);
    let kept: Option<Vec<u8>> = pool.with(|c| speech_clips::table.find(&clip).select(speech_clips::pcm).first(c).optional())?;
    let pcm: Vec<i16> = match kept {
        Some(bytes) => bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect(),
        None => {
            let mut attempt = 0usize;
            loop {
                if cancel.load(std::sync::atomic::Ordering::SeqCst) {
                    return Err("paused".into());
                }
                attempt += 1;
                let outcome = match (local, &cloud_key) {
                    (Some(loc), _) => {
                        let svc = app.state::<Arc<LocalTtsService>>().inner().clone();
                        svc.speak(app, text, loc.instruct.as_deref())
                            .await
                            .map(|(sp, _device)| sp)
                            .map_err(|message| SpeakError { message, transient: false })
                    }
                    (None, Some(k)) => speak(client, k, model, voice, text).await,
                    (None, None) => unreachable!(),
                };
                match outcome {
                    Ok(sp) => {
                        pool.with(|c| {
                            diesel::insert_into(ai_usage::table)
                                .values((
                                    ai_usage::id.eq(ledger_id()),
                                    ai_usage::feature.eq("speech"),
                                    ai_usage::model.eq(model),
                                    ai_usage::prompt_tokens.eq(text.chars().count() as i64),
                                    ai_usage::completion_tokens.eq(0),
                                    ai_usage::cost.eq(0.0),
                                    ai_usage::created_at.eq(crate::sync::now_iso()),
                                ))
                                .execute(c)
                        })?;
                        break resample(&sp.pcm, sp.rate);
                    }
                    Err(e) => {
                        let wait = if e.transient {
                            NETWORK_WAITS.get(attempt - 1).copied()
                        } else {
                            REFUSED_WAITS.get(attempt - 1).copied()
                        };
                        let Some(wait) = wait else { return Err(e.message) };
                        diagnostics::report(
                            app,
                            Level::Warning,
                            "audio",
                            &format!("Studio speech failed (try {attempt}); trying again in {wait} s: {}", e.message),
                        );
                        tokio::time::sleep(Duration::from_secs(wait)).await;
                    }
                }
            }
        }
    };
    Ok(SynthesizedPiece::Fresh { pcm, speech, clip })
}

/// Encodes resampled 48 kHz PCM into Opus/WebM and stores the piece in SQLite (owned args for background overlap).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn encode_and_store_piece(
    app: AppHandle,
    pool: Db,
    id: String,
    title: String,
    key: PieceKey,
    text: String,
    pcm: Vec<i16>,
    speech: String,
    clip: String,
) -> Result<f64> {
    let pause = plan::pause_after(&text);
    let (webm, seconds) = tauri::async_runtime::spawn_blocking(move || -> Result<(Vec<u8>, f64)> {
        let mut s = OpusStream::new()?;
        s.push(&pcm)?;
        s.silence(pause)?;
        let (webm, seconds, _) = s.finish(&title)?;
        Ok((webm, seconds))
    })
    .await
    .map_err(|e| e.to_string())??;
    keep_piece(&pool, &id, &key, seconds, webm, &speech).await?;
    let _ = pool.with(|c| diesel::delete(speech_clips::table.find(&clip)).execute(c));
    let _ = app.emit("audio-piece", json!({ "id": id, "piece": key.id(&id) }));
    Ok(seconds)
}

/// Updates a recording's overall progress and marks it ready if every slot is made.
pub(crate) async fn refresh_recording_progress(app: &AppHandle, pool: &Db, id: &str) -> Result<bool> {
    let Some(rec) = row(pool, id).await? else { return Ok(false) };
    let Some(script) = rec.script else { return Ok(false) };
    let slots = plan::slots(&script);
    let done = made(pool, id).await?;
    let progress = plan::progress(&slots, &done);
    let all_done = plan::complete(&slots, &done);
    if all_done && rec.status != "ready" {
        pool.with(|c| {
            diesel::update(recordings::table.find(id))
                .set((
                    recordings::status.eq("ready"),
                    recordings::progress.eq(1.0),
                    recordings::error.eq(None::<String>),
                    recordings::updated_at.eq(crate::sync::now_iso()),
                ))
                .execute(c)
        })?;
        let _ = app.emit("audio-progress", json!({ "id": id, "progress": 1.0 }));
        let _ = app.emit("audio-changed", json!({ "id": id }));
    } else {
        pool.with(|c| diesel::update(recordings::table.find(id)).set(recordings::progress.eq(progress)).execute(c))?;
        let _ = app.emit("audio-progress", json!({ "id": id, "progress": progress }));
    }
    Ok(all_done)
}

// Spec: AUD-7, AUD-14
/// Speaks a passage and keeps it as a piece: Opus in WebM, its pause included. One spoken before is used again.
#[allow(clippy::too_many_arguments)]
async fn make_piece(
    app: &AppHandle,
    pool: &Db,
    client: &reqwest::Client,
    backend: SpeechBackend<'_>,
    (model, voice, id, title): (&str, &str, &str, &str),
    job: PieceJob,
    service: &AudioService,
) -> Result<()> {
    let speech = speech_key(model, voice, &job.text);
    if let Some((webm, seconds)) = spoken_before(pool, &speech).await? {
        return keep_piece(pool, id, &job.key, seconds, webm, &speech).await;
    }
    // A passage a recording made before had spoken already isn't paid for again.
    let clip = clip_key(model, voice, &job.text);
    let kept: Option<Vec<u8>> = pool.with(|c| speech_clips::table.find(&clip).select(speech_clips::pcm).first(c).optional())?;
    let pcm: Vec<i16> = match kept {
        Some(bytes) => bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect(),
        None => spoken(app, pool, client, backend, model, voice, &job.text, service, id).await?,
    };
    let named = title.to_string();
    let pause = plan::pause_after(&job.text);
    let (webm, seconds) = tauri::async_runtime::spawn_blocking(move || -> Result<(Vec<u8>, f64)> {
        let mut s = OpusStream::new()?;
        s.push(&pcm)?;
        s.silence(pause)?;
        let (webm, seconds, _) = s.finish(&named)?;
        Ok((webm, seconds))
    })
    .await
    .map_err(|e| e.to_string())??;
    keep_piece(pool, id, &job.key, seconds, webm, &speech).await?;
    let _ = pool.with(|c| diesel::delete(speech_clips::table.find(&clip)).execute(c));
    Ok(())
}

// Spec: AUD-14
/// Pieces made before they were known by what they are get their key, so they're used again too.
async fn name_pieces(pool: &Db) -> Result<()> {
    let recordings: Vec<String> =
        pool.with(|c| recording_pieces::table.filter(recording_pieces::speech_key.is_null()).select(recording_pieces::recording_id).distinct().load(c))?;
    for id in recordings {
        let Some(rec) = row(pool, &id).await.ok().flatten() else { continue };
        let Some(script) = rec.script else { continue };
        for slot in plan::slots(&script) {
            if let Slot::Piece { key, text } = slot {
                pool.with(|c| {
                    diesel::update(recording_pieces::table.find(key.id(&id)).filter(recording_pieces::speech_key.is_null()))
                        .set(recording_pieces::speech_key.eq(speech_key(&rec.model, &rec.voice, &text)))
                        .execute(c)
                })?;
            }
        }
    }
    Ok(())
}

// Spec: AUD-14
/**
 * Takes an item's recordings from before into its reading: their written
 * chunks (by source) and spoken passages (by what they are), then deletes
 * them, their pieces and where they were left. The reading's title.
 */
async fn take_in(pool: &Db, reading: &str, old: &[String]) -> Result<String> {
    name_pieces(pool).await?;
    let mut olds: Vec<Script> = Vec::new();
    for id in old.iter().filter(|o| *o != reading) {
        if let Some(s) = row(pool, id).await?.and_then(|r| r.script) {
            olds.push(s);
        }
    }
    let rec = row(pool, reading).await?.ok_or("the reading isn't there")?;
    let mut script = rec.script.ok_or("the reading has no script yet")?;
    let mut took = false;
    for chunk in script.chapters.iter_mut().flat_map(|c| c.chunks.iter_mut().flatten()) {
        if chunk.passages.is_some() {
            continue;
        }
        let Some(source) = chunk.source.as_deref() else { continue };
        if let Some((passages, by)) = plan::written_elsewhere(&olds, source) {
            chunk.passages = Some(passages);
            chunk.model = by;
            took = true;
        }
    }
    if took {
        set_script(pool, reading, &script)?;
    }
    let made = made(pool, reading).await?;
    for slot in plan::slots(&script) {
        let Slot::Piece { key, text } = slot else { continue };
        if made.contains_key(&key) {
            continue;
        }
        let speech = speech_key(&rec.model, &rec.voice, &text);
        if let Some((webm, seconds)) = spoken_before(pool, &speech).await? {
            keep_piece(pool, reading, &key, seconds, webm, &speech).await?;
        }
    }
    for id in old.iter().filter(|o| *o != reading) {
        pool.with(|c| {
            diesel::delete(recording_pieces::table.filter(recording_pieces::recording_id.eq(id))).execute(c)?;
            diesel::delete(listening::table.find(id)).execute(c)?;
            diesel::delete(recordings::table.find(id)).execute(c)
        })?;
    }
    Ok(rec.title)
}

// Spec: AUD-17
/** `id`'s script becomes `script`; its pieces follow their passages, and where it was left follows its piece. */
async fn lay_over(pool: &Db, id: &str, script: &Script) -> Result<()> {
    name_pieces(pool).await?;
    let rec = row(pool, id).await?.ok_or("the reading isn't there")?;
    let kept: Vec<(String, Option<String>, f64, Vec<u8>)> =
        pool.with(|c| {
            recording_pieces::table
                .filter(recording_pieces::recording_id.eq(id))
                .select((recording_pieces::id, recording_pieces::speech_key, recording_pieces::seconds, recording_pieces::data))
                .load(c)
        })?;
    let left_at: Option<Option<String>> = pool.with(|c| listening::table.find(id).select(listening::piece).first(c).optional())?;
    let was_at = left_at.flatten().and_then(|p| kept.iter().find(|k| k.0 == p).and_then(|k| k.1.clone()));
    let by_key: HashMap<String, (f64, Vec<u8>)> = kept.into_iter().filter_map(|(_, k, s, d)| k.map(|k| (k, (s, d)))).collect();
    set_script(pool, id, script)?;
    pool.with(|c| diesel::delete(recording_pieces::table.filter(recording_pieces::recording_id.eq(id))).execute(c))?;
    let mut now_at: Option<String> = None;
    let mut placed = std::collections::HashSet::new();
    for slot in plan::slots(script) {
        let Slot::Piece { key, text } = slot else { continue };
        let speech = speech_key(&rec.model, &rec.voice, &text);
        if was_at.as_deref() == Some(speech.as_str()) && now_at.is_none() {
            now_at = Some(key.id(id));
        }
        if let Some((seconds, webm)) = by_key.get(&speech) {
            keep_piece(pool, id, &key, *seconds, webm.clone(), &speech).await?;
            placed.insert(speech);
        }
    }
    // What isn't placed waits, kept aside, for its chunk to be written again: the same passage then needn't be spoken again.
    for (speech, (seconds, webm)) in by_key.iter().filter(|(k, _)| !placed.contains(*k)) {
        put_piece(pool, &parked_id(id, speech), id, (-1, -1, -1), *seconds, webm, speech)?;
    }
    pool.with(|c| match now_at {
        Some(piece) => diesel::update(listening::table.find(id)).set(listening::piece.eq(piece)).execute(c),
        None => diesel::delete(listening::table.find(id)).execute(c),
    })?;
    Ok(())
}

/// Writes a recording's script.
fn set_script(pool: &Db, id: &str, script: &Script) -> Result<()> {
    let text = serde_json::to_string(script).map_err(|e| e.to_string())?;
    pool.with(|c| diesel::update(recordings::table.find(id)).set((recordings::script.eq(text), recordings::updated_at.eq(crate::sync::now_iso()))).execute(c))?;
    Ok(())
}

struct AbortOnDrop(Option<((usize, usize), tokio::task::JoinHandle<()>)>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some((_, h)) = self.0.take() {
            h.abort();
        }
    }
}

impl AudioService {
    fn target(&self, id: &str) -> Option<Target> {
        self.targets.lock().ok()?.get(id).cloned()
    }

    /// Sets what `id`'s worker is to make, keeping what isn't said; wakes it.
    fn aim(
        &self,
        id: &str,
        from: Option<Option<PieceKey>>,
        all: Option<bool>,
        chapter: Option<usize>,
        speed: Option<f64>,
        native_active: Option<bool>,
    ) {
        let Ok(mut targets) = self.targets.lock() else { return };
        let t = targets.entry(id.to_string()).or_insert_with(|| Target {
            from: None,
            all: false,
            speed: 1.0,
            native_active: false,
            chapters: Default::default(),
            at: Instant::now(),
            wake: Arc::new(Notify::new()),
        });
        if let Some(f) = from {
            t.from = f;
        }
        if let Some(a) = all {
            t.all = a;
        }
        if let Some(c) = chapter {
            t.chapters.insert(c);
        }
        if let Some(s) = speed.filter(|s| s.is_finite() && *s > 0.0) {
            t.speed = s;
        }
        if let Some(na) = native_active {
            t.native_active = na;
        }
        t.at = Instant::now();
        t.wake.notify_one();
    }

    async fn set_native_keep_awake(&self, app: &AppHandle, active: bool, waiting_for_more: bool) {
        let player = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || player.audio_player().set_keep_awake(active, waiting_for_more)).await;
    }

    fn spawn(self: &Arc<Self>, app: &AppHandle, id: &str) {
        let fresh = self.running.lock().map(|mut r| r.insert(id.to_string())).unwrap_or(false);
        if !fresh {
            return;
        }
        let (me, app, id) = (self.clone(), app.clone(), id.to_string());
        tauri::async_runtime::spawn(async move {
            let result = me.make(&app, &id).await;
            let took = app.state::<crate::work::Work>().end(&app, &work_id(&id)).map(crate::work::took).unwrap_or_default();
            match &result {
                Ok(Some(title)) => diagnostics::report(&app, Level::Info, "audio", &format!("Finished: Making “{title}” ({took})")),
                Ok(None) => {}
                Err(e) => {
                    diagnostics::report_with(&app, Level::Error, "audio", &format!("Failed: Making a recording: {e}"), Some(&format!("recording {id}")));
                    let was_native = me.target(&id).is_some_and(|t| t.native_active);
                    if let Ok(pool) = crate::db_pool(&app).await {
                        let all = me.target(&id).is_some_and(|t| t.all);
                        let status: Option<String> = pool.with(|c| recordings::table.find(&id).select(recordings::status).first(c).optional()).ok().flatten();
                        // Made at once, it failed; made as it's listened to, it says why and plays what's made.
                        let next = if all { "failed" } else { status.as_deref().unwrap_or("listening") };
                        let _ = set_status(&pool, &id, next, Some(e)).await;
                    }
                    if was_native {
                        me.set_native_keep_awake(&app, false, false).await;
                    }
                    if let Ok(mut t) = me.targets.lock() {
                        t.remove(&id);
                    }
                }
            }
            if let Ok(mut r) = me.running.lock() {
                r.remove(&id);
            }
            let _ = app.emit("audio-changed", json!({ "id": id }));
        });
    }

    // Spec: AUD-6
    /// The listener is at `piece` of `id` (its start when not known): make ahead of there.
    pub fn listen(self: &Arc<Self>, app: &AppHandle, id: &str, piece: Option<&str>, speed: Option<f64>) {
        let from = piece.and_then(|p| PieceKey::parse(p, id));
        self.aim(id, Some(from), None, None, speed, None);
        self.spawn(app, id);
    }

    // Spec: AUD-6, AUD-10
    /// Called by Android's `poll_native` while playback is active or recovering from underrun.
    fn listen_native(self: &Arc<Self>, app: &AppHandle, id: &str, piece: Option<&str>, speed: f64) {
        let from = piece.and_then(|p| PieceKey::parse(p, id));
        self.aim(id, Some(from), None, None, Some(speed), Some(true));
        self.spawn(app, id);
    }

    // Spec: AUD-18
    /// Makes a chapter of `id`, all of it, now (after what's ahead of the listener).
    pub fn make_chapter(self: &Arc<Self>, app: &AppHandle, id: &str, chapter: usize) {
        self.aim(id, None, None, Some(chapter), None, None);
        self.spawn(app, id);
    }

    // Spec: AUD-18
    /// Makes multiple chapters of `id` (e.g. a parent chapter and all its subsections), all of them, now.
    pub fn make_chapters(self: &Arc<Self>, app: &AppHandle, id: &str, chapters: &[usize]) {
        if chapters.is_empty() {
            return;
        }
        for &ch in chapters {
            self.aim(id, None, None, Some(ch), None, None);
        }
        self.spawn(app, id);
    }

    // Spec: AUD-13
    /// Makes all of `id` that isn't made, at once, on this device.
    pub async fn make_all(self: &Arc<Self>, app: &AppHandle, id: &str) -> Result<()> {
        let pool = crate::db_pool(app).await?;
        let me = crate::sync::session::identity(&pool).await?.device_id;
        pool.with(|c| {
            diesel::update(recordings::table.find(id))
                .set((
                    recordings::status.eq("making"),
                    recordings::error.eq(None::<String>),
                    recordings::device.eq(&me),
                    recordings::updated_at.eq(crate::sync::now_iso()),
                ))
                .execute(c)
        })?;
        self.aim(id, None, Some(true), None, None, None);
        self.spawn(app, id);
        let _ = app.emit("audio-changed", json!({ "id": id }));
        Ok(())
    }

    /// A recording deleted: its worker stops, and its files go.
    pub fn forget(&self, app: &AppHandle, id: &str) {
        if let Ok(mut t) = self.targets.lock() {
            if let Some(t) = t.remove(id) {
                t.wake.notify_one();
            }
        }
        if let Ok(mut n) = self.native.lock() {
            if n.as_ref().is_some_and(|n| n.recording == id) {
                *n = None;
            }
        }
        if let Ok(dir) = pieces_dir(app, id) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    // Spec: AUD-6, AUD-13
    /**
     * When the app starts: this device's recordings being made at once carry
     * on, and so do those it was speaking at once before recordings were made
     * as they're listened to.
     */
    pub async fn resume(self: Arc<Self>, app: AppHandle) -> Result<()> {
        let pool = crate::db_pool(&app).await?;
        if let Err(e) = name_pieces(&pool).await {
            diagnostics::report(&app, Level::Warning, "audio", &format!("Naming the pieces made before failed: {e}"));
        }
        let me = crate::sync::session::identity(&pool).await?.device_id;
        let ids: Vec<String> = pool.with(|c| {
            recordings::table
                .filter(recordings::status.eq_any(["making", "speaking"]))
                .filter(recordings::device.eq(&me))
                .select(recordings::id)
                .load(c)
        })?;
        for id in ids {
            self.make_all(&app, &id).await?;
        }
        Ok(())
    }

    /// Makes what `id`'s target wants until it's made; then waits for the listener to move on. Its title, once all of it is made.
    async fn make(self: &Arc<Self>, app: &AppHandle, id: &str) -> Result<Option<String>> {
        let pool = crate::db_pool(app).await?;
        // Connections left idle go stale when the phone sleeps: they're not reused for long.
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(300))
            .pool_idle_timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| e.to_string())?;
        let mut working = false;
        let mut shown = -1.0;
        let mut prefetch = AbortOnDrop(None);
        loop {
            if prefetch.0.as_ref().is_some_and(|(_, h)| h.is_finished()) {
                prefetch.0 = None;
            }
            let Some(target) = self.target(id) else { return Ok(None) };
            let Some(rec) = row(&pool, id).await? else { return Ok(None) };
            // A recording made before as one file is made (here or on its way).
            if rec.status == "ready" && kept_as_file(&pool, id).await {
                return Ok(None);
            }
            // The app is still preparing its script.
            if rec.status == "writing" {
                if target.at.elapsed() > IDLE {
                    return Ok(None);
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
            let Some(script) = rec.script else { return Err("its script was never prepared: try again".into()) };
            let slots = plan::slots(&script);
            let made = made(&pool, id).await?;
            let progress = plan::progress(&slots, &made);
            if (progress - shown).abs() > 0.001 {
                shown = progress;
                pool.with(|c| diesel::update(recordings::table.find(&id)).set(recordings::progress.eq(progress)).execute(c))?;
                let _ = app.emit("audio-progress", json!({ "id": id, "progress": progress }));
            }
            let local = local_tts_config(app, &pool).await;
            // On-device GPU TTS runs one passage at a time to avoid CUDA OOM/contention.
            let parallel = if local.is_some() { 1 } else { PARALLEL };
            let lead = (!target.all).then(|| plan::lead_for_speed(target.speed));
            let from = if target.all { None } else { target.from };
            let mut next = plan::next(&slots, &made, from.as_ref(), lead, parallel);
            // Spec: AUD-18
            // Then the chapters asked for, each until it's made.
            for &c in &target.chapters {
                if !matches!(next, Next::Nothing) {
                    break;
                }
                next = plan::next_in_chapter(&slots, &made, c, parallel);
                if matches!(next, Next::Nothing) {
                    if let Ok(mut t) = self.targets.lock() {
                        if let Some(t) = t.get_mut(id) {
                            t.chapters.remove(&c);
                        }
                    }
                }
            }
            if !matches!(next, Next::Nothing) {
                if target.native_active {
                    // Spec: AUD-10
                    // PlaybackService already runs as a `mediaPlayback` foreground service;
                    // hold its wake lock directly instead of restarting `WorkService` from background.
                    self.set_native_keep_awake(app, true, true).await;
                } else if !working {
                    working = true;
                    let what = if target.all { "Making" } else { "Making ahead" };
                    app.state::<crate::work::Work>().begin(app, &work_id(id), &format!("{what}: “{}”", rec.title));
                }
                if rec.status == "failed" {
                    set_status(&pool, id, if target.all { "making" } else { "listening" }, None).await?;
                }
            }
            match next {
                Next::Write { chapter, chunk } => {
                    if let Some((coord, handle)) = prefetch.0.take() {
                        if coord == (chapter, chunk) {
                            let _ = handle.await;
                            continue;
                        }
                        handle.abort();
                    }
                    self.write_chunk(app, &pool, &client, id, chapter, chunk).await?;
                }
                Next::Speak(keys) => {
                    // Pipeline: while TTS speaks this passage, prefetch the next unwritten chunk ahead.
                    if prefetch.0.is_none() {
                        let next_chunk = plan::next_unwritten_chunks(&slots, None, keys.first(), 1).into_iter().next();
                        if let Some((ch, ck)) = next_chunk {
                            let me_bg = self.clone();
                            let app_bg = app.clone();
                            let pool_bg = pool.clone();
                            let client_bg = client.clone();
                            let id_bg = id.to_string();
                            let handle = tokio::spawn(async move {
                                let _ = me_bg.write_chunk(&app_bg, &pool_bg, &client_bg, &id_bg, ch, ck).await;
                            });
                            prefetch.0 = Some(((ch, ck), handle));
                        }
                    }
                    let cloud_key = match local {
                        Some(_) => None,
                        None => Some(api_key(&pool).await?),
                    };
                    let (backend, effective_model, effective_voice) = match (&local, &cloud_key) {
                        (Some(loc), _) => (
                            SpeechBackend::OnDevice { instruct: loc.instruct.as_deref() },
                            local_tts::NAME,
                            loc.instruct.as_deref().unwrap_or(local_tts::DEFAULT_INSTRUCT),
                        ),
                        (None, Some(k)) => (
                            SpeechBackend::OpenRouter { key: k.as_str() },
                            rec.model.as_str(),
                            rec.voice.as_str(),
                        ),
                        (None, None) => unreachable!(),
                    };
                    let jobs: Vec<PieceJob> = slots
                        .iter()
                        .filter_map(|s| match s {
                            Slot::Piece { key, text } if keys.contains(key) => Some(PieceJob { key: *key, text: text.clone() }),
                            _ => None,
                        })
                        .collect();
                    let (pool_ref, client_ref) = (&pool, &client);
                    let names = (effective_model, effective_voice, id, rec.title.as_str());
                    let me_ref: &AudioService = self;
                    let results: Vec<Result<()>> = futures_util::stream::iter(
                        jobs.into_iter().map(|job| make_piece(app, pool_ref, client_ref, backend, names, job, me_ref)),
                    )
                    .buffer_unordered(parallel)
                    .collect()
                    .await;
                    for k in &keys {
                        let _ = app.emit("audio-piece", json!({ "id": id, "piece": k.id(id) }));
                    }
                    if let Some(Err(e)) = results.into_iter().find(Result::is_err) {
                        return Err(e);
                    }
                    if rec.status == "listening" || rec.status == "making" {
                        pool.with(|c| diesel::update(recordings::table.find(&id).filter(recordings::error.is_not_null())).set(recordings::error.eq(None::<String>)).execute(c))?;
                    }
                    self.extend_native(app, &pool, id).await;
                }
                Next::Nothing => {
                    if plan::complete(&slots, &made) {
                        if target.native_active {
                            self.set_native_keep_awake(app, false, false).await;
                        }
                        // Listened to again once all of it is made: nothing to say.
                        if rec.status == "ready" {
                            return Ok(None);
                        }
                        pool.with(|c| {
                            diesel::update(recordings::table.find(&id))
                                .set((
                                    recordings::status.eq("ready"),
                                    recordings::progress.eq(1.0),
                                    recordings::error.eq(None::<String>),
                                    recordings::updated_at.eq(crate::sync::now_iso()),
                                ))
                                .execute(c)
                        })?;
                        return Ok(Some(rec.title));
                    }
                    if working {
                        working = false;
                        app.state::<crate::work::Work>().end(app, &work_id(id));
                    }
                    // Wait for the listener to move on; with no word for a while, stop.
                    let seen = target.at;
                    if tokio::time::timeout(IDLE, target.wake.notified()).await.is_err() {
                        let mut running = self.running.lock().map_err(|e| e.to_string())?;
                        if self.target(id).is_none_or(|t| t.at <= seen) {
                            running.remove(id);
                            // Its spawner removes it again: harmless.
                            drop(running);
                            return Ok(None);
                        }
                    }
                }
            }
        }
    }

    // Spec: AUD-3, AUD-5
    /// Writes a chunk of `id`'s script (tried again while the network fails), logged in the ledger, and keeps it.
    async fn write_chunk(&self, app: &AppHandle, pool: &Db, client: &reqwest::Client, id: &str, chapter: usize, chunk: usize) -> Result<()> {
        let key = api_key(pool).await?;
        let model = setting(pool, "audio_script_model").await.unwrap_or_else(|| writer::DEFAULT_SCRIPT_MODEL.to_string());
        let source = row(pool, id)
            .await?
            .and_then(|r| r.script)
            .and_then(|s| s.chapters.get(chapter).and_then(|c| c.chunks.as_ref()?.get(chunk).and_then(|k| k.source.clone())))
            .ok_or("the chunk to write isn't in the script")?;
        // Spec: AUD-14
        // The same text written for another recording (a section, then the whole paper) is used again.
        let others: Vec<String> =
            pool.with(|c| recordings::table.filter(recordings::id.ne(id)).filter(recordings::script.is_not_null()).select(recordings::script.assume_not_null()).load(c))?;
        let others: Vec<Script> = others.iter().filter_map(|s| serde_json::from_str(s).ok()).collect();
        if let Some((passages, by)) = plan::written_elsewhere(&others, &source) {
            return self.keep_passages(app, pool, id, chapter, chunk, passages, by).await;
        }
        let (mut network, mut unusable) = (0usize, 0usize);
        let written = loop {
            match writer::write(client, &key, &model, &source).await {
                Ok(w) => break w,
                Err(e) => {
                    let target = self.target(id);
                    if target.is_none() {
                        return Err("recording stopped".into());
                    }
                    let keep_trying = target.is_some_and(|t| t.native_active);
                    let wait = if e.transient {
                        network += 1;
                        NETWORK_WAITS.get(network - 1).copied().or_else(|| keep_trying.then_some(DEAD_ZONE_RETRY_SECS))
                    } else if e.unusable {
                        unusable += 1;
                        UNUSABLE_WAITS.get(unusable - 1).copied()
                    } else {
                        None
                    };
                    let Some(wait) = wait else { return Err(e.message) };
                    // Spec: DIAG-1
                    diagnostics::report(app, Level::Warning, "audio", &format!("Writing a passage of a recording's script failed; trying again in {wait} s: {}", e.message));
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(wait)) => {}
                        _ = self.network_wake.notified() => {}
                    }
                }
            }
        };
        // Spec: AI-3
        pool.with(|c| {
            diesel::insert_into(ai_usage::table)
                .values((
                    ai_usage::id.eq(ledger_id()),
                    ai_usage::feature.eq("audio_script"),
                    ai_usage::model.eq(&model),
                    ai_usage::prompt_tokens.eq(written.prompt_tokens),
                    ai_usage::completion_tokens.eq(written.completion_tokens),
                    ai_usage::cost.eq(written.cost),
                    ai_usage::created_at.eq(crate::sync::now_iso()),
                ))
                .execute(c)
        })?;
        self.keep_passages(app, pool, id, chapter, chunk, plan::passages(&written.paragraphs), Some(model)).await
    }

    /// Writes one chunk for the Studio pipeline, either via deterministic offline prose cleanup
    /// (`direct = true`) or OpenRouter script model (`direct = false`), cancellable via `cancel`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn write_chunk_for_studio(
        &self,
        app: &AppHandle,
        pool: &Db,
        client: &reqwest::Client,
        id: &str,
        chapter: usize,
        chunk: usize,
        direct: bool,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<()> {
        let current = row(pool, id).await?.and_then(|r| r.script);
        let chunk_ref = current
            .as_ref()
            .and_then(|s| s.chapters.get(chapter)?.chunks.as_ref()?.get(chunk));
        if chunk_ref.is_some_and(|k| k.passages.is_some()) {
            return Ok(());
        }
        let source = chunk_ref
            .and_then(|k| k.source.clone())
            .ok_or("the chunk to write isn't in the script")?;
        if direct {
            let passages = plan::direct_prose_passages(&source);
            return self
                .keep_passages(app, pool, id, chapter, chunk, passages, Some("direct-prose".to_string()))
                .await;
        }
        let key = api_key(pool).await?;
        let model = setting(pool, "audio_script_model")
            .await
            .unwrap_or_else(|| writer::DEFAULT_SCRIPT_MODEL.to_string());
        let others: Vec<String> = pool.with(|c| {
            recordings::table
                .filter(recordings::id.ne(id))
                .filter(recordings::script.is_not_null())
                .select(recordings::script.assume_not_null())
                .load(c)
        })?;
        let others: Vec<Script> = others.iter().filter_map(|s| serde_json::from_str(s).ok()).collect();
        if let Some((passages, by)) = plan::written_elsewhere(&others, &source) {
            return self.keep_passages(app, pool, id, chapter, chunk, passages, by).await;
        }
        let (mut network, mut unusable) = (0usize, 0usize);
        let written = loop {
            if cancel.load(std::sync::atomic::Ordering::SeqCst) {
                return Err("paused".into());
            }
            match writer::write(client, &key, &model, &source).await {
                Ok(w) => break w,
                Err(e) => {
                    let wait = if e.transient {
                        network += 1;
                        NETWORK_WAITS.get(network - 1).copied()
                    } else if e.unusable {
                        unusable += 1;
                        UNUSABLE_WAITS.get(unusable - 1).copied()
                    } else {
                        None
                    };
                    let Some(wait) = wait else { return Err(e.message) };
                    diagnostics::report(
                        app,
                        Level::Warning,
                        "audio",
                        &format!("Studio script prep failed; trying again in {wait} s: {}", e.message),
                    );
                    tokio::time::sleep(Duration::from_secs(wait)).await;
                }
            }
        };
        pool.with(|c| {
            diesel::insert_into(ai_usage::table)
                .values((
                    ai_usage::id.eq(ledger_id()),
                    ai_usage::feature.eq("audio_script"),
                    ai_usage::model.eq(&model),
                    ai_usage::prompt_tokens.eq(written.prompt_tokens),
                    ai_usage::completion_tokens.eq(written.completion_tokens),
                    ai_usage::cost.eq(written.cost),
                    ai_usage::created_at.eq(crate::sync::now_iso()),
                ))
                .execute(c)
        })?;
        self.keep_passages(app, pool, id, chapter, chunk, plan::passages(&written.paragraphs), Some(model))
            .await
    }

    // Spec: AUD-16
    /// Keeps a chunk's passages in `id`'s script, with the model that wrote them.
    #[allow(clippy::too_many_arguments)]
    async fn keep_passages(&self, app: &AppHandle, pool: &Db, id: &str, chapter: usize, chunk: usize, passages: Vec<String>, model: Option<String>) -> Result<()> {
        // Read again and written back at once: nothing else of the script is lost.
        let _held = self.scripts.lock().await;
        let mut script = row(pool, id).await?.and_then(|r| r.script).ok_or("the recording went")?;
        if let Some(k) = script.chapters.get_mut(chapter).and_then(|c| c.chunks.as_mut()).and_then(|c| c.get_mut(chunk)) {
            k.passages = Some(passages);
            k.model = model;
        }
        set_script(&pool, id, &script)?;
        let _ = app.emit("audio-changed", json!({ "id": id }));
        Ok(())
    }

    // Spec: AUD-14
    /**
     * Makes an item's recordings from before it had one reading part of its
     * reading: their written chunks and spoken passages are taken in, then
     * they go (rows, pieces, where they were left, files).
     */
    pub async fn adopt(&self, app: &AppHandle, reading: &str, old: &[String]) -> Result<()> {
        let pool = crate::db_pool(app).await?;
        let title = {
            let _held = self.scripts.lock().await;
            take_in(&pool, reading, old).await?
        };
        for id in old.iter().filter(|o| *o != reading) {
            self.forget(app, id);
        }
        diagnostics::report(app, Level::Info, "audio", &format!("{} recording(s) from before became part of the reading of “{title}”", old.len()));
        let _ = app.emit("audio-changed", json!({ "id": reading }));
        Ok(())
    }

    // Spec: AUD-17
    /**
     * Lays a reading over a script prepared afresh from its item: its pieces
     * go where their passages now are (found by what they are), those whose
     * passages are gone go, and where it was left follows its passage.
     */
    pub async fn reshape(&self, app: &AppHandle, id: &str, script: Script) -> Result<()> {
        let pool = crate::db_pool(app).await?;
        {
            let _held = self.scripts.lock().await;
            lay_over(&pool, id, &script).await?;
        }
        self.forget(app, id);
        diagnostics::report(app, Level::Info, "audio", &format!("A reading was prepared again from its item's text, keeping what was made of it ({id})"));
        let _ = app.emit("audio-changed", json!({ "id": id }));
        Ok(())
    }

    // Spec: AUD-10
    /**
     * Has Android's player play `id` from `piece` (a recording made before as
     * one file when None), `position` seconds into it: the made pieces around
     * it, a file each. Then keeps asking the player where it is, to make ahead
     * and add pieces as they're made.
     */
    pub async fn play_native(self: &Arc<Self>, app: &AppHandle, id: &str, piece: Option<&str>, position: f64, play: bool, speed: f64) -> Result<()> {
        let pool = crate::db_pool(app).await?;
        let title: String = pool.with(|c| recordings::table.find(id).select(recordings::title).first(c).optional())?.ok_or("no such recording")?;
        let queue = match piece {
            None => {
                let chapters: Option<String> = pool.with(|c| recordings::table.find(id).select(recordings::chapters).first(c))?;
                let starts = chapters
                    .and_then(|c| serde_json::from_str::<Vec<serde_json::Value>>(&c).ok())
                    .map(|cs| cs.iter().filter_map(|c| c.get("start").and_then(serde_json::Value::as_f64)).collect())
                    .unwrap_or_default();
                let path = file_path(app, &pool, id).await?;
                Queue { items: vec![QueueItem { id: id.to_string(), path }], index: 0, position, play, speed, title, starts }
            }
            Some(p) => {
                let at = PieceKey::parse(p, id).ok_or("not one of this recording's pieces")?;
                let script = row(&pool, id).await?.and_then(|r| r.script).ok_or("the recording has no script yet")?;
                let slots = plan::slots(&script);
                let made = made(&pool, id).await?;
                let (keys, index) = plan::run_around(&slots, &made, &at);
                if keys.is_empty() {
                    return Err("that part isn't made yet".into());
                }
                let items = piece_files(app, &pool, id, &keys).await?;
                let more_left = !plan::complete(&slots, &made);
                if let Ok(mut n) = self.native.lock() {
                    *n = Some(Native { recording: id.to_string(), last: keys.last().copied(), speed, jump_to_chapter: None });
                }
                if play && more_left {
                    self.set_native_keep_awake(app, true, true).await;
                }
                Queue { items, index, position, play, speed, title, starts: Vec::new() }
            }
        };
        let player = app.clone();
        tauri::async_runtime::spawn_blocking(move || player.audio_player().set_queue(&queue)).await.map_err(|e| e.to_string())??;
        if piece.is_none() {
            if let Ok(mut n) = self.native.lock() {
                *n = Some(Native { recording: id.to_string(), last: None, speed, jump_to_chapter: None });
            }
        }
        if play {
            if let Some(p) = piece {
                self.listen_native(app, id, Some(p), speed);
            }
        }
        self.poll_native(app);
        Ok(())
    }

    /// Adds `id`'s pieces made since to Android's player, if it has `id`.
    async fn extend_native(self: &Arc<Self>, app: &AppHandle, pool: &Db, id: &str) {
        let (last, jump_ch, speed) = match self.native.lock() {
            Ok(n) => match n.as_ref() {
                Some(Native { recording, last: Some(last), jump_to_chapter, speed }) if recording == id => (*last, *jump_to_chapter, *speed),
                _ => return,
            },
            Err(_) => return,
        };
        let Ok(Some(script)) = row(pool, id).await.map(|r| r.and_then(|r| r.script)) else { return };
        let Ok(made) = made(pool, id).await else { return };
        let slots = plan::slots(&script);
        // Spec: AUD-10
        // If headphones requested skipping to a chapter that wasn't generated yet, jump once its first piece lands.
        if let Some(ch) = jump_ch {
            let first = slots.iter().find_map(|s| match s {
                Slot::Piece { key, .. } if key.chapter == ch && made.contains_key(key) => Some(*key),
                _ => None,
            });
            if let Some(first_key) = first {
                if let Ok(mut n) = self.native.lock() {
                    if let Some(n) = n.as_mut().filter(|n| n.recording == id) {
                        n.jump_to_chapter = None;
                    }
                }
                let _ = self.play_native(app, id, Some(&first_key.id(id)), 0.0, true, speed).await;
                return;
            }
        }
        let keys = plan::run_after(&slots, &made, &last);
        if keys.is_empty() {
            return;
        }
        let Ok(items) = piece_files(app, pool, id, &keys).await else { return };
        let player = app.clone();
        let added = tauri::async_runtime::spawn_blocking(move || player.audio_player().extend_queue(&items)).await;
        if matches!(added, Ok(Ok(()))) {
            if let Ok(mut n) = self.native.lock() {
                if let Some(n) = n.as_mut().filter(|n| n.recording == id) {
                    n.last = keys.last().copied();
                }
            }
        }
    }

    // Spec: AUD-6, AUD-9, AUD-10
    /// While Android's player has a recording, asks it where it is: to make ahead of there,
    /// keep `PlaybackService`'s wake lock held through buffer underruns, react to network
    /// recovery, handle headphone chapter skips, and keep where it was left.
    fn poll_native(self: &Arc<Self>, app: &AppHandle) {
        {
            let Ok(mut p) = self.polling.lock() else { return };
            if *p {
                return;
            }
            *p = true;
        }
        let (me, app) = (self.clone(), app.clone());
        tauri::async_runtime::spawn(async move {
            let mut saved: Option<(String, f64, Instant)> = None;
            let mut last_net_epoch: u64 = 0;
            let mut last_awake: Option<(bool, bool)> = None;
            loop {
                tokio::time::sleep(POLL).await;
                let Some(recording) = me.native.lock().ok().and_then(|n| n.as_ref().map(|n| n.recording.clone())) else { break };
                let player = app.clone();
                let Ok(Ok(state)) = tauri::async_runtime::spawn_blocking(move || player.audio_player().state()).await else { continue };
                if state.id.is_empty() {
                    if let Ok(mut n) = me.native.lock() {
                        *n = None;
                    }
                    me.set_native_keep_awake(&app, false, false).await;
                    break;
                }
                if state.network_epoch != last_net_epoch {
                    last_net_epoch = state.network_epoch;
                    me.network_wake.notify_waiters();
                }
                let piece = (plan::recording_of(&state.id) == Some(recording.as_str())).then(|| state.id.clone());
                if piece.is_none() && state.id != recording {
                    continue;
                }
                let speed = if state.speed.is_finite() && state.speed > 0.0 { state.speed } else { 1.0 };
                if let Ok(mut n) = me.native.lock() {
                    if let Some(n) = n.as_mut().filter(|n| n.recording == recording) {
                        n.speed = speed;
                    }
                }
                let active = state.playing || (state.play_when_ready && state.ended);
                if active {
                    let rec_state: Option<(String, Option<String>)> = match crate::db_pool(&app).await {
                        Ok(pool) => pool
                            .with(|c| recordings::table.find(&recording).select((recordings::status, recordings::error)).first(c).optional())
                            .ok()
                            .flatten(),
                        Err(_) => None,
                    };
                    let has_error = rec_state.as_ref().is_some_and(|(_, err)| err.is_some());
                    let more_left = rec_state.as_ref().is_some_and(|(status, err)| status != "ready" && err.is_none());
                    if let Some(p) = &piece {
                        // Handle headphone/lock-screen Next Chapter when the next chapter isn't queued yet.
                        if state.chapter_skip > 0 {
                            if let (Ok(pool), Some(cur_key)) = (crate::db_pool(&app).await, PieceKey::parse(p, &recording)) {
                                if let Ok(Some(script)) = row(&pool, &recording).await.map(|r| r.and_then(|r| r.script)) {
                                    let slots = plan::slots(&script);
                                    if let Some(next_ch) = plan::next_chapter_after(&slots, &cur_key) {
                                        let made_map = made(&pool, &recording).await.unwrap_or_default();
                                        let ready_first = slots.iter().find_map(|s| match s {
                                            Slot::Piece { key, .. } if key.chapter == next_ch && made_map.contains_key(key) => Some(*key),
                                            _ => None,
                                        });
                                        if let Some(first_key) = ready_first {
                                            let _ = me.play_native(&app, &recording, Some(&first_key.id(&recording)), 0.0, true, speed).await;
                                        } else {
                                            if let Ok(mut n) = me.native.lock() {
                                                if let Some(n) = n.as_mut().filter(|n| n.recording == recording) {
                                                    n.jump_to_chapter = Some(next_ch);
                                                }
                                            }
                                            me.aim(&recording, Some(Some(PieceKey { chapter: next_ch, chunk: 0, passage: 0 })), None, None, Some(speed), Some(true));
                                            me.spawn(&app, &recording);
                                        }
                                    }
                                }
                            }
                        } else if !has_error {
                            me.listen_native(&app, &recording, Some(p), speed);
                        }
                    }
                    let want_awake = (more_left, more_left);
                    if last_awake != Some(want_awake) {
                        me.set_native_keep_awake(&app, want_awake.0, want_awake.1).await;
                        last_awake = Some(want_awake);
                    }
                } else {
                    // Paused: stop extending past the existing lead and release the generation wake lock.
                    if let Ok(mut t) = me.targets.lock() {
                        if let Some(t) = t.get_mut(&recording) {
                            t.native_active = false;
                        }
                    }
                    if last_awake != Some((false, false)) {
                        me.set_native_keep_awake(&app, false, false).await;
                        last_awake = Some((false, false));
                    }
                }
                // Spec: AUD-9
                let due = saved.as_ref().is_none_or(|(id, pos, at)| *id != state.id || ((pos - state.position).abs() > 0.5 && (at.elapsed() >= SAVE_EVERY || !state.playing)));
                if due {
                    if let Ok(pool) = crate::db_pool(&app).await {
                        let _ = pool.with(|c| crate::store::library::save_listening(c, &recording, state.position, piece.as_deref(), &crate::sync::now_iso()));
                        saved = Some((state.id.clone(), state.position, Instant::now()));
                    }
                }
            }
            if let Ok(mut p) = me.polling.lock() {
                *p = false;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_passage_is_known_by_model_voice_and_text() {
        let a = clip_key("m", "Charon", "Attention.");
        assert_eq!(a, clip_key("m", "Charon", "Attention."));
        assert_ne!(a, clip_key("m", "Kore", "Attention."));
        assert_ne!(a, clip_key("other", "Charon", "Attention."));
        assert_eq!(a.len(), 64);
    }

    #[test]
    fn ledger_ids_are_typeids_in_time_order() {
        let a = ledger_id();
        std::thread::sleep(Duration::from_millis(2));
        let b = ledger_id();
        assert!(a.starts_with("ai_usage_") && a.len() == "ai_usage_".len() + 26);
        assert!(a < b);
    }

    // Spec: AUD-14
    #[tokio::test]
    async fn a_passage_spoken_for_one_recording_is_the_same_piece_in_another() {
        let scratch = crate::test_db::Scratch::new();
        let pool = crate::test_db::migrated_db(&scratch).await;
        // A section, recorded first; its pieces made before they were known by what they are.
        let section = r#"{"chapters":[{"title":"2 Background","chunks":[{"source":"2 Background\n\nOnce.","passages":["2 Background","Once."]}]}]}"#;
        pool.execute("INSERT INTO recordings (id, kind, title, items, voice, speech_model, status, progress, script, device, created_at, updated_at) VALUES ('r1', 'verbatim', 'Background', '[]', 'Charon', 'm', 'listening', 0, ?, 'd', 'x', 'x')", &[&section])
            .unwrap();
        pool.execute("INSERT INTO recording_pieces (id, recording_id, chapter, chunk, passage, seconds, data, created_at) VALUES ('r1.0.0.1', 'r1', 0, 0, 1, 2.5, x'010203', 'x')", &[])
            .unwrap();
        name_pieces(&pool).await.unwrap();
        let once = speech_key("m", "Charon", "Once.");
        assert_eq!(spoken_before(&pool, &once).await.unwrap(), Some((vec![1, 2, 3], 2.5)));
        // In another voice, it's another piece.
        assert_eq!(spoken_before(&pool, &speech_key("m", "Kore", "Once.")).await.unwrap(), None);
        // The whole paper takes it as its own.
        let at = PieceKey { chapter: 1, chunk: 0, passage: 1 };
        keep_piece(&pool, "r2", &at, 2.5, vec![1, 2, 3], &once).await.unwrap();
        let copied: (String, f64) = pool.one("SELECT speech_key, seconds FROM recording_pieces WHERE id = 'r2.1.0.1'", &[]).unwrap();
        assert_eq!(copied, (once, 2.5));
    }

    // Spec: AUD-14
    #[tokio::test]
    async fn a_sections_recording_from_before_becomes_part_of_its_items_reading() {
        let scratch = crate::test_db::Scratch::new();
        let pool = crate::test_db::migrated_db(&scratch).await;
        let add = |id: &'static str, script: &'static str| {
            let pool = pool.clone();
            async move {
                pool.execute("INSERT INTO recordings (id, kind, title, items, voice, speech_model, status, progress, script, device, created_at, updated_at) VALUES (?, 'verbatim', 'T', '[\"lib_1\"]', 'Charon', 'm', 'listening', 0, ?, 'd', 'x', 'x')", &[&id, &script])
                    .unwrap();
            }
        };
        add("old", r#"{"chapters":[{"title":"2 Background","chunks":[{"source":"2 Background\n\nOnce.","passages":["2 Background","Once."],"model":"m1"}]}]}"#).await;
        add("reading", r#"{"chapters":[{"title":"1 Intro","key":"html:S1","chunks":[{"source":"1 Intro\n\nHi.","passages":null}]},{"title":"2 Background","key":"html:S2","chunks":[{"source":"2 Background\n\nOnce.","passages":null}]}]}"#).await;
        pool.execute("INSERT INTO recording_pieces (id, recording_id, chapter, chunk, passage, seconds, data, created_at) VALUES ('old.0.0.1', 'old', 0, 0, 1, 2.5, x'0102', 'x')", &[]).unwrap();
        pool.execute("INSERT INTO listening (recording_id, position, piece, updated_at) VALUES ('old', 1, 'old.0.0.1', 'x')", &[]).unwrap();

        take_in(&pool, "reading", &["old".to_string()]).await.unwrap();

        let script: Script = serde_json::from_str(&row(&pool, "reading").await.unwrap().unwrap().script.map(|s| serde_json::to_string(&s).unwrap()).unwrap()).unwrap();
        let chunk = &script.chapters[1].chunks.as_ref().unwrap()[0];
        assert_eq!(chunk.passages.as_deref(), Some(&["2 Background".to_string(), "Once.".to_string()][..]));
        assert_eq!(chunk.model.as_deref(), Some("m1"));
        assert!(script.chapters[0].chunks.as_ref().unwrap()[0].passages.is_none());
        let pieces: Vec<String> = pool.scalars("SELECT id FROM recording_pieces ORDER BY id", &[]).unwrap();
        assert_eq!(pieces, vec!["reading.1.0.1"]);
        let left: i64 = pool.scalar("SELECT count(*) FROM recordings WHERE id = 'old'", &[]).unwrap();
        let listened: i64 = pool.scalar("SELECT count(*) FROM listening", &[]).unwrap();
        assert_eq!((left, listened), (0, 0));
    }

    // Spec: AUD-17
    #[tokio::test]
    async fn a_reading_prepared_again_keeps_what_was_made_of_its_unchanged_text() {
        let scratch = crate::test_db::Scratch::new();
        let pool = crate::test_db::migrated_db(&scratch).await;
        // Prepared before as one long chapter; its first two passages made, the listener in the second.
        let before = r#"{"chapters":[{"title":"Post","key":"front","chunks":[{"source":"all of it","passages":["Opening.","The loop.","More."]}]}]}"#;
        pool.execute("INSERT INTO recordings (id, kind, title, items, voice, speech_model, status, progress, script, device, created_at, updated_at) VALUES ('r', 'verbatim', 'Post', '[]', 'Charon', 'm', 'listening', 0, ?, 'd', 'x', 'x')", &[&before])
            .unwrap();
        for (n, data) in [(0, "01"), (1, "02")] {
            pool.execute(&format!("INSERT INTO recording_pieces (id, recording_id, chapter, chunk, passage, seconds, data, created_at) VALUES ('r.0.0.{n}', 'r', 0, 0, {n}, 2, x'{data}', 'x')"), &[])
                .unwrap();
        }
        pool.execute("INSERT INTO listening (recording_id, position, piece, updated_at) VALUES ('r', 1.5, 'r.0.0.1', 'x')", &[]).unwrap();
        // Prepared again: the opening, then "The loop" as a chapter of its own.
        let after: Script = serde_json::from_str(r#"{"chapters":[{"title":"Post","key":"front","chunks":[{"source":"opening","passages":["Opening."]}]},{"title":"The loop","key":"html:sec-2","chunks":[{"source":"loop","passages":["The loop.","Changed."]}]}]}"#).unwrap();
        lay_over(&pool, "r", &after).await.unwrap();
        let pieces: Vec<(String, Vec<u8>)> = pool.all("SELECT id, data FROM recording_pieces WHERE id NOT LIKE '%.parked.%' ORDER BY id", &[]).unwrap();
        assert_eq!(pieces, vec![("r.0.0.0".to_string(), vec![1]), ("r.1.0.0".to_string(), vec![2])]);
        assert_eq!(made(&pool, "r").await.unwrap().len(), 2);
        let at: (Option<String>, f64) = pool.one("SELECT piece, position FROM listening WHERE recording_id = 'r'", &[]).unwrap();
        assert_eq!(at, (Some("r.1.0.0".to_string()), 1.5));

        // Its opening to be written again: what was made of it waits, kept aside, and is used once it's written.
        let rewritten: Script = serde_json::from_str(r#"{"chapters":[{"title":"Post","key":"front","chunks":[{"source":"just the opening","passages":null}]},{"title":"The loop","key":"html:sec-2","chunks":[{"source":"loop","passages":["The loop.","Changed."]}]}]}"#).unwrap();
        lay_over(&pool, "r", &rewritten).await.unwrap();
        let opening = speech_key("m", "Charon", "Opening.");
        assert_eq!(spoken_before(&pool, &opening).await.unwrap(), Some((vec![1], 2.0)));
        assert_eq!(made(&pool, "r").await.unwrap().len(), 1);
        keep_piece(&pool, "r", &PieceKey { chapter: 0, chunk: 0, passage: 0 }, 2.0, vec![1], &opening).await.unwrap();
        let parked: i64 = pool.scalar("SELECT count(*) FROM recording_pieces WHERE id LIKE '%.parked.%'", &[]).unwrap();
        assert_eq!(parked, 0);
    }

    #[test]
    fn a_piece_is_known_by_what_it_is() {
        let a = speech_key("m", "Charon", "Attention.");
        assert_eq!(a, speech_key("m", "Charon", "Attention."));
        assert_ne!(a, speech_key("m", "Kore", "Attention."));
        assert_ne!(a, clip_key("m", "Charon", "Attention."));
    }

    #[test]
    fn the_lead_is_the_specs() {
        let spec: serde_json::Value = serde_json::from_str(include_str!("../../../.spec/library/audio.json")).unwrap();
        let lead = spec["values"].as_array().unwrap().iter().find(|v| v["id"] == "audio.lead").unwrap()["value"].as_str().unwrap().to_string();
        assert_eq!(lead, format!("{}min", plan::LEAD_SECONDS as u64 / 60));
    }
}
