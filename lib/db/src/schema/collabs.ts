import { boolean, integer, pgTable, serial, text, timestamp, uuid } from "drizzle-orm/pg-core";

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

/**
 * Tracks the negotiation state of an in-progress creator collaboration
 * conversation (lib/collab-negotiation-rules.ts + collab-cmo-rules.ts). With the
 * owner's `hermesCollabOffer` switch on, Hermes makes the hosting offer and reads
 * counters; only an accepted deal reaches the owner's Approve card, and the
 * booking code is created only after that tap.
 */
export const collabNegotiations = pgTable("collab_negotiations", {
  igsid: text("igsid").primaryKey(),
  channel: text("channel").notNull().default("instagram"),
  state: text("state").notNull().default("asking_handle"), // asking_handle | asking_insights | offered | awaiting_owner_approval | approved | handed_off (negotiating_* legacy)
  creatorHandle: text("creator_handle"),
  followers: integer("followers"),
  avgViews: integer("avg_views"),
  insightsSummary: text("insights_summary"),
  contentTheme: text("content_theme"),
  mentionsStay: boolean("mentions_stay").notNull().default(false),
  proposedKind: text("proposed_kind"),
  proposedValue: integer("proposed_value"),
  minNights: integer("min_nights"),
  maxNights: integer("max_nights"),
  maxGuests: integer("max_guests"),
  allowPets: boolean("allow_pets"),
  stayFrom: text("stay_from"),
  stayTo: text("stay_to"),
  deliverablesNote: text("deliverables_note"),
  rationale: text("rationale"),
  offerId: uuid("offer_id"),
  proposedCheckIn: text("proposed_check_in"),
  proposedCheckOut: text("proposed_check_out"),
  proposedNights: integer("proposed_nights"),
  proposedParty: integer("proposed_party"),
  creatorTier: text("creator_tier"),
  negotiationRounds: integer("negotiation_rounds").notNull().default(0),
  cashAsks: integer("cash_asks").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One line per creator-chat decision (route taken, offer engine step, owner card), kept so a missed creator can be traced. */
export const collabTrace = pgTable("collab_trace", {
  id: serial("id").primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  channel: text("channel").notNull(),
  senderRef: text("sender_ref").notNull(),
  handle: text("handle"),
  event: text("event").notNull(), // route | engine | proposal | analysis
  detail: text("detail").notNull(),
});
