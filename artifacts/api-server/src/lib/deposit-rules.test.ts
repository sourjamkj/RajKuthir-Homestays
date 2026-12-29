import { test } from "node:test";
import assert from "node:assert/strict";

import { DEPOSIT_PAISE, checkinTemplateFor, depositPageOpen, depositTemplatesOn, looksLikeDepositToken, newDepositToken, refundDue, refundRowStatus, refundSplit, isRazorpayPaymentId, outsidePaymentProblem, refundNotice, existingRefund, otherRefundsPaise, settlingPayment } from "./deposit-rules.ts";

test("deposit: ₹2,500, unguessable tokens that the format check accepts", () => {
  assert.equal(DEPOSIT_PAISE, 250_000);
  const a = newDepositToken();
  assert.ok(looksLikeDepositToken(a));
  assert.notEqual(a, newDepositToken());
  assert.equal(looksLikeDepositToken("short"), false);
  assert.equal(looksLikeDepositToken("a/b".padEnd(24, "x")), false);
});

test("deposit: check-in messages use the Pay-button template only while switched on and unpaid", () => {
  assert.equal(depositTemplatesOn({}), false);
  assert.equal(depositTemplatesOn({ WHATSAPP_DEPOSIT_TEMPLATES: "on" }), true);
  assert.equal(checkinTemplateFor("checkin_reminder", false, false), "rk_checkin_reminder");
  assert.equal(checkinTemplateFor("checkin_reminder", false, true), "rk_checkin_reminder_deposit");
  assert.equal(checkinTemplateFor("checkin_welcome", false, true), "rk_checkin_welcome_deposit");
  assert.equal(checkinTemplateFor("checkin_welcome", true, true), "rk_checkin_welcome");
});

test("deposit: the page is open until check-out day, never for a cancelled stay", () => {
  assert.equal(depositPageOpen({ status: "confirmed", checkOut: "2026-12-03" }, "2026-12-03"), true);
  assert.equal(depositPageOpen({ status: "confirmed", checkOut: "2026-12-03" }, "2026-12-04"), false);
  assert.equal(depositPageOpen({ status: "cancelled", checkOut: "2026-12-10" }, "2026-12-01"), false);
});

test("settlingPayment: only an exact captured INR payment on the order settles it", () => {
  const order = { id: "order_1", amount: 250_000, currency: "INR" };
  const pay = { id: "pay_1", order_id: "order_1", amount: 250_000, currency: "INR", status: "captured" };
  assert.equal(settlingPayment(order, [pay], "order_1", 250_000)?.id, "pay_1");
  assert.equal(settlingPayment(order, [pay], "order_1", 250_000, "pay_1")?.id, "pay_1");
  assert.equal(settlingPayment(order, [pay], "order_1", 250_000, "pay_2"), null, "browser verify must match its own payment");
  assert.equal(settlingPayment(order, [{ ...pay, status: "authorized" }], "order_1", 250_000), null);
  assert.equal(settlingPayment(order, [{ ...pay, amount: 100 }], "order_1", 250_000), null);
  assert.equal(settlingPayment(order, [{ ...pay, order_id: "order_2" }], "order_1", 250_000), null);
  assert.equal(settlingPayment({ ...order, amount: 100 }, [pay], "order_1", 250_000), null);
});

test("refundDue: after check-out or cancellation, never before", () => {
  assert.equal(refundDue({ status: "confirmed", checkOut: "2026-12-05" }, new Date("2026-12-04T12:00:00+05:30")), false);
  assert.equal(refundDue({ status: "confirmed", checkOut: "2026-12-05" }, new Date("2026-12-05T10:59:00+05:30")), false, "not before the 11 am check-out");
  assert.equal(refundDue({ status: "confirmed", checkOut: "2026-12-05" }, new Date("2026-12-05T11:00:00+05:30")), true, "from 11 am on check-out day");
  assert.equal(refundDue({ status: "cancelled", checkOut: "2026-12-20" }, new Date("2026-12-04T09:00:00+05:30")), true);
});

test("refundRowStatus: only processed and failed are final", () => {
  assert.equal(refundRowStatus("processed"), "processed");
  assert.equal(refundRowStatus("failed"), "failed");
  assert.equal(refundRowStatus("pending"), "pending");
  assert.equal(refundRowStatus("created"), "pending");
});

test("existingRefund: never refund a payment twice", () => {
  const r = (id: string, amount: number, status: string, receipt: string | null = null) => ({ id, amount, status, receipt });
  assert.equal(existingRefund([r("a", 250_000, "processed")], 250_000, "row")?.id, "a", "refunded by hand for the full amount");
  assert.equal(existingRefund([r("a", 100, "pending", "row")], 250_000, "row")?.id, "a", "ours, matched on receipt");
  assert.equal(existingRefund([r("a", 250_000, "failed")], 250_000, "row"), null, "a failed refund does not count");
  assert.equal(existingRefund([r("a", 5_000, "processed", "other")], 250_000, "row"), null, "an unrelated partial refund does not count");
});

