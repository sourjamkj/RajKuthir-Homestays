/**
 * WhatsApp Cloud API webhook: verification, signature check, inbound message
 * storage, status callbacks.
 *
 * This file receives the raw POST from Meta and does three things:
 *   1. Verifies the X-Hub-Signature-256 HMAC over the raw body.
 *   2. Stores every inbound message with deduplication (wa_id unique).
 *   3. Updates delivery statuses (sent → delivered → read → failed).
 *
 * Nothing here decides what to *reply* — that is wa-bot.ts. This file is
 * the plumbing: accept, validate, store, acknowledge.
 *
 * Environment:
 *   WHATSAPP_VERIFY_TOKEN     a secret string you pick; Meta sends it back
 *                             in the GET verification request
 *   WHATSAPP_APP_SECRET       the App Secret from Meta's App Dashboard,
 *                             used to verify the X-Hub-Signature-256 HMAC
 *   WHATSAPP_AUTOREPLY_ENABLED  "true" to let the bot reply; default false
 *   WHATSAPP_TEST_NUMBERS     comma-separated E.164 numbers (no +) that
 *                             bypass the AUTOREPLY_ENABLED gate, for testing
 */

import { pool } from "@workspace/db";
import { logger } from "./logger";
import { toWhatsappNumber } from "./whatsapp-client";
import { emitWaInboxEvent } from "./wa-events";
import { resendAfterTransientFailure } from "./notifications-repo";
import { autoRetryOn, isTransientDeliveryFailure } from "./outbox-rules";
import { staffRole } from "./staff-wa";
import { HERMES_ERROR_HANDOFF_TEXT } from "./ai-retry-rules";
import { waTakeoverHoldOn } from "./owner-settings-state";
import { RETURN_HOURS, lastOwnerMessageSql } from "./wa-takeover-rules";
import { logStatus, logStoredMessage, waLog } from "./wa-log";
import { senderOf, type WaSender } from "./wa-log-rules.ts";
import {
  computeThreadFlags,
  extractWaLocation,
  extractWaMedia,
  normalizeCrmTags,
  phoneKey,
  pickStay,
  type StayCandidate,
  type StayStage,
  type WaLocationInfo,
  type WaMediaInfo,
} from "./wa-crm-rules";
import { istToday } from "./caretaker-messages-rules";
import { verifiedGuestCoverage } from "./guest-id-slots.ts";
import { listGuestQuotes, type GuestQuote } from "./guest-quotes";
import { guestKeyFromPhone } from "./guest-requests-rules.ts";

// Pure functions live in wa-webhook-rules.ts so tests can run without
// @workspace/db. Re-exported here for call-site convenience.
export {
  isAutoReplyEnabled,
  testNumbers,
  shouldAutoReply,
  verifySignature,
  isWithin24h,
  parseWebhookPayload,
  type InboundMessage,
  type ParsedInbound,
} from "./wa-webhook-rules";

import type { InboundMessage as _InboundMessage } from "./wa-webhook-rules";

/* ------------------------------------------------------------------ *
 * Database: wa_inbound_messages + wa_conversations
 * ------------------------------------------------------------------ */

const MIGRATION = `
CREATE TABLE IF NOT EXISTS wa_inbound_messages (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wa_id         text UNIQUE NOT NULL,
  phone         text NOT NULL,
  direction     text NOT NULL DEFAULT 'inbound',
  msg_type      text NOT NULL DEFAULT 'text',
  body_text     text,
  payload       jsonb,
  status        text,
  status_at     timestamptz,
  error_code    text,
  error_title   text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wa_inbound_phone_idx ON wa_inbound_messages (phone, created_at DESC);

-- Keep the newest provider status even when Meta's status webhook arrives
-- before the corresponding outbound message has been mirrored from Hermes.
CREATE TABLE IF NOT EXISTS wa_message_status_events (
  wa_id         text PRIMARY KEY,
  status        text NOT NULL,
  status_at     timestamptz NOT NULL,
  error_code    text,
  error_title   text
);

-- First time each status (sent/delivered/read/failed) was reported, so the inbox can show seen times.
CREATE TABLE IF NOT EXISTS wa_status_log (
  wa_id         text NOT NULL,
  status        text NOT NULL,
  at            timestamptz NOT NULL,
  PRIMARY KEY (wa_id, status)
);

CREATE TABLE IF NOT EXISTS wa_conversations (
  phone         text PRIMARY KEY,
  state         text NOT NULL DEFAULT 'bot',
  last_inbound_at timestamptz,
  assigned_booking_id uuid,
  muted_until   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
-- Guests who wrote before conversations were created with each message (pre-#96) get a row,
-- so the inbox lists them too. Idempotent: existing conversations are left alone.
INSERT INTO wa_conversations (phone, last_inbound_at)
SELECT phone, max(created_at) FROM wa_inbound_messages WHERE direction = 'inbound' GROUP BY phone
ON CONFLICT (phone) DO NOTHING;

ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS category text;
ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS draft_reply text;
ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS categorized_at timestamptz;
ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS contact_name text;
ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS tags jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS host_notes text;
ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS last_read_at timestamptz;
`;

let migrated = false;

