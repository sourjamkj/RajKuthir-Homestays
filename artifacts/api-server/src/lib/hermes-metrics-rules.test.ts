import test from "node:test";
import assert from "node:assert/strict";
import { hermesRates, pct } from "./hermes-metrics-rules.ts";

test("rates are one-decimal percentages and null without a denominator", () => {
  assert.equal(pct(1, 3), 33.3);
  assert.equal(pct(0, 0), null);
  const r = hermesRates({ guests: 40, handoffs: 10, quotes: 8, advancePaid: 4, converted: 2, quoteMatches: 1 });
  assert.deepEqual(r, { handoffRatePct: 25, quoteToAdvancePct: 50, quoteToBookingPct: 25, quoteAccuracyPct: 50 });
  assert.equal(hermesRates({ guests: 0, handoffs: 0, quotes: 0, advancePaid: 0, converted: 0, quoteMatches: 0 }).quoteAccuracyPct, null);
});
