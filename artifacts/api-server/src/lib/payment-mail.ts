import { pool } from "@workspace/db";

import { DEPOSIT_PAISE } from "./deposit-rules";
import { depositStaysAround, recordDashboardDepositRefund, recordOutsideDepositPayment, saveRefundDetails } from "./deposit-repo";
import { todayInIndia } from "./guest-lookup";
import { ensureGuestPaymentsTable, fileWebhookPayment, isSiteOrder } from "./guest-payments-repo";
import { logger } from "./logger";
import type { MailMessage } from "./mail-sync";
import { depositStayFor, fromRazorpayVerified, parseRazorpayMail } from "./payment-mail-rules";
import { getRazorpayPayment, getRazorpayRefund, razorpayConfig, RazorpayError } from "./razorpay";
import type { RazorpayConfig } from "./razorpay-rules";

/**
 * Razorpay's merchant emails in the synced mailbox, recorded as they are read:
 *
 * - "Payment successful" (a Razorpay link or QR): a ₹2,500 payment from the
 *   mobile of exactly one stay with an unpaid deposit, from two weeks before
 *   check-in to check-out, is that stay's deposit. Any other payment goes on
 *   the payments ledger: onto a booking when its notes carry the RK
 *   reference, otherwise as unmatched, which the console's Needs you list
 *   shows for the owner to add or dismiss.
 * - "Refund successful" / "RRN update" (refunded from the Razorpay
 *   dashboard): recorded on the deposit it paid back, with no guest message.
 *
 * Nothing in an email is believed: it must come from Razorpay with DKIM and
 * DMARC (or SPF) passing, and then every id is fetched from Razorpay's API
 * with the site's own keys. Amount, payer and status come from that answer,
 * never from the email. Site checkouts (Book & Pay, the deposit page) are
 * skipped: they record themselves. Never throws.
 *
 * `lookBack` (the one-off read of old mail): a deposit match is not recorded
 * but left on the Needs you list, because recording it could release the
 * check-in welcome; the look-back must never lead to a guest message.
 */
export async function filePaymentEmails(messages: MailMessage[], opts: { lookBack?: boolean } = {}): Promise<number> {
  let filed = 0;
  for (const message of messages) {
    const mail = parseRazorpayMail(message.subject, message.body);
    if (!mail) continue;
    if (!fromRazorpayVerified(message.from, message.authResults)) {
      logger.warn({ subject: message.subject.slice(0, 80) }, "Razorpay-like email failed the sender checks; not recorded");
      continue;
    }
    const config = razorpayConfig();
    if (!config) return filed;
    try {
      const outcome = mail.kind === "payment"
        ? await filePayment(config, mail.paymentId, opts.lookBack === true)
        : await fileRefund(config, mail.refundId, mail.paymentId);
      if (outcome === "deposit" || outcome === "recorded" || outcome === "unmatched" || outcome === "deposit refund") filed += 1;
      logger.info({ kind: mail.kind, outcome }, "Razorpay email read");
    } catch (error) {
      const missing = error instanceof RazorpayError && error.status >= 400 && error.status < 500;
      logger.warn(
        { kind: mail.kind, err: missing ? "not on this Razorpay account" : error instanceof Error ? error.message : error },
        "Razorpay email not recorded",
      );
    }
  }
  return filed;
}

function indiaDate(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(at);
}

async function alreadyOnLedger(paymentId: string): Promise<boolean> {
  await ensureGuestPaymentsTable();
  const { rows } = await pool.query("SELECT 1 FROM guest_payments WHERE razorpay_payment_id = $1", [paymentId]);
  return rows.length > 0;
}

async function filePayment(config: RazorpayConfig, paymentId: string, lookBack: boolean): Promise<string> {
  const payment = await getRazorpayPayment(config, paymentId);
  if (payment.id !== paymentId || payment.currency !== "INR" || !["captured", "refunded"].includes(payment.status)) return "not captured";
  if (await isSiteOrder(payment.order_id ?? null, payment.id)) return "site";
  if (await alreadyOnLedger(payment.id)) return "duplicate";

  const created = typeof payment.created_at === "number" ? new Date(payment.created_at * 1000) : new Date();
  const paidAt = Number.isNaN(created.getTime()) ? new Date() : created;
  const today = todayInIndia();
  const paidOn = indiaDate(paidAt) > today ? today : indiaDate(paidAt);
  const contact = typeof payment.contact === "string" ? payment.contact : null;

  if (payment.amount === DEPOSIT_PAISE) {
    const stays = await depositStaysAround(paidOn);
    const bookingId = depositStayFor({ contact, paidOn }, stays);
    // Already recorded (console, Ryan, or by another reference): leave it, never file the same money twice.
    if (bookingId && stays.find((s) => s.bookingId === bookingId)?.paid) return "deposit already recorded";
    if (bookingId && !lookBack) {
      const out = await recordOutsideDepositPayment(bookingId, payment.id, true);
      if (out.ok) {
        logger.info({ bookingId }, "Deposit recorded as paid from a Razorpay email");
        return "deposit";
      }
    }
  }

  const notes = payment.notes && typeof payment.notes === "object" ? Object.values(payment.notes).map(String) : [];
  const text = [
    payment.amount === DEPOSIT_PAISE ? "Looks like a ₹2,500 security deposit." : "",
    typeof payment.description === "string" ? payment.description : "",
    ...notes,
  ].join(" ").trim().slice(0, 500);
  return fileWebhookPayment(
    {
      paymentId: payment.id,
      orderId: payment.order_id ?? null,
      amountPaise: payment.amount,
      contact: contact ? contact.replace(/\D/g, "").slice(-10) || null : null,
      text,
      paidAt,
    },
    today,
  );
}

async function fileRefund(config: RazorpayConfig, refundId: string, mailPaymentId: string | null): Promise<string> {
  const refund = await getRazorpayRefund(config, refundId);
  if (refund.id !== refundId || typeof refund.payment_id !== "string") return "unknown refund";
  if (mailPaymentId && refund.payment_id !== mailPaymentId) return "payment mismatch";
  if (refund.status !== "processed") return `refund ${refund.status}`;
  const recorded = await recordDashboardDepositRefund(refund.payment_id, refund.id, refund.amount);
  await saveRefundDetails(refund); // the "RRN update" email comes once the bank's number is in
  return recorded
    ? "deposit refund"
    : "not a deposit, or already recorded";
}
