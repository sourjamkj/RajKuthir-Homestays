import { BOOKING_REFERENCE } from "./guest-phone-rules.ts";

/**
 * Agent Ryan's /depositpaid: the owner records a ₹2,500 deposit that came in
 * outside the deposit page, by a Razorpay link or QR (its pay_ id) or by UPI
 * to the owner (its UPI reference). Pure parsing here; the route checks a
 * pay_ id with Razorpay and makes the one write.
 */

export type DepositPaidCommand = { booking: string; payment: string } | { error: string };

export const DEPOSIT_PAID_USAGE =
  "Send: /depositpaid <booking ID or RK reference> <Razorpay pay_ id or UPI reference>, e.g. /depositpaid NH73097536926144 pay_AbCdEf123456";

// A Razorpay payment id, or a UPI reference (UTR): letters, digits and a few separators, 6 to 40 long.
const PAYMENT = /^(pay_[A-Za-z0-9]{8,30}|[A-Za-z0-9/_-]{6,40})$/;

/** "NH73097536926144 pay_AbCd..." -> the booking reference and the payment reference. */
export function parseDepositPaidCommand(text: string): DepositPaidCommand {
  const [first, second, ...rest] = text.trim().split(/\s+/);
  const booking = (first ?? "").toUpperCase().replace(/^#/, "");
  if (!BOOKING_REFERENCE.test(booking)) return { error: `That is not a booking ID or RK reference. ${DEPOSIT_PAID_USAGE}` };
  if (!second) return { error: `Add the Razorpay payment id (pay_…) or the UPI reference. ${DEPOSIT_PAID_USAGE}` };
  if (rest.length) return { error: `Send one payment reference only. ${DEPOSIT_PAID_USAGE}` };
  // Razorpay ids are case-sensitive; keep the pay_ id as typed, but accept "PAY_" typed in caps for the prefix.
  const payment = /^pay_/i.test(second) ? `pay_${second.slice(4)}` : second;
  if (!PAYMENT.test(payment)) return { error: "That is not a Razorpay payment id (pay_…) or a UPI reference." };
  return { booking, payment };
}

/** Why this stay's deposit may not be recorded as paid, or null when it may. */
export function depositPaidProblem(booking: { status: string }): string | null {
  return booking.status === "confirmed" ? null : "That stay is not a confirmed booking.";
}
