import { pool } from "@workspace/db";

import { logger } from "./logger";
import { DEPOSIT_PAISE, newDepositToken } from "./deposit-rules";

/**
 * Normalized refundable-deposit ledger.
 * - booking_security_deposits: the obligation and guest-facing token
 * - security_deposit_payments: provider orders and captured payments
 * - security_deposit_refunds: refund lifecycle, separate from payment capture
 *
 * Legacy booking_deposits is retained as a migration source; no destructive
 * DDL is performed. Migration is idempotent and copies historical values.
 */
export const DEPOSITS_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS booking_deposits (
  booking_id uuid PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE,
  amount_paise integer NOT NULL DEFAULT 250000,
  order_id text,
  payment_id text,
  paid_at timestamptz,
  refund_id text,
  refund_status text,
  created_at timestamptz NOT NULL DEFAULT now()
);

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
  legacy_booking_id uuid UNIQUE REFERENCES bookings(id) ON DELETE SET NULL,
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

-- Import legacy rows without changing or deleting their source records.
INSERT INTO booking_security_deposits (booking_id, token, amount_paise, created_at)
SELECT booking_id, token, amount_paise, created_at
FROM booking_deposits
ON CONFLICT (booking_id) DO NOTHING;

INSERT INTO security_deposit_payments
  (deposit_id, provider, legacy_booking_id, order_id, payment_id, amount_paise, status, paid_at, created_at)
SELECT d.id, 'razorpay', old.booking_id, old.order_id, old.payment_id, old.amount_paise,
       CASE WHEN old.paid_at IS NOT NULL THEN 'captured' ELSE 'created' END,
       old.paid_at, old.created_at
FROM booking_deposits old
JOIN booking_security_deposits d ON d.booking_id = old.booking_id
WHERE old.order_id IS NOT NULL OR old.payment_id IS NOT NULL OR old.paid_at IS NOT NULL OR old.refund_id IS NOT NULL
ON CONFLICT (legacy_booking_id) DO NOTHING;

INSERT INTO security_deposit_refunds
  (payment_id, provider_refund_id, amount_paise, status, created_at, processed_at)
SELECT p.id, old.refund_id, p.amount_paise,
       CASE WHEN lower(coalesce(old.refund_status, '')) IN ('processed', 'succeeded', 'refunded')
            THEN 'processed' ELSE 'pending' END,
       coalesce(old.paid_at, old.created_at),
       CASE WHEN lower(coalesce(old.refund_status, '')) IN ('processed', 'succeeded', 'refunded')
            THEN coalesce(old.paid_at, old.created_at) ELSE NULL END
FROM booking_deposits old
JOIN booking_security_deposits d ON d.booking_id = old.booking_id
JOIN security_deposit_payments p ON p.legacy_booking_id = old.booking_id
WHERE old.refund_id IS NOT NULL
ON CONFLICT DO NOTHING;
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
     VALUES ($1, $2, $3) ON CONFLICT (booking_id) DO NOTHING`,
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
    `SELECT d.booking_id AS "bookingId", b.guest_name AS "guestName", b.reference,
            b.check_in::text AS "checkIn", b.check_out::text AS "checkOut", b.status::text AS status,
            d.amount_paise AS "amountPaise", p.order_id AS "orderId", p.payment_id AS "paymentId",
            p.paid_at AS "paidAt"
     FROM booking_security_deposits d
     JOIN bookings b ON b.id = d.booking_id
     LEFT JOIN LATERAL (
       SELECT order_id, payment_id, paid_at
       FROM security_deposit_payments
       WHERE deposit_id = d.id
       ORDER BY created_at DESC
       LIMIT 1
     ) p ON true
     WHERE d.token = $1`,
    [token],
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
       AND p.status <> 'captured'`,
    [token, orderId, paymentId],
  );
  return (rowCount ?? 0) > 0;
}
