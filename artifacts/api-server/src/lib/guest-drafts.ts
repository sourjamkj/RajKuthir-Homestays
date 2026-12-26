import { pool } from "@workspace/db";

import { newTicketCode } from "./handoff-rules";
import { LATEST_DRAFT_MINUTES } from "./guest-drafts-rules";

const MIGRATION = `
CREATE TABLE IF NOT EXISTS guest_reply_drafts (
  code       text PRIMARY KEY,
  channel    text NOT NULL,
  target     text NOT NULL,
  who        text NOT NULL,
  body       text NOT NULL,
  status     text NOT NULL DEFAULT 'draft',
  result     text,
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at    timestamptz
);
CREATE INDEX IF NOT EXISTS guest_reply_drafts_created_idx ON guest_reply_drafts (created_at DESC);
`;
let migrated = false;
async function ensure(): Promise<void> {
  if (migrated) return;
  await pool.query(MIGRATION);
  migrated = true;
}

export type GuestDraft = {
  code: string;
  channel: "instagram" | "whatsapp";
  target: string;
  who: string;
  body: string;
  status: "draft" | "sending" | "sent" | "failed" | "hermes" | "cancelled";
  result: string | null;
  doneAt: Date | null;
};

const COLS = `code, channel, target, who, body, status, result, done_at AS "doneAt"`;

export async function createDraft(d: { channel: GuestDraft["channel"]; target: string; who: string; body: string }): Promise<string> {
  await ensure();
  const code = newTicketCode();
  await pool.query(`INSERT INTO guest_reply_drafts (code, channel, target, who, body) VALUES ($1, $2, $3, $4, $5)`, [code, d.channel, d.target, d.who, d.body]);
  return code;
}

export async function draftByCode(code: string): Promise<GuestDraft | null> {
  await ensure();
  const { rows } = await pool.query<GuestDraft>(`SELECT ${COLS} FROM guest_reply_drafts WHERE code = $1`, [code]);
  return rows[0] ?? null;
}

/** The newest draft still waiting, made in the last LATEST_DRAFT_MINUTES: what a plain "send" means. */
export async function latestOpenDraft(): Promise<GuestDraft | null> {
  await ensure();
  const { rows } = await pool.query<GuestDraft>(
    `SELECT ${COLS} FROM guest_reply_drafts
      WHERE status = 'draft' AND created_at > now() - make_interval(mins => $1)
      ORDER BY created_at DESC LIMIT 1`,
    [LATEST_DRAFT_MINUTES],
  );
  return rows[0] ?? null;
}

/** Takes a waiting draft for one action; false when another tap or reply already took it (no double send). */
export async function claimDraft(code: string, status: "sending" | "hermes" | "cancelled"): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE guest_reply_drafts SET status = $2, done_at = now() WHERE code = $1 AND status = 'draft'`,
    [code, status],
  );
  return rowCount === 1;
}

export async function finishDraft(code: string, status: "sent" | "failed" | "draft", result: string): Promise<void> {
  await pool.query(`UPDATE guest_reply_drafts SET status = $2, result = $3, done_at = now() WHERE code = $1`, [code, status, result]);
}

/** An Instagram chat by its @handle (as stored from the guest's profile). */
export async function igChatByHandle(handle: string): Promise<{ igsid: string; username: string; lastInboundAt: Date | null } | null> {
  const { rows } = await pool.query<{ igsid: string; username: string; lastInboundAt: Date | null }>(
    `SELECT igsid, username, last_inbound_at AS "lastInboundAt" FROM ig_conversations WHERE lower(username) = $1 LIMIT 1`,
    [handle],
  );
  return rows[0] ?? null;
}

export async function igLastInbound(igsid: string): Promise<{ username: string | null; lastInboundAt: Date | null }> {
  const { rows } = await pool.query<{ username: string | null; lastInboundAt: Date | null }>(
    `SELECT username, last_inbound_at AS "lastInboundAt" FROM ig_conversations WHERE igsid = $1`,
    [igsid],
  );
  return rows[0] ?? { username: null, lastInboundAt: null };
}

export async function waLastInbound(phone: string): Promise<Date | null> {
  const { rows } = await pool.query<{ at: Date | null }>(`SELECT last_inbound_at AS at FROM wa_conversations WHERE phone = $1`, [phone]);
  return rows[0]?.at ?? null;
}
