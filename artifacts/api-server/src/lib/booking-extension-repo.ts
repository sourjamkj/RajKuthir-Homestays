import { and, asc, desc, eq, gte, lte, notInArray } from "drizzle-orm";
import { bookingExtensions, bookings, db, pool, type Booking } from "@workspace/db";

import { ensureBookingChargesTable } from "./booking-charges-repo";
import { clashesWith, isNotMigrated } from "./book-pay-rules";
import { pgStartStore, readTakenRanges } from "./book-pay-repo";
import {
  addDays,
  addedRanges,
  extensionNote,
  extensionProblem,
  freeNightsAfter,
  freeNightsBefore,
  priceExtension,
  undoPlan,
  type ExtensionQuote,
  type Party,
  type Stay,
} from "./booking-extension-rules";
import type { MergedEvent } from "./calendar-bookings";
import { collabStayOf } from "./coupons-repo";
import { todayInIndia } from "./guest-lookup";
import { scheduleMessagesNow } from "./ledger-repo";
import { logger } from "./logger";
import { getRatePlan, minimumStay, stayNightPrices } from "./rates-repo";

/** Additive and idempotent, run at boot with the other tables. */
export const BOOKING_EXTENSIONS_SQL = `CREATE TABLE IF NOT EXISTS booking_extensions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id    uuid NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  old_check_in  date NOT NULL,
  old_check_out date NOT NULL,
  new_check_in  date NOT NULL,
  new_check_out date NOT NULL,
  amount_paise  integer NOT NULL,
  quoted_paise  integer NOT NULL,
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS booking_extensions_booking_idx ON booking_extensions (booking_id);
ALTER TABLE booking_extensions ADD COLUMN IF NOT EXISTS old_guests integer;
ALTER TABLE booking_extensions ADD COLUMN IF NOT EXISTS new_guests integer;
ALTER TABLE booking_extensions ADD COLUMN IF NOT EXISTS old_pets integer;
ALTER TABLE booking_extensions ADD COLUMN IF NOT EXISTS new_pets integer;`;

export async function ensureBookingExtensionsTable(): Promise<void> {
  await pool.query(BOOKING_EXTENSIONS_SQL);
}

/** How far ahead the dashboard lists stays that could be extended. */
const LOOKAHEAD_DAYS = 60;

export type ExtendableStay = {
  id: string;
  reference: string | null;
  source: Booking["source"];
  guestName: string | null;
  checkIn: string;
  checkOut: string;
  guests: number | null;
  pets: number | null;
  grossPaise: number | null;
  receivedPaise: number | null;
  /** Free nights straight before check-in (0 once the stay has begun). */
  freeBefore: number;
  /** Free nights straight after check-out. */
  freeAfter: number;
  /** The latest Change a stay on this booking, which Undo takes back; null when there is none. */
  lastChange: { amountPaise: number; at: string; note: string | null } | null;
};

/** Current and upcoming confirmed stays: any can take more guests or pets, and free nights next to them. */
export async function listExtendable(now = new Date()): Promise<ExtendableStay[]> {
  const today = todayInIndia(now);
  const [rows, taken] = await Promise.all([
    db
      .select()
      .from(bookings)
      .where(
        and(
          eq(bookings.status, "confirmed"),
          gte(bookings.checkOut, today),
          lte(bookings.checkIn, addDays(today, LOOKAHEAD_DAYS)),
        ),
      )
      .orderBy(asc(bookings.checkIn)),
    readTakenRanges(now),
  ]);
  const last = await lastChanges(rows.map((b) => b.id));

  return rows
    .map((b) => ({
      id: b.id,
      reference: b.reference,
      source: b.source,
      guestName: b.guestName,
      checkIn: b.checkIn,
      checkOut: b.checkOut,
      guests: b.guests,
      pets: b.pets,
      grossPaise: b.grossPaise,
      receivedPaise: b.receivedPaise,
      freeBefore: b.checkIn > today ? freeNightsBefore(b.checkIn, taken, today) : 0,
      freeAfter: freeNightsAfter(b.checkOut, taken),
      lastChange: last.get(b.id) ?? null,
    }));
}

