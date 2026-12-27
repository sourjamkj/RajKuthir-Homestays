import { logger } from "./logger";
import { SITE_ORIGIN } from "./seo";
import { findById, getBookPaySettings, logPaymentEvent, type RequestWithEnquiry } from "./book-pay-repo";
import { confirmPaymentRequest } from "./book-pay-confirm";
import { ownerOnlinePaymentAlert } from "./book-pay-messages";
import { notifyOwner } from "./owner-alerts";
import { partyText, stayText } from "./owner-alert-rules";
import { holdBlocks } from "./book-pay-rules";
import { normaliseMobile } from "./phone";
import {
  cashfreeConfig,
  createOrder,
  createRefund,
  getOrder,
  getOrderPayments,
  getRefund,
} from "./cashfree-client";
import {
  checkoutCharge,
  checkoutWindow,
  convenienceFeePaise,
  istIso,
  refundableBase,
  type CheckoutMethod,
  methodLabel,
  orderIdFor,
  paiseFromRupees,
  refundIdFor,
  refundProblem,
  refundablePaise,
  rupeesFromPaise,
  settlementFor,
  successfulPayment,
  type CashfreeEnv,
} from "./cashfree-rules";
import {
  claimPaid,
  findOrder,
  insertOrder,
  insertRefund,
  markRequestPaidOnline,
  markSettled,
  nextAttempt,
  ordersToReconcile,
  paidOrderFor,
  pendingRefunds,
  refundsFor,
  setOrderStatus,
  stretchHold,
  updateRefund,
} from "./cashfree-repo";
import {
  createRazorpayOrder,
  createRazorpayRefund,
  getRazorpayOrder,
  getRazorpayOrderPayments,
  getRazorpayRefund,
  razorpayConfig,
} from "./razorpay";
import { capturedPayment, isRazorpayOrderId, refundStatusFrom } from "./razorpay-rules";

/**
 * Online payment of a Book & Pay advance, end to end:
 *
 *   startCheckout   guest presses "Pay online" → a Cashfree order + session
 *   settleOrder     webhook, return page or reconciler: ask Cashfree what
 *                   happened; if PAID for the right amount, make the booking
 *   refund          owner refunds from the console
 *
 * Cashfree's word is only ever taken from Cashfree's own API, fetched with
 * our secret key. A webhook or a return URL is a nudge to go and ask, never
 * proof of payment on its own.
 */

/** Razorpay, when its keys are set, replaces Cashfree for new checkouts. */
export function onlinePaymentMode(): CashfreeEnv | null {
  return razorpayConfig()?.env ?? cashfreeConfig()?.env ?? null;
}

/** Which gateway took a payment, for logs and owner alerts. */
function gatewayOf(paymentId: string | null): string {
  return paymentId?.startsWith("pay_") ? "Razorpay" : "Cashfree";
}

export type CheckoutResult =
  | {
      ok: true;
      paymentSessionId: string;
      orderId: string;
      mode: CashfreeEnv;
      feePaise: number;
      amountPaise: number;
      /** Set for Razorpay: what the browser needs to open the checkout modal. */
      razorpay?: {
        keyId: string;
        orderId: string;
        method: CheckoutMethod | null;
        /** The guest's own details, so Razorpay does not ask for them again. */
        prefill: { name: string; contact: string; email?: string };
      };
    }
  | { ok: false; status: number; error: string };

/** The card / net banking convenience fee this request would carry now (0 when off). */
export async function cardFeeFor(advancePaise: number): Promise<{ feePaise: number; percent: number }> {
  const { cardFeePercent } = await getBookPaySettings();
  return { feePaise: convenienceFeePaise(advancePaise, cardFeePercent), percent: cardFeePercent };
}

/**
 * Opens a Cashfree checkout. `method` is the guest's choice when a
 * convenience fee is configured: "upi" (free) or "card" (cards and net
 * banking, plus the fee). With no fee, one checkout offers every method.
 */
