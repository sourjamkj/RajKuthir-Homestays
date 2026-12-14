import test from "node:test";
import assert from "node:assert/strict";
import { depositCard, depositNote, depositPaymentProblem, screenshotAmountProblem, upiPaymentFor } from "./deposit-claim-rules.ts";

const now = new Date("2026-12-14T12:00:00Z");
const ok = { id: "pay_Nx81KdP0aZbQ1c", amount: 250_000, currency: "INR", status: "captured", amount_refunded: 0, contact: "+919876543210", created_at: now.getTime() / 1000 - 3600 };
const opts = { depositPaise: 250_000, guestPhone: "919876543210", now };

test("a captured ₹2,500 payment from the guest's own number is the deposit", () => {
  assert.equal(depositPaymentProblem(ok, opts), null);
  assert.equal(depositPaymentProblem({ ...ok, contact: null }, opts), null);
});

test("anything else waits for the owner", () => {
  assert.match(depositPaymentProblem({ ...ok, status: "authorized" }, opts)!, /not captured/);
  assert.match(depositPaymentProblem({ ...ok, status: "refunded" }, opts)!, /refunded|not captured/);
  assert.match(depositPaymentProblem({ ...ok, amount_refunded: 250_000 }, opts)!, /refunded/);
  assert.match(depositPaymentProblem({ ...ok, amount: 100_000 }, opts)!, /₹1,000/);
  assert.match(depositPaymentProblem({ ...ok, created_at: now.getTime() / 1000 - 40 * 86_400 }, opts)!, /30 days/);
  assert.match(depositPaymentProblem({ ...ok, contact: "+919000000000" }, opts)!, /different mobile/);
});

test("a UPI reference matches only a UPI payment with that bank reference", () => {
  const upi = { ...ok, method: "upi", acquirer_data: { rrn: "434512345678" } };
  assert.equal(upiPaymentFor([{ ...ok, method: "card" }, upi], "434512345678")?.id, ok.id);
  assert.equal(upiPaymentFor([upi], "434512345679"), null);
  assert.equal(upiPaymentFor([{ ...upi, method: "card" }], "434512345678"), null);
});

test("a screenshot showing another amount is not the deposit", () => {
  assert.equal(screenshotAmountProblem(2500, 250_000), null);
  assert.equal(screenshotAmountProblem(null, 250_000), null);
  assert.match(screenshotAmountProblem(2000, 250_000)!, /₹2,000/);
});

test("Hermes is never told to hand off, and only a confirmed payment is called confirmed", () => {
  for (const o of [{ kind: "confirmed", paymentId: ok.id }, { kind: "already_paid" }, { kind: "claimed", reason: "x" }] as const) {
    assert.match(depositNote(o), /Do not hand off/);
  }
  assert.match(depositNote({ kind: "claimed", reason: "x" }), /do not share Wi-Fi/);
  assert.doesNotMatch(depositNote({ kind: "claimed", reason: "x" }), /deposit is confirmed/);
});

test("the owner card never carries the full reference", () => {
  const stay = { guestName: "Asha", reference: "RK-20DEC-ABCDE", checkIn: "2026-12-20" };
  const confirmed = depositCard({ kind: "confirmed", paymentId: ok.id }, stay, "aZbQ")!;
  assert.match(confirmed.title, /confirmed: Asha/);
  assert.doesNotMatch(confirmed.body, /pay_Nx81/);
  assert.match(confirmed.body, /ending Q1c|ending 1c|ending/);
  const claimed = depositCard({ kind: "claimed", reason: "Razorpay has no such payment" }, stay, "5678")!;
  assert.match(claimed.body, /Wi-Fi and contacts are held/);
  assert.equal(depositCard({ kind: "already_paid" }, stay, null), null);
});
