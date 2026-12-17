import { createExtension } from "@blocknote/core";
import { SuggestionMenu } from "@blocknote/core/extensions";
import { createReactBlockSpec } from "@blocknote/react";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { ChecklistBlock } from "../components/ChecklistBlock";
import {
  CHECKLIST_CHECKED_INPUT_RULE,
  CHECKLIST_UNCHECKED_INPUT_RULE,
  isChecklistChecked,
  isChecklistPrefixBeforeConvert,
  shouldConvertToChecklist,
} from "../lib/checklistModel";
import { fieldsOf } from "../lib/guards";
import { without, type BlockType } from "./types";

const CHECKLIST_SWALLOW_KEY = new PluginKey<boolean>("checklist-swallow-trailing-space");

// Spec: CHK-2
/**
 * Ignores a single space typed immediately after `[]`, `[ ]`, or `[x]` converts
 * a block into a checklist item, so both `[]Buy milk` and `[] Buy milk` leave
 * no stray leading space.
 */
const swallowTrailingSpacePlugin = new Plugin<boolean>({
  key: CHECKLIST_SWALLOW_KEY,
  state: {
    init: () => false,
    apply: (tr, prev, oldState, newState) => {
      const rawMeta: unknown = tr.getMeta(CHECKLIST_SWALLOW_KEY);
      if (typeof rawMeta === "boolean") return rawMeta;
      if (!tr.docChanged && !tr.selectionSet) return prev;
      if (tr.docChanged) {
        const oldFrom = oldState.selection.$from;
        const newFrom = newState.selection.$from;
        const beforeCursor = oldFrom.parent.textBetween(0, oldFrom.parentOffset);
        if (
          shouldConvertToChecklist(oldFrom.parent.type.name) &&
          isChecklistPrefixBeforeConvert(beforeCursor) &&
          newFrom.parent.type.name === "checklist" &&
          newState.selection.empty &&
          newFrom.parentOffset === 0
        ) {
          return true;
        }
      }
      return false;
    },
  },
  props: {
    handleTextInput: (view, from, to, text) => {
      if (CHECKLIST_SWALLOW_KEY.getState(view.state) !== true) return false;
      if (from !== to || (text !== " " && text !== "\u00a0")) return false;
      const { selection } = view.state;
      if (!selection.empty || selection.$from.parent.type.name !== "checklist" || selection.$from.parentOffset !== 0) {
        return false;
      }
      view.dispatch(view.state.tr.setMeta(CHECKLIST_SWALLOW_KEY, false).setMeta("addToHistory", false));
      return true;
    },
  },
});

// Spec: CHK-1, CHK-2, CHK-3, BOOK-7
/**
 * A checklist item block (`[]`, `[ ]`, `[x]`, or `/checklist`): a checkbox
 * beside inline text (same formatting, maths and links as a paragraph). Stored
 * as `type = "checklist"`, `props.checked` (boolean), and standard inline
 * `content`.
 */
