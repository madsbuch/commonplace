// ---------------------------------------------------------------------------
// Pure model for checklist item blocks (CHK-1, CHK-2, CHK-3): Markdown input
// rules, stored prop normalisation, and Markdown task-list rendering.
// ---------------------------------------------------------------------------

// Spec: CHK-2
/** Matches `[]` or `[ ]` immediately at the start of a paragraph or bullet item. */
export const CHECKLIST_UNCHECKED_INPUT_RULE = /^\[[ \u00a0]?\]$/;

// Spec: CHK-2
/** Matches `[x]` or `[X]` immediately at the start of a paragraph or bullet item. */
export const CHECKLIST_CHECKED_INPUT_RULE = /^\[[xX]\]$/;

// Spec: CHK-2
/**
 * Text before the cursor in the pre-conversion state when `[]`, `[ ]`, or `[x]`
 * converts a block into a checklist item (either right before `]` is inserted
 * or with `]` already present).
 */
export const CHECKLIST_PREFIX_BEFORE_CONVERT = /^\[[ \u00a0xX]?\]?$/;

// Spec: CHK-2
/** Only paragraphs and bullet list items convert to a checklist item via `[]` (so `- []` also works). */
export function shouldConvertToChecklist(blockType: string | null): boolean {
  return blockType === "paragraph" || blockType === "bulletListItem";
}

// Spec: CHK-2
/** Whether `textBeforeCursor` is the leading `[` / `[ ` / `[x` prefix right before conversion. */
export function isChecklistPrefixBeforeConvert(textBeforeCursor: string): boolean {
  return CHECKLIST_PREFIX_BEFORE_CONVERT.test(textBeforeCursor);
}

// Spec: CHK-1, CHK-3
/** Narrows an arbitrary stored `checked` prop to a boolean, defaulting to `false`. */
export function isChecklistChecked(raw: unknown): boolean {
  return raw === true;
}

// Spec: CHK-3
/** Formats a checklist item block as a Markdown task-list line (`- [ ]` / `- [x]`). */
export function checklistToMarkdown(checked: boolean, text: string, indent = ""): string {
  const marker = checked ? "x" : " ";
  const body = text.replace(/\n/g, `\n${indent}  `);
  return `${indent}- [${marker}] ${body}`;
}
