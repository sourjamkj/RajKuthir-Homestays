import assert from "node:assert/strict";
import test from "node:test";

import {
  addedRanges,
  extensionNote,
  extensionProblem,
  freeNightsAfter,
  freeNightsBefore,
  priceExtension,
} from "./booking-extension-rules.ts";

const taken = [{ startDate: "2026-12-20", endDate: "2026-12-22" }];

test("free nights stop at the next taken night and are half-open", () => {
  assert.equal(freeNightsAfter("2026-12-17", taken), 3); // 17, 18, 19 free; 20 taken
  assert.equal(freeNightsAfter("2026-12-20", taken), 0);
  assert.equal(freeNightsAfter("2026-12-22", taken, 5), 5); // changeover day is free
});

test("free nights before never reach back past today", () => {
  assert.equal(freeNightsBefore("2026-12-25", taken, "2026-12-15"), 3); // 24, 23, 22
  assert.equal(freeNightsBefore("2026-12-17", [], "2026-12-15"), 2); // 16, 15
  assert.equal(freeNightsBefore("2026-12-15", [], "2026-12-15"), 0);
});

test("only added nights count, and shortening is refused", () => {
  const old = { checkIn: "2026-12-15", checkOut: "2026-12-17" };
  assert.deepEqual(addedRanges(old, { checkIn: "2026-12-14", checkOut: "2026-12-19" }), [
    { startDate: "2026-12-14", endDate: "2026-12-15" },
    { startDate: "2026-12-17", endDate: "2026-12-19" },
  ]);
  assert.match(extensionProblem(old, { checkIn: "2026-12-15", checkOut: "2026-12-16" }, "2026-12-15")!, /only add/);
  assert.match(extensionProblem(old, old, "2026-12-15")!, /at least one/);
  assert.match(extensionProblem(old, { checkIn: "2026-12-13", checkOut: "2026-12-17" }, "2026-12-15")!, /past/);
  assert.equal(extensionProblem(old, { checkIn: "2026-12-15", checkOut: "2026-12-18" }, "2026-12-17"), null); // leaving today, stays on
  assert.match(extensionProblem(old, { checkIn: "2026-12-15", checkOut: "2026-12-18" }, "2026-12-18")!, /ended/);
});

// Flat ₹3,000 a night; 10% off every night once the stay reaches 7 nights.
const pricing = {
  nightPrices: (nights: string[]) => nights.map(() => (nights.length >= 7 ? 270_000 : 300_000)),
  minimumStay: (nights: string[]) => (nights.includes("2026-12-31") ? { minNights: 2, label: "New Year" } : null),
};

test("prices only the added nights, with the weekly rate judged on the whole stay", () => {
  const old = { checkIn: "2026-12-10", checkOut: "2026-12-15" };
  const two = priceExtension(old, { checkIn: "2026-12-10", checkOut: "2026-12-17" }, { guests: 2, pets: 0 }, pricing);
  assert.ok(two.ok);
  assert.equal(two.addedNights, 2);
  assert.equal(two.totalPaise, 540_000);
  const one = priceExtension(old, { checkIn: "2026-12-10", checkOut: "2026-12-16" }, { guests: 2, pets: 0 }, pricing);
  assert.ok(one.ok);
  assert.equal(one.totalPaise, 300_000);
});

test("extra heads per added night, pets pay only the difference", () => {
  const old = { checkIn: "2026-12-10", checkOut: "2026-12-12" };
  const quote = priceExtension(old, { checkIn: "2026-12-10", checkOut: "2026-12-13" }, { guests: 6, pets: 1 }, pricing);
  assert.ok(quote.ok);
  assert.equal(quote.extraGuestPaise, 55_000); // one adult past five, one night
  assert.equal(quote.petPaise, 37_500 * 3 - 75_000); // 3 nights at ₹375 less the 2-night ₹750
  assert.equal(quote.totalPaise, 300_000 + 55_000 + 37_500);
});

test("a peak minimum stay is judged on the new stay; no party size, no price", () => {
  const old = { checkIn: "2026-12-29", checkOut: "2026-12-31" };
  const ok = priceExtension(old, { checkIn: "2026-12-29", checkOut: "2027-01-01" }, { guests: 2, pets: 0 }, pricing);
  assert.ok(ok.ok);
  const lone = priceExtension({ checkIn: "2026-12-30", checkOut: "2026-12-31" }, { checkIn: "2026-12-31", checkOut: "2027-01-01" }, { guests: 2, pets: 0 }, pricing);
  assert.equal(lone.ok, false);
  const unknown = priceExtension(old, { checkIn: "2026-12-29", checkOut: "2027-01-01" }, { guests: null, pets: 0 }, pricing);
  assert.deepEqual(unknown, { ok: false, reason: "Add the number of guests to this booking first." });
});

test("the note names old and new dates and the amount", () => {
  assert.equal(
    extensionNote({ checkIn: "2026-12-10", checkOut: "2026-12-12" }, { checkIn: "2026-12-10", checkOut: "2026-12-14" }, 640_000, "2026-12-11"),
    "Extended 2026-12-10–2026-12-12 → 2026-12-10–2026-12-14 (₹6,400 added) on 2026-12-11",
  );
});
