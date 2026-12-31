import { pool } from "@workspace/db";

import type { DepositRecord } from "./invoice-rules";
import { logger } from "./logger";
import { deductionsFromConsole } from "./booking-charges-repo";
import { DEPOSIT_PAISE, newDepositToken, refundNoticeRef } from "./deposit-rules";

/**
 * Normalized refundable-deposit ledger.
 * - booking_security_deposits: the obligation and guest-facing token
 * - security_deposit_payments: provider orders and captured payments
 * - security_deposit_refunds: refund lifecycle, separate from payment capture
 *
 * This ledger is forward-only: it does not read, import, or rewrite rows in
 * the legacy booking_deposits table. New obligations are created only for
 * stays checking in on or after 2026-12-04 (India business date).
 */
export const DEPOSITS_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS booking_security_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id uuid NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE,
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS security_deposit_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_id uuid NOT NULL REFERENCES booking_security_deposits(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'razorpay',
  order_id text UNIQUE,
  payment_id text UNIQUE,
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'captured', 'failed')),
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS security_deposit_payment_deposit_idx
  ON security_deposit_payments (deposit_id, created_at DESC);

CREATE TABLE IF NOT EXISTS security_deposit_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES security_deposit_payments(id) ON DELETE CASCADE,
  provider_refund_id text UNIQUE,
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  status text NOT NULL CHECK (status IN ('pending', 'processed', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX IF NOT EXISTS security_deposit_refund_payment_idx
  ON security_deposit_refunds (payment_id, created_at DESC);
ALTER TABLE security_deposit_refunds ADD COLUMN IF NOT EXISTS method text NOT NULL DEFAULT 'razorpay';
ALTER TABLE security_deposit_refunds ADD COLUMN IF NOT EXISTS manual_ref text;
ALTER TABLE security_deposit_refunds ADD COLUMN IF NOT EXISTS notify_guest boolean NOT NULL DEFAULT false;
ALTER TABLE security_deposit_refunds ADD COLUMN IF NOT EXISTS deduction_paise integer NOT NULL DEFAULT 0;
ALTER TABLE security_deposit_refunds ADD COLUMN IF NOT EXISTS deduction_note text;
-- At most one live (pending or processed) refund per payment: this is what makes a refund claimable once.
CREATE UNIQUE INDEX IF NOT EXISTS security_deposit_refund_live_idx
  ON security_deposit_refunds (payment_id) WHERE status IN ('pending', 'processed');

`;

let migration: Promise<boolean> | null = null;

export function ensureDepositsTable(): Promise<boolean> {
  if (!migration) {
    migration = pool.query(DEPOSITS_MIGRATION_SQL).then(
      () => true,
      (error: unknown) => {
        logger.error({ err: error }, "Could not migrate normalized security deposits");
        migration = null;
        return false;
      },
    );
  }
  return migration;
}

/** Ensure a single deposit obligation exists for a booking. */
export async function depositTokenFor(bookingId: string): Promise<{ token: string; paid: boolean } | null> {
  if (!(await ensureDepositsTable())) return null;
  await pool.query(
    `INSERT INTO booking_security_deposits (booking_id, token, amount_paise)
     SELECT b.id, $2, $3
     FROM bookings b
     WHERE b.id = $1 AND b.check_in::date >= DATE '2026-12-04'
     ON CONFLICT (booking_id) DO NOTHING`,
    [bookingId, newDepositToken(), DEPOSIT_PAISE],
  );
  const { rows } = await pool.query<{ token: string; paid: boolean }>(
    `SELECT d.token,
       EXISTS (SELECT 1 FROM security_deposit_payments p
               WHERE p.deposit_id = d.id AND p.status = 'captured') AS paid
     FROM booking_security_deposits d WHERE d.booking_id = $1`,
    [bookingId],
  );
  return rows[0] ?? null;
}

export type DepositView = {
  bookingId: string;
  guestName: string | null;
  guestPhone?: string | null;
  reference: string | null;
  checkIn: string;
  checkOut: string;
  status: string;
  amountPaise: number;
  orderId: string | null;
  paymentId: string | null;
  paidAt: Date | null;
};

export async function depositByToken(token: string): Promise<DepositView | null> {
  if (!(await ensureDepositsTable())) return null;
  const { rows } = await pool.query<DepositView>(
    `SELECT d.booking_id AS "bookingId", b.guest_name AS "guestName", b.guest_phone AS "guestPhone", b.reference,
            b.check_in::text AS "checkIn", b.check_out::text AS "checkOut", b.status::text AS status,
            d.amount_paise AS "amountPaise", p.order_id AS "orderId", p.payment_id AS "paymentId",
            p.paid_at AS "paidAt"
     FROM booking_security_deposits d
     JOIN bookings b ON b.id = d.booking_id
     LEFT JOIN LATERAL (
       SELECT order_id, payment_id, paid_at
       FROM security_deposit_payments
       WHERE deposit_id = d.id
       ORDER BY (status = 'captured') DESC, created_at DESC
       LIMIT 1
     ) p ON true
     WHERE d.token = $1`,
    [token],
  );
  return rows[0] ?? null;
}

/** Confirm that an order belongs to this token, regardless of newer attempts. */
export async function depositOrderForToken(token: string, orderId: string): Promise<{ amountPaise: number; paymentId: string | null; paidAt: Date | null } | null> {
  if (!(await ensureDepositsTable())) return null;
  const { rows } = await pool.query<{ amountPaise: number; paymentId: string | null; paidAt: Date | null }>(
    `SELECT d.amount_paise AS "amountPaise", p.payment_id AS "paymentId", p.paid_at AS "paidAt"
       FROM booking_security_deposits d
       JOIN security_deposit_payments p ON p.deposit_id = d.id
      WHERE d.token = $1 AND p.order_id = $2`,
    [token, orderId],
  );
  return rows[0] ?? null;
}

export async function recordDepositOrder(token: string, orderId: string): Promise<void> {
  await pool.query(
    `INSERT INTO security_deposit_payments (deposit_id, order_id, amount_paise, status)
     SELECT id, $2, amount_paise, 'created'
     FROM booking_security_deposits WHERE token = $1
     ON CONFLICT (order_id) DO NOTHING`,
    [token, orderId],
  );
}

/** Captures one matching order exactly once; duplicate webhook/browser verifies are harmless. */
export async function markDepositPaid(token: string, orderId: string, paymentId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE security_deposit_payments p
       SET payment_id = $3, status = 'captured', paid_at = now()
       FROM booking_security_deposits d
     WHERE p.deposit_id = d.id AND d.token = $1 AND p.order_id = $2
       AND p.amount_paise = d.amount_paise
       AND p.status <> 'captured' AND (p.payment_id IS NULL OR p.payment_id = $3)`,
    [token, orderId, paymentId],
  );
  return (rowCount ?? 0) > 0;
}

