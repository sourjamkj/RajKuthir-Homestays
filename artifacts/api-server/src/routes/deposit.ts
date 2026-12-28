import { Router, type IRouter } from "express";
import QRCode from "qrcode";
import { pool } from "@workspace/db";

import { upiIntentUrl } from "../lib/book-pay-rules";
import { DEPOSIT_PAISE, depositPageOpen, existingRefund, isRazorpayPaymentId, otherRefundsPaise, outsidePaymentProblem, looksLikeDepositToken, refundDue, refundRowStatus, refundSplit, settlingPayment } from "../lib/deposit-rules";
import {
  allowManualRefundNotice,
  claimDepositRefunds,
  depositByToken,
  depositOrderForToken,
  depositTokenFor,
  dueDeposits,
  finishDepositRefund,
  finishManualRefund,
  markDepositPaid,
  openDepositOrder,
  recordDepositOrder,
  recordOutsideDepositPayment,
} from "../lib/deposit-repo";
import { requireAdmin } from "../lib/admin-auth";
import { guestTier } from "../lib/booking-flow-rules";
import { getGuestInfo } from "../lib/guest-info-repo";
import { caretakerWhatsappNumber, ownerWhatsappNumber } from "../lib/owner-settings-state";
import { stayPack, wifiMissingAlert } from "../lib/stay-pack-rules";
import { wifiQrSvg } from "../lib/wifi-qr";
import { depositPaidProblem, parseDepositPaidCommand } from "../lib/deposit-paid-command-rules";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { lookupBooking, todayInIndia } from "../lib/guest-lookup";
import { createLimiter } from "../lib/rate-limit";
import { letPhoneIn, openingLink, phoneIsIn, useKey } from "../lib/stay-lock";
import { stayDevice } from "../lib/stay-device";
import { STAY_COOKIE, secretFrom } from "../lib/stay-lock-rules";
import { logger } from "../lib/logger";
import { notifyOwner } from "../lib/owner-alerts";
import { sosAlert } from "../lib/sos-rules";
import {
  RazorpayError,
  createRazorpayOrder,
  createRazorpayRefund,
  getRazorpayOrder,
  getRazorpayOrderPayments,
  getRazorpayPaymentRefunds,
  getRazorpayPayment,
  getRazorpayRefund,
  razorpayConfig,
} from "../lib/razorpay";
import { razorpaySignatureValid } from "../lib/razorpay-rules";
import { upiDetails } from "../lib/whatsapp-templates";
import { balanceOnlineLink, balancePaymentFor } from "../lib/balance-payment";
import { confirmationBalance } from "../lib/invoices";
import { runNotifications } from "../lib/notifications";
import { testStayIds } from "../lib/test-stay-filter";
import { refundNeedsOwner } from "../lib/test-stay-rules";
import { isWhatsappConfigured } from "../lib/whatsapp-client";

/**
 * The guest's security-deposit page (/deposit/:token, the path Meta's URL
 * button builds; the page then moves the token into the fragment and sends it
 * to these routes in the POST body, never in an API path): ₹2,500 by Razorpay,
 * or the UPI QR when Razorpay isn't configured. Paid only on Razorpay's own
 * word: signature check, then the order is fetched from Razorpay.
 */

const router: IRouter = Router();

const firstName = (name: string | null) => (name ?? "").trim().split(/\s+/)[0] || "there";

async function openDeposit(token: unknown) {
  if (!looksLikeDepositToken(token)) return null;
  const deposit = await depositByToken(token);
  return deposit && depositPageOpen(deposit, todayInIndia()) ? deposit : null;
}

const inHouse = (d: { status: string; checkIn: string; checkOut: string; paidAt: Date | null }) =>
  guestTier({ status: d.status, checkIn: d.checkIn, checkOut: d.checkOut, depositPaid: d.paidAt !== null }, new Date()) === "in_house";

const unlockLimiter = createLimiter(20, 15 * 60 * 1000); // a whole group may share the villa's connection

