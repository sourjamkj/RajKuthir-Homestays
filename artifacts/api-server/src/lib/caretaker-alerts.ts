import { gte } from "drizzle-orm";
import { bookings, db, pool } from "@workspace/db";

import { logger } from "./logger";
import { isWhatsappConfigured, sendTemplate } from "./whatsapp-client";
import { caretakerWhatsappNumber } from "./owner-settings-state";
import { logStaffSend } from "./staff-wa";
import { withoutTestStays } from "./test-stay-filter";
import {
  bookingCaretakerCards,
  caretakerTemplateParams,
  dueAlerts,
  istDate,
  toE164,
  type AlertBooking,
  type AlertKind,
  type BookingCaretakerCard,
  type CaretakerMessageState,
} from "./caretaker-rules";

/**
 * Caretaker alerts. Two ways out:
 *
 *  - MANUAL (until switched on): caretakerQueue() lists what is due in the
 *    console with a one-tap WhatsApp button; see the bottom of this file.
 *  - AUTOMATIC: sent from the business number through the WhatsApp Cloud API
 *    as the approved template named by WHATSAPP_CARETAKER_TEMPLATE
 *    (rk_caretaker_alert). The rules are in caretaker-rules.ts.
 *
 * Environment:
 *   WHATSAPP_CARETAKER_TEMPLATE  set once Meta approves it; without it, manual
 *   CARETAKER_WHATSAPP           Settings first; default +91 78726 85558 (the number on the site)
 *   Owner notifications           delivered through the owner-only Telegram bot and owner app
 *
 * Delivery is recorded per (booking, kind, recipient) in caretaker_alerts, a
 * table this file creates itself (additive, IF NOT EXISTS), so a message is
 * never sent twice and a failed one is retried a few times, then dropped.
 */

const MAX_ATTEMPTS = 5;
const INTERVAL_MS = 5 * 60 * 1000;

const MIGRATION = `
CREATE TABLE IF NOT EXISTS caretaker_alerts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id  uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  recipient   text NOT NULL,
  status      text NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  last_error  text,
  sent_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS caretaker_alert_uniq ON caretaker_alerts (booking_id, kind, recipient);
`;

let migrated = false;

export async function ensureAlertsTable(): Promise<void> {
  if (migrated) return;
  await pool.query(MIGRATION);
  migrated = true;
}

export function caretakerRecipients(): string[] {
  const caretaker = toE164(caretakerWhatsappNumber());
  return caretaker ? [caretaker] : [];
}

function caretakerTemplate(): string | null {
  return process.env["WHATSAPP_CARETAKER_TEMPLATE"]?.trim() || null;
}

export function caretakerAlertsEnabled(): boolean {
  return Boolean(caretakerTemplate()) && isWhatsappConfigured();
}

/** One caretaker alert as the approved template. Resolves to an error string or null. */
async function sendCaretakerTemplate(to: string, alert: { kind: AlertKind; bookingId: string }, b: AlertBooking): Promise<string | null> {
  const params = caretakerTemplateParams(alert.kind, b);
  const sent = await sendTemplate({
    to: to.replace(/^\+/, ""),
    templateName: caretakerTemplate()!,
    params,
  }).catch((error) => ({ ok: false as const, error: String(error), retryable: true }));
  if (sent.ok) await logStaffSend({ to, providerMessageId: sent.providerMessageId, templateName: caretakerTemplate()!, params, bookingId: alert.bookingId });
  return sent.ok ? null : sent.error.slice(0, 200);
}

type AlertRow = { booking_id: string; kind: string; recipient: string; status: string; attempts: number };

let running = false;

