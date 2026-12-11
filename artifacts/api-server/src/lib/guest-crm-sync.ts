/**
 * Full-database guest scraper, categorizer, and CRM persistence engine.
 * Reads bookings, enquiries, KYC guests, deposits, Google reviews, Book & Pay
 * requests, WhatsApp conversations, Instagram DM / collab threads, and manual
 * contacts, then stores unified categorized CRM profiles across `crm_guests`,
 * `guest_contacts`, and `wa_conversations`.
 */

import { pool } from "@workspace/db";
import { todayInIndia } from "./guest-lookup";
import {
  buildCategorizedCrmRecords,
  GUEST_CATEGORY_LABELS,
  type CategorizedGuestRecord,
  type GuestCrmCategory,
  type RawBookingRow,
  type RawDepositRow,
  type RawEnquiryRow,
  type RawExistingContactRow,
  type RawIgConversationRow,
  type RawKycGuestRow,
  type RawPaymentRequestRow,
  type RawReviewRow,
  type RawWaConversationRow,
} from "./guest-crm-rules";
import { ensureIgTables } from "./ig-repo";
import { logger } from "./logger";
import { staffContacts } from "./staff-wa";
import { normalizeCrmTags } from "./wa-crm-rules";
import { emitWaInboxEvent } from "./wa-events";
import { ensureWaInboundTables } from "./wa-webhook";

