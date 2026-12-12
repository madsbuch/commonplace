// What the app's windows must be configured with.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseJson } from "../src/lib/schemas";

const Window = z.object({ title: z.string().optional(), dragDropEnabled: z.boolean().optional() });

const Config = z.object({
  productName: z.string(),
  identifier: z.string(),
  app: z.object({
    windows: z.array(Window),
    security: z.object({ csp: z.string() }),
  }),
});

const DevConfig = z.object({
  productName: z.string(),
  identifier: z.string(),
  app: z.object({
    windows: z.array(Window),
  }),
});

// Tauri's own drag and drop (on by default) takes every drag over the window
// for itself on macOS, so the page never sees one: blocks can't be dragged by
// their handle, nor onto a page in the sidebar, nor PDFs dropped on the
// Library. The app uses HTML drag and drop only.
// Spec: BLK-4
test("windows leave drag and drop to the page", () => {
  const config = Config.parse(parseJson(readFileSync(join(import.meta.dir, "..", "src-tauri", "tauri.conf.json"), "utf8")));
  expect(config.app.windows.length).toBeGreaterThan(0);
  for (const w of config.app.windows) expect(w.dragDropEnabled).toBe(false);
});

// Spec: DEV-1, DEV-4, BLK-4
test("development builds run as Commonplace Dev with their own window title and identifier", () => {
  const prod = Config.parse(parseJson(readFileSync(join(import.meta.dir, "..", "src-tauri", "tauri.conf.json"), "utf8")));
  const dev = DevConfig.parse(parseJson(readFileSync(join(import.meta.dir, "..", "src-tauri", "tauri.dev.conf.json"), "utf8")));
  expect(dev.productName).toBe("Commonplace Dev");
  expect(dev.identifier).toBe(`${prod.identifier}.dev`);
  expect(dev.app.windows.length).toBeGreaterThan(0);
  for (const w of dev.app.windows) {
    expect(w.title).toBe("Commonplace Dev");
    expect(w.dragDropEnabled).toBe(false);
  }
});

// A recording plays from a Blob of its bytes (a voice note, and the audio
// library on a computer). Without `media-src … blob:` the policy's
// `default-src 'self'` keeps the Android WebView from playing it: "The
// element has no supported sources."
// Spec: VOICE-2
test("the content policy lets recordings play from blobs", () => {
  const config = Config.parse(parseJson(readFileSync(join(import.meta.dir, "..", "src-tauri", "tauri.conf.json"), "utf8")));
  const media = config.app.security.csp.split(";").map((d) => d.trim().split(/\s+/)).find((d) => d[0] === "media-src");
  expect(media).toContain("blob:");
  expect(media).toContain("'self'");
});
