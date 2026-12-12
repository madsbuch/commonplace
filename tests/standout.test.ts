import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { standout } from "../src/blocks/standout";
import { canonical, planSave, snapshotOf, toMarkdown, type BlockRow, type DocBlock } from "../src/lib/bookModel";
import { parseJson } from "../src/lib/schemas";
import { DEFAULT_STANDOUT_TONE, nextStandoutTone, STANDOUT_TONES, standoutToneOf } from "../src/lib/standoutModel";

const txt = (text: string) => [{ type: "text", text, styles: {} }];

describe("standout block", () => {
  // Spec: STAND-2
  test("supported tones match the spec's `standout.tones`", () => {
    const spec = z
      .object({ values: z.array(z.object({ id: z.string(), value: z.unknown() })) })
      .parse(parseJson(readFileSync(join(import.meta.dir, "..", ".spec", "book", "blocks", "standout.json"), "utf8")));
    const tones = spec.values.find((v) => v.id === "standout.tones")?.value;
    expect(tones).toEqual([...STANDOUT_TONES]);
    expect(DEFAULT_STANDOUT_TONE).toBe(STANDOUT_TONES[0]);
  });

  // Spec: STAND-2
  test("cycles standout tones forward and backward with wrap-around", () => {
    expect(nextStandoutTone("note", 1)).toBe("insight");
    expect(nextStandoutTone("insight", 1)).toBe("question");
    expect(nextStandoutTone("question", 1)).toBe("warning");
    expect(nextStandoutTone("warning", 1)).toBe("note");

    expect(nextStandoutTone("note", -1)).toBe("warning");
    expect(nextStandoutTone("warning", -1)).toBe("question");
    expect(nextStandoutTone("question", -1)).toBe("insight");
    expect(nextStandoutTone("insight", -1)).toBe("note");
  });

  // Spec: STAND-1, STAND-2, BLK-2
  test("validates tones and round-trips cleanly without spurious writes", () => {
    expect(standoutToneOf("insight")).toBe("insight");
    expect(standoutToneOf("warning")).toBe("warning");
    expect(standoutToneOf("question")).toBe("question");
    expect(standoutToneOf("unknown")).toBe("note");
    expect(standoutToneOf(undefined)).toBe("note");

    const stored = { type: "standout", props: { tone: "insight" }, content: txt("Core idea.") };
    const inEditor = standout.toEditor(stored);
    expect(inEditor).toEqual(stored);
    expect(standout.fromEditor(inEditor)).toEqual(stored);

    const row: BlockRow = {
      id: "blk_s",
      type: "standout",
      parentId: "blk_p",
      position: "a0",
      props: canonical({ tone: "insight" }),
      content: canonical(txt("Core idea.")),
      createdAt: "2026-12-12T11:00:00.000Z",
      updatedAt: "2026-12-12T11:00:00.000Z",
      deletedAt: null,
    };
    const before = snapshotOf("blk_p", [row]);
    const after: DocBlock[] = [{ id: "blk_s", ...standout.fromEditor(standout.toEditor(stored)), children: [] }];
    expect(planSave("blk_p", before, after)).toEqual({ writes: [], removed: [] });
  });

  // Spec: STAND-3
  test("reads as Markdown with its tone label", () => {
    const blocks: DocBlock[] = [
      { id: "s1", type: "standout", props: { tone: "note" }, content: txt("Remember this."), children: [] },
      { id: "s2", type: "standout", props: { tone: "warning" }, content: txt("Line one\nLine two"), children: [] },
      { id: "s3", type: "standout", props: { tone: "question" }, content: txt("Does this hold constructively?"), children: [] },
    ];
    expect(toMarkdown(blocks, () => "?")).toBe(
      "> [!Note] Remember this.\n\n> [!Warning] Line one\n> Line two\n\n> [!Question] Does this hold constructively?",
    );
  });
});
