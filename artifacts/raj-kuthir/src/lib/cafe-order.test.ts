import { test } from "node:test";
import assert from "node:assert/strict";

import { cafeOpenAt, orderLink, orderMessage, orderTotal } from "./cafe-order.ts";

const lines = [
  { name: "Luchi Combo", price: 100, qty: 2 },
  { name: "Coffee with Milk", price: 70, qty: 1 },
];
const details = { name: " Partha ", reference: "RK-01DEC-XWS7R", bungalow: " 148 (Raj Kuthir, Sobuj Potro) ", note: "less spicy" };

test("the message lists every item, the total, name, booking ID and bungalow", () => {
  assert.equal(orderTotal(lines), 270);
  assert.equal(
    orderMessage(lines, details),
    "Cafe Soi order\nName: Partha\nBooking ID: RK-01DEC-XWS7R\nBungalow: 148 (Raj Kuthir, Sobuj Potro)\n\n• 2 × Luchi Combo – ₹200\n• 1 × Coffee with Milk – ₹70\n\nTotal: ₹270\nNote: less spicy",
  );
  assert.doesNotMatch(orderMessage(lines, { ...details, note: "  " }), /Note:/);
});

test("the link goes to the café's number with the order encoded", () => {
  const link = orderLink("+91 98308 36670", lines, details);
  assert.ok(link.startsWith("https://wa.me/919830836670?text="));
  assert.equal(decodeURIComponent(link.split("text=")[1]!), orderMessage(lines, details));
});

test("orders are taken 10 am to 9 pm India time", () => {
  const at = (hhmm: string) => new Date(`2026-11-30T${hhmm}:00+05:30`);
  assert.equal(cafeOpenAt(at("09:59")), false);
  assert.equal(cafeOpenAt(at("10:00")), true);
  assert.equal(cafeOpenAt(at("20:59")), true);
  assert.equal(cafeOpenAt(at("21:00")), false);
});
