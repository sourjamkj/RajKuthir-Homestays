import { logger } from "./logger";
import { testStayIds } from "./test-stay-filter";
import type { Booking } from "@workspace/db";
import { buildTemplate, buttonTwin, checkoutTemplateName, confirmationTemplateName, renderTemplatePreview, verificationTemplateName, type MessageKind } from "./whatsapp-templates";
import { balanceSettled, sendBalanceReminderOnWhatsapp, sendConfirmationOnWhatsapp } from "./invoices";
import { chargesTotalPaise } from "./booking-charges-repo";
import { balanceRemindersOn, firstBalanceReminder, nextBalanceReminder, owedBalancePaise } from "./balance-reminder-rules";
import { idReminderSlot, nextRepeat } from "./notifications-repeat";
import { autoRetryOn, classifyFailure, MAX_AUTO_ATTEMPTS, retryWhenFixed } from "./outbox-rules";
import { confirmationProblem } from "./invoice-rules";
import { isWhatsappConfigured,
  sendTemplate,
  toWhatsappNumber,
  uploadMedia,
  type SendResult,
} from "./whatsapp-client";
import { MANUAL_WINDOW_HOURS, manualSendCovers } from "./manual-sends-rules";
import { depositTemplatesOn, welcomeAllowedForDeposit } from "./deposit-rules";
import { ID_REQUEST_TEMPLATE, STAY_DETAILS_TEMPLATE, TEMPLATE_UNAVAILABLE, stayDetailsParams, v2Preview, v2TemplateName } from "./templates-v2";
import { depositPaidAtFor, depositRefundReference, depositTokenFor, ensureDepositsTable } from "./deposit-repo";
import { reviewStillSendable } from "./review-requests";
import { getMessageById,
  bookingsNeedingMessages,
  claimDueMessages,
  confirmationAlreadySent,
  manualSendsSince,
  failedForMissingDetail,
  failUnknownOutcomes,
  retryMessage,
  hasOptedOutOfMarketing,
  hasSaidStop,
  cancelWithReason,
  dropUnsentMessage,
  markAttempt,
  markFailed,
  openCircuit,
  markSent,
  queueMessage,
  requeueMessage,
  setMessageStatus,
} from "./notifications-repo";
import {
  getOrCreateConversation,
  setAssignedBooking,
  storeOutbound,
} from "./wa-webhook";
import { ensureOnboarding, idLinkForReminder, stayIdsVerified } from "./guest-onboarding-repo";
import { guestApiSendingOn } from "./whatsapp-mode";
import { pool } from "@workspace/db";
import { whatsappMode, autoSendKinds, waTakeoverHoldOn } from "./owner-settings-state";
import { notifyOwner } from "./owner-alerts";
import { CONFIRM_ASK, cafePhone, collabMessagesOn, collabWelcomeAt, collabWelcomeTemplate, deliverablesParam, firstDeliverablesReminder, isOwnerAlertStep, nextDeliverablesStep, reminderPosts } from "./collab-stay-rules";
import { collabStayOf } from "./coupons-repo";
import { ensureReviewTables } from "./reviews-migrate";
import { ID_REJECTED, sendRejection, untoldRejection, type Rejection } from "./id-rejection";

/**
 * When each message goes out, and the rules about whether it goes out at all.
 *
 * Two settings shape the behaviour, both off by default so that turning this
 * feature on is a deliberate act rather than a side effect of deploying:
 *
 *   WHATSAPP_ENABLED=true   actually talk to the provider (Railway)
 *   Auto-send (console)     which booking messages queue as `pending` instead
 *                           of `draft`; see AUTO_SEND_KINDS. Unset follows the
 *                           old WHATSAPP_REQUIRE_APPROVAL switch.
 *
 * Anything not auto-sent lands as a draft and the owner releases it. That is
 * the right default for a one-property business: a scheduling bug costs an
 * apology, not a thousand messages to strangers.
 */

const MAX_ATTEMPTS = 4;
const BATCH_SIZE = 20;

/** Asia/Kolkata is UTC+5:30 and has no DST, so a fixed offset is honest. */
const IST_OFFSET_MIN = 5 * 60 + 30;

/** Nothing reaches a guest's phone between these hours, local time. */

/** The UTC instant of `hour:00` IST on the given yyyy-mm-dd. */
function istMoment(isoDate: string, hour: number): Date {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(
    Date.UTC(year!, month! - 1, day!, hour, 0) - IST_OFFSET_MIN * 60_000,
  );
}

function istDateOf(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MIN * 60_000)
    .toISOString()
    .slice(0, 10);
}

