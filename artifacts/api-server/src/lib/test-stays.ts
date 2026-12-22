import { eq } from "drizzle-orm";
import { db, guestOnboarding, pool } from "@workspace/db";

import { depositTokenFor } from "./deposit-repo";
import { ensureOnboarding } from "./guest-onboarding-repo";
import { todayInIndia } from "./guest-lookup";
import { createBooking, updateBooking } from "./ledger-repo";
import { ownerWhatsappNumber } from "./owner-settings-state";
import { addDays } from "./review-rules";
import { SITE_ORIGIN } from "./seo";
import { TEST_STAYS_SQL } from "./test-stay-filter";

/**
 * Test stays (owner, 22 Dec 2026): a one-night stay on the owner's own WhatsApp so the owner can walk the
 * guest messages first-hand (deposit, Stay details, Wi-Fi page). It stays off every calendar and Book & Pay,
 * and out of the caretaker's alerts, review asks, the management pack, the register and clash checks.
 * The mark lives in its own table (test-stay-filter.ts) so the bookings table keeps its shape.
 */

async function openTestStay(): Promise<{ id: string; reference: string | null } | null> {
  await pool.query(TEST_STAYS_SQL);
  const { rows } = await pool.query<{ id: string; reference: string | null }>(
    "SELECT b.id, b.reference FROM test_stays t JOIN bookings b ON b.id = t.booking_id WHERE b.status <> 'cancelled' LIMIT 1",
  );
  return rows[0] ?? null;
}

export type TestStayStart =
  | { ok: true; bookingId: string; reference: string | null; phone: string; checkIn: string; checkOut: string; depositLink: string | null }
  | { ok: false; error: string };

/** Tonight's test stay on the owner's number, ID marked verified so the check-in messages aren't held for one. */
export async function startTestStay(now = new Date()): Promise<TestStayStart> {
  const open = await openTestStay();
  if (open) return { ok: false, error: `Test stay ${open.reference ?? open.id} is still open; end it first.` };

  const checkIn = todayInIndia(now);
  const phone = ownerWhatsappNumber();
  // Saved as pending first: alerts, calendars and the message scheduler read only confirmed stays, so none sees it unmarked.
  const booking = await createBooking({
    source: "direct",
    guestName: "Test stay (owner)",
    guestPhone: phone,
    checkIn,
    checkOut: addDays(checkIn, 1),
    guests: 1,
    pets: 0,
    status: "pending",
    grossPaise: 0,
    receivedPaise: 0,
    note: "Owner's test stay: guest messages go only to the owner's own number; not on any calendar.",
  });
  await pool.query("INSERT INTO test_stays (booking_id) VALUES ($1)", [booking.id]);
  await ensureOnboarding(booking);
  await db.update(guestOnboarding).set({ status: "verified", completedAt: now }).where(eq(guestOnboarding.bookingId, booking.id));
  await updateBooking(booking.id, { status: "confirmed" }, "Claude");
  const deposit = await depositTokenFor(booking.id);

  return {
    ok: true,
    bookingId: booking.id,
    reference: booking.reference,
    phone,
    checkIn,
    checkOut: booking.checkOut,
    depositLink: deposit ? `${SITE_ORIGIN}/deposit/${deposit.token}` : null,
  };
}

/** Cancels the open test stay, which stops its unsent messages. Its records stay, still marked as a test. */
export async function endTestStay(): Promise<{ ok: true; reference: string | null } | { ok: false; error: string }> {
  const open = await openTestStay();
  if (!open) return { ok: false, error: "No test stay is open." };
  await updateBooking(open.id, { status: "cancelled", note: "Owner's test stay, ended." }, "Claude");
  return { ok: true, reference: open.reference };
}
