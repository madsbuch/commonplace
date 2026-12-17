// Spec: APP-14, APP-15
// Writes a per-platform update manifest (`update-linux.json`, `update-macos.json`,
// or `update-android.json`) for GitHub's `latest` release, carrying the commit
// SHA, build timestamp, and each asset's download URL, byte size, and SHA-256.
//
// Usage:
//   bun scripts/update-manifest.mjs \
//     --platform linux \
//     --repo madsbuch/commonplace \
//     --tag latest \
//     --commit "$GITHUB_SHA" \
//     --built-at "$VITE_BUILD_TIME" \
//     --out update-linux.json \
//     appimage=path/to/Commonplace.AppImage \
//     rpm=path/to/Commonplace.rpm \
//     deb=path/to/Commonplace.deb

import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const args = process.argv.slice(2);
const opts = {
  platform: "",
  repo: "madsbuch/commonplace",
  tag: "latest",
  commit: "",
  builtAt: "",
  out: "",
};
const assetArgs = [];

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--platform") opts.platform = args[++i] ?? "";
  else if (arg === "--repo") opts.repo = args[++i] ?? "";
  else if (arg === "--tag") opts.tag = args[++i] ?? "";
  else if (arg === "--commit") opts.commit = args[++i] ?? "";
  else if (arg === "--built-at") opts.builtAt = args[++i] ?? "";
  else if (arg === "--out") opts.out = args[++i] ?? "";
  else if (arg && arg.includes("=")) assetArgs.push(arg);
  else {
    console.error(`Unknown argument: ${arg}`);
    process.exit(1);
  }
}

if (!opts.platform || !/^[0-9a-f]{40}$/i.test(opts.commit) || !opts.builtAt || !opts.out || assetArgs.length === 0) {
  console.error("Missing required arguments (--platform, --commit <40-hex>, --built-at, --out, and key=file pairs).");
  process.exit(1);
}

/** @type {Record<string, { filename: string; url: string; size: number; sha256: string }>} */
const assets = {};
for (const pair of assetArgs) {
  const eq = pair.indexOf("=");
  const key = pair.slice(0, eq);
  const filePath = pair.slice(eq + 1);
  if (!key || !filePath) {
    console.error(`Invalid asset specification: ${pair}`);
    process.exit(1);
  }
  const bytes = readFileSync(filePath);
  const size = statSync(filePath).size;
  if (size <= 0) {
    console.error(`Asset ${filePath} is empty.`);
    process.exit(1);
  }
  const filename = basename(filePath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const url = `https://github.com/${opts.repo}/releases/download/${encodeURIComponent(opts.tag)}/${encodeURIComponent(filename)}`;
  assets[key] = { filename, url, size, sha256 };
}

const manifest = {
  platform: opts.platform,
  commit: opts.commit.toLowerCase(),
  builtAt: opts.builtAt,
  assets,
};

writeFileSync(opts.out, `${JSON.stringify(manifest, null, 2)}\n`);
console.error(`Wrote ${opts.out} (${Object.keys(assets).join(", ")}) for ${manifest.commit.slice(0, 7)}`);