function addDays(isoDate: string, days: number): string {
  const at = new Date(`${isoDate}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

async function withoutCharges<T extends { id: string; grossPaise: number | null }>(booking: T): Promise<T> {
  if (booking.grossPaise === null) return booking;
  return { ...booking, grossPaise: Math.max(0, booking.grossPaise - (await chargesTotalPaise(booking.id))) };
}

/** When each kind should reach the guest, or null if it no longer makes sense. */
function scheduleFor(kind: MessageKind, booking: Booking, now: Date): Date | null {
  switch (kind) {
    case "booking_confirmed":
      // The confirmation PDF with the house rules, at payment (owner's step 1): its wording doesn't say "ID verified".
      return booking.checkOut >= istDateOf(now) ? now : null;

    case "checkin_reminder":
      return istMoment(addDays(booking.checkIn, -1), 10);

    case "checkin_welcome":
      // 10 am on check-in day (owner, 31 Dec 2026); it waits for every ID and the deposit.
      return istMoment(booking.checkIn, 10);

    case "deposit_refunded":
      return depositTemplatesOn(process.env) ? now : null; // scheduleForBooking checks the refund itself

    case "checkin_deposit":
      // 10 am on check-in day (owner, 31 Dec 2026), and never before every ID passes (claimDueMessages, owner, 2 Jan 2027),
      // or sooner from "Guest arrived" / the arrival QR (arrival.ts).
      return depositTemplatesOn(process.env) ? istMoment(booking.checkIn, 10) : null;

    case "balance_due":
      // Website/direct stays that still owe part of the total; the send re-checks the balance (drainOutbox).
      return balanceRemindersOn(process.env) && owedBalancePaise(booking) > 0 ? firstBalanceReminder(booking.checkIn, booking.checkOut, now) : null;

    case "checkout_today":
      // An hour before the 11 am check-out: time to call the caretaker for the deposit check.
      return istMoment(booking.checkOut, 10);

    case "booking_received":
      // The first thing a new booking gets. Website guests already have the payment confirmation.
      // Retired: the confirmation PDF goes at the same moment and says the same, so it is the only one.
      return null;

    case "verification_reminder":
      // The initial ID request goes at payment. Later repeats are scheduled by
      // nextSendOf: 3 a day (10 am, 3 pm, 8 pm IST) in the 48 hours before check-in.
      if (booking.checkIn < istDateOf(now)) return null;
      return new Date(now.getTime() + 60_000); // a minute after the first message; claimDueMessages also sends those first

    case "owner_new_booking":
      return null; // routed to the owner-only Telegram alert outbox

    case "collab_welcome":
    case "collab_cafe_dinner":
      // Collab-code stays only (scheduleForBooking checks the code).
      return collabMessagesOn(process.env) ? collabWelcomeAt(booking.checkIn) : null;

    case "collab_deliverables":
      return collabMessagesOn(process.env) ? firstDeliverablesReminder(booking.checkIn, booking.checkOut, now) : null;

    case "review_request":
      // Queued by review-requests.ts instead: it has its own timing (14:00
      // IST on check-out day, 3-day cut-off) and eligibility rules.
      return null;
  }
}

/** review_request is scheduled by review-requests.ts, not here. */
const ALL_KINDS: MessageKind[] = [
  "deposit_refunded",
  "checkin_deposit",
  "booking_received",
  "booking_confirmed",
  "checkin_reminder",
  "checkin_welcome",
  "checkout_today",
  "verification_reminder",
  "balance_due",
  "collab_welcome",
  "collab_cafe_dinner",
  "collab_deliverables",
];

const isCollabKind = (kind: string): boolean => kind.startsWith("collab_");

/**
 * Works out which messages a booking still needs and queues them. Safe to
 * call repeatedly — the unique index drops anything already queued.
 */
export async function scheduleForBooking(
  booking: Booking,
  now = new Date(),
): Promise<number> {
  let queued = (await queueOwnerAlert(booking, now)) ? 1 : 0;
  const to = toWhatsappNumber(booking.guestPhone);

  // A guest who has uploaded (waiting on management) or been verified never gets an ID reminder.
  const verified = (
    await pool.query("SELECT 1 FROM guest_onboarding WHERE booking_id = $1 AND status IN ('verified', 'submitted')", [booking.id])
  ).rowCount;

  // AUTO-CREATE ONBOARDING + VERIFICATION REMINDER for ALL confirmed bookings
  // (fixes leakage where owner had to manually click "Send verification link")
  // Create only: refreshing here rotated the link token on every sweep, so links guests had been sent stopped working.
  if (!verified) await ensureOnboarding(booking);
  // Every guest owes the refundable deposit, OTA guests and collaborators included (owner's rule, 14 Dec 2026):
  // the obligation exists from booking, so the console and the deposit page see it long before check-in.
  if (booking.status !== "cancelled") await depositTokenFor(booking.id).catch((error) => logger.warn({ err: error, bookingId: booking.id }, "Could not create the booking's deposit"));

  // Stays booked with a collab code get three more messages; every other stay gets none of them.
  const collab = collabMessagesOn(process.env) && booking.status === "confirmed" ? await collabStayOf(booking.reference) : null;

  for (const kind of ALL_KINDS) {
    if (kind === "verification_reminder" && verified) continue;
    if (isCollabKind(kind) && (!collab || (kind === "collab_deliverables" && collab.deliverablesDone))) continue;
    if (kind === "collab_cafe_dinner" && !collab!.cafeDinner) {
      await dropUnsentMessage(booking.id, kind); // queued before the dinner was switched off
      continue;
    }
    let refundRef: string | null = null;
    if (kind === "deposit_refunded") {
      refundRef = await depositRefundReference(booking.id);
      if (refundRef === null) continue;
    }
    // Extra charges never start a balance reminder by themselves: the owner asks for those by hand.
    const at = scheduleFor(kind, kind === "balance_due" ? await withoutCharges(booking) : booking, now);
    if (!at) continue;

    // Don't queue things whose moment has already passed — a reminder sent
    // after arrival is worse than no reminder.
    if (at.getTime() < now.getTime() - 24 * 60 * 60 * 1000) continue;

    const posts = kind === "collab_deliverables" ? reminderPosts(collab?.deliverablesNote, booking.checkIn, at) : (collab?.deliverablesNote ?? undefined);
    const spec = buildTemplate(kind, booking, posts, collab?.cafeDinner);
    // The approved rk_deposit_refunded takes a second variable: the refund reference.
    if (kind === "deposit_refunded") {
      spec.params.push(refundRef || booking.reference || "-");
      spec.preview = renderTemplatePreview(spec.name, spec.params);
    }

    // FIX: Queue booking_received for DIRECT bookings too (not just OTA)
    // Also skip if no phone (OTA masking) — but still queue verification_reminder for when phone becomes available
    const needsPhone = kind !== "verification_reminder";
    // The dinner note goes to Cafe Soi, not the guest.
    // A test stay's note stays with the owner: the café must never hear of a test.
    const toPhone = kind === "collab_cafe_dinner" && !(await testStayIds()).has(booking.id) ? toWhatsappNumber(cafePhone(process.env)) : to;
    if (needsPhone && !toPhone) {
      // Common for OTA bookings, where the channel masks the guest's number.
      // We still queue verification_reminder (doesn't need phone yet) so it fires when onboarding is created.
      continue;
    }

    if (spec.category === "marketing" && (await hasOptedOutOfMarketing(booking.guestPhone))) {
      continue;
    }

    const created = await queueMessage({
      bookingId: booking.id,
      kind,
      toPhone: toPhone ?? "", // empty for verification_reminder when no phone yet
      templateName: spec.name,
      templateParams: spec.params,
      preview: spec.preview,
      // The owner's rule (7 Dec 2026): no guest quiet hours.
      sendAfter: at,
      // Marketing always waits for a human, whatever the owner allowed.
      status: spec.category !== "marketing" && autoSendKinds().includes(kind) ? "pending" : "draft",
    });

    if (created) queued += 1;
  }

  // Also schedule verification_reminder for pending bookings that have a phone
  // (they're not in bookingsNeedingMessages because status != 'confirmed')
  if (to && booking.status === "pending") {
    // Create onboarding for pending bookings too so they get reminders
    if (!verified) await ensureOnboarding(booking);
    // Queue verification_reminder for pending booking
    const at = scheduleFor("verification_reminder", booking, now);
    if (at) {
      const spec = buildTemplate("verification_reminder", booking);
      const created = await queueMessage({
        bookingId: booking.id,
        kind: "verification_reminder",
        toPhone: to,
        templateName: spec.name,
        templateParams: spec.params,
        preview: spec.preview,
        sendAfter: at,
        status: autoSendKinds().includes("verification_reminder") ? "pending" : "draft",
      });
      if (created) queued += 1;
    }
  }

  return queued;
}

/**
 * Messages queued as drafts while a kind was not ticked for auto-send (or
 * WhatsApp was in manual mode) stay drafts forever, because each booking
 * gets one message per kind. Once the owner ticks a kind, still-useful
 * drafts of it go out too: anything whose moment is still ahead, and the
 * confirmation PDF and arrival messages while they are still useful (see
 * expireArrivalMessages), since they wait on ID checks.
 */
async function promoteDrafts(now = new Date()): Promise<void> {
  const kinds = autoSendKinds().filter((k) => (ALL_KINDS as readonly string[]).includes(k));
  if (!kinds.length) return;
  const { rowCount } = await pool.query(
    `UPDATE whatsapp_messages m SET status = 'pending', updated_at = now()
     FROM bookings b
     WHERE m.booking_id = b.id AND m.status = 'draft' AND m.kind::text = ANY($1)
       AND m.paused_at IS NULL AND NOT EXISTS (SELECT 1 FROM booking_message_pauses p WHERE p.booking_id = b.id)
       AND b.status = 'confirmed' AND b.check_out >= ($2::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
       AND (m.send_after > $2::timestamptz - interval '1 hour' OR m.kind IN ('booking_received', 'booking_confirmed', 'checkin_reminder', 'checkin_welcome', 'verification_reminder'))`,
    [kinds, now],
  );
  if (rowCount) logger.info({ promoted: rowCount }, "Auto-send now covers queued drafts");
}

/**
 * Arrival messages held back for ID verification go out once it is done,
 * but not after they stop making sense: the arrival reminder by noon on
 * check-in day, the check-in welcome by 11 am check-out.
 */
async function expireArrivalMessages(now = new Date()): Promise<void> {
  await pool.query(
    `UPDATE whatsapp_messages m SET status = 'cancelled', error = 'Not sent: the moment had passed', updated_at = now()
     FROM bookings b
     WHERE m.booking_id = b.id AND m.status = 'pending'
       AND ((m.kind = 'checkin_reminder' AND $1::timestamptz > (b.check_in + time '12:00') AT TIME ZONE 'Asia/Kolkata')
         OR (m.kind::text IN ('booking_confirmed', 'checkin_welcome', 'checkin_deposit', 'balance_due', 'collab_welcome', 'collab_cafe_dinner') AND $1::timestamptz > (b.check_out + time '11:00') AT TIME ZONE 'Asia/Kolkata'))`,
    [now],
  );
  // ID reminders that no longer have a job: the ID is uploaded or verified, or check-in day is over.
  // Strictly before today: a booking made on its own check-in day still needs its ID request (Sourav Das, 14 Dec 2026).
  await pool.query(
    `UPDATE whatsapp_messages m SET status = 'cancelled', error = 'Not needed: ID uploaded or check-in day over', updated_at = now()
     FROM bookings b
     WHERE m.booking_id = b.id AND m.kind = 'verification_reminder' AND m.status IN ('draft', 'pending', 'failed')
       AND (b.check_in < ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
         OR EXISTS (SELECT 1 FROM guest_onboarding o WHERE o.booking_id = b.id AND o.status IN ('verified', 'submitted')))`,
    [now],
  );
}

/**
 * The pre-arrival link token while some guest of the booking still has no
 * verified ID; null once every guest is verified, while uploaded files wait for
 * their check, or for a booking that no longer exists. The guest's current link
 * is reused until it expires; only then is a fresh one issued (owner's rule,
 * 14 Dec 2026).
 */
async function issueIdLinkIfUnverified(bookingId: string): Promise<string | null> {
  const { rows } = await pool.query<{ status: string }>(
    "SELECT status FROM guest_onboarding WHERE booking_id = $1",
    [bookingId],
  );
  if (rows[0]?.status === "submitted") return null;
  if (await stayIdsVerified(bookingId)) return null;
  return idLinkForReminder(bookingId);
}

/**
 * Owner-only alert for a direct website booking. OTA imports are already
 * notified by the activity watcher; avoid sending a second Telegram alert.
 */
async function queueOwnerAlert(booking: Booking, now: Date): Promise<boolean> {
  if (booking.source !== "direct") return false;
  if (booking.createdAt.getTime() < now.getTime() - 24 * 60 * 60 * 1000) return false;
  await notifyOwner({
    event: "booking_confirmed",
    title: `New booking confirmed: ${booking.guestName ?? "Guest"}`,
    body: `${booking.checkIn} → ${booking.checkOut} · ${booking.source} · ref ${booking.reference ?? "pending"}`,
    href: `/admin/guests#stay-${booking.id}`,
    dedupeKey: `booking-confirmed:${booking.id}`,
  }, now);
  return true;
}

