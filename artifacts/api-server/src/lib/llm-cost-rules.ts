/**
 * Token counts and cost for the website's own model calls (ID reader, image reader, review drafts).
 * Hermes logs its own calls the same way (services/hermes/rk_cache.py, same prices).
 */

// USD per 1M tokens: input, output, cache read, cache write (5-minute). Update with price changes.
// shortcut: Haiku 5.5's >100K-token rate is not priced; cost is null for unknown models.
const PRICES: Record<string, [number, number, number, number]> = {
  "claude-opus-5-5": [4, 20, 0.2, 5],
  "claude-opus-5": [5, 25, 0.5, 6.25], // after opus-5-5: the first matching key wins
  "claude-sonnet-5-5": [2, 10, 0.1, 2.5],
  "claude-haiku-5-5": [0.1, 0.5, 0.01, 0.125],
  "claude-haiku-4-5": [1, 5, 0.1, 1.25],
  // Gemini paid tier (Google AI Studio). 3.6 Flash at its 1 Jan 2027 price ($0.75 / $3.75 until then). No cache writes.
  "gemini-3.6-flash": [1.5, 7.5, 0.15, 0],
  "gemini-3.5-flash-lite": [0.3, 2.5, 0.03, 0],
};

export type LlmCounts = { in: number; cacheRead: number; cacheWrite: number; out: number };

/** Counts from an Anthropic Messages API `usage` object; missing fields are 0. */
export function llmCounts(usage: unknown): LlmCounts {
  const u = usage && typeof usage === "object" ? (usage as Record<string, unknown>) : {};
  const n = (k: string) => (typeof u[k] === "number" && Number.isFinite(u[k]) ? (u[k] as number) : 0);
  return { in: n("input_tokens"), cacheRead: n("cache_read_input_tokens"), cacheWrite: n("cache_creation_input_tokens"), out: n("output_tokens") };
}

/** A Gemini `usageMetadata` object as Anthropic-style usage (thinking tokens are billed as output). */
export function geminiUsage(meta: unknown): Record<string, number> {
  const m = meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
  const n = (k: string) => (typeof m[k] === "number" && Number.isFinite(m[k]) ? (m[k] as number) : 0);
  const cached = n("cachedContentTokenCount");
  return {
    input_tokens: Math.max(0, n("promptTokenCount") - cached),
    cache_read_input_tokens: cached,
    output_tokens: n("candidatesTokenCount") + n("thoughtsTokenCount"),
  };
}

/** USD for one call, or null when the model has no known price. Dated ids ("claude-haiku-4-5-20251001") match. */
export function llmCostUsd(model: string, c: LlmCounts): number | null {
  const key = Object.keys(PRICES).find((k) => model === k || model.startsWith(`${k}-`));
  if (!key) return null;
  const [i, o, r, w] = PRICES[key]!;
  return (c.in * i + c.out * o + c.cacheRead * r + c.cacheWrite * w) / 1e6;
}

export function usdInr(env: Record<string, string | undefined>): number {
  const rate = Number(env["RK_USD_INR"]);
  return Number.isFinite(rate) && rate > 0 ? rate : 88;
}

/** Extra LLM log detail is on unless LLM_DEBUG_LOGS is off/false/0/no (same rule as WHATSAPP_DEBUG_LOGS). */
export function llmDebugOn(env: Record<string, string | undefined>): boolean {
  const value = (env["LLM_DEBUG_LOGS"] ?? "").trim().toLowerCase();
  return !["off", "false", "0", "no"].includes(value);
}

/** The log fields for one call: counts, seconds and cost only, never prompt or answer text. */
export function llmLogFields(input: {
  feature: string;
  requestedModel: string;
  usedModel?: unknown;
  usage: unknown;
  ms: number;
  stopReason?: unknown;
  env: Record<string, string | undefined>;
}): Record<string, unknown> {
  const model = typeof input.usedModel === "string" && input.usedModel ? input.usedModel : input.requestedModel;
  const c = llmCounts(input.usage);
  const usd = llmCostUsd(model, c);
  const rate = usdInr(input.env);
  const fields: Record<string, unknown> = {
    area: "llm",
    feature: input.feature,
    model,
    ...c,
    sec: Math.round(input.ms / 100) / 10,
    usd: usd === null ? null : Math.round(usd * 1e5) / 1e5,
    inr: usd === null ? null : Math.round(usd * rate * 1e3) / 1e3,
  };
  if (llmDebugOn(input.env)) {
    fields["requestedModel"] = input.requestedModel;
    fields["stopReason"] = typeof input.stopReason === "string" ? input.stopReason : null;
  }
  return fields;
}
