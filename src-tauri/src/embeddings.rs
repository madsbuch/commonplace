//! The on-device embedding model for semantic library search on computers
//! (SRCH-4, SRCH-6, SRCH-7): `Xenova/multilingual-e5-small` (quantized int8
//! ONNX + tokenizer JSON), downloaded once per computer when the author asks
//! in Settings. Nothing leaves the device but the download request; every file
//! is verified against its known SHA-256 before use, and an interrupted
//! download resumes from where it stopped.

use crate::diagnostics::{self, Level};
use crate::work::Work;
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_http::reqwest;

type Result<T> = std::result::Result<T, String>;

// Spec: SRCH-4
/// Model identifier stored in `library_embeddings.model`.
pub const NAME: &str = "multilingual-e5-small";

struct ModelFile {
    key: &'static str,
    file: &'static str,
    url: &'static str,
    bytes: u64,
    sha256: &'static str,
}

const FILES: [ModelFile; 2] = [
    ModelFile {
        key: "model",
        file: "model_quantized.onnx",
        url: "https://huggingface.co/Xenova/multilingual-e5-small/resolve/main/onnx/model_quantized.onnx",
        bytes: 118_308_185,
        sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
    },
    ModelFile {
        key: "tokenizer",
        file: "tokenizer.json",
        url: "https://huggingface.co/Xenova/multilingual-e5-small/resolve/main/tokenizer.json",
        bytes: 17_082_730,
        sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
    },
];

pub const TOTAL_BYTES: u64 = FILES[0].bytes + FILES[1].bytes;

// Spec: WORK-4
const NETWORK_WAITS: [u64; 7] = [2, 5, 10, 20, 30, 45, 68];
const STALLED: Duration = Duration::from_secs(60);
const TELL_EVERY: Duration = Duration::from_millis(400);

fn model_dir(app: &AppHandle) -> Result<PathBuf> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("embeddings").join(NAME))
}

fn path_of(dir: &Path, file: &str) -> PathBuf {
    dir.join(file)
}

fn part_of(dir: &Path, file: &str) -> PathBuf {
    dir.join(format!("{file}.part"))
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub name: &'static str,
    /// Whether every file of the model is here, whole.
    pub present: bool,
    /// Combined size of the model's files.
    pub bytes: u64,
    /// How many bytes have arrived across finished and in-progress files.
    pub received: u64,
    pub downloading: bool,
}

pub fn status(dir: &Path, downloading: bool) -> Status {
    let mut present = true;
    let mut received = 0u64;
    for f in &FILES {
        let ready = std::fs::metadata(path_of(dir, f.file)).is_ok_and(|m| m.len() == f.bytes);
        if ready {
            received += f.bytes;
        } else {
            present = false;
            received += std::fs::metadata(part_of(dir, f.file))
                .map(|m| m.len().min(f.bytes))
                .unwrap_or(0);
        }
    }
    Status { name: NAME, present, bytes: TOTAL_BYTES, received, downloading }
}

fn hex_of(hasher: Sha256) -> String {
    hex::encode(hasher.finalize())
}

fn hash_so_far(file: &Path) -> Result<(Sha256, u64)> {
    let mut hasher = Sha256::new();
    let mut n = 0u64;
    if let Ok(mut f) = std::fs::File::open(file) {
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let got = f.read(&mut buf).map_err(|e| e.to_string())?;
            if got == 0 {
                break;
            }
            hasher.update(&buf[..got]);
            n += got as u64;
        }
    }
    Ok((hasher, n))
}

struct Stopped {
    message: String,
    transient: bool,
}

async fn fetch_one(
    app: &AppHandle,
    url: &str,
    file: &Path,
    hasher: &mut Sha256,
    have: &mut u64,
    file_total: u64,
    completed_before: u64,
) -> std::result::Result<(), Stopped> {
    let lasting = |message: String| Stopped { message, transient: false };
    let network = |message: String| Stopped { message, transient: true };
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| lasting(e.to_string()))?;
    let mut req = client.get(url);
    if *have > 0 {
        req = req.header("Range", format!("bytes={have}-"));
    }
    let mut res = req
        .send()
        .await
        .map_err(|e| network(format!("the embedding model couldn't be asked for: {}", diagnostics::chain(&e))))?;
    let code = res.status().as_u16();
    if *have > 0 && code == 200 {
        return Err(Stopped { message: "restart".into(), transient: true });
    }
    if code != 200 && code != 206 {
        let transient = crate::audio::speech::transient_status(code);
        return Err(Stopped { message: format!("the embedding model's host answered {code}"), transient });
    }
    let mut out = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
        .map_err(|e| lasting(format!("the embedding model can't be written: {e}")))?;
    let mut told = std::time::Instant::now();
    loop {
        let chunk = match tokio::time::timeout(STALLED, res.chunk()).await {
            Err(_) => return Err(network("the embedding model stopped arriving".into())),
            Ok(Err(e)) => return Err(network(format!("the embedding model stopped arriving: {}", diagnostics::chain(&e)))),
            Ok(Ok(None)) => break,
            Ok(Ok(Some(c))) => c,
        };
        out.write_all(&chunk)
            .map_err(|e| lasting(format!("the embedding model can't be written: {e}")))?;
        hasher.update(&chunk);
        *have += chunk.len() as u64;
        if *have > file_total {
            return Err(lasting("more arrived than the embedding model is".into()));
        }
        if told.elapsed() >= TELL_EVERY {
            told = std::time::Instant::now();
            let _ = app.emit(
                "embedding-model",
                json!({ "received": completed_before + *have, "bytes": TOTAL_BYTES, "downloading": true }),
            );
        }
    }
    if *have < file_total {
        return Err(network("the embedding model stopped arriving".into()));
    }
    Ok(())
}