export async function ensureWaInboundTables(): Promise<void> {
  if (migrated) return;
  await pool.query(MIGRATION);
  migrated = true;
  // Quotes sent before 14 Dec 2026 never reached the inbox; copy the recent ones in once per boot.
  await pool
    .query(
      `INSERT INTO wa_inbound_messages (wa_id, phone, direction, msg_type, body_text, payload, created_at)
       SELECT m.provider_message_id, m.to_phone, 'outbound', 'template', m.preview,
              jsonb_build_object('source', 'outbox_backfill', 'kind', m.kind), COALESCE(m.sent_at, m.updated_at)
         FROM whatsapp_messages m
        WHERE m.status = 'sent' AND m.provider_message_id IS NOT NULL
          AND m.provider_message_id NOT LIKE 'manual:%'
          AND COALESCE(m.sent_at, m.updated_at) > now() - interval '30 days'
       ON CONFLICT (wa_id) DO NOTHING`,
    )
    .then(() =>
      pool.query(
        `INSERT INTO wa_conversations (phone)
         SELECT DISTINCT phone FROM wa_inbound_messages ON CONFLICT (phone) DO NOTHING`,
      ),
    )
    .catch((error: unknown) => logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Outbox-to-inbox backfill skipped"));
}

/* ------------------------------------------------------------------ *
 * Store inbound messages (with deduplication)
 * ------------------------------------------------------------------ */

/**
 * Stores an inbound message and creates/updates its conversation atomically.
 * Returns false only for a genuine duplicate provider message ID. Database
 * errors deliberately propagate so the webhook can return 5xx and Meta retries.
 */
export async function storeInbound(msg: _InboundMessage): Promise<boolean> {
  await ensureWaInboundTables();
  const payloadObj = msg.payload && typeof msg.payload === "object"
    ? (msg.payload as Record<string, unknown>)
    : null;
  const profileNameRaw = msg.profileName ?? (typeof payloadObj?.["profile_name"] === "string" ? payloadObj["profile_name"] : null);
  const profileName = typeof profileNameRaw === "string" && profileNameRaw.trim()
    ? profileNameRaw.trim().slice(0, 120)
    : null;
  const result = await pool.query(
    `WITH inserted AS (
       INSERT INTO wa_inbound_messages (wa_id, phone, direction, msg_type, body_text, payload, created_at)
       VALUES ($1, $2, 'inbound', $3, $4, $5, to_timestamp($6))
       ON CONFLICT (wa_id) DO NOTHING
       RETURNING phone, created_at
     ),
     conversation AS (
       INSERT INTO wa_conversations (phone, last_inbound_at, contact_name)
       SELECT phone, created_at, $7 FROM inserted
       ON CONFLICT (phone) DO UPDATE
         SET last_inbound_at = GREATEST(
           COALESCE(wa_conversations.last_inbound_at, EXCLUDED.last_inbound_at),
           EXCLUDED.last_inbound_at
         ),
         contact_name = COALESCE(NULLIF(wa_conversations.contact_name, ''), EXCLUDED.contact_name),
         -- The guest's next message after the owner replied goes to Hermes at once (Sourja, 21 Dec 2026: "ai should
         -- resume from the next message"); a chat he took over without replying yet stays his.
         -- switch waTakeoverHold: it also goes back when the guest writes RETURN_HOURS after his last message.
         state = CASE WHEN wa_conversations.state = 'human'
                           AND ${lastOwnerMessageSql("wa_conversations.phone")} > COALESCE(wa_conversations.last_inbound_at, '-infinity')
                      THEN 'bot'
                      WHEN $8::boolean AND wa_conversations.state = 'human'
                           AND ${lastOwnerMessageSql("wa_conversations.phone")} < now() - interval '${RETURN_HOURS} hours'
                      THEN 'bot' ELSE wa_conversations.state END,
         updated_at = now()
       RETURNING phone
     )
     SELECT inserted.phone FROM inserted JOIN conversation USING (phone)`,
    [msg.waId, msg.phone, msg.type, msg.text, JSON.stringify(msg.payload), msg.timestamp, profileName, waTakeoverHoldOn()],
  );
  const inserted = (result.rowCount ?? 0) > 0;
  if (inserted) {
    emitWaInboxEvent("message", msg.phone);
    logStoredMessage({ direction: "inbound", waId: msg.waId, phone: msg.phone, type: msg.type });
  }
  return inserted;
}

/**
 * Stores an outbound message we sent, so the conversation view has both sides.
 */
export async function storeOutbound(input: {
  waId: string;
  phone: string;
  type: string;
  text: string | null;
  payload?: unknown;
}): Promise<void> {
  await ensureWaInboundTables();
  await pool.query(
    `INSERT INTO wa_inbound_messages (
       wa_id, phone, direction, msg_type, body_text, payload,
       status, status_at, error_code, error_title
     )
     SELECT $1, $2, 'outbound', $3, $4, $5,
            event.status, event.status_at, event.error_code, event.error_title
     FROM (SELECT 1) AS seed
     LEFT JOIN wa_message_status_events AS event ON event.wa_id = $1
     ON CONFLICT (wa_id) DO UPDATE
       -- sendTemplate/sendText store a plain copy first; the caller's own copy replaces it.
       SET msg_type = EXCLUDED.msg_type,
           body_text = COALESCE(EXCLUDED.body_text, wa_inbound_messages.body_text),
           payload = EXCLUDED.payload
       WHERE wa_inbound_messages.direction = 'outbound'`,
    [input.waId, input.phone, input.type, input.text, JSON.stringify(input.payload ?? null)],
  );
  emitWaInboxEvent("message", input.phone);
  logStoredMessage({ direction: "outbound", waId: input.waId, phone: input.phone, type: input.type, payload: input.payload });
}

/* ------------------------------------------------------------------ *
 * Status callbacks (sent → delivered → read → failed)
 * ------------------------------------------------------------------ */

export async function updateMessageStatus(
  waId: string,
  status: string,
  timestamp: number,
  errorCode?: string,
  errorTitle?: string,
): Promise<void> {
  await ensureWaInboundTables();
  await pool.query(
    `INSERT INTO wa_status_log (wa_id, status, at) VALUES ($1, $2, to_timestamp($3))
     ON CONFLICT (wa_id, status) DO UPDATE SET at = LEAST(wa_status_log.at, EXCLUDED.at)`,
    [waId, status, timestamp],
  );
  await pool.query(
    `WITH latest AS (
       INSERT INTO wa_message_status_events (wa_id, status, status_at, error_code, error_title)
       VALUES ($1, $2, to_timestamp($3), $4, $5)
       ON CONFLICT (wa_id) DO UPDATE
         SET status = EXCLUDED.status,
             status_at = GREATEST(EXCLUDED.status_at, wa_message_status_events.status_at),
             error_code = EXCLUDED.error_code,
             error_title = EXCLUDED.error_title
       WHERE CASE EXCLUDED.status
               WHEN 'sent' THEN 1
               WHEN 'failed' THEN 2
               WHEN 'delivered' THEN 3
               WHEN 'read' THEN 4
               ELSE 0
             END > CASE wa_message_status_events.status
               WHEN 'sent' THEN 1
               WHEN 'failed' THEN 2
               WHEN 'delivered' THEN 3
               WHEN 'read' THEN 4
               ELSE 0
             END
          OR (
            CASE EXCLUDED.status
              WHEN 'sent' THEN 1
              WHEN 'failed' THEN 2
              WHEN 'delivered' THEN 3
              WHEN 'read' THEN 4
              ELSE 0
            END = CASE wa_message_status_events.status
              WHEN 'sent' THEN 1
              WHEN 'failed' THEN 2
              WHEN 'delivered' THEN 3
              WHEN 'read' THEN 4
              ELSE 0
            END
            AND EXCLUDED.status_at > wa_message_status_events.status_at
          )
       RETURNING wa_id, status, status_at, error_code, error_title
     )
     UPDATE wa_inbound_messages AS message
     SET status = latest.status,
         status_at = latest.status_at,
         error_code = latest.error_code,
         error_title = latest.error_title
     FROM latest
     WHERE message.wa_id = latest.wa_id
       AND (message.status_at IS NULL OR latest.status_at >= message.status_at)`,
    [waId, status, timestamp, errorCode ?? null, errorTitle ?? null],
  );
  if (status === "failed" || waLog.isLevelEnabled("debug")) {
    const found = await pool
      .query<{ phone: string; direction: string; payload: unknown }>(
        "SELECT phone, direction, payload FROM wa_inbound_messages WHERE wa_id = $1",
        [waId],
      )
      .catch(() => ({ rows: [] as { phone: string; direction: string; payload: unknown }[] }));
    const row = found.rows[0];
    logStatus({ waId, status, errorCode, errorTitle, phone: row?.phone, direction: row?.direction, payload: row?.payload });
  }
  // The Outbox keeps provider acceptance separate from delivery. Meta may
  // report callbacks out of order; copy only the monotonic latest event.
  await pool.query(
    `UPDATE whatsapp_messages AS message
     SET delivery_status = event.status,
         error = CASE WHEN event.status = 'failed' THEN COALESCE(event.error_title, event.error_code, message.error) ELSE message.error END,
         updated_at = now()
     FROM wa_message_status_events AS event
     WHERE message.provider_message_id = event.wa_id
       AND event.wa_id = $1`,
    [waId],
  );
  // "Something went wrong" (131000) and the like after Meta took the message: one more try, behind the owner's auto-retry switch.
  if (status === "failed" && autoRetryOn() && isTransientDeliveryFailure(errorCode)) {
    const id = await resendAfterTransientFailure(waId).catch(() => null);
    if (id) logger.info({ messageId: id, errorCode }, "WhatsApp delivery failed at Meta; sending it once more");
  }
  emitWaInboxEvent("status");
}

/* ------------------------------------------------------------------ *
 * Conversation state
 * ------------------------------------------------------------------ */

export type ConversationState = {
  phone: string;
  state: "bot" | "human";
  lastInboundAt: Date | null;
  assignedBookingId: string | null;
  mutedUntil: Date | null;
};

export async function getOrCreateConversation(phone: string): Promise<ConversationState> {
  await ensureWaInboundTables();
  const { rows } = await pool.query<{
    phone: string;
    state: string;
    last_inbound_at: Date | null;
    assigned_booking_id: string | null;
    muted_until: Date | null;
  }>(
    `INSERT INTO wa_conversations (phone, state) VALUES ($1, 'bot')
     ON CONFLICT (phone) DO UPDATE SET updated_at = now()
     RETURNING phone, state, last_inbound_at, assigned_booking_id, muted_until`,
    [phone],
  );
  const row = rows[0]!;
  return {
    phone: row.phone,
    state: row.state as "bot" | "human",
    lastInboundAt: row.last_inbound_at,
    assignedBookingId: row.assigned_booking_id,
    mutedUntil: row.muted_until,
  };
}

export async function touchInbound(phone: string, now = new Date()): Promise<void> {
  await pool.query(
    `UPDATE wa_conversations SET last_inbound_at = $2, updated_at = $2 WHERE phone = $1`,
    [phone, now],
  );
}

export async function setConversationState(
  phone: string,
  state: "bot" | "human",
): Promise<void> {
  await ensureWaInboundTables();
  await pool.query(
    `UPDATE wa_conversations SET state = $2, updated_at = now() WHERE phone = $1`,
    [phone, state],
  );
  emitWaInboxEvent("conversation", phone);
}

export async function setAssignedBooking(
  phone: string,
  bookingId: string | null,
): Promise<void> {
  await pool.query(
    `UPDATE wa_conversations SET assigned_booking_id = $2, updated_at = now() WHERE phone = $1`,
    [phone, bookingId],
  );
  emitWaInboxEvent("conversation", phone);
}

export async function updateWaCrmMetadata(
  phone: string,
  patch: {
    contactName?: string | null;
    tags?: string[];
    hostNotes?: string | null;
    assignedBookingId?: string | null;
  },
): Promise<void> {
  await ensureWaInboundTables();
  await getOrCreateConversation(phone);
  const sets: string[] = ["updated_at = now()"];
  const params: unknown[] = [phone];
  if (patch.contactName !== undefined) {
    params.push(patch.contactName?.trim().slice(0, 120) || null);
    sets.push(`contact_name = $${params.length}`);
  }
  if (patch.tags !== undefined) {
    params.push(JSON.stringify(normalizeCrmTags(patch.tags)));
    sets.push(`tags = $${params.length}::jsonb`);
  }
  if (patch.hostNotes !== undefined) {
    params.push(patch.hostNotes?.trim().slice(0, 4000) || null);
    sets.push(`host_notes = $${params.length}`);
  }
  if (patch.assignedBookingId !== undefined) {
    params.push(patch.assignedBookingId || null);
    sets.push(`assigned_booking_id = $${params.length}`);
  }
  await pool.query(`UPDATE wa_conversations SET ${sets.join(", ")} WHERE phone = $1`, params);
  emitWaInboxEvent("conversation", phone);
}

export async function markWaConversationRead(phone: string): Promise<string | null> {
  await ensureWaInboundTables();
  await getOrCreateConversation(phone);
  await pool.query(`UPDATE wa_conversations SET last_read_at = now() WHERE phone = $1`, [phone]);
  const { rows } = await pool.query<{ wa_id: string }>(
    `SELECT wa_id FROM wa_inbound_messages
      WHERE phone = $1 AND direction = 'inbound'
      ORDER BY created_at DESC LIMIT 1`,
    [phone],
  );
  emitWaInboxEvent("conversation", phone);
  return rows[0]?.wa_id ?? null;
}

export async function setWaConversationCategory(
  phone: string,
  category: string,
  draftReply: string | null,
): Promise<void> {
  await ensureWaInboundTables();
  await pool.query(
    `UPDATE wa_conversations
       SET category = $2,
           draft_reply = $3,
           categorized_at = now()
     WHERE phone = $1`,
    [phone, category, draftReply],
  );
}

/**
 * Owner inbox projection. Raw webhook payloads are intentionally not exposed.
 */
export type WaInboxConversation = {
  phone: string;
  guestName: string | null;
  contactName: string | null;
  tags: string[];
  hostNotes: string | null;
  lastReadAt: Date | null;
  unread: boolean;
  needsReply: boolean;
  aiQueued: boolean;
  aiQueueError: string | null;
  windowHoursLeft: number;
  state: "bot" | "human";
  lastInboundAt: Date | null;
  lastMessageAt: Date | null;
  lastMessageDirection: string | null;
  lastMessageText: string | null;
  lastMessageType: string | null;
  assignedBookingId: string | null;
  bookingReference: string | null;
  bookingStatus: string | null;
  bookingCheckIn: string | null;
  bookingCheckOut: string | null;
  category: string | null;
  draftReply: string | null;
  /** The guest's stay this chat is about: in house, next arrival, or latest past stay. */
  stayStage: StayStage | null;
  stayReference: string | null;
  stayCheckIn: string | null;
  stayCheckOut: string | null;
  /** True when the guest holds a booking that is not cancelled. */
  hasBooking: boolean;
};

/** Newest chats first; with `phone`, only that one chat (the Front desk opens one guest at a time). */
export async function listWaConversations(limit = 200, phone?: string): Promise<WaInboxConversation[]> {
  await ensureWaInboundTables();
  const safeLimit = Math.max(1, Math.min(300, Math.floor(limit)));
  const { rows } = await pool.query<{
    phone: string;
    state: string;
    last_inbound_at: Date | null;
    last_read_at: Date | null;
    contact_name: string | null;
    tags: unknown;
    host_notes: string | null;
    last_message_at: Date | null;
    last_message_direction: string | null;
    last_message_text: string | null;
    last_message_type: string | null;
    last_sub_outbound_at: Date | null;
    assigned_booking_id: string | null;
    booking_id: string | null;
    booking_guest_name: string | null;
    booking_reference: string | null;
    booking_status: string | null;
    booking_check_in: string | null;
    booking_check_out: string | null;
    category: string | null;
    draft_reply: string | null;
  }>(
    `SELECT c.phone, c.state, c.last_inbound_at, c.last_read_at, c.contact_name, c.tags, c.host_notes,
            c.assigned_booking_id, c.category, c.draft_reply,
            b.id AS booking_id, b.guest_name AS booking_guest_name, b.reference AS booking_reference, b.status AS booking_status,
            b.check_in::text AS booking_check_in, b.check_out::text AS booking_check_out,
            m.created_at AS last_message_at, m.direction AS last_message_direction,
            m.body_text AS last_message_text, m.msg_type AS last_message_type,
            sub.created_at AS last_sub_outbound_at
     FROM wa_conversations c
     LEFT JOIN bookings b ON b.id = c.assigned_booking_id
     LEFT JOIN LATERAL (
       SELECT created_at, direction, body_text, msg_type
       FROM wa_inbound_messages
       WHERE phone = c.phone
       ORDER BY created_at DESC
       LIMIT 1
     ) m ON true
     LEFT JOIN LATERAL (
       SELECT created_at
       FROM wa_inbound_messages
       WHERE phone = c.phone
         AND direction = 'outbound'
         AND COALESCE(trim(body_text), '') <> ''
         AND trim(body_text) <> $2
       ORDER BY created_at DESC
       LIMIT 1
     ) sub ON true
     WHERE ($3::text IS NULL OR c.phone = $3)
     ORDER BY COALESCE(m.created_at, c.updated_at) DESC
     LIMIT $1`,
    [safeLimit, HERMES_ERROR_HANDOFF_TEXT, phone ?? null],
  );
  // Best-effort lookup of active AI recovery queue entries per phone.
  const queueByPhone = new Map<string, string | null>();
  try {
    const queued = await pool.query<{ target_key: string; last_error: string | null }>(
      `SELECT DISTINCT ON (target_key) target_key, last_error
         FROM ai_retry_queue
        WHERE status IN ('pending', 'inflight')
          AND kind IN ('wa_forward', 'wa_flow_forward', 'wa_error_retry')
        ORDER BY target_key, created_at DESC`,
    );
    for (const q of queued.rows) queueByPhone.set(q.target_key, q.last_error);
  } catch {
    // Table may not exist yet during initial boot.
  }

  // Every booking that may belong to each chat, keyed by the phone's last ten digits.
  const stayCandidatesByKey = new Map<string, StayCandidate[]>();
  const addStayCandidate = (key: string | null, candidate: StayCandidate) => {
    if (!key) return;
    const list = stayCandidatesByKey.get(key);
    if (list) list.push(candidate);
    else stayCandidatesByKey.set(key, [candidate]);
  };

  // Backfill the display projection for conversations that pre-date booking assignment.
  const bookingByPhone = new Map<string, {
    phone: string;
    booking_id: string;
    guest_name: string | null;
    reference: string | null;
    status: string;
    check_in: string;
    check_out: string;
  }>();
  try {
    const linked = await pool.query<{
      phone: string;
      booking_id: string;
      guest_name: string | null;
      reference: string | null;
      status: string;
      check_in: string;
      check_out: string;
    }>(
      "SELECT e.phone, b.id AS booking_id, b.guest_name, b.reference, b.status, b.check_in::text, b.check_out::text FROM enquiries e JOIN bookings b ON b.id = e.converted_booking_id ORDER BY e.created_at DESC LIMIT 1000",
    );
    for (const item of linked.rows) {
      const phone = toWhatsappNumber(item.phone);
      if (phone && !bookingByPhone.has(phone)) bookingByPhone.set(phone, item);
      addStayCandidate(phoneKey(item.phone), {
        bookingId: item.booking_id,
        reference: item.reference,
        status: item.status,
        checkIn: item.check_in,
        checkOut: item.check_out,
      });
    }
  } catch (error) {
    logger.warn({ err: error }, "WhatsApp inbox historical booking backfill failed; showing conversations without historical booking labels");
  }

  // Every live booking whose guest phone matches a chat (last ten digits), so a
  // guest who booked on the site or through an OTA shows under their stay even
  // when nobody linked the chat by hand and no enquiry was converted.
  try {
    const byPhone = await pool.query<{
      id: string;
      reference: string | null;
      status: string;
      check_in: string;
      check_out: string;
      guest_phone: string | null;
    }>(
      `SELECT id, reference, status::text AS status, check_in::text AS check_in, check_out::text AS check_out, guest_phone
         FROM bookings
        WHERE status <> 'cancelled' AND COALESCE(guest_phone, '') <> ''
        ORDER BY check_in DESC
        LIMIT 5000`,
    );
    for (const b of byPhone.rows) {
      addStayCandidate(phoneKey(b.guest_phone), {
        bookingId: b.id,
        reference: b.reference,
        status: b.status,
        checkIn: b.check_in,
        checkOut: b.check_out,
      });
    }
  } catch (error) {
    logger.warn({ err: error }, "WhatsApp inbox stay lookup by phone failed; stay filters use linked bookings only");
  }

  const now = new Date();
  const todayIst = istToday(now);
  return rows.map((row) => {
    const historicalBooking = bookingByPhone.get(row.phone);
    const role = staffRole(row.phone);
    // Staff numbers are often typed on walk-in bookings; they are never the guest.
    const candidates: StayCandidate[] = role
      ? []
      : [
          ...(row.booking_id && row.booking_status && row.booking_check_in && row.booking_check_out
            ? [{
                bookingId: row.booking_id,
                reference: row.booking_reference,
                status: row.booking_status,
                checkIn: row.booking_check_in,
                checkOut: row.booking_check_out,
              }]
            : []),
          ...(stayCandidatesByKey.get(phoneKey(row.phone) ?? "") ?? []),
        ];
    const picked = pickStay(candidates, todayIst);
    const flags = computeThreadFlags({
      lastInboundAt: row.last_inbound_at,
      lastReadAt: row.last_read_at,
      lastMessageDirection: row.last_message_direction,
      lastSubstantiveOutboundAt: row.last_sub_outbound_at,
      staffRole: role,
      now,
    });
    // A staff number typed on a walk-in booking must not show that guest's name or stay.
    const guestRow = role ? null : row;
    const guestHistory = role ? undefined : historicalBooking;
    return {
      phone: row.phone,
      guestName: role ? null : row.contact_name ?? row.booking_guest_name ?? historicalBooking?.guest_name ?? null,
      contactName: row.contact_name,
      tags: normalizeCrmTags(row.tags),
      hostNotes: row.host_notes,
      lastReadAt: row.last_read_at,
      unread: flags.unread,
      needsReply: flags.needsReply,
      aiQueued: queueByPhone.has(row.phone),
      aiQueueError: queueByPhone.get(row.phone) ?? null,
      windowHoursLeft: flags.windowHoursLeft,
      state: row.state === "human" ? "human" : "bot",
      lastInboundAt: row.last_inbound_at,
      lastMessageAt: row.last_message_at,
      lastMessageDirection: row.last_message_direction,
      lastMessageText: row.last_message_text,
      lastMessageType: row.last_message_type,
      assignedBookingId: guestRow?.assigned_booking_id ?? guestHistory?.booking_id ?? null,
      bookingReference: guestRow?.booking_reference ?? guestHistory?.reference ?? null,
      bookingStatus: guestRow?.booking_status ?? guestHistory?.status ?? null,
      bookingCheckIn: guestRow?.booking_check_in ?? guestHistory?.check_in ?? null,
      bookingCheckOut: guestRow?.booking_check_out ?? guestHistory?.check_out ?? null,
      category: role ?? row.category,
      draftReply: row.draft_reply,
      stayStage: picked?.stage ?? null,
      stayReference: picked?.stay.reference ?? null,
      stayCheckIn: picked?.stay.checkIn ?? null,
      stayCheckOut: picked?.stay.checkOut ?? null,
      hasBooking: picked !== null,
    };
  });
}

export type WaInboxMessage = {
  waId: string;
  direction: string;
  type: string;
  text: string | null;
  media: WaMediaInfo | null;
  location: WaLocationInfo | null;
  status: string | null;
  statusAt: Date | null;
  errorCode: string | null;
  errorTitle: string | null;
  createdAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  /** Who wrote it: claude, nvidia, ai, owner, automatic, staff_alert or guest. */
  sentBy: WaSender;
};

export async function listWaMessages(phone: string, limit = 150): Promise<WaInboxMessage[]> {
  await ensureWaInboundTables();
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const { rows } = await pool.query<{
    wa_id: string;
    direction: string;
    msg_type: string;
    body_text: string | null;
    payload: unknown;
    status: string | null;
    status_at: Date | null;
    error_code: string | null;
    error_title: string | null;
    created_at: Date;
    sent_at: Date | null;
    delivered_at: Date | null;
    read_at: Date | null;
  }>(
    `SELECT recent.wa_id, direction, msg_type, body_text, payload, recent.status, recent.status_at,
            error_code, error_title, created_at,
            (SELECT at FROM wa_status_log l WHERE l.wa_id = recent.wa_id AND l.status = 'sent') AS sent_at,
            -- a read receipt implies delivery even if Meta never sent the delivered callback
            (SELECT min(at) FROM wa_status_log l WHERE l.wa_id = recent.wa_id AND l.status IN ('delivered', 'read')) AS delivered_at,
            (SELECT at FROM wa_status_log l WHERE l.wa_id = recent.wa_id AND l.status = 'read') AS read_at
     FROM (
       SELECT wa_id, direction, msg_type, body_text, payload, status, status_at,
              error_code, error_title, created_at
       FROM wa_inbound_messages
       WHERE phone = $1
       ORDER BY created_at DESC
       LIMIT $2
     ) recent
     ORDER BY created_at ASC`,
    [phone, safeLimit],
  );
  return rows.map((row) => ({
    waId: row.wa_id,
    direction: row.direction,
    type: row.msg_type,
    text: row.body_text,
    media: extractWaMedia(row.msg_type, row.payload),
    location: extractWaLocation(row.msg_type, row.payload),
    status: row.status,
    statusAt: row.status_at,
    errorCode: row.error_code,
    errorTitle: row.error_title,
    createdAt: row.created_at,
    sentAt: row.sent_at,
    deliveredAt: row.delivered_at,
    readAt: row.read_at,
    sentBy: senderOf(row.direction, row.payload),
  }));
}

export async function getWaMediaForMessage(waId: string): Promise<WaMediaInfo | null> {
  await ensureWaInboundTables();
  const { rows } = await pool.query<{ msg_type: string; payload: unknown }>(
    `SELECT msg_type, payload FROM wa_inbound_messages WHERE wa_id = $1 LIMIT 1`,
    [waId],
  );
  const row = rows[0];
  if (!row) return null;
  return extractWaMedia(row.msg_type, row.payload);
}

export type WaCrmContext = {
  phone: string;
  contactName: string | null;
  tags: string[];
  hostNotes: string | null;
  state: "bot" | "human";
  booking: {
    id: string;
    reference: string | null;
    source: string;
    guestName: string | null;
    checkIn: string;
    checkOut: string;
    guests: number | null;
    pets: number | null;
    status: string;
    grossPaise: number | null;
    receivedPaise: number | null;
    /** The channel's commission and tax, when recorded. */
    commissionPaise: number | null;
    depositStatus: "paid" | "refunded" | "pending" | "none";
    onboardingStatus: string | null;
    /** Guests with a verified ID (totalDocs counts files). */
    verifiedDocs: number;
    totalDocs: number;
  } | null;
  latestEnquiry: {
    id: string;
    name: string;
    checkIn: string | null;
    checkOut: string | null;
    adults: number | null;
    children: number | null;
    pets: number | null;
    status: string;
    quotedTotalPaise: number | null;
    quotedAdvancePaise: number | null;
  } | null;
  /** Every quote this guest was sent, newest first (guest-quotes.ts). */
  quotes: GuestQuote[];
  aiQueue: {
    status: string;
    attempts: number;
    lastError: string | null;
    nextRetryAt: Date;
  } | null;
};

export async function getWaCrmContext(phone: string): Promise<WaCrmContext> {
  await ensureWaInboundTables();
  const convRes = await pool.query<{
    state: string;
    contact_name: string | null;
    tags: unknown;
    host_notes: string | null;
    assigned_booking_id: string | null;
  }>(
    `SELECT state, contact_name, tags, host_notes, assigned_booking_id
       FROM wa_conversations WHERE phone = $1 LIMIT 1`,
    [phone],
  );
  const conv = convRes.rows[0];
  const tail10 = phone.slice(-10);

  let booking: WaCrmContext["booking"] = null;
  try {
    const bRes = await pool.query<{
      id: string;
      reference: string | null;
      source: string;
      guest_name: string | null;
      check_in: string;
      check_out: string;
      guests: number | null;
      pets: number | null;
      status: string;
      gross_paise: number | null;
      received_paise: number | null;
      commission_paise: number | null;
    }>(
      conv?.assigned_booking_id
        ? `SELECT id, reference, source, guest_name, check_in::text, check_out::text, guests, pets, status, gross_paise, received_paise, commission_paise
             FROM bookings WHERE id = $1 AND status = 'confirmed' LIMIT 1`
        : `SELECT id, reference, source, guest_name, check_in::text, check_out::text, guests, pets, status, gross_paise, received_paise, commission_paise
             FROM bookings
            WHERE status <> 'cancelled'
              AND regexp_replace(COALESCE(guest_phone, ''), '\\D', '', 'g') LIKE '%' || $1
            ORDER BY check_in DESC
            LIMIT 1`,
      [conv?.assigned_booking_id ?? tail10],
    );
    const b = bRes.rows[0];
    if (b) {
      let depositStatus: "paid" | "refunded" | "pending" | "none" = "none";
      let onboardingStatus: string | null = null;
      let verifiedDocs = 0;
      let totalDocs = 0;
      try {
        const depRes = await pool.query<{ pay_status: string | null; refund_status: string | null }>(
          `SELECT p.status AS pay_status, r.status AS refund_status
             FROM booking_security_deposits d
             LEFT JOIN security_deposit_payments p ON p.deposit_id = d.id
             LEFT JOIN security_deposit_refunds r ON r.payment_id = p.id
            WHERE d.booking_id = $1
            ORDER BY p.created_at DESC NULLS LAST, r.created_at DESC NULLS LAST
            LIMIT 1`,
          [b.id],
        );
        const dep = depRes.rows[0];
        if (dep) {
          if (dep.refund_status === "processed") depositStatus = "refunded";
          else if (dep.pay_status === "captured" || dep.pay_status === "paid") depositStatus = "paid";
          else depositStatus = "pending";
        }
      } catch {
        // Ignore if deposit tables not migrated yet.
      }
      try {
        const obRes = await pool.query<{ status: string }>(
          `SELECT status FROM guest_onboarding WHERE booking_id = $1 LIMIT 1`,
          [b.id],
        );
        onboardingStatus = obRes.rows[0]?.status ?? null;
        const docRes = await pool.query<{ verified_count: number; total_count: number }>(
          `SELECT count(*) FILTER (WHERE status = 'verified')::int AS verified_count,
                  count(*)::int AS total_count
             FROM guest_documents
            WHERE booking_id = $1 AND deleted_at IS NULL`,
          [b.id],
        );
        const coverage = await verifiedGuestCoverage(b.id);
        verifiedDocs = coverage.slotted ? coverage.verifiedGuests : (docRes.rows[0]?.verified_count ?? 0);
        totalDocs = docRes.rows[0]?.total_count ?? 0;
      } catch {
        // Ignore if onboarding tables not migrated yet.
      }
      booking = {
        id: b.id,
        reference: b.reference,
        source: b.source,
        guestName: b.guest_name,
        checkIn: b.check_in,
        checkOut: b.check_out,
        guests: b.guests,
        pets: b.pets,
        status: b.status,
        grossPaise: b.gross_paise,
        receivedPaise: b.received_paise,
        commissionPaise: b.commission_paise,
        depositStatus,
        onboardingStatus,
        verifiedDocs,
        totalDocs,
      };
    }
  } catch (error) {
    logger.warn({ err: error, phoneEnd: phone.replace(/\D/g, "").slice(-4) }, "Could not load booking context for WhatsApp CRM");
  }

  let latestEnquiry: WaCrmContext["latestEnquiry"] = null;
  try {
    const enqRes = await pool.query<{
      id: string;
      name: string;
      check_in: string | null;
      check_out: string | null;
      adults: number | null;
      children: number | null;
      pets: number | null;
      status: string;
      quoted_total_paise: number | null;
      quoted_advance_paise: number | null;
    }>(
      `SELECT id, name, check_in::text, check_out::text, adults, children, pets, status, quoted_total_paise, quoted_advance_paise
         FROM enquiries
        WHERE regexp_replace(phone, '\\D', '', 'g') LIKE '%' || $1
        ORDER BY created_at DESC
        LIMIT 1`,
      [tail10],
    );
    const e = enqRes.rows[0];
    if (e) {
      latestEnquiry = {
        id: e.id,
        name: e.name,
        checkIn: e.check_in,
        checkOut: e.check_out,
        adults: e.adults,
        children: e.children,
        pets: e.pets,
        status: e.status,
        quotedTotalPaise: e.quoted_total_paise,
        quotedAdvancePaise: e.quoted_advance_paise,
      };
    }
  } catch {
    // Best effort.
  }

  let quotes: GuestQuote[] = [];
  try {
    const key = guestKeyFromPhone(phone);
    if (key) quotes = await listGuestQuotes(key);
  } catch {
    // Best effort.
  }

  let aiQueue: WaCrmContext["aiQueue"] = null;
  try {
    const qRes = await pool.query<{ status: string; attempts: number; last_error: string | null; next_retry_at: Date }>(
      `SELECT status, attempts, last_error, next_retry_at
         FROM ai_retry_queue
        WHERE target_key = $1 AND status IN ('pending', 'inflight')
        ORDER BY created_at DESC
        LIMIT 1`,
      [phone],
    );
    const q = qRes.rows[0];
    if (q) {
      aiQueue = { status: q.status, attempts: q.attempts, lastError: q.last_error, nextRetryAt: q.next_retry_at };
    }
  } catch {
    // Best effort.
  }

  return {
    phone,
    contactName: conv?.contact_name ?? null,
    tags: normalizeCrmTags(conv?.tags),
    hostNotes: conv?.host_notes ?? null,
    state: conv?.state === "human" ? "human" : "bot",
    booking,
    latestEnquiry,
    quotes,
    aiQueue,
  };
}

export async function searchBookingsForCrm(query: string): Promise<Array<{
  id: string;
  reference: string | null;
  guestName: string | null;
  guestPhone: string | null;
  source: string;
  checkIn: string;
  checkOut: string;
  status: string;
}>> {
  const clean = query.trim();
  const { rows } = await pool.query<{
    id: string;
    reference: string | null;
    guest_name: string | null;
    guest_phone: string | null;
    source: string;
    check_in: string;
    check_out: string;
    status: string;
  }>(
    clean
      ? `SELECT id, reference, guest_name, guest_phone, source, check_in::text, check_out::text, status
           FROM bookings
          WHERE status <> 'cancelled'
            AND (COALESCE(reference, '') ILIKE $1 OR COALESCE(guest_name, '') ILIKE $1 OR COALESCE(guest_phone, '') ILIKE $1)
          ORDER BY check_in DESC
          LIMIT 20`
      : `SELECT id, reference, guest_name, guest_phone, source, check_in::text, check_out::text, status
           FROM bookings
          WHERE status <> 'cancelled'
          ORDER BY check_in DESC
          LIMIT 20`,
    clean ? [`%${clean}%`] : [],
  );
  return rows.map((r) => ({
    id: r.id,
    reference: r.reference,
    guestName: r.guest_name,
    guestPhone: r.guest_phone,
    source: r.source,
    checkIn: r.check_in,
    checkOut: r.check_out,
    status: r.status,
  }));
}

/** Fetch the last N messages for a phone (for handoff context). */
export async function recentMessages(
  phone: string,
  limit = 3,
): Promise<Array<{ direction: string; text: string | null; created_at: Date }>> {
  await ensureWaInboundTables();
  const { rows } = await pool.query<{ direction: string; body_text: string | null; created_at: Date }>(
    `SELECT direction, body_text, created_at FROM wa_inbound_messages
     WHERE phone = $1 ORDER BY created_at DESC LIMIT $2`,
    [phone, limit],
  );
  return rows.map((r) => ({ direction: r.direction, text: r.body_text, created_at: r.created_at }));
}

