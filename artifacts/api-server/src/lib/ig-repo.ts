import { pool } from "@workspace/db";
import { logger } from "./logger";
import { IG_HUMAN_RETURN_HOURS, type IgEvent, type IgGraphConversation, type IgMediaAttachment } from "./ig-rules";

/** Instagram DM tables, created at boot (additive, idempotent). Raw SQL like wa_* in wa-webhook.ts. */
const IG_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS ig_conversations (
  igsid           text PRIMARY KEY,
  username        text,
  display_name    text,
  state           text NOT NULL DEFAULT 'human',
  last_inbound_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ig_messages (
  id          serial PRIMARY KEY,
  mid         text UNIQUE NOT NULL,
  igsid       text NOT NULL,
  direction   text NOT NULL,
  msg_type    text NOT NULL,
  body_text   text,
  media_json  jsonb DEFAULT '[]'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ig_messages_igsid_idx ON ig_messages (igsid, created_at DESC);
-- Ensure media_json column exists for existing tables (added after initial migration)
ALTER TABLE ig_messages ADD COLUMN IF NOT EXISTS media_json jsonb DEFAULT '[]'::jsonb;
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS intro_sent_at timestamptz;
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS category text;
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS draft_reply text;
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS categorized_at timestamptz;
-- When the owner last took the chat (his reply or Pause); it returns to Hermes IG_HUMAN_RETURN_HOURS later.
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS human_at timestamptz;
-- Set while Hermes is sending: an echo that beats recordBotReplyIg is Hermes's own, not the owner's.
ALTER TABLE ig_conversations ADD COLUMN IF NOT EXISTS bot_sending_until timestamptz;
-- Who wrote an echo, for knowledge mining: 'hermes', 'owner', or NULL (the owner in the Instagram app).
-- Echoes from when Hermes started on Instagram (8 Dec 2026) until this column existed can't be told apart: 'unknown', never mined as the owner's.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ig_messages' AND column_name = 'sent_by') THEN
    ALTER TABLE ig_messages ADD COLUMN sent_by text;
    UPDATE ig_messages SET sent_by = 'unknown' WHERE direction = 'echo' AND created_at >= '2026-12-08T19:00:00Z';
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS ig_token (
  id           int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  sealed       text NOT NULL,
  env_hash     text NOT NULL,
  expires_at   timestamptz NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now()
);
-- Chats held before human_at existed: count from the owner's last own echo (Hermes's are marked 'hermes'); none means expired.
UPDATE ig_conversations c SET human_at = (
  SELECT max(m.created_at) FROM ig_messages m WHERE m.igsid = c.igsid AND m.direction = 'echo' AND m.sent_by IS DISTINCT FROM 'hermes'
) WHERE c.state = 'human' AND c.human_at IS NULL;
`;

let migrated = false;

const OWNER_ECHO_SQL = `(ig_conversations.bot_sending_until IS NULL OR ig_conversations.bot_sending_until < now())`;
/** The owner wrote (app or console, never Hermes) after the guest's previous message. */
const OWNER_REPLIED_SINCE_GUEST_SQL = `(SELECT max(m.created_at) FROM ig_messages m WHERE m.igsid = ig_conversations.igsid AND m.direction = 'echo' AND m.sent_by IS DISTINCT FROM 'hermes') > COALESCE(ig_conversations.last_inbound_at, '-infinity')`;
const HUMAN_EXPIRED_SQL = `COALESCE(ig_conversations.human_at, '-infinity') < now() - interval '${IG_HUMAN_RETURN_HOURS} hours'`;

export async function ensureIgTables(): Promise<void> {
  if (migrated) return;
  await pool.query(IG_MIGRATION_SQL);
  migrated = true;
}

/**
 * Stores events idempotently (mid is unique, so Meta retries are safe). Only inbound
 * messages move last_inbound_at; an echo does not open the 24h window. Throws on DB
 * failure so the webhook answers 503 and Meta retries. Returns only the events that
 * were newly inserted (a retry or duplicate mid comes back empty).
 */
export async function storeInboundIg(
  events: IgEvent[],
  mediaByMid?: Map<string, IgMediaAttachment[]>,
): Promise<IgEvent[]> {
  await ensureIgTables();
  const fresh: IgEvent[] = [];
  for (const ev of events) {
    const media = mediaByMid?.get(ev.mid) ?? ev.mediaUrls ?? [];
    const { rows } = await pool.query<{ n: number }>(
      `WITH inserted AS (
         INSERT INTO ig_messages (mid, igsid, direction, msg_type, body_text, media_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7::double precision / 1000))
         ON CONFLICT (mid) DO NOTHING
         RETURNING igsid, created_at
       ), conv AS (
         INSERT INTO ig_conversations (igsid, last_inbound_at, state, human_at)
         SELECT igsid, CASE WHEN $3 = 'in' THEN created_at END, CASE WHEN $3 = 'in' THEN 'bot' ELSE 'human' END, CASE WHEN $3 = 'in' THEN NULL ELSE now() END FROM inserted
         ON CONFLICT (igsid) DO UPDATE
           SET last_inbound_at = GREATEST(ig_conversations.last_inbound_at, EXCLUDED.last_inbound_at),
               -- a fresh echo is the owner typing in the Instagram app, unless Hermes is mid-send (its echo can arrive before recordBotReplyIg)
               -- an owner chat goes back to Hermes when the guest writes IG_HUMAN_RETURN_HOURS after he took it, so one reply never silences it for long
               -- the guest's next message after the owner replied goes to Hermes at once (same rule as WhatsApp, 21 Dec 2026)
               state = CASE WHEN $3 = 'echo' AND ${OWNER_ECHO_SQL} THEN 'human'
                            WHEN $3 = 'in' AND ig_conversations.state = 'human' AND ${OWNER_REPLIED_SINCE_GUEST_SQL} THEN 'bot'
                            WHEN ig_conversations.state = 'human' AND ${HUMAN_EXPIRED_SQL} THEN 'bot'
                            ELSE ig_conversations.state END,
               human_at = CASE WHEN $3 = 'echo' AND ${OWNER_ECHO_SQL} THEN now() ELSE ig_conversations.human_at END,
               updated_at = now()
         RETURNING 1
       )
       SELECT count(*)::int AS n FROM inserted`,
      [ev.mid, ev.igsid, ev.direction, ev.msgType, ev.text, JSON.stringify(media), ev.timestampMs],
    );
    if (rows[0]?.n) fresh.push(ev);
  }
  logger.info({ count: events.length, fresh: fresh.length }, "Instagram events stored");
  return fresh;
}

/**
 * Meta's unsend event carries the original mid with is_deleted; the stored row would otherwise stay as sent
 * (the insert below is ON CONFLICT DO NOTHING). Marks it deleted and returns the chats where Hermes's own reply
 * was unsent, so the guest's message counts as unanswered again.
 */
export async function markIgMessagesDeleted(events: IgEvent[]): Promise<string[]> {
  await ensureIgTables();
  const hermesUnsent = new Set<string>();
  for (const ev of events) {
    if (ev.msgType !== "deleted") continue;
    const { rows } = await pool.query<{ igsid: string; sentBy: string | null }>(
      `UPDATE ig_messages SET msg_type = 'deleted', body_text = NULL, media_json = '[]'::jsonb
        WHERE mid = $1 AND msg_type <> 'deleted' RETURNING igsid, sent_by AS "sentBy"`,
      [ev.mid],
    );
    for (const r of rows) if (r.sentBy === "hermes") hermesUnsent.add(r.igsid);
  }
  return [...hermesUnsent];
}

/** Owner console list: newest activity first. Previews are left out on purpose. */
export async function listIgConversations(limit: number) {
  await ensureIgTables();
  const { rows } = await pool.query(
    `SELECT c.igsid, c.username, c.display_name AS "displayName", c.state,
            c.category, c.draft_reply AS "draftReply",
            c.last_inbound_at AS "lastInboundAt", m.last_at AS "lastMessageAt",
            m.last_direction AS "lastMessageDirection"
       FROM ig_conversations c
       LEFT JOIN LATERAL (
         SELECT created_at AS last_at, direction AS last_direction
           FROM ig_messages WHERE igsid = c.igsid ORDER BY created_at DESC LIMIT 1
       ) m ON true
      ORDER BY COALESCE(m.last_at, c.created_at) DESC
      LIMIT $1`,
    [limit],
  );
  return rows as {
    igsid: string;
    username: string | null;
    displayName: string | null;
    state: string;
    category: string | null;
    draftReply: string | null;
    lastInboundAt: Date | null;
    lastMessageAt: Date | null;
    lastMessageDirection: string | null;
  }[];
}

export async function setIgConversationCategory(
  igsid: string,
  category: string,
  draftReply: string | null,
): Promise<void> {
  await ensureIgTables();
  await pool.query(
    `UPDATE ig_conversations
        SET category = $2,
            draft_reply = $3,
            categorized_at = now()
      WHERE igsid = $1`,
    [igsid, category, draftReply],
  );
}

/**
 * Idempotently stores a backfilled Graph conversation + messages.
 * New conversations default to `bot` when the newest message is an unanswered inbound DM,
 * otherwise `human`. Existing conversation `state` is never overwritten.
 */
export async function upsertBackfilledIgConversation(
  conv: IgGraphConversation,
  mediaByMid?: Map<string, IgMediaAttachment[]>,
): Promise<number> {
  if (!conv.events.length) return 0;
  await ensureIgTables();
  let inserted = 0;
  let lastInboundMs: number | null = null;
  for (const ev of conv.events) {
    if (ev.direction === "in") {
      lastInboundMs = lastInboundMs === null ? ev.timestampMs : Math.max(lastInboundMs, ev.timestampMs);
    }
    const media = mediaByMid?.get(ev.mid) ?? ev.mediaUrls ?? [];
    const mediaJson = JSON.stringify(media);
    const { rowCount } = await pool.query(
      `INSERT INTO ig_messages (mid, igsid, direction, msg_type, body_text, media_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7::double precision / 1000))
       ON CONFLICT (mid) DO NOTHING`,
      [ev.mid, conv.igsid, ev.direction, ev.msgType, ev.text, mediaJson, ev.timestampMs],
    );
    if ((rowCount ?? 0) === 0 && media.length > 0) {
      await pool.query(
        `UPDATE ig_messages
            SET media_json = $2
          WHERE mid = $1
            AND (media_json IS NULL OR media_json = '[]'::jsonb)`,
        [ev.mid, mediaJson],
      );
    }
    inserted += rowCount ?? 0;
  }
  const latest = conv.events[conv.events.length - 1]!;
  const initialState = latest.direction === "in" ? "bot" : "human";
  await pool.query(
    `INSERT INTO ig_conversations (igsid, username, display_name, state, last_inbound_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $5::double precision IS NULL THEN NULL ELSE to_timestamp($5::double precision / 1000) END)
     ON CONFLICT (igsid) DO UPDATE
       SET username = COALESCE(EXCLUDED.username, ig_conversations.username),
           display_name = COALESCE(EXCLUDED.display_name, ig_conversations.display_name),
           last_inbound_at = GREATEST(ig_conversations.last_inbound_at, EXCLUDED.last_inbound_at)`,
    [conv.igsid, conv.username, conv.displayName, initialState, lastInboundMs],
  );
  return inserted;
}

/** One guest's messages, oldest first, the newest `limit` of them. Raw mids stay in the table. */
export async function listIgMessages(igsid: string, limit: number) {
  await ensureIgTables();
  const { rows } = await pool.query(
    `SELECT direction, msg_type AS "msgType", body_text AS "bodyText", COALESCE(media_json, '[]'::jsonb) AS "media", created_at AS "createdAt", sent_by AS "sentBy"
       FROM (SELECT * FROM ig_messages WHERE igsid = $1 ORDER BY created_at DESC LIMIT $2) recent
      ORDER BY "createdAt" ASC`,
    [igsid, limit],
  );
  return rows as { direction: string; msgType: string; bodyText: string | null; media: IgMediaAttachment[]; createdAt: Date; sentBy: string | null }[];
}

/** The guest's last inbound message time, or null if we have never heard from them (window closed). */
export async function getIgLastInboundAt(igsid: string): Promise<Date | null> {
  await ensureIgTables();
  const { rows } = await pool.query<{ last: Date | null }>(
    `SELECT last_inbound_at AS last FROM ig_conversations WHERE igsid = $1`,
    [igsid],
  );
  return rows[0]?.last ?? null;
}

/** Stores the owner's sent reply once per mid (the echo of it later is then a no-op) and hands the chat to a human. */
export async function recordOutboundIg(igsid: string, mid: string, text: string): Promise<void> {
  await ensureIgTables();
  await pool.query(
    `INSERT INTO ig_messages (mid, igsid, direction, msg_type, body_text, sent_by) VALUES ($1, $2, 'echo', 'text', $3, 'owner')
     ON CONFLICT (mid) DO UPDATE SET sent_by = 'owner'`,
    [mid, igsid, text],
  );
  await pool.query(`UPDATE ig_conversations SET state = 'human', human_at = now(), updated_at = now() WHERE igsid = $1`, [igsid]);
}

export async function setIgConversationState(igsid: string, state: "bot" | "human"): Promise<void> {
  await ensureIgTables();
  await pool.query(
    `UPDATE ig_conversations SET state = $2, human_at = CASE WHEN $2 = 'human' THEN now() END, updated_at = now() WHERE igsid = $1`,
    [igsid, state],
  );
}

/** Marks Hermes as mid-send (or done), so the echoes of its own messages never hand the chat to the owner. */
export async function markIgBotSending(igsid: string, sending: boolean): Promise<void> {
  await ensureIgTables();
  await pool.query(
    `UPDATE ig_conversations SET bot_sending_until = CASE WHEN $2::boolean THEN now() + interval '2 minutes' END WHERE igsid = $1`,
    [igsid, sending],
  );
}

/** Hands back to Hermes every chat the owner took more than IG_HUMAN_RETURN_HOURS ago. Returns their ids. */
export async function returnIdleIgChatsToBot(): Promise<string[]> {
  await ensureIgTables();
  const { rows } = await pool.query<{ igsid: string }>(
    `UPDATE ig_conversations SET state = 'bot', human_at = NULL, updated_at = now()
      WHERE state = 'human' AND ${HUMAN_EXPIRED_SQL}
      RETURNING igsid`,
  );
  return rows.map((r) => r.igsid);
}

/** What the Hermes bridge needs: hand-off state, intro flag, the time of the message before the newest one, and recent sends. */
export async function getIgBotContext(igsid: string) {
  await ensureIgTables();
  const { rows } = await pool.query<{ state: string; username: string | null; introSentAt: Date | null; lastInboundAt: Date | null; previousAt: Date | null; sentLastHour: number }>(
    `SELECT c.state, c.username AS "username", c.intro_sent_at AS "introSentAt", c.last_inbound_at AS "lastInboundAt",
            (SELECT created_at FROM ig_messages WHERE igsid = c.igsid ORDER BY created_at DESC OFFSET 1 LIMIT 1) AS "previousAt",
            (SELECT count(*)::int FROM ig_messages WHERE igsid = c.igsid AND direction = 'echo' AND created_at > now() - interval '1 hour') AS "sentLastHour"
       FROM ig_conversations c WHERE c.igsid = $1`,
    [igsid],
  );
  return rows[0] ?? null;
}

/** Stores a message the bot sent. Unlike an owner reply it keeps the chat with the bot; the first piece sets the intro flag. */
export async function recordBotReplyIg(igsid: string, mid: string, text: string, introSent: boolean): Promise<void> {
  await ensureIgTables();
  await pool.query(
    // DO UPDATE: Meta's echo webhook can store this mid first, unmarked.
    `INSERT INTO ig_messages (mid, igsid, direction, msg_type, body_text, sent_by) VALUES ($1, $2, 'echo', 'text', $3, 'hermes') ON CONFLICT (mid) DO UPDATE SET sent_by = 'hermes'`,
    [mid, igsid, text],
  );
  if (introSent) await pool.query(`UPDATE ig_conversations SET intro_sent_at = now(), updated_at = now() WHERE igsid = $1`, [igsid]);
}

export type IgTokenRow = { sealed: string; envHash: string; expiresAt: Date; refreshedAt: Date };

export async function getIgTokenRow(): Promise<IgTokenRow | null> {
  await ensureIgTables();
  const { rows } = await pool.query(
    `SELECT sealed, env_hash AS "envHash", expires_at AS "expiresAt", refreshed_at AS "refreshedAt" FROM ig_token WHERE id = 1`,
  );
  return (rows[0] as IgTokenRow | undefined) ?? null;
}

export async function saveIgTokenRow(sealed: string, envHash: string, expiresAt: Date): Promise<void> {
  await ensureIgTables();
  await pool.query(
    `INSERT INTO ig_token (id, sealed, env_hash, expires_at, refreshed_at) VALUES (1, $1, $2, $3, now())
     ON CONFLICT (id) DO UPDATE SET sealed = $1, env_hash = $2, expires_at = $3, refreshed_at = now()`,
    [sealed, envHash, expiresAt],
  );
}
