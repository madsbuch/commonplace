/**
 * The single home for parsing untrusted JSON: database columns, model
 * output, external APIs and settings blobs. Every boundary gets a zod schema
 * and a small parse helper, so call sites never touch raw `unknown` or cast
 * with `as`. ESLint bans `JSON.parse` outside this file (see eslint.config.js
 * and CLAUDE.md).
 */
import { z } from "zod";

// Spec: keel.JSN-1, keel.JSN-2

/**
 * The one sanctioned `JSON.parse`: always feed the result to a schema.
 * (eslint.config.js exempts this file from the ban.)
 */
export function parseJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  return value;
}

// ---------------------------------------------------------------------------
// What commands and the store hand back
// ---------------------------------------------------------------------------


const LooseRecordSchema = z.record(z.string(), z.unknown());

/** Rows from the store: objects keyed by column, values still unchecked. */
export function parseSqlRows(raw: unknown): Record<string, unknown>[] {
  return z.array(LooseRecordSchema).parse(raw);
}

/** A row from the store, or null when there's none. */
export function parseSqlRow(raw: unknown): Record<string, unknown> | null {
  return LooseRecordSchema.nullable().parse(raw);
}

/** What the store answers a request with: its value, and the synced tables it changed. */
export function parseStoreAnswer(raw: unknown): { value: unknown; changed: string[] } {
  return z.object({ value: z.unknown(), changed: z.array(z.string()) }).parse(raw);
}

/** An id the store found, or null. */
export function parseOptionalId(raw: unknown): string | null {
  return z.string().nullable().parse(raw);
}

/** A setting's value, or null when there's no row for it. */
export function parseSettingValue(raw: unknown): string | null {
  return z.string().nullable().parse(raw ?? null);
}

/** A command that answers with a string. */
export function parseCommandString(raw: unknown): string {
  return z.string().parse(raw);
}

/** A command that answers with a count. */
export function parseCommandCount(raw: unknown): number {
  return z.number().int().nonnegative().parse(raw);
}

/** A command that answers yes or no. */
export function parseCommandFlag(raw: unknown): boolean {
  return z.boolean().parse(raw);
}

// ---------------------------------------------------------------------------
// OpenRouter (AI): /chat/completions responses, streamed chunks, /models
//
// Spec: keel.JSN-3
// Strict, as every schema here: a field of the wrong type fails the parse,
// and fields not named are dropped. Forgiving only where a field may be
// missing or null: those are optional (`nullish`), so missing accounting
// never fails an answer that otherwise arrived fine.
// ---------------------------------------------------------------------------

export const ChatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string(),
});
/** One message of a conversation with a model (text only: the assistant has no tools). */
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

const OpenRouterErrorSchema = z.object({
  message: z.string().nullish(),
  code: z.union([z.number(), z.string()]).nullish(),
});

/**
 * What a request cost. With usage accounting on, OpenRouter reports it on
 * every response (on the last chunk of a stream); `cost` is what was charged,
 * in USD.
 */
const ChatUsageSchema = z.object({
  prompt_tokens: z.number().nullish(),
  completion_tokens: z.number().nullish(),
  cost: z.number().nullish(),
});

const ChatChoiceSchema = z.object({
  message: z.object({ content: z.unknown().optional() }).nullish(),
  delta: z.object({ content: z.unknown().optional() }).nullish(),
  finish_reason: z.string().nullable().nullish(),
  error: OpenRouterErrorSchema.nullish(),
});

const ChatResponseSchema = z.object({
  model: z.string().nullish(),
  choices: z.array(ChatChoiceSchema).nullish(),
  error: OpenRouterErrorSchema.nullish(),
  usage: ChatUsageSchema.nullish(),
});
/** A /chat/completions response, or one chunk of a streamed one. */
export type ChatResponse = z.infer<typeof ChatResponseSchema>;

/** Never throws: an unrecognisable body parses as `{}` (treated as an error upstream). */
export function parseChatResponse(raw: unknown): ChatResponse {
  const r = ChatResponseSchema.safeParse(raw);
  return r.success ? r.data : {};
}

/** One `data:` payload of a streamed response; null when it isn't JSON at all. */
export function parseChatChunk(data: string): ChatResponse | null {
  let raw: unknown;
  try {
    raw = parseJson(data);
  } catch {
    return null;
  }
  return parseChatResponse(raw);
}