test("refundNotice: amount, transaction ID and India time from the refund; a manual one only once the owner allowed it", () => {
  const started = new Date("2026-12-24T06:00:00Z");
  const row = { method: "razorpay", notifyGuest: false, deductionPaise: 0, amountPaise: 250_000, rrn: "123456789012", providerRefundId: "rfnd_1", manualRef: null, startedAt: started, processedAt: started };
  const soon = new Date("2026-12-24T06:05:00Z");
  const later = new Date("2026-12-24T07:01:00Z");
  assert.deepEqual(refundNotice(row, soon), { params: ["2,500", "123456789012", "24 Dec 2026, 11:30 am"], waiting: false });
  assert.equal(refundNotice({ ...row, rrn: null }, soon)?.waiting, true, "the bank's number is still to come");
  assert.deepEqual(refundNotice({ ...row, rrn: null }, later), { params: ["2,500", "rfnd_1", "24 Dec 2026, 11:30 am"], waiting: false }, "an hour on, Razorpay's own id");
  const manual = { ...row, method: "manual", rrn: null, providerRefundId: null, manualRef: "UPI99" };
  assert.equal(refundNotice(manual, soon), null);
  assert.deepEqual(refundNotice({ ...manual, notifyGuest: true }, soon), { params: ["2,500", "UPI99", "24 Dec 2026, 11:30 am"], waiting: false });
  assert.equal(refundNotice({ ...row, deductionPaise: 160_000 }, later), null, "a part refund sends none");
});

test("otherRefundsPaise: a part refund already on Razorpay stops a second one", () => {
  assert.equal(otherRefundsPaise([]), 0);
  assert.equal(otherRefundsPaise([{ amount: 90_000, status: "processed" }, { amount: 10_000, status: "failed" }]), 90_000);
});

test("refundSplit: damages come off at the house-rules amount, with a reason", () => {
  assert.deepEqual(refundSplit(250_000, undefined, ""), { ok: true, refundPaise: 250_000, deductionPaise: 0, note: null });
  assert.deepEqual(refundSplit(250_000, 500, "Broken ashtray"), { ok: true, refundPaise: 200_000, deductionPaise: 50_000, note: "Broken ashtray" });
  assert.equal(refundSplit(250_000, 500, " ").ok, false, "a deduction needs a reason");
  assert.equal(refundSplit(250_000, 2500, "x").ok, false, "the whole deposit is not a refund");
  assert.equal(refundSplit(250_000, 10.5, "x").ok, false);
});

test("isRazorpayPaymentId: only real Razorpay payments refund through Razorpay", () => {
  assert.equal(isRazorpayPaymentId("pay_Nx81KdP0aZbQ1c"), true);
  assert.equal(isRazorpayPaymentId("upi_1797247224141"), false);
  assert.equal(isRazorpayPaymentId(null), false);
});

test("outsidePaymentProblem: a pay_ id counts only for a captured ₹2,500 INR payment", () => {
  assert.equal(outsidePaymentProblem({ amount: 250_000, currency: "INR", status: "captured" }, 250_000), null);
  assert.equal(outsidePaymentProblem({ amount: 250_000, currency: "INR", status: "refunded" }, 250_000), null, "already refunded in the dashboard still records, then adopts");
  assert.match(outsidePaymentProblem({ amount: 250_000, currency: "INR", status: "failed" }, 250_000) ?? "", /failed/);
  assert.match(outsidePaymentProblem({ amount: 303_600, currency: "INR", status: "captured" }, 250_000) ?? "", /3,036/);
});

test("the check-in welcome goes only for a deposit recorded as paid before check-out day (India)", async () => {
  const { welcomeAllowedForDeposit } = await import("./deposit-rules.ts");
  assert.equal(welcomeAllowedForDeposit(new Date("2026-12-12T09:20:00Z"), "2026-12-14"), true, "paid on check-in day");
  assert.equal(welcomeAllowedForDeposit(new Date("2026-12-13T18:29:00Z"), "2026-12-14"), true, "11:59 PM IST the night before");
  assert.equal(welcomeAllowedForDeposit(new Date("2026-12-13T18:31:00Z"), "2026-12-14"), false, "12:01 AM IST on check-out day");
  assert.equal(welcomeAllowedForDeposit(new Date("2026-12-14T12:26:00Z"), "2026-12-14"), false, "recorded late on check-out day, as Arpita's was");
  assert.equal(welcomeAllowedForDeposit(new Date("2026-12-20T10:00:00Z"), "2026-12-14"), false, "a payment email read after the stay");
});
