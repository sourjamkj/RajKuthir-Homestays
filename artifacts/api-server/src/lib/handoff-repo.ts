import { pool } from "@workspace/db";
import { newTicketCode } from "./handoff-rules";
import { guestTier, tierLine, type GuestTier } from "./booking-flow-rules";
import { stayIdsVerified } from "./guest-onboarding-repo";
import { balanceSettled } from "./invoices";

const MIGRATION = `
CREATE TABLE IF NOT EXISTS wa_handoff_tickets (
  code text PRIMARY KEY,
  phone text NOT NULL,
  channel text NOT NULL DEFAULT 'whatsapp',
  created_at timestamptz NOT NULL DEFAULT now(),
  replied_at timestamptz
);
ALTER TABLE wa_handoff_tickets ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'whatsapp';
CREATE INDEX IF NOT EXISTS wa_handoff_tickets_phone_idx ON wa_handoff_tickets (phone, created_at DESC);
CREATE INDEX IF NOT EXISTS wa_handoff_tickets_channel_idx ON wa_handoff_tickets (channel, phone, created_at DESC);
`;
let migrated = false;
async function ensure(): Promise<void> {
  if (migrated) return;
  await pool.query(MIGRATION);
  migrated = true;
}

/** "knowledge": the owner's reply is the answer to a question Hermes couldn't answer; the target is that entry's id. */
export type HandoffChannel = "whatsapp" | "instagram" | "knowledge";

/** Re-uses the guest's ticket from the last hour, so a repeat alert points at the same code. */
export async function ticketForChannel(channel: HandoffChannel, target: string): Promise<string> {
  await ensure();
  const found = await pool.query<{ code: string }>(
    `SELECT code FROM wa_handoff_tickets WHERE channel = $1 AND phone = $2 AND created_at > now() - interval '1 hour' ORDER BY created_at DESC LIMIT 1`,
    [channel, target],
  );
  if (found.rows[0]) return found.rows[0].code;
  const code = newTicketCode();
  await pool.query(`INSERT INTO wa_handoff_tickets (code, phone, channel) VALUES ($1, $2, $3)`, [code, target, channel]);
  return code;
}

export const ticketForPhone = (phone: string): Promise<string> => ticketForChannel("whatsapp", phone);

export async function ticketTarget(code: string): Promise<{ channel: HandoffChannel; target: string } | null> {
  await ensure();
  const { rows } = await pool.query<{ phone: string; channel: string }>(`SELECT phone, channel FROM wa_handoff_tickets WHERE code = $1`, [code]);
  const row = rows[0];
  if (!row) return null;
  return { channel: row.channel === "instagram" || row.channel === "knowledge" ? row.channel : "whatsapp", target: row.phone };
}

export async function ticketPhone(code: string): Promise<string | null> {
  const found = await ticketTarget(code);
  return found?.channel === "whatsapp" ? found.target : null;
}

export async function markTicketReplied(code: string): Promise<void> {
  await pool.query(`UPDATE wa_handoff_tickets SET replied_at = now() WHERE code = $1`, [code]);
}

type Row = Record<string, string | number | null>;

/** Deposit state for a booking, or null when deposits aren't in use for it. Never creates tables. */
async function depositState(bookingId: string): Promise<string | null> {
  const { rows: t } = await pool.query<{ t: string | null }>(`SELECT to_regclass('security_deposit_refunds') AS t`);
  if (!t[0]?.t) return null;
  const { rows } = await pool.query<{ paid: boolean; refunded: boolean; pending: boolean; amount: number }>(
    `SELECT EXISTS (SELECT 1 FROM security_deposit_payments p WHERE p.deposit_id = d.id AND p.status = 'captured') AS paid,
            EXISTS (SELECT 1 FROM security_deposit_refunds r JOIN security_deposit_payments p ON p.id = r.payment_id WHERE p.deposit_id = d.id AND r.status = 'processed') AS refunded,
            EXISTS (SELECT 1 FROM security_deposit_refunds r JOIN security_deposit_payments p ON p.id = r.payment_id WHERE p.deposit_id = d.id AND r.status = 'pending') AS pending,
            d.amount_paise / 100 AS amount
       FROM booking_security_deposits d WHERE d.booking_id = $1`,
    [bookingId],
  );
  const d = rows[0];
  if (!d) return "deposit link not sent yet";
  return d.refunded ? `deposit ₹${d.amount} refunded` : d.pending ? `deposit ₹${d.amount} refund in progress` : d.paid ? `deposit ₹${d.amount} paid` : `deposit ₹${d.amount} not paid yet`;
}

