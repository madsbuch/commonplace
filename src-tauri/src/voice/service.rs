//! Voice notes, for the app: a recording taken in as the web view hears it
//! and kept as Opus (VOICE-2), the speech model downloaded when asked
//! (VOICE-4), and a recording transcribed by it, one at a time (VOICE-3,
//! VOICE-5). The transcript is handed back: the frontend writes it as the
//! block's text, with a revision, as it writes every block.

use super::model;
use super::sound::{self, Heard, Stretches, MODEL_RATE};
use crate::audio::encode::{resample, OpusStream};
use crate::diagnostics::{self, Level};
use crate::schema::voice_audio;
use crate::work::Work;
use diesel::prelude::*;
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

type Result<T> = std::result::Result<T, String>;

/// Less than this isn't a recording: the button pressed twice.
const SHORTEST_SECONDS: f64 = 0.3;
/// The model takes nothing shorter than a second: a shorter stretch is padded with silence.
const MODEL_SHORTEST: usize = MODEL_RATE + MODEL_RATE / 10;

#[derive(Default)]
pub struct VoiceService {
    /// Recordings under way, by block.
    recording: Mutex<HashMap<String, OpusStream>>,
    downloading: AtomicBool,
    /// Held while a recording is transcribed: one at a time, the model is large.
    transcribing: tokio::sync::Mutex<()>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    pub text: String,
    /// The language it was spoken in, as the model found it ("da", "en").
    pub language: String,
    pub model: String,
    pub seconds: f64,
}

/// Where this device keeps the speech model.
fn model_dir(app: &AppHandle) -> Result<PathBuf> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("whisper"))
}

/// How many threads the model runs on: a phone's fast cores, most of a computer's.
fn threads() -> i32 {
    let n = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let most = if cfg!(mobile) { 4 } else { 8 };
    n.clamp(1, most) as i32
}

/// The model listens through a window of 30 s (this many steps, 50 a second),
/// and the work is the window's, however little is said in it.
const WINDOW_WHOLE: i32 = 1500;
/// A narrower window than this hears worse.
const WINDOW_LEAST: i32 = 384;

/// The window for a stretch of `seconds`: its length and a little more, so a
/// short note isn't listened to as if it were 30 s. A 4 s note is heard in a
/// quarter of the window, at well under a quarter of the work.
fn window(seconds: f64) -> i32 {
    let steps = (seconds * 50.0).ceil() as i32 + 128;
    ((steps + 63) / 64 * 64).clamp(WINDOW_LEAST, WINDOW_WHOLE)
}

/// Has the model find the language through `window` too. whisper.cpp finds it
/// with a pass through the window its state last transcribed with (the whole
/// one, the first time), before it takes up the one asked for; a second of
/// silence transcribed first leaves the narrow one behind, for a fraction of
/// what the whole pass costs. If that fails, the language is found the slow way.
fn narrow(state: &mut whisper_rs::WhisperState, window: i32) {
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_n_threads(threads());
    params.set_language(Some("en"));
    params.set_audio_ctx(window);
    params.set_single_segment(true);
    params.set_no_context(true);
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    let _ = state.full(params, &vec![0.0; MODEL_SHORTEST]);
}

