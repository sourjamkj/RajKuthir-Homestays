import { pool } from "@workspace/db";

import { depositCard, depositNote, depositPaymentProblem, screenshotAmountProblem, upiPaymentFor, type ClaimOutcome, type RzpPaymentLike } from "./deposit-claim-rules.ts";
import { depositTokenFor, recordOutsideDepositPayment } from "./deposit-repo";
import { DEPOSIT_PAISE, isRazorpayPaymentId } from "./deposit-rules";
import { ensureGuestPaymentsTable } from "./guest-payments-repo";
import { todayInIndia } from "./guest-lookup";
import { logger } from "./logger";
import type { MediaRead } from "./media-read-rules";
import { notifyOwner } from "./owner-alerts";
import { getRazorpayPayment, listRazorpayPayments, razorpayConfig, RazorpayError } from "./razorpay";

/**
 * A security-deposit screenshot sent on WhatsApp (read by the media reader):
 * checked with Razorpay and, when it checks out, recorded as the stay's
 * deposit, the owner told, and the held Wi-Fi and contacts released. When it
 * can't be checked, it waits as an open claim on the Needs you list for the
 * owner to confirm or dismiss, and nothing is released. Refunds are never
 * touched here. The full reference stays on the server: logs, cards and
 * Hermes see its last four characters at most.
 */

const CLAIMS_SQL = `
CREATE TABLE IF NOT EXISTS deposit_claims (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id  uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  wa_id       text NOT NULL UNIQUE,
  phone       text NOT NULL,
  amount_paise integer,
  reference   text,
  reason      text NOT NULL,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'dismissed')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS deposit_claims_open_idx ON deposit_claims (created_at DESC) WHERE status = 'open';
`;

let ready: Promise<void> | null = null;
export function ensureDepositClaimsTable(): Promise<void> {
  ready ??= pool.query(CLAIMS_SQL).then(
    () => undefined,
    (error) => {
      ready = null;
      throw error;
    },
  );
  return ready;
}

type Stay = { bookingId: string; guestName: string | null; reference: string | null; checkIn: string; phone: string | null };

/** The stay this WhatsApp number is paying a deposit for: the chat's linked booking, else its nearest current or upcoming one. */
async function stayForPhone(phone: string): Promise<Stay | null> {
  const tail = phone.replace(/\D/g, "").slice(-10);
  if (tail.length !== 10) return null;
  const { rows } = await pool.query<Stay>(
    `SELECT b.id AS "bookingId", b.guest_name AS "guestName", b.reference, b.check_in::text AS "checkIn", b.guest_phone AS phone
       FROM bookings b
      WHERE b.status = 'confirmed' AND b.check_out >= $2::date AND b.check_in <= $2::date + 60
        AND (b.id = (SELECT assigned_booking_id FROM wa_conversations WHERE phone = $1)
             OR regexp_replace(COALESCE(b.guest_phone, ''), '\\D', '', 'g') LIKE '%' || $3)
      ORDER BY (b.id = (SELECT assigned_booking_id FROM wa_conversations WHERE phone = $1)) DESC NULLS LAST, b.check_in
      LIMIT 1`,
    [phone, todayInIndia(), tail],
  );
  return rows[0] ?? null;
}

/** The Razorpay payment the screenshot points to, or why it can't be confirmed. */
async function checkWithRazorpay(reference: string | null, stay: Stay): Promise<ClaimOutcome> {
  if (!reference) return { kind: "claimed", reason: "no payment reference could be read from it" };
  const config = razorpayConfig();
  if (!config) return { kind: "claimed", reason: "Razorpay isn't set up on the site to check it" };
  let payment: RzpPaymentLike | null = null;
  try {
    if (isRazorpayPaymentId(reference)) {
      payment = (await getRazorpayPayment(config, reference)) as unknown as RzpPaymentLike;
    } else {
      const now = Math.floor(Date.now() / 1000);
      payment = upiPaymentFor((await listRazorpayPayments(config, now - 7 * 86_400, now)) as RzpPaymentLike[], reference);
      if (!payment) return { kind: "claimed", reason: "Razorpay has no UPI payment with that reference (it may have gone to your UPI directly)" };
    }
  } catch (error) {
    const missing = error instanceof RazorpayError && error.status >= 400 && error.status < 500;
    return { kind: "claimed", reason: missing ? "Razorpay has no such payment on this account" : "Razorpay couldn't be reached to check it" };
  }
  const problem = depositPaymentProblem(payment, { depositPaise: DEPOSIT_PAISE, guestPhone: stay.phone, now: new Date() });
  if (problem) return { kind: "claimed", reason: problem };
  // The same money already counted towards the stay's balance must not also become the deposit.
  await ensureGuestPaymentsTable();
  const ledger = await pool.query<{ status: string }>("SELECT status FROM guest_payments WHERE razorpay_payment_id = $1", [payment.id]);
  if (ledger.rows[0]?.status === "recorded") return { kind: "claimed", reason: "that payment is already counted on the booking's payments" };
  return { kind: "confirmed", paymentId: payment.id };
}

