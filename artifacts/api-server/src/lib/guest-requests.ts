import { pool } from "@workspace/db";
import { logger } from "./logger";
import { moveGuestQuotes } from "./guest-quotes";
import {
  guestKeyFromIg,
  guestKeyFromPhone,
  requestToUpdate,
  type GuestRequest,
  type RequestKind,
  type RequestStatus,
} from "./guest-requests-rules";

const MIGRATION = `
CREATE TABLE IF NOT EXISTS guest_requests (
  id          serial PRIMARY KEY,
  guest_key   text NOT NULL,
  kind        text NOT NULL,
  status      text NOT NULL,
  note        text NOT NULL,
  channel     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guest_requests_key_idx ON guest_requests (guest_key, updated_at DESC);
-- An Instagram account joined to the guest's mobile number, so both channels share one case file.
CREATE TABLE IF NOT EXISTS guest_links (
  ref        text PRIMARY KEY,
  guest_key  text NOT NULL,
  linked_at  timestamptz NOT NULL DEFAULT now()
);
`;
let migrated = false;
async function ensure(): Promise<void> {
  if (migrated) return;
  await pool.query(MIGRATION);
  migrated = true;
}

/** The guest's key for an Instagram account: their mobile number's key once linked, else the account's own. */
export async function guestKeyForIg(igsid: string): Promise<string> {
  await ensure();
  const { rows } = await pool.query<{ guest_key: string }>(`SELECT guest_key FROM guest_links WHERE ref = $1`, [guestKeyFromIg(igsid)]);
  return rows[0]?.guest_key ?? guestKeyFromIg(igsid);
}

/** Joins an Instagram account to a mobile number (given for a hold) and moves its requests onto that one thread. */
export async function linkIgToPhone(igsid: string, phone: string): Promise<void> {
  const key = guestKeyFromPhone(phone);
  if (!key) return;
  await ensure();
  const ref = guestKeyFromIg(igsid);
  await pool.query(
    `INSERT INTO guest_links (ref, guest_key) VALUES ($1, $2) ON CONFLICT (ref) DO UPDATE SET guest_key = EXCLUDED.guest_key, linked_at = now()`,
    [ref, key],
  );
  await pool.query(`UPDATE guest_requests SET guest_key = $2, updated_at = now() WHERE guest_key = $1`, [ref, key]);
  await moveGuestQuotes(ref, key);
}

export async function listGuestRequests(guestKey: string, includeDone = false): Promise<GuestRequest[]> {
  await ensure();
  const { rows } = await pool.query<GuestRequest>(
    `SELECT id, kind, status, note, channel, updated_at AS "updatedAt" FROM guest_requests
      WHERE guest_key = $1 AND ($2 OR status <> 'done') ORDER BY updated_at DESC LIMIT 20`,
    [guestKey, includeDone],
  );
  return rows;
}

/** Opens or updates one request thread. Logs only ids and kinds, never the note. */
export async function trackGuestRequest(
  guestKey: string,
  input: { requestId?: number; kind: RequestKind; status: RequestStatus; note: string; channel: "whatsapp" | "instagram" },
): Promise<{ id: number; created: boolean } | { error: string }> {
  await ensure();
  const open = await listGuestRequests(guestKey);
  const existing = requestToUpdate(open, input);
  if (input.requestId !== undefined && !existing) return { error: "That request is not open for this guest." };
  const note = input.note.trim().slice(0, 200);
  if (existing) {
    await pool.query(`UPDATE guest_requests SET status = $2, note = $3, channel = $4, updated_at = now() WHERE id = $1`, [
      existing.id,
      input.status,
      note,
      input.channel,
    ]);
    logger.info({ requestId: existing.id, kind: existing.kind, status: input.status }, "Guest request updated");
    return { id: existing.id, created: false };
  }
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO guest_requests (guest_key, kind, status, note, channel) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [guestKey, input.kind, input.status, note, input.channel],
  );
  logger.info({ requestId: rows[0]!.id, kind: input.kind, status: input.status }, "Guest request opened");
  return { id: rows[0]!.id, created: true };
}

export type ThreadMessage = { channel: "whatsapp" | "instagram"; from: "guest" | "owner" | "hermes" | "automatic"; text: string | null; at: Date };

/**
 * Everything a guest and we said, on WhatsApp and Instagram, in one list, each message labelled by channel and by
 * who wrote it, for the CRM's guest page. Read straight from the two message stores, so nothing is copied or can drift.
 */
export async function listGuestThread(guestKey: string, limit = 200): Promise<ThreadMessage[]> {
  await ensure();
  const out: ThreadMessage[] = [];
  if (guestKey.startsWith("p:")) {
    const { rows } = await pool.query<{ direction: string; body_text: string | null; source: string | null; created_at: Date }>(
      `SELECT direction, body_text, payload->>'source' AS source, created_at FROM wa_inbound_messages
        WHERE right(phone, 10) = $1 ORDER BY created_at DESC LIMIT $2`,
      [guestKey.slice(2), limit],
    );
    for (const r of rows) {
      out.push({
        channel: "whatsapp",
        from:
          r.direction === "inbound" ? "guest"
          : r.source === "owner_inbox" || r.source === "admin_template" || r.source === "owner_app" ? "owner"
          : r.source === "hermes" ? "hermes"
          : "automatic",
        text: r.body_text,
        at: r.created_at,
      });
    }
  }
  const { rows: refs } = await pool.query<{ ref: string }>(`SELECT ref FROM guest_links WHERE guest_key = $1`, [guestKey]);
  const igsids = [...refs.map((r) => r.ref), ...(guestKey.startsWith("ig:") ? [guestKey] : [])]
    .filter((r) => r.startsWith("ig:"))
    .map((r) => r.slice(3));
  if (igsids.length) {
    const { rows } = await pool.query<{ direction: string; msg_type: string; body_text: string | null; sent_by: string | null; created_at: Date }>(
      `SELECT direction, msg_type, body_text, sent_by, created_at FROM ig_messages
        WHERE igsid = ANY($1::text[]) ORDER BY created_at DESC LIMIT $2`,
      [igsids, limit],
    );
    for (const r of rows) {
      out.push({
        channel: "instagram",
        from: r.direction === "in" ? "guest" : r.sent_by === "hermes" || r.sent_by === "unknown" ? "hermes" : "owner",
        text: r.msg_type === "deleted" ? "[unsent]" : r.body_text,
        at: r.created_at,
      });
    }
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime()).slice(-limit);
}
