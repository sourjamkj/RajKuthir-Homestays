import { randomUUID } from "node:crypto";
import { sendOrder } from "./outbox-rules";
import { HOLD_HOURS, lastOwnerMessageSql } from "./wa-takeover-rules";
import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import {
  db,
  pool,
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
 * (booking_id, kind) makes that safe under concurrent scheduler runs). A message
 * that is still unsent and never attempted is refreshed (time, phone, text), so a
 * booking whose dates or phone changed does not keep a stale reminder. Not refreshed:
 * anything the owner edited or paused. Status is kept, so draft/pending controls are
 * never bypassed; once attempted or sent, the repeat cadence and retry backoff own it.
 */
export async function queueMessage(input: QueueInput): Promise<boolean> {
  const insert = db.insert(whatsappMessages).values({ ...input, updatedAt: new Date() });
  const saved = await insert
    .onConflictDoUpdate({
      target: [whatsappMessages.bookingId, whatsappMessages.kind],
      set: {
        toPhone: input.toPhone,
        templateName: input.templateName,
        templateParams: input.templateParams,
        preview: input.preview,
        // The ID reminder is due "as soon as possible" (now + 1 min). Refreshing that on
        // every 2-minute sweep kept it a minute away for ever, so it never sent. Keep the earlier time.
        sendAfter: input.kind === "verification_reminder"
          ? sql`least(${whatsappMessages.sendAfter}, excluded.send_after)`
          : input.sendAfter,
        updatedAt: new Date(),
      },
      setWhere: and(
        inArray(whatsappMessages.status, ["draft", "pending"]),
        isNull(whatsappMessages.sentAt),
        eq(whatsappMessages.attempts, 0),
        isNull(whatsappMessages.ownerEditedAt),
        isNull(whatsappMessages.pausedAt),
      ),
    })
    .returning({ id: whatsappMessages.id, inserted: sql<boolean>`(xmax = 0)` });

  // True only for a new row; a refreshed one was updated in place (xmax is set).
  return saved.length > 0 && saved[0]!.inserted;
}

/**
 * Guest messages due 15+ minutes ago that the drain would send but has not: the ops
 * watch's "stuck outbox" count. Same holds as claimDueMessages, so a message that is
 * waiting on purpose (no phone number yet, paused, its template on hold, an arrival
 * message waiting for a verified ID) does not raise a P1.
 */
export const overdueOutboxSql = (takeoverHold = false, confirmationWaitsForId = true): string => `SELECT count(*)::text AS n FROM whatsapp_messages m
  WHERE m.status = 'pending' AND m.send_after < now() - interval '15 minutes'${takeoverHold ? `
    AND NOT (${TAKEOVER_HELD_SQL})` : ""}
    AND m.to_phone <> ''
    AND m.paused_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM booking_message_pauses p WHERE p.booking_id = m.booking_id)
    AND NOT EXISTS (SELECT 1 FROM outbox_circuit c WHERE c.open_until > now()
      AND (c.scope = 'global' OR c.scope = 'kind:' || m.kind::text))
    AND NOT (m.kind IN ('checkin_reminder', 'checkin_welcome', 'checkin_deposit', 'balance_due') AND EXISTS (
      SELECT 1 FROM guest_onboarding o WHERE o.booking_id = m.booking_id AND o.status <> 'verified'))
    AND (m.kind::text NOT IN ('collab_welcome', 'collab_cafe_dinner') OR EXISTS (
      SELECT 1 FROM whatsapp_messages w WHERE w.booking_id = m.booking_id AND w.kind = 'checkin_welcome' AND w.status = 'sent'))
${confirmationWaitsForId ? `    AND (m.kind <> 'booking_confirmed' OR EXISTS (
      SELECT 1 FROM guest_onboarding o WHERE o.booking_id = m.booking_id AND o.status = 'verified'))
` : ""}    AND (m.kind <> 'checkin_welcome' OR EXISTS (
      SELECT 1 FROM security_deposit_payments p JOIN booking_security_deposits d ON d.id = p.deposit_id
      WHERE d.booking_id = m.booking_id AND p.status = 'captured'))`;

/**
 * Waiting while the owner writes to this guest himself (switch waTakeoverHold): the chat is his and his
 * last message is under HOLD_HOURS old. Send now (owner_edited_at) in that time overrides it.
 * Uses the row alias m and now().
 */
