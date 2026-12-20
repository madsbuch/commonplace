import { createReactBlockSpec } from "@blocknote/react";
import { DrawingSheet } from "../components/DrawingSheet";
import { FullScreenIcon } from "../components/Icons";
import { drawingPath, go } from "../lib/navigation";
import { dbId } from "./ids";
import type { BlockType } from "./types";

// Spec: DRAW-1, DRAW-2, DRAW-7
/**
 * A drawing: a sheet drawn on with a pen. Its strokes are rows of
 * `drawing_strokes` keyed by the block's id, not the block's own content, so
 * strokes drawn on two devices at once are all kept; the block itself holds
 * nothing. It opens full screen at `/drawing/<id>`.
 */
export const drawingBlockSpec = createReactBlockSpec(
  { type: "drawing", propSchema: {}, content: "none" },
  {
    render: ({ block, editor }) => {
      const id = dbId(block.id);
      return (
        <DrawingSheet
          blockId={id}
          where="page"
          editable={editor.isEditable}
          toolsEnd={
            <button type="button" className="drawing-tool drawing-expand" aria-label="Full screen" title="Full screen" onClick={() => go(drawingPath(id))}>
              <FullScreenIcon />
            </button>
          }
        />
      );
    },
  },
);

export const drawing: BlockType = {
  stored: "drawing",
  editorTypes: ["drawing"],
  toEditor: () => ({ type: "drawing", props: {}, content: undefined }),
  fromEditor: () => ({ type: "drawing", props: {}, content: [] }),
};
