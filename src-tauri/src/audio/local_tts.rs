//! On-device Qwen3-TTS (`Qwen3-TTS-12Hz-1.7B-VoiceDesign`) for computers
//! (AUD-5): downloads the model weights once when the author asks in Settings,
//! verifies every file's SHA-256, runs pure-Rust Candle inference via the
//! bundled `commonplace-tts` worker binary, and stops the worker after idle so
//! GPU VRAM returns to 0 MiB.

use super::speech::{encode_wav, Speech};
use crate::diagnostics::{self, Level};
use crate::work::Work;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_http::reqwest;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

type Result<T> = std::result::Result<T, String>;

/// Model identifier stored in `ai_usage.model` and reported in Settings.
pub const NAME: &str = "Qwen3-TTS-12Hz-1.7B-VoiceDesign";

/// Default natural, gently upbeat narrator description for VoiceDesign.
pub const DEFAULT_INSTRUCT: &str = "A warm, natural American male narrator in his mid-30s, speaking like an engaging, thoughtful science podcast host. Gently upbeat, clear, and conversational at a steady brisk pace, relaxed and never theatrical.";

/// Stop the worker after this much inactivity so GPU VRAM drops back to 0 MiB.
const IDLE_UNLOAD: Duration = Duration::from_secs(180);
/// Maximum time to wait for weights to load onto GPU/CPU on first request.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(180);
/// Maximum time to wait for a single passage to synthesize.
const SYNTH_TIMEOUT: Duration = Duration::from_secs(300);

// Spec: WORK-4
const NETWORK_WAITS: [u64; 7] = [2, 5, 10, 20, 30, 45, 68];
const STALLED: Duration = Duration::from_secs(60);
const TELL_EVERY: Duration = Duration::from_millis(400);

struct ModelFile {
    file: &'static str,
    url: &'static str,
    bytes: u64,
    sha256: &'static str,
}

const HF_BASE: &str = "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main";

const MODEL_FILES: [ModelFile; 11] = [
    ModelFile {
        file: "config.json",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/config.json",
        bytes: 4_421,
        sha256: "aecd2cc4c1fe9edef1cb7ca7c401685a43879ad43f3f9e883f1c6760b61731e0",
    },
    ModelFile {
        file: "generation_config.json",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/generation_config.json",
        bytes: 245,
        sha256: "f1b90b4513f3b34c62851049e2492d7b4c5940daf1276f89c82b8ef04127f3aa",
    },
    ModelFile {
        file: "preprocessor_config.json",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/preprocessor_config.json",
        bytes: 127,
        sha256: "efdde1022ea9d76928bf7a9cd53139138f5ba2e466e837f08f6105ab1af1c119",
    },
    ModelFile {
        file: "tokenizer_config.json",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/tokenizer_config.json",
        bytes: 7_344,
        sha256: "dc3c31c3bdaedd5016382bb3cbe07323026775ad51f5a4fb564505992ae4a670",
    },
    ModelFile {
        file: "vocab.json",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/vocab.json",
        bytes: 2_776_833,
        sha256: "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910",
    },
    ModelFile {
        file: "merges.txt",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/merges.txt",
        bytes: 1_671_839,
        sha256: "599bab54075088774b1733fde865d5bd747cbcc7a547c5bc12610e874e26f5e3",
    },
    ModelFile {
        file: "speech_tokenizer/config.json",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/speech_tokenizer/config.json",
        bytes: 2_336,
        sha256: "ee65bb901c876664ab8707c487157aa1a6ee57c65969b28fb5ec9dc211e68167",
    },
    ModelFile {
        file: "speech_tokenizer/configuration.json",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/speech_tokenizer/configuration.json",
        bytes: 76,
        sha256: "6bc26d64eb5024b4d1dab5a52371958b429256d6c9d59787f1f5294a54e0cebd",
    },
    ModelFile {
        file: "speech_tokenizer/preprocessor_config.json",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/speech_tokenizer/preprocessor_config.json",
        bytes: 234,
        sha256: "fcb3805e597e786d4067706e602f6688524640f8d3396790e2e09b5942fcbdfb",
    },
    ModelFile {
        file: "speech_tokenizer/model.safetensors",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/speech_tokenizer/model.safetensors",
        bytes: 682_293_092,
        sha256: "836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258",
    },
    ModelFile {
        file: "model.safetensors",
        url: "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign/resolve/main/model.safetensors",
        bytes: 3_833_402_552,
        sha256: "391e8db219f292c515297cdceeb43e4eae67cdde35fa57e79a6a8a532fca0522",
    },
];

const fn sum_model_bytes() -> u64 {
    let mut sum = 0u64;
    let mut i = 0;
    while i < MODEL_FILES.len() {
        sum += MODEL_FILES[i].bytes;
        i += 1;
    }
    sum
}

