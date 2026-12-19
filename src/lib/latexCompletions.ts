// ---------------------------------------------------------------------------
// Pure LaTeX command catalog, query extraction, fuzzy/alias matching, and
// snippet insertion for inline ($…$) and display ($$…$$) math autocomplete.
// ---------------------------------------------------------------------------

import katex from "katex";

export interface LatexCommand {
  /** Canonical KaTeX command, e.g. "\\cup". */
  cmd: string;
  /** Short human-readable description, e.g. "Union". */
  label: string;
  /** KaTeX snippet rendered in the suggestion preview column. Defaults to `cmd`. */
  preview?: string;
  /**
   * Optional insertion template with `|` marking the resulting caret position
   * (e.g. `"\\frac{|}{}"`). Defaults to `cmd`.
   */
  insert?: string;
  /** Common alternative names users type (e.g. `["union"]` for `\\cup`). */
  aliases?: readonly string[];
}

export interface LatexQuery {
  /** Index of the leading backslash in the input string. */
  start: number;
  /** Caret index (end of the current command token). */
  end: number;
  /** Letters typed after the backslash (non-empty). */
  query: string;
}

export const LATEX_COMMANDS: readonly LatexCommand[] = [
  // Sets & relations
  { cmd: "\\cup", label: "Union", aliases: ["union", "join"] },
  { cmd: "\\cap", label: "Intersection", aliases: ["intersect", "intersection", "meet"] },
  { cmd: "\\bigcup", label: "Big union", aliases: ["bigunion", "union"] },
  { cmd: "\\bigcap", label: "Big intersection", aliases: ["bigintersect", "intersection"] },
  { cmd: "\\setminus", label: "Set difference", aliases: ["diff", "difference", "minus"] },
  { cmd: "\\in", label: "Element of", aliases: ["member", "element", "belongs"] },
  { cmd: "\\notin", label: "Not element of", aliases: ["notmember", "notelement"] },
  { cmd: "\\ni", label: "Contains element", aliases: ["contains"] },
  { cmd: "\\subset", label: "Proper subset", aliases: ["subset"] },
  { cmd: "\\subseteq", label: "Subset or equal", aliases: ["subset", "subseteq"] },
  { cmd: "\\supset", label: "Proper superset", aliases: ["superset"] },
  { cmd: "\\supseteq", label: "Superset or equal", aliases: ["superset"] },
  { cmd: "\\emptyset", label: "Empty set", aliases: ["empty", "null", "void"] },
  { cmd: "\\varnothing", label: "Empty set (slashed)", aliases: ["empty", "null"] },
  { cmd: "\\sqcup", label: "Disjoint union", aliases: ["disjoint", "coproduct", "union"] },
  { cmd: "\\sqcap", label: "Square intersection", aliases: ["meet"] },

  // Logic & type theory
  { cmd: "\\forall", label: "For all", aliases: ["all", "universal"] },
  { cmd: "\\exists", label: "There exists", aliases: ["exist", "some", "existential"] },
  { cmd: "\\nexists", label: "Does not exist", aliases: ["notexists"] },
  { cmd: "\\neg", label: "Logical not", aliases: ["not", "negation", "lnot"] },
  { cmd: "\\land", label: "Logical and", aliases: ["and", "conjunction", "wedge"] },
  { cmd: "\\lor", label: "Logical or", aliases: ["or", "disjunction", "vee"] },
  { cmd: "\\implies", label: "Implies", aliases: ["then", "arrow", "entails"] },
  { cmd: "\\iff", label: "If and only if", aliases: ["equiv", "biconditional"] },
  { cmd: "\\vdash", label: "Proves / turnstile", aliases: ["proves", "entails", "turnstile", "derives"] },
  { cmd: "\\models", label: "Models / satisfies", aliases: ["satisfies", "entails", "semantic"] },
  { cmd: "\\top", label: "Top / true", aliases: ["true", "unit"] },
  { cmd: "\\bot", label: "Bottom / false", aliases: ["false", "bottom", "absurd", "perp"] },
  { cmd: "\\therefore", label: "Therefore", aliases: ["thus"] },
  { cmd: "\\because", label: "Because", aliases: ["since"] },

  // Arrows & functions
  { cmd: "\\to", label: "Right arrow", aliases: ["arrow", "rightarrow", "func", "function"] },
  { cmd: "\\rightarrow", label: "Right arrow", aliases: ["arrow", "to"] },
  { cmd: "\\leftarrow", label: "Left arrow", aliases: ["arrow", "gets"] },
  { cmd: "\\leftrightarrow", label: "Double arrow", aliases: ["arrow", "bijection"] },
  { cmd: "\\Rightarrow", label: "Double right arrow", aliases: ["implies", "arrow"] },
  { cmd: "\\Leftarrow", label: "Double left arrow", aliases: ["impliedby", "arrow"] },
  { cmd: "\\Leftrightarrow", label: "Double iff arrow", aliases: ["iff", "arrow"] },
  { cmd: "\\mapsto", label: "Maps to", aliases: ["maps", "lambda", "arrow"] },
  { cmd: "\\hookrightarrow", label: "Inclusion / injection", aliases: ["inject", "embed", "hook"] },
  { cmd: "\\twoheadrightarrow", label: "Surjection", aliases: ["surject", "onto"] },
  { cmd: "\\circ", label: "Composition", aliases: ["compose", "composition", "ring"] },

  // Operators & comparisons
  { cmd: "\\times", label: "Cartesian product / times", aliases: ["cross", "product", "cartesian", "mul"] },
  { cmd: "\\cdot", label: "Centered dot", aliases: ["dot", "mul"] },
  { cmd: "\\otimes", label: "Tensor product", aliases: ["tensor"] },
  { cmd: "\\oplus", label: "Direct sum / XOR", aliases: ["xor", "directsum"] },
  { cmd: "\\pm", label: "Plus-minus", aliases: ["plusminus"] },
  { cmd: "\\mp", label: "Minus-plus", aliases: ["minusplus"] },
  { cmd: "\\div", label: "Division", aliases: ["divide"] },
  { cmd: "\\neq", label: "Not equal", aliases: ["ne", "notequal"] },
  { cmd: "\\leq", label: "Less or equal", aliases: ["le", "less"] },
  { cmd: "\\geq", label: "Greater or equal", aliases: ["ge", "greater"] },
  { cmd: "\\approx", label: "Approximately equal", aliases: ["roughly", "about"] },
  { cmd: "\\equiv", label: "Equivalent / congruent", aliases: ["congruent", "identical"] },
  { cmd: "\\sim", label: "Distributed as / similar", aliases: ["distributed", "tilde", "similar"] },
  { cmd: "\\simeq", label: "Isomorphic / similar or equal", aliases: ["iso", "isomorphic"] },
  { cmd: "\\cong", label: "Congruent / isomorphic", aliases: ["iso", "isomorphic", "congruent"] },
  { cmd: "\\propto", label: "Proportional to", aliases: ["proportional"] },
  { cmd: "\\mid", label: "Given / divides", aliases: ["given", "pipe", "bar", "conditional"] },
  { cmd: "\\parallel", label: "Parallel", aliases: ["par"] },
  { cmd: "\\perp", label: "Perpendicular / independent", aliases: ["orthogonal", "independent"] },
  { cmd: "\\ll", label: "Much less than", aliases: ["muchless"] },
  { cmd: "\\gg", label: "Much greater than", aliases: ["muchgreater"] },
  { cmd: "\\coloneqq", label: "Defined as (:=)", aliases: ["def", "define", "assign"] },

  // Structures & calculus
  { cmd: "\\frac", label: "Fraction", preview: "\\frac{a}{b}", insert: "\\frac{|}{}", aliases: ["fraction", "divide", "over"] },
  { cmd: "\\sqrt", label: "Square root", preview: "\\sqrt{x}", insert: "\\sqrt{|}", aliases: ["root"] },
  { cmd: "\\sum", label: "Summation", preview: "\\sum_{i=1}^n", aliases: ["summation", "sigma"] },
  { cmd: "\\prod", label: "Product", preview: "\\prod_{i=1}^n", aliases: ["product", "pi"] },
  { cmd: "\\int", label: "Integral", preview: "\\int_a^b", aliases: ["integral"] },
  { cmd: "\\iint", label: "Double integral", preview: "\\iint", aliases: ["integral"] },
  { cmd: "\\oint", label: "Contour integral", preview: "\\oint", aliases: ["integral"] },
  { cmd: "\\lim", label: "Limit", preview: "\\lim_{x \\to 0}", aliases: ["limit"] },
  { cmd: "\\partial", label: "Partial derivative", aliases: ["del", "deriv"] },
  { cmd: "\\nabla", label: "Gradient / nabla", aliases: ["grad", "gradient"] },
  { cmd: "\\infty", label: "Infinity", aliases: ["infinity", "inf"] },
  { cmd: "\\binom", label: "Binomial coefficient", preview: "\\binom{n}{k}", insert: "\\binom{|}{}", aliases: ["choose", "binomial"] },
  { cmd: "\\arg\\max", label: "Argmax", preview: "\\arg\\max", aliases: ["argmax"] },
  { cmd: "\\arg\\min", label: "Argmin", preview: "\\arg\\min", aliases: ["argmin"] },
  { cmd: "\\log", label: "Logarithm" },
  { cmd: "\\ln", label: "Natural log" },
  { cmd: "\\exp", label: "Exponential" },
  { cmd: "\\sin", label: "Sine" },
  { cmd: "\\cos", label: "Cosine" },
  { cmd: "\\tan", label: "Tangent" },
  { cmd: "\\det", label: "Determinant" },
  { cmd: "\\Pr", label: "Probability", aliases: ["prob", "probability"] },

  // Blackboard bold & number sets
  { cmd: "\\mathbb{R}", label: "Real numbers", aliases: ["reals", "real", "R"] },
  { cmd: "\\mathbb{N}", label: "Natural numbers", aliases: ["naturals", "nat", "N"] },
  { cmd: "\\mathbb{Z}", label: "Integers", aliases: ["integers", "int", "Z"] },
  { cmd: "\\mathbb{Q}", label: "Rational numbers", aliases: ["rationals", "Q"] },
  { cmd: "\\mathbb{C}", label: "Complex numbers", aliases: ["complex", "C"] },
  { cmd: "\\mathbb{E}", label: "Expectation", aliases: ["expectation", "expected", "E"] },
  { cmd: "\\mathbb{P}", label: "Probability measure", aliases: ["probability", "prob", "P"] },
  { cmd: "\\mathbb", label: "Blackboard bold", preview: "\\mathbb{A}", insert: "\\mathbb{|}", aliases: ["bb"] },
  { cmd: "\\mathcal", label: "Calligraphic", preview: "\\mathcal{A}", insert: "\\mathcal{|}", aliases: ["cal"] },
  { cmd: "\\mathbf", label: "Bold math", preview: "\\mathbf{x}", insert: "\\mathbf{|}", aliases: ["bold", "bf"] },
  { cmd: "\\mathrm", label: "Roman (upright)", preview: "\\mathrm{d}", insert: "\\mathrm{|}", aliases: ["roman", "upright"] },
  { cmd: "\\text", label: "Plain text", preview: "\\text{text}", insert: "\\text{|}", aliases: ["txt"] },
  { cmd: "\\operatorname", label: "Operator name", preview: "\\operatorname{op}", insert: "\\operatorname{|}", aliases: ["op"] },

  // Accents & decorations
  { cmd: "\\hat", label: "Hat accent", preview: "\\hat{x}", insert: "\\hat{|}" },
  { cmd: "\\bar", label: "Bar accent", preview: "\\bar{x}", insert: "\\bar{|}" },
  { cmd: "\\tilde", label: "Tilde accent", preview: "\\tilde{x}", insert: "\\tilde{|}" },
  { cmd: "\\vec", label: "Vector arrow", preview: "\\vec{x}", insert: "\\vec{|}", aliases: ["vector"] },
  { cmd: "\\overline", label: "Overline", preview: "\\overline{x}", insert: "\\overline{|}", aliases: ["bar", "closure", "conjugate"] },
  { cmd: "\\underline", label: "Underline", preview: "\\underline{x}", insert: "\\underline{|}" },
  { cmd: "\\underbrace", label: "Underbrace", preview: "\\underbrace{a+b}_{n}", insert: "\\underbrace{|}_{}" },
  { cmd: "\\overbrace", label: "Overbrace", preview: "\\overbrace{a+b}^{n}", insert: "\\overbrace{|}^{}" },

  // Delimiters & dots
  { cmd: "\\langle", label: "Left angle bracket", aliases: ["angle", "bra"] },
  { cmd: "\\rangle", label: "Right angle bracket", aliases: ["angle", "ket"] },
  { cmd: "\\lfloor", label: "Left floor", aliases: ["floor"] },
  { cmd: "\\rfloor", label: "Right floor", aliases: ["floor"] },
  { cmd: "\\lceil", label: "Left ceiling", aliases: ["ceil", "ceiling"] },
  { cmd: "\\rceil", label: "Right ceiling", aliases: ["ceil", "ceiling"] },
  { cmd: "\\|", label: "Double vertical bar (norm)", aliases: ["norm"] },
  { cmd: "\\dots", label: "Ellipsis", aliases: ["ellipsis", "ldots"] },
  { cmd: "\\cdots", label: "Centered ellipsis", aliases: ["ellipsis", "dots"] },
  { cmd: "\\vdots", label: "Vertical ellipsis", aliases: ["dots"] },
  { cmd: "\\ddots", label: "Diagonal ellipsis", aliases: ["dots"] },
  { cmd: "\\left(", label: "Auto-sized parens", preview: "\\left(x\\right)", insert: "\\left(|\\right)", aliases: ["parens"] },
  { cmd: "\\left\\{", label: "Auto-sized braces", preview: "\\left\\{x\\right\\}", insert: "\\left\\{|\\right\\}", aliases: ["set", "braces"] },

  // Environments
  {
    cmd: "\\begin{aligned}",
    label: "Aligned equations",
    preview: "\\begin{aligned}a &= b\\\\ c &= d\\end{aligned}",
    insert: "\\begin{aligned}\n  |\n\\end{aligned}",
    aliases: ["align", "aligned", "multiline"],
  },
  {
    cmd: "\\begin{cases}",
    label: "Piecewise cases",
    preview: "\\begin{cases}a & x>0\\\\ b & x\\le 0\\end{cases}",
    insert: "\\begin{cases}\n  | & \\\\\n  & \n\\end{cases}",
    aliases: ["cases", "piecewise"],
  },
  {
    cmd: "\\begin{pmatrix}",
    label: "Parenthesized matrix",
    preview: "\\begin{pmatrix}a & b\\\\ c & d\\end{pmatrix}",
    insert: "\\begin{pmatrix}\n  | & \\\\\n  & \n\\end{pmatrix}",
    aliases: ["matrix", "pmatrix"],
  },
  {
    cmd: "\\begin{bmatrix}",
    label: "Bracketed matrix",
    preview: "\\begin{bmatrix}a & b\\\\ c & d\\end{bmatrix}",
    insert: "\\begin{bmatrix}\n  | & \\\\\n  & \n\\end{bmatrix}",
    aliases: ["matrix", "bmatrix"],
  },

  // Greek letters (lowercase)
  { cmd: "\\alpha", label: "Greek alpha" },
  { cmd: "\\beta", label: "Greek beta" },
  { cmd: "\\gamma", label: "Greek gamma" },
  { cmd: "\\delta", label: "Greek delta" },
  { cmd: "\\epsilon", label: "Greek epsilon" },
  { cmd: "\\varepsilon", label: "Greek varepsilon", aliases: ["epsilon"] },
  { cmd: "\\zeta", label: "Greek zeta" },
  { cmd: "\\eta", label: "Greek eta" },
  { cmd: "\\theta", label: "Greek theta" },
  { cmd: "\\iota", label: "Greek iota" },
  { cmd: "\\kappa", label: "Greek kappa" },
  { cmd: "\\lambda", label: "Greek lambda" },
  { cmd: "\\mu", label: "Greek mu" },
  { cmd: "\\nu", label: "Greek nu" },
  { cmd: "\\xi", label: "Greek xi" },
  { cmd: "\\pi", label: "Greek pi" },
  { cmd: "\\rho", label: "Greek rho" },
  { cmd: "\\sigma", label: "Greek sigma" },
  { cmd: "\\tau", label: "Greek tau" },
  { cmd: "\\upsilon", label: "Greek upsilon" },
  { cmd: "\\phi", label: "Greek phi" },
  { cmd: "\\varphi", label: "Greek varphi", aliases: ["phi"] },
  { cmd: "\\chi", label: "Greek chi" },
  { cmd: "\\psi", label: "Greek psi" },
  { cmd: "\\omega", label: "Greek omega" },

  // Greek letters (uppercase)
  { cmd: "\\Gamma", label: "Greek capital Gamma" },
  { cmd: "\\Delta", label: "Greek capital Delta" },
  { cmd: "\\Theta", label: "Greek capital Theta" },
  { cmd: "\\Lambda", label: "Greek capital Lambda" },
  { cmd: "\\Xi", label: "Greek capital Xi" },
  { cmd: "\\Pi", label: "Greek capital Pi" },
  { cmd: "\\Sigma", label: "Greek capital Sigma" },
  { cmd: "\\Phi", label: "Greek capital Phi" },
  { cmd: "\\Psi", label: "Greek capital Psi" },
  { cmd: "\\Omega", label: "Greek capital Omega" },
];

