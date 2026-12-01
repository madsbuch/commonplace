import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dieselSchema, migratedDatabase } from "../scripts/diesel-schema";

// Spec: keel.ENG-1
test("diesel's schema is the one the migrations make (bun scripts/diesel-schema.ts > src-tauri/src/schema.rs)", () => {
  const committed = readFileSync(new URL("../src-tauri/src/schema.rs", import.meta.url), "utf8");
  expect(committed).toBe(dieselSchema(migratedDatabase()));
});
