/**
 * Pure guest scraping, deduplication, categorization, and CRM tag synthesis.
 * Combines bookings, enquiries, KYC guest records, deposits, reviews, Book & Pay
 * requests, WhatsApp conversations, Instagram collaborations, and manual CRM
 * metadata without DB or network dependencies so unit tests run standalone.
 */

import { categorizeConversation } from "./inbox-categorize-rules.ts";
import { normalizeCrmTags } from "./wa-crm-rules.ts";

function normalisePhone(raw: string | null | undefined): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

export type GuestCrmCategory =
  | "repeat_vip"
  | "upcoming"
  | "past_guest"
  | "quoted_hold"
  | "active_lead"
  | "creator_collab"
  | "cancelled_only"
  | "caretaker"
  | "management"
  | "general";

export const GUEST_CATEGORY_LABELS: Record<GuestCrmCategory, string> = {
  repeat_vip: "Repeat VIP",
  upcoming: "Upcoming Stay",
  past_guest: "Past Guest",
  quoted_hold: "Quoted / Hold",
  active_lead: "Active Lead",
  creator_collab: "Creator / Collab",
  cancelled_only: "Cancelled Only",
  caretaker: "Caretaker",
  management: "Management",
  general: "General",
};

const SOURCE_TAGS: Record<string, string> = {
  direct: "Direct",
  airbnb: "Airbnb",
  bookingCom: "Booking.com",
  makeMyTrip: "MakeMyTrip",
  manual: "Manual",
};

const VIP_SPEND_PAISE = 2_500_000; // ₹25,000+

const PET_TEXT_RE = /\b(pets?|dogs?|pupp(?:y|ies)|cat|cats|labrador|golden retriever|pet.?friendly)\b/i;

export type RawBookingRow = {
  id: string;
  source: string;
  reference: string | null;
  guestName: string | null;
  guestPhone: string | null;
  checkIn: string;
  checkOut: string;
  guests: number | null;
  pets: number | null;
  status: string;
  grossPaise: number | null;
  note: string | null;
};

export type RawEnquiryRow = {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  checkIn: string | null;
  checkOut: string | null;
  adults: number | null;
  children: number | null;
  pets: number | null;
  requests: string | null;
  status: string;
  quotedTotalPaise: number | null;
  convertedBookingId: string | null;
  createdAt: Date;
};

export type RawKycGuestRow = {
  fullName: string | null;
  phone: string | null;
  email: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  bookingId: string | null;
  onboardingStatus: string | null;
  verifiedDocs: number;
};

export type RawDepositRow = {
  bookingId: string;
  payStatus: string | null;
  refundStatus: string | null;
};

export type RawReviewRow = {
  matchedBookingId: string | null;
  reviewerName: string | null;
  rating: number;
};

export type RawPaymentRequestRow = {
  enquiryId: string;
  status: string;
};

export type RawWaConversationRow = {
  phone: string;
  state: string;
  lastGuestMessageAt: Date | null;
  contactName: string | null;
  tags: unknown;
  hostNotes: string | null;
  category: string | null;
  profileName?: string | null;
  inboundTexts: string[];
};

export type RawIgConversationRow = {
  igsid: string;
  username: string | null;
  displayName: string | null;
  state: string;
  lastInboundAt: Date | null;
  category: string | null;
  collabState: string | null;
  collabHandle: string | null;
  inboundTexts: string[];
};

export type RawExistingContactRow = {
  phone: string;
  marketingOptOut: boolean;
  note: string | null;
  tags: string | null;
};

export type ScrapeCrmInput = {
  today: string;
  bookings: RawBookingRow[];
  enquiries: RawEnquiryRow[];
  kycGuests: RawKycGuestRow[];
  deposits: RawDepositRow[];
  reviews: RawReviewRow[];
  paymentRequests: RawPaymentRequestRow[];
  waConversations: RawWaConversationRow[];
  igConversations: RawIgConversationRow[];
  existingContacts: RawExistingContactRow[];
  caretakerPhones: ReadonlyArray<string>;
  managementPhones: ReadonlyArray<string>;
};

