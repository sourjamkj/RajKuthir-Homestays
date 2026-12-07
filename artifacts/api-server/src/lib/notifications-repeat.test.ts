import assert from "node:assert/strict";
import { test } from "node:test";

import { nextRepeat } from "./notifications-repeat.ts";

const at = (iso: string) => new Date(iso);

test("verification reminder repeats every 18 hours until check-in", () => {
  // Check-in is 23 Dec: first send 15 Dec 10:00 IST, then every 18 hours, none at or after check-in.
  assert.equal(nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", at("2026-12-15T04:30:00Z"))?.toISOString(), "2026-12-15T22:30:00.000Z");
  assert.equal(nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", at("2026-12-22T06:30:00Z")), null, "do not schedule beyond check-in");
});

test("review: one reminder at 6 pm the next day, only after the check-out-day ask", () => {
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-25T08:30:00Z"))?.toISOString(), "2026-12-26T12:30:00.000Z");
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-26T12:30:00Z")), null, "the reminder itself does not repeat");
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-26T05:30:00Z")), null, "a late first ask (next day 11 am) gets no reminder");
});