export const TAKEOVER_HELD_SQL = `EXISTS (SELECT 1 FROM wa_conversations c WHERE c.phone = m.to_phone AND c.state = 'human'
      AND ${lastOwnerMessageSql("c.phone")} > now() - interval '${HOLD_HOURS} hours')
    AND (m.owner_edited_at IS NULL OR m.owner_edited_at < now() - interval '${HOLD_HOURS} hours')`;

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
  /** Console switch waTakeoverHold: messages wait while the owner is writing to the guest himself. */
  takeoverHold = false,
  /** The confirmation PDF waits for a verified ID; now always false (its wording claims no verification). */
  confirmationWaitsForId = true,
): Promise<WhatsappMessage[]> {
  // One transaction: lock the due rows (SKIP LOCKED, so a second drain on another
  // replica or an overlapping deploy takes different rows) and stamp them with a lease.
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: whatsappMessages.id })
      .from(whatsappMessages)
      .where(
        and(
          eq(whatsappMessages.status, "pending"),
          lte(whatsappMessages.sendAfter, now),
          // A held lease means another drain is on it; an expired one is released below.
          or(isNull(whatsappMessages.claimedUntil), lte(whatsappMessages.claimedUntil, now)),
          // While Meta rejects a template (or the whole account), its messages wait instead of failing one by one.
          sql`not exists (select 1 from outbox_circuit c where c.open_until > ${now}
            and (c.scope = 'global' or c.scope = 'kind:' || ${whatsappMessages.kind}::text))`,
          // Paused by the owner, for this message or for the whole booking.
          isNull(whatsappMessages.pausedAt),
          sql`not exists (select 1 from booking_message_pauses p where p.booking_id = ${whatsappMessages.bookingId})`,
          // Never claim a row with nobody to send to (an ID reminder queued before the number is known).
          sql`${whatsappMessages.toPhone} <> ''`,
          sql`not (${whatsappMessages.kind} in ('checkin_reminder', 'checkin_welcome', 'checkin_deposit', 'balance_due') and exists (
            select 1 from guest_onboarding o where o.booking_id = ${whatsappMessages.bookingId} and o.status <> 'verified'))`,
          // A collab guest's dinner notes wait until check-in is completed: the stay's check-in welcome has gone out (ID verified, deposit paid).
          // As text: the outbox keeps working even where the newer enum values aren't added yet.
          sql`(${whatsappMessages.kind}::text not in ('collab_welcome', 'collab_cafe_dinner') or exists (
            select 1 from whatsapp_messages w where w.booking_id = ${whatsappMessages.bookingId} and w.kind = 'checkin_welcome' and w.status = 'sent'))`,
          depositGate
            ? sql`(${whatsappMessages.kind} <> 'checkin_welcome' or exists (
                select 1 from security_deposit_payments p join booking_security_deposits d on d.id = p.deposit_id
                where d.booking_id = ${whatsappMessages.bookingId} and p.status = 'captured'))`
            : undefined,
          takeoverHold
            ? sql`not exists (select 1 from whatsapp_messages m where m.id = ${whatsappMessages.id} and ${sql.raw(TAKEOVER_HELD_SQL)})`
            : undefined,
          // The confirmation PDF waits for a verified ID: the approved template's wording may say the ID is verified,
          // so it can't go at payment until the v2 confirmation without that line is switched on (21 Dec 2026). At payment
          // the guest already gets the booking confirmation (rk_payment_received_id / rk_booking_received).
          confirmationWaitsForId
            ? sql`(${whatsappMessages.kind} <> 'booking_confirmed' or exists (
                select 1 from guest_onboarding o where o.booking_id = ${whatsappMessages.bookingId} and o.status = 'verified'))`
            : undefined,
        ),
      )
      .orderBy(asc(whatsappMessages.sendAfter))
      .limit(limit)
      .for("update", { skipLocked: true });
    if (!due.length) return [];
    return tx
      .update(whatsappMessages)
      .set({
        claimToken: randomUUID(),
        claimedUntil: new Date(now.getTime() + CLAIM_LEASE_MS),
        lastAttemptAt: null,
        updatedAt: now,
      })
      .where(inArray(whatsappMessages.id, due.map((r) => r.id)))
      .returning()
      .then(sendOrder); // RETURNING keeps no order
  });
}

