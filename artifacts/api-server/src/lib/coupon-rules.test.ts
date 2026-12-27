import assert from "node:assert/strict";
import test from "node:test";

import { applyCoupon, couponInputProblem, couponProblem, holdCouponProblem, newCode, normaliseCode, parseNewCoupon, type Coupon, type CouponContext, windowPeakProblem } from "./coupon-rules.ts";
import type { Quote } from "./enquiry-quote.ts";

const coupon = (over: Partial<Coupon> = {}): Coupon => ({
  id: "c1", code: "RK-ABCD-EFGH", label: "Test", kind: "percent", value: 20, minNights: 2, maxNights: null, maxGuests: null,
  allowPets: false, weekdaysOnly: false, stayFrom: null, stayTo: null, hermesAllowed: false, maxUses: 1, expiresOn: null, active: true, ...over,
});

// Mon 14 → Wed 16 Dec 2026: two weekday nights.
const ctx = (over: Partial<CouponContext> = {}): CouponContext => ({
  checkIn: "2026-12-14", checkOut: "2026-12-16", guests: 2, pets: 0, touchesPeak: false, usesLeft: 1, today: "2026-12-08", channel: "web", ...over,
});

const quote = (): Quote => ({
  checkIn: "2026-12-14", checkOut: "2026-12-16", nights: 2, guests: 2,
  breakdown: {} as Quote["breakdown"], roomPaise: 640_000, extraGuestPaise: 100_000, petPaise: 0,
  totalPaise: 740_000, advancePaise: 370_000, balancePaise: 370_000, advancePercent: 50, peak: null,
  nightly: [{ date: "2026-12-14", paise: 320_000 }, { date: "2026-12-15", paise: 320_000 }],
});

