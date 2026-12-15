import { and, desc, eq, gte, sql } from "drizzle-orm";
import {
  db,
  pool,
  bookings,
  enquiries,
  guestContacts,
  normalisePhone,
  type Enquiry,
} from "@workspace/db";
import { loadCrmMetadataByPhone } from "./guest-crm-sync";
import type { GuestCrmCategory } from "./guest-crm-rules";
import { holdExpiryOf } from "./enquiry-hold";
import { recordGuestQuote } from "./guest-quotes";
import { guestKeyFromPhone } from "./guest-requests-rules.ts";

export type EnquiryStatus = Enquiry["status"];

export async function createEnquiry(input: {
  name: string;
  phone: string;
  email?: string | null;
  checkIn?: string | null;
  checkOut?: string | null;
  adults?: number | null;
  children?: number | null;
  pets?: number | null;
  requests?: string | null;
}): Promise<Enquiry> {
  const [created] = await db.insert(enquiries).values(input).returning();
  return created!;
}

/**
 * Ensure every WhatsApp sender is represented in the prospect CRM. This is
 * identity capture only: an inbound service chat is not promotional consent.
 * ON CONFLICT preserves an existing opt-out/consent decision and owner notes.
 */
export async function captureWhatsappProspect(phoneInput: string): Promise<void> {
  const phone = normalisePhone(phoneInput);
  if (!phone) return;

  await db.insert(guestContacts).values({
    phone,
    marketingOptOut: true,
    note: null,
    tags: "whatsapp,prospect",
    updatedAt: new Date(),
  }).onConflictDoNothing({ target: guestContacts.phone });
}

export async function createWhatsappEnquiry(input: {
  name: string;
  phone: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  pets: number;
  whatsappSubmissionId: string;
}): Promise<{ enquiry: Enquiry; created: boolean }> {
  const [created] = await db.insert(enquiries).values(input)
    .onConflictDoNothing({ target: enquiries.whatsappSubmissionId }).returning();
  if (created) return { enquiry: created, created: true };
  const [existing] = await db.select().from(enquiries)
    .where(eq(enquiries.whatsappSubmissionId, input.whatsappSubmissionId)).limit(1);
  if (existing) return { enquiry: existing, created: false };
  throw new Error("Could not create WhatsApp enquiry.");
}

export async function listEnquiries(limit = 200): Promise<Enquiry[]> {
  return db
    .select()
    .from(enquiries)
    .orderBy(desc(enquiries.createdAt))
    .limit(limit);
}

/** The owner's corrections to an enquiry: only the fields given change. */
export async function updateEnquiryFields(
  id: string,
  fields: Partial<{
    name: string;
    phone: string;
    email: string | null;
    checkIn: string | null;
    checkOut: string | null;
    adults: number | null;
    children: number | null;
    pets: number | null;
    requests: string | null;
  }>,
): Promise<Enquiry | null> {
  if (Object.keys(fields).length === 0) return getEnquiry(id);
  const [updated] = await db.update(enquiries).set(fields).where(eq(enquiries.id, id)).returning();
  return updated ?? null;
}

/** One enquiry, for the screens that act on a single row. */
export async function getEnquiry(id: string): Promise<Enquiry | null> {
  const [found] = await db
    .select()
    .from(enquiries)
    .where(eq(enquiries.id, id))
    .limit(1);

  return found ?? null;
}

/**
 * Records what a guest was quoted, at the moment it was sent.
 *
 * Written only after the message has actually left, so a failed send leaves
 * no trace and the owner can try again. Writing it first would mark an
 * enquiry as quoted when the guest never heard from us, which is the worse
 * of the two failures — the owner would stop chasing.
 */
export async function markQuoteSent(
  id: string,
  amounts: { totalPaise: number; advancePaise: number },
  sentAt = new Date(),
): Promise<Enquiry | null> {
  const [updated] = await db
    .update(enquiries)
    .set({
      quotedTotalPaise: amounts.totalPaise,
      quotedAdvancePaise: amounts.advancePaise,
      quoteSentAt: sentAt,
      holdExpiresAt: holdExpiryOf(sentAt),
    })
    .where(eq(enquiries.id, id))
    .returning();

  if (updated?.checkIn && updated.checkOut) {
    await recordGuestQuote({
      guestKey: guestKeyFromPhone(updated.phone),
      channel: "whatsapp",
      sentBy: "owner",
      checkIn: updated.checkIn,
      checkOut: updated.checkOut,
      adults: updated.adults ?? 0,
      children: updated.children ?? 0,
      pets: updated.pets ?? 0,
      totalPaise: amounts.totalPaise,
      advancePaise: amounts.advancePaise,
      enquiryId: updated.id,
      sentAt,
    });
  }
  return updated ?? null;
}

/**
 * Marks the advance as received, or takes the mark back off.
 *
 * Reversible on purpose: this is a human confirming a screenshot, and humans
 * click the wrong row. Clearing it puts the enquiry back under the same
 * clock it was on before, the deadline set when the quote was sent —
 * not restarted, because the guest's deadline has not moved.
 */