// Spec: VOICE-4, VOICE-5
/// Transcribes a stored recording with the model at `model`, telling how far it is (0 to 1).
pub fn hear(model: &Path, webm: &[u8], tell: Arc<dyn Fn(f64) + Send + Sync>) -> Result<(String, String)> {
    // whisper.cpp's own log lines stay off the terminal.
    whisper_rs::install_logging_hooks();
    let path = model.to_str().ok_or("the speech model's path can't be read")?;
    let ctx = WhisperContext::new_with_params(path, WhisperContextParameters::default()).map_err(|e| format!("the speech model couldn't be loaded: {e}"))?;
    let mut state = ctx.create_state().map_err(|e| format!("the speech model couldn't start: {e}"))?;
    let mut stretches = Stretches::new(webm)?;
    let total = stretches.seconds().max(0.001);
    let mut language: Option<String> = None;
    let mut heard: Vec<Heard> = Vec::new();
    while let Some((start, mut pcm)) = stretches.next_stretch()? {
        let length = pcm.len() as f64 / MODEL_RATE as f64;
        let window = window(length);
        if language.is_none() && window < WINDOW_WHOLE {
            narrow(&mut state, window);
        }
        if pcm.len() < MODEL_SHORTEST {
            pcm.resize(MODEL_SHORTEST, 0.0);
        }
        // A phone decodes greedily: about twice as fast, nearly as good.
        let strategy = if cfg!(mobile) { SamplingStrategy::Greedy { best_of: 1 } } else { SamplingStrategy::BeamSearch { beam_size: 5, patience: -1.0 } };
        let mut params = FullParams::new(strategy);
        params.set_n_threads(threads());
        // The language is found from the first stretch, and holds for the rest.
        params.set_language(Some(language.as_deref().unwrap_or("auto")));
        params.set_translate(false);
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);
        params.set_suppress_blank(true);
        params.set_suppress_nst(true);
        params.set_audio_ctx(window);
        let telling = tell.clone();
        params.set_progress_callback_safe(move |percent: i32| {
            telling(((start + length * f64::from(percent.clamp(0, 100)) / 100.0) / total).min(1.0));
        });
        state.full(params, &pcm).map_err(|e| format!("the recording couldn't be transcribed: {e}"))?;
        if language.is_none() {
            language = whisper_rs::get_lang_str(state.full_lang_id_from_state()).map(str::to_string);
        }
        for segment in state.as_iter() {
            let text = segment.to_str_lossy().map_err(|e| e.to_string())?.into_owned();
            // The model's times are hundredths of a second into the stretch.
            heard.push(Heard { start: start + segment.start_timestamp() as f64 / 100.0, end: start + segment.end_timestamp() as f64 / 100.0, text });
        }
        tell(((start + length) / total).min(1.0));
    }
    tell(1.0);
    Ok((sound::transcript(&heard), language.unwrap_or_default()))
}

fn work_id(block_id: &str) -> String {
    format!("voice:{block_id}")
}

impl VoiceService {
    // Spec: VOICE-1
    /// A recording begins for block `block_id` (again: what was taken in is dropped).
    pub fn begin(&self, block_id: &str) -> Result<()> {
        let stream = OpusStream::new()?;
        self.recording.lock().map_err(|e| e.to_string())?.insert(block_id.to_string(), stream);
        Ok(())
    }

    /// What the microphone heard since: mono 16-bit samples at `rate`.
    pub fn push(&self, block_id: &str, rate: u32, pcm: &[i16]) -> Result<()> {
        if !(8_000..=192_000).contains(&rate) {
            return Err(format!("a microphone at {rate} Hz can't be recorded"));
        }
        let mut recording = self.recording.lock().map_err(|e| e.to_string())?;
        let stream = recording.get_mut(block_id).ok_or("this voice note isn't being recorded")?;
        stream.push(&resample(pcm, rate))
    }

    /// The recording is dropped, nothing kept.
    pub fn cancel(&self, block_id: &str) {
        if let Ok(mut r) = self.recording.lock() {
            r.remove(block_id);
        }
    }

