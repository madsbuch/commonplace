import { createExtension } from "@blocknote/core";
import { createReactBlockSpec } from "@blocknote/react";
import { MathBlock } from "../components/MathBlock";
import { fieldsOf } from "../lib/guards";
import type { BlockType } from "./types";

// Spec: MATH-1, MATH-2, BOOK-7
/**
 * A display maths block: multi-line LaTeX rendered centered in KaTeX display
 * style. Stored as `type = "math"`, `props = {}`, and raw LaTeX string in
 * `content`. Uses editor type `"mathBlock"` so it never collides with the
 * inline `"math"` node (`$…$`) in ProseMirror's node namespace.
 */
export const mathBlockSpec = createReactBlockSpec(
  {
    type: "mathBlock",
    propSchema: {
      latex: { default: "" },
    },
    content: "none",
  },
  {
    render: ({ block, editor }) => (
      <MathBlock
        latex={block.props.latex}
        editable={editor.isEditable}
        onChange={(latex) => editor.updateBlock(block.id, { props: { latex } })}
        onReturnFocus={() => editor.focus()}
      />
    ),
  },
  [
    createExtension({
      key: "math-block-shortcuts",
      inputRules: [
        {
          find: /^\$\$[ \u00a0]$/,
          replace: ({ editor }) => {
            const cursor = editor.getTextCursorPosition();
            const block = fieldsOf(cursor.block);
            if (!block || block["type"] !== "paragraph") return undefined;
            return { type: "mathBlock", props: { latex: "" } };
          },
        },
      ],
      keyboardShortcuts: {
        Enter: ({ editor, event }) => {
          const cursor = editor.getTextCursorPosition();
          const block = fieldsOf(cursor.block);
          if (!block || block["type"] !== "paragraph") return false;
          const content = block["content"];
          if (!Array.isArray(content) || content.length !== 1) return false;
          const run = fieldsOf(content[0]);
          if (!run || run["type"] !== "text" || run["text"] !== "$$") return false;
          event.preventDefault();
          editor.updateBlock(cursor.block, { type: "mathBlock", props: { latex: "" } });
          return true;
        },
        "Mod-Alt-m": ({ editor }) => {
          const cursor = editor.getTextCursorPosition();
          const block = fieldsOf(cursor.block);
          if (!block) return false;
          const content = block["content"];
          const empty = block["type"] === "paragraph" && Array.isArray(content) && content.length === 0;
          if (empty) {
            editor.updateBlock(cursor.block, { type: "mathBlock", props: { latex: "" } });
          } else {
            editor.insertBlocks([{ type: "mathBlock", props: { latex: "" } }], cursor.block, "after");
          }
          return true;
        },
      },
    }),
  ],
);

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export const math: BlockType = {
  stored: "math",
  editorTypes: ["mathBlock"],
  toEditor: (b) => ({ type: "mathBlock", props: { latex: str(b.content) }, content: undefined }),
  fromEditor: (b) => ({ type: "math", props: {}, content: str(b.props["latex"]) }),
};
