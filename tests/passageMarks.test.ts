import { describe, expect, test } from "bun:test";
import { findPassage, indexText, PASSAGE_CONTEXT, passageSnippet, positionOf, selectorOf } from "../src/lib/passageMarkModel";

// Spec: LIB-47
describe("a passage found by its words", () => {
  test("the text reads as one, whitespace collapsed within and across pieces", () => {
    const index = indexText(["  Scaling ", "\n  laws", " hold.\n", "\n", "Data  matters."]);
    expect(index.text).toBe("Scaling laws hold. Data matters.");
    expect(index.starts).toEqual([0, 8, 12, 19, 19]);
    // "laws" starts at offset 3 of its piece, after the spaces taken into the one before.
    expect(positionOf(index, 1, 3)).toBe(8);
    expect(positionOf(index, 4, 4)).toBe(23);
    expect(positionOf(index, 4, 99)).toBe(32);
  });

  test("a selection is its words without the space at its ends, with a little on either side", () => {
    const text = "We train for longer than compute-optimal. Longer training pays off at inference.";
    const start = text.indexOf(" Longer");
    const sel = selectorOf(text, start, start + " Longer training ".length);
    expect(sel?.exact).toBe("Longer training");
    expect(sel?.prefix).toBe(text.slice(start + 1 - PASSAGE_CONTEXT, start + 1));
    expect(sel?.suffix).toBe(" pays off at inference.");
    expect(selectorOf(text, 5, 5)).toBeNull();
    expect(selectorOf("a   b", 1, 4)).toBeNull();
  });

  test("the same words elsewhere are told apart by what's around them", () => {
    const text = "The model is small. Later: the model is small but trained long.";
    const second = text.lastIndexOf("the model is small");
    const sel = selectorOf(text, second, second + "the model is small".length);
    if (!sel) throw new Error("no selector");
    expect(findPassage(text, sel)).toEqual({ start: second, end: second + sel.exact.length });
    // Without context, the first place.
    expect(findPassage(text, { exact: "is small", prefix: "", suffix: "" })?.start).toBe(text.indexOf("is small"));
  });

  test("a text fetched again, changed around the passage, still has it; one without its words doesn't", () => {
    const before = "Intro. We find that overtraining small models is worth it. Outro.";
    const start = before.indexOf("overtraining");
    const sel = selectorOf(before, start, start + "overtraining small models".length);
    if (!sel) throw new Error("no selector");
    const after = "A new abstract. Intro, revised. We find that overtraining small models is worth it. Outro.";
    expect(findPassage(after, sel)?.start).toBe(after.indexOf("overtraining"));
    expect(findPassage("Nothing like it here.", sel)).toBeNull();
  });
});

// Spec: HOME-9
describe("a passage on the start page", () => {
  test("it shows cut to whole words, its context too", () => {
    const s = passageSnippet({ exact: "data mixtures", prefix: "ng the mixture ablations, we found that ", suffix: " matter more than model size does in practice" });
    expect(s.phrase).toBe("data mixtures");
    expect(s.before).toBe("…the mixture ablations, we found that");
    expect(s.after).toBe("matter more than model size does in…");
  });

  test("context cut short by the text's edge isn't marked as cut", () => {
    const s = passageSnippet({ exact: "Abstract", prefix: "", suffix: " We show." });
    expect(s.before).toBe("");
    expect(s.after).toBe("We show.");
  });

  test("a long passage is cut off", () => {
    const long = "word ".repeat(80).trim();
    const s = passageSnippet({ exact: long, prefix: "", suffix: "" });
    expect(s.phrase.endsWith("word…")).toBe(true);
    expect(s.phrase.length).toBeLessThanOrEqual(161);
  });
});
