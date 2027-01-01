import {
  createExtension,
  type BlockNoteEditor,
  type BlockSchema,
  type InlineContentSchema,
  type StyleSchema,
} from "@blocknote/core";
import { SuggestionMenu } from "@blocknote/core/extensions";
import { Plugin, PluginKey } from "@tiptap/pm/state";

const MOBILE_BACKSPACE_KEY = new PluginKey("mobile-backspace");

// Spec: BLK-10
/**
 * Removes an empty top-level first paragraph when at least one other block
 * remains on the page. Returns `true` when it handled the `Backspace`.
 */
export function removeEmptyFirstParagraphOnBackspace<
  BSchema extends BlockSchema,
  ISchema extends InlineContentSchema,
  SSchema extends StyleSchema,
>(editor: BlockNoteEditor<BSchema, ISchema, SSchema>): boolean {
  if (!editor.isEditable) return false;
  const menuState = editor.getExtension(SuggestionMenu)?.store.state;
  if (menuState?.show) return false;

  const pmSelection = editor.prosemirrorState.selection;
  if (!pmSelection.empty || pmSelection.$from.parentOffset !== 0) return false;
  if (pmSelection.$from.parent.type.name !== "paragraph" || pmSelection.$from.parent.content.size !== 0) {
    return false;
  }

  const cursor = editor.getTextCursorPosition();
  const { block, prevBlock, nextBlock } = cursor;
  if (block.type !== "paragraph") return false;
  if (prevBlock !== undefined || editor.getParentBlock(block) !== undefined) return false;

  const firstChild = block.children[0];
  if (firstChild !== undefined) {
    editor.transact((tr) => {
      editor.replaceBlocks([block.id], block.children);
      editor.setTextCursorPosition(firstChild.id, "start");
      tr.scrollIntoView();
    });
    return true;
  }

  if (nextBlock === undefined) return false;

  editor.transact((tr) => {
    editor.removeBlocks([block.id]);
    editor.setTextCursorPosition(nextBlock.id, "start");
    tr.scrollIntoView();
  });
  return true;
}

// Spec: BLK-10
/**
 * Removes an empty top-level first paragraph on `Backspace` whenever at least
 * one other block remains on the page (BlockNote's built-in `Backspace` only
 * removes an empty block when a previous or parent block exists to move into).
 *
 * Also routes `beforeinput` `deleteContentBackward` at offset 0 of a block
 * through `Backspace` key handlers for soft keyboards that omit `keydown`.
 */
export const emptyBackspaceExtension = createExtension(() => ({
  key: "emptyBackspace",
  keyboardShortcuts: {
    Backspace: ({ editor, event }) => {
      const handled = removeEmptyFirstParagraphOnBackspace(editor);
      if (handled) event.preventDefault();
      return handled;
    },
  },
  prosemirrorPlugins: [
    new Plugin({
      key: MOBILE_BACKSPACE_KEY,
      props: {
        handleDOMEvents: {
          beforeinput: (view, event) => {
            if (event.inputType !== "deleteContentBackward") return false;
            const { selection } = view.state;
            if (!selection.empty || selection.$from.parentOffset !== 0) return false;
            const backspace = new KeyboardEvent("keydown", {
              key: "Backspace",
              code: "Backspace",
              keyCode: 8,
              bubbles: true,
            });
            const handled = view.someProp("handleKeyDown", (f) => f(view, backspace)) === true;
            if (handled) event.preventDefault();
            return handled;
          },
        },
      },
    }),
  ],
}));
