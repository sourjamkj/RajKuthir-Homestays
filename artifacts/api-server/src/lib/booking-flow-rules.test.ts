import test from "node:test";
import assert from "node:assert/strict";
import { bookingFlowV2On, guestTier, tierLine } from "./booking-flow-rules.ts";

test("booking flow v2 · off unless BOOKING_FLOW_V2=on", () => {
  assert.equal(bookingFlowV2On({}), false);
  assert.equal(bookingFlowV2On({ BOOKING_FLOW_V2: "off" }), false);
  assert.equal(bookingFlowV2On({ BOOKING_FLOW_V2: " ON " }), true);
});

test("booking flow v2 · only a paid, confirmed stay between check-in day and 11 am check-out is in-house", () => {
  const ist = (s: string) => new Date(`${s}+05:30`);
  const stay = { status: "confirmed", checkIn: "2026-12-20", checkOut: "2026-12-22", depositPaid: true };
  assert.equal(guestTier(stay, ist("2026-12-20T09:00:00")), "in_house", "an early arrival with the deposit paid");
  assert.equal(guestTier(stay, ist("2026-12-22T10:59:00")), "in_house");
  assert.equal(guestTier(stay, ist("2026-12-22T11:00:00")), "not_guest", "the link dies at check-out");
  assert.equal(guestTier(stay, ist("2026-12-19T20:00:00")), "booked", "the night before");
  assert.equal(guestTier({ ...stay, depositPaid: false }, ist("2026-12-21T10:00:00")), "booked", "deposit unpaid");
  assert.equal(guestTier({ ...stay, status: "cancelled" }, ist("2026-12-21T10:00:00")), "not_guest");
  assert.equal(guestTier(null, ist("2026-12-21T10:00:00")), "not_guest");
  assert.match(tierLine("not_guest", null), /Never share/);
  assert.match(tierLine("in_house", "2026-12-22"), /2026-12-22 11 am/);
});
