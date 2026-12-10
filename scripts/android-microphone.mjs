// Spec: VOICE-1
// Lets the Android app hear: the generated project's manifest gets the
// permissions a voice note's recording needs. The web view asks the author
// the first time (Tauri's activity passes the web view's request on to
// Android, which only asks for what the manifest declares). Run after
// generating the project (CI does, in android-apk.yml); running it again
// changes nothing, and it fails loudly if the template has changed so much
// that the edit no longer fits.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = process.argv[2] ?? join(root, "src-tauri/gen/android/app/src/main/AndroidManifest.xml");
const MARKER = "<!-- Recording voice notes: scripts/android-microphone.mjs -->";

let text = readFileSync(file, "utf8");
if (text.includes(MARKER)) {
  console.error(`${file}: the microphone is already set up.`);
  process.exit(0);
}

const anchor = /^([ \t]*)<application\b/m;
const found = anchor.exec(text);
if (!found || text.indexOf("<application", found.index + found[0].length) !== -1) {
  console.error(`${file}: expected exactly one <application>; the template changed.`);
  process.exit(1);
}

const indent = found[1];
const wanted = ["android.permission.RECORD_AUDIO", "android.permission.MODIFY_AUDIO_SETTINGS"].filter((p) => !text.includes(`"${p}"`));
const lines = [MARKER, ...wanted.map((p) => `<uses-permission android:name="${p}" />`)].map((l) => `${indent}${l}\n`).join("");
text = text.slice(0, found.index) + lines + text.slice(found.index);
writeFileSync(file, text);
console.error(`${file}: the app may use the microphone.`);
