import test from "node:test";
import assert from "node:assert/strict";
import { expiresSoon, formatMetaTokenError, igGraphHost, isUnifiedLoginToken, parseRefresh, refreshDue, shouldAlertTokenFailure, unifiedVerifyUrl } from "./ig-token-rules.ts";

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

test("detects Unified Login EAA tokens and routes to graph.facebook.com", () => {
  assert.equal(isUnifiedLoginToken("EAA_test_token"), true);
  assert.equal(isUnifiedLoginToken("  EAA_padded "), true);
  assert.equal(isUnifiedLoginToken("IGAA_test_token"), false);
  assert.equal(igGraphHost("EAA_test_token"), "https://graph.facebook.com");
  assert.equal(igGraphHost("IGAA_test_token"), "https://graph.instagram.com");
  assert.equal(unifiedVerifyUrl(" 17841412431316306 "), "https://graph.facebook.com/v25.0/17841412431316306?fields=id");
  assert.equal(unifiedVerifyUrl(undefined), "https://graph.facebook.com/v25.0/me?fields=id");
});

test("redacts token from Meta error detail and alerts only on 3+ failures or near expiry", () => {
  const msg = formatMetaTokenError(401, { error: { code: 190, message: "Bad token EAA_secret_123" } }, "EAA_secret_123");
  assert.equal(msg.includes("EAA_secret_123"), false);
  assert.match(msg, /\[redacted\]/);
  assert.equal(shouldAlertTokenFailure(2, null, now), false);
  assert.equal(shouldAlertTokenFailure(3, null, now), true);
  assert.equal(shouldAlertTokenFailure(1, new Date(now.getTime() + 5 * 86_400_000), now), true);
});
