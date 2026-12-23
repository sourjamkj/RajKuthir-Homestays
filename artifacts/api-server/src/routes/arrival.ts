import { Router, type IRouter } from "express";
import QRCode from "qrcode";
import { and, eq, sql } from "drizzle-orm";
import { bookings, db } from "@workspace/db";

import { requireAdmin } from "../lib/admin-auth";
import { queueDepositOnArrival, queueStayPortalOnArrival, sendCollabNotesOnArrival } from "../lib/arrival";
import { depositPaidAtFor } from "../lib/deposit-repo";
import { cleanReference, phoneEndsWith } from "../lib/arrival-rules";
import { logger } from "../lib/logger";
import { runNotifications } from "../lib/notifications";
import { createLimiter } from "../lib/rate-limit";
import { SITE_ORIGIN } from "../lib/seo";

/**
 * Step 6 of the owner's flow (15 Dec 2026): on arrival the Pay deposit message goes at once,
 * by the console's "Guest arrived" button or by the guest scanning the arrival QR at the villa.
 * The QR page only ever sends to the WhatsApp number already on the booking, and answers a
 * stranger exactly as it answers a guest, so it gives nothing away.
 */
const router: IRouter = Router();

const send = () => void runNotifications().catch((error) => logger.warn({ err: error }, "Drain after arrival failed"));

router.post("/admin/bookings/:bookingId/arrived", requireAdmin, async (req, res) => {
  const bookingId = typeof req.params.bookingId === "string" ? req.params.bookingId : "";
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) {
    res.status(400).json({ error: "Invalid booking." });
    return;
  }
  // The guest is here, whatever the deposit step says: a collab guest's notes go now.
  const collabNotes = await sendCollabNotesOnArrival(bookingId).catch(() => 0);
  const out = await queueDepositOnArrival(bookingId);
  if (collabNotes) send();
  if (!out.ok) {
    res.status(out.status).json({ error: out.error });
    return;
  }
  send();
  res.json({ ok: true, phoneEnd: out.phoneEnd });
});

const arriveLimiter = createLimiter(10, 60 * 60 * 1000);
const SAME_ANSWER = "If these details match a stay checking in, your link is on its way to the WhatsApp number on your booking: the deposit link, or your stay page once the deposit is paid.";

router.post("/arrive", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!arriveLimiter(req.ip ?? "unknown")) {
    res.status(429).json({ error: "Too many tries. Please ask the caretaker for help." });
    return;
  }
  const reference = cleanReference(req.body?.reference);
  if (reference) {
    const [booking] = await db
      .select({ id: bookings.id, guestPhone: bookings.guestPhone })
      .from(bookings)
      .where(and(sql`upper(${bookings.reference}) = ${reference}`, eq(bookings.status, "confirmed")))
      .limit(1);
    if (booking && phoneEndsWith(booking.guestPhone, req.body?.phoneLast4)) {
      // One QR for both (owner, 21 Dec 2026): the deposit link until it's paid, then the stay portal.
      const paid = (await depositPaidAtFor(booking.id).catch(() => null)) !== null;
      const out = paid ? await queueStayPortalOnArrival(booking.id) : await queueDepositOnArrival(booking.id);
      const collabNotes = await sendCollabNotesOnArrival(booking.id).catch(() => 0);
      if (out.ok || collabNotes) send();
      logger.info({ bookingId: booking.id, queued: out.ok, portal: paid }, "Arrival QR used");
    }
  }
  res.json({ ok: true, message: SAME_ANSWER });
});

/** The QR to print and keep at the villa: it opens the arrival page. */
router.get("/arrive/qr.svg", async (_req, res) => {
  res.setHeader("Content-Type", "image/svg+xml");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(await QRCode.toString(`${SITE_ORIGIN}/arrive`, { type: "svg", errorCorrectionLevel: "M", margin: 2 }));
});

export default router;
