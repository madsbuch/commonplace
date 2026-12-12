// Spec: ENG-8
// Guards that all JavaScript/TypeScript tooling — package scripts, helper
// scripts, Tauri CLI invocations, and GitHub Actions workflows — runs on Bun
// end-to-end rather than falling back to Node.js.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseJson } from "../src/lib/schemas";

const ROOT = join(import.meta.dir, "..");

const PackageJson = z.object({
  packageManager: z.string(),
  scripts: z.record(z.string(), z.string()),
});

const TauriConf = z.object({
  build: z.object({
    beforeDevCommand: z.string(),
    beforeBuildCommand: z.string(),
  }),
});

describe("Bun end-to-end tooling (ENG-8)", () => {
  test("bunfig.toml forces Bun for all package scripts and node shebangs", () => {
    const bunfig = readFileSync(join(ROOT, "bunfig.toml"), "utf8");
    expect(bunfig).toMatch(/^\[run\]$/m);
    expect(bunfig).toMatch(/^bun = true$/m);
  });

  test("package.json pins Bun and runs every script through Bun", () => {
    const pkg = PackageJson.parse(parseJson(readFileSync(join(ROOT, "package.json"), "utf8")));
    expect(pkg.packageManager).toMatch(/^bun@\d+\.\d+\.\d+/);
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      expect(cmd, `script "${name}" should start with bun`).toMatch(/^bun(\s|$)/);
      expect(cmd, `script "${name}" should not invoke node`).not.toMatch(/(?:^|[;&|]\s*)node(?:\s|$)/);
    }
  });

  test("Tauri build hooks and wrapper run under Bun", () => {
    const conf = TauriConf.parse(parseJson(readFileSync(join(ROOT, "src-tauri/tauri.conf.json"), "utf8")));
    expect(conf.build.beforeDevCommand).toContain("bun run --bun");
    expect(conf.build.beforeBuildCommand).toContain("bun run --bun");

    const wrapper = readFileSync(join(ROOT, "scripts/tauri.mjs"), "utf8");
    expect(wrapper).toContain("process.execPath");
    expect(wrapper).not.toContain("tauri.cmd");
  });

  test("GitHub Actions workflows use the shared Bun setup action and never set up Node", () => {
    const dir = join(ROOT, ".github/workflows");
    const workflows = readdirSync(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));
    expect(workflows.length).toBeGreaterThan(0);

    for (const file of workflows) {
      const yaml = readFileSync(join(dir, file), "utf8");
      expect(yaml, `${file} should use ./.github/actions/setup-bun`).toContain("./.github/actions/setup-bun");
      expect(yaml, `${file} should not invoke setup-node`).not.toContain("actions/setup-node");
      expect(yaml, `${file} should not invoke npm/npx/node commands`).not.toMatch(/^\s*(?:run:\s*)?(?:npm|npx|node)\s/m);
    }

    const setupAction = readFileSync(join(ROOT, ".github/actions/setup-bun/action.yml"), "utf8");
    expect(setupAction).toContain("oven-sh/setup-bun@v2");
    expect(setupAction).toContain("~/.bun/install/cache");
    expect(setupAction).toContain("actions/cache/restore@v4");
    expect(setupAction).toContain("actions/cache/save@v4");
    expect(setupAction).toContain("tsconfig.tsbuildinfo");
  });
});
