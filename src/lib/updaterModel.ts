// ---------------------------------------------------------------------------
// Pure model for the self-updater (APP-14, APP-15, APP-16): formatting build
// identities, package sizes, settings lines, and sidebar indicator text.
// ---------------------------------------------------------------------------

// Spec: APP-14
/** `app.repo` in the spec. */
export const APP_REPO = "madsbuch/commonplace";

export type InstallKind = "app_image" | "rpm" | "deb" | "mac_app" | "android_apk" | "unsupported";

export interface UpdateInfo {
  currentCommit: string | null;
  currentBuiltAt: string | null;
  platform: string;
  installKind: InstallKind;
  canInstall: boolean;
  releaseUrl: string;
}

export interface ManifestAsset {
  filename: string;
  url: string;
  size: number;
  sha256: string;
}

export interface UpdateCheckResult {
  info: UpdateInfo;
  updateAvailable: boolean;
  latestCommit: string;
  latestBuiltAt: string;
  asset: ManifestAsset | null;
}

export type UpdatePhase = "idle" | "checking" | "downloading" | "verifying" | "installing" | "restarting" | "done" | "error";

export interface UpdateProgress {
  phase: Exclude<UpdatePhase, "idle" | "checking">;
  received: number;
  total: number;
  message: string | null;
}

export interface InstallOutcome {
  status: string;
  message: string;
}

export interface UpdaterSnapshot {
  info: UpdateInfo | null;
  checked: UpdateCheckResult | null;
  phase: UpdatePhase;
  received: number;
  total: number;
  outcome: string | null;
  problem: string | null;
}

export const INITIAL_UPDATER_SNAPSHOT: UpdaterSnapshot = {
  info: null,
  checked: null,
  phase: "idle",
  received: 0,
  total: 0,
  outcome: null,
  problem: null,
};

/** First 7 characters of a commit hash, or empty when absent. */
export function shortCommit(commit: string | null): string {
  if (!commit) return "";
  return commit.trim().slice(0, 7);
}

/** Formats an ISO UTC timestamp as `"2026-12-17 17:00 UTC"`, or null if blank. */
export function formatBuildTime(iso: string | null): string | null {
  if (!iso || !iso.trim()) return null;
  return iso.trim().replace("T", " ").replace(/:\d\d(?:\.\d+)?Z$/, " UTC");
}

/** Human-readable name for the running installation format. */
export function installKindLabel(kind: InstallKind): string {
  switch (kind) {
    case "app_image":
      return "AppImage";
    case "rpm":
      return "RPM package";
    case "deb":
      return "Debian package";
    case "mac_app":
      return "macOS app";
    case "android_apk":
      return "Android APK";
    case "unsupported":
      return "manual build";
  }
}

/** Byte size formatted as MB (or KB for smaller files). */
export function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

/** Whether an update download/install is currently in flight. */
export function isUpdateBusy(phase: UpdatePhase): boolean {
  return phase === "downloading" || phase === "verifying" || phase === "installing" || phase === "restarting";
}

// Spec: APP-8, APP-14
/** One-line summary for the Settings → Updates row. */
export function settingsUpdateLine(state: UpdaterSnapshot): string | null {
  if (state.phase === "downloading") return "Downloading update…";
  if (state.phase === "verifying") return "Verifying update…";
  if (state.phase === "installing") return "Installing update…";
  if (state.phase === "restarting") return "Restarting…";
  if (state.checked?.updateAvailable) {
    return `Update available (${shortCommit(state.checked.latestCommit)})`;
  }
  const info = state.checked?.info ?? state.info;
  if (!info) return null;
  if (!info.currentCommit) return "Local build";
  if (state.checked) return `Up to date (${shortCommit(info.currentCommit)})`;
  return `Build ${shortCommit(info.currentCommit)}`;
}

// Spec: APP-14
/** Subtle sidebar footer label shown only when an update is available or installing. */
export function sidebarUpdateLabel(state: UpdaterSnapshot): string | null {
  if (isUpdateBusy(state.phase)) return "Updating…";
  if (state.checked?.updateAvailable) return "Update available";
  return null;
}
