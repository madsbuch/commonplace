//! The speech model (VOICE-4): one file, `voice.model` in whisper.cpp's
//! format, which each device downloads once, when the author asks, into the
//! app's data folder. Nothing goes out but the request for the file; what
//! arrives is checked against the file's known SHA-256 before it's used. A
//! download that stops is carried on from where it stopped.

use crate::diagnostics::{self, Level};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_http::reqwest;

type Result<T> = std::result::Result<T, String>;

// Spec: VOICE-4
/// `voice.model` in the spec, as the transcripts' provenance names it.
pub const NAME: &str = "whisper-large-v3-turbo-q5_0";
const FILE: &str = "ggml-large-v3-turbo-q5_0.bin";
const URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin";
pub const BYTES: u64 = 574_041_195;
const SHA256: &str = "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2";

// Spec: WORK-4
/// Seconds waited before each further try when the network fails: `work.network-patience` in all.
const NETWORK_WAITS: [u64; 7] = [2, 5, 10, 20, 30, 45, 68];
/// Nothing arriving for this long is the network failing.
const STALLED: Duration = Duration::from_secs(60);
/// How often the screens hear how far the download is.
const TELL_EVERY: Duration = Duration::from_millis(400);

/// Where the model is kept: `<app data>/whisper/`.
pub fn path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

fn part(dir: &Path) -> PathBuf {
    dir.join(format!("{FILE}.part"))
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub name: &'static str,
    /// Whether the model is here, whole.
    pub present: bool,
    /// The model's size.
    pub bytes: u64,
    /// How much of it has arrived, of a download begun or stopped.
    pub received: u64,
    pub downloading: bool,
}

pub fn status(dir: &Path, downloading: bool) -> Status {
    let present = std::fs::metadata(path(dir)).is_ok_and(|m| m.len() == BYTES);
    let received = if present { BYTES } else { std::fs::metadata(part(dir)).map(|m| m.len()).unwrap_or(0) };
    Status { name: NAME, present, bytes: BYTES, received, downloading }
}

fn hex_of(hasher: Sha256) -> String {
    hex::encode(hasher.finalize())
}

/// The hash of what a stopped download left, to carry on from.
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

/// Why a try stopped, and whether another could help.
struct Stopped {
    message: String,
    transient: bool,
}

/// One try: asks for the file from `have` bytes on and appends what arrives. True when all of it is here.
async fn fetch(app: &AppHandle, url: &str, file: &Path, hasher: &mut Sha256, have: &mut u64, total: u64) -> std::result::Result<(), Stopped> {
    let lasting = |message: String| Stopped { message, transient: false };
    let network = |message: String| Stopped { message, transient: true };
    let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(30)).build().map_err(|e| lasting(e.to_string()))?;
    let mut req = client.get(url);
    if *have > 0 {
        req = req.header("Range", format!("bytes={have}-"));
    }
    let mut res = req.send().await.map_err(|e| network(format!("the speech model couldn't be asked for: {}", diagnostics::chain(&e))))?;
    let code = res.status().as_u16();
    if *have > 0 && code == 200 {
        // The whole file again, not the rest of it: start over.
        return Err(Stopped { message: "restart".into(), transient: true });
    }
    if code != 200 && code != 206 {
        let transient = crate::audio::speech::transient_status(code);
        return Err(Stopped { message: format!("the speech model's host answered {code}"), transient });
    }
    let mut out = std::fs::OpenOptions::new().create(true).append(true).open(file).map_err(|e| lasting(format!("the speech model can't be written: {e}")))?;
    let mut told = std::time::Instant::now();
    loop {
        let chunk = match tokio::time::timeout(STALLED, res.chunk()).await {
            Err(_) => return Err(network("the speech model stopped arriving".into())),
            Ok(Err(e)) => return Err(network(format!("the speech model stopped arriving: {}", diagnostics::chain(&e)))),
            Ok(Ok(None)) => break,
            Ok(Ok(Some(c))) => c,
        };
        out.write_all(&chunk).map_err(|e| lasting(format!("the speech model can't be written: {e}")))?;
        hasher.update(&chunk);
        *have += chunk.len() as u64;
        if *have > total {
            return Err(lasting("more arrived than the speech model is".into()));
        }
        if told.elapsed() >= TELL_EVERY {
            told = std::time::Instant::now();
            let _ = app.emit("voice-model", json!({ "received": *have, "bytes": total, "downloading": true }));
        }
    }
    if *have < total {
        return Err(network("the speech model stopped arriving".into()));
    }
    Ok(())
}

// Spec: VOICE-4
/// Downloads the model into `dir`, carrying on what an earlier try left.
pub async fn download(app: &AppHandle, dir: &Path) -> Result<()> {
    download_from(app, dir, URL, BYTES, SHA256).await
}

async fn download_from(app: &AppHandle, dir: &Path, url: &str, total: u64, sha256: &str) -> Result<()> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = part(dir);
    let mut failures = 0usize;
    loop {
        let (mut hasher, mut have) = hash_so_far(&file)?;
        if have > total {
            let _ = std::fs::remove_file(&file);
            continue;
        }
        let before = have;
        let stopped = if have == total { Ok(()) } else { fetch(app, url, &file, &mut hasher, &mut have, total).await };
        match stopped {
            Ok(()) => {
                if hex_of(hasher) != sha256 {
                    let _ = std::fs::remove_file(&file);
                    return Err("what arrived isn't the speech model (its checksum differs); nothing was kept".into());
                }
                std::fs::rename(&file, path(dir)).map_err(|e| e.to_string())?;
                return Ok(());
            }
            Err(s) if s.message == "restart" => {
                let _ = std::fs::remove_file(&file);
            }
            Err(s) if s.transient => {
                // A try that got further starts the patience over.
                if have > before {
                    failures = 0;
                }
                let Some(wait) = NETWORK_WAITS.get(failures) else { return Err(s.message) };
                failures += 1;
                // Spec: DIAG-1
                diagnostics::report(app, Level::Warning, "voice", &format!("{}; trying again in {wait} s (at {have} of {total} bytes)", s.message));
                tokio::time::sleep(Duration::from_secs(*wait)).await;
            }
            Err(s) => return Err(s.message),
        }
    }
}

/// Removes the model and whatever a download left.
pub fn remove(dir: &Path) -> Result<()> {
    for f in [path(dir), part(dir)] {
        match std::fs::remove_file(&f) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("{} couldn't be removed: {e}", f.display())),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_db::Scratch;

    // Spec: VOICE-8
    #[test]
    fn the_model_is_here_only_when_its_whole() {
        let scratch = Scratch::new();
        let dir = scratch.0.join("whisper");
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(status(&dir, false), Status { name: NAME, present: false, bytes: BYTES, received: 0, downloading: false });
        std::fs::write(part(&dir), vec![0u8; 1000]).unwrap();
        assert_eq!(status(&dir, true).received, 1000);
        // A file of another size isn't the model.
        std::fs::write(path(&dir), b"cut short").unwrap();
        assert!(!status(&dir, false).present);
        remove(&dir).unwrap();
        assert_eq!(status(&dir, false).received, 0);
        remove(&dir).unwrap();
    }

    #[test]
    fn what_a_stopped_download_left_is_hashed_to_carry_on() {
        let scratch = Scratch::new();
        let file = scratch.0.join("x.part");
        assert_eq!(hash_so_far(&file).unwrap().1, 0);
        std::fs::write(&file, b"abc").unwrap();
        let (hasher, n) = hash_so_far(&file).unwrap();
        assert_eq!(n, 3);
        assert_eq!(hex_of(hasher), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}
