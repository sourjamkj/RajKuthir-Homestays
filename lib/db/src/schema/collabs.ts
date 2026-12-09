import { boolean, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Creator collaboration proposals evaluated against owner-set ceilings and
 * approved (or rejected) via Agent Ryan inline Telegram buttons or web console.
 * No offer or code is ever created or shared externally until approved.
 */
export const collabOffers = pgTable("collab_offers", {
  id: uuid("id").primaryKey().defaultRandom(),
  channel: text("channel").notNull(),
  senderId: text("sender_id").notNull(),
  handle: text("handle").notNull(),
  followers: integer("followers"),
  avgViews: integer("avg_views"),
  insightsSummary: text("insights_summary").notNull(),
  proposedKind: text("proposed_kind").notNull(),
  proposedValue: integer("proposed_value").notNull(),
  minNights: integer("min_nights").notNull().default(2),
  maxNights: integer("max_nights"),
  maxGuests: integer("max_guests").notNull().default(4),
  allowPets: boolean("allow_pets").notNull().default(true),
  weekdaysOnly: boolean("weekdays_only").notNull().default(true),
  stayFrom: text("stay_from"),
  stayTo: text("stay_to"),
  expiresOn: text("expires_on").notNull(),
  deliverablesNote: text("deliverables_note"),
  rationale: text("rationale").notNull(),
  status: text("status").notNull().default("pending"),
  couponId: uuid("coupon_id"),
  couponCode: text("coupon_code"),
  offerText: text("offer_text"),
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  sendError: text("send_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type CollabOfferRow = typeof collabOffers.$inferSelect;
