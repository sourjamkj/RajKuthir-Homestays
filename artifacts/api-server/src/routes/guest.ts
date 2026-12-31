import { Router, type IRouter } from "express";
import { requireAdmin } from "../lib/admin-auth";
import { getGuestInfo, setGuestInfo } from "../lib/guest-info-repo";
import { lookupBooking, todayInIndia } from "../lib/guest-lookup";
import { guestTier } from "../lib/booking-flow-rules";
import { stayIdsVerified } from "../lib/guest-onboarding-repo";
import { depositPaidAtFor } from "../lib/deposit-repo";
import { balanceSettled } from "../lib/invoices";
import { notifyOwner } from "../lib/owner-alerts";
import { caretakerWhatsappNumber, ownerWhatsappNumber } from "../lib/owner-settings-state";
import { stayPack, wifiMissingAlert } from "../lib/stay-pack-rules";
import { wifiQrSvg } from "../lib/wifi-qr";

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
  not_open:
    "The Wi-Fi, contacts and arrival details open on your check-in day once every guest's ID is verified and the refundable security deposit and any balance are paid, and close at the 11 am check-out.",
} as const;

/**
 * Owner's steps 8-9 (15 Dec 2026): the arrival pack only for a guest staying now, with the
 * deposit paid, until the 11 am check-out, and only with the mobile number on the booking.
 */
async function packClosed(result: { bookingId: string; phoneOnFile: boolean; booking: { checkIn: string; checkOut: string } }): Promise<boolean> {
  if (!result.phoneOnFile) return true;
  const paid = (await depositPaidAtFor(result.bookingId).catch(() => null)) !== null;
  return guestTier({ status: "confirmed", checkIn: result.booking.checkIn, checkOut: result.booking.checkOut, depositPaid: paid, idsVerified: await stayIdsVerified(result.bookingId).catch(() => false), balancePaid: await balanceSettled(result.bookingId) }, new Date()) !== "in_house";
}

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

  if (await packClosed(result)) {
    res.status(403).json({ error: MESSAGES.not_open, reason: "not_open" });
    return;
  }

  const info = await getGuestInfo();

  if (!info.wifiPassword) {
    void notifyOwner({ event: "guest_wants_host", ...wifiMissingAlert({ bookingId: result.bookingId, guestName: result.booking.guestName, reference: result.booking.reference }, todayInIndia()), href: "/admin/guest-info", urgent: true });
  }
  // The same contacts as the stay page: the owner's saved list, or the villa's standing one.
  const { contacts } = stayPack(info, { host: ownerWhatsappNumber(), caretaker: caretakerWhatsappNumber() });
  res.json({ booking: result.booking, info: { ...info, contacts, wifiQrSvg: await wifiQrSvg(info) } });
});

/**
 * Public. The Cafe Soi order page (/order): the guest's booking ID (our RK-
 * reference, confirmation number, or the OTA's own number) fills in their
 * name for an order they then send from their own WhatsApp. Only while they
 * are staying; returns nothing beyond what the order message needs.
 */
router.post("/guest/order-lookup", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const key = req.ip ?? "unknown";
  if (tooMany(key)) {
    res.status(429).json({ error: "Too many attempts. Please wait a few minutes, or message us on WhatsApp." });
    return;
  }
  const raw = req.body?.reference;
  const reference = typeof raw === "string" ? raw : "";
  if (!reference.trim()) {
    res.status(400).json({ error: "Enter your booking ID." });
    return;
  }
  const today = todayInIndia();
  const result = await lookupBooking(reference, null, today, { checkPhone: false, channelRef: true });
  if (!result.ok || result.booking.checkIn > today) {
    recordMiss(key);
    const error = !result.ok && result.reason === "ended"
      ? "That stay has already ended. Hope to see you again!"
      : result.ok
        ? "Ordering opens on your check-in day."
        : "We could not find a current stay with that booking ID. Check it against your confirmation, or message us on WhatsApp.";
    res.status(404).json({ error });
    return;
  }
  const { guestName, reference: ref, checkOut, guests } = result.booking;
  res.json({ guestName, reference: ref, checkOut, guests });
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
