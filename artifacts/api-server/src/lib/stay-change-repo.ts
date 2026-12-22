import { pool } from "@workspace/db";

import type { StayChangeStatus } from "./stay-change-rules";

/** One row per guest change request from Hermes. Raw SQL and its own table, created at boot. */
export const STAY_CHANGES_SQL = `CREATE TABLE IF NOT EXISTS stay_change_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id      uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  phone           text NOT NULL,
  old_check_in    date NOT NULL,
  old_check_out   date NOT NULL,
  new_check_in    date NOT NULL,
  new_check_out   date NOT NULL,
  new_guests      integer NOT NULL,
  new_pets        integer NOT NULL,
  quoted_paise    integer NOT NULL,
  quote           jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'pending',
  link_id         text,
  link_url        text,
  payment_id      text,
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz,
  applied_at      timestamptz
);
CREATE INDEX IF NOT EXISTS stay_change_requests_booking_idx ON stay_change_requests (booking_id);
CREATE INDEX IF NOT EXISTS stay_change_requests_open_idx ON stay_change_requests (status) WHERE status IN ('pending', 'link_sent');`;

export async function ensureStayChangesTable(): Promise<void> {
  await pool.query(STAY_CHANGES_SQL);
}

export type StayChangeRow = {
  id: string;
  bookingId: string;
  phone: string;
  oldCheckIn: string;
  oldCheckOut: string;
  newCheckIn: string;
  newCheckOut: string;
  newGuests: number;
  newPets: number;
  quotedPaise: number;
  quote: Record<string, unknown>;
  status: StayChangeStatus;
  linkId: string | null;
  linkUrl: string | null;
  paymentId: string | null;
  createdAt: Date;
  decidedAt: Date | null;
};

const COLUMNS = `id, booking_id AS "bookingId", phone, old_check_in::text AS "oldCheckIn", old_check_out::text AS "oldCheckOut",
  new_check_in::text AS "newCheckIn", new_check_out::text AS "newCheckOut", new_guests AS "newGuests", new_pets AS "newPets",
  quoted_paise AS "quotedPaise", quote, status, link_id AS "linkId", link_url AS "linkUrl", payment_id AS "paymentId",
  created_at AS "createdAt", decided_at AS "decidedAt"`;

/** A new request, or the same open one again (a guest asking twice gets one card). */
export async function createOrReuseStayChange(input: Omit<StayChangeRow, "id" | "status" | "linkId" | "linkUrl" | "paymentId" | "createdAt" | "decidedAt">): Promise<{ row: StayChangeRow; created: boolean }> {
  await ensureStayChangesTable();
  const same = await pool.query<StayChangeRow>(
    `SELECT ${COLUMNS} FROM stay_change_requests
      WHERE booking_id = $1 AND status IN ('pending', 'link_sent')
        AND new_check_in = $2 AND new_check_out = $3 AND new_guests = $4 AND new_pets = $5
        AND COALESCE((quote->>'heaterDays')::int, 0) = $6
      ORDER BY created_at DESC LIMIT 1`,
    [input.bookingId, input.newCheckIn, input.newCheckOut, input.newGuests, input.newPets, Number(input.quote["heaterDays"] ?? 0)],
  );
  if (same.rows[0]) return { row: same.rows[0], created: false };
  const { rows } = await pool.query<StayChangeRow>(
    `INSERT INTO stay_change_requests (booking_id, phone, old_check_in, old_check_out, new_check_in, new_check_out, new_guests, new_pets, quoted_paise, quote)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${COLUMNS}`,
    [input.bookingId, input.phone, input.oldCheckIn, input.oldCheckOut, input.newCheckIn, input.newCheckOut, input.newGuests, input.newPets, input.quotedPaise, JSON.stringify(input.quote)],
  );
  return { row: rows[0]!, created: true };
}

export async function getStayChange(id: string): Promise<StayChangeRow | null> {
  await ensureStayChangesTable();
  const { rows } = await pool.query<StayChangeRow>(`SELECT ${COLUMNS} FROM stay_change_requests WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

/** Moves a request on from `from`, once: a double tap or a second cron run changes nothing. */
export async function claimStayChange(id: string, from: StayChangeStatus, to: StayChangeStatus, fields: { linkId?: string; linkUrl?: string; paymentId?: string; error?: string } = {}): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE stay_change_requests
        SET status = $3,
            link_id = COALESCE($4, link_id), link_url = COALESCE($5, link_url), payment_id = COALESCE($6, payment_id), error = COALESCE($7, error),
            decided_at = CASE WHEN $2 = 'pending' THEN now() ELSE decided_at END,
            applied_at = CASE WHEN $3 = 'applied' THEN now() ELSE applied_at END
      WHERE id = $1 AND status = $2`,
    [id, from, to, fields.linkId ?? null, fields.linkUrl ?? null, fields.paymentId ?? null, fields.error ?? null],
  );
  return (rowCount ?? 0) > 0;
}

export async function openStayChanges(): Promise<StayChangeRow[]> {
  await ensureStayChangesTable();
  const { rows } = await pool.query<StayChangeRow>(`SELECT ${COLUMNS} FROM stay_change_requests WHERE status IN ('pending', 'link_sent') ORDER BY created_at`);
  return rows;
}
