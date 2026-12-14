import { pool } from "@workspace/db";

import { todayInIndia } from "./guest-lookup";

export type ChatStay = { bookingId: string; guestName: string | null; reference: string | null; checkIn: string; phone: string | null };

/**
 * The stay a WhatsApp number is writing about: the chat's linked booking first, else the
 * confirmed stay on that number (last 10 digits) that is current or starts within 60 days,
 * nearest first. Null when the number has none.
 */
export async function stayForPhone(phone: string): Promise<ChatStay | null> {
  const tail = phone.replace(/\D/g, "").slice(-10);
  if (tail.length !== 10) return null;
  const { rows } = await pool.query<ChatStay>(
    `SELECT b.id AS "bookingId", b.guest_name AS "guestName", b.reference, b.check_in::text AS "checkIn", b.guest_phone AS phone
       FROM bookings b
      WHERE b.status = 'confirmed' AND b.check_out >= $2::date AND b.check_in <= $2::date + 60
        AND (b.id = (SELECT assigned_booking_id FROM wa_conversations WHERE phone = $1)
             OR regexp_replace(COALESCE(b.guest_phone, ''), '\\D', '', 'g') LIKE '%' || $3)
      ORDER BY (b.id = (SELECT assigned_booking_id FROM wa_conversations WHERE phone = $1)) DESC NULLS LAST, b.check_in
      LIMIT 1`,
    [phone, todayInIndia(), tail],
  );
  return rows[0] ?? null;
}
