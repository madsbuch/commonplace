// ---------------------------------------------------------------------------
// Pure code-editing operations and undo/redo history for Lean blocks (LEAN-10).
// No DOM dependencies: operates purely on `{ text, start, end }` snapshots so
// behavior is identical across WebKitGTK, macOS WebKit, Android WebView, and
// browsers, and completely independent of ProseMirror's outer editor history.
// ---------------------------------------------------------------------------

import { abbreviationAt } from "./leanModel";

export interface TextSelection {
  text: string;
  start: number;
  end: number;
}

export type EditKind = "type" | "delete" | "atomic";

const MAX_HISTORY = 300;
const COALESCE_MS = 600;

/** Matching delimiter pairs for wrapping selections, auto-closing, and skip-over. */
const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
  '"': '"',
  "⟨": "⟩",
  "«": "»",
};

const CLOSE_TO_OPEN: Readonly<Record<string, string>> = {
  ")": "(",
  "]": "[",
  "}": "{",
  "⟩": "⟨",
  "»": "«",
};

const BRACKET_PAIRS: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "⟨": "⟩",
  "«": "»",
};

const INDENT = "  ";
const AUTO_CLOSE_AFTER = /^[\s)\]},;:⟩»]$/;
const WORD_CHAR = /^[\p{L}\p{N}_'!?]$/u;
const QUOTE_PREV_BLOCK = /^[\p{L}\p{N}_'\\]$/u;
const LEAN_INDENT_TRIGGER = /(?:^|[\s(])(?:by|where|do|then|else|with)$|(?:^|\s)(?::=|=>)$|[\[({⟨]$/;

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function normalizeSelection(s: TextSelection): TextSelection {
  const start = clamp(s.start, 0, s.text.length);
  const end = clamp(s.end, start, s.text.length);
  return { text: s.text, start, end };
}

function isEscaped(text: string, pos: number): boolean {
  let slashes = 0;
  for (let i = pos - 1; i >= 0 && text[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

function canCoalesce(
  prev: TextSelection,
  next: TextSelection,
  lastKind: EditKind | null,
  kind: EditKind,
  dt: number,
): boolean {
  if (kind === "atomic" || lastKind !== kind || dt > COALESCE_MS) return false;
  if (prev.start !== prev.end || next.start !== next.end) return false;
  if (kind === "type") {
    if (next.start !== prev.start + 1 || next.text.length !== prev.text.length + 1) return false;
    const ch = next.text[prev.start] ?? "";
    if (ch === "\n") return false;
    // Start a fresh undo step when beginning a new word after whitespace.
    const before = prev.start > 0 ? (prev.text[prev.start - 1] ?? "") : "";
    if (before !== "" && /\s/.test(before) && !/\s/.test(ch)) return false;
    return true;
  }
  // Contiguous single-character Backspace or Delete, not across newlines.
  if (next.text.length !== prev.text.length - 1) return false;
  if (next.start === prev.start - 1) {
    return prev.text[prev.start - 1] !== "\n";
  }
  if (next.start === prev.start) {
    return prev.text[prev.start] !== "\n";
  }
  return false;
}

// Spec: LEAN-10
/** Per-block undo/redo history with word-aware typing coalescing and selection restore. */
export class LeanEditHistory {
  private stack: TextSelection[];
  private index: number;
  private lastKind: EditKind | null = null;
  private lastAt = 0;

  constructor(initialText: string) {
    this.stack = [{ text: initialText, start: 0, end: 0 }];
    this.index = 0;
  }

  current(): TextSelection {
    return this.stack[this.index] ?? { text: "", start: 0, end: 0 };
  }

  canUndo(): boolean {
    return this.index > 0;
  }

  canRedo(): boolean {
    return this.index < this.stack.length - 1;
  }

  /** Updates the remembered cursor/selection on the active snapshot (no new history entry). */
  setSelection(start: number, end: number): void {
    const cur = this.current();
    this.stack[this.index] = normalizeSelection({ text: cur.text, start, end });
  }

  push(rawNext: TextSelection, kind: EditKind, now = Date.now()): void {
    const next = normalizeSelection(rawNext);
    const prev = this.current();
    if (next.text === prev.text) {
      this.stack[this.index] = next;
      return;
    }
    if (this.index < this.stack.length - 1) {
      this.stack.length = this.index + 1;
    }
    // Never overwrite stack[0] so the user can always undo back to the initial content.
    if (this.index > 0 && canCoalesce(prev, next, this.lastKind, kind, now - this.lastAt)) {
      this.stack[this.index] = next;
      this.lastAt = now;
      return;
    }
    this.stack.push(next);
    this.index = this.stack.length - 1;
    if (this.stack.length > MAX_HISTORY) {
      const overflow = this.stack.length - MAX_HISTORY;
      this.stack.splice(0, overflow);
      this.index -= overflow;
    }
    this.lastKind = kind;
    this.lastAt = now;
  }

  undo(): TextSelection | null {
    if (this.index === 0) return null;
    this.index -= 1;
    this.lastKind = null;
    return this.current();
  }

  redo(): TextSelection | null {
    if (this.index >= this.stack.length - 1) return null;
    this.index += 1;
    this.lastKind = null;
    return this.current();
  }

  /** Incorporates a remote/external text change while keeping undo coherent. */
  syncExternal(text: string): void {
    if (text === this.current().text) return;
    this.push({ text, start: 0, end: 0 }, "atomic");
  }
}

export interface KeyInput {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export interface KeyEditResult {
  next: TextSelection;
  /** Optional intermediate state (e.g., before backslash abbreviation expansion) to record in undo history. */
  beforeExpand?: TextSelection;
  /** Whether the text itself changed (false for pure cursor moves like bracket skip-over or Home). */
  changed: boolean;
}

/** Expands a backslash abbreviation right before `caret` as if `triggerChar` were typed next. */
function expandAbbreviationBefore(state: TextSelection, triggerChar: string): TextSelection | null {
  if (state.start !== state.end) return null;
  const probe = state.text.slice(0, state.start) + triggerChar;
  const hit = abbreviationAt(probe, state.start + triggerChar.length);
  if (!hit) return null;
  const nextText = state.text.slice(0, hit.from) + hit.symbol + state.text.slice(hit.to);
  const nextCaret = hit.from + hit.symbol.length;
  return { text: nextText, start: nextCaret, end: nextCaret };
}

/** The contiguous block of lines touched by `[start, end]`, as character offsets. */
function lineBlockBounds(text: string, start: number, end: number): { blockStart: number; blockEnd: number } {
  const blockStart = text.lastIndexOf("\n", start - 1) + 1;
  // If selection ends at column 0 of a subsequent line, don't include that trailing empty line.
  const effectiveEnd = end > start && text[end - 1] === "\n" ? end - 1 : end;
  const nextNl = text.indexOf("\n", effectiveEnd);
  const blockEnd = nextNl === -1 ? text.length : nextNl;
  return { blockStart, blockEnd };
}

function indentLines(state: TextSelection): TextSelection {
  const { text, start, end } = state;
  const { blockStart, blockEnd } = lineBlockBounds(text, start, end);
  const lines = text.slice(blockStart, blockEnd).split("\n");
  const indented = lines.map((l) => INDENT + l).join("\n");
  const nextText = text.slice(0, blockStart) + indented + text.slice(blockEnd);
  const nextStart = start + INDENT.length;
  const nextEnd = end + lines.length * INDENT.length;
  return { text: nextText, start: nextStart, end: nextEnd };
}

function outdentLines(state: TextSelection): TextSelection {
  const { text, start, end } = state;
  const { blockStart, blockEnd } = lineBlockBounds(text, start, end);
  const lines = text.slice(blockStart, blockEnd).split("\n");
  let firstRemoved = 0;
  let totalRemoved = 0;
  const outdented = lines.map((line, i) => {
    let remove = 0;
    if (line.startsWith(INDENT)) remove = INDENT.length;
    else if (line.startsWith(" ") || line.startsWith("\t")) remove = 1;
    if (i === 0) firstRemoved = remove;
    totalRemoved += remove;
    return line.slice(remove);
  });
  if (totalRemoved === 0) return state;
  const nextText = text.slice(0, blockStart) + outdented.join("\n") + text.slice(blockEnd);
  const nextStart = Math.max(blockStart, start - firstRemoved);
  const nextEnd = Math.max(nextStart, end - totalRemoved);
  return { text: nextText, start: nextStart, end: nextEnd };
}

function toggleComments(state: TextSelection): TextSelection {
  const { text, start, end } = state;
  const { blockStart, blockEnd } = lineBlockBounds(text, start, end);
  const lines = text.slice(blockStart, blockEnd).split("\n");
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  const targetLines = nonEmpty.length > 0 ? nonEmpty : lines;
  const allCommented = targetLines.every((l) => /^[ \t]*--/.test(l));

  let startDelta = 0;
  let totalDelta = 0;
  const updated: string[] = [];

  if (allCommented) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      const m = /^([ \t]*)(-- ?)/.exec(line);
      if (!m) {
        updated.push(line);
        continue;
      }
      const lead = m[1] ?? "";
      const marker = m[2] ?? "";
      const nextLine = lead + line.slice(lead.length + marker.length);
      updated.push(nextLine);
      if (i === 0) {
        const col = start - blockStart;
        if (col > lead.length) {
          startDelta = -Math.min(marker.length, col - lead.length);
        }
      }
      totalDelta -= marker.length;
    }
  } else {
    const minIndent =
      nonEmpty.length > 0
        ? Math.min(...nonEmpty.map((l) => (/^[ \t]*/.exec(l)?.[0] ?? "").length))
        : 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (nonEmpty.length > 0 && line.trim().length === 0) {
        updated.push(line);
        continue;
      }
      const at = Math.min(minIndent, line.length);
      const nextLine = `${line.slice(0, at)}-- ${line.slice(at)}`;
      updated.push(nextLine);
      if (i === 0) {
        const col = start - blockStart;
        if (col >= at) startDelta = 3;
      }
      totalDelta += 3;
    }
  }

  const nextText = text.slice(0, blockStart) + updated.join("\n") + text.slice(blockEnd);
  const nextStart = clamp(start + startDelta, blockStart, nextText.length);
  const nextEnd = clamp(end + totalDelta, nextStart, nextText.length);
  return { text: nextText, start: nextStart, end: nextEnd };
}

function moveLines(state: TextSelection, direction: -1 | 1): TextSelection {
  const { text, start, end } = state;
  const { blockStart, blockEnd } = lineBlockBounds(text, start, end);
  const block = text.slice(blockStart, blockEnd);
  if (direction === -1) {
    if (blockStart === 0) return state;
    const prevStart = text.lastIndexOf("\n", blockStart - 2) + 1;
    const prevLine = text.slice(prevStart, blockStart - 1);
    const nextText = text.slice(0, prevStart) + block + "\n" + prevLine + text.slice(blockEnd);
    const delta = -(prevLine.length + 1);
    return { text: nextText, start: start + delta, end: end + delta };
  }
  if (blockEnd >= text.length) return state;
  const afterStart = blockEnd + 1;
  const nextNl = text.indexOf("\n", afterStart);
  const afterEnd = nextNl === -1 ? text.length : nextNl;
  const nextLine = text.slice(afterStart, afterEnd);
  const nextText = text.slice(0, blockStart) + nextLine + "\n" + block + text.slice(afterEnd);
  const delta = nextLine.length + 1;
  return { text: nextText, start: start + delta, end: end + delta };
}

function duplicateLines(state: TextSelection, direction: -1 | 1): TextSelection {
  const { text, start, end } = state;
  const { blockStart, blockEnd } = lineBlockBounds(text, start, end);
  const block = text.slice(blockStart, blockEnd);
  const nextText = text.slice(0, blockEnd) + "\n" + block + text.slice(blockEnd);
  if (direction === -1) {
    return { text: nextText, start, end };
  }
  const shift = block.length + 1;
  return { text: nextText, start: start + shift, end: end + shift };
}

function deleteLines(state: TextSelection): TextSelection {
  const { text, start, end } = state;
  const { blockStart, blockEnd } = lineBlockBounds(text, start, end);
  if (blockEnd < text.length) {
    const nextText = text.slice(0, blockStart) + text.slice(blockEnd + 1);
    return { text: nextText, start: blockStart, end: blockStart };
  }
  if (blockStart > 0) {
    const nextText = text.slice(0, blockStart - 1);
    const prevStart = nextText.lastIndexOf("\n") + 1;
    return { text: nextText, start: prevStart, end: prevStart };
  }
  return { text: "", start: 0, end: 0 };
}

function selectWordAt(state: TextSelection): TextSelection {
  if (state.start !== state.end) return state;
  const { text, start } = state;
  let from = start;
  let to = start;
  while (from > 0 && WORD_CHAR.test(text[from - 1] ?? "")) from--;
  while (to < text.length && WORD_CHAR.test(text[to] ?? "")) to++;
  return { text, start: from, end: to };
}

function smartHome(state: TextSelection): TextSelection {
  const { text, start } = state;
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEndRaw = text.indexOf("\n", lineStart);
  const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
  const lead = /^[ \t]*/.exec(text.slice(lineStart, lineEnd))?.[0] ?? "";
  const firstNonSpace = lineStart + lead.length;
  const target = start === firstNonSpace ? lineStart : firstNonSpace;
  return { text, start: target, end: target };
}

function handleEnter(rawState: TextSelection): KeyEditResult {
  const expanded = expandAbbreviationBefore(rawState, "\n");
  const state = expanded ?? rawState;
  const { text, start, end } = state;
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const beforeOnLine = text.slice(lineStart, start);
  const indent = /^[ \t]*/.exec(beforeOnLine)?.[0] ?? "";

  // Expanding between an empty matching bracket pair puts an indented line in the middle.
  const prev = start > 0 ? (text[start - 1] ?? "") : "";
  const after = text[end] ?? "";
  if (start === end && BRACKET_PAIRS[prev] === after) {
    const middleIndent = indent + INDENT;
    const inserted = `\n${middleIndent}\n${indent}`;
    const nextText = text.slice(0, start) + inserted + text.slice(end);
    const caret = start + 1 + middleIndent.length;
    return {
      next: { text: nextText, start: caret, end: caret },
      ...(expanded ? { beforeExpand: rawState } : {}),
      changed: true,
    };
  }

  const trimmed = beforeOnLine.trimEnd();
  const isComment = trimmed.trimStart().startsWith("--");
  const extra = !isComment && LEAN_INDENT_TRIGGER.test(trimmed) ? INDENT : "";
  const nextIndent = indent + extra;
  const inserted = `\n${nextIndent}`;
  const nextText = text.slice(0, start) + inserted + text.slice(end);
  const caret = start + inserted.length;
  return {
    next: { text: nextText, start: caret, end: caret },
    ...(expanded ? { beforeExpand: rawState } : {}),
    changed: true,
  };
}

// Spec: LEAN-9, LEAN-10
/**
 * Applies a code-editing keystroke to a Lean source snapshot.
 * Returns `null` when the browser should perform its default behavior.
 */
export function applyLeanKeyEdit(rawState: TextSelection, input: KeyInput): KeyEditResult | null {
  const state = normalizeSelection(rawState);
  const mod = input.metaKey || input.ctrlKey;
  const lower = input.key.toLowerCase();

  // Line commenting: Mod+/
  if (mod && !input.altKey && !input.shiftKey && input.key === "/") {
    const next = toggleComments(state);
    return { next, changed: next.text !== state.text };
  }

  // Delete line(s): Mod+Shift+K
  if (mod && input.shiftKey && !input.altKey && lower === "k") {
    const next = deleteLines(state);
    return { next, changed: next.text !== state.text };
  }

  // Select identifier under cursor: Mod+D (when collapsed)
  if (mod && !input.shiftKey && !input.altKey && lower === "d") {
    if (state.start !== state.end) return null;
    const next = selectWordAt(state);
    return next.start !== next.end ? { next, changed: false } : null;
  }

  // Move / duplicate lines: Alt+Up/Down and Shift+Alt+Up/Down
  if (!mod && input.altKey && (input.key === "ArrowUp" || input.key === "ArrowDown")) {
    const dir: -1 | 1 = input.key === "ArrowUp" ? -1 : 1;
    const next = input.shiftKey ? duplicateLines(state, dir) : moveLines(state, dir);
    return { next, changed: next.text !== state.text };
  }

  // Tab / Shift+Tab indentation
  if (!mod && !input.altKey && input.key === "Tab") {
    if (input.shiftKey) {
      const next = outdentLines(state);
      return { next, changed: next.text !== state.text };
    }
    if (state.start !== state.end) {
      const selected = state.text.slice(state.start, state.end);
      const { blockStart, blockEnd } = lineBlockBounds(state.text, state.start, state.end);
      const fullLine = state.start === blockStart && state.end === blockEnd;
      if (selected.includes("\n") || fullLine) {
        const next = indentLines(state);
        return { next, changed: next.text !== state.text };
      }
    }
    const expanded = expandAbbreviationBefore(state, " ");
    const base = expanded ?? state;
    const nextText = base.text.slice(0, base.start) + INDENT + base.text.slice(base.end);
    const caret = base.start + INDENT.length;
    return {
      next: { text: nextText, start: caret, end: caret },
      ...(expanded ? { beforeExpand: state } : {}),
      changed: true,
    };
  }

  // Smart Enter auto-indent
  if (!mod && !input.altKey && !input.shiftKey && input.key === "Enter") {
    return handleEnter(state);
  }

  // Smart Home (collapsed or clearing selection to indentation / column 0)
  if (!mod && !input.altKey && !input.shiftKey && input.key === "Home") {
    const next = smartHome(state);
    return { next, changed: false };
  }

  // Smart Backspace on an empty matching pair: (|), [|], {|}, "|", ⟨|⟩, «|»
  if (!mod && !input.altKey && !input.shiftKey && input.key === "Backspace") {
    if (state.start === state.end && state.start > 0) {
      const prev = state.text[state.start - 1] ?? "";
      const after = state.text[state.start] ?? "";
      if (OPEN_TO_CLOSE[prev] === after && !isEscaped(state.text, state.start - 1)) {
        const nextText = state.text.slice(0, state.start - 1) + state.text.slice(state.start + 1);
        const caret = state.start - 1;
        return { next: { text: nextText, start: caret, end: caret }, changed: true };
      }
    }
    return null;
  }

  // Character keys: allow Alt/AltGraph (needed for [ ] { } on Nordic/European keyboards),
  // reject Cmd/Ctrl shortcuts (except Windows AltGr which sets ctrlKey && altKey).
  const isCharacterShortcut = !input.metaKey && (!input.ctrlKey || input.altKey);
  if (!isCharacterShortcut || input.key.length !== 1) return null;

  const ch = input.key;
  const closeForOpen = OPEN_TO_CLOSE[ch];

  // 1. Wrap non-empty selection in matching delimiters: `(`, `[`, `{`, `"`, `⟨`, `«`
  if (state.start !== state.end && closeForOpen !== undefined) {
    const wrapped = ch + state.text.slice(state.start, state.end) + closeForOpen;
    const nextText = state.text.slice(0, state.start) + wrapped + state.text.slice(state.end);
    return {
      next: { text: nextText, start: state.start + ch.length, end: state.end + ch.length },
      changed: true,
    };
  }

  if (state.start !== state.end) return null;

  // 2. Skip over an existing closing delimiter (`)`, `]`, `}`, `"`, `⟩`, `»`)
  const isClosing = ch === '"' || CLOSE_TO_OPEN[ch] !== undefined;
  if (isClosing && state.text[state.start] === ch && !(ch === '"' && isEscaped(state.text, state.start))) {
    const expanded = expandAbbreviationBefore(state, ch);
    if (expanded) {
      // Abbreviation expanded right before the existing closer: step past it too.
      const caret = expanded.start + 1;
      return {
        next: { text: expanded.text, start: caret, end: caret },
        beforeExpand: state,
        changed: true,
      };
    }
    const caret = state.start + 1;
    return { next: { text: state.text, start: caret, end: caret }, changed: false };
  }

  // 3. Auto-close an opening delimiter when followed by EOF, whitespace, or a closing delimiter
  if (closeForOpen !== undefined) {
    const expanded = expandAbbreviationBefore(state, ch);
    const base = expanded ?? state;
    const prev = base.start > 0 ? (base.text[base.start - 1] ?? "") : "";
    const after = base.text[base.start] ?? "";
    const afterOk = after === "" || AUTO_CLOSE_AFTER.test(after);
    const prevOk = ch === '"' ? prev === "" || !QUOTE_PREV_BLOCK.test(prev) : prev !== "\\";
    if (afterOk && prevOk) {
      const nextText = base.text.slice(0, base.start) + ch + closeForOpen + base.text.slice(base.start);
      const caret = base.start + ch.length;
      return {
        next: { text: nextText, start: caret, end: caret },
        ...(expanded ? { beforeExpand: state } : {}),
        changed: true,
      };
    }
  }

  return null;
}

/**
 * Classifies each character offset in `text` as code (`true`) or inside a
 * Lean comment (`-- ...` or nested `/- ... -/`) or string literal (`"..."`).
 */
function codeMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let i = 0;
  let blockDepth = 0;
  let inLineComment = false;
  let inString = false;

  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (c === "\n") inLineComment = false;
      i++;
      continue;
    }
    if (inString) {
      if (c === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (blockDepth > 0) {
      if (c === "/" && next === "-") {
        blockDepth++;
        i += 2;
        continue;
      }
      if (c === "-" && next === "/") {
        blockDepth--;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (c === "-" && next === "-") {
      inLineComment = true;
      i += 2;
      continue;
    }
    if (c === "/" && next === "-") {
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (c === '"') {
      inString = true;
      i++;
      continue;
    }
    mask[i] = 1;
    i++;
  }
  return mask;
}

// Spec: LEAN-10
/**
 * Finds the matching bracket pair `[openIndex, closeIndex]` for a bracket
 * directly before or at `caret`, ignoring comments and string literals.
 */
export function matchingBrackets(text: string, caret: number): [number, number] | null {
  if (text.length === 0 || caret < 0 || caret > text.length) return null;
  const mask = codeMask(text);
  const candidates = [caret - 1, caret].filter((p) => p >= 0 && p < text.length && mask[p] === 1);

  for (const pos of candidates) {
    const ch = text[pos] ?? "";
    const close = BRACKET_PAIRS[ch];
    if (close !== undefined) {
      let depth = 0;
      for (let i = pos; i < text.length; i++) {
        if (mask[i] !== 1) continue;
        if (text[i] === ch) depth++;
        else if (text[i] === close) {
          depth--;
          if (depth === 0) return [pos, i];
        }
      }
      continue;
    }
    const open = CLOSE_TO_OPEN[ch];
    if (open !== undefined) {
      let depth = 0;
      for (let i = pos; i >= 0; i--) {
        if (mask[i] !== 1) continue;
        if (text[i] === ch) depth++;
        else if (text[i] === open) {
          depth--;
          if (depth === 0) return [i, pos];
        }
      }
      continue;
    }
  }
  return null;
}
