import assert from "node:assert/strict";
import test from "node:test";

import {
  ADVANCE_PERCENT,
  advanceOf,
  quoteForEnquiry,
  type NightlyRate,
} from "./enquiry-quote.ts";
import { EXTRA_CHILD_PAISE, PET_NIGHTLY_PAISE, PET_SHORT_STAY_PAISE } from "./party.ts";

/**
 * These numbers end up in a WhatsApp message asking a stranger to send money.
 * A wrong one is not a visual glitch — it is either a guest overcharged or a
 * night given away, and it cannot be recalled once sent. So the arithmetic is
 * pinned here rather than trusted.
 */

/** A stand-in rate card: ₹2,000 a night for one, ₹800 more per extra head. */
const nightlyRate: NightlyRate = (_iso, guests) =>
  200_000 + (guests - 1) * 80_000;

const base = {
  checkIn: "2026-10-02",
  checkOut: "2026-10-05",
  adults: 2,
  children: 0,
  pets: 0,
};

test("quote · prices the nights between check-in and check-out", () => {
  const result = quoteForEnquiry(base, nightlyRate);

  assert.ok(result.ok);
  // Three nights — the 2nd, 3rd and 4th. Check-out day is not a night.
  assert.equal(result.nights, 3);
  assert.equal(result.guests, 2);
  assert.equal(result.totalPaise, 3 * 280_000);
});

test("quote · a family of four pays the four-guest rate, with no child fee", () => {
  const family = quoteForEnquiry({ ...base, adults: 2, children: 2 }, nightlyRate);

  assert.ok(family.ok);
  assert.equal(family.guests, 4);
  assert.equal(family.breakdown.ratedGuests, 4);
  assert.equal(family.extraGuestPaise, 0, "a child was billed twice");
  assert.equal(family.totalPaise, family.roomPaise);
});

test("quote · the sixth head adds a surcharge to every night", () => {
  const six = quoteForEnquiry({ ...base, adults: 4, children: 2 }, nightlyRate);

  assert.ok(six.ok);
  assert.equal(six.guests, 6);
  assert.equal(six.breakdown.ratedGuests, 5);
  // One head over, and it is a child: three nights at ₹500.
  assert.equal(six.extraGuestPaise, 3 * EXTRA_CHILD_PAISE);
  assert.equal(six.totalPaise, six.roomPaise + 3 * EXTRA_CHILD_PAISE);
});

test("quote · a pet on a three-night stay is ₹375 a night", () => {
  const withPet = quoteForEnquiry({ ...base, pets: 1 }, nightlyRate);
  const without = quoteForEnquiry(base, nightlyRate);

  assert.ok(withPet.ok && without.ok);
  assert.equal(withPet.petPaise, 3 * PET_NIGHTLY_PAISE);
  assert.equal(withPet.totalPaise - without.totalPaise, 3 * PET_NIGHTLY_PAISE);
});

test("quote · a pet on a two-night stay is ₹750 for the stay", () => {
  const withPet = quoteForEnquiry({ ...base, checkOut: "2026-10-04", pets: 1 }, nightlyRate);
  assert.ok(withPet.ok);
  assert.equal(withPet.petPaise, 75_000);
});

test("quote · a pet on a one-night stay is ₹1,000 for the stay", () => {
  const withPet = quoteForEnquiry({ ...base, checkOut: "2026-10-03", pets: 1 }, nightlyRate);
  assert.ok(withPet.ok);
  assert.equal(withPet.petPaise, PET_SHORT_STAY_PAISE);
});

test("quote · the advance is half, and the balance is the rest exactly", () => {
  const result = quoteForEnquiry(base, nightlyRate);

  assert.ok(result.ok);
  assert.equal(ADVANCE_PERCENT, 50);
  assert.equal(result.advancePaise, result.totalPaise / 2);
  // The two parts must reconstruct the whole. If rounding ever breaks this,
  // a guest pays a rupee more or less than the stay costs.
  assert.equal(
    result.advancePaise + result.balancePaise,
    result.totalPaise,
    "advance plus balance did not equal the total",
  );
});

test("quote · an odd total rounds the advance up to a whole rupee", () => {
  // ₹2,999.01 — half is ₹1,499.505, which must not reach a guest.
  assert.equal(advanceOf(299_901), 150_000);
  assert.equal(advanceOf(299_901) % 100, 0, "advance was not a whole rupee");

  // One night at an awkward price, so the total is exactly ₹2,999.01.
  const odd: NightlyRate = () => 299_901;
  const result = quoteForEnquiry({ ...base, checkOut: "2026-10-03" }, odd);

  assert.ok(result.ok);
  assert.equal(result.advancePaise, 150_000);
  assert.equal(result.balancePaise, 149_901);
  assert.equal(result.advancePaise + result.balancePaise, 299_901);
});

test("quote · an exact total is not rounded up a rupee", () => {
  // Guards the obvious Math.ceil bug: 50% of ₹4,000 is ₹2,000, not ₹2,000.01.
  assert.equal(advanceOf(400_000), 200_000);
});

test("quote · an enquiry with no dates is refused, with a reason", () => {
  for (const missing of [
    { ...base, checkIn: null },
    { ...base, checkOut: null },
  ]) {
    const result = quoteForEnquiry(missing, nightlyRate);
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /dates/i);
  }
});