/**
 * Extracts the LaTeX command token immediately before `caret` (e.g. `\union` ->
 * `{ start, end, query: "union" }`). Returns `null` if the caret is not inside
 * a `\letters` token or if the backslash itself is escaped (`\\`).
 */
export function extractLatexQuery(text: string, caret: number): LatexQuery | null {
  const pos = Math.max(0, Math.min(caret, text.length));
  let i = pos;
  while (i > 0 && /[a-zA-Z]/.test(text[i - 1] ?? "")) i--;
  if (i === pos) return null; // require at least one letter after `\`
  if (i === 0 || text[i - 1] !== "\\") return null;

  // Count consecutive backslashes immediately before the letters; an even count
  // (like `\\` for a line break) means the backslash is escaped, not a command.
  let slashes = 0;
  let k = i - 1;
  while (k >= 0 && text[k] === "\\") {
    slashes++;
    k--;
  }
  if (slashes % 2 === 0) return null;

  return {
    start: i - 1,
    end: pos,
    query: text.slice(i, pos),
  };
}

function scoreCommand(item: LatexCommand, rawQuery: string): number {
  const q = rawQuery.toLowerCase();
  const cmdName = item.cmd.startsWith("\\") ? item.cmd.slice(1) : item.cmd;
  const cmdLower = cmdName.toLowerCase();

  // Exact command match (prefer matching case, e.g. `\Gamma` vs `\gamma`).
  if (cmdName === rawQuery) return 1000;
  if (cmdLower === q) return 950;

  // Exact alias match (e.g. `\union` -> `\cup`).
  if (item.aliases?.some((a) => a.toLowerCase() === q)) return 900;

  // Command prefix match (prefer matching case, then shorter commands).
  if (cmdName.startsWith(rawQuery)) return 800 - cmdName.length;
  if (cmdLower.startsWith(q)) return 750 - cmdName.length;

  // Alias prefix match (e.g. `\uni` -> `\cup` via alias `union`).
  if (item.aliases?.some((a) => a.toLowerCase().startsWith(q))) return 650 - cmdName.length;

  // Substring in command name.
  if (cmdLower.includes(q)) return 500 - cmdName.length;

  // Substring in alias.
  if (item.aliases?.some((a) => a.toLowerCase().includes(q))) return 400 - cmdName.length;

  // Word prefix in label.
  if (item.label.toLowerCase().split(/\s+/).some((w) => w.startsWith(q))) return 300 - cmdName.length;

  return 0;
}