export const ORModelSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  context_length: z.number().nullish(),
  created: z.number().nullish(),
  pricing: z
    .object({
      prompt: z.string().nullish(),
      completion: z.string().nullish(),
    })
    .nullish(),
  architecture: z
    .object({
      input_modalities: z.array(z.string()).nullish(),
      output_modalities: z.array(z.string()).nullish(),
    })
    .nullish(),
});
/** A model as OpenRouter lists it. */
export type ORModel = z.infer<typeof ORModelSchema>;

/** A model array (the device's cache): keeps valid entries, drops the rest; null = not an array. */
export function parseModelList(raw: unknown): ORModel[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.flatMap((m) => {
    const r = ORModelSchema.safeParse(m);
    return r.success ? [r.data] : [];
  });
}

/** The live /models response envelope; null on an unexpected shape. */
export function parseModelsResponse(raw: unknown): ORModel[] | null {
  const r = z.object({ data: z.unknown() }).safeParse(raw);
  return r.success ? parseModelList(r.data.data) : null;
}

const UsageRowSchema = z.object({
  day: z.string(),
  feature: z.string(),
  model: z.string(),
  requests: z.number(),
  promptTokens: z.number(),
  completionTokens: z.number(),
  costUsd: z.number(),
});

/** The ledger rolled up per day, feature and model (lib/aiUsage.ts); strict, it's our own data. */
export function parseUsageRows(raw: unknown): z.infer<typeof UsageRowSchema>[] {
  return z.array(UsageRowSchema).parse(raw);
}

// ---------------------------------------------------------------------------
// Chat transcripts (persisted in `chats.messages`; OpenAI-style messages)
// ---------------------------------------------------------------------------

export const ToolCallSchema = z.object({
  id: z.string(),
  type: z.literal("function"),
  function: z.object({ name: z.string(), arguments: z.string() }),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

// Spec: CHAT-9, ATL-1
/** A page, block, or library item explicitly `@`-linked into a chat. */
export const ChatRefSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("page"),
    pageId: z.string(),
    blockId: z.string().optional(),
    title: z.string(),
  }),
  z.object({
    kind: z.literal("library"),
    itemId: z.string(),
    title: z.string(),
  }),
]);
export type ChatRef = z.infer<typeof ChatRefSchema>;

/** One message of a chat transcript: the author's, the assistant's (maybe calling tools), or a tool's result. */
export const TranscriptMessageSchema = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("user"),
    content: z.string(),
    action: z.string().optional(),
    // Spec: CHAT-9
    refs: z.array(ChatRefSchema).optional(),
    // Spec: ATL-7, ATL-11
    /** A rendered image handed over for a tool, not written by the author. Its image is never stored. */
    attachment: z.literal("screenshot").optional(),
    image: z.string().optional(),
  }),
  z.object({ role: z.literal("assistant"), content: z.string().nullable(), tool_calls: z.array(ToolCallSchema).optional() }),
  z.object({ role: z.literal("tool"), tool_call_id: z.string(), content: z.string() }),
]);
export type TranscriptMessage = z.infer<typeof TranscriptMessageSchema>;

// Spec: CHAT-1
/** A stored transcript; strict, so a corrupt one shows up as null rather than as a wrong chat. */
export function parseTranscript(raw: string): TranscriptMessage[] | null {
  try {
    const r = z.array(TranscriptMessageSchema).safeParse(parseJson(raw));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** A tool call's arguments: an object, or `{}` when the model sent something else. */
export function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const r = z.record(z.string(), z.unknown()).safeParse(parseJson(raw));
    return r.success ? r.data : {};
  } catch {
    return {};
  }
}

const ToolCallDeltaSchema = z.object({
  index: z.number().default(0),
  id: z.string().nullish(),
  function: z.object({ name: z.string().nullish(), arguments: z.string().nullish() }).nullish(),
});

/** The tool-call pieces in one streamed chunk; none when the chunk doesn't fit. */
export function parseToolCallDeltas(chunk: unknown): z.infer<typeof ToolCallDeltaSchema>[] {
  const r = z
    .object({ choices: z.array(z.object({ delta: z.object({ tool_calls: z.array(ToolCallDeltaSchema).optional() }).optional() })).optional() })
    .safeParse(chunk);
  return r.success ? (r.data.choices?.[0]?.delta?.tool_calls ?? []) : [];
}

// ---------------------------------------------------------------------------
// A library item's table of contents (`library_items.toc`)
// ---------------------------------------------------------------------------

