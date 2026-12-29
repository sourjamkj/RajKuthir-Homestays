import { pool } from "@workspace/db";

import { logger } from "./logger";
import { KIND_LABELS } from "./outbox-rules";
import { listUnmatched } from "./guest-payments-repo";
import { openDepositClaims } from "./deposit-claim";
import { verifiedGuestsLookup } from "./guest-id-slots.ts";
import { openChatIds } from "./wa-id-intake";
import type { NeedsYouInput } from "./needs-you-rules";
import { staffRole } from "./staff-wa";
import { testStayIds } from "./test-stay-filter";
import { refundNeedsOwner } from "./test-stay-rules";
import { dueDeposits } from "./deposit-repo";


// A table that isn't there yet (fresh database) leaves its part of the list empty instead of failing the page.
async function rows<T extends Record<string, unknown>>(sql: string, params: unknown[], what: string): Promise<T[]> {
  try {
    return (await pool.query<T>(sql, params)).rows;
  } catch (error) {
    logger.warn({ err: error, what }, "Needs you: could not read one source");
    return [];
  }
}

const DEPOSIT_PAID = `EXISTS (SELECT 1 FROM booking_security_deposits d JOIN security_deposit_payments p ON p.deposit_id = d.id
                              WHERE d.booking_id = b.id AND p.status = 'captured')`;

/** Reads every source of the Needs you list. `today` is YYYY-MM-DD in India. */
export async function readNeedsYou(today: string): Promise<NeedsYouInput> {
  const [failed, unmatched, upcoming, refundsDue, lapsingQuotes, depositClaims, chatIds, verifiedGuests] = await Promise.all([
    rows<{ id: string; phone: string; kind: string; name: string | null }>(
      `SELECT m.id, m.to_phone AS phone, m.kind::text AS kind, b.guest_name AS name
         FROM whatsapp_messages m LEFT JOIN bookings b ON b.id = m.booking_id
        WHERE (m.status = 'failed' OR (m.status = 'sent' AND m.delivery_status = 'failed')) AND m.to_phone <> '' AND m.send_after > now() - interval '14 days'
        ORDER BY m.send_after DESC LIMIT 30`,
      [],
      "failed messages",
    ),
    listUnmatched().catch(() => []),
    rows<NeedsYouInput["upcoming"][number]>(
      `SELECT b.id, b.reference, b.guest_name AS name, b.guest_phone AS phone, b.check_in::text AS "checkIn", b.guests, b.source,
              b.gross_paise AS "grossPaise", b.received_paise AS "receivedPaise",
              (SELECT count(*)::int FROM guest_documents g WHERE g.booking_id = b.id AND g.deleted_at IS NULL AND g.status = 'verified') AS "verifiedDocs",
              ${DEPOSIT_PAID} AS "depositPaid"
         FROM bookings b
        WHERE b.status = 'confirmed' AND b.check_out >= $1::date AND b.check_in <= $1::date + 3
        ORDER BY b.check_in`,
      [today],
      "upcoming stays",
    ),
    rows<NeedsYouInput["refundsDue"][number]>(
      `SELECT b.id AS "bookingId", b.reference, b.guest_name AS name, b.guest_phone AS phone, b.check_out::text AS "checkOut"
         FROM bookings b
        WHERE b.status = 'confirmed' AND b.check_out <= $1::date AND b.check_out > $1::date - 30 AND ${DEPOSIT_PAID}
          AND NOT EXISTS (SELECT 1 FROM booking_security_deposits d JOIN security_deposit_payments p ON p.deposit_id = d.id
                            JOIN security_deposit_refunds r ON r.payment_id = p.id
                           WHERE d.booking_id = b.id AND r.status IN ('pending', 'processed'))
        ORDER BY b.check_out`,
      [today],
      "deposit refunds",
    ),
    rows<NeedsYouInput["lapsingQuotes"][number]>(
      `SELECT id AS "enquiryId", name, phone, hold_expires_at AS "holdExpiresAt"
         FROM enquiries
        WHERE status IN ('new', 'contacted') AND quote_sent_at IS NOT NULL AND advance_paid_at IS NULL
          AND hold_expires_at > now() AND hold_expires_at < now() + interval '24 hours'
        ORDER BY hold_expires_at`,
      [],
      "lapsing quotes",
    ),
    openDepositClaims().catch((error) => {
      logger.warn({ err: error, what: "deposit claims" }, "Needs you: could not read one source");
      return [];
    }),
    openChatIds().catch((error) => {
      logger.warn({ err: error, what: "chat IDs" }, "Needs you: could not read one source");
      return [];
    }),
    verifiedGuestsLookup(),
  ]);
  // A test stay's deposit marked paid by hand has nothing to refund; a real Razorpay one still shows.
  const tests = await testStayIds().catch(() => new Set<string>());
  const razorpay = tests.size ? new Set((await dueDeposits().catch(() => [] as Awaited<ReturnType<typeof dueDeposits>>)).filter((d) => d.razorpay).map((d) => d.bookingId)) : new Set<string>();
  const refundsShown = refundsDue.filter((r) => refundNeedsOwner({ bookingId: r.bookingId, razorpay: razorpay.has(r.bookingId) }, tests));
  return {
    today,
    failed: failed.map((f) => ({ id: f.id, phone: f.phone, name: f.name, label: KIND_LABELS[f.kind] ?? "Message" })),
    unmatched,
    // A staff number typed on a walk-in booking must not open the staff chat as the guest's.
    upcoming: upcoming.map((u) => ({ ...u, phone: guestPhone(u.phone), verifiedDocs: verifiedGuests(u.id, u.verifiedDocs) })),
    refundsDue: refundsShown.map((r) => ({ ...r, phone: guestPhone(r.phone) })),
    lapsingQuotes: lapsingQuotes.map((q) => ({ ...q, phone: guestPhone(q.phone), holdExpiresAt: new Date(q.holdExpiresAt).toISOString() })),
    depositClaims,
    chatIds,
  };
}

function guestPhone(phone: string | null): string | null {
  return phone && staffRole(phone) ? null : phone;
}