export const checklistBlockSpec = createReactBlockSpec(
  {
    type: "checklist",
    propSchema: {
      checked: { default: false },
    },
    content: "inline",
  },
  {
    meta: { isolating: false },
    parse: (element) => {
      if (element.getAttribute("data-content-type") === "checklist") {
        return { checked: element.getAttribute("data-checked") === "true" };
      }
      if (element.tagName === "LI") {
        const input = element.querySelector(":scope > input[type='checkbox'], :scope > label > input[type='checkbox']");
        if (input instanceof HTMLInputElement) {
          return { checked: input.checked };
        }
      }
      return undefined;
    },
    render: ({ block, editor, contentRef }) => (
      <ChecklistBlock
        checked={isChecklistChecked(block.props.checked)}
        editable={editor.isEditable}
        contentRef={contentRef}
        onCheckedChange={(checked) => editor.updateBlock(block.id, { props: { checked } })}
      />
    ),
    toExternalHTML: ({ block, contentRef }) => (
      <div data-content-type="checklist" data-checked={block.props.checked ? "true" : "false"}>
        <input type="checkbox" checked={block.props.checked} readOnly />
        <span ref={contentRef} />
      </div>
    ),
  },
  [
    createExtension({
      key: "checklist-block-shortcuts",
      prosemirrorPlugins: [swallowTrailingSpacePlugin],
      inputRules: [
        {
          find: CHECKLIST_UNCHECKED_INPUT_RULE,
          replace: ({ editor }) => {
            const cursor = editor.getTextCursorPosition();
            const block = fieldsOf(cursor.block);
            const blockType = block && typeof block["type"] === "string" ? block["type"] : null;
            if (!shouldConvertToChecklist(blockType)) return undefined;
            return { type: "checklist", props: { checked: false } };
          },
        },
        {
          find: CHECKLIST_CHECKED_INPUT_RULE,
          replace: ({ editor }) => {
            const cursor = editor.getTextCursorPosition();
            const block = fieldsOf(cursor.block);
            const blockType = block && typeof block["type"] === "string" ? block["type"] : null;
            if (!shouldConvertToChecklist(blockType)) return undefined;
            return { type: "checklist", props: { checked: true } };
          },
        },
      ],
      keyboardShortcuts: {
        Enter: ({ editor, event }) => {
          if (!editor.isEditable) return false;
          const menuState = editor.getExtension(SuggestionMenu)?.store.state;
          if (menuState?.show) return false;
          const selection = editor.getSelection();
          if (selection && selection.blocks.length > 1) return false;
          const cursor = editor.getTextCursorPosition();
          const block = fieldsOf(cursor.block);
          if (!block || block["type"] !== "checklist") return false;

          const pmSelection = editor.prosemirrorState.selection;
          const { $from, $to } = pmSelection;
          if (!$from.sameParent($to) || $from.parent.type.name !== "checklist") return false;

          event.preventDefault();
          if (pmSelection.empty && $from.parent.content.size === 0) {
            editor.updateBlock(cursor.block, { type: "paragraph", props: {} });
            return true;
          }

          const deleteFrom = $from.pos;
          const deleteTo = $to.end();
          const afterFragment = $to.parent.content.cut($to.parentOffset);
          const needsDelete = deleteFrom < deleteTo;

          editor.transact((tr) => {
            if (needsDelete) tr.delete(deleteFrom, deleteTo);
            const [inserted] = editor.insertBlocks([{ type: "checklist", props: { checked: false } }], cursor.block, "after");
            const insertedId = inserted ? fieldsOf(inserted)?.["id"] : null;
            if (typeof insertedId !== "string") return;
            editor.setTextCursorPosition(insertedId, "start");
            if (afterFragment.size > 0) {
              const pos = tr.selection.from;
              tr.insert(pos, afterFragment);
              tr.setSelection(TextSelection.create(tr.doc, pos));
            }
          });
          return true;
        },
        Backspace: ({ editor, event }) => {
          if (!editor.isEditable) return false;
          const menuState = editor.getExtension(SuggestionMenu)?.store.state;
          if (menuState?.show) return false;
          const selection = editor.getSelection();
          if (selection && selection.blocks.length > 1) return false;
          const cursor = editor.getTextCursorPosition();
          const block = fieldsOf(cursor.block);
          if (!block || block["type"] !== "checklist") return false;

          const pmSelection = editor.prosemirrorState.selection;
          if (!pmSelection.empty || pmSelection.$from.parentOffset !== 0) return false;

          event.preventDefault();
          editor.updateBlock(cursor.block, { type: "paragraph", props: {} });
          return true;
        },
        "Mod-Shift-9": ({ editor }) => {
          if (!editor.isEditable) return false;
          const cursor = editor.getTextCursorPosition();
          const block = fieldsOf(cursor.block);
          const blockType = block && typeof block["type"] === "string" ? block["type"] : "";
          const schemas = fieldsOf(editor.schema.blockSchema);
          const spec = schemas && blockType ? fieldsOf(schemas[blockType]) : null;
          if (!spec || spec["content"] !== "inline") return false;
          if (blockType === "checklist") {
            editor.updateBlock(cursor.block, { type: "paragraph", props: {} });
          } else {
            editor.updateBlock(cursor.block, { type: "checklist", props: { checked: false } });
          }
          return true;
        },
        "Mod-Enter": ({ editor, event }) => {
          if (!editor.isEditable) return false;
          const cursor = editor.getTextCursorPosition();
          const block = fieldsOf(cursor.block);
          if (!block || block["type"] !== "checklist") return false;
          const props = fieldsOf(block["props"]);
          event.preventDefault();
          editor.updateBlock(cursor.block, { props: { checked: !isChecklistChecked(props?.["checked"]) } });
          return true;
        },
      },
    }),
  ],
);

export const checklist: BlockType = {
  stored: "checklist",
  editorTypes: ["checklist"],
  toEditor: (b) => ({
    type: "checklist",
    props: { ...without(b.props, "checked"), checked: isChecklistChecked(b.props["checked"]) },
    content: b.content,
  }),
  fromEditor: (b) => ({
    type: "checklist",
    props: { ...without(b.props, "checked"), checked: isChecklistChecked(b.props["checked"]) },
    content: b.content,
  }),
};
