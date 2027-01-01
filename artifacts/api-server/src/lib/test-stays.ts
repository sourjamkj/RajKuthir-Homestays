import { and, eq } from "drizzle-orm";
import { bookings, db, pool, whatsappMessages } from "@workspace/db";

import { confirmPaymentRequest } from "./book-pay-confirm";
import { hashPayToken, newPayToken } from "./book-pay-rules";
import { findById, pgStartStore } from "./book-pay-repo";
import { collabStayOf, createCoupon, ensureCouponTables, setCouponActive } from "./coupons-repo";
import { linkEnquiryToBooking } from "./enquiries-repo";

import { depositTokenFor } from "./deposit-repo";
import { ensureOnboarding } from "./guest-onboarding-repo";
import { todayInIndia } from "./guest-lookup";
import { createBooking, updateBooking } from "./ledger-repo";
import { approveMessage, scheduleForBooking } from "./notifications";
import { editMessageParams } from "./notifications-repo";
import { previewWith } from "./outbox-rules";
import { reminderPosts } from "./collab-stay-rules";
import { addDays } from "./review-rules";
import { SITE_ORIGIN } from "./seo";
import { TEST_STAYS_SQL } from "./test-stay-filter";

/**
 * Test stays (owner, 22 Dec 2026): a one-night stay on a number the owner gives (1 Jan 2027) so the owner can walk the
 * guest flow first-hand (ID upload, deposit, Stay details, Wi-Fi page). It stays off every calendar and Book & Pay,
 * and out of the caretaker's alerts, review asks, the management pack, the register and clash checks.
 * A collab test (owner, 31 Dec 2026) is the same stay on a free one-use code.
 * The mark lives in its own table (test-stay-filter.ts) so the bookings table keeps its shape.
 */

async function openTestStay(): Promise<{ id: string; reference: string | null } | null> {
  await pool.query(TEST_STAYS_SQL);
  const { rows } = await pool.query<{ id: string; reference: string | null }>(
    "SELECT b.id, b.reference FROM test_stays t JOIN bookings b ON b.id = t.booking_id WHERE b.status <> 'cancelled' LIMIT 1",
  );
  return rows[0] ?? null;
}

const TEST_GUEST = { name: "Sourja Mukherjee", guests: 2 };

type CollabTest = { code: string; confirmationPage: string; delivery: string };

export type TestStayStart =
  | { ok: true; bookingId: string; reference: string | null; phone: string; checkIn: string; checkOut: string; depositLink: string | null; collab?: CollabTest }
  | { ok: false; error: string };

/** Tonight's test stay on `phone`, with the IDs left to upload like any guest's. */
export async function startTestStay({ phone, collab = false, now = new Date() }: { phone: string; collab?: boolean; now?: Date }): Promise<TestStayStart> {
  const open = await openTestStay();
  if (open) return { ok: false, error: `Test stay ${open.reference ?? open.id} is still open; end it first.` };

  const checkIn = todayInIndia(now);
  // Saved as pending first: alerts, calendars and the message scheduler read only confirmed stays, so none sees it unmarked.
  const booking = await createBooking({
    source: "direct",
    guestName: TEST_GUEST.name,
    guestPhone: phone,
    checkIn,
    checkOut: addDays(checkIn, 1),
    guests: TEST_GUEST.guests,
    pets: 0,
    status: "pending",
    grossPaise: 0,
    receivedPaise: 0,
    note: "Owner's test stay: guest messages go only to the number given for the test; not on any calendar.",
  });
  await pool.query("INSERT INTO test_stays (booking_id) VALUES ($1)", [booking.id]);
  await ensureOnboarding(booking);
  // The collab path records the code first, then confirms, so the scheduler never sees the stay without it.
  const collabTest = collab ? await confirmOnFreeCode(booking, phone, now) : undefined;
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
    ...(collabTest ? { collab: collabTest } : {}),
  };
}

/**
 * Records the stay as paid for with a free code and confirms it through Book & Pay's own confirm, so the owner
 * gets exactly what a creator gets. The hold skips the public form's availability and peak checks: a test blocks no night.
 */
