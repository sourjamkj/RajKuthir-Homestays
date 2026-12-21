import { bigserial, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * One row per change to a booking, written by a database trigger on `bookings`, so every path
 * that edits a booking is recorded: the console, the owner app, Claude's tools and the syncs.
 * `changes` is { column: { from, to } } for the columns that changed (Sourja, 21 Dec 2026).
 * No foreign key: the history outlives a deleted booking.
 */
export const bookingEdits = pgTable(
  "booking_edits",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    bookingId: uuid("booking_id").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    /** Who made it: "console", "owner app", "Claude", "Ryan" or "site" (a sync, a payment or another console button). */
    via: text("via").notNull().default("site"),
    changes: jsonb("changes").notNull(),
  },
  (table) => [index("booking_edits_booking_idx").on(table.bookingId, table.at)],
);

export type BookingEdit = typeof bookingEdits.$inferSelect;
