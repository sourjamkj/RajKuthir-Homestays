import assert from "node:assert/strict";
import { test } from "node:test";

import { nextRepeat } from "./notifications-repeat.ts";

const at = (iso: string) => new Date(iso);

test("verification reminder: first follow-up waits for 48-hour boundary, then repeats every 18 hours", () => {
  // Check-in is 23 Dec. Final cycle starts at 00:00 IST on 21 Dec.
  assert.equal(nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", at("2026-12-20T08:00:00Z"))?.toISOString(), "2026-12-20T18:30:00.000Z");
  assert.equal(nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", at("2026-12-20T18:30:00Z"))?.toISOString(), "2026-12-21T12:30:00.000Z");
  assert.equal(nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", at("2026-12-21T12:30:00Z"))?.toISOString(), "2026-12-22T06:30:00.000Z");
  assert.equal(nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", at("2026-12-22T06:30:00Z")), null, "do not schedule beyond check-in");
});

test("last-minute verification bookings repeat every 18 hours from immediate first send", () => {
  assert.equal(nextRepeat("verification_reminder", "2026-12-02", "2026-12-04", at("2026-12-01T10:00:00Z"))?.toISOString(), "2026-12-02T04:00:00.000Z");
});

test("review: one reminder at 6 pm the next day, only after the check-out-day ask", () => {
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-25T08:30:00Z"))?.toISOString(), "2026-12-26T12:30:00.000Z");
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-26T12:30:00Z")), null, "the reminder itself does not repeat");
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-26T05:30:00Z")), null, "a late first ask (next day 11 am) gets no reminder");
});