export async function runCaretakerAlerts(now = new Date()): Promise<{ sent: number; failed: number }> {
  if (!caretakerAlertsEnabled() || running) return { sent: 0, failed: 0 };
  running = true;
  let sent = 0;
  let failed = 0;

  try {
    await ensureAlertsTable();
    const recipients = caretakerRecipients();
    if (recipients.length === 0) return { sent, failed };

    const yesterday = istDate(new Date(now.getTime() - 86_400_000));
    const rows = (await db
      .select({
        id: bookings.id,
        source: bookings.source,
        status: bookings.status,
        guestName: bookings.guestName,
        guestPhone: bookings.guestPhone,
        checkIn: bookings.checkIn,
        checkOut: bookings.checkOut,
        guests: bookings.guests,
        pets: bookings.pets,
        grossPaise: bookings.grossPaise,
        receivedPaise: bookings.receivedPaise,
        commissionPaise: bookings.commissionPaise,
        createdAt: bookings.createdAt,
      })
      .from(bookings)
      .where(gte(bookings.checkOut, yesterday))
      .then(withoutTestStays)) as AlertBooking[];

    const records = (await pool.query<AlertRow>(
      "select booking_id, kind, recipient, status, attempts from caretaker_alerts",
    )).rows;
    const byKey = new Map(records.map((r) => [`${r.booking_id}:${r.kind}:${r.recipient}`, r]));
    // "Done" for the rules = every recipient has it sent or has given up.
    const done = new Set<string>();
    for (const b of rows) {
      for (const kind of ["new_booking", "checkin_eve", "checkout_eve", "checkout_day", "cancelled"]) {
        const finished = recipients.every((to) => {
          const r = byKey.get(`${b.id}:${kind}:${to}`);
          return r && (r.status === "sent" || r.attempts >= MAX_ATTEMPTS);
        });
        if (finished) done.add(`${b.id}:${kind}`);
      }
    }

    for (const alert of dueAlerts(rows, done, now, { checkoutDay: true })) {
      for (const to of recipients) {
        const record = byKey.get(`${alert.bookingId}:${alert.kind}:${to}`);
        if (record && (record.status === "sent" || record.attempts >= MAX_ATTEMPTS)) continue;

        const error = await sendCaretakerTemplate(to, alert, rows.find((r) => r.id === alert.bookingId)!);
        await pool.query(
          `insert into caretaker_alerts (booking_id, kind, recipient, status, attempts, last_error, sent_at)
           values ($1, $2, $3, $4, 1, $5, $6)
           on conflict (booking_id, kind, recipient) do update
             set status = excluded.status,
                 attempts = caretaker_alerts.attempts + 1,
                 last_error = excluded.last_error,
                 sent_at = excluded.sent_at`,
          [alert.bookingId, alert.kind, to, error ? "failed" : "sent", error, error ? null : now],
        );
        if (error) {
          failed += 1;
          logger.warn({ bookingId: alert.bookingId, kind: alert.kind, error }, "Caretaker alert failed");
        } else {
          sent += 1;
        }
      }
    }

    if (sent || failed) logger.info({ sent, failed }, "Caretaker alerts run");
    return { sent, failed };
  } catch (error) {
    logger.error({ err: error }, "Caretaker alerts run failed");
    return { sent, failed };
  } finally {
    running = false;
  }
}

let started = false;

export function startCaretakerAlerts(): void {
  if (started) return;
  started = true;
  if (!caretakerAlertsEnabled()) {
    logger.info("Caretaker alerts are in manual mode (console queue); set WHATSAPP_CARETAKER_TEMPLATE once Meta approves it.");
    return;
  }
  const interval = setInterval(() => void runCaretakerAlerts(), INTERVAL_MS);
  interval.unref?.();
  setTimeout(() => void runCaretakerAlerts(), 90_000).unref?.();
  logger.info({ intervalMs: INTERVAL_MS, recipients: caretakerRecipients().length }, "Caretaker WhatsApp alerts scheduled");
}

/* ------------------------------------------------------------------ *
 * Manual mode — the default while there is no paid WhatsApp sender.
 *
 * The same rules produce a queue in the console. The owner taps "Send on
 * WhatsApp", which opens WhatsApp with the message ready for the caretaker,
 * and the item is marked sent (or skipped). Recorded under the recipient
 * "manual", so the automatic sender above, if it is ever switched on,
 * keeps its own record and the two never confuse each other.
 * ------------------------------------------------------------------ */

const MANUAL = "manual";
export type ManualKind = "new_booking" | "checkin_eve" | "checkout_eve" | "cancelled";
const KINDS: ManualKind[] = ["new_booking", "checkin_eve", "checkout_eve", "cancelled"];

export type CaretakerQueueItem = {
  bookingId: string;
  kind: ManualKind;
  guestName: string | null;
  checkIn: string;
  checkOut: string;
  text: string;
  whatsappUrl: string | null;
};

