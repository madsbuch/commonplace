import { useMemo, type JSX } from "react";
import type { BlockNoteEditor } from "@blocknote/core";
import { SideMenuExtension } from "@blocknote/core/extensions";
import {
  useBlockNoteEditor,
  useComponentsContext,
  useEditorState,
  useExtensionState,
  usePortalElement,
  useUIMode,
} from "@blocknote/react";
import {
  BulletListIcon,
  ChecklistIcon,
  CodeIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  NumberedListIcon,
  ParagraphIcon,
  QuoteIcon,
  StandoutIcon,
} from "../components/Icons";
import {
  TURN_INTO_SPECS,
  inlineRunsToPlainText,
  turnIntoKeyOfBlock,
  type TurnIntoKey,
} from "../lib/blockTypeModel";
import { pageTitleNow } from "../lib/pageIndex";
import { schema, type BookSchema } from "./index";

type BookEditor = BlockNoteEditor<
  BookSchema["blockSchema"],
  BookSchema["inlineContentSchema"],
  BookSchema["styleSchema"]
>;

type EditorBlock = BookEditor["document"][number];

function iconForTurnInto(key: TurnIntoKey): JSX.Element {
  switch (key) {
    case "paragraph":
      return <ParagraphIcon />;
    case "heading_1":
      return <Heading1Icon />;
    case "heading_2":
      return <Heading2Icon />;
    case "heading_3":
      return <Heading3Icon />;
    case "bullet_list":
      return <BulletListIcon />;
    case "numbered_list":
      return <NumberedListIcon />;
    case "checklist":
      return <ChecklistIcon />;
    case "quote":
      return <QuoteIcon />;
    case "standout":
      return <StandoutIcon />;
    case "code_block":
      return <CodeIcon />;
  }
}

function inlineTargetUpdate(key: Exclude<TurnIntoKey, "code_block">) {
  switch (key) {
    case "paragraph":
      return { type: "paragraph" as const };
    case "heading_1":
      return { type: "heading" as const, props: { level: 1 as const } };
    case "heading_2":
      return { type: "heading" as const, props: { level: 2 as const } };
    case "heading_3":
      return { type: "heading" as const, props: { level: 3 as const } };
    case "bullet_list":
      return { type: "bulletListItem" as const };
    case "numbered_list":
      return { type: "numberedListItem" as const };
    case "checklist":
      return { type: "checklist" as const };
    case "quote":
      return { type: "quote" as const };
    case "standout":
      return { type: "standout" as const };
  }
}

function renderedLibraryTitle(blockId: string, itemId: string): string {
  if (typeof document === "undefined") return itemId;
  const el = document.querySelector(`.bn-editor [data-id="${blockId}"] .library-link`);
  const text = el?.textContent?.trim() ?? "";
  return text.length > 0 && text !== "…" ? text : itemId;
}

// Spec: BLK-9
/** Converts the block `blockId` to `target` in place, keeping its block id and text. */
export function convertBlockToType(editor: BookEditor, blockId: string, target: TurnIntoKey): void {
  const block = editor.getBlock(blockId);
  if (!block) return;
  const current = turnIntoKeyOfBlock(block);
  if (current === null || current === target) return;
  const itemTitle = (itemId: string) => renderedLibraryTitle(block.id, itemId);

  if (target === "code_block") {
    const plain = inlineRunsToPlainText(block.content, pageTitleNow, itemTitle);
    const content = plain.length > 0 ? [{ type: "text" as const, text: plain, styles: {} }] : [];
    editor.updateBlock(block.id, { type: "codeBlock", content });
    return;
  }

  const update = inlineTargetUpdate(target);
  if (current === "code_block") {
    const plain = inlineRunsToPlainText(block.content, pageTitleNow, itemTitle);
    const content = plain.length > 0 ? [{ type: "text" as const, text: plain, styles: {} }] : [];
    editor.updateBlock(block.id, { ...update, content });
    return;
  }

  editor.updateBlock(block.id, update);
}

// Spec: BLK-9
/** Block-type dropdown in the selection formatting toolbar covering all text-bearing blocks. */
export function BookBlockTypeSelect() {
  const Components = useComponentsContext();
  const uiMode = useUIMode();
  const portalElement = usePortalElement();
  const editor = useBlockNoteEditor(schema);

  const selectedBlocks: EditorBlock[] = useEditorState({
    editor,
    selector: () => editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block],
  });
  const first = selectedBlocks[0];
  const activeKey = first ? turnIntoKeyOfBlock(first) : null;

  const items = useMemo(
    () =>
      TURN_INTO_SPECS.map((spec) => ({
        text: spec.title,
        icon: iconForTurnInto(spec.key),
        isSelected: spec.key === activeKey,
        onClick: () => {
          editor.focus();
          editor.transact(() => {
            for (const b of selectedBlocks) {
              convertBlockToType(editor, b.id, spec.key);
            }
          });
        },
      })),
    [activeKey, editor, selectedBlocks],
  );

  if (!Components || !editor.isEditable || activeKey === null) return null;

  return (
    <Components.FormattingToolbar.Select
      className="bn-select"
      items={items}
      portalElement={portalElement}
      preventFocusOnOpen={uiMode === "mobile"}
    />
  );
}

// Spec: BLK-9
/** The "Turn into" submenu in a block's drag-handle menu. */
export function TurnIntoItem() {
  const Components = useComponentsContext();
  const portalElement = usePortalElement();
  const editor = useBlockNoteEditor(schema);
  const blockId = useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.block.id });
  const block = blockId !== undefined ? editor.getBlock(blockId) : undefined;
  const activeKey = block ? turnIntoKeyOfBlock(block) : null;

  if (!Components || !editor.isEditable || block === undefined || activeKey === null) return null;

  return (
    <Components.Generic.Menu.Root position="right" sub={true} portalElement={portalElement}>
      <Components.Generic.Menu.Trigger sub={true}>
        <Components.Generic.Menu.Item className="bn-menu-item" subTrigger={true}>
          Turn into
        </Components.Generic.Menu.Item>
      </Components.Generic.Menu.Trigger>
      <Components.Generic.Menu.Dropdown sub={true} className="bn-menu-dropdown bn-turn-into-dropdown">
        {TURN_INTO_SPECS.map((spec) => (
          <Components.Generic.Menu.Item
            key={spec.key}
            className="bn-menu-item"
            icon={iconForTurnInto(spec.key)}
            checked={spec.key === activeKey}
            onClick={() => {
              const sel = editor.getSelection()?.blocks;
              const targetIds = sel && sel.some((b) => b.id === block.id) ? sel.map((b) => b.id) : [block.id];
              const keepCursor = (() => {
                try {
                  return editor.getTextCursorPosition().block.id === block.id;
                } catch {
                  return false;
                }
              })();
              editor.transact(() => {
                for (const id of targetIds) {
                  convertBlockToType(editor, id, spec.key);
                }
                if (targetIds.length === 1 && !keepCursor) {
                  editor.setTextCursorPosition(block.id, "end");
                }
              });
              editor.focus();
            }}
          >
            {spec.title}
          </Components.Generic.Menu.Item>
        ))}
      </Components.Generic.Menu.Dropdown>
    </Components.Generic.Menu.Root>
  );
}
