import { and, asc, eq, gt, gte, inArray, lt, lte, ne, notInArray, sql } from "drizzle-orm";
import { db, pool } from "@workspace/db";
import { activeReleases, newRelease, type Release } from "./calendar-release-rules.ts";
import {
  bookings,
  calendarEvents,
  type CalendarEvent,
  type NewCalendarEvent,
} from "@workspace/db";
import {
  bookingsAsEvents,
  mergeByDate,
  rangesOverlap,
  type MergedEvent,
} from "./calendar-bookings";
import { readLiveHolds } from "./book-pay-repo";
import { holdsAsEvents } from "./book-pay-rules";
import { extensionsAsEvents } from "./booking-extension-repo";
import { bookingsGoneFromFeed, feedEmptiedSuddenly } from "./feed-cancel-rules.ts";
import { auditCalendarRows, type AuditIssue } from "./calendar-audit-rules.ts";
import { todayInIndia } from "./guest-lookup";
import { logger } from "./logger";
import { withoutTestStays } from "./test-stay-filter";

export type CalendarSource = CalendarEvent["source"];

export const OWNED_SOURCES: CalendarSource[] = ["manual", "direct"];

/**
 * Everything occupying a night, from either table. Confirmed ledger bookings
 * are folded in here rather than stored as calendar rows — see calendar-bookings.
 *
 * Calendar events that correspond to a confirmed booking (same source and
 * overlapping dates) get their title overridden to "Booked — GuestName" so the
 * admin dashboard counts them as stays, not blocked periods.  Without this,
 * OTA feeds that label reservations "Not available" or "Closed" would cause
 * the dashboard to show 0 upcoming bookings.
 */
/** Upcoming events with the reason each one is unexplained (no booking, or an owner block without a reason). */
export async function auditCalendar(): Promise<{ events: MergedEvent[]; issues: Map<string, AuditIssue> }> {
  const today = todayInIndia();
  const [events, stays] = await Promise.all([
    listAllEvents(),
    // A test stay explains no blocked night, so it can't hide a booking the site never recorded.
    db.select({ id: bookings.id, checkIn: bookings.checkIn, checkOut: bookings.checkOut }).from(bookings)
      .where(and(eq(bookings.status, "confirmed"), gt(bookings.checkOut, today))).then(withoutTestStays),
  ]);
  return { events, issues: auditCalendarRows(events, stays, today) };
}

export async function listAllEvents(): Promise<MergedEvent[]> {
  const events = await db
    .select()
    .from(calendarEvents)
    .where(eq(calendarEvents.status, "confirmed"))
    .orderBy(asc(calendarEvents.startDate));

  const merged = mergeByDate(events, [...(await bookingsAsEvents(events)), ...(await extensionsAsEvents())]);

  // Calendar events whose dates are already covered by a ledger booking were
  // NOT emitted by bookingsAsEvents (dedup). Their OTA-assigned title ("Not
  // available", "Closed") makes the frontend's isBlock() hide them from the
  // booking count.  Fix that here by cross-referencing the bookings table and
  // stamping the guest name on any match.
  const confirmedBookings = await db
    .select({
      source: bookings.source,
      checkIn: bookings.checkIn,
      checkOut: bookings.checkOut,
      guestName: bookings.guestName,
    })
    .from(bookings)
    .where(eq(bookings.status, "confirmed"));

  for (const entry of merged) {
    if (entry.origin !== "event") continue;
    const match = confirmedBookings.find(
      (b) =>
        b.source === entry.source &&
        rangesOverlap(entry.startDate, entry.endDate, b.checkIn, b.checkOut),
    );
    if (match) {
      entry.title = match.guestName
        ? `Booked — ${match.guestName}`
        : "Booked";
      entry.origin = "booking";
    }
  }

  return merged;
}

/**
 * What a guest sees as unavailable. Includes ledger bookings: a night you have
 * already sold must never show as free, whichever table it was recorded in.
 * Dates only — no guest names or sources reach the public endpoint.
 */
export async function listPublicBlocks(): Promise<
  Array<{ startDate: string; endDate: string }>
