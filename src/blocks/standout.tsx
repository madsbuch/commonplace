import { createExtension } from "@blocknote/core";
import { createReactBlockSpec } from "@blocknote/react";
import { StandoutBlock } from "../components/StandoutBlock";
import { fieldsOf } from "../lib/guards";
import { DEFAULT_STANDOUT_TONE, nextStandoutTone, standoutToneOf } from "../lib/standoutModel";
import { without, type BlockType } from "./types";

// Spec: STAND-1, STAND-2
/**
 * A framed callout block that makes a passage visually stand out, in a chosen
 * tone (`standout.tones`). Stored as `type = "standout"`, `props.tone`, and
 * standard inline `content` (formatting, maths, links).
 */
export const standoutBlockSpec = createReactBlockSpec(
  {
    type: "standout",
    propSchema: {
      tone: { default: DEFAULT_STANDOUT_TONE },
    },
    content: "inline",
  },
  {
    meta: { isolating: false },
    render: ({ block, editor, contentRef }) => (
      <StandoutBlock
        tone={standoutToneOf(block.props.tone)}
        editable={editor.isEditable}
        contentRef={contentRef}
        onToneChange={(tone) => editor.updateBlock(block.id, { props: { tone } })}
      />
    ),
    toExternalHTML: ({ block, contentRef }) => <aside data-tone={standoutToneOf(block.props.tone)} ref={contentRef} />,
  },
  [
    createExtension({
      key: "standout-block-shortcuts",
      keyboardShortcuts: {
        Tab: ({ editor, event }) => {
          if (!editor.isEditable) return false;
          const selection = editor.getSelection();
          if (selection && selection.blocks.length > 1) return false;
          const cursor = editor.getTextCursorPosition();
          const block = fieldsOf(cursor.block);
          if (!block || block["type"] !== "standout") return false;
          const props = fieldsOf(block["props"]);
          const current = standoutToneOf(props?.["tone"]);
          event.preventDefault();
          editor.updateBlock(cursor.block, { props: { tone: nextStandoutTone(current, 1) } });
          return true;
        },
        "Shift-Tab": ({ editor, event }) => {
          if (!editor.isEditable) return false;
          const selection = editor.getSelection();
          if (selection && selection.blocks.length > 1) return false;
          const cursor = editor.getTextCursorPosition();
          const block = fieldsOf(cursor.block);
          if (!block || block["type"] !== "standout") return false;
          const props = fieldsOf(block["props"]);
          const current = standoutToneOf(props?.["tone"]);
          event.preventDefault();
          editor.updateBlock(cursor.block, { props: { tone: nextStandoutTone(current, -1) } });
          return true;
        },
      },
    }),
  ],
);

export const standout: BlockType = {
  stored: "standout",
  editorTypes: ["standout"],
  toEditor: (b) => ({
    type: "standout",
    props: { ...without(b.props, "tone"), tone: standoutToneOf(b.props["tone"]) },
    content: b.content,
  }),
  fromEditor: (b) => ({
    type: "standout",
    props: { ...without(b.props, "tone"), tone: standoutToneOf(b.props["tone"]) },
    content: b.content,
  }),
};