/** The guest's newest unpaid order from the last day, so a second tab or retry reuses it instead of opening another. */
export async function openDepositOrder(token: string): Promise<string | null> {
  const { rows } = await pool.query<{ order_id: string }>(
    `SELECT p.order_id FROM security_deposit_payments p
       JOIN booking_security_deposits d ON d.id = p.deposit_id
      WHERE d.token = $1 AND p.status = 'created' AND p.order_id IS NOT NULL
        AND p.created_at > now() - interval '1 day'
      ORDER BY p.created_at DESC LIMIT 1`,
    [token],
  );
  return rows[0]?.order_id ?? null;
}

/** Unsettled orders from the last 7 days for the reconciler. Never creates the tables: no table, nothing to do. */
export async function unsettledDepositOrders(limit = 50): Promise<{ token: string; orderId: string; amountPaise: number; bookingId: string; guestName: string | null }[]> {
  const { rows: exists } = await pool.query<{ t: string | null }>(`SELECT to_regclass('security_deposit_payments') AS t`);
  if (!exists[0]?.t) return [];
  const { rows } = await pool.query(
    `SELECT d.token, p.order_id AS "orderId", p.amount_paise AS "amountPaise", d.booking_id AS "bookingId", b.guest_name AS "guestName"
       FROM security_deposit_payments p
       JOIN booking_security_deposits d ON d.id = p.deposit_id
       JOIN bookings b ON b.id = d.booking_id
      WHERE p.status = 'created' AND p.order_id IS NOT NULL AND p.created_at > now() - interval '7 days'
      ORDER BY p.created_at LIMIT $1`,
    [limit],
  );
  return rows;
}

