import { desc, sql } from "drizzle-orm";
import { db, bookings } from "@workspace/db";

/**
 * Looking a guest up by the reservation number on their confirmation.
 *
 * The reference is unique, but it is NOT a secret — it travels in confirmation
 * emails, OTA dashboards and forwarded screenshots. Two things keep that from
 * mattering:
 *
 *  1. The pack stops resolving after check-out (see `todayInIndia` below), so a
 *     reference from an old stay opens nothing.
 *  2. The route rate-limits attempts per IP, so the reference space cannot be
 *     walked.
 *
 * The people who typically see a booking confirmation are the guest's own
 * travelling party — which is exactly who the arrival pack is for.
 */

export type GuestBooking = {
  reference: string;
  guestName: string | null;
  checkIn: string;
  checkOut: string;
  guests: number | null;
  source: string;
};

export type LookupResult =
  | { ok: true; booking: GuestBooking; bookingId: string; phoneOnFile: boolean }
  | {
      ok: false;
      reason: "not_found" | "ended" | "cancelled" | "phone_mismatch";
    };

/**
 * Last ten digits, which is how an Indian mobile is identified whatever the
 * caller wrote around it: +91, 0091, a leading 0, spaces, dashes. Mirrors
 * normalisePhone() in the contacts schema.
 */
export function normalisePhone(raw: string | null | undefined): string | null {
  const digits = (raw ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

/**
 * Strips everything that is not a letter or digit and upper-cases the rest, so
 * "hm abc-1234", "HMABC1234" and "HM-ABC 1234" are the same reference. Applied
 * identically to the stored value in SQL below.
 */
export function normaliseReference(raw: string): string {
  return raw.replace(/[^a-z0-9]/gi, "").toUpperCase();
}

/**
 * Today's date in the house's own timezone. The server runs in UTC, and
 * between midnight and 05:30 IST a UTC date is still on the previous day —
 * which would quietly extend every stay by a few hours. Cheap to get right.
 */
export function todayInIndia(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * The booking reference behind a confirmation / invoice number, or null.
 * guest_invoices is created by invoices.ts at boot; if it is missing, this is
 * simply not a confirmation number.
 */
async function referenceForConfirmationNumber(raw: string): Promise<string | null> {
  const wanted = normaliseReference(raw);
  if (!/^RK\d{8,}$/.test(wanted)) return null;
  try {
    const result = await db.execute<{ reference: string | null }>(sql`
      SELECT b.reference
        FROM guest_invoices gi
        JOIN bookings b ON b.id = gi.booking_id
       WHERE upper(regexp_replace(gi.number, '[^A-Za-z0-9]', '', 'g')) = ${wanted}
       LIMIT 1`);
    return result.rows[0]?.reference ?? null;
  } catch {
    return null;
  }
}

/** Minimum length worth a database round-trip. */
export const MIN_REFERENCE_LENGTH = 4;

/**
 * Reference plus mobile number.
 *
 * The phone is a second factor, but only where there is one to check against.
 * A booking saved without a number cannot verify one, and refusing those would
 * lock out real guests over a gap in our own records rather than anything they
 * did — so the reference alone opens those. Every booking that DOES carry a
 * number is properly two-factor, which is all of them going forward.
 */
export async function lookupBooking(
  rawReference: string,
  rawPhone?: string | null,
  today = todayInIndia(),
  // The Cafe Soi order page (owner, 30 Nov 2026): the booking ID alone opens it, and
  // OTA guests only know the channel's number, so it may also match externalRef.
  options: { checkPhone?: boolean; channelRef?: boolean } = {},
): Promise<LookupResult> {
  const { checkPhone = true, channelRef = false } = options;
  const reference = normaliseReference(rawReference);

  if (reference.length < MIN_REFERENCE_LENGTH) {
    return { ok: false, reason: "not_found" };
  }

  // Same normalisation on the stored column: the owner may have typed the
  // reference with spaces or dashes when entering an offline booking.
  //
  // This must be `reference`, not `externalRef`. externalRef is the
  // CHANNEL's own reservation number (MakeMyTrip's booking id, etc.) — see
  // the schema comment in bookings.ts. `reference` is Raj Kuthir's own
  // RK-17SEP-7K4MQ code, which is the one ever sent to a guest and the one
  // this form asks for. Querying externalRef here meant no RK- reference
  // could ever match, for any booking.
  const normalisedColumn = sql`upper(regexp_replace(${bookings.reference}, '[^A-Za-z0-9]', '', 'g'))`;

  const byReference = (wanted: string) => db
    .select({
      id: bookings.id,
      reference: bookings.reference,
      guestName: bookings.guestName,
      guestPhone: bookings.guestPhone,
      checkIn: bookings.checkIn,
      checkOut: bookings.checkOut,
      guests: bookings.guests,
      source: bookings.source,
      status: bookings.status,
    })
    .from(bookings)
    .where(sql`${normalisedColumn} = ${wanted}`)
    // Latest stay first, so a repeat guest reusing a reference gets the
    // current one rather than a stay from two years ago.
    .orderBy(desc(bookings.checkOut))
    .limit(5);

  let rows = await byReference(reference);

  // Guests were told their confirmation number (RK/2026-27/0007, the number
  // the invoice will carry) was their "booking reference": the confirmation
  // email said so and the PDF printed it as "Ref:". It is on their paperwork
  // and it is unique to their booking, so it opens the pack too — the
  // phone check below applies exactly as it does to an RK- reference.
  if (rows.length === 0) {
    const reference = await referenceForConfirmationNumber(rawReference);
    if (reference) rows = await byReference(normaliseReference(reference));
  }

  if (rows.length === 0 && channelRef) {
    rows = await db
      .select({
        id: bookings.id,
        reference: bookings.reference,
        guestName: bookings.guestName,
        guestPhone: bookings.guestPhone,
        checkIn: bookings.checkIn,
        checkOut: bookings.checkOut,
        guests: bookings.guests,
        source: bookings.source,
        status: bookings.status,
      })
      .from(bookings)
      .where(sql`upper(regexp_replace(${bookings.externalRef}, '[^A-Za-z0-9]', '', 'g')) = ${reference}`)
      .orderBy(desc(bookings.checkOut))
      .limit(5);
  }

  if (rows.length === 0) return { ok: false, reason: "not_found" };

  const live = rows.filter((row) => row.status !== "cancelled");
  if (live.length === 0) return { ok: false, reason: "cancelled" };

  // Valid through the check-out day itself: the guest is still in the house on
  // the morning they leave, and that is exactly when they want the caretaker's
  // number. `checkOut` is exclusive everywhere else in this codebase, so this
  // is deliberately one day more generous than a half-open comparison.
  const current = live.find((row) => today <= row.checkOut);
  if (!current) return { ok: false, reason: "ended" };

  const onFile = normalisePhone(current.guestPhone);

  if (checkPhone && onFile !== null && onFile !== normalisePhone(rawPhone)) {
    return { ok: false, reason: "phone_mismatch" };
  }

  return {
    ok: true,
    bookingId: current.id,
    phoneOnFile: onFile !== null,
    booking: {
      reference: current.reference ?? reference,
      guestName: current.guestName,
      checkIn: current.checkIn,
      checkOut: current.checkOut,
      guests: current.guests,
      source: current.source,
    },
  };
}
