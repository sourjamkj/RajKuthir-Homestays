import { pool } from "@workspace/db";

import { logger } from "./logger";
import { bookingReferenceIn, type LedgerRow, type RecordInput, type WebhookPayment } from "./guest-payments-rules";

/**
 * One row per payment a guest made for a stay: recorded by the owner, or
 * captured by Razorpay outside the site's own checkouts (payment links, QR).
 * A recorded row adds its amount to the booking's received total in the same
 * transaction, so the total and the list never disagree. Raw SQL and its own
 * table, like crm_guests: nothing that reads bookings can break on it.
 */
const GUEST_PAYMENTS_SQL = `
CREATE TABLE IF NOT EXISTS guest_payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id          uuid REFERENCES bookings(id) ON DELETE SET NULL,
  phone               text,
  amount_paise        integer NOT NULL CHECK (amount_paise > 0),
  method              text NOT NULL,
  reference           text,
  paid_on             date NOT NULL,
  source              text NOT NULL,
  status              text NOT NULL DEFAULT 'recorded',
  razorpay_payment_id text UNIQUE,
  note                text,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guest_payments_booking_idx ON guest_payments (booking_id);
CREATE INDEX IF NOT EXISTS guest_payments_unmatched_idx ON guest_payments (created_at DESC) WHERE status = 'unmatched';
`;

let ready: Promise<void> | null = null;

export function ensureGuestPaymentsTable(): Promise<void> {
  ready ??= pool.query(GUEST_PAYMENTS_SQL).then(
    () => undefined,
    (error) => {
      ready = null;
      throw error;
    },
  );
  return ready;
}

const ROW = `id, amount_paise AS "amountPaise", method, reference, to_char(paid_on, 'YYYY-MM-DD') AS "paidOn", source`;

export async function bookingForLedger(bookingId: string) {
  const { rows } = await pool.query<{ id: string; status: string; receivedPaise: number | null; phone: string | null; reference: string | null }>(
    `SELECT id, status, received_paise AS "receivedPaise", guest_phone AS phone, reference FROM bookings WHERE id = $1`,
    [bookingId],
  );
  return rows[0] ?? null;
}

export async function listBookingPayments(bookingId: string): Promise<LedgerRow[]> {
  await ensureGuestPaymentsTable();
  const { rows } = await pool.query<LedgerRow>(
    `SELECT ${ROW} FROM guest_payments WHERE booking_id = $1 AND status = 'recorded' ORDER BY paid_on, created_at`,
    [bookingId],
  );
  return rows;
}

/** Inserts a recorded payment and adds it to the booking's received total, together or not at all. */
async function insertRecorded(
  bookingId: string,
  input: RecordInput & { phone: string | null; source: string; razorpayPaymentId?: string | null; note?: string | null },
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
      `INSERT INTO guest_payments (booking_id, phone, amount_paise, method, reference, paid_on, source, status, razorpay_payment_id, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'recorded', $8, $9)
       ON CONFLICT (razorpay_payment_id) DO NOTHING`,
      [bookingId, input.phone, input.amountPaise, input.method, input.reference, input.paidOn, input.source, input.razorpayPaymentId ?? null, input.note ?? null],
    );
    if (!inserted.rowCount) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(
      `UPDATE bookings SET received_paise = COALESCE(received_paise, 0) + $2, updated_at = now() WHERE id = $1`,
      [bookingId, input.amountPaise],
    );
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function recordOwnerPayment(bookingId: string, phone: string | null, input: RecordInput): Promise<void> {
  await ensureGuestPaymentsTable();
  await insertRecorded(bookingId, { ...input, phone, source: "owner" });
}

/**
 * Takes back a payment the owner recorded by mistake (a deposit entered as a
 * stay payment, say): the row is kept as "removed" and its amount leaves the
 * booking's received total, together or not at all. Razorpay rows can't be
 * removed here. False when there is no such recorded owner row.
 */
export async function removeOwnerPayment(bookingId: string, paymentId: string): Promise<{ amountPaise: number } | null> {
  await ensureGuestPaymentsTable();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ amount: number }>(
      `UPDATE guest_payments SET status = 'removed'
        WHERE id = $1 AND booking_id = $2 AND source = 'owner' AND status = 'recorded'
        RETURNING amount_paise AS amount`,
      [paymentId, bookingId],
    );
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `UPDATE bookings SET received_paise = GREATEST(COALESCE(received_paise, 0) - $2, 0), updated_at = now() WHERE id = $1`,
      [bookingId, rows[0].amount],
    );
    await client.query("COMMIT");
    return { amountPaise: rows[0].amount };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export type UnmatchedPayment = { id: string; amountPaise: number; phone: string | null; paidOn: string; reference: string | null; note: string | null };

