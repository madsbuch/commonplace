import { createReactBlockSpec } from "@blocknote/react";
import { usePageTitle } from "../lib/pageIndex";
import { pagePath } from "../lib/navigation";
import { openAddressFromEvent, openInNewTab } from "../lib/tabs";
import { dbId } from "./ids";
import type { BlockType } from "./types";

// Spec: PAGE-3, APP-21
function PageBlockView(props: { id: string }) {
  const id = dbId(props.id);
  const title = usePageTitle(id);
  const to = pagePath(id);
  return (
    <button
      type="button"
      className="page-block"
      contentEditable={false}
      onMouseDown={(e) => {
        if (e.button === 1 || e.ctrlKey || e.metaKey) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onClick={(e) => openAddressFromEvent(to, e)}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          e.stopPropagation();
          openInNewTab(to, { activate: false });
        }
      }}
    >
      <span className="page-block-icon" aria-hidden>
        ▤
      </span>
      <span className="page-block-title">{title}</span>
    </button>
  );
}

// Spec: PAGE-3
/**
 * A subpage, shown in its parent's content as a link to it. Its title is
 * read live from the page itself; its content belongs to it, not to the parent.
 */
export const pageBlockSpec = createReactBlockSpec(
  {
    type: "page",
    propSchema: { title: { default: "" } },
    content: "none",
  },
  {
    render: ({ block }) => <PageBlockView id={block.id} />,
  },
);

export const page: BlockType = {
  stored: "page",
  editorTypes: ["page"],
  toEditor: (b) => ({ type: "page", props: { title: typeof b.props["title"] === "string" ? b.props["title"] : "" }, content: undefined }),
  fromEditor: (b) => ({ type: "page", props: b.props, content: [] }),
};
