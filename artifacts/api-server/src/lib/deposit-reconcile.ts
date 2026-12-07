import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { depositByToken, finishDepositRefund, markDepositPaid, pendingDepositRefunds, unsettledDepositOrders } from "./deposit-repo";
import { runNotifications } from "./notifications";
import { isWhatsappConfigured } from "./whatsapp-client";
import { refundRowStatus, settlingPayment } from "./deposit-rules";
import { getRazorpayOrder, getRazorpayOrderPayments, getRazorpayPaymentRefunds, getRazorpayRefund, razorpayConfig } from "./razorpay";

/**
 * Deposits have no Razorpay webhook, so a guest who pays and closes the tab
 * would stay "unpaid". Every cron run asks Razorpay about each recent open
 * order and records any captured payment, the same way /deposit/verify does.
 * A capture on a deposit that is already paid is recorded too and flagged for a refund.
 */
export async function reconcileDeposits(): Promise<number> {
  const config = razorpayConfig();
  if (!config) return 0;
  let settled = 0;
  for (const row of await unsettledDepositOrders()) {
    try {
      const [order, payments] = await Promise.all([getRazorpayOrder(config, row.orderId), getRazorpayOrderPayments(config, row.orderId)]);
      const payment = settlingPayment(order, payments, row.orderId, row.amountPaise);
      if (!payment) continue;
      const before = await depositByToken(row.token);
      if (!(await markDepositPaid(row.token, row.orderId, payment.id))) continue;
      settled++;
      const duplicate = before?.paidAt != null;
      await notifyOwner({
        event: "payment_submitted",
        title: duplicate ? `Duplicate security deposit paid: ${row.guestName ?? "Guest"}` : `Security deposit paid: ${row.guestName ?? "Guest"}`,
        body: duplicate
          ? `A second ₹${(row.amountPaise / 100).toLocaleString("en-IN")} deposit payment (${payment.id}) was captured for an already-paid deposit. Refund it in Razorpay.`
          : `₹${(row.amountPaise / 100).toLocaleString("en-IN")} by Razorpay, confirmed by reconciliation.`,
        href: `/admin/guests#stay-${row.bookingId}`,
        dedupeKey: duplicate ? `deposit-duplicate:${payment.id}` : `deposit-paid:${row.bookingId}`,
      });
    } catch (error) {
      logger.warn({ err: error instanceof Error ? error.message : "unknown", orderId: row.orderId }, "Deposit reconciliation failed for one order");
    }
  }
  if (settled && isWhatsappConfigured()) void runNotifications().catch((err) => logger.warn({ err }, "Post-deposit send failed"));
  return settled;
}

/**
 * Settles refund rows left pending (Razorpay still processing, or our write failed after it answered).
 * Read-only toward Razorpay: it never creates a refund. A row with no refund id older than 10 minutes is
 * adopted if Razorpay holds a refund whose receipt is the row id, otherwise marked failed (no request can still be in flight).
 */
export async function reconcileDepositRefunds(): Promise<number> {
  const config = razorpayConfig();
  if (!config) return 0;
  let settled = 0;
  for (const row of await pendingDepositRefunds()) {
    try {
      if (row.refundId) {
        const refund = await getRazorpayRefund(config, row.refundId);
        const status = refundRowStatus(refund.status);
        if (status === "pending") continue;
        await finishDepositRefund(row.id, refund.id, status);
      } else if (row.stale) {
        const match = (await getRazorpayPaymentRefunds(config, row.rzpPaymentId)).find((r) => r.receipt === row.id && r.status !== "failed");
        await finishDepositRefund(row.id, match?.id ?? null, match ? refundRowStatus(match.status) : "failed");
      } else continue;
      settled++;
    } catch (error) {
      logger.warn({ err: error instanceof Error ? error.message : "unknown", refundRow: row.id }, "Deposit refund reconciliation failed for one row");
    }
  }
  return settled;
}