async function confirmOnFreeCode(booking: { id: string; reference: string | null; checkIn: string; checkOut: string }, phone: string, now: Date): Promise<CollabTest> {
  await ensureCouponTables();
  const coupon = await createCoupon({
    label: "Test collab (owner)", kind: "free", value: 0, minNights: 1, maxNights: 1, maxGuests: null, allowPets: false,
    weekdaysOnly: false, stayFrom: null, stayTo: null, hermesAllowed: false, maxUses: 1, expiresOn: booking.checkOut, cafeDinner: true,
  });
  const token = newPayToken();
  const created = await pgStartStore.withLock(async (tx) => {
    const hold = await pgStartStore.createHold(tx, {
      input: { name: TEST_GUEST.name, phone, email: null, requests: `Test collab, code ${coupon.code}`, checkIn: booking.checkIn, checkOut: booking.checkOut, adults: TEST_GUEST.guests, children: 0, pets: 0 },
      reference: booking.reference!,
      tokenHash: hashPayToken(token),
      totalPaise: 0,
      advancePaise: 0,
      advancePercent: 0,
      quoteSentAt: now,
      holdExpiresAt: new Date(now.getTime() + 60 * 60_000),
    });
    await pgStartStore.recordRedemption!(tx, hold.paymentRequestId, { id: coupon.id, listTotalPaise: 0 });
    return hold;
  });
  await linkEnquiryToBooking(created.enquiryId, booking.id);
  await updateBooking(booking.id, { status: "confirmed" }, "Claude");
  const found = await findById(created.paymentRequestId);
  const done = found ? await confirmPaymentRequest(found, { eventDetail: "complimentary stay (owner's collab test)" }) : null;
  if (!done?.ok) {
    await updateBooking(booking.id, { status: "cancelled", note: "Owner's collab test could not be confirmed." }, "Claude");
    await setCouponActive(coupon.id, false);
    throw new Error("Could not confirm the collab test stay.");
  }
  return { code: coupon.code, confirmationPage: `${SITE_ORIGIN}/pay#${token}`, delivery: done.body.deliverySummary };
}

/** Cancels the open test stay, which stops its unsent messages. Its records stay, still marked as a test. */
export async function endTestStay(): Promise<{ ok: true; reference: string | null } | { ok: false; error: string }> {
  const open = await openTestStay();
  if (!open) return { ok: false, error: "No test stay is open." };
  await updateBooking(open.id, { status: "cancelled", note: "Owner's test stay, ended." }, "Claude");
  return { ok: true, reference: open.reference };
}

/**
 * Sends the open collab test stay's post note now, worded as the guest gets it before arrival (asks to confirm)
 * or at check-out. The queued note then carries on with its later reminders.
 */
export async function sendTestPostsNote(stage: "pre_arrival" | "check_out"): Promise<{ ok: true; to: string; preview: string } | { ok: false; error: string }> {
  const open = await openTestStay();
  const [booking] = open ? await db.select().from(bookings).where(eq(bookings.id, open.id)).limit(1) : [];
  const collab = booking ? await collabStayOf(booking.reference) : null;
  if (!booking || !collab) return { ok: false, error: "No collab test stay is open." };
  await scheduleForBooking(booking);
  const [note] = await db.select().from(whatsappMessages)
    .where(and(eq(whatsappMessages.bookingId, booking.id), eq(whatsappMessages.kind, "collab_deliverables"))).limit(1);
  if (!note) return { ok: false, error: "This stay has no post note queued. Collab messages may be switched off (COLLAB_MESSAGES)." };
  const dayBefore = new Date(`${addDays(booking.checkIn, -1)}T10:00:00+05:30`);
  const params = note.templateParams.map((p, i) => (i === 1 ? reminderPosts(collab.deliverablesNote, booking.checkIn, stage === "pre_arrival" ? dayBefore : new Date()) : p));
  const preview = previewWith(note.preview, note.templateParams, params);
  if (!(await editMessageParams(note.id, params, preview))) return { ok: false, error: "The post note can't be changed any more (cancelled or being sent)." };
  const sent = await approveMessage(note.id);
  return sent.ok ? { ok: true, to: note.toPhone, preview } : { ok: false, error: sent.error };
}
