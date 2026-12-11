import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import {
  db,
  bookings,
  guestContacts,
  whatsappMessages,
  normalisePhone,
  type Booking,
  type WhatsappMessage,
} from "@workspace/db";

export type QueueInput = {
  bookingId: string;
  kind: WhatsappMessage["kind"];
  toPhone: string;
  templateName: string;
  templateParams: string[];
  preview: string;
  sendAfter: Date;
  status: "draft" | "pending";
};

/**
 * Queues a message once per booking and kind (the unique index on
 * (booking_id, kind) makes that safe under concurrent scheduler runs). One
 * exception: a verification reminder that is still unsent and never attempted
 * has its time and text refreshed, so one queued with a stale send_after is not
 * stranded. Status is kept, so draft/pending controls are never bypassed; once
 * attempted or sent, the repeat cadence and retry backoff own it.
 */
export async function queueMessage(input: QueueInput): Promise<boolean> {
  const insert = db.insert(whatsappMessages).values({ ...input, updatedAt: new Date() });
  const saved =
    input.kind === "verification_reminder"
      ? await insert
          .onConflictDoUpdate({
            target: [whatsappMessages.bookingId, whatsappMessages.kind],
            set: {
              toPhone: input.toPhone,
              templateName: input.templateName,
              templateParams: input.templateParams,
              preview: input.preview,
              sendAfter: input.sendAfter,
              updatedAt: new Date(),
            },
            setWhere: and(
              inArray(whatsappMessages.status, ["draft", "pending"]),
              isNull(whatsappMessages.sentAt),
              eq(whatsappMessages.attempts, 0),
            ),
          })
          .returning({ id: whatsappMessages.id })
      : await insert
          .onConflictDoNothing({ target: [whatsappMessages.bookingId, whatsappMessages.kind] })
          .returning({ id: whatsappMessages.id });

  return saved.length > 0;
}

/**
 * Messages that are ready to go out right now, oldest first. The arrival
 * reminder and check-in welcome wait while the stay has an ID check that is
 * not yet verified, and the confirmation PDF until there is a verified one;
 * they go on the first run after the owner verifies.
 */
export async function claimDueMessages(
  limit: number,
  now = new Date(),
  /** Deposit templates on: the Wi-Fi/house-rules welcome also waits for a captured deposit. */
  depositGate = false,
): Promise<WhatsappMessage[]> {
  return db
    .select()
    .from(whatsappMessages)
    .where(
      and(
        eq(whatsappMessages.status, "pending"),
        lte(whatsappMessages.sendAfter, now),
        sql`not (${whatsappMessages.kind} in ('checkin_reminder', 'checkin_welcome', 'checkin_deposit') and exists (
          select 1 from guest_onboarding o where o.booking_id = ${whatsappMessages.bookingId} and o.status <> 'verified'))`,
        depositGate
          ? sql`(${whatsappMessages.kind} <> 'checkin_welcome' or exists (
              select 1 from security_deposit_payments p join booking_security_deposits d on d.id = p.deposit_id
              where d.booking_id = ${whatsappMessages.bookingId} and p.status = 'captured'))`
          : undefined,
        // The confirmation PDF goes only after a verified ID check, never before one exists.
        sql`(${whatsappMessages.kind} <> 'booking_confirmed' or exists (
          select 1 from guest_onboarding o where o.booking_id = ${whatsappMessages.bookingId} and o.status = 'verified'))`,
      ),
    )
    .orderBy(asc(whatsappMessages.sendAfter))
    .limit(limit);
}