/** Lets this phone in: by the key in the button we sent on WhatsApp, or by the booking ID and mobile number. */
router.post("/deposit/unlock", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (unlockLimiter(req.ip ?? "unknown")) {
    res.status(429).json({ error: "Too many tries just now. Please wait 15 minutes, or message us on WhatsApp." });
    return;
  }
  try {
    const deposit = await openDeposit(req.body?.token);
    if (!deposit || !inHouse(deposit)) {
      res.status(404).json({ error: "This stay page isn't open just now. Please message us on WhatsApp." });
      return;
    }
    if (req.body?.key !== undefined) {
      const key = secretFrom(req.body.key);
      if (!key || !(await useKey(deposit.bookingId, key))) {
        res.status(403).json({ error: "That button has been used already. Tap below for a new one." });
        return;
      }
      await letPhoneIn(deposit.bookingId, stayDevice(req, res, deposit.checkOut));
      res.json({ ok: true });
      return;
    }
    const { reference, phone } = req.body ?? {};
    const found = await lookupBooking(typeof reference === "string" ? reference : "", typeof phone === "string" ? phone : "");
    if (!found.ok || !found.phoneOnFile || found.bookingId !== deposit.bookingId) {
      res.status(403).json({ error: "That booking ID and mobile number don't match this stay. Use the number you booked with." });
      return;
    }
    await letPhoneIn(deposit.bookingId, stayDevice(req, res, deposit.checkOut));
    res.json({ ok: true });
  } catch (error) {
    logger.error({ err: error }, "Stay page unlock failed");
    res.status(500).json({ error: "Could not check that just now. Please try again." });
  }
});

/** The console's "Let them in", for a guest whose number changed: a stay page link for the owner to send, which opens on one phone. */
router.post("/admin/bookings/:bookingId/stay-link", requireAdmin, async (req, res) => {
  const bookingId = typeof req.params.bookingId === "string" ? req.params.bookingId : "";
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) {
    res.status(400).json({ error: "Invalid booking." });
    return;
  }
  try {
    const deposit = await depositTokenFor(bookingId);
    if (!deposit?.paid) {
      res.status(409).json({ error: "The deposit isn't paid yet, so the stay page is still closed." });
      return;
    }
    res.json({ url: await openingLink(bookingId, deposit.token) });
  } catch (error) {
    logger.error({ err: error }, "Stay page link failed");
    res.status(500).json({ error: "Could not make a link just now. Please try again." });
  }
});

/** The stay page's SOS button: alerts the owner at once, every time (urgent, through quiet hours). */
router.post("/deposit/sos", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const deposit = await openDeposit(req.body?.token);
    if (!deposit || !inHouse(deposit)) {
      res.status(404).json({ error: "This link isn't active just now. Please call 112 in an emergency." });
      return;
    }
    const alert = sosAlert(deposit, new Date());
    await notifyOwner({ event: "guest_sos", ...alert, href: "/admin/guests", urgent: true, email: { subject: alert.title, text: alert.body } });
    res.json({ ok: true });
  } catch (error) {
    logger.error({ err: error }, "SOS alert failed");
    res.status(500).json({ error: "Could not alert the host just now. Please call them or 112." });
  }
});

router.post("/deposit/view", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const deposit = await openDeposit(req.body?.token);
    if (!deposit) {
      res.status(404).json({ error: "This deposit link has expired or is not valid. Please message us on WhatsApp." });
      return;
    }
    const upi = deposit.paidAt ? null : upiDetails();
    const upiUrl = upi
      ? upiIntentUrl({ upiId: upi.id, payeeName: upi.name, amountPaise: deposit.amountPaise, note: `Deposit ${deposit.reference ?? ""}`.trim() })
      : null;
    // Owner's step 8: once paid, this same link carries the Wi-Fi, contacts and arrival
    // notes, from check-in day until the 11 am check-out, then they are gone.
    // …and only on a phone that has passed the lock.
    const staying = inHouse(deposit);
    const open = staying && (await phoneIsIn(deposit.bookingId, secretFrom(req.cookies?.[STAY_COOKIE])));
    const pack = open ? stayPack(await getGuestInfo(), { host: ownerWhatsappNumber(), caretaker: caretakerWhatsappNumber() }) : null;
    const stay = pack && { ...pack, wifiQrSvg: await wifiQrSvg(pack) };
    // Not awaited: the guest's page never waits on an alert (notifyOwner doesn't throw).
    if (stay && !stay.wifiPassword) void notifyOwner({ event: "guest_wants_host", ...wifiMissingAlert(deposit, todayInIndia()), href: "/admin/guest-info", urgent: true });
    res.json({
      firstName: firstName(deposit.guestName),
      // The booking ID opens the lock with the mobile, so a forwarded link must not show it.
      reference: open ? deposit.reference : null,
      checkIn: deposit.checkIn,
      checkOut: deposit.checkOut,
      amountPaise: deposit.amountPaise,
      paid: deposit.paidAt !== null,
      online: !deposit.paidAt && razorpayConfig() !== null,
      // Fallback only: without Razorpay the guest pays by UPI and the owner checks it.
      upiUrl: razorpayConfig() ? null : upiUrl,
      qrSvg: !razorpayConfig() && upiUrl ? await QRCode.toString(upiUrl, { type: "svg", errorCorrectionLevel: "M", margin: 1 }) : null,
      payee: !razorpayConfig() && upi ? { upiId: upi.id, name: upi.name } : null,
      stay,
      locked: staying && !open,
    });
  } catch (error) {
    logger.error({ err: error }, "Deposit page failed");
    res.status(500).json({ error: "Could not open the deposit page just now. Please try again." });
  }
});

