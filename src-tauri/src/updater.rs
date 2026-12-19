//! Self-updater (APP-14, APP-15, APP-16): checks GitHub's `latest` release for
//! this platform's manifest (`update-linux.json`, `update-macos.json`, or
//! `update-android.json`), downloads the matching package while reporting
//! progress, verifies its SHA-256 checksum, and installs it in place.

use crate::diagnostics::{self, Level};
use crate::work::Work;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_http::reqwest;

// Spec: APP-14
/// `app.repo` in the spec.
pub const REPO: &str = "madsbuch/commonplace";
const RELEASE_TAG: &str = "latest";
const MAX_ASSET_BYTES: u64 = 512 * 1024 * 1024;
const STALLED: Duration = Duration::from_secs(60);
const TELL_EVERY: Duration = Duration::from_millis(250);
const WORK_ID: &str = "app-update";

pub const BUILD_COMMIT: Option<&str> = option_env!("VITE_BUILD_COMMIT");
pub const BUILD_TIME: Option<&str> = option_env!("VITE_BUILD_TIME");

#[derive(Default)]
pub struct UpdateService {
    busy: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InstallKind {
    AppImage,
    Rpm,
    Deb,
    MacApp,
    AndroidApk,
    Unsupported,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current_commit: Option<String>,
    pub current_built_at: Option<String>,
    pub platform: String,
    pub install_kind: InstallKind,
    pub can_install: bool,
    pub release_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManifestAsset {
    pub filename: String,
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateManifest {
    pub platform: String,
    pub commit: String,
    pub built_at: String,
    pub assets: BTreeMap<String, ManifestAsset>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub info: UpdateInfo,
    pub update_available: bool,
    pub latest_commit: String,
    pub latest_built_at: String,
    pub asset: Option<ManifestAsset>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    phase: String,
    received: u64,
    total: u64,
    message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallOutcome {
    pub status: String,
    pub message: String,
}

fn non_empty(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim).filter(|s| !s.is_empty()).map(ToString::to_string)
}

pub fn current_platform() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        "linux"
    }
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(target_os = "android")]
    {
        "android"
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "android")))]
    {
        "other"
    }
}

pub fn release_page_url() -> String {
    format!("https://github.com/{REPO}/releases/tag/{RELEASE_TAG}")
}

pub fn manifest_url_for(platform: &str) -> Option<String> {
    match platform {
        "linux" | "macos" | "android" => {
            Some(format!("https://github.com/{REPO}/releases/download/{RELEASE_TAG}/update-{platform}.json"))
        }
        _ => None,
    }
}

pub fn asset_key_for(kind: InstallKind) -> Option<&'static str> {
    match kind {
        InstallKind::AppImage => Some("appimage"),
        InstallKind::Rpm => Some("rpm"),
        InstallKind::Deb => Some("deb"),
        InstallKind::MacApp => Some("appTarGz"),
        InstallKind::AndroidApk => Some("apk"),
        InstallKind::Unsupported => None,
    }
}

