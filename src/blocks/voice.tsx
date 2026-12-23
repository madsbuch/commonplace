import { createReactBlockSpec } from "@blocknote/react";
import { VoiceBlock } from "../components/VoiceBlock";
import { collapsedProp } from "../lib/collapse";
import type { BlockType } from "./types";

// Spec: VOICE-1, VOICE-6, BLK-8
/**
 * A voice note: what the author said, as a recording (its own row in
 * `voice_audio`, keyed by the block's id) and as its transcript. The
 * transcript is the block's content, a string; the props say how long the
 * recording is, the language it was spoken in and the speech model that
 * wrote the transcript (none until it's transcribed), and whether the
 * transcript is folded away. The editor holds all
 * of it as props: the block has no inline content of its own.
 */
export const voiceBlockSpec = createReactBlockSpec(
  {
    type: "voice",
    propSchema: { text: { default: "" }, seconds: { default: 0 }, language: { default: "" }, model: { default: "" }, collapsed: { default: false } },
    content: "none",
  },
  {
    render: ({ block, editor }) => (
      <VoiceBlock
        editorId={block.id}
        text={block.props.text}
        seconds={block.props.seconds}
        language={block.props.language}
        model={block.props.model}
        collapsed={block.props.collapsed}
        editable={editor.isEditable}
        onChange={(changed) => editor.updateBlock(block.id, { props: changed })}
      />
    ),
  },
);

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export const voice: BlockType = {
  stored: "voice",
  editorTypes: ["voice"],
  toEditor: (b) => ({
    type: "voice",
    props: { text: str(b.content), seconds: num(b.props["seconds"]), language: str(b.props["language"]), model: str(b.props["model"]), collapsed: b.props["collapsed"] === true },
    content: undefined,
  }),
  fromEditor: (b) => ({
    type: "voice",
    props: { seconds: num(b.props["seconds"]), language: str(b.props["language"]), model: str(b.props["model"]), ...collapsedProp(b.props["collapsed"]) },
    content: str(b.props["text"]),
  }),
};