pub const MODEL_BYTES: u64 = sum_model_bytes();

#[cfg(target_os = "linux")]
struct CudaWheel {
    name: &'static str,
    url: &'static str,
    bytes: u64,
    sha256: &'static str,
    libs: &'static [&'static str],
}

#[cfg(target_os = "linux")]
const CUDA_WHEELS: [CudaWheel; 4] = [
    CudaWheel {
        name: "nvidia-cuda-runtime-cu12",
        url: "https://files.pythonhosted.org/packages/ea/27/1795d86fe88ef397885f2e580ac37628ed058a92ed2c39dc8eac3adf0619/nvidia_cuda_runtime_cu12-12.4.127-py3-none-manylinux2014_x86_64.whl",
        bytes: 883_737,
        sha256: "64403288fa2136ee8e467cdc9c9427e0434110899d07c779f25b5c068934faa5",
        libs: &["libcudart.so.12"],
    },
    CudaWheel {
        name: "nvidia-cuda-nvrtc-cu12",
        url: "https://files.pythonhosted.org/packages/2c/14/91ae57cd4db3f9ef7aa99f4019cfa8d54cb4caa7e00975df6467e9725a9f/nvidia_cuda_nvrtc_cu12-12.4.127-py3-none-manylinux2014_x86_64.whl",
        bytes: 24_640_306,
        sha256: "a178759ebb095827bd30ef56598ec182b85547f1508941a3d560eb7ea1fbf338",
        libs: &["libnvrtc.so.12", "libnvrtc-builtins.so.12.4"],
    },
    CudaWheel {
        name: "nvidia-curand-cu12",
        url: "https://files.pythonhosted.org/packages/8a/6d/44ad094874c6f1b9c654f8ed939590bdc408349f137f9b98a3a23ccec411/nvidia_curand_cu12-10.3.5.147-py3-none-manylinux2014_x86_64.whl",
        bytes: 56_305_206,
        sha256: "a88f583d4e0bb643c49743469964103aa59f7f708d862c3ddb0fc07f851e3b8b",
        libs: &["libcurand.so.10"],
    },
    CudaWheel {
        name: "nvidia-cublas-cu12",
        url: "https://files.pythonhosted.org/packages/ae/71/1c91302526c45ab494c23f61c7a84aa568b8c1f9d196efa5993957faf906/nvidia_cublas_cu12-12.4.5.8-py3-none-manylinux2014_x86_64.whl",
        bytes: 363_438_805,
        sha256: "2fc8da60df463fdefa81e323eef2e36489e1c94335b5358bcb38360adf75ac9b",
        libs: &["libcublas.so.12", "libcublasLt.so.12"],
    },
];

#[cfg(target_os = "linux")]
const CUDA_MARKER: &str = ".ready-cu124";

#[cfg(target_os = "linux")]
const fn sum_cuda_bytes() -> u64 {
    let mut sum = 0u64;
    let mut i = 0;
    while i < CUDA_WHEELS.len() {
        sum += CUDA_WHEELS[i].bytes;
        i += 1;
    }
    sum
}

#[cfg(target_os = "linux")]
const CUDA_BYTES: u64 = sum_cuda_bytes();

fn root_dir(app: &AppHandle) -> Result<PathBuf> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("qwen-tts"))
}

fn model_dir(root: &Path) -> PathBuf {
    root.join(NAME)
}

#[cfg(target_os = "linux")]
fn cuda_lib_dir(root: &Path) -> PathBuf {
    root.join("cuda-lib")
}

fn path_of(dir: &Path, file: &str) -> PathBuf {
    dir.join(file)
}

fn part_of(dir: &Path, file: &str) -> PathBuf {
    dir.join(format!("{file}.part"))
}