pub fn is_valid_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn is_safe_filename(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

pub fn is_allowed_download_url(url: &str) -> bool {
    let prefix = format!("https://github.com/{REPO}/releases/download/");
    url.starts_with(&prefix)
}

pub fn is_newer_commit(current: Option<&str>, latest: &str) -> bool {
    let Some(cur) = current.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    !cur.eq_ignore_ascii_case(latest.trim())
}

pub fn validate_manifest(manifest: &UpdateManifest, expected_platform: &str) -> Result<(), String> {
    if manifest.platform != expected_platform {
        return Err(format!("update manifest is for {}, not {expected_platform}", manifest.platform));
    }
    if !is_valid_hex(&manifest.commit, 40) {
        return Err("update manifest has an invalid commit hash".into());
    }
    for (key, asset) in &manifest.assets {
        if !is_safe_filename(&asset.filename) {
            return Err(format!("update manifest asset {key} has an unsafe filename"));
        }
        if !is_allowed_download_url(&asset.url) {
            return Err(format!("update manifest asset {key} points to an unexpected host"));
        }
        if !is_valid_hex(&asset.sha256, 64) {
            return Err(format!("update manifest asset {key} has an invalid SHA-256 digest"));
        }
        if asset.size == 0 || asset.size > MAX_ASSET_BYTES {
            return Err(format!("update manifest asset {key} has an unexpected size"));
        }
    }
    Ok(())
}

/// Finds the enclosing `.app` bundle directory for a macOS executable path.
pub fn mac_bundle_from_exe(exe: &Path) -> Option<PathBuf> {
    exe.ancestors()
        .find(|p| p.extension() == Some(OsStr::new("app")))
        .map(Path::to_path_buf)
}

#[cfg(target_os = "linux")]
fn detect_install_kind() -> InstallKind {
    if std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty()) {
        return InstallKind::AppImage;
    }
    let Ok(exe) = std::env::current_exe() else {
        return InstallKind::Unsupported;
    };
    if std::process::Command::new("rpm")
        .arg("-qf")
        .arg(&exe)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
    {
        return InstallKind::Rpm;
    }
    if std::process::Command::new("dpkg")
        .arg("-S")
        .arg(&exe)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
    {
        return InstallKind::Deb;
    }
    InstallKind::Unsupported
}

#[cfg(target_os = "macos")]
fn detect_install_kind() -> InstallKind {
    match std::env::current_exe().ok().and_then(|e| mac_bundle_from_exe(&e)) {
        Some(_) => InstallKind::MacApp,
        None => InstallKind::Unsupported,
    }
}

#[cfg(target_os = "android")]
fn detect_install_kind() -> InstallKind {
    InstallKind::AndroidApk
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "android")))]
fn detect_install_kind() -> InstallKind {
    InstallKind::Unsupported
}

// Spec: APP-14
pub fn info() -> UpdateInfo {
    let current_commit = non_empty(BUILD_COMMIT);
    let current_built_at = non_empty(BUILD_TIME);
    let install_kind = detect_install_kind();
    let is_release = current_commit.is_some() && !cfg!(debug_assertions);
    UpdateInfo {
        current_commit,
        current_built_at,
        platform: current_platform().into(),
        install_kind,
        can_install: is_release && install_kind != InstallKind::Unsupported,
        release_url: release_page_url(),
    }
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("Commonplace-Updater")
        .connect_timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("couldn't prepare network client: {e}"))
}

async fn fetch_manifest(platform: &str) -> Result<UpdateManifest, String> {
    let url = manifest_url_for(platform).ok_or_else(|| format!("updates aren't published for {platform}"))?;
    let client = http_client()?;
    let res = tokio::time::timeout(Duration::from_secs(30), client.get(&url).send())
        .await
        .map_err(|_| "checking for updates timed out".to_string())?
        .map_err(|e| format!("couldn't reach GitHub releases: {}", diagnostics::chain(&e)))?;
    let status = res.status();
    if status.as_u16() == 404 {
        return Err("no update manifest is published for this platform yet".into());
    }
    if !status.is_success() {
        return Err(format!("GitHub releases answered {status}"));
    }
    let body = tokio::time::timeout(Duration::from_secs(30), res.text())
        .await
        .map_err(|_| "reading the update manifest timed out".to_string())?
        .map_err(|e| format!("couldn't read update manifest: {}", diagnostics::chain(&e)))?;
    let manifest: UpdateManifest = serde_json::from_str(&body).map_err(|e| format!("update manifest couldn't be parsed: {e}"))?;
    validate_manifest(&manifest, platform)?;
    Ok(manifest)
}

