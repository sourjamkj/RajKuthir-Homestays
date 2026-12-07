import { Router, type IRouter } from "express";
import QRCode from "qrcode";

import { upiIntentUrl } from "../lib/book-pay-rules";
import { depositPageOpen, looksLikeDepositToken, settlingPayment } from "../lib/deposit-rules";
import { depositByToken, depositOrderForToken, markDepositPaid, openDepositOrder, recordDepositOrder } from "../lib/deposit-repo";
import { todayInIndia } from "../lib/guest-lookup";
import { logger } from "../lib/logger";
import { notifyOwner } from "../lib/owner-alerts";
import { createRazorpayOrder, getRazorpayOrder, getRazorpayOrderPayments, razorpayConfig } from "../lib/razorpay";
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

export default router;