/**
 * Steps 8-9 of the owner's flow: whether this number belongs to a guest staying now (deposit paid,
 * check-in day to the 11 am check-out), a booked guest, or nobody we host. Matches the booking's own
 * number or the chat's linked booking. Fails closed: any error reads as "not a guest".
 */
export async function tierForPhone(phone: string, now = new Date()): Promise<{ tier: GuestTier; checkOut: string | null }> {
  const { rows } = await pool.query<{ id: string; status: string; ci: string; co: string; paid: boolean }>(
    `SELECT b.id::text AS id, b.status::text AS status, b.check_in::text AS ci, b.check_out::text AS co,
            EXISTS (SELECT 1 FROM booking_security_deposits d JOIN security_deposit_payments p ON p.deposit_id = d.id
                     WHERE d.booking_id = b.id AND p.status = 'captured') AS paid
       FROM bookings b
      WHERE b.status = 'confirmed' AND b.check_out >= ($2::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
        AND (right(regexp_replace(coalesce(b.guest_phone, ''), '\\D', '', 'g'), 10) = right($1, 10)
             OR b.id = (SELECT assigned_booking_id FROM wa_conversations WHERE phone = $1))
      ORDER BY b.check_in ASC LIMIT 3`,
    [phone, now],
  ).catch(() => ({ rows: [] as Array<{ id: string; status: string; ci: string; co: string; paid: boolean }> }));
  let best: { tier: GuestTier; checkOut: string | null } = { tier: "not_guest", checkOut: null };
  for (const r of rows) {
    const tier = guestTier({ status: r.status, checkIn: r.ci, checkOut: r.co, depositPaid: r.paid, idsVerified: r.paid && (await stayIdsVerified(r.id).catch(() => false)), balancePaid: r.paid && (await balanceSettled(r.id)) }, now);
    if (tier === "in_house") return { tier, checkOut: r.co };
    if (tier === "booked" && best.tier === "not_guest") best = { tier, checkOut: r.co };
  }
  return best;
}

/**
 * What the owner needs next to the guest's words: the booking (or enquiry) behind this number.
 * First name, dates, party size, source, status and deposit state only: no IDs, no payment numbers.
 */
export async function bookingLine(phone: string): Promise<{ firstName: string | null; line: string | null; tier?: GuestTier }> {
  const found = await stayLine(phone);
  // Hermes and the owner's alert both see who this is, so contacts and Wi-Fi reach in-house guests only.
  const { tier, checkOut } = await tierForPhone(phone);
  return { ...found, tier, line: [found.line, tierLine(tier, checkOut)].filter(Boolean).join("\n") };
}

async function stayLine(phone: string): Promise<{ firstName: string | null; line: string | null }> {
  const { rows } = await pool.query<Row>(
    `SELECT b.id, b.guest_name, b.reference, b.check_in::text AS ci, b.check_out::text AS co, b.guests, b.source::text AS source, b.status::text AS status
       FROM bookings b
      WHERE b.id = (SELECT assigned_booking_id FROM wa_conversations WHERE phone = $1)
         OR b.id = (SELECT e.converted_booking_id FROM enquiries e WHERE right(regexp_replace(e.phone, '\\D', '', 'g'), 10) = right($1, 10) AND e.converted_booking_id IS NOT NULL ORDER BY e.created_at DESC LIMIT 1)
      ORDER BY b.created_at DESC LIMIT 1`,
    [phone],
  );
  const b = rows[0];
  if (b) {
    const deposit = await depositState(String(b.id)).catch(() => null);
    const parts = [
      `Booking ${b.reference ?? ""}`.trim(),
      `${b.ci} → ${b.co}`,
      b.guests ? `${b.guests} guests` : null,
      `${b.source}, ${b.status}`,
      deposit,
    ].filter(Boolean);
    return { firstName: String(b.guest_name ?? "").trim().split(/\s+/)[0] || null, line: parts.join(" · ") };
  }
  const { rows: enq } = await pool.query<Row>(
    `SELECT check_in::text AS ci, check_out::text AS co, adults, status::text AS status
       FROM enquiries WHERE right(regexp_replace(phone, '\\D', '', 'g'), 10) = right($1, 10) ORDER BY created_at DESC LIMIT 1`,
    [phone],
  );
  const e = enq[0];
  if (!e) return { firstName: null, line: "No booking or enquiry on this number yet" };
  return {
    firstName: null,
    line: ["Enquiry", e.ci ? `${e.ci} → ${e.co}` : "dates not given", e.adults ? `${e.adults} adults` : null, String(e.status)].filter(Boolean).join(" · "),
  };
}