// Spec: APP-14
pub async fn check() -> Result<CheckResult, String> {
    let current = info();
    let manifest = fetch_manifest(&current.platform).await?;
    let asset = asset_key_for(current.install_kind).and_then(|k| manifest.assets.get(k).cloned());
    let update_available = is_newer_commit(current.current_commit.as_deref(), &manifest.commit);
    Ok(CheckResult {
        info: current,
        update_available,
        latest_commit: manifest.commit,
        latest_built_at: manifest.built_at,
        asset,
    })
}

fn emit_progress(app: &AppHandle, phase: &str, received: u64, total: u64, message: Option<String>) {
    let _ = app.emit(
        "app-update",
        UpdateProgress {
            phase: phase.into(),
            received,
            total,
            message,
        },
    );
}

// Spec: APP-15
async fn download_verified(app: &AppHandle, dir: &Path, asset: &ManifestAsset) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("couldn't prepare update folder: {e}"))?;
    let final_path = dir.join(&asset.filename);
    let part_path = dir.join(format!("{}.part", asset.filename));
    let _ = std::fs::remove_file(&part_path);

    emit_progress(app, "downloading", 0, asset.size, None);
    let client = http_client()?;
    let mut res = tokio::time::timeout(Duration::from_secs(30), client.get(&asset.url).send())
        .await
        .map_err(|_| "the update download timed out".to_string())?
        .map_err(|e| format!("couldn't download the update: {}", diagnostics::chain(&e)))?;
    if !res.status().is_success() {
        return Err(format!("the update download answered {}", res.status()));
    }

    let total = res.content_length().unwrap_or(asset.size);
    if total > MAX_ASSET_BYTES {
        return Err("the update file is larger than allowed".into());
    }

    let mut out = std::fs::File::create(&part_path).map_err(|e| format!("couldn't write the update file: {e}"))?;
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    let mut last_told = Instant::now();

    loop {
        let chunk = match tokio::time::timeout(STALLED, res.chunk()).await {
            Err(_) => {
                let _ = std::fs::remove_file(&part_path);
                return Err("the update download stalled".into());
            }
            Ok(Err(e)) => {
                let _ = std::fs::remove_file(&part_path);
                return Err(format!("the update download broke off: {}", diagnostics::chain(&e)));
            }
            Ok(Ok(None)) => break,
            Ok(Ok(Some(c))) => c,
        };
        received = received.saturating_add(chunk.len() as u64);
        if received > MAX_ASSET_BYTES {
            let _ = std::fs::remove_file(&part_path);
            return Err("the update file exceeded the size limit".into());
        }
        out.write_all(&chunk).map_err(|e| format!("couldn't write the update file: {e}"))?;
        hasher.update(&chunk);
        if last_told.elapsed() >= TELL_EVERY {
            emit_progress(app, "downloading", received, total, None);
            last_told = Instant::now();
        }
    }
    out.flush().map_err(|e| format!("couldn't flush the update file: {e}"))?;
    drop(out);

    emit_progress(app, "verifying", received, total, None);
    let digest = hex::encode(hasher.finalize());
    if !digest.eq_ignore_ascii_case(&asset.sha256) {
        let _ = std::fs::remove_file(&part_path);
        return Err("The downloaded update didn't match its SHA-256 checksum.".into());
    }

    let _ = std::fs::remove_file(&final_path);
    std::fs::rename(&part_path, &final_path).map_err(|e| format!("couldn't stage the update file: {e}"))?;
    Ok(final_path)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn exit_soon(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(200)).await;
        app.exit(0);
    });
}