/**
 * The same page's manual UPI QR for the stay's balance (owner, 21 Dec 2026): /deposit/<token>?pay=balance,
 * which Hermes sends when a guest replies UPI. The amount is worked out now from what was received,
 * exactly as the confirmation PDF does; the guest sends the screenshot on WhatsApp.
 */
router.post("/deposit/balance-view", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const deposit = await openDeposit(req.body?.token);
    if (!deposit) {
      res.status(404).json({ error: "This payment link has expired or is not valid. Please message us on WhatsApp." });
      return;
    }
    const balance = await confirmationBalance(deposit.bookingId);
    const owed = balance.ok ? balance.balancePaise : 0;
    const payment = owed > 0 ? await balancePaymentFor(deposit.reference ?? deposit.bookingId.slice(0, 8).toUpperCase(), owed) : null;
    // Pay online (card, net banking or UPI on Razorpay's page) for the same amount, when online links are on.
    const online = owed > 0 ? await balanceOnlineLink(deposit.bookingId).catch(() => null) : null;
    res.json({
      firstName: firstName(deposit.guestName),
      reference: null, // it opens the stay page's lock
      checkIn: deposit.checkIn,
      checkOut: deposit.checkOut,
      amountPaise: owed,
      paid: owed <= 0,
      upiUrl: payment?.url ?? null,
      qrSvg: payment ? await QRCode.toString(payment.url, { type: "svg", errorCorrectionLevel: "M", margin: 1 }) : null,
      payee: payment ? { upiId: payment.upiId, name: payment.payeeName } : null,
      onlineUrl: online?.ok ? online.link.url : null,
    });
  } catch (error) {
    logger.error({ err: error }, "Balance page failed");
    res.status(500).json({ error: "Could not open the payment page just now. Please try again." });
  }
});

router.post("/deposit/order", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const config = razorpayConfig();
  if (!config) {
    res.status(503).json({ error: "Online payment is not available just now. Please pay by UPI." });
    return;
  }
  try {
    const deposit = await openDeposit(req.body?.token);
    if (!deposit) {
      res.status(404).json({ error: "This deposit link has expired or is not valid." });
      return;
    }
    if (deposit.paidAt) {
      res.status(409).json({ error: "Your deposit is already paid. Thank you!" });
      return;
    }
    // Reuse the guest's open order (second tab, retry): two live orders could both be paid.
    const openId = await openDepositOrder(req.body.token);
    if (openId) {
      if ((await getRazorpayOrder(config, openId)).status === "paid") {
        res.status(409).json({ error: "We are confirming your payment. Please check again in a few minutes." });
        return;
      }
      res.json({ keyId: config.keyId, orderId: openId, amountPaise: deposit.amountPaise, name: firstName(deposit.guestName) });
      return;
    }
    const order = await createRazorpayOrder(config, {
      amountPaise: deposit.amountPaise,
      receipt: `dep-${deposit.reference ?? deposit.bookingId.slice(0, 8)}`,
      notes: { kind: "security_deposit", bookingId: deposit.bookingId },
    });
    await recordDepositOrder(req.body.token, order.id);
    res.json({ keyId: config.keyId, orderId: order.id, amountPaise: deposit.amountPaise, name: firstName(deposit.guestName) });
  } catch (error) {
    logger.error({ err: error }, "Deposit order failed");
    res.status(502).json({ error: "Could not open the payment just now. Please try again in a minute." });
  }
});

