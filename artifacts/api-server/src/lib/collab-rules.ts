/**
 * Pure rules for creator collaboration proposals, ceiling validation,
 * internal owner Telegram cards, and post-approval offer templates.
 * No database, network or logger here.
 *
 * Hard invariants:
 * - Guest/creator-facing pre-approval responses NEVER state ceilings, discounts,
 *   percentages, barter rules, free nights, peak exclusions, or coupon codes.
 * - Collaborator coupons NEVER waive the ₹2,500 refundable security deposit.
 * - WhatsApp offers NEVER contain raw links (templates/CTA buttons only).
 */

import type { CouponKind } from "./coupon-rules.ts";
import { nightsOf } from "./enquiry-quote.ts";
import type { CollabCeilings } from "./owner-settings-rules.ts";
import { collabBookingSteps } from "./collab-booking-rules.ts";
import { agreedDeliverables } from "./collab-cmo-rules.ts";

export type CollabOfferStatus = "pending" | "approved" | "rejected" | "sent" | "send_failed";

export type CollabProposalInput = {
  channel: "whatsapp" | "instagram";
  senderId: string;
  handle: string;
  followers?: number | null;
  avgViews?: number | null;
  insightsSummary: string;
  proposedKind: CouponKind;
  /** For `percent`: 1–100. For `nightly`: room rate in INR/night. For `free`: ignored (stored as 0). */
  proposedValue?: number | null;
  preferredCheckIn?: string | null;
  preferredCheckOut?: string | null;
  minNights?: number | null;
  maxNights?: number | null;
  maxGuests?: number | null;
  allowPets?: boolean | null;
  deliverablesNote?: string | null;
  rationale: string;
};

export type NormalizedCollabProposal = {
  channel: "whatsapp" | "instagram";
  senderId: string;
  handle: string;
  followers: number | null;
  avgViews: number | null;
  insightsSummary: string;
  proposedKind: CouponKind;
  /** DB coupon value: percent (1..100), nightly paise, or 0 for free. */
  proposedValue: number;
  minNights: number;
  maxNights: number | null;
  maxGuests: number;
  allowPets: boolean;
  weekdaysOnly: boolean;
  stayFrom: string | null;
  stayTo: string | null;
  expiresOn: string;
  deliverablesNote: string | null;
  rationale: string;
};

export type PeakRange = { startDate: string; endDate: string; name?: string };

