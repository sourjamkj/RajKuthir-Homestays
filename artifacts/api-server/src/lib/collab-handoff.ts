/**
 * The WhatsApp booking desk handover for accepted Instagram creators: the one-time reference, its claim by
 * the creator's WhatsApp number, and the desk's own messages there. See collab-handoff-rules.ts.
 */
import { pool } from "@workspace/db";
import { claimOutcome, HANDOFF_TTL_DAYS, newHandoffToken, reusableReference, type ClaimResult } from "./collab-handoff-rules";
import { BOOK_BUTTON_TEXT, bookButtonBody, COLLAB_BOOK_URL, needsBookButton } from "./collab-booking-rules";
import { isWithin24h } from "./wa-webhook-rules";
import { getOrCreateConversation, storeOutbound, updateMessageStatus } from "./wa-webhook";
import { isWhatsappEnabled, sendInteractive, sendText } from "./whatsapp-client";

const SQL = `
CREATE TABLE IF NOT EXISTS collab_wa_handoffs (
  token      text PRIMARY KEY,
  igsid      text NOT NULL,
  phone      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz
);
CREATE INDEX IF NOT EXISTS collab_wa_handoffs_phone_idx ON collab_wa_handoffs (phone);
CREATE INDEX IF NOT EXISTS collab_wa_handoffs_igsid_idx ON collab_wa_handoffs (igsid, created_at DESC);
`;
let ready = false;
async function ensure(): Promise<void> {
  if (ready) return;
  await pool.query(SQL);
  ready = true;
}

/**
 * The reference for this chat's deal. A new acceptance (fresh) always gets a new one, so a returning creator's
 * next deal is claimed, welcomed and alerted again; a link given again for the same deal reuses it while fresh.
 */
export async function handoffTokenFor(igsid: string, fresh: boolean): Promise<string> {
  await ensure();
  const { rows } = await pool.query<{ token: string; created_at: Date }>(
    `SELECT token, created_at FROM collab_wa_handoffs WHERE igsid = $1 ORDER BY created_at DESC LIMIT 1`,
    [igsid],
  );
  const reuse = reusableReference(rows[0] ? { token: rows[0].token, createdAt: rows[0].created_at } : null, fresh, new Date());
  if (reuse) return reuse;
  const token = newHandoffToken();
  await pool.query(`INSERT INTO collab_wa_handoffs (token, igsid) VALUES ($1, $2)`, [token, igsid]);
  return token;
}

/** Ties a WhatsApp number to the deal behind a reference. Only the first number can, and only while it is fresh. */
export async function claimHandoff(token: string, phone: string): Promise<{ result: ClaimResult; igsid: string } | null> {
  await ensure();
  const { rows } = await pool.query<{ igsid: string; phone: string | null; created_at: Date }>(
    `SELECT igsid, phone, created_at FROM collab_wa_handoffs WHERE token = $1`,
    [token],
  );
  const row = rows[0];
  if (!row) return null;
  const result = claimOutcome({ phone: row.phone, createdAt: row.created_at }, phone, new Date());
  if (result !== "claimed") return { result, igsid: row.igsid };
  // Atomic: two numbers racing on one reference can't both win.
  const won = await pool.query(`UPDATE collab_wa_handoffs SET phone = $2, claimed_at = now() WHERE token = $1 AND phone IS NULL`, [token, phone]);
  return { result: won.rowCount ? "claimed" : "taken", igsid: row.igsid };
}

/** The WhatsApp number a creator's Instagram deal moved to, if it did. */
export async function handoffPhoneFor(igsid: string): Promise<string | null> {
  await ensure();
  const { rows } = await pool.query<{ phone: string | null }>(
    `SELECT phone FROM collab_wa_handoffs WHERE igsid = $1 AND phone IS NOT NULL AND created_at > now() - make_interval(days => $2::int) ORDER BY claimed_at DESC LIMIT 1`,
    [igsid, HANDOFF_TTL_DAYS],
  );
  return rows[0]?.phone ?? null;
}

/** The Instagram chat a WhatsApp number's creator deal came from, if any. */
export async function handoffIgsidFor(phone: string): Promise<string | null> {
  await ensure();
  const { rows } = await pool.query<{ igsid: string }>(`SELECT igsid FROM collab_wa_handoffs WHERE phone = $1 ORDER BY claimed_at DESC LIMIT 1`, [phone]);
  return rows[0]?.igsid ?? null;
}

/**
 * The desk's own free-text message on WhatsApp, inside the 24-hour window only. Unlike an owner reply it leaves
 * the chat with Hermes, so the creator's booking questions keep getting answers.
 */
export async function sendDeskText(phone: string, text: string, code?: string | null): Promise<{ ok: true; buttonError?: string } | { ok: false; error: string }> {
  if (!isWhatsappEnabled()) return { ok: false, error: "WhatsApp sending is off" };
  const conversation = await getOrCreateConversation(phone);
  if (!isWithin24h(conversation.lastInboundAt)) return { ok: false, error: "WhatsApp 24-hour window closed" };
  const sent = await sendText({ to: phone, text });
  if (!sent.ok) return { ok: false, error: sent.error };
  await storeOutbound({ waId: sent.providerMessageId, phone, type: "text", text, payload: { source: "collab_desk" } });
  await updateMessageStatus(sent.providerMessageId, "sent", Math.floor(Date.now() / 1000));
  if (!needsBookButton(text)) return { ok: true };
  const button = await sendCollabBookButton(phone, code ?? null);
  return button.ok ? { ok: true } : { ok: true, buttonError: button.error };
}

/** The booking page as a link button, after a WhatsApp message whose steps promise it. Inside the 24-hour window. */
export async function sendCollabBookButton(phone: string, code: string | null): Promise<{ ok: true } | { ok: false; error: string }> {
  const body = bookButtonBody(code);
  const sent = await sendInteractive({ to: phone, message: { type: "cta_url", body, buttonText: BOOK_BUTTON_TEXT, url: COLLAB_BOOK_URL } });
  if (!sent.ok) return { ok: false, error: sent.error };
  await storeOutbound({ waId: sent.providerMessageId, phone, type: "interactive", text: `${body} [${BOOK_BUTTON_TEXT}]`, payload: { source: "collab_desk", url: COLLAB_BOOK_URL } });
  return { ok: true };
}