test("codes are RK-XXXX-XXXX and a typed code normalises to the stored form", () => {
  const code = newCode();
  assert.match(code, /^RK-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.equal(normaliseCode(code), code);
  assert.equal(normaliseCode(" rk abcd efgh "), "RK-ABCD-EFGH");
  assert.equal(normaliseCode("abcdefgh"), "RK-ABCD-EFGH");
  assert.equal(normaliseCode("RK-ABC"), null);
  assert.equal(normaliseCode(42), null);
});

test("each condition refuses with its own reason", () => {
  assert.equal(couponProblem(coupon(), ctx()), null);
  assert.match(couponProblem(coupon({ active: false }), ctx())!, /expired/);
  assert.match(couponProblem(coupon({ expiresOn: "2026-12-07" }), ctx())!, /expired/);
  assert.equal(couponProblem(coupon({ expiresOn: "2026-12-08" }), ctx()), null);
  assert.match(couponProblem(coupon(), ctx({ usesLeft: 0 }))!, /already been used/);
  assert.match(couponProblem(coupon(), ctx({ touchesPeak: true }))!, /peak/);
  assert.match(couponProblem(coupon(), ctx({ checkOut: "2026-12-15" }))!, /at least 2 nights/);
  assert.match(couponProblem(coupon({ maxNights: 2 }), ctx({ checkOut: "2026-12-17" }))!, /at most 2 nights/);
  assert.equal(couponProblem(coupon({ maxGuests: 4 }), ctx({ guests: 8 })), null, "codes issued with a 4-guest limit work for any group");
  assert.equal(applyCoupon({ roomPaise: 700_000, extraGuestPaise: 450_000, petPaise: 0, totalPaise: 1_150_000, advancePercent: 50 } as Parameters<typeof applyCoupon>[0], coupon({ kind: "free", value: 0 })).totalPaise, 0, "a free code covers guests above five too (owner, 27 Dec 2026)");
  assert.match(couponProblem(coupon(), ctx({ pets: 1 }))!, /pets/);
  assert.equal(couponProblem(coupon({ allowPets: true }), ctx({ pets: 1 })), null);
  assert.match(couponProblem(coupon({ stayFrom: "2026-12-15" }), ctx())!, /those dates/);
  assert.match(couponProblem(coupon({ stayTo: "2026-12-15" }), ctx())!, /those dates/);
  assert.equal(couponProblem(coupon({ stayTo: "2026-12-16" }), ctx()), null);
});

test("weekday-only refuses Friday and Saturday nights", () => {
  const weekday = coupon({ weekdaysOnly: true });
  assert.equal(couponProblem(weekday, ctx()), null);
  assert.match(couponProblem(weekday, ctx({ checkIn: "2026-12-17", checkOut: "2026-12-19" }))!, /Sunday to Thursday/);
});

test("Hermes needs the code's own switch", () => {
  assert.match(couponProblem(coupon(), ctx({ channel: "hermes" }))!, /website/);
  assert.equal(couponProblem(coupon({ hermesAllowed: true }), ctx({ channel: "hermes" })), null);
});

test("percent takes off the whole bill, free is nil, a rate caps each room night only", () => {
  const percent = applyCoupon(quote(), coupon());
  assert.deepEqual(percent, { totalPaise: 592_000, advancePaise: 296_000, balancePaise: 296_000, discountPaise: 148_000 });
  assert.equal(applyCoupon(quote(), coupon({ kind: "free", value: 0 })).totalPaise, 0);
  const rate = applyCoupon(quote(), coupon({ kind: "nightly", value: 250_000 }));
  assert.equal(rate.totalPaise, 500_000 + 100_000);
  // A rate above the list price never raises the bill.
  assert.equal(applyCoupon(quote(), coupon({ kind: "nightly", value: 900_000 })).totalPaise, 740_000);
  assert.equal(applyCoupon(quote(), coupon({ kind: "percent", value: 100 })).advancePaise, 0);
});

test("admin input is checked", () => {
  const ok = { kind: "percent" as const, value: 20, minNights: 2, maxNights: null, maxGuests: null, maxUses: 1 };
  assert.equal(couponInputProblem(ok), null);
  assert.ok(couponInputProblem({ ...ok, value: 0 }));
  assert.ok(couponInputProblem({ ...ok, value: 101 }));
  assert.ok(couponInputProblem({ ...ok, kind: "nightly", value: 250 }));
  assert.ok(couponInputProblem({ ...ok, maxNights: 1 }));
  assert.ok(couponInputProblem({ ...ok, maxUses: 0 }));
});

test("a create-code request is parsed and refused with a reason", () => {
  const ok = parseNewCoupon({ label: "Triparna", kind: "percent", value: 30, minNights: 2, maxNights: "", allowPets: true, stayFrom: "2026-12-14", stayTo: "2026-12-21" });
  assert.ok(ok.ok && ok.value.value === 30 && ok.value.maxNights === null && ok.value.allowPets && !ok.value.hermesAllowed && ok.value.maxUses === 1);
  assert.equal(ok.ok && ok.value.cafeDinner, true); // every code keeps the dinner unless it is switched off
  const noDinner = parseNewCoupon({ label: "Collab", kind: "free", cafeDinner: false });
  assert.equal(noDinner.ok && noDinner.value.cafeDinner, false);
  const free = parseNewCoupon({ label: "Collab", kind: "free", value: 999 });
  assert.ok(free.ok && free.value.value === 0 && free.value.minNights === 2);
  assert.equal(parseNewCoupon({ label: "x", kind: "free" }).ok, false);
  assert.equal(parseNewCoupon({ label: "Collab", kind: "gift" }).ok, false);
  assert.equal(parseNewCoupon({ label: "Collab", kind: "percent", value: 500 }).ok, false);
  assert.equal(parseNewCoupon({ label: "Collab", kind: "free", stayFrom: "20 Dec" }).ok, false);
  assert.equal(parseNewCoupon({ label: "Collab", kind: "free", stayFrom: "2026-12-20", stayTo: "2026-12-20" }).ok, false);
  const rate = parseNewCoupon({ label: "Collab", kind: "nightly", value: 250000 });
  assert.ok(rate.ok && rate.value.value === 250000);
});

test("WhatsApp takes only codes switched on for it, and never a free stay", () => {
  assert.match(couponProblem(coupon(), ctx({ channel: "hermes" }))!, /website/);
  assert.equal(couponProblem(coupon({ hermesAllowed: true }), ctx({ channel: "hermes" })), null);
  assert.match(couponProblem(coupon({ hermesAllowed: true, kind: "free" }), ctx({ channel: "hermes" }))!, /website/);
});

test("a code on the pay page only lowers a live, unpaid, uncoded hold", () => {
  const ok = { awaitingPayment: true, utrSubmitted: false, alreadyCoded: false, currentTotalPaise: 290_000, newTotalPaise: 261_000 };
  assert.equal(holdCouponProblem(ok), null);
  assert.match(holdCouponProblem({ ...ok, awaitingPayment: false })!, /no longer waiting/);
  assert.match(holdCouponProblem({ ...ok, utrSubmitted: true })!, /already being checked/);
  assert.match(holdCouponProblem({ ...ok, alreadyCoded: true })!, /already applied/);
  // A free-stay code is allowed: the route confirms the stay at once, as the booking form does.
  assert.equal(holdCouponProblem({ ...ok, newTotalPaise: 0 }), null);
  // An offer the guest already has at a lower price wins; codes never stack.
  assert.match(holdCouponProblem({ ...ok, newTotalPaise: 290_000 })!, /as good as/);
  assert.match(holdCouponProblem({ ...ok, currentTotalPaise: 250_000 })!, /as good as/);
});

test("a code can't be made for a stay window that includes a peak night", () => {
  const peaks = [{ id: "poush", label: "Poush Mela", startDate: "2026-12-23", endDate: "2026-12-28", bookingComPaise: 433_300, discountPercent: 10, minNights: 2 }];
  assert.match(windowPeakProblem("2026-12-27", "2026-12-29", peaks)!, /Poush Mela \(nights of 23 Dec to 27 Dec\)/); // only its first night is peak
  assert.equal(windowPeakProblem("2026-12-28", "2026-12-30", peaks), null); // starts the day the peak ends
  assert.equal(windowPeakProblem("2026-12-20", "2026-12-23", peaks), null); // leaves the day it starts
  assert.equal(windowPeakProblem("2027-01-18", "2027-01-20", peaks), null); // Roshni's code
  assert.equal(windowPeakProblem(null, null, peaks), null); // open dates: the checkout still refuses peak nights
});
