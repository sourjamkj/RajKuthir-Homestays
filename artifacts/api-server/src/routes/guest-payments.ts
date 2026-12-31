import { Router, type IRouter } from "express";

import { requireAdmin } from "../lib/admin-auth";
import { changeCharge, listCharges } from "../lib/booking-charges-repo";
import { depositKept } from "../lib/deposit-repo";
import { confirmationBalance, sendBalanceReminderOnWhatsapp } from "../lib/invoices";
import { toWhatsappNumber } from "../lib/whatsapp-client";
import { parseCharge } from "../lib/booking-charges-rules";
import { todayInIndia } from "../lib/guest-lookup";
import { logger } from "../lib/logger";
import {
  attachPayment,
  bookingForLedger,
  fileWebhookPayment,
  ignorePayment,
  listBookingPayments,
  listUnmatched,
  recordOwnerPayment,
  removeOwnerPayment,
} from "../lib/guest-payments-repo";
import { capturedFromWebhook, ledgerView, parseRecordInput, razorpayWebhookValid } from "../lib/guest-payments-rules";
import { recordOwnerAudit } from "./wa-inbox";
import { readNeedsYou } from "../lib/needs-you-repo";
import { needsYouItems } from "../lib/needs-you-rules";
import { confirmDepositClaim, dismissDepositClaim } from "../lib/deposit-claim";
import { resolveChatId } from "../lib/wa-id-intake";

const router: IRouter = Router();
const isId = (raw: unknown): raw is string => typeof raw === "string" && /^[0-9a-f-]{36}$/i.test(raw);

/**
 * Razorpay's payment webhook. Signed over the raw body with the webhook secret
 * (RAZORPAY_WEBHOOK_SECRET, set in Railway); without it the route is off. It
 * only files payments in the ledger: it sends nothing and changes no deposit.
 */
router.post("/razorpay/webhook", async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET ?? "";
  if (!secret) {
    res.status(503).json({ error: "Not configured" });
    return;
  }
  const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
  if (!razorpayWebhookValid(rawBody, req.get("x-razorpay-signature") ?? undefined, secret)) {
    logger.warn("Razorpay webhook refused: bad signature");
    res.status(401).json({ error: "Invalid signature" });
    return;
  }
  const payment = capturedFromWebhook(req.body);
  if (!payment) {
    res.json({ ok: true, ignored: true });
    return;
  }
  try {
    const outcome = await fileWebhookPayment(payment, todayInIndia());
    res.json({ ok: true, outcome });
  } catch (error) {
    // A 500 makes Razorpay retry; filing is idempotent on the payment id.
    logger.error({ err: error, paymentId: payment.paymentId }, "Razorpay webhook filing failed");
    res.status(500).json({ error: "Could not file the payment" });
  }
});

/** The payments listed under one booking, with any amount recorded before the ledger. */
router.get("/admin/bookings/:id/payments", requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  const booking = await bookingForLedger(req.params.id);
  if (!booking) {
    res.status(404).json({ error: "That booking no longer exists." });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json(ledgerView(booking.receivedPaise, await listBookingPayments(booking.id)));
});

/** The owner records money that reached them outside the site's checkouts. */
router.post("/admin/bookings/:id/payments", requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  const parsed = parseRecordInput(req.body, todayInIndia());
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const booking = await bookingForLedger(req.params.id);
  if (!booking) {
    res.status(404).json({ error: "That booking no longer exists." });
    return;
  }
  if (booking.status === "cancelled") {
    res.status(409).json({ error: "This booking is cancelled, so it can't take a payment." });
    return;
  }
  await recordOwnerPayment(booking.id, booking.phone, parsed.value);
  recordOwnerAudit(res, "payment.record", { bookingId: booking.id, amountPaise: parsed.value.amountPaise, method: parsed.value.method });
  res.json(ledgerView((booking.receivedPaise ?? 0) + parsed.value.amountPaise, await listBookingPayments(booking.id)));
});

/** The owner takes back a payment they recorded by mistake. Sends nothing to the guest. */
router.post("/admin/bookings/:id/payments/:paymentId/remove", requireAdmin, async (req, res) => {
  if (!isId(req.params.id) || !isId(req.params.paymentId)) {
    res.status(400).json({ error: "Invalid booking or payment id." });
    return;
  }
  const removed = await removeOwnerPayment(req.params.id, req.params.paymentId);
  if (!removed) {
    res.status(409).json({ error: "Only a payment you recorded yourself can be removed, and only once." });
    return;
  }
  recordOwnerAudit(res, "payment.remove", { bookingId: req.params.id, paymentId: req.params.paymentId, amountPaise: removed.amountPaise });
  const booking = await bookingForLedger(req.params.id);
  res.json(ledgerView(booking?.receivedPaise ?? null, await listBookingPayments(req.params.id)));
});

/** The extra charges on one stay. */
router.get("/admin/bookings/:id/charges", requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const balance = await confirmationBalance(req.params.id);
  res.json({
    charges: await listCharges(req.params.id),
    // The invoice's own balance, so the console can't show a channel's commission as due.
    balancePaise: balance.ok ? balance.balancePaise : null,
    kept: await depositKept(req.params.id).catch(() => null),
  });
});

