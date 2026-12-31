import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Pure rules for the guest payments ledger: what an owner may record, what a
 * Razorpay webhook says was paid, and how a booking's received total reads
 * against the payments listed under it. No DB, no network.
 */

export const PAYMENT_METHODS = ["upi", "razorpay", "bank", "cash", "ota"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const METHOD_LABELS: Record<PaymentMethod, string> = {
  upi: "Direct UPI",
  razorpay: "Razorpay",
  bank: "Bank transfer",
  cash: "Cash",
  ota: "OTA payout",
};

/** Kept out of the security deposit: never typed in "Record payment", only by a deduction. */
export const DEPOSIT_METHOD_LABEL = "From security deposit";

// One stay never costs more than this; a bigger figure is a typo.
const MAX_PAISE = 10_00_000_00;

export type RecordInput = { amountPaise: number; method: PaymentMethod; reference: string | null; paidOn: string };

/** Validates the owner's "Record payment" form. `today` is YYYY-MM-DD in India. */
export function parseRecordInput(body: unknown, today: string): { ok: true; value: RecordInput } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const rupees = typeof b.amountRupees === "number" ? b.amountRupees : Number(String(b.amountRupees ?? "").replace(/[,₹\s]/g, ""));
  if (!Number.isFinite(rupees) || rupees <= 0 || !Number.isInteger(rupees)) {
    return { ok: false, error: "Enter the amount in whole rupees." };
  }
  const amountPaise = rupees * 100;
  if (amountPaise > MAX_PAISE) return { ok: false, error: "That amount looks too large for one stay." };
  const method = String(b.method ?? "") as PaymentMethod;
  if (!PAYMENT_METHODS.includes(method)) return { ok: false, error: "Pick how it was paid." };
  const reference = typeof b.reference === "string" && b.reference.trim() ? b.reference.trim().slice(0, 80) : null;
  const paidOn = typeof b.paidOn === "string" && b.paidOn ? b.paidOn : today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || Number.isNaN(Date.parse(paidOn))) return { ok: false, error: "Pick the date it was paid." };
  if (paidOn > today) return { ok: false, error: "The payment date can't be in the future." };
  return { ok: true, value: { amountPaise, method, reference, paidOn } };
}

/** Razorpay signs the raw webhook body with HMAC-SHA256 (hex) using the webhook secret. */
export function razorpayWebhookValid(rawBody: Buffer | undefined, signature: string | undefined, secret: string): boolean {
  if (!rawBody || !signature || !secret) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export type WebhookPayment = {
  paymentId: string;
  orderId: string | null;
  amountPaise: number;
  contact: string | null;
  text: string;
  paidAt: Date;
};

/** The captured INR payment in a `payment.captured` webhook, or null for anything else. */
export function capturedFromWebhook(body: unknown): WebhookPayment | null {
  const b = body as { event?: unknown; payload?: { payment?: { entity?: Record<string, unknown> } } } | null;
  if (b?.event !== "payment.captured") return null;
  const p = b.payload?.payment?.entity;
  if (!p || typeof p.id !== "string" || !/^pay_[A-Za-z0-9]+$/.test(p.id)) return null;
  if (p.currency !== "INR" || typeof p.amount !== "number" || !Number.isInteger(p.amount) || p.amount <= 0) return null;
  const notes = p.notes && typeof p.notes === "object" ? Object.values(p.notes as Record<string, unknown>).map(String) : [];
  const text = [typeof p.description === "string" ? p.description : "", ...notes].join(" ").slice(0, 500);
  const created = typeof p.created_at === "number" ? new Date(p.created_at * 1000) : new Date();
  return {
    paymentId: p.id,
    orderId: typeof p.order_id === "string" ? p.order_id : null,
    amountPaise: p.amount,
    contact: typeof p.contact === "string" ? p.contact.replace(/\D/g, "").slice(-10) || null : null,
    text,
    paidAt: Number.isNaN(created.getTime()) ? new Date() : created,
  };
}

/** Raj Kuthir's own booking reference (RK-17SEP-7K4MQ) inside free text, upper-cased. */
export function bookingReferenceIn(text: string): string | null {
  const m = /\bRK-\d{1,2}[A-Z]{3}-[2-9A-HJKMNP-TV-Z]{5}\b/i.exec(text);
  return m ? m[0].toUpperCase() : null;
}

export type LedgerRow = { id: string; amountPaise: number; method: string; reference: string | null; paidOn: string; source: string };

/**
 * The booking's received total next to the payments listed under it. Money
 * recorded before the ledger existed (or by the older "mark paid" steps) shows
 * as one "recorded earlier" line, so the rows always add up to the total.
 */
export function ledgerView(receivedPaise: number | null, rows: LedgerRow[]) {
  const listed = rows.reduce((sum, r) => sum + r.amountPaise, 0);
  const received = Math.max(receivedPaise ?? 0, listed);
  return { rows, earlierPaise: received - listed, receivedPaise: received };
}
