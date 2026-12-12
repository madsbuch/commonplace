import { createReactBlockSpec } from "@blocknote/react";
import { ImageBlock } from "../components/ImageBlock";
import { clampImageWidth, positivePixelDim } from "../lib/imageModel";
import type { BlockType } from "./types";

// Spec: IMG-1, IMG-2, IMG-4, IMG-5
/**
 * An embedded raster image block: holds a reference (`imageId`, a TypeID into
 * `block_images`), optional caption, optional display width percentage (`0` for
 * auto), and natural pixel dimensions for zero-jump placeholders before load.
 * Editor type is `imageBlock` so it stays distinct from BlockNote's built-in
 * `image` spec; stored `blocks.type` is `image`.
 */
export const imageBlockSpec = createReactBlockSpec(
  {
    type: "imageBlock",
    propSchema: {
      imageId: { default: "" },
      caption: { default: "" },
      width: { default: 0 },
      naturalWidth: { default: 0 },
      naturalHeight: { default: 0 },
    },
    content: "none",
  },
  {
    render: ({ block, editor }) => (
      <ImageBlock
        imageId={block.props.imageId}
        caption={block.props.caption}
        width={block.props.width}
        naturalWidth={block.props.naturalWidth}
        naturalHeight={block.props.naturalHeight}
        editable={editor.isEditable}
        onChange={(patch) => editor.updateBlock(block.id, { props: patch })}
      />
    ),
  },
);

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export const image: BlockType = {
  stored: "image",
  editorTypes: ["imageBlock"],
  toEditor: (b) => ({
    type: "imageBlock",
    props: {
      imageId: str(b.props["imageId"]),
      caption: str(b.props["caption"]),
      width: clampImageWidth(b.props["width"]),
      naturalWidth: positivePixelDim(b.props["naturalWidth"]),
      naturalHeight: positivePixelDim(b.props["naturalHeight"]),
    },
    content: undefined,
  }),
  fromEditor: (b) => ({
    type: "image",
    props: {
      imageId: str(b.props["imageId"]),
      caption: str(b.props["caption"]),
      width: clampImageWidth(b.props["width"]),
      naturalWidth: positivePixelDim(b.props["naturalWidth"]),
      naturalHeight: positivePixelDim(b.props["naturalHeight"]),
    },
    content: [],
  }),
};
