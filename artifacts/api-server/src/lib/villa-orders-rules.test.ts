import assert from "node:assert/strict";
import test from "node:test";

import {
  cafeOpen,
  isInHouse,
  priceCafeOrder,
  priceRequests,
  villaMessageText,
  villaTemplateParams,
  type StayBooking,
} from "./villa-orders-rules.ts";

const menu = [
  { groups: [{ items: [{ name: "Luchi Combo", price: 100 }, { name: "Coffee with Milk", price: 70 }, { name: "Luchi Combo", price: 120 }] }] },
];

// 30 Nov 2026 at the given IST time.
const ist = (hhmm: string, date = "2026-11-30") => new Date(`${date}T${hhmm}:00+05:30`);

const booking: StayBooking = {
  status: "confirmed",
  guestName: "Rahul Sen",
  guestPhone: "+91 98300 00000",
  guests: 4,
  pets: 0,
  checkIn: "2026-11-29",
  checkOut: "2026-12-01",
};

test("prices come from the menu, matched on name and price", () => {
  const priced = priceCafeOrder(menu, [
    { name: "Luchi Combo", price: 120, qty: 2 },
    { name: "Coffee with Milk", price: 70, qty: 1 },
  ]);
  assert.deepEqual(priced, {
    ok: true,
    lines: [
      { name: "Luchi Combo", price: 120, qty: 2, amount: 240 },
      { name: "Coffee with Milk", price: 70, qty: 1, amount: 70 },
    ],
    total: 310,
  });
});

test("a tampered price, bad quantity, duplicate or empty cart is refused", () => {
  assert.equal(priceCafeOrder(menu, [{ name: "Luchi Combo", price: 1, qty: 1 }]).ok, false);
  assert.equal(priceCafeOrder(menu, [{ name: "Luchi Combo", price: 100, qty: 0 }]).ok, false);
  assert.equal(priceCafeOrder(menu, [{ name: "Luchi Combo", price: 100, qty: 1.5 }]).ok, false);
  assert.equal(priceCafeOrder(menu, [{ name: "Luchi Combo", price: 100, qty: 1 }, { name: "Luchi Combo", price: 100, qty: 2 }]).ok, false);
  assert.equal(priceCafeOrder(menu, []).ok, false);
  assert.equal(priceCafeOrder(menu, "nope").ok, false);
});

test("extra bedding is ₹750 a set; towels are free", () => {
  const priced = priceRequests([{ id: "bedding", qty: 2 }, { id: "towels", qty: 2 }]);
  assert.ok(priced.ok);
  assert.equal(priced.total, 1500);
  assert.equal(priceRequests([{ id: "bedding", qty: 9 }]).ok, false);
  assert.equal(priceRequests([{ id: "spa", qty: 1 }]).ok, false);
});

test("in house from the check-in date until 11 am on check-out day", () => {
  assert.equal(isInHouse(booking, ist("09:00", "2026-11-29")), true);
  assert.equal(isInHouse(booking, ist("23:59", "2026-11-28")), false);
  assert.equal(isInHouse(booking, ist("10:59", "2026-12-01")), true);
  assert.equal(isInHouse(booking, ist("11:00", "2026-12-01")), false);
  assert.equal(isInHouse({ ...booking, status: "cancelled" }, ist("12:00")), false);
});

test("the café takes orders 10 am to 9 pm IST", () => {
  assert.equal(cafeOpen(ist("09:59")), false);
  assert.equal(cafeOpen(ist("10:00")), true);
  assert.equal(cafeOpen(ist("20:59")), true);
  assert.equal(cafeOpen(ist("21:00")), false);
});

test("template parameters are nine single lines; the plain message lists every item", () => {
  const priced = priceCafeOrder(menu, [{ name: "Coffee with Milk", price: 70, qty: 3 }]);
  assert.ok(priced.ok);
  const message = { kind: "cafe" as const, booking, priced, spot: "Garden", note: "less sugar\nplease" };
  const params = villaTemplateParams(message);
  assert.equal(params.length, 9);
  assert.ok(params.every((p) => !/[\n\t]/.test(p) && p.length > 0));
  assert.equal(params[0], "CAFE SOI ORDER");
  assert.match(params[7]!, /Total ₹210/);
  assert.match(params[8]!, /3 × Coffee with Milk \(₹210\).*Garden.*less sugar please/);
  const text = villaMessageText({ ...message, note: "less sugar please" });
  assert.match(text, /• 3 × Coffee with Milk \(₹210\)/);
  assert.match(text, /Raj Kuthir villa \(Sobuj Potro\), Garden/);
});