export type DueDeposit = {
  bookingId: string;
  guestName: string | null;
  reference: string | null;
  checkIn: string;
  checkOut: string;
  status: string;
  amountPaise: number;
  payments: number;
  /** Every payment has a Razorpay pay_ id, so it can be refunded through Razorpay. False: recorded as paid by UPI (or with a non-pay_ reference). */
  razorpay: boolean;
};

/** Online-paid deposits with at least one captured payment that has no live refund, one row per booking. Never creates tables. */
export async function dueDeposits(): Promise<DueDeposit[]> {
  const { rows: exists } = await pool.query<{ t: string | null }>(`SELECT to_regclass('security_deposit_refunds') AS t`);
  if (!exists[0]?.t) return [];
  const { rows } = await pool.query<DueDeposit>(
    `SELECT d.booking_id AS "bookingId", b.guest_name AS "guestName", b.reference,
            b.check_in::text AS "checkIn", b.check_out::text AS "checkOut", b.status::text AS status,
            SUM(p.amount_paise)::int AS "amountPaise", COUNT(*)::int AS payments,
            bool_and(p.payment_id ~ '^pay_[A-Za-z0-9]{8,30}$') AS razorpay
       FROM booking_security_deposits d
       JOIN bookings b ON b.id = d.booking_id
       JOIN security_deposit_payments p ON p.deposit_id = d.id AND p.status = 'captured' AND p.payment_id IS NOT NULL
      WHERE NOT EXISTS (SELECT 1 FROM security_deposit_refunds r WHERE r.payment_id = p.id AND r.status IN ('pending', 'processed'))
      GROUP BY d.booking_id, b.guest_name, b.reference, b.check_in, b.check_out, b.status
      ORDER BY b.check_out, b.reference`,
  );
  return rows;
}

export type RefundClaim = { id: string; rzpPaymentId: string; amountPaise: number };

/**
 * Claims a pending refund row for every unrefunded captured payment of the booking. Two racing calls cannot both claim the same payment.
 * A deduction (damages) applies only to a booking with one payment; the caller checks that.
 */
export async function claimDepositRefunds(
  bookingId: string,
  deduction: { paise: number; note: string | null } = { paise: 0, note: null },
): Promise<RefundClaim[]> {
  await ensureDepositsTable();
  const { rows } = await pool.query<RefundClaim>(
    `WITH c AS (
       INSERT INTO security_deposit_refunds (payment_id, amount_paise, status, deduction_paise, deduction_note)
       SELECT p.id, p.amount_paise - $2, 'pending', $2, $3
         FROM security_deposit_payments p JOIN booking_security_deposits d ON d.id = p.deposit_id
        WHERE d.booking_id = $1 AND p.status = 'captured' AND p.payment_id IS NOT NULL
       ON CONFLICT (payment_id) WHERE status IN ('pending', 'processed') DO NOTHING
       RETURNING id, payment_id, amount_paise)
     SELECT c.id, p.payment_id AS "rzpPaymentId", c.amount_paise AS "amountPaise"
       FROM c JOIN security_deposit_payments p ON p.id = c.payment_id`,
    [bookingId, deduction.paise, deduction.note],
  );
  return rows;
}