/** One entry: its title, the (1-based) page it starts on if known, and what's under it. */
export interface TocEntry {
  title: string;
  page: number | null;
  /** In an HTML version: the id of the section it heads (LIB-25). */
  anchor?: string;
  children: TocEntry[];
}

const TocEntrySchema: z.ZodType<TocEntry> = z.lazy(() =>
  z.object({ title: z.string(), page: z.number().int().positive().nullable(), anchor: z.string().optional(), children: z.array(TocEntrySchema) }),
);

// Spec: LIB-14
/** A stored table of contents; null when there's none yet, or it can't be read. */
export function parseToc(raw: string | null): TocEntry[] | null {
  if (raw === null) return null;
  try {
    const r = z.array(TocEntrySchema).safeParse(parseJson(raw));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Lean (src-tauri/src/lean/): verdicts as stored (strict) and as the
// computer's Lean service hands them back.
// ---------------------------------------------------------------------------

// Spec: LEAN-3
export const LeanMessageSchema = z.object({
  severity: z.enum(["error", "warning", "information", "hint"]),
  line: z.number().int().nonnegative(),
  column: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
  endColumn: z.number().int().nonnegative(),
  text: z.string(),
});
export type LeanMessage = z.infer<typeof LeanMessageSchema>;

export const LeanDepSchema = z.object({ name: z.string(), hash: z.string() });

export const LeanStatusValueSchema = z.enum(["verified", "sorry", "errors"]);

// Spec: LEAN-5
export const LeanVerdictSchema = z.object({
  status: LeanStatusValueSchema,
  messages: z.array(LeanMessageSchema),
  sourceHash: z.string(),
  deps: z.array(LeanDepSchema),
  leanVersion: z.string(),
  device: z.string(),
  checkedAt: z.string(),
});
export type LeanVerdict = z.infer<typeof LeanVerdictSchema>;

/** A `lean_checks` row as a verdict; null when it can't be read. */
export function parseLeanCheckRow(row: Record<string, unknown>): LeanVerdict | null {
  const r = z
    .object({
      status: z.string(),
      messages: z.string(),
      source_hash: z.string(),
      deps: z.string(),
      lean_version: z.string(),
      device: z.string(),
      checked_at: z.string(),
    })
    .safeParse(row);
  if (!r.success) return null;
  try {
    const v = LeanVerdictSchema.safeParse({
      status: r.data.status,
      messages: parseJson(r.data.messages),
      sourceHash: r.data.source_hash,
      deps: parseJson(r.data.deps),
      leanVersion: r.data.lean_version,
      device: r.data.device,
      checkedAt: r.data.checked_at,
    });
    return v.success ? v.data : null;
  } catch {
    return null;
  }
}

export const LeanServiceStatusSchema = z.object({
  lake: z.string().nullable(),
  ready: z.boolean(),
  toolchain: z.string().nullable(),
  settingUp: z.boolean(),
  workspace: z.string(),
});
export type LeanServiceStatus = z.infer<typeof LeanServiceStatusSchema>;

// Spec: LEAN-4
export const LeanGoalsSchema = z.object({ goals: z.array(z.string()), term: z.string().nullable() }).nullable();
export type LeanGoals = z.infer<typeof LeanGoalsSchema>;

export const LeanSetupEventSchema = z.object({
  line: z.string().optional(),
  done: z.boolean().optional(),
  error: z.string().nullable().optional(),
});

// ---------------------------------------------------------------------------
// Voice notes (src/lib/voice.ts): what Rust answers and says.
// ---------------------------------------------------------------------------

// Spec: VOICE-3, VOICE-5
export const VoiceTranscriptSchema = z.object({ text: z.string(), language: z.string(), model: z.string(), seconds: z.number() });
export type VoiceTranscript = z.infer<typeof VoiceTranscriptSchema>;

// Spec: VOICE-4, VOICE-8
export const VoiceModelStatusSchema = z.object({
  name: z.string(),
  present: z.boolean(),
  bytes: z.number(),
  received: z.number(),
  downloading: z.boolean(),
});
export type VoiceModelStatus = z.infer<typeof VoiceModelStatusSchema>;

export const VoiceModelEventSchema = z.object({
  received: z.number(),
  bytes: z.number(),
  downloading: z.boolean(),
  present: z.boolean().optional(),
  error: z.string().nullable().optional(),
});

export const VoiceProgressSchema = z.object({ blockId: z.string(), progress: z.number() });

// ---------------------------------------------------------------------------
// The audio library (src/lib/audio.ts): recordings as stored (strict).
// ---------------------------------------------------------------------------

// Spec: AUD-2, AUD-4
// Spec: AUD-6
/**
 * A recording's script: chapters of chunks, each chunk's source text and the
 * passages written of it (null until written; a piece each). Recordings made
 * before hold a chapter's passages as `paragraphs`.
 */
export const ScriptChunkSchema = z.object({ source: z.string().optional(), passages: z.array(z.string()).nullable(), model: z.string().optional() });
export const ScriptSchema = z.object({
  chapters: z.array(
    z.object({ title: z.string(), key: z.string().optional(), chunks: z.array(ScriptChunkSchema).optional(), paragraphs: z.array(z.string()).optional() }),
  ),
});

// Spec: AUD-16
/** Where a summary came from: its works and which of their texts, the script model and what it was told, its voice. */
export const ProvenanceSchema = z.object({
  made: z.string(),
  device: z.string(),
  scriptModel: z.string(),
  instructions: z.string(),
  minutes: z.number().nullable(),
  speechModel: z.string(),
  voice: z.string(),
  sources: z.array(z.object({ itemId: z.string(), title: z.string(), year: z.number().nullable(), text: z.enum(["html", "pdf"]), characters: z.number() })),
});
export type Provenance = z.infer<typeof ProvenanceSchema>;
export type Script = z.infer<typeof ScriptSchema>;

export const RecordingChapterSchema = z.object({ title: z.string(), start: z.number().nonnegative() });
export type RecordingChapter = z.infer<typeof RecordingChapterSchema>;

const RecordingRowSchema = z.object({
  id: z.string(),
  kind: z.enum(["verbatim", "summary"]),
  title: z.string(),
  items: z.string(),
  section: z.string().nullable(),
  minutes: z.number().nullable(),
  voice: z.string(),
  speech_model: z.string(),
  // "speaking": made at once before recordings were made as they're listened to.
  status: z.enum(["writing", "listening", "making", "speaking", "ready", "failed"]),
  progress: z.number(),
  error: z.string().nullable(),
  script: z.string().nullable(),
  chapters: z.string().nullable(),
  duration_seconds: z.number().nullable(),
  device: z.string(),
  provenance: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  last_listened_at: z.string().nullable().optional(),
  listening_position: z.number().nullable().optional(),
  listening_piece: z.string().nullable().optional(),
});

/** A `recordings` row, its JSON columns read. */
export function parseRecording(row: unknown) {
  const r = RecordingRowSchema.parse(row);
  const json = <T>(text: string | null, schema: z.ZodType<T>): T | null => {
    if (text === null) return null;
    const p = schema.safeParse(parseJson(text));
    return p.success ? p.data : null;
  };
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    items: json(r.items, z.array(z.string())) ?? [],
    section: r.section,
    minutes: r.minutes,
    voice: r.voice,
    speechModel: r.speech_model,
    status: r.status,
    progress: r.progress,
    error: r.error,
    script: json(r.script, ScriptSchema),
    chapters: json(r.chapters, z.array(RecordingChapterSchema)) ?? [],
    durationSeconds: r.duration_seconds,
    device: r.device,
    provenance: json(r.provenance ?? null, ProvenanceSchema),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastListenedAt: r.last_listened_at ?? null,
    listeningPosition: r.listening_position ?? null,
    listeningPiece: r.listening_piece ?? null,
  };
}
export type Recording = ReturnType<typeof parseRecording>;

export const AudioEventSchema = z.object({ id: z.string(), progress: z.number().optional(), piece: z.string().optional() });

/** A recording's pieces as listed: which are made, and how long each is. */
export const PieceRowSchema = z.object({ id: z.string(), seconds: z.number() });

// Spec: AUD-22
/** A recording's chapters as its bar shows them (`recordings_made`): how long each is, and how much of it is made, 0 to 1. */
export const RecordingMadeSchema = z.object({
  recording_id: z.string(),
  chapters: z.array(z.object({ title: z.string(), length: z.number().nonnegative(), made: z.number().min(0).max(1) })),
});
export type ChapterMade = z.infer<typeof RecordingMadeSchema>["chapters"][number];

/** Where a recording was left: seconds into its piece, or into the recording when it's one file. */
export const ListeningRowSchema = z.object({ position: z.number(), piece: z.string().nullable() });

// ---------------------------------------------------------------------------
// Hacker News threads (LIB-31): the site's items, as Rust fetched them
// ---------------------------------------------------------------------------

// Spec: LIB-31
/** One item as Hacker News's API gives it: what it may leave out is optional. */
export const HnItemSchema = z.object({
  id: z.number(),
  type: z.string().optional(),
  by: z.string().optional(),
  /** Seconds since the epoch. */
  time: z.number().optional(),
  text: z.string().optional(),
  title: z.string().optional(),
  url: z.string().optional(),
  score: z.number().optional(),
  descendants: z.number().optional(),
  kids: z.array(z.number()).default([]),
  parent: z.number().optional(),
  deleted: z.boolean().optional(),
  dead: z.boolean().optional(),
});
export type HnItem = z.infer<typeof HnItemSchema>;

/** What `hn_thread` hands back; items that aren't items are left out. */
export function parseHnThread(raw: unknown): { story: number; asked: number; items: HnItem[]; missing: number[]; failed: number[] } {
  const r = z
    .object({ story: z.number(), asked: z.number(), items: z.array(z.unknown()), missing: z.array(z.number()), failed: z.array(z.number()) })
    .parse(raw);
  const items: HnItem[] = [];
  for (const i of r.items) {
    const p = HnItemSchema.safeParse(i);
    if (p.success) items.push(p.data);
  }
  return { ...r, items };
}

// ---------------------------------------------------------------------------
// Quote block attribution (QUOTE-2): inline runs (text, page links, library links)
// ---------------------------------------------------------------------------

const AttributionTextStylesSchema = z.object({
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  code: z.boolean().optional(),
  strike: z.boolean().optional(),
});

const AttributionTextSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
  styles: AttributionTextStylesSchema.default({}),
});

