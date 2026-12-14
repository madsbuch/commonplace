// Spec: IMG-6
// Lets an image block take a photo on Android. The web view opens the
// system's camera app for a file input with `capture` (Tauri's
// RustWebChromeClient sends ACTION_IMAGE_CAPTURE), but since Android 11 an
// app only sees the apps its manifest asks about: without this query it finds
// no camera and shows the file picker instead. The camera permission itself
// comes with the barcode scanner plugin, and the web view asks for it the
// first time. Run after generating the project (CI does, in
// android-apk.yml); running it again changes nothing, and it fails loudly if
// the template has changed so much that the edit no longer fits.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = process.argv[2] ?? join(root, "src-tauri/gen/android/app/src/main/AndroidManifest.xml");
const MARKER = "<!-- Taking photos: scripts/android-camera.mjs -->";

let text = readFileSync(file, "utf8");
if (text.includes(MARKER)) {
  console.error(`${file}: the camera is already set up.`);
  process.exit(0);
}

const anchor = /^([ \t]*)<application\b/m;
const found = anchor.exec(text);
if (!found || text.indexOf("<application", found.index + found[0].length) !== -1) {
  console.error(`${file}: expected exactly one <application>; the template changed.`);
  process.exit(1);
}

const indent = found[1];
const lines = [
  MARKER,
  "<queries>",
  "    <intent>",
  '        <action android:name="android.media.action.IMAGE_CAPTURE" />',
  "    </intent>",
  "</queries>",
]
  .map((l) => `${indent}${l}\n`)
  .join("");
text = text.slice(0, found.index) + lines + text.slice(found.index);
writeFileSync(file, text);
console.error(`${file}: the app may open the camera.`);
