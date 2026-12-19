import { describe, expect, test } from "bun:test";
import { quote, QUOTE_INPUT_RULE, shouldConvertToQuote, splitQuotePasteLines } from "../src/blocks/quote";
import { blockLibraryLinks, canonical, planSave, snapshotOf, toMarkdown, type BlockRow, type DocBlock } from "../src/lib/bookModel";
import {
  attributionQueryAt,
  attributionToTipTap,
  encodeAttribution,
  isAttributionEmpty,
  normalizeAttribution,
  splitTextWithWebLinks,
  tipTapToAttribution,
  trimAttribution,
} from "../src/lib/quoteModel";
import { parseAttributionJson, parseAttributionValue, type AttributionRun } from "../src/lib/schemas";

const txt = (text: string, styles: { bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean } = {}): AttributionRun => ({
  type: "text",
  text,
  styles,
});
const pageLink = (pageId: string, blockId = ""): AttributionRun => ({ type: "pageLink", props: { pageId, blockId } });
const libLink = (itemId: string): AttributionRun => ({ type: "libraryLink", props: { itemId } });

describe("quote attribution parsing and normalisation", () => {
  // Spec: QUOTE-2, keel.JSN-3
  test("parses valid runs strictly, dropping unknown fields and invalid entries", () => {
    const parsed = parseAttributionValue([
      { type: "text", text: "Martin-Löf", styles: { italic: true, extra: 1 }, stray: true },
      { type: "libraryLink", props: { itemId: "lib_1", extra: "x" } },
      { type: "pageLink", props: { pageId: "blk_p" } },
      { type: "bogus", text: "ignored" },
      { type: "text", text: 42 },
    ]);
    expect(parsed).toEqual([
      { type: "text", text: "Martin-Löf", styles: { italic: true } },
      { type: "libraryLink", props: { itemId: "lib_1" } },
      { type: "pageLink", props: { pageId: "blk_p", blockId: "" } },
    ]);
    expect(parseAttributionJson("")).toEqual([]);
    expect(parseAttributionJson("{not json")).toEqual([]);
  });

  // Spec: QUOTE-2
  test("empty and whitespace-only attributions collapse to nothing", () => {
    expect(isAttributionEmpty([])).toBe(true);
    expect(isAttributionEmpty([txt("   \t ")])).toBe(true);
    expect(isAttributionEmpty([libLink("lib_1")])).toBe(false);
    expect(normalizeAttribution([txt("   ")])).toEqual([]);
    expect(encodeAttribution([txt("   ")])).toBe("");
  });

  test("normalising merges matching text runs and trimming strips only outer spaces", () => {
    const merged = normalizeAttribution([txt("Per "), txt("Martin-Löf"), txt(", "), txt("ITT", { italic: true })]);
    expect(merged).toEqual([txt("Per Martin-Löf, "), txt("ITT", { italic: true })]);

    const trimmed = trimAttribution([txt("  see "), libLink("lib_1"), txt(" , §3  ")]);
    expect(trimmed).toEqual([txt("see "), libLink("lib_1"), txt(" , §3")]);
  });

  test("detects @ queries in the attribution without firing on email addresses", () => {
    expect(attributionQueryAt("@")).toEqual({ query: "", offset: 0 });
    expect(attributionQueryAt("@Simple")).toEqual({ query: "Simple", offset: 0 });
    expect(attributionQueryAt("See @Attention is")).toEqual({ query: "Attention is", offset: 4 });
    expect(attributionQueryAt("(@lib")).toEqual({ query: "lib", offset: 1 });
    expect(attributionQueryAt("mads@example.com")).toBeNull();
    expect(attributionQueryAt("no mention here")).toBeNull();
  });

  // Spec: QUOTE-2
  test("round-trips through TipTap JSON with text styles and inline links", () => {
    const runs: AttributionRun[] = [
      txt("Per Martin-Löf, "),
      txt("Intuitionistic Type Theory", { italic: true }),
      txt(" · "),
      libLink("lib_itt"),
      txt(" (see "),
      pageLink("blk_p1", "blk_b1"),
      txt(")"),
    ];
    expect(tipTapToAttribution(attributionToTipTap(runs))).toEqual(runs);
    expect(tipTapToAttribution(attributionToTipTap([]))).toEqual([]);
  });
});

