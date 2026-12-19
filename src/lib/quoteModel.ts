// ---------------------------------------------------------------------------
// Pure decisions for a quote block's optional attribution line (QUOTE-2):
// normalisation, URL auto-linking, canonical encoding for the editor's string
// prop, `@` query detection, and conversion to/from the single-line TipTap doc.
// ---------------------------------------------------------------------------

import type { JSONContent } from "@tiptap/core";
import { canonical } from "./bookModel";
import { fieldsOf } from "./guards";
import type { AttributionRun } from "./schemas";

type TextRun = Extract<AttributionRun, { type: "text" }>;

type TextStyles = {
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
};

const WEB_URL_RE = /https?:\/\/[^\s<>]+/gi;

function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Strips trailing sentence punctuation from a matched URL (keeping balanced parens). */
function trimTrailingUrlPunct(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (last === "." || last === "," || last === ";" || last === ":" || last === "!" || last === "?") {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")" || last === "]") {
      const open = last === ")" ? "(" : "[";
      const opens = [...url].filter((c) => c === open).length;
      const closes = [...url].filter((c) => c === last).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

/** Splits a plain text string into text and web-link segments for any `http(s)://` URLs. */
export function splitTextWithWebLinks(text: string, styles: TextStyles = {}): AttributionRun[] {
  const clean = cleanStyles(styles);
  const out: AttributionRun[] = [];
  let cursor = 0;
  WEB_URL_RE.lastIndex = 0;
  for (let match = WEB_URL_RE.exec(text); match !== null; match = WEB_URL_RE.exec(text)) {
    const start = match.index;
    const href = trimTrailingUrlPunct(match[0]);
    if (!isWebUrl(href)) continue;
    if (start > cursor) {
      out.push({ type: "text", text: text.slice(cursor, start), styles: clean });
    }
    out.push({ type: "link", href, content: [{ type: "text", text: href, styles: clean }] });
    cursor = start + href.length;
  }
  if (cursor < text.length) {
    out.push({ type: "text", text: text.slice(cursor), styles: clean });
  }
  return out;
}

/** Converts any bare `http(s)://` URLs in plain text runs into clickable `link` runs. */
export function autoLinkAttribution(runs: readonly AttributionRun[]): AttributionRun[] {
  const out: AttributionRun[] = [];
  for (const run of runs) {
    if (run.type === "text") {
      out.push(...splitTextWithWebLinks(run.text, run.styles));
    } else {
      out.push(run);
    }
  }
  return normalizeAttribution(out);
}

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

function normalizeTextRuns(runs: readonly TextRun[]): TextRun[] {
  const out: TextRun[] = [];
  for (const run of runs) {
    if (run.text === "") continue;
    const styles = cleanStyles(run.styles);
    const prev = out[out.length - 1];
    if (prev && sameStyles(prev.styles, styles)) {
      out[out.length - 1] = { type: "text", text: prev.text + run.text, styles };
    } else {
      out.push({ type: "text", text: run.text, styles });
    }
  }
  return out;
}

// Spec: QUOTE-2
/** True when the attribution holds no links and no non-whitespace text. */
export function isAttributionEmpty(runs: readonly AttributionRun[]): boolean {
  return runs.every((r) => {
    if (r.type === "text") return r.text.trim() === "";
    if (r.type === "link") return r.content.every((c) => c.text.trim() === "");
    return false;
  });
}

/**
 * Drops empty text runs and merges adjacent text runs (or links with identical
 * `href`) with matching styles. Collapses whitespace-only attributions to `[]`.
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
    } else if (run.type === "link") {
      if (!isWebUrl(run.href)) continue;
      const content = normalizeTextRuns(run.content);
      if (content.length === 0) continue;
      const prev = out[out.length - 1];
      if (prev && prev.type === "link" && prev.href === run.href) {
        out[out.length - 1] = { type: "link", href: prev.href, content: normalizeTextRuns([...prev.content, ...content]) };
      } else {
        out.push({ type: "link", href: run.href, content });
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

/** Trims leading and trailing whitespace from outer text runs and auto-links bare URLs on commit. */
export function trimAttribution(runs: readonly AttributionRun[]): AttributionRun[] {
  const norm = autoLinkAttribution(runs);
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

function marksForStyles(styles: TextStyles, href?: string): { type: string; attrs?: Record<string, unknown> }[] {
  const marks: { type: string; attrs?: Record<string, unknown> }[] = [];
  if (href) marks.push({ type: "link", attrs: { href } });
  if (styles.bold === true) marks.push({ type: "bold" });
  if (styles.italic === true) marks.push({ type: "italic" });
  if (styles.code === true) marks.push({ type: "code" });
  if (styles.strike === true) marks.push({ type: "strike" });
  return marks;
}

/** Converts stored attribution runs into a single-paragraph TipTap document. */
export function attributionToTipTap(runs: readonly AttributionRun[]): JSONContent {
  const content: JSONContent[] = [];
  for (const run of runs) {
    if (run.type === "text") {
      if (run.text === "") continue;
      const marks = marksForStyles(run.styles);
      content.push(marks.length > 0 ? { type: "text", text: run.text, marks } : { type: "text", text: run.text });
    } else if (run.type === "link") {
      if (!isWebUrl(run.href)) continue;
      for (const child of run.content) {
        if (child.text === "") continue;
        content.push({ type: "text", text: child.text, marks: marksForStyles(child.styles, run.href) });
      }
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
        let href = "";
        for (const m of marks) {
          const mf = fieldsOf(m);
          const mt = mf ? str(mf["type"]) : "";
          if (mt === "bold") styles.bold = true;
          if (mt === "italic") styles.italic = true;
          if (mt === "code") styles.code = true;
          if (mt === "strike") styles.strike = true;
          if (mt === "link") {
            const attrs = fieldsOf(mf?.["attrs"]);
            const rawHref = attrs ? str(attrs["href"]) : "";
            if (isWebUrl(rawHref)) href = rawHref;
          }
        }
        if (href) {
          runs.push({ type: "link", href, content: [{ type: "text", text, styles }] });
        } else {
          runs.push({ type: "text", text, styles });
        }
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