router.post("/deposit/verify", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const config = razorpayConfig();
  const { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body ?? {};
  if (!config || typeof orderId !== "string" || typeof paymentId !== "string" || typeof signature !== "string") {
    res.status(400).json({ error: "Payment details missing." });
    return;
  }
  try {
    const token = req.body?.token;
    const deposit = await openDeposit(token);
    const attempt = deposit ? await depositOrderForToken(token, orderId) : null;
    if (!deposit || !attempt) {
      res.status(404).json({ error: "This payment does not match the deposit link." });
      return;
    }
    // Only this order's own capture ends early; a second paid order must still be recorded.
    if (attempt.paidAt) {
      res.json({ paid: true });
      return;
    }
    if (!razorpaySignatureValid(orderId, paymentId, signature, config.keySecret)) {
      logger.warn("Deposit: Razorpay signature mismatch");
      res.status(400).json({ error: "We could not verify that payment. If money left your account, message us on WhatsApp." });
      return;
    }

    // Verify against Razorpay's server-side order AND its payment collection.
    // A valid HMAC alone does not prove the payment is captured or for the
    // expected amount/currency, nor that this payment belongs to this order.
    const [order, payments] = await Promise.all([
      getRazorpayOrder(config, orderId),
      getRazorpayOrderPayments(config, orderId),
    ]);
    if (!settlingPayment(order, payments, orderId, attempt.amountPaise, paymentId)) {
      res.status(402).json({ error: "Razorpay has not confirmed the exact deposit payment yet. Please wait a minute and refresh." });
      return;
    }

    const marked = await markDepositPaid(token, orderId, paymentId);
    if (marked) {
      if (isWhatsappConfigured()) void runNotifications().catch((err) => logger.warn({ err }, "Post-deposit send failed")); // releases the held welcome
      await notifyOwner({
        event: "payment_submitted",
        title: `${deposit.paidAt ? "Duplicate security deposit" : "Security deposit"} paid: ${deposit.guestName ?? "Guest"}`,
        body: `₹${(deposit.amountPaise / 100).toLocaleString("en-IN")} by Razorpay · ${deposit.checkIn} → ${deposit.checkOut} · ref ${deposit.reference ?? "pending"}${deposit.paidAt ? ` · already paid before; refund payment ${paymentId} in Razorpay` : ""}`,
        href: `/admin/guests#stay-${deposit.bookingId}`,
        dedupeKey: deposit.paidAt ? `deposit-duplicate:${paymentId}` : `deposit-paid:${deposit.bookingId}`,
      });
      res.json({ paid: true });
      return;
    }

    // A concurrent verification may have won the unique capture race.
    const latest = await depositByToken(token);
    if (latest?.paidAt) {
      res.json({ paid: true });
      return;
    }
    res.status(409).json({ error: "This payment attempt could not be applied. Please contact us before trying again." });
  } catch (error) {
    logger.error({ err: error }, "Deposit verify failed");
    res.status(502).json({ error: "Could not confirm the payment just now. If money left your account, it is safe; please refresh in a minute." });
  }
});

// ---- Refunds, approved by the owner through Agent Ryan's /refunds then /refundok (typed commands, no AI).
// Bearer RYAN_TOKEN; 404 for everyone else and while it is unset. The full refund takes no amount from the
// request; a part refund takes only what is kept, which refundSplit holds below the deposit.
const ryan = (authorization: string | undefined) => guestTokenMatches(authorization, process.env["RYAN_TOKEN"]?.trim() ?? "");

router.get("/ops/deposits/due", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const tests = await testStayIds();
  res.json({ due: (await dueDeposits()).filter((d) => refundDue(d, new Date()) && refundNeedsOwner(d, tests)).map((d) => ({ ...d, guestName: firstName(d.guestName) })) });
});

router.post("/ops/deposits/refund", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const bookingId = typeof req.body?.bookingId === "string" ? req.body.bookingId : "";
  const out = await refundBooking(bookingId, {});
  res.status(out.status).json(out.body);
});

/**
 * Agent Ryan's /deduct, after the owner's Confirm tap: refund the deposit less what is kept for damages, with the
 * reason. outside: the owner already paid that smaller amount back himself, so it is only recorded. Its own path on
 * purpose: a site without it answers 404, where /refund would ignore the deduction and pay back everything.
 */
router.post("/ops/deposits/refund/partial", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const { bookingId, deductRupees, deductReason, outside } = req.body ?? {};
  if (typeof bookingId !== "string" || typeof deductRupees !== "number" || deductRupees <= 0) {
    res.status(400).json({ error: "Say which booking, and how much of the deposit to keep." });
    return;
  }
  if (outside !== true) {
    const out = await refundBooking(bookingId, { deductRupees, deductReason });
    res.status(out.status).json(out.body);
    return;
  }
  const deposit = (await dueDeposits()).find((d) => d.bookingId === bookingId);
  if (!deposit) {
    res.status(409).json({ error: "Nothing to mark for that booking (not paid, or already refunded)." });
    return;
  }
  const split = refundSplit(deposit.amountPaise, deductRupees, deductReason);
  if (!split.ok) {
    res.status(400).json({ error: split.error });
    return;
  }
  if (deposit.payments > 1) {
    res.status(409).json({ error: "This deposit came in more than one payment, so a deduction can't be recorded here." });
    return;
  }
  const claims = await claimDepositRefunds(bookingId, { paise: split.deductionPaise, note: split.note });
  if (!claims.length) {
    res.status(409).json({ error: "That refund has already been started." });
    return;
  }
  for (const claim of claims) await finishManualRefund(claim.id, null);
  logger.info({ bookingId, deductionPaise: split.deductionPaise }, "Part deposit refund recorded as made outside Razorpay");
  res.json({ ok: true, reference: deposit.reference, amountPaise: deposit.amountPaise, refundPaise: split.refundPaise, deductionPaise: split.deductionPaise });
});

