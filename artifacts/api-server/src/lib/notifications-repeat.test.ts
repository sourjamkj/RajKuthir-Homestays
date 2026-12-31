import assert from "node:assert/strict";
import { test } from "node:test";

import { idReminderSlot, nextRepeat } from "./notifications-repeat.ts";
import { stillSendable } from "./review-rules.ts";

const at = (iso: string) => new Date(iso);

test("ID reminder repeats 3 a day in the 48 hours before check-in (owner's rule, 21 Dec 2026)", () => {
  // Check-in 23 Dec at 12 noon: the window opens 21 Dec 12 noon IST, and the last slot is 22 Dec 8 pm.
  const next = (iso: string) => nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", at(iso))?.toISOString() ?? null;
  assert.equal(next("2026-12-15T10:00:00+05:30"), at("2026-12-21T15:00:00+05:30").toISOString(), "first request at payment; repeats wait for the window");
  assert.equal(next("2026-12-21T15:00:00+05:30"), at("2026-12-21T20:00:00+05:30").toISOString());
  assert.equal(next("2026-12-21T20:00:00+05:30"), at("2026-12-22T10:00:00+05:30").toISOString());
  assert.equal(next("2026-12-22T10:00:00+05:30"), at("2026-12-22T15:00:00+05:30").toISOString());
  assert.equal(next("2026-12-22T15:00:00+05:30"), at("2026-12-22T20:00:00+05:30").toISOString());
  assert.equal(next("2026-12-22T20:00:00+05:30"), at("2026-12-23T10:00:00+05:30").toISOString(), "a last one at 10 am on check-in day");
  assert.equal(next("2026-12-23T10:00:00+05:30"), null, "none after that");
});

test("a full stay gets at most 6 ID reminder repeats, and a late booking fewer", () => {
  const count = (from: string) => {
    let n = 0;
    for (let t: Date | null = at(from); (t = nextRepeat("verification_reminder", "2026-12-23", "2026-12-25", t)); ) n += 1;
    return n;
  };
  assert.equal(count("2026-12-10T10:00:00+05:30"), 6);
  assert.equal(count("2026-12-22T12:00:00+05:30"), 3, "an MMT phone revealed 24 hours before: request at once, then 3 pm, 8 pm and 10 am");
});

test("idReminderSlot counts a slot that is due now, and never one before the 48-hour window", () => {
  assert.equal(idReminderSlot("2026-12-23", at("2026-12-21T15:00:00+05:30"))?.toISOString(), at("2026-12-21T15:00:00+05:30").toISOString());
  assert.equal(idReminderSlot("2026-12-23", at("2026-12-21T09:00:00+05:30"))?.toISOString(), at("2026-12-21T15:00:00+05:30").toISOString(), "21 Dec 10 am is before the noon window opens");
  assert.equal(idReminderSlot("2026-12-23", at("2026-12-23T10:30:00+05:30")), null);
});

test("review: two reminders, each 6 pm two days after the previous send, then none", () => {
  // First ask 26 Dec 3 pm IST (after a refund notice): reminders 28 Dec and 30 Dec, 6 pm IST.
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-26T09:30:00Z"), 1)?.toISOString(), "2026-12-28T12:30:00.000Z");
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-28T12:30:00Z"), 2)?.toISOString(), "2026-12-30T12:30:00.000Z");
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2026-12-30T12:30:00Z"), 3), null, "the second reminder is the last");
  assert.equal(nextRepeat("review_request", "2026-12-23", "2026-12-25", at("2027-01-04T05:30:00Z"), 1), null, "no reminder beyond 10 days after check-out");
});

test("review: each reminder lands inside the 3-day window the outbox re-checks", () => {
  for (const [sentAt, sends] of [["2026-12-25T08:30:00Z", 1], ["2026-12-27T12:30:00Z", 2]] as const) {
    const next = nextRepeat("review_request", "2026-12-23", "2026-12-25", at(sentAt), sends)!;
    assert.equal(stillSendable({ bookingStatus: "confirmed", checkOut: "2026-12-25", issueOpen: false, anchor: at(sentAt), now: next }).ok, true, sentAt);
  }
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
