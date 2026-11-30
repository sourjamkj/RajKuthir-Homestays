import { createReadStream, statSync } from "node:fs";
import { Router, type IRouter } from "express";
import { requireAdmin } from "../lib/admin-auth";
import { logger } from "../lib/logger";
import {
  getGuestInfo,
  hasGuestInfo,
  setGuestInfo,
} from "../lib/guest-info-repo";
import { lookupBooking, normalisePhone } from "../lib/guest-lookup";
import { PACK_CANDIDATES, findPackPdf } from "../lib/arrival-pack";
import { and, gte, lte, ne } from "drizzle-orm";
import { bookings, db } from "@workspace/db";
import { CAFE_MENU, CAFE_PHONE } from "@workspace/admin-client/cafe-menu";
import { caretakerTemplate } from "../lib/caretaker-alerts";
import { toE164 } from "../lib/caretaker-rules";
import { caretakerWhatsappNumber, ownerWhatsappNumber } from "../lib/owner-settings-state";
import { isWhatsappEnabled, sendTemplate } from "../lib/whatsapp-client";
import { notifyOwner } from "../lib/owner-alerts";
import {
  VILLA_REQUESTS,
  VILLA_SPOTS,
  cafeOpen,
  istClock,
  isInHouse,
  oneLine,
  priceCafeOrder,
  priceRequests,
  spotOf,
  villaMessageText,
  villaTemplateParams,
  type StayBooking,
} from "../lib/villa-orders-rules";

const router: IRouter = Router();

/**
 * Rate limiting for the public lookup.
 *
 * Deliberately its OWN counter rather than the one in admin-auth: those are
 * keyed by IP, and a guest fumbling their reference from the house Wi-Fi must
 * never be able to lock the owner out of the admin login from the same address.
 */
const MAX_ATTEMPTS = 12;
const WINDOW_MS = 15 * 60 * 1000;
const attempts = new Map<string, { count: number; resetAt: number }>();

function tooMany(key: string, now = Date.now()): boolean {
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) return false;
  return entry.count >= MAX_ATTEMPTS;
}

function recordMiss(key: string, now = Date.now()): void {
  const entry = attempts.get(key);

  if (!entry || entry.resetAt <= now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
  } else {
    entry.count += 1;
  }

  // Keep the map from growing without bound on a long-running process.
  if (attempts.size > 500) {
    for (const [candidate, value] of attempts) {
      if (value.resetAt <= now) attempts.delete(candidate);
    }
  }
}

const MESSAGES = {
  not_found:
    "We could not find that booking reference. Check it against your confirmation, or message the host and we will sort it out.",
  ended:
    "That stay has already ended, so the arrival details are no longer available. Do come back.",
  cancelled:
    "That booking shows as cancelled. If that is wrong, please message the host.",
  phone_mismatch:
    "That mobile number does not match the one on this booking. Use the number you booked with, or message the host.",
} as const;

/**
 * Public. A guest enters the reservation number from their confirmation and
 * gets the arrival pack — but only while the stay is still running. The
 * details are never rendered into the public bundle; they are fetched here,
 * after a match, and never cached.
 */
router.post("/guest/lookup", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");

  const key = req.ip ?? "unknown";

  if (tooMany(key)) {
    res.status(429).json({
      error: "Too many attempts. Please wait a few minutes, or message the host.",
    });
    return;
  }

  const raw = req.body?.reference;
  const reference = typeof raw === "string" ? raw : "";
  const rawPhone = req.body?.phone;
  const phone = typeof rawPhone === "string" ? rawPhone : "";

  if (!reference.trim()) {
    res.status(400).json({ error: "Enter your booking reference." });
    return;
  }

  const result = await lookupBooking(reference, phone);

  if (!result.ok) {
    recordMiss(key);
    res.status(404).json({ error: MESSAGES[result.reason], reason: result.reason });
    return;
  }

  const info = await getGuestInfo();

  if (!hasGuestInfo(info)) {
    // Better an honest message than a page of empty fields.
    res.status(503).json({
      error:
        "Your booking is confirmed, but the arrival details have not been published yet. Please message the host.",
    });
    return;
  }

  res.json({ booking: result.booking, info });
});

