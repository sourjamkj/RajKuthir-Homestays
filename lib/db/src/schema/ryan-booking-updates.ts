import { jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * A booking update Ryan read from the owner's file or text, waiting for the owner's Save tap on Telegram
 * (Sourja, 21 Dec 2026). `changes` is [{ field, before, after }]; Save writes it only while every
 * `before` still matches the stay. `doneAt` is set once, by Save or Cancel.
 */
export const ryanBookingUpdates = pgTable("ryan_booking_updates", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id").notNull(),
  changes: jsonb("changes").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  doneAt: timestamp("done_at", { withTimezone: true }),
  outcome: text("outcome"),
});

export type RyanBookingUpdate = typeof ryanBookingUpdates.$inferSelect;
