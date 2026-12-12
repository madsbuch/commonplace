// ---------------------------------------------------------------------------
// Pure TypeScript SentencePiece Unigram tokenizer for XLM-RoBERTa /
// multilingual-e5-small (`tokenizer.json`, SRCH-4).
//
// Zero network access, zero native dependencies: parses the local verified
// Hugging Face `tokenizer.json` and encodes text using Metaspace (`▁`)
// pre-tokenization + Viterbi maximum-likelihood segmentation, wrapped in
// `<s>` (0) ... `</s>` (2).
// ---------------------------------------------------------------------------

import { parseTokenizerJson } from "./schemas";

const METASPACE = "\u2581";
const UNK_PENALTY = 10;

export interface EncodedInput {
  inputIds: BigInt64Array;
  attentionMask: BigInt64Array;
  tokenTypeIds: BigInt64Array;
}

export class UnigramTokenizer {
  private readonly ids = new Map<string, number>();
  private readonly scores: Float32Array;
  private readonly bosId: number;
  private readonly eosId: number;
  private readonly unkId: number;
  private readonly unkScore: number;
  private readonly maxPieceLen: number;

  private constructor(
    vocab: readonly [string, number][],
    specialIds: { bos: number; eos: number; unk: number },
    skipIds: ReadonlySet<number>,
  ) {
    this.bosId = specialIds.bos;
    this.eosId = specialIds.eos;
    this.unkId = specialIds.unk;
    this.scores = new Float32Array(vocab.length);
    let minScore = 0;
    let maxLen = 1;
    for (let id = 0; id < vocab.length; id++) {
      const entry = vocab[id];
      if (!entry) continue;
      const [piece, score] = entry;
      this.scores[id] = score;
      if (skipIds.has(id) || piece.length === 0) continue;
      if (!this.ids.has(piece)) this.ids.set(piece, id);
      if (score < minScore) minScore = score;
      if (piece.length > maxLen) maxLen = piece.length;
    }
    this.unkScore = minScore - UNK_PENALTY;
    this.maxPieceLen = Math.min(maxLen, 32);
  }

  static fromJson(raw: string): UnigramTokenizer {
    const parsed = parseTokenizerJson(raw);
    const vocab: [string, number][] = [];
    for (const item of parsed.model.vocab) {
      if (Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "number") {
        vocab.push([item[0], item[1]]);
      } else {
        vocab.push(["", -100]);
      }
    }
    let bos = 0;
    let eos = 2;
    let unk = parsed.model.unk_id ?? 3;
    const skip = new Set<number>([0, 1, 2, 3]);
    for (const tok of parsed.added_tokens ?? []) {
      skip.add(tok.id);
      if (tok.content === "<s>") bos = tok.id;
      else if (tok.content === "</s>") eos = tok.id;
      else if (tok.content === "<unk>") unk = tok.id;
    }
    return new UnigramTokenizer(vocab, { bos, eos, unk }, skip);
  }

  /** Viterbi optimal segmentation of one metaspace-prefixed word (`▁word`). */
  private segmentWord(word: string): number[] {
    const n = word.length;
    if (n === 0) return [];
    const bestScore = new Float64Array(n + 1);
    const bestPrev = new Int32Array(n + 1);
    const bestId = new Int32Array(n + 1);
    bestScore.fill(-Infinity);
    bestScore[0] = 0;

    for (let i = 0; i < n; i++) {
      const base = bestScore[i] ?? -Infinity;
      if (base === -Infinity) continue;
      const limit = Math.min(n, i + this.maxPieceLen);
      let matchedChar = false;
      for (let j = i + 1; j <= limit; j++) {
        const piece = word.slice(i, j);
        const id = this.ids.get(piece);
        if (id !== undefined) {
          if (j === i + 1) matchedChar = true;
          const cand = base + (this.scores[id] ?? this.unkScore);
          if (cand > (bestScore[j] ?? -Infinity)) {
            bestScore[j] = cand;
            bestPrev[j] = i;
            bestId[j] = id;
          }
        }
      }
      // Step over an unknown code unit (or surrogate pair) as `<unk>` so Viterbi always reaches `n`.
      if (!matchedChar) {
        const code = word.codePointAt(i) ?? 0;
        const step = code > 0xffff ? 2 : 1;
        const j = Math.min(n, i + step);
        const cand = base + this.unkScore;
        if (cand > (bestScore[j] ?? -Infinity)) {
          bestScore[j] = cand;
          bestPrev[j] = i;
          bestId[j] = this.unkId;
        }
      }
    }

    const rev: number[] = [];
    let pos = n;
    while (pos > 0) {
      const id = bestId[pos] ?? this.unkId;
      // Fuse consecutive `<unk>` pieces, matching SentencePiece.
      if (id !== this.unkId || rev[rev.length - 1] !== this.unkId) {
        rev.push(id);
      }
      const prev = bestPrev[pos] ?? 0;
      if (prev >= pos) break;
      pos = prev;
    }
    rev.reverse();
    return rev;
  }

  /** Tokenizes `text` into token IDs wrapped with `<s>` and `</s>`, truncated to `maxLen`. */
  encodeIds(text: string, maxLen = 512): number[] {
    const normalized = text.normalize("NFKC").replace(/\s+/g, " ").trim();
    const budget = Math.max(0, maxLen - 2);
    const out: number[] = [this.bosId];
    if (normalized.length > 0 && budget > 0) {
      const words = normalized.split(" ");
      for (const word of words) {
        if (!word) continue;
        const ids = this.segmentWord(METASPACE + word);
        for (const id of ids) {
          if (out.length - 1 >= budget) break;
          out.push(id);
        }
        if (out.length - 1 >= budget) break;
      }
    }
    out.push(this.eosId);
    return out;
  }

  /** Builds ONNX int64 input tensors for a single sequence. */
  encode(text: string, maxLen = 512): EncodedInput {
    const ids = this.encodeIds(text, maxLen);
    const len = ids.length;
    const inputIds = new BigInt64Array(len);
    const attentionMask = new BigInt64Array(len);
    const tokenTypeIds = new BigInt64Array(len);
    for (let i = 0; i < len; i++) {
      inputIds[i] = BigInt(ids[i] ?? this.unkId);
      attentionMask[i] = 1n;
      tokenTypeIds[i] = 0n;
    }
    return { inputIds, attentionMask, tokenTypeIds };
  }
}
