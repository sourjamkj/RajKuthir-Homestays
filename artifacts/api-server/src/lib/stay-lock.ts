import { pool } from "@workspace/db";

import { depositTokenFor } from "./deposit-repo";
import { normalisePhone, todayInIndia } from "./guest-lookup";
import { logger } from "./logger";
import { SITE_ORIGIN } from "./seo";
import { isStayTap, newSecret, secretHash } from "./stay-lock-rules";
import { getOrCreateConversation, storeOutbound } from "./wa-webhook";
import { sendInteractive, toWhatsappNumber } from "./whatsapp-client";

/** Phones let in to a stay page, and the unused buttons that let one in. */
const STAY_LOCK_SQL = `
CREATE TABLE IF NOT EXISTS stay_phones (
  booking_id uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  device_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (booking_id, device_hash)
);
CREATE TABLE IF NOT EXISTS stay_keys (
  key_hash text PRIMARY KEY,
  booking_id uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
`;

let migration: Promise<unknown> | null = null;
function ensureStayLockTables(): Promise<unknown> {
  migration ??= pool.query(STAY_LOCK_SQL).catch((error: unknown) => {
    migration = null;
    throw error;
  });
  return migration;
}

export async function phoneIsIn(bookingId: string, device: string | null): Promise<boolean> {
  if (!device) return false;
  await ensureStayLockTables();
  const { rows } = await pool.query("SELECT 1 FROM stay_phones WHERE booking_id = $1 AND device_hash = $2", [bookingId, secretHash(device)]);
  return rows.length > 0;
}

export async function letPhoneIn(bookingId: string, device: string): Promise<void> {
  await ensureStayLockTables();
  await pool.query("INSERT INTO stay_phones (booking_id, device_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING", [bookingId, secretHash(device)]);
}

/** A stay page link that lets in the first phone to open it, for a day. Goes only to the booking's own WhatsApp, or to the owner. */
export async function openingLink(bookingId: string, token: string): Promise<string> {
  await ensureStayLockTables();
  const key = newSecret();
  await pool.query("INSERT INTO stay_keys (key_hash, booking_id, expires_at) VALUES ($1, $2, now() + interval '1 day')", [secretHash(key), bookingId]);
  return `${SITE_ORIGIN}/deposit/${token}?key=${key}`;
}

/** Spends the link's key: true once, for its own booking. */
export async function useKey(bookingId: string, key: string): Promise<boolean> {
  await ensureStayLockTables();
  const { rowCount } = await pool.query("DELETE FROM stay_keys WHERE key_hash = $1 AND booking_id = $2 AND expires_at > now()", [secretHash(key), bookingId]);
  return (rowCount ?? 0) > 0;
}

export type StayPageSend = { sent: true; depositPaid: boolean } | { sent: false; reason: string } | { error: string };

/**
 * The guest's stay page as a WhatsApp button, to a number Meta says wrote to us: only the stay booked with that number,
 * from check-in day. Once the deposit is paid the button also lets their phone past the lock.
 */
export async function sendStayPage(phone: string | null | undefined, source: "hermes" | "stay_tap"): Promise<StayPageSend> {
  const last10 = normalisePhone(phone);
  const to = toWhatsappNumber(phone);
  if (!last10 || !to) return { error: "No guest found for that messageId." };
  const { rows: stays } = await pool.query<{ id: string }>(
    `SELECT id FROM bookings
      WHERE status = 'confirmed' AND check_in <= $2::date AND check_out >= $2::date
        AND right(regexp_replace(coalesce(guest_phone, ''), '\\D', '', 'g'), 10) = $1
      ORDER BY check_in DESC LIMIT 1`,
    [last10, todayInIndia()],
  );
  if (!stays[0]) return { sent: false, reason: "No stay checks in today or is under way on this number; the stay page opens on check-in day." };
  const deposit = await depositTokenFor(stays[0].id);
  if (!deposit) return { error: "This stay has no stay page yet; hand off." };
  const body = deposit.paid
    ? "Here is your stay page with the Wi-Fi, contacts and house rules. It works until check-out at 11 am."
    : "Here is your stay page. Please pay the refundable ₹2,500 security deposit there; the Wi-Fi, contacts and house rules open on the same page once it is paid.";
  const url = deposit.paid ? await openingLink(stays[0].id, deposit.token) : `${SITE_ORIGIN}/deposit/${deposit.token}`;
  const sent = await sendInteractive({ to, message: { type: "cta_url", body, buttonText: "Open stay page", url } });
  if (!sent.ok) return { error: `Could not send the stay page: ${sent.error}. Hand off.` };
  // Recorded so the inbox shows it and the automation doesn't send the same again (owner's rule, 22 Dec 2026).
  await getOrCreateConversation(to)
    .then(() => storeOutbound({ waId: sent.providerMessageId, phone: to, type: "interactive", text: body, payload: { source, kind: "stay_page", bookingId: stays[0]!.id, depositPaid: deposit.paid } }))
    .catch((error) => logger.warn({ err: error }, "Could not record the stay page send"));
  return { sent: true, depositPaid: deposit.paid };
}

/** True when a WhatsApp message was the stay page's ready message and the button went back. Anything else is Hermes's to answer. */
export async function answerStayTap(phone: string, text: string | null): Promise<boolean> {
  if (!isStayTap(text)) return false;
  const out = await sendStayPage(phone, "stay_tap");
  if ("sent" in out && out.sent) return true;
  logger.warn({ reason: "error" in out ? out.error : out.reason }, "Stay page tap not answered with the page; passed on");
  return false;
}