export async function listUnmatched(phone?: string | null): Promise<UnmatchedPayment[]> {
  await ensureGuestPaymentsTable();
  const digits = phone ? phone.replace(/\D/g, "").slice(-10) : null;
  const { rows } = await pool.query<UnmatchedPayment>(
    `SELECT id, amount_paise AS "amountPaise", phone, to_char(paid_on, 'YYYY-MM-DD') AS "paidOn", reference, note
       FROM guest_payments
      WHERE status = 'unmatched' AND ($1::text IS NULL OR phone = $1)
      ORDER BY created_at DESC LIMIT 50`,
    [digits],
  );
  return rows;
}

/** Puts an unmatched Razorpay payment on a booking. False when it was already handled. */
export async function attachPayment(paymentId: string, bookingId: string): Promise<boolean> {
  await ensureGuestPaymentsTable();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ amount: number }>(
      `UPDATE guest_payments SET booking_id = $2, status = 'recorded'
        WHERE id = $1 AND status = 'unmatched' RETURNING amount_paise AS amount`,
      [paymentId, bookingId],
    );
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(
      `UPDATE bookings SET received_paise = COALESCE(received_paise, 0) + $2, updated_at = now() WHERE id = $1`,
      [bookingId, rows[0].amount],
    );
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Marks an unmatched payment as not a stay payment (a refund test, a café bill). */
export async function ignorePayment(paymentId: string): Promise<boolean> {
  await ensureGuestPaymentsTable();
  const { rowCount } = await pool.query(`UPDATE guest_payments SET status = 'ignored' WHERE id = $1 AND status = 'unmatched'`, [paymentId]);
  return Boolean(rowCount);
}

/**
 * An order the site itself created (Book & Pay or deposit), or a payment
 * already recorded as a deposit (console, Ryan or the mail sync): those
 * payments are counted there, not here.
 */
export async function isSiteOrder(orderId: string | null, paymentId?: string): Promise<boolean> {
  if (!orderId && !paymentId) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM gateway_orders WHERE $1::text IS NOT NULL AND cf_order_id = $1
     UNION ALL SELECT 1 FROM security_deposit_payments WHERE ($1::text IS NOT NULL AND order_id = $1) OR ($2::text IS NOT NULL AND payment_id = $2)
     LIMIT 1`,
    [orderId, paymentId ?? null],
  );
  return rows.length > 0;
}

/**
 * Files one captured Razorpay payment. Site checkouts are skipped. A payment
 * whose notes carry a live booking's reference goes straight onto it; the rest
 * wait as unmatched for the owner. Idempotent on the Razorpay payment id.
 */
export async function fileWebhookPayment(p: WebhookPayment, today: string): Promise<"site" | "recorded" | "unmatched" | "duplicate"> {
  await ensureGuestPaymentsTable();
  if (await isSiteOrder(p.orderId, p.paymentId)) return "site";
  const paidOn = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(p.paidAt);
  const base = { amountPaise: p.amountPaise, method: "razorpay" as const, reference: p.paymentId, paidOn: paidOn > today ? today : paidOn };
  const ref = bookingReferenceIn(p.text);
  if (ref) {
    const { rows } = await pool.query<{ id: string }>(`SELECT id FROM bookings WHERE reference = $1 AND status <> 'cancelled'`, [ref]);
    if (rows[0]) {
      const ok = await insertRecorded(rows[0].id, { ...base, phone: p.contact, source: "razorpay", razorpayPaymentId: p.paymentId, note: p.text || null });
      return ok ? "recorded" : "duplicate";
    }
  }
  const { rowCount } = await pool.query(
    `INSERT INTO guest_payments (phone, amount_paise, method, reference, paid_on, source, status, razorpay_payment_id, note)
     VALUES ($1, $2, 'razorpay', $3, $4, 'razorpay', 'unmatched', $3, $5)
     ON CONFLICT (razorpay_payment_id) DO NOTHING`,
    [p.contact, p.amountPaise, p.paymentId, base.paidOn, p.text || null],
  );
  if (rowCount) logger.info({ paymentId: p.paymentId }, "Razorpay payment waiting to be matched to a booking");
  return rowCount ? "unmatched" : "duplicate";
}

/**
 * A paid stay-change link's payment, on its booking: recorded once whether the
 * mail sync filed it first (recorded, or unmatched when Razorpay left the link's
 * notes off the payment) or not at all.
 */
export async function fileStayChangePayment(bookingId: string, p: { paymentId: string; amountPaise: number; phone: string | null; paidOn: string; note: string }): Promise<void> {
  await ensureGuestPaymentsTable();
  const { rows } = await pool.query<{ id: string; status: string }>(`SELECT id, status FROM guest_payments WHERE razorpay_payment_id = $1`, [p.paymentId]);
  const existing = rows[0];
  if (existing?.status === "unmatched") {
    await attachPayment(existing.id, bookingId);
    return;
  }
  if (existing) return;
  await insertRecorded(bookingId, {
    amountPaise: p.amountPaise,
    method: "razorpay",
    reference: p.paymentId,
    paidOn: p.paidOn,
    phone: p.phone,
    source: "razorpay",
    razorpayPaymentId: p.paymentId,
    note: p.note,
  });
}
