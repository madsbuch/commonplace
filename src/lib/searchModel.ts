// ---------------------------------------------------------------------------
// Pure library search helpers (SRCH-1 to SRCH-5): passage chunking, compact
// int8 vector quantization, hybrid FTS5 + semantic RRF ranking, snippet
// highlight parsing, and deep-link URL generation. No DOM or I/O.
// ---------------------------------------------------------------------------

import type { FtsHit, TocEntry, VectorHit } from "./schemas";

// Spec: SRCH-4
/** Model identifier matching `src-tauri/src/embeddings.rs::NAME`. */
export const EMBEDDING_MODEL_ID = "multilingual-e5-small";
export const EMBEDDING_DIMS = 384;

/** Target chunk size in characters (~300 tokens, safely inside 512-token limit). */
export const MAX_PASSAGE_CHARS = 1400;
const CHUNK_OVERLAP_CHARS = 160;
/** Cap per item so even 800-page books stay compact and fast to embed. */
export const MAX_CHUNKS_PER_ITEM = 48;
/** Maximum excerpt length stored beside each chunk vector. */
const MAX_EXCERPT_CHARS = 220;

/** E5 requires `query: ` for search queries and `passage: ` for indexed text. */
export function e5Query(query: string): string {
  return `query: ${query.trim()}`;
}

export function e5Passage(text: string): string {
  return `passage: ${text.trim()}`;
}

export interface PassageChunk {
  /** `""` (meta), `"page:N"`, `"sec:<anchor>"`, or `"c<sourceId>"`. */
  loc: string;
  /** Short human label (`"p. 4"`, `"2.1 Attention"`, `"alice"`). */
  label: string;
  /** Text fed to the embedding model (without E5 prefix). */
  text: string;
  /** Short clean excerpt shown when a semantic hit has no FTS5 snippet. */
  excerpt: string;
}

export interface StoredChunkMeta {
  loc: string;
  label: string;
  excerpt: string;
}

