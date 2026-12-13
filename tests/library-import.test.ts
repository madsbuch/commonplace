import { describe, expect, test } from "bun:test";
import {
  addressActionLabel,
  classifyLibraryAddress,
  isLibraryFile,
  isMentionTriggerAllowed,
  libraryFilesIn,
  mentionAddTitle,
  pendingImportLabel,
  placeLibraryMenuEntries,
  shouldOfferAddInMention,
} from "../src/lib/libraryImportModel";

describe("classifying library addresses", () => {
  // Spec: LIB-23, LIB-28, LIB-31, LNK-7
  test("recognizes arXiv identifiers, Hacker News threads, and web/PDF URLs", () => {
    expect(classifyLibraryAddress("1706.03762")).toEqual({
      kind: "arxiv",
      arxivId: "1706.03762",
      raw: "1706.03762",
    });
    expect(classifyLibraryAddress("arXiv:1706.03762v5")).toEqual({
      kind: "arxiv",
      arxivId: "1706.03762",
      raw: "arXiv:1706.03762v5",
    });
    expect(classifyLibraryAddress("https://arxiv.org/abs/1706.03762")).toEqual({
      kind: "arxiv",
      arxivId: "1706.03762",
      raw: "https://arxiv.org/abs/1706.03762",
    });
    expect(classifyLibraryAddress("hep-th/9901001")).toEqual({
      kind: "arxiv",
      arxivId: "hep-th/9901001",
      raw: "hep-th/9901001",
    });

    expect(classifyLibraryAddress("https://news.ycombinator.com/item?id=420001")).toEqual({
      kind: "hn",
      hnId: 420001,
      raw: "https://news.ycombinator.com/item?id=420001",
    });

    expect(classifyLibraryAddress("https://blog.example.com/posts/on-reading")).toEqual({
      kind: "web",
      url: "https://blog.example.com/posts/on-reading",
      host: "blog.example.com",
      raw: "https://blog.example.com/posts/on-reading",
    });
    expect(classifyLibraryAddress("z.ai/blog/glm-5.4")).toEqual({
      kind: "web",
      url: "https://z.ai/blog/glm-5.4",
      host: "z.ai",
      raw: "z.ai/blog/glm-5.4",
    });

    expect(classifyLibraryAddress("")).toBeNull();
    expect(classifyLibraryAddress("   ")).toBeNull();
    expect(classifyLibraryAddress("Attention Is All You Need")).toBeNull();
    expect(classifyLibraryAddress("1706")).toBeNull();
  });

  // Spec: LNK-7
  test("produces clear action, mention, and pending labels for each kind", () => {
    const arxiv = classifyLibraryAddress("1706.03762");
    const hn = classifyLibraryAddress("https://news.ycombinator.com/item?id=42");
    const web = classifyLibraryAddress("https://www.blog.example.com/post");
    expect(arxiv && addressActionLabel(arxiv)).toBe("Add from arXiv");
    expect(hn && addressActionLabel(hn)).toBe("Add from Hacker News");
    expect(web && addressActionLabel(web)).toBe("Add");
    expect(addressActionLabel(null)).toBe("Add");

    expect(arxiv && mentionAddTitle(arxiv)).toBe("Add from arXiv: 1706.03762");
    expect(hn && mentionAddTitle(hn)).toBe("Add Hacker News thread");
    expect(web && mentionAddTitle(web)).toBe("Add from blog.example.com");

    expect(arxiv && pendingImportLabel(arxiv)).toBe("Adding 1706.03762…");
    expect(hn && pendingImportLabel(hn)).toBe("Adding Hacker News thread…");
    expect(web && pendingImportLabel(web)).toBe("Adding from blog.example.com…");
  });
});

