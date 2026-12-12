// ---------------------------------------------------------------------------
// Library search and background indexing (SRCH-1 to SRCH-7):
// - SQLite FTS5 full-text search everywhere (computers and phones), offline;
// - Desktop-only PDF text extraction into synced `library_text`;
// - Desktop-only on-device semantic embeddings (`multilingual-e5-small`) via
//   an ONNX Web Worker, stored compactly as int8 vectors in synced
//   `library_embeddings` and fused with FTS5 via RRF.
// ---------------------------------------------------------------------------

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import { nowIso, store } from "./db";
import { messageOf, note } from "./diagnostics";
import { fieldsOf } from "./guards";
import { sha256Hex } from "./lean";
import { listItems, readFile, readHtml, type Kind, type LibraryItem } from "./library";
import { notifyTablesChanged, onTablesChanged, useTablesVersion } from "./live";
import type { PdfDocument } from "./pdf";
import { itemAuthors } from "./people";
import {
  EmbeddingModelEventSchema,
  EmbeddingModelStatusSchema,
  EmbeddingStateSchema,
  FtsHitSchema,
  parseLibraryPages,
  SearchCoverageSchema,
  VectorHitSchema,
  type EmbeddingModelStatus,
  type FtsHit,
  type SearchCoverage,
  type VectorHit,
} from "./schemas";
import {
  bytesToBase64,
  chunkItemPassages,
  chunksFingerprintInput,
  e5Passage,
  e5Query,
  EMBEDDING_DIMS,
  EMBEDDING_MODEL_ID,
  fuseSearchResults,
  quantizeVectors,
  type LibrarySearchMatch,
  type StoredChunkMeta,
} from "./searchModel";
import { isAndroid } from "./sync";
import { readThread } from "./threads";
import { beginWork } from "./work";

export const SEARCH_TABLES = [
  "library_items",
  "library_files",
  "library_html",
  "library_text",
  "library_embeddings",
  "thread_comments",
  "authorships",
  "affiliations",
  "institutions",
] as const;

// Spec: SRCH-6
/** Whether this device runs PDF extraction and semantic embeddings: computers do, phones don't. */
export function runsEmbeddings(): boolean {
  return !isAndroid();
}

// ---------------------------------------------------------------------------
// Extracted PDF text (`library_text`, synced)
// ---------------------------------------------------------------------------

// Spec: SRCH-3
/** Reads an item's stored per-page PDF text, if extracted yet. */
export async function getLibraryText(itemId: string): Promise<string[] | null> {
  const raw = z.string().nullable().parse(await store({ op: "library_text", itemId }));
  return parseLibraryPages(raw);
}

/** Extracts every page's plain text from an already-open PDF document. */
export async function extractPagesFromDoc(doc: PdfDocument): Promise<string[]> {
  const pages: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : " ") : ""))
      .join("")
      .replace(/[ \t]+/g, " ")
      .trim();
    pages.push(text);
  }
  return pages;
}

// Spec: SRCH-3
/** Extracts and persists all pages of a PDF item into `library_text` (desktop only). */
export async function extractAndSavePdfText(itemId: string, bytes?: Uint8Array): Promise<string[] | null> {
  if (!runsEmbeddings()) return null;
  const raw = bytes ?? (await readFile(itemId));
  const { openPdf } = await import("./pdf");
  const pdf = await openPdf(raw.slice());
  try {
    const pages = await extractPagesFromDoc(pdf.doc);
    await store({ op: "save_library_text", itemId, pages: JSON.stringify(pages), at: nowIso() });
    return pages;
  } finally {
    pdf.close();
  }
}

// ---------------------------------------------------------------------------
// Embedding model status & download (computers only, mirrors `lib/voice.ts`)
// ---------------------------------------------------------------------------

let model: EmbeddingModelStatus | null = null;
let modelProblem: string | null = null;
const modelWatchers = new Set<() => void>();
let followingModel = false;

function setModel(next: EmbeddingModelStatus | null, problem: string | null = modelProblem): void {
  model = next;
  modelProblem = problem;
  for (const w of [...modelWatchers]) w();
}

export async function embeddingModelStatus(): Promise<EmbeddingModelStatus | null> {
  if (!runsEmbeddings()) return null;
  const status = EmbeddingModelStatusSchema.parse(await invoke("embedding_model_status"));
  setModel(status);
  return status;
}

