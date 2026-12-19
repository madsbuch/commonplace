import { describe, expect, test } from "bun:test";
import katex from "katex";
import { math } from "../src/blocks/math";
import { canonical, planSave, snapshotOf, toMarkdown, type BlockRow, type DocBlock } from "../src/lib/bookModel";
import {
  LATEX_COMMANDS,
  applyLatexCompletion,
  extractLatexQuery,
  matchLatexCommands,
} from "../src/lib/latexCompletions";
import { mathToMarkdown, renderDisplayMath } from "../src/lib/mathModel";

describe("display maths rendering", () => {
  // Spec: MATH-1, MATH-2
  test("renders valid single-line and multi-line LaTeX in display mode without errors", () => {
    const simple = renderDisplayMath("\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}");
    expect(simple.error).toBeNull();
    expect(simple.html).toContain("katex-display");

    const aligned = renderDisplayMath("\\begin{aligned}\n  f(x) &= x^2 + 1 \\\\\n  f'(x) &= 2x\n\\end{aligned}");
    expect(aligned.error).toBeNull();
    expect(aligned.html).toContain("katex-display");

    const cases = renderDisplayMath("|x| = \\begin{cases} x & x \\ge 0 \\\\ -x & x < 0 \\end{cases}");
    expect(cases.error).toBeNull();
    expect(cases.html).toContain("katex-display");
  });

  // Spec: MATH-2
  test("empty input renders nothing and invalid LaTeX reports a clean error while still returning preview HTML", () => {
    expect(renderDisplayMath("   ")).toEqual({ html: "", error: null });

    const broken = renderDisplayMath("\\frac{1}{");
    expect(broken.error).not.toBeNull();
    expect(broken.error?.startsWith("KaTeX parse error:")).toBe(false);
    expect(broken.html).toContain("katex");
  });
});

describe("display maths storage and Markdown", () => {
  // Spec: MATH-1, BLK-2
  test("maps between stored `math` rows and editor `mathBlock` without colliding with inline `math`", () => {
    expect(math.stored).toBe("math");
    expect(math.editorTypes).toEqual(["mathBlock"]);

    const latex = "\\sum_{i=1}^n i = \\frac{n(n+1)}{2}";
    const stored = { type: "math", props: {}, content: latex };
    const inEditor = math.toEditor(stored);
    expect(inEditor).toEqual({ type: "mathBlock", props: { latex }, content: undefined });
    expect(math.fromEditor(inEditor)).toEqual(stored);

    const row: BlockRow = {
      id: "blk_m",
      type: "math",
      parentId: "blk_p",
      position: "a0",
      props: "{}",
      content: canonical(latex),
      createdAt: "2026-12-12T11:20:00.000Z",
      updatedAt: "2026-12-12T11:20:00.000Z",
      deletedAt: null,
    };
    const before = snapshotOf("blk_p", [row]);
    const after: DocBlock[] = [{ id: "blk_m", ...math.fromEditor(math.toEditor(stored)), children: [] }];
    expect(planSave("blk_p", before, after)).toEqual({ writes: [], removed: [] });
  });

  // Spec: MATH-3
  test("reads as fenced $$...$$ Markdown for the assistant", () => {
    expect(mathToMarkdown("a^2 + b^2 = c^2")).toBe("$$\na^2 + b^2 = c^2\n$$");
    expect(mathToMarkdown("a = b\nc = d", "  ")).toBe("  $$\n  a = b\n  c = d\n  $$");
    expect(mathToMarkdown("   ")).toBe("$$$$");

    const blocks: DocBlock[] = [
      { id: "m1", type: "math", props: {}, content: "P(A \\mid B) = \\frac{P(B \\mid A) P(A)}{P(B)}", children: [] },
    ];
    expect(toMarkdown(blocks, () => "?")).toBe("$$\nP(A \\mid B) = \\frac{P(B \\mid A) P(A)}{P(B)}\n$$");
  });
});

describe("LaTeX command autocomplete", () => {
  test("extracts the active backslash command token and ignores escaped backslashes", () => {
    expect(extractLatexQuery("A \\union B", 8)).toEqual({ start: 2, end: 8, query: "union" });
    expect(extractLatexQuery("\\", 1)).toBeNull();
    expect(extractLatexQuery("a \\\\b", 5)).toBeNull();
    expect(extractLatexQuery("a \\\\\\cup", 8)).toEqual({ start: 4, end: 8, query: "cup" });
    expect(extractLatexQuery("A \\cup ", 7)).toBeNull();
  });

  test("resolves natural-language aliases like \\union -> \\cup and \\intersect -> \\cap", () => {
    const union = matchLatexCommands("union");
    expect(union[0]?.cmd).toBe("\\cup");

    const intersect = matchLatexCommands("intersect");
    expect(intersect[0]?.cmd).toBe("\\cap");

    const given = matchLatexCommands("given");
    expect(given[0]?.cmd).toBe("\\mid");

    // Case sensitivity prefers capital Greek when typing uppercase.
    expect(matchLatexCommands("Gam")[0]?.cmd).toBe("\\Gamma");
    expect(matchLatexCommands("gam")[0]?.cmd).toBe("\\gamma");

    // Exact unambiguous command with no snippet stays quiet.
    expect(matchLatexCommands("emptyset")).toEqual([]);
  });

  test("applies completions and places the caret inside snippet placeholders", () => {
    const cup = LATEX_COMMANDS.find((c) => c.cmd === "\\cup");
    expect(cup).toBeDefined();
    if (cup) {
      expect(applyLatexCompletion("A \\union B", { start: 2, end: 8 }, cup)).toEqual({
        text: "A \\cup B",
        caret: 6,
      });
    }

    const frac = LATEX_COMMANDS.find((c) => c.cmd === "\\frac");
    expect(frac).toBeDefined();
    if (frac) {
      expect(applyLatexCompletion("x = \\fr", { start: 4, end: 7 }, frac)).toEqual({
        text: "x = \\frac{}{}",
        caret: 10,
      });
    }
  });

  test("every catalog entry renders cleanly with KaTeX", () => {
    for (const item of LATEX_COMMANDS) {
      const src = item.preview ?? item.cmd;
      expect(() => katex.renderToString(src, { throwOnError: true, displayMode: false })).not.toThrow();
    }
  });
});