export async function startCheckout(
  found: RequestWithEnquiry,
  method: CheckoutMethod | null = null,
  now = new Date(),
): Promise<CheckoutResult> {
  const config = cashfreeConfig();
  const rzp = razorpayConfig();
  if (!config && !rzp) return { ok: false, status: 503, error: "Online payment is not switched on yet. Please pay by UPI below." };

  const { request, enquiry } = found;
  if (request.advancePaise <= 0) return { ok: false, status: 400, error: "There is nothing to pay on this booking." };
  if (request.status !== "awaiting_payment" || !holdBlocks(request, now)) {
    return { ok: false, status: 410, error: "This booking is no longer waiting for payment. Please refresh the page." };
  }

  const phone = normaliseMobile(enquiry.phone ?? "");
  if (!phone) return { ok: false, status: 400, error: "We need a valid mobile number on the booking to take an online payment. Please call us." };

  // Never send the guest into a checkout that outlives their hold. Cashfree orders need 20 minutes,
  // so its hold stretches; Razorpay's checkout closes itself when the hold ends (Pay.tsx `timeout`).
  const window = rzp ? { orderExpiresAt: request.holdExpiresAt, holdExpiresAt: request.holdExpiresAt } : checkoutWindow(request.holdExpiresAt, now);
  if (window.holdExpiresAt.getTime() > request.holdExpiresAt.getTime()) {
    const stretched = await stretchHold(request.id, window.holdExpiresAt, now);
    if (!stretched) return { ok: false, status: 410, error: "This hold has just expired. Please start the booking again." };
  }

  // The fee is worked out here, from the owner's setting and the advance the
  // server stored — never from anything the browser sent.
  const { cardFeePercent } = await getBookPaySettings();
  const charge = checkoutCharge(request.advancePaise, cardFeePercent, method);

  const attempt = await nextAttempt(request.id);
  const orderId = orderIdFor(request.reference, attempt);
  const digits = phone.replace(/\D/g, "").slice(-10);
  const note =
    `Advance ${request.reference} ${enquiry.checkIn ?? ""} to ${enquiry.checkOut ?? ""}` +
    (charge.feePaise ? ` + convenience fee ${rupeesFromPaise(charge.feePaise)}` : "");

  if (rzp) {
    const order = await createRazorpayOrder(rzp, {
      amountPaise: charge.totalPaise,
      receipt: orderId,
      notes: { reference: request.reference, note },
    });
    await insertOrder({
      paymentRequestId: request.id,
      orderId,
      cfOrderId: order.id,
      amountPaise: charge.totalPaise,
      feePaise: charge.feePaise,
      expiresAt: window.orderExpiresAt,
    });
    await logPaymentEvent(request.id, "online_checkout", `Razorpay order ${order.id} (${orderId})` + (charge.feePaise ? ` (card/net banking, convenience fee ₹${rupeesFromPaise(charge.feePaise)})` : ""));
    return {
      ok: true,
      paymentSessionId: "",
      orderId,
      mode: rzp.env,
      feePaise: charge.feePaise,
      amountPaise: charge.totalPaise,
      razorpay: {
        keyId: rzp.keyId,
        orderId: order.id,
        method: charge.feePaise ? method : null,
        prefill: { name: enquiry.name.slice(0, 100), contact: `+91${digits}`, ...(enquiry.email ? { email: enquiry.email } : {}) },
      },
    };
  }

  const created = await createOrder(config!, {
    orderId,
    amountRupees: rupeesFromPaise(charge.totalPaise),
    paymentMethods: charge.methods,
    customer: {
      id: `guest_${request.id.replace(/-/g, "").slice(0, 24)}`,
      name: enquiry.name.slice(0, 100),
      phone: digits,
      email: enquiry.email,
    },
    returnUrl: `${SITE_ORIGIN}/pay?order_id={order_id}`,
    notifyUrl: `${SITE_ORIGIN}/api/book/cashfree/webhook`,
    expiresAtIso: istIso(window.orderExpiresAt),
    note,
    tags: { reference: request.reference },
  });

  await insertOrder({
    paymentRequestId: request.id,
    orderId,
    cfOrderId: created.cf_order_id != null ? String(created.cf_order_id) : null,
    amountPaise: charge.totalPaise,
    feePaise: charge.feePaise,
    expiresAt: window.orderExpiresAt,
  });
  await logPaymentEvent(
    request.id,
    "online_checkout",
    `Cashfree order ${orderId}` + (charge.feePaise ? ` (card/net banking, convenience fee ₹${rupeesFromPaise(charge.feePaise)})` : ""),
  );

  return {
    ok: true,
    paymentSessionId: created.payment_session_id,
    orderId,
    mode: config!.env,
    feePaise: charge.feePaise,
    amountPaise: charge.totalPaise,
  };
}

