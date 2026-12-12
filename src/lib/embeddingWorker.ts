// ---------------------------------------------------------------------------
// Desktop-only Web Worker that runs on-device text embeddings via
// `onnxruntime-web/wasm` + our pure-TS SentencePiece Unigram tokenizer
// (`multilingual-e5-small`, SRCH-4).
//
// Loaded lazily only on computers where the user has downloaded the model;
// phones never load or run this worker (SRCH-6).
// ---------------------------------------------------------------------------

import * as ort from "onnxruntime-web/wasm";
import { fieldsOf } from "./guards";
import { l2Normalize } from "./searchModel";
import { UnigramTokenizer } from "./tokenizerModel";

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = `${self.location.origin}/ort/`;

let session: ort.InferenceSession | null = null;
let tokenizer: UnigramTokenizer | null = null;

function reply(payload: Record<string, unknown>): void {
  self.postMessage(payload);
}

/** Mean-pools `last_hidden_state` `[1, seqLen, hiddenSize]` and L2-normalizes. */
function poolAndNormalize(output: ort.Tensor): number[] {
  const dims = output.dims;
  const seqLen = dims[1] ?? 1;
  const hidden = dims[2] ?? dims[dims.length - 1] ?? 0;
  if (!(output.data instanceof Float32Array) || hidden <= 0 || seqLen <= 0) {
    throw new Error("Unexpected embedding tensor shape");
  }
  const pooled = new Float32Array(hidden);
  for (let t = 0; t < seqLen; t++) {
    const offset = t * hidden;
    for (let h = 0; h < hidden; h++) {
      pooled[h] = (pooled[h] ?? 0) + (output.data[offset + h] ?? 0);
    }
  }
  for (let h = 0; h < hidden; h++) {
    pooled[h] = (pooled[h] ?? 0) / seqLen;
  }
  return Array.from(l2Normalize(pooled));
}

async function embedOne(text: string): Promise<number[]> {
  if (!session || !tokenizer) throw new Error("Embedding model is not loaded");
  const { inputIds, attentionMask, tokenTypeIds } = tokenizer.encode(text, 512);
  const shape = [1, inputIds.length];
  const feeds: Record<string, ort.Tensor> = {
    input_ids: new ort.Tensor("int64", inputIds, shape),
    attention_mask: new ort.Tensor("int64", attentionMask, shape),
  };
  if (session.inputNames.includes("token_type_ids")) {
    feeds["token_type_ids"] = new ort.Tensor("int64", tokenTypeIds, shape);
  }
  const results = await session.run(feeds);
  const name = session.outputNames.includes("last_hidden_state") ? "last_hidden_state" : session.outputNames[0];
  const tensor = name ? results[name] : undefined;
  if (!tensor) throw new Error("Embedding model returned no output tensor");
  const vec = poolAndNormalize(tensor);
  for (const t of Object.values(results)) t.dispose();
  return vec;
}

self.addEventListener("message", (event: MessageEvent) => {
  void handleMessage(event.data);
});

async function handleMessage(raw: unknown): Promise<void> {
  const msg = fieldsOf(raw);
  if (!msg || typeof msg["id"] !== "number" || typeof msg["type"] !== "string") return;
  const id = msg["id"];
  try {
    if (msg["type"] === "init") {
      const modelBuf = msg["modelBuf"];
      const tokenizerBuf = msg["tokenizerBuf"];
      if (!(modelBuf instanceof ArrayBuffer) || !(tokenizerBuf instanceof ArrayBuffer)) {
        throw new Error("Missing model or tokenizer buffer");
      }
      if (session) {
        await session.release().catch(() => undefined);
        session = null;
      }
      const json = new TextDecoder().decode(new Uint8Array(tokenizerBuf));
      tokenizer = UnigramTokenizer.fromJson(json);
      session = await ort.InferenceSession.create(new Uint8Array(modelBuf), { executionProviders: ["wasm"] });
      reply({ id, ok: true });
      return;
    }
    if (msg["type"] === "embed") {
      const texts = msg["texts"];
      if (!Array.isArray(texts) || !texts.every((t): t is string => typeof t === "string")) {
        throw new Error("Expected string[] texts");
      }
      const vectors: number[][] = [];
      for (const text of texts) {
        vectors.push(await embedOne(text));
      }
      reply({ id, ok: true, vectors });
      return;
    }
    if (msg["type"] === "dispose") {
      if (session) {
        await session.release().catch(() => undefined);
        session = null;
      }
      tokenizer = null;
      reply({ id, ok: true });
      return;
    }
    reply({ id, ok: false, error: `Unknown worker message: ${msg["type"]}` });
  } catch (e) {
    reply({ id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
}