/** The latest change of each stay. Never throws: no table yet means none. */
async function lastChanges(bookingIds: string[]): Promise<Map<string, ExtendableStay["lastChange"]>> {
  const out = new Map<string, ExtendableStay["lastChange"]>();
  if (bookingIds.length === 0) return out;
  try {
    const { rows } = await pool.query<{ booking_id: string; amount_paise: number; created_at: Date; note: string | null }>(
      `SELECT DISTINCT ON (booking_id) booking_id, amount_paise, created_at, note
         FROM booking_extensions WHERE booking_id = ANY($1::uuid[])
        ORDER BY booking_id, created_at DESC`,
      [bookingIds],
    );
    for (const r of rows) out.set(r.booking_id, { amountPaise: r.amount_paise, at: new Date(r.created_at).toISOString(), note: r.note });
  } catch (error) {
    if (!isNotMigrated(error)) logger.error({ err: error }, "Could not read the latest stay changes; treating as none");
  }
  return out;
}

/**
 * Takes back the latest Change a stay on a booking: puts the old dates, party
 * and total back when the booking still shows the change, and removes the
 * recorded extra either way, so the guest is no longer shown as owing it.
 * Refused once the guest has paid anything directly since the change.
 */
export async function undoLastExtension(bookingId: string, now = new Date()) {
  // Undo only cares about money paid towards stay changes, not towards separate charges.
  const paid = await directExtrasFor(bookingId, { charges: false });
  type UndoResult = { error: string; status: number } | { restored: boolean; amountPaise: number };
  const result = await pgStartStore.withLock(async (tx): Promise<UndoResult> => {
    const [booking] = await tx.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
    if (!booking) return { error: "No booking has that id.", status: 404 };
    const [change] = await tx
      .select()
      .from(bookingExtensions)
      .where(eq(bookingExtensions.bookingId, bookingId))
      .orderBy(desc(bookingExtensions.createdAt))
      .limit(1);
    if (!change) return { error: "This stay has no change to undo.", status: 404 };
    const plan = undoPlan(booking, change, paid.paidPaise);
    if (!plan.ok) return { error: plan.reason, status: 409 };
    const note = `Change of ${change.createdAt.toISOString().slice(0, 10)} (${Math.round(change.amountPaise / 100).toLocaleString("en-IN")} rupees) undone ${todayInIndia(now)}`;
    await tx
      .update(bookings)
      .set({ ...(plan.restore ?? {}), note: [booking.note, note].filter(Boolean).join(" · "), updatedAt: now })
      .where(eq(bookings.id, bookingId));
    await tx.delete(bookingExtensions).where(eq(bookingExtensions.id, change.id));
    return { restored: plan.restore !== null, amountPaise: change.amountPaise };
  });
  if (!("error" in result) && result.restored) scheduleMessagesNow();
  return result;
}

type Loaded = { booking: Booking; quote: ExtensionQuote };

type Executor = Pick<typeof db, "select">;

export type Change = Stay & Partial<Party>;

async function priceFor(booking: Booking, next: Change, extraGuestNightPaise?: number): Promise<ExtensionQuote> {
  const plan = await getRatePlan();
  return priceExtension(
    booking,
    next,
    {
      nightPrices: (nights, guests) => stayNightPrices(plan, nights, guests),
      minimumStay: (nights) => minimumStay(plan, nights),
    },
    extraGuestNightPaise,
  );
}

