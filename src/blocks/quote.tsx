import { createExtension } from "@blocknote/core";
import { createReactBlockSpec } from "@blocknote/react";
import { Extension as TiptapExtension } from "@tiptap/core";
import { Fragment } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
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

/** Splits pasted text into lines for insertion inside a single quote block. */
export function splitQuotePasteLines(text: string): string[] | null {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.includes("\n")) return null;
  return normalized.split("\n");
}

const quoteMultilinePluginKey = new PluginKey("quote-multiline");

/**
 * Keeps multiline pastes and Enter keystrokes inside a quote block using
 * `hardBreak` nodes (which BlockNote serializes as `\n`):
 * - Pasting multiline text into a quote inserts all lines (including blank lines)
 *   into the quote instead of splitting into separate paragraphs.
 * - Pressing `Enter` inside a quote inserts a line break; pressing `Enter` on an
 *   empty trailing line (double-Enter) or on an empty quote exits into a new
 *   paragraph below. `Shift+Enter` always inserts a line break.
 */
const quoteMultilineExtension = TiptapExtension.create({
  name: "quoteMultiline",
  priority: 1000,
  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => {
        const { state, view } = editor;
        const { selection, schema } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        if ($from.parent.type.name !== "quote") return false;
        const hardBreak = schema.nodes["hardBreak"];
        if (!hardBreak) return false;

        // Empty quote: let BlockNote convert/exit normally.
        if ($from.parent.content.size === 0) return false;

        // Cursor at the very end right after a hardBreak (double-Enter):
        // remove the trailing hardBreak and let the default Enter handler
        // split/exit into a new block below.
        const atEnd = $from.parentOffset === $from.parent.content.size;
        const before = $from.nodeBefore;
        if (atEnd && before && before.type === hardBreak) {
          const tr = state.tr.delete($from.pos - before.nodeSize, $from.pos);
          view.dispatch(tr);
          return false;
        }

        const tr = state.tr.replaceSelectionWith(hardBreak.create()).scrollIntoView();
        view.dispatch(tr);
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: quoteMultilinePluginKey,
        props: {
          handlePaste(view, event) {
            const { state } = view;
            const { $from } = state.selection;
            if ($from.parent.type.name !== "quote") return false;
            const plain = event.clipboardData?.getData("text/plain") ?? "";
            const lines = splitQuotePasteLines(plain);
            if (!lines) return false;
            const hardBreak = state.schema.nodes["hardBreak"];
            if (!hardBreak) return false;

            const nodes = [];
            for (let i = 0; i < lines.length; i++) {
              if (i > 0) nodes.push(hardBreak.create());
              const line = lines[i] ?? "";
              if (line.length > 0) nodes.push(state.schema.text(line));
            }
            const { from, to } = state.selection;
            const insertTr = state.tr.replaceWith(from, to, Fragment.fromArray(nodes)).scrollIntoView();
            view.dispatch(insertTr);
            return true;
          },
        },
      }),
    ];
  },
});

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
    { key: "quote-multiline", tiptapExtensions: [quoteMultilineExtension] },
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