/** The owner's "Send balance reminder": the approved message with a fresh confirmation PDF. Counts as that reminder, so it isn't repeated. */
router.post("/admin/bookings/:id/balance-reminder", requireAdmin, async (req, res) => {
  const { id } = req.params;
  const booking = isId(id) ? await bookingForLedger(id) : null;
  const to = toWhatsappNumber(booking?.phone);
  if (!booking || booking.status === "cancelled" || !to) {
    res.status(409).json({ error: "This booking has no WhatsApp number to send to." });
    return;
  }
  const result = await sendBalanceReminderOnWhatsapp(booking.id, to, new Date(), true);
  if (!result.ok) {
    res.status(502).json({ error: result.error });
    return;
  }
  recordOwnerAudit(res, "balance.remind", { bookingId: booking.id });
  res.json({ sent: true });
});

/** Adds, edits or removes an extra charge. The booking's total moves with it; nothing is sent to the guest. */
router.post(["/admin/bookings/:id/charges", "/admin/bookings/:id/charges/:chargeId", "/admin/bookings/:id/charges/:chargeId/remove"], requireAdmin, async (req, res) => {
  const { id, chargeId } = req.params as { id: string; chargeId?: string };
  if (!isId(id) || (chargeId !== undefined && !isId(chargeId))) {
    res.status(400).json({ error: "Invalid booking or charge id." });
    return;
  }
  const remove = req.path.endsWith("/remove");
  const parsed = remove ? null : parseCharge(req.body);
  if (parsed && !parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const result = await changeCharge(id, chargeId ?? null, parsed?.value ?? null, chargeId === undefined && req.body?.fromDeposit === true);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  recordOwnerAudit(res, remove ? "charge.remove" : chargeId ? "charge.edit" : "charge.add", { bookingId: id, chargeId: result.charge.id, amountPaise: result.charge.amountPaise });
  res.json({ charges: await listCharges(id) });
});

/** Razorpay payments the webhook could not put on a booking, newest first; ?phone= narrows to one guest. */
router.get("/admin/payments/unmatched", requireAdmin, async (req, res) => {
  const phone = typeof req.query.phone === "string" ? req.query.phone : null;
  res.setHeader("Cache-Control", "no-store");
  res.json({ payments: await listUnmatched(phone) });
});

router.post("/admin/payments/:id/attach", requireAdmin, async (req, res) => {
  const bookingId = (req.body as { bookingId?: unknown } | undefined)?.bookingId;
  if (!isId(req.params.id) || !isId(bookingId)) {
    res.status(400).json({ error: "Invalid payment or booking id." });
    return;
  }
  const booking = await bookingForLedger(bookingId);
  if (!booking || booking.status === "cancelled") {
    res.status(409).json({ error: "That booking is gone or cancelled." });
    return;
  }
  if (!(await attachPayment(req.params.id, bookingId))) {
    res.status(409).json({ error: "That payment was already handled." });
    return;
  }
  recordOwnerAudit(res, "payment.attach", { paymentId: req.params.id, bookingId });
  res.json({ ok: true });
});

router.post("/admin/payments/:id/ignore", requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) {
    res.status(400).json({ error: "Invalid payment id." });
    return;
  }
  if (!(await ignorePayment(req.params.id))) {
    res.status(409).json({ error: "That payment was already handled." });
    return;
  }
  recordOwnerAudit(res, "payment.ignore", { paymentId: req.params.id });
  res.json({ ok: true });
});

/** The owner confirms a deposit screenshot the site couldn't check: the deposit is recorded and the held welcome goes out. */
router.post("/admin/deposit-claims/:id/confirm", requireAdmin, async (req, res) => {
  const out = await confirmDepositClaim(String(req.params.id));
  if (!out.ok) {
    res.status(out.status).json({ error: out.error });
    return;
  }
  recordOwnerAudit(res, "deposit.claim.confirm", { claimId: req.params.id });
  res.json({ ok: true });
});

/** The owner dismisses a deposit claim: nothing is recorded and the Wi-Fi and contacts stay held. */
router.post("/admin/deposit-claims/:id/dismiss", requireAdmin, async (req, res) => {
  if (!(await dismissDepositClaim(String(req.params.id)))) {
    res.status(404).json({ error: "That claim isn't open any more." });
    return;
  }
  recordOwnerAudit(res, "deposit.claim.dismiss", { claimId: req.params.id });
  res.json({ ok: true });
});

/** The owner has filed an ID a guest sent in the chat (or decided it needs nothing): it leaves the list. */
router.post("/admin/chat-ids/:id/done", requireAdmin, async (req, res) => {
  if (!(await resolveChatId(String(req.params.id)))) {
    res.status(404).json({ error: "That item isn't open any more." });
    return;
  }
  recordOwnerAudit(res, "chat_id.done", { id: req.params.id });
  res.json({ ok: true });
});

/** Everything across all guests that waits on the owner, soonest first. */
router.get("/admin/needs-you", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ items: needsYouItems(await readNeedsYou(todayInIndia())) });
});

export default router;
