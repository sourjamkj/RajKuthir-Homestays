import QRCode from "qrcode";
import { pool } from "@workspace/db";

import { reusableBalanceLink } from "./balance-reminder-rules";
import { upiIntentUrl } from "./book-pay-rules";
import { todayInIndia } from "./guest-lookup";
import { logger } from "./logger";
import { payLinkProblem, checkoutPrefill, payLinkRequest } from "./pay-link-command-rules";
import { cancelRazorpayPaymentLink, createRazorpayPaymentLink, razorpayConfig, RazorpayError } from "./razorpay";
import { upiDetails } from "./whatsapp-templates";

/** How to pay a stay's balance: the UPI link and its QR, for exactly what is still owed. */
export type BalancePayment = { upiId: string; payeeName: string; note: string; amountPaise: number; url: string; qrPng: Uint8Array };

/**
 * The UPI payment link and QR for an amount, with the booking reference as the note so the
 * payment can be matched to the stay. Null when no UPI ID is configured or nothing is owed.
 * The booking confirmation PDF uses this; so can the check-in readiness QR (owner, 21 Dec 2026).
 */
export async function balancePaymentFor(reference: string, amountPaise: number): Promise<BalancePayment | null> {
  const upi = upiDetails();
  if (!upi || amountPaise <= 0) return null;
  const url = upiIntentUrl({ upiId: upi.id, payeeName: upi.name, amountPaise, note: reference });
  const qrPng = new Uint8Array(await QRCode.toBuffer(url, { type: "png", errorCorrectionLevel: "M", margin: 1, width: 360 }));
  return { upiId: upi.id, payeeName: upi.name, note: reference, amountPaise, url, qrPng };
}

/**
 * One stay's balance payment link, for the same amount as the confirmation's QR and the console's
 * Payment link button (confirmationBalance: what is unpaid, channel extras added here included).
 * Generates only: sends nothing, records nothing.
 */
export async function balancePaymentLink(bookingId: string): Promise<{ ok: true; payment: BalancePayment } | { ok: false; status: number; error: string }> {
  // Dynamic: invoices.ts imports this file.
  const balance = await (await import("./invoices")).confirmationBalance(bookingId);
  if (!balance.ok) return balance;
  const { booking } = balance;
  const owed = balance.balancePaise;
  if (owed <= 0) return { ok: false, status: 409, error: "Nothing is left to pay on this stay." };
  const reference = booking.reference ?? booking.externalRef ?? booking.id.slice(0, 8).toUpperCase();
  const payment = await balancePaymentFor(reference, owed);
  if (!payment) return { ok: false, status: 503, error: "No UPI ID is set (RAJ_KUTHIR_UPI_ID / RAJ_KUTHIR_UPI_NAME)." };
  return { ok: true, payment };
}

/** Razorpay balance links, so one stay never has two live links that could both be paid. */
const BALANCE_LINKS_SQL = `
CREATE TABLE IF NOT EXISTS balance_payment_links (
  link_id      text PRIMARY KEY,
  booking_id   uuid NOT NULL,
  amount_paise integer NOT NULL,
  url          text NOT NULL,
  expires_at   timestamptz NOT NULL,
  closed_at    timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS balance_payment_links_open_idx ON balance_payment_links (booking_id) WHERE closed_at IS NULL;`;

let tableReady: Promise<unknown> | null = null;
const ensureBalanceLinks = () => (tableReady ??= pool.query(BALANCE_LINKS_SQL).catch((error) => {
  tableReady = null;
  throw error;
}));

export type OnlineBalanceLink = { url: string; amountPaise: number; expiresAt: Date; reference: string };

/**
 * The online (Razorpay) way to pay a stay's balance: card, net banking or UPI on Razorpay's page.
 * Reuses the stay's live link for the same amount; a new amount closes the old link first, so a
 * guest can never pay twice. The RK reference rides in the link's notes, which is how the payment
 * is filed on the stay. Same switch as the console's Payment link (RYAN_PAYLINKS=on).
 */
