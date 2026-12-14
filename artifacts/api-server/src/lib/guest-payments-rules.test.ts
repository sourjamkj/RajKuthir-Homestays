import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import { bookingReferenceIn, capturedFromWebhook, ledgerView, parseRecordInput, razorpayWebhookValid } from "./guest-payments-rules.ts";

const today = "2026-12-14";

test("record input takes whole rupees with commas and rejects the rest", () => {
  const ok = parseRecordInput({ amountRupees: "3,900", method: "upi", reference: " 412345678901 ", paidOn: "2026-12-13" }, today);
  assert.deepEqual(ok, { ok: true, value: { amountPaise: 390_000, method: "upi", reference: "412345678901", paidOn: "2026-12-13" } });
  assert.equal(parseRecordInput({ amountRupees: 0, method: "upi" }, today).ok, false);
  assert.equal(parseRecordInput({ amountRupees: 12.5, method: "upi" }, today).ok, false);
  assert.equal(parseRecordInput({ amountRupees: 100, method: "paypal" }, today).ok, false);
  assert.equal(parseRecordInput({ amountRupees: 100, method: "cash", paidOn: "2026-12-15" }, today).ok, false);
  assert.equal(parseRecordInput({ amountRupees: 100_000_000, method: "cash" }, today).ok, false);
});

test("a missing date means today", () => {
  const r = parseRecordInput({ amountRupees: 500, method: "cash" }, today);
  assert.ok(r.ok && r.value.paidOn === today && r.value.reference === null);
});

test("webhook signature is hex HMAC-SHA256 of the raw body", () => {
  const body = Buffer.from('{"event":"payment.captured"}');
  const sig = createHmac("sha256", "s3cret").update(body).digest("hex");
  assert.equal(razorpayWebhookValid(body, sig, "s3cret"), true);
  assert.equal(razorpayWebhookValid(body, sig, "other"), false);
  assert.equal(razorpayWebhookValid(body, sig.slice(2), "s3cret"), false);
  assert.equal(razorpayWebhookValid(undefined, sig, "s3cret"), false);
});

test("only a captured INR payment is read from the webhook", () => {
  const entity = {
    id: "pay_Abc123", order_id: "order_X", amount: 250_000, currency: "INR", contact: "+919051000237",
    description: "Stay RK-19DEC-7K4MQ", notes: { guest: "Ritika" }, created_at: 1_765_700_000,
  };
  const p = capturedFromWebhook({ event: "payment.captured", payload: { payment: { entity } } });
  assert.equal(p?.paymentId, "pay_Abc123");
  assert.equal(p?.contact, "9051000237");
  assert.equal(p?.amountPaise, 250_000);
  assert.match(p!.text, /RK-19DEC-7K4MQ/);
  assert.equal(capturedFromWebhook({ event: "payment.failed", payload: { payment: { entity } } }), null);
  assert.equal(capturedFromWebhook({ event: "payment.captured", payload: { payment: { entity: { ...entity, currency: "USD" } } } }), null);
});

test("booking reference is found in free text and upper-cased", () => {
  assert.equal(bookingReferenceIn("advance for rk-19dec-7k4mq thanks"), "RK-19DEC-7K4MQ");
  assert.equal(bookingReferenceIn("RK-19DEC-7K4M"), null);
  assert.equal(bookingReferenceIn("no ref here"), null);
});

test("ledger shows money recorded before the ledger as one earlier line", () => {
  const rows = [{ id: "a", amountPaise: 100_000, method: "upi", reference: null, paidOn: "2026-12-10", source: "owner" }];
  assert.deepEqual(ledgerView(300_000, rows), { rows, earlierPaise: 200_000, receivedPaise: 300_000 });
  assert.equal(ledgerView(null, rows).earlierPaise, 0);
  assert.equal(ledgerView(null, rows).receivedPaise, 100_000);
});
