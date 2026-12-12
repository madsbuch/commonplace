import { describe, expect, test } from "bun:test";
import { migratedDatabase } from "../scripts/diesel-schema";
import {
  bytesToBase64,
  chunkItemPassages,
  dotQuantizedChunk,
  e5Passage,
  e5Query,
  fuseSearchResults,
  itemHitUrl,
  l2Normalize,
  quantizeVectors,
  splitHighlight,
  splitPassage,
} from "../src/lib/searchModel";
import { UnigramTokenizer } from "../src/lib/tokenizerModel";

// Spec: SRCH-4
describe("UnigramTokenizer", () => {
  const sampleTokenizer = JSON.stringify({
    added_tokens: [
      { id: 0, content: "<s>" },
      { id: 1, content: "<pad>" },
      { id: 2, content: "</s>" },
      { id: 3, content: "<unk>" },
    ],
    model: {
      unk_id: 3,
      vocab: [
        ["<s>", 0],
        ["<pad>", 0],
        ["</s>", 0],
        ["<unk>", 0],
        ["▁", -4.0],
        ["▁hello", -2.0],
        ["▁world", -2.5],
        ["▁he", -5.0],
        ["l", -6.0],
        ["o", -6.0],
        ["▁køben", -3.0],
        ["havn", -3.2],
        ["▁query", -2.0],
        [":", -3.0],
      ],
    },
  });

  test("segments words with optimal Viterbi path and wraps BOS/EOS", () => {
    const tok = UnigramTokenizer.fromJson(sampleTokenizer);
    expect(tok.encodeIds("query: hello world")).toEqual([0, 12, 13, 5, 6, 2]);
    expect(tok.encodeIds("københavn")).toEqual([0, 10, 11, 2]);
  });

  test("fuses consecutive unknown characters and handles surrogate pairs", () => {
    const tok = UnigramTokenizer.fromJson(sampleTokenizer);
    expect(tok.encodeIds("😀🚀 hello")).toEqual([0, 4, 3, 5, 2]);
  });

  test("respects maxLen truncation and builds int64 ONNX tensors", () => {
    const tok = UnigramTokenizer.fromJson(sampleTokenizer);
    const enc = tok.encode("hello world hello world", 4);
    expect(Array.from(enc.inputIds)).toEqual([0n, 5n, 6n, 2n]);
    expect(Array.from(enc.attentionMask)).toEqual([1n, 1n, 1n, 1n]);
    expect(Array.from(enc.tokenTypeIds)).toEqual([0n, 0n, 0n, 0n]);
  });
});

