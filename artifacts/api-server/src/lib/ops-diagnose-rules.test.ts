import { test } from "node:test";
import assert from "node:assert/strict";

import { holdReason, type OutboxRow } from "./ops-diagnose-rules.ts";

const now = new Date("2026-12-13T12:00:00Z");
const row = (over: Partial<OutboxRow> = {}): OutboxRow => ({
  id: "00000000-0000-0000-0000-000000000001",
  kind: "verification_reminder",
  status: "pending",
  attempts: 0,
  sendAfter: new Date("2026-12-13T11:44:00Z"),
  lastAttemptAt: null,
  claimedUntil: null,
  paused: false,
  ownerEdited: false,
  deliveryStatus: null,
  error: null,
  hasPhone: true,
  bookingPaused: false,
  circuitOpen: false,
  takeoverHeld: false,
  onboarding: "pending",
  ...over,
});

test("13 Dec case: a due ID reminder with no phone says so", () => {
  assert.match(holdReason(row({ hasPhone: false }), now), /No phone number/);
});

test("holds follow claimDueMessages order", () => {
  assert.match(holdReason(row({ paused: true, hasPhone: false }), now), /Paused by the owner/);
  assert.match(holdReason(row({ circuitOpen: true }), now), /on hold/);
  assert.match(holdReason(row({ kind: "checkin_reminder" }), now), /ID check \(now pending\)/);
  assert.match(holdReason(row({ kind: "booking_confirmed" }), now), /confirmation PDF/);
  assert.match(holdReason(row({ kind: "booking_confirmed" }), now, false), /Sendable and due/);
  assert.match(holdReason(row({ sendAfter: new Date("2026-12-14T00:00:00Z") }), now), /Not due yet/);
  assert.match(holdReason(row({ claimedUntil: new Date("2026-12-13T12:05:00Z"), lastAttemptAt: now }), now), /Being sent/);
  assert.match(holdReason(row(), now), /Sendable and due/);
});

test("failed rows show the provider error, sanitised", () => {
  const r = holdReason(row({ status: "failed", attempts: 6, error: "Meta 131047 for 919812345678 token=abcdefgh123" }), now);
  assert.match(r, /Failed after 6/);
  assert.doesNotMatch(r, /919812345678|abcdefgh123/);
});

test("a message held for the owner's own chat says so", () => {
  assert.match(holdReason(row({ takeoverHeld: true }), now), /owner is writing to this guest/);
});
