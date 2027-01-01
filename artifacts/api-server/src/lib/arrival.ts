import { eq, and } from "drizzle-orm";
import { bookings, db, pool, whatsappMessages } from "@workspace/db";

import { arrivalProblem, portalProblem } from "./arrival-rules";
import { depositTemplatesOn } from "./deposit-rules";
import { depositTokenFor } from "./deposit-repo";
import { stayIdsVerified } from "./guest-onboarding-repo";
import { balanceSettled } from "./invoices";
import { todayInIndia } from "./guest-lookup";
import { logger } from "./logger";
import { queueMessage } from "./notifications-repo";
import { buildTemplate } from "./whatsapp-templates";
import { toWhatsappNumber } from "./whatsapp-client";

export type ArrivalOutcome = { ok: true; phoneEnd: string } | { ok: false; status: number; error: string };

/**
 * The guest has arrived: their Pay deposit message goes now instead of at 10 am (owner's
 * step 6). Reuses the booking's one checkin_deposit outbox row, so the 3-hourly reminders and
 * the "paid deposit cancels it" rule work as for the scheduled send. Sends nothing itself.
 */
export async function queueDepositOnArrival(bookingId: string, now = new Date()): Promise<ArrivalOutcome> {
  if (!depositTemplatesOn(process.env)) {
    return { ok: false, status: 409, error: "Deposit messages are switched off (WHATSAPP_DEPOSIT_TEMPLATES)." };
  }
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  if (!booking) return { ok: false, status: 404, error: "Booking not found." };
  const to = toWhatsappNumber(booking.guestPhone);
  const deposit = await depositTokenFor(bookingId);
  const problem = arrivalProblem(
    {
      status: booking.status,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      depositPaid: Boolean(deposit?.paid),
      hasPhone: Boolean(to),
      idsVerified: true, // someone's own tap (Guest arrived, arrival QR) still gets the ask; only the scheduled one waits for IDs
    },
    todayInIndia(now),
  );
  if (problem) return { ok: false, status: 409, error: problem };

  const [existing] = await db
    .select({ id: whatsappMessages.id, status: whatsappMessages.status, pausedAt: whatsappMessages.pausedAt })
    .from(whatsappMessages)
    .where(and(eq(whatsappMessages.bookingId, bookingId), eq(whatsappMessages.kind, "checkin_deposit")))
    .limit(1);
  if (existing?.pausedAt) return { ok: false, status: 409, error: "The deposit message is paused for this stay. Resume it first." };
  if (!existing) {
    const spec = buildTemplate("checkin_deposit", booking);
    await queueMessage({
      bookingId,
      kind: "checkin_deposit",
      toPhone: to!,
      templateName: spec.name,
      templateParams: spec.params,
      preview: spec.preview,
      sendAfter: now,
      status: "pending",
    });
  }
  // Marked as the owner's "Send now", so the 2-minute sweep doesn't move it back to 10 am and a takeover hold doesn't keep it.
  await pool.query(
    "UPDATE whatsapp_messages SET status = 'pending', send_after = $2, owner_edited_at = $2, claim_token = NULL, claimed_until = NULL, updated_at = now() WHERE booking_id = $1 AND kind = 'checkin_deposit'",
    [bookingId, now],
  );
  logger.info({ bookingId, requeued: Boolean(existing) }, "Deposit link queued on arrival");
  return { ok: true, phoneEnd: to!.slice(-4) };
}

/**
 * The deposit is cleared: the arrival QR sends the stay portal instead, as the booking's check-in welcome
 * (its one checkin_welcome row, so the deposit and ID gates in the drain still apply). Sends nothing itself.
 */
export async function queueStayPortalOnArrival(bookingId: string, now = new Date()): Promise<ArrivalOutcome> {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  if (!booking) return { ok: false, status: 404, error: "Booking not found." };
  const to = toWhatsappNumber(booking.guestPhone);
  const deposit = await depositTokenFor(bookingId);
  const [existing] = await db
    .select({ id: whatsappMessages.id, sentAt: whatsappMessages.sentAt })
    .from(whatsappMessages)
    .where(and(eq(whatsappMessages.bookingId, bookingId), eq(whatsappMessages.kind, "checkin_welcome")))
    .limit(1);
  const problem = portalProblem(
    { status: booking.status, checkIn: booking.checkIn, checkOut: booking.checkOut, depositPaid: Boolean(deposit?.paid), hasPhone: Boolean(to), idsVerified: await stayIdsVerified(bookingId), balancePaid: await balanceSettled(bookingId) },
    todayInIndia(now),
    existing?.sentAt ?? null,
    now,
  );
  if (problem) return { ok: false, status: 409, error: problem };
  if (!existing) {
    const spec = buildTemplate("checkin_welcome", booking);
    await queueMessage({ bookingId, kind: "checkin_welcome", toPhone: to!, templateName: spec.name, templateParams: spec.params, preview: spec.preview, sendAfter: now, status: "pending" });
  }
  await pool.query(
    "UPDATE whatsapp_messages SET status = 'pending', send_after = $2, owner_edited_at = $2, claim_token = NULL, claimed_until = NULL, updated_at = now() WHERE booking_id = $1 AND kind = 'checkin_welcome'",
    [bookingId, now],
  );
  logger.info({ bookingId, requeued: Boolean(existing) }, "Stay portal queued from the arrival QR");
  return { ok: true, phoneEnd: to!.slice(-4) };
}
