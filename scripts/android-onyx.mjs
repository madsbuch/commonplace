// Spec: DRAW-9
// Onyx's pen SDK for the onyx-pen plugin (src-tauri/plugins/onyx-pen), which
// draws a Boox pen's line on the e-ink panel as it moves. Onyx publishes it
// only in its own Maven repository, so this fetches exactly the files the
// plugin needs, checks each against the digest pinned here, and lays them
// out as a local repository in the generated project; the root build script
// then takes Onyx's group from there and nothing else from anywhere but
// Google and Maven Central. A new version means new digests here, read off
// files fetched and looked at by hand. Run after generating the project (CI
// does, in android-apk.yml); running it again fetches only what's missing,
// and it fails loudly if a file differs or the template changed so much
// that the edit no longer fits.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const project = process.argv[2] ?? join(root, "src-tauri/gen/android");
const REPOSITORY = "https://repo.boox.com/repository/maven-public";
const GROUP = "com.onyx.android.sdk";
const LOCAL = "onyx-maven";
const MARKER = "// Onyx's pen SDK: scripts/android-onyx.mjs";

/** Each artifact's files and their SHA-256, as fetched on 2026-12-20. */
const ARTIFACTS = {
  "onyxsdk-pen/1.5.9": {
    aar: "bca72b453ab1abd323aa8f16a241937e6199731657855b850c7f2c9c15054ce0",
    pom: "5a6fce635b33316639e679fb8358d94eab8b581e1c2b4878312531b2d38bba6d",
    module: "c917c024de53596823902530bbe08d33eef987ea33579a687dbec66dd3781bba",
  },
  "onyxsdk-base/1.8.10": {
    aar: "89bedfc14fcae82ff4d01c2edf453e3854cf42b3c2d5a8336b1837143f1635ec",
    pom: "2e12135337edf1ae04528bac9296388aaf4b45e1ac4b1f7f042c1b58a07ae979",
    module: "7d4b0d316bb32e8a485d02f8b77e925e7b53d7ec4fc4f7fadd0bba233cdb500f",
  },
  "onyxsdk-baselite/1.1.2": {
    aar: "9af223aff0a549d89f01fc087774806a6077ee70385244d057dd48eb2d6b91ba",
    pom: "4cd8c0162340662b802c71e7e37bce216f277a270b3066640d250dd750beac3f",
    module: "3a539154014b44df157bce0f303e7098edac21e9c7749ecec8190ebc41f4413a",
  },
  "onyxsdk-device/1.3.7": {
    aar: "d313a58f2f5acaf8ac4b4879bedf7e3b2f9f9fea10a1c51be0a9cb5c01c44895",
    pom: "5aa1e41045395700a3f7dbdcb1920dc0d7ac860b8330f860825aae3a1be48f6d",
    module: "d8c95d535febf2615c2920749809d8b0b76597abf7c9da8af0f25911496caf66",
  },
  "onyxsdk-commons-io/2.5": {
    aar: "06d82ebe2179023648cff198ff8bc3cef058d0bb5d8e43b5f5cb0d44b7443813",
    pom: "6505d6e323786045742cdc1e27f7a6fb8a64f76ad1cf2d6c32de57f3113e6e98",
  },
  "onyxsdk-geometry/1.1.8": {
    aar: "b95b15d3719f8458fbf2c4948dcbbc81b642c15775b240e1d689d8a182476c2c",
    pom: "b05030e5cf40588f12ecb6beeb958178edd471ba6b29346852c76b09f5ffdd79",
    module: "aac4a89b8ddc36bb6ed536d3aeb1c03357d4e6b587e27245cabe2dc8bb3079f6",
  },
  "onyxsdk-penbrush/1.1.2": {
    aar: "319e0b29cbadfb76886424d0898baa2ee7f29b0e2e4407cae50777392f007ff1",
    pom: "305aca90fc87d6e4061fe39de5eac84abe541b90c3a54fa5ca567ab630eba579",
    module: "c221e6e864930952f25419971ad0c4690a7ef4ba6142b703992c131abd3c2b6f",
  },
  "onyxsdk-pennative/1.0.5": {
    aar: "44923b7fcd983bb9ea5139635d9f578c1c621c5dc4a1a0e38cfc0e66e2107d9e",
    pom: "f16286ee18f5b30bd71519d3347dfe1811d5e1dbd1018ba9b0e5ffea93bfb2dd",
  },
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The file's bytes: by fetch, else by curl offering only ECDHE (the server prefers a 1024-bit DHE that OpenSSL refuses). */
async function download(url) {
  let last = "";
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url);
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = String(e);
      const curl = spawnSync("curl", ["-sSfL", "--ciphers", "ECDHE+AESGCM", url], { maxBuffer: 64 * 1024 * 1024 });
      if (curl.status === 0) return new Uint8Array(curl.stdout);
      last += `; curl: ${String(curl.stderr).trim()}`;
    }
    await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  throw new Error(`${url}: ${last}`);
}

