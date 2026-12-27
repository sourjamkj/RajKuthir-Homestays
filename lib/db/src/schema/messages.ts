import {
  pgTable,
  pgEnum,
  index,
  integer,
  jsonb,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Outbound WhatsApp messages, as a queue rather than a fire-and-forget call.
 *
 * Nothing sends inline from a request handler. Messages are written here
 * first, then a cron drains them. That buys four things that matter when the
 * recipient is a real guest:
 *
 *  - an audit trail of exactly what was sent, to whom, and when;
 *  - retries with backoff, since the Cloud API rate-limits and times out;
 *  - idempotency — the unique index below makes it impossible to send the
 *    same kind of message twice for one booking, however many times the
 *    scheduler runs;
 *  - a hold point: a row can sit in `draft` until the owner releases it.
 */

export const messageKindEnum = pgEnum("message_kind", [
  /** Utility: sent right after a booking is confirmed. */
  "booking_confirmed",
  /** Utility: the day before arrival, with directions and the caretaker's number. */
  "checkin_reminder",
  /** Utility: the morning of departure. */
  "checkout_today",
  /** Marketing: asks for a Google review a day after checkout. */
  "review_request",
  /** Utility: check-in day at noon, with the Wi-Fi poster PDF (Wi-Fi QR, contacts). */
  "checkin_welcome",
  /** Utility: 3 days before arrival while the guests' ID is still not verified, with a fresh upload link. */
  "verification_reminder",
  /** Utility: sent the moment a booking exists, with the refundable deposit in bold (no ID gate). */
  "booking_received",
  /** Utility: check-in day 9 am, welcome plus a Pay-deposit button; the Wi-Fi/house-rules welcome waits for it. */
  "checkin_deposit",
  /** Utility: tells the guest the security deposit refund has been processed (after the owner approves it via Ryan). */
  "deposit_refunded",
  /** Utility, to the OWNER's own number: a new booking from any channel, at any hour. */
  "owner_new_booking",
  /** Transactional quote sent from an enquiry. */
  "enquiry_quote",
  /** Utility: the stay's unpaid balance, with a fresh confirmation PDF whose UPI QR is for that amount. */
  "balance_due",
  /** Utility, collab-code stays only: check-in day, the dinner on the house and the agreed posts. */
  "collab_welcome",
  /** Utility, collab-code stays only: reminders for the agreed posts after check-out. */
  "collab_deliverables",
  /** Utility, to Cafe Soi: a collab guest checks in today and one dinner is on the house. */
  "collab_cafe_dinner",
]);

export const messageStatusEnum = pgEnum("message_status", [
  /** Queued but deliberately held — the owner has to release it. */
  "draft",
  /** Ready to send once `sendAfter` passes. */
  "pending",
  /** Handed to the provider and accepted. */
  "sent",
  /** Provider rejected it, or retries ran out. `error` says why. */
  "failed",
  /** The owner cancelled it before it went out. */
  "cancelled",
]);

export const whatsappMessages = pgTable(
  "whatsapp_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),

    /** The booking or enquiry this is about; only one is populated. */
    bookingId: uuid("booking_id"),
    enquiryId: uuid("enquiry_id"),

    kind: messageKindEnum("kind").notNull(),
    status: messageStatusEnum("status").notNull().default("pending"),

    /** E.164 without the leading '+', which is what the Cloud API wants. */
    toPhone: text("to_phone").notNull(),

    /** Meta template name and the ordered body parameters it was filled with. */
    templateName: text("template_name").notNull(),
    templateParams: jsonb("template_params").$type<string[]>().notNull(),

    /**
     * Plain-text rendering of what the guest will see. Stored because a
     * template can be edited in Meta's console afterwards, and the owner
     * needs to know what actually went out, not what would go out today.
     */
    preview: text("preview").notNull(),

    /** Not before this time. Used for reminders and quiet hours. */
    sendAfter: timestamp("send_after", { withTimezone: true })
      .notNull()
      .defaultNow(),

    attempts: integer("attempts").notNull().default(0),
    error: text("error"),

    /** The provider's message id, once accepted. */
    providerMessageId: text("provider_message_id"),
    /** Latest Meta delivery callback: sent, delivered, read or failed. */
    deliveryStatus: text("delivery_status"),
    sentAt: timestamp("sent_at", { withTimezone: true }),

    /**
     * Lease taken by the drain that is sending this row. Only the holder of
     * `claimToken` may mark it sent or failed; an expired lease with a
     * `lastAttemptAt` means the outcome is unknown and a human decides.
     */
    claimToken: uuid("claim_token"),
    claimedUntil: timestamp("claimed_until", { withTimezone: true }),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),

    /** The owner paused this message: the drain skips it until resumed. Status is left alone. */
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    /** The owner changed its time or text, so the scheduler must not overwrite it. */
    ownerEditedAt: timestamp("owner_edited_at", { withTimezone: true }),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    // One message of each kind per booking, ever. This is the whole
    // anti-duplicate story: the scheduler can run as often as it likes.
    uniqueIndex("whatsapp_booking_kind_uniq").on(table.bookingId, table.kind),
    index("whatsapp_enquiry_idx").on(table.enquiryId),
    index("whatsapp_due_idx").on(table.status, table.sendAfter),
  ],
);

export type WhatsappMessage = typeof whatsappMessages.$inferSelect;
export type NewWhatsappMessage = typeof whatsappMessages.$inferInsert;

/** Kinds that need marketing consent. Everything else is transactional. */
export const MARKETING_KINDS = ["review_request"] as const;