/**
 * When a message that repeats goes out again, or null when it is done.
 *  - ID reminder: 10 am, 3 pm and 8 pm IST in the 48 hours before check-in, the last on the evening before.
 *    (Verification stops it sooner: the send is cancelled once verified.)
 *  - Review request: REVIEW_REMINDERS reminders, 6 pm two days after each send.
 */
async function nextSendOf(message: { kind: string; bookingId: string | null; attempts: number }, now: Date): Promise<Date | null> {
  if (message.kind === "collab_deliverables" && message.bookingId) {
    const { rows } = await pool.query<{ check_in: string; check_out: string }>("SELECT check_in::text, check_out::text FROM bookings WHERE id = $1", [message.bookingId]);
    return rows[0] ? nextDeliverablesStep(rows[0].check_in, rows[0].check_out, now) : null;
  }
  if (message.kind === "balance_due" && message.bookingId) {
    const { rows } = await pool.query<{ check_in: string; check_out: string }>("SELECT check_in::text, check_out::text FROM bookings WHERE id = $1", [message.bookingId]);
    return rows[0] ? nextBalanceReminder(rows[0].check_in, rows[0].check_out, now) : null;
  }
  if (!message.bookingId || (message.kind !== "verification_reminder" && message.kind !== "review_request" && message.kind !== "checkin_deposit")) return null;
  const { rows } = await pool.query<{ check_in: string; check_out: string }>(
    "SELECT check_in::text, check_out::text FROM bookings WHERE id = $1",
    [message.bookingId],
  );
  // shortcut: attempts also counts failed tries, so a retried ask gets fewer reminders, never more; count sends if that matters.
  return rows[0] ? nextRepeat(message.kind, rows[0].check_in, rows[0].check_out, now, message.attempts + 1) : null;
}

