import { createExtension } from "@blocknote/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";

const MOBILE_ENTER_KEY = new PluginKey("mobile-enter");

/**
 * Our own block types with inline content. Each is drawn by a React node
 * view, whose DOM around the text ProseMirror doesn't watch.
 */
const NODE_VIEW_TEXT_BLOCKS = new Set(["checklist", "quote", "standout"]);

// Spec: CHK-2
/**
 * Enter from a phone's keyboard, in a block drawn by a node view.
 *
 * Android's keyboards don't give the editor a key press for Enter: the web
 * view splits the paragraph in the DOM itself (`beforeinput` with
 * `insertParagraph`), and ProseMirror reads that change back as Enter. In a
 * node view the split lands outside the text's own element, where the node
 * view ignores changes, so nothing happens but a stray empty line on screen.
 * Here the split is stopped before it happens and Enter goes through the
 * editor's key handlers instead, as a computer's keyboard would send it.
 */
export const mobileEnterExtension = createExtension(() => ({
  key: "mobileEnter",
  prosemirrorPlugins: [
    new Plugin({
      key: MOBILE_ENTER_KEY,
      props: {
        handleDOMEvents: {
          beforeinput: (view, event) => {
            if (event.inputType !== "insertParagraph") return false;
            const { $from, $to } = view.state.selection;
            if (!$from.sameParent($to) || !NODE_VIEW_TEXT_BLOCKS.has($from.parent.type.name)) return false;
            const enter = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true });
            const handled = view.someProp("handleKeyDown", (f) => f(view, enter)) === true;
            if (handled) event.preventDefault();
            return handled;
          },
        },
      },
    }),
  ],
}));