// Spec: APP-16
#[cfg(target_os = "linux")]
async fn apply_platform(app: &AppHandle, kind: InstallKind, file: &Path) -> Result<InstallOutcome, String> {
    use std::os::unix::fs::PermissionsExt;

    match kind {
        InstallKind::AppImage => {
            let target = std::env::var_os("APPIMAGE")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .ok_or_else(|| "APPIMAGE path isn't set".to_string())?;
            let parent = target.parent().ok_or_else(|| "AppImage has no parent folder".to_string())?;
            let name = target
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| "AppImage has an unexpected name".to_string())?;
            let staged = parent.join(format!(".{name}.new"));
            let file_buf = file.to_path_buf();
            let target_buf = target.clone();
            let staged_buf = staged.clone();

            tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
                std::fs::copy(&file_buf, &staged_buf)
                    .map_err(|e| format!("couldn't write the new AppImage beside the current one: {e}"))?;
                let mut perms = std::fs::metadata(&staged_buf).map_err(|e| e.to_string())?.permissions();
                perms.set_mode(0o755);
                std::fs::set_permissions(&staged_buf, perms).map_err(|e| e.to_string())?;
                std::fs::rename(&staged_buf, &target_buf).map_err(|e| {
                    let _ = std::fs::remove_file(&staged_buf);
                    format!("couldn't replace the AppImage: {e}")
                })?;
                let _ = std::fs::remove_file(&file_buf);
                Ok(())
            })
            .await
            .map_err(|e| e.to_string())??;

            emit_progress(app, "restarting", 0, 0, None);
            std::process::Command::new(&target)
                .env_remove("APPIMAGE")
                .env_remove("APPDIR")
                .env_remove("ARGV0")
                .spawn()
                .map_err(|e| format!("updated the AppImage, but couldn't relaunch it: {e}"))?;
            exit_soon(app);
            Ok(InstallOutcome {
                status: "restarting".into(),
                message: "Update installed. Restarting Commonplace…".into(),
            })
        }
        InstallKind::Rpm | InstallKind::Deb => {
            // Capture the executable path BEFORE replacing the package: afterwards
            // /proc/self/exe carries a " (deleted)" suffix on Linux.
            let exe = std::env::current_exe().map_err(|e| format!("couldn't locate the running binary: {e}"))?;
            let mut cmd = tokio::process::Command::new("pkexec");
            if kind == InstallKind::Rpm {
                // CI RPMs aren't GPG-signed (already SHA-256 verified against the manifest);
                // RPM 6+ enforces `%_pkgverify_level all` by default and rejects them without `--nosignature`.
                cmd.args(["rpm", "-U", "--replacepkgs", "--nosignature"]).arg(file);
            } else {
                cmd.args(["dpkg", "-i"]).arg(file);
            }
            let output = cmd.output().await.map_err(|e| {
                format!(
                    "couldn't run pkexec to install {}: {e}. You can install it manually from {}",
                    file.file_name().and_then(|n| n.to_str()).unwrap_or("the package"),
                    file.display()
                )
            })?;
            if !output.status.success() {
                if matches!(output.status.code(), Some(126 | 127)) {
                    return Err("Update cancelled.".into());
                }
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let detail = if stderr.is_empty() {
                    format!("package installer exited with {}", output.status)
                } else {
                    stderr
                };
                return Err(format!("Package installation failed: {detail}"));
            }
            let _ = std::fs::remove_file(file);
            emit_progress(app, "restarting", 0, 0, None);
            std::process::Command::new(&exe)
                .spawn()
                .map_err(|e| format!("update installed, but couldn't relaunch Commonplace: {e}"))?;
            exit_soon(app);
            Ok(InstallOutcome {
                status: "restarting".into(),
                message: "Update installed. Restarting Commonplace…".into(),
            })
        }
        _ => Err("This Linux installation can't update in place; download the latest build from GitHub.".into()),
    }
}

