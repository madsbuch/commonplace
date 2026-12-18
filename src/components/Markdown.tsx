import { memo } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { openUrl } from "@tauri-apps/plugin-opener";
import { splitTypeIds } from "../lib/entities";
import { go } from "../lib/navigation";
import { EntityChip } from "./EntityChip";

const ENTITY = "entity:";

/** Ids of ours in the text as links to `entity:<id>`, which render as chips (not inside code, nor in a link's address). */
function linkIds(text: string): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`|\]\([^)\s]*\))/)
    .map((part, i) => (i % 2 === 1 ? part : splitTypeIds(part).map((p) => (typeof p === "string" ? p : `[${p.id}](${ENTITY}${p.id})`)).join("")))
    .join("");
}

// Spec: CHAT-8
/**
 * How the answer's parts are drawn, made once: a component made afresh on
 * each render is a new type to React, which then replaces every link with a
 * new element whenever the answer renders again. A press that moves focus
 * (out of the chat's box) renders it again between mouse down and up, and
 * the browser sends no click to a link replaced meanwhile.
 */
const COMPONENTS: Components = {
  table: ({ children }) => (
    <div className="md-table-wrap">
      <table className="md-table">{children}</table>
    </div>
  ),
  a: ({ href, children }) => {
    if (href?.startsWith(ENTITY)) return <EntityChip id={href.slice(ENTITY.length)} />;
    return (
      <a
        href={href}
        onClick={(e) => {
          e.preventDefault();
          if (href && /^https?:\/\//.test(href)) void openUrl(href);
          // Spec: CHAT-8
          // An address of the app's own (`/library/lib_…#page=12`) opens here.
          else if (href?.startsWith("/") && !href.startsWith("//")) go(href);
        }}
      >
        {children}
      </a>
    );
  },
};

const REMARK = [remarkGfm, remarkMath];
const REHYPE = [rehypeKatex];
const urlTransform = (url: string) => (url.startsWith(ENTITY) ? url : defaultUrlTransform(url));

/**
 * An assistant message: Markdown with maths, ids of pages, blocks, library
 * items, people and institutions as chips (CHAT-7). Links to the web open in
 * the system browser, never in the app's window; the app's own addresses open
 * in the app (CHAT-8).
 */
export const Markdown = memo(function Markdown(props: { text: string }) {
  return (
    <ReactMarkdown remarkPlugins={REMARK} rehypePlugins={REHYPE} urlTransform={urlTransform} components={COMPONENTS}>
      {linkIds(props.text)}
    </ReactMarkdown>
  );
});