describe("quote block storage and Markdown", () => {
  // Spec: QUOTE-1, QUOTE-2, BLK-2
  test("converts between stored blocks and editor blocks without leaving empty attribution props", () => {
    const plain = quote.toEditor({ type: "quote", props: {}, content: [txt("A thought.")] });
    expect(plain).toEqual({ type: "quote", props: { attribution: "" }, content: [txt("A thought.")] });
    expect(quote.fromEditor(plain)).toEqual({ type: "quote", props: {}, content: [txt("A thought.")] });

    const attr: AttributionRun[] = [txt("Author, "), libLink("lib_1")];
    const withAttr = quote.toEditor({ type: "quote", props: { attribution: attr }, content: [txt("A quote.")] });
    expect(withAttr.props["attribution"]).toBe(canonical(attr));
    expect(quote.fromEditor(withAttr)).toEqual({ type: "quote", props: { attribution: attr }, content: [txt("A quote.")] });

    // An unchanged quote writes nothing on save.
    const row: BlockRow = {
      id: "blk_q",
      type: "quote",
      parentId: "blk_p",
      position: "a0",
      props: canonical({ attribution: attr }),
      content: canonical([txt("A quote.")]),
      createdAt: "2026-12-12T10:00:00.000Z",
      updatedAt: "2026-12-12T10:00:00.000Z",
      deletedAt: null,
    };
    const before = snapshotOf("blk_p", [row]);
    const roundTripped = quote.fromEditor(quote.toEditor({ type: "quote", props: { attribution: attr }, content: [txt("A quote.")] }));
    const after: DocBlock[] = [{ id: "blk_q", ...roundTripped, children: [] }];
    expect(planSave("blk_p", before, after)).toEqual({ writes: [], removed: [] });
  });

  // Spec: QUOTE-1, QUOTE-3
  test("reads as Markdown with its attribution, and library links in attribution are counted", () => {
    const blocks: DocBlock[] = [
      { id: "q1", type: "quote", props: {}, content: [txt("Line one\nLine two")], children: [] },
      {
        id: "q2",
        type: "quote",
        props: { attribution: [txt("Vaswani et al., "), libLink("lib_attn"), txt(" ("), pageLink("blk_notes"), txt(")")] },
        content: [txt("Attention is all you need.")],
        children: [],
      },
    ];
    const md = toMarkdown(blocks, (id) => (id === "blk_notes" ? "Transformers" : "?"));
    expect(md).toBe("> Line one\n> Line two\n\n> Attention is all you need.\n> — Vaswani et al., lib_attn ([[Transformers]])");

    expect(blockLibraryLinks([txt("in body "), libLink("lib_a")], { attribution: [libLink("lib_b"), libLink("lib_a")] })).toEqual([
      "lib_a",
      "lib_b",
    ]);
  });

  // Spec: QUOTE-1
  test("`> ` input rule only triggers on a leading space in a plain paragraph, never on Enter or inside lists", () => {
    expect(QUOTE_INPUT_RULE.test("> ")).toBe(true);
    expect(QUOTE_INPUT_RULE.test(">\u00a0")).toBe(true);
    expect(QUOTE_INPUT_RULE.test(">\n")).toBe(false);
    expect(QUOTE_INPUT_RULE.test("a > ")).toBe(false);
    expect(QUOTE_INPUT_RULE.test(">> ")).toBe(false);

    expect(shouldConvertToQuote("paragraph")).toBe(true);
    expect(shouldConvertToQuote("bulletListItem")).toBe(false);
    expect(shouldConvertToQuote("numberedListItem")).toBe(false);
    expect(shouldConvertToQuote("heading")).toBe(false);
    expect(shouldConvertToQuote(null)).toBe(false);
  });

  // Spec: QUOTE-1
  test("splits multiline pasted text while preserving blank lines and leaves single-line text alone", () => {
    expect(splitQuotePasteLines("Single line quote")).toBeNull();
    const sample =
      "There are three boxes:\r\n\r\na box containing two gold coins,\na box containing two silver coins,\na box containing one gold coin and one silver coin.";
    expect(splitQuotePasteLines(sample)).toEqual([
      "There are three boxes:",
      "",
      "a box containing two gold coins,",
      "a box containing two silver coins,",
      "a box containing one gold coin and one silver coin.",
    ]);
  });

  // Spec: QUOTE-2, QUOTE-3
  test("supports pasted web links in attribution, round-trips through TipTap, and serializes to Markdown", () => {
    const url = "https://en.wikipedia.org/wiki/Bertrand%27s_box_paradox";
    const linked = trimAttribution([txt(`  ${url}  `)]);
    expect(linked).toEqual([{ type: "link", href: url, content: [txt(url)] }]);

    // Strips trailing sentence punctuation while keeping balanced parens.
    expect(splitTextWithWebLinks(`See ${url}.`)).toEqual([
      txt("See "),
      { type: "link", href: url, content: [txt(url)] },
      txt("."),
    ]);

    // Rejects non-http(s) URLs in schema parsing.
    expect(
      parseAttributionValue([
        { type: "link", href: "javascript:alert(1)", content: [txt("bad")] },
        { type: "link", href: url, content: [txt("Bertrand's box paradox")] },
      ]),
    ).toEqual([{ type: "link", href: url, content: [txt("Bertrand's box paradox")] }]);

    // Round-trips through TipTap JSON.
    const runs: AttributionRun[] = [
      txt("Wikipedia: "),
      { type: "link", href: url, content: [txt("Bertrand's box paradox", { italic: true })] },
    ];
    expect(tipTapToAttribution(attributionToTipTap(runs))).toEqual(runs);

    // Multiline quote + web link attribution in Markdown.
    const blocks: DocBlock[] = [
      {
        id: "q3",
        type: "quote",
        props: { attribution: linked },
        content: [txt("There are three boxes:\n\na box containing two gold coins.")],
        children: [],
      },
    ];
    expect(toMarkdown(blocks, () => "?")).toBe(
      `> There are three boxes:\n> \n> a box containing two gold coins.\n> — [${url}](${url})`,
    );
  });
});