/** The ID reminder slot due now or next for this stay (a slot up to 10 minutes past still counts as due). */
async function idReminderSlotFor(bookingId: string, now: Date): Promise<Date | null> {
  const { rows } = await pool.query<{ check_in: string }>("SELECT check_in::text FROM bookings WHERE id = $1", [bookingId]);
  return rows[0] ? idReminderSlot(rows[0].check_in, new Date(now.getTime() - 10 * 60_000)) : null;
}

/** Sweeps recent and upcoming bookings, queueing anything still missing. */
export async function scheduleUpcoming(now = new Date()): Promise<number> {
  const today = istDateOf(now);
  const rows = await bookingsNeedingMessages(addDays(today, -3), addDays(today, 120));

  let queued = 0;
  for (const booking of rows) {
    try {
      queued += await scheduleForBooking(booking, now);
    } catch (error) {
      logger.error(
        { err: error, bookingId: booking.id },
        "Could not schedule messages for booking",
      );
    }
  }

  return queued;
}

export type DrainResult = { attempted: number; sent: number; failed: number };

/** Sends whatever is due. One message at a time — the volume never justifies more. */
export async function drainOutbox(now = new Date(), send: typeof sendTemplate = sendTemplate): Promise<DrainResult> {
  const result: DrainResult = { attempted: 0, sent: 0, failed: 0 };

  // Retire legacy owner_new_booking WhatsApp rows even in manual mode. Owner
  // operations now use the owner-only Telegram alert outbox, never WhatsApp.
  await pool.query(
    `UPDATE whatsapp_messages
       SET status = 'cancelled', error = 'Owner alerts now route through Telegram', updated_at = now()
     WHERE kind = 'owner_new_booking' AND status IN ('draft', 'pending')`,
  );

  // A cancelled booking's guest flow stops: every unsent message is cancelled
  // before anything is claimed, whichever path cancelled it (console, OTA sync, mail).
  await pool.query(
    `UPDATE whatsapp_messages m
       SET status = 'cancelled', error = 'Not sent: booking cancelled', updated_at = now()
     FROM bookings b
     WHERE m.booking_id = b.id AND b.status = 'cancelled' AND m.status IN ('draft', 'pending')`,
  );
  // Nothing stays scheduled from before today (IST). The confirmation PDF is the exception
  // while the stay is still on, and so are the deposit ask (it waits for every ID, however late they come) and
  // the check-in welcome, which waits for a deposit paid after midnight (expireArrivalMessages ends them at check-out).
  await pool.query(
    `UPDATE whatsapp_messages m
       SET status = 'cancelled', error = 'Not sent: scheduled before today', updated_at = now()
     WHERE m.status IN ('draft', 'pending')
       AND (m.send_after AT TIME ZONE 'Asia/Kolkata')::date < ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
       AND NOT (m.kind::text IN ('booking_received', 'booking_confirmed', 'verification_reminder', 'checkin_welcome', 'checkin_deposit') AND EXISTS (
         SELECT 1 FROM bookings b WHERE b.id = m.booking_id
           AND b.check_out >= ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date))`,
    [now],
  );

  // Manual mode: drafts wait for the owner to send them from their own WhatsApp.
  if (!guestApiSendingOn()) return result;

  // A send that was in flight when the server stopped is never repeated on its own.
  const unknown = await failUnknownOutcomes(now);
  if (unknown) logger.warn({ unknown }, "WhatsApp sends with unknown outcome need a human check");

  // Wi-Fi and contacts go only after the deposit is paid, whichever templates are on (owner's rule, 14 Dec 2026).
  await ensureDepositsTable(); // the welcome's gate queries these tables
  // The confirmation PDF waits for a verified ID until the v2 confirmation (no "ID verified" line) is switched on.
  const due = await claimDueMessages(BATCH_SIZE, now, true, waTakeoverHoldOn(), false);

  for (const message of due) {
    // A review ask may have been approved days after it was queued, or the
    // stay cancelled or flagged since. Re-check before it goes.
    // Retired 22 Dec 2026 with its templates: the confirmation PDF is every booking's first message.
    if (message.kind === "booking_received") {
      await cancelWithReason(message.id, "Not sent: retired, the booking confirmation is the first message", message.claimToken);
      continue;
    }
    if (message.kind === "review_request") {
      const check = await reviewStillSendable(message, now);
      if (!check.ok) {
        await cancelWithReason(message.id, `Not sent: ${check.reason}`, message.claimToken);
        continue;
      }
    }

    // One confirmation per stay: the console may already have sent it by hand.
    if (message.kind === "booking_confirmed" && message.bookingId && (await confirmationAlreadySent(message.bookingId, message.toPhone, confirmationTemplateName()))) {
      await cancelWithReason(message.id, "Not sent: the confirmation PDF already went from the console", message.claimToken);
      continue;
    }

    // Owner's rule, 22 Dec 2026: a message already sent by hand (console, Hermes, Ryan) is never repeated by the automation.
    // A repeating ask counts the manual send as this round and waits for its next slot.
    // An ID Claude just turned down is never held back: its reason is news the guest hasn't had.
    const rejectionPending = message.kind === "verification_reminder" && message.bookingId ? Boolean(await untoldRejection(message.bookingId)) : false;
    if (message.bookingId && message.kind !== "booking_confirmed" && !rejectionPending) {
      const hours = MANUAL_WINDOW_HOURS[message.kind];
      const since = hours ? new Date(now.getTime() - hours * 3_600_000) : null;
      const manual = await manualSendsSince(message.bookingId, message.toPhone, since);
      if (manual.some((p) => manualSendCovers(message.kind, p as Parameters<typeof manualSendCovers>[1]))) {
        const next = hours ? await nextSendOf(message, now) : null;
        if (next) await requeueMessage(message.id, next);
        else await cancelWithReason(message.id, "Not sent: already sent by hand", message.claimToken);
        continue;
      }
    }

    // Sent only while the ID is still unverified, with a freshly issued link.
    let idLinkToken: string | undefined;
    let rejection: Rejection | null = null;
    if (message.kind === "verification_reminder") {
      // An ID Claude just turned down goes back at once with the reason; only plain reminders keep to the slots.
      rejection = message.bookingId ? await untoldRejection(message.bookingId) : null;
      // A repeat queued under the old every-18-hours schedule waits for the next slot in the 48-hour window.
      if (message.sentAt && message.bookingId && !rejection) {
        const slot = await idReminderSlotFor(message.bookingId, now);
        if (!slot) {
          await cancelWithReason(message.id, "Not sent: no ID reminder slot left before check-in", message.claimToken);
          continue;
        }
        if (slot.getTime() > now.getTime() + 10 * 60_000) {
          await requeueMessage(message.id, slot);
          continue;
        }
      }
      const issued = message.bookingId ? await issueIdLinkIfUnverified(message.bookingId) : null;
      if (!issued) {
        await setMessageStatus(message.id, "cancelled");
        continue;
      }
      idLinkToken = issued;
    }

    // Wi-Fi and contacts only for a deposit recorded as paid before check-out day: one recorded late (a payment email read afterwards) sends nothing.
    if (message.kind === "checkin_welcome" && message.bookingId) {
      const deposit = await depositPaidAtFor(message.bookingId);
      if (deposit && !welcomeAllowedForDeposit(deposit.paidAt, deposit.checkOut)) {
        await cancelWithReason(message.id, "Not sent: deposit recorded on or after check-out day", message.claimToken);
        continue;
      }
    }

    // Nor while a balance is left: it is paid with the deposit (owner, 31 Dec 2026). Looked at again shortly.
    if (message.kind === "checkin_welcome" && message.bookingId && !(await balanceSettled(message.bookingId))) {
      await requeueMessage(message.id, new Date(now.getTime() + 15 * 60_000));
      continue;
    }

    // Check-in day welcome with the Pay button; an already-paid deposit needs no ask.
    if (message.kind === "checkin_deposit") {
      const deposit = message.bookingId ? await depositTokenFor(message.bookingId) : null;
      if (!deposit || deposit.paid) {
        await setMessageStatus(message.id, "cancelled");
        continue;
      }
      idLinkToken = deposit.token;
    }

    // A balance reminder goes only while the switch is on and something is still owed (a recorded payment stops it).
    if (message.kind === "balance_due") {
      const booking = message.bookingId ? await balanceBookingOf(message.bookingId) : null;
      if (!balanceRemindersOn(process.env) || !booking || owedBalancePaise(booking) === 0) {
        await cancelWithReason(message.id, "Not sent: no balance left to pay, or balance reminders are off", message.claimToken);
        continue;
      }
    }

    // Collab-code messages: only while the switch is on; no dinner is promised where the code has none; post reminders stop once the owner marks the posts received,
    // and the step after the last reminder is a Telegram alert to the owner, not a fourth message to the guest.
    if (isCollabKind(message.kind)) {
      if (!collabMessagesOn(process.env)) {
        await cancelWithReason(message.id, "Not sent: collab messages are off (COLLAB_MESSAGES)", message.claimToken);
        continue;
      }
      if (message.bookingId) {
        const { rows } = await pool.query<{ reference: string | null; guest_name: string | null; check_in: string; check_out: string }>(
          "SELECT reference, guest_name, check_in::text, check_out::text FROM bookings WHERE id = $1",
          [message.bookingId],
        );
        const stay = rows[0];
        const collab = stay ? await collabStayOf(stay.reference) : null;
        if (!stay || !collab) {
          await cancelWithReason(message.id, "Not sent: no confirmed collab code on this stay", message.claimToken);
          continue;
        }
        // The dinner is read again now: it may have been switched off or on since this was queued.
        if (message.kind === "collab_cafe_dinner" && !collab.cafeDinner) {
          await cancelWithReason(message.id, "Not sent: the free dinner is off for this code", message.claimToken);
          continue;
        }
        // The dinner and the agreed posts as they stand now, not as they were when the note was queued.
        if (message.kind !== "collab_cafe_dinner") {
          const name = message.kind === "collab_welcome" ? collabWelcomeTemplate(collab.cafeDinner) : message.templateName;
          // The owner's own edit stands; "Send now" alone must not carry the ask-to-confirm into a later note.
          const posts = message.ownerEditedAt && !(message.sentAt && message.templateParams[1]?.endsWith(CONFIRM_ASK))
            ? message.templateParams[1]!
            : message.kind === "collab_deliverables" ? reminderPosts(collab.deliverablesNote, stay.check_in, now, Boolean(message.sentAt)) : deliverablesParam(collab.deliverablesNote);
          if (name !== message.templateName || posts !== message.templateParams[1]) {
            message.templateName = name;
            message.templateParams = message.templateParams.map((p, i) => (i === 1 ? posts : p));
            message.preview = renderTemplatePreview(name, message.templateParams);
            // Saved too, so the Outbox shows what the guest got.
            await pool.query("UPDATE whatsapp_messages SET template_name = $2, preview = $3, template_params = $4::jsonb WHERE id = $1", [message.id, name, message.preview, JSON.stringify(message.templateParams)]);
          }
        }
        if (message.kind === "collab_deliverables" && collab.deliverablesDone) {
          await cancelWithReason(message.id, "Not sent: posts marked received", message.claimToken);
          continue;
        }
        if (message.kind === "collab_deliverables" && isOwnerAlertStep(stay.check_out, now)) {
          await notifyOwner({
            event: "collab_posts_overdue",
            title: `Collab posts not received: ${stay.guest_name ?? "guest"}`,
            body: `Code ${collab.code}, ref ${stay.reference ?? "-"}: the posts were due 7 days after the ${stay.check_out} check-out and aren't marked received. They had 3 reminders.`,
            href: "/admin/guests#collab-codes",
            dedupeKey: `collab-posts-overdue:${message.bookingId}`,
          }, now);
          await cancelWithReason(message.id, "Reminders done: owner alerted on day 8", message.claimToken);
          continue;
        }
      }
    }

    // The day-before message is the caretaker and check-in reminder only; the deposit is asked at check-in (owner's step 6).
    const checkinTemplate = message.templateName;

    // Link-free twin templates (static button) once WHATSAPP_BUTTON_TEMPLATES=on. The Pay-deposit variant already has its buttons.
    let sendName = checkinTemplate;
    let sendParams = message.templateParams;
    if (message.kind === "review_request") {
      ({ name: sendName, params: sendParams } = buttonTwin(message.templateName, message.templateParams, true, true));
    } else if (message.kind === "checkin_reminder" && checkinTemplate === message.templateName) {
      ({ name: sendName, params: sendParams } = buttonTwin(checkinTemplate, message.templateParams, false));
    }

    // From here the outcome is unknown until recorded; if the lease was lost, someone else owns this row.
    if (!(await markAttempt(message.id, message.claimToken))) continue;
    result.attempted += 1;

    const told = rejection && idLinkToken
      ? await sendRejection(send, { to: message.toPhone, params: message.templateParams, token: idLinkToken, rejection })
      : null;
    // The first ID request has its own words; "we still need" is for repeats. Until Meta approves it, the reminder goes.
    const asked = !told && message.kind === "verification_reminder" && !message.sentAt
      ? await send({ to: message.toPhone, templateName: ID_REQUEST_TEMPLATE, languageCode: "en", params: sendParams, urlButtonParam: idLinkToken })
      : null;
    const firstAsk = asked && (asked.ok || asked.code === undefined || !TEMPLATE_UNAVAILABLE.has(asked.code)) ? asked : null;
    const outcome = told
      ? told.outcome
      : firstAsk
        ? firstAsk
        : message.kind === "checkin_welcome"
        ? await sendStayDetails(send, message.toPhone, message.bookingId, message.templateParams)
        : message.kind === "booking_confirmed" && message.bookingId
          ? await sendConfirmationOnWhatsapp(message.bookingId, message.toPhone, now)
          : message.kind === "balance_due" && message.bookingId
            ? await sendBalanceReminderOnWhatsapp(message.bookingId, message.toPhone, now)
            : await send({
        to: message.toPhone,
        templateName:
          message.kind === "review_request"
            ? sendName
            : message.kind === "checkout_today"
              ? checkoutTemplateName()
              : message.kind === "verification_reminder"
                ? verificationTemplateName()
                : sendName,
        languageCode: "en",
        params: sendParams,
        urlButtonParam: idLinkToken,
      });

    if (outcome.ok) {
      await markSent(message.id, outcome.providerMessageId, message.claimToken);
      // Mirror the outbound send into the admin inbox (wa_inbound_messages +
      // wa_conversations) so the owner sees it as a conversation, and link it
      // to its booking so the inbox shows stay context. Never lets a DB hiccup
      // undo a message that WhatsApp already accepted.
      try {
        await getOrCreateConversation(message.toPhone);
        await storeOutbound({
          waId: outcome.providerMessageId,
          phone: message.toPhone,
          type: told?.copy.type ?? "template",
          // The row's preview was written when it was queued: a welcome sent as Stay details shows what the guest got.
          text: told
            ? told.copy.text
            : firstAsk
            ? v2Preview(ID_REQUEST_TEMPLATE, sendParams) ?? message.preview
            : message.kind === "checkin_welcome"
              ? v2Preview(STAY_DETAILS_TEMPLATE, stayDetailsParams(message.templateParams)) ?? message.preview
              : message.preview,
          payload: {
            source: "notifications",
            kind: told ? ID_REJECTED : message.kind,
            bookingId: message.bookingId ?? null,
            ...(told && rejection ? { documentIds: rejection.documentIds, reasonSent: told.copy.reasonSent } : {}),
          },
        });
        // The café's chat is not the guest's: never tie it to the stay.
        if (message.bookingId && message.kind !== "collab_cafe_dinner") await setAssignedBooking(message.toPhone, message.bookingId);
      } catch (error) {
        logger.warn({ err: error, messageId: message.id }, "Could not mirror outbound WhatsApp message into inbox");
      }
      // A plain reminder never follows a rejection message within the hour.
      const next = await nextSendOf(message, told ? new Date(now.getTime() + 60 * 60_000) : now);
      // Review reminders keep the stay's own variant (pet, 1-night or general); never to a guest who said STOP.
      if (next && !(message.kind === "review_request" && (await hasSaidStop(message.toPhone)))) {
        await requeueMessage(message.id, next);
      }
      result.sent += 1;
      logger.info(
        { messageId: message.id, kind: message.kind },
        "WhatsApp message sent",
      );
    } else {
      // Final failures alert the owner (owner-alerts-watch). With WHATSAPP_AUTO_RETRY=on, transient
      // failures retry with backoff and a rejected template or account holds its messages for a while.
      const action = autoRetryOn() ? classifyFailure(outcome, message.attempts) : null;
      if (action?.kind === "retry") {
        await markFailed(message.id, `Will retry: ${action.why}`, true, message.attempts, MAX_AUTO_ATTEMPTS, message.claimToken, action.delayMs);
      } else if (action?.kind === "circuit") {
        const scope = action.scope === "global" ? "global" : `kind:${message.kind}`;
        if (await openCircuit(scope, action.holdMs, action.why, now)) {
          await notifyOwner({
            event: "message_failed",
            title: action.scope === "global" ? "WhatsApp sending paused" : `WhatsApp ${message.kind} messages paused`,
            body: `${action.why}. Messages wait and resume by themselves in ${action.holdMs / 60_000} min; they are not lost.`,
            href: "/admin/whatsapp",
            dedupeKey: `outbox-circuit:${scope}:${Math.floor(now.getTime() / action.holdMs)}`,
          }, now);
        }
        await markFailed(message.id, `Will retry: ${action.why}`, true, message.attempts, MAX_AUTO_ATTEMPTS, message.claimToken, action.holdMs);
      } else {
        const text = action ? action.why : "unknownOutcome" in outcome && outcome.unknownOutcome
          ? `Outcome unknown: ${outcome.error}. Check the chat, then Retry or Mark sent.` : outcome.error;
        await markFailed(message.id, text, false, message.attempts, MAX_ATTEMPTS, message.claimToken);
      }
      // The PDF is the only confirmation. If it isn't just being retried, the guest still hears that they are booked.
      if (message.kind === "booking_confirmed" && message.bookingId && action?.kind !== "retry" && !("unknownOutcome" in outcome && outcome.unknownOutcome)) {
        await sendBookedText(send, message.bookingId, message.toPhone).catch((err) => logger.warn({ err, bookingId: message.bookingId }, "Booked message after a failed PDF did not go"));
      }
      result.failed += 1;
    }
  }

  return result;
}

