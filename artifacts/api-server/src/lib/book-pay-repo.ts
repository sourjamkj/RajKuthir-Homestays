import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import {
  appSettings,
  bookings,
  calendarEvents,
  db,
  enquiries,
  paymentEvents,
  paymentRequests,
  type Enquiry,
  type PaymentRequest,
} from "@workspace/db";

import type { DateRange } from "./availability";
import {
  DEFAULT_BOOK_PAY_SETTINGS,
  extendedHold,
  hashPayToken,
  isNotMigrated,
  isUniqueViolation,
  liveHoldRanges,
  parseSettings,
  type BookPaySettings,
  type HoldRow,
} from "./book-pay-rules";
import type { HoldRecord, StartStore } from "./book-pay-start";
import type { OwnHold } from "./booking-dedupe-rules";
import { findCouponById, recordRedemption, redemptionFor, usesLeft } from "./coupons-repo";
import { holdCouponProblem } from "./coupon-rules";
import { holdExpiryOf } from "./enquiry-hold";
import { logger } from "./logger";
import { STAY_CHANGE_HOLD_MINUTES, stayChangeHoldRanges } from "./stay-change-rules";
import { withoutTestStays } from "./test-stay-filter";

/**
 * Database side of Book & Pay. Every decision is in book-pay-rules.ts; this
 * file only reads and writes.
 */

const SETTINGS_KEY = "book_pay.settings";

/**
 * Arbitrary constant for pg_advisory_xact_lock. Every /book/start takes the
 * same lock, so holds are created strictly one at a time. Bookings arrive a
 * few times a week; serialising them costs nothing and removes the race.
 */
const START_LOCK_KEY = 7_302_026;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

export { isNotMigrated, isUniqueViolation };

/* ------------------------------- settings ------------------------------ */

export async function getBookPaySettings(): Promise<BookPaySettings> {
  const [row] = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.key, SETTINGS_KEY));
  return row ? parseSettings(row.value) : DEFAULT_BOOK_PAY_SETTINGS;
}