// Spec: SRCH-1, SRCH-2, SRCH-4, SRCH-5
describe("searchModel", () => {
  test("splits long passages with overlap on word boundaries", () => {
    const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
    const chunks = splitPassage(words, 200);
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(200);
  });

  test("chunks PDF pages, HTML sections, threads, and caps giant books evenly", () => {
    const htmlChunks = chunkItemPassages({
      title: "Attention Is All You Need",
      authors: "Ashish Vaswani",
      institutions: ["Google Brain"],
      year: 2017,
      toc: [{ title: "1 Introduction", page: 1, children: [] }],
      htmlSections: [
        { anchor: "S1", label: "1 Introduction", text: "Recurrent neural networks have been firmly established." },
        { anchor: "S2", label: "2 Model", text: "The Transformer relies entirely on self-attention." },
      ],
    });
    expect(htmlChunks[0]?.loc).toBe("");
    expect(htmlChunks[1]?.loc).toBe("sec:S1");
    expect(htmlChunks[2]?.loc).toBe("sec:S2");

    const hugeBook = chunkItemPassages(
      {
        title: "Big Book",
        authors: "Author",
        year: 2020,
        toc: [],
        pdfPages: Array.from({ length: 400 }, (_, i) => `Page ${i + 1} content about topology and categories.`),
      },
      12,
    );
    expect(hugeBook.length).toBe(12);
    expect(hugeBook[0]?.loc).toBe("");
    expect(hugeBook[1]?.loc).toBe("page:1");
    expect(hugeBook[hugeBook.length - 1]?.loc).toMatch(/^page:3\d\d$/);
  });

  test("quantizes 384-dim vectors into 388-byte int8 records with <0.005 cosine error", () => {
    const dims = 384;
    const makeVec = (seed: number): Float32Array => {
      const v = new Float32Array(dims);
      let s = seed;
      for (let i = 0; i < dims; i++) {
        s = (s * 1664525 + 1013904223) >>> 0;
        v[i] = (s / 0xffffffff) * 2 - 1;
      }
      return l2Normalize(v);
    };
    const v1 = makeVec(1);
    const v2 = makeVec(2);
    const q = makeVec(1);
    const packed = quantizeVectors([v1, v2], dims);
    expect(packed.length).toBe(2 * (4 + dims));
    const exactDot12 = v1.reduce((acc, val, i) => acc + val * (v2[i] ?? 0), 0);
    expect(Math.abs(dotQuantizedChunk(q, packed, 0) - 1.0)).toBeLessThan(0.005);
    expect(Math.abs(dotQuantizedChunk(q, packed, 1) - exactDot12)).toBeLessThan(0.005);
    expect(bytesToBase64(packed).length).toBeGreaterThan(100);
    expect(e5Query("attention")).toBe("query: attention");
    expect(e5Passage("text")).toBe("passage: text");
  });

  test("fuses FTS5 and semantic hits with RRF and filters weak semantic-only noise", () => {
    const fts = [
      { itemId: "lib_a", loc: "page:2", label: "p. 2", snippet: "exact \u0001match\u0002", score: 5.0 },
      { itemId: "lib_b", loc: "", label: "", snippet: "", score: 3.0 },
    ];
    const vec = [
      { itemId: "lib_b", loc: "sec:s2", label: "2. Proofs", excerpt: "semantic proof discussion", score: 0.88 },
      { itemId: "lib_sem", loc: "page:9", label: "p. 9", excerpt: "closely related concept", score: 0.85 },
      { itemId: "lib_noise", loc: "page:1", label: "p. 1", excerpt: "unrelated", score: 0.71 },
    ];
    const fused = fuseSearchResults(fts, vec, 10);
    // lib_b appears in both FTS and top semantic, so it rises to #1 and adopts the semantic excerpt when FTS had none.
    expect(fused[0]?.itemId).toBe("lib_b");
    expect(fused[0]?.via).toBe("both");
    expect(fused[0]?.loc).toBe("sec:s2");
    expect(fused.map((h) => h.itemId)).toEqual(["lib_b", "lib_a", "lib_sem"]);
    expect(fused.find((h) => h.itemId === "lib_noise")).toBeUndefined();
    expect(fused.find((h) => h.itemId === "lib_sem")?.via).toBe("semantic");
  });

  test("splits highlight markers and builds deep-link URLs", () => {
    expect(splitHighlight("before \u0001hit\u0002 middle \u0001two\u0002 after")).toEqual([
      { text: "before ", hit: false },
      { text: "hit", hit: true },
      { text: " middle ", hit: false },
      { text: "two", hit: true },
      { text: " after", hit: false },
    ]);
    expect(itemHitUrl("lib_1", "")).toBe("/library/lib_1");
    expect(itemHitUrl("lib_1", "page:7")).toBe("/library/lib_1#page=7");
    expect(itemHitUrl("lib_1", "page:7", { hasHtml: true })).toBe("/library/lib_1?view=pdf#page=7");
    expect(itemHitUrl("lib_1", "sec:S2.SS1")).toBe("/library/lib_1?view=text#S2.SS1");
    expect(itemHitUrl("lib_1", "sec:")).toBe("/library/lib_1?view=text");
    expect(itemHitUrl("lib_1", "c4302")).toBe("/library/lib_1#c4302");
  });
});

// Spec: SRCH-1, SRCH-3, SRCH-5
describe("0015_library_search migration", () => {
  test("syncs library_text and library_embeddings while keeping FTS local", () => {
    const db = migratedDatabase();
    const seqOf = () => {
      const r = db.query("SELECT seq FROM sync_state WHERE id = 1").get();
      if (r && typeof r === "object" && "seq" in r && typeof r.seq === "number") return r.seq;
      throw new Error("missing sync_state");
    };

    const s0 = seqOf();
    db.query("INSERT INTO library_text (item_id, pages, extracted_at) VALUES (?, ?, ?)").run("lib_1", '["page one"]', "2026-12-12T00:00:00Z");
    const s1 = seqOf();
    expect(s1).toBe(s0 + 1);

    db.query(
      "INSERT INTO library_embeddings (item_id, model, content_hash, dims, chunks, vectors, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("lib_1", "multilingual-e5-small", "abc", 2, "[]", new Uint8Array(6), "2026-12-12T00:00:00Z");
    const s2 = seqOf();
    expect(s2).toBe(s1 + 1);

    // Local FTS5 index & state must NOT bump sync_state.seq.
    db.query("INSERT INTO library_index_state (item_id, fingerprint) VALUES (?, ?)").run("lib_1", "fp1");
    db.query("INSERT INTO library_fts (item_id, loc, label, title, body) VALUES (?, ?, ?, ?, ?)").run(
      "lib_1",
      "page:1",
      "p. 1",
      "Gödel's Theorem",
      "Computable numbers and København proofs.",
    );
    expect(seqOf()).toBe(s2);

    const hits = db
      .query(
        "SELECT item_id, loc, snippet(library_fts, 4, char(1), char(2), '…', 12) AS snip FROM library_fts WHERE library_fts MATCH ?",
      )
      .all('("computed" OR "computed"*)');
    expect(hits).toEqual([{ item_id: "lib_1", loc: "page:1", snip: "\u0001Computable\u0002 numbers and København proofs." }]);
  });
});
