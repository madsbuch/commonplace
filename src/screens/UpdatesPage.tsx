import { openUrl } from "@tauri-apps/plugin-opener";
import { InfoButton } from "../components/InfoButton";
import { BackToSettings } from "../components/SettingsRows";
import { checkForUpdate, installUpdate, useUpdater } from "../lib/updater";
import {
  APP_REPO,
  formatBuildTime,
  formatBytes,
  installKindLabel,
  isUpdateBusy,
  shortCommit,
} from "../lib/updaterModel";
import "./AiScreens.css";

// Spec: APP-8, APP-9, APP-14, APP-15, APP-16
/** Settings → Updates: check GitHub's latest release and install updates in place. */
export default function UpdatesPage() {
  const state = useUpdater();
  const info = state.checked?.info ?? state.info;
  const busy = isUpdateBusy(state.phase);
  const checking = state.phase === "checking";

  const currentLine = !info
    ? "Reading build info…"
    : info.currentCommit
      ? `Running ${shortCommit(info.currentCommit)}${formatBuildTime(info.currentBuiltAt) ? `, built ${formatBuildTime(info.currentBuiltAt)}` : ""} (${installKindLabel(info.installKind)}).`
      : `Running a local build (${installKindLabel(info.installKind)}).`;

  const statusLine =
    state.phase === "downloading"
      ? state.total > 0
        ? `Downloading update: ${formatBytes(state.received)} of ${formatBytes(state.total)}`
        : "Downloading update…"
      : state.phase === "verifying"
        ? "Verifying SHA-256 checksum…"
        : state.phase === "installing"
          ? "Installing update…"
          : state.phase === "restarting"
            ? "Update installed. Restarting Commonplace…"
            : state.checked
              ? state.checked.updateAvailable
                ? `A newer build is available: ${shortCommit(state.checked.latestCommit)}${formatBuildTime(state.checked.latestBuiltAt) ? `, built ${formatBuildTime(state.checked.latestBuiltAt)}` : ""}.`
                : info?.currentCommit
                  ? "Commonplace is up to date."
                  : `Latest published build: ${shortCommit(state.checked.latestCommit)}${formatBuildTime(state.checked.latestBuiltAt) ? `, built ${formatBuildTime(state.checked.latestBuiltAt)}` : ""}.`
              : null;

  const canUpdateNow = Boolean(state.checked?.updateAvailable && info?.canInstall && state.checked.asset);
  const assetSize = state.checked?.asset ? formatBytes(state.checked.asset.size) : null;

  return (
    <div className="screen ai-screen">
      <BackToSettings />
      <div className="with-info">
        <h1>Updates</h1>
        {/* Spec: APP-9 */}
        <InfoButton title="Updates">
          <p>
            Commonplace checks the <code>latest</code> release on <code>{APP_REPO}</code> quietly when a release build starts, comparing
            commit hashes.
          </p>
          <p>
            Before anything is installed, the downloaded package is checked against the SHA-256 checksum published with the release.
          </p>
          <p>
            On Linux, AppImage installs replace themselves in place and RPM/DEB installs upgrade through the system authenticator; on macOS,
            the app bundle swaps and relaunches; on Android, the verified APK opens in the system installer.
          </p>
        </InfoButton>
      </div>

      <section className="ai-section">
        <p className="lean-setting-line">{currentLine}</p>
        {statusLine ? <p className="lean-setting-line">{statusLine}</p> : null}

        {state.phase === "downloading" || state.phase === "verifying" || state.phase === "installing" ? (
          <progress
            className="voice-download"
            max={state.total > 0 ? state.total : undefined}
            value={state.total > 0 ? state.received : undefined}
            aria-label="Update progress"
          />
        ) : null}

        <div className="ai-row">
          {canUpdateNow ? (
            <button
              type="button"
              className="ai-button"
              disabled={busy}
              onClick={() => void installUpdate()}
            >
              {assetSize ? `Update now (${assetSize})` : "Update now"}
            </button>
          ) : null}

          <button
            type="button"
            className={canUpdateNow ? "ai-button ghost" : "ai-button"}
            disabled={busy || checking}
            onClick={() => void checkForUpdate()}
          >
            {checking ? "Checking…" : "Check for updates"}
          </button>

          {info ? (
            <button
              type="button"
              className="ai-button ghost"
              onClick={() => void openUrl(info.releaseUrl)}
            >
              Open GitHub release
            </button>
          ) : null}
        </div>

        {state.outcome ? <p className="lean-setting-line">{state.outcome}</p> : null}
        {state.problem ? <p className="ai-error">{state.problem}</p> : null}
      </section>
    </div>
  );
}
