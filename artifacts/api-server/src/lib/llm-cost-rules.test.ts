import { test } from "node:test";
import assert from "node:assert/strict";

import { geminiUsage, llmCostUsd, llmCounts, llmDebugOn, llmLogFields, usdInr } from "./llm-cost-rules.ts";

test("counts read the Anthropic usage fields and default to 0", () => {
  assert.deepEqual(llmCounts({ input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 40 }),
    { in: 10, cacheRead: 20, cacheWrite: 30, out: 40 });
  assert.deepEqual(llmCounts(null), { in: 0, cacheRead: 0, cacheWrite: 0, out: 0 });
});

test("cost per model, dated ids included; unknown models have no cost", () => {
  const c = { in: 1_000_000, cacheRead: 0, cacheWrite: 0, out: 1_000_000 };
  assert.equal(llmCostUsd("claude-opus-5-5", c), 24);
  assert.equal(llmCostUsd("claude-haiku-4-5-20251001", c), 6);
  assert.equal(llmCostUsd("some-other-model", c), null);
});

test("INR rate and the debug switch", () => {
  assert.equal(usdInr({ RK_USD_INR: "90" }), 90);
  assert.equal(usdInr({ RK_USD_INR: "nope" }), 88);
  assert.equal(llmDebugOn({}), true);
  assert.equal(llmDebugOn({ LLM_DEBUG_LOGS: " Off " }), false);
});

test("log fields: counts and cost always, detail only in debug mode", () => {
  const base = { feature: "Reading emailed IDs", requestedModel: "claude-opus-5-5", usedModel: "claude-opus-5-5",
    usage: { input_tokens: 5000, output_tokens: 1000 }, ms: 4321, stopReason: "end_turn" };
  const quiet = llmLogFields({ ...base, env: { LLM_DEBUG_LOGS: "off" } });
  assert.deepEqual(quiet, { area: "llm", feature: "Reading emailed IDs", model: "claude-opus-5-5", in: 5000, cacheRead: 0,
    cacheWrite: 0, out: 1000, sec: 4.3, usd: 0.04, inr: 3.52 });
  const loud = llmLogFields({ ...base, usedModel: "claude-opus-5", env: {} });
  assert.equal(loud["model"], "claude-opus-5");
  assert.equal(loud["requestedModel"], "claude-opus-5-5");
  assert.equal(loud["stopReason"], "end_turn");
});

test("Gemini usage reads like Claude's and is priced", () => {
  const u = geminiUsage({ promptTokenCount: 1000, cachedContentTokenCount: 200, candidatesTokenCount: 50, thoughtsTokenCount: 30 });
  assert.deepEqual(llmCounts(u), { in: 800, cacheRead: 200, cacheWrite: 0, out: 80 });
  assert.ok(Math.abs((llmCostUsd("gemini-3.6-flash", llmCounts(u)) ?? 0) - (800 * 1.5 + 80 * 7.5 + 200 * 0.15) / 1e6) < 1e-12);
});
