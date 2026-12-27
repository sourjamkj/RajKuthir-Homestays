import assert from "node:assert/strict";
import test from "node:test";

import { changeSummary, guestAppliedText, guestLinkText, onlyAddsGuests, HEATER_PAISE_PER_DAY, ownerCardText, paidInFull, stayChangeExpired, stayChangeHoldRanges, stayChangeRefundPaise, type StayChangeView } from "./stay-change-rules.ts";

const kamal: StayChangeView = {
  guestName: "Kamal J",
  reference: "RK-26DEC-A9JDH",
  source: "bookingCom",
  old: { checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 3, pets: 0 },
  next: { checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 4, pets: 0 },
  quotedPaise: 150_000,
  parts: { addedNights: 0, roomPaise: 0, addedGuests: 1, extraGuestNightPaise: 50_000, extraGuestPaise: 150_000, petPaise: 0, heaterDays: 0, heaterPaise: 0 },
};

test("the summary names only what changes", () => {
  assert.equal(changeSummary(kamal), "3 → 4 guests");
  assert.equal(changeSummary({ ...kamal, next: { ...kamal.next, checkOut: "2026-12-30", guests: 3 } }), "26 Dec–29 Dec → 26 Dec–30 Dec");
});

test("the owner's card says the price, its parts and what each button does", () => {
  const card = ownerCardText(kamal);
  assert.match(card, /Kamal, RK-26DEC-A9JDH \(Booking\.com\)/);
  assert.match(card, /Suggested ₹1,500 \(1 added guest × ₹500 a night ₹1,500\)/);
  assert.match(card, /valid 30 minutes/);
  assert.match(card, /changes only once it is paid/);
  assert.match(card, /Reject sends the guest nothing/);
});

test("guests alone need no approval; nights, pets or a heater still do", () => {
  const more = { ...kamal, next: { ...kamal.next, guests: 8 } };
  assert.equal(onlyAddsGuests(more), true);
  assert.equal(onlyAddsGuests({ ...more, next: { ...more.next, checkOut: "2026-12-30" } }), false);
  assert.equal(onlyAddsGuests({ ...more, next: { ...more.next, pets: 1 } }), false);
  assert.equal(onlyAddsGuests({ ...more, parts: { ...more.parts!, heaterDays: 1 } }), false);
});

test("guest messages carry no link and sign off as the team", () => {
  for (const text of [guestLinkText(kamal), guestAppliedText(kamal)]) {
    assert.doesNotMatch(text, /https?:|www\./);
    assert.match(text, /^Hello Kamal,/);
    assert.match(text, /Team Raj Kuthir Homestays – Sobuj Potro$/);
  }
  assert.match(guestLinkText(kamal), /\*₹1,500\*/);
});

test("only a paid link for at least the quote applies the change", () => {
  assert.equal(paidInFull({ status: "paid", amount: 150_000, amount_paid: 150_000 }, 150_000), true);
  assert.equal(paidInFull({ status: "partially_paid", amount: 150_000, amount_paid: 50_000 }, 150_000), false);
  assert.equal(paidInFull({ status: "created", amount: 150_000 }, 150_000), false);
});

test("an undecided request drops after 48 h, an unpaid link after its 40-minute hold", () => {
  const now = new Date("2026-12-22T12:00:00Z");
  const at = (h: number) => new Date(now.getTime() - h * 3_600_000);
  assert.equal(stayChangeExpired({ status: "pending", createdAt: at(47), decidedAt: null }, now), false);
  assert.equal(stayChangeExpired({ status: "pending", createdAt: at(49), decidedAt: null }, now), true);
  assert.equal(stayChangeExpired({ status: "link_sent", createdAt: at(1), decidedAt: at(35 / 60) }, now), false);
  assert.equal(stayChangeExpired({ status: "link_sent", createdAt: at(1), decidedAt: at(41 / 60) }, now), true);
  assert.equal(stayChangeExpired({ status: "applied", createdAt: at(99), decidedAt: at(99) }, now), false);
});

test("an approved change holds only its added nights, for 40 minutes", () => {
  const now = new Date("2026-12-22T12:00:00Z");
  const row = { bookingId: "b", oldCheckIn: "2026-12-26", oldCheckOut: "2026-12-29", newCheckIn: "2026-12-25", newCheckOut: "2026-12-30", decidedAt: new Date(now.getTime() - 20 * 60_000) };
  assert.deepEqual(stayChangeHoldRanges([row], now), [
    { startDate: "2026-12-25", endDate: "2026-12-26", bookingId: "b" },
    { startDate: "2026-12-29", endDate: "2026-12-30", bookingId: "b" },
  ]);
  assert.deepEqual(stayChangeHoldRanges([{ ...row, decidedAt: new Date(now.getTime() - 41 * 60_000) }], now), [], "hold over");
  assert.deepEqual(stayChangeHoldRanges([{ ...row, newCheckIn: "2026-12-26", newCheckOut: "2026-12-29" }], now), [], "an extra guest holds no nights");
});

test("a failed change refunds only what is left of that payment, never more than quoted", () => {
  assert.deepEqual(stayChangeRefundPaise({ status: "captured", amount: 150_000, currency: "INR" }, 150_000), { ok: true, amountPaise: 150_000 });
  assert.deepEqual(stayChangeRefundPaise({ status: "captured", amount: 200_000, currency: "INR" }, 150_000), { ok: true, amountPaise: 150_000 });
  assert.deepEqual(stayChangeRefundPaise({ status: "captured", amount: 150_000, amount_refunded: 50_000, currency: "INR" }, 150_000), { ok: true, amountPaise: 100_000 });
  assert.equal(stayChangeRefundPaise({ status: "refunded", amount: 150_000, amount_refunded: 150_000, currency: "INR" }, 150_000).ok, false);
  assert.equal(stayChangeRefundPaise({ status: "authorized", amount: 150_000, currency: "INR" }, 150_000).ok, false);
  assert.equal(stayChangeRefundPaise({ status: "captured", amount: 150_000, currency: "USD" }, 150_000).ok, false);
});

test("a room heater shows in the summary and the owner's card at ₹400 a day", () => {
  const heater: StayChangeView = { ...kamal, next: { ...kamal.next, guests: 3 }, quotedPaise: 80_000, parts: { ...kamal.parts, addedGuests: 0, extraGuestPaise: 0, heaterDays: 2, heaterPaise: 2 * HEATER_PAISE_PER_DAY } };
  assert.equal(HEATER_PAISE_PER_DAY, 40_000);
  assert.match(changeSummary(heater), /room heater for 2 days/);
  assert.match(ownerCardText(heater), /room heater 2 days × ₹400 ₹800/);
  assert.match(guestLinkText(heater), /₹800/);
});
