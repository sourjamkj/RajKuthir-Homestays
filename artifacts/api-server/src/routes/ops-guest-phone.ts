import { Router, type IRouter } from "express";
import { pool } from "@workspace/db";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { todayInIndia } from "../lib/guest-lookup";
import { parsePhoneCommand, phoneEnding, phoneUpdateProblem } from "../lib/guest-phone-rules";
import { updateBooking } from "../lib/ledger-repo";
import { logger } from "../lib/logger";

/**
 * Agent Ryan's /phone: the owner types "/phone <booking ID or RK ref> <mobile>" on Telegram
 * (no AI in between) and the number goes on that one stay. This is the only booking write Ryan
 * has: one field, on a confirmed stay that has not ended and has no other number. The answer
 * names the stay (first name, dates, channel) so the owner can see it is the right one, and
 * gives only the number's last four digits.
 * Bearer RYAN_TOKEN; 404 for everyone else and while it is unset.
 */
const router: IRouter = Router();
const ryan = (authorization: string | undefined) => guestTokenMatches(authorization, process.env["RYAN_TOKEN"]?.trim() ?? "");

router.post("/ops/bookings/phone", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const parsed = parsePhoneCommand(typeof req.body?.text === "string" ? req.body.text.slice(0, 200) : "");
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const { rows } = await pool.query<{ id: string; reference: string | null; source: string; status: string; guest_name: string | null; guest_phone: string | null; check_in: string; check_out: string }>(
    `SELECT id, reference, source, status, guest_name, guest_phone, check_in::text, check_out::text FROM bookings
      WHERE upper(reference) = $1 OR upper(external_ref) = $1
      ORDER BY (status = 'confirmed') DESC, check_in DESC LIMIT 2`,
    [parsed.reference],
  );
  const live = rows.filter((r) => r.status === "confirmed");
  if (!rows.length) {
    res.status(404).json({ error: `No stay has the booking ID ${parsed.reference}.` });
    return;
  }
  if (live.length > 1) {
    res.status(409).json({ error: `Two stays match ${parsed.reference}. Use the RK reference instead.` });
    return;
  }
  const stay = live[0] ?? rows[0]!;
  const problem = phoneUpdateProblem({ status: stay.status, checkOut: stay.check_out, guestPhone: stay.guest_phone }, parsed.phone, todayInIndia());
  if (problem) {
    res.status(409).json({ error: problem });
    return;
  }
  // updateBooking also wakes the outbox, so the ID request goes out on the next run.
  await updateBooking(stay.id, { guestPhone: parsed.phone }, "Ryan");
  logger.info({ bookingId: stay.id, ending: phoneEnding(parsed.phone) }, "Guest phone added from Agent Ryan");
  res.json({
    reference: stay.reference,
    source: stay.source,
    firstName: (stay.guest_name ?? "").trim().split(/\s+/)[0] || null,
    checkIn: stay.check_in,
    checkOut: stay.check_out,
    phoneEnding: phoneEnding(parsed.phone),
  });
});

export default router;
