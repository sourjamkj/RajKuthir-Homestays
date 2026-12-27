import assert from "node:assert/strict";
import test from "node:test";

import {
  addedRanges,
  extensionNote,
  extensionProblem,
  freeNightsAfter,
  freeNightsBefore,
  priceExtension,
  undoPlan,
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
  assert.match(extensionProblem(old, { checkIn: "2026-12-15", checkOut: "2026-12-16" }, "2026-12-15")!, /only add nights/);
  assert.match(extensionProblem(old, old, "2026-12-15")!, /Add a night/);
  assert.match(extensionProblem(old, { checkIn: "2026-12-13", checkOut: "2026-12-17" }, "2026-12-15")!, /past/);
  assert.equal(extensionProblem(old, { checkIn: "2026-12-15", checkOut: "2026-12-18" }, "2026-12-17"), null); // leaving today, stays on
  assert.match(extensionProblem(old, { checkIn: "2026-12-15", checkOut: "2026-12-18" }, "2026-12-18")!, /ended/);
});

test("a change adds guests or pets, never fewer; an extra charge alone needs chargeOnly", () => {
  const old = { checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 3, pets: 0 };
  assert.equal(extensionProblem(old, { ...old, guests: 4 }, "2026-12-21"), null);
  assert.equal(extensionProblem(old, { ...old, pets: 1 }, "2026-12-21"), null);
  assert.match(extensionProblem(old, { ...old, guests: 2 }, "2026-12-21")!, /fewer/);
  assert.match(extensionProblem(old, old, "2026-12-21")!, /extra charge/);
  assert.equal(extensionProblem(old, old, "2026-12-21", true), null);
  assert.match(extensionProblem(old, { ...old, guests: 0 }, "2026-12-21")!, /number of guests/);
});

// Flat ₹3,000 a night; 10% off every night once the stay reaches 7 nights.
const pricing = {
  nightPrices: (nights: string[]) => nights.map(() => (nights.length >= 7 ? 270_000 : 300_000)),
  minimumStay: (nights: string[]) => (nights.includes("2026-12-31") ? { minNights: 2, label: "New Year" } : null),
};

const party = (guests: number | null, pets = 0, grossPaise: number | null = null) => ({ guests, pets, grossPaise });

test("prices only the added nights, with the weekly rate judged on the whole stay", () => {
  const old = { checkIn: "2026-12-10", checkOut: "2026-12-15", ...party(2) };
  const two = priceExtension(old, { checkIn: "2026-12-10", checkOut: "2026-12-17" }, pricing);
  assert.ok(two.ok);
  assert.equal(two.addedNights, 2);
  assert.equal(two.totalPaise, 540_000);
  const one = priceExtension(old, { checkIn: "2026-12-10", checkOut: "2026-12-16" }, pricing);
  assert.ok(one.ok);
  assert.equal(one.totalPaise, 300_000);
});

test("an added night costs the stay's own price per night, never less than the rate card", () => {
  const dear = priceExtension({ checkIn: "2026-12-26", checkOut: "2026-12-29", ...party(4, 0, 1_378_400) }, { checkIn: "2026-12-26", checkOut: "2026-12-30" }, pricing);
  assert.ok(dear.ok);
  assert.equal(dear.ownNightPaise, 459_467);
  assert.equal(dear.totalPaise, 459_467, "Kamal's ₹13,784 for 3 nights: ₹4,595 a night");
  const cheap = priceExtension({ checkIn: "2026-12-10", checkOut: "2026-12-12", ...party(2, 0, 400_000) }, { checkIn: "2026-12-10", checkOut: "2026-12-13" }, pricing);
  assert.ok(cheap.ok);
  assert.equal(cheap.totalPaise, 300_000, "₹2,000 a night is below the ₹3,000 card, so the card");
});

test("each added guest pays ₹500 for every night of the stay; nothing else changes the price", () => {
  const kamal = { checkIn: "2026-12-26", checkOut: "2026-12-29", ...party(3, 0, 1_378_400) };
  const quote = priceExtension(kamal, { checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 4 }, pricing);
  assert.ok(quote.ok);
  assert.equal(quote.addedNights, 0);
  assert.equal(quote.addedGuests, 1);
  assert.equal(quote.totalPaise, 150_000, "the ₹1,500 agreed with Kamal");
  const group = priceExtension({ ...kamal, guests: 4 }, { ...kamal, guests: 7 }, pricing);
  assert.ok(group.ok);
  assert.equal(group.totalPaise, 3 * (50_000 + 2 * 75_000), "the fifth guest ₹500, the sixth and seventh ₹750");
  assert.equal(group.extraGuestNightPaise, null, "two rates, so no single one to show");
  const creator = priceExtension({ ...kamal, guests: 5 }, { ...kamal, guests: 8 }, pricing, 0);
  assert.ok(creator.ok);
  assert.equal(creator.totalPaise, 0, "a free-code stay adds guests at no charge");
  const edited = priceExtension(kamal, { ...kamal, guests: 5 }, pricing, 60_000);
  assert.ok(edited.ok);
  assert.equal(edited.totalPaise, 2 * 60_000 * 3, "the owner's own rate");
  const charge = priceExtension(kamal, kamal, pricing);
  assert.ok(charge.ok);
  assert.equal(charge.totalPaise, 0, "an extra charge alone is priced by the owner");
});

