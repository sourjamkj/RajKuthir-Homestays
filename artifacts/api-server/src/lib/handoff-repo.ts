import { pool } from "@workspace/db";
import { newTicketCode } from "./handoff-rules";

const MIGRATION = `
CREATE TABLE IF NOT EXISTS wa_handoff_tickets (
  code text PRIMARY KEY,
  phone text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  replied_at timestamptz
);
CREATE INDEX IF NOT EXISTS wa_handoff_tickets_phone_idx ON wa_handoff_tickets (phone, created_at DESC);
`;
let migrated = false;
async function ensure(): Promise<void> {
  if (migrated) return;
  await pool.query(MIGRATION);
  migrated = true;
}

/** Re-uses the guest's ticket from the last hour, so a repeat alert points at the same code. */
export async function ticketForPhone(phone: string): Promise<string> {
  await ensure();
  const found = await pool.query<{ code: string }>(
    `SELECT code FROM wa_handoff_tickets WHERE phone = $1 AND created_at > now() - interval '1 hour' ORDER BY created_at DESC LIMIT 1`,
    [phone],
  );
  if (found.rows[0]) return found.rows[0].code;
  const code = newTicketCode();
  await pool.query(`INSERT INTO wa_handoff_tickets (code, phone) VALUES ($1, $2)`, [code, phone]);
  return code;
}

export async function ticketPhone(code: string): Promise<string | null> {
  await ensure();
  const { rows } = await pool.query<{ phone: string }>(`SELECT phone FROM wa_handoff_tickets WHERE code = $1`, [code]);
  return rows[0]?.phone ?? null;
}

export async function markTicketReplied(code: string): Promise<void> {
  await pool.query(`UPDATE wa_handoff_tickets SET replied_at = now() WHERE code = $1`, [code]);
}

/** The guest's name and stay for the alert (first name and dates only: no IDs, no payments). */
export async function handoffContext(phone: string): Promise<{ firstName: string | null; stay: string | null; questions: string[] }> {
  const [msgs, booking] = await Promise.all([
    pool.query<{ body_text: string | null; direction: string }>(
      `SELECT body_text, direction FROM wa_inbound_messages WHERE phone = $1 ORDER BY created_at DESC LIMIT 12`,
      [phone],
    ),
    pool
      .query<{ guest_name: string | null; check_in: string; check_out: string }>(
        `SELECT b.guest_name, b.check_in::text, b.check_out::text FROM wa_conversations c JOIN bookings b ON b.id = c.assigned_booking_id WHERE c.phone = $1`,
        [phone],
      )
      .catch(() => ({ rows: [] as Array<{ guest_name: string | null; check_in: string; check_out: string }> })),
  ]);
  const unanswered: string[] = [];
  for (const m of msgs.rows) {
    if (m.direction !== "inbound") break;
    if (m.body_text) unanswered.unshift(m.body_text);
  }
  const b = booking.rows[0];
  return {
    firstName: b?.guest_name?.trim().split(/\s+/)[0] ?? null,
    stay: b ? `stay ${b.check_in} → ${b.check_out}` : null,
    questions: unanswered.slice(-3),
  };
}