export async function saveBookPaySettings(settings: BookPaySettings): Promise<void> {
  const value = JSON.stringify(settings);
  await db
    .insert(appSettings)
    .values({ key: SETTINGS_KEY, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
}

/* ---------------------------- holds and dates -------------------------- */

async function holdRows(executor: Executor): Promise<HoldRow[]> {
  const rows = await executor
    .select({
      id: paymentRequests.id,
      status: paymentRequests.status,
      holdExpiresAt: paymentRequests.holdExpiresAt,
      checkIn: enquiries.checkIn,
      checkOut: enquiries.checkOut,
    })
    .from(paymentRequests)
    .innerJoin(enquiries, eq(enquiries.id, paymentRequests.enquiryId))
    .where(inArray(paymentRequests.status, ["awaiting_payment", "submitted"]));

  return rows.filter(
    (row): row is HoldRow => row.checkIn !== null && row.checkOut !== null,
  );
}

/**
 * Live self-serve holds as date ranges, for the public calendar and the
 * iCal feed the OTAs read.
 *
 * NEVER throws. These ranges are added to the availability feed and the OTA
 * export; if this table is missing (migration not run yet) or the query
 * fails, the right answer is "no holds", not a broken calendar for every
 * channel. The failure is logged.
 */
export async function readLiveHolds(now = new Date()): Promise<Array<DateRange & { id: string }>> {
  try {
    return liveHoldRanges(await holdRows(db), now);
  } catch (error) {
    if (isNotMigrated(error)) return [];
    logger.error({ err: error }, "Could not read Book & Pay holds; treating as none");
    return [];
  }
}

/** Everything a new guest cannot book over, read through the given executor. */
/**
 * Added nights of a guest's approved stay change while its 30-minute payment link
 * is live (stay-change-rules.ts). Each carries its bookingId, so that booking's own
 * change is not refused by its own hold. Empty until the table exists.
 */
async function stayChangeHolds(executor: Executor, now: Date): Promise<Array<DateRange & { bookingId: string }>> {
  const exists = await executor.execute(sql`select to_regclass('public.stay_change_requests') is not null as ok`);
  if (!(exists.rows[0] as { ok?: boolean } | undefined)?.ok) return [];
  const since = new Date(now.getTime() - STAY_CHANGE_HOLD_MINUTES * 60_000);
  const { rows } = await executor.execute(sql`
    select booking_id as "bookingId", old_check_in::text as "oldCheckIn", old_check_out::text as "oldCheckOut",
           new_check_in::text as "newCheckIn", new_check_out::text as "newCheckOut", decided_at as "decidedAt"
      from stay_change_requests where status = 'link_sent' and decided_at > ${since}`);
  return stayChangeHoldRanges(
    (rows as Array<{ bookingId: string; oldCheckIn: string; oldCheckOut: string; newCheckIn: string; newCheckOut: string; decidedAt: string | Date }>).map((r) => ({ ...r, decidedAt: new Date(r.decidedAt) })),
    now,
  );
}

async function takenRanges(executor: Executor, now: Date): Promise<DateRange[]> {
  const [events, confirmed, holds, changes] = await Promise.all([
    executor
      .select({ startDate: calendarEvents.startDate, endDate: calendarEvents.endDate })
      .from(calendarEvents)
      .where(eq(calendarEvents.status, "confirmed")),
    executor
      .select({ id: bookings.id, startDate: bookings.checkIn, endDate: bookings.checkOut })
      .from(bookings)
      .where(eq(bookings.status, "confirmed"))
      .then(withoutTestStays),
    holdRows(executor),
    stayChangeHolds(executor, now),
  ]);

  return [...events, ...confirmed, ...liveHoldRanges(holds, now), ...changes];
}

/** The Postgres-backed store for startHold: one transaction, one lock. */
export const pgStartStore: StartStore<Tx> = {
  withLock(work) {
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${START_LOCK_KEY})`);
      return work(tx);
    });
  },

  takenRanges(tx, now) {
    return takenRanges(tx, now);
  },

  async createHold(tx, record: HoldRecord) {
    const { input } = record;

    // The enquiry is the same row the owner-led flow uses: quoted, "contacted",
    // with quote_sent_at as the start of its hold. Nothing new to learn.
    const [enquiry] = await tx
      .insert(enquiries)
      .values({
        name: input.name,
        phone: input.phone,
        email: input.email,
        checkIn: input.checkIn,
        checkOut: input.checkOut,
        adults: input.adults,
        children: input.children,
        pets: input.pets,
        requests: input.requests,
        status: "contacted",
        quotedTotalPaise: record.totalPaise,
        quotedAdvancePaise: record.advancePaise,
        quoteSentAt: record.quoteSentAt,
        // The enquiry's own hold, as before: HOLD_HOURS from the quote (the pay page's deadline is on the request).
        holdExpiresAt: holdExpiryOf(record.quoteSentAt),
      })
      .returning({ id: enquiries.id });

    const [request] = await tx
      .insert(paymentRequests)
      .values({
        enquiryId: enquiry!.id,
        tokenHash: record.tokenHash,
        reference: record.reference,
        totalPaise: record.totalPaise,
        advancePaise: record.advancePaise,
        advancePercent: record.advancePercent,
        holdExpiresAt: record.holdExpiresAt,
      })
      .returning({ id: paymentRequests.id });

    await tx.insert(paymentEvents).values({
      paymentRequestId: request!.id,
      kind: "held",
      detail: `${input.checkIn} → ${input.checkOut}, advance ₹${record.advancePaise / 100}`,
    });

    return { enquiryId: enquiry!.id, paymentRequestId: request!.id };
  },

  async ownLiveHolds(tx, phone, now) {
    const rows = await tx
      .select({ request: paymentRequests, enquiry: enquiries })
      .from(paymentRequests)
      .innerJoin(enquiries, eq(enquiries.id, paymentRequests.enquiryId))
      .where(
        and(
          eq(enquiries.phone, phone),
          inArray(paymentRequests.status, ["awaiting_payment", "submitted"]),
          gte(paymentRequests.holdExpiresAt, now),
        ),
      );
    return rows
      .filter(({ enquiry }) => enquiry.checkIn && enquiry.checkOut)
      .map(({ request, enquiry }): OwnHold => ({
        paymentRequestId: request.id,
        enquiryId: enquiry.id,
        reference: request.reference,
        status: request.status as OwnHold["status"],
        checkIn: enquiry.checkIn!,
        checkOut: enquiry.checkOut!,
        adults: enquiry.adults ?? 0,
        children: enquiry.children ?? 0,
        pets: enquiry.pets ?? 0,
        holdExpiresAt: request.holdExpiresAt,
        totalPaise: request.totalPaise,
        advancePaise: request.advancePaise,
      }));
  },

  couponUsesLeft: async (tx, couponId) => {
    const coupon = await findCouponById(tx, couponId);
    return coupon ? usesLeft(tx, coupon) : 0;
  },

  recordRedemption: (tx, paymentRequestId, coupon) =>
    recordRedemption(tx, { paymentRequestId, couponId: coupon.id, listTotalPaise: coupon.listTotalPaise }),

  async resumeHold(tx, paymentRequestId, tokenHash) {
    // A new link for the same hold; the old link stops working. Same
    // reference, same price, same deadline.
    await tx
      .update(paymentRequests)
      .set({ tokenHash, updatedAt: new Date() })
      .where(eq(paymentRequests.id, paymentRequestId));
    await tx.insert(paymentEvents).values({ paymentRequestId, kind: "resumed", detail: "Guest started again; same hold, new link" });
  },

  async releaseHold(tx, hold, now) {
    // Released, not expired by time: no "your hold expired" message goes out
    // (expiry_notified_at is set), because the guest is booking right now.
    await tx
      .update(paymentRequests)
      .set({ status: "expired", decidedAt: now, expiryNotifiedAt: now, updatedAt: now })
      .where(and(eq(paymentRequests.id, hold.paymentRequestId), eq(paymentRequests.status, "awaiting_payment")));
    await tx.update(enquiries).set({ status: "closed" }).where(eq(enquiries.id, hold.enquiryId));
    await tx.insert(paymentEvents).values({
      paymentRequestId: hold.paymentRequestId,
      kind: "released",
      detail: "Guest started a new booking for different dates",
    });
  },
};

/**
 * The same hold, started from an enquiry's ready-to-pay link: the hold is
 * attached to THAT enquiry (dates, party and the owner's agreed price
 * already on it) instead of creating a second enquiry. Same lock, same
 * clash check, same resume/release rules as /book/start.
 */
export function offerStartStore(enquiryId: string): StartStore<Tx> {
  return {
    ...pgStartStore,
    async createHold(tx, record: HoldRecord) {
      const { input } = record;
      const now = new Date();

      await tx
        .update(enquiries)
        .set({
          name: input.name,
          email: input.email,
          requests: input.requests,
          checkIn: input.checkIn,
          checkOut: input.checkOut,
          adults: input.adults,
          children: input.children,
          pets: input.pets,
          status: "contacted",
          quotedTotalPaise: record.totalPaise,
          quotedAdvancePaise: record.advancePaise,
          quoteSentAt: record.quoteSentAt,
          holdExpiresAt: holdExpiryOf(record.quoteSentAt),
        })
        .where(eq(enquiries.id, enquiryId));

      // One payment request per enquiry (unique index). A live one was resumed
      // before we got here; an expired or rejected one starts over in place.
      const [existing] = await tx
        .select({ id: paymentRequests.id })
        .from(paymentRequests)
        .where(eq(paymentRequests.enquiryId, enquiryId));

      const fields = {
        tokenHash: record.tokenHash,
        reference: record.reference,
        totalPaise: record.totalPaise,
        advancePaise: record.advancePaise,
        advancePercent: record.advancePercent,
        holdExpiresAt: record.holdExpiresAt,
      };
      let paymentRequestId: string;
      if (existing) {
        await tx
          .update(paymentRequests)
          .set({
            ...fields,
            status: "awaiting_payment",
            utr: null,
            utrSubmittedAt: null,
            screenshot: null,
            screenshotMime: null,
            screenshotBytes: null,
            decidedAt: null,
            rejectReason: null,
            expiryNotifiedAt: null,
            updatedAt: now,
          })
          .where(eq(paymentRequests.id, existing.id));
        paymentRequestId = existing.id;
      } else {
        const [request] = await tx
          .insert(paymentRequests)
          .values({ enquiryId, ...fields })
          .returning({ id: paymentRequests.id });
        paymentRequestId = request!.id;
      }

      await tx.insert(paymentEvents).values({
        paymentRequestId,
        kind: "held",
        detail: `${input.checkIn} → ${input.checkOut}, advance ₹${record.advancePaise / 100}, from the guest's offer link`,
      });

      return { enquiryId, paymentRequestId };
    },
  };
}