/// Locates a bundled worker binary (or its zipped Linux resource archive) in
/// Tauri resources, beside the running executable, or in dev `binaries/`.
fn find_bundled_binary(app: &AppHandle, base: &str) -> Option<PathBuf> {
    if let Ok(res_dir) = app.path().resource_dir() {
        #[cfg(target_os = "linux")]
        {
            let zipped = res_dir.join("tts").join(format!("{base}.zip"));
            if zipped.is_file() {
                return Some(zipped);
            }
        }
        let in_res = res_dir.join("tts").join(base);
        if in_res.is_file() {
            return Some(in_res);
        }
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let direct = dir.join(base);
    if direct.is_file() {
        return Some(direct);
    }
    #[cfg(target_os = "windows")]
    {
        let with_ext = dir.join(format!("{base}.exe"));
        if with_ext.is_file() {
            return Some(with_ext);
        }
    }
    // Also support `tauri dev`, where worker binaries live in `src-tauri/binaries/`.
    let dev_dir = dir.parent().and_then(Path::parent).map(|p| p.join("binaries"));
    if let Some(bin_dir) = dev_dir {
        let dev_direct = bin_dir.join(base);
        if dev_direct.is_file() {
            return Some(dev_direct);
        }
        if let Ok(entries) = std::fs::read_dir(bin_dir) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.starts_with(&format!("{base}-")) && entry.path().is_file() {
                    return Some(entry.path());
                }
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn extract_zipped_worker(zip_path: &Path, root: &Path, base: &str) -> Result<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let (hasher, _) = hash_so_far(zip_path)?;
    let zip_hash = hex_of(hasher);
    let bin_dir = root.join("bin");
    let dest = bin_dir.join(base);
    let stamp = bin_dir.join(format!("{base}.sha256"));
    let ready = std::fs::metadata(&dest)
        .ok()
        .is_some_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        && std::fs::read_to_string(&stamp).ok().as_deref().map(str::trim) == Some(zip_hash.as_str());
    if ready {
        return Ok(dest);
    }
    std::fs::create_dir_all(&bin_dir).map_err(|e| e.to_string())?;
    let file = std::fs::File::open(zip_path).map_err(|e| format!("couldn't open bundled worker archive: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("invalid bundled worker archive: {e}"))?;
    let mut entry = archive.by_index(0).map_err(|e| format!("empty bundled worker archive: {e}"))?;
    let tmp = bin_dir.join(format!("{base}.tmp"));
    {
        let mut out = std::fs::File::create(&tmp).map_err(|e| format!("couldn't write worker binary: {e}"))?;
        std::io::copy(&mut entry, &mut out).map_err(|e| format!("couldn't extract worker binary: {e}"))?;
    }
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
        .map_err(|e| format!("couldn't mark worker executable: {e}"))?;
    std::fs::rename(&tmp, &dest).map_err(|e| format!("couldn't place worker binary: {e}"))?;
    let _ = std::fs::write(&stamp, format!("{zip_hash}\n"));
    Ok(dest)
}

/// Ensures `src` is executable: extracts zipped Linux worker archives or stages
/// a `0o755` copy inside `root/bin` when a package installs resources as `0o644`.
fn prepare_executable(src: &Path, root: &Path, base: &str) -> Result<PathBuf> {
    #[cfg(target_os = "linux")]
    if src.extension().is_some_and(|e| e == "zip") {
        return extract_zipped_worker(src, root, base);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = std::fs::metadata(src).map_err(|e| format!("couldn't stat worker {}: {e}", src.display()))?;
        if meta.permissions().mode() & 0o111 != 0 {
            return Ok(src.to_path_buf());
        }
        let bin_dir = root.join("bin");
        std::fs::create_dir_all(&bin_dir).map_err(|e| e.to_string())?;
        let dest = bin_dir.join(base);
        let up_to_date = std::fs::metadata(&dest).ok().is_some_and(|dm| {
            if dm.len() != meta.len() || dm.permissions().mode() & 0o111 == 0 {
                return false;
            }
            match (hash_so_far(src), hash_so_far(&dest)) {
                (Ok((a, _)), Ok((b, _))) => hex_of(a) == hex_of(b),
                _ => false,
            }
        });
        if !up_to_date {
            let tmp = bin_dir.join(format!("{base}.tmp"));
            std::fs::copy(src, &tmp).map_err(|e| format!("couldn't copy worker binary: {e}"))?;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("couldn't mark worker executable: {e}"))?;
            std::fs::rename(&tmp, &dest).map_err(|e| format!("couldn't place worker binary: {e}"))?;
        }
        Ok(dest)
    }
    #[cfg(not(unix))]
    {
        let _ = (root, base);
        Ok(src.to_path_buf())
    }
}

#[cfg(target_os = "linux")]
fn has_nvidia_gpu() -> bool {
    Path::new("/dev/nvidiactl").exists()
        || Path::new("/lib/x86_64-linux-gnu/libcuda.so.1").exists()
        || Path::new("/usr/lib/x86_64-linux-gnu/libcuda.so.1").exists()
        || Path::new("/usr/lib64/libcuda.so.1").exists()
}

#[cfg(target_os = "linux")]
fn system_has_cuda12_libs() -> bool {
    const REQUIRED: [&str; 4] = ["libcublas.so.12", "libcublasLt.so.12", "libcurand.so.10", "libnvrtc.so.12"];
    let mut dirs: Vec<PathBuf> = vec![
        PathBuf::from("/lib/x86_64-linux-gnu"),
        PathBuf::from("/usr/lib/x86_64-linux-gnu"),
        PathBuf::from("/usr/lib64"),
        PathBuf::from("/lib64"),
        PathBuf::from("/usr/local/cuda/lib64"),
        PathBuf::from("/usr/local/cuda-12.4/lib64"),
    ];
    if let Ok(ld) = std::env::var("LD_LIBRARY_PATH") {
        for part in ld.split(':').filter(|s| !s.is_empty()) {
            dirs.push(PathBuf::from(part));
        }
    }
    REQUIRED.iter().all(|lib| dirs.iter().any(|d| d.join(lib).exists()))
}

#[cfg(target_os = "linux")]
fn needs_cuda_download(app: &AppHandle) -> bool {
    has_nvidia_gpu() && find_bundled_binary(app, "commonplace-tts-cuda").is_some() && !system_has_cuda12_libs()
}

#[cfg(not(target_os = "linux"))]
fn needs_cuda_download(_app: &AppHandle) -> bool {
    false
}

#[cfg(target_os = "linux")]
fn cuda_libs_ready(root: &Path) -> bool {
    let dir = cuda_lib_dir(root);
    if !dir.join(CUDA_MARKER).is_file() {
        return false;
    }
    CUDA_WHEELS
        .iter()
        .flat_map(|w| w.libs.iter())
        .all(|lib| dir.join(lib).is_file())
}

fn accelerator_label(app: &AppHandle) -> &'static str {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        "none"
    }
    #[cfg(target_os = "linux")]
    {
        if has_nvidia_gpu() && find_bundled_binary(app, "commonplace-tts-cuda").is_some() {
            "cuda"
        } else if find_bundled_binary(app, "commonplace-tts").is_some() {
            "cpu"
        } else {
            "none"
        }
    }
    #[cfg(target_os = "macos")]
    {
        if find_bundled_binary(app, "commonplace-tts").is_some() {
            if cfg!(target_arch = "aarch64") { "metal" } else { "cpu" }
        } else {
            "none"
        }
    }
    #[cfg(not(any(target_os = "android", target_os = "ios", target_os = "linux", target_os = "macos")))]
    {
        if find_bundled_binary(app, "commonplace-tts").is_some() {
            "cpu"
        } else {
            "none"
        }
    }
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub name: &'static str,
    pub present: bool,
    pub bytes: u64,
    pub received: u64,
    pub downloading: bool,
    pub supported: bool,
    pub accelerator: &'static str,
}

pub fn status_in(root: &Path, downloading: bool, include_cuda: bool, accelerator: &'static str) -> Status {
    let dir = model_dir(root);
    let mut present = true;
    let mut received = 0u64;
    for f in &MODEL_FILES {
        let ready = std::fs::metadata(path_of(&dir, f.file)).is_ok_and(|m| m.len() == f.bytes);
        if ready {
            received += f.bytes;
        } else {
            present = false;
            received += std::fs::metadata(part_of(&dir, f.file))
                .map(|m| m.len().min(f.bytes))
                .unwrap_or(0);
        }
    }
    #[cfg(target_os = "linux")]
    let total_bytes = if include_cuda {
        let cuda_dir = cuda_lib_dir(root);
        if cuda_libs_ready(root) {
            received += CUDA_BYTES;
        } else {
            present = false;
            for w in &CUDA_WHEELS {
                let done = w.libs.iter().all(|lib| cuda_dir.join(lib).is_file());
                if done {
                    received += w.bytes;
                } else {
                    let part = cuda_dir.join(format!("{}.whl.part", w.name));
                    received += std::fs::metadata(part).map(|m| m.len().min(w.bytes)).unwrap_or(0);
                }
            }
        }
        MODEL_BYTES + CUDA_BYTES
    } else {
        MODEL_BYTES
    };
    #[cfg(not(target_os = "linux"))]
    let total_bytes = {
        let _ = include_cuda;
        MODEL_BYTES
    };

    Status {
        name: NAME,
        present,
        bytes: total_bytes,
        received: received.min(total_bytes),
        downloading,
        supported: accelerator != "none",
        accelerator,
    }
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

#[allow(clippy::too_many_arguments)]
async fn fetch_one(
    app: &AppHandle,
    url: &str,
    file: &Path,
    hasher: &mut Sha256,
    have: &mut u64,
    file_total: u64,
    completed_before: u64,
    grand_total: u64,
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
        .map_err(|e| network(format!("the local speech model couldn't be requested: {}", diagnostics::chain(&e))))?;
    let code = res.status().as_u16();
    if *have > 0 && code == 200 {
        return Err(Stopped { message: "restart".into(), transient: true });
    }
    if code != 200 && code != 206 {
        let transient = super::speech::transient_status(code);
        return Err(Stopped { message: format!("the model host answered {code}"), transient });
    }
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| lasting(format!("couldn't create folder: {e}")))?;
    }
    let mut out = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
        .map_err(|e| lasting(format!("the local speech model can't be written: {e}")))?;
    let mut told = Instant::now();
    loop {
        let chunk = match tokio::time::timeout(STALLED, res.chunk()).await {
            Err(_) => return Err(network("the download stalled".into())),
            Ok(Err(e)) => return Err(network(format!("the download stopped arriving: {}", diagnostics::chain(&e)))),
            Ok(Ok(None)) => break,
            Ok(Ok(Some(c))) => c,
        };
        out.write_all(&chunk)
            .map_err(|e| lasting(format!("the local speech model can't be written: {e}")))?;
        hasher.update(&chunk);
        *have += chunk.len() as u64;
        if *have > file_total {
            return Err(lasting("more bytes arrived than expected".into()));
        }
        if told.elapsed() >= TELL_EVERY {
            told = Instant::now();
            let _ = app.emit(
                "local-tts-model",
                json!({ "received": completed_before + *have, "bytes": grand_total, "downloading": true }),
            );
        }
    }
    if *have < file_total {
        return Err(network("the download stopped early".into()));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn download_verified(
    app: &AppHandle,
    url: &str,
    part: &Path,
    dest: Option<&Path>,
    expected_bytes: u64,
    expected_sha256: &str,
    label: &str,
    completed_before: u64,
    grand_total: u64,
) -> Result<()> {
    if let Some(final_path) = dest {
        if std::fs::metadata(final_path).is_ok_and(|m| m.len() == expected_bytes) {
            return Ok(());
        }
    }
    let mut failures = 0usize;
    loop {
        let (mut hasher, mut have) = hash_so_far(part)?;
        if have > expected_bytes {
            let _ = std::fs::remove_file(part);
            continue;
        }
        let before = have;
        let stopped = if have == expected_bytes {
            Ok(())
        } else {
            fetch_one(app, url, part, &mut hasher, &mut have, expected_bytes, completed_before, grand_total).await
        };
        match stopped {
            Ok(()) => {
                if hex_of(hasher) != expected_sha256 {
                    let _ = std::fs::remove_file(part);
                    return Err(format!("what arrived for {label} failed its SHA-256 check; nothing was kept"));
                }
                if let Some(final_path) = dest {
                    if let Some(parent) = final_path.parent() {
                        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    std::fs::rename(part, final_path).map_err(|e| e.to_string())?;
                }
                let _ = app.emit(
                    "local-tts-model",
                    json!({ "received": completed_before + expected_bytes, "bytes": grand_total, "downloading": true }),
                );
                return Ok(());
            }
            Err(s) if s.message == "restart" => {
                let _ = std::fs::remove_file(part);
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
                    "audio",
                    &format!("{}; trying again in {wait} s ({label}, {have} of {expected_bytes} bytes)", s.message),
                );
                tokio::time::sleep(Duration::from_secs(*wait)).await;
            }
            Err(s) => return Err(s.message),
        }
    }
}

#[cfg(target_os = "linux")]
fn extract_cuda_wheel(wheel_path: &Path, out_dir: &Path, libs: &[&str]) -> Result<()> {
    std::fs::create_dir_all(out_dir).map_err(|e| e.to_string())?;
    let file = std::fs::File::open(wheel_path).map_err(|e| format!("couldn't open CUDA runtime archive: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("invalid CUDA runtime archive: {e}"))?;
    let mut extracted = 0usize;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let Some(fname) = Path::new(entry.name()).file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !libs.contains(&fname) {
            continue;
        }
        let dest = out_dir.join(fname);
        let tmp = out_dir.join(format!("{fname}.tmp"));
        let mut out = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
        extracted += 1;
    }
    if extracted < libs.len() {
        return Err(format!(
            "expected {} CUDA libraries in {}, extracted {}",
            libs.len(),
            wheel_path.display(),
            extracted
        ));
    }
    Ok(())
}

pub fn remove_dir(root: &Path) -> Result<()> {
    match std::fs::remove_dir_all(root) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("{} couldn't be removed: {e}", root.display())),
    }
}

/// Decodes little-endian 16-bit PCM bytes from base64 into `Vec<i16>`.
pub fn decode_pcm_base64(b64: &str) -> Result<Vec<i16>> {
    let raw = BASE64
        .decode(b64.as_bytes())
        .map_err(|e| format!("invalid PCM base64 from local TTS worker: {e}"))?;
    if raw.len() % 2 != 0 {
        return Err("odd byte count in PCM output from local TTS worker".into());
    }
    Ok(raw.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadyLine {
    ready: bool,
    device: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpeakReply {
    ok: bool,
    rate: Option<u32>,
    pcm_base64: Option<String>,
    device: Option<String>,
    error: Option<String>,
}

struct Worker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    device: String,
    last_used: Instant,
    last_stderr: Arc<std::sync::Mutex<String>>,
}

impl Worker {
    async fn stop(mut self) {
        drop(self.stdin);
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }

    fn stderr_tail(&self) -> String {
        self.last_stderr
            .lock()
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    }
}

#[derive(Default)]
pub struct LocalTtsService {
    downloading: AtomicBool,
    reaper_started: AtomicBool,
    worker: tokio::sync::Mutex<Option<Worker>>,
}

impl LocalTtsService {
    pub fn model_status(&self, app: &AppHandle) -> Result<Status> {
        let root = root_dir(app)?;
        Ok(status_in(
            &root,
            self.downloading.load(Ordering::SeqCst),
            needs_cuda_download(app),
            accelerator_label(app),
        ))
    }

    pub fn is_ready(&self, app: &AppHandle) -> bool {
        self.model_status(app).is_ok_and(|s| s.supported && s.present)
    }

    pub fn download_model(self: Arc<Self>, app: AppHandle) -> Result<()> {
        let root = root_dir(&app)?;
        let include_cuda = needs_cuda_download(&app);
        let accel = accelerator_label(&app);
        if accel == "none" {
            return Err("On-device speech synthesis isn't available in this build.".into());
        }
        if status_in(&root, false, include_cuda, accel).present || self.downloading.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        tauri::async_runtime::spawn(async move {
            let work = "audio:local-tts-model";
            app.state::<Work>().begin(&app, work, "Downloading Qwen3-TTS voice model");
            let mdir = model_dir(&root);
            #[cfg(target_os = "linux")]
            let grand_total = if include_cuda { MODEL_BYTES + CUDA_BYTES } else { MODEL_BYTES };
            #[cfg(not(target_os = "linux"))]
            let grand_total = MODEL_BYTES;

            let mut result = Ok(());
            let mut completed_before = 0u64;
            for f in &MODEL_FILES {
                let part = part_of(&mdir, f.file);
                let dest = path_of(&mdir, f.file);
                if let Err(e) = download_verified(&app, f.url, &part, Some(&dest), f.bytes, f.sha256, f.file, completed_before, grand_total).await {
                    result = Err(e);
                    break;
                }
                completed_before += f.bytes;
            }

            #[cfg(target_os = "linux")]
            if result.is_ok() && include_cuda && !cuda_libs_ready(&root) {
                let cdir = cuda_lib_dir(&root);
                for w in &CUDA_WHEELS {
                    let already = w.libs.iter().all(|lib| cdir.join(lib).is_file());
                    if already {
                        completed_before += w.bytes;
                        continue;
                    }
                    let part = cdir.join(format!("{}.whl.part", w.name));
                    if let Err(e) = download_verified(&app, w.url, &part, None, w.bytes, w.sha256, w.name, completed_before, grand_total).await {
                        result = Err(e);
                        break;
                    }
                    let part_clone = part.clone();
                    let cdir_clone = cdir.clone();
                    let libs = w.libs;
                    let extract = tauri::async_runtime::spawn_blocking(move || extract_cuda_wheel(&part_clone, &cdir_clone, libs))
                        .await
                        .map_err(|e| e.to_string())
                        .and_then(|r| r);
                    let _ = std::fs::remove_file(&part);
                    if let Err(e) = extract {
                        result = Err(e);
                        break;
                    }
                    completed_before += w.bytes;
                }
                if result.is_ok() {
                    if let Err(e) = std::fs::write(cdir.join(CUDA_MARKER), b"ok\n") {
                        result = Err(format!("couldn't mark CUDA runtime ready: {e}"));
                    }
                }
            }

            self.downloading.store(false, Ordering::SeqCst);
            let took = app.state::<Work>().end(&app, work).map(crate::work::took).unwrap_or_default();
            match &result {
                Ok(()) => diagnostics::report(&app, Level::Info, "audio", &format!("Downloaded {NAME} ({HF_BASE}) in {took}.")),
                Err(e) => diagnostics::report(&app, Level::Error, "audio", &format!("{NAME} couldn't be downloaded: {e}")),
            }
            let st = status_in(&root, false, include_cuda, accel);
            let _ = app.emit(
                "local-tts-model",
                json!({
                    "received": st.received,
                    "bytes": st.bytes,
                    "downloading": false,
                    "present": st.present,
                    "error": result.err(),
                }),
            );
        });
        Ok(())
    }

    pub async fn remove_model(&self, app: &AppHandle) -> Result<()> {
        if self.downloading.load(Ordering::SeqCst) {
            return Err("the local speech model is currently downloading".into());
        }
        if let Some(worker) = self.worker.lock().await.take() {
            worker.stop().await;
        }
        remove_dir(&root_dir(app)?)
    }

    fn ensure_reaper(self: &Arc<Self>) {
        if self.reaper_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let weak = Arc::downgrade(self);
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let Some(svc) = weak.upgrade() else {
                    break;
                };
                let expired = match svc.worker.try_lock() {
                    Ok(mut guard) if guard.as_ref().is_some_and(|w| w.last_used.elapsed() >= IDLE_UNLOAD) => guard.take(),
                    _ => None,
                };
                if let Some(worker) = expired {
                    worker.stop().await;
                }
            }
        });
    }

    async fn spawn_worker(app: &AppHandle) -> Result<Worker> {
        let root = root_dir(app)?;
        let mdir = model_dir(&root);
        let include_cuda = needs_cuda_download(app);
        let accel = accelerator_label(app);
        if !status_in(&root, false, include_cuda, accel).present {
            return Err("Download the Qwen3-TTS model in Settings → AI and models first.".into());
        }

        let (raw_bin, bin_name, use_cuda_lib_dir): (PathBuf, &'static str, bool) = {
            #[cfg(target_os = "linux")]
            {
                if let Some(cuda_bin) = find_bundled_binary(app, "commonplace-tts-cuda").filter(|_| has_nvidia_gpu()) {
                    if system_has_cuda12_libs() {
                        (cuda_bin, "commonplace-tts-cuda", false)
                    } else if cuda_libs_ready(&root) {
                        (cuda_bin, "commonplace-tts-cuda", true)
                    } else if let Some(cpu_bin) = find_bundled_binary(app, "commonplace-tts") {
                        (cpu_bin, "commonplace-tts", false)
                    } else {
                        return Err("CUDA runtime libraries aren't downloaded yet.".into());
                    }
                } else if let Some(cpu_bin) = find_bundled_binary(app, "commonplace-tts") {
                    (cpu_bin, "commonplace-tts", false)
                } else {
                    return Err("Bundled Qwen3-TTS worker binary wasn't found in this build.".into());
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                let bin = find_bundled_binary(app, "commonplace-tts")
                    .ok_or_else(|| "Bundled Qwen3-TTS worker binary wasn't found in this build.".to_string())?;
                (bin, "commonplace-tts", false)
            }
        };
        let bin = {
            let root_clone = root.clone();
            tauri::async_runtime::spawn_blocking(move || prepare_executable(&raw_bin, &root_clone, bin_name))
                .await
                .map_err(|e| e.to_string())??
        };

        let mut cmd = Command::new(&bin);
        cmd.arg("--model-dir")
            .arg(&mdir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(target_os = "linux")]
        if use_cuda_lib_dir {
            let cdir = cuda_lib_dir(&root);
            let mut val = cdir.as_os_str().to_os_string();
            if let Ok(existing) = std::env::var("LD_LIBRARY_PATH") {
                if !existing.is_empty() {
                    val.push(":");
                    val.push(existing);
                }
            }
            cmd.env("LD_LIBRARY_PATH", val);
        }
        #[cfg(not(target_os = "linux"))]
        let _ = use_cuda_lib_dir;

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("couldn't start on-device Qwen3-TTS worker ({}): {e}", bin.display()))?;
        let stdin = child.stdin.take().ok_or("worker stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("worker stdout unavailable")?;
        let stderr = child.stderr.take().ok_or("worker stderr unavailable")?;

        let last_stderr = Arc::new(std::sync::Mutex::new(String::new()));
        let stderr_sink = Arc::clone(&last_stderr);
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Ok(mut buf) = stderr_sink.lock() {
                    if buf.len() > 2000 {
                        buf.clear();
                    }
                    if !buf.is_empty() {
                        buf.push('\n');
                    }
                    buf.push_str(&line);
                }
            }
        });

        let mut reader = BufReader::new(stdout);
        let mut ready_line = String::new();
        let read_res = tokio::time::timeout(STARTUP_TIMEOUT, reader.read_line(&mut ready_line)).await;
        let bytes = match read_res {
            Err(_) => {
                let _ = child.kill().await;
                return Err("Qwen3-TTS timed out while loading model weights.".into());
            }
            Ok(Err(e)) => {
                let _ = child.kill().await;
                return Err(format!("Qwen3-TTS worker failed during startup: {e}"));
            }
            Ok(Ok(n)) => n,
        };
        if bytes == 0 {
            let _ = child.wait().await;
            let detail = last_stderr.lock().map(|s| s.trim().to_string()).unwrap_or_default();
            return Err(if detail.is_empty() {
                "Qwen3-TTS worker exited before becoming ready.".into()
            } else {
                format!("Qwen3-TTS worker failed to start: {detail}")
            });
        }
        let parsed: ReadyLine = serde_json::from_str(ready_line.trim())
            .map_err(|e| format!("unexpected startup output from Qwen3-TTS worker: {e} ({ready_line})"))?;
        if !parsed.ready {
            return Err("Qwen3-TTS worker reported not ready.".into());
        }
        diagnostics::report(
            app,
            Level::Info,
            "audio",
            &format!("Loaded on-device {NAME} on {}.", parsed.device),
        );
        Ok(Worker {
            child,
            stdin,
            stdout: reader,
            device: parsed.device,
            last_used: Instant::now(),
            last_stderr,
        })
    }

    /// Synthesizes one passage on-device, returning mono 16-bit PCM and the active device name.
    pub async fn speak(self: &Arc<Self>, app: &AppHandle, text: &str, instruct: Option<&str>) -> Result<(Speech, String)> {
        self.ensure_reaper();
        let mut guard = self.worker.lock().await;
        if guard.is_none() {
            *guard = Some(Self::spawn_worker(app).await?);
        }
        let req = json!({
            "text": text,
            "instruct": instruct.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(DEFAULT_INSTRUCT),
            "language": "english",
        });
        let mut payload = req.to_string();
        payload.push('\n');
        let write_res = {
            let worker = guard.as_mut().expect("worker initialized");
            match worker.stdin.write_all(payload.as_bytes()).await {
                Ok(()) => worker.stdin.flush().await,
                Err(e) => Err(e),
            }
        };
        if let Err(e) = write_res {
            if let Some(w) = guard.take() {
                w.stop().await;
            }
            return Err(format!("couldn't send passage to Qwen3-TTS worker: {e}"));
        }

        let mut line = String::new();
        let read = {
            let worker = guard.as_mut().expect("worker initialized");
            tokio::time::timeout(SYNTH_TIMEOUT, worker.stdout.read_line(&mut line)).await
        };
        match read {
            Err(_) => {
                if let Some(w) = guard.take() {
                    w.stop().await;
                }
                return Err("Qwen3-TTS timed out while generating speech.".into());
            }
            Ok(Err(e)) => {
                if let Some(w) = guard.take() {
                    w.stop().await;
                }
                return Err(format!("Qwen3-TTS worker read failed: {e}"));
            }
            Ok(Ok(0)) => {
                let tail = guard.as_ref().map(Worker::stderr_tail).unwrap_or_default();
                if let Some(w) = guard.take() {
                    w.stop().await;
                }
                return Err(if tail.is_empty() {
                    "Qwen3-TTS worker exited unexpectedly (possibly out of GPU memory).".into()
                } else {
                    format!("Qwen3-TTS worker exited unexpectedly: {tail}")
                });
            }
            Ok(Ok(_)) => {}
        }

        let worker_device = {
            let worker = guard.as_mut().expect("worker initialized");
            worker.last_used = Instant::now();
            worker.device.clone()
        };
        let reply: SpeakReply = serde_json::from_str(line.trim())
            .map_err(|e| format!("invalid response from Qwen3-TTS worker: {e}"))?;
        if !reply.ok {
            return Err(reply.error.unwrap_or_else(|| "Qwen3-TTS synthesis failed.".into()));
        }
        let rate = reply.rate.unwrap_or(24_000);
        let b64 = reply.pcm_base64.ok_or("Qwen3-TTS worker returned no audio data")?;
        let pcm = decode_pcm_base64(&b64)?;
        let device = reply.device.unwrap_or(worker_device);
        Ok((Speech { rate, pcm }, device))
    }

    /// Synthesizes one audition sample and returns base64 WAV + timing for Settings preview.
    pub async fn test_voice(self: &Arc<Self>, app: &AppHandle, sample: &str, instruct: Option<&str>) -> Result<serde_json::Value> {
        let started = Instant::now();
        let (speech, device) = self.speak(app, sample, instruct).await?;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let seconds = if speech.rate > 0 {
            speech.pcm.len() as f64 / f64::from(speech.rate)
        } else {
            0.0
        };
        let wav = encode_wav(&speech);
        Ok(json!({
            "wavBase64": crate::library::encode(&wav),
            "seconds": seconds,
            "elapsedMs": elapsed_ms,
            "voice": device,
            "model": NAME,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_db::Scratch;

    #[test]
    fn model_status_tracks_missing_partial_and_removed_files() {
        let scratch = Scratch::new();
        let root = scratch.0.join("qwen-tts");
        let mdir = model_dir(&root);
        std::fs::create_dir_all(&mdir).unwrap();

        let st = status_in(&root, false, false, "cpu");
        assert!(!st.present);
        assert!(st.supported);
        assert_eq!(st.bytes, MODEL_BYTES);
        assert_eq!(st.received, 0);

        std::fs::write(part_of(&mdir, MODEL_FILES[0].file), vec![0u8; 256]).unwrap();
        assert_eq!(status_in(&root, true, false, "cpu").received, 256);

        std::fs::write(path_of(&mdir, MODEL_FILES[0].file), b"short").unwrap();
        assert!(!status_in(&root, false, false, "cpu").present);

        remove_dir(&root).unwrap();
        assert_eq!(status_in(&root, false, false, "cpu").received, 0);
    }

    #[test]
    fn pcm_base64_round_trips_samples() {
        let samples: [i16; 4] = [0, 1234, -5678, 32767];
        let mut raw = Vec::new();
        for s in samples {
            raw.extend_from_slice(&s.to_le_bytes());
        }
        let decoded = decode_pcm_base64(&BASE64.encode(&raw)).unwrap();
        assert_eq!(decoded, samples);
    }
}
