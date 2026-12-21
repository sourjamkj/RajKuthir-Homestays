import { pool } from "@workspace/db";

import { logger } from "./logger";
import { editLines, editVia, type EditLine, type EditVia, type RawChanges } from "./booking-edits-rules";

/**
 * Every change to a booking is recorded by a trigger on `bookings`, whatever path made it: the console,
 * the owner app, Claude's tools, the channel and mail syncs. A save that names who made it sets
 * rk.edit_via for its own transaction; anything else is recorded as "site". Additive and idempotent.
 */
const MIGRATION = `
CREATE TABLE IF NOT EXISTS booking_edits (
  id         bigserial PRIMARY KEY,
  booking_id uuid NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  via        text NOT NULL DEFAULT 'site',
  changes    jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS booking_edits_booking_idx ON booking_edits (booking_id, at);

CREATE OR REPLACE FUNCTION rk_record_booking_edit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
  diff jsonb := '{}'::jsonb;
  k text;
BEGIN
  FOR k IN SELECT jsonb_object_keys(n) LOOP
    IF k NOT IN ('updated_at', 'created_at') AND (o -> k) IS DISTINCT FROM (n -> k) THEN
      diff := diff || jsonb_build_object(k, jsonb_build_object('from', o -> k, 'to', n -> k));
    END IF;
  END LOOP;
  IF diff <> '{}'::jsonb THEN
    INSERT INTO booking_edits (booking_id, via, changes)
    VALUES (NEW.id, COALESCE(NULLIF(current_setting('rk.edit_via', true), ''), 'site'), diff);
  END IF;
  RETURN NEW;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'booking_edits_trg' AND tgrelid = 'bookings'::regclass) THEN
    CREATE TRIGGER booking_edits_trg AFTER UPDATE ON bookings FOR EACH ROW EXECUTE FUNCTION rk_record_booking_edit();
  END IF;
END $$;
`;

let ready: Promise<void> | null = null;

export function ensureBookingEditsTable(): Promise<void> {
  ready ??= pool
    .query(MIGRATION)
    .then(() => undefined)
    .catch((error) => {
      ready = null;
      logger.error({ err: error }, "Could not set up the booking edit history");
    });
  return ready;
}

export type BookingEditView = { at: string; via: EditVia; lines: EditLine[] };

/** A booking's edits, newest first. */
export async function listBookingEdits(bookingId: string, limit = 50): Promise<BookingEditView[]> {
  await ensureBookingEditsTable();
  const { rows } = await pool.query<{ at: Date; via: string; changes: RawChanges }>(
    "SELECT at, via, changes FROM booking_edits WHERE booking_id = $1 ORDER BY at DESC, id DESC LIMIT $2",
    [bookingId, Math.max(1, Math.min(200, limit))],
  );
  return rows.map((r) => ({ at: new Date(r.at).toISOString(), via: editVia(r.via), lines: editLines(r.changes) }));
}