/**
 * Pays a deposit back: through Razorpay when it was paid there (the full
 * amount less any deduction), or recorded as paid back by UPI with the
 * owner's reference. Only from the 11 am check-out (or for a cancelled stay),
 * each payment at most once; a refund already made in the Razorpay dashboard
 * is recorded, never repeated.
 */
async function refundBooking(
  bookingId: string,
  opts: { deductRupees?: unknown; deductReason?: unknown; upiRef?: string | null; tellGuest?: boolean },
  now = new Date(),
): Promise<{ status: number; body: Record<string, unknown> }> {
  const refuse = (status: number, error: string) => ({ status, body: { error } });
  const deposit = (await dueDeposits()).find((d) => d.bookingId === bookingId);
  if (!deposit) return refuse(409, "Nothing to refund for that booking (not paid, or already refunded).");
  if (!refundDue(deposit, now)) return refuse(409, `The deposit can be refunded from the 11 am check-out on ${deposit.checkOut}, after the caretaker's check.`);
  const split = refundSplit(deposit.amountPaise, opts.deductRupees, opts.deductReason);
  if (!split.ok) return refuse(400, split.error);
  if (split.deductionPaise > 0 && deposit.payments > 1) return refuse(409, "This deposit came in more than one payment, so a deduction can't be split here. Refund it in Razorpay.");
  const claims = await claimDepositRefunds(bookingId, { paise: split.deductionPaise, note: split.note });
  if (!claims.length) return refuse(409, "That refund has already been started.");
  const config = razorpayConfig();
  let refunded = 0;
  let adopted = 0;
  let manual = 0;
  let stuck = 0;
  let needsUpiRef = false;
  let elsewherePaise = 0;
  for (const claim of claims) {
    if (!isRazorpayPaymentId(claim.rzpPaymentId)) {
      // Paid by UPI to the owner: he pays it back by UPI; this only records it.
      if (!opts.upiRef) {
        await finishDepositRefund(claim.id, null, "failed");
        needsUpiRef = true;
        continue;
      }
      await finishManualRefund(claim.id, opts.upiRef);
      manual += 1;
      continue;
    }
    if (!config) {
      await finishDepositRefund(claim.id, null, "failed");
      stuck += 1;
      continue;
    }
    try {
      // A refund already on Razorpay (ours after a lost write, or made by hand in the dashboard) is recorded, never repeated.
      const refunds = await getRazorpayPaymentRefunds(config, claim.rzpPaymentId);
      const found = existingRefund(refunds, claim.amountPaise, claim.id);
      const other = found ? 0 : otherRefundsPaise(refunds);
      if (other) {
        // A different amount already went back (a dashboard refund not recorded yet): never add a second refund to it.
        await finishDepositRefund(claim.id, null, "failed");
        elsewherePaise += other;
        stuck += 1;
        continue;
      }
      const refund =
        found ??
        (await createRazorpayRefund(config, claim.rzpPaymentId, {
          amountPaise: claim.amountPaise,
          receipt: claim.id,
          note: `Security deposit refund ${deposit.reference ?? ""}${split.note ? ` (less ₹${split.deductionPaise / 100}: ${split.note})` : ""}`.trim(),
        }));
      await finishDepositRefund(claim.id, refund.id, refundRowStatus(refund.status));
      if (found) adopted += 1;
      else refunded += 1;
      logger.info({ bookingId, refundId: refund.id, status: refund.status, adopted: Boolean(found) }, "Deposit refund recorded");
    } catch (error) {
      // A 4xx means Razorpay refused: free the claim. Anything else is an unknown outcome: stay pending, the reconciler settles it.
      if (error instanceof RazorpayError && error.status >= 400 && error.status < 500) await finishDepositRefund(claim.id, null, "failed").catch(() => undefined);
      stuck += 1;
      logger.error({ err: error, bookingId }, "Deposit refund failed");
    }
  }
  if (manual && opts.tellGuest) await allowManualRefundNotice(bookingId);
  if (refunded + adopted + manual && isWhatsappConfigured()) void runNotifications().catch((err) => logger.warn({ err }, "Post-refund send failed"));
  if (needsUpiRef && !(refunded + adopted + manual)) {
    return refuse(400, `This deposit was paid by UPI to you. Pay ₹${(split.refundPaise / 100).toLocaleString("en-IN")} back by UPI, then enter its UPI reference here.`);
  }
  if (elsewherePaise && claims.length === 1) {
    const kept = (deposit.amountPaise - elsewherePaise) / 100;
    return refuse(409, `Razorpay already shows ₹${(elsewherePaise / 100).toLocaleString("en-IN")} refunded on this payment, so nothing more was sent.${kept > 0 ? ` To record that refund, repeat this with a deduction of ₹${kept.toLocaleString("en-IN")}.` : ""}`);
  }
  if (stuck || needsUpiRef) {
    return refuse(502, `${stuck + (needsUpiRef ? 1 : 0)} of ${claims.length} refund(s) did not go through; ${refunded + adopted + manual} did. Check the Razorpay dashboard before trying again.`);
  }
  return {
    status: 200,
    body: { ok: true, reference: deposit.reference, amountPaise: deposit.amountPaise, refundPaise: split.refundPaise, deductionPaise: split.deductionPaise, refunds: refunded, alreadyRefunded: adopted, recordedUpi: manual },
  };
}

