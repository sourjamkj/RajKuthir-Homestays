import { unpaidAlertSlot } from "./arrival-rules";
import { pool } from "@workspace/db";
import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { depositByToken, finishDepositRefund, markDepositPaid, pendingDepositRefunds, refundsWithoutRrn, saveRefundDetails, unsettledDepositOrders } from "./deposit-repo";
import { runNotifications } from "./notifications";
import { isWhatsappConfigured } from "./whatsapp-client";
import { refundRowStatus, settlingPayment } from "./deposit-rules";
import { balanceAlertSlot, balanceRemindersOn, owedBalancePaise } from "./balance-reminder-rules";
import { rupees } from "./whatsapp-templates";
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
  // The bank's transaction number arrives a few minutes after the refund; the guest's notice quotes it.
  for (const refundId of await refundsWithoutRrn()) {
    try {
      await saveRefundDetails(await getRazorpayRefund(config, refundId));
    } catch (error) {
      logger.warn({ err: error instanceof Error ? error.message : "unknown", refundId }, "Could not read a refund's transaction number");
    }
  }
  return settled;
}

/**
 * Check-in day from 12 noon: tells the owner about every confirmed stay whose
 * deposit is still unpaid, once per stay, because Wi-Fi and contacts are held
 * back until it is paid (owner's rule, 14 Dec 2026).
 */
export async function alertUnpaidDeposits(now = new Date()): Promise<number> {
  const { rows } = await pool.query<{ booking_id: string; guest_name: string | null; reference: string | null }>(
    `SELECT b.id AS booking_id, b.guest_name, b.reference
       FROM bookings b JOIN booking_security_deposits d ON d.booking_id = b.id
      WHERE b.status = 'confirmed'
        AND b.check_in = ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
        AND $1::timestamptz >= (b.check_in + time '12:00') AT TIME ZONE 'Asia/Kolkata'
        AND NOT EXISTS (SELECT 1 FROM security_deposit_payments p WHERE p.deposit_id = d.id AND p.status = 'captured')`,
    [now],
  ).catch(() => ({ rows: [] as Array<{ booking_id: string; guest_name: string | null; reference: string | null }> }));
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  for (const row of rows) {
    // Owner's step 7: an escalation after each unanswered Pay deposit message, not just one at noon.
    const slot = unpaidAlertSlot(today, now);
    if (slot === null) continue;
    await notifyOwner({
      event: "payment_submitted",
      title: `Deposit unpaid at check-in: ${row.guest_name ?? "Guest"}`,
      body: `${row.reference ?? "This stay"} checks in today and the ₹2,500 deposit isn't paid. Wi-Fi, contacts and the welcome are held back until it is. The guest gets a Pay deposit reminder every 3 hours today.`,
      href: `/admin/guests#stay-${row.booking_id}`,
      dedupeKey: `deposit-unpaid:${row.booking_id}${slot}`,
    });
  }
  return rows.length;
}

/**
 * Tells the owner (Telegram/push) when a stay's balance is still unpaid at 9 pm on check-in day
 * and again at 9 am on check-out day. Same switch as the guest reminders (BALANCE_REMINDERS=on).
 */
export async function alertUnpaidBalances(now = new Date()): Promise<number> {
  if (!balanceRemindersOn(process.env)) return 0;
  const { rows } = await pool.query<{ id: string; guest_name: string | null; reference: string | null; source: string; status: string; gross_paise: number | null; received_paise: number | null; check_in: string; check_out: string }>(
    `SELECT id, guest_name, reference, source::text, status::text, gross_paise, received_paise, check_in::text, check_out::text
       FROM bookings
      WHERE status = 'confirmed'
        AND ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date IN (check_in, check_out)`,
    [now],
  ).catch(() => ({ rows: [] as never[] }));
  let raised = 0;
  for (const row of rows) {
    const owed = owedBalancePaise({ source: row.source, status: row.status, grossPaise: row.gross_paise, receivedPaise: row.received_paise });
    const slot = balanceAlertSlot(row.check_in, row.check_out, now);
    if (!owed || !slot) continue;
    await notifyOwner({
      event: "payment_submitted",
      title: `Balance unpaid: ${row.guest_name ?? "Guest"}`,
      body: `${row.reference ?? "This stay"} still owes ₹${rupees(owed)}${slot === "checkout" ? " and checks out today at 11 am" : " on check-in day"}. The guest gets balance reminders with the payment QR; record the payment in the console once it comes in.`,
      href: `/admin/guests#stay-${row.id}`,
      dedupeKey: `balance-unpaid:${row.id}:${slot}`,
    });
    raised += 1;
  }
  return raised;
}
