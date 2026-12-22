/**
 * Pure WhatsApp CRM rules: media/location extraction from raw Meta payloads,
 * unread & needs-reply flags, tag sanitization, search/pipeline filtering,
 * and approved template metadata for 24h-closed replies.
 * No DB or network imports so unit tests run standalone.
 */

import { isSubstantiveOutboundReply } from "./ai-retry-rules.ts";
import { isWithin24h } from "./wa-webhook-rules.ts";

export type WaMediaInfo = {
  kind: "image" | "document" | "audio" | "video" | "sticker";
  mediaId: string;
  mimeType: string | null;
  filename: string | null;
  caption: string | null;
};

export type WaLocationInfo = {
  latitude: number;
  longitude: number;
  name: string | null;
  address: string | null;
};

const MEDIA_KINDS = ["image", "document", "audio", "video", "sticker"] as const;

/** Safely extracts media metadata from a Meta inbound payload without exposing raw payload internals. */
export function extractWaMedia(type: string, payload: unknown): WaMediaInfo | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const kind = MEDIA_KINDS.find((k) => k === type);
  if (!kind) return null;
  const block = p[kind];
  if (!block || typeof block !== "object") return null;
  const b = block as Record<string, unknown>;
  const mediaId = typeof b["id"] === "string" ? b["id"].trim() : "";
  if (!mediaId || mediaId.length > 256) return null;
  return {
    kind,
    mediaId,
    mimeType: typeof b["mime_type"] === "string" ? b["mime_type"].trim() : null,
    filename: typeof b["filename"] === "string" ? b["filename"].trim() : null,
    caption: typeof b["caption"] === "string" && b["caption"].trim() ? b["caption"].trim() : null,
  };
}

/** Safely extracts location coordinates/labels from a Meta inbound location payload. */
export function extractWaLocation(type: string, payload: unknown): WaLocationInfo | null {
  if (type !== "location" || !payload || typeof payload !== "object") return null;
  const loc = (payload as Record<string, unknown>)["location"];
  if (!loc || typeof loc !== "object") return null;
  const l = loc as Record<string, unknown>;
  const lat = typeof l["latitude"] === "number" ? l["latitude"] : Number(l["latitude"]);
  const lng = typeof l["longitude"] === "number" ? l["longitude"] : Number(l["longitude"]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    latitude: lat,
    longitude: lng,
    name: typeof l["name"] === "string" && l["name"].trim() ? l["name"].trim() : null,
    address: typeof l["address"] === "string" && l["address"].trim() ? l["address"].trim() : null,
  };
}

/** Sanitizes CRM tags: trimmed, deduplicated (case-insensitive), max 10 tags, max 24 chars each. */
export function normalizeCrmTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const clean = item.trim().replace(/\s+/g, " ").slice(0, 24);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 10) break;
  }
  return out;
}

export type ThreadFlagInput = {
  lastInboundAt: Date | null;
  lastReadAt: Date | null;
  lastMessageDirection: string | null;
  lastSubstantiveOutboundAt: Date | null;
  staffRole: "caretaker" | "management" | null;
  now?: Date;
};

export function computeThreadFlags(input: ThreadFlagInput): {
  unread: boolean;
  needsReply: boolean;
  windowHoursLeft: number;
} {
  const now = input.now ?? new Date();
  const unread =
    !input.staffRole &&
    input.lastInboundAt !== null &&
    (input.lastReadAt === null || input.lastInboundAt.getTime() > input.lastReadAt.getTime());

  const inboundMs = input.lastInboundAt?.getTime() ?? 0;
  const subOutboundMs = input.lastSubstantiveOutboundAt?.getTime() ?? 0;
  const needsReply =
    !input.staffRole &&
    input.lastInboundAt !== null &&
    (input.lastMessageDirection === "inbound" || inboundMs > subOutboundMs);

  let windowHoursLeft = 0;
  if (input.lastInboundAt && isWithin24h(input.lastInboundAt, now)) {
    const msLeft = 24 * 60 * 60 * 1000 - (now.getTime() - input.lastInboundAt.getTime());
    windowHoursLeft = Math.max(0, Math.round((msLeft / 3_600_000) * 10) / 10);
  }

  return { unread, needsReply, windowHoursLeft };
}

/* ------------------------------------------------ Stays: which booking a chat is about */

export type StayStage = "upcoming" | "in_house" | "past";

/** One booking that may belong to a chat, from whichever link found it. */
export type StayCandidate = {
  bookingId: string;
  reference: string | null;
  status: string;
  checkIn: string;
  checkOut: string;
};

/**
 * Where a stay sits against today's date in India (YYYY-MM-DD).
 * Arriving today counts as upcoming; a guest who arrived earlier and leaves
 * today or later is in house; a stay that ended before today is past.
 * Cancelled bookings have no stage.
 */