/** Console: refund a deposit after the caretaker's check. */
router.post("/admin/deposits/:bookingId/refund", requireAdmin, async (req, res) => {
  const bookingId = typeof req.params.bookingId === "string" ? req.params.bookingId : "";
  if (req.body?.caretakerChecked !== true) {
    res.status(400).json({ error: "Tick that the caretaker has checked the villa before refunding." });
    return;
  }
  const upiRef = typeof req.body?.upiRef === "string" ? req.body.upiRef.trim().slice(0, 80) || null : null;
  const out = await refundBooking(bookingId, { deductRupees: req.body?.deductRupees, deductReason: req.body?.deductReason, upiRef, tellGuest: true });
  res.status(out.status).json(out.body);
});

/**
 * A deposit paid outside the deposit page (UPI to the owner, or a Razorpay
 * link or QR), recorded from the console or Ryan's /depositpaid. A Razorpay
 * payment is believed only on Razorpay's word: it must exist on this account,
 * be captured (or since refunded), and be ₹2,500.
 */
async function recordPaidOutside(bookingId: string, reference: string | null): Promise<{ status: number; body: Record<string, unknown> }> {
  const razorpay = isRazorpayPaymentId(reference);
  if (razorpay) {
    const config = razorpayConfig();
    if (!config) return { status: 503, body: { error: "Razorpay isn't set up on the site, so a pay_ id can't be checked. Enter the UPI reference instead." } };
    try {
      const problem = outsidePaymentProblem(await getRazorpayPayment(config, reference!), DEPOSIT_PAISE);
      if (problem) return { status: 409, body: { error: problem } };
    } catch (error) {
      const missing = error instanceof RazorpayError && error.status >= 400 && error.status < 500;
      return { status: missing ? 404 : 502, body: { error: missing ? "Razorpay has no payment with that id on this account." : "Couldn't reach Razorpay to check that payment. Try again in a minute." } };
    }
  }
  const out = await recordOutsideDepositPayment(bookingId, reference, razorpay);
  if (!out.ok) return { status: out.status, body: { error: out.error } };
  logger.info({ bookingId, razorpay }, "Deposit recorded as paid outside the deposit page");
  // Releases the Wi-Fi and contacts welcome that waits for the deposit.
  if (isWhatsappConfigured()) void runNotifications().catch((err) => logger.warn({ err }, "Post-deposit send failed"));
  return { status: 200, body: { ok: true, amountPaise: out.amountPaise, razorpay } };
}

/** Console: a deposit paid outside the deposit page. */
router.post("/admin/deposits/:bookingId/paid", requireAdmin, async (req, res) => {
  const bookingId = typeof req.params.bookingId === "string" ? req.params.bookingId : "";
  const reference = typeof req.body?.reference === "string" ? req.body.reference.trim().slice(0, 80) || null : null;
  const out = await recordPaidOutside(bookingId, reference);
  res.status(out.status).json(out.body);
});