export type SettleResult = {
  status: "unknown" | "pending" | "paid" | "closed" | "mismatch";
  /** True when this call (not an earlier one) made the booking. */
  confirmedNow?: boolean;
  paymentRequestId?: string;
};

/**
 * Asks Cashfree about one order and acts on the answer. Safe to call any
 * number of times from any number of places: claimPaid lets exactly one
 * caller go on to confirm.
 */
export async function settleOrder(orderId: string, source: string, now = new Date()): Promise<SettleResult> {
  const config = cashfreeConfig();
  const rzp = razorpayConfig();
  const row = await findOrder(orderId);
  const isRzp = isRazorpayOrderId(row?.cfOrderId);
  if (!row || (isRzp ? !rzp : !config)) return { status: "unknown" };

  // Paid earlier but the booking step never finished (crash, deploy): finish it.
  if (row.status === "PAID") {
    if (!row.settledAt) await finishPaid(row.id, row.paymentRequestId, row.amountPaise, row.paymentGroup, row.cfPaymentId, `${source} (retry)`);
    return { status: "paid", paymentRequestId: row.paymentRequestId };
  }

  // Razorpay's order answered in Cashfree's words, so everything below is shared.
  const order = isRzp
    ? await getRazorpayOrder(rzp!, row.cfOrderId!).then((o) => ({
        ...o,
        order_status: o.status === "paid" ? "PAID" : "ACTIVE",
        order_amount: o.amount_paid / 100,
      }))
    : await getOrder(config!, orderId);
  const outcome = settlementFor(order, row.amountPaise);

  if (outcome.kind === "pending") return { status: "pending", paymentRequestId: row.paymentRequestId };

  if (outcome.kind === "closed") {
    await setOrderStatus(orderId, outcome.status, now);
    return { status: "closed", paymentRequestId: row.paymentRequestId };
  }

  const payment = isRzp
    ? capturedPayment(await getRazorpayOrderPayments(rzp!, row.cfOrderId!).catch(() => []))
    : successfulPayment(await getOrderPayments(config!, orderId).catch(() => []));
  const claimed = await claimPaid(orderId, payment, { order, payment }, now);
  if (!claimed) return { status: "paid", paymentRequestId: row.paymentRequestId };

  if (outcome.kind === "amount_mismatch") {
    const problem = `${isRzp ? "Razorpay" : "Cashfree"} reports ₹${((outcome.gotPaise ?? 0) / 100).toFixed(2)} paid, but the advance was ₹${(outcome.expectedPaise / 100).toFixed(2)}.`;
    logger.error({ orderId, expected: outcome.expectedPaise, got: outcome.gotPaise }, "Cashfree amount mismatch");
    await markRequestPaidOnline(row.paymentRequestId, now);
    await logPaymentEvent(row.paymentRequestId, "paid_online", `${isRzp ? "Razorpay" : "Cashfree"} ${orderId}: amount mismatch`);
    await markSettled(claimed.id, problem, now);
    await alertOwner(row.paymentRequestId, claimed.amountPaise, claimed.paymentGroup, claimed.cfPaymentId, false, problem);
    return { status: "mismatch", paymentRequestId: row.paymentRequestId };
  }

  const confirmedNow = await finishPaid(
    claimed.id,
    row.paymentRequestId,
    row.amountPaise,
    claimed.paymentGroup,
    claimed.cfPaymentId,
    source,
  );
  return { status: "paid", confirmedNow, paymentRequestId: row.paymentRequestId };
}

