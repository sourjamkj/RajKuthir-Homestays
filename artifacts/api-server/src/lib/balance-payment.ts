import { eq } from "drizzle-orm";
import { bookings, db } from "@workspace/db";
import QRCode from "qrcode";

import { owedBalancePaise } from "./balance-reminder-rules";
import { upiIntentUrl } from "./book-pay-rules";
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
 * One stay's balance payment link, worked out now from what was received. OTA stays owe
 * nothing here (the platform was paid in full). Generates only: sends nothing, records nothing.
 */
export async function balancePaymentLink(bookingId: string): Promise<{ ok: true; payment: BalancePayment } | { ok: false; status: number; error: string }> {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  if (!booking) return { ok: false, status: 404, error: "Booking not found." };
  const owed = owedBalancePaise(booking);
  if (owed <= 0) return { ok: false, status: 409, error: "Nothing is left to pay on this stay." };
  const reference = booking.reference ?? booking.externalRef ?? booking.id.slice(0, 8).toUpperCase();
  const payment = await balancePaymentFor(reference, owed);
  if (!payment) return { ok: false, status: 503, error: "No UPI ID is set (RAJ_KUTHIR_UPI_ID / RAJ_KUTHIR_UPI_NAME)." };
  return { ok: true, payment };
}
