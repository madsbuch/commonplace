// Spec: BLK-9, BLK-10
import { describe, expect, test } from "bun:test";
import { BlockNoteEditor } from "@blocknote/core";
import { emptyBackspaceExtension, removeEmptyFirstParagraphOnBackspace } from "../src/blocks/emptyBackspace";
import { fromEditorBlocks, schema } from "../src/blocks";
import { convertBlockToType } from "../src/blocks/turnInto";
import {
  TURN_INTO_KEYS,
  TURN_INTO_SPECS,
  inlineRunsToPlainText,
  isConvertibleBlock,
  turnIntoKeyOfBlock,
} from "../src/lib/blockTypeModel";

describe("block type conversion", () => {
  test("lists all ten convertible text-bearing block forms in order with unique keys", () => {
    expect(TURN_INTO_SPECS.map((s) => s.key)).toEqual([...TURN_INTO_KEYS]);
    for (const spec of TURN_INTO_SPECS) {
      expect(spec.title.trim().length).toBeGreaterThan(0);
    }
  });

  test("identifies convertible text-bearing blocks and rejects non-text blocks", () => {
    expect(turnIntoKeyOfBlock({ type: "paragraph", props: {} })).toBe("paragraph");
    expect(turnIntoKeyOfBlock({ type: "heading", props: { level: 1 } })).toBe("heading_1");
    expect(turnIntoKeyOfBlock({ type: "heading", props: { level: 2 } })).toBe("heading_2");
    expect(turnIntoKeyOfBlock({ type: "heading", props: { level: 3 } })).toBe("heading_3");
    expect(turnIntoKeyOfBlock({ type: "bulletListItem", props: {} })).toBe("bullet_list");
    expect(turnIntoKeyOfBlock({ type: "numberedListItem", props: {} })).toBe("numbered_list");
    expect(turnIntoKeyOfBlock({ type: "checklist", props: { checked: true } })).toBe("checklist");
    expect(turnIntoKeyOfBlock({ type: "quote", props: { attribution: "[]" } })).toBe("quote");
    expect(turnIntoKeyOfBlock({ type: "standout", props: { tone: "warning" } })).toBe("standout");
    expect(turnIntoKeyOfBlock({ type: "codeBlock", props: { language: "lean" } })).toBe("code_block");

    for (const nonText of ["imageBlock", "tableBlock", "mathBlock", "lean", "voice", "drawing", "chatBlock", "page", "unknown"]) {
      expect(turnIntoKeyOfBlock({ type: nonText, props: {} })).toBeNull();
      expect(isConvertibleBlock({ type: nonText, props: {} })).toBe(false);
    }
  });

  test("extracts plain text across text runs, links, inline maths, and page/library links", () => {
    const runs = [
      { type: "text", text: "See ", styles: {} },
      { type: "pageLink", props: { pageId: "pg_1", blockId: "" } },
      { type: "text", text: " and ", styles: { bold: true } },
      { type: "libraryLink", props: { itemId: "lib_1" } },
      { type: "text", text: " for ", styles: {} },
      { type: "math", props: { latex: "x^2" } },
      { type: "text", text: "\n", styles: {} },
      { type: "link", href: "https://example.com", content: [{ type: "text", text: "more", styles: {} }] },
    ];
    expect(
      inlineRunsToPlainText(
        runs,
        (id) => (id === "pg_1" ? "Model training" : id),
        (id) => (id === "lib_1" ? "BPE Paper" : id),
      ),
    ).toBe("See Model training and BPE Paper for $x^2$\nmore");
  });

  test("converts a block across all text-bearing types in BlockNote while keeping its id and content", () => {
    const editor = BlockNoteEditor.create({
      schema,
      initialContent: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Forkortelser: ", styles: { bold: true } },
            { type: "math", props: { latex: "x + 1" } },
          ],
        },
      ],
    });
    const first = editor.document[0];
    expect(first).toBeDefined();
    if (!first) return;
    const originalId = first.id;

    // Inline -> inline preserves block id, bold formatting, and inline maths.
    for (const key of [
      "heading_1",
      "heading_2",
      "heading_3",
      "bullet_list",
      "numbered_list",
      "checklist",
      "quote",
      "standout",
      "paragraph",
    ] as const) {
      convertBlockToType(editor, originalId, key);
      const updated = editor.getBlock(originalId);
      expect(updated).toBeDefined();
      if (!updated) return;
      expect(turnIntoKeyOfBlock(updated)).toBe(key);
      expect(updated.content).toEqual([
        { type: "text", text: "Forkortelser: ", styles: { bold: true } },
        { type: "math", props: { latex: "x + 1" } },
      ]);
    }

    // Inline -> codeBlock -> heading_1 preserves text and inline LaTeX as plain text, and keeps block id.
    convertBlockToType(editor, originalId, "code_block");
    const asCode = editor.getBlock(originalId);
    expect(asCode?.type).toBe("codeBlock");
    expect(inlineRunsToPlainText(asCode?.content)).toBe("Forkortelser: $x + 1$");

    convertBlockToType(editor, originalId, "heading_1");
    const backToH1 = editor.getBlock(originalId);
    expect(backToH1?.id).toBe(originalId);
    expect(backToH1?.type).toBe("heading");
    expect(inlineRunsToPlainText(backToH1?.content)).toBe("Forkortelser: $x + 1$");
    expect(fromEditorBlocks(editor.document)[0]?.type).toBe("heading");
  });
});

