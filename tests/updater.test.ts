import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseJson } from "../src/lib/schemas";
import {
  APP_REPO,
  formatBuildTime,
  formatBytes,
  INITIAL_UPDATER_SNAPSHOT,
  installKindLabel,
  isUpdateBusy,
  settingsUpdateLine,
  shortCommit,
  sidebarUpdateLabel,
  type UpdateInfo,
  type UpdaterSnapshot,
} from "../src/lib/updaterModel";

const sampleInfo = (overrides: Partial<UpdateInfo> = {}): UpdateInfo => ({
  currentCommit: "abcdef1234567890abcdef1234567890abcdef12",
  currentBuiltAt: "2026-12-17T17:00:00Z",
  platform: "linux",
  installKind: "rpm",
  canInstall: true,
  releaseUrl: `https://github.com/${APP_REPO}/releases/tag/latest`,
  ...overrides,
});

describe("self-updater model", () => {
  // Spec: APP-14
  test("repository matches the spec's `app.repo` value", () => {
    const spec = z
      .object({ values: z.array(z.object({ id: z.string(), value: z.unknown() })) })
      .parse(parseJson(readFileSync(join(import.meta.dir, "..", ".spec", "app.json"), "utf8")));
    expect(APP_REPO).toBe(spec.values.find((v) => v.id === "app.repo")?.value);
  });

  test("formats commit hashes, timestamps, install kinds, and sizes", () => {
    expect(shortCommit("abcdef1234567890")).toBe("abcdef1");
    expect(shortCommit(null)).toBe("");
    expect(formatBuildTime("2026-12-17T17:04:00Z")).toBe("2026-12-17 17:04 UTC");
    expect(formatBuildTime(null)).toBeNull();
    expect(installKindLabel("rpm")).toBe("RPM package");
    expect(installKindLabel("app_image")).toBe("AppImage");
    expect(installKindLabel("mac_app")).toBe("macOS app");
    expect(installKindLabel("android_apk")).toBe("Android APK");
    expect(formatBytes(42_500_000)).toBe("42.5 MB");
    expect(formatBytes(850_000)).toBe("850 KB");
    expect(formatBytes(512)).toBe("512 B");
  });

  // Spec: APP-8, APP-14, APP-15
  test("derives concise Settings row and subtle sidebar indicator lines", () => {
    expect(settingsUpdateLine(INITIAL_UPDATER_SNAPSHOT)).toBeNull();
    expect(sidebarUpdateLabel(INITIAL_UPDATER_SNAPSHOT)).toBeNull();

    const local: UpdaterSnapshot = { ...INITIAL_UPDATER_SNAPSHOT, info: sampleInfo({ currentCommit: null, canInstall: false }) };
    expect(settingsUpdateLine(local)).toBe("Local build");
    expect(sidebarUpdateLabel(local)).toBeNull();

    const upToDate: UpdaterSnapshot = {
      ...INITIAL_UPDATER_SNAPSHOT,
      info: sampleInfo(),
      checked: {
        info: sampleInfo(),
        updateAvailable: false,
        latestCommit: "abcdef1234567890abcdef1234567890abcdef12",
        latestBuiltAt: "2026-12-17T17:00:00Z",
        asset: null,
      },
    };
    expect(settingsUpdateLine(upToDate)).toBe("Up to date (abcdef1)");
    expect(sidebarUpdateLabel(upToDate)).toBeNull();

    const available: UpdaterSnapshot = {
      ...upToDate,
      checked: {
        info: sampleInfo(),
        updateAvailable: true,
        latestCommit: "9999999234567890abcdef1234567890abcdef12",
        latestBuiltAt: "2026-12-17T18:00:00Z",
        asset: {
          filename: "Commonplace-0.1.0-1.x86_64.rpm",
          url: `https://github.com/${APP_REPO}/releases/download/latest/Commonplace-0.1.0-1.x86_64.rpm`,
          size: 25_000_000,
          sha256: "a".repeat(64),
        },
      },
    };
    expect(settingsUpdateLine(available)).toBe("Update available (9999999)");
    expect(sidebarUpdateLabel(available)).toBe("Update available");

    const downloading: UpdaterSnapshot = { ...available, phase: "downloading" };
    expect(isUpdateBusy(downloading.phase)).toBe(true);
    expect(settingsUpdateLine(downloading)).toBe("Downloading update…");
    expect(sidebarUpdateLabel(downloading)).toBe("Updating…");
  });
});