/**
 * The same reference check as /guest/lookup, then the PDF itself.
 *
 * A POST rather than a GET with a token in the query string: a URL carrying a
 * booking reference would end up in browser history, in any link a guest
 * forwards, and in our own access logs. The body keeps it out of all three.
 */
router.post("/guest/pack.pdf", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");

  const key = req.ip ?? "unknown";

  if (tooMany(key)) {
    res.status(429).json({ error: "Too many attempts. Please wait a few minutes." });
    return;
  }

  const raw = req.body?.reference;
  const reference = typeof raw === "string" ? raw : "";
  const rawPhone = req.body?.phone;
  const phone = typeof rawPhone === "string" ? rawPhone : "";

  if (!reference.trim()) {
    res.status(400).json({ error: "Enter your booking reference." });
    return;
  }

  const result = await lookupBooking(reference, phone);

  if (!result.ok) {
    recordMiss(key);
    res.status(404).json({ error: MESSAGES[result.reason], reason: result.reason });
    return;
  }

  const file = findPackPdf();

  if (!file) {
    logger.warn({ tried: PACK_CANDIDATES }, "Arrival pack PDF not found on disk");
    res.status(503).json({
      error: "The arrival pack is not available right now. Please message the host.",
    });
    return;
  }

  res.type("application/pdf");
  res.setHeader(
    "Content-Disposition",
    'inline; filename="raj-kuthir-arrival-pack.pdf"',
  );
  res.setHeader("Content-Length", String(statSync(file).size));
  createReadStream(file).pipe(res);
});

/* ------------------------------------------------------------------ *
 * Villa QR (/stay): order from Cafe Soi or ask the caretaker.
 * ------------------------------------------------------------------ */

/** The booking staying in the villa right now whose phone matches, or null. */
async function inHouseByPhone(rawPhone: unknown, now = new Date()): Promise<(StayBooking & { id: string }) | null> {
  const phone = normalisePhone(typeof rawPhone === "string" ? rawPhone : "");
  if (!phone) return null;
  const today = istClock(now).date;
  const rows = await db
    .select({
      id: bookings.id,
      status: bookings.status,
      guestName: bookings.guestName,
      guestPhone: bookings.guestPhone,
      guests: bookings.guests,
      pets: bookings.pets,
      checkIn: bookings.checkIn,
      checkOut: bookings.checkOut,
    })
    .from(bookings)
    .where(and(lte(bookings.checkIn, today), gte(bookings.checkOut, today), ne(bookings.status, "cancelled")));
  return rows.find((b) => normalisePhone(b.guestPhone) === phone && isInHouse(b, now)) ?? null;
}

// Ships off: until the owner sets VILLA_QR_AUTO_SEND=true, the guest sends the prepared message from their own WhatsApp.
function villaAutoSend(): boolean {
  return process.env["VILLA_QR_AUTO_SEND"] === "true" && Boolean(caretakerTemplate()) && isWhatsappEnabled();
}

function cafeNumber(): string | null {
  return toE164(process.env["CAFE_WHATSAPP"]?.trim() || CAFE_PHONE);
}

// shortcut: in-memory, resets on deploy; fine for one villa, move to the DB if orders are ever stored.
const sendsByBooking = new Map<string, number[]>();
const MAX_SENDS_PER_HOUR = 8;

function tooManySends(bookingId: string, now = Date.now()): boolean {
  const recent = (sendsByBooking.get(bookingId) ?? []).filter((t) => t > now - 3_600_000);
  sendsByBooking.set(bookingId, recent);
  if (recent.length >= MAX_SENDS_PER_HOUR) return true;
  recent.push(now);
  return false;
}

const NOT_STAYING =
  "We could not find a stay in the villa today for that number. Use the mobile number you booked with, or call the caretaker.";

