import assert from "node:assert/strict";
import { test } from "node:test";

import { nextRepeat } from "./notifications-repeat.ts";

const at = (iso: string) => new Date(iso);

test("verification reminder repeats every 18 hours until check-in", () => {
  // Check-in is 23 Dec: first send 15 Dec 10:00 IST, then every 18 hours, none at or after check-in.
  assert.equal(nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", at("2026-12-15T04:30:00Z"))?.toISOString(), "2026-12-15T22:30:00.000Z");
  assert.equal(nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", at("2026-12-22T06:30:00Z")), null, "do not schedule beyond check-in");
});

test("review: one reminder, 6 pm two days after the first ask, never a second", () => {
  // First ask 26 Dec 3 pm IST (after a refund notice): reminder 28 Dec 6 pm IST.
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-26T09:30:00Z"))?.toISOString(), "2026-12-28T12:30:00.000Z");
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-28T12:30:00Z"), true), null, "the reminder itself does not repeat");
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2027-01-04T05:30:00Z")), null, "no reminder beyond 10 days after check-out");
});

test("a booking made on its own check-in day keeps its ID request (Sourav Das, 14 Dec 2026)", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const source = readFileSync(fileURLToPath(new URL("./notifications.ts", import.meta.url)), "utf8");
  const expiry = source.slice(source.indexOf("Not needed: ID uploaded"), source.indexOf("Not needed: ID uploaded") + 600);
  assert.match(expiry, /b\.check_in < \(\$1::timestamptz AT TIME ZONE 'Asia\/Kolkata'\)::date/, "ID reminders must not be cancelled on check-in day itself");
});

test("checkin_deposit repeats every 3 hours on check-in day, never into the next day", () => {
  const next = nextRepeat("checkin_deposit", "2026-12-20", "2026-12-21", at("2026-12-20T09:00:00+05:30"));
  assert.equal(next?.toISOString(), at("2026-12-20T12:00:00+05:30").toISOString());
  assert.equal(nextRepeat("checkin_deposit", "2026-12-20", "2026-12-21", at("2026-12-20T18:00:00+05:30"))?.toISOString(), at("2026-12-20T21:00:00+05:30").toISOString());
  assert.equal(nextRepeat("checkin_deposit", "2026-12-20", "2026-12-21", at("2026-12-20T18:30:00+05:30")), null);
});
