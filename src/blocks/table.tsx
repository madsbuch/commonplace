import { createReactBlockSpec } from "@blocknote/react";
import { TableBlock } from "../components/TableBlock";
import { parseTableDataJson } from "../lib/schemas";
import { defaultTableData, encodeTableData, normalizeTableData, normalizeTablePropsAndContent } from "../lib/tableModel";
import type { BlockType } from "./types";

// Spec: TBL-1, TBL-2, TBL-3, BLK-2
/**
 * A structured Table block: stored in SQLite `blocks` as `type = "table"`,
 * `props = { headerRow, align }`, and `content = string[][]` (cells). Held in
 * BlockNote as `"tableBlock"` with `content: "none"` and JSON-encoded `data`
 * prop so it never collides with BlockNote's built-in table node.
 */
export const tableBlockSpec = createReactBlockSpec(
  {
    type: "tableBlock",
    propSchema: {
      data: { default: "" },
    },
    content: "none",
  },
  {
    render: ({ block, editor }) => (
      <TableBlock
        dataJson={block.props.data}
        editable={editor.isEditable}
        onChange={(data) => editor.updateBlock(block.id, { props: { data } })}
      />
    ),
  },
);

export const table: BlockType = {
  stored: "table",
  editorTypes: ["tableBlock"],
  toEditor: (b) => ({
    type: "tableBlock",
    props: { data: encodeTableData(normalizeTablePropsAndContent(b.props, b.content)) },
    content: undefined,
  }),
  fromEditor: (b) => {
    const raw = typeof b.props["data"] === "string" ? b.props["data"] : "";
    const parsed = parseTableDataJson(raw);
    const norm = parsed ? normalizeTableData(parsed) : defaultTableData();
    return {
      type: "table",
      props: { headerRow: norm.headerRow, align: norm.align },
      content: norm.rows,
    };
  },
};