export const GUEST_SAFE_COLLAB_ACK =
  "I'll pass your collaboration details to our host, Sourja, who will reply shortly.";

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Normalises `@handle` or `instagram.com/<handle>` into `@handle`, or null if invalid. */
export function normaliseCreatorHandle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.trim().replace(/^https?:\/\/(?:www\.)?instagram\.com\//i, "");
  cleaned = cleaned.split(/[/?#]/)[0]?.replace(/^@+/, "") ?? "";
  if (!/^[a-zA-Z0-9._]{2,40}$/.test(cleaned)) return null;
  return `@${cleaned.toLowerCase()}`;
}

export function addDaysIso(isoDate: string, days: number): string {
  const base = Date.parse(`${isoDate}T00:00:00Z`);
  return new Date(base + days * 86_400_000).toISOString().slice(0, 10);
}

/** True once an offer's use-by date (YYYY-MM-DD, IST) is before today, so it must not be approved any more. */
export function collabOfferExpired(expiresOn: string | null | undefined, todayIso: string): boolean {
  if (!expiresOn || !/^\d{4}-\d{2}-\d{2}$/.test(expiresOn)) return false;
  return expiresOn < todayIso;
}

export function datesOverlapPeaks(stayFrom: string | null, stayTo: string | null, peaks: readonly PeakRange[]): boolean {
  if (!stayFrom || !stayTo) return false;
  for (const night of nightsOf(stayFrom, stayTo)) {
    if (peaks.some((p) => night >= p.startDate && night < p.endDate)) return true;
  }
  return false;
}

/**
 * Validates and normalises a Hermes-proposed collaboration deal strictly against Sourja's ceilings.
 * Returns `{ ok: false, internalReason }` on any violation — `internalReason` stays server/owner-side ONLY.
 */
export function validateCollabProposal(
  input: CollabProposalInput,
  ceilings: CollabCeilings,
  peaks: readonly PeakRange[],
  todayIso: string,
): { ok: true; value: NormalizedCollabProposal } | { ok: false; internalReason: string } {
  const handle = normaliseCreatorHandle(input.handle);
  if (!handle) return { ok: false, internalReason: "Creator Instagram handle is missing or malformed." };
  if (!input.insightsSummary.trim()) return { ok: false, internalReason: "Insights summary is required." };
  if (!input.rationale.trim()) return { ok: false, internalReason: "Internal rationale is required." };

  const stayFrom = input.preferredCheckIn && ISO_RE.test(input.preferredCheckIn) ? input.preferredCheckIn : null;
  const stayTo = input.preferredCheckOut && ISO_RE.test(input.preferredCheckOut) ? input.preferredCheckOut : null;
  if ((stayFrom && !stayTo) || (!stayFrom && stayTo)) {
    return { ok: false, internalReason: "Both check-in and check-out dates are needed when proposing specific dates." };
  }
  if (stayFrom && stayTo && stayFrom >= stayTo) {
    return { ok: false, internalReason: "Check-out date must be after check-in date." };
  }
  if (!ceilings.allowPeak && datesOverlapPeaks(stayFrom, stayTo, peaks)) {
    return { ok: false, internalReason: "Proposed dates overlap a peak period (peak collabs are disabled in settings)." };
  }

  const minNights = Math.max(ceilings.minNights, Math.min(14, Math.floor(input.minNights ?? ceilings.minNights)));
  let maxNights =
    input.maxNights !== undefined && input.maxNights !== null
      ? Math.max(minNights, Math.min(14, Math.floor(input.maxNights)))
      : null;

  let proposedValue = 0;
  if (input.proposedKind === "percent") {
    const pct = Math.round(input.proposedValue ?? 0);
    if (ceilings.maxPercent <= 0) return { ok: false, internalReason: "Percentage collabs are disallowed by ceiling (0%)." };
    if (pct < 1 || pct > ceilings.maxPercent) {
      return { ok: false, internalReason: `Proposed discount (${pct}%) exceeds owner ceiling (${ceilings.maxPercent}%).` };
    }
    proposedValue = pct;
  } else if (input.proposedKind === "free") {
    if (ceilings.maxFreeNights <= 0) return { ok: false, internalReason: "Free collab nights are disabled by ceiling (0)." };
    const nights = Math.min(ceilings.maxFreeNights, maxNights ?? ceilings.maxFreeNights);
    if (nights < minNights) {
      return {
        ok: false,
        internalReason: `Max free nights (${ceilings.maxFreeNights}) is below required minimum nights (${minNights}).`,
      };
    }
    maxNights = nights;
    proposedValue = 0;
  } else {
    const inr = Math.round(input.proposedValue ?? 0);
    if (inr < ceilings.minNightlyInr || inr > 100_000) {
      return {
        ok: false,
        internalReason: `Proposed nightly rate (₹${inr}) is below owner floor (₹${ceilings.minNightlyInr}).`,
      };
    }
    proposedValue = inr * 100;
  }

  const maxGuests = Math.max(1, Math.min(ceilings.maxGuests, Math.floor(input.maxGuests ?? ceilings.maxGuests)));
  const followers = typeof input.followers === "number" && Number.isFinite(input.followers) ? Math.max(0, Math.round(input.followers)) : null;
  const avgViews = typeof input.avgViews === "number" && Number.isFinite(input.avgViews) ? Math.max(0, Math.round(input.avgViews)) : null;

  return {
    ok: true,
    value: {
      channel: input.channel,
      senderId: input.senderId.trim(),
      handle,
      followers,
      avgViews,
      insightsSummary: input.insightsSummary.trim().slice(0, 600),
      proposedKind: input.proposedKind,
      proposedValue,
      minNights,
      maxNights,
      maxGuests,
      allowPets: input.allowPets ?? true,
      weekdaysOnly: ceilings.weekdaysOnly,
      stayFrom,
      stayTo,
      expiresOn: addDaysIso(todayIso, ceilings.expiresDays),
      deliverablesNote: input.deliverablesNote?.trim().slice(0, 300) || null,
      rationale: input.rationale.trim().slice(0, 500),
    },
  };
}

export function describeProposalTerms(p: Pick<NormalizedCollabProposal, "proposedKind" | "proposedValue" | "minNights" | "maxNights" | "weekdaysOnly" | "maxGuests" | "allowPets" | "stayFrom" | "stayTo">): string {
  const benefit =
    p.proposedKind === "free"
      ? `Complimentary stay (${p.maxNights ? `up to ${p.maxNights}` : `${p.minNights}+`} nights)`
      : p.proposedKind === "percent"
        ? `${p.proposedValue}% off whole stay bill`
        : `₹${Math.round(p.proposedValue / 100).toLocaleString("en-IN")}/night special room rate`;
  return [
    benefit,
    `${p.minNights}${p.maxNights && p.maxNights > p.minNights ? `–${p.maxNights}` : "+"} nights`,
    p.weekdaysOnly ? "Sun–Thu (off-peak only)" : "Off-peak dates",
    `up to ${p.maxGuests} guests`,
    p.allowPets ? "pets allowed" : "no pets",
    p.stayFrom && p.stayTo ? `${p.stayFrom} → ${p.stayTo}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Owner-only Telegram card sent via Agent Ryan with Approve/Reject inline buttons. */
export function formatCollabTelegramCard(
  offer: NormalizedCollabProposal,
  openDatesHint: string[],
): string {
  const stats = [
    offer.followers !== null ? `${offer.followers.toLocaleString("en-IN")} followers` : null,
    offer.avgViews !== null ? `${offer.avgViews.toLocaleString("en-IN")} avg views` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return [
    `Collab proposal: ${offer.handle} (${offer.channel === "instagram" ? "Instagram DM" : "WhatsApp"})`,
    stats ? `Creator stats: ${stats}` : null,
    `Insights: ${offer.insightsSummary}`,
    `Proposed offer: ${describeProposalTerms(offer)} (use by ${offer.expiresOn})`,
    offer.deliverablesNote ? `Deliverables: ${offer.deliverablesNote}` : null,
    `Why: ${offer.rationale}`,
    openDatesHint.length ? `Empty upcoming windows: ${openDatesHint.join(", ")}` : null,
    "Compulsory ₹2,500 refundable security deposit applies. Nothing has been shared with the creator yet.",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Server-templated offer message sent to the creator ONLY AFTER the owner's Approve tap.
 * WhatsApp output contains ZERO raw URLs or bare domains (meta no-links rule).
 */
export function formatApprovedCollabOffer(input: {
  channel: "whatsapp" | "instagram";
  handle: string;
  couponCode: string;
  proposedKind: CouponKind;
  proposedValue: number;
  minNights: number;
  maxNights: number | null;
  maxGuests: number;
  allowPets: boolean;
  weekdaysOnly: boolean;
  stayFrom: string | null;
  stayTo: string | null;
  expiresOn: string;
  deliverablesNote: string | null;
}): string {
  const nights = input.maxNights === null ? `${input.minNights}-night or longer` : input.maxNights > input.minNights ? `${input.minNights} to ${input.maxNights}-night` : `${input.minNights}-night`;
  const who = `up to ${input.maxGuests} guests${input.allowPets ? ", pets welcome" : ""}`;
  const headline =
    input.proposedKind === "free"
      ? `a complimentary ${nights} stay, ${who}`
      : input.proposedKind === "percent"
        ? `a ${input.proposedValue}% creator privilege on a ${nights} stay, ${who}`
        : `a special creator rate of ₹${Math.round(input.proposedValue / 100).toLocaleString("en-IN")} a night for a ${nights} stay, ${who}`;

  const steps = collabBookingSteps({
    channel: input.channel,
    code: input.couponCode,
    free: input.proposedKind === "free",
    minNights: input.minNights,
    maxNights: input.maxNights,
    orMore: input.maxNights === null,
    maxGuests: input.maxGuests,
    weekdaysOnly: input.weekdaysOnly,
    stayFrom: input.stayFrom,
    stayTo: input.stayTo,
    bookBy: input.expiresOn,
  });
  const help = input.channel === "whatsapp" ? "just message us here" : "message us here or on WhatsApp +91 84201 13934";

  return [
    `Hi ${input.handle}, Sourja has approved your creator stay at Raj Kuthir Homestays – Sobuj Potro! We'd love to host you for ${headline}.`,
    "",
    `Your booking code: ${input.couponCode}`,
    "",
    steps,
    "",
    "What we agreed in return:",
    ...agreedDeliverables(input.deliverablesNote).map((d) => `• ${d}`),
    "",
    `The deposit is refunded after the check-out inspection. If you get stuck while booking, ${help}.`,
    "Team Raj Kuthir Homestays – Sobuj Potro",
  ].join("\n");
}