/** The text "booked" message, once per booking, for when the confirmation PDF cannot be sent. */
async function sendBookedText(send: typeof sendTemplate, bookingId: string, to: string): Promise<void> {
  if (await confirmationAlreadySent(bookingId, to, v2TemplateName("rk_booking_received"))) return;
  const { rows } = await pool.query<{ guest_name: string | null; check_in: string; check_out: string; reference: string | null }>(
    "SELECT guest_name, check_in::text, check_out::text, reference FROM bookings WHERE id = $1",
    [bookingId],
  );
  const row = rows[0];
  if (!row) return;
  const spec = buildTemplate("booking_received", { guestName: row.guest_name, checkIn: row.check_in, checkOut: row.check_out, reference: row.reference } as Booking);
  const sent = await send({ to, templateName: spec.name, languageCode: "en", params: spec.params });
  logger.info({ bookingId, ok: sent.ok }, "Booked message sent because the confirmation PDF failed");
}

/**
 * The check-in welcome: no poster (a PDF stays in the chat for good) but a
 * "Stay details" button to the booking's deposit page, which shows the Wi-Fi and contacts only while the
 * guest is staying with the deposit paid, and stops at the 11 am check-out (owner's step 8).
 */
async function sendStayDetails(send: typeof sendTemplate, to: string, bookingId: string | null, params: string[]): Promise<SendResult> {
  const deposit = bookingId ? await depositTokenFor(bookingId) : null;
  if (!deposit) return { ok: false, error: "Not sent: the booking has no deposit page for the Stay details button.", retryable: false };
  return send({ to, templateName: STAY_DETAILS_TEMPLATE, languageCode: "en", params: stayDetailsParams(params), urlButtonParam: deposit.token });
}

