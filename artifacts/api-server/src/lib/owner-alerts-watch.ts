import { pool } from "@workspace/db";

import { listActivity } from "./activity-repo";
import { logger } from "./logger";
import { failedMessageAlert, KIND_LABELS, outboxButtons } from "./outbox-rules";
import { TAKEOVER_HELD_SQL } from "./notifications-repo";
import { waTakeoverHoldOn } from "./owner-settings-state";
import { HOLD_HOURS, heldButtons, heldCard, lastOwnerMessageSql } from "./wa-takeover-rules";
import { flushPendingOwnerTelegramAlerts, notifyOwner } from "./owner-alerts";
import { jobFailed, jobOk, jobStarted } from "./ops-watch";
import { checkinTomorrowAlert, eventForActivity, isEveningRun, istTomorrow, phoneNeededAlert, phoneNeededSlot } from "./owner-alert-rules";

/**
 * Alerts for things that are not one request's doing: OTA bookings and
 * cancellations arriving by mail or calendar sync, enquiries, ID uploads,
 * WhatsApp messages waiting or failed, and the evening "check-in tomorrow".
 *
 * Every two minutes. Keeps its own cursor in app_settings, so pushing never
 * marks the console's bell as read. The first run only sets the cursor: a new
 * install is not flooded with a month of history.
 */
const CURSOR_KEY = "owner.alerts.cursor";
const EVERY_MS = 2 * 60_000;

async function readCursor(): Promise<Date | null> {
  const { rows } = await pool.query<{ value: string | null }>(`SELECT value FROM app_settings WHERE key = $1`, [CURSOR_KEY]);
  const value = rows[0]?.value;
  return value ? new Date(value) : null;
}

async function writeCursor(at: Date): Promise<void> {
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [CURSOR_KEY, at.toISOString()],
  );
}

type FailedRow = { id: string; kind: string; to_phone: string; error: string | null; attempts: number; guest_name: string | null; reference: string | null };