async function check(
  executor: Executor,
  bookingId: string,
  next: Change,
  taken: Array<{ startDate: string; endDate: string }>,
  now: Date,
  options: { chargeOnly?: boolean; extraGuestNightPaise?: number } = {},
): Promise<Loaded | { error: string; status: number }> {
  const [booking] = await executor.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  if (!booking) return { error: "No booking has that id.", status: 404 };
  if (booking.status !== "confirmed") return { error: "Only a confirmed booking can be changed.", status: 409 };
  const problem = extensionProblem(booking, next, todayInIndia(now), options.chargeOnly);
  if (problem) return { error: problem, status: 400 };
  // A held stay change of this same booking (its paid link being applied now) never blocks itself.
  const others = taken.filter((r) => (r as { bookingId?: string }).bookingId !== booking.id);
  for (const range of addedRanges(booking, next)) {
    const clash = clashesWith(range, others);
    if (clash) return { error: `Those nights are no longer free (${clash.startDate} to ${clash.endDate} is taken).`, status: 409 };
  }
  // Added guests are free on a creator's free-code stay (owner, 27 Dec 2026: "Free for creators"); the owner's own rate still wins.
  const guestRate = options.extraGuestNightPaise ?? ((await collabStayOf(booking.reference))?.free ? 0 : undefined);
  const quote = await priceFor(booking, next, guestRate);
  if (!quote.ok) return { error: quote.reason, status: 400 };
  return { booking, quote };
}

/** The price of the change, checked against what is free now. Changes nothing. */
export async function quoteExtension(
  bookingId: string,
  next: Change,
  options: { chargeOnly?: boolean; extraGuestNightPaise?: number } = {},
  now = new Date(),
) {
  return check(db, bookingId, next, await readTakenRanges(now), now, options);
}

/**
 * Extends the stay. Runs under the same lock as a website booking hold, and
 * re-checks the added nights inside it, so a guest paying on the site at the
 * same moment can never be handed the same nights. `expected` is the stay the
 * owner was looking at: if the booking changed since, nothing is saved.
 */
