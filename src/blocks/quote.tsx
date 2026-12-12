import { createExtension } from "@blocknote/core";
import { createReactBlockSpec } from "@blocknote/react";
import { QuoteBlock } from "../components/QuoteBlock";
import { fieldsOf } from "../lib/guards";
import { encodeAttribution, normalizeAttribution } from "../lib/quoteModel";
import { parseAttributionJson, parseAttributionValue } from "../lib/schemas";
import { without, type BlockType } from "./types";

/** Matches `> ` (space, never Enter/newline) at the start of a plain paragraph. */
export const QUOTE_INPUT_RULE = /^>[ \u00a0]$/;

export function shouldConvertToQuote(blockType: string | null): boolean {
  return blockType === "paragraph";
}

// Spec: QUOTE-1, QUOTE-2, BOOK-7
/**
 * A quoted passage (`> `), with an optional attribution line that holds free
 * text and inline `@` links to pages, blocks and library items.
 *
 * Stored as `type = "quote"`, the quoted passage in `content` (same inline
 * format as a paragraph), and `props.attribution` as an array of inline runs
 * (omitted when empty). Inside BlockNote, props must be primitives, so the
 * editor holds `attribution` as canonical JSON (`""` when empty).
 */
export const quoteBlockSpec = createReactBlockSpec(
  {
    type: "quote",
    propSchema: {
      attribution: { default: "" },
    },
    content: "inline",
  },
  {
    meta: { isolating: false },
    parse: (element) => {
      if (element.tagName === "BLOCKQUOTE") return {};
      return undefined;
    },
    render: ({ block, editor, contentRef }) => (
      <QuoteBlock
        attribution={block.props.attribution}
        editable={editor.isEditable}
        contentRef={contentRef}
        onAttributionChange={(attribution) => editor.updateBlock(block.id, { props: { attribution } })}
        onReturnFocus={() => {
          editor.setTextCursorPosition(block.id, "end");
          editor.focus();
        }}
      />
    ),
    toExternalHTML: ({ contentRef }) => <blockquote ref={contentRef} />,
  },
  [
    createExtension({
      key: "quote-block-shortcuts",
      keyboardShortcuts: {
        "Mod-Alt-q": ({ editor }) => {
          const cursor = editor.getTextCursorPosition();
          const block = fieldsOf(cursor.block);
          const blockType = block && typeof block["type"] === "string" ? block["type"] : "";
          const schemas = fieldsOf(editor.schema.blockSchema);
          const spec = schemas && blockType ? fieldsOf(schemas[blockType]) : null;
          if (!spec || spec["content"] !== "inline") return false;
          editor.updateBlock(cursor.block, { type: "quote", props: {} });
          return true;
        },
      },
      inputRules: [
        {
          find: QUOTE_INPUT_RULE,
          replace: ({ editor }) => {
            const cursor = editor.getTextCursorPosition();
            const block = fieldsOf(cursor.block);
            const blockType = block && typeof block["type"] === "string" ? block["type"] : null;
            if (!shouldConvertToQuote(blockType)) return undefined;
            return { type: "quote", props: {} };
          },
        },
      ],
    }),
  ],
);

export const quote: BlockType = {
  stored: "quote",
  editorTypes: ["quote"],
  toEditor: (b) => ({
    type: "quote",
    props: {
      ...without(b.props, "attribution"),
      attribution: encodeAttribution(parseAttributionValue(b.props["attribution"])),
    },
    content: b.content,
  }),
  fromEditor: (b) => {
    const raw = typeof b.props["attribution"] === "string" ? b.props["attribution"] : "";
    const runs = normalizeAttribution(parseAttributionJson(raw));
    const rest = without(b.props, "attribution");
    return {
      type: "quote",
      props: runs.length > 0 ? { ...rest, attribution: runs } : rest,
      content: b.content,
    };
  },
};