function followModel(): void {
  if (followingModel || !runsEmbeddings()) return;
  followingModel = true;
  void listen("embedding-model", (e) => {
    const ev = EmbeddingModelEventSchema.safeParse(e.payload);
    if (!ev.success || !model) return;
    const problem = ev.data.downloading ? null : (ev.data.error ?? null);
    const wasPresent = model.present;
    const nowPresent = ev.data.present ?? model.present;
    setModel(
      {
        ...model,
        received: ev.data.received,
        bytes: ev.data.bytes,
        downloading: ev.data.downloading,
        present: nowPresent,
      },
      problem,
    );
    if (!wasPresent && nowPresent) {
      scheduleIndexing(200);
    }
  }).catch(() => {
    followingModel = false;
  });
}

// Spec: SRCH-4, SRCH-6, SRCH-7
/** Whether the desktop embedding model is installed, kept live while downloading. */
export function useEmbeddingModel(): { status: EmbeddingModelStatus | null; problem: string | null } {
  const status = useSyncExternalStore(
    (fn) => {
      modelWatchers.add(fn);
      return () => modelWatchers.delete(fn);
    },
    () => model,
  );
  const problem = useSyncExternalStore(
    (fn) => {
      modelWatchers.add(fn);
      return () => modelWatchers.delete(fn);
    },
    () => modelProblem,
  );
  useEffect(() => {
    if (!runsEmbeddings()) return;
    followModel();
    void embeddingModelStatus().catch(() => undefined);
  }, []);
  return { status, problem };
}

// Spec: SRCH-4, SRCH-7
export async function downloadEmbeddingModel(): Promise<void> {
  if (!runsEmbeddings()) return;
  followModel();
  if (model) setModel({ ...model, downloading: true }, null);
  try {
    await invoke("embedding_model_download");
    await embeddingModelStatus();
  } catch (e) {
    setModel(model ? { ...model, downloading: false } : null, messageOf(e));
  }
}

export async function removeEmbeddingModel(): Promise<void> {
  if (!runsEmbeddings()) return;
  disposeWorker();
  await invoke("embedding_model_remove");
  await embeddingModelStatus();
}

// ---------------------------------------------------------------------------
// Desktop ONNX Web Worker client (lazy-loaded only when model is present)
// ---------------------------------------------------------------------------

interface PendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

let worker: Worker | null = null;
let workerReady: Promise<Worker> | null = null;
let nextCallId = 1;
const pendingCalls = new Map<number, PendingCall>();

function disposeWorker(): void {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  workerReady = null;
  for (const [, p] of pendingCalls) p.reject(new Error("Embedding worker stopped"));
  pendingCalls.clear();
}