/**
 * Agent Ryan's /depositpaid <booking ID or RK ref> <pay_ id or UPI reference>, typed by the owner
 * on Telegram with no AI in between: the same record as the console's Deposit paid button. The
 * answer names the stay so the owner can see it is the right one. Bearer RYAN_TOKEN.
 */
router.post("/ops/deposits/paid", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const parsed = parseDepositPaidCommand(typeof req.body?.text === "string" ? req.body.text.slice(0, 200) : "");
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const { rows } = await pool.query<{ id: string; reference: string | null; source: string; status: string; guest_name: string | null; check_in: string; check_out: string }>(
    `SELECT id, reference, source, status, guest_name, check_in::text, check_out::text FROM bookings
      WHERE upper(reference) = $1 OR upper(external_ref) = $1
      ORDER BY (status = 'confirmed') DESC, check_in DESC LIMIT 2`,
    [parsed.booking],
  );
  const live = rows.filter((r) => r.status === "confirmed");
  if (!rows.length) {
    res.status(404).json({ error: `No stay has the booking ID ${parsed.booking}.` });
    return;
  }
  if (live.length > 1) {
    res.status(409).json({ error: `Two stays match ${parsed.booking}. Use the RK reference instead.` });
    return;
  }
  const stay = live[0] ?? rows[0]!;
  const problem = depositPaidProblem({ status: stay.status });
  if (problem) {
    res.status(409).json({ error: problem });
    return;
  }
  const out = await recordPaidOutside(stay.id, parsed.payment);
  if (out.status !== 200) {
    res.status(out.status).json(out.body);
    return;
  }
  res.json({
    ...out.body,
    bookingId: stay.id,
    reference: stay.reference,
    source: stay.source,
    firstName: (stay.guest_name ?? "").trim().split(/\s+/)[0] || null,
    checkIn: stay.check_in,
    checkOut: stay.check_out,
  });
});

/**
 * The owner already paid this deposit back outside Razorpay (e.g. PhonePe). Records it as refunded
 * (method "manual") so it leaves /refunds and the reminders. Never calls Razorpay, never messages the guest.
 * Bearer RYAN_TOKEN required.
 */
router.post("/ops/deposits/refund/manual", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const bookingId = typeof req.body?.bookingId === "string" ? req.body.bookingId : "";
  const reference = typeof req.body?.reference === "string" ? req.body.reference.trim().slice(0, 80) || null : null;
  const deposit = (await dueDeposits()).find((d) => d.bookingId === bookingId);
  const claims = deposit ? await claimDepositRefunds(bookingId) : [];
  if (!deposit || !claims.length) {
    res.status(409).json({ error: "Nothing to mark for that booking (not paid, or already refunded)." });
    return;
  }
  for (const claim of claims) await finishManualRefund(claim.id, reference);
  logger.info({ bookingId }, "Deposit marked refunded outside Razorpay");
  res.json({ ok: true, reference: deposit.reference, amountPaise: deposit.amountPaise });
});

/** The owner chose to send the guest the refund-processed WhatsApp notice for a manual refund. Once only. */
router.post("/ops/deposits/refund/manual/notice", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const bookingId = typeof req.body?.bookingId === "string" ? req.body.bookingId : "";
  if (!(await allowManualRefundNotice(bookingId))) {
    res.status(409).json({ error: "No manual refund waiting for a notice (none recorded, already sent, or part of the deposit was kept: the approved message says ₹2,500)." });
    return;
  }
  if (isWhatsappConfigured()) void runNotifications().catch((err) => logger.warn({ err }, "Post-refund send failed"));
  res.json({ ok: true });
});

/**
 * Adopt a refund that was created manually in the Razorpay dashboard.
 * Creates the local refund record so the deposit_refunded WhatsApp message gets scheduled.
 * Bearer RYAN_TOKEN required.
 */