export async function caretakerQueue(now = new Date()): Promise<CaretakerQueueItem[]> {
  // Sent automatically: nothing for the owner to tap (no double sends).
  if (caretakerAlertsEnabled()) return [];
  await ensureAlertsTable();
  const yesterday = istDate(new Date(now.getTime() - 86_400_000));
  const rows = (await db
    .select({
      id: bookings.id,
      source: bookings.source,
      status: bookings.status,
      guestName: bookings.guestName,
      guestPhone: bookings.guestPhone,
      checkIn: bookings.checkIn,
      checkOut: bookings.checkOut,
      guests: bookings.guests,
      pets: bookings.pets,
      grossPaise: bookings.grossPaise,
      receivedPaise: bookings.receivedPaise,
      commissionPaise: bookings.commissionPaise,
      createdAt: bookings.createdAt,
    })
    .from(bookings)
    .where(gte(bookings.checkOut, yesterday))
    .then(withoutTestStays)) as AlertBooking[];

  const done = new Set(
    (await pool.query<{ booking_id: string; kind: string }>(
      "select booking_id, kind from caretaker_alerts where recipient = $1",
      [MANUAL],
    )).rows.map((r) => `${r.booking_id}:${r.kind}`),
  );

  const caretaker = caretakerRecipients()[0] ?? null;
  const byId = new Map(rows.map((b) => [b.id, b]));

  return dueAlerts(rows, done, now, { manual: true }).map((alert) => {
    const b = byId.get(alert.bookingId)!;
    return {
      bookingId: alert.bookingId,
      kind: alert.kind as ManualKind, // checkout_day comes only from the automatic sender
      guestName: b.guestName,
      checkIn: b.checkIn,
      checkOut: b.checkOut,
      text: alert.text,
      whatsappUrl: caretaker
        ? `https://wa.me/${caretaker.replace(/\D/g, "")}?text=${encodeURIComponent(alert.text)}`
        : null,
    };
  });
}

/** The booking columns the caretaker rules read. */
const ALERT_COLUMNS = {
  id: bookings.id,
  source: bookings.source,
  status: bookings.status,
  guestName: bookings.guestName,
  guestPhone: bookings.guestPhone,
  checkIn: bookings.checkIn,
  checkOut: bookings.checkOut,
  guests: bookings.guests,
  pets: bookings.pets,
  grossPaise: bookings.grossPaise,
  receivedPaise: bookings.receivedPaise,
  commissionPaise: bookings.commissionPaise,
  createdAt: bookings.createdAt,
};

export type CaretakerBookingCard = BookingCaretakerCard & {
  messages: Array<BookingCaretakerCard["messages"][number] & { whatsappUrl: string | null }>;
};

/**
 * Every booking that has not ended, each with the messages the owner can send
 * the caretaker about it and whether each was already sent (by the owner from
 * the console or app, or automatically). For "Inform the caretaker" on any
 * booking, whenever the owner chooses; nothing is sent from here.
 */
export async function caretakerBookings(now = new Date()): Promise<{ caretaker: string | null; cards: CaretakerBookingCard[] }> {
  await ensureAlertsTable();
  const today = istDate(now);
  const rows = (await db.select(ALERT_COLUMNS).from(bookings).where(gte(bookings.checkOut, today)).then(withoutTestStays)) as AlertBooking[];

  const caretaker = toE164(caretakerWhatsappNumber());
  const records = (
    await pool.query<{ booking_id: string; kind: string; recipient: string; status: string; sent_at: Date | null }>(
      `select booking_id, kind, recipient, status, sent_at from caretaker_alerts
        where booking_id = any($1::uuid[]) and status in ('sent', 'skipped')`,
      [rows.map((r) => r.id)],
    )
  ).rows;

  // The owner's own record wins; an automatic send to the caretaker counts as told.
  const done = new Map<string, CaretakerMessageState>();
  for (const r of records) {
    const key = `${r.booking_id}:${r.kind}`;
    if (r.recipient === MANUAL) done.set(key, { status: r.status as "sent" | "skipped", at: r.sent_at, how: "manual" });
    else if (r.recipient === caretaker && r.status === "sent" && !done.has(key)) done.set(key, { status: "sent", at: r.sent_at, how: "automatic" });
  }

  const link = (text: string) => (caretaker ? `https://wa.me/${caretaker.replace(/\D/g, "")}?text=${encodeURIComponent(text)}` : null);
  const cards = bookingCaretakerCards(rows, done, now).slice(0, 40).map((card) => ({
    ...card,
    messages: card.messages.map((m) => ({ ...m, whatsappUrl: link(m.text) })),
  }));
  return { caretaker, cards };
}

/** Marks a queue item done: sent by the owner, or skipped on purpose. */
export async function markCaretakerItem(
  bookingId: string,
  kind: string,
  outcome: "sent" | "skipped",
  now = new Date(),
): Promise<boolean> {
  if (!(KINDS as string[]).includes(kind)) return false;
  await ensureAlertsTable();
  const result = await pool.query(
    `insert into caretaker_alerts (booking_id, kind, recipient, status, attempts, sent_at)
     values ($1, $2, $3, $4, 1, $5)
     on conflict (booking_id, kind, recipient) do update set status = excluded.status, sent_at = excluded.sent_at`,
    [bookingId, kind, MANUAL, outcome, now],
  );
  return (result.rowCount ?? 0) > 0;
}
