import { test } from "node:test";
import assert from "node:assert/strict";
import { describeChanges, normalizeRead, patchOf, planBookingUpdate, referencesIn, type BookingRead, type CurrentBooking } from "./booking-update-rules.ts";

const kamal: CurrentBooking = {
  source: "bookingCom",
  status: "confirmed",
  guestName: "Kamal J",
  checkIn: "2026-12-26",
  checkOut: "2026-12-29",
  guests: 3,
  grossPaise: 1_554_000,
  commissionPaise: 251_600,
  receivedPaise: 1_554_000,
};
const read = (over: Partial<BookingRead> = {}): BookingRead => ({
  channel: null, channelRef: null, rkReference: null, guestName: null, checkIn: null, checkOut: null,
  guests: null, grossPaise: null, commissionPaise: null, payoutPaise: null, cancelled: false, ...over,
});

test("the model's answer is checked field by field", () => {
  const r = normalizeRead({
    channel: "airbnb", channelBookingId: "HM DY3QZ CT4", rkReference: "rk-22dec-5myrw", guestName: " Satavisha ",
    checkIn: "2026-12-22", checkOut: "next week", guests: 0, totalRupees: 12600, commissionRupees: 2460, payoutRupees: -5, cancelled: "yes",
  });
  assert.deepEqual(r, {
    channel: "airbnb", channelRef: "HMDY3QZCT4", rkReference: "RK-22DEC-5MYRW", guestName: "Satavisha", checkIn: "2026-12-22",
    checkOut: null, guests: null, grossPaise: 1_260_000, commissionPaise: 246_000, payoutPaise: null, cancelled: false,
  });
  assert.equal(normalizeRead(null), null);
});

test("a typed note gives only what changes", () => {
  const plan = planBookingUpdate(kamal, read({ guests: 4, grossPaise: 1_704_000 }));
  assert.equal(plan.problem, null);
  assert.deepEqual(patchOf(plan.changes), { guests: 4, grossPaise: 1_704_000 });
  assert.deepEqual(describeChanges(plan.changes), ["Guests: 3 → 4", "Total the guest pays: ₹15,540 → ₹17,040"]);
});

test("an Airbnb payout becomes what we received, and the gap the channel's fees", () => {
  const plan = planBookingUpdate({ ...kamal, source: "airbnb", commissionPaise: null, receivedPaise: null }, read({ grossPaise: 1_554_000, payoutPaise: 1_300_000 }));
  assert.deepEqual(patchOf(plan.changes), { commissionPaise: 254_000, receivedPaise: 1_300_000 });
});

test("the same name in other letters, or nothing new, changes nothing", () => {
  assert.equal(planBookingUpdate(kamal, read({ guestName: "KAMAL  J", guests: 3 })).problem, "Nothing to change: the stay already matches.");
});

test("cancelled stays, cancellations and impossible dates are refused", () => {
  assert.match(planBookingUpdate({ ...kamal, status: "cancelled" }, read({ guests: 4 })).problem ?? "", /cancelled/);
  assert.match(planBookingUpdate(kamal, read({ cancelled: true })).problem ?? "", /Cancel it in the console/);
  assert.match(planBookingUpdate(kamal, read({ checkOut: "2026-12-25" })).problem ?? "", /not after the check-in/);
});

test("references typed by the owner are found", () => {
  assert.deepEqual(referencesIn("rk-26dec-a9jdh add one guest, booking 5821596290"), ["RK-26DEC-A9JDH", "5821596290"]);
  assert.deepEqual(referencesIn("NH24124530531044 and HMDY3QZCT4"), ["NH24124530531044", "HMDY3QZCT4"]);
});