export async function markSent(
  id: string,
  providerMessageId: string,
): Promise<void> {
  await db
    .update(whatsappMessages)
    .set({
      status: "sent",
      providerMessageId,
      sentAt: new Date(),
      error: null,
      attempts: sql`${whatsappMessages.attempts} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(whatsappMessages.id, id));
}

/**
 * Records a failure. A retryable error goes back to `pending` with an
 * exponential backoff; anything else, or too many tries, is terminal so the
 * queue cannot spin forever on a number that will never accept a message.
 */
/** A repeating message (ID reminder, review reminder) goes back in the queue after a send. */
export async function requeueMessage(id: string, sendAfter: Date, templateName?: string): Promise<void> {
  await db
    .update(whatsappMessages)
    .set({ status: "pending", sendAfter, ...(templateName ? { templateName } : {}), updatedAt: new Date() })
    .where(eq(whatsappMessages.id, id));
}

export async function markFailed(
  id: string,
  error: string,
  retryable: boolean,
  attempts: number,
  maxAttempts: number,
): Promise<void> {
  const giveUp = !retryable || attempts + 1 >= maxAttempts;
  const backoffMs = Math.min(2 ** attempts, 32) * 60_000;

  await db
    .update(whatsappMessages)
    .set({
      status: giveUp ? "failed" : "pending",
      error: error.slice(0, 500),
      attempts: attempts + 1,
      sendAfter: giveUp ? undefined : new Date(Date.now() + backoffMs),
      updatedAt: new Date(),
    })
    .where(eq(whatsappMessages.id, id));
}

/** Bookings that might be due a message: confirmed, and not long past. */
export async function bookingsNeedingMessages(
  fromDate: string,
  toDate: string,
): Promise<Booking[]> {
  return db
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.status, "confirmed"),
        sql`${bookings.checkOut} >= ${fromDate}`,
        sql`${bookings.checkIn} <= ${toDate}`,
      ),
    );
}

/**
 * True when this guest has asked not to receive marketing. Unknown numbers
 * are treated as not opted out — they have simply never been recorded — but
 * see `notifications.ts` for why marketing still needs a positive signal.
 */
export async function hasOptedOutOfMarketing(
  phone: string | null,
): Promise<boolean> {
  const key = normalisePhone(phone);
  if (!key) return true;

  const [row] = await db
    .select({ optOut: guestContacts.marketingOptOut })
    .from(guestContacts)
    .where(eq(guestContacts.phone, key))
    .limit(1);

  return row?.optOut ?? false;
}

/**
 * Every message still to come or needing the owner (draft, pending, failed), however old,
 * plus the latest `limit` others, so a scheduled message never drops off the console list.
 */
export async function listRecentMessages(limit = 100): Promise<WhatsappMessage[]> {
  const open = await db
    .select()
    .from(whatsappMessages)
    .where(sql`${whatsappMessages.status} in ('draft', 'pending', 'failed')`)
    .orderBy(sql`${whatsappMessages.sendAfter} asc`);
  const recent = await db
    .select()
    .from(whatsappMessages)
    .where(sql`${whatsappMessages.status} not in ('draft', 'pending', 'failed')`)
    .orderBy(sql`${whatsappMessages.createdAt} desc`)
    .limit(limit);
  return [...open, ...recent];
}

export async function getMessageById(id: string): Promise<WhatsappMessage | null> {
  const [row] = await db
    .select()
    .from(whatsappMessages)
    .where(eq(whatsappMessages.id, id))
    .limit(1);
  return row ?? null;
}

export async function setMessageStatus(
  id: string,
  status: "pending" | "cancelled",
  sendAfterNow = false,
): Promise<WhatsappMessage | null> {
  const now = new Date();
  const [updated] = await db
    .update(whatsappMessages)
    .set({
      status,
      ...(sendAfterNow ? { sendAfter: now, error: null } : {}),
      updatedAt: now,
    })
    .where(eq(whatsappMessages.id, id))
    .returning();

  return updated ?? null;
}

/**
 * The owner sent this one from their own WhatsApp (manual mode). Recorded as
 * sent, with "manual" in place of a provider id, so the history reads the
 * same whichever way a message went. Only a message that has not gone yet
 * (draft, pending or failed) can be marked; anything else returns null.
 */
export async function markSentManually(id: string, via: "web" | "app"): Promise<WhatsappMessage | null> {
  const [updated] = await db
    .update(whatsappMessages)
    .set({ status: "sent", providerMessageId: `manual:${via}`, sentAt: new Date(), error: null, updatedAt: new Date() })
    .where(and(eq(whatsappMessages.id, id), inArray(whatsappMessages.status, ["draft", "pending", "failed"])))
    .returning();
  return updated ?? null;
}
