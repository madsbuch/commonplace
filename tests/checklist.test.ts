import { describe, expect, test } from "bun:test";
import { checklist } from "../src/blocks/checklist";
import { canonical, planSave, snapshotOf, toMarkdown, type BlockRow, type DocBlock } from "../src/lib/bookModel";
import {
  CHECKLIST_CHECKED_INPUT_RULE,
  CHECKLIST_UNCHECKED_INPUT_RULE,
  checklistToMarkdown,
  isChecklistChecked,
  isChecklistPrefixBeforeConvert,
  shouldConvertToChecklist,
} from "../src/lib/checklistModel";

const txt = (text: string) => [{ type: "text", text, styles: {} }];

describe("checklist item block", () => {
  // Spec: CHK-2
  test("matches [], [ ], and [x] immediately at the start of a paragraph or bullet item", () => {
    expect(CHECKLIST_UNCHECKED_INPUT_RULE.test("[]")).toBe(true);
    expect(CHECKLIST_UNCHECKED_INPUT_RULE.test("[ ]")).toBe(true);
    expect(CHECKLIST_UNCHECKED_INPUT_RULE.test("[\u00a0]")).toBe(true);
    expect(CHECKLIST_UNCHECKED_INPUT_RULE.test("[x]")).toBe(false);
    expect(CHECKLIST_UNCHECKED_INPUT_RULE.test("a []")).toBe(false);
    expect(CHECKLIST_UNCHECKED_INPUT_RULE.test("[] ")).toBe(false);
    expect(CHECKLIST_UNCHECKED_INPUT_RULE.test("[1]")).toBe(false);

    expect(CHECKLIST_CHECKED_INPUT_RULE.test("[x]")).toBe(true);
    expect(CHECKLIST_CHECKED_INPUT_RULE.test("[X]")).toBe(true);
    expect(CHECKLIST_CHECKED_INPUT_RULE.test("[]")).toBe(false);
    expect(CHECKLIST_CHECKED_INPUT_RULE.test("[ ]")).toBe(false);
    expect(CHECKLIST_CHECKED_INPUT_RULE.test("a [x]")).toBe(false);

    expect(shouldConvertToChecklist("paragraph")).toBe(true);
    expect(shouldConvertToChecklist("bulletListItem")).toBe(true);
    expect(shouldConvertToChecklist("numberedListItem")).toBe(false);
    expect(shouldConvertToChecklist("checklist")).toBe(false);
    expect(shouldConvertToChecklist("heading")).toBe(false);
    expect(shouldConvertToChecklist("codeBlock")).toBe(false);
    expect(shouldConvertToChecklist(null)).toBe(false);
  });

  // Spec: CHK-2
  test("recognises the leading bracket prefix before conversion so one trailing space can be ignored", () => {
    expect(isChecklistPrefixBeforeConvert("[")).toBe(true);
    expect(isChecklistPrefixBeforeConvert("[ ")).toBe(true);
    expect(isChecklistPrefixBeforeConvert("[\u00a0")).toBe(true);
    expect(isChecklistPrefixBeforeConvert("[x")).toBe(true);
    expect(isChecklistPrefixBeforeConvert("[X")).toBe(true);
    expect(isChecklistPrefixBeforeConvert("[]")).toBe(true);
    expect(isChecklistPrefixBeforeConvert("[ ]")).toBe(true);
    expect(isChecklistPrefixBeforeConvert("[x]")).toBe(true);
    expect(isChecklistPrefixBeforeConvert("")).toBe(false);
    expect(isChecklistPrefixBeforeConvert("/checklist")).toBe(false);
    expect(isChecklistPrefixBeforeConvert("note [")).toBe(false);
  });

  // Spec: CHK-1, CHK-3, BLK-2
  test("normalises checked prop and round-trips through storage without spurious saves", () => {
    expect(isChecklistChecked(true)).toBe(true);
    expect(isChecklistChecked(false)).toBe(false);
    expect(isChecklistChecked("true")).toBe(false);
    expect(isChecklistChecked(undefined)).toBe(false);

    const unchecked = { type: "checklist", props: { checked: false }, content: txt("Read chapter 3") };
    expect(checklist.toEditor(unchecked)).toEqual({ type: "checklist", props: { checked: false }, content: txt("Read chapter 3") });
    expect(checklist.fromEditor(checklist.toEditor(unchecked))).toEqual(unchecked);

    const checked = { type: "checklist", props: { checked: true }, content: txt("Verify proof") };
    expect(checklist.toEditor(checked)).toEqual({ type: "checklist", props: { checked: true }, content: txt("Verify proof") });
    expect(checklist.fromEditor(checklist.toEditor(checked))).toEqual(checked);

    expect(checklist.toEditor({ type: "checklist", props: {}, content: txt("Default") })).toEqual({
      type: "checklist",
      props: { checked: false },
      content: txt("Default"),
    });

    const row: BlockRow = {
      id: "blk_c",
      type: "checklist",
      parentId: "blk_p",
      position: "a0",
      props: canonical({ checked: true }),
      content: canonical(txt("Verify proof")),
      createdAt: "2026-12-17T10:00:00.000Z",
      updatedAt: "2026-12-17T10:00:00.000Z",
      deletedAt: null,
    };
    const before = snapshotOf("blk_p", [row]);
    const after: DocBlock[] = [{ id: "blk_c", ...checklist.fromEditor(checklist.toEditor(checked)), children: [] }];
    expect(planSave("blk_p", before, after)).toEqual({ writes: [], removed: [] });
  });

  // Spec: CHK-3
  test("renders checklist items as Markdown task lists, including nested and multi-line items", () => {
    expect(checklistToMarkdown(false, "Buy milk")).toBe("- [ ] Buy milk");
    expect(checklistToMarkdown(true, "Line one\nLine two", "  ")).toBe("  - [x] Line one\n    Line two");

    const blocks: DocBlock[] = [
      {
        id: "c1",
        type: "checklist",
        props: { checked: false },
        content: txt("Prepare seminar"),
        children: [
          { id: "c2", type: "checklist", props: { checked: true }, content: txt("Read paper"), children: [] },
          { id: "c3", type: "checklist", props: { checked: false }, content: txt("Write notes"), children: [] },
        ],
      },
    ];
    expect(toMarkdown(blocks, () => "?")).toBe("- [ ] Prepare seminar\n  - [x] Read paper\n  - [ ] Write notes");
  });
});
