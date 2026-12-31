import assert from "node:assert/strict";
import test from "node:test";
import { parseCharge } from "./booking-charges-rules.ts";

test("a charge needs a short description and a positive whole-rupee amount", () => {
  assert.deepEqual(parseCharge({ label: "  Late   check-out ", amountRupees: 300 }), { ok: true, value: { label: "Late check-out", amountPaise: 30_000 } });
  for (const bad of [{}, { label: "x", amountRupees: 0 }, { label: "x", amountRupees: -5 }, { label: "x", amountRupees: 1.5 }, { label: "x", amountRupees: "300" }, { label: " ", amountRupees: 1 }, { label: "a".repeat(61), amountRupees: 1 }]) {
    assert.equal(parseCharge(bad).ok, false, JSON.stringify(bad));
  }
});