describe("Backspace on empty first paragraph", () => {
  test("removes an empty first paragraph when another block follows and moves cursor to the next block", () => {
    const editor = BlockNoteEditor.create({
      schema,
      extensions: [emptyBackspaceExtension()],
      initialContent: [
        { type: "paragraph", content: [] },
        { type: "paragraph", content: "Forkortelser:" },
        { type: "bulletListItem", content: "BPE: Byte Pair encoding" },
      ],
    });
    const secondId = editor.document[1]?.id;
    const firstId = editor.document[0]?.id;
    expect(firstId).toBeDefined();
    expect(secondId).toBeDefined();
    if (!firstId || !secondId) return;

    editor.setTextCursorPosition(firstId, "start");
    expect(removeEmptyFirstParagraphOnBackspace(editor)).toBe(true);
    expect(editor.document.length).toBe(2);
    expect(editor.document[0]?.id).toBe(secondId);
    expect(editor.getTextCursorPosition().block.id).toBe(secondId);
    expect(editor.prosemirrorState.selection.$from.parentOffset).toBe(0);
  });

  test("keeps the page's single empty paragraph when no other block exists", () => {
    const editor = BlockNoteEditor.create({
      schema,
      extensions: [emptyBackspaceExtension()],
      initialContent: [{ type: "paragraph", content: [] }],
    });
    const onlyId = editor.document[0]?.id;
    if (!onlyId) return;
    editor.setTextCursorPosition(onlyId, "start");
    expect(removeEmptyFirstParagraphOnBackspace(editor)).toBe(false);
    expect(editor.document.length).toBe(1);
  });

  test("does not delete a non-empty first paragraph or an empty heading (which resets to paragraph first)", () => {
    const editor = BlockNoteEditor.create({
      schema,
      extensions: [emptyBackspaceExtension()],
      initialContent: [
        { type: "paragraph", content: "Model training" },
        { type: "paragraph", content: "Forkortelser:" },
      ],
    });
    const firstId = editor.document[0]?.id;
    if (!firstId) return;
    editor.setTextCursorPosition(firstId, "start");
    expect(removeEmptyFirstParagraphOnBackspace(editor)).toBe(false);
    expect(editor.document.length).toBe(2);

    convertBlockToType(editor, firstId, "heading_1");
    editor.updateBlock(firstId, { content: [] });
    editor.setTextCursorPosition(firstId, "start");
    expect(removeEmptyFirstParagraphOnBackspace(editor)).toBe(false);
    expect(editor.document.length).toBe(2);
  });

  test("promotes nested children when an empty first paragraph has children", () => {
    const editor = BlockNoteEditor.create({
      schema,
      extensions: [emptyBackspaceExtension()],
      initialContent: [
        {
          type: "paragraph",
          content: [],
          children: [{ type: "paragraph", content: "Nested child" }],
        },
      ],
    });
    const first = editor.document[0];
    const childId = first?.children[0]?.id;
    if (!first || !childId) return;
    editor.setTextCursorPosition(first.id, "start");
    expect(removeEmptyFirstParagraphOnBackspace(editor)).toBe(true);
    expect(editor.document.length).toBe(1);
    expect(editor.document[0]?.id).toBe(childId);
  });
});
