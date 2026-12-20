// ---------------------------------------------------------------------------
// Unified `/` slash menu for the page editor: coherent categories, consistent
// icons on every item, and platform-aware keyboard shortcut badges.
// ---------------------------------------------------------------------------

import { formatKeyboardShortcut, insertOrUpdateBlockForSlashMenu, type BlockNoteEditor } from "@blocknote/core";
import type { DefaultReactSuggestionItem } from "@blocknote/react";
import {
  BulletListIcon,
  ChatIcon,
  ChecklistIcon,
  CodeIcon,
  DisplayMathIcon,
  DrawIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  ImageIcon,
  InlineMathIcon,
  LeanIcon,
  LibraryIcon,
  LinkItemIcon,
  MicIcon,
  NumberedListIcon,
  ParagraphIcon,
  QuoteIcon,
  StandoutIcon,
  SubpageIcon,
  TableIcon,
} from "../components/Icons";
import { createChat } from "../lib/chats";
import { go, pagePath } from "../lib/navigation";
import { defaultTableData, encodeTableData } from "../lib/tableModel";
import { dbId } from "./ids";
import type { BookSchema } from "./index";

export const SLASH_MENU_GROUPS = ["Text", "Callouts", "Maths & Code", "Notes & Tools"] as const;
export type SlashMenuGroup = (typeof SLASH_MENU_GROUPS)[number];

export type BookEditor = BlockNoteEditor<BookSchema["blockSchema"], BookSchema["inlineContentSchema"], BookSchema["styleSchema"]>;

export interface SlashMenuSpec {
  key: string;
  title: string;
  subtext: string;
  group: SlashMenuGroup;
  aliases: string[];
  badge?: string;
}

/** Pure metadata list for tests and documentation, matching `buildSlashMenuItems` in exact order. */
export const SLASH_MENU_SPECS: readonly SlashMenuSpec[] = [
  // Text
  { key: "heading_1", title: "Heading 1", subtext: "Top-level section heading", group: "Text", aliases: ["h1", "heading1", "heading 1", "title"], badge: "Mod-Alt-1" },
  { key: "heading_2", title: "Heading 2", subtext: "Major section heading", group: "Text", aliases: ["h2", "heading2", "heading 2", "subtitle"], badge: "Mod-Alt-2" },
  { key: "heading_3", title: "Heading 3", subtext: "Subsection heading", group: "Text", aliases: ["h3", "heading3", "heading 3"], badge: "Mod-Alt-3" },
  { key: "paragraph", title: "Paragraph", subtext: "Plain body text", group: "Text", aliases: ["p", "text", "body"], badge: "Mod-Alt-0" },
  { key: "bullet_list", title: "Bullet list", subtext: "Unordered list", group: "Text", aliases: ["ul", "list", "bullet", "bullets"], badge: "Mod-Shift-8" },
  { key: "numbered_list", title: "Numbered list", subtext: "Ordered list", group: "Text", aliases: ["ol", "numbered", "ordered", "list"], badge: "Mod-Shift-7" },
  {
    key: "checklist",
    title: "Checklist item",
    subtext: "Checkable task item (or type [])",
    group: "Text",
    aliases: ["checklist", "check", "checkbox", "todo", "task", "[]", "[ ]"],
    badge: "Mod-Shift-9",
  },
  {
    key: "table",
    title: "Table",
    subtext: "Structured grid with assistive borders",
    group: "Text",
    aliases: ["table", "tabel", "grid", "columns", "rows", "matrix", "compare"],
  },
  // Callouts
  { key: "quote", title: "Quote", subtext: "Quoted passage with optional attribution", group: "Callouts", aliases: ["quote", "blockquote", "quotation", "cite", ">"] },
  {
    key: "standout",
    title: "Standout",
    subtext: "Framed callout box in a chosen tone",
    group: "Callouts",
    aliases: ["standout", "callout", "note", "insight", "question", "warning", "aside", "highlight", "box"],
  },
  // Maths & Code
  {
    key: "display_math",
    title: "Display maths",
    subtext: "Centered LaTeX equation (or type $$ )",
    group: "Maths & Code",
    aliases: ["math", "maths", "equation", "display math", "latex", "tex", "formula", "align", "$$"],
    badge: "Mod-Alt-M",
  },
  {
    key: "inline_math",
    title: "Inline maths",
    subtext: "LaTeX inside text (or type $…$)",
    group: "Maths & Code",
    aliases: ["inline math", "math", "maths", "latex", "tex"],
  },
  { key: "code_block", title: "Code block", subtext: "Syntax-highlighted code", group: "Maths & Code", aliases: ["code", "codeblock", "pre", "snippet"], badge: "Mod-Alt-C" },
  { key: "lean", title: "Lean", subtext: "Lean 4 proof, verified on your computers", group: "Maths & Code", aliases: ["lean", "lean4", "proof", "theorem"] },
  // Notes & Tools
  {
    key: "image",
    title: "Image",
    subtext: "Embed a figure, photo, or screenshot",
    group: "Notes & Tools",
    aliases: ["image", "img", "photo", "picture", "figure", "diagram", "screenshot", "billede"],
  },
  { key: "chat", title: "Chat", subtext: "Assistant chat scoped to this page and @-linked items", group: "Notes & Tools", aliases: ["chat", "ask", "assistant", "ai", "discuss"] },
  {
    key: "voice",
    title: "Voice note",
    subtext: "Record and transcribe on this device",
    group: "Notes & Tools",
    aliases: ["voice", "record", "recording", "dictate", "transcribe", "audio", "speech", "optag", "tale"],
  },
  {
    key: "drawing",
    title: "Drawing",
    subtext: "A sheet to draw on with a pen",
    group: "Notes & Tools",
    aliases: ["drawing", "draw", "sketch", "handwriting", "pen", "stylus", "tegning", "tegn"],
  },
  { key: "subpage", title: "Subpage", subtext: "Create a nested page linked from here", group: "Notes & Tools", aliases: ["page", "subpage", "new page", "child page"] },
  {
    key: "add_library",
    title: "Add to library",
    subtext: "Add an arXiv paper, web post, or PDF and link it here",
    group: "Notes & Tools",
    aliases: ["add to library", "library", "arxiv", "pdf", "paper", "blog", "article", "import", "reference"],
  },
  { key: "link", title: "Link", subtext: "Link a page, block, or library item (or type @)", group: "Notes & Tools", aliases: ["link", "mention", "cite", "@"] },
];

