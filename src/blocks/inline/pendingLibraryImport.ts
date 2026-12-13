// ---------------------------------------------------------------------------
// Transient ProseMirror position tracker & inline loading pill for adding
// library items straight from a page (LNK-7).
//
// Because pending pills are ProseMirror widget decorations rather than document
// nodes, they are never saved to SQLite or synced to other devices. Their
// position maps automatically through `tr.mapping` while the author keeps
// typing, so when an arXiv paper, web post, or PDF finishes importing, the real
// `libraryLink` inline chip lands at the exact spot it was requested.
// ---------------------------------------------------------------------------

import { createExtension, type BlockNoteEditor } from "@blocknote/core";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { LIBRARY_LINK } from "../../lib/bookModel";
import { fieldsOf } from "../../lib/guards";
import type { BookSchema } from "../index";

type BookEditor = BlockNoteEditor<
  BookSchema["blockSchema"],
  BookSchema["inlineContentSchema"],
  BookSchema["styleSchema"]
>;

interface PendingEntry {
  id: string;
  pos: number;
  label: string;
  visible: boolean;
  appendAtEnd?: boolean;
}

interface PendingState {
  entries: readonly PendingEntry[];
  decorations: DecorationSet;
}

type PendingAction =
  | { type: "add"; entry: PendingEntry }
  | { type: "update"; id: string; label: string }
  | { type: "remove"; id: string };

const PENDING_LIBRARY_KEY = new PluginKey<PendingState>("pendingLibraryImport");

let nextToken = 1;

function isPendingEntry(x: unknown): x is PendingEntry {
  const f = fieldsOf(x);
  return (
    f !== null &&
    typeof f["id"] === "string" &&
    typeof f["pos"] === "number" &&
    typeof f["label"] === "string" &&
    typeof f["visible"] === "boolean" &&
    (f["appendAtEnd"] === undefined || typeof f["appendAtEnd"] === "boolean")
  );
}

function isPendingAction(x: unknown): x is PendingAction {
  const f = fieldsOf(x);
  if (!f) return false;
  if (f["type"] === "add") return isPendingEntry(f["entry"]);
  if (f["type"] === "update") return typeof f["id"] === "string" && typeof f["label"] === "string";
  if (f["type"] === "remove") return typeof f["id"] === "string";
  return false;
}

function buildDecorations(
  doc: Parameters<typeof DecorationSet.create>[0],
  entries: readonly PendingEntry[],
): DecorationSet {
  const widgets: Decoration[] = [];
  for (const entry of entries) {
    if (!entry.visible) continue;
    const pos = Math.max(0, Math.min(doc.content.size, entry.pos));
    widgets.push(
      Decoration.widget(
        pos,
        () => {
          const el = document.createElement("span");
          el.className = "library-link library-link-pending";
          el.contentEditable = "false";
          el.setAttribute("aria-live", "polite");
          const spin = document.createElement("span");
          spin.className = "spinner";
          spin.setAttribute("aria-hidden", "true");
          el.append(spin, document.createTextNode(` ${entry.label}`));
          return el;
        },
        // side: -1 draws the pill to the left of a cursor sitting at `pos`,
        // matching left-biased mapping so typing continues naturally after it.
        { key: `${entry.id}:${entry.label}`, side: -1 },
      ),
    );
  }
  return DecorationSet.create(doc, widgets);
}

// Spec: LNK-7
/** BlockNote extension hosting the transient pending-library-import decorations. */
export const pendingLibraryImportExtension = createExtension(() => ({
  key: "pendingLibraryImport",
  prosemirrorPlugins: [
    new Plugin<PendingState>({
      key: PENDING_LIBRARY_KEY,
      state: {
        init: () => ({
          entries: [],
          decorations: DecorationSet.empty,
        }),
        apply: (tr, prev) => {
          const rawMeta: unknown = tr.getMeta(PENDING_LIBRARY_KEY);
          const action = isPendingAction(rawMeta) ? rawMeta : null;
          if (!tr.docChanged && action === null) return prev;

          const size = tr.doc.content.size;
          let entries: PendingEntry[] = prev.entries.map((entry) => ({
            ...entry,
            pos: Math.max(0, Math.min(size, tr.mapping.map(entry.pos, -1))),
          }));

          if (action !== null) {
            if (action.type === "add") {
              entries = [
                ...entries.filter((e) => e.id !== action.entry.id),
                {
                  ...action.entry,
                  pos: Math.max(0, Math.min(size, action.entry.pos)),
                },
              ];
            } else if (action.type === "update") {
              entries = entries.map((e) => (e.id === action.id ? { ...e, label: action.label } : e));
            } else {
              entries = entries.filter((e) => e.id !== action.id);
            }
          }

          return {
            entries,
            decorations: buildDecorations(tr.doc, entries),
          };
        },
      },
      props: {
        decorations: (state) => PENDING_LIBRARY_KEY.getState(state)?.decorations ?? DecorationSet.empty,
      },
    }),
  ],
}));