router.post("/ops/deposits/refund/adopt", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const bookingId = typeof req.body?.bookingId === "string" ? req.body.bookingId : "";
  const razorpayRefundId = typeof req.body?.razorpayRefundId === "string" ? req.body.razorpayRefundId : "";
  const config = razorpayConfig();
  if (!config || !bookingId || !razorpayRefundId) {
    res.status(400).json({ error: "bookingId and razorpayRefundId are required." });
    return;
  }
  const deposit = (await dueDeposits()).find((d) => d.bookingId === bookingId);
  if (!deposit) {
    res.status(404).json({ error: "No paid deposit found for that booking." });
    return;
  }
  try {
    // Verify the refund exists on Razorpay and matches this deposit's payment
    const refund = await getRazorpayRefund(config, razorpayRefundId);
    if (!refund) {
      res.status(404).json({ error: "Refund not found on Razorpay." });
      return;
    }
    if (typeof refund.amount !== "number" || refund.amount !== deposit.amountPaise) {
      res.status(409).json({ error: `Refund amount mismatch: expected ₹${deposit.amountPaise / 100}, got ₹${refund.amount / 100}.` });
      return;
    }
    // Find the local claim for this booking's payment
    const claims = await claimDepositRefunds(bookingId);
    if (!claims.length) {
      res.status(409).json({ error: "No refund claim found for this booking (already refunded or not paid online)." });
      return;
    }
    const claim = claims[0];
    // Verify the refund belongs to this payment by checking Razorpay's payment refunds list
    const paymentRefunds = await getRazorpayPaymentRefunds(config, claim.rzpPaymentId);
    const match = paymentRefunds.find((r) => r.id === razorpayRefundId);
    if (!match) {
      res.status(409).json({ error: "Refund does not belong to this booking's deposit payment." });
      return;
    }
    // Record the refund as processed
    await finishDepositRefund(claim.id, refund.id, "processed");
    logger.info({ bookingId, razorpayRefundId }, "Manual deposit refund adopted from Razorpay dashboard");
    // Schedule the deposit_refunded WhatsApp message
    if (isWhatsappConfigured()) void runNotifications().catch((err) => logger.warn({ err }, "Post-refund send failed"));
    res.json({ ok: true, reference: deposit.reference, amountPaise: deposit.amountPaise, razorpayRefundId: refund.id });
  } catch (error) {
    logger.error({ err: error, bookingId, razorpayRefundId }, "Failed to adopt manual deposit refund");
    res.status(502).json({ error: "Could not adopt the refund. Check Razorpay refund ID and try again." });
  }
});

/**
 * Owner marks a deposit as paid via UPI (guest paid to owner's personal QR).
 * Bearer RYAN_TOKEN required. Records the payment and releases the held welcome message.
 */
router.post("/ops/deposits/paid-via-upi", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const bookingId = typeof req.body?.bookingId === "string" ? req.body.bookingId : "";
  const upiRef = typeof req.body?.upiRef === "string" ? req.body.upiRef.trim() : "";
  const amountPaise = typeof req.body?.amountPaise === "number" ? req.body.amountPaise : 250_000;
  if (!bookingId) {
    res.status(400).json({ error: "bookingId is required." });
    return;
  }
  // Get the deposit token for this booking
  const { rows } = await pool.query<{ token: string; paidAt: Date | null; amountPaise: number; reference: string | null }>(
    `SELECT d.token, d.amount_paise AS "amountPaise", b.reference,
            EXISTS (SELECT 1 FROM security_deposit_payments p WHERE p.deposit_id = d.id AND p.status = 'captured') AS "paidAt"
       FROM booking_security_deposits d
       JOIN bookings b ON b.id = d.booking_id
      WHERE d.booking_id = $1`,
    [bookingId],
  );
  const deposit = rows[0];
  if (!deposit) {
    res.status(404).json({ error: "No deposit record found for that booking." });
    return;
  }
  if (deposit.paidAt) {
    res.status(409).json({ error: "Deposit already marked paid." });
    return;
  }
  if (amountPaise !== deposit.amountPaise) {
    res.status(409).json({ error: `Amount mismatch: expected ₹${deposit.amountPaise / 100}, got ₹${amountPaise / 100}.` });
    return;
  }
  try {
    // Create a synthetic order ID for tracking (not a real Razorpay order)
    const syntheticOrderId = `upi_manual_${Date.now()}_${bookingId.slice(0, 8)}`;
    await recordDepositOrder(deposit.token, syntheticOrderId);
    const marked = await markDepositPaid(deposit.token, syntheticOrderId, `upi_${Date.now()}`);
    if (!marked) {
      res.status(409).json({ error: "Could not mark deposit paid (concurrent update?)." });
      return;
    }
    logger.info({ bookingId, upiRef, syntheticOrderId }, "Deposit marked paid via owner UPI");
    // Schedule the checkin_welcome message (releases the held welcome)
    if (isWhatsappConfigured()) void runNotifications().catch((err) => logger.warn({ err }, "Post-deposit send failed"));
    res.json({ ok: true, reference: deposit.reference, amountPaise: deposit.amountPaise, syntheticOrderId, upiRef });
  } catch (error) {
    logger.error({ err: error, bookingId, upiRef }, "Failed to mark deposit paid via UPI");
    res.status(502).json({ error: "Could not mark deposit paid. Try again." });
  }
});

export default router;