/** Long enough for a PDF upload plus a slow Meta call; a crash is detected after this. */
export const CLAIM_LEASE_MS = 10 * 60_000;

/**
 * Called right before the provider is contacted. From here the outcome is
 * unknown until we record it, so a crash is never answered with a resend.
 * False means the lease was lost (taken over, cancelled): do not send.
 */
export async function markAttempt(id: string, claimToken: string | null): Promise<boolean> {
  if (!claimToken) return false;
  const rows = await db
    .update(whatsappMessages)
    .set({ lastAttemptAt: new Date() })
    .where(and(eq(whatsappMessages.id, id), eq(whatsappMessages.claimToken, claimToken), eq(whatsappMessages.status, "pending")))
    .returning({ id: whatsappMessages.id });
  return rows.length > 0;
}

/**
 * A lease that ran out after an attempt began means a crash or restart between
 * "about to send" and "recorded the result". The guest may or may not have the
 * message, so it is failed for a human (Retry or Mark sent), never resent.
 */
export async function failUnknownOutcomes(now = new Date()): Promise<number> {
  const rows = await db
    .update(whatsappMessages)
    .set({
      status: "failed",
      error: "Outcome unknown: the server stopped while sending. Check the chat, then Retry or Mark sent.",
      claimToken: null,
      claimedUntil: null,
      attempts: sql`${whatsappMessages.attempts} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(whatsappMessages.status, "pending"),
        lte(whatsappMessages.claimedUntil, now),
        sql`${whatsappMessages.lastAttemptAt} is not null`,
      ),
    )
    .returning({ id: whatsappMessages.id });
  return rows.length;
}

/** Where a result is recorded: the row, and only while the caller still holds its lease. */
const heldBy = (id: string, claimToken?: string | null) =>
  claimToken ? and(eq(whatsappMessages.id, id), eq(whatsappMessages.claimToken, claimToken)) : eq(whatsappMessages.id, id);

/** The lease ends with the result, whatever it was. */
const noLease = { claimToken: null, claimedUntil: null, lastAttemptAt: null } as const;

export async function markSent(
  id: string,
  providerMessageId: string,
  claimToken?: string | null,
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
      ...noLease,
    })
    .where(heldBy(id, claimToken));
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
    .set({ status: "pending", sendAfter, ...(templateName ? { templateName } : {}), updatedAt: new Date(), ...noLease })
    .where(eq(whatsappMessages.id, id));
}

export async function markFailed(
  id: string,
  error: string,
  retryable: boolean,
  attempts: number,
  maxAttempts: number,
  claimToken?: string | null,
  /** Wait before the retry; default is the exponential backoff. */
  delayMs?: number,
): Promise<void> {
  const giveUp = !retryable || attempts + 1 >= maxAttempts;
  const backoffMs = delayMs ?? Math.min(2 ** attempts, 32) * 60_000;

  await db
    .update(whatsappMessages)
    .set({
      status: giveUp ? "failed" : "pending",
      error: error.slice(0, 500),
      attempts: attempts + 1,
      sendAfter: giveUp ? undefined : new Date(Date.now() + backoffMs),
      updatedAt: new Date(),
      ...noLease,
    })
    .where(heldBy(id, claimToken));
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
 * The guest (STOP on WhatsApp) or the owner (console) actually said no. Unlike
 * hasOptedOutOfMarketing, the CRM's opted-out-until-consent default does not count:
 * the Google review ask goes to every guest unless someone chose otherwise (owner, 22 Dec 2026).
 */
export async function hasSaidStop(phone: string | null): Promise<boolean> {
  const key = normalisePhone(phone);
  if (!key) return false;
  const [row] = await db
    .select({ optOut: guestContacts.marketingOptOut, source: guestContacts.marketingConsentSource })
    .from(guestContacts)
    .where(eq(guestContacts.phone, key))
    .limit(1);
  return Boolean(row?.optOut && row.source);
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
      // Send-now is an owner decision: the scheduler must not move it back.
      ...(sendAfterNow ? { sendAfter: now, error: null, ownerEditedAt: now, pausedAt: null } : {}),
      updatedAt: now,
    })
    // Cancel only what has not gone out; a sent message stays sent.
    .where(status === "cancelled" ? and(eq(whatsappMessages.id, id), inArray(whatsappMessages.status, ["draft", "pending", "failed"])) : eq(whatsappMessages.id, id))
    .returning();

  return updated ?? null;
}

/**
 * The owner sent this one from their own WhatsApp (manual mode). Recorded as
 * sent, with "manual" in place of a provider id, so the history reads the
 * same whichever way a message went. Only a message that has not gone yet
 * (draft, pending or failed) can be marked; anything else returns null.
 */
/**
 * Retry from a failed alert: a failed message, or one Meta accepted but reported undelivered
 * (so a resend cannot duplicate a delivered one). Null when it is neither.
 */
export async function retryMessage(id: string): Promise<WhatsappMessage | null> {
  const now = new Date();
  const [updated] = await db
    .update(whatsappMessages)
    .set({ status: "pending", sendAfter: now, error: null, deliveryStatus: null, providerMessageId: null, sentAt: null, ...noLease, updatedAt: now })
    .where(and(
      eq(whatsappMessages.id, id),
      or(eq(whatsappMessages.status, "failed"), and(inArray(whatsappMessages.status, ["sent", "pending"]), eq(whatsappMessages.deliveryStatus, "failed"))),
    ))
    .returning();
  return updated ?? null;
}

/**
 * Meta accepted this message, then reported a passing failure: queue it once more. Only on the
 * first send (attempts below 2), so a failure that keeps coming back is left to the owner.
 * A repeating ID reminder is already pending again; it just goes now instead of at its next slot.
 */
export async function resendAfterTransientFailure(providerMessageId: string): Promise<string | null> {
  const now = new Date();
  const [row] = await db
    .update(whatsappMessages)
    .set({ status: "pending", sendAfter: now, providerMessageId: null, sentAt: null, deliveryStatus: null, error: null, ...noLease, updatedAt: now })
    .where(and(
      eq(whatsappMessages.providerMessageId, providerMessageId),
      inArray(whatsappMessages.status, ["sent", "pending"]),
      lt(whatsappMessages.attempts, 2),
    ))
    .returning({ id: whatsappMessages.id });
  return row?.id ?? null;
}

export async function markSentManually(id: string, via: "web" | "app" | "telegram"): Promise<WhatsappMessage | null> {
  const [updated] = await db
    .update(whatsappMessages)
    .set({ status: "sent", providerMessageId: `manual:${via}`, sentAt: new Date(), error: null, updatedAt: new Date() })
    .where(and(eq(whatsappMessages.id, id), inArray(whatsappMessages.status, ["draft", "pending", "failed"])))
    .returning();
  return updated ?? null;
}

/** Opens (or extends) a circuit. True only when it was closed before, so the owner is alerted once. */
export async function openCircuit(scope: string, holdMs: number, reason: string, now = new Date()): Promise<boolean> {
  const { rows } = await pool.query<{ was_open: boolean }>(
    `WITH prev AS (SELECT open_until > $3 AS was_open FROM outbox_circuit WHERE scope = $1)
     INSERT INTO outbox_circuit (scope, open_until, reason, updated_at) VALUES ($1, $3::timestamptz + $2 * interval '1 millisecond', $4, $3)
     ON CONFLICT (scope) DO UPDATE SET open_until = EXCLUDED.open_until, reason = EXCLUDED.reason, updated_at = EXCLUDED.updated_at
     RETURNING coalesce((SELECT was_open FROM prev), false) AS was_open`,
    [scope, holdMs, now, reason.slice(0, 300)],
  );
  return !rows[0]?.was_open;
}

/** A review ask that no longer makes sense is cancelled, not "failed": no false failure alert. */
export async function cancelWithReason(id: string, reason: string, claimToken?: string | null): Promise<void> {
  await db
    .update(whatsappMessages)
    .set({ status: "cancelled", error: reason.slice(0, 500), updatedAt: new Date(), ...noLease })
    .where(heldBy(id, claimToken));
}

/** Removes a queued message that no longer applies, so it can be queued again if that changes. Never one already attempted. */
export async function dropUnsentMessage(bookingId: string, kind: WhatsappMessage["kind"]): Promise<void> {
  await db
    .delete(whatsappMessages)
    .where(and(eq(whatsappMessages.bookingId, bookingId), eq(whatsappMessages.kind, kind), inArray(whatsappMessages.status, ["draft", "pending"]), eq(whatsappMessages.attempts, 0)));
}

/* ----- Owner controls: pause, reschedule, edit, per booking or per message ----- */

const UNSENT = ["draft", "pending", "failed"] as const;

export async function setPaused(id: string, paused: boolean): Promise<WhatsappMessage | null> {
  const [row] = await db
    .update(whatsappMessages)
    .set({ pausedAt: paused ? new Date() : null, updatedAt: new Date() })
    .where(and(eq(whatsappMessages.id, id), inArray(whatsappMessages.status, ["draft", "pending"])))
    .returning();
  return row ?? null;
}

export async function rescheduleMessage(id: string, at: Date): Promise<WhatsappMessage | null> {
  const [row] = await db
    .update(whatsappMessages)
    .set({ sendAfter: at, ownerEditedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(whatsappMessages.id, id), inArray(whatsappMessages.status, UNSENT)))
    .returning();
  return row ?? null;
}

export async function editMessageParams(id: string, params: string[], preview: string): Promise<WhatsappMessage | null> {
  const [row] = await db
    .update(whatsappMessages)
    .set({ templateParams: params, preview, ownerEditedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(whatsappMessages.id, id), inArray(whatsappMessages.status, UNSENT)))
    .returning();
  return row ?? null;
}

/** Pausing a booking holds every unsent message of its flow until resumed. */
export async function setBookingPaused(bookingId: string, paused: boolean, reason?: string): Promise<void> {
  if (paused) {
    await pool.query(
      `INSERT INTO booking_message_pauses (booking_id, reason) VALUES ($1, $2) ON CONFLICT (booking_id) DO UPDATE SET reason = EXCLUDED.reason`,
      [bookingId, reason?.slice(0, 200) ?? null],
    );
  } else {
    await pool.query(`DELETE FROM booking_message_pauses WHERE booking_id = $1`, [bookingId]);
  }
}

export async function pausedBookingIds(): Promise<string[]> {
  const { rows } = await pool.query<{ booking_id: string }>(`SELECT booking_id FROM booking_message_pauses`);
  return rows.map((r) => r.booking_id);
}

/**
 * After Claude's check leaves a stay waiting on the guest: the ID message (its
 * upload link is added at send time) is due again at `sendAfter`. Draft instead
 * of pending when the owner has unticked the ID reminder's auto-send. False when
 * the stay has no ID reminder row yet, or it is paused.
 */
export async function rearmIdReminder(bookingId: string, auto: boolean, sendAfter = new Date()): Promise<boolean> {
  const rows = await db
    .update(whatsappMessages)
    .set({ status: auto ? "pending" : "draft", sendAfter, error: null, updatedAt: new Date(), ...noLease })
    .where(and(
      eq(whatsappMessages.bookingId, bookingId),
      eq(whatsappMessages.kind, "verification_reminder"),
      inArray(whatsappMessages.status, ["cancelled", "sent", "pending", "draft", "failed"]),
      isNull(whatsappMessages.pausedAt),
    ))
    .returning({ id: whatsappMessages.id });
  return rows.length > 0;
}

/**
 * The confirmation PDF already reached this guest after the booking was made, by any path
 * (the console's send-template, the inbox's suggestions): the outbox must not send a second copy
 * (Sourav Das and Subhoriddhi Chakraborty, 14-15 Dec 2026). Matches the inbox copy on the last ten digits.
 */
export async function confirmationAlreadySent(bookingId: string, phone: string, templateName: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM wa_inbound_messages w JOIN bookings b ON b.id = $1
      WHERE w.direction = 'outbound' AND w.created_at >= b.created_at
        AND right(regexp_replace(w.phone, '\\D', '', 'g'), 10) = right(regexp_replace($2, '\\D', '', 'g'), 10)
        AND (w.payload->>'templateName' = $3 OR w.payload->>'kind' = 'booking_confirmed')
      LIMIT 1`,
    [bookingId, phone, templateName],
  ).catch(() => ({ rowCount: 0 }));
  return Boolean(rowCount);
}

/** Failed confirmation and balance PDFs that were refused for a missing booking detail, with that booking. */
export async function failedForMissingDetail(): Promise<Array<{ id: string; status: string; source: string; guestName: string | null; grossPaise: number | null; error: string }>> {
  const { rows } = await pool.query(
    `SELECT m.id, b.status::text AS status, b.source::text AS source, b.guest_name AS "guestName",
            b.gross_paise AS "grossPaise", m.error
       FROM whatsapp_messages m JOIN bookings b ON b.id = m.booking_id
      WHERE m.status = 'failed' AND m.kind IN ('booking_confirmed', 'balance_due')
        AND m.error LIKE 'Not sent: Add %' AND b.check_out >= current_date
      LIMIT 50`,
  );
  return rows;
}

/**
 * A refund notice whose send broke off with no answer from Meta must not sit unsent (29 Dec 2026). Ten minutes
 * later the answer is known: Meta reports every message it takes within seconds, so a report for this number that
 * no recorded message claims means it went, and no such report means it didn't, and it goes once more. A message
 * about the refund that the owner sent by hand meanwhile settles it instead. A second unknown is left to the owner.
 * shortcut: if Meta's status webhook is down for those ten minutes the guest can get it twice; ask Meta by id if it ever offers that.
 */
export async function settleUnknownRefundNotices(now = new Date()): Promise<{ sent: number; retried: number; byHand: number }> {
  const done = { sent: 0, retried: 0, byHand: 0 };
  const { rows } = await pool.query<{ id: string; phone: string; byHand: boolean; unclaimed: string[] }>(
    `SELECT m.id, right(regexp_replace(m.to_phone, '\\D', '', 'g'), 10) AS phone,
            EXISTS (SELECT 1 FROM wa_inbound_messages w
                     WHERE w.direction = 'outbound' AND w.created_at > m.updated_at - interval '2 minutes'
                       AND right(regexp_replace(w.phone, '\\D', '', 'g'), 10) = right(regexp_replace(m.to_phone, '\\D', '', 'g'), 10)
                       AND w.payload->>'source' IN ('owner_inbox', 'owner_app', 'admin_template') AND w.body_text ILIKE '%refund%') AS "byHand",
            ARRAY(SELECT e.wa_id FROM wa_message_status_events e
                   WHERE e.status_at BETWEEN m.updated_at - interval '5 minutes' AND m.updated_at + interval '10 minutes'
                     AND NOT EXISTS (SELECT 1 FROM wa_inbound_messages w WHERE w.wa_id = e.wa_id)) AS unclaimed
       FROM whatsapp_messages m
      WHERE m.kind = 'deposit_refunded' AND m.status = 'failed' AND m.attempts <= 1 AND m.error LIKE 'Outcome unknown:%'
        AND m.updated_at BETWEEN $1::timestamptz - interval '24 hours' AND $1::timestamptz - interval '10 minutes'`,
    [now],
  );
  for (const row of rows) {
    // A wamid is base64 with the recipient's number inside.
    const waId = row.unclaimed.find((id) => Buffer.from(id.replace(/^wamid\./, ""), "base64").includes(row.phone));
    if (row.byHand) {
      await cancelWithReason(row.id, "Not sent: already sent by hand");
      done.byHand += 1;
    } else if (waId) {
      await markSent(row.id, waId);
      done.sent += 1;
    } else if (await retryMessage(row.id)) done.retried += 1;
  }
  return done;
}

/** Manual outbound messages to this stay's number since `since` (never before the booking existed). */
export async function manualSendsSince(bookingId: string, phone: string, since: Date | null): Promise<Array<Record<string, unknown> | null>> {
  const { rows } = await pool.query<{ payload: Record<string, unknown> | null }>(
    `SELECT w.payload FROM wa_inbound_messages w JOIN bookings b ON b.id = $1
      WHERE w.direction = 'outbound' AND w.created_at >= greatest(b.created_at, coalesce($3::timestamptz, b.created_at))
        AND right(regexp_replace(w.phone, '\\D', '', 'g'), 10) = right(regexp_replace($2, '\\D', '', 'g'), 10)
        AND coalesce(w.payload->>'source', '') <> 'notifications'`,
    [bookingId, phone, since],
  ).catch(() => ({ rows: [] as Array<{ payload: Record<string, unknown> | null }> }));
  return rows.map((r) => r.payload);
}