async function balanceBookingOf(bookingId: string): Promise<{ source: string; status: string; grossPaise: number | null; receivedPaise: number | null } | null> {
  const { rows } = await pool.query<{ source: string; status: string; gross_paise: string | null; received_paise: string | null }>(
    "SELECT source::text, status::text, gross_paise::text, received_paise::text FROM bookings WHERE id = $1",
    [bookingId],
  );
  const row = rows[0];
  if (!row) return null;
  return { source: row.source, status: row.status, grossPaise: row.gross_paise === null ? null : (await withoutCharges({ id: bookingId, grossPaise: Number(row.gross_paise) })).grossPaise, receivedPaise: row.received_paise === null ? null : Number(row.received_paise) };
}

let inFlight: Promise<DrainResult> | null = null;
let again = false;

/**
 * Unsent rows keep the words they were queued with; show today's. Template name and link are chosen at send
 * time, so only the stored text changes: nothing is re-timed, re-queued or sent.
 */
export async function refreshQueuedPreviews(): Promise<{ checked: number; refreshed: number }> {
  const { rows } = await pool.query<{ id: string; kind: string; template_name: string; template_params: string[]; preview: string }>(
    "SELECT id, kind, template_name, template_params, preview FROM whatsapp_messages WHERE status IN ('pending', 'draft')",
  );
  let refreshed = 0;
  for (const row of rows) {
    const words = row.kind === "checkin_welcome"
      ? v2Preview(STAY_DETAILS_TEMPLATE, stayDetailsParams(row.template_params))
      : v2Preview(v2TemplateName(row.template_name), row.template_params);
    if (!words) continue;
    const next = words + (row.preview.match(/\n\[Attachment: [^\]]*\]$/)?.[0] ?? "");
    if (next === row.preview) continue;
    const done = await pool.query("UPDATE whatsapp_messages SET preview = $2 WHERE id = $1 AND status IN ('pending', 'draft')", [row.id, next]);
    refreshed += done.rowCount ?? 0;
  }
  logger.info({ checked: rows.length, refreshed }, "Unsent WhatsApp previews brought up to date");
  return { checked: rows.length, refreshed };
}