/** For the public availability checks outside the lock (quote, enquiry form). */
export async function readTakenRanges(now = new Date()): Promise<DateRange[]> {
  // Holds via readLiveHolds, which never throws: a price check must keep
  // working before the Book & Pay migration has run.
  const [events, confirmed, holds, changes] = await Promise.all([
    db
      .select({ startDate: calendarEvents.startDate, endDate: calendarEvents.endDate })
      .from(calendarEvents)
      .where(eq(calendarEvents.status, "confirmed")),
    db
      .select({ id: bookings.id, startDate: bookings.checkIn, endDate: bookings.checkOut })
      .from(bookings)
      .where(eq(bookings.status, "confirmed"))
      .then(withoutTestStays),
    readLiveHolds(now),
    stayChangeHolds(db, now).catch((error) => {
      logger.error({ err: error }, "Could not read stay-change holds; treating as none");
      return [];
    }),
  ]);
  return [...events, ...confirmed, ...holds, ...changes];
}

/* ------------------------------ lookups -------------------------------- */

export type RequestWithEnquiry = { request: PaymentRequest; enquiry: Enquiry };

export async function findByToken(token: string): Promise<RequestWithEnquiry | null> {
  const [row] = await db
    .select({ request: paymentRequests, enquiry: enquiries })
    .from(paymentRequests)
    .innerJoin(enquiries, eq(enquiries.id, paymentRequests.enquiryId))
    .where(eq(paymentRequests.tokenHash, hashPayToken(token)))
    .limit(1);
  return row ?? null;
}