export async function runOwnerAlertWatch(now = new Date()): Promise<void> {
  // Owner Telegram is an outbox too: retry failed sends without blocking the
  // activity cursor or losing alerts while Telegram/Railway is unavailable.
  const telegram = await flushPendingOwnerTelegramAlerts(20);
  if (telegram.sent) logger.info(telegram, "Owner Telegram alerts delivered");

  const cursor = await readCursor();
  if (!cursor) {
    await writeCursor(now);
    return;
  }

  // 1. Activity since the cursor.
  const { items } = await listActivity(now, cursor);
  for (const item of items) {
    const event = eventForActivity(item);
    if (!event) continue;
    await notifyOwner({ event, title: item.title, body: item.detail, href: item.href, dedupeKey: `activity:${item.id}` }, now);
  }

  // 2. WhatsApp messages that failed since the cursor.
  const failed = await pool
    .query<FailedRow>(
      `SELECT m.id, m.kind::text, m.to_phone, m.error, m.attempts, b.guest_name, b.reference
         FROM whatsapp_messages m LEFT JOIN bookings b ON b.id = m.booking_id
        WHERE m.status = 'failed' AND m.updated_at > $1 ORDER BY m.updated_at LIMIT 20`,
      [cursor],
    )
    .catch(() => ({ rows: [] as FailedRow[] }));
  for (const m of failed.rows) {
    // Who and why in plain words (Sourja, 21 Dec 2026: "booking confirmed to +91…" was easy to miss).
    const { title, body } = failedMessageAlert({
      label: KIND_LABELS[m.kind] ?? "WhatsApp message",
      phone: m.to_phone,
      guestName: m.guest_name,
      reference: m.reference,
      error: m.error,
    });
    await notifyOwner(
      {
        event: "message_failed",
        title,
        body,
        href: m.error?.startsWith("Not sent: Add ") ? "/admin/guests" : "/admin/whatsapp",
        // Per attempt: a retry that fails again alerts again.
        dedupeKey: `failed:${m.id}:${m.attempts}`,
        buttons: outboxButtons(m.id, false),
      },
      now,
    );
  }

  // Meta accepted these but could not deliver them; the 'sent' status alone would hide that.
  // 'pending' too: an ID reminder is queued for its next repeat as soon as it goes, before Meta reports back.
  const undelivered = await pool
    .query<{ id: string; kind: string; to_phone: string; error: string | null }>(
      `SELECT id, kind::text, to_phone, error FROM whatsapp_messages WHERE status IN ('sent', 'pending') AND delivery_status = 'failed' AND updated_at > $1 ORDER BY updated_at LIMIT 20`,
      [cursor],
    )
    .catch(() => ({ rows: [] as Array<{ id: string; kind: string; to_phone: string; error: string | null }> }));
  for (const m of undelivered.rows) {
    await notifyOwner(
      {
        event: "message_failed",
        title: "🔴 WhatsApp message not delivered",
        body: `${m.kind.replace(/_/g, " ")} to +${m.to_phone} was accepted by Meta but not delivered${m.error ? `: ${m.error.slice(0, 120)}` : ""}`,
        href: "/admin/whatsapp",
        dedupeKey: `undelivered:${m.id}`,
        buttons: outboxButtons(m.id, true),
      },
      now,
    );
  }

  // 2b. Switch waTakeoverHold: a due message held because the owner is in that chat gets one card.
  if (waTakeoverHoldOn()) {
    const held = await pool
      .query<{ id: string; kind: string; to_phone: string; release_at: Date }>(
        `SELECT m.id, m.kind::text AS kind, m.to_phone,
                ${lastOwnerMessageSql("m.to_phone")} + interval '${HOLD_HOURS} hours' AS release_at
           FROM whatsapp_messages m
          WHERE m.status = 'pending' AND m.send_after <= now() AND m.paused_at IS NULL AND ${TAKEOVER_HELD_SQL}
          ORDER BY m.send_after LIMIT 20`,
      )
      .catch(() => ({ rows: [] as Array<{ id: string; kind: string; to_phone: string; release_at: Date }> }));
    for (const m of held.rows) {
      await notifyOwner(
        { event: "message_draft", ...heldCard({ kind: m.kind, phone: m.to_phone, releaseAt: new Date(m.release_at) }), href: "/admin/whatsapp", dedupeKey: `held:${m.id}`, buttons: heldButtons(m.id) },
        now,
      );
    }
  }

  // 3. Messages waiting for the owner: once a day, while there are any.
  const waiting = await pool
    .query<{ n: string }>(`SELECT count(*)::text AS n FROM whatsapp_messages WHERE status = 'draft'`)
    .catch(() => ({ rows: [{ n: "0" }] }));
  const count = Number(waiting.rows[0]?.n ?? 0);
  if (count > 0) {
    const day = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
    await notifyOwner(
      {
        event: "message_draft",
        title: `${count} WhatsApp message${count === 1 ? "" : "s"} to send`,
        body: "Guest messages are waiting for you to approve, or to send from your own WhatsApp.",
        href: "/admin/guests#messages",
        dedupeKey: `drafts:${day}`,
      },
      now,
    );
  }

  // 4. From 6 pm: who arrives tomorrow.
  if (isEveningRun(now)) {
    const tomorrow = istTomorrow(now);
    const arrivals = await pool.query<{ id: string; guest_name: string | null; source: string; check_in: string; check_out: string; guests: number | null }>(
      `SELECT id, guest_name, source::text, check_in::text, check_out::text, guests FROM bookings WHERE status = 'confirmed' AND check_in = $1`,
      [tomorrow],
    );
    for (const b of arrivals.rows) {
      const text = checkinTomorrowAlert({ guestName: b.guest_name, source: b.source, checkIn: b.check_in, checkOut: b.check_out, guests: b.guests });
      await notifyOwner({ event: "checkin_tomorrow", ...text, href: `/admin/guests#stay-${b.id}`, dedupeKey: `checkin:${b.id}:${b.check_in}` }, now);
    }
  }

  // 5. MakeMyTrip shows the guest's number 24 hours before check-in: until it is on the stay, the ID
  // request cannot go out. Urgent, and again every 2 hours (a new dedupe key per slot) until it is.
  const mmt = await pool.query<{ id: string; guest_name: string | null; reference: string | null; external_ref: string | null; check_in: string; check_out: string }>(
    `SELECT b.id, b.guest_name, b.reference, b.external_ref, b.check_in::text, b.check_out::text FROM bookings b
      WHERE b.status = 'confirmed' AND b.source = 'makeMyTrip' AND coalesce(b.guest_phone, '') = ''
        AND b.check_in BETWEEN ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date AND ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date + 1
        AND NOT EXISTS (SELECT 1 FROM guest_onboarding o WHERE o.booking_id = b.id AND o.status = 'verified')`,
    [now],
  );
  for (const b of mmt.rows) {
    const slot = phoneNeededSlot(b.check_in, now);
    if (slot === null) continue;
    const text = phoneNeededAlert({ guestName: b.guest_name, reference: b.reference, externalRef: b.external_ref, checkIn: b.check_in, checkOut: b.check_out, repeat: slot });
    await notifyOwner({ event: "guest_phone_needed", ...text, urgent: true, href: `/admin/guests#stay-${b.id}`, dedupeKey: `phone-needed:${b.id}:${slot}` }, now);
  }

  await writeCursor(now);
}

let started = false;
let running = false;

export function startOwnerAlertWatch(): void {
  if (started) return;
  started = true;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runOwnerAlertWatch();
      jobOk("owner_alerts");
    } catch (error) {
      jobFailed("owner_alerts", error);
      logger.error({ err: error }, "Owner alert watch failed");
    } finally {
      running = false;
    }
  };
  jobStarted("owner_alerts");
  setTimeout(() => void tick(), 45_000).unref?.();
  setInterval(() => void tick(), EVERY_MS).unref?.();
}