// Spec: APP-16
#[cfg(target_os = "macos")]
async fn apply_platform(app: &AppHandle, kind: InstallKind, file: &Path) -> Result<InstallOutcome, String> {
    if kind != InstallKind::MacApp {
        return Err("This macOS build isn't running from an .app bundle; download the latest DMG from GitHub.".into());
    }
    let exe = std::env::current_exe().map_err(|e| format!("couldn't locate the running app: {e}"))?;
    let bundle = mac_bundle_from_exe(&exe).ok_or_else(|| "couldn't find the enclosing .app bundle".to_string())?;
    let parent = bundle.parent().ok_or_else(|| "the .app bundle has no parent folder".to_string())?.to_path_buf();
    let bundle_name = bundle
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "unexpected .app bundle name".to_string())?
        .to_string();
    let file_buf = file.to_path_buf();
    let bundle_buf = bundle.clone();

    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let staging = parent.join(".commonplace-update-staging");
        let backup = parent.join(format!(".{bundle_name}.old"));
        let _ = std::fs::remove_dir_all(&staging);
        let _ = std::fs::remove_dir_all(&backup);
        std::fs::create_dir_all(&staging)
            .map_err(|e| format!("couldn't write into {} (move Commonplace to a writable folder): {e}", parent.display()))?;

        let tar_out = std::process::Command::new("/usr/bin/tar")
            .arg("-xzf")
            .arg(&file_buf)
            .arg("-C")
            .arg(&staging)
            .output()
            .map_err(|e| format!("couldn't extract the update archive: {e}"))?;
        if !tar_out.status.success() {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(format!("couldn't extract the update archive: {}", String::from_utf8_lossy(&tar_out.stderr).trim()));
        }

        let extracted = std::fs::read_dir(&staging)
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .find(|p| p.extension() == Some(OsStr::new("app")))
            .ok_or_else(|| {
                let _ = std::fs::remove_dir_all(&staging);
                "the update archive didn't contain an .app bundle".to_string()
            })?;

        let _ = std::process::Command::new("/usr/bin/xattr")
            .args(["-dr", "com.apple.quarantine"])
            .arg(&extracted)
            .status();

        std::fs::rename(&bundle_buf, &backup).map_err(|e| {
            let _ = std::fs::remove_dir_all(&staging);
            format!("couldn't move the current app aside: {e}")
        })?;
        if let Err(e) = std::fs::rename(&extracted, &bundle_buf) {
            let _ = std::fs::rename(&backup, &bundle_buf);
            let _ = std::fs::remove_dir_all(&staging);
            return Err(format!("couldn't move the updated app into place: {e}"));
        }
        let _ = std::fs::remove_dir_all(&backup);
        let _ = std::fs::remove_dir_all(&staging);
        let _ = std::fs::remove_file(&file_buf);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;

    emit_progress(app, "restarting", 0, 0, None);
    std::process::Command::new("/usr/bin/open")
        .arg("-n")
        .arg(&bundle)
        .spawn()
        .map_err(|e| format!("update installed, but couldn't relaunch Commonplace: {e}"))?;
    exit_soon(app);
    Ok(InstallOutcome {
        status: "restarting".into(),
        message: "Update installed. Restarting Commonplace…".into(),
    })
}

// Spec: APP-16
#[cfg(target_os = "android")]
async fn apply_platform(app: &AppHandle, _kind: InstallKind, file: &Path) -> Result<InstallOutcome, String> {
    use tauri_plugin_apk_installer::ApkInstallerExt;

    let path = file.to_string_lossy().to_string();
    let app_clone = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || app_clone.apk_installer().install(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    if res.status == "needs_permission" {
        Ok(InstallOutcome {
            status: res.status,
            message: "Allow Commonplace to install updates in Android Settings, then tap Update again.".into(),
        })
    } else {
        Ok(InstallOutcome {
            status: res.status,
            message: "Android installer opened. Confirm the update to finish.".into(),
        })
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "android")))]
async fn apply_platform(_app: &AppHandle, _kind: InstallKind, _file: &Path) -> Result<InstallOutcome, String> {
    Err("In-place updates aren't supported on this platform.".into())
}

