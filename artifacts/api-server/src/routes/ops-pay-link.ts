import { Router, type IRouter } from "express";
import { pool } from "@workspace/db";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { todayInIndia } from "../lib/guest-lookup";
import { parsePayLinkCommand, payLinkProblem, payLinkRequest } from "../lib/pay-link-command-rules";
import { createRazorpayPaymentLink, razorpayConfig, RazorpayError } from "../lib/razorpay";
import { logger } from "../lib/logger";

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
  const { rows } = await pool.query<{ id: string; reference: string | null; source: string; status: string; guest_name: string | null; check_in: string; check_out: string }>(
    `SELECT id, reference, source, status, guest_name, check_in::text, check_out::text FROM bookings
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
    const link = await createRazorpayPaymentLink(config, payLinkRequest({ reference: stay.reference!, amountPaise: parsed.amountPaise, note: parsed.note, now: new Date() }));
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

export default router;
