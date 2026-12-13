//! Audio Studio batch production queue (AUD-21): lets the author pick exact
//! chapters of books and papers, choose between LLM script prep (math/science)
//! or deterministic offline direct prose, and generate them sequentially on
//! this device with a persistent, pausable queue and a 2-stage overlapped
//! pipeline (concurrent script prefetching + GPU TTS + async Opus encoding).

use super::plan::{self, PieceKey, Slot};
use super::render::{self, AudioService, SynthesizedPiece};
use crate::db::Db;
use crate::diagnostics::{self, Level};
use crate::schema::device_settings;
use crate::work::Work;
use diesel::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_http::reqwest;

type Result<T> = std::result::Result<T, String>;

const QUEUE_KEY: &str = "audio_studio_queue";
const STUDIO_WORK_ID: &str = "audio:studio";
/// How many script chunks ahead of TTS synthesis to prepare concurrently.
const PREFETCH_AHEAD: usize = 3;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ScriptMode {
    /// Rewrite chunks with the configured OpenRouter script model (best for math & scientific texts).
    Llm,
    /// Deterministic offline prose cleanup in Rust (zero LLM calls, zero cost; best for plain prose books).
    Direct,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    Queued,
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StudioJob {
    pub recording_id: String,
    pub item_id: String,
    pub title: String,
    /// Ordered chapter indices to generate; empty means every chapter in the script.
    pub chapters: Vec<usize>,
    pub mode: ScriptMode,
    pub state: JobState,
    #[serde(default)]
    pub error: Option<String>,
    pub added_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedQueue {
    paused: bool,
    jobs: Vec<StudioJob>,
}

#[derive(Debug, Clone, Default)]
struct LiveMetrics {
    rate_rt: Option<f64>,
    active_chapter: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioJobView {
    pub recording_id: String,
    pub item_id: String,
    pub title: String,
    pub chapters: Vec<usize>,
    pub mode: ScriptMode,
    pub state: JobState,
    pub error: Option<String>,
    pub added_at: String,
    pub done_chapters: usize,
    pub total_chapters: usize,
    pub done_seconds: f64,
    pub total_seconds: f64,
    pub progress: f64,
    pub unwritten_chunks: usize,
    pub active_chapter: Option<String>,
    pub rate_rt: Option<f64>,
    pub eta_seconds: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioSnapshot {
    pub paused: bool,
    pub engine: String,
    pub jobs: Vec<StudioJobView>,
}

#[derive(Default)]
pub struct StudioService {
    queue: Mutex<PersistedQueue>,
    loaded: AtomicBool,
    running: AtomicBool,
    cancel: Arc<AtomicBool>,
    metrics: Mutex<HashMap<String, LiveMetrics>>,
}

fn load_persisted(pool: &Db) -> PersistedQueue {
    let raw: Option<String> = pool
        .with(|c| {
            device_settings::table
                .find(QUEUE_KEY)
                .select(device_settings::value)
                .first::<String>(c)
                .optional()
        })
        .ok()
        .flatten();
    let mut parsed: PersistedQueue = raw
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    for job in &mut parsed.jobs {
        if job.state == JobState::Running {
            job.state = JobState::Queued;
        }
    }
    parsed
}

fn save_persisted(pool: &Db, q: &PersistedQueue) -> Result<()> {
    let json = serde_json::to_string(q).map_err(|e| e.to_string())?;
    pool.with(|c| {
        diesel::replace_into(device_settings::table)
            .values((device_settings::key.eq(QUEUE_KEY), device_settings::value.eq(json)))
            .execute(c)
    })?;
    Ok(())
}

enum JobOutcome {
    Done,
    Yielded,
}

impl StudioService {
    fn ensure_loaded(&self, pool: &Db) {
        if self.loaded.swap(true, Ordering::SeqCst) {
            return;
        }
        let persisted = load_persisted(pool);
        if let Ok(mut q) = self.queue.lock() {
            *q = persisted;
        }
    }

    fn persist_now(&self, pool: &Db) -> Result<()> {
        let copy = self.queue.lock().map_err(|e| e.to_string())?.clone();
        save_persisted(pool, &copy)
    }

    /// Loads any saved queue from `device_settings` on app startup and resumes pending jobs.
    pub async fn resume(self: Arc<Self>, app: AppHandle) -> Result<()> {
        let pool = crate::db_pool(&app).await?;
        self.ensure_loaded(&pool);
        let has_work = self
            .queue
            .lock()
            .ok()
            .is_some_and(|q| !q.paused && q.jobs.iter().any(|j| j.state == JobState::Queued));
        if has_work {
            self.spawn(&app);
        }
        Ok(())
    }

    pub async fn status(&self, app: &AppHandle) -> Result<StudioSnapshot> {
        let pool = crate::db_pool(app).await?;
        self.ensure_loaded(&pool);
        self.build_snapshot(app, &pool).await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn enqueue(
        self: &Arc<Self>,
        app: &AppHandle,
        recording_id: String,
        item_id: String,
        title: String,
        chapters: Vec<usize>,
        mode: ScriptMode,
    ) -> Result<StudioSnapshot> {
        let pool = crate::db_pool(app).await?;
        self.ensure_loaded(&pool);
        let mut sorted = chapters;
        sorted.sort_unstable();
        sorted.dedup();
        {
            let mut q = self.queue.lock().map_err(|e| e.to_string())?;
            let had_active = q
                .jobs
                .iter()
                .any(|j| matches!(j.state, JobState::Queued | JobState::Running));
            if let Some(existing) = q.jobs.iter_mut().find(|j| j.recording_id == recording_id) {
                existing.title = title;
                existing.item_id = item_id;
                existing.chapters = sorted;
                existing.mode = mode;
                existing.error = None;
                if existing.state != JobState::Running {
                    existing.state = JobState::Queued;
                }
            } else {
                q.jobs.push(StudioJob {
                    recording_id,
                    item_id,
                    title,
                    chapters: sorted,
                    mode,
                    state: JobState::Queued,
                    error: None,
                    added_at: crate::sync::now_iso(),
                });
            }
            if !had_active {
                q.paused = false;
            }
        }
        self.persist_now(&pool)?;
        self.cancel.store(false, Ordering::SeqCst);
        self.spawn(app);
        let snap = self.build_snapshot(app, &pool).await?;
        let _ = app.emit("audio-studio", &snap);
        Ok(snap)
    }

    pub async fn set_paused(self: &Arc<Self>, app: &AppHandle, paused: bool) -> Result<StudioSnapshot> {
        let pool = crate::db_pool(app).await?;
        self.ensure_loaded(&pool);
        {
            let mut q = self.queue.lock().map_err(|e| e.to_string())?;
            q.paused = paused;
        }
        self.cancel.store(paused, Ordering::SeqCst);
        self.persist_now(&pool)?;
        if !paused {
            self.spawn(app);
        }
        let snap = self.build_snapshot(app, &pool).await?;
        let _ = app.emit("audio-studio", &snap);
        Ok(snap)
    }

    pub async fn remove(self: &Arc<Self>, app: &AppHandle, recording_id: &str) -> Result<StudioSnapshot> {
        let pool = crate::db_pool(app).await?;
        self.ensure_loaded(&pool);
        let was_running = {
            let mut q = self.queue.lock().map_err(|e| e.to_string())?;
            let running = q
                .jobs
                .iter()
                .any(|j| j.recording_id == recording_id && j.state == JobState::Running);
            q.jobs.retain(|j| j.recording_id != recording_id);
            running
        };
        if let Ok(mut m) = self.metrics.lock() {
            m.remove(recording_id);
        }
        if was_running {
            self.cancel.store(true, Ordering::SeqCst);
        }
        self.persist_now(&pool)?;
        let snap = self.build_snapshot(app, &pool).await?;
        let _ = app.emit("audio-studio", &snap);
        Ok(snap)
    }

    /// Removes a deleted recording from the Studio queue without failing.
    pub fn forget(self: &Arc<Self>, app: &AppHandle, recording_id: &str) {
        let me = self.clone();
        let app = app.clone();
        let id = recording_id.to_string();
        tauri::async_runtime::spawn(async move {
            let _ = me.remove(&app, &id).await;
        });
    }

    pub async fn reorder(self: &Arc<Self>, app: &AppHandle, recording_id: &str, delta: i32) -> Result<StudioSnapshot> {
        let pool = crate::db_pool(app).await?;
        self.ensure_loaded(&pool);
        let changed = {
            let mut q = self.queue.lock().map_err(|e| e.to_string())?;
            if let Some(pos) = q.jobs.iter().position(|j| j.recording_id == recording_id) {
                let target = if delta < 0 {
                    pos.saturating_sub((-delta) as usize)
                } else {
                    (pos + delta as usize).min(q.jobs.len().saturating_sub(1))
                };
                if target != pos {
                    let item = q.jobs.remove(pos);
                    q.jobs.insert(target, item);
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if changed {
            self.persist_now(&pool)?;
        }
        let snap = self.build_snapshot(app, &pool).await?;
        let _ = app.emit("audio-studio", &snap);
        Ok(snap)
    }

    pub async fn retry(self: &Arc<Self>, app: &AppHandle, recording_id: &str) -> Result<StudioSnapshot> {
        let pool = crate::db_pool(app).await?;
        self.ensure_loaded(&pool);
        {
            let mut q = self.queue.lock().map_err(|e| e.to_string())?;
            if let Some(job) = q.jobs.iter_mut().find(|j| j.recording_id == recording_id) {
                job.state = JobState::Queued;
                job.error = None;
            }
            q.paused = false;
        }
        self.cancel.store(false, Ordering::SeqCst);
        self.persist_now(&pool)?;
        self.spawn(app);
        let snap = self.build_snapshot(app, &pool).await?;
        let _ = app.emit("audio-studio", &snap);
        Ok(snap)
    }

    pub async fn clear_done(self: &Arc<Self>, app: &AppHandle) -> Result<StudioSnapshot> {
        let pool = crate::db_pool(app).await?;
        self.ensure_loaded(&pool);
        {
            let mut q = self.queue.lock().map_err(|e| e.to_string())?;
            q.jobs.retain(|j| j.state != JobState::Done);
        }
        self.persist_now(&pool)?;
        let snap = self.build_snapshot(app, &pool).await?;
        let _ = app.emit("audio-studio", &snap);
        Ok(snap)
    }

    fn next_runnable(&self) -> Option<StudioJob> {
        let mut q = self.queue.lock().ok()?;
        if q.paused {
            return None;
        }
        let job = q.jobs.iter_mut().find(|j| matches!(j.state, JobState::Running | JobState::Queued))?;
        job.state = JobState::Running;
        job.error = None;
        Some(job.clone())
    }

    fn should_yield(&self, recording_id: &str) -> Option<StudioJob> {
        let q = self.queue.lock().ok()?;
        if q.paused {
            return None;
        }
        q.jobs
            .iter()
            .find(|j| j.recording_id == recording_id && j.state == JobState::Running)
            .cloned()
    }

    fn update_job_state(&self, recording_id: &str, state: JobState, error: Option<String>) {
        if let Ok(mut q) = self.queue.lock() {
            if let Some(job) = q.jobs.iter_mut().find(|j| j.recording_id == recording_id) {
                job.state = state;
                job.error = error;
            }
        }
    }

    async fn emit_snapshot(&self, app: &AppHandle, pool: &Db) {
        if let Ok(snap) = self.build_snapshot(app, pool).await {
            let _ = app.emit("audio-studio", &snap);
        }
    }

    async fn build_snapshot(&self, app: &AppHandle, pool: &Db) -> Result<StudioSnapshot> {
        let q = self.queue.lock().map_err(|e| e.to_string())?.clone();
        let metrics_map = self.metrics.lock().map_err(|e| e.to_string())?.clone();
        let engine = render::active_engine_label(app, pool).await;
        let mut views = Vec::with_capacity(q.jobs.len());
        for job in q.jobs {
            let live = metrics_map.get(&job.recording_id);
            let mut view = StudioJobView {
                recording_id: job.recording_id.clone(),
                item_id: job.item_id.clone(),
                title: job.title.clone(),
                chapters: job.chapters.clone(),
                mode: job.mode,
                state: job.state,
                error: job.error.clone(),
                added_at: job.added_at.clone(),
                done_chapters: 0,
                total_chapters: job.chapters.len(),
                done_seconds: 0.0,
                total_seconds: 0.0,
                progress: if job.state == JobState::Done { 1.0 } else { 0.0 },
                unwritten_chunks: 0,
                active_chapter: live.and_then(|m| m.active_chapter.clone()),
                rate_rt: live.and_then(|m| m.rate_rt),
                eta_seconds: None,
            };
            if let Ok(Some(rec)) = render::row(pool, &job.recording_id).await {
                if let Some(script) = rec.script {
                    let slots = plan::slots(&script);
                    let done_map = render::made(pool, &job.recording_id).await.unwrap_or_default();
                    let p = plan::progress_in_chapters(&slots, &done_map, &job.chapters);
                    view.done_chapters = p.done_chapters;
                    view.total_chapters = p.total_chapters;
                    view.done_seconds = p.done_seconds;
                    view.total_seconds = p.total_seconds;
                    view.unwritten_chunks = p.unwritten_chunks;
                    view.progress = if p.total_chars == 0 {
                        1.0
                    } else {
                        (p.done_chars as f64 / p.total_chars as f64).clamp(0.0, 1.0)
                    };
                    if view.active_chapter.is_none() {
                        view.active_chapter = p
                            .active_chapter
                            .and_then(|idx| script.chapters.get(idx))
                            .map(|c| c.title.clone());
                    }
                    let remaining_audio = (p.total_seconds - p.done_seconds).max(0.0);
                    if let Some(rt) = view.rate_rt.filter(|r| *r > 0.05) {
                        view.eta_seconds = Some(remaining_audio / rt);
                    }
                }
            }
            views.push(view);
        }
        Ok(StudioSnapshot {
            paused: q.paused,
            engine,
            jobs: views,
        })
    }

    fn spawn(self: &Arc<Self>, app: &AppHandle) {
        if self.running.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            me.run_loop(&app).await;
            me.running.store(false, Ordering::SeqCst);
            // Guard against a job arriving right before `running` flipped back to false.
            let more = me
                .queue
                .lock()
                .ok()
                .is_some_and(|q| !q.paused && q.jobs.iter().any(|j| j.state == JobState::Queued));
            if more {
                me.spawn(&app);
            }
        });
    }

    async fn run_loop(self: &Arc<Self>, app: &AppHandle) {
        let Ok(pool) = crate::db_pool(app).await else { return };
        self.ensure_loaded(&pool);
        loop {
            let Some(job) = self.next_runnable() else {
                app.state::<Work>().end(app, STUDIO_WORK_ID);
                self.emit_snapshot(app, &pool).await;
                return;
            };
            self.cancel.store(false, Ordering::SeqCst);
            let _ = self.persist_now(&pool);
            app.state::<Work>()
                .begin(app, STUDIO_WORK_ID, &format!("Studio: “{}”", job.title));
            self.emit_snapshot(app, &pool).await;

            match self.run_job(app, &pool, &job).await {
                Ok(JobOutcome::Done) => {
                    self.update_job_state(&job.recording_id, JobState::Done, None);
                    let _ = self.persist_now(&pool);
                    diagnostics::report(
                        app,
                        Level::Info,
                        "audio",
                        &format!("Studio finished “{}”.", job.title),
                    );
                }
                Ok(JobOutcome::Yielded) => {
                    self.update_job_state(&job.recording_id, JobState::Queued, None);
                    let _ = self.persist_now(&pool);
                }
                Err(e) => {
                    if self.cancel.load(Ordering::SeqCst) || e == "paused" {
                        self.update_job_state(&job.recording_id, JobState::Queued, None);
                    } else {
                        self.update_job_state(&job.recording_id, JobState::Failed, Some(e.clone()));
                        diagnostics::report(
                            app,
                            Level::Error,
                            "audio",
                            &format!("Studio failed on “{}”: {e}", job.title),
                        );
                    }
                    let _ = self.persist_now(&pool);
                }
            }
            self.emit_snapshot(app, &pool).await;
        }
    }

    /// Runs one Studio job with a 2-stage overlapped pipeline:
    /// 1) Up to `PREFETCH_AHEAD` (3) script chunks prepared concurrently ahead of TTS.
    /// 2) Opus encoding + SQLite writes of passage `i` overlapped with GPU synthesis of passage `i + 1`.
    async fn run_job(self: &Arc<Self>, app: &AppHandle, pool: &Db, initial: &StudioJob) -> Result<JobOutcome> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(300))
            .pool_idle_timeout(Duration::from_secs(20))
            .build()
            .map_err(|e| e.to_string())?;
        let audio_svc = app.state::<Arc<AudioService>>().inner().clone();
        let rec_id = initial.recording_id.clone();

        let mut prefetches: Vec<((usize, usize), tokio::task::JoinHandle<Result<()>>)> = Vec::new();
        let mut pending_encode: Option<(PieceKey, tokio::task::JoinHandle<Result<f64>>)> = None;
        let mut prefetch_error: Option<String> = None;

        let cleanup = |prefetches: &mut Vec<((usize, usize), tokio::task::JoinHandle<Result<()>>)>| {
            for (_, h) in prefetches.drain(..) {
                h.abort();
            }
        };

        loop {
            let Some(job) = self.should_yield(&rec_id) else {
                cleanup(&mut prefetches);
                if let Some((_, enc)) = pending_encode.take() {
                    let _ = enc.await;
                }
                return Ok(JobOutcome::Yielded);
            };

            // Reap any finished background script-prefetch tasks.
            let mut still_running = Vec::with_capacity(prefetches.len());
            for (coord, handle) in prefetches.drain(..) {
                if handle.is_finished() {
                    match handle.await {
                        Ok(Ok(())) => {}
                        Ok(Err(e)) => {
                            if prefetch_error.is_none() && e != "paused" {
                                prefetch_error = Some(e);
                            }
                        }
                        Err(e) => {
                            if prefetch_error.is_none() && !e.is_cancelled() {
                                prefetch_error = Some(e.to_string());
                            }
                        }
                    }
                } else {
                    still_running.push((coord, handle));
                }
            }
            prefetches = still_running;

            let Some(rec) = render::row(pool, &rec_id).await? else {
                cleanup(&mut prefetches);
                if let Some((_, enc)) = pending_encode.take() {
                    let _ = enc.await;
                }
                return Err("the recording was deleted".into());
            };
            let Some(script) = rec.script else {
                cleanup(&mut prefetches);
                return Err("its script hasn't been prepared yet".into());
            };
            let slots = plan::slots(&script);
            let done_map = render::made(pool, &rec_id).await?;

            // Stage 1: keep up to PREFETCH_AHEAD unwritten chunks preparing concurrently ahead of TTS.
            if prefetch_error.is_none() {
                let wanted = plan::next_unwritten_chunks(&slots, Some(&job.chapters), None, PREFETCH_AHEAD);
                let direct = job.mode == ScriptMode::Direct;
                for (ch, ck) in wanted {
                    if prefetches.len() >= PREFETCH_AHEAD {
                        break;
                    }
                    if prefetches.iter().any(|(c, _)| *c == (ch, ck)) {
                        continue;
                    }
                    let svc_bg = audio_svc.clone();
                    let app_bg = app.clone();
                    let pool_bg = pool.clone();
                    let client_bg = client.clone();
                    let id_bg = rec_id.clone();
                    let cancel_bg = self.cancel.clone();
                    let handle = tokio::spawn(async move {
                        svc_bg
                            .write_chunk_for_studio(&app_bg, &pool_bg, &client_bg, &id_bg, ch, ck, direct, &cancel_bg)
                            .await
                    });
                    prefetches.push(((ch, ck), handle));
                }
            }

            // Stage 2: find the next ready passage inside the selected chapters (excluding any currently encoding).
            let allowed: Option<HashSet<usize>> =
                (!job.chapters.is_empty()).then(|| job.chapters.iter().copied().collect());
            let encoding_key = pending_encode.as_ref().map(|(k, _)| *k);
            let next_piece = slots.iter().find_map(|slot| match slot {
                Slot::Piece { key, text }
                    if allowed.as_ref().is_none_or(|set| set.contains(&key.chapter))
                        && !done_map.contains_key(key)
                        && encoding_key != Some(*key) =>
                {
                    Some((*key, text.clone()))
                }
                _ => None,
            });

            if let Some((key, text)) = next_piece {
                let chapter_title = script.chapters.get(key.chapter).map(|c| c.title.clone());
                if let Ok(mut m) = self.metrics.lock() {
                    m.entry(rec_id.clone()).or_default().active_chapter = chapter_title;
                }
                self.emit_snapshot(app, pool).await;

                let local = render::local_tts_config(app, pool).await;
                let started = Instant::now();
                let synth = render::synthesize_for_studio(
                    app,
                    pool,
                    &client,
                    local.as_ref(),
                    &rec.model,
                    &rec.voice,
                    &rec_id,
                    key,
                    &text,
                    &self.cancel,
                )
                .await;

                // Drain the previous passage's Opus encode before handling this one (already done in background).
                if let Some((_, prev_enc)) = pending_encode.take() {
                    match prev_enc.await {
                        Ok(Ok(_)) => {}
                        Ok(Err(e)) => {
                            cleanup(&mut prefetches);
                            return Err(e);
                        }
                        Err(e) => {
                            cleanup(&mut prefetches);
                            return Err(e.to_string());
                        }
                    }
                }

                let synth = match synth {
                    Ok(s) => s,
                    Err(e) => {
                        cleanup(&mut prefetches);
                        return Err(e);
                    }
                };

                match synth {
                    SynthesizedPiece::Reused => {}
                    SynthesizedPiece::Fresh { pcm, speech, clip } => {
                        let audio_secs = pcm.len() as f64 / 48_000.0;
                        let wall_secs = started.elapsed().as_secs_f64().max(0.05);
                        if audio_secs > 0.1 {
                            let sample_rt = audio_secs / wall_secs;
                            if let Ok(mut m) = self.metrics.lock() {
                                let entry = m.entry(rec_id.clone()).or_default();
                                entry.rate_rt = Some(match entry.rate_rt {
                                    Some(prev) => prev * 0.7 + sample_rt * 0.3,
                                    None => sample_rt,
                                });
                            }
                        }
                        let enc_handle = tokio::spawn(render::encode_and_store_piece(
                            app.clone(),
                            pool.clone(),
                            rec_id.clone(),
                            rec.title.clone(),
                            key,
                            text,
                            pcm,
                            speech,
                            clip,
                        ));
                        pending_encode = Some((key, enc_handle));
                    }
                }
                let _ = render::refresh_recording_progress(app, pool, &rec_id).await;
                self.emit_snapshot(app, pool).await;
                continue;
            }

            // No ready passage right now: drain pending encode first.
            if let Some((_, prev_enc)) = pending_encode.take() {
                match prev_enc.await {
                    Ok(Ok(_)) => {
                        let _ = render::refresh_recording_progress(app, pool, &rec_id).await;
                        self.emit_snapshot(app, pool).await;
                        continue;
                    }
                    Ok(Err(e)) => {
                        cleanup(&mut prefetches);
                        return Err(e);
                    }
                    Err(e) => {
                        cleanup(&mut prefetches);
                        return Err(e.to_string());
                    }
                }
            }

            // Wait for the earliest in-flight script chunk to arrive.
            if !prefetches.is_empty() {
                let (_, first) = prefetches.remove(0);
                match first.await {
                    Ok(Ok(())) => continue,
                    Ok(Err(e)) => {
                        cleanup(&mut prefetches);
                        return Err(e);
                    }
                    Err(e) => {
                        cleanup(&mut prefetches);
                        return Err(e.to_string());
                    }
                }
            }

            if let Some(err) = prefetch_error.take() {
                return Err(err);
            }

            // Everything selected for this job is now complete!
            let _ = render::refresh_recording_progress(app, pool, &rec_id).await;
            return Ok(JobOutcome::Done);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persisted_queue_resets_running_jobs_to_queued() {
        let scratch = crate::test_db::Scratch::new();
        let path = scratch.0.join("book.db");
        let pool = Db::open(&path, &crate::migrations()).unwrap();
        let q = PersistedQueue {
            paused: false,
            jobs: vec![StudioJob {
                recording_id: "rec_1".into(),
                item_id: "lib_1".into(),
                title: "A Book".into(),
                chapters: vec![1, 2],
                mode: ScriptMode::Direct,
                state: JobState::Running,
                error: None,
                added_at: "2026-12-13T00:00:00Z".into(),
            }],
        };
        save_persisted(&pool, &q).unwrap();
        let loaded = load_persisted(&pool);
        assert_eq!(loaded.jobs.len(), 1);
        assert_eq!(loaded.jobs[0].state, JobState::Queued);
        assert_eq!(loaded.jobs[0].mode, ScriptMode::Direct);
    }
}
