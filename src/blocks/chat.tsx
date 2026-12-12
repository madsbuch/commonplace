import { createReactBlockSpec } from "@blocknote/react";
import { ChatBlock } from "../components/ChatBlock";
import { blockRefsToChatRefs, encodeBlockRefs } from "../lib/chatModel";
import { parseBlockRefsJson, parseBlockRefsValue } from "../lib/schemas";
import type { BlockType } from "./types";

// Spec: CHAT-1, CHAT-2, CHAT-9
/**
 * A note-embedded assistant chat block: references a row in `chats` via
 * `props.chatId`, remembers its inline collapse state (`props.collapsed`),
 * and mirrors its `@`-linked pages and library items in `props.refs` (using
 * `libraryLink` / `pageLink` entries so library backlinks pick them up).
 */
export const chatBlockSpec = createReactBlockSpec(
  {
    type: "chatBlock",
    propSchema: {
      chatId: { default: "" },
      collapsed: { default: false },
      refs: { default: "[]" },
    },
    content: "none",
  },
  {
    render: ({ block, editor }) => (
      <ChatBlock
        editorBlockId={block.id}
        chatId={block.props.chatId}
        collapsed={block.props.collapsed}
        refsJson={block.props.refs}
        editable={editor.isEditable}
        onChange={(patch) => editor.updateBlock(block.id, { props: patch })}
      />
    ),
  },
);

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export const chat: BlockType = {
  stored: "chat",
  editorTypes: ["chatBlock"],
  toEditor: (b) => ({
    type: "chatBlock",
    props: {
      chatId: str(b.props["chatId"]),
      collapsed: b.props["collapsed"] === true,
      refs: encodeBlockRefs(blockRefsToChatRefs(parseBlockRefsValue(b.props["refs"]))),
    },
    content: undefined,
  }),
  fromEditor: (b) => ({
    type: "chat",
    props: {
      chatId: str(b.props["chatId"]),
      collapsed: b.props["collapsed"] === true,
      refs: parseBlockRefsJson(str(b.props["refs"])),
    },
    content: "",
  }),
};
