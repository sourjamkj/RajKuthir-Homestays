import { pool } from "@workspace/db";
import { logger } from "./logger";
import type { IgEvent } from "./ig-rules";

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
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ig_messages_igsid_idx ON ig_messages (igsid, created_at DESC);
`;

let migrated = false;

export async function ensureIgTables(): Promise<void> {
  if (migrated) return;
  await pool.query(IG_MIGRATION_SQL);
  migrated = true;
}

/**
 * Stores events idempotently (mid is unique, so Meta retries are safe). Only inbound
 * messages move last_inbound_at; an echo does not open the 24h window. Throws on DB
 * failure so the webhook answers 503 and Meta retries.
 */
export async function storeInboundIg(events: IgEvent[]): Promise<void> {
  await ensureIgTables();
  for (const ev of events) {
    await pool.query(
      `WITH inserted AS (
         INSERT INTO ig_messages (mid, igsid, direction, msg_type, body_text, created_at)
         VALUES ($1, $2, $3, $4, $5, to_timestamp($6::double precision / 1000))
         ON CONFLICT (mid) DO NOTHING
         RETURNING igsid, created_at
       )
       INSERT INTO ig_conversations (igsid, last_inbound_at)
       SELECT igsid, CASE WHEN $3 = 'in' THEN created_at END FROM inserted
       ON CONFLICT (igsid) DO UPDATE
         SET last_inbound_at = GREATEST(ig_conversations.last_inbound_at, EXCLUDED.last_inbound_at),
             updated_at = now()`,
      [ev.mid, ev.igsid, ev.direction, ev.msgType, ev.text, ev.timestampMs],
    );
  }
  logger.info({ count: events.length }, "Instagram events stored");
}
