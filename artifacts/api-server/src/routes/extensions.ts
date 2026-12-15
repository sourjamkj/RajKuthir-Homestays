import { Router, type IRouter } from "express";

import { requireAdmin } from "../lib/admin-auth";
import { confirmExtension, listExtendable, quoteExtension } from "../lib/booking-extension-repo";
import { logger } from "../lib/logger";
import { recordOwnerAudit } from "./wa-inbox";

/**
 * Extending a stay from the owner console: which stays have free nights next
 * to them, the price of the added nights, and the confirm. Owner only; sends
 * nothing to the guest. The guest's scheduled messages move with the dates.
 */

const router: IRouter = Router();
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const isId = (raw: unknown): raw is string => typeof raw === "string" && /^[0-9a-f-]{36}$/i.test(raw);
const isDate = (raw: unknown): raw is string => typeof raw === "string" && ISO.test(raw);

function stayOf(body: Record<string, unknown>, prefix = "") {
  const checkIn = body[prefix ? `${prefix}CheckIn` : "checkIn"];
  const checkOut = body[prefix ? `${prefix}CheckOut` : "checkOut"];
  return isDate(checkIn) && isDate(checkOut) ? { checkIn, checkOut } : null;
}

router.get("/admin/extensions", requireAdmin, async (_req, res) => {
  try {
    res.json({ stays: await listExtendable() });
  } catch (error) {
    logger.error({ err: error }, "Could not list extendable stays");
    res.status(500).json({ error: "Could not check which stays can be extended." });
  }
});

router.post("/admin/bookings/:id/extension/quote", requireAdmin, async (req, res) => {
  const next = stayOf(req.body ?? {});
  if (!isId(req.params.id) || !next) {
    res.status(400).json({ error: "Choose the new check-in and check-out." });
    return;
  }
  try {
    const result = await quoteExtension(req.params.id, next);
    if ("error" in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ quote: result.quote });
  } catch (error) {
    logger.error({ err: error, bookingId: req.params.id }, "Extension quote failed");
    res.status(500).json({ error: "Could not price the extension." });
  }
});

router.post("/admin/bookings/:id/extension", requireAdmin, async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const next = stayOf(body);
  const expected = stayOf(body, "expected");
  const rupees = body.amountRupees;
  const amountOk = rupees === undefined || (Number.isInteger(rupees) && (rupees as number) >= 0 && (rupees as number) <= 1_000_000);
  if (!isId(req.params.id) || !next || !expected || !amountOk) {
    res.status(400).json({ error: "Choose the new dates, and an amount in whole rupees." });
    return;
  }
  try {
    const result = await confirmExtension({
      bookingId: req.params.id,
      expected,
      next,
      amountPaise: rupees === undefined ? undefined : (rupees as number) * 100,
    });
    if ("error" in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    recordOwnerAudit(res, "booking.extended", {
      bookingId: req.params.id,
      from: expected,
      to: next,
      amountPaise: result.amountPaise,
      quotedPaise: result.quote.ok ? result.quote.totalPaise : null,
    });
    res.json({ booking: result.booking, amountPaise: result.amountPaise });
  } catch (error) {
    logger.error({ err: error, bookingId: req.params.id }, "Extension failed");
    res.status(500).json({ error: "Could not extend the stay. Nothing was changed." });
  }
});

export default router;
