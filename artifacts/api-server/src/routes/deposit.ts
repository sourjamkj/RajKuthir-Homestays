import { Router, type IRouter } from "express";
import QRCode from "qrcode";

import { upiIntentUrl } from "../lib/book-pay-rules";
import { DEPOSIT_PAISE, depositPageOpen, looksLikeDepositToken, refundDue } from "../lib/deposit-rules";
import {
  claimDepositRefund,
  depositByToken,
  finishDepositRefund,
  markDepositPaid,
  recordDepositOrder,
  releaseDepositRefund,
  unrefundedDeposits,
} from "../lib/deposit-repo";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { todayInIndia } from "../lib/guest-lookup";
import { logger } from "../lib/logger";
import { notifyOwner } from "../lib/owner-alerts";
import { createRazorpayOrder, createRazorpayRefund, getRazorpayOrder, razorpayConfig } from "../lib/razorpay";
import { razorpaySignatureValid } from "../lib/razorpay-rules";
import { upiDetails } from "../lib/whatsapp-templates";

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
    res.json({
      firstName: firstName(deposit.guestName),
      reference: deposit.reference,
      checkIn: deposit.checkIn,
      checkOut: deposit.checkOut,
      amountPaise: deposit.amountPaise,
      paid: deposit.paidAt !== null,
      online: !deposit.paidAt && razorpayConfig() !== null,
      // Fallback only: without Razorpay the guest pays by UPI and the owner checks it.
      upiUrl: razorpayConfig() ? null : upiUrl,
      qrSvg: !razorpayConfig() && upiUrl ? await QRCode.toString(upiUrl, { type: "svg", errorCorrectionLevel: "M", margin: 1 }) : null,
      payee: !razorpayConfig() && upi ? { upiId: upi.id, name: upi.name } : null,
    });
  } catch (error) {
    logger.error({ err: error }, "Deposit page failed");
    res.status(500).json({ error: "Could not open the deposit page just now. Please try again." });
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
    const order = await createRazorpayOrder(config, {
      amountPaise: DEPOSIT_PAISE,
      receipt: `dep-${deposit.reference ?? deposit.bookingId.slice(0, 8)}`,
      notes: { kind: "security_deposit", bookingId: deposit.bookingId },
    });
    await recordDepositOrder(req.body.token, order.id);
    res.json({ keyId: config.keyId, orderId: order.id, amountPaise: DEPOSIT_PAISE, name: firstName(deposit.guestName) });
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
    const deposit = await openDeposit(req.body?.token);
    if (!deposit || deposit.orderId !== orderId) {
      res.status(404).json({ error: "This payment does not match the deposit link." });
      return;
    }
    if (deposit.paidAt) {
      res.json({ paid: true });
      return;
    }
    if (!razorpaySignatureValid(orderId, paymentId, signature, config.keySecret)) {
      logger.warn("Deposit: Razorpay signature mismatch");
      res.status(400).json({ error: "We could not verify that payment. If money left your account, message us on WhatsApp." });
      return;
    }
    const order = await getRazorpayOrder(config, orderId);
    if (order.amount_paid < DEPOSIT_PAISE) {
      res.status(402).json({ error: "Razorpay has not confirmed the payment yet. Please wait a minute and refresh." });
      return;
    }
    if (await markDepositPaid(req.body.token, orderId, paymentId)) {
      await notifyOwner({
        event: "payment_submitted",
        title: `Security deposit paid: ${deposit.guestName ?? "Guest"}`,
        body: `₹2,500 by Razorpay · ${deposit.checkIn} → ${deposit.checkOut} · ref ${deposit.reference ?? "pending"}`,
        href: `/admin/guests#stay-${deposit.bookingId}`,
        dedupeKey: `deposit-paid:${deposit.bookingId}`,
      });
    }
    res.json({ paid: true });
  } catch (error) {
    logger.error({ err: error }, "Deposit verify failed");
    res.status(502).json({ error: "Could not confirm the payment just now. If money left your account, it is safe; please refresh in a minute." });
  }
});

// ---- Refunds, approved by the owner through Agent Ryan's /refunds then /refundok (typed commands, no AI).
// Bearer RYAN_TOKEN; 404 for everyone else and while it is unset.
const ryan = (authorization: string | undefined) => guestTokenMatches(authorization, process.env["RYAN_TOKEN"]?.trim() ?? "");

router.get("/ops/deposits/due", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const today = todayInIndia();
  const due = (await unrefundedDeposits()).filter((d) => refundDue(d, today));
  res.setHeader("Cache-Control", "no-store");
  res.json({ due: due.map((d) => ({ ...d, guestName: firstName(d.guestName) })) });
});

router.post("/ops/deposits/refund", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const bookingId = typeof req.body?.bookingId === "string" ? req.body.bookingId : "";
  const config = razorpayConfig();
  const deposit = (await unrefundedDeposits()).find((d) => d.bookingId === bookingId);
  if (!config || !deposit || !refundDue(deposit, todayInIndia())) {
    res.status(409).json({ error: "Nothing to refund for that booking (not paid online, not due yet, or already refunded)." });
    return;
  }
  const claim = await claimDepositRefund(bookingId);
  if (!claim) {
    res.status(409).json({ error: "That refund has already been started." });
    return;
  }
  try {
    const made = await createRazorpayRefund(config, claim.paymentId, {
      amountPaise: claim.amountPaise,
      receipt: `dep-${deposit.reference ?? bookingId}`,
      note: `Security deposit refund ${deposit.reference ?? ""}`.trim(),
      speed: "optimum",
    });
    await finishDepositRefund(bookingId, made.id, made.status);
    logger.info({ bookingId, refundId: made.id, status: made.status }, "Deposit refunded");
    res.json({ ok: true, reference: deposit.reference, amountPaise: claim.amountPaise, status: made.status });
  } catch (error) {
    await releaseDepositRefund(bookingId);
    logger.error({ err: error, bookingId }, "Deposit refund failed");
    res.status(502).json({ error: "Razorpay refused the refund. Nothing was sent; try again later or refund from the Razorpay dashboard." });
  }
});

export default router;
