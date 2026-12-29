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

/**
 * A paid deposit can go back once the stay was cancelled, or from the 11 am
 * check-out on check-out day (IST), never before: the caretaker checks the
 * villa first (owner's rule, 14 Dec 2026).
 */
export function refundDue(input: { status: string; checkOut: string }, now: Date): boolean {
  if (input.status === "cancelled") return true;
  return now.getTime() >= Date.parse(`${input.checkOut}T11:00:00+05:30`);
}

/**
 * What goes back after damages (charged at the house-rules amounts). A
 * deduction needs a reason the guest can be shown, and cannot take the
 * whole deposit here: keeping all of it is simply not refunding.
 */
export function refundSplit(
  paidPaise: number,
  deductRupees: unknown,
  reason: unknown,
): { ok: true; refundPaise: number; deductionPaise: number; note: string | null } | { ok: false; error: string } {
  const raw = deductRupees === undefined || deductRupees === null || deductRupees === "" ? 0 : Number(deductRupees);
  if (!Number.isInteger(raw) || raw < 0) return { ok: false, error: "Enter the deduction in whole rupees, or 0." };
  const deductionPaise = raw * 100;
  if (deductionPaise >= paidPaise) return { ok: false, error: "The deduction is the whole deposit or more, so there is nothing to refund." };
  const note = typeof reason === "string" ? reason.trim().slice(0, 200) : "";
  if (deductionPaise > 0 && !note) return { ok: false, error: "Say what the deduction is for, as in the house rules." };
  return { ok: true, refundPaise: paidPaise - deductionPaise, deductionPaise, note: note || null };
}

/** A real Razorpay payment id, refundable through Razorpay; anything else was paid by UPI to the owner. */
export function isRazorpayPaymentId(id: string | null | undefined): boolean {
  return typeof id === "string" && /^pay_[A-Za-z0-9]{8,30}$/.test(id);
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

/**
 * What Razorpay already gave back on this payment that existingRefund() did not
 * match, e.g. a part refund made in the dashboard. Not 0: refund nothing more.
 */
export function otherRefundsPaise(refunds: { amount: number; status: string }[]): number {
  return refunds.filter((r) => r.status !== "failed").reduce((sum, r) => sum + r.amount, 0);
}

export type RefundNoticeRow = {
  method: string;
  notifyGuest: boolean;
  deductionPaise: number;
  amountPaise: number;
  rrn: string | null;
  providerRefundId: string | null;
  manualRef: string | null;
  startedAt: Date;
  processedAt: Date | null;
};

/** The notice waits this long for the bank's transaction number, then quotes Razorpay's refund id instead. */
const RRN_WAIT_MS = 60 * 60_000;

/**
 * What the guest's refund notice says for a processed refund row, as template variables 2 to 4: amount,
 * transaction ID and the time the refund started (India). null = send no notice. A part refund sends none.
 * A manual refund tells the guest only after the owner allowed it. `waiting`: the bank's number is not in yet.
 */
export function refundNotice(row: RefundNoticeRow, now: Date): { params: [amount: string, transactionId: string, startedAt: string]; waiting: boolean } | null {
  if (row.deductionPaise > 0 || (row.method === "manual" && !row.notifyGuest)) return null;
  const at = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true }).format(row.startedAt);
  return {
    params: [(row.amountPaise / 100).toLocaleString("en-IN"), row.rrn || row.providerRefundId || row.manualRef || "-", at],
    waiting: !row.rrn && row.method !== "manual" && now.getTime() - (row.processedAt ?? row.startedAt).getTime() < RRN_WAIT_MS,
  };
}

/** Why a Razorpay payment the owner names can't be recorded as this deposit, or null when it can. */
export function outsidePaymentProblem(payment: { amount: number; currency: string; status: string }, depositPaise: number): string | null {
  if (payment.status !== "captured" && payment.status !== "refunded") return `Razorpay shows that payment as ${payment.status}, not captured.`;
  if (payment.currency !== "INR" || payment.amount !== depositPaise) {
    return `That payment is ₹${(payment.amount / 100).toLocaleString("en-IN")}, not the ₹${(depositPaise / 100).toLocaleString("en-IN")} deposit.`;
  }
  return null;
}

/**
 * The check-in welcome (Wi-Fi, contacts) goes only for a deposit recorded as
 * paid before check-out day (India date). A deposit recorded on or after it,
 * such as a payment email read late, sends the guest nothing.
 */
export function welcomeAllowedForDeposit(paidAt: Date, checkOut: string): boolean {
  const paidOn = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(paidAt);
  return paidOn < checkOut;
}