export async function setAdvancePaid(
  id: string,
  paid: boolean,
  /** What actually arrived; null means "the quoted advance". */
  receivedPaise: number | null = null,
  paidAt = new Date(),
): Promise<Enquiry | null> {
  const [updated] = await db
    .update(enquiries)
    .set({ advancePaidAt: paid ? paidAt : null, advanceReceivedPaise: paid ? receivedPaise : null })
    .where(eq(enquiries.id, id))
    .returning();

  return updated ?? null;
}

export async function setEnquiryStatus(
  id: string,
  status: EnquiryStatus,
): Promise<Enquiry | null> {
  const [updated] = await db
    .update(enquiries)
    .set({ status })
    .where(eq(enquiries.id, id))
    .returning();

  return updated ?? null;
}

/**
 * Records which booking this enquiry became.
 *
 * Written in the same breath as the booking is created — see
 * convertEnquiryToBooking — so there is no window in which a booking exists
 * with nothing pointing at it.
 */
export async function linkEnquiryToBooking(
  id: string,
  bookingId: string,
): Promise<Enquiry | null> {
  const [updated] = await db
    .update(enquiries)
    .set({ convertedBookingId: bookingId, status: "converted" })
    .where(eq(enquiries.id, id))
    .returning();

  return updated ?? null;
}

/**
 * Undoes markQuoteSent.
 *
 * Needed because a quote can now be "sent" by opening WhatsApp with the
 * message prefilled, and the server cannot see whether the owner then pressed
 * send. Recording it optimistically is the right trade — one click instead of
 * two, for something done dozens of times — but only if the mistake is
 * reversible, because an unsent quote otherwise holds the dates against nobody
 * until the hold ends.
 *
 * Clears the amounts along with the timestamp: a quote nobody sent is not a
 * promise anybody made.
 */
export async function clearQuoteSent(id: string): Promise<Enquiry | null> {
  const [updated] = await db
    .update(enquiries)
    .set({
      quotedTotalPaise: null,
      quotedAdvancePaise: null,
      quoteSentAt: null,
      holdExpiresAt: null,
    })
    .where(eq(enquiries.id, id))
    .returning();

  return updated ?? null;
}

/** Additive: the stored quote deadline. Awaited at boot, before the server takes requests. */
export async function ensureEnquiryHoldColumn(): Promise<void> {
  await pool.query("ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz");
  await pool.query("ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS advance_received_paise integer");
}

export async function deleteEnquiry(id: string): Promise<boolean> {
  const deleted = await db
    .delete(enquiries)
    .where(eq(enquiries.id, id))
    .returning({ id: enquiries.id });

  return deleted.length > 0;
}

/** How many enquiries arrived in the last N days — a crude demand pulse. */
export async function countRecentEnquiries(days = 30): Promise<number> {
  const since = new Date();
  since.setDate(since.getDate() - days);

  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(enquiries)
    .where(gte(enquiries.createdAt, since));

  return row?.count ?? 0;
}

export type Contact = {
  phone: string;
  name: string | null;
  email: string | null;
  stays: number;
  enquiryCount: number;
  lastStay: string | null;
  lastEnquiry: string | null;
  totalSpentPaise: number;
  marketingOptOut: boolean;
  /** When and how the marketing choice was recorded; null if never. */
  marketingConsentAt?: string | null;
  marketingConsentSource?: string | null;
  note: string | null;
  tags: string | null;
  category?: GuestCrmCategory;
  categoryLabel?: string;
  crmTags?: string[];
  sources?: string[];
  city?: string | null;
  kycVerified?: boolean;
  depositStatus?: string;
  reviewRating?: number | null;
  whatsappPhone?: string | null;
};

/**
 * The guest contact list, built by folding bookings and enquiries together on
 * a normalised phone number.
 *
 * Derived rather than stored: names and stay history already live in those
 * tables, and a second copy would drift. Only opt-out state, notes and tags
 * are persisted, in `guest_contacts`.
 */