/** Whether `pos` sits inside an editable inline-content block (not code). */
function canInsertInlineAt(doc: BookEditor["prosemirrorState"]["doc"], pos: number): boolean {
  const clamped = Math.max(0, Math.min(doc.content.size, pos));
  const $pos = doc.resolve(clamped);
  return $pos.parent.inlineContent && $pos.parent.type.spec.code !== true;
}

/**
 * Records a tracked position in `editor` (optionally showing an inline pending
 * pill) and returns its token id.
 */
export function beginPendingLibraryImport(
  editor: BookEditor,
  opts: { pos?: number; label?: string; visible: boolean; appendAtEnd?: boolean },
): string {
  const id = `pending-lib-${nextToken++}`;
  editor.transact((tr) => {
    const pos = opts.pos ?? tr.selection.from;
    const action: PendingAction = {
      type: "add",
      entry: {
        id,
        pos,
        label: opts.label ?? "Adding to library…",
        visible: opts.visible,
        ...(opts.appendAtEnd ? { appendAtEnd: true } : {}),
      },
    };
    tr.setMeta(PENDING_LIBRARY_KEY, action);
    tr.setMeta("addToHistory", false);
  });
  return id;
}

/** Updates the live step label of a pending inline import pill. */
export function updatePendingLibraryImport(editor: BookEditor, id: string, label: string): void {
  editor.transact((tr) => {
    const action: PendingAction = { type: "update", id, label };
    tr.setMeta(PENDING_LIBRARY_KEY, action);
    tr.setMeta("addToHistory", false);
  });
}

/** Removes a pending import marker without inserting any links (e.g. on cancel or error). */
export function cancelPendingLibraryImport(editor: BookEditor, id: string): void {
  editor.transact((tr) => {
    const action: PendingAction = { type: "remove", id };
    tr.setMeta(PENDING_LIBRARY_KEY, action);
    tr.setMeta("addToHistory", false);
  });
}

/**
 * Removes the pending marker `id` and inserts inline `libraryLink` chips for
 * `itemIds` at its mapped position (or appends a new paragraph block when the
 * position isn't inside an inline prose block).
 */
export function finishPendingLibraryImport(
  editor: BookEditor,
  id: string,
  itemIds: readonly string[],
  opts: { moveSelectionAfter?: boolean } = {},
): boolean {
  if (itemIds.length === 0) {
    cancelPendingLibraryImport(editor, id);
    return false;
  }

  // Read plugin state BEFORE `editor.transact`: BlockNote forbids accessing
  // `editor.prosemirrorState` while a transaction is active.
  const pluginState = PENDING_LIBRARY_KEY.getState(editor.prosemirrorState);
  const entry = pluginState?.entries.find((e) => e.id === id);
  const appendAtEnd = entry?.appendAtEnd === true;

  let insertedInline = false;

  editor.transact((tr) => {
    const removeAction: PendingAction = { type: "remove", id };
    tr.setMeta(PENDING_LIBRARY_KEY, removeAction);

    if (appendAtEnd) return;

    const targetPos = entry ? Math.max(0, Math.min(tr.doc.content.size, entry.pos)) : tr.selection.from;
    const linkType = tr.doc.type.schema.nodes[LIBRARY_LINK];
    if (!linkType || !canInsertInlineAt(tr.doc, targetPos)) {
      return;
    }

    const nextChar = tr.doc.textBetween(targetPos, Math.min(tr.doc.content.size, targetPos + 1));
    const trailingSpace = nextChar !== " ";
    const nodes = itemIds.flatMap((itemId, idx) => {
      const chip = linkType.create({ itemId });
      const needSpace = idx < itemIds.length - 1 || trailingSpace;
      return needSpace ? [chip, tr.doc.type.schema.text(" ")] : [chip];
    });
    const insertedSize = nodes.reduce((sum, n) => sum + n.nodeSize, 0);
    const cursorWasHere = tr.selection.empty && tr.selection.from === targetPos;

    tr.insert(targetPos, nodes);
    if (opts.moveSelectionAfter === true || cursorWasHere) {
      const after = Math.min(tr.doc.content.size, targetPos + insertedSize);
      tr.setSelection(TextSelection.create(tr.doc, after));
    }
    insertedInline = true;
  });

  if (insertedInline) return true;

  // Fallback when the saved position wasn't inside an inline prose block (e.g.
  // code block, image block, or triggered from the page menu before focusing).
  const content = itemIds.flatMap((itemId) => [
    { type: "libraryLink" as const, props: { itemId } },
    " ",
  ]);
  const anchor = appendAtEnd
    ? editor.document[editor.document.length - 1]
    : (() => {
        try {
          return editor.getTextCursorPosition().block;
        } catch {
          return editor.document[editor.document.length - 1];
        }
      })();
  if (anchor) {
    const empty =
      anchor.type === "paragraph" && Array.isArray(anchor.content) && anchor.content.length === 0;
    const [inserted] = empty
      ? editor.replaceBlocks([anchor], [{ type: "paragraph", content }]).insertedBlocks
      : editor.insertBlocks([{ type: "paragraph", content }], anchor, "after");
    if (inserted && opts.moveSelectionAfter === true) {
      editor.setTextCursorPosition(inserted.id, "end");
    }
    return true;
  }
  return false;
}