test("quote · check-out on or before check-in is refused", () => {
  for (const bad of ["2026-10-02", "2026-10-01"]) {
    const result = quoteForEnquiry({ ...base, checkOut: bad }, nightlyRate);
    assert.equal(result.ok, false);
    assert.match((result as { reason: string }).reason, /check-out/i);
  }
});

test("quote · no guest count is refused rather than assumed", () => {
  const result = quoteForEnquiry(
    { ...base, adults: null, children: null },
    nightlyRate,
  );

  assert.equal(result.ok, false);
  assert.match((result as { reason: string }).reason, /guest count/i);
});

test("quote · an unpriced occupancy is refused, naming the occupancy", () => {
  // A rate plan with nothing set for this many guests returns zero. Sending
  // "₹0" would be worse than sending nothing.
  const unpriced: NightlyRate = () => 0;

  const result = quoteForEnquiry({ ...base, adults: 9 }, unpriced);

  assert.equal(result.ok, false);
  // Nine heads are rated at five, so that is the occupancy named.
  assert.match((result as { reason: string }).reason, /5 guests/);
});

test("quote · a malformed date is refused, not parsed loosely", () => {
  const result = quoteForEnquiry(
    { ...base, checkIn: "02-10-2026" },
    nightlyRate,
  );

  assert.equal(result.ok, false);
  assert.match((result as { reason: string }).reason, /not readable/i);
});

test("quote · uses the stay rules: weekly discount on the nights, peak minimum stay refused", async () => {
  const { DEFAULT_LADDER, DEFAULT_PEAKS, applyWeeklyDiscount, minimumStayFor, nightPrice } =
    await import("./pricing.ts");
  const rules = {
    nightPrices: (nights: string[], guests: number) =>
      applyWeeklyDiscount(
        DEFAULT_LADDER,
        nights.map((iso) => nightPrice(DEFAULT_LADDER, DEFAULT_PEAKS, iso, guests)),
      ),
    minimumStay: (nights: string[]) => minimumStayFor(DEFAULT_PEAKS, nights),
  };
  const ladderRate: NightlyRate = (iso, guests) =>
    nightPrice(DEFAULT_LADDER, DEFAULT_PEAKS, iso, guests);

  // Mon 2 Nov – Mon 9 Nov 2026: 7 nights, 2 of them Fri/Sat.
  const week = quoteForEnquiry(
    { ...base, checkIn: "2026-11-02", checkOut: "2026-11-09" },
    ladderRate,
    rules,
  );
  assert.ok(week.ok);
  // 5 × ₹3,200 → ₹2,900 floor (10% would be ₹2,880); 2 × ₹3,900 → ₹3,510.
  assert.equal(week.roomPaise, 5 * 290_000 + 2 * 351_000);

  const oneNight = quoteForEnquiry(
    { ...base, checkIn: "2026-12-31", checkOut: "2027-01-01" },
    ladderRate,
    rules,
  );
  assert.equal(oneNight.ok, false);
  assert.match(!oneNight.ok ? oneNight.reason : "", /2-night minimum/);
});

test("a stay touching a peak period is paid in full at booking", () => {
  const rate = () => 400_000;
  const party = { checkIn: "2026-12-24", checkOut: "2026-12-26", adults: 2, children: 0, pets: 0 };
  const peak = quoteForEnquiry(party, rate, {
    minimumStay: () => ({ minNights: 2, label: "Poush Mela, Christmas & New Year" }),
    advancePercent: 50,
  });
  assert.ok(peak.ok);
  assert.equal(peak.advancePercent, 100);
  assert.equal(peak.advancePaise, peak.totalPaise);
  assert.equal(peak.balancePaise, 0);
  assert.equal(peak.peak, "Poush Mela, Christmas & New Year");

  const regular = quoteForEnquiry(party, rate, { minimumStay: () => null, advancePercent: 50 });
  assert.ok(regular.ok);
  assert.equal(regular.advancePercent, 50);
  assert.equal(regular.peak, null);
});

test("quote · a last-minute stay is paid in full up front (owner's rule, 14 Dec 2026)", () => {
  // Check-in 2 Oct, 12 noon IST.
  const lastMinute = quoteForEnquiry(base, nightlyRate, { now: new Date("2026-09-30T13:00:00+05:30") });
  assert.ok(lastMinute.ok);
  assert.equal(lastMinute.advancePercent, 100);
  assert.equal(lastMinute.advancePaise, lastMinute.totalPaise);

  const sameDay = quoteForEnquiry(base, nightlyRate, { now: new Date("2026-10-02T16:00:00+05:30") });
  assert.ok(sameDay.ok);
  assert.equal(sameDay.advancePercent, 100);

  const early = quoteForEnquiry(base, nightlyRate, { now: new Date("2026-09-30T11:00:00+05:30") });
  assert.ok(early.ok);
  assert.equal(early.advancePercent, ADVANCE_PERCENT, "more than 48 hours ahead keeps the usual advance");

  assert.equal(quoteForEnquiry(base, nightlyRate).ok && quoteForEnquiry(base, nightlyRate).advancePercent, ADVANCE_PERCENT, "no clock, no change");
});