let fetched = 0;
for (const [artifact, files] of Object.entries(ARTIFACTS)) {
  const [name, version] = artifact.split("/");
  const path = `${GROUP.replaceAll(".", "/")}/${name}/${version}`;
  const folder = join(project, LOCAL, path);
  mkdirSync(folder, { recursive: true });
  for (const [ext, digest] of Object.entries(files)) {
    const file = join(folder, `${name}-${version}.${ext}`);
    if (existsSync(file) && sha256(readFileSync(file)) === digest) continue;
    const bytes = await download(`${REPOSITORY}/${path}/${name}-${version}.${ext}`);
    const got = sha256(bytes);
    if (got !== digest) {
      console.error(`${name}-${version}.${ext}: SHA-256 ${got}, expected ${digest}. Not used.`);
      process.exit(1);
    }
    writeFileSync(file, bytes);
    fetched++;
  }
}
console.error(`${join(project, LOCAL)}: Onyx's pen SDK is in place (${fetched} files fetched).`);

/** Edits a build script once: `edit` gives its new text, or null when the template changed. */
function patch(file, edit, done) {
  const text = readFileSync(file, "utf8");
  if (text.includes(MARKER)) {
    console.error(`${file}: already set up.`);
    return;
  }
  const next = edit(text);
  if (next === null) {
    console.error(`${file}: the template changed; ${done} not set up.`);
    process.exit(1);
  }
  writeFileSync(file, next);
  console.error(`${file}: ${done}.`);
}

// Onyx's group comes from the local repository only.
patch(
  join(project, "build.gradle.kts"),
  (text) => {
    const found = /^allprojects \{\n([ \t]+)repositories \{\n/m.exec(text);
    if (!found) return null;
    const i = found[1];
    const block = [
      `${i}${i}${MARKER}`,
      `${i}${i}exclusiveContent {`,
      `${i}${i}${i}forRepository { maven { url = uri(rootProject.file("${LOCAL}")) } }`,
      `${i}${i}${i}filter { includeGroup("${GROUP}") }`,
      `${i}${i}}`,
    ]
      .map((l) => `${l}\n`)
      .join("");
    const at = found.index + found[0].length;
    return text.slice(0, at) + block + text.slice(at);
  },
  `Onyx's group taken from ${LOCAL} only`,
);

// Two of Onyx's libraries bring Android's C++ runtime, beside the app's own
// (NDK r28): one copy goes in the APK. Each has every symbol the others'
// code calls, so whichever is picked serves them all.
patch(
  join(project, "app/build.gradle.kts"),
  (text) =>
    /^android \{/m.test(text)
      ? `${text.trimEnd()}\n\n${MARKER}\nandroid {\n    packaging {\n        jniLibs {\n            pickFirsts += "**/libc++_shared.so"\n        }\n    }\n}\n`
      : null,
  "one copy of the C++ runtime packaged",
);