    // Spec: VOICE-2
    /// The recording ends and is kept with its block. Its length in seconds.
    pub async fn finish(&self, app: &AppHandle, block_id: &str) -> Result<f64> {
        let stream = self.recording.lock().map_err(|e| e.to_string())?.remove(block_id).ok_or("this voice note isn't being recorded")?;
        if stream.seconds() < SHORTEST_SECONDS {
            return Err("nothing was recorded".into());
        }
        let (webm, seconds, _) = tauri::async_runtime::spawn_blocking(move || stream.finish("Voice note")).await.map_err(|e| e.to_string())??;
        let pool = crate::db_pool(app).await?;
        let id = block_id.to_string();
        let bytes = webm.len();
        pool.with(|c| {
            diesel::replace_into(voice_audio::table)
                .values((voice_audio::block_id.eq(&id), voice_audio::data.eq(&webm), voice_audio::seconds.eq(seconds), voice_audio::created_at.eq(crate::sync::now_iso())))
                .execute(c)
        })?;
        diagnostics::report(app, Level::Info, "voice", &format!("Recorded a voice note of {seconds:.0} s ({} KB).", bytes / 1024));
        Ok(seconds)
    }

    /// A voice note's recording, as stored.
    pub async fn audio(&self, app: &AppHandle, block_id: &str) -> Result<Vec<u8>> {
        let pool = crate::db_pool(app).await?;
        pool.with(|c| voice_audio::table.find(block_id).select(voice_audio::data).first::<Vec<u8>>(c).optional())?
            .ok_or_else(|| "this voice note's recording hasn't reached this device yet".into())
    }

    pub fn model_status(&self, app: &AppHandle) -> Result<model::Status> {
        Ok(model::status(&model_dir(app)?, self.downloading.load(Ordering::SeqCst)))
    }

    // Spec: VOICE-4
    /// Downloads the speech model, telling the screens how it goes (`voice-model`).
    pub fn download_model(self: Arc<Self>, app: AppHandle) -> Result<()> {
        let dir = model_dir(&app)?;
        if model::status(&dir, false).present || self.downloading.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        tauri::async_runtime::spawn(async move {
            let work = "voice:model";
            app.state::<Work>().begin(&app, work, "Downloading the speech model");
            let result = model::download(&app, &dir).await;
            self.downloading.store(false, Ordering::SeqCst);
            let took = app.state::<Work>().end(&app, work).map(crate::work::took).unwrap_or_default();
            match &result {
                Ok(()) => diagnostics::report(&app, Level::Info, "voice", &format!("Downloaded the speech model {} in {took}.", model::NAME)),
                Err(e) => diagnostics::report(&app, Level::Error, "voice", &format!("The speech model couldn't be downloaded: {e}")),
            }
            let status = model::status(&dir, false);
            let _ = app.emit("voice-model", json!({ "received": status.received, "bytes": status.bytes, "downloading": false, "present": status.present, "error": result.err() }));
        });
        Ok(())
    }

    /// Removes the speech model from this device.
    pub fn remove_model(&self, app: &AppHandle) -> Result<()> {
        if self.downloading.load(Ordering::SeqCst) {
            return Err("the speech model is being downloaded".into());
        }
        model::remove(&model_dir(app)?)
    }

