import test from "node:test";
import assert from "node:assert/strict";
import { expiresSoon, parseRefresh, refreshDue } from "./ig-token-rules.ts";

const now = new Date("2026-12-09T00:00:00Z");
const days = (n: number) => new Date(now.getTime() - n * 86_400_000);

test("refresh weekly, warn within 10 days of expiry", () => {
  assert.equal(refreshDue(null, now), true);
  assert.equal(refreshDue(days(3), now), false);
  assert.equal(refreshDue(days(8), now), true);
  assert.equal(expiresSoon(new Date(now.getTime() + 5 * 86_400_000), now), true);
  assert.equal(expiresSoon(new Date(now.getTime() + 50 * 86_400_000), now), false);
});

test("only a complete refresh answer is accepted", () => {
  assert.deepEqual(parseRefresh({ access_token: "t", expires_in: 3600 }, now), { token: "t", expiresAt: new Date(now.getTime() + 3_600_000) });
  assert.equal(parseRefresh({ access_token: "", expires_in: 3600 }, now), null);
  assert.equal(parseRefresh({ access_token: "t" }, now), null);
  assert.equal(parseRefresh(null, now), null);
});
