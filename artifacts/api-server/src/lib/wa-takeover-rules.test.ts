import assert from "node:assert/strict";
import { test } from "node:test";
import { HOLD_HOURS, RETURN_HOURS, lastOwnerMessageSql } from "./wa-takeover-rules.ts";

test("a held chat releases its messages long before it hands back to Hermes", () => {
  assert.ok(HOLD_HOURS > 0 && HOLD_HOURS < RETURN_HOURS);
});

test("only the owner's own messages count, never Hermes or scheduled sends", () => {
  const q = lastOwnerMessageSql("c.phone");
  assert.match(q, /o\.phone = c\.phone/);
  assert.match(q, /'owner_inbox', 'admin_template'/);
  assert.doesNotMatch(q, /hermes|notifications/);
});