function cleanText(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function makeExcerpt(s: string): string {
  const c = cleanText(s);
  if (c.length <= MAX_EXCERPT_CHARS) return c;
  const cut = c.lastIndexOf(" ", MAX_EXCERPT_CHARS);
  return `${c.slice(0, cut > 80 ? cut : MAX_EXCERPT_CHARS)}…`;
}

function flattenTocTitles(toc: readonly TocEntry[] | null): string {
  if (!toc || toc.length === 0) return "";
  const out: string[] = [];
  const walk = (nodes: readonly TocEntry[]) => {
    for (const n of nodes) {
      const t = n.title.trim();
      if (t) out.push(t);
      walk(n.children);
    }
  };
  walk(toc);
  return out.join(" · ");
}

/** Splits one long passage into overlapping character windows on word boundaries. */
export function splitPassage(text: string, maxChars = MAX_PASSAGE_CHARS): string[] {
  const cleaned = cleanText(text);
  if (cleaned.length === 0) return [];
  if (cleaned.length <= maxChars) return [cleaned];
  const parts: string[] = [];
  let start = 0;
  while (start < cleaned.length) {
    let end = Math.min(cleaned.length, start + maxChars);
    if (end < cleaned.length) {
      const space = cleaned.lastIndexOf(" ", end);
      if (space > start + Math.floor(maxChars * 0.6)) end = space;
    }
    const slice = cleaned.slice(start, end).trim();
    if (slice) parts.push(slice);
    if (end >= cleaned.length) break;
    start = Math.max(start + 1, end - CHUNK_OVERLAP_CHARS);
  }
  return parts;
}

export interface ItemTextSource {
  title: string;
  authors: string;
  institutions?: readonly string[];
  year: number | null;
  toc: readonly TocEntry[] | null;
  /** Extracted PDF pages (0-indexed; page 1 is index 0). */
  pdfPages?: readonly string[] | null;
  /** Extracted HTML sections (`{ anchor, label, text }`). */
  htmlSections?: readonly { anchor: string; label: string; text: string }[] | null;
  /** Discussion thread comments (`{ sourceId, author, text }`). */
  comments?: readonly { sourceId: string; author: string; text: string }[] | null;
}

/**
 * Builds bounded passage chunks for semantic embedding of one library item.
 * Always includes a metadata chunk first, then samples evenly across body
 * passages if a very long book exceeds `MAX_CHUNKS_PER_ITEM`.
 */
export function chunkItemPassages(src: ItemTextSource, maxChunks = MAX_CHUNKS_PER_ITEM): PassageChunk[] {
  const metaParts = [
    src.title.trim(),
    src.authors.trim(),
    (src.institutions ?? []).join(", "),
    src.year !== null ? String(src.year) : "",
    flattenTocTitles(src.toc),
  ].filter((p) => p !== "");
  const metaText = cleanText(metaParts.join(". "));
  const metaChunk: PassageChunk | null = metaText
    ? { loc: "", label: "", text: metaText.slice(0, MAX_PASSAGE_CHARS), excerpt: "" }
    : null;

  const body: PassageChunk[] = [];
  if (src.htmlSections && src.htmlSections.length > 0) {
    for (const sec of src.htmlSections) {
      const loc = sec.anchor ? `sec:${sec.anchor}` : "sec:";
      const prefix = sec.label ? `${sec.label}. ` : "";
      for (const piece of splitPassage(sec.text)) {
        body.push({ loc, label: sec.label, text: `${prefix}${piece}`.slice(0, MAX_PASSAGE_CHARS), excerpt: makeExcerpt(piece) });
      }
    }
  } else if (src.pdfPages && src.pdfPages.length > 0) {
    for (let i = 0; i < src.pdfPages.length; i++) {
      const page = src.pdfPages[i] ?? "";
      const n = i + 1;
      for (const piece of splitPassage(page)) {
        body.push({ loc: `page:${n}`, label: `p. ${n}`, text: piece, excerpt: makeExcerpt(piece) });
      }
    }
  }
  if (src.comments && src.comments.length > 0) {
    for (const c of src.comments) {
      const text = cleanText(c.text);
      if (text.length < 25) continue;
      for (const piece of splitPassage(text)) {
        const who = c.author.trim();
        body.push({
          loc: `c${c.sourceId}`,
          label: who,
          text: (who ? `${who}: ${piece}` : piece).slice(0, MAX_PASSAGE_CHARS),
          excerpt: makeExcerpt(piece),
        });
      }
    }
  }

  const budget = Math.max(0, maxChunks - (metaChunk ? 1 : 0));
  let selected = body;
  if (body.length > budget && budget > 0) {
    // Evenly sample from start to end so a long book's later chapters are covered too.
    selected = [];
    for (let i = 0; i < budget; i++) {
      const idx = Math.min(body.length - 1, Math.floor((i * body.length) / budget));
      const ch = body[idx];
      if (ch) selected.push(ch);
    }
  }
  return metaChunk ? [metaChunk, ...selected] : selected;
}

/** Deterministic canonical string for hashing an item's chunks before embedding. */
export function chunksFingerprintInput(chunks: readonly PassageChunk[]): string {
  return chunks.map((c) => `${c.loc}\u001f${c.label}\u001f${c.text}`).join("\u001e");
}

// ---------------------------------------------------------------------------
// Compact int8 vector quantization (matches `src-tauri/src/store/search.rs`)
// ---------------------------------------------------------------------------

/** L2-normalizes a vector in place (returns a fresh unit Float32Array). */
export function l2Normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i] ?? 0;
    sum += v * v;
  }
  const norm = Math.sqrt(sum);
  const out = new Float32Array(vec.length);
  if (norm > 0 && Number.isFinite(norm)) {
    for (let i = 0; i < vec.length; i++) out[i] = (vec[i] ?? 0) / norm;
  }
  return out;
}