/** The guest's unanswered messages in full (up to the last 5) and the booking context for the alert. */
export async function handoffContext(phone: string): Promise<{ firstName: string | null; stay: string | null; questions: string[]; attachments: number; tier?: GuestTier }> {
  const [msgs, booking] = await Promise.all([
    pool.query<{ body_text: string | null; direction: string; msg_type: string }>(
      `SELECT body_text, direction, msg_type FROM wa_inbound_messages WHERE phone = $1 ORDER BY created_at DESC LIMIT 12`,
      [phone],
    ),
    bookingLine(phone).catch(() => ({ firstName: null, line: null })),
  ]);
  const unanswered: string[] = [];
  let attachments = 0;
  for (const m of msgs.rows) {
    if (m.direction !== "inbound") break;
    if (m.body_text) unanswered.unshift(m.body_text);
    if (m.msg_type === "image" || m.msg_type === "document") attachments += 1;
  }
  return { firstName: booking.firstName, stay: booking.line, questions: unanswered.slice(-5), attachments, tier: "tier" in booking ? booking.tier : undefined };
}

/** Unanswered inbound IG messages (last 5) and sender label for a Telegram handoff alert. */
export async function igHandoffContext(igsid: string): Promise<{ label: string; questions: string[]; attachments: number }> {
  const [conv, msgs] = await Promise.all([
    pool.query<{ username: string | null; display_name: string | null }>(
      `SELECT username, display_name FROM ig_conversations WHERE igsid = $1`,
      [igsid],
    ),
    pool.query<{ body_text: string | null; direction: string; msg_type: string }>(
      `SELECT body_text, direction, msg_type FROM ig_messages WHERE igsid = $1 ORDER BY created_at DESC LIMIT 12`,
      [igsid],
    ),
  ]);
  const c = conv.rows[0];
  const label = c?.username
    ? `Instagram: @${c.username}${c.display_name ? ` (${c.display_name})` : ""}`
    : c?.display_name
      ? `Instagram: ${c.display_name}`
      : `Instagram: account ending ${igsid.slice(-4)}`;
  const unanswered: string[] = [];
  let attachments = 0;
  for (const m of msgs.rows) {
    if (m.direction !== "in") break;
    if (m.msg_type === "attachment") {
      attachments += 1;
      if (m.body_text && /[:\n]/.test(m.body_text)) unanswered.unshift(m.body_text);
    } else if (m.body_text) unanswered.unshift(m.body_text);
  }
  return { label, questions: unanswered.slice(-5), attachments };
}

/**
 * Has this number converted (booking, quote, advance, payment request or a conversation tied to a booking)?
 * Boolean only, so the WhatsApp agent can route the chat to Claude. Cancelled bookings and expired links still count.
 */
export async function guestHasConverted(phone: string): Promise<boolean> {
  const { rows } = await pool.query<{ converted: boolean }>(
    `SELECT (
       EXISTS (SELECT 1 FROM bookings b WHERE right(regexp_replace(coalesce(b.guest_phone, ''), '\\D', '', 'g'), 10) = right($1, 10))
       OR EXISTS (SELECT 1 FROM enquiries e WHERE right(regexp_replace(e.phone, '\\D', '', 'g'), 10) = right($1, 10)
                  AND (e.status = 'converted' OR e.converted_booking_id IS NOT NULL OR e.advance_paid_at IS NOT NULL
                       OR e.quote_sent_at IS NOT NULL OR EXISTS (SELECT 1 FROM payment_requests p WHERE p.enquiry_id = e.id)))
       OR EXISTS (SELECT 1 FROM wa_conversations c WHERE c.phone = $1 AND c.assigned_booking_id IS NOT NULL)
       OR EXISTS (SELECT 1 FROM whatsapp_messages m WHERE right(regexp_replace(m.to_phone, '\\D', '', 'g'), 10) = right($1, 10))
     ) AS converted`,
    [phone],
  );
  return rows[0]?.converted === true;
}