// Spec: APP-15, APP-16, WORK-1
pub async fn install(app: &AppHandle, service: &UpdateService) -> Result<InstallOutcome, String> {
    let Ok(_guard) = service.busy.try_lock() else {
        return Err("An update is already under way.".into());
    };

    let work = app.state::<Work>();
    work.begin(app, WORK_ID, "Updating Commonplace");
    let result: Result<InstallOutcome, String> = async {
        let checked = check().await?;
        if !checked.info.can_install {
            return Err("This build can't update itself in place; download the latest build from GitHub.".into());
        }
        let asset = checked
            .asset
            .ok_or_else(|| "The latest release doesn't include a package for this device.".to_string())?;

        let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("updates");
        let verified_file = download_verified(app, &cache_dir, &asset).await?;
        emit_progress(app, "installing", asset.size, asset.size, None);
        let outcome = apply_platform(app, checked.info.install_kind, &verified_file).await?;
        diagnostics::report(
            app,
            Level::Info,
            "updater",
            &format!("Applied update {} ({})", &checked.latest_commit[..7], outcome.status),
        );
        emit_progress(app, "done", asset.size, asset.size, Some(outcome.message.clone()));
        Ok(outcome)
    }
    .await;

    work.end(app, WORK_ID);
    if let Err(ref e) = result {
        diagnostics::report(app, Level::Error, "updater", &format!("Update failed: {e}"));
        emit_progress(app, "error", 0, 0, Some(e.clone()));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_manifest() -> UpdateManifest {
        let mut assets = BTreeMap::new();
        assets.insert(
            "rpm".into(),
            ManifestAsset {
                filename: "Commonplace-0.1.0-1.x86_64.rpm".into(),
                url: format!("https://github.com/{REPO}/releases/download/latest/Commonplace-0.1.0-1.x86_64.rpm"),
                size: 12_345_678,
                sha256: "a".repeat(64),
            },
        );
        UpdateManifest {
            platform: "linux".into(),
            commit: "b".repeat(40),
            built_at: "2026-12-17T17:00:00Z".into(),
            assets,
        }
    }

    // Spec: APP-14, APP-15
    #[test]
    fn validates_manifest_and_rejects_untrusted_urls_or_bad_filenames() {
        let m = sample_manifest();
        assert!(validate_manifest(&m, "linux").is_ok());
        assert!(validate_manifest(&m, "macos").is_err());

        let mut bad_url = sample_manifest();
        bad_url.assets.get_mut("rpm").unwrap().url = "https://evil.example.com/a.rpm".into();
        assert!(validate_manifest(&bad_url, "linux").is_err());

        let mut bad_name = sample_manifest();
        bad_name.assets.get_mut("rpm").unwrap().filename = "../escape.rpm".into();
        assert!(validate_manifest(&bad_name, "linux").is_err());

        let mut bad_hash = sample_manifest();
        bad_hash.assets.get_mut("rpm").unwrap().sha256 = "not-a-sha".into();
        assert!(validate_manifest(&bad_hash, "linux").is_err());
    }

    // Spec: APP-14
    #[test]
    fn compares_commits_case_insensitively_and_skips_local_builds() {
        let a = "0123456789abcdef0123456789abcdef01234567";
        let b = "fedcba9876543210fedcba9876543210fedcba98";
        assert!(!is_newer_commit(None, a));
        assert!(!is_newer_commit(Some(""), a));
        assert!(!is_newer_commit(Some(a), a));
        assert!(!is_newer_commit(Some(&a.to_uppercase()), a));
        assert!(is_newer_commit(Some(a), b));
    }

    // Spec: APP-16
    #[test]
    fn finds_macos_app_bundle_from_executable_path() {
        let exe = Path::new("/Applications/Commonplace.app/Contents/MacOS/my-book");
        assert_eq!(mac_bundle_from_exe(exe), Some(PathBuf::from("/Applications/Commonplace.app")));
        assert_eq!(mac_bundle_from_exe(Path::new("/usr/bin/my-book")), None);
    }
}
