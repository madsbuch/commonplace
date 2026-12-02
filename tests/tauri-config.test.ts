// What the app's windows must be configured with.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseJson } from "../src/lib/schemas";

const Config = z.object({
  app: z.object({ windows: z.array(z.object({ dragDropEnabled: z.boolean().optional() })) }),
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