/**
 * Returns up to `limit` matching LaTeX commands ranked by relevance.
 * Returns `[]` if the user has already typed an exact, unambiguous command with
 * no snippet placeholders (so Enter/Tab aren't hijacked needlessly).
 */
export function matchLatexCommands(query: string, limit = 8): LatexCommand[] {
  if (!query) return [];
  const scored: Array<{ item: LatexCommand; score: number }> = [];
  for (const item of LATEX_COMMANDS) {
    const score = scoreCommand(item, query);
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || a.item.cmd.length - b.item.cmd.length);
  const top = scored.slice(0, limit).map((s) => s.item);

  // If the sole match is already typed verbatim and has no snippet cursor, stay quiet.
  if (top.length === 1 && top[0] && top[0].cmd === `\\${query}` && !top[0].insert) {
    return [];
  }
  return top;
}

/**
 * Replaces the active `\query` range with the chosen command (or its snippet)
 * and returns the updated text and next caret offset.
 */
export function applyLatexCompletion(
  text: string,
  range: Pick<LatexQuery, "start" | "end">,
  item: LatexCommand,
): { text: string; caret: number } {
  const template = item.insert ?? item.cmd;
  const marker = template.indexOf("|");
  const inserted = marker === -1 ? template : template.slice(0, marker) + template.slice(marker + 1);
  const next = text.slice(0, range.start) + inserted + text.slice(range.end);
  const caret = range.start + (marker === -1 ? inserted.length : marker);
  return { text: next, caret };
}

const previewCache = new Map<string, string>();

/** Renders a command's preview symbol via KaTeX, caching the HTML string. */
export function renderLatexPreview(item: LatexCommand): string {
  const src = item.preview ?? item.cmd;
  const cached = previewCache.get(src);
  if (cached !== undefined) return cached;
  const html = katex.renderToString(src, {
    displayMode: false,
    throwOnError: false,
    output: "htmlAndMathml",
  });
  previewCache.set(src, html);
  return html;
}