/** Public. The guest's mobile number opens the page for whoever is staying today. */
router.post("/guest/villa/open", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const key = req.ip ?? "unknown";
  if (tooMany(key)) {
    res.status(429).json({ error: "Too many attempts. Please wait a few minutes, or call the caretaker." });
    return;
  }
  const booking = await inHouseByPhone(req.body?.phone);
  if (!booking) {
    recordMiss(key);
    res.status(404).json({ error: NOT_STAYING });
    return;
  }
  const info = await getGuestInfo();
  res.json({
    firstName: booking.guestName?.split(" ")[0] ?? null,
    checkOut: booking.checkOut,
    wifi: info.wifiSsid || info.wifiPassword ? { ssid: info.wifiSsid, password: info.wifiPassword } : null,
    cafeOpen: cafeOpen(new Date()),
    autoSend: villaAutoSend(),
    requests: VILLA_REQUESTS,
    spots: VILLA_SPOTS,
  });
});

/** Public. Prices the order on the server, then sends it, or hands back a WhatsApp link to send it. */
router.post("/guest/villa/send", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const key = req.ip ?? "unknown";
  if (tooMany(key)) {
    res.status(429).json({ error: "Too many attempts. Please wait a few minutes, or call the caretaker." });
    return;
  }
  const booking = await inHouseByPhone(req.body?.phone);
  if (!booking) {
    recordMiss(key);
    res.status(404).json({ error: NOT_STAYING });
    return;
  }
  const kind = req.body?.kind === "cafe" ? "cafe" : req.body?.kind === "request" ? "request" : null;
  if (!kind) {
    res.status(400).json({ error: "That could not be read. Please try again." });
    return;
  }
  if (kind === "cafe" && !cafeOpen(new Date())) {
    res.status(409).json({ error: "Cafe Soi takes orders from 10 am to 9 pm. Please order again when it opens." });
    return;
  }
  const priced = kind === "cafe" ? priceCafeOrder(CAFE_MENU, req.body?.items) : priceRequests(req.body?.items);
  if (!priced.ok) {
    res.status(400).json({ error: priced.error });
    return;
  }
  if (tooManySends(booking.id)) {
    res.status(429).json({ error: "That is a lot of orders in an hour. Please call the caretaker for anything more." });
    return;
  }

  const message = { kind, booking, priced, spot: spotOf(req.body?.spot), note: oneLine(req.body?.note, 200) } as const;
  const to = kind === "cafe" ? [cafeNumber()] : [...new Set([toE164(caretakerWhatsappNumber()), toE164(ownerWhatsappNumber())])];
  const recipients = to.filter((n): n is string => Boolean(n));
  const fallbackTo = recipients[0]?.replace(/^\+/, "") ?? "";
  const whatsappUrl = `https://wa.me/${fallbackTo}?text=${encodeURIComponent(villaMessageText(message))}`;

  if (!villaAutoSend() || recipients.length === 0) {
    res.json({ sent: false, whatsappUrl, total: priced.total });
    return;
  }

  const params = villaTemplateParams(message);
  const results = await Promise.all(
    recipients.map((n) =>
      sendTemplate({ to: n.replace(/^\+/, ""), templateName: caretakerTemplate()!, params }).catch((error) => ({
        ok: false as const,
        error: String(error),
        retryable: true,
      })),
    ),
  );
  // The cafe (or caretaker) number must get it; the owner's copy is a bonus.
  if (results[0]?.ok) {
    res.json({ sent: true, total: priced.total });
    return;
  }

  const error = results[0] && !results[0].ok ? results[0].error.slice(0, 200) : "unknown";
  logger.warn({ kind, error }, "Villa QR message could not be sent");
  void notifyOwner({
    event: "message_failed",
    title: kind === "cafe" ? "Cafe Soi order not delivered" : "Caretaker request not delivered",
    body: `${booking.guestName ?? "Guest"} sent a ${kind === "cafe" ? "Cafe Soi order" : "request"} from the villa QR, but WhatsApp failed (${error}). The guest was offered their own WhatsApp instead.`,
    href: "/admin/whatsapp",
  });
  res.json({ sent: false, failed: true, whatsappUrl, total: priced.total });
});

router.get("/admin/guest-info", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(await getGuestInfo());
});

router.put("/admin/guest-info", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(await setGuestInfo(req.body));
});

export default router;