export function stayStageOf(stay: Pick<StayCandidate, "status" | "checkIn" | "checkOut">, todayIst: string): StayStage | null {
  if (stay.status === "cancelled") return null;
  if (stay.checkIn >= todayIst) return "upcoming";
  if (stay.checkOut >= todayIst) return "in_house";
  return "past";
}

/**
 * Picks the stay a chat is about from every booking linked to that guest:
 * the stay in progress first, then the next arrival, then the latest past stay.
 * Cancelled bookings never count.
 */
export function pickStay(
  candidates: StayCandidate[],
  todayIst: string,
): { stay: StayCandidate; stage: StayStage } | null {
  const seen = new Set<string>();
  let inHouse: StayCandidate | null = null;
  let upcoming: StayCandidate | null = null;
  let past: StayCandidate | null = null;
  for (const c of candidates) {
    if (seen.has(c.bookingId)) continue;
    seen.add(c.bookingId);
    const stage = stayStageOf(c, todayIst);
    if (stage === "in_house" && (!inHouse || c.checkIn < inHouse.checkIn)) inHouse = c;
    if (stage === "upcoming" && (!upcoming || c.checkIn < upcoming.checkIn)) upcoming = c;
    if (stage === "past" && (!past || c.checkOut > past.checkOut)) past = c;
  }
  if (inHouse) return { stay: inHouse, stage: "in_house" };
  if (upcoming) return { stay: upcoming, stage: "upcoming" };
  if (past) return { stay: past, stage: "past" };
  return null;
}