// Spec: SRCH-5
/**
 * Packs unit-normalized vectors into `[f32_le scale, i8 * dims]` per chunk
 * (388 bytes per 384-dim chunk), preserving >99.9% cosine similarity.
 */
export function quantizeVectors(vectors: readonly Float32Array[], dims: number): Uint8Array {
  const stride = 4 + dims;
  const out = new Uint8Array(vectors.length * stride);
  const view = new DataView(out.buffer);
  for (let k = 0; k < vectors.length; k++) {
    const raw = vectors[k];
    if (!raw || raw.length !== dims) throw new Error(`Expected vector of length ${dims}`);
    const unit = l2Normalize(raw);
    let maxAbs = 0;
    for (let i = 0; i < dims; i++) {
      const a = Math.abs(unit[i] ?? 0);
      if (a > maxAbs) maxAbs = a;
    }
    const scale = maxAbs > 0 ? maxAbs / 127 : 0;
    const base = k * stride;
    view.setFloat32(base, scale, true);
    if (scale > 0) {
      for (let i = 0; i < dims; i++) {
        const q = Math.max(-127, Math.min(127, Math.round((unit[i] ?? 0) / scale)));
        out[base + 4 + i] = q & 0xff;
      }
    }
  }
  return out;
}

/** Reference dot product against a packed int8 chunk (for tests; matches Rust). */
export function dotQuantizedChunk(query: Float32Array, packed: Uint8Array, chunkIndex: number): number {
  const dims = query.length;
  const stride = 4 + dims;
  const base = chunkIndex * stride;
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const scale = view.getFloat32(base, true);
  if (!Number.isFinite(scale) || scale <= 0) return 0;
  let dot = 0;
  for (let i = 0; i < dims; i++) {
    const rawByte = packed[base + 4 + i] ?? 0;
    const signed = rawByte >= 128 ? rawByte - 256 : rawByte;
    dot += signed * (query[i] ?? 0);
  }
  return dot * scale;
}

// ---------------------------------------------------------------------------
// Hybrid RRF fusion, highlight splitting, and deep-link URLs
// ---------------------------------------------------------------------------

export interface LibrarySearchMatch {
  itemId: string;
  loc: string;
  label: string;
  /** FTS5 snippet with `\u0001`..`\u0002` hit markers, or plain excerpt for semantic-only matches. */
  snippet: string;
  /** How this item matched. */
  via: "both" | "text" | "semantic";
  score: number;
}

const RRF_K = 60;
/**
 * E5 multilingual cosine scores sit in ~[0.70, 0.92]. Semantic-only matches
 * (with no keyword hit) must pass both a minimum score and stay close to the
 * top semantic result so unrelated papers don't appear as noise.
 */
const SEMANTIC_MIN_SCORE = 0.77;
const SEMANTIC_RELATIVE_WINDOW = 0.08;
const MAX_SEMANTIC_ONLY = 12;

