import { pool } from "@workspace/db";

import { MAX_CHARGES, type ChargeInput } from "./booking-charges-rules";
import { ensureGuestPaymentsTable } from "./guest-payments-repo";

const DEDUCTION_PAYMENT_SQL = `INSERT INTO guest_payments (booking_id, amount_paise, method, reference, paid_on, source, status, razorpay_payment_id, note)
  VALUES ($1, $2, 'deposit', NULL, (now() AT TIME ZONE 'Asia/Kolkata')::date, 'deposit', 'recorded', $4, $3)
  ON CONFLICT (razorpay_payment_id) DO NOTHING`;

/**
 * One row per extra charge on a stay. Adding, editing or removing one moves the booking's total in the same
 * transaction, so the confirmation, invoice, balance and pay link all read one figure. Sends nothing.
 */
const BOOKING_CHARGES_SQL = `
CREATE TABLE IF NOT EXISTS booking_charges (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id   uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  label        text NOT NULL,
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS booking_charges_booking_idx ON booking_charges (booking_id);
`;

let ready: Promise<void> | null = null;

export function ensureBookingChargesTable(): Promise<void> {
  ready ??= pool.query(BOOKING_CHARGES_SQL).then(
    () => undefined,
    (error) => {
      ready = null;
      throw error;
    },
  );
  return ready;
}

export type BookingCharge = { id: string; label: string; amountPaise: number };

/** A charge taken from the deposit is paid by the ledger row with this key (guest_payments.razorpay_payment_id, unique). */
const deductionKey = (chargeId: string) => `deduct:${chargeId}`;

export async function listCharges(bookingId: string): Promise<BookingCharge[]> {
  await ensureBookingChargesTable();
  const { rows } = await pool.query<BookingCharge>(
    `SELECT id, label, amount_paise AS "amountPaise" FROM booking_charges WHERE booking_id = $1 ORDER BY created_at, id`,
    [bookingId],
  );
  return rows;
}

export async function chargesTotalPaise(bookingId: string): Promise<number> {
  return (await listCharges(bookingId)).reduce((sum, c) => sum + c.amountPaise, 0);
}

export type ChargeResult = { ok: true; charge: BookingCharge } | { ok: false; status: number; error: string };

