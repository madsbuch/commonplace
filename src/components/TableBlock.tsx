// ---------------------------------------------------------------------------
// A structured Table block in the editor (TBL-1, TBL-2, TBL-3): crisp
// assistive borders, optional header row, per-column alignment, keyboard
// navigation (Tab / Shift+Tab / Enter / Shift+Enter / Arrow keys), inline
// Markdown & KaTeX rendering in cells, and Markdown/TSV paste support.
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState } from "react";
import { parseTableDataJson } from "../lib/schemas";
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
  tableColumnCount,
  toggleTableHeaderRow,
  type TableAlign,
  type TableData,
} from "../lib/tableModel";
import { Markdown } from "./Markdown";

const ALIGN_LABELS: Record<TableAlign, string> = {
  left: "Left",
  center: "Center",
  right: "Right",
};

function decodeTableProp(raw: string): TableData {
  const parsed = parseTableDataJson(raw);
  return parsed ? normalizeTableData(parsed) : defaultTableData();
}

/** Preserves intentional `Shift+Enter` newlines inside Markdown cell display. */
function cellMarkdown(text: string): string {
  return text.replace(/\n/g, "  \n");
}

function mergePastedGrid(base: TableData, pasted: TableData, startRow: number, startCol: number): TableData {
  const neededRows = startRow + pasted.rows.length;
  const neededCols = startCol + tableColumnCount(pasted);
  let next = normalizeTableData(base);
  while (next.rows.length < neededRows) next = insertTableRow(next, next.rows.length);
  while (tableColumnCount(next) < neededCols) next = insertTableColumn(next, tableColumnCount(next));
  for (let r = 0; r < pasted.rows.length; r++) {
    const srcRow = pasted.rows[r] ?? [];
    for (let c = 0; c < srcRow.length; c++) {
      next = setTableCell(next, startRow + r, startCol + c, srcRow[c] ?? "");
    }
  }
  return next;
}

