import { LIBRARY_LINK } from "./bookModel";
import { fieldsOf } from "./guards";

// Spec: BLK-9
export const TURN_INTO_KEYS = [
  "paragraph",
  "heading_1",
  "heading_2",
  "heading_3",
  "bullet_list",
  "numbered_list",
  "checklist",
  "quote",
  "standout",
  "code_block",
] as const;

export type TurnIntoKey = (typeof TURN_INTO_KEYS)[number];

export interface TurnIntoSpec {
  key: TurnIntoKey;
  title: string;
}

/** The text-bearing block forms any convertible block can be turned into, in menu order. */
export const TURN_INTO_SPECS: readonly TurnIntoSpec[] = [
  { key: "paragraph", title: "Paragraph" },
  { key: "heading_1", title: "Heading 1" },
  { key: "heading_2", title: "Heading 2" },
  { key: "heading_3", title: "Heading 3" },
  { key: "bullet_list", title: "Bullet list" },
  { key: "numbered_list", title: "Numbered list" },
  { key: "checklist", title: "Checklist item" },
  { key: "quote", title: "Quote" },
  { key: "standout", title: "Standout" },
  { key: "code_block", title: "Code block" },
];

/** Which convertible form `block` currently has, or `null` for non-text blocks (images, tables, drawings, …). */
export function turnIntoKeyOfBlock(block: { type: string; props?: unknown }): TurnIntoKey | null {
  switch (block.type) {
    case "paragraph":
      return "paragraph";
    case "heading": {
      const level = fieldsOf(block.props)?.["level"];
      if (level === 2) return "heading_2";
      if (level === 3) return "heading_3";
      return "heading_1";
    }
    case "bulletListItem":
      return "bullet_list";
    case "numberedListItem":
      return "numbered_list";
    case "checklist":
      return "checklist";
    case "quote":
      return "quote";
    case "standout":
      return "standout";
    case "codeBlock":
      return "code_block";
    default:
      return null;
  }
}

export function isConvertibleBlock(block: { type: string; props?: unknown }): boolean {
  return turnIntoKeyOfBlock(block) !== null;
}

/**
 * Extracts plain text (keeping `\n` line breaks, `$…$` inline maths, and link
 * labels/titles) when converting between rich inline blocks and plain-text code
 * blocks.
 */
export function inlineRunsToPlainText(
  content: unknown,
  pageTitle: (id: string) => string = (id) => id,
  itemTitle: (id: string) => string = (id) => id,
): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((run: unknown) => {
      const f = fieldsOf(run);
      if (!f) return "";
      const type = f["type"];
      if (type === "text") return typeof f["text"] === "string" ? f["text"] : "";
      if (type === "link") return inlineRunsToPlainText(f["content"], pageTitle, itemTitle);
      const props = fieldsOf(f["props"]);
      if (type === "math") {
        const latex = props && typeof props["latex"] === "string" ? props["latex"] : "";
        return `$${latex}$`;
      }
      if (type === "pageLink") {
        const pageId = props && typeof props["pageId"] === "string" ? props["pageId"] : "";
        return pageTitle(pageId);
      }
      if (type === LIBRARY_LINK) {
        const itemId = props && typeof props["itemId"] === "string" ? props["itemId"] : "";
        return itemTitle(itemId);
      }
      return "";
    })
    .join("");
}
