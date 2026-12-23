import { createReactBlockSpec } from "@blocknote/react";
import { DrawingSheet } from "../components/DrawingSheet";
import { FullScreenIcon } from "../components/Icons";
import { collapsedProp, useCollapsed } from "../lib/collapse";
import { drawingPath, go } from "../lib/navigation";
import { dbId } from "./ids";
import type { BlockType } from "./types";

// Spec: BLK-8
/** The sheet in a page: folds to one line, opens full screen. */
function DrawingInPage(props: { blockId: string; collapsed: boolean; editable: boolean; onCollapse: (collapsed: boolean) => void }) {
  const { blockId, editable } = props;
  const [collapsed, toggle] = useCollapsed(props.collapsed, editable, props.onCollapse);
  return (
    <DrawingSheet
      blockId={blockId}
      where="page"
      editable={editable}
      collapsed={collapsed}
      onToggleCollapsed={toggle}
      toolsEnd={
        <button type="button" className="drawing-tool drawing-expand" aria-label="Full screen" title="Full screen" onClick={() => go(drawingPath(blockId))}>
          <FullScreenIcon />
        </button>
      }
    />
  );
}

// Spec: DRAW-1, DRAW-2, DRAW-7, BLK-8
/**
 * A drawing: a sheet drawn on with a pen. Its strokes are rows of
 * `drawing_strokes` keyed by the block's id, not the block's own content, so
 * strokes drawn on two devices at once are all kept; the block itself holds
 * only whether it's folded. It opens full screen at `/drawing/<id>`.
 */
export const drawingBlockSpec = createReactBlockSpec(
  { type: "drawing", propSchema: { collapsed: { default: false } }, content: "none" },
  {
    render: ({ block, editor }) => (
      <DrawingInPage
        blockId={dbId(block.id)}
        collapsed={block.props.collapsed}
        editable={editor.isEditable}
        onCollapse={(collapsed) => editor.updateBlock(block.id, { props: { collapsed } })}
      />
    ),
  },
);

export const drawing: BlockType = {
  stored: "drawing",
  editorTypes: ["drawing"],
  toEditor: (b) => ({ type: "drawing", props: { collapsed: b.props["collapsed"] === true }, content: undefined }),
  fromEditor: (b) => ({ type: "drawing", props: collapsedProp(b.props["collapsed"]), content: [] }),
};