export async function listContacts(): Promise<Contact[]> {
  const [bookingRows, enquiryRows, contactRows, chatRows] = await Promise.all([
    db
      .select({
        phone: bookings.guestPhone,
        name: bookings.guestName,
        checkIn: bookings.checkIn,
        gross: bookings.grossPaise,
        status: bookings.status,
      })
      .from(bookings),
    db
      .select({
        phone: enquiries.phone,
        name: enquiries.name,
        email: enquiries.email,
        createdAt: enquiries.createdAt,
      })
      .from(enquiries),
    db.select().from(guestContacts),
    // Include every historical WhatsApp conversation, even without a
    // matching enquiry or booking. Missing table is tolerated in tests.
    pool.query<{ phone: string }>("SELECT phone FROM wa_conversations")
      .then((result) => result.rows)
      .catch(() => [] as Array<{ phone: string }>),
  ]);

  const byPhone = new Map<string, Contact>();

  const ensure = (phone: string): Contact => {
    const existing = byPhone.get(phone);
    if (existing) return existing;

    const fresh: Contact = {
      phone,
      name: null,
      email: null,
      stays: 0,
      enquiryCount: 0,
      lastStay: null,
      lastEnquiry: null,
      totalSpentPaise: 0,
      marketingOptOut: true,
      note: null,
      tags: null,
    };
    byPhone.set(phone, fresh);
    return fresh;
  };

  for (const row of bookingRows) {
    const phone = normalisePhone(row.phone);
    if (!phone) continue;

    const contact = ensure(phone);
    contact.name ??= row.name;

    // Cancelled stays still identify the person, but never count as revenue.
    if (row.status !== "cancelled") {
      contact.stays += 1;
      contact.totalSpentPaise += row.gross ?? 0;
      if (!contact.lastStay || row.checkIn > contact.lastStay) {
        contact.lastStay = row.checkIn;
      }
    }
  }

  for (const row of enquiryRows) {
    const phone = normalisePhone(row.phone);
    if (!phone) continue;

    const contact = ensure(phone);
    contact.name ??= row.name;
    contact.email ??= row.email;
    contact.enquiryCount += 1;

    const iso = row.createdAt.toISOString().slice(0, 10);
    if (!contact.lastEnquiry || iso > contact.lastEnquiry) {
      contact.lastEnquiry = iso;
    }
  }

  for (const row of chatRows) {
    const phone = normalisePhone(row.phone);
    if (phone) ensure(phone);
  }

  for (const row of contactRows) {
    const contact = ensure(row.phone);
    contact.marketingOptOut = row.marketingOptOut;
    contact.marketingConsentAt = row.marketingConsentAt ? row.marketingConsentAt.toISOString() : null;
    contact.marketingConsentSource = row.marketingConsentSource;
    contact.note = row.note;
    contact.tags = row.tags;
  }

  const crmMeta = await loadCrmMetadataByPhone();
  for (const [phone, meta] of crmMeta.entries()) {
    const contact = byPhone.get(phone);
    if (!contact) continue;
    contact.email ??= meta.email;
    contact.category = meta.category;
    contact.categoryLabel = meta.categoryLabel;
    contact.crmTags = meta.crmTags;
    contact.sources = meta.sources;
    contact.city = meta.city;
    contact.kycVerified = meta.kycVerified;
    contact.depositStatus = meta.depositStatus;
    contact.reviewRating = meta.reviewRating;
    contact.whatsappPhone = meta.whatsappPhone;
  }

  return [...byPhone.values()].sort((left, right) =>
    (right.lastStay ?? right.lastEnquiry ?? "").localeCompare(
      left.lastStay ?? left.lastEnquiry ?? "",
    ),
  );
}

export async function updateContact(
  phone: string,
  patch: {
    marketingOptOut?: boolean;
    note?: string | null;
    tags?: string | null;
  },
  consentSource: "owner" | "whatsapp_stop" = "owner",
): Promise<void> {
  const normalised = normalisePhone(phone);
  if (!normalised) return;

  await db
    .insert(guestContacts)
    .values({
      phone: normalised,
      // New contacts are not marketing-eligible until explicit consent is recorded.
      marketingOptOut: patch.marketingOptOut ?? true,
      // A marketing choice is recorded with when and how it was made.
      ...(patch.marketingOptOut !== undefined
        ? { marketingConsentAt: new Date(), marketingConsentSource: consentSource }
        : {}),
      note: patch.note ?? null,
      tags: patch.tags ?? null,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: guestContacts.phone,
      set: {
        ...(patch.marketingOptOut !== undefined
          ? {
              marketingOptOut: patch.marketingOptOut,
              marketingConsentAt: new Date(),
              marketingConsentSource: consentSource,
            }
          : {}),
        ...(patch.note !== undefined ? { note: patch.note } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        updatedAt: new Date(),
      },
    });
}

/**
 * The owner's own details for an enquiry they are booking by hand: dates,
 * party, the price they agreed and the advance they received. Overwrites the
 * quote on purpose — this is the deal as actually struck.
 */
export async function setBookingDetails(
  id: string,
  details: {
    checkIn: string;
    checkOut: string;
    adults: number;
    children: number;
    pets: number;
    totalPaise: number;
    advancePaise: number;
  },
  now = new Date(),
): Promise<Enquiry | null> {
  const [updated] = await db
    .update(enquiries)
    .set({
      checkIn: details.checkIn,
      checkOut: details.checkOut,
      adults: details.adults,
      children: details.children,
      pets: details.pets,
      quotedTotalPaise: details.totalPaise,
      quotedAdvancePaise: details.advancePaise,
      // The owner is confirming the stay: with an advance, or knowingly without.
      advancePaidAt: now,
      advanceReceivedPaise: details.advancePaise,
    })
    .where(eq(enquiries.id, id))
    .returning();
  return updated ?? null;
}
