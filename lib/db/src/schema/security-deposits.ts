import { boolean, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { bookings } from "./bookings";

/** Refundable security obligation: one record per booking, independent of payment attempts. */
export const bookingSecurityDeposits = pgTable("booking_security_deposits", {
  id: uuid("id").primaryKey().defaultRandom(),
  bookingId: uuid("booking_id").notNull().references(() => bookings.id, { onDelete: "cascade" }),
  token: text("token").notNull(),
  amountPaise: integer("amount_paise").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("booking_security_deposit_booking_uniq").on(table.bookingId),
  uniqueIndex("booking_security_deposit_token_uniq").on(table.token),
]);

/** Provider order/payment attempts; multiple attempts may belong to one deposit. */
export const securityDepositPayments = pgTable("security_deposit_payments", {
  id: uuid("id").primaryKey().defaultRandom(),
  depositId: uuid("deposit_id").notNull().references(() => bookingSecurityDeposits.id, { onDelete: "cascade" }),
  provider: text("provider").notNull().default("razorpay"),
  orderId: text("order_id"),
  paymentId: text("payment_id"),
  amountPaise: integer("amount_paise").notNull(),
  status: text("status").notNull().default("created"),
  paidAt: timestamp("paid_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("security_deposit_order_uniq").on(table.orderId),
  uniqueIndex("security_deposit_payment_uniq").on(table.paymentId),
  index("security_deposit_payment_deposit_idx").on(table.depositId, table.createdAt),
]);

/** Refund lifecycle is separate from capture; partial/multiple refunds are representable. */
export const securityDepositRefunds = pgTable("security_deposit_refunds", {
  id: uuid("id").primaryKey().defaultRandom(),
  paymentId: uuid("payment_id").notNull().references(() => securityDepositPayments.id, { onDelete: "cascade" }),
  providerRefundId: text("provider_refund_id"),
  amountPaise: integer("amount_paise").notNull(),
  status: text("status").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  /** "razorpay" or "manual" (paid back outside Razorpay, e.g. PhonePe, and recorded by the owner). */
  method: text("method").notNull().default("razorpay"),
  manualRef: text("manual_ref"),
  /** A manual refund tells the guest only after the owner taps "send notice". */
  notifyGuest: boolean("notify_guest").notNull().default(false),
}, (table) => [
  uniqueIndex("security_deposit_refund_provider_uniq").on(table.providerRefundId),
  index("security_deposit_refund_payment_idx").on(table.paymentId, table.createdAt),
]);

export type BookingSecurityDeposit = typeof bookingSecurityDeposits.$inferSelect;
export type SecurityDepositPayment = typeof securityDepositPayments.$inferSelect;
export type SecurityDepositRefund = typeof securityDepositRefunds.$inferSelect;