const AttributionPageLinkSchema = z.object({
  type: z.literal("pageLink"),
  props: z.object({
    pageId: z.string(),
    blockId: z.string().default(""),
  }),
});

const AttributionLibraryLinkSchema = z.object({
  type: z.literal("libraryLink"),
  props: z.object({
    itemId: z.string(),
  }),
});

const AttributionWebLinkSchema = z.object({
  type: z.literal("link"),
  href: z.string().refine((u) => /^https?:\/\//i.test(u)),
  content: z.array(AttributionTextSchema),
});

// Spec: QUOTE-2, keel.JSN-3
export const AttributionRunSchema = z.discriminatedUnion("type", [
  AttributionTextSchema,
  AttributionPageLinkSchema,
  AttributionLibraryLinkSchema,
  AttributionWebLinkSchema,
]);
export type AttributionRun = z.infer<typeof AttributionRunSchema>;

/** Reads a quote's stored attribution array; invalid entries are dropped. */
export function parseAttributionValue(raw: unknown): AttributionRun[] {
  if (!Array.isArray(raw)) return [];
  const out: AttributionRun[] = [];
  for (const item of raw) {
    const parsed = AttributionRunSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

/** Reads a quote's attribution encoded as JSON in the editor's string prop. */
export function parseAttributionJson(raw: string): AttributionRun[] {
  if (raw.trim() === "") return [];
  try {
    return parseAttributionValue(parseJson(raw));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Library search and on-device semantic embeddings (SRCH-1 to SRCH-7)
// ---------------------------------------------------------------------------

// Spec: SRCH-4, SRCH-7
export const EmbeddingModelStatusSchema = z.object({
  name: z.string(),
  present: z.boolean(),
  bytes: z.number(),
  received: z.number(),
  downloading: z.boolean(),
});
export type EmbeddingModelStatus = z.infer<typeof EmbeddingModelStatusSchema>;

export const EmbeddingModelEventSchema = z.object({
  received: z.number(),
  bytes: z.number(),
  downloading: z.boolean(),
  present: z.boolean().optional(),
  error: z.string().nullable().optional(),
});

// Spec: SRCH-7
export const SearchCoverageSchema = z.object({
  totalItems: z.number(),
  pdfItems: z.number(),
  pdfTextItems: z.number(),
  embeddedItems: z.number(),
});
export type SearchCoverage = z.infer<typeof SearchCoverageSchema>;

export const EmbeddingStateSchema = z.object({
  itemId: z.string(),
  contentHash: z.string(),
});
export type EmbeddingState = z.infer<typeof EmbeddingStateSchema>;

// Spec: SRCH-1, SRCH-2
export const FtsHitSchema = z.object({
  itemId: z.string(),
  loc: z.string(),
  label: z.string(),
  snippet: z.string(),
  score: z.number(),
});
export type FtsHit = z.infer<typeof FtsHitSchema>;

// Spec: SRCH-4, SRCH-5
export const VectorHitSchema = z.object({
  itemId: z.string(),
  loc: z.string(),
  label: z.string(),
  excerpt: z.string(),
  score: z.number(),
});
export type VectorHit = z.infer<typeof VectorHitSchema>;

// Spec: SRCH-3
/** Stored JSON array of extracted PDF page texts, or null if malformed. */
export function parseLibraryPages(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const r = z.array(z.string()).safeParse(parseJson(raw));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

const TokenizerJsonSchema = z.object({
  added_tokens: z.array(z.object({ id: z.number(), content: z.string() })).optional(),
  model: z.object({
    unk_id: z.number().optional(),
    vocab: z.array(z.unknown()),
  }),
});
export type ParsedTokenizerJson = z.infer<typeof TokenizerJsonSchema>;

// Spec: SRCH-4
/** Parses Hugging Face `tokenizer.json` at the JSON boundary. */
export function parseTokenizerJson(raw: string): ParsedTokenizerJson {
  return TokenizerJsonSchema.parse(parseJson(raw));
}

// ---------------------------------------------------------------------------
// Chat block references (CHAT-9, US-35) and legacy chat migration
// ---------------------------------------------------------------------------

const BlockPageRefSchema = z.object({
  type: z.literal("pageLink"),
  props: z.object({
    pageId: z.string(),
    blockId: z.string().default(""),
    title: z.string().optional(),
  }),
});

const BlockLibraryRefSchema = z.object({
  type: z.literal("libraryLink"),
  props: z.object({
    itemId: z.string(),
    title: z.string().optional(),
  }),
});

// Spec: CHAT-9, keel.JSN-3
/** Stored link entry inside a `chat` block's `props.refs` (matches Rust `libraryLink` backlink lookup). */
export const BlockRefSchema = z.discriminatedUnion("type", [BlockPageRefSchema, BlockLibraryRefSchema]);
export type BlockRef = z.infer<typeof BlockRefSchema>;

/** Reads a chat block's stored `props.refs` array; invalid entries are dropped. */
export function parseBlockRefsValue(raw: unknown): BlockRef[] {
  if (!Array.isArray(raw)) return [];
  const out: BlockRef[] = [];
  for (const item of raw) {
    const parsed = BlockRefSchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

/** Reads a chat block's `refs` encoded as JSON in the editor's string prop. */
export function parseBlockRefsJson(raw: string): BlockRef[] {
  if (raw.trim() === "") return [];
  try {
    return parseBlockRefsValue(parseJson(raw));
  } catch {
    return [];
  }
}

const LegacyLookAtScreenSchema = z.object({
  page_id: z.string().optional(),
  page: z.string().optional(),
  library_item: z
    .object({
      id: z.string(),
      title: z.string().optional(),
    })
    .nullable()
    .optional(),
});

const LegacyItemDetailsSchema = z.object({
  id: z.string(),
  title: z.string().optional(),
});

/** Extracts recovered page/library references from a legacy tool result JSON string. */
export function parseLegacyToolResultRefs(raw: string, toolName: string): ChatRef[] {
  const out: ChatRef[] = [];
  let parsed: unknown;
  try {
    parsed = parseJson(raw);
  } catch {
    return out;
  }
  if (toolName === "look_at_screen") {
    const r = LegacyLookAtScreenSchema.safeParse(parsed);
    if (!r.success) return out;
    if (r.data.library_item && r.data.library_item.id) {
      out.push({
        kind: "library",
        itemId: r.data.library_item.id,
        title: r.data.library_item.title?.trim() || "Untitled",
      });
    }
    if (r.data.page_id) {
      const heading = r.data.page?.split("\n")[0]?.replace(/^#+\s*/, "").trim();
      out.push({
        kind: "page",
        pageId: r.data.page_id,
        title: heading || "Untitled",
      });
    }
  } else if (toolName === "read_library_item") {
    const r = LegacyItemDetailsSchema.safeParse(parsed);
    if (r.success && r.data.id) {
      out.push({
        kind: "library",
        itemId: r.data.id,
        title: r.data.title?.trim() || "Untitled",
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Image blocks (src/lib/images.ts, src-tauri/src/images.rs)
// ---------------------------------------------------------------------------

// Spec: IMG-2, IMG-3
export const SavedImageSchema = z.object({
  id: z.string(),
  mediaType: z.string(),
  bytes: z.number(),
  width: z.number().nullable(),
  height: z.number().nullable(),
});
export type SavedImage = z.infer<typeof SavedImageSchema>;

export const ReadImageSchema = z.object({
  id: z.string(),
  mediaType: z.string(),
  data: z.string(),
  width: z.number().nullable(),
  height: z.number().nullable(),
});
export type ReadImage = z.infer<typeof ReadImageSchema>;

const ViewedImageToolResultSchema = z.object({
  block_id: z.string(),
  image_id: z.string().optional(),
});

/** Extracts `{ blockId, imageId }` from a stored `view_image` tool result JSON, if present. */
export function parseViewedImageResult(raw: string): { blockId: string; imageId: string } | null {
  try {
    const parsed = ViewedImageToolResultSchema.safeParse(parseJson(raw));
    if (!parsed.success || !parsed.data.image_id) return null;
    return { blockId: parsed.data.block_id, imageId: parsed.data.image_id };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Table blocks (src/lib/tableModel.ts, src/blocks/table.tsx)
// ---------------------------------------------------------------------------

// Spec: TBL-1
export const TableAlignSchema = z.enum(["left", "center", "right"]);
export const TableDataSchema = z.object({
  rows: z.array(z.array(z.string())),
  headerRow: z.boolean(),
  align: z.array(TableAlignSchema),
});
export type ParsedTableData = z.infer<typeof TableDataSchema>;

/** Parses a table block's encoded JSON prop strictly, returning `null` if blank or invalid. */
export function parseTableDataJson(raw: string): ParsedTableData | null {
  if (!raw.trim()) return null;
  try {
    const parsed = TableDataSchema.safeParse(parseJson(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// Spec: AUD-5
export const LocalTtsStatusSchema = z.object({
  name: z.string(),
  present: z.boolean(),
  bytes: z.number(),
  received: z.number(),
  downloading: z.boolean(),
  supported: z.boolean(),
  accelerator: z.string(),
});
export type LocalTtsStatus = z.infer<typeof LocalTtsStatusSchema>;

export const LocalTtsEventSchema = z.object({
  received: z.number(),
  bytes: z.number(),
  downloading: z.boolean(),
  present: z.boolean().optional(),
  error: z.string().nullable().optional(),
});

// Spec: AUD-5
export const LocalSpeechTestResultSchema = z.object({
  wavBase64: z.string(),
  seconds: z.number(),
  elapsedMs: z.number(),
  voice: z.string(),
  model: z.string(),
});
export type LocalSpeechTestResult = z.infer<typeof LocalSpeechTestResultSchema>;

// Spec: AUD-21
export const StudioScriptModeSchema = z.enum(["llm", "direct"]);
export type StudioScriptMode = z.infer<typeof StudioScriptModeSchema>;

export const StudioJobStateSchema = z.enum(["queued", "running", "done", "failed"]);
export type StudioJobState = z.infer<typeof StudioJobStateSchema>;

export const StudioJobViewSchema = z.object({
  recordingId: z.string(),
  itemId: z.string(),
  title: z.string(),
  chapters: z.array(z.number().int().nonnegative()),
  mode: StudioScriptModeSchema,
  state: StudioJobStateSchema,
  error: z.string().nullable(),
  addedAt: z.string(),
  doneChapters: z.number().int().nonnegative(),
  totalChapters: z.number().int().nonnegative(),
  doneSeconds: z.number(),
  totalSeconds: z.number(),
  progress: z.number(),
  unwrittenChunks: z.number().int().nonnegative(),
  activeChapter: z.string().nullable(),
  rateRt: z.number().nullable(),
  etaSeconds: z.number().nullable(),
});
export type StudioJobView = z.infer<typeof StudioJobViewSchema>;

export const StudioSnapshotSchema = z.object({
  paused: z.boolean(),
  engine: z.string(),
  jobs: z.array(StudioJobViewSchema),
});
export type StudioSnapshot = z.infer<typeof StudioSnapshotSchema>;

// ---------------------------------------------------------------------------
// The start page (HOME-*)
// ---------------------------------------------------------------------------

/** The pinned pages, in order (`pins`). */
export const PinRowsSchema = z.array(z.object({ id: z.string(), page_id: z.string(), position: z.string() }));

/** When pages last changed. */
export const PageChangedRowsSchema = z.array(z.object({ page_id: z.string(), changed_at: z.string() }));

/** Contributions per local day. */
export const ContributionRowsSchema = z.array(z.object({ day: z.string(), count: z.number() }));

// Spec: HOME-9
/** Live blocks returned by `blocks_matching` when scanning for revisit marks. */
export const MatchingBlockRowsSchema = z.array(z.object({ id: z.string(), content: z.string() }));

// Spec: LIB-47
/** An item's passages marked to revisit (`library_marks`). */
export const LibraryMarkRowsSchema = z.array(
  z.object({ id: z.string(), item_id: z.string(), exact: z.string(), prefix: z.string(), suffix: z.string(), note: z.string().nullable(), updated_at: z.string() }),
);

// Spec: HOME-9
/** Every passage marked to revisit, with its item's title, the latest changed first. */
export const ListedMarkRowsSchema = z.array(
  z.object({ id: z.string(), item_id: z.string(), item_title: z.string(), exact: z.string(), prefix: z.string(), suffix: z.string(), note: z.string().nullable() }),
);

// Spec: DRAW-2
/** A drawing's strokes (`drawing_strokes`), not erased, in the order drawn. */
export const StrokeRowsSchema = z.array(z.object({ id: z.string(), block_id: z.string(), points: z.string(), width: z.number() }));

// Spec: DRAW-2
/** A stroke's points as kept: a flat list of numbers (x, y, pressure, …); a list that isn't one reads as no points. */
export function parseStrokePoints(text: string): number[] {
  try {
    const parsed = z.array(z.number()).safeParse(parseJson(text));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

// Spec: DRAW-9
/** Whether a Boox's pen layer is there (`plugin:onyx-pen|available`); an answer that can't be read says no. */
export function parsePenLayerAvailable(raw: unknown): { available: boolean; reason: string } {
  const r = z.object({ available: z.boolean(), reason: z.string().default("") }).safeParse(raw);
  return r.success ? r.data : { available: false, reason: "an answer that couldn't be read" };
}

/** The pen layer as it started: where the web view sits on the screen, in its pixels. */
export function parsePenLayerBegun(raw: unknown): { offsetX: number; offsetY: number; maxPressure: number } {
  const r = z.object({ offsetX: z.number().default(0), offsetY: z.number().default(0), maxPressure: z.number().default(0) }).safeParse(raw);
  return r.success ? r.data : { offsetX: 0, offsetY: 0, maxPressure: 0 };
}

/** A stroke or an erasing from the pen layer: its points, `[x, y, pressure, …]`; none when it can't be read. */
export function parsePenLayerPoints(raw: unknown): number[] {
  const r = z.object({ points: z.array(z.number()) }).safeParse(raw);
  return r.success ? r.data.points : [];
}

/** Whether the panel is drawing the pen's line, and what failed if something did. */
export function parsePenLayerState(raw: unknown): { on: boolean; error?: string | undefined } | null {
  const r = z.object({ on: z.boolean(), error: z.string().optional() }).safeParse(raw);
  return r.success ? r.data : null;
}

// ---------------------------------------------------------------------------
// Open tabs and split panes per device (APP-21, APP-23)
// ---------------------------------------------------------------------------

export const SavedTabSchema = z.object({
  id: z.string(),
  address: z.string(),
});

export const SavedTabGroupSchema = z.object({
  tabs: z.array(SavedTabSchema),
  activeId: z.string(),
});

export const SavedTabsSchema = z.object({
  tabs: z.array(SavedTabSchema).optional(),
  activeId: z.string().optional(),
  left: SavedTabGroupSchema.optional(),
  right: SavedTabGroupSchema.nullable().optional(),
  focusedPane: z.enum(["left", "right"]).optional(),
  splitRatio: z.number().optional(),
});
export type SavedTabs = z.infer<typeof SavedTabsSchema>;

// Spec: APP-21, APP-23, keel.JSN-1, keel.JSN-3
/** Parses saved per-device tabs (single-pane or split-pane) from `device_settings`; invalid JSON returns `null`. */
export function parseSavedTabsJson(text: string | null): SavedTabs | null {
  if (!text) return null;
  try {
    const r = SavedTabsSchema.safeParse(parseJson(text));
    if (!r.success) return null;
    if (r.data.left === undefined && r.data.tabs === undefined) return null;
    return r.data;
  } catch {
    return null;
  }
}
