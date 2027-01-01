// ---------------------------------------------------------------------------
// Inline "revisit later" style mark (`revisit`, BLK-11):
// - Typed inline with `??phrase??` (non-inclusive mark so typing right after
//   continues in plain text)
// - Toggled from the selection formatting toolbar or with `Ctrl+Shift+M` / `⌘⇧M`
//   (expanding to the word under a collapsed cursor when nothing is selected)
// - Clicked in the editor to turn into a linked page, ask the assistant, or clear.
// ---------------------------------------------------------------------------

import {
  createStyleSpec,
  type BlockNoteEditor,
  type BlockSchema,
  type InlineContentSchema,
  type StyleSchema,
} from "@blocknote/core";
import { Extension as TiptapExtension, InputRule } from "@tiptap/core";
import type { MarkType, Node as PmNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { REVISIT_INPUT_PATTERN, wordRangeAtOffset } from "../../lib/revisitModel";

export interface RevisitSpan {
  from: number;
  to: number;
  phrase: string;
  editorBlockId: string | null;
}

function enclosingEditorBlockId(doc: PmNode, pos: number): string | null {
  const clamped = Math.max(0, Math.min(doc.content.size, pos));
  const $pos = doc.resolve(clamped);
  for (let d = $pos.depth; d >= 1; d--) {
    const node = $pos.node(d);
    const id: unknown = node.attrs["id"];
    if (node.type.name === "blockContainer" && typeof id === "string" && id.length > 0) {
      return id;
    }
  }
  return null;
}

/** Finds the full contiguous `[from, to]` span of a `revisit` mark touching `pos` in the same textblock. */
export function findRevisitSpanAtPos(doc: PmNode, markType: MarkType, pos: number): RevisitSpan | null {
  if (pos < 0 || pos > doc.content.size) return null;
  const $pos = doc.resolve(pos);
  const parent = $pos.parent;
  if (!parent.isTextblock) return null;
  const blockStart = $pos.start();
  const relPos = pos - blockStart;

  const runs: { start: number; end: number; text: string; marked: boolean }[] = [];
  let cursor = 0;
  parent.forEach((child) => {
    const len = child.nodeSize;
    const text = child.isText ? (child.text ?? "") : "";
    const marked = child.isText && Boolean(markType.isInSet(child.marks));
    const prev = runs[runs.length - 1];
    if (prev && prev.marked === marked && child.isText) {
      prev.end += len;
      prev.text += text;
    } else {
      runs.push({ start: cursor, end: cursor + len, text, marked });
    }
    cursor += len;
  });

  const hit = runs.find(
    (r) => r.marked && relPos >= r.start && relPos <= r.end && r.text.trim().length > 0,
  );
  if (!hit) return null;
  return {
    from: blockStart + hit.start,
    to: blockStart + hit.end,
    phrase: hit.text.trim(),
    editorBlockId: enclosingEditorBlockId(doc, blockStart + hit.start),
  };
}

/** Applies or clears `revisit` on `tr` (supporting both selections and a collapsed cursor on a word). */
export function applyToggleRevisitToTr(tr: Transaction, markType: MarkType): boolean {
  const { from, to, empty } = tr.selection;
  if (!empty) {
    if (tr.doc.rangeHasMark(from, to, markType)) {
      tr.removeMark(from, to, markType);
    } else {
      tr.addMark(from, to, markType.create());
    }
    tr.removeStoredMark(markType);
    return true;
  }

  const existing = findRevisitSpanAtPos(tr.doc, markType, from);
  if (existing) {
    tr.removeMark(existing.from, existing.to, markType);
    tr.removeStoredMark(markType);
    return true;
  }

  const $from = tr.doc.resolve(from);
  if (!$from.parent.isTextblock) return false;
  const blockStart = $from.start();
  let plain = "";
  let canMap1To1 = true;
  $from.parent.forEach((child) => {
    if (child.isText) {
      plain += child.text ?? "";
    } else {
      // Replace inline atoms (math/links) with equal-width non-word placeholders so offsets match ProseMirror positions.
      plain += " ".repeat(child.nodeSize);
      if (child.nodeSize < 1) canMap1To1 = false;
    }
  });
  if (!canMap1To1) return false;
  const word = wordRangeAtOffset(plain, $from.parentOffset);
  if (!word) return false;
  tr.addMark(blockStart + word.start, blockStart + word.end, markType.create());
  tr.removeStoredMark(markType);
  return true;
}

const revisitInputAndShortcut = TiptapExtension.create({
  name: "revisitInputAndShortcut",
  addInputRules() {
    return [
      new InputRule({
        find: REVISIT_INPUT_PATTERN,
        handler: ({ state, range, match }) => {
          const markType = state.schema.marks["revisit"];
          const full = match[0];
          const phrase = match[1];
          if (!markType || !full || phrase === undefined) return null;
          const qIdx = full.indexOf("??");
          if (qIdx < 0) return null;
          const start = range.from + qIdx;
          const baseMarks = state.doc
            .resolve(Math.min(state.doc.content.size, start + 1))
            .marks()
            .filter((m) => m.type !== markType);
          const markedNode = state.schema.text(phrase, [...baseMarks, markType.create()]);
          state.tr.replaceWith(start, range.to, markedNode);
          state.tr.removeStoredMark(markType);
          return undefined;
        },
      }),
    ];
  },
  addKeyboardShortcuts() {
    const run = () => {
      const markType = this.editor.schema.marks["revisit"];
      if (!markType || !this.editor.isEditable) return false;
      const tr = this.editor.state.tr;
      if (!applyToggleRevisitToTr(tr, markType)) return false;
      this.editor.view.dispatch(tr);
      return true;
    };
    return {
      "Mod-Shift-m": run,
      "Mod-Shift-M": run,
    };
  },
});

// Spec: BLK-11
const baseRevisitStyleSpec = createStyleSpec(
  {
    type: "revisit",
    propSchema: "boolean",
  },
  {
    render: () => {
      const dom = document.createElement("mark");
      dom.className = "revisit-mark";
      dom.setAttribute("data-revisit", "true");
      return { dom, contentDOM: dom };
    },
    parse: (el) => (el.hasAttribute("data-revisit") ? true : undefined),
  },
  [{ key: "revisitInputAndShortcut", tiptapExtensions: [revisitInputAndShortcut] }],
);

// Non-inclusive mark: typing immediately after a marked phrase writes plain text,
// while editing characters inside the phrase keeps the mark intact.
baseRevisitStyleSpec.implementation.mark = baseRevisitStyleSpec.implementation.mark.extend({
  inclusive: false,
});

export const revisitStyleSpec = baseRevisitStyleSpec;

/** True when the current selection (or word at cursor) carries the `revisit` mark. */
export function isSelectionMarkedRevisit<
  BSchema extends BlockSchema,
  ISchema extends InlineContentSchema,
  SSchema extends StyleSchema,
>(editor: BlockNoteEditor<BSchema, ISchema, SSchema>): boolean {
  const markType = editor.pmSchema.marks["revisit"];
  if (!markType) return false;
  return editor.transact((tr) => {
    const { from, to, empty } = tr.selection;
    if (!empty) return tr.doc.rangeHasMark(from, to, markType);
    return findRevisitSpanAtPos(tr.doc, markType, from) !== null;
  });
}

/** Toggles `revisit` on the current selection or the word touching a collapsed cursor. */
export function toggleRevisitMark<
  BSchema extends BlockSchema,
  ISchema extends InlineContentSchema,
  SSchema extends StyleSchema,
>(editor: BlockNoteEditor<BSchema, ISchema, SSchema>): boolean {
  const markType = editor.pmSchema.marks["revisit"];
  if (!markType) return false;
  return editor.transact((tr) => applyToggleRevisitToTr(tr, markType));
}

/** Finds a `revisit` span at ProseMirror `pos` inside `editor`. */
export function findRevisitSpanInEditor<
  BSchema extends BlockSchema,
  ISchema extends InlineContentSchema,
  SSchema extends StyleSchema,
>(editor: BlockNoteEditor<BSchema, ISchema, SSchema>, pos: number): RevisitSpan | null {
  const markType = editor.pmSchema.marks["revisit"];
  if (!markType) return null;
  return editor.transact((tr) => findRevisitSpanAtPos(tr.doc, markType, pos));
}

/** Clears the `revisit` mark across `[from, to]`, leaving the phrase as plain prose. */
export function clearRevisitRange<
  BSchema extends BlockSchema,
  ISchema extends InlineContentSchema,
  SSchema extends StyleSchema,
>(editor: BlockNoteEditor<BSchema, ISchema, SSchema>, from: number, to: number): boolean {
  const markType = editor.pmSchema.marks["revisit"];
  if (!markType) return false;
  return editor.transact((tr) => {
    const safeFrom = Math.max(0, Math.min(tr.doc.content.size, from));
    const safeTo = Math.max(safeFrom, Math.min(tr.doc.content.size, to));
    if (safeFrom === safeTo || !tr.doc.rangeHasMark(safeFrom, safeTo, markType)) return false;
    tr.removeMark(safeFrom, safeTo, markType);
    tr.removeStoredMark(markType);
    return true;
  });
}

/** Replaces the `revisit` span `[from, to]` in place with a `pageLink` chip pointing to `targetPageId`. */
export function replaceRevisitRangeWithPageLink<
  BSchema extends BlockSchema,
  ISchema extends InlineContentSchema,
  SSchema extends StyleSchema,
>(
  editor: BlockNoteEditor<BSchema, ISchema, SSchema>,
  from: number,
  to: number,
  targetPageId: string,
): boolean {
  const linkType = editor.pmSchema.nodes["pageLink"];
  const markType = editor.pmSchema.marks["revisit"];
  if (!linkType) return false;
  return editor.transact((tr) => {
    const safeFrom = Math.max(0, Math.min(tr.doc.content.size, from));
    const safeTo = Math.max(safeFrom, Math.min(tr.doc.content.size, to));
    if (safeFrom === safeTo) return false;
    if (markType && !tr.doc.rangeHasMark(safeFrom, safeTo, markType)) return false;
    const chip = linkType.create({ pageId: targetPageId, blockId: "" });
    tr.replaceWith(safeFrom, safeTo, chip);
    if (markType) tr.removeStoredMark(markType);
    return true;
  });
}