    // Spec: VOICE-3, VOICE-4, VOICE-7
    /// Transcribes block `block_id`'s recording on this device (`voice-progress` as it goes).
    pub async fn transcribe(&self, app: &AppHandle, block_id: &str) -> Result<Transcript> {
        let dir = model_dir(app)?;
        if !model::status(&dir, false).present {
            return Err("the speech model isn't on this device yet".into());
        }
        let webm = self.audio(app, block_id).await?;
        let _one = self.transcribing.lock().await;
        let work = work_id(block_id);
        app.state::<Work>().begin(app, &work, "Transcribing a voice note");
        let tell: Arc<dyn Fn(f64) + Send + Sync> = {
            let app = app.clone();
            let id = block_id.to_string();
            Arc::new(move |progress| {
                let _ = app.emit("voice-progress", json!({ "blockId": id, "progress": progress }));
            })
        };
        tell(0.0);
        let path = model::path(&dir);
        let result = tauri::async_runtime::spawn_blocking(move || {
            let seconds = Stretches::new(&webm)?.seconds();
            hear(&path, &webm, tell).map(|(text, language)| Transcript { text, language, model: model::NAME.to_string(), seconds })
        })
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);
        let took = app.state::<Work>().end(app, &work).map(crate::work::took).unwrap_or_default();
        match &result {
            Ok(t) => diagnostics::report(
                app,
                Level::Info,
                "voice",
                &format!("Transcribed a voice note of {:.0} s in {took}: {} characters, language {}.", t.seconds, t.text.chars().count(), if t.language.is_empty() { "unknown" } else { &t.language }),
            ),
            Err(e) => diagnostics::report(app, Level::Error, "voice", &format!("A voice note couldn't be transcribed: {e}")),
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 16-bit mono samples of a WAV file, and its rate.
    fn wav(bytes: &[u8]) -> (Vec<i16>, u32) {
        let rate = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]);
        let channels = usize::from(u16::from_le_bytes([bytes[22], bytes[23]]));
        let data = bytes.windows(4).position(|w| w == b"data").unwrap() + 8;
        let all = sound::samples(&bytes[data..]);
        (all.chunks(channels).map(|c| c[0]).collect(), rate)
    }

    // Spec: VOICE-2, VOICE-5
    /// With a model and a WAV of speech at hand (`VOICE_TEST_MODEL`, `VOICE_TEST_WAV`,
    /// and what must be heard in `VOICE_TEST_SAYS`): the speech goes through the
    /// recorder into Opus, and the model hears it from there.
    #[test]
    fn speech_recorded_is_heard_back() {
        let (Ok(model), Ok(file)) = (std::env::var("VOICE_TEST_MODEL"), std::env::var("VOICE_TEST_WAV")) else { return };
        let (pcm, rate) = wav(&std::fs::read(file).unwrap());
        let service = VoiceService::default();
        service.begin("blk_1").unwrap();
        for chunk in pcm.chunks(rate as usize / 2) {
            service.push("blk_1", rate, chunk).unwrap();
        }
        let stream = service.recording.lock().unwrap().remove("blk_1").unwrap();
        let (webm, seconds, _) = stream.finish("Voice note").unwrap();
        let furthest = Arc::new(Mutex::new(0.0f64));
        let seen = furthest.clone();
        let began = std::time::Instant::now();
        let (text, language) = hear(Path::new(&model), &webm, Arc::new(move |p| *seen.lock().unwrap() = p)).unwrap();
        eprintln!("{seconds:.1} s, heard in {:.0} s, {language}: {text}", began.elapsed().as_secs_f64());
        assert_eq!(*furthest.lock().unwrap(), 1.0);
        if let Ok(says) = std::env::var("VOICE_TEST_SAYS") {
            assert!(text.to_lowercase().contains(&says.to_lowercase()), "heard: {text}");
        }
    }

    // Spec: VOICE-3
    #[test]
    fn a_short_note_is_heard_through_a_narrow_window() {
        assert_eq!(window(4.0), 384);
        assert_eq!(window(8.2), 576);
        assert_eq!(window(20.0), 1152);
        assert_eq!(window(29.0), WINDOW_WHOLE);
        assert_eq!(window(300.0), WINDOW_WHOLE);
        for seconds in [0.5, 4.0, 11.0, 27.4] {
            assert!(f64::from(window(seconds)) / 50.0 >= seconds + 2.0, "{seconds} s fits its window with room to spare");
        }
    }

    #[test]
    fn a_recording_is_taken_in_only_while_its_under_way() {
        let service = VoiceService::default();
        assert!(service.push("blk_1", 48_000, &[0; 480]).is_err());
        service.begin("blk_1").unwrap();
        service.push("blk_1", 48_000, &[0; 48_000]).unwrap();
        assert!(service.push("blk_1", 100, &[0; 10]).is_err());
        assert!((service.recording.lock().unwrap()["blk_1"].seconds() - 1.0).abs() < 0.001);
        service.cancel("blk_1");
        assert!(service.push("blk_1", 48_000, &[0; 480]).is_err());
    }
}