function replaceOrInsert<B extends Parameters<BookEditor["insertBlocks"]>[0][number]>(editor: BookEditor, block: B) {
  const at = editor.getTextCursorPosition().block;
  const empty = at.type === "paragraph" && Array.isArray(at.content) && at.content.length === 0;
  const [inserted] = empty ? editor.replaceBlocks([at], [block]).insertedBlocks : editor.insertBlocks([block], at, "after");
  return inserted;
}

function focusLater(blockId: string, selector: string, delayMs = 0): void {
  setTimeout(() => {
    const el = document.querySelector(`.bn-editor [data-id="${blockId}"] ${selector}`);
    if (el instanceof HTMLElement) el.focus();
  }, delayMs);
}

// Spec: BOOK-7, CHK-1, QUOTE-1, STAND-1, STAND-2, MATH-1, LEAN-1, VOICE-1, CHAT-1, IMG-4, TBL-2, PAGE-3, LNK-7
/** Builds the full `/` slash menu for `editor` with coherent sections and matching icons on every item. */
export function buildSlashMenuItems(
  editor: BookEditor,
  flush: () => Promise<void>,
  onAddToLibrary: () => void,
): DefaultReactSuggestionItem[] {
  const item = (
    key: string,
    icon: React.JSX.Element,
    onItemClick: () => void,
  ): DefaultReactSuggestionItem => {
    const spec = SLASH_MENU_SPECS.find((s) => s.key === key);
    if (!spec) throw new Error(`Unknown slash menu spec: ${key}`);
    return {
      title: spec.title,
      subtext: spec.subtext,
      group: spec.group,
      aliases: spec.aliases,
      ...(spec.badge ? { badge: formatKeyboardShortcut(spec.badge) } : {}),
      icon,
      onItemClick,
    };
  };

  return [
    // Text
    item("heading_1", <Heading1Icon />, () => insertOrUpdateBlockForSlashMenu(editor, { type: "heading", props: { level: 1 } })),
    item("heading_2", <Heading2Icon />, () => insertOrUpdateBlockForSlashMenu(editor, { type: "heading", props: { level: 2 } })),
    item("heading_3", <Heading3Icon />, () => insertOrUpdateBlockForSlashMenu(editor, { type: "heading", props: { level: 3 } })),
    item("paragraph", <ParagraphIcon />, () => insertOrUpdateBlockForSlashMenu(editor, { type: "paragraph" })),
    item("bullet_list", <BulletListIcon />, () => insertOrUpdateBlockForSlashMenu(editor, { type: "bulletListItem" })),
    item("numbered_list", <NumberedListIcon />, () => insertOrUpdateBlockForSlashMenu(editor, { type: "numberedListItem" })),
    item("checklist", <ChecklistIcon />, () => insertOrUpdateBlockForSlashMenu(editor, { type: "checklist", props: { checked: false } })),
    item("table", <TableIcon />, () => {
      const inserted = replaceOrInsert(editor, { type: "tableBlock", props: { data: encodeTableData(defaultTableData()) } });
      if (inserted) focusLater(inserted.id, ".table-cell-view", 0);
    }),

    // Callouts
    item("quote", <QuoteIcon />, () => insertOrUpdateBlockForSlashMenu(editor, { type: "quote" })),
    item("standout", <StandoutIcon />, () => {
      const inserted = replaceOrInsert(editor, { type: "standout", props: { tone: "note" } });
      if (!inserted) return;
      editor.setTextCursorPosition(inserted.id, "end");
      editor.focus();
    }),

    // Maths & Code
    item("display_math", <DisplayMathIcon />, () => {
      const inserted = replaceOrInsert(editor, { type: "mathBlock", props: { latex: "" } });
      if (inserted) focusLater(inserted.id, ".math-block-input", 0);
    }),
    item("inline_math", <InlineMathIcon />, () => {
      editor.insertInlineContent([{ type: "math", props: { latex: "" } }]);
    }),
    item("code_block", <CodeIcon />, () => insertOrUpdateBlockForSlashMenu(editor, { type: "codeBlock" })),
    item("lean", <LeanIcon />, () => {
      const inserted = replaceOrInsert(editor, { type: "lean", props: { name: "", source: "" } });
      if (inserted) focusLater(inserted.id, ".lean-input", 0);
    }),

    // Notes & Tools
    item("image", <ImageIcon />, () => {
      const inserted = replaceOrInsert(editor, {
        type: "imageBlock",
        props: { imageId: "", caption: "", width: 0, naturalWidth: 0, naturalHeight: 0 },
      });
      if (inserted) focusLater(inserted.id, ".image-block-dropzone", 0);
    }),
    item("chat", <ChatIcon />, () => {
      const at = editor.getTextCursorPosition().block;
      const empty = at.type === "paragraph" && Array.isArray(at.content) && at.content.length === 0;
      void createChat().then((chatId) => {
        const block = { type: "chatBlock" as const, props: { chatId, collapsed: false, refs: "[]" } };
        const [inserted] = empty ? editor.replaceBlocks([at], [block]).insertedBlocks : editor.insertBlocks([block], at, "after");
        if (inserted) focusLater(inserted.id, ".chat-composer-input", 50);
      });
    }),
    item("voice", <MicIcon />, () => {
      replaceOrInsert(editor, { type: "voice", props: { text: "", seconds: 0, language: "", model: "" } });
    }),
    item("drawing", <DrawIcon />, () => {
      replaceOrInsert(editor, { type: "drawing", props: {} });
    }),
    item("subpage", <SubpageIcon />, () => {
      const at = editor.getTextCursorPosition().block;
      const [inserted] = editor.insertBlocks([{ type: "page", props: { title: "" } }], at, "after");
      if (!inserted) return;
      void flush().then(() => go(pagePath(dbId(inserted.id))));
    }),
    item("add_library", <LibraryIcon />, () => {
      onAddToLibrary();
    }),
    item("link", <LinkItemIcon />, () => {
      editor.insertInlineContent(["@"]);
    }),
  ];
}