/**
 * Records a deposit the guest paid outside the deposit page: to the owner's
 * UPI, or by a Razorpay link or QR. A Razorpay payment id (pay_…) is kept as
 * is, so a later refund goes back through Razorpay; a UPI payment keeps its
 * reference. Creates the booking's deposit first if it has none yet.
 */
export async function recordOutsideDepositPayment(
  bookingId: string,
  reference: string | null,
  razorpay: boolean,
): Promise<{ ok: true; amountPaise: number } | { ok: false; status: number; error: string }> {
  const deposit = await depositTokenFor(bookingId);
  if (!deposit) return { ok: false, status: 404, error: "No deposit can be kept for that booking." };
  if (deposit.paid) return { ok: false, status: 409, error: "The deposit is already recorded as paid." };
  const orderId = `outside_${Date.now()}_${bookingId.slice(0, 8)}`;
  const paymentId = razorpay && reference ? reference : `upi_${(reference ?? "").replace(/[^A-Za-z0-9/_-]/g, "").slice(0, 60) || Date.now()}`;
  await recordDepositOrder(deposit.token, orderId);
  await pool.query("UPDATE security_deposit_payments SET provider = $2 WHERE order_id = $1", [orderId, razorpay ? "razorpay" : "upi"]);
  if (!(await markDepositPaid(deposit.token, orderId, paymentId))) {
    return { ok: false, status: 409, error: "Could not record it: that payment reference is already used, or the deposit changed meanwhile." };
  }
  const { rows } = await pool.query<{ amount: number }>("SELECT amount_paise AS amount FROM booking_security_deposits WHERE token = $1", [deposit.token]);
  return { ok: true, amountPaise: rows[0]?.amount ?? DEPOSIT_PAISE };
}

/** Records where a claimed refund ended up. A failed row frees the payment to be claimed again. */
export async function finishDepositRefund(id: string, providerRefundId: string | null, status: "pending" | "processed" | "failed"): Promise<void> {
  await pool.query(
    `UPDATE security_deposit_refunds
        SET provider_refund_id = COALESCE($2, provider_refund_id), status = $3,
            processed_at = CASE WHEN $3 = 'processed' THEN now() ELSE processed_at END
      WHERE id = $1`,
    [id, providerRefundId, status],
  );
}

/** What the guest's refund notice quotes: the Razorpay refund reference ("" for a manual one); null while no notice should be sent. Never creates tables. */
export async function depositRefundReference(bookingId: string): Promise<string | null> {
  const { rows: exists } = await pool.query<{ t: string | null }>(`SELECT to_regclass('security_deposit_refunds') AS t`);
  if (!exists[0]?.t || !(await ensureDepositsTable())) return null;
  const { rows } = await pool.query<{ method: string; notifyGuest: boolean; providerRefundId: string | null; deductionPaise: number }>(
    `SELECT r.method, r.notify_guest AS "notifyGuest", r.provider_refund_id AS "providerRefundId", r.deduction_paise AS "deductionPaise" FROM security_deposit_refunds r
       JOIN security_deposit_payments p ON p.id = r.payment_id
       JOIN booking_security_deposits d ON d.id = p.deposit_id
      WHERE d.booking_id = $1 AND r.status = 'processed'
      ORDER BY r.created_at DESC LIMIT 1`,
    [bookingId],
  );
  return rows[0] ? refundNoticeRef(rows[0]) : null;
}

/** Records a claimed refund as paid back outside Razorpay. Money never moves here. */
export async function finishManualRefund(id: string, reference: string | null): Promise<void> {
  await pool.query(
    `UPDATE security_deposit_refunds SET status = 'processed', method = 'manual', manual_ref = $2, processed_at = now() WHERE id = $1`,
    [id, reference],
  );
}