function callWorker(w: Worker, msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<Record<string, unknown>> {
  const id = nextCallId++;
  return new Promise((resolve, reject) => {
    pendingCalls.set(id, { resolve, reject });
    w.postMessage({ ...msg, id }, transfer);
  });
}

async function readModelBinary(name: "model" | "tokenizer"): Promise<ArrayBuffer> {
  const raw: unknown = await invoke("embedding_model_file", { name });
  if (raw instanceof ArrayBuffer) return raw;
  if (ArrayBuffer.isView(raw)) {
    const copy = new Uint8Array(raw.byteLength);
    copy.set(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    return copy.buffer;
  }
  throw new Error(`Unexpected model binary response for ${name}`);
}

async function ensureWorker(): Promise<Worker> {
  if (workerReady) return workerReady;
  workerReady = (async () => {
    const [{ default: EmbeddingWorker }, modelBuf, tokenizerBuf] = await Promise.all([
      import("./embeddingWorker?worker"),
      readModelBinary("model"),
      readModelBinary("tokenizer"),
    ]);
    const w = new EmbeddingWorker();
    w.addEventListener("message", (event: MessageEvent) => {
      const data = fieldsOf(event.data);
      if (!data || typeof data["id"] !== "number") return;
      const entry = pendingCalls.get(data["id"]);
      if (!entry) return;
      pendingCalls.delete(data["id"]);
      if (data["ok"] === true) entry.resolve(data);
      else entry.reject(new Error(typeof data["error"] === "string" ? data["error"] : "Embedding worker failed"));
    });
    w.addEventListener("error", (err) => {
      const msg = err.message || "Embedding worker crashed";
      for (const [, p] of pendingCalls) p.reject(new Error(msg));
      pendingCalls.clear();
      worker = null;
      workerReady = null;
    });
    worker = w;
    await callWorker(w, { type: "init", modelBuf, tokenizerBuf }, [modelBuf, tokenizerBuf]);
    return w;
  })().catch((e: unknown) => {
    disposeWorker();
    throw e;
  });
  return workerReady;
}

/** Embeds one or more texts inside the desktop ONNX Web Worker. */
async function embedTexts(texts: string[]): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const w = await ensureWorker();
  const res = await callWorker(w, { type: "embed", texts });
  const raw = z.array(z.array(z.number())).parse(res["vectors"]);
  return raw.map((v) => new Float32Array(v));
}

// ---------------------------------------------------------------------------
// Searching the library (FTS5 everywhere + semantic RRF on computers)
// ---------------------------------------------------------------------------

// Spec: SRCH-1, SRCH-2
export async function searchLibraryFts(query: string, kind: Kind | "all" = "all", limit = 40): Promise<FtsHit[]> {
  const q = query.trim();
  if (!q) return [];
  const raw = await store({
    op: "search_library_fts",
    query: q,
    kind: kind === "all" ? null : kind,
    limit,
  });
  return z.array(FtsHitSchema).parse(raw);
}

// Spec: SRCH-4, SRCH-5
export async function searchLibraryVectors(queryVector: readonly number[], kind: Kind | "all" = "all", limit = 30): Promise<VectorHit[]> {
  if (queryVector.length === 0) return [];
  const raw = await store({
    op: "search_library_vectors",
    model: EMBEDDING_MODEL_ID,
    query: [...queryVector],
    kind: kind === "all" ? null : kind,
    limit,
  });
  return z.array(VectorHitSchema).parse(raw);
}

export interface HybridSearchResult {
  matches: LibrarySearchMatch[];
  semanticUsed: boolean;
}

// Spec: SRCH-1, SRCH-2, SRCH-4, SRCH-6
/**
 * Searches the library: returns instant FTS5 hits immediately (via `onFts` if
 * provided), then fuses semantic embeddings on computers where the model is
 * installed. Phones run FTS5-only offline.
 */
export async function searchLibraryHybrid(
  query: string,
  opts: {
    kind?: Kind | "all";
    limit?: number;
    onFts?: (matches: LibrarySearchMatch[]) => void;
    isCancelled?: () => boolean;
  } = {},
): Promise<HybridSearchResult> {
  const q = query.trim();
  if (!q) return { matches: [], semanticUsed: false };
  const kind = opts.kind ?? "all";
  const limit = opts.limit ?? 40;

  const ftsHits = await searchLibraryFts(q, kind, limit);
  if (opts.isCancelled?.()) return { matches: [], semanticUsed: false };
  const ftsOnly = fuseSearchResults(ftsHits, [], limit);
  opts.onFts?.(ftsOnly);

  if (!runsEmbeddings() || q.length < 2) {
    return { matches: ftsOnly, semanticUsed: false };
  }
  const st = model ?? (await embeddingModelStatus().catch(() => null));
  if (!st?.present) {
    return { matches: ftsOnly, semanticUsed: false };
  }

  try {
    const [qVec] = await embedTexts([e5Query(q)]);
    if (opts.isCancelled?.() || !qVec) return { matches: ftsOnly, semanticUsed: false };
    const vecHits = await searchLibraryVectors(Array.from(qVec), kind, 30);
    if (opts.isCancelled?.()) return { matches: ftsOnly, semanticUsed: false };
    return { matches: fuseSearchResults(ftsHits, vecHits, limit), semanticUsed: true };
  } catch (e) {
    note("warning", "search", `Semantic search fell back to full-text search: ${messageOf(e)}`);
    return { matches: ftsOnly, semanticUsed: false };
  }
}

// ---------------------------------------------------------------------------
// Coverage & background indexing (computers only)
// ---------------------------------------------------------------------------

export async function getSearchCoverage(): Promise<SearchCoverage> {
  return SearchCoverageSchema.parse(await store({ op: "library_search_coverage", model: EMBEDDING_MODEL_ID }));
}

export function useSearchCoverage(): SearchCoverage | null {
  const version = useTablesVersion(SEARCH_TABLES);
  const [coverage, setCoverage] = useState<SearchCoverage | null>(null);
  useEffect(() => {
    let live = true;
    void getSearchCoverage()
      .then((c) => {
        if (live) setCoverage(c);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [version]);
  return coverage;
}

export interface IndexingState {
  phase: "idle" | "extracting" | "embedding";
  done: number;
  total: number;
  currentTitle: string;
}

const IDLE_INDEXING: IndexingState = { phase: "idle", done: 0, total: 0, currentTitle: "" };
let indexingState: IndexingState = IDLE_INDEXING;
const indexingWatchers = new Set<() => void>();

function setIndexingState(next: IndexingState): void {
  indexingState = next;
  for (const w of [...indexingWatchers]) w();
}

export function useIndexingState(): IndexingState {
  return useSyncExternalStore(
    (fn) => {
      indexingWatchers.add(fn);
      return () => indexingWatchers.delete(fn);
    },
    () => indexingState,
  );
}

/** Extracts sections from stored HTML using the browser's DOM for chunking. */
async function htmlSectionsForEmbedding(html: string): Promise<{ anchor: string; label: string; text: string }[]> {
  const { hasSections, between, sectionsOf, textOf } = await import("./paperHtml");
  const doc = new DOMParser().parseFromString(html, "text/html");
  const root = doc.body;
  const out: { anchor: string; label: string; text: string }[] = [];
  if (hasSections(root)) {
    for (const s of root.querySelectorAll("section[id]")) {
      const h = s.querySelector(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6");
      const label = (h?.textContent ?? "").replace(/\s+/g, " ").trim();
      const text = textOf(s);
      if (text) out.push({ anchor: s.id, label, text });
    }
    if (out.length > 0) return out;
  }
  const toc = sectionsOf(root);
  const anchors: { id: string; title: string }[] = [];
  const walk = (entries: typeof toc) => {
    for (const e of entries) {
      if (e.anchor) anchors.push({ id: e.anchor, title: e.title });
      walk(e.children);
    }
  };
  walk(toc);
  if (anchors.length > 0) {
    for (let i = 0; i < anchors.length; i++) {
      const cur = anchors[i];
      if (!cur) continue;
      const start = root.querySelector(`[id="${CSS.escape(cur.id)}"]`);
      const nextAnchor = anchors[i + 1];
      const end = nextAnchor ? root.querySelector(`[id="${CSS.escape(nextAnchor.id)}"]`) : null;
      if (!start) continue;
      const text = textOf(between(root, start, end));
      if (text) out.push({ anchor: cur.id, label: cur.title, text });
    }
    if (out.length > 0) return out;
  }
  const all = textOf(root);
  return all ? [{ anchor: "", label: "", text: all }] : [];
}

function stripTagsSimple(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return (doc.body.textContent ?? "").replace(/\s+/g, " ").trim();
}

async function buildItemChunks(item: LibraryItem) {
  const authors = await itemAuthors(item.id).catch(() => []);
  const institutions = [...new Set(authors.flatMap((a) => a.institutions.map((i) => i.name)))];
  const rawHtml = await readHtml(item.id).catch(() => null);
  const htmlSections = rawHtml ? await htmlSectionsForEmbedding(rawHtml) : null;
  const pdfPages = htmlSections && htmlSections.length > 0 ? null : await getLibraryText(item.id).catch(() => null);
  let comments: { sourceId: string; author: string; text: string }[] | null = null;
  if (item.kind === "thread") {
    const t = await readThread(item.id).catch(() => null);
    if (t) {
      comments = t.comments
        .filter((c) => c.text !== null && c.text.trim() !== "")
        .map((c) => ({ sourceId: c.sourceId, author: c.author ?? "", text: stripTagsSimple(c.text ?? "") }));
    }
  }
  return chunkItemPassages({
    title: item.title,
    authors: item.authors,
    institutions,
    year: item.year,
    toc: item.toc,
    htmlSections,
    pdfPages,
    comments,
  });
}

let indexingRunning = false;
let indexingAgain = false;
let indexingTimer: ReturnType<typeof setTimeout> | null = null;
const failedExtraction = new Set<string>();
const failedEmbedding = new Set<string>();

function scheduleIndexing(delayMs = 2000): void {
  if (!runsEmbeddings()) return;
  if (indexingTimer) clearTimeout(indexingTimer);
  indexingTimer = setTimeout(() => {
    indexingTimer = null;
    void runLibraryIndexing();
  }, delayMs);
}

// Spec: SRCH-3, SRCH-4, SRCH-5
/**
 * Background desktop indexer:
 * 1. Extracts per-page text for any PDF items missing `library_text`.
 * 2. When the embedding model is downloaded, computes compact int8 passage
 *    embeddings for any item not yet embedded or whose text changed.
 */
export async function runLibraryIndexing(): Promise<void> {
  if (!runsEmbeddings()) return;
  if (indexingRunning) {
    indexingAgain = true;
    return;
  }
  indexingRunning = true;
  try {
    // Phase 1: Extract missing PDF page text so every device (phones included) has full-text search.
    const missingIds = z.array(z.string()).parse(await store({ op: "items_missing_text" })).filter((id) => !failedExtraction.has(id));
    if (missingIds.length > 0) {
      const items = await listItems();
      const byId = new Map(items.map((i) => [i.id, i]));
      const work = beginWork("search", `Extracting PDF text for ${missingIds.length} ${missingIds.length === 1 ? "item" : "items"}`);
      try {
        for (let idx = 0; idx < missingIds.length; idx++) {
          const id = missingIds[idx];
          if (!id) continue;
          const title = byId.get(id)?.title ?? id;
          setIndexingState({ phase: "extracting", done: idx, total: missingIds.length, currentTitle: title });
          try {
            await extractAndSavePdfText(id);
          } catch (e) {
            failedExtraction.add(id);
            note("warning", "search", `Couldn't extract text from “${title}”: ${messageOf(e)}`);
          }
          // Yield to UI between PDFs.
          await new Promise((r) => setTimeout(r, 20));
        }
        work.done();
      } catch (e) {
        work.failed(e);
      }
    }

    // Phase 2: Compute semantic embeddings if the desktop model is downloaded.
    const st = await embeddingModelStatus().catch(() => null);
    if (!st?.present) return;

    const [items, statesRaw] = await Promise.all([
      listItems(),
      store({ op: "library_embedding_states", model: EMBEDDING_MODEL_ID }),
    ]);
    const states = new Map(z.array(EmbeddingStateSchema).parse(statesRaw).map((s) => [s.itemId, s.contentHash]));
    const workQueue: { item: LibraryItem; chunks: ReturnType<typeof chunkItemPassages>; hash: string }[] = [];

    for (const item of items) {
      if (failedEmbedding.has(item.id)) continue;
      const chunks = await buildItemChunks(item);
      if (chunks.length === 0) continue;
      const hash = await sha256Hex(chunksFingerprintInput(chunks));
      if (states.get(item.id) === hash) continue;
      workQueue.push({ item, chunks, hash });
    }

    if (workQueue.length === 0) return;

    const work = beginWork("search", `Indexing semantic search for ${workQueue.length} ${workQueue.length === 1 ? "item" : "items"}`);
    try {
      for (let i = 0; i < workQueue.length; i++) {
        const job = workQueue[i];
        if (!job) continue;
        // Stop cleanly if the user removed the model mid-run.
        if (model && !model.present) break;
        setIndexingState({ phase: "embedding", done: i, total: workQueue.length, currentTitle: job.item.title });
        try {
          const vectors: Float32Array[] = [];
          const BATCH = 4;
          for (let b = 0; b < job.chunks.length; b += BATCH) {
            const slice = job.chunks.slice(b, b + BATCH);
            const batchVecs = await embedTexts(slice.map((c) => e5Passage(c.text)));
            vectors.push(...batchVecs);
            await new Promise((r) => setTimeout(r, 10));
          }
          const dims = vectors[0]?.length ?? EMBEDDING_DIMS;
          const packed = quantizeVectors(vectors, dims);
          const meta: StoredChunkMeta[] = job.chunks.map((c) => ({ loc: c.loc, label: c.label, excerpt: c.excerpt }));
          await store({
            op: "save_library_embeddings",
            args: {
              itemId: job.item.id,
              model: EMBEDDING_MODEL_ID,
              contentHash: job.hash,
              dims,
              chunks: JSON.stringify(meta),
              vectorsB64: bytesToBase64(packed),
              at: nowIso(),
            },
          });
          notifyTablesChanged(["library_embeddings"]);
        } catch (e) {
          failedEmbedding.add(job.item.id);
          note("warning", "search", `Couldn't embed “${job.item.title}”: ${messageOf(e)}`);
        }
      }
      work.done();
    } catch (e) {
      work.failed(e);
    }
  } finally {
    setIndexingState(IDLE_INDEXING);
    indexingRunning = false;
    if (indexingAgain) {
      indexingAgain = false;
      scheduleIndexing(1000);
    }
  }
}

let indexingStarted = false;

// Spec: SRCH-3, SRCH-4
/** Starts desktop background library text extraction and embedding indexing. */
export function startLibraryIndexing(): void {
  if (indexingStarted || !runsEmbeddings()) return;
  indexingStarted = true;
  followModel();
  onTablesChanged(["library_items", "library_files", "library_html", "library_text", "thread_comments"], () => {
    scheduleIndexing(2000);
  });
  scheduleIndexing(3000);
}