/**
 * One run at a time: the cron, an Approve tap and an ID verification can all
 * ask at once, and two overlapping drains would send a message twice. A
 * request made during a run gets one more run straight after.
 * shortcut: in-process lock, fine for one Railway replica; use a DB lock if it ever scales out.
 */
export function runNotifications(): Promise<DrainResult> {
  if (inFlight) {
    again = true;
    return inFlight;
  }
  inFlight = (async () => {
    try {
      let result: DrainResult;
      do {
        again = false;
        result = await runOnce();
      } while (again);
      return result;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

async function runOnce(): Promise<DrainResult> {
  // The outbox table and any message kinds added since it was created.
  await ensureReviewTables();
  await scheduleUpcoming();
  await promoteDrafts();
  await expireArrivalMessages();
  await retryFixedFailures();
  return drainOutbox();
}

/** A PDF refused for a missing detail (the total, the guest's name) goes again once that detail is filled in. */
async function retryFixedFailures(): Promise<void> {
  const failed = await failedForMissingDetail().catch((error) => {
    logger.warn({ err: error }, "Could not look for failed messages to retry");
    return [];
  });
  for (const m of failed) {
    const problem = confirmationProblem({
      id: "", reference: null, guestPhone: null, checkIn: "", checkOut: "", guests: null, pets: null, receivedPaise: null,
      status: m.status, source: m.source, guestName: m.guestName, grossPaise: m.grossPaise,
    });
    if (!retryWhenFixed(m.error, problem)) continue;
    if (await retryMessage(m.id)) logger.info({ messageId: m.id }, "Failed message queued again: its missing detail was filled in");
  }
}

const SEND_DEDUPE_WINDOW_MS = 5 * 60_000;

/** Releases a draft or scheduled message so it sends now; the console's Send and the connector's both come here. */
export async function approveMessage(id: string) {
  const no = (status: number, error: string, code?: string) => ({ ok: false as const, status, error, code });
  const gone = no(404, "That message no longer exists.");
  const existing = await getMessageById(id);
  if (!existing) return gone;
  // Meta took it but could not deliver it: resending cannot duplicate anything, so no wait.
  const undelivered = existing.deliveryStatus === "failed";
  if (!undelivered && existing.sentAt && Date.now() - existing.sentAt.getTime() < SEND_DEDUPE_WINDOW_MS) {
    return no(409, "This message was just sent. Wait a few minutes before sending again.");
  }
  // In "manual" mode the owner sends from their own phone.
  if (whatsappMode() === "manual") {
    return no(409, "WhatsApp is in manual mode. Send this message from your own WhatsApp using the provided link, then mark it sent.", "WHATSAPP_MANUAL_MODE");
  }
  const updated = undelivered ? await retryMessage(id) : await setMessageStatus(id, "pending", true);
  if (!updated) return gone;
  // Send now rather than at the next 2-minute run, and wait so the caller sees the new status.
  if (isWhatsappConfigured()) await runNotifications().catch(() => undefined);
  return { ok: true as const, message: (await getMessageById(id)) ?? updated };
}
