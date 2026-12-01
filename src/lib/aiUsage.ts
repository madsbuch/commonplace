/**
 * The usage ledger: one `ai_usage` row per model response that reported its
 * cost, under the feature that asked for it. Written by lib/openrouter.ts,
 * read by the Costs screen. The rows sync like the rest of the book, so
 * every device sees what every device spent.
 */
import { nowIso, store } from "./db";
import { newId } from "./ids";
import type { AiFeature, UsageRow } from "./aiCost";
import { parseUsageRows } from "./schemas";

export interface UsageEntry {
  feature: AiFeature;
  model: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
}

// Spec: AI-3
/** Records one response's reported cost. */
export async function recordAiUsage(entry: UsageEntry): Promise<void> {
  await store({
    op: "add_usage",
    usage: {
      id: newId("ai_usage"),
      feature: entry.feature,
      model: entry.model,
      promptTokens: entry.promptTokens,
      completionTokens: entry.completionTokens,
      cost: entry.costUsd,
      createdAt: nowIso(),
    },
  });
}

// Spec: AI-4
/** The whole ledger, summed per local day, feature and model, oldest first. */
export async function loadUsageRows(): Promise<UsageRow[]> {
  return parseUsageRows(await store({ op: "usage_by_day" }));
}
