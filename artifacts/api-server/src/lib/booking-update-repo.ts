import { pool } from "@workspace/db";
import { pdfText } from "./pdf-text";
import { parseBookingComPdfText } from "./mail-parsers/bookingcom-pdf";
import { askClaudeAbout } from "./id-reader";
import { updateBooking } from "./ledger-repo";
import { logger } from "./logger";
import { withoutTestStays } from "./test-stay-filter";
import {
  BOOKING_READ_SCHEMA,
  describeChanges,
  normalizeRead,
  patchOf,
  planBookingUpdate,
  readPrompt,
  referencesIn,
  type BookingRead,
  type Change,
  type CurrentBooking,
} from "./booking-update-rules";

const MIGRATION = `
CREATE TABLE IF NOT EXISTS ryan_booking_updates (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id uuid NOT NULL,
  changes    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at    timestamptz,
  outcome    text
);`;

let ready: Promise<void> | null = null;
export function ensureRyanBookingUpdatesTable(): Promise<void> {
  ready ??= pool
    .query(MIGRATION)
    .then(() => undefined)
    .catch((error) => {
      ready = null;
      logger.error({ err: error }, "Could not create ryan_booking_updates");
    });
  return ready;
}

export type IncomingFile = { mimeType: string; fileData: Buffer };

/** A Booking.com printout is read by the site's own parser first; anything else goes to the model. */
async function readBooking(text: string, files: IncomingFile[], today: string): Promise<BookingRead | null> {
  if (files.length === 1 && files[0]!.mimeType === "application/pdf") {
    const parsed = parseBookingComPdfText(pdfText(files[0]!.fileData));
    if (parsed) {
      return {
        channel: "bookingCom",
        channelRef: parsed.externalRef,
        rkReference: null,
        guestName: parsed.guestName,
        checkIn: parsed.checkIn,
        checkOut: parsed.checkOut,
        guests: parsed.guests,
        grossPaise: parsed.grossPaise,
        commissionPaise: parsed.commissionPaise,
        payoutPaise: null,
        cancelled: parsed.cancelled,
      };
    }
  }
  const raw = await askClaudeAbout(
    files.map((f, i) => ({ filename: `file-${i + 1}`, mimeType: f.mimeType, fileData: f.fileData })),
    readPrompt(text, today),
    BOOKING_READ_SCHEMA,
    "Reading a booking update for Ryan",
  );
  return normalizeRead(raw);
}

type Row = CurrentBooking & { id: string; reference: string | null };

const SELECT = `SELECT id, reference, source::text AS source, status::text AS status, guest_name AS "guestName",
  check_in::text AS "checkIn", check_out::text AS "checkOut", guests, gross_paise AS "grossPaise",
  commission_paise AS "commissionPaise", received_paise AS "receivedPaise" FROM bookings`;

export type Preview =
  | { ok: true; id: string; reference: string | null; guestName: string | null; source: string; lines: string[] }
  | { ok: false; error: string };

export async function previewBookingUpdate(text: string, files: IncomingFile[], today: string): Promise<Preview> {
  const read = await readBooking(text, files, today);
  if (!read) return { ok: false, error: "Could not read that. Send a clearer file, or type the change with the RK reference." };
  const refs = [...new Set([read.rkReference, read.channelRef, ...referencesIn(text)].filter((r): r is string => !!r).map((r) => r.toUpperCase()))];
  if (!refs.length) return { ok: false, error: "No booking ID or RK reference found. Add it after /booking, e.g. /booking RK-26DEC-A9JDH 4 guests." };
  const { rows } = await pool.query<Row>(
    `${SELECT} WHERE upper(reference) = ANY($1) OR upper(external_ref) = ANY($1)
      ORDER BY (status = 'confirmed') DESC, check_in DESC LIMIT 3`,
    [refs],
  );
  const live = rows.filter((r) => r.status === "confirmed");
  if (!rows.length) return { ok: false, error: `No stay has the booking ID ${refs.join(" or ")}.` };
  if (live.length > 1) return { ok: false, error: "Two stays match. Add the RK reference after /booking." };
  const stay = live[0] ?? rows[0]!;
  const { changes, problem } = planBookingUpdate(stay, read);
  if (problem) return { ok: false, error: problem };

  await ensureRyanBookingUpdatesTable();
  const { rows: saved } = await pool.query<{ id: string }>(
    `INSERT INTO ryan_booking_updates (booking_id, changes) VALUES ($1, $2) RETURNING id`,
    [stay.id, JSON.stringify(changes)],
  );
  return { ok: true, id: saved[0]!.id, reference: stay.reference, guestName: stay.guestName, source: stay.source, lines: describeChanges(changes) };
}

export type ApplyResult = { ok: true; reference: string | null; lines: string[] } | { ok: false; error: string };

/** Save: once, within a day, and only while the stay still shows every "before" value. */
export async function applyBookingUpdate(id: string, save: boolean): Promise<ApplyResult> {
  await ensureRyanBookingUpdatesTable();
  const { rows: claimed } = await pool.query<{ booking_id: string; changes: Change[] }>(
    `UPDATE ryan_booking_updates SET done_at = now(), outcome = $2
      WHERE id = $1 AND done_at IS NULL AND created_at > now() - interval '1 day'
      RETURNING booking_id, changes`,
    [id, save ? "saving" : "cancelled"],
  );
  const proposal = claimed[0];
  if (!proposal) return { ok: false, error: "That update was already saved or cancelled, or is over a day old. Send the file again." };
  if (!save) return { ok: true, reference: null, lines: [] };

  const finish = (outcome: string) => pool.query(`UPDATE ryan_booking_updates SET outcome = $2 WHERE id = $1`, [id, outcome]);
  const { rows } = await pool.query<Row>(`${SELECT} WHERE id = $1`, [proposal.booking_id]);
  const stay = rows[0];
  if (!stay || stay.status === "cancelled") {
    await finish("stay gone or cancelled");
    return { ok: false, error: "That stay is gone or cancelled. Nothing was changed." };
  }
  const moved = proposal.changes.filter((c) => (stay[c.field] ?? null) !== c.before);
  if (moved.length) {
    await finish("stay changed since");
    return { ok: false, error: "The stay changed since this was read. Nothing was changed; send the file again." };
  }
  const patch = patchOf(proposal.changes);
  if (patch.checkIn !== undefined || patch.checkOut !== undefined) {
    const checkIn = String(patch.checkIn ?? stay.checkIn);
    const checkOut = String(patch.checkOut ?? stay.checkOut);
    const { rows } = await pool.query<{ id: string; reference: string | null }>(
      `SELECT id, reference FROM bookings WHERE status = 'confirmed' AND id <> $1 AND check_in < $3::date AND check_out > $2::date`,
      [stay.id, checkIn, checkOut],
    );
    const clash = (await withoutTestStays(rows)).slice(0, 3);
    if (clash.length) {
      await finish("dates clash");
      return { ok: false, error: `Those dates clash with ${clash.map((c) => c.reference ?? "another stay").join(", ")}. Nothing was changed.` };
    }
  }
  await updateBooking(stay.id, patch as Parameters<typeof updateBooking>[1], "Ryan");
  await finish("saved");
  logger.info({ bookingId: stay.id, fields: Object.keys(patch) }, "Booking updated from Agent Ryan");
  return { ok: true, reference: stay.reference, lines: describeChanges(proposal.changes) };
}
