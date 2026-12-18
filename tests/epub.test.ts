import { describe, expect, test } from "bun:test";
import {
  anchorIn,
  chapterAnchor,
  cleanText,
  contentsAnchor,
  fragmentId,
  isEpubFile,
  isExternal,
  isLocked,
  parseEpubEntries,
  pictureType,
  resolvePath,
  splitHref,
  yearOf,
} from "../src/lib/epubModel";

describe("EPUBs in the library", () => {
  // Spec: LIB-2
  test("an EPUB is known by its type, or by its name where the type says nothing", () => {
    expect(isEpubFile({ type: "application/epub+zip", name: "book" })).toBe(true);
    expect(isEpubFile({ type: "", name: "Frankenstein.EPUB" })).toBe(true);
    expect(isEpubFile({ type: "application/octet-stream", name: "book.epub" })).toBe(true);
    expect(isEpubFile({ type: "application/pdf", name: "book.pdf" })).toBe(false);
  });

  // Spec: LIB-37
  test("links lead where they would in the EPUB: relative to their file, climbing, unescaped", () => {
    expect(resolvePath("OEBPS/text/ch1.xhtml", "ch2.xhtml#note-3")).toBe("OEBPS/text/ch2.xhtml");
    expect(resolvePath("OEBPS/text/ch1.xhtml", "../images/fig%201.png")).toBe("OEBPS/images/fig 1.png");
    expect(resolvePath("OEBPS/text/ch1.xhtml", "./ch1.xhtml")).toBe("OEBPS/text/ch1.xhtml");
    expect(resolvePath("OEBPS/text/ch1.xhtml", "#here")).toBe("OEBPS/text/ch1.xhtml");
    expect(resolvePath("content.opf", "ch1.xhtml")).toBe("ch1.xhtml");
    expect(resolvePath("OEBPS/content.opf", "/cover.xhtml")).toBe("cover.xhtml");
    expect(splitHref("ch2.xhtml#note-3")).toEqual({ path: "ch2.xhtml", fragment: "note-3" });
    expect(splitHref("ch2.xhtml#")).toEqual({ path: "ch2.xhtml", fragment: null });
    expect(fragmentId("sec%201")).toBe("sec 1");
    expect(fragmentId("100%")).toBe("100%");
    expect(isExternal("https://example.com")).toBe(true);
    expect(isExternal("mailto:a@b.c")).toBe(true);
    expect(isExternal("ch2.xhtml")).toBe(false);
  });

  // Spec: LIB-37
  test("chapters, the ids in them and the contents' marks take anchors of their own", () => {
    expect(chapterAnchor(3)).toBe("c3");
    expect(anchorIn(3, "note-1")).toBe("c3-note-1");
    expect(anchorIn(4, "note-1")).not.toBe(anchorIn(3, "note-1"));
    expect(contentsAnchor(0)).toBe("toc-0");
    expect(pictureType("cover.JPG")).toBe("image/jpeg");
    expect(pictureType("fig.png")).toBe("image/png");
    expect(pictureType("fig.svg")).toBe("image/svg+xml");
  });

  // Spec: LIB-39
  test("the year comes from the EPUB's date, whatever its form", () => {
    expect(yearOf("1818")).toBe(1818);
    expect(yearOf("2004-05-01")).toBe(2004);
    expect(yearOf("2004-05-01T00:00:00Z")).toBe(2004);
    expect(yearOf("May 2004")).toBe(2004);
    expect(yearOf("0101-01-01")).toBe(null);
    expect(yearOf("")).toBe(null);
    expect(yearOf(null)).toBe(null);
    expect(cleanText("  Mary \n  Shelley ")).toBe("Mary Shelley");
  });

  // Spec: LIB-40
  test("an EPUB locked with DRM is known; one with only its fonts hidden isn't locked", () => {
    const paths = ["META-INF/container.xml", "OEBPS/content.opf"];
    expect(isLocked(paths, [])).toBe(false);
    // IDPF's and Adobe's font obfuscation.
    expect(isLocked(paths, [{ uri: "OEBPS/fonts/a.otf", algorithm: "http://www.idpf.org/2008/embedding" }])).toBe(false);
    expect(isLocked(paths, [{ uri: "OEBPS/fonts/b.ttf", algorithm: "http://ns.adobe.com/pdf/enc#RC" }])).toBe(false);
    // Adobe's DRM: chapters encrypted with AES.
    expect(isLocked(paths, [{ uri: "OEBPS/ch1.xhtml", algorithm: "http://www.w3.org/2001/04/xmlenc#aes128-cbc" }])).toBe(true);
    // Fonts alone encrypted, however, lock nothing that's read.
    expect(isLocked(paths, [{ uri: "OEBPS/fonts/c.woff2", algorithm: "http://www.w3.org/2001/04/xmlenc#aes128-cbc" }])).toBe(false);
    // Readium LCP's licence and Apple's FairPlay.
    expect(isLocked([...paths, "META-INF/license.lcpl"], [])).toBe(true);
    expect(isLocked([...paths, "META-INF/sinf.xml"], [])).toBe(true);
  });

  // Spec: keel.JSN-3
  test("what Rust hands over is read strictly", () => {
    expect(parseEpubEntries([{ path: "a.xhtml", text: "<p/>", data: null, extra: 1 }])).toEqual([{ path: "a.xhtml", text: "<p/>", data: null }]);
    expect(() => parseEpubEntries([{ path: 1, text: null, data: null }])).toThrow();
  });
});