/** The last ten digits of a phone, so "+91 98…", "098…" and "9198…" all match. */
export function phoneKey(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

export type CrmFilterTab =
  | "all"
  | "needs_reply"
  | "unread"
  | "ai_queued"
  | "human"
  | "upcoming"
  | "in_house"
  | "past_guest"
  | "lead"
  | "collab"
  | "converted"
  | "window_closed"
  | "staff";

export type FilterableThread = {
  phone: string;
  guestName?: string | null;
  contactName?: string | null;
  bookingReference?: string | null;
  lastMessageText?: string | null;
  tags?: string[];
  state: "bot" | "human";
  category?: string | null;
  needsReply?: boolean;
  unread?: boolean;
  aiQueued?: boolean;
  replyWindowOpen: boolean;
  staffRole?: string | null;
  stayStage?: StayStage | null;
  hasBooking?: boolean;
};

/** A lead whose guest already holds a live booking is a booking, not a lead. */
export function isBookedThread(thread: Pick<FilterableThread, "category" | "hasBooking">): boolean {
  return thread.category === "converted" || Boolean(thread.hasBooking);
}

export function matchesCrmThread(thread: FilterableThread, filter: CrmFilterTab, query: string): boolean {
  // The caretaker and management are never guests: they show under All and Staff only.
  if (filter === "staff" && !thread.staffRole) return false;
  if (thread.staffRole && filter !== "all" && filter !== "staff") return false;
  if (filter === "needs_reply" && !thread.needsReply) return false;
  if (filter === "unread" && !thread.unread) return false;
  if (filter === "ai_queued" && !thread.aiQueued) return false;
  if (filter === "human" && thread.state !== "human") return false;
  if (filter === "upcoming" && thread.stayStage !== "upcoming") return false;
  if (filter === "in_house" && thread.stayStage !== "in_house") return false;
  if (filter === "past_guest" && thread.stayStage !== "past") return false;
  if (filter === "lead" && (thread.category !== "lead" || isBookedThread(thread))) return false;
  if (filter === "collab" && thread.category !== "collab") return false;
  if (filter === "converted" && !isBookedThread(thread)) return false;
  if (filter === "window_closed" && (thread.replyWindowOpen || Boolean(thread.staffRole))) return false;

  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    thread.phone,
    thread.guestName ?? "",
    thread.contactName ?? "",
    thread.bookingReference ?? "",
    thread.lastMessageText ?? "",
    ...(thread.tags ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(q);
}

export type CrmTemplateOption = {
  name: string;
  label: string;
  category: "utility" | "marketing";
  attachmentKind: "confirmation_pdf" | "invoice_pdf" | "wifi_poster_pdf" | null;
  requiresUrlToken: "verification" | "deposit" | null;
  requiresBooking: boolean;
  ready: boolean;
  notReadyReason: string | null;
  paramLabels: string[];
  defaultParams: string[];
};

const CARETAKER_PHONE = "+91 78726 85558";
const LEAVE_REVIEW_URL = "https://g.page/r/CR9H9DboJM75EBM/review";

/** All approved WhatsApp-enabled templates (including PDF & dynamic link templates) for 24h open/closed CRM sends. */
export function buildCrmTemplateOptions(ctx: {
  guestName?: string | null;
  arrive?: string | null;
  depart?: string | null;
  reference?: string | null;
  hasBooking?: boolean;
  confirmationReady?: boolean;
  confirmationProblem?: string | null;
  invoiceReady?: boolean;
  invoiceProblem?: string | null;
  depositPaid?: boolean;
  refundRef?: string | null;
  pets?: number | null;
  verificationTemplate: string;
  checkoutTemplate: string;
  confirmationTemplate?: string;
  invoiceTemplate?: string | null;
  depositTemplatesOn?: boolean;
  buttonTemplatesOn?: boolean;
  reviewTemplatesLegacy?: boolean;
  poushMelaOn?: boolean;
  /** WHATSAPP_TEMPLATES_V2=on: the welcome is the Stay details button, not the old Wi-Fi poster. */
  templatesV2On?: boolean;
}): CrmTemplateOption[] {
  const first = (ctx.guestName ?? "").trim().split(/\s+/)[0] || "there";
  const arrive = ctx.arrive || "";
  const depart = ctx.depart || "";
  const ref = ctx.reference || "";
  const hasBooking = Boolean(ctx.hasBooking ?? ctx.reference);
  const depositOn = Boolean(ctx.depositTemplatesOn);
  const buttonOn = Boolean(ctx.buttonTemplatesOn);
  const confirmationName = ctx.confirmationTemplate?.trim() || "rk_booking_confirmation_pdf";
  const checkinReminderName =
    depositOn && !ctx.depositPaid
      ? "rk_checkin_reminder_deposit"
      : buttonOn
        ? "rk_checkin_reminder_btn"
        : "rk_checkin_reminder";
  const checkinWelcomeName = ctx.templatesV2On
    ? "rk_stay_details_v2"
    : depositOn && !ctx.depositPaid ? "rk_checkin_welcome_deposit" : "rk_checkin_welcome";
  const stayDetails = checkinWelcomeName === "rk_stay_details_v2";

  const options: CrmTemplateOption[] = [
    {
      name: confirmationName,
      label: "Booking confirmation + house rules PDF",
      category: "utility",
      attachmentKind: "confirmation_pdf",
      requiresUrlToken: null,
      requiresBooking: true,
      ready: hasBooking && ctx.confirmationReady !== false,
      notReadyReason: !hasBooking
        ? "Link a booking first to generate the confirmation PDF."
        : (ctx.confirmationProblem ?? null),
      paramLabels: ["Guest first name", "Booking reference"],
      defaultParams: [first, ref],
    },
    ...(ctx.invoiceTemplate?.trim()
      ? [
          {
            name: ctx.invoiceTemplate.trim(),
            label: "Guest invoice PDF",
            category: "utility" as const,
            attachmentKind: "invoice_pdf" as const,
            requiresUrlToken: null,
            requiresBooking: true,
            ready: hasBooking && ctx.invoiceReady !== false,
            notReadyReason: !hasBooking
              ? "Link a booking first to issue/send the invoice PDF."
              : (ctx.invoiceProblem ?? null),
            paramLabels: ["Guest first name", "Invoice / booking ref"],
            defaultParams: [first, ref],
          },
        ]
      : []),
    {
      name: ctx.verificationTemplate,
      label: "ID verification reminder (+ Upload ID button)",
      category: "utility",
      attachmentKind: null,
      requiresUrlToken: "verification",
      requiresBooking: true,
      ready: hasBooking,
      notReadyReason: hasBooking ? null : "Link a confirmed booking first so an Upload ID link can be created.",
      paramLabels: ["Guest first name", "Check-in date (e.g. 15 Dec 2026)"],
      defaultParams: [first, arrive],
    },
    {
      name: checkinWelcomeName,
      label: stayDetails ? "Check-in welcome + Stay details link" : "Check-in welcome + Wi-Fi & house rules PDF",
      category: "utility",
      attachmentKind: stayDetails ? null : "wifi_poster_pdf",
      requiresUrlToken: checkinWelcomeName === "rk_checkin_welcome" ? null : "deposit",
      requiresBooking: checkinWelcomeName !== "rk_checkin_welcome",
      ready: checkinWelcomeName === "rk_checkin_welcome" || hasBooking,
      notReadyReason:
        checkinWelcomeName !== "rk_checkin_welcome" && !hasBooking
          ? stayDetails ? "Link a booking first for the Stay details button." : "Link a booking first for the Pay deposit button."
          : null,
      paramLabels: stayDetails ? ["Guest first name"] : ["Guest first name", "Caretaker phone"],
      defaultParams: stayDetails ? [first] : [first, CARETAKER_PHONE],
    },
    {
      name: "rk_booking_received",
      label: "Booking received summary",
      category: "utility",
      attachmentKind: null,
      requiresUrlToken: null,
      requiresBooking: true,
      ready: hasBooking,
      notReadyReason: hasBooking ? null : "Link a booking first for stay dates & ref.",
      paramLabels: ["Guest first name", "Check-in date", "Check-out date", "Booking ref"],
      defaultParams: [first, arrive, depart, ref],
    },
    {
      name: checkinReminderName,
      label: "Day-before arrival reminder",
      category: "utility",
      attachmentKind: null,
      requiresUrlToken: checkinReminderName === "rk_checkin_reminder_deposit" ? "deposit" : null,
      requiresBooking: checkinReminderName === "rk_checkin_reminder_deposit",
      ready: checkinReminderName !== "rk_checkin_reminder_deposit" || hasBooking,
      notReadyReason:
        checkinReminderName === "rk_checkin_reminder_deposit" && !hasBooking
          ? "Link a booking first for the Pay deposit button."
          : null,
      paramLabels: ["Guest first name", "Check-in date", "Caretaker phone"],
      defaultParams: [first, arrive, CARETAKER_PHONE],
    },
    ...(depositOn
      ? [
          {
            name: "rk_checkin_deposit",
            label: "Check-in + ₹2,500 deposit payment link",
            category: "utility" as const,
            attachmentKind: null,
            requiresUrlToken: "deposit" as const,
            requiresBooking: true,
            ready: hasBooking,
            notReadyReason: hasBooking ? null : "Link a booking first for the Pay deposit link.",
            paramLabels: ["Guest first name", "Caretaker phone"],
            defaultParams: [first, CARETAKER_PHONE],
          },
        ]
      : []),
    {
      name: ctx.checkoutTemplate,
      label: "Check-out today reminder",
      category: "utility",
      attachmentKind: null,
      requiresUrlToken: null,
      requiresBooking: false,
      ready: true,
      notReadyReason: null,
      paramLabels: ["Guest first name", "Caretaker phone"],
      defaultParams: [first, CARETAKER_PHONE],
    },
    {
      name: "rk_deposit_refunded",
      label: "₹2,500 deposit refunded notice",
      category: "utility",
      attachmentKind: null,
      requiresUrlToken: null,
      requiresBooking: false,
      ready: true,
      notReadyReason: null,
      paramLabels: ["Guest first name", "Refund / booking ref"],
      defaultParams: [first, ctx.refundRef || ref || "-"],
    },
  ];

  // shortcut: Poush Mela 2026 only (WHATSAPP_POUSH_MELA_TEMPLATE=on once Meta approves); remove after 28 Dec 2026.
  if (ctx.poushMelaOn) {
    options.push({
      name: "rk_poush_mela_info",
      label: "Poush Mela 2026 details (+ page button)",
      category: "utility",
      attachmentKind: null,
      requiresUrlToken: null,
      requiresBooking: true,
      ready: hasBooking,
      notReadyReason: hasBooking ? null : "Link the guest's booking first for the reference.",
      paramLabels: ["Guest first name", "Booking ref"],
      defaultParams: [first, ref],
    });
  }

  if (ctx.reviewTemplatesLegacy) {
    options.push({
      name: "rk_review_request",
      label: "Google review request",
      category: "marketing",
      attachmentKind: null,
      requiresUrlToken: null,
      requiresBooking: false,
      ready: true,
      notReadyReason: null,
      paramLabels: ["Guest first name", "Google review link"],
      defaultParams: [first, LEAVE_REVIEW_URL],
    });
  } else {
    const suffix = buttonOn ? "_btn" : "";
    const hasPets = (ctx.pets ?? 0) > 0;
    const reviewVariants: Array<{ base: string; label: string }> = hasPets
      ? [
          { base: "rk_review_pet", label: "Google review request (Pet-friendly)" },
          { base: "rk_review_general", label: "Google review request (General)" },
          { base: "rk_review_short", label: "Google review request (1-night)" },
        ]
      : [
          { base: "rk_review_general", label: "Google review request (General)" },
          { base: "rk_review_pet", label: "Google review request (Pet-friendly)" },
          { base: "rk_review_short", label: "Google review request (1-night)" },
        ];
    for (const rv of reviewVariants) {
      options.push({
        name: `${rv.base}${suffix}`,
        label: rv.label,
        category: "marketing",
        attachmentKind: null,
        requiresUrlToken: null,
        requiresBooking: false,
        ready: true,
        notReadyReason: null,
        paramLabels: buttonOn ? ["Guest first name"] : ["Guest first name", "Google review link"],
        defaultParams: buttonOn ? [first] : [first, LEAVE_REVIEW_URL],
      });
    }
  }

  return options;
}

export { isSubstantiveOutboundReply };