// Spec: TBL-1, TBL-2
export function TableBlock(props: {
  dataJson: string;
  editable: boolean;
  onChange: (dataJson: string) => void;
}) {
  const { dataJson, editable, onChange } = props;
  const [data, setData] = useState<TableData>(() => decodeTableProp(dataJson));
  const [active, setActive] = useState<{ r: number; c: number } | null>(null);
  const lastEmittedRef = useRef<string>(encodeTableData(data));
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const blockRef = useRef<HTMLDivElement | null>(null);

  // Follow external updates (sync, undo/redo) without clobbering local edits.
  useEffect(() => {
    const incoming = decodeTableProp(dataJson);
    const encoded = encodeTableData(incoming);
    if (encoded === lastEmittedRef.current) return;
    lastEmittedRef.current = encoded;
    setData(incoming);
  }, [dataJson]);

  useEffect(() => {
    if (!editable) setActive(null);
  }, [editable]);

  // Focus the active cell's textarea cleanly whenever `active` moves.
  useEffect(() => {
    if (!active || !editable) return;
    const el = areaRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, [active, editable]);

  const commit = (next: TableData) => {
    const norm = normalizeTableData(next);
    const encoded = encodeTableData(norm);
    lastEmittedRef.current = encoded;
    setData(norm);
    onChange(encoded);
  };

  const rows = data.rows;
  const colCount = tableColumnCount(data);
  const empty = isEmptyTable(data);
  const activeRow = active ? Math.min(active.r, rows.length - 1) : rows.length - 1;
  const activeCol = active ? Math.min(active.c, colCount - 1) : 0;
  const currentAlign: TableAlign = data.align[activeCol] ?? "left";

  const focusCell = (r: number, c: number) => {
    if (!editable) return;
    setActive({
      r: Math.max(0, Math.min(rows.length - 1, r)),
      c: Math.max(0, Math.min(colCount - 1, c)),
    });
  };

  const handleAddRow = (at?: number) => {
    const insertAt = at ?? (active ? active.r + 1 : rows.length);
    const next = insertTableRow(data, insertAt);
    commit(next);
    setActive({ r: insertAt, c: 0 });
  };

  const handleRemoveRow = () => {
    if (rows.length <= 1) return;
    const target = active ? active.r : rows.length - 1;
    const next = removeTableRow(data, target);
    commit(next);
    if (active) setActive({ r: Math.min(target, next.rows.length - 1), c: active.c });
  };

  const handleAddCol = (at?: number) => {
    const insertAt = at ?? (active ? active.c + 1 : colCount);
    const next = insertTableColumn(data, insertAt);
    commit(next);
    setActive({ r: active ? active.r : 0, c: insertAt });
  };

  const handleRemoveCol = () => {
    if (colCount <= 1) return;
    const target = active ? active.c : colCount - 1;
    const next = removeTableColumn(data, target);
    commit(next);
    if (active) setActive({ r: active.r, c: Math.min(target, tableColumnCount(next) - 1) });
  };

  const handleCellKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>, r: number, c: number) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      setActive(null);
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      if (e.shiftKey) {
        if (c > 0) setActive({ r, c: c - 1 });
        else if (r > 0) setActive({ r: r - 1, c: colCount - 1 });
      } else if (c + 1 < colCount) {
        setActive({ r, c: c + 1 });
      } else if (r + 1 < rows.length) {
        setActive({ r: r + 1, c: 0 });
      } else {
        const next = insertTableRow(data, rows.length);
        commit(next);
        setActive({ r: rows.length, c: 0 });
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (r + 1 < rows.length) {
        setActive({ r: r + 1, c });
      } else {
        const next = insertTableRow(data, rows.length);
        commit(next);
        setActive({ r: rows.length, c });
      }
      return;
    }
    const el = e.currentTarget;
    if (e.key === "ArrowUp" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const before = el.value.slice(0, el.selectionStart);
      if (!before.includes("\n") && r > 0) {
        e.preventDefault();
        setActive({ r: r - 1, c });
      }
    } else if (e.key === "ArrowDown" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const after = el.value.slice(el.selectionEnd);
      if (!after.includes("\n") && r + 1 < rows.length) {
        e.preventDefault();
        setActive({ r: r + 1, c });
      }
    }
  };

  const handleCellPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>, r: number, c: number) => {
    const raw = e.clipboardData.getData("text/plain");
    if (!raw) return;
    const parsedMd = parseMarkdownTable(raw);
    const parsed = parsedMd ?? parseTsvTable(raw);
    if (!parsed) return;
    e.preventDefault();
    e.stopPropagation();
    if (empty) {
      commit(parsed);
      setActive({ r: 0, c: 0 });
    } else {
      commit(mergePastedGrid(data, parsed, r, c));
    }
  };

  const renderCell = (value: string, r: number, c: number, isHeader: boolean) => {
    const align: TableAlign = data.align[c] ?? "left";
    const isActive = editable && active?.r === r && active?.c === c;
    const CellTag = isHeader ? "th" : "td";
    const placeholder = empty && r === 0 ? (isHeader ? `Column ${c + 1}` : "Cell") : "";

    return (
      <CellTag
        key={c}
        className={isActive ? "table-block-cell active" : "table-block-cell"}
        style={{ textAlign: align }}
        onClick={() => {
          if (editable && !isActive) focusCell(r, c);
        }}
      >
        {isActive ? (
          <div className="table-cell-edit" data-value={value ? `${value} ` : " "}>
            <textarea
              ref={areaRef}
              className="table-cell-input"
              rows={1}
              value={value}
              placeholder={placeholder}
              style={{ textAlign: align }}
              aria-label={isHeader ? `Header column ${c + 1}` : `Row ${r + 1}, column ${c + 1}`}
              onChange={(e) => commit(setTableCell(data, r, c, e.currentTarget.value))}
              onKeyDown={(e) => handleCellKeyDown(e, r, c)}
              onPaste={(e) => handleCellPaste(e, r, c)}
              onBlur={(e) => {
                const nextTarget = e.relatedTarget;
                if (nextTarget instanceof Node && blockRef.current?.contains(nextTarget)) return;
                setActive(null);
              }}
            />
          </div>
        ) : (
          <div
            className={value.trim() ? "table-cell-view" : "table-cell-view empty"}
            tabIndex={editable ? 0 : undefined}
            role={editable ? "textbox" : undefined}
            aria-label={isHeader ? `Header column ${c + 1}` : `Row ${r + 1}, column ${c + 1}`}
            onFocus={() => {
              if (editable) focusCell(r, c);
            }}
          >
            {value.trim() ? (
              <Markdown text={cellMarkdown(value)} />
            ) : (
              <span className="table-cell-placeholder">{placeholder || "\u00a0"}</span>
            )}
          </div>
        )}
      </CellTag>
    );
  };

  const headRow = data.headerRow ? rows[0] : null;
  const bodyRows = data.headerRow ? rows.slice(1) : rows;
  const bodyOffset = data.headerRow ? 1 : 0;

  return (
    <div
      ref={blockRef}
      className={active ? "table-block focused" : "table-block"}
      contentEditable={false}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {editable ? (
        <div className="table-block-bar" role="toolbar" aria-label="Table controls">
          <div className="table-block-bar-group">
            <button
              type="button"
              className="table-bar-btn"
              aria-pressed={data.headerRow}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => commit(toggleTableHeaderRow(data))}
            >
              Header
            </button>
            <button
              type="button"
              className="table-bar-btn"
              title="Cycle alignment for the active column"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => commit(cycleTableColumnAlign(data, activeCol))}
            >
              Align: {ALIGN_LABELS[currentAlign]}
            </button>
          </div>
          <div className="table-block-bar-group">
            <button
              type="button"
              className="table-bar-btn"
              title="Insert row below"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleAddRow()}
            >
              + Row
            </button>
            <button
              type="button"
              className="table-bar-btn"
              title="Remove current row"
              disabled={rows.length <= 1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleRemoveRow}
            >
              − Row
            </button>
            <button
              type="button"
              className="table-bar-btn"
              title="Insert column to the right"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleAddCol()}
            >
              + Col
            </button>
            <button
              type="button"
              className="table-bar-btn"
              title="Remove current column"
              disabled={colCount <= 1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleRemoveCol}
            >
              − Col
            </button>
          </div>
          <span className="table-block-dim" aria-hidden>
            {rows.length}×{colCount}
            {active ? ` · R${activeRow + 1}C${activeCol + 1}` : ""}
          </span>
        </div>
      ) : null}

      <div className="table-block-stage">
        <div className="table-block-scroll">
          <table className="table-block-grid">
            {headRow ? (
              <thead>
                <tr>{headRow.map((cell, c) => renderCell(cell, 0, c, true))}</tr>
              </thead>
            ) : null}
            {bodyRows.length > 0 ? (
              <tbody>
                {bodyRows.map((row, idx) => (
                  <tr key={idx + bodyOffset}>
                    {row.map((cell, c) => renderCell(cell, idx + bodyOffset, c, false))}
                  </tr>
                ))}
              </tbody>
            ) : null}
          </table>
        </div>
        {editable ? (
          <button
            type="button"
            className="table-edge-add-col"
            aria-label="Add column"
            title="Add column"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => handleAddCol(colCount)}
          >
            +
          </button>
        ) : null}
      </div>

      {editable ? (
        <button
          type="button"
          className="table-edge-add-row"
          aria-label="Add row"
          title="Add row"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => handleAddRow(rows.length)}
        >
          + Add row
        </button>
      ) : null}
    </div>
  );
}
