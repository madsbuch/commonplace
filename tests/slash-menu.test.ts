import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { filterSuggestionItems } from "@blocknote/core";
import { SLASH_MENU_GROUPS, SLASH_MENU_SPECS } from "../src/blocks/slashMenu";

describe("slash menu organization", () => {
  test("groups every block into coherent sections in order with no catch-all Book group", () => {
    const seenOrder: string[] = [];
    for (const item of SLASH_MENU_SPECS) {
      expect(SLASH_MENU_GROUPS).toContain(item.group);
      expect(item.title.trim().length).toBeGreaterThan(0);
      expect(item.subtext.trim().length).toBeGreaterThan(0);
      expect(item.aliases.length).toBeGreaterThan(0);
      if (seenOrder[seenOrder.length - 1] !== item.group) {
        seenOrder.push(item.group);
      }
    }
    expect(seenOrder).toEqual([...SLASH_MENU_GROUPS]);
    expect(new Set(SLASH_MENU_SPECS.map((s) => s.key)).size).toBe(SLASH_MENU_SPECS.length);
  });

  test("every slash menu spec is built with an icon", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "blocks", "slashMenu.tsx"), "utf8");
    for (const spec of SLASH_MENU_SPECS) {
      expect(src).toMatch(new RegExp(`item\\("${spec.key}", <[A-Z]\\w+Icon />`));
    }
  });

  test("common slash queries match their intended block first", () => {
    const items = SLASH_MENU_SPECS.map((s) => ({ ...s, onItemClick: () => undefined }));
    const first = (q: string) => filterSuggestionItems(items, q)[0]?.key;

    expect(first("h1")).toBe("heading_1");
    expect(first("h2")).toBe("heading_2");
    expect(first("h3")).toBe("heading_3");
    expect(first("checklist")).toBe("checklist");
    expect(first("todo")).toBe("checklist");
    expect(first("checkbox")).toBe("checklist");
    expect(first("task")).toBe("checklist");
    expect(first("quote")).toBe("quote");
    expect(first("table")).toBe("table");
    expect(first("standout")).toBe("standout");
    expect(first("math")).toBe("display_math");
    expect(first("inline math")).toBe("inline_math");
    expect(first("code")).toBe("code_block");
    expect(first("lean")).toBe("lean");
    expect(first("image")).toBe("image");
    expect(first("img")).toBe("image");
    expect(first("chat")).toBe("chat");
    expect(first("voice")).toBe("voice");
    expect(first("page")).toBe("subpage");
    expect(first("subpage")).toBe("subpage");
    expect(first("library")).toBe("add_library");
    expect(first("arxiv")).toBe("add_library");
    expect(first("pdf")).toBe("add_library");
    expect(first("blog")).toBe("add_library");
    expect(first("paper")).toBe("add_library");
    expect(first("link")).toBe("link");
  });
});
