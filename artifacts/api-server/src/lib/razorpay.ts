import { readRazorpayConfig, type RazorpayConfig } from "./razorpay-rules";
import { logger } from "./logger";

/**
 * Razorpay Standard Checkout, over plain fetch. When RAZORPAY_KEY_ID and
 * RAZORPAY_KEY_SECRET are set, Book & Pay takes online payments through
 * Razorpay instead of Cashfree. The secret never leaves the server; the key
 * id is public and goes to the browser to open the checkout.
 */

export function razorpayConfig(): RazorpayConfig | null {
  return readRazorpayConfig(process.env);
}

export class RazorpayError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function call<T>(config: RazorpayConfig, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`).toString("base64")}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const parsed = (await response.json().catch(() => null)) as { error?: { description?: string; code?: string } } | null;
  if (!response.ok) {
    logger.warn({ status: response.status, code: parsed?.error?.code, path: path.split("/").slice(0, 2).join("/") }, "Razorpay call failed");
    throw new RazorpayError(parsed?.error?.description ?? `Razorpay answered ${response.status}`, response.status);
  }
  return parsed as T;
}

export type RazorpayOrder = { id: string; amount: number; amount_paid: number; currency: string; status: string };

export type RazorpayPayment = {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  /** Also returned by GET /payments/:id; read by the mail sync's payment filing. */
  contact?: string | null;
  description?: string | null;
  notes?: Record<string, unknown> | unknown[] | null;
  created_at?: number;
  amount_refunded?: number;
};

export function createRazorpayOrder(
  config: RazorpayConfig,
  input: { amountPaise: number; receipt: string; notes: Record<string, string> },
): Promise<RazorpayOrder> {
  if (!Number.isInteger(input.amountPaise) || input.amountPaise < 100) {
    throw new RazorpayError("Razorpay needs at least ₹1 (100 paise).", 400);
  }
  return call(config, "POST", "/orders", {
    amount: input.amountPaise,
    currency: "INR",
    receipt: input.receipt.slice(0, 40),
    notes: input.notes,
  });
}

export type RazorpayPaymentLink = {
  id: string;
  short_url: string;
  amount: number;
  amount_paid?: number;
  status: string;
  expire_by?: number;
  payments?: Array<{ payment_id: string; amount: number; status: string }> | null;
};

/** A Razorpay Payment Link (Agent Ryan's /paylink). The body comes from pay-link-command-rules. */
export function createRazorpayPaymentLink(config: RazorpayConfig, body: Record<string, unknown>): Promise<RazorpayPaymentLink> {
  return call(config, "POST", "/payment_links", body);
}

export function getRazorpayPaymentLink(config: RazorpayConfig, id: string): Promise<RazorpayPaymentLink> {
  return call(config, "GET", `/payment_links/${encodeURIComponent(id)}`);
}

/** Closes a payment link so it can no longer be paid (a superseded balance link). */
export function cancelRazorpayPaymentLink(config: RazorpayConfig, id: string): Promise<RazorpayPaymentLink> {
  return call(config, "POST", `/payment_links/${encodeURIComponent(id)}/cancel`, {});
}

export function getRazorpayOrder(config: RazorpayConfig, id: string): Promise<RazorpayOrder> {
  return call(config, "GET", `/orders/${encodeURIComponent(id)}`);
}

export async function getRazorpayOrderPayments(config: RazorpayConfig, id: string): Promise<RazorpayPayment[]> {
  const body = await call<{ items?: RazorpayPayment[] }>(config, "GET", `/orders/${encodeURIComponent(id)}/payments`);
  return body.items ?? [];
}

export type RazorpayRefund = { id: string; amount: number; status: string; receipt?: string | null; payment_id?: string; created_at?: number; /** rrn: the bank's transaction number, which Razorpay gets a few minutes after the refund starts. */ acquirer_data?: { rrn?: string | null } | null };

export function createRazorpayRefund(
  config: RazorpayConfig,
  paymentId: string,
  input: { amountPaise: number; receipt: string; note: string; speed?: "optimum" },
): Promise<RazorpayRefund> {
  return call(config, "POST", `/payments/${encodeURIComponent(paymentId)}/refund`, {
    amount: input.amountPaise,
    ...(input.speed ? { speed: input.speed } : {}),
    receipt: input.receipt.slice(0, 40),
    notes: { note: input.note.slice(0, 250) },
  });
}

export function getRazorpayPayment(config: RazorpayConfig, id: string): Promise<RazorpayPayment> {
  return call(config, "GET", `/payments/${encodeURIComponent(id)}`);
}

export function getRazorpayRefund(config: RazorpayConfig, refundId: string): Promise<RazorpayRefund> {
  return call(config, "GET", `/refunds/${encodeURIComponent(refundId)}`);
}

export async function getRazorpayPaymentRefunds(config: RazorpayConfig, paymentId: string): Promise<RazorpayRefund[]> {
  const body = await call<{ items?: RazorpayRefund[] }>(config, "GET", `/payments/${encodeURIComponent(paymentId)}/refunds`);
  return body.items ?? [];
}

/** Payments made on this account between two times (unix seconds), newest first, up to `pages` × 100. */
export async function listRazorpayPayments(config: RazorpayConfig, from: number, to: number, pages = 3): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let page = 0; page < pages; page++) {
    const body = await call<{ items?: unknown[] }>(config, "GET", `/payments?from=${Math.floor(from)}&to=${Math.floor(to)}&count=100&skip=${page * 100}`);
    const items = body.items ?? [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}
