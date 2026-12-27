import { Router, type IRouter } from "express";

import { requireAdmin } from "../lib/admin-auth";
import { confirmExtension, listExtendable, quoteExtension, undoLastExtension } from "../lib/booking-extension-repo";
import { logger } from "../lib/logger";
import { MAX_HEADS_INPUT } from "../lib/party";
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

const wholeIn = (raw: unknown, min: number, max: number): number | undefined | null =>
  raw === undefined || raw === null ? undefined : Number.isInteger(raw) && (raw as number) >= min && (raw as number) <= max ? (raw as number) : null;

/** The new dates plus any new guest and pet counts, and the owner's rate per added guest per night. */
function changeOf(body: Record<string, unknown>) {
  const stay = stayOf(body);
  const guests = wholeIn(body.guests, 1, MAX_HEADS_INPUT);
  const pets = wholeIn(body.pets, 0, 6);
  const guestRupees = wholeIn(body.extraGuestNightRupees, 0, 10_000);
  if (!stay || guests === null || pets === null || guestRupees === null) return null;
  return {
    next: { ...stay, ...(guests !== undefined ? { guests } : {}), ...(pets !== undefined ? { pets } : {}) },
    extraGuestNightPaise: guestRupees === undefined ? undefined : guestRupees * 100,
  };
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
  const change = changeOf(req.body ?? {});
  if (!isId(req.params.id) || !change) {
    res.status(400).json({ error: "Choose the new check-in and check-out, and guests and pets as whole numbers." });
    return;
  }
  try {
    // A quote never refuses "nothing changed": the owner may be pricing an extra charge alone.
    const result = await quoteExtension(req.params.id, change.next, { chargeOnly: true, extraGuestNightPaise: change.extraGuestNightPaise });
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
  const change = changeOf(body);
  const expected = stayOf(body, "expected");
  const rupees = body.amountRupees;
  const amountOk = rupees === undefined || (Number.isInteger(rupees) && (rupees as number) >= 0 && (rupees as number) <= 1_000_000);
  const what = typeof body.what === "string" ? body.what.replace(/\s+/g, " ").trim().slice(0, 80) : undefined;
  if (!isId(req.params.id) || !change || !expected || !amountOk) {
    res.status(400).json({ error: "Choose the new dates, guests and pets, and an amount in whole rupees." });
    return;
  }
  const next = change.next;
  try {
    const result = await confirmExtension({
      bookingId: req.params.id,
      expected,
      next,
      amountPaise: rupees === undefined ? undefined : (rupees as number) * 100,
      extraGuestNightPaise: change.extraGuestNightPaise,
      what,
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
    res.status(500).json({ error: "Could not change the stay. Nothing was changed." });
  }
});

router.post("/admin/bookings/:id/extension/undo", requireAdmin, async (req, res) => {
  if (!isId(req.params.id)) {
    res.status(400).json({ error: "No booking has that id." });
    return;
  }
  try {
    const result = await undoLastExtension(req.params.id);
    if ("error" in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    recordOwnerAudit(res, "booking.extension_undone", { bookingId: req.params.id, amountPaise: result.amountPaise, restored: result.restored });
    res.json(result);
  } catch (error) {
    logger.error({ err: error, bookingId: req.params.id }, "Undo of a stay change failed");
    res.status(500).json({ error: "Could not undo the change. Nothing was changed." });
  }
});

export default router;