> {
  const events = await db
    .select()
    .from(calendarEvents)
    .where(eq(calendarEvents.status, "confirmed"))
    .orderBy(asc(calendarEvents.startDate));

  // Live Book & Pay holds too: a guest paying right now must not see the
  // same nights offered to someone else. readLiveHolds never throws.
  const derived = [
    ...(await bookingsAsEvents(events)),
    ...(await extensionsAsEvents()),
    ...holdsAsEvents(await readLiveHolds()),
  ];

  return mergeByDate(events, derived).map((entry) => ({
    startDate: entry.startDate,
    endDate: entry.endDate,
  }));
}

/**
 * The .ics we publish to the OTAs. This is the one that actually prevents
 * double bookings, so ledger bookings belong in it above all: a stay taken
 * over WhatsApp has to reach Booking.com and Airbnb somehow, and this feed is
 * the only channel that does it.
 *
 * `excludeSource` keeps us from echoing a channel's own reservations back at
 * it, and applies to bookings as well as calendar rows.
 */
export async function listFeedEvents(
  excludeSource?: CalendarSource,
): Promise<MergedEvent[]> {
  const where = excludeSource
    ? and(
        eq(calendarEvents.status, "confirmed"),
        ne(calendarEvents.source, excludeSource),
      )
    : eq(calendarEvents.status, "confirmed");

  const events = await db
    .select()
    .from(calendarEvents)
    .where(where)
    .orderBy(asc(calendarEvents.startDate));

  // Live Book & Pay holds go to every OTA: while a guest is paying, Airbnb
  // and Booking.com must not sell the same nights. They are "direct", so no
  // channel ever has them excluded as its own echo.
  const derived = [
    ...(await bookingsAsEvents(events, excludeSource)),
    // Added nights of an extended OTA stay, which no channel's own feed shows.
    ...(await extensionsAsEvents()),
    ...holdsAsEvents(await readLiveHolds()),
  ];

  return mergeByDate(events, derived);
}

export async function createManualBlock(input: {
  startDate: string;
  endDate: string;
  title?: string | null;
  note?: string | null;
}): Promise<CalendarEvent> {
  const [row] = await db
    .insert(calendarEvents)
    .values({
      source: "manual",
      externalUid: null,
      startDate: input.startDate,
      endDate: input.endDate,
      title: input.title ?? "Blocked by host",
      note: input.note ?? null,
      status: "confirmed",
    })
    .returning();

  return row;
}

export async function deleteOwnedEvent(id: string): Promise<boolean> {
  return (await releaseEvent(id)) !== null;
}

const RELEASES_KEY = "calendar.released_ranges";

/** Releases still in force: OTA copies of these nights are ignored at import. */
export async function currentReleases(now = new Date()): Promise<Release[]> {
  const { rows } = await pool.query<{ value: string }>("SELECT value FROM app_settings WHERE key = $1", [RELEASES_KEY]);
  try {
    return activeReleases(JSON.parse(rows[0]?.value ?? "[]") as Release[], now);
  } catch {
    return [];
  }
}

/**
 * Frees the nights of a block: the owner's own, or an OTA "not available"
 * copy of one (never a booking: those live in the ledger and have no row
 * here to delete). Removes every OTA copy inside the same nights and
 * remembers the release so the next imports do not bring them back
 * (calendar-release-rules.ts). Returns the freed range, or null if not found.
 */
export async function releaseEvent(id: string): Promise<{ startDate: string; endDate: string } | null> {
  const [event] = await db.select().from(calendarEvents).where(eq(calendarEvents.id, id));
  if (!event) return null;
  const { startDate, endDate } = event;
  const releases = [...(await currentReleases()), newRelease(startDate, endDate, new Date())];
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [RELEASES_KEY, JSON.stringify(releases)],
  );
  await db.delete(calendarEvents).where(eq(calendarEvents.id, id));
  await db
    .delete(calendarEvents)
    .where(
      and(
        notInArray(calendarEvents.source, OWNED_SOURCES),
        gte(calendarEvents.startDate, startDate),
        lte(calendarEvents.endDate, endDate),
      ),
    );
  return { startDate, endDate };
}

