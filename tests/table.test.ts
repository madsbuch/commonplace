import { describe, expect, test } from "bun:test";
import { fromEditorBlocks, toEditorBlocks } from "../src/blocks";
import { planSave, snapshotOf, toMarkdown, type BlockRow, type DocBlock } from "../src/lib/bookModel";
import { parseTableDataJson } from "../src/lib/schemas";
import {
  cycleTableColumnAlign,
  defaultTableData,
  encodeTableData,
  insertTableColumn,
  insertTableRow,
  isEmptyTable,
  normalizeTableData,
  parseMarkdownTable,
  parseTsvTable,
  removeTableColumn,
  removeTableRow,
  setTableCell,
  tablePlainText,
  tableToMarkdown,
  toggleTableHeaderRow,
} from "../src/lib/tableModel";

describe("table block model", () => {
  // Spec: TBL-1
  test("creates rectangular default tables and normalizes jagged inputs", () => {
    const def = defaultTableData();
    expect(def.rows.length).toBe(3);
    expect(def.rows[0]?.length).toBe(3);
    expect(def.headerRow).toBe(true);
    expect(def.align).toEqual(["left", "left", "left"]);
    expect(isEmptyTable(def)).toBe(true);

    const norm = normalizeTableData({
      rows: [["A"], ["1", "2", "3"]],
      headerRow: false,
      align: ["center", "bogus"],
    });
    expect(norm).toEqual({
      rows: [
        ["A", "", ""],
        ["1", "2", "3"],
      ],
      headerRow: false,
      align: ["center", "left", "left"],
    });
  });

  // Spec: TBL-2
  test("supports immutable cell, row, column, header, and alignment edits while preserving at least 1x1", () => {
    let t = defaultTableData(2, 2);
    t = setTableCell(t, 0, 0, "Metric");
    t = setTableCell(t, 0, 1, "Score");
    t = setTableCell(t, 1, 0, "F1");
    t = setTableCell(t, 1, 1, "94.2%");
    expect(isEmptyTable(t)).toBe(false);

    t = insertTableRow(t, 2);
    expect(t.rows.length).toBe(3);
    t = insertTableColumn(t, 2);
    expect(t.rows[0]?.length).toBe(3);
    expect(t.align).toEqual(["left", "left", "left"]);

    t = cycleTableColumnAlign(t, 1);
    expect(t.align[1]).toBe("center");
    t = cycleTableColumnAlign(t, 1);
    expect(t.align[1]).toBe("right");
    t = cycleTableColumnAlign(t, 1);
    expect(t.align[1]).toBe("left");

    t = toggleTableHeaderRow(t);
    expect(t.headerRow).toBe(false);

    t = removeTableRow(t, 2);
    t = removeTableRow(t, 1);
    expect(t.rows.length).toBe(1);
    // Cannot delete the final remaining row.
    expect(removeTableRow(t, 0).rows.length).toBe(1);

    t = removeTableColumn(t, 2);
    t = removeTableColumn(t, 1);
    expect(t.rows[0]?.length).toBe(1);
    // Cannot delete the final remaining column.
    expect(removeTableColumn(t, 0).rows[0]?.length).toBe(1);
  });

  // Spec: TBL-2, TBL-3
  test("serializes to GFM Markdown and round-trips pasted Markdown and TSV tables", () => {
    const t = normalizeTableData({
      rows: [
        ["Method", "Latency", "Notes"],
        ["**Attention**", "$O(n^2)$", "Parallel | fast\nLine 2"],
      ],
      headerRow: true,
      align: ["left", "center", "right"],
    });
    const md = tableToMarkdown(t);
    expect(md).toBe(
      [
        "| Method | Latency | Notes |",
        "| --- | :---: | ---: |",
        "| **Attention** | $O(n^2)$ | Parallel \\| fast<br>Line 2 |",
      ].join("\n"),
    );

    const parsed = parseMarkdownTable(md);
    expect(parsed).toEqual(t);
    expect(parseMarkdownTable("Just a regular paragraph\nwith two lines")).toBeNull();

    const tsv = parseTsvTable("Col A\tCol B\n1\t2\n3\t4");
    expect(tsv).toEqual({
      rows: [
        ["Col A", "Col B"],
        ["1", "2"],
        ["3", "4"],
      ],
      headerRow: true,
      align: ["left", "left"],
    });

    expect(tablePlainText(t)).toContain("Method · Latency · Notes");
  });

  // Spec: TBL-1, TBL-3, BLK-2
  test("table block round-trips cleanly between storage and editor with zero spurious saves and renders Markdown", () => {
    const pageId = "blk_01000000000000000000000001";
    const blockId = "blk_01000000000000000000000009";
    const stored: DocBlock = {
      id: blockId,
      type: "table",
      props: { headerRow: true, align: ["left", "right"] },
      content: [
        ["Model", "Params"],
        ["Tiny", "12M"],
      ],
      children: [],
    };
    const row: BlockRow = {
      id: blockId,
      type: "table",
      parentId: pageId,
      position: "a0",
      props: JSON.stringify(stored.props),
      content: JSON.stringify(stored.content),
      createdAt: "2026-12-12T00:00:00Z",
      updatedAt: "2026-12-12T00:00:00Z",
      deletedAt: null,
    };

    const editorBlocks = toEditorBlocks([stored]);
    expect(editorBlocks).toHaveLength(1);
    expect(editorBlocks[0]?.type).toBe("tableBlock");

    const back = fromEditorBlocks(
      editorBlocks.map((b) => ({
        id: b.id ?? "",
        type: b.type ?? "tableBlock",
        props: b.props ?? {},
        content: [],
        children: [],
      })),
    );
    expect(back).toEqual([stored]);

    const snap = snapshotOf(pageId, [row]);
    const plan = planSave(pageId, snap, back);
    expect(plan.writes).toEqual([]);
    expect(plan.removed).toEqual([]);

    const md = toMarkdown([stored], (id) => id);
    expect(md).toBe("| Model | Params |\n| --- | ---: |\n| Tiny | 12M |");

    expect(parseTableDataJson(encodeTableData(defaultTableData(2, 2)))?.rows.length).toBe(2);
    expect(parseTableDataJson("not json")).toBeNull();
  });
});