describe("library file detection on pages", () => {
  // Spec: LNK-7
  test("accepts PDF and HTML files by MIME type or extension and ignores images/text", () => {
    expect(isLibraryFile({ type: "application/pdf", name: "paper" })).toBe(true);
    expect(isLibraryFile({ type: "", name: "paper.PDF" })).toBe(true);
    expect(isLibraryFile({ type: "application/octet-stream", name: "article.html" })).toBe(true);
    expect(isLibraryFile({ type: "text/html; charset=utf-8", name: "page" })).toBe(true);
    expect(isLibraryFile({ type: "", name: "notes.htm" })).toBe(true);
    expect(isLibraryFile({ type: "image/png", name: "diagram.png" })).toBe(false);
    expect(isLibraryFile({ type: "text/plain", name: "notes.txt" })).toBe(false);

    const files = [
      new File(["%PDF-1.4"], "one.pdf", { type: "application/pdf" }),
      new File(["png"], "pic.png", { type: "image/png" }),
      new File(["<html></html>"], "two.html", { type: "text/html" }),
    ];
    expect(libraryFilesIn(files).map((f) => f.name)).toEqual(["one.pdf", "two.html"]);
    expect(libraryFilesIn(null)).toEqual([]);
  });
});

describe("in-page @ mention rules and menu ordering", () => {
  // Spec: LNK-7
  test("allows @ after whitespace or opening punctuation, but not inside email addresses", () => {
    expect(isMentionTriggerAllowed("")).toBe(true);
    expect(isMentionTriggerAllowed(" ")).toBe(true);
    expect(isMentionTriggerAllowed("(")).toBe(true);
    expect(isMentionTriggerAllowed("[")).toBe(true);
    expect(isMentionTriggerAllowed("—")).toBe(true);
    expect(isMentionTriggerAllowed("a")).toBe(false);
    expect(isMentionTriggerAllowed("9")).toBe(false);
  });

  // Spec: LNK-7
  test("keeps Add to library offered while typing arXiv IDs or URLs, but closes on long plain prose", () => {
    expect(shouldOfferAddInMention("", 0)).toBe(true);
    expect(shouldOfferAddInMention("1706", 0)).toBe(true);
    expect(shouldOfferAddInMention("https://very-long-blog-domain.example.com/2026/12/deep-dive-article", 0)).toBe(true);
    expect(shouldOfferAddInMention("arXiv: 1706.03762", 0)).toBe(true);
    expect(shouldOfferAddInMention("Attention", 0)).toBe(true);
    expect(shouldOfferAddInMention("something matched", 2)).toBe(true);
    expect(shouldOfferAddInMention("this is a long literal sentence after an at sign with no matches", 0)).toBe(false);
  });

  // Spec: LNK-7
  test("places add entries cleanly without splitting groups or duplicating Library headers", () => {
    type Entry = { id: string; group: "Pages" | "Library" | "Blocks" };
    const p1: Entry = { id: "p1", group: "Pages" };
    const l1: Entry = { id: "l1", group: "Library" };
    const b1: Entry = { id: "b1", group: "Blocks" };
    const top: Entry = { id: "top", group: "Library" };
    const add: Entry = { id: "add", group: "Library" };

    // When library items exist, Add sits at the end of Library (no duplicate Library header).
    expect(placeLibraryMenuEntries([p1, l1, b1], { addAction: add }).map((e) => e.id)).toEqual([
      "p1",
      "l1",
      "add",
      "b1",
    ]);

    // When no library items exist, Add sits at the bottom after Pages & Blocks.
    expect(placeLibraryMenuEntries([p1, b1], { addAction: add }).map((e) => e.id)).toEqual(["p1", "b1", "add"]);

    // When a direct address match/add (`top`) exists, Library moves to the front with `top` first.
    expect(placeLibraryMenuEntries([p1, l1, b1], { top, addAction: add }).map((e) => e.id)).toEqual([
      "top",
      "l1",
      "add",
      "p1",
      "b1",
    ]);

    // Verify no group appears in two separate runs in any case.
    for (const out of [
      placeLibraryMenuEntries([p1, l1, b1], { addAction: add }),
      placeLibraryMenuEntries([p1, b1], { addAction: add }),
      placeLibraryMenuEntries([p1, l1, b1], { top, addAction: add }),
      placeLibraryMenuEntries([], { top, addAction: add }),
    ]) {
      const seen = new Set<string>();
      let prev: string | undefined;
      for (const item of out) {
        if (item.group !== prev) {
          expect(seen.has(item.group)).toBe(false);
          seen.add(item.group);
          prev = item.group;
        }
      }
    }
  });
});
