// ---------------------------------------------------------------------------
// Pure decisions for a quote block's optional attribution line (QUOTE-2):
// normalisation, canonical encoding for the editor's string prop, `@` query
// detection, and conversion to/from the single-line TipTap document.
// ---------------------------------------------------------------------------

import type { JSONContent } from "@tiptap/core";
import { canonical } from "./bookModel";
import { fieldsOf } from "./guards";
import type { AttributionRun } from "./schemas";

type TextStyles = {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
};

function cleanStyles(styles: TextStyles): TextStyles {
  const out: TextStyles = {};
  if (styles.bold === true) out.bold = true;
  if (styles.italic === true) out.italic = true;
  if (styles.code === true) out.code = true;
  if (styles.strike === true) out.strike = true;
  return out;
}

function sameStyles(a: TextStyles, b: TextStyles): boolean {
  return (
    (a.bold === true) === (b.bold === true) &&
    (a.italic === true) === (b.italic === true) &&
    (a.code === true) === (b.code === true) &&
    (a.strike === true) === (b.strike === true)
  );
}

// Spec: QUOTE-2
/** True when the attribution holds no links and no non-whitespace text. */
export function isAttributionEmpty(runs: readonly AttributionRun[]): boolean {
  return runs.every((r) => r.type === "text" && r.text.trim() === "");
}

/**
 * Drops empty text runs and merges adjacent text runs with identical styles.
 * Collapses whitespace-only attributions to `[]`.
 */
export function normalizeAttribution(runs: readonly AttributionRun[]): AttributionRun[] {
  if (isAttributionEmpty(runs)) return [];
  const out: AttributionRun[] = [];
  for (const run of runs) {
    if (run.type === "text") {
      if (run.text === "") continue;
      const styles = cleanStyles(run.styles);
      const prev = out[out.length - 1];
      if (prev && prev.type === "text" && sameStyles(prev.styles, styles)) {
        out[out.length - 1] = { type: "text", text: prev.text + run.text, styles };
      } else {
        out.push({ type: "text", text: run.text, styles });
      }
    } else if (run.type === "pageLink") {
      if (!run.props.pageId) continue;
      out.push({ type: "pageLink", props: { pageId: run.props.pageId, blockId: run.props.blockId } });
    } else {
      if (!run.props.itemId) continue;
      out.push({ type: "libraryLink", props: { itemId: run.props.itemId } });
    }
  }
  return isAttributionEmpty(out) ? [] : out;
}

/** Trims leading and trailing whitespace from outer text runs on commit. */
export function trimAttribution(runs: readonly AttributionRun[]): AttributionRun[] {
  const norm = normalizeAttribution(runs);
  if (norm.length === 0) return [];
  const copy: AttributionRun[] = norm.map((r) => (r.type === "text" ? { ...r } : r));
  const first = copy[0];
  if (first && first.type === "text") {
    copy[0] = { ...first, text: first.text.replace(/^\s+/, "") };
  }
  const last = copy[copy.length - 1];
  if (last && last.type === "text") {
    copy[copy.length - 1] = { ...last, text: last.text.replace(/\s+$/, "") };
  }
  return normalizeAttribution(copy);
}

/** Encodes attribution runs for BlockNote's string prop (`""` when empty). */
export function encodeAttribution(runs: readonly AttributionRun[]): string {
  const norm = normalizeAttribution(runs);
  return norm.length === 0 ? "" : canonical(norm);
}

/**
 * Finds an active `@query` immediately before the cursor in a text segment.
 * `@` starts a mention at the beginning of the segment or after whitespace /
 * opening punctuation, so email addresses like `a@b` don't trigger it.
 */
export function attributionQueryAt(textBeforeCursor: string): { query: string; offset: number } | null {
  const match = /(?:^|[\s([—–-])@([^\n@]*)$/.exec(textBeforeCursor);
  if (!match) return null;
  const query = match[1] ?? "";
  if (query.length > 300) return null;
  const atIndex = textBeforeCursor.length - query.length - 1;
  return { query, offset: atIndex };
}

/** Converts stored attribution runs into a single-paragraph TipTap document. */
export function attributionToTipTap(runs: readonly AttributionRun[]): JSONContent {
  const content: JSONContent[] = [];
  for (const run of runs) {
    if (run.type === "text") {
      if (run.text === "") continue;
      const marks: { type: string }[] = [];
      if (run.styles.bold === true) marks.push({ type: "bold" });
      if (run.styles.italic === true) marks.push({ type: "italic" });
      if (run.styles.code === true) marks.push({ type: "code" });
      if (run.styles.strike === true) marks.push({ type: "strike" });
      content.push(marks.length > 0 ? { type: "text", text: run.text, marks } : { type: "text", text: run.text });
    } else if (run.type === "pageLink") {
      if (!run.props.pageId) continue;
      content.push({ type: "pageLink", attrs: { pageId: run.props.pageId, blockId: run.props.blockId } });
    } else {
      if (!run.props.itemId) continue;
      content.push({ type: "libraryLink", attrs: { itemId: run.props.itemId } });
    }
  }
  return {
    type: "doc",
    content: [content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" }],
  };
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Converts a single-paragraph TipTap document back to stored attribution runs. */
export function tipTapToAttribution(doc: unknown): AttributionRun[] {
  const root = fieldsOf(doc);
  const blocks = root && Array.isArray(root["content"]) ? root["content"] : [];
  const runs: AttributionRun[] = [];
  blocks.forEach((block, index) => {
    if (index > 0) runs.push({ type: "text", text: " ", styles: {} });
    const b = fieldsOf(block);
    const items = b && Array.isArray(b["content"]) ? b["content"] : [];
    for (const item of items) {
      const n = fieldsOf(item);
      if (!n) continue;
      const type = str(n["type"]);
      if (type === "text") {
        const text = str(n["text"]);
        if (!text) continue;
        const marks = Array.isArray(n["marks"]) ? n["marks"] : [];
        const styles: TextStyles = {};
        for (const m of marks) {
          const mf = fieldsOf(m);
          const mt = mf ? str(mf["type"]) : "";
          if (mt === "bold") styles.bold = true;
          if (mt === "italic") styles.italic = true;
          if (mt === "code") styles.code = true;
          if (mt === "strike") styles.strike = true;
        }
        runs.push({ type: "text", text, styles });
      } else if (type === "pageLink") {
        const attrs = fieldsOf(n["attrs"]);
        const pageId = attrs ? str(attrs["pageId"]) : "";
        const blockId = attrs ? str(attrs["blockId"]) : "";
        if (pageId) runs.push({ type: "pageLink", props: { pageId, blockId } });
      } else if (type === "libraryLink") {
        const attrs = fieldsOf(n["attrs"]);
        const itemId = attrs ? str(attrs["itemId"]) : "";
        if (itemId) runs.push({ type: "libraryLink", props: { itemId } });
      }
    }
  });
  return normalizeAttribution(runs);
}