/** Records the payment on the request and makes the booking. Returns whether it was made. */
async function finishPaid(
  gatewayOrderId: string,
  paymentRequestId: string,
  amountPaise: number,
  paymentGroup: string | null,
  cfPaymentId: string | null,
  source: string,
): Promise<boolean> {
  const method = methodLabel(paymentGroup);
  await markRequestPaidOnline(paymentRequestId);
  await logPaymentEvent(paymentRequestId, "paid_online", `${method} via ${gatewayOf(cfPaymentId)}${cfPaymentId ? ` (payment ${cfPaymentId})` : ""}, seen by ${source}`);

  const found = await findById(paymentRequestId);
  if (!found) {
    await markSettled(gatewayOrderId, "Payment request no longer exists");
    return false;
  }

  if (found.request.status === "confirmed") {
    await markSettled(gatewayOrderId, "Already confirmed");
    return false;
  }

  try {
    const outcome = await confirmPaymentRequest(found, { eventDetail: `paid online (${method})` });
    if (outcome.ok) {
      await markSettled(gatewayOrderId, `Booked ${outcome.body.booking.reference}; confirmation: ${outcome.body.deliverySummary}`);
      await alertOwner(
        paymentRequestId,
        amountPaise,
        paymentGroup,
        cfPaymentId,
        true,
        outcome.body.confirmationDelivered
          ? null
          : `Booked, but the confirmation PDF did not reach the guest (${outcome.body.deliverySummary}). Tap Share on the Confirmation PDF in Guests.`,
      );
      logger.info({ paymentRequestId }, "Book & Pay confirmed automatically after online payment");
      return true;
    }
    const problem = String(outcome.body["error"] ?? "The booking could not be made automatically.");
    await markSettled(gatewayOrderId, problem);
    await alertOwner(paymentRequestId, amountPaise, paymentGroup, cfPaymentId, false, problem);
    return false;
  } catch (error) {
    // Left unsettled on purpose: the reconciler tries again in a few minutes.
    logger.error({ err: error, paymentRequestId }, "Automatic confirmation after online payment failed");
    return false;
  }
}

async function alertOwner(
  paymentRequestId: string,
  amountPaise: number,
  paymentGroup: string | null,
  cfPaymentId: string | null,
  confirmed: boolean,
  problem: string | null,
): Promise<void> {
  try {
    const found = await findById(paymentRequestId);
    if (!found) return;
    const paidOrder = await paidOrderFor(paymentRequestId).catch(() => null);
    const party = partyText(found.enquiry.adults, found.enquiry.children);
    const alert = ownerOnlinePaymentAlert({
      party,
      guestName: found.enquiry.name,
      guestPhone: found.enquiry.phone,
      reference: found.request.reference,
      checkIn: found.enquiry.checkIn,
      checkOut: found.enquiry.checkOut,
      amountPaise,
      method: methodLabel(paymentGroup),
      cfPaymentId,
      confirmed,
      problem,
      adminUrl: `${SITE_ORIGIN}/admin/guests#payments`,
      feePaise: paidOrder?.feePaise ?? 0,
    });
    // One place for owner alerts: the app's list, a push to the phone, and the
    // email (if email is on for "payment" alerts in Settings).
    await notifyOwner({
      event: "payment_submitted",
      title: confirmed
        ? `Paid online and booked: ${found.enquiry.name}`
        : `Paid online, needs your check: ${found.enquiry.name}`,
      body: `₹${(amountPaise / 100).toLocaleString("en-IN")} · ${methodLabel(paymentGroup)} · ${stayText(found.enquiry.checkIn, found.enquiry.checkOut)} · ${party} · ${found.request.reference}${problem ? ` · ${problem}` : ""}`,
      href: `/admin/guests#payment-${paymentRequestId}`,
      dedupeKey: `online-paid:${paymentRequestId}:${cfPaymentId ?? "?"}`,
      email: { subject: alert.subject, text: alert.text },
    });
    // notifyOwner routes this alert to the private Telegram owner chat and owner app.
  } catch (error) {
    logger.error({ err: error, paymentRequestId }, "Could not alert the owner about an online payment");
  }
}

/* ------------------------------ reconcile ------------------------------ */

let reconciling = false;

/**
 * Every few minutes: ask Cashfree about open orders (in case a webhook never
 * arrived), finish any paid order whose booking step was interrupted, and
 * refresh pending refunds. Never throws.
 */