/**
 * A code added on the pay page to a hold the guest already has: the new total and advance
 * replace the old ones and the use is recorded, under the same lock every /book/start takes,
 * so two guests cannot both take a code's last use. Every condition is checked again inside it.
 */
export async function applyCouponToHold(input: {
  paymentRequestId: string;
  coupon: { id: string; code: string; label: string; listTotalPaise: number };
  totalPaise: number;
  advancePaise: number;
  now?: Date;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${START_LOCK_KEY})`);
    const [row] = await tx
      .select({ request: paymentRequests, enquiry: enquiries })
      .from(paymentRequests)
      .innerJoin(enquiries, eq(enquiries.id, paymentRequests.enquiryId))
      .where(eq(paymentRequests.id, input.paymentRequestId))
      .limit(1);
    if (!row) return { ok: false as const, error: "This payment link is not valid." };
    const { request, enquiry } = row;
    const problem = holdCouponProblem({
      awaitingPayment: request.status === "awaiting_payment" && request.holdExpiresAt > now,
      utrSubmitted: Boolean(request.utr),
      alreadyCoded: (await redemptionFor(tx, request.id)) !== null,
      currentTotalPaise: request.totalPaise,
      newTotalPaise: input.totalPaise,
    });
    if (problem) return { ok: false as const, error: problem };
    const coupon = await findCouponById(tx, input.coupon.id);
    if (!coupon || (await usesLeft(tx, coupon)) <= 0) return { ok: false as const, error: "This code has already been used." };

    await tx
      .update(paymentRequests)
      .set({ totalPaise: input.totalPaise, advancePaise: input.advancePaise, updatedAt: now })
      .where(eq(paymentRequests.id, request.id));
    await tx
      .update(enquiries)
      .set({
        quotedTotalPaise: input.totalPaise,
        quotedAdvancePaise: input.advancePaise,
        requests: [enquiry.requests, `Code ${input.coupon.code} (${input.coupon.label}) added on the pay page`].filter(Boolean).join(" · ").slice(0, 2000),
      })
      .where(eq(enquiries.id, enquiry.id));
    await recordRedemption(tx, { paymentRequestId: request.id, couponId: coupon.id, listTotalPaise: input.coupon.listTotalPaise });
    await tx.insert(paymentEvents).values({
      paymentRequestId: request.id,
      kind: "coupon",
      detail: `Code ${input.coupon.code} (${input.coupon.label}): total ₹${request.totalPaise / 100} → ₹${input.totalPaise / 100}, advance ₹${input.advancePaise / 100}`,
    });
    return { ok: true as const };
  });
}

/**
 * Takes a code back off a hold that is still waiting for payment, with its old price: used when a
 * free-stay code was added on the pay page but the stay could not be confirmed, so the guest keeps
 * their hold at the price they had rather than being left with a ₹0 hold.
 */
export async function undoCouponOnHold(input: { paymentRequestId: string; totalPaise: number; advancePaise: number; reason: string }): Promise<void> {
  await db.transaction(async (tx) => {
    const [request] = await tx
      .update(paymentRequests)
      .set({ totalPaise: input.totalPaise, advancePaise: input.advancePaise, updatedAt: new Date() })
      .where(and(eq(paymentRequests.id, input.paymentRequestId), eq(paymentRequests.status, "awaiting_payment")))
      .returning({ id: paymentRequests.id, enquiryId: paymentRequests.enquiryId });
    if (!request) return;
    await tx
      .update(enquiries)
      .set({ quotedTotalPaise: input.totalPaise, quotedAdvancePaise: input.advancePaise })
      .where(eq(enquiries.id, request.enquiryId));
    await tx.execute(sql`DELETE FROM coupon_redemptions WHERE payment_request_id = ${request.id}`);
    await tx.insert(paymentEvents).values({ paymentRequestId: request.id, kind: "coupon_undone", detail: input.reason });
  });
}

export async function findById(id: string): Promise<RequestWithEnquiry | null> {
  const [row] = await db
    .select({ request: paymentRequests, enquiry: enquiries })
    .from(paymentRequests)
    .innerJoin(enquiries, eq(enquiries.id, paymentRequests.enquiryId))
    .where(eq(paymentRequests.id, id))
    .limit(1);
  return row ?? null;
}

export async function findByEnquiryId(enquiryId: string): Promise<PaymentRequest | null> {
  try {
    const [row] = await db
      .select()
      .from(paymentRequests)
      .where(eq(paymentRequests.enquiryId, enquiryId))
      .limit(1);
    return row ?? null;
  } catch (error) {
    if (isNotMigrated(error)) return null;
    throw error;
  }
}

/** Hold deadlines by enquiry, so the owner's enquiry list shows the real one. */
export async function holdDeadlinesByEnquiry(): Promise<Map<string, Date>> {
  try {
    const rows = await db
      .select({ enquiryId: paymentRequests.enquiryId, holdExpiresAt: paymentRequests.holdExpiresAt })
      .from(paymentRequests);
    return new Map(rows.map((row) => [row.enquiryId, row.holdExpiresAt]));
  } catch (error) {
    if (isNotMigrated(error)) return new Map();
    throw error;
  }
}

/* ------------------------------ mutations ------------------------------ */

export async function logPaymentEvent(
  paymentRequestId: string,
  kind: string,
  detail: string | null = null,
): Promise<void> {
  try {
    await db.insert(paymentEvents).values({ paymentRequestId, kind, detail });
  } catch (error) {
    // The audit trail must never undo the action it records.
    logger.error({ err: error, paymentRequestId, kind }, "Could not record payment event");
  }
}

export type SubmitUtrResult =
  | { ok: true; request: PaymentRequest }
  | { ok: false; reason: "duplicate_utr" | "not_awaiting" | "expired" };

/**
 * Records the guest's UTR (and optional screenshot) and stretches the hold to
 * 12 hours, so it cannot lapse while the owner opens the bank app.
 *
 * Conditional on the row still being awaiting payment AND inside its hold, in
 * the UPDATE itself, so a request the expiry job just closed cannot be
 * re-opened by a late submission.
 */
export async function submitUtr(
  id: string,
  utr: string,
  screenshot: { bytes: Buffer; mime: string } | null,
  now = new Date(),
): Promise<SubmitUtrResult> {
  const current = await findById(id);
  if (!current) return { ok: false, reason: "not_awaiting" };
  if (current.request.status !== "awaiting_payment") return { ok: false, reason: "not_awaiting" };
  if (now.getTime() >= current.request.holdExpiresAt.getTime()) return { ok: false, reason: "expired" };

  try {
    const [updated] = await db
      .update(paymentRequests)
      .set({
        status: "submitted",
        utr,
        utrSubmittedAt: now,
        holdExpiresAt: extendedHold(current.request.holdExpiresAt, now),
        ...(screenshot
          ? {
              screenshot: screenshot.bytes,
              screenshotMime: screenshot.mime,
              screenshotBytes: screenshot.bytes.length,
            }
          : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(paymentRequests.id, id),
          eq(paymentRequests.status, "awaiting_payment"),
          gte(paymentRequests.holdExpiresAt, now),
        ),
      )
      .returning();

    if (!updated) return { ok: false, reason: "not_awaiting" };
    return { ok: true, request: updated };
  } catch (error) {
    if (isUniqueViolation(error)) return { ok: false, reason: "duplicate_utr" };
    throw error;
  }
}

export async function setDecision(
  id: string,
  status: "confirmed" | "rejected",
  rejectReason: string | null = null,
  now = new Date(),
): Promise<PaymentRequest | null> {
  const [updated] = await db
    .update(paymentRequests)
    .set({ status, decidedAt: now, rejectReason, updatedAt: now })
    .where(
      and(
        eq(paymentRequests.id, id),
        // "expired" too: a guest who paid after the hold ran out can still be
        // confirmed (or rejected) by the owner.
        inArray(paymentRequests.status, ["awaiting_payment", "submitted", "expired"]),
      ),
    )
    .returning();
  return updated ?? null;
}

/**
 * The guest cancels from the payment page before paying: the dates go back on
 * sale now rather than when the hold runs out. Only an unpaid hold can be
 * cancelled; expiry_notified_at is set so no "your hold expired" message follows.
 */
export async function cancelByGuest(id: string, enquiryId: string, now = new Date()): Promise<boolean> {
  const [closed] = await db
    .update(paymentRequests)
    .set({ status: "expired", decidedAt: now, expiryNotifiedAt: now, holdExpiresAt: now, updatedAt: now })
    .where(and(eq(paymentRequests.id, id), eq(paymentRequests.status, "awaiting_payment")))
    .returning({ id: paymentRequests.id });
  if (!closed) return false;
  await db.update(enquiries).set({ status: "closed" }).where(eq(enquiries.id, enquiryId));
  await logPaymentEvent(id, "guest_cancelled", "Guest cancelled on the payment page before paying");
  return true;
}

/** Closes every unpaid hold whose deadline has passed. Returns what it closed. */
export async function expireDueHolds(now = new Date()): Promise<RequestWithEnquiry[]> {
  const closed = await db
    .update(paymentRequests)
    .set({ status: "expired", decidedAt: now, updatedAt: now })
    .where(
      and(
        eq(paymentRequests.status, "awaiting_payment"),
        sql`${paymentRequests.holdExpiresAt} <= ${now}`,
      ),
    )
    .returning({ id: paymentRequests.id });

  const out: RequestWithEnquiry[] = [];
  for (const row of closed) {
    const found = await findById(row.id);
    if (found) out.push(found);
  }
  return out;
}

/** Expired holds whose guest has not been told yet (e.g. after a failed send). */
export async function expiredNotNotified(): Promise<RequestWithEnquiry[]> {
  return db
    .select({ request: paymentRequests, enquiry: enquiries })
    .from(paymentRequests)
    .innerJoin(enquiries, eq(enquiries.id, paymentRequests.enquiryId))
    .where(
      and(
        eq(paymentRequests.status, "expired"),
        sql`${paymentRequests.expiryNotifiedAt} is null`,
        // A "your hold expired" note hours later only confuses; also caps the backlog the day email starts working.
        sql`${paymentRequests.decidedAt} > now() - interval '6 hours'`,
      ),
    );
}

export async function markExpiryNotified(id: string, now = new Date()): Promise<void> {
  await db
    .update(paymentRequests)
    .set({ expiryNotifiedAt: now, updatedAt: now })
    .where(eq(paymentRequests.id, id));
}

/* -------------------------------- admin -------------------------------- */

export type AdminPaymentRow = {
  id: string;
  enquiryId: string;
  bookingId: string | null;
  reference: string;
  status: PaymentRequest["status"];
  guestName: string;
  guestPhone: string;
  guestEmail: string | null;
  checkIn: string | null;
  checkOut: string | null;
  guests: number;
  pets: number;
  totalPaise: number;
  advancePaise: number;
  utr: string | null;
  utrSubmittedAt: Date | null;
  hasScreenshot: boolean;
  holdExpiresAt: Date;
  decidedAt: Date | null;
  rejectReason: string | null;
  expiryNotifiedAt: Date | null;
  createdAt: Date;
};

/** Open requests first, then the last fortnight of decided ones. Never the image bytes. */
export async function listForAdmin(now = new Date()): Promise<AdminPaymentRow[]> {
  const since = new Date(now.getTime() - 14 * 86_400_000);
  const rows = await db
    .select({
      id: paymentRequests.id,
      enquiryId: paymentRequests.enquiryId,
      bookingId: enquiries.convertedBookingId,
      reference: paymentRequests.reference,
      status: paymentRequests.status,
      guestName: enquiries.name,
      guestPhone: enquiries.phone,
      guestEmail: enquiries.email,
      checkIn: enquiries.checkIn,
      checkOut: enquiries.checkOut,
      adults: enquiries.adults,
      children: enquiries.children,
      pets: enquiries.pets,
      totalPaise: paymentRequests.totalPaise,
      advancePaise: paymentRequests.advancePaise,
      utr: paymentRequests.utr,
      utrSubmittedAt: paymentRequests.utrSubmittedAt,
      screenshotBytes: paymentRequests.screenshotBytes,
      holdExpiresAt: paymentRequests.holdExpiresAt,
      decidedAt: paymentRequests.decidedAt,
      rejectReason: paymentRequests.rejectReason,
      expiryNotifiedAt: paymentRequests.expiryNotifiedAt,
      createdAt: paymentRequests.createdAt,
    })
    .from(paymentRequests)
    .innerJoin(enquiries, eq(enquiries.id, paymentRequests.enquiryId))
    .where(
      sql`${paymentRequests.status} in ('awaiting_payment','submitted') or ${paymentRequests.updatedAt} >= ${since}`,
    )
    .orderBy(desc(paymentRequests.createdAt))
    .limit(200);

  return rows.map(({ adults, children, pets, screenshotBytes, ...row }) => ({
    ...row,
    guests: (adults ?? 0) + (children ?? 0),
    pets: pets ?? 0,
    hasScreenshot: (screenshotBytes ?? 0) > 0,
  }));
}

export async function getScreenshot(
  id: string,
): Promise<{ bytes: Buffer; mime: string } | null> {
  const [row] = await db
    .select({ bytes: paymentRequests.screenshot, mime: paymentRequests.screenshotMime })
    .from(paymentRequests)
    .where(eq(paymentRequests.id, id))
    .limit(1);
  return row?.bytes && row.mime ? { bytes: row.bytes, mime: row.mime } : null;
}

/** Payment events since a moment, for the owner's activity panel. */
export async function paymentEventsSince(after: Date, limit: number) {
  try {
    return await db
      .select({
        id: paymentEvents.id,
        kind: paymentEvents.kind,
        detail: paymentEvents.detail,
        at: paymentEvents.at,
        paymentRequestId: paymentEvents.paymentRequestId,
        guestName: enquiries.name,
        checkIn: enquiries.checkIn,
        checkOut: enquiries.checkOut,
      })
      .from(paymentEvents)
      .innerJoin(paymentRequests, eq(paymentRequests.id, paymentEvents.paymentRequestId))
      .innerJoin(enquiries, eq(enquiries.id, paymentRequests.enquiryId))
      .where(gte(paymentEvents.at, after))
      .orderBy(desc(paymentEvents.at))
      .limit(limit);
  } catch (error) {
    if (isNotMigrated(error)) return [];
    throw error;
  }
}
