import { describe, expect, test } from "bun:test";
import { cleanTeaser, TEASER_MOST, teaserFromPages, teaserFromParagraphs } from "../src/lib/teaserModel";

// Spec: LIB-41
describe("an item's teaser", () => {
  test("is one line, without an Abstract label, cut at a word", () => {
    expect(cleanTeaser("Abstract.  We propose\n a new   network.")).toBe("We propose a new network.");
    expect(cleanTeaser("ABSTRACT— Some text here.")).toBe("Some text here.");
    expect(cleanTeaser("hyphen-\nated words")).toBe("hyphenated words");
    const long = cleanTeaser("word ".repeat(200));
    expect(long.length).toBeLessThanOrEqual(TEASER_MOST + 1);
    expect(long.endsWith("word…")).toBe(true);
  });

  test("from an HTML version: its abstract, else its first paragraph of prose", () => {
    expect(teaserFromParagraphs("Abstract The dominant sequence transduction models are based on recurrent networks.", ["Intro"])).toBe(
      "The dominant sequence transduction models are based on recurrent networks.",
    );
    expect(
      teaserFromParagraphs(null, ["Posted on 3 May", "By Ada", "Loops are everywhere in programs, and this post is about how compilers see them."]),
    ).toBe("Loops are everywhere in programs, and this post is about how compilers see them.");
    expect(teaserFromParagraphs("", ["Short.", "Also short."])).toBe("Short.");
    expect(teaserFromParagraphs(null, [])).toBe("");
  });

  test("from a PDF's pages: what follows Abstract up to the first section", () => {
    const page = [
      "Attention Is All You Need",
      "Ashish Vaswani",
      "Google Brain",
      "Abstract",
      "The dominant sequence transduction models are based on complex recurrent or",
      "convolutional neural networks.",
      "1 Introduction",
      "Recurrent neural networks have been firmly established.",
    ].join("\n");
    expect(teaserFromPages([page])).toBe("The dominant sequence transduction models are based on complex recurrent or convolutional neural networks.");
  });

  test("from a PDF without an abstract: from its first line of prose", () => {
    const page = ["ON COMPUTABLE NUMBERS", "By A. M. Turing", "The \u201ccomputable\u201d numbers may be described briefly as the real numbers whose", "expressions as a decimal are calculable by finite means."].join("\n");
    expect(teaserFromPages([page])).toBe(
      "The \u201ccomputable\u201d numbers may be described briefly as the real numbers whose expressions as a decimal are calculable by finite means.",
    );
    expect(teaserFromPages([""])).toBe("");
  });
});