/** Adds (no id), edits (id and input) or removes (id, input null) a charge, with the booking's total. */
export async function changeCharge(bookingId: string, chargeId: string | null, input: ChargeInput | null, fromDeposit = false): Promise<ChargeResult> {
  await ensureBookingChargesTable();
  await ensureGuestPaymentsTable();
  const client = await pool.connect();
  const refuse = async (status: number, error: string): Promise<ChargeResult> => {
    await client.query("ROLLBACK");
    return { ok: false, status, error };
  };
  try {
    await client.query("BEGIN");
    const booking = (
      await client.query<{ status: string; gross: number | null }>(
        "SELECT status::text AS status, gross_paise AS gross FROM bookings WHERE id = $1 FOR UPDATE",
        [bookingId],
      )
    ).rows[0];
    if (!booking) return await refuse(404, "That booking no longer exists.");
    if (booking.status === "cancelled") return await refuse(409, "This booking is cancelled.");
    if (booking.gross === null) return await refuse(409, "Add the total for the stay first (Edit details → Total).");

    // What is already taken from this stay's deposit can never pass what the guest paid.
    const overDeposit = async (more: number) => {
      const { rows } = await client.query<{ paid: number; taken: number }>(
        `SELECT (SELECT COALESCE(sum(p.amount_paise), 0)::int FROM security_deposit_payments p JOIN booking_security_deposits d ON d.id = p.deposit_id
                  WHERE d.booking_id = $1 AND p.status = 'captured') AS paid,
                (SELECT COALESCE(sum(amount_paise), 0)::int FROM guest_payments WHERE booking_id = $1 AND method = 'deposit' AND status = 'recorded') AS taken`,
        [bookingId],
      );
      return rows[0]!.taken + more > rows[0]!.paid;
    };
    let before = 0;
    let charge: BookingCharge | undefined;
    const cols = `id, label, amount_paise AS "amountPaise"`;
    if (chargeId) {
      const old = (await client.query<BookingCharge>(`SELECT ${cols} FROM booking_charges WHERE id = $1 AND booking_id = $2`, [chargeId, bookingId])).rows[0];
      if (!old) return await refuse(404, "That charge was already removed.");
      before = old.amountPaise;
      // A charge paid out of the deposit moves its payment with it, so it is counted once.
      const linked = (await client.query<{ id: string }>("SELECT id FROM guest_payments WHERE razorpay_payment_id = $1 AND status = 'recorded'", [deductionKey(chargeId)])).rows[0];
      if (linked) {
        const delta = (input?.amountPaise ?? 0) - before;
        if (delta > 0 && (await overDeposit(delta))) return await refuse(409, "That is more than the deposit they paid.");
        await client.query(
          input ? "UPDATE guest_payments SET amount_paise = $2, note = $3 WHERE id = $1" : "UPDATE guest_payments SET status = 'removed', razorpay_payment_id = NULL WHERE id = $1",
          input ? [linked.id, input.amountPaise, input.label] : [linked.id],
        );
        await client.query("UPDATE bookings SET received_paise = GREATEST(COALESCE(received_paise, 0) + $2, 0) WHERE id = $1", [bookingId, delta]);
      }
      charge = input
        ? (await client.query<BookingCharge>(`UPDATE booking_charges SET label = $2, amount_paise = $3 WHERE id = $1 RETURNING ${cols}`, [chargeId, input.label, input.amountPaise])).rows[0]
        : (await client.query<BookingCharge>(`DELETE FROM booking_charges WHERE id = $1 RETURNING ${cols}`, [chargeId])).rows[0];
    } else {
      const count = (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM booking_charges WHERE booking_id = $1", [bookingId])).rows[0]!.n;
      if (count >= MAX_CHARGES) return await refuse(409, `A stay can carry ${MAX_CHARGES} extra charges. Edit one instead.`);
      charge = (
        await client.query<BookingCharge>(`INSERT INTO booking_charges (booking_id, label, amount_paise) VALUES ($1, $2, $3) RETURNING ${cols}`, [bookingId, input!.label, input!.amountPaise])
      ).rows[0];
      if (fromDeposit) {
        if (await overDeposit(input!.amountPaise)) return await refuse(409, "That is more than the deposit they paid.");
        await client.query(DEDUCTION_PAYMENT_SQL, [bookingId, input!.amountPaise, input!.label, deductionKey(charge!.id)]);
        await client.query("UPDATE bookings SET received_paise = COALESCE(received_paise, 0) + $2 WHERE id = $1", [bookingId, input!.amountPaise]);
      }
    }
    await client.query("UPDATE bookings SET gross_paise = GREATEST(0, gross_paise + $2), updated_at = now() WHERE id = $1", [
      bookingId,
      (input?.amountPaise ?? 0) - before,
    ]);
    await client.query("COMMIT");
    return { ok: true, charge: charge! };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * A deduction made when the deposit was refunded (owner, 31 Dec 2026), put on the stay and counted once:
 * it first pays what the stay already owes (a total the owner had raised), and only the rest is added as a charge.
 * What was already recorded from the console is not recorded again.
 */
export async function recordDeduction(bookingId: string, paise: number, reason: string, outstandingPaise: number): Promise<void> {
  await ensureBookingChargesTable();
  await ensureGuestPaymentsTable();
  const fresh = paise - (await deductionsFromConsole(bookingId)).paise;
  if (fresh <= 0) return;
  const cover = Math.min(fresh, Math.max(0, outstandingPaise));
  if (cover > 0) {
    const added = await pool.query(DEDUCTION_PAYMENT_SQL, [bookingId, cover, reason, `deduct:${bookingId}`]);
    if (added.rowCount) await pool.query("UPDATE bookings SET received_paise = COALESCE(received_paise, 0) + $2, updated_at = now() WHERE id = $1", [bookingId, cover]);
  }
  if (fresh > cover) {
    const result = await changeCharge(bookingId, null, { label: reason.slice(0, 60), amountPaise: fresh - cover }, true);
    if (!result.ok) throw new Error(result.error);
  }
}

/** What has been put on the stay as paid out of its deposit, and why. */
export async function deductionsFromConsole(bookingId: string): Promise<{ paise: number; note: string | null }> {
  await ensureGuestPaymentsTable();
  const { rows } = await pool.query<{ paise: number; note: string | null }>(
    "SELECT COALESCE(sum(amount_paise), 0)::int AS paise, string_agg(note, '; ' ORDER BY created_at) AS note FROM guest_payments WHERE booking_id = $1 AND method = 'deposit' AND status = 'recorded'",
    [bookingId],
  );
  return rows[0]!;
}
