import { date, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { bookings } from "./bookings";

/**
 * One row per extension the owner confirmed from the console: what the stay
 * was, what it became and what was added. The booking row itself carries the
 * new dates; this keeps the history, and lets the calendar export the added
 * nights of an OTA booking whose channel feed still shows the old dates.
 */
export const bookingExtensions = pgTable(
  "booking_extensions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookingId: uuid("booking_id").notNull().references(() => bookings.id, { onDelete: "cascade" }),
    oldCheckIn: date("old_check_in", { mode: "string" }).notNull(),
    oldCheckOut: date("old_check_out", { mode: "string" }).notNull(),
    newCheckIn: date("new_check_in", { mode: "string" }).notNull(),
    newCheckOut: date("new_check_out", { mode: "string" }).notNull(),
    /** What the added nights cost, in paise, as confirmed by the owner. */
    amountPaise: integer("amount_paise").notNull(),
    /** The rate-card price shown, in paise, when the owner changed the amount. */
    quotedPaise: integer("quoted_paise").notNull(),
    note: text("note"),
    /** Guests and pets before and after, when the change added any (null for a dates-only extension). */
    oldGuests: integer("old_guests"),
    newGuests: integer("new_guests"),
    oldPets: integer("old_pets"),
    newPets: integer("new_pets"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("booking_extensions_booking_idx").on(table.bookingId)],
);

export type BookingExtension = typeof bookingExtensions.$inferSelect;