export async function balanceOnlineLink(bookingId: string, now = new Date()): Promise<{ ok: true; link: OnlineBalanceLink } | { ok: false; status: number; error: string }> {
  if (process.env["RYAN_PAYLINKS"]?.trim() !== "on") return { ok: false, status: 503, error: "Online payment links are switched off (RYAN_PAYLINKS)." };
  const config = razorpayConfig();
  if (!config) return { ok: false, status: 503, error: "Razorpay is not set up on the site." };
  const balance = await (await import("./invoices")).confirmationBalance(bookingId);
  if (!balance.ok) return balance;
  const { booking } = balance;
  const problem = payLinkProblem({ status: booking.status, checkOut: booking.checkOut, reference: booking.reference }, todayInIndia(now));
  if (problem) return { ok: false, status: 409, error: problem };
  const amountPaise = balance.balancePaise;
  if (amountPaise < 100) return { ok: false, status: 409, error: "Nothing is left to pay on this stay." };
  const reference = booking.reference!;

  await ensureBalanceLinks();
  const { rows: open } = await pool.query<{ link_id: string; amount_paise: number; url: string; expires_at: Date }>(
    "SELECT link_id, amount_paise, url, expires_at FROM balance_payment_links WHERE booking_id = $1 AND closed_at IS NULL",
    [bookingId],
  );
  // A live link for this exact amount with a day to spare is shared again rather than replaced.
  const same = reusableBalanceLink(open, amountPaise, now);
  if (same) return { ok: true, link: { url: same.url, amountPaise, expiresAt: same.expires_at, reference } };
  for (const row of open) {
    if (!(await closeLink(config, row.link_id))) return { ok: false, status: 502, error: "An older payment link for this stay could not be closed, so no new one was made." };
  }
  try {
    const link = await createRazorpayPaymentLink(config, payLinkRequest({ reference, amountPaise, note: "Balance for your stay", now, customer: await guestOf(bookingId) }));
    const expiresAt = new Date((link.expire_by ?? Math.floor(now.getTime() / 1000) + 7 * 86_400) * 1000);
    await pool.query(
      "INSERT INTO balance_payment_links (link_id, booking_id, amount_paise, url, expires_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (link_id) DO NOTHING",
      [link.id, bookingId, link.amount, link.short_url, expiresAt],
    );
    logger.info({ bookingId, linkId: link.id, amountPaise: link.amount }, "Balance payment link made");
    return { ok: true, link: { url: link.short_url, amountPaise: link.amount, expiresAt, reference } };
  } catch (error) {
    const message = error instanceof RazorpayError ? error.message : "Razorpay did not answer.";
    logger.warn({ bookingId, err: message }, "Balance payment link failed");
    return { ok: false, status: 502, error: `Razorpay refused the link: ${message}` };
  }
}

/** Closes a link on Razorpay and records it. Razorpay's 400 means it is already paid, expired or cancelled: closed either way. */
async function closeLink(config: NonNullable<ReturnType<typeof razorpayConfig>>, linkId: string): Promise<boolean> {
  try {
    await cancelRazorpayPaymentLink(config, linkId);
  } catch (error) {
    if (!(error instanceof RazorpayError && error.status === 400)) {
      logger.warn({ linkId, err: error instanceof Error ? error.message : String(error) }, "Could not close a balance payment link");
      return false;
    }
  }
  await pool.query("UPDATE balance_payment_links SET closed_at = now() WHERE link_id = $1", [linkId]);
  return true;
}

/**
 * Closes live balance links whose stay no longer owes that amount (paid another way, changed,
 * cancelled or over), so an old link can't take a second payment. From the Book & Pay cron.
 */
export async function closeStaleBalanceLinks(now = new Date()): Promise<number> {
  const config = razorpayConfig();
  if (!config) return 0;
  const { rows } = await pool
    .query<{ link_id: string; booking_id: string; amount_paise: number; expires_at: Date }>(
      "SELECT link_id, booking_id, amount_paise, expires_at FROM balance_payment_links WHERE closed_at IS NULL",
    )
    .catch(() => ({ rows: [] as Array<{ link_id: string; booking_id: string; amount_paise: number; expires_at: Date }> }));
  const invoices = await import("./invoices");
  let closed = 0;
  for (const row of rows) {
    const balance = await invoices.confirmationBalance(row.booking_id);
    const stillOwed = balance.ok && balance.booking.status === "confirmed" && balance.booking.checkOut >= todayInIndia(now) && balance.balancePaise === row.amount_paise;
    if (stillOwed && row.expires_at.getTime() > now.getTime()) continue;
    if (await closeLink(config, row.link_id)) closed += 1;
  }
  return closed;
}

/** The guest's name and number, so the payment page doesn't ask for them. */
async function guestOf(bookingId: string) {
  const { rows } = await pool.query<{ guest_name: string | null; guest_phone: string | null }>("SELECT guest_name, guest_phone FROM bookings WHERE id = $1", [bookingId]);
  return checkoutPrefill(rows[0]?.guest_name, rows[0]?.guest_phone);
}