const CRM_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS crm_guests (
  contact_key       text PRIMARY KEY,
  phone             text,
  whatsapp_phone    text,
  igsid             text,
  ig_handle         text,
  full_name         text,
  email             text,
  city              text,
  state             text,
  country           text,
  category          text NOT NULL,
  tags              jsonb NOT NULL DEFAULT '[]'::jsonb,
  sources           jsonb NOT NULL DEFAULT '[]'::jsonb,
  stays_count       integer NOT NULL DEFAULT 0,
  cancelled_stays   integer NOT NULL DEFAULT 0,
  enquiry_count     integer NOT NULL DEFAULT 0,
  total_spent_paise integer NOT NULL DEFAULT 0,
  pets_ever         boolean NOT NULL DEFAULT false,
  kyc_verified      boolean NOT NULL DEFAULT false,
  deposit_status    text NOT NULL DEFAULT 'none',
  review_rating     integer,
  marketing_opt_out boolean NOT NULL DEFAULT true,
  last_stay_date    text,
  last_enquiry_date text,
  last_wa_at        timestamptz,
  last_ig_at        timestamptz,
  last_seen_at      timestamptz,
  auto_summary      text,
  host_notes        text,
  synced_at         timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS crm_guests_category_idx ON crm_guests (category, last_seen_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS crm_guests_phone_idx ON crm_guests (phone) WHERE phone IS NOT NULL;
`;

let crmMigrated = false;

export async function ensureGuestCrmTable(): Promise<void> {
  if (crmMigrated) return;
  await pool.query(CRM_MIGRATION_SQL);
  crmMigrated = true;
}

async function safeQuery<T extends Record<string, unknown>>(
  sqlText: string,
  params: unknown[] = [],
): Promise<T[]> {
  try {
    const res = await pool.query<T>(sqlText, params);
    return res.rows;
  } catch {
    return [];
  }
}

export type CrmScrapeResult = {
  totalGuests: number;
  syncedContacts: number;
  updatedWaConversations: number;
  countsByCategory: Record<GuestCrmCategory, number>;
  scrapedAt: string;
};

export type StoredCrmGuest = {
  contactKey: string;
  phone: string | null;
  whatsappPhone: string | null;
  igsid: string | null;
  igHandle: string | null;
  fullName: string | null;
  email: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  category: GuestCrmCategory;
  categoryLabel: string;
  tags: string[];
  sources: string[];
  staysCount: number;
  cancelledStays: number;
  enquiryCount: number;
  totalSpentPaise: number;
  petsEver: boolean;
  kycVerified: boolean;
  depositStatus: string;
  reviewRating: number | null;
  marketingOptOut: boolean;
  lastStayDate: string | null;
  lastEnquiryDate: string | null;
  lastSeenAt: string | null;
  autoSummary: string | null;
  hostNotes: string | null;
  syncedAt: string;
};

let activeScrapePromise: Promise<CrmScrapeResult> | null = null;

/**
 * Scrapes all guest data from Postgres, categorizes every identifiable person,
 * and persists the results into `crm_guests`, `guest_contacts`, and `wa_conversations`.
 */
export async function scrapeAndCategorizeGuestsToCrm(): Promise<CrmScrapeResult> {
  if (activeScrapePromise) return activeScrapePromise;
  activeScrapePromise = runScrapeAndPersist().finally(() => {
    activeScrapePromise = null;
  });
  return activeScrapePromise;
}

async function runScrapeAndPersist(): Promise<CrmScrapeResult> {
  await Promise.all([
    ensureGuestCrmTable(),
    ensureWaInboundTables().catch(() => undefined),
    ensureIgTables().catch(() => undefined),
  ]);

  const [
    bookingRows,
    enquiryRows,
    kycRows,
    depositRows,
    reviewRows,
    paymentReqRows,
    waConvRows,
    waMsgRows,
    igConvRows,
    igMsgRows,
    contactRows,
  ] = await Promise.all([
    safeQuery<{
      id: string;
      source: string;
      reference: string | null;
      guest_name: string | null;
      guest_phone: string | null;
      check_in: string;
      check_out: string;
      guests: number | null;
      pets: number | null;
      status: string;
      gross_paise: number | null;
      note: string | null;
    }>(
      `SELECT id, source, reference, guest_name, guest_phone,
              check_in::text AS check_in, check_out::text AS check_out,
              guests, pets, status, gross_paise, note
         FROM bookings`,
    ),
    safeQuery<{
      id: string;
      name: string;
      phone: string;
      email: string | null;
      check_in: string | null;
      check_out: string | null;
      adults: number | null;
      children: number | null;
      pets: number | null;
      requests: string | null;
      status: string;
      quoted_total_paise: number | null;
      converted_booking_id: string | null;
      created_at: Date;
    }>(
      `SELECT id, name, phone, email,
              check_in::text AS check_in, check_out::text AS check_out,
              adults, children, pets, requests, status,
              quoted_total_paise, converted_booking_id, created_at
         FROM enquiries`,
    ),
    safeQuery<{
      full_name: string | null;
      phone: string | null;
      email: string | null;
      city: string | null;
      state: string | null;
      country: string | null;
      booking_id: string | null;
      onboarding_status: string | null;
      verified_docs: number;
    }>(
      `SELECT g.full_name, g.phone, g.email, g.city, g.state, g.country,
              bg.booking_id,
              go.status::text AS onboarding_status,
              COUNT(gd.id) FILTER (WHERE gd.status = 'verified' AND gd.deleted_at IS NULL)::int AS verified_docs
         FROM guests g
         LEFT JOIN booking_guests bg ON bg.guest_id = g.id
         LEFT JOIN guest_onboarding go ON go.booking_id = bg.booking_id
         LEFT JOIN guest_documents gd ON gd.guest_id = g.id
        GROUP BY g.id, g.full_name, g.phone, g.email, g.city, g.state, g.country, bg.booking_id, go.status`,
    ),
    safeQuery<{
      booking_id: string;
      pay_status: string | null;
      refund_status: string | null;
    }>(
      `SELECT d.booking_id, p.status AS pay_status, r.status AS refund_status
         FROM booking_security_deposits d
         LEFT JOIN security_deposit_payments p ON p.deposit_id = d.id
         LEFT JOIN security_deposit_refunds r ON r.payment_id = p.id`,
    ),
    safeQuery<{
      matched_booking_id: string | null;
      reviewer_name: string | null;
      rating: number;
    }>(
      `SELECT matched_booking_id, reviewer_name, rating
         FROM google_reviews`,
    ),
    safeQuery<{
      enquiry_id: string;
      status: string;
    }>(
      `SELECT enquiry_id, status::text AS status
         FROM payment_requests`,
    ),
    safeQuery<{
      phone: string;
      state: string;
      last_inbound_at: Date | null;
      contact_name: string | null;
      tags: unknown;
      host_notes: string | null;
      category: string | null;
    }>(
      `SELECT phone, state, last_inbound_at, contact_name, tags, host_notes, category
         FROM wa_conversations`,
    ),
    safeQuery<{
      phone: string;
      body_text: string | null;
      profile_name: string | null;
    }>(
      `SELECT phone, body_text, payload->>'profile_name' AS profile_name
         FROM (
           SELECT phone, body_text, payload,
                  ROW_NUMBER() OVER (PARTITION BY phone ORDER BY created_at DESC) AS rn
             FROM wa_inbound_messages
            WHERE direction = 'inbound'
         ) t
        WHERE rn <= 15`,
    ),
    safeQuery<{
      igsid: string;
      username: string | null;
      display_name: string | null;
      state: string;
      last_inbound_at: Date | null;
      category: string | null;
      collab_state: string | null;
      collab_handle: string | null;
    }>(
      `SELECT c.igsid, c.username, c.display_name, c.state, c.last_inbound_at, c.category,
              cn.state AS collab_state, cn.creator_handle AS collab_handle
         FROM ig_conversations c
         LEFT JOIN collab_negotiations cn ON cn.igsid = c.igsid`,
    ),
    safeQuery<{
      igsid: string;
      body_text: string | null;
    }>(
      `SELECT igsid, body_text
         FROM (
           SELECT igsid, body_text,
                  ROW_NUMBER() OVER (PARTITION BY igsid ORDER BY created_at DESC) AS rn
             FROM ig_messages
            WHERE direction = 'in'
         ) t
        WHERE rn <= 15`,
    ),
    safeQuery<{
      phone: string;
      marketing_opt_out: boolean;
      note: string | null;
      tags: string | null;
    }>(
      `SELECT phone, marketing_opt_out, note, tags FROM guest_contacts`,
    ),
  ]);

  const waTextsByPhone = new Map<string, { texts: string[]; profileName: string | null }>();
  for (const m of waMsgRows) {
    const entry = waTextsByPhone.get(m.phone) ?? { texts: [], profileName: null };
    if (m.body_text) entry.texts.push(m.body_text);
    if (!entry.profileName && m.profile_name?.trim()) entry.profileName = m.profile_name.trim();
    waTextsByPhone.set(m.phone, entry);
  }

  const igTextsByIgsid = new Map<string, string[]>();
  for (const m of igMsgRows) {
    if (!m.body_text) continue;
    const arr = igTextsByIgsid.get(m.igsid) ?? [];
    arr.push(m.body_text);
    igTextsByIgsid.set(m.igsid, arr);
  }

  const bookings: RawBookingRow[] = bookingRows.map((b) => ({
    id: b.id,
    source: b.source,
    reference: b.reference,
    guestName: b.guest_name,
    guestPhone: b.guest_phone,
    checkIn: b.check_in,
    checkOut: b.check_out,
    guests: b.guests,
    pets: b.pets,
    status: b.status,
    grossPaise: b.gross_paise,
    note: b.note,
  }));

  const enquiries: RawEnquiryRow[] = enquiryRows.map((e) => ({
    id: e.id,
    name: e.name,
    phone: e.phone,
    email: e.email,
    checkIn: e.check_in,
    checkOut: e.check_out,
    adults: e.adults,
    children: e.children,
    pets: e.pets,
    requests: e.requests,
    status: e.status,
    quotedTotalPaise: e.quoted_total_paise,
    convertedBookingId: e.converted_booking_id,
    createdAt: e.created_at instanceof Date ? e.created_at : new Date(e.created_at),
  }));

  const kycGuests: RawKycGuestRow[] = kycRows.map((g) => ({
    fullName: g.full_name,
    phone: g.phone,
    email: g.email,
    city: g.city,
    state: g.state,
    country: g.country,
    bookingId: g.booking_id,
    onboardingStatus: g.onboarding_status,
    verifiedDocs: Number(g.verified_docs ?? 0),
  }));

  const deposits: RawDepositRow[] = depositRows.map((d) => ({
    bookingId: d.booking_id,
    payStatus: d.pay_status,
    refundStatus: d.refund_status,
  }));

  const reviews: RawReviewRow[] = reviewRows.map((r) => ({
    matchedBookingId: r.matched_booking_id,
    reviewerName: r.reviewer_name,
    rating: r.rating,
  }));

  const paymentRequests: RawPaymentRequestRow[] = paymentReqRows.map((p) => ({
    enquiryId: p.enquiry_id,
    status: p.status,
  }));

  const waConversations: RawWaConversationRow[] = waConvRows.map((w) => {
    const info = waTextsByPhone.get(w.phone);
    return {
      phone: w.phone,
      state: w.state,
      lastGuestMessageAt: w.last_inbound_at ? new Date(w.last_inbound_at) : null,
      contactName: w.contact_name,
      tags: w.tags,
      hostNotes: w.host_notes,
      category: w.category,
      profileName: info?.profileName ?? null,
      inboundTexts: info?.texts ?? [],
    };
  });

  const igConversations: RawIgConversationRow[] = igConvRows.map((ig) => ({
    igsid: ig.igsid,
    username: ig.username,
    displayName: ig.display_name,
    state: ig.state,
    lastInboundAt: ig.last_inbound_at ? new Date(ig.last_inbound_at) : null,
    category: ig.category,
    collabState: ig.collab_state,
    collabHandle: ig.collab_handle,
    inboundTexts: igTextsByIgsid.get(ig.igsid) ?? [],
  }));

  const existingContacts: RawExistingContactRow[] = contactRows.map((c) => ({
    phone: c.phone,
    marketingOptOut: c.marketing_opt_out,
    note: c.note,
    tags: c.tags,
  }));

  const records = buildCategorizedCrmRecords({
    today: todayInIndia(),
    bookings,
    enquiries,
    kycGuests,
    deposits,
    reviews,
    paymentRequests,
    waConversations,
    igConversations,
    existingContacts,
    caretakerPhones: staffContacts().filter((s) => s.role === "caretaker").map((s) => s.phone),
    managementPhones: staffContacts().filter((s) => s.role === "management").map((s) => s.phone),
  });

  const countsByCategory: Record<GuestCrmCategory, number> = {
    repeat_vip: 0,
    upcoming: 0,
    past_guest: 0,
    quoted_hold: 0,
    active_lead: 0,
    creator_collab: 0,
    cancelled_only: 0,
    caretaker: 0,
    management: 0,
    general: 0,
  };

  let syncedContacts = 0;
  let updatedWaConversations = 0;
  const waExistingByPhone = new Map(waConvRows.map((w) => [w.phone, w]));

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    for (const rec of records) {
      countsByCategory[rec.category] += 1;

      await client.query(
        `INSERT INTO crm_guests (
           contact_key, phone, whatsapp_phone, igsid, ig_handle,
           full_name, email, city, state, country,
           category, tags, sources,
           stays_count, cancelled_stays, enquiry_count, total_spent_paise,
           pets_ever, kyc_verified, deposit_status, review_rating,
           marketing_opt_out, last_stay_date, last_enquiry_date,
           last_wa_at, last_ig_at, last_seen_at,
           auto_summary, host_notes, synced_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12::jsonb, $13::jsonb,
           $14, $15, $16, $17,
           $18, $19, $20, $21,
           $22, $23, $24,
           $25, $26, $27,
           $28, $29, now(), now()
         )
         ON CONFLICT (contact_key) DO UPDATE SET
           phone             = COALESCE(EXCLUDED.phone, crm_guests.phone),
           whatsapp_phone    = COALESCE(EXCLUDED.whatsapp_phone, crm_guests.whatsapp_phone),
           igsid             = COALESCE(EXCLUDED.igsid, crm_guests.igsid),
           ig_handle         = COALESCE(EXCLUDED.ig_handle, crm_guests.ig_handle),
           full_name         = COALESCE(EXCLUDED.full_name, crm_guests.full_name),
           email             = COALESCE(EXCLUDED.email, crm_guests.email),
           city              = COALESCE(EXCLUDED.city, crm_guests.city),
           state             = COALESCE(EXCLUDED.state, crm_guests.state),
           country           = COALESCE(EXCLUDED.country, crm_guests.country),
           category          = EXCLUDED.category,
           tags              = EXCLUDED.tags,
           sources           = EXCLUDED.sources,
           stays_count       = EXCLUDED.stays_count,
           cancelled_stays   = EXCLUDED.cancelled_stays,
           enquiry_count     = EXCLUDED.enquiry_count,
           total_spent_paise = EXCLUDED.total_spent_paise,
           pets_ever         = EXCLUDED.pets_ever,
           kyc_verified      = EXCLUDED.kyc_verified,
           deposit_status    = EXCLUDED.deposit_status,
           review_rating     = EXCLUDED.review_rating,
           marketing_opt_out = EXCLUDED.marketing_opt_out,
           last_stay_date    = EXCLUDED.last_stay_date,
           last_enquiry_date = EXCLUDED.last_enquiry_date,
           last_wa_at        = EXCLUDED.last_wa_at,
           last_ig_at        = EXCLUDED.last_ig_at,
           last_seen_at      = EXCLUDED.last_seen_at,
           auto_summary      = EXCLUDED.auto_summary,
           host_notes        = COALESCE(NULLIF(crm_guests.host_notes, ''), EXCLUDED.host_notes),
           synced_at         = now(),
           updated_at        = now()`,
        [
          rec.contactKey,
          rec.phone,
          rec.whatsappPhone,
          rec.igsid,
          rec.igHandle,
          rec.fullName,
          rec.email,
          rec.city,
          rec.state,
          rec.country,
          rec.category,
          JSON.stringify(rec.tags),
          JSON.stringify(rec.sources),
          rec.staysCount,
          rec.cancelledStays,
          rec.enquiryCount,
          rec.totalSpentPaise,
          rec.petsEver,
          rec.kycVerified,
          rec.depositStatus,
          rec.reviewRating,
          rec.marketingOptOut,
          rec.lastStayDate,
          rec.lastEnquiryDate,
          rec.lastWaAt,
          rec.lastIgAt,
          rec.lastSeenAt,
          rec.autoSummary,
          rec.hostNotes,
        ],
      );

      if (rec.phone && rec.category !== "caretaker" && rec.category !== "management") {
        const tagCsv = rec.tags.join(", ").slice(0, 200) || null;
        await client.query(
          `INSERT INTO guest_contacts (phone, marketing_opt_out, note, tags, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (phone) DO UPDATE SET
             tags = EXCLUDED.tags,
             note = COALESCE(NULLIF(guest_contacts.note, ''), EXCLUDED.note),
             updated_at = now()`,
          [rec.phone, rec.marketingOptOut, rec.autoSummary, tagCsv],
        );
        syncedContacts += 1;
      }

      if (rec.whatsappPhone && waExistingByPhone.has(rec.whatsappPhone)) {
        const existingWa = waExistingByPhone.get(rec.whatsappPhone)!;
        const mergedWaTags = normalizeCrmTags([
          ...normalizeCrmTags(existingWa.tags),
          ...rec.tags,
        ]);
        await client.query(
          `UPDATE wa_conversations
              SET contact_name   = COALESCE(NULLIF(contact_name, ''), $2),
                  tags           = $3::jsonb,
                  category       = $4,
                  categorized_at = now(),
                  updated_at     = now()
            WHERE phone = $1`,
          [rec.whatsappPhone, rec.fullName, JSON.stringify(mergedWaTags), rec.waCategory],
        );
        updatedWaConversations += 1;
      }
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  if (updatedWaConversations > 0) {
    emitWaInboxEvent("conversation");
  }

  const scrapedAt = new Date().toISOString();
  logger.info(
    { totalGuests: records.length, syncedContacts, updatedWaConversations, countsByCategory },
    "CRM guest scrape and categorization finished",
  );

  return {
    totalGuests: records.length,
    syncedContacts,
    updatedWaConversations,
    countsByCategory,
    scrapedAt,
  };
}

/** Reads stored categorized guest records from `crm_guests`, scraping once if empty. */
export async function listStoredCrmGuests(): Promise<StoredCrmGuest[]> {
  await ensureGuestCrmTable();
  const countRes = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM crm_guests");
  if ((countRes.rows[0]?.n ?? 0) === 0) {
    await scrapeAndCategorizeGuestsToCrm();
  }
  const { rows } = await pool.query<{
    contact_key: string;
    phone: string | null;
    whatsapp_phone: string | null;
    igsid: string | null;
    ig_handle: string | null;
    full_name: string | null;
    email: string | null;
    city: string | null;
    state: string | null;
    country: string | null;
    category: string;
    tags: unknown;
    sources: unknown;
    stays_count: number;
    cancelled_stays: number;
    enquiry_count: number;
    total_spent_paise: number;
    pets_ever: boolean;
    kyc_verified: boolean;
    deposit_status: string;
    review_rating: number | null;
    marketing_opt_out: boolean;
    last_stay_date: string | null;
    last_enquiry_date: string | null;
    last_seen_at: Date | null;
    auto_summary: string | null;
    host_notes: string | null;
    synced_at: Date;
  }>(
    `SELECT * FROM crm_guests ORDER BY last_seen_at DESC NULLS LAST, synced_at DESC`,
  );

  return rows.map((r) => {
    const cat = (
      r.category in GUEST_CATEGORY_LABELS ? r.category : "general"
    ) as GuestCrmCategory;
    return {
      contactKey: r.contact_key,
      phone: r.phone,
      whatsappPhone: r.whatsapp_phone,
      igsid: r.igsid,
      igHandle: r.ig_handle,
      fullName: r.full_name,
      email: r.email,
      city: r.city,
      state: r.state,
      country: r.country,
      category: cat,
      categoryLabel: GUEST_CATEGORY_LABELS[cat],
      tags: normalizeCrmTags(r.tags),
      sources: Array.isArray(r.sources) ? r.sources.map(String) : [],
      staysCount: r.stays_count,
      cancelledStays: r.cancelled_stays,
      enquiryCount: r.enquiry_count,
      totalSpentPaise: r.total_spent_paise,
      petsEver: r.pets_ever,
      kycVerified: r.kyc_verified,
      depositStatus: r.deposit_status,
      reviewRating: r.review_rating,
      marketingOptOut: r.marketing_opt_out,
      lastStayDate: r.last_stay_date,
      lastEnquiryDate: r.last_enquiry_date,
      lastSeenAt: r.last_seen_at ? r.last_seen_at.toISOString() : null,
      autoSummary: r.auto_summary,
      hostNotes: r.host_notes,
      syncedAt: r.synced_at.toISOString(),
    };
  });
}

export type CrmPhoneMetadata = {
  category: GuestCrmCategory;
  categoryLabel: string;
  crmTags: string[];
  sources: string[];
  email: string | null;
  city: string | null;
  kycVerified: boolean;
  depositStatus: string;
  reviewRating: number | null;
  whatsappPhone: string | null;
};

/** Best-effort read of categorized CRM attributes keyed by 10-digit normalized phone. */
export async function loadCrmMetadataByPhone(): Promise<Map<string, CrmPhoneMetadata>> {
  try {
    await ensureGuestCrmTable();
    const { rows } = await pool.query<{
      phone: string;
      whatsapp_phone: string | null;
      email: string | null;
      city: string | null;
      category: string;
      tags: unknown;
      sources: unknown;
      kyc_verified: boolean;
      deposit_status: string;
      review_rating: number | null;
    }>(
      `SELECT phone, whatsapp_phone, email, city, category, tags, sources,
              kyc_verified, deposit_status, review_rating
         FROM crm_guests
        WHERE phone IS NOT NULL`,
    );
    const map = new Map<string, CrmPhoneMetadata>();
    for (const r of rows) {
      const cat = (
        r.category in GUEST_CATEGORY_LABELS ? r.category : "general"
      ) as GuestCrmCategory;
      map.set(r.phone, {
        category: cat,
        categoryLabel: GUEST_CATEGORY_LABELS[cat],
        crmTags: normalizeCrmTags(r.tags),
        sources: Array.isArray(r.sources) ? r.sources.map(String) : [],
        email: r.email,
        city: r.city,
        kycVerified: r.kyc_verified,
        depositStatus: r.deposit_status,
        reviewRating: r.review_rating,
        whatsappPhone: r.whatsapp_phone,
      });
    }
    return map;
  } catch {
    return new Map();
  }
}
