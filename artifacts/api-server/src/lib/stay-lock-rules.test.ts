import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { cookieMaxAge, isStayTap, newSecret, secretFrom } from "./stay-lock-rules.ts";

test("the page's ready WhatsApp message is recognised; anything else goes to Hermes", () => {
  const page = readFileSync(new URL("../../../raj-kuthir/src/components/StayLock.tsx", import.meta.url), "utf8");
  const ready = /encodeURIComponent\('([^']+)'\)/.exec(page)?.[1];
  assert.equal(isStayTap(ready ?? null), true, "the page and the webhook use the same words");
  assert.equal(isStayTap(" open my stay page. "), true);
  for (const other of [null, "", "CHECK-IN", "Open my stay page, and is breakfast included?"]) assert.equal(isStayTap(other), false);
});

test("only our own secrets are accepted, and the phone's dies at check-out", () => {
  const secret = newSecret();
  assert.equal(secretFrom(secret), secret);
  for (const bad of [undefined, "x", ["a"]]) assert.equal(secretFrom(bad), null);
  assert.equal(cookieMaxAge("2026-12-29", new Date("2026-12-29T04:30:00Z")), 60 * 60_000);
  assert.equal(cookieMaxAge("2026-12-29", new Date("2026-12-30T04:30:00Z")), 0);
});
