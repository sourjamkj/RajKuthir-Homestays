import { Router, type IRouter } from "express";
import { pool } from "@workspace/db";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { todayInIndia } from "../lib/guest-lookup";
import { PAY_LINK_MAX_PAISE, parsePayLinkCommand, payLinkProblem, checkoutPrefill, payLinkRequest } from "../lib/pay-link-command-rules";
import { createRazorpayPaymentLink, razorpayConfig, RazorpayError } from "../lib/razorpay";
import { logger } from "../lib/logger";
import { requireAdmin } from "../lib/admin-auth";
import { confirmationBalance } from "../lib/invoices";
import { refundStayChange, reviewStayChange } from "../lib/stay-change-service";
import { recordOwnerAudit } from "./wa-inbox";
import { askToPayOnWhatsapp, previewPaymentRequest } from "../lib/extra-payment";

/**
 * Agent Ryan's /paylink: the owner types "/paylink <booking ID or RK ref> <₹> <what for>" on
 * Telegram (no AI in between) and gets back a Razorpay payment link to forward to the guest.
 * The site sends nothing to the guest and changes no booking; the payment is filed on the stay
 * when it arrives (mail sync / webhook read the RK reference in the link's notes).
 * Off unless RYAN_PAYLINKS=on. Bearer RYAN_TOKEN; 404 for everyone else and while it is unset.
 */
const router: IRouter = Router();
const ryan = (authorization: string | undefined) => guestTokenMatches(authorization, process.env["RYAN_TOKEN"]?.trim() ?? "");

router.post("/ops/payments/link", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  if (process.env["RYAN_PAYLINKS"]?.trim() !== "on") {
    res.status(503).json({ error: "Payment links are switched off (Railway variable RYAN_PAYLINKS on the api-server)." });
    return;
  }
  const config = razorpayConfig();
  if (!config) {
    res.status(503).json({ error: "Razorpay is not set up on the site." });
    return;
  }
  const parsed = parsePayLinkCommand(typeof req.body?.text === "string" ? req.body.text.slice(0, 200) : "");
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const { rows } = await pool.query<{ id: string; reference: string | null; source: string; status: string; guest_name: string | null; guest_phone: string | null; check_in: string; check_out: string }>(
    `SELECT id, reference, source, status, guest_name, guest_phone, check_in::text, check_out::text FROM bookings
      WHERE upper(reference) = $1 OR upper(external_ref) = $1
      ORDER BY (status = 'confirmed') DESC, check_in DESC LIMIT 2`,
    [parsed.booking],
  );
  const live = rows.filter((r) => r.status === "confirmed");
  if (!rows.length) {
    res.status(404).json({ error: `No stay has the booking ID ${parsed.booking}.` });
    return;
  }
  if (live.length > 1) {
    res.status(409).json({ error: `Two stays match ${parsed.booking}. Use the RK reference instead.` });
    return;
  }
  const stay = live[0] ?? rows[0]!;
  const problem = payLinkProblem({ status: stay.status, checkOut: stay.check_out, reference: stay.reference }, todayInIndia());
  if (problem) {
    res.status(409).json({ error: problem });
    return;
  }
  try {
    const link = await createRazorpayPaymentLink(config, payLinkRequest({ reference: stay.reference!, amountPaise: parsed.amountPaise, note: parsed.note, now: new Date(), customer: checkoutPrefill(stay.guest_name, stay.guest_phone) }));
    logger.info({ bookingId: stay.id, linkId: link.id, amountPaise: link.amount }, "Payment link made from Agent Ryan");
    res.json({
      url: link.short_url,
      amountPaise: link.amount,
      note: parsed.note,
      reference: stay.reference,
      source: stay.source,
      firstName: (stay.guest_name ?? "").trim().split(/\s+/)[0] || null,
      checkIn: stay.check_in,
      checkOut: stay.check_out,
      expiresBy: link.expire_by ?? null,
    });
  } catch (error) {
    const message = error instanceof RazorpayError ? error.message : "Razorpay did not answer.";
    logger.warn({ bookingId: stay.id, err: message }, "Payment link from Agent Ryan failed");
    res.status(502).json({ error: `Razorpay refused the link: ${message}` });
  }
});

/**
 * The console's "Payment link" on a stay: a Razorpay link for what the
 * confirmation shows as still to pay (or the owner's amount). Same switch and
 * same link rules as /paylink; nothing is sent to the guest.
 */
