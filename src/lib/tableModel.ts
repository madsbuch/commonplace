// ---------------------------------------------------------------------------
// Pure model helpers for Table blocks (TBL-1, TBL-2, TBL-3): normalization,
// immutable row/column editing, GFM Markdown serialization & parsing, and TSV
// spreadsheet paste support. Kept free of DOM/Tauri imports for unit testing.
// ---------------------------------------------------------------------------

export const TABLE_ALIGNS = ["left", "center", "right"] as const;
export type TableAlign = (typeof TABLE_ALIGNS)[number];

export interface TableData {
  rows: string[][];
  headerRow: boolean;
  align: TableAlign[];
}

export const DEFAULT_TABLE_ROWS = 3;
export const DEFAULT_TABLE_COLS = 3;

export function isTableAlign(value: unknown): value is TableAlign {
  return value === "left" || value === "center" || value === "right";
}

function emptyRow(cols: number): string[] {
  return Array.from({ length: cols }, () => "");
}

// Spec: TBL-1
/** Creates a fresh blank table (defaults to 3×3 with a header row). */
export function defaultTableData(rowCount = DEFAULT_TABLE_ROWS, colCount = DEFAULT_TABLE_COLS): TableData {
  const r = Math.max(1, Math.round(rowCount));
  const c = Math.max(1, Math.round(colCount));
  return {
    rows: Array.from({ length: r }, () => emptyRow(c)),
    headerRow: true,
    align: Array.from({ length: c }, () => "left"),
  };
}

/** Ensures a table is rectangular (at least 1×1) with valid column alignments. */
export function normalizeTableData(input?: {
  rows?: readonly (readonly string[])[];
  headerRow?: boolean;
  align?: readonly unknown[];
} | null): TableData {
  const rawRows = input?.rows && input.rows.length > 0 ? input.rows : [[]];
  const rawAlign = input?.align ?? [];
  const colCount = Math.max(
    1,
    rawAlign.length,
    ...rawRows.map((r) => r.length),
  );
  const rows = rawRows.map((r) =>
    Array.from({ length: colCount }, (_, c) => {
      const v = r[c];
      return typeof v === "string" ? v : "";
    }),
  );
  const align: TableAlign[] = Array.from({ length: colCount }, (_, c) => {
    const a = rawAlign[c];
    return isTableAlign(a) ? a : "left";
  });
  return {
    rows,
    headerRow: typeof input?.headerRow === "boolean" ? input.headerRow : true,
    align,
  };
}

/** Normalizes a stored `table` block's `props` and `content` into `TableData`. */
export function normalizeTablePropsAndContent(props: Record<string, unknown>, content: unknown): TableData {
  const rows: string[][] = [];
  if (Array.isArray(content)) {
    for (const row of content) {
      if (Array.isArray(row)) {
        rows.push(row.map((cell) => (typeof cell === "string" ? cell : "")));
      }
    }
  }
  const headerRow = typeof props["headerRow"] === "boolean" ? props["headerRow"] : true;
  const align = Array.isArray(props["align"]) ? props["align"] : [];
  if (rows.length === 0) {
    return normalizeTableData({ rows: defaultTableData().rows, headerRow, align });
  }
  return normalizeTableData({ rows, headerRow, align });
}

/** Encodes normalized `TableData` for BlockNote's string prop. */
export function encodeTableData(data: TableData): string {
  return JSON.stringify(normalizeTableData(data));
}

export function tableColumnCount(data: TableData): number {
  return data.rows[0]?.length ?? Math.max(1, data.align.length);
}

export function isEmptyTable(data: TableData): boolean {
  return data.rows.every((r) => r.every((cell) => cell.trim() === ""));
}

// Spec: TBL-2
export function setTableCell(data: TableData, row: number, col: number, value: string): TableData {
  const norm = normalizeTableData(data);
  if (row < 0 || row >= norm.rows.length || col < 0 || col >= tableColumnCount(norm)) return norm;
  if (norm.rows[row]?.[col] === value) return norm;
  const rows = norm.rows.map((r, ri) => (ri === row ? r.map((cell, ci) => (ci === col ? value : cell)) : r));
  return { ...norm, rows };
}

// Spec: TBL-2
export function insertTableRow(data: TableData, at: number): TableData {
  const norm = normalizeTableData(data);
  const cols = tableColumnCount(norm);
  const idx = Math.max(0, Math.min(norm.rows.length, at));
  const rows = [...norm.rows.slice(0, idx), emptyRow(cols), ...norm.rows.slice(idx)];
  return { ...norm, rows };
}

// Spec: TBL-2
export function removeTableRow(data: TableData, at: number): TableData {
  const norm = normalizeTableData(data);
  if (norm.rows.length <= 1 || at < 0 || at >= norm.rows.length) return norm;
  const rows = norm.rows.filter((_, ri) => ri !== at);
  return { ...norm, rows };
}

// Spec: TBL-2
export function insertTableColumn(data: TableData, at: number): TableData {
  const norm = normalizeTableData(data);
  const cols = tableColumnCount(norm);
  const idx = Math.max(0, Math.min(cols, at));
  const rows = norm.rows.map((r) => [...r.slice(0, idx), "", ...r.slice(idx)]);
  const align: TableAlign[] = [...norm.align.slice(0, idx), "left", ...norm.align.slice(idx)];
  return { ...norm, rows, align };
}