async fn download_one(app: &AppHandle, dir: &Path, spec: &ModelFile, completed_before: u64) -> Result<()> {
    if std::fs::metadata(path_of(dir, spec.file)).is_ok_and(|m| m.len() == spec.bytes) {
        return Ok(());
    }
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let part = part_of(dir, spec.file);
    let mut failures = 0usize;
    loop {
        let (mut hasher, mut have) = hash_so_far(&part)?;
        if have > spec.bytes {
            let _ = std::fs::remove_file(&part);
            continue;
        }
        let before = have;
        let stopped = if have == spec.bytes {
            Ok(())
        } else {
            fetch_one(app, spec.url, &part, &mut hasher, &mut have, spec.bytes, completed_before).await
        };
        match stopped {
            Ok(()) => {
                if hex_of(hasher) != spec.sha256 {
                    let _ = std::fs::remove_file(&part);
                    return Err(format!("what arrived for {} isn't the embedding model (its checksum differs); nothing was kept", spec.file));
                }
                std::fs::rename(&part, path_of(dir, spec.file)).map_err(|e| e.to_string())?;
                let _ = app.emit(
                    "embedding-model",
                    json!({ "received": completed_before + spec.bytes, "bytes": TOTAL_BYTES, "downloading": true }),
                );
                return Ok(());
            }
            Err(s) if s.message == "restart" => {
                let _ = std::fs::remove_file(&part);
            }
            Err(s) if s.transient => {
                if have > before {
                    failures = 0;
                }
                let Some(wait) = NETWORK_WAITS.get(failures) else {
                    return Err(s.message);
                };
                failures += 1;
                diagnostics::report(
                    app,
                    Level::Warning,
                    "search",
                    &format!("{}; trying again in {wait} s (at {have} of {} bytes)", s.message, spec.bytes),
                );
                tokio::time::sleep(Duration::from_secs(*wait)).await;
            }
            Err(s) => return Err(s.message),
        }
    }
}

pub fn remove(dir: &Path) -> Result<()> {
    for f in &FILES {
        for p in [path_of(dir, f.file), part_of(dir, f.file)] {
            match std::fs::remove_file(&p) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("{} couldn't be removed: {e}", p.display())),
            }
        }
    }
    Ok(())
}

#[derive(Default)]
pub struct EmbeddingService {
    downloading: AtomicBool,
}

impl EmbeddingService {
    pub fn model_status(&self, app: &AppHandle) -> Result<Status> {
        Ok(status(&model_dir(app)?, self.downloading.load(Ordering::SeqCst)))
    }

    // Spec: SRCH-4, SRCH-7
    pub fn download_model(self: Arc<Self>, app: AppHandle) -> Result<()> {
        let dir = model_dir(&app)?;
        if status(&dir, false).present || self.downloading.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        tauri::async_runtime::spawn(async move {
            let work = "search:model";
            app.state::<Work>().begin(&app, work, "Downloading the search embedding model");
            let mut result = Ok(());
            let mut completed_before = 0u64;
            for f in &FILES {
                if let Err(e) = download_one(&app, &dir, f, completed_before).await {
                    result = Err(e);
                    break;
                }
                completed_before += f.bytes;
            }
            self.downloading.store(false, Ordering::SeqCst);
            let took = app.state::<Work>().end(&app, work).map(crate::work::took).unwrap_or_default();
            match &result {
                Ok(()) => diagnostics::report(&app, Level::Info, "search", &format!("Downloaded the search embedding model {NAME} in {took}.")),
                Err(e) => diagnostics::report(&app, Level::Error, "search", &format!("The search embedding model couldn't be downloaded: {e}")),
            }
            let st = status(&dir, false);
            let _ = app.emit(
                "embedding-model",
                json!({ "received": st.received, "bytes": st.bytes, "downloading": false, "present": st.present, "error": result.err() }),
            );
        });
        Ok(())
    }

    pub fn remove_model(&self, app: &AppHandle) -> Result<()> {
        if self.downloading.load(Ordering::SeqCst) {
            return Err("the embedding model is being downloaded".into());
        }
        remove(&model_dir(app)?)
    }

    /// Reads one verified model file (`"model"` or `"tokenizer"`) from disk for the desktop Web Worker.
    pub async fn read_file(&self, app: &AppHandle, key: &str) -> Result<Vec<u8>> {
        let spec = FILES.iter().find(|f| f.key == key).ok_or_else(|| format!("unknown embedding model file: {key}"))?;
        let path = path_of(&model_dir(app)?, spec.file);
        let expected = spec.bytes;
        tauri::async_runtime::spawn_blocking(move || {
            let meta = std::fs::metadata(&path).map_err(|_| "the embedding model isn't on this computer yet".to_string())?;
            if meta.len() != expected {
                return Err("the embedding model on disk is incomplete".into());
            }
            std::fs::read(&path).map_err(|e| format!("the embedding model couldn't be read: {e}"))
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_db::Scratch;

    #[test]
    fn model_is_present_only_when_all_files_match_size() {
        let scratch = Scratch::new();
        let dir = scratch.0.join("embeddings");
        std::fs::create_dir_all(&dir).unwrap();
        let st = status(&dir, false);
        assert_eq!(st, Status { name: NAME, present: false, bytes: TOTAL_BYTES, received: 0, downloading: false });
        std::fs::write(part_of(&dir, FILES[0].file), vec![0u8; 512]).unwrap();
        assert_eq!(status(&dir, true).received, 512);
        std::fs::write(path_of(&dir, FILES[0].file), b"short").unwrap();
        assert!(!status(&dir, false).present);
        remove(&dir).unwrap();
        assert_eq!(status(&dir, false).received, 0);
    }
}