/**
 * Handles one payment screenshot. Returns the note for Hermes, or null when the number has no stay waiting
 * on a deposit (the media reader's usual "guest says they paid" card then applies). Never throws.
 */
export async function handleDepositScreenshot(input: { phone: string; waId: string; read: MediaRead }): Promise<string | null> {
  try {
    const stay = await stayForPhone(input.phone);
    if (!stay) return null;
    const deposit = await depositTokenFor(stay.bookingId);
    if (!deposit) return null;
    let outcome: ClaimOutcome;
    if (deposit.paid) {
      outcome = { kind: "already_paid" };
    } else {
      const amountProblem = screenshotAmountProblem(input.read.amountInr, DEPOSIT_PAISE);
      outcome = amountProblem ? { kind: "claimed", reason: amountProblem } : await checkWithRazorpay(input.read.reference, stay);
    }
    if (outcome.kind === "confirmed") {
      const recorded = await recordOutsideDepositPayment(stay.bookingId, outcome.paymentId, true);
      if (!recorded.ok) outcome = { kind: "claimed", reason: "that payment is already recorded for a deposit" };
      else {
        // A Razorpay webhook or email may have parked the same payment as unmatched: it is the deposit now.
        await pool.query(
          "UPDATE guest_payments SET status = 'ignored', note = COALESCE(note || ' · ', '') || 'Security deposit (from WhatsApp screenshot)' WHERE razorpay_payment_id = $1 AND status = 'unmatched'",
          [outcome.paymentId],
        ).catch(() => undefined);
        const { runNotifications } = await import("./notifications");
        void runNotifications().catch((err) => logger.warn({ err }, "Post-deposit send failed")); // releases the held welcome
      }
    }
    if (outcome.kind === "claimed") {
      await ensureDepositClaimsTable();
      await pool.query(
        `INSERT INTO deposit_claims (booking_id, wa_id, phone, amount_paise, reference, reason)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (wa_id) DO NOTHING`,
        [stay.bookingId, input.waId, input.phone, input.read.amountInr === null ? null : Math.round(input.read.amountInr * 100), input.read.reference, outcome.reason],
      );
    }
    const card = depositCard(outcome, stay, input.read.refLast4);
    if (card) {
      void notifyOwner({
        event: "payment_submitted",
        ...card,
        href: "/admin/whatsapp",
        dedupeKey: outcome.kind === "confirmed" ? `deposit-paid:${stay.bookingId}` : `deposit-claim:${input.waId}`,
      }).catch(() => undefined);
    }
    logger.info({ area: "whatsapp", event: "deposit_screenshot", bookingId: stay.bookingId, outcome: outcome.kind }, "Deposit screenshot checked");
    return depositNote(outcome);
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Deposit screenshot check failed");
    return null;
  }
}

export type OpenDepositClaim = {
  id: string;
  bookingId: string;
  phone: string;
  name: string | null;
  reference: string | null;
  amountPaise: number | null;
  createdAt: string;
};

export async function openDepositClaims(): Promise<OpenDepositClaim[]> {
  await ensureDepositClaimsTable();
  const { rows } = await pool.query<Omit<OpenDepositClaim, "reference"> & { refLast4: string | null }>(
    `SELECT c.id, c.booking_id AS "bookingId", c.phone, b.guest_name AS name, right(c.reference, 4) AS "refLast4",
            c.amount_paise AS "amountPaise", c.created_at::text AS "createdAt"
       FROM deposit_claims c JOIN bookings b ON b.id = c.booking_id
      WHERE c.status = 'open' ORDER BY c.created_at DESC LIMIT 30`,
  );
  return rows.map(({ refLast4, ...r }) => ({ ...r, reference: refLast4 }));
}

/** The owner confirms a claim: the deposit is recorded and the held welcome goes out. */
export async function confirmDepositClaim(id: string): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  await ensureDepositClaimsTable();
  const { rows } = await pool.query<{ booking_id: string; reference: string | null }>(
    "SELECT booking_id, reference FROM deposit_claims WHERE id = $1 AND status = 'open'",
    [id],
  );
  const claim = rows[0];
  if (!claim) return { ok: false, status: 404, error: "That claim isn't open any more." };
  const razorpay = isRazorpayPaymentId(claim.reference);
  const reference = claim.reference ?? `claim_${id.slice(0, 8)}`;
  const out = await recordOutsideDepositPayment(claim.booking_id, reference, razorpay);
  if (!out.ok && out.status !== 409) return out;
  await pool.query("UPDATE deposit_claims SET status = 'confirmed', resolved_at = now() WHERE id = $1", [id]);
  if (out.ok) {
    const { runNotifications } = await import("./notifications");
    void runNotifications().catch((err) => logger.warn({ err }, "Post-deposit send failed"));
  }
  return { ok: true };
}

export async function dismissDepositClaim(id: string): Promise<boolean> {
  await ensureDepositClaimsTable();
  const { rowCount } = await pool.query("UPDATE deposit_claims SET status = 'dismissed', resolved_at = now() WHERE id = $1 AND status = 'open'", [id]);
  return (rowCount ?? 0) > 0;
}
