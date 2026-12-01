import { pool } from "@workspace/db";

import { logger } from "./logger";
import { newDepositToken } from "./deposit-rules";

/**
 * One deposit row per booking: its link token, the Razorpay order and
 * payment, and (later) the refund. A table of its own, created on first use
 * (additive, idempotent); bookings is untouched.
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
`;

let migration: Promise<boolean> | null = null;

export function ensureDepositsTable(): Promise<boolean> {
  if (!migration) {
    migration = pool.query(DEPOSITS_MIGRATION_SQL).then(
      () => true,
      (error: unknown) => {
        logger.error({ err: error }, "Could not create booking_deposits");
        migration = null;
        return false;
      },
    );
  }
  return migration;
}

/** The booking's deposit link token, made on first use. Null if the table can't be reached. */
export async function depositTokenFor(bookingId: string): Promise<{ token: string; paid: boolean } | null> {
  if (!(await ensureDepositsTable())) return null;
  await pool.query(
    "INSERT INTO booking_deposits (booking_id, token) VALUES ($1, $2) ON CONFLICT (booking_id) DO NOTHING",
    [bookingId, newDepositToken()],
  );
  const { rows } = await pool.query<{ token: string; paid: boolean }>(
    "SELECT token, paid_at IS NOT NULL AS paid FROM booking_deposits WHERE booking_id = $1",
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
  paidAt: Date | null;
};

export async function depositByToken(token: string): Promise<DepositView | null> {
  if (!(await ensureDepositsTable())) return null;
  const { rows } = await pool.query<DepositView>(
    `SELECT d.booking_id AS "bookingId", b.guest_name AS "guestName", b.reference, b.check_in::text AS "checkIn",
            b.check_out::text AS "checkOut", b.status::text AS status, d.amount_paise AS "amountPaise",
            d.order_id AS "orderId", d.paid_at AS "paidAt"
     FROM booking_deposits d JOIN bookings b ON b.id = d.booking_id WHERE d.token = $1`,
    [token],
  );
  return rows[0] ?? null;
}

export async function recordDepositOrder(token: string, orderId: string): Promise<void> {
  await pool.query("UPDATE booking_deposits SET order_id = $2 WHERE token = $1 AND paid_at IS NULL", [token, orderId]);
}

/** Marks the deposit paid once. True only the first time, so the owner alert fires once. */
export async function markDepositPaid(token: string, orderId: string, paymentId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    "UPDATE booking_deposits SET payment_id = $3, paid_at = now() WHERE token = $1 AND order_id = $2 AND paid_at IS NULL",
    [token, orderId, paymentId],
  );
  return (rowCount ?? 0) > 0;
}