// Spec: TBL-2
export function removeTableColumn(data: TableData, at: number): TableData {
  const norm = normalizeTableData(data);
  const cols = tableColumnCount(norm);
  if (cols <= 1 || at < 0 || at >= cols) return norm;
  const rows = norm.rows.map((r) => r.filter((_, ci) => ci !== at));
  const align = norm.align.filter((_, ci) => ci !== at);
  return { ...norm, rows, align };
}

// Spec: TBL-2
export function toggleTableHeaderRow(data: TableData): TableData {
  const norm = normalizeTableData(data);
  return { ...norm, headerRow: !norm.headerRow };
}

// Spec: TBL-2
export function cycleTableColumnAlign(data: TableData, col: number): TableData {
  const norm = normalizeTableData(data);
  if (col < 0 || col >= norm.align.length) return norm;
  const cur = norm.align[col] ?? "left";
  const next: TableAlign = cur === "left" ? "center" : cur === "center" ? "right" : "left";
  const align = norm.align.map((a, i) => (i === col ? next : a));
  return { ...norm, align };
}

function escapeCell(cell: string): string {
  return cell
    .replace(/\r\n?/g, "\n")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, "<br>");
}

function unescapeCell(cell: string): string {
  return cell
    .trim()
    .replace(/\\\|/g, "|")
    .replace(/<br\s*\/?>/gi, "\n");
}

function alignSeparator(a: TableAlign): string {
  if (a === "center") return ":---:";
  if (a === "right") return "---:";
  return "---";
}

// Spec: TBL-3
/** Serializes a table block to a standard GitHub-Flavored Markdown table. */
export function tableToMarkdown(data: TableData, indent = ""): string {
  const norm = normalizeTableData(data);
  const cols = tableColumnCount(norm);
  const formatRow = (cells: readonly string[]) =>
    `${indent}| ${cells.map((c) => escapeCell(c)).join(" | ")} |`;
  const sep = `${indent}| ${norm.align.map(alignSeparator).join(" | ")} |`;

  if (norm.headerRow) {
    const [head, ...body] = norm.rows;
    const lines = [formatRow(head ?? emptyRow(cols)), sep, ...body.map(formatRow)];
    return lines.join("\n");
  }
  const lines = [formatRow(emptyRow(cols)), sep, ...norm.rows.map(formatRow)];
  return lines.join("\n");
}

/** Compact plain-text summary of a table's cells (for link snippets / search). */
export function tablePlainText(data: TableData): string {
  const norm = normalizeTableData(data);
  return norm.rows
    .flatMap((r) => r.map((c) => c.replace(/\s+/g, " ").trim()).filter(Boolean))
    .join(" · ");
}

function splitMarkdownRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  let inner = trimmed;
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|") && !inner.endsWith("\\|")) inner = inner.slice(0, -1);

  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && inner[i + 1] === "|") {
      cur += "\\|";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(cur);
      cur = "";
      continue;
    }
    cur += ch ?? "";
  }
  cells.push(cur);
  return cells;
}

function parseDelimiterRow(line: string): TableAlign[] | null {
  const cells = splitMarkdownRow(line);
  if (!cells || cells.length === 0) return null;
  const aligns: TableAlign[] = [];
  for (const raw of cells) {
    const t = raw.trim();
    if (!/^:?-{3,}:?$/.test(t)) return null;
    const left = t.startsWith(":");
    const right = t.endsWith(":");
    if (left && right) aligns.push("center");
    else if (right) aligns.push("right");
    else aligns.push("left");
  }
  return aligns;
}

// Spec: TBL-2
/**
 * Parses a pasted GitHub-Flavored Markdown table into `TableData`, or returns
 * `null` if the clipboard text is not a clean Markdown table.
 */
export function parseMarkdownTable(text: string): TableData | null {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length < 2) return null;

  const headerLine = lines[0];
  const delimLine = lines[1];
  if (!headerLine || !delimLine) return null;

  const align = parseDelimiterRow(delimLine);
  if (!align) return null;

  const headerCells = splitMarkdownRow(headerLine);
  if (!headerCells || headerCells.length !== align.length) return null;
  if (align.length === 1 && !(headerLine.startsWith("|") && headerLine.endsWith("|"))) return null;

  const bodyRows: string[][] = [];
  for (let i = 2; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cells = splitMarkdownRow(line);
    if (!cells) return null;
    bodyRows.push(cells.map(unescapeCell));
  }

  const head = headerCells.map(unescapeCell);
  const headerEmpty = head.every((c) => c === "");
  if (headerEmpty && bodyRows.length > 0) {
    return normalizeTableData({ rows: bodyRows, headerRow: false, align });
  }
  return normalizeTableData({ rows: [head, ...bodyRows], headerRow: true, align });
}

// Spec: TBL-2
/** Parses tab-separated spreadsheet data (at least 2 columns) into `TableData`. */
export function parseTsvTable(text: string): TableData | null {
  const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!normalized.includes("\t")) return null;
  const lines = normalized.split("\n");
  if (lines.length === 0) return null;
  const rows = lines.map((line) => line.split("\t").map((cell) => cell.trim()));
  const maxCols = Math.max(...rows.map((r) => r.length));
  if (maxCols < 2) return null;
  return normalizeTableData({ rows, headerRow: rows.length >= 2 });
}