test("a sixth guest's surcharge rides on the added night's card price, pets pay only the difference", () => {
  const old = { checkIn: "2026-12-10", checkOut: "2026-12-12", ...party(6, 1) };
  const quote = priceExtension(old, { checkIn: "2026-12-10", checkOut: "2026-12-13" }, pricing);
  assert.ok(quote.ok);
  assert.equal(quote.roomPaise, 300_000 + 75_000); // one guest past five, one night
  assert.equal(quote.extraGuestPaise, 0);
  assert.equal(quote.petPaise, 37_500 * 3 - 75_000); // 3 nights at ₹375 less the 2-night ₹750
  assert.equal(quote.totalPaise, 300_000 + 75_000 + 37_500);
});

test("a peak minimum stay is judged on the new stay; no party size, no price", () => {
  const old = { checkIn: "2026-12-29", checkOut: "2026-12-31", ...party(2) };
  const ok = priceExtension(old, { checkIn: "2026-12-29", checkOut: "2027-01-01" }, pricing);
  assert.ok(ok.ok);
  const lone = priceExtension({ checkIn: "2026-12-30", checkOut: "2026-12-31", ...party(2) }, { checkIn: "2026-12-31", checkOut: "2027-01-01" }, pricing);
  assert.equal(lone.ok, false);
  const unknown = priceExtension({ ...old, guests: null }, { checkIn: "2026-12-29", checkOut: "2027-01-01" }, pricing);
  assert.deepEqual(unknown, { ok: false, reason: "Add the number of guests to this booking first." });
});

test("the note names old and new dates and the amount", () => {
  assert.equal(
    extensionNote({ checkIn: "2026-12-10", checkOut: "2026-12-12" }, { checkIn: "2026-12-10", checkOut: "2026-12-14" }, 640_000, "2026-12-11"),
    "Extended 2026-12-10–2026-12-12 → 2026-12-10–2026-12-14 (₹6,400 added) on 2026-12-11",
  );
  assert.equal(
    extensionNote({ checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 3 }, { checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 4 }, 150_000, "2026-12-21", "4th guest"),
    "Changed guests 3 → 4, 4th guest (₹1,500 added) on 2026-12-21",
  );
});

test("undo puts a change back while the booking still shows it", () => {
  const change = { oldCheckIn: "2026-12-26", oldCheckOut: "2026-12-29", newCheckIn: "2026-12-26", newCheckOut: "2026-12-29", oldGuests: 3, newGuests: 4, oldPets: 0, newPets: 0, amountPaise: 150_000 };
  const plan = undoPlan({ checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 4, pets: 0, grossPaise: 1_704_000 }, change, 0);
  assert.deepEqual(plan, { ok: true, restore: { checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 3, pets: 0, grossPaise: 1_554_000 } });
});

test("undo after the booking was put back by hand only drops the recorded extra", () => {
  const change = { oldCheckIn: "2026-12-26", oldCheckOut: "2026-12-29", newCheckIn: "2026-12-26", newCheckOut: "2026-12-29", oldGuests: 3, newGuests: 4, oldPets: 0, newPets: 0, amountPaise: 150_000 };
  assert.deepEqual(undoPlan({ checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 3, pets: 0, grossPaise: 1_554_000 }, change, 0), { ok: true, restore: null });
});

test("undo is refused once the guest has paid for the change", () => {
  const change = { oldCheckIn: "2026-12-26", oldCheckOut: "2026-12-28", newCheckIn: "2026-12-26", newCheckOut: "2026-12-29", oldGuests: null, newGuests: null, oldPets: null, newPets: null, amountPaise: 300_000 };
  const plan = undoPlan({ checkIn: "2026-12-26", checkOut: "2026-12-29", guests: 2, pets: null, grossPaise: 900_000 }, change, 300_000);
  assert.equal(plan.ok, false);
});
