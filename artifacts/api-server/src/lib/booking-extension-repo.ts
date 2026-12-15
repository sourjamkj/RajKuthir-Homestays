import { and, asc, eq, gte, lte, notInArray } from "drizzle-orm";
import { bookingExtensions, bookings, db, pool, type Booking } from "@workspace/db";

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
  type ExtensionQuote,
  type Stay,
} from "./booking-extension-rules";
import type { MergedEvent } from "./calendar-bookings";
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
CREATE INDEX IF NOT EXISTS booking_extensions_booking_idx ON booking_extensions (booking_id);`;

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
};

/** Current and upcoming confirmed stays with at least one free night next to them. */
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
    }))
    .filter((s) => s.freeBefore > 0 || s.freeAfter > 0);
}

type Loaded = { booking: Booking; quote: ExtensionQuote };

type Executor = Pick<typeof db, "select">;

async function priceFor(booking: Booking, next: Stay): Promise<ExtensionQuote> {
  const plan = await getRatePlan();
  return priceExtension(booking, next, booking, {
    nightPrices: (nights, guests) => stayNightPrices(plan, nights, guests),
    minimumStay: (nights) => minimumStay(plan, nights),
  });
}

async function check(
  executor: Executor,
  bookingId: string,
  next: Stay,
  taken: Array<{ startDate: string; endDate: string }>,
  now: Date,
): Promise<Loaded | { error: string; status: number }> {
  const [booking] = await executor.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  if (!booking) return { error: "No booking has that id.", status: 404 };
  if (booking.status !== "confirmed") return { error: "Only a confirmed booking can be extended.", status: 409 };
  const problem = extensionProblem(booking, next, todayInIndia(now));
  if (problem) return { error: problem, status: 400 };
  for (const range of addedRanges(booking, next)) {
    const clash = clashesWith(range, taken);
    if (clash) return { error: `Those nights are no longer free (${clash.startDate} to ${clash.endDate} is taken).`, status: 409 };
  }
  const quote = await priceFor(booking, next);
  if (!quote.ok) return { error: quote.reason, status: 400 };
  return { booking, quote };
}

/** The price of the added nights, checked against what is free now. Changes nothing. */
export async function quoteExtension(bookingId: string, next: Stay, now = new Date()) {
  return check(db, bookingId, next, await readTakenRanges(now), now);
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
  next: Stay;
  /** The owner's amount in paise; the rate-card price when absent. */
  amountPaise?: number;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const result = await pgStartStore.withLock(async (tx) => {
    const taken = await pgStartStore.takenRanges(tx, now);
    const loaded = await check(tx, input.bookingId, input.next, taken, now);
    if ("error" in loaded) return loaded;
    const { booking, quote } = loaded;
    if (!quote.ok) return { error: quote.reason, status: 400 };
    if (booking.checkIn !== input.expected.checkIn || booking.checkOut !== input.expected.checkOut) {
      return { error: "This booking's dates changed since you opened it. Close and open Extend again.", status: 409 };
    }
    const amountPaise = input.amountPaise ?? quote.totalPaise;
    const note = extensionNote(booking, input.next, amountPaise, todayInIndia(now));
    const [updated] = await tx
      .update(bookings)
      .set({
        checkIn: input.next.checkIn,
        checkOut: input.next.checkOut,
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
