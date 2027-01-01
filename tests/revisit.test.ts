// Spec: BLK-11, HOME-9
import { describe, expect, test } from "bun:test";
import { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "@tiptap/pm/state";
import { fromEditorBlocks, schema, toEditorBlocks } from "../src/blocks";
import {
  clearRevisitRange,
  findRevisitSpanInEditor,
  isSelectionMarkedRevisit,
  replaceRevisitRangeWithPageLink,
  toggleRevisitMark,
} from "../src/blocks/inline/revisit";
import { plainText } from "../src/lib/book";
import { inlineMarkdown } from "../src/lib/bookModel";
import {
  REVISIT_INPUT_PATTERN,
  extractRevisitSnippets,
  findMatchingPageByTitle,
  pageTitleForRevisitPhrase,
  wordRangeAtOffset,
} from "../src/lib/revisitModel";

describe("revisit mark model", () => {
  test("matches ??phrase?? input syntax without false positives on URLs or multiple question marks", () => {
    expect(REVISIT_INPUT_PATTERN.exec("??irreducible loss??")?.[1]).toBe("irreducible loss");
    expect(REVISIT_INPUT_PATTERN.exec("came across ??irreducible loss??")?.[1]).toBe("irreducible loss");
    expect(REVISIT_INPUT_PATTERN.exec("(??BPE??")?.[1]).toBe("BPE");

    expect(REVISIT_INPUT_PATTERN.exec("Why??")).toBeNull();
    expect(REVISIT_INPUT_PATTERN.exec("???")).toBeNull();
    expect(REVISIT_INPUT_PATTERN.exec("????")).toBeNull();
    expect(REVISIT_INPUT_PATTERN.exec("?? trailing space ??")).toBeNull();
    expect(REVISIT_INPUT_PATTERN.exec("https://example.com?a=1??b??")).toBeNull();
  });

  test("extracts marked phrases with surrounding context from prose and table blocks and formats Markdown", () => {
    const content = [
      { type: "text", text: "When scaling saturates, we hit ", styles: {} },
      { type: "text", text: "irreducible", styles: { revisit: true } },
      { type: "text", text: " loss", styles: { revisit: true, italic: true } },
      { type: "text", text: " from the underlying data distribution.", styles: {} },
    ];
    expect(extractRevisitSnippets(content)).toEqual([
      {
        phrase: "irreducible loss",
        before: "When scaling saturates, we hit",
        after: "from the underlying data distribution.",
      },
    ]);

    expect(inlineMarkdown(content, (id) => id)).toBe(
      "When scaling saturates, we hit ??irreducible????* loss*?? from the underlying data distribution.",
    );
    expect(plainText(content)).toBe(
      "When scaling saturates, we hit irreducible loss from the underlying data distribution.",
    );

    // Table 2D cell arrays extract revisit items too.
    const tableContent = [
      [
        [{ type: "text", text: "Term", styles: { bold: true } }],
        [{ type: "text", text: "Notes", styles: { bold: true } }],
      ],
      [
        [{ type: "text", text: "perplexity", styles: { revisit: true } }],
        [{ type: "text", text: "Exponentiated cross-entropy", styles: {} }],
      ],
    ];
    expect(extractRevisitSnippets(tableContent)).toEqual([
      { phrase: "perplexity", before: "", after: "" },
    ]);
  });

  test("expands word at cursor, formats page titles, and matches existing page titles case-insensitively", () => {
    expect(wordRangeAtOffset("concept of irreducible loss", 15)).toEqual({ start: 11, end: 22 });
    expect(wordRangeAtOffset("concept of irreducible", 22)).toEqual({ start: 11, end: 22 });
    expect(wordRangeAtOffset("   ", 1)).toBeNull();

    expect(pageTitleForRevisitPhrase("irreducible loss")).toBe("Irreducible loss");
    expect(pageTitleForRevisitPhrase("BPE tokenization")).toBe("BPE tokenization");

    const titles = new Map([
      ["pg_1", "Model training"],
      ["pg_2", "Irreducible loss"],
    ]);
    expect(findMatchingPageByTitle(titles, "irreducible loss")).toEqual({
      pageId: "pg_2",
      title: "Irreducible loss",
    });
    expect(findMatchingPageByTitle(titles, "entropy")).toBeNull();
  });

  test("toggles revisit in BlockNote, keeps trailing typing unmarked, clears, and promotes in place to a pageLink", () => {
    const editor = BlockNoteEditor.create({
      schema,
      initialContent: [
        {
          type: "paragraph",
          content: "Came across irreducible loss while writing",
        },
      ],
    });
    const block = editor.document[0];
    expect(block).toBeDefined();
    if (!block) return;

    // 1. Select "irreducible loss" and toggle revisit mark on.
    let phraseFrom = 0;
    let phraseTo = 0;
    editor.transact((tr) => {
      tr.doc.descendants((node, pos) => {
        if (node.isText && node.text) {
          const idx = node.text.indexOf("irreducible loss");
          if (idx >= 0) {
            phraseFrom = pos + idx;
            phraseTo = phraseFrom + "irreducible loss".length;
            return false;
          }
        }
        return true;
      });
      tr.setSelection(TextSelection.create(tr.doc, phraseFrom, phraseTo));
    });

    expect(isSelectionMarkedRevisit(editor)).toBe(false);
    expect(toggleRevisitMark(editor)).toBe(true);
    expect(isSelectionMarkedRevisit(editor)).toBe(true);

    // Stored round-trip preserves `styles.revisit: true` and extracts cleanly for Home.
    const stored = fromEditorBlocks(editor.document);
    expect(extractRevisitSnippets(stored[0]?.content)).toEqual([
      {
        phrase: "irreducible loss",
        before: "Came across",
        after: "while writing",
      },
    ]);
    expect(toEditorBlocks(stored).length).toBe(1);

    // 2. Non-inclusive mark: inserting text right at `phraseTo` does NOT inherit `revisit`.
    editor.transact((tr) => {
      tr.setSelection(TextSelection.create(tr.doc, phraseTo));
      tr.insertText(" today");
    });
    const afterInsert = fromEditorBlocks(editor.document);
    expect(extractRevisitSnippets(afterInsert[0]?.content)[0]?.phrase).toBe("irreducible loss");

    // 3. Collapsed cursor inside an unmarked word ("writing") marks that word on Ctrl+Shift+M / toggleRevisitMark.
    let wordCursor = 0;
    editor.transact((tr) => {
      tr.doc.descendants((node, pos) => {
        if (node.isText && node.text) {
          const idx = node.text.indexOf("writing");
          if (idx >= 0) {
            wordCursor = pos + idx + 3;
            return false;
          }
        }
        return true;
      });
      tr.setSelection(TextSelection.create(tr.doc, wordCursor));
    });
    expect(toggleRevisitMark(editor)).toBe(true);
    const twoMarked = extractRevisitSnippets(fromEditorBlocks(editor.document)[0]?.content);
    expect(twoMarked.map((s) => s.phrase)).toEqual(["irreducible loss", "writing"]);

    // Clear "writing" via clearRevisitRange.
    const writingSpan = findRevisitSpanInEditor(editor, wordCursor);
    expect(writingSpan?.phrase).toBe("writing");
    if (writingSpan) {
      expect(clearRevisitRange(editor, writingSpan.from, writingSpan.to)).toBe(true);
    }
    expect(
      extractRevisitSnippets(fromEditorBlocks(editor.document)[0]?.content).map((s) => s.phrase),
    ).toEqual(["irreducible loss"]);

    // 4. Promote "irreducible loss" in place to a `pageLink` chip!
    const lossSpan = findRevisitSpanInEditor(editor, phraseFrom + 2);
    expect(lossSpan?.phrase).toBe("irreducible loss");
    if (lossSpan) {
      expect(replaceRevisitRangeWithPageLink(editor, lossSpan.from, lossSpan.to, "blk_page_loss")).toBe(true);
    }
    const finalStored = fromEditorBlocks(editor.document);
    expect(extractRevisitSnippets(finalStored[0]?.content)).toEqual([]);
    expect(inlineMarkdown(finalStored[0]?.content, (id) => (id === "blk_page_loss" ? "Irreducible loss" : id))).toBe(
      "Came across [[Irreducible loss]] today while writing",
    );
  });
});
