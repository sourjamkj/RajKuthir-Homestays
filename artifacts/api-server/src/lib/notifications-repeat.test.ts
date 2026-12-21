import assert from "node:assert/strict";
import { test } from "node:test";

import { idReminderSlot, nextRepeat } from "./notifications-repeat.ts";

const at = (iso: string) => new Date(iso);

test("ID reminder repeats 3 a day in the 48 hours before check-in (owner's rule, 21 Dec 2026)", () => {
  // Check-in 23 Dec at 12 noon: the window opens 21 Dec 12 noon IST, and the last slot is 22 Dec 8 pm.
  const next = (iso: string) => nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", at(iso))?.toISOString() ?? null;
  assert.equal(next("2026-12-15T10:00:00+05:30"), at("2026-12-21T15:00:00+05:30").toISOString(), "first request at payment; repeats wait for the window");
  assert.equal(next("2026-12-21T15:00:00+05:30"), at("2026-12-21T20:00:00+05:30").toISOString());
  assert.equal(next("2026-12-21T20:00:00+05:30"), at("2026-12-22T10:00:00+05:30").toISOString());
  assert.equal(next("2026-12-22T10:00:00+05:30"), at("2026-12-22T15:00:00+05:30").toISOString());
  assert.equal(next("2026-12-22T15:00:00+05:30"), at("2026-12-22T20:00:00+05:30").toISOString());
  assert.equal(next("2026-12-22T20:00:00+05:30"), null, "none after the evening before check-in");
});

test("a full stay gets at most 5 ID reminder repeats, and a late booking fewer", () => {
  const count = (from: string) => {
    let n = 0;
    for (let t: Date | null = at(from); (t = nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", t)); ) n += 1;
    return n;
  };
  assert.equal(count("2026-12-10T10:00:00+05:30"), 5);
  assert.equal(count("2026-12-22T12:00:00+05:30"), 2, "an MMT phone revealed 24 hours before: request at once, then 3 pm and 8 pm");
});

test("idReminderSlot counts a slot that is due now, and never one before the 48-hour window", () => {
  assert.equal(idReminderSlot("2026-12-23", at("2026-12-21T15:00:00+05:30"))?.toISOString(), at("2026-12-21T15:00:00+05:30").toISOString());
  assert.equal(idReminderSlot("2026-12-23", at("2026-12-21T09:00:00+05:30"))?.toISOString(), at("2026-12-21T15:00:00+05:30").toISOString(), "21 Dec 10 am is before the noon window opens");
  assert.equal(idReminderSlot("2026-12-23", at("2026-12-22T20:30:00+05:30")), null);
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
