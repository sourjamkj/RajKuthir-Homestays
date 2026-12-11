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

export type CrmFilterTab =
  | "all"
  | "needs_reply"
  | "ai_queued"
  | "human"
  | "lead"
  | "collab"
  | "converted"
  | "window_closed";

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
  aiQueued?: boolean;
  replyWindowOpen: boolean;
  staffRole?: string | null;
};

export function matchesCrmThread(thread: FilterableThread, filter: CrmFilterTab, query: string): boolean {
  if (filter === "needs_reply" && !thread.needsReply) return false;
  if (filter === "ai_queued" && !thread.aiQueued) return false;
  if (filter === "human" && thread.state !== "human") return false;
  if (filter === "lead" && thread.category !== "lead") return false;
  if (filter === "collab" && thread.category !== "collab") return false;
  if (filter === "converted" && thread.category !== "converted" && !thread.bookingReference) return false;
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
  paramLabels: string[];
  defaultParams: string[];
  requiresBooking?: boolean;
};

const CARETAKER_PHONE = "+91 78726 85558";

/** Approved templates available in the 24h-closed CRM composer, pre-filled from guest/booking context. */
export function buildCrmTemplateOptions(ctx: {
  guestName?: string | null;
  arrive?: string | null;
  depart?: string | null;
  reference?: string | null;
  verificationTemplate: string;
  checkoutTemplate: string;
}): CrmTemplateOption[] {
  const first = (ctx.guestName ?? "").trim().split(/\s+/)[0] || "there";
  const arrive = ctx.arrive || "";
  const depart = ctx.depart || "";
  const ref = ctx.reference || "";
  return [
    {
      name: ctx.verificationTemplate,
      label: "ID verification reminder",
      paramLabels: ["Guest first name", "Check-in date (e.g. 15 Dec 2026)"],
      defaultParams: [first, arrive],
    },
    {
      name: "rk_checkin_reminder",
      label: "Day-before check-in reminder",
      paramLabels: ["Guest first name", "Check-in date", "Caretaker phone"],
      defaultParams: [first, arrive, CARETAKER_PHONE],
    },
    {
      name: "rk_checkin_deposit",
      label: "Check-in + ₹2,500 deposit prompt",
      paramLabels: ["Guest first name", "Caretaker phone"],
      defaultParams: [first, CARETAKER_PHONE],
    },
    {
      name: "rk_checkin_welcome",
      label: "Check-in welcome + Wi-Fi PDF",
      paramLabels: ["Guest first name", "Caretaker phone"],
      defaultParams: [first, CARETAKER_PHONE],
    },
    {
      name: ctx.checkoutTemplate,
      label: "Check-out today reminder",
      paramLabels: ["Guest first name", "Caretaker phone"],
      defaultParams: [first, CARETAKER_PHONE],
    },
    {
      name: "rk_booking_received",
      label: "Booking received summary",
      paramLabels: ["Guest first name", "Check-in date", "Check-out date", "Booking ref"],
      defaultParams: [first, arrive, depart, ref],
    },
    {
      name: "rk_deposit_refunded",
      label: "₹2,500 deposit refunded notice",
      paramLabels: ["Guest first name"],
      defaultParams: [first],
    },
  ];
}

export { isSubstantiveOutboundReply };