export type CategorizedGuestRecord = {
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
  waCategory: "converted" | "collab" | "lead" | "other";
  tags: string[];
  sources: string[];
  staysCount: number;
  cancelledStays: number;
  enquiryCount: number;
  totalSpentPaise: number;
  petsEver: boolean;
  kycVerified: boolean;
  depositStatus: "paid" | "refunded" | "pending" | "none";
  reviewRating: number | null;
  marketingOptOut: boolean;
  lastStayDate: string | null;
  lastEnquiryDate: string | null;
  lastWaAt: Date | null;
  lastIgAt: Date | null;
  lastSeenAt: Date | null;
  autoSummary: string;
  hostNotes: string | null;
};

function cleanText(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : null;
}

function toWaDigits(phone10: string): string {
  return phone10.length === 10 ? `91${phone10}` : phone10;
}

function maxDate(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

function parseIsoDay(iso: string | null): Date | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function splitLegacyTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return normalizeCrmTags(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/** Deterministic priority classification matching Raj Kuthir's hospitality workflow. */
export function classifyGuestCategory(input: {
  isCaretaker: boolean;
  isManagement: boolean;
  staysCount: number;
  cancelledStays: number;
  totalSpentPaise: number;
  hasUpcomingStay: boolean;
  enquiryCount: number;
  hasQuotedOrHold: boolean;
  waClass: "converted" | "collab" | "lead" | "other";
  igClass: "converted" | "collab" | "lead" | "other";
  hasCollabRecord: boolean;
}): GuestCrmCategory {
  if (input.isCaretaker) return "caretaker";
  if (input.isManagement) return "management";
  if (input.staysCount >= 2 || (input.staysCount >= 1 && input.totalSpentPaise >= VIP_SPEND_PAISE)) {
    return "repeat_vip";
  }
  if (input.hasUpcomingStay) return "upcoming";
  if (input.staysCount >= 1) return "past_guest";
  if (input.hasCollabRecord || input.waClass === "collab" || input.igClass === "collab") {
    return "creator_collab";
  }
  if (input.hasQuotedOrHold) return "quoted_hold";
  if (input.enquiryCount > 0 || input.waClass === "lead" || input.igClass === "lead") {
    return "active_lead";
  }
  if (input.cancelledStays > 0) return "cancelled_only";
  return "general";
}

export function buildGuestCrmTags(input: {
  category: GuestCrmCategory;
  sources: string[];
  petsEver: boolean;
  kycVerified: boolean;
  depositStatus: "paid" | "refunded" | "pending" | "none";
  reviewRating: number | null;
  hasWa: boolean;
  hasIg: boolean;
  existingTags: string[];
}): string[] {
  const autoTags: string[] = [GUEST_CATEGORY_LABELS[input.category]];
  for (const src of input.sources) {
    const label = SOURCE_TAGS[src];
    if (label) autoTags.push(label);
  }
  if (input.petsEver) autoTags.push("Pet Guest");
  if (input.kycVerified) autoTags.push("KYC Verified");
  if (input.depositStatus === "paid") autoTags.push("Deposit Paid");
  if (input.depositStatus === "refunded") autoTags.push("Deposit Refunded");
  if (input.reviewRating && input.reviewRating >= 1) {
    autoTags.push(`${input.reviewRating}★ Review`);
  }
  if (input.hasWa) autoTags.push("WhatsApp");
  if (input.hasIg) autoTags.push("Instagram");

  return normalizeCrmTags([...input.existingTags, ...autoTags]);
}

function buildAutoSummary(input: {
  category: GuestCrmCategory;
  staysCount: number;
  cancelledStays: number;
  enquiryCount: number;
  totalSpentPaise: number;
  lastStayDate: string | null;
  lastEnquiryDate: string | null;
  sources: string[];
  petsEver: boolean;
  kycVerified: boolean;
  depositStatus: "paid" | "refunded" | "pending" | "none";
  reviewRating: number | null;
  city: string | null;
}): string {
  const parts: string[] = [GUEST_CATEGORY_LABELS[input.category]];
  if (input.staysCount > 0) {
    const spend = Math.round(input.totalSpentPaise / 100).toLocaleString("en-IN");
    parts.push(`${input.staysCount} stay${input.staysCount === 1 ? "" : "s"} (₹${spend})`);
  } else if (input.cancelledStays > 0) {
    parts.push(`${input.cancelledStays} cancelled booking${input.cancelledStays === 1 ? "" : "s"}`);
  }
  if (input.enquiryCount > 0) {
    parts.push(`${input.enquiryCount} enquir${input.enquiryCount === 1 ? "y" : "ies"}`);
  }
  if (input.lastStayDate) parts.push(`Last stay ${input.lastStayDate}`);
  else if (input.lastEnquiryDate) parts.push(`Last enquiry ${input.lastEnquiryDate}`);
  if (input.sources.length) {
    parts.push(`Channels: ${input.sources.map((s) => SOURCE_TAGS[s] ?? s).join(", ")}`);
  }
  if (input.city) parts.push(`From ${input.city}`);
  if (input.petsEver) parts.push("Travels with pet(s)");
  if (input.kycVerified) parts.push("ID verified");
  if (input.depositStatus !== "none") parts.push(`Deposit: ${input.depositStatus}`);
  if (input.reviewRating) parts.push(`Google review: ${input.reviewRating}★`);
  return parts.join(" · ");
}

/**
 * Aggregates and categorizes every identifiable guest across all Raj Kuthir
 * tables into normalized `CategorizedGuestRecord` items ready for CRM storage.
 */
export function buildCategorizedCrmRecords(input: ScrapeCrmInput): CategorizedGuestRecord[] {
  const caretakerSet = new Set(
    input.caretakerPhones.map((p) => normalisePhone(p)).filter((p): p is string => Boolean(p)),
  );
  const managementSet = new Set(
    input.managementPhones.map((p) => normalisePhone(p)).filter((p): p is string => Boolean(p)),
  );

  const depositByBooking = new Map<string, "paid" | "refunded" | "pending">();
  for (const dep of input.deposits) {
    if (dep.refundStatus === "processed") {
      depositByBooking.set(dep.bookingId, "refunded");
    } else if (dep.payStatus === "captured" || dep.payStatus === "paid") {
      if (depositByBooking.get(dep.bookingId) !== "refunded") {
        depositByBooking.set(dep.bookingId, "paid");
      }
    } else if (!depositByBooking.has(dep.bookingId)) {
      depositByBooking.set(dep.bookingId, "pending");
    }
  }

  const reviewByBooking = new Map<string, RawReviewRow>();
  for (const rev of input.reviews) {
    if (rev.matchedBookingId) {
      reviewByBooking.set(rev.matchedBookingId, rev);
    }
  }

  const payReqByEnquiry = new Map<string, string>();
  for (const pr of input.paymentRequests) {
    payReqByEnquiry.set(pr.enquiryId, pr.status);
  }

  const kycByBooking = new Map<string, RawKycGuestRow>();
  for (const kyc of input.kycGuests) {
    if (kyc.bookingId) {
      kycByBooking.set(kyc.bookingId, kyc);
    }
  }

  type Acc = {
    contactKey: string;
    phone: string | null;
    whatsappPhone: string | null;
    igsid: string | null;
    igHandle: string | null;
    kycName: string | null;
    bookingName: string | null;
    waContactName: string | null;
    enquiryName: string | null;
    waProfileName: string | null;
    igName: string | null;
    email: string | null;
    city: string | null;
    state: string | null;
    country: string | null;
    sources: Set<string>;
    staysCount: number;
    cancelledStays: number;
    hasUpcomingStay: boolean;
    enquiryCount: number;
    hasQuotedOrHold: boolean;
    totalSpentPaise: number;
    petsEver: boolean;
    kycVerified: boolean;
    depositStatus: "paid" | "refunded" | "pending" | "none";
    reviewRating: number | null;
    marketingOptOut: boolean;
    hasExistingOptOutRow: boolean;
    existingNote: string | null;
    existingTags: Set<string>;
    lastStayDate: string | null;
    lastEnquiryDate: string | null;
    lastWaAt: Date | null;
    lastIgAt: Date | null;
    waInboundTexts: string[];
    igInboundTexts: string[];
    hasCollabRecord: boolean;
  };

  const records = new Map<string, Acc>();

  const ensureByPhone = (rawPhone: string): Acc | null => {
    const phone10 = normalisePhone(rawPhone);
    if (!phone10) return null;
    const key = `ph:${phone10}`;
    const existing = records.get(key);
    if (existing) return existing;
    const fresh: Acc = {
      contactKey: key,
      phone: phone10,
      whatsappPhone: toWaDigits(phone10),
      igsid: null,
      igHandle: null,
      kycName: null,
      bookingName: null,
      waContactName: null,
      enquiryName: null,
      waProfileName: null,
      igName: null,
      email: null,
      city: null,
      state: null,
      country: null,
      sources: new Set(),
      staysCount: 0,
      cancelledStays: 0,
      hasUpcomingStay: false,
      enquiryCount: 0,
      hasQuotedOrHold: false,
      totalSpentPaise: 0,
      petsEver: false,
      kycVerified: false,
      depositStatus: "none",
      reviewRating: null,
      marketingOptOut: true,
      hasExistingOptOutRow: false,
      existingNote: null,
      existingTags: new Set(),
      lastStayDate: null,
      lastEnquiryDate: null,
      lastWaAt: null,
      lastIgAt: null,
      waInboundTexts: [],
      igInboundTexts: [],
      hasCollabRecord: false,
    };
    records.set(key, fresh);
    return fresh;
  };

  const ensureByIg = (ig: RawIgConversationRow): Acc => {
    const key = `ig:${ig.igsid}`;
    const existing = records.get(key);
    if (existing) return existing;
    const fresh: Acc = {
      contactKey: key,
      phone: null,
      whatsappPhone: null,
      igsid: ig.igsid,
      igHandle: cleanText(ig.collabHandle ?? ig.username),
      kycName: null,
      bookingName: null,
      waContactName: null,
      enquiryName: null,
      waProfileName: null,
      igName: cleanText(ig.displayName ?? ig.username),
      email: null,
      city: null,
      state: null,
      country: null,
      sources: new Set(),
      staysCount: 0,
      cancelledStays: 0,
      hasUpcomingStay: false,
      enquiryCount: 0,
      hasQuotedOrHold: false,
      totalSpentPaise: 0,
      petsEver: false,
      kycVerified: false,
      depositStatus: "none",
      reviewRating: null,
      marketingOptOut: true,
      hasExistingOptOutRow: false,
      existingNote: null,
      existingTags: new Set(),
      lastStayDate: null,
      lastEnquiryDate: null,
      lastWaAt: null,
      lastIgAt: null,
      waInboundTexts: [],
      igInboundTexts: [],
      hasCollabRecord: false,
    };
    records.set(key, fresh);
    return fresh;
  };

  for (const b of input.bookings) {
    if (!b.guestPhone) continue;
    const acc = ensureByPhone(b.guestPhone);
    if (!acc) continue;
    if (b.source) acc.sources.add(b.source);
    if ((b.pets ?? 0) > 0) acc.petsEver = true;

    const dep = depositByBooking.get(b.id);
    if (dep === "refunded") acc.depositStatus = "refunded";
    else if (dep === "paid" && acc.depositStatus !== "refunded") acc.depositStatus = "paid";
    else if (dep === "pending" && acc.depositStatus === "none") acc.depositStatus = "pending";

    const kyc = kycByBooking.get(b.id);
    if (kyc && (kyc.onboardingStatus === "verified" || kyc.verifiedDocs > 0)) {
      acc.kycVerified = true;
    }

    const rev = reviewByBooking.get(b.id);
    if (rev) {
      acc.reviewRating = Math.max(acc.reviewRating ?? 0, rev.rating);
      acc.bookingName ??= cleanText(rev.reviewerName);
    }

    if (b.status === "cancelled") {
      acc.cancelledStays += 1;
      acc.bookingName ??= cleanText(b.guestName);
      continue;
    }

    acc.bookingName = cleanText(b.guestName) ?? acc.bookingName;
    acc.staysCount += 1;
    acc.totalSpentPaise += b.grossPaise ?? 0;
    if (b.checkOut > input.today) acc.hasUpcomingStay = true;
    if (!acc.lastStayDate || b.checkIn > acc.lastStayDate) {
      acc.lastStayDate = b.checkIn;
    }
  }

  for (const kyc of input.kycGuests) {
    if (!kyc.phone) continue;
    const acc = ensureByPhone(kyc.phone);
    if (!acc) continue;
    acc.kycName ??= cleanText(kyc.fullName);
    acc.email ??= cleanText(kyc.email);
    acc.city ??= cleanText(kyc.city);
    acc.state ??= cleanText(kyc.state);
    acc.country ??= cleanText(kyc.country);
    if (kyc.onboardingStatus === "verified" || kyc.verifiedDocs > 0) {
      acc.kycVerified = true;
    }
  }

  for (const enq of input.enquiries) {
    const acc = ensureByPhone(enq.phone);
    if (!acc) continue;
    acc.enquiryName ??= cleanText(enq.name);
    acc.email ??= cleanText(enq.email);
    acc.enquiryCount += 1;
    if ((enq.pets ?? 0) > 0 || (enq.requests && PET_TEXT_RE.test(enq.requests))) {
      acc.petsEver = true;
    }
    const iso = enq.createdAt.toISOString().slice(0, 10);
    if (!acc.lastEnquiryDate || iso > acc.lastEnquiryDate) {
      acc.lastEnquiryDate = iso;
    }
    const prStatus = payReqByEnquiry.get(enq.id);
    if (
      !enq.convertedBookingId &&
      enq.status !== "converted" &&
      enq.status !== "closed" &&
      (enq.quotedTotalPaise !== null || prStatus === "awaiting_payment" || prStatus === "submitted")
    ) {
      acc.hasQuotedOrHold = true;
    }
  }

  for (const wa of input.waConversations) {
    const acc = ensureByPhone(wa.phone);
    if (!acc) continue;
    const normalizedWa = wa.phone.replace(/\D/g, "");
    if (normalizedWa.length >= 10) {
      acc.whatsappPhone = normalizedWa;
    }
    acc.waContactName ??= cleanText(wa.contactName);
    acc.waProfileName ??= cleanText(wa.profileName);
    acc.lastWaAt = maxDate(acc.lastWaAt, wa.lastGuestMessageAt);
    acc.existingNote ??= cleanText(wa.hostNotes);
    for (const t of normalizeCrmTags(wa.tags)) acc.existingTags.add(t);
    for (const msg of wa.inboundTexts) {
      const cleaned = cleanText(msg);
      if (cleaned) {
        acc.waInboundTexts.push(cleaned);
        if (PET_TEXT_RE.test(cleaned)) acc.petsEver = true;
      }
    }
    if (wa.category === "collab") acc.hasCollabRecord = true;
  }

  for (const c of input.existingContacts) {
    const acc = ensureByPhone(c.phone);
    if (!acc) continue;
    acc.hasExistingOptOutRow = true;
    acc.marketingOptOut = c.marketingOptOut;
    acc.existingNote ??= cleanText(c.note);
    for (const t of splitLegacyTags(c.tags)) acc.existingTags.add(t);
  }

  for (const ig of input.igConversations) {
    const acc = ensureByIg(ig);
    acc.lastIgAt = maxDate(acc.lastIgAt, ig.lastInboundAt);
    if (ig.collabState || ig.collabHandle || ig.category === "collab") {
      acc.hasCollabRecord = true;
    }
    for (const msg of ig.inboundTexts) {
      const cleaned = cleanText(msg);
      if (cleaned) acc.igInboundTexts.push(cleaned);
    }
  }

  const out: CategorizedGuestRecord[] = [];
  for (const acc of records.values()) {
    const isCaretaker = Boolean(acc.phone && caretakerSet.has(acc.phone));
    const isManagement = Boolean(acc.phone && managementSet.has(acc.phone));
    const waClass = categorizeConversation({
      texts: acc.waInboundTexts,
      hasBooking: acc.staysCount > 0,
      bookingStatus: acc.staysCount > 0 ? "confirmed" : null,
    });
    const igClass = categorizeConversation({
      texts: acc.igInboundTexts,
      hasBooking: acc.staysCount > 0,
      bookingStatus: acc.staysCount > 0 ? "confirmed" : null,
    });

    const category = classifyGuestCategory({
      isCaretaker,
      isManagement,
      staysCount: acc.staysCount,
      cancelledStays: acc.cancelledStays,
      totalSpentPaise: acc.totalSpentPaise,
      hasUpcomingStay: acc.hasUpcomingStay,
      enquiryCount: acc.enquiryCount,
      hasQuotedOrHold: acc.hasQuotedOrHold,
      waClass,
      igClass,
      hasCollabRecord: acc.hasCollabRecord,
    });

    const waCategory: CategorizedGuestRecord["waCategory"] =
      category === "repeat_vip" || category === "upcoming" || category === "past_guest"
        ? "converted"
        : category === "creator_collab"
          ? "collab"
          : category === "quoted_hold" || category === "active_lead"
            ? "lead"
            : "other";

    const sources = [...acc.sources].sort();
    const tags = buildGuestCrmTags({
      category,
      sources,
      petsEver: acc.petsEver,
      kycVerified: acc.kycVerified,
      depositStatus: acc.depositStatus,
      reviewRating: acc.reviewRating,
      hasWa: Boolean(acc.lastWaAt || acc.waInboundTexts.length || acc.waContactName),
      hasIg: Boolean(acc.igsid),
      existingTags: [...acc.existingTags],
    });

    const fullName =
      acc.kycName ??
      acc.bookingName ??
      acc.waContactName ??
      acc.enquiryName ??
      acc.waProfileName ??
      acc.igName ??
      null;

    const lastSeenAt = maxDate(
      maxDate(acc.lastWaAt, acc.lastIgAt),
      maxDate(parseIsoDay(acc.lastStayDate), parseIsoDay(acc.lastEnquiryDate)),
    );

    const autoSummary = buildAutoSummary({
      category,
      staysCount: acc.staysCount,
      cancelledStays: acc.cancelledStays,
      enquiryCount: acc.enquiryCount,
      totalSpentPaise: acc.totalSpentPaise,
      lastStayDate: acc.lastStayDate,
      lastEnquiryDate: acc.lastEnquiryDate,
      sources,
      petsEver: acc.petsEver,
      kycVerified: acc.kycVerified,
      depositStatus: acc.depositStatus,
      reviewRating: acc.reviewRating,
      city: acc.city,
    });

    out.push({
      contactKey: acc.contactKey,
      phone: acc.phone,
      whatsappPhone: acc.whatsappPhone,
      igsid: acc.igsid,
      igHandle: acc.igHandle,
      fullName,
      email: acc.email,
      city: acc.city,
      state: acc.state,
      country: acc.country,
      category,
      waCategory,
      tags,
      sources,
      staysCount: acc.staysCount,
      cancelledStays: acc.cancelledStays,
      enquiryCount: acc.enquiryCount,
      totalSpentPaise: acc.totalSpentPaise,
      petsEver: acc.petsEver,
      kycVerified: acc.kycVerified,
      depositStatus: acc.depositStatus,
      reviewRating: acc.reviewRating,
      marketingOptOut: acc.hasExistingOptOutRow ? acc.marketingOptOut : true,
      lastStayDate: acc.lastStayDate,
      lastEnquiryDate: acc.lastEnquiryDate,
      lastWaAt: acc.lastWaAt,
      lastIgAt: acc.lastIgAt,
      lastSeenAt,
      autoSummary,
      hostNotes: acc.existingNote,
    });
  }

  return out.sort((a, b) => {
    const ta = a.lastSeenAt?.getTime() ?? 0;
    const tb = b.lastSeenAt?.getTime() ?? 0;
    return tb - ta;
  });
}