// Spec: SRCH-1, SRCH-2, SRCH-4
/** Combines FTS5 full-text hits and semantic vector hits using Reciprocal Rank Fusion. */
export function fuseSearchResults(
  ftsHits: readonly FtsHit[],
  vectorHits: readonly VectorHit[],
  limit = 40,
): LibrarySearchMatch[] {
  const ftsRank = new Map<string, { rank: number; hit: FtsHit }>();
  for (let i = 0; i < ftsHits.length; i++) {
    const h = ftsHits[i];
    if (h && !ftsRank.has(h.itemId)) ftsRank.set(h.itemId, { rank: i, hit: h });
  }

  const bestSem = vectorHits[0]?.score ?? 0;
  const semFloor = Math.max(SEMANTIC_MIN_SCORE, bestSem - SEMANTIC_RELATIVE_WINDOW);
  const vecRank = new Map<string, { rank: number; hit: VectorHit }>();
  let semanticOnlyCount = 0;
  for (let i = 0; i < vectorHits.length; i++) {
    const h = vectorHits[i];
    if (!h || vecRank.has(h.itemId)) continue;
    const inFts = ftsRank.has(h.itemId);
    if (!inFts) {
      if (h.score < semFloor || semanticOnlyCount >= MAX_SEMANTIC_ONLY) continue;
      semanticOnlyCount++;
    }
    vecRank.set(h.itemId, { rank: i, hit: h });
  }

  const ids = new Set<string>([...ftsRank.keys(), ...vecRank.keys()]);
  const fused: LibrarySearchMatch[] = [];
  for (const itemId of ids) {
    const f = ftsRank.get(itemId);
    const v = vecRank.get(itemId);
    const score = (f ? 1 / (RRF_K + f.rank + 1) : 0) + (v ? 0.9 / (RRF_K + v.rank + 1) : 0);
    if (f && v) {
      const useFtsPassage = f.hit.snippet !== "" || f.hit.loc !== "";
      fused.push({
        itemId,
        loc: useFtsPassage ? f.hit.loc : v.hit.loc,
        label: useFtsPassage ? f.hit.label : v.hit.label,
        snippet: useFtsPassage ? f.hit.snippet : v.hit.excerpt,
        via: "both",
        score,
      });
    } else if (f) {
      fused.push({
        itemId,
        loc: f.hit.loc,
        label: f.hit.label,
        snippet: f.hit.snippet,
        via: "text",
        score,
      });
    } else if (v) {
      fused.push({
        itemId,
        loc: v.hit.loc,
        label: v.hit.label,
        snippet: v.hit.excerpt,
        via: "semantic",
        score,
      });
    }
  }
  fused.sort((a, b) => b.score - a.score);
  return fused.slice(0, limit);
}

export interface SnippetPart {
  text: string;
  hit: boolean;
}

// Spec: SRCH-2
/** Splits an FTS5 snippet marked with `\u0001...\u0002` into safe highlight runs. */
export function splitHighlight(snippet: string): SnippetPart[] {
  if (!snippet) return [];
  const out: SnippetPart[] = [];
  let pos = 0;
  while (pos < snippet.length) {
    const open = snippet.indexOf("\u0001", pos);
    if (open < 0) {
      out.push({ text: snippet.slice(pos).replace(/\u0002/g, ""), hit: false });
      break;
    }
    if (open > pos) {
      out.push({ text: snippet.slice(pos, open).replace(/\u0002/g, ""), hit: false });
    }
    const close = snippet.indexOf("\u0002", open + 1);
    if (close < 0) {
      out.push({ text: snippet.slice(open + 1), hit: true });
      break;
    }
    if (close > open + 1) {
      out.push({ text: snippet.slice(open + 1, close), hit: true });
    }
    pos = close + 1;
  }
  return out;
}

// Spec: SRCH-2
/** Direct link to the matched page, section or comment of a library item. */
export function itemHitUrl(itemId: string, loc: string, opts: { hasHtml?: boolean } = {}): string {
  if (!loc) return `/library/${itemId}`;
  if (loc.startsWith("page:")) {
    const page = Number(loc.slice("page:".length));
    if (Number.isInteger(page) && page > 0) {
      return opts.hasHtml ? `/library/${itemId}?view=pdf#page=${page}` : `/library/${itemId}#page=${page}`;
    }
    return `/library/${itemId}`;
  }
  if (loc.startsWith("sec:")) {
    const anchor = loc.slice("sec:".length);
    return anchor ? `/library/${itemId}?view=text#${encodeURIComponent(anchor)}` : `/library/${itemId}?view=text`;
  }
  if (loc.startsWith("c")) {
    return `/library/${itemId}#${encodeURIComponent(loc)}`;
  }
  return `/library/${itemId}`;
}

/** Encodes a small byte array to standard base64 (matches Rust `base64::STANDARD`). */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