export async function confirmExtension(input: {
  bookingId: string;
  expected: Stay;
  next: Change;
  /** The owner's amount in paise; the suggested price when absent. */
  amountPaise?: number;
  /** The owner's rate for each added guest per night, when they changed it. */
  extraGuestNightPaise?: number;
  /** What the change is for, in the owner's words (goes in the note). */
  what?: string;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const result = await pgStartStore.withLock(async (tx) => {
    const taken = await pgStartStore.takenRanges(tx, now);
    const chargeOnly = (input.amountPaise ?? 0) > 0;
    const loaded = await check(tx, input.bookingId, input.next, taken, now, { chargeOnly, extraGuestNightPaise: input.extraGuestNightPaise });
    if ("error" in loaded) return loaded;
    const { booking, quote } = loaded;
    if (!quote.ok) return { error: quote.reason, status: 400 };
    if (booking.checkIn !== input.expected.checkIn || booking.checkOut !== input.expected.checkOut) {
      return { error: "This booking's dates changed since you opened it. Close and open Change again.", status: 409 };
    }
    const amountPaise = input.amountPaise ?? quote.totalPaise;
    const note = extensionNote(booking, input.next, amountPaise, todayInIndia(now), input.what);
    const guests = input.next.guests ?? booking.guests;
    const pets = input.next.pets ?? booking.pets;
    const [updated] = await tx
      .update(bookings)
      .set({
        checkIn: input.next.checkIn,
        checkOut: input.next.checkOut,
        guests,
        pets,
        // Unknown stays unknown (an OTA booking not yet filled in); the note and the extension row keep the amount.
        grossPaise: booking.grossPaise === null ? null : booking.grossPaise + amountPaise,
        note: [booking.note, note].filter(Boolean).join(" · "),
        updatedAt: now,
      })
      .where(eq(bookings.id, booking.id))
      .returning();
    await tx.insert(bookingExtensions).values({
      bookingId: booking.id,
      oldCheckIn: booking.checkIn,
      oldCheckOut: booking.checkOut,
      newCheckIn: input.next.checkIn,
      newCheckOut: input.next.checkOut,
      amountPaise,
      quotedPaise: quote.totalPaise,
      note,
      oldGuests: booking.guests,
      newGuests: guests,
      oldPets: booking.pets,
      newPets: pets,
    });
    return { booking: updated!, quote, amountPaise };
  });

  // Guest messages (check-in and check-out reminders, ID deadlines) follow the new dates.
  if (!("error" in result)) scheduleMessagesNow();
  return result;
}

/**
 * The added nights of extended OTA bookings, as "direct" calendar entries.
 *
 * An OTA's feed keeps showing the dates it sold, and its own calendar row
 * hides the ledger booking (see bookingsAsEvents). Without these, the extra
 * nights would reach no channel at all, the selling OTA included. Bookings
 * from owned sources need none: their ledger row already shows the new dates.
 * Never throws: no table yet means no entries.
 */
export async function extensionsAsEvents(): Promise<MergedEvent[]> {
  try {
    const rows = await db
      .select({ ext: bookingExtensions, guestName: bookings.guestName })
      .from(bookingExtensions)
      .innerJoin(bookings, eq(bookings.id, bookingExtensions.bookingId))
      .where(and(eq(bookings.status, "confirmed"), notInArray(bookings.source, ["manual", "direct"])));
    return rows.flatMap(({ ext, guestName }) =>
      addedRanges({ checkIn: ext.oldCheckIn, checkOut: ext.oldCheckOut }, { checkIn: ext.newCheckIn, checkOut: ext.newCheckOut }).map(
        (range, i) => ({
          id: `${ext.id}-ext${i}`,
          source: "direct" as const,
          externalUid: null,
          startDate: range.startDate,
          endDate: range.endDate,
          status: "confirmed" as const,
          title: guestName ? `Extended — ${guestName}` : "Extended stay",
          note: null,
          createdAt: ext.createdAt,
          updatedAt: ext.createdAt,
          origin: "booking" as const,
        }),
      ),
    );
  } catch (error) {
    if (!isNotMigrated(error)) logger.error({ err: error }, "Could not read booking extensions; treating as none");
    return [];
  }
}

/**
 * For a channel booking (paid in full on the channel), what the owner added
 * here (stay changes and named charges) and what the guest has paid towards it directly: the confirmation's
 * balance and QR. Payments count only once the first change was made, so the
 * channel's own payout, if ever recorded by hand earlier, is not mistaken for
 * the extra. Never throws: no table yet means nothing owed.
 */
export async function directExtrasFor(bookingId: string, options: { charges?: boolean } = {}): Promise<{ owedPaise: number; paidPaise: number }> {
  try {
    await ensureBookingChargesTable();
    const { rows } = await pool.query<{ owed: string | null; paid: string | null }>(
      `WITH ext AS (SELECT sum(amount_paise) AS owed, min(created_at) AS since FROM (
          SELECT amount_paise, created_at FROM booking_extensions WHERE booking_id = $1
          UNION ALL SELECT amount_paise, created_at FROM booking_charges WHERE booking_id = $1 AND $2::boolean) x)
       SELECT ext.owed::text AS owed,
              (SELECT sum(p.amount_paise) FROM guest_payments p
                 WHERE p.booking_id = $1 AND p.status = 'recorded'
                   AND (p.created_at >= ext.since
                        -- a paid stay-change link can be filed by the mail sync before the change is applied
                        OR p.razorpay_payment_id IN (SELECT payment_id FROM stay_change_requests WHERE booking_id = $1 AND payment_id IS NOT NULL)))::text AS paid
         FROM ext`,
      [bookingId, options.charges ?? true],
    );
    return { owedPaise: Number(rows[0]?.owed ?? 0), paidPaise: Number(rows[0]?.paid ?? 0) };
  } catch (error) {
    if (!isNotMigrated(error)) logger.error({ err: error, bookingId }, "Could not read a stay's direct extras; treating as none");
    return { owedPaise: 0, paidPaise: 0 };
  }
}