router.post("/admin/bookings/:id/payment-link", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const bookingId = typeof req.params.id === "string" ? req.params.id : "";
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  if (process.env["RYAN_PAYLINKS"]?.trim() !== "on") {
    res.status(503).json({ error: "Payment links are switched off (Railway variable RYAN_PAYLINKS on the api-server)." });
    return;
  }
  const config = razorpayConfig();
  if (!config) {
    res.status(503).json({ error: "Razorpay is not set up on the site." });
    return;
  }
  const balance = await confirmationBalance(bookingId);
  if (!balance.ok) {
    res.status(balance.status).json({ error: balance.error });
    return;
  }
  const { booking } = balance;
  const problem = payLinkProblem({ status: booking.status, checkOut: booking.checkOut, reference: booking.reference }, todayInIndia());
  if (problem) {
    res.status(409).json({ error: problem });
    return;
  }
  const rupees = req.body?.amountRupees;
  const amountPaise = rupees === undefined ? balance.balancePaise : Number.isInteger(rupees) ? (rupees as number) * 100 : 0;
  if (amountPaise < 100 || amountPaise > PAY_LINK_MAX_PAISE) {
    res.status(400).json({ error: rupees === undefined ? "Nothing is left to pay on this stay." : "The amount must be between ₹1 and ₹50,000." });
    return;
  }
  const note = typeof req.body?.note === "string" && req.body.note.trim() ? req.body.note.replace(/[^\p{L}\p{N} .,'&()/+-]/gu, "").trim().slice(0, 80) || "Balance for your stay" : "Balance for your stay";
  try {
    const link = await createRazorpayPaymentLink(config, payLinkRequest({ reference: booking.reference!, amountPaise, note, now: new Date(), customer: checkoutPrefill(booking.guestName, booking.guestPhone) }));
    recordOwnerAudit(res, "payment_link.created", { bookingId: booking.id, linkId: link.id, amountPaise: link.amount });
    res.json({ url: link.short_url, amountPaise: link.amount, expiresBy: link.expire_by ?? null });
  } catch (error) {
    const message = error instanceof RazorpayError ? error.message : "Razorpay did not answer.";
    logger.warn({ bookingId: booking.id, err: message }, "Payment link from the console failed");
    res.status(502).json({ error: `Razorpay refused the link: ${message}` });
  }
});

/**
 * The console's "Ask to pay on WhatsApp" on a stay: sends the guest what the confirmation shows as still to
 * pay, with a Pay button. On a channel booking that is the extras added here (an extra guest), charged directly.
 */
/** What Ask to pay on WhatsApp would send: amount, number and message, for the console's Send box. Sends nothing. */
router.get("/admin/bookings/:id/payment-request", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const bookingId = typeof req.params.id === "string" ? req.params.id : "";
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  const out = await previewPaymentRequest(bookingId);
  if (!out.ok) {
    res.status(out.status).json({ error: out.error });
    return;
  }
  res.json(out);
});

router.post("/admin/bookings/:id/payment-request", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const bookingId = typeof req.params.id === "string" ? req.params.id : "";
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  const out = await askToPayOnWhatsapp(bookingId);
  if (!out.ok) {
    res.status(out.status).json({ error: out.error });
    return;
  }
  recordOwnerAudit(res, "payment_request.sent", { bookingId, amountPaise: out.amountPaise, how: out.how });
  res.json({ amountPaise: out.amountPaise, how: out.how, to: out.to, url: out.url });
});

/** Agent Ryan's Telegram buttons on a guest's stay-change card (`sc:a:<id>` / `sc:r:<id>`). Bearer RYAN_TOKEN; 404 otherwise. */
router.post("/ops/stay-changes/review", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const id = typeof req.body?.id === "string" ? req.body.id : "";
  const action = req.body?.action === "approve" ? "approve" : req.body?.action === "reject" ? "reject" : req.body?.action === "refund" ? "refund" : null;
  if (!/^[0-9a-f-]{36}$/i.test(id) || !action) {
    res.status(400).json({ error: "Invalid stay change review." });
    return;
  }
  try {
    const result = action === "refund" ? await refundStayChange(id) : await reviewStayChange(id, action);
    res.status(result.status === 200 ? 200 : result.status).json(result.status === 200 ? { text: result.text } : { error: result.text });
  } catch (error) {
    logger.error({ err: error, changeId: id }, "Stay change review failed");
    res.status(500).json({ error: "Could not handle the change. Check the console before tapping again." });
  }
});

export default router;
