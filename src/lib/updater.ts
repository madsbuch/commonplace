// ---------------------------------------------------------------------------
// Frontend client for the self-updater (APP-14, APP-15, APP-16): talks to
// Rust's `app_update_*` commands, tracks progress across screen changes, and
// runs a quiet startup check on release builds.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { z } from "zod";
import { messageOf, note } from "./diagnostics";
import {
  INITIAL_UPDATER_SNAPSHOT,
  isUpdateBusy,
  type InstallOutcome,
  type UpdateCheckResult,
  type UpdateInfo,
  type UpdaterSnapshot,
} from "./updaterModel";

const InstallKindSchema = z.enum(["app_image", "rpm", "deb", "mac_app", "android_apk", "unsupported"]);

const UpdateInfoSchema = z.object({
  currentCommit: z.string().nullable(),
  currentBuiltAt: z.string().nullable(),
  platform: z.string(),
  installKind: InstallKindSchema,
  canInstall: z.boolean(),
  releaseUrl: z.string(),
});

const ManifestAssetSchema = z.object({
  filename: z.string(),
  url: z.string(),
  size: z.number(),
  sha256: z.string(),
});

const CheckResultSchema = z.object({
  info: UpdateInfoSchema,
  updateAvailable: z.boolean(),
  latestCommit: z.string(),
  latestBuiltAt: z.string(),
  asset: ManifestAssetSchema.nullable(),
});

const UpdateProgressSchema = z.object({
  phase: z.enum(["downloading", "verifying", "installing", "restarting", "done", "error"]),
  received: z.number(),
  total: z.number(),
  message: z.string().nullable().optional(),
});

const InstallOutcomeSchema = z.object({
  status: z.string(),
  message: z.string(),
});

const STARTUP_CHECK_DELAY_MS = 4_000;

let snapshot: UpdaterSnapshot = INITIAL_UPDATER_SNAPSHOT;
const watchers = new Set<() => void>();
let listening = false;
let startupScheduled = false;

function updateSnapshot(patch: Partial<UpdaterSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const w of [...watchers]) w();
}

function ensureListening(): void {
  if (listening) return;
  listening = true;
  void listen("app-update", (e) => {
    const parsed = UpdateProgressSchema.safeParse(e.payload);
    if (!parsed.success) return;
    const ev = parsed.data;
    updateSnapshot({
      phase: ev.phase,
      received: ev.received,
      total: ev.total,
      ...(ev.phase === "error" ? { problem: ev.message ?? "Update failed." } : {}),
      ...(ev.phase === "done" && ev.message ? { outcome: ev.message, problem: null } : {}),
    });
  }).catch(() => {
    listening = false;
  });
}

// Spec: APP-14
/** Reads this build's commit, platform, and install format from Rust. */
export async function loadUpdateInfo(): Promise<UpdateInfo> {
  const info = UpdateInfoSchema.parse(await invoke("app_update_info"));
  updateSnapshot({ info });
  return info;
}

// Spec: APP-14
/** Checks GitHub's `latest` release manifest for a newer build on this platform. */
export async function checkForUpdate(opts: { silent?: boolean } = {}): Promise<UpdateCheckResult | null> {
  if (isUpdateBusy(snapshot.phase) || snapshot.phase === "checking") return snapshot.checked;
  if (!opts.silent) updateSnapshot({ phase: "checking", problem: null, outcome: null });
  try {
    const checked = CheckResultSchema.parse(await invoke("app_update_check"));
    updateSnapshot({
      info: checked.info,
      checked,
      phase: "idle",
      problem: null,
    });
    return checked;
  } catch (err: unknown) {
    const msg = messageOf(err);
    if (opts.silent) {
      note("info", "updater", `Startup update check skipped: ${msg}`);
    } else {
      note("error", "updater", `Update check failed: ${msg}`);
      updateSnapshot({ phase: "idle", problem: msg });
    }
    return null;
  }
}

// Spec: APP-15, APP-16
/** Downloads, verifies SHA-256, and installs the latest build in place. */
export async function installUpdate(): Promise<InstallOutcome | null> {
  if (isUpdateBusy(snapshot.phase)) return null;
  ensureListening();
  updateSnapshot({ phase: "downloading", received: 0, total: snapshot.checked?.asset?.size ?? 0, problem: null, outcome: null });
  try {
    const outcome = InstallOutcomeSchema.parse(await invoke("app_update_install"));
    updateSnapshot({
      phase: outcome.status === "restarting" ? "restarting" : "done",
      outcome: outcome.message,
      problem: null,
    });
    return outcome;
  } catch (err: unknown) {
    const msg = messageOf(err);
    note("error", "updater", `Update install failed: ${msg}`);
    updateSnapshot({ phase: "error", problem: msg });
    return null;
  }
}

// Spec: APP-14
/** Schedules one quiet startup check on release builds (skipped on local/dev builds). */
export function startUpdateChecks(): void {
  if (startupScheduled) return;
  startupScheduled = true;
  ensureListening();
  window.setTimeout(() => {
    void loadUpdateInfo()
      .then((info) => {
        if (info.currentCommit) return checkForUpdate({ silent: true });
        return null;
      })
      .catch(() => undefined);
  }, STARTUP_CHECK_DELAY_MS);
}

/** Reactive subscription to the updater's current state. */
export function useUpdater(): UpdaterSnapshot {
  const [state, setState] = useState<UpdaterSnapshot>(snapshot);
  useEffect(() => {
    ensureListening();
    const onUpdate = () => setState(snapshot);
    watchers.add(onUpdate);
    onUpdate();
    if (snapshot.info === null) {
      void loadUpdateInfo().catch(() => undefined);
    }
    return () => {
      watchers.delete(onUpdate);
    };
  }, []);
  return state;
}