/** The owner chose to tell the guest about a manual refund. True once per booking; false if there is none, it was already allowed, or part was kept (the template says ₹2,500). */
export async function allowManualRefundNotice(bookingId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE security_deposit_refunds r SET notify_guest = true
       FROM security_deposit_payments p JOIN booking_security_deposits d ON d.id = p.deposit_id
      WHERE r.payment_id = p.id AND d.booking_id = $1 AND r.method = 'manual' AND r.status = 'processed' AND NOT r.notify_guest AND r.deduction_paise = 0`,
    [bookingId],
  );
  return (rowCount ?? 0) > 0;
}

/** Refund rows still unfinished, for the reconciler. Never creates tables. */
export async function pendingDepositRefunds(): Promise<{ id: string; refundId: string | null; rzpPaymentId: string; stale: boolean }[]> {
  const { rows: exists } = await pool.query<{ t: string | null }>(`SELECT to_regclass('security_deposit_refunds') AS t`);
  if (!exists[0]?.t) return [];
  const { rows } = await pool.query(
    `SELECT r.id, r.provider_refund_id AS "refundId", p.payment_id AS "rzpPaymentId",
            r.created_at < now() - interval '10 minutes' AS stale
       FROM security_deposit_refunds r JOIN security_deposit_payments p ON p.id = r.payment_id
      WHERE r.status = 'pending' AND p.payment_id IS NOT NULL ORDER BY r.created_at LIMIT 50`,
  );
  return rows;
}

/**
 * Confirmed stays a Razorpay payment made on `paidOn` (YYYY-MM-DD, India)
 * could be the deposit for: the stay has not ended by then, checks in within
 * two weeks of it, and falls under the deposit rule. `paid` marks a stay
 * whose deposit is already recorded, so the same money is never filed twice.
 * The caller picks the one whose guest mobile matches (depositStayFor).
 */
export async function depositStaysAround(paidOn: string): Promise<{ bookingId: string; phone: string | null; checkIn: string; checkOut: string; paid: boolean }[]> {
  await ensureDepositsTable();
  const { rows } = await pool.query<{ bookingId: string; phone: string | null; checkIn: string; checkOut: string; paid: boolean }>(
    `SELECT b.id AS "bookingId", b.guest_phone AS phone, b.check_in::text AS "checkIn", b.check_out::text AS "checkOut",
            EXISTS (SELECT 1 FROM booking_security_deposits d
                      JOIN security_deposit_payments p ON p.deposit_id = d.id AND p.status = 'captured'
                     WHERE d.booking_id = b.id) AS paid
       FROM bookings b
      WHERE b.status = 'confirmed' AND b.check_in::date >= DATE '2026-12-04'
        AND b.check_out::date >= $1::date AND b.check_in::date <= $1::date + 14`,
    [paidOn],
  );
  return rows;
}

/**
 * When the booking's deposit was first recorded as paid, with its check-out
 * day, for the check-in welcome's last check. Null when it is not paid.
 */
export async function depositPaidAtFor(bookingId: string): Promise<{ paidAt: Date; checkOut: string } | null> {
  const { rows } = await pool.query<{ paidAt: Date | null; checkOut: string }>(
    `SELECT min(p.paid_at) AS "paidAt", b.check_out::text AS "checkOut"
       FROM bookings b
       JOIN booking_security_deposits d ON d.booking_id = b.id
       JOIN security_deposit_payments p ON p.deposit_id = d.id AND p.status = 'captured'
      WHERE b.id = $1
      GROUP BY b.check_out`,
    [bookingId],
  );
  return rows[0]?.paidAt ? { paidAt: rows[0].paidAt, checkOut: rows[0].checkOut } : null;
}

/** The stay's deposit as recorded: when it came in and what has gone back. Null when it is not paid. */
export async function depositRecordFor(bookingId: string): Promise<DepositRecord | null> {
  if (!(await ensureDepositsTable())) throw new Error("The security deposit tables are not ready.");
  const { rows } = await pool.query<{ paidPaise: number; paidOn: string | null; refundedPaise: number; refundedOn: string | null }>(
    `SELECT COALESCE(sum(p.amount_paise), 0)::int AS "paidPaise",
            to_char(min(COALESCE(p.paid_at, p.created_at)) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS "paidOn",
            COALESCE(sum(r.amount), 0)::int AS "refundedPaise",
            to_char(max(r.at) AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS "refundedOn"
       FROM booking_security_deposits d
       JOIN security_deposit_payments p ON p.deposit_id = d.id AND p.status = 'captured'
       LEFT JOIN LATERAL (
         SELECT sum(f.amount_paise) AS amount, max(COALESCE(f.processed_at, f.created_at)) AS at
           FROM security_deposit_refunds f WHERE f.payment_id = p.id AND f.status = 'processed'
       ) r ON true
      WHERE d.booking_id = $1`,
    [bookingId],
  );
  const row = rows[0];
  if (!row?.paidOn) return null;
  const kept = await depositKept(bookingId);
  return { ...row, paidOn: row.paidOn, keptPaise: kept.paise, keptNote: kept.note };
}

/** What was kept out of the deposit, from the refund (Ryan's /deduct) or the console, whichever is more. */
export async function depositKept(bookingId: string): Promise<{ paise: number; note: string | null }> {
  const { rows } = await pool.query<{ paise: number; note: string | null }>(
    `SELECT COALESCE(sum(f.deduction_paise), 0)::int AS paise, max(f.deduction_note) AS note
       FROM security_deposit_refunds f JOIN security_deposit_payments p ON p.id = f.payment_id JOIN booking_security_deposits d ON d.id = p.deposit_id
      WHERE d.booking_id = $1 AND f.status IN ('pending', 'processed')`,
    [bookingId],
  );
  const noted = await deductionsFromConsole(bookingId);
  return noted.paise > rows[0]!.paise ? noted : rows[0]!;
}

/** The deposit a Razorpay payment id was recorded against, with how many captured payments that deposit has. */
export async function depositByRazorpayPayment(paymentId: string): Promise<{ bookingId: string; amountPaise: number; payments: number } | null> {
  const { rows: exists } = await pool.query<{ t: string | null }>(`SELECT to_regclass('security_deposit_payments') AS t`);
  if (!exists[0]?.t) return null;
  const { rows } = await pool.query<{ bookingId: string; amountPaise: number; payments: number }>(
    `SELECT d.booking_id AS "bookingId", p.amount_paise AS "amountPaise",
            (SELECT COUNT(*)::int FROM security_deposit_payments q WHERE q.deposit_id = d.id AND q.status = 'captured') AS payments
       FROM security_deposit_payments p JOIN booking_security_deposits d ON d.id = p.deposit_id
      WHERE p.payment_id = $1 AND p.status = 'captured'`,
    [paymentId],
  );
  return rows[0] ?? null;
}

/**
 * A refund the owner made in the Razorpay dashboard, recorded on the deposit
 * it paid back (anything kept back is the deduction). Kept as "refunded
 * outside the site": no guest message, as with Ryan's "Already refunded
 * outside Razorpay", whose "Send refund notice" button still works after.
 * False when it was already recorded or the deposit has several payments.
 */
export async function recordDashboardDepositRefund(paymentId: string, refundId: string, refundPaise: number): Promise<boolean> {
  const deposit = await depositByRazorpayPayment(paymentId);
  if (!deposit || deposit.payments !== 1 || refundPaise <= 0 || refundPaise > deposit.amountPaise) return false;
  const kept = deposit.amountPaise - refundPaise;
  const claims = await claimDepositRefunds(deposit.bookingId, { paise: kept, note: kept ? "Kept back when refunded in Razorpay" : null });
  if (!claims.length) return false;
  for (const claim of claims) await finishManualRefund(claim.id, refundId);
  return true;
}