/**
 * Makes the stored rows for one OTA match its feed, touching only what changed.
 *
 * This used to delete every row for the source and insert the feed afresh on
 * each poll. That kept the calendar right but gave every event a new id and a
 * new created_at every two hours, so the activity bell announced the same
 * Airbnb block as "new" all day long. Rows are now matched on the feed's UID
 * (falling back to the date range for feeds without stable UIDs): a match is
 * kept, id and created_at intact, with only its dates or title updated; an
 * event no longer in the feed is deleted; only a genuinely new one is inserted.
 */
export async function replaceSourceEvents(
  source: Exclude<CalendarSource, "manual" | "direct">,
  events: Array<{
    externalUid: string;
    startDate: string;
    endDate: string;
    title?: string | null;
  }>,
): Promise<number> {
  return db.transaction(async (transaction) => {
    const existing = await transaction
      .select()
      .from(calendarEvents)
      .where(eq(calendarEvents.source, source));

    const confirmedFromSource = () =>
      transaction
        .select({ id: bookings.id, checkIn: bookings.checkIn, checkOut: bookings.checkOut })
        .from(bookings)
        .where(and(eq(bookings.source, source), eq(bookings.status, "confirmed")));

    if (events.length === 0 && existing.length > 0) {
      const today = todayInIndia();
      if (feedEmptiedSuddenly({ storedEventCount: existing.length, feedEventCount: 0, bookings: await confirmedFromSource(), today })) {
        logger.warn({ source, storedEvents: existing.length }, "Calendar feed emptied suddenly, kept bookings");
        // Throw so the sync records a feed error (the ops watch counts it); nothing was written yet.
        throw new Error("Feed emptied suddenly; bookings kept. Check this feed.");
      }
    }

    const byUid = new Map(existing.map((row) => [row.externalUid, row]));
    const byRange = new Map(
      existing.map((row) => [`${row.startDate}:${row.endDate}`, row]),
    );
    const kept = new Set<string>();
    const fresh: NewCalendarEvent[] = [];

    for (const event of events) {
      const title = event.title ?? "Reserved";
      const candidate =
        byUid.get(event.externalUid) ??
        byRange.get(`${event.startDate}:${event.endDate}`);
      const match = candidate && !kept.has(candidate.id) ? candidate : null;

      if (match) {
        kept.add(match.id);
        if (
          match.externalUid !== event.externalUid ||
          match.startDate !== event.startDate ||
          match.endDate !== event.endDate ||
          match.title !== title ||
          match.status !== "confirmed"
        ) {
          await transaction
            .update(calendarEvents)
            .set({
              externalUid: event.externalUid,
              startDate: event.startDate,
              endDate: event.endDate,
              title,
              status: "confirmed",
            })
            .where(eq(calendarEvents.id, match.id));
        }
        continue;
      }

      fresh.push({
        source,
        externalUid: event.externalUid,
        startDate: event.startDate,
        endDate: event.endDate,
        title,
        status: "confirmed",
      });
    }

    const gone = existing
      .filter((row) => !kept.has(row.id))
      .map((row) => row.id);
    if (gone.length > 0) {
      await transaction
        .delete(calendarEvents)
        .where(inArray(calendarEvents.id, gone));

      // The OTA dropped a reservation: cancel our copy so the nights reopen everywhere.
      const confirmed = await confirmedFromSource();
      const cancelled = bookingsGoneFromFeed({
        removed: existing.filter((row) => gone.includes(row.id)),
        feed: events,
        bookings: confirmed,
        addedCount: fresh.length,
        today: todayInIndia(),
      });
      for (const booking of cancelled) {
        await transaction
          .update(bookings)
          .set({
            status: "cancelled",
            note: sql`concat_ws(' · ', ${bookings.note}, ${"Cancelled on the channel: gone from its calendar."})`,
            updatedAt: new Date(),
          })
          .where(eq(bookings.id, booking.id));
        logger.info({ source, bookingId: booking.id }, "Booking cancelled: gone from the channel calendar");
      }
    }

    if (fresh.length > 0) {
      await transaction.insert(calendarEvents).values(fresh);
    }

    return events.length;
  });
}
