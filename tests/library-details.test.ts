import { describe, expect, test } from "bun:test";
import { DETAILS_FORMAT, detailsMessages, EPUB_DETAILS_FORMAT, parseDetails } from "../src/lib/libraryDetailsModel";

describe("reading a library item's details", () => {
  // Spec: LIB-4
  // Spec: keel.JSN-3
  test("the answer is read strictly: what's left out is optional, a wrong type fails", () => {
    expect(parseDetails({ title: "T", authors: [{ name: "A", institutions: ["U"] }], year: 1936, kind: "paper", extra: 1 })).toEqual({
      title: "T",
      authors: [{ name: "A", institutions: ["U"] }],
      year: 1936,
      kind: "paper",
    });
    expect(parseDetails({ authors: [{ name: "A" }], year: 99999 })).toEqual({ title: "", authors: [{ name: "A", institutions: [] }], year: null, kind: "paper" });
    expect(() => parseDetails({ title: "T", year: "1936" })).toThrow();
    expect(() => parseDetails({ title: 5, authors: "nobody" })).toThrow();
  });

  // Spec: LIB-12
  test("the model gets the first pages' text, or images of them", () => {
    const text = detailsMessages({ text: "--- page 1 ---\nOn Computable Numbers" });
    expect(text[1]?.content).toContain("On Computable Numbers");
    const scan = detailsMessages({ images: ["data:image/jpeg;base64,AAAA"] });
    const content = scan[1]?.content;
    expect(Array.isArray(content) && content.some((p) => p.type === "image_url")).toBe(true);
  });

  test("the answer's schema is strict, as structured outputs require", () => {
    for (const s of [DETAILS_FORMAT.schema, EPUB_DETAILS_FORMAT.schema]) {
      expect(s.additionalProperties).toBe(false);
      expect([...s.required].sort()).toEqual(Object.keys(s.properties).sort());
    }
  });

  // Spec: LIB-39
  test("an EPUB's metadata is given to the model to keep, and its kind may be a post", () => {
    const messages = detailsMessages({ text: "Frankenstein; or, The Modern Prometheus" }, undefined, undefined, {
      title: "Frankenstein",
      authors: ["Mary Shelley"],
      year: 1818,
    });
    const content = messages[1]?.content;
    expect(content).toContain('title "Frankenstein"; authors Mary Shelley; year 1818');
    expect(content).toContain("Keep what it gives");
    expect(content).toContain("The Modern Prometheus");
    const bare = detailsMessages({ text: "…" }, undefined, undefined, { title: null, authors: [], year: null })[1]?.content;
    expect(bare).not.toContain("Its metadata gives");
    expect(EPUB_DETAILS_FORMAT.schema.properties.kind.enum).toEqual(["paper", "book", "post"]);
    expect(DETAILS_FORMAT.schema.properties.kind.enum).toEqual(["paper", "book"]);
  });
});

describe("PDF bytes over the IPC", () => {
  // Spec: LIB-7
  test("base64 decodes back to the same bytes, padding and all", async () => {
    const { bytesOf } = await import("../src/lib/library");
    for (const n of [0, 1, 2, 3, 1000, 300_001]) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 31) & 255);
      expect(bytesOf(Buffer.from(bytes).toString("base64"))).toEqual(bytes);
    }
  });
});

describe("tables of contents", () => {
  const toc = [
    { title: "1 Computability", page: 1, children: [{ title: "1.1 Machines", page: 2, children: [] }, { title: "1.2 Numbers", page: 3, children: [] }] },
    { title: "2 Decidability", page: 4, children: [{ title: "No page", page: null, children: [] }] },
  ];

  // Spec: LIB-15
  test("the entry being read is the last to start at or before the page", async () => {
    const { currentEntry } = await import("../src/components/Contents");
    expect(currentEntry(toc, 1)).toBe(0);
    expect(currentEntry(toc, 3)).toBe(2);
    expect(currentEntry(toc, 9)).toBe(3);
    expect(currentEntry([], 1)).toBeNull();
  });

  // Spec: LIB-14
  test("a stored table of contents reads back; a corrupt one reads as none", async () => {
    const { parseToc } = await import("../src/lib/schemas");
    expect(parseToc(JSON.stringify(toc))).toEqual(toc);
    expect(parseToc(null)).toBeNull();
    expect(parseToc('[{"title":1}]')).toBeNull();
  });
});