export async function reconcileOnlinePayments(now = new Date()): Promise<void> {
  if (reconciling || !onlinePaymentMode()) return;
  reconciling = true;
  try {
    for (const order of await ordersToReconcile(now)) {
      try {
        const result = await settleOrder(order.orderId, "reconciler", now);
        // Past its expiry and still unpaid at Cashfree: stop asking.
        if (result.status === "pending" && order.expiresAt.getTime() + 30 * 60_000 < now.getTime()) {
          await setOrderStatus(order.orderId, "EXPIRED", now);
        }
      } catch (error) {
        logger.warn({ err: error, orderId: order.orderId }, "Could not reconcile a Cashfree order");
      }
    }

    const config = cashfreeConfig();
    const rzp = razorpayConfig();
    for (const refund of await pendingRefunds()) {
      try {
        if (refund.cfRefundId?.startsWith("rfnd_")) {
          if (!rzp) continue;
          const fresh = await getRazorpayRefund(rzp, refund.cfRefundId);
          const status = refundStatusFrom(fresh.status);
          if (status !== refund.status) await updateRefund(refund.refundId, status, fresh, now);
          continue;
        }
        if (!config) continue;
        const fresh = await getRefund(config, refund.orderId, refund.refundId);
        if (fresh.refund_status !== refund.status) await updateRefund(refund.refundId, fresh.refund_status, fresh, now);
      } catch (error) {
        logger.warn({ err: error, refundId: refund.refundId }, "Could not refresh a Cashfree refund");
      }
    }
  } catch (error) {
    logger.error({ err: error }, "Online payment reconciliation failed");
  } finally {
    reconciling = false;
  }
}

/* ------------------------------- refunds ------------------------------- */

export type RefundOutcome = { ok: true; refundId: string; status: string } | { ok: false; status: number; error: string };

export async function refundOnline(paymentRequestId: string, amountPaise: unknown, note: string | null): Promise<RefundOutcome> {
  const found = await findById(paymentRequestId);
  const order = await paidOrderFor(paymentRequestId);
  if (!found || !order) return { ok: false, status: 404, error: "There is no online payment on this booking to refund." };

  const isRzp = isRazorpayOrderId(order.cfOrderId);
  const config = cashfreeConfig();
  const rzp = razorpayConfig();
  if (isRzp ? !rzp || !order.cfPaymentId : !config) {
    return { ok: false, status: 503, error: `${isRzp ? "Razorpay" : "Cashfree"} is not configured.` };
  }

  const existing = await refundsFor(order.id);
  // The convenience fee is not refundable (Cancellation & Refund Policy).
  const refundable = refundablePaise(refundableBase(order), existing);
  const problem = refundProblem(amountPaise, refundable);
  if (problem) return { ok: false, status: 400, error: problem };

  const amount = amountPaise as number;
  const refundId = refundIdFor(found.request.reference, existing.length + 1);

  if (isRzp) {
    const made = await createRazorpayRefund(rzp!, order.cfPaymentId!, { amountPaise: amount, receipt: refundId, note: note || `Refund ${found.request.reference}` });
    const status = refundStatusFrom(made.status);
    await insertRefund({ gatewayOrderId: order.id, refundId, cfRefundId: made.id, amountPaise: made.amount ?? amount, status, note, raw: made });
    await logPaymentEvent(paymentRequestId, "refund", `₹${(amount / 100).toFixed(2)} via Razorpay (${refundId})${note ? `: ${note}` : ""}`);
    return { ok: true, refundId, status };
  }

  const result = await createRefund(config!, {
    orderId: order.orderId,
    refundId,
    amountRupees: rupeesFromPaise(amount),
    note: note || `Refund ${found.request.reference}`,
  });

  await insertRefund({
    gatewayOrderId: order.id,
    refundId,
    cfRefundId: result.cf_refund_id != null ? String(result.cf_refund_id) : null,
    amountPaise: paiseFromRupees(result.refund_amount) ?? amount,
    status: result.refund_status ?? "PENDING",
    note,
    raw: result,
  });
  await logPaymentEvent(paymentRequestId, "refund", `₹${(amount / 100).toFixed(2)} via Cashfree (${refundId})${note ? `: ${note}` : ""}`);
  return { ok: true, refundId, status: result.refund_status ?? "PENDING" };
}
