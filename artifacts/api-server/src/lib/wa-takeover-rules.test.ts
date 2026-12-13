import assert from "node:assert/strict";
import { test } from "node:test";
import { HOLD_HOURS, RETURN_HOURS, heldButtons, heldCard, lastOwnerMessageSql } from "./wa-takeover-rules.ts";

test("a held chat releases its messages long before it hands back to Hermes", () => {
  assert.ok(HOLD_HOURS > 0 && HOLD_HOURS < RETURN_HOURS);
});

test("only the owner's own messages count, never Hermes or scheduled sends", () => {
  const q = lastOwnerMessageSql("c.phone");
  assert.match(q, /o\.phone = c\.phone/);
  assert.match(q, /'owner_inbox', 'admin_template'/);
  assert.doesNotMatch(q, /hermes|notifications/);
});

test("the held card says when the message goes, in IST", () => {
  const c = heldCard({ kind: "checkin_reminder", phone: "919876543210", releaseAt: new Date("2026-12-14T05:30:00Z") });
  assert.match(c.body, /^checkin reminder to \+919876543210 is waiting/);
  assert.match(c.body, /11:00 am IST/i);
});

test("held card buttons fit Telegram's 64-byte callback limit", () => {
  const id = "123e4567-e89b-12d3-a456-426614174000";
  const data = heldButtons(id).flat().map(([, d]) => d);
  assert.deepEqual(data, [`wm:s:${id}`, `wm:h:${id}`, `wm:b:${id}`]);
  for (const d of data) assert.ok(Buffer.byteLength(d) <= 64);
});
