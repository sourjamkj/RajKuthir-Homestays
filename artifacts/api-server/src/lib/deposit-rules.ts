import { randomBytes } from "node:crypto";

/**
 * The ₹2,500 refundable security deposit, paid online before arrival. Pure.
 * One unguessable token per booking unlocks that booking's deposit page and
 * nothing else; it rides in the check-in templates' URL button
 * (https://rajkuthirhomestays.casa/deposit/{{1}}).
 */
export const DEPOSIT_PAISE = 250_000;

const DEPOSIT_TOKEN = /^[A-Za-z0-9_-]{24}$/;

export function newDepositToken(): string {
  return randomBytes(18).toString("base64url");
}

export function looksLikeDepositToken(value: unknown): value is string {
  return typeof value === "string" && DEPOSIT_TOKEN.test(value);
}

/** Off until WHATSAPP_DEPOSIT_TEMPLATES=on: the check-in messages keep their current templates. */
export function depositTemplatesOn(env: Record<string, string | undefined>): boolean {
  return env["WHATSAPP_DEPOSIT_TEMPLATES"]?.trim().toLowerCase() === "on";
}

/** Which Meta template a check-in message uses: the deposit version (with the Pay button) only while unpaid. */
export function checkinTemplateFor(kind: "checkin_reminder" | "checkin_welcome", paid: boolean, on: boolean): string {
  const base = kind === "checkin_reminder" ? "rk_checkin_reminder" : "rk_checkin_welcome";
  return on && !paid ? `${base}_deposit` : base;
}

/** The deposit page opens from booking until check-out day; not for cancelled stays. */
export function depositPageOpen(input: { status: string; checkOut: string }, todayIst: string): boolean {
  return input.status !== "cancelled" && input.checkOut >= todayIst;
}

type RzpOrder = { id: string; amount: number; currency: string };
type RzpPayment = { id: string; order_id: string; amount: number; currency: string; status: string };

/**
 * The captured payment that settles a deposit order, or null until Razorpay
 * confirms the exact amount in INR. With paymentId (browser verify) it must be
 * that payment; without (reconciler) any captured payment on the order counts.
 */
export function settlingPayment(order: RzpOrder, payments: RzpPayment[], orderId: string, amountPaise: number, paymentId?: string): RzpPayment | null {
  if (order.id !== orderId || order.amount !== amountPaise || order.currency !== "INR") return null;
  return (
    payments.find(
      (p) =>
        (!paymentId || p.id === paymentId) &&
        p.order_id === orderId && p.amount === amountPaise && p.currency === "INR" && p.status === "captured",
    ) ?? null
  );
}

/** A paid, not-yet-refunded deposit is due back once the guest has checked out or the stay was cancelled. */
export function refundDue(input: { status: string; checkOut: string }, todayIst: string): boolean {
  return input.status === "cancelled" || input.checkOut <= todayIst;
}

/** Our refund row's status for a Razorpay refund status; anything unfinished stays pending. */
export function refundRowStatus(razorpayStatus: string): "pending" | "processed" | "failed" {
  return razorpayStatus === "processed" ? "processed" : razorpayStatus === "failed" ? "failed" : "pending";
}

/** A refund already made on this payment (by us, matched on receipt, or by hand for the full amount): never refund twice. */
export function existingRefund<T extends { id: string; amount: number; status: string; receipt?: string | null }>(
  refunds: T[],
  amountPaise: number,
  receipt: string,
): T | null {
  return refunds.find((r) => r.status !== "failed" && (r.receipt === receipt || r.amount === amountPaise)) ?? null;
}

/** What the guest's refund notice quotes for a processed refund row; null = send no notice. A manual refund tells the guest only after the owner allowed it, and has no Razorpay reference. */
export function refundNoticeRef(row: { method: string; notifyGuest: boolean; providerRefundId: string | null }): string | null {
  if (row.method === "manual") return row.notifyGuest ? "" : null;
  return row.providerRefundId ?? "";
}
