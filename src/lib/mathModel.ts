// ---------------------------------------------------------------------------
// Pure model for display maths blocks (MATH-1, MATH-2, MATH-3): KaTeX
// display-mode rendering with clean error extraction, and fenced `$$…$$`
// Markdown output for the assistant.
// ---------------------------------------------------------------------------

import katex from "katex";

export interface RenderedDisplayMath {
  html: string;
  error: string | null;
}

/** Strips KaTeX's verbose prefix so parse errors read cleanly inline. */
function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^KaTeX parse error:\s*/i, "").trim();
}

// Spec: MATH-1, MATH-2
/** Renders multi-line LaTeX in display mode, returning both HTML and any parse error. */
export function renderDisplayMath(latex: string): RenderedDisplayMath {
  if (latex.trim() === "") return { html: "", error: null };
  try {
    const html = katex.renderToString(latex, {
      displayMode: true,
      throwOnError: true,
      output: "htmlAndMathml",
    });
    return { html, error: null };
  } catch (err) {
    const html = katex.renderToString(latex, {
      displayMode: true,
      throwOnError: false,
      output: "htmlAndMathml",
    });
    return { html, error: cleanError(err) };
  }
}

// Spec: MATH-3
/** A display maths block as fenced `$$…$$` LaTeX for the assistant. */
export function mathToMarkdown(latex: string, indent = ""): string {
  const body = latex.trim();
  if (!body) return `${indent}$$$$`;
  const lines = body
    .split("\n")
    .map((line) => `${indent}${line}`)
    .join("\n");
  return `${indent}$$\n${lines}\n${indent}$$`;
}
