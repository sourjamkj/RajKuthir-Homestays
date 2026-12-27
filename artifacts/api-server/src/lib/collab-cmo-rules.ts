/**
 * The "CMO" inside the creator collab negotiation (owner's design, 13 Dec 2026).
 * Pure: no database, network or logger.
 *
 *   1. Assess the creator from their Insights (and the public profile when we could read it).
 *   2. Offer our hosting collaboration: a complimentary weeknight stay in exchange for content.
 *   3. Read their answer: acceptance, a counter-offer, a cash ask, a peak-date ask or a no.
 *   4. Decide: accept and send to the owner's Approve card, concede one step within the
 *      owner's ceilings when their numbers earn it, hold the offer warmly, or hand to the host.
 *
 * Wording rules: professional and warm; honest that this phase has no paid-creator budget and
 * that paid collaborations are planned for a later phase (never promise one, a date or a fee);
 * steer to weeknights and away from peak dates without quoting a policy; meals at Cafe Soi are
 * mentioned rather than included; the refundable security deposit is always stated; no links.
 * Nothing here creates a booking code: that still happens only after the owner's Approve tap.
 */

import type { CollabCeilings } from "./owner-settings-rules.ts";
import type { PeakRange } from "./collab-rules.ts";
import type { CreatorInsights } from "./ig-multimodal-rules.ts";
import { BOOKING_REEL_DELIVERABLE, collabBookingSteps } from "./collab-booking-rules.ts";

export type CreatorTier = "strong" | "standard" | "small" | "too_small";

export type CreatorAssessment = {
  tier: CreatorTier;
  /** 0–100, for the owner's card. */
  score: number;
  /** Views per follower, when both are known. */
  viewRate: number | null;
  reasons: string[];
  /** True when the public profile and the Insights screenshot disagree a lot. */
  statsMismatch: boolean;
};

export type CreatorStats = {
  followers: number | null;
  avgViews: number | null;
  contentTheme: string | null;
  mentionsStay: boolean;
  /** From the public profile lookup, when it worked. */
  publicFollowers?: number | null;
  publicAvgEngagement?: number | null;
};

const TRAVEL_THEME = /travel|stay|homestay|villa|hotel|food|lifestyle|vlog|explore|wander|tourism|pet|dog/i;

/** Scores reach and engagement. Thresholds are the code's starting point for the owner to tune. */
export function assessCreator(stats: CreatorStats): CreatorAssessment {
  const followers = stats.publicFollowers ?? stats.followers;
  const views = stats.avgViews;
  const reasons: string[] = [];
  let score = 0;

  if (followers !== null && followers !== undefined) {
    score += followers >= 100_000 ? 40 : followers >= 50_000 ? 32 : followers >= 20_000 ? 24 : followers >= 10_000 ? 16 : followers >= 3_000 ? 8 : 2;
    reasons.push(`${followers.toLocaleString("en-IN")} followers`);
  }
  if (views !== null && views !== undefined) {
    score += views >= 50_000 ? 35 : views >= 20_000 ? 28 : views >= 8_000 ? 20 : views >= 3_000 ? 12 : views >= 1_000 ? 6 : 1;
    reasons.push(`${views.toLocaleString("en-IN")} average views`);
  }
  const viewRate = followers && views !== null && views !== undefined ? views / followers : null;
  if (viewRate !== null) {
    if (viewRate >= 0.3) {
      score += 10;
      reasons.push("strong views for their size");
    } else if (viewRate < 0.05) {
      score -= 8;
      reasons.push("low views for their size");
    }
  }
  if (stats.contentTheme && TRAVEL_THEME.test(stats.contentTheme)) {
    score += 10;
    reasons.push(`${stats.contentTheme} content`);
  }
  if (stats.mentionsStay) {
    score += 5;
    reasons.push("already features stays");
  }

  const statsMismatch =
    stats.publicFollowers != null && stats.followers != null && stats.publicFollowers > 0
      ? stats.followers / stats.publicFollowers > 1.5 || stats.followers / stats.publicFollowers < 0.5
      : false;
  if (statsMismatch) {
    score -= 15;
    reasons.push("Insights and public profile disagree");
  }

  score = Math.max(0, Math.min(100, score));
  const known = followers != null || views != null;
  const tier: CreatorTier = !known || score < 12 ? "too_small" : score >= 60 ? "strong" : score >= 30 ? "standard" : "small";
  return { tier, score, viewRate, reasons, statsMismatch };
}

export type HostingOffer = { nights: number; guests: number };

/**
 * The opening offer: the strongest creators get the owner's full complimentary-night ceiling,
 * everyone else one night less, leaving one step to concede on a counter. Never below the
 * owner's minimum stay, so with a ceiling equal to the minimum everyone gets the same offer.
 */
export function openingOffer(tier: CreatorTier, ceilings: CollabCeilings): HostingOffer | null {
  if (tier === "too_small" || ceilings.maxFreeNights <= 0 || ceilings.maxFreeNights < ceilings.minNights) return null;
  const nights = tier === "strong" ? ceilings.maxFreeNights : Math.max(ceilings.minNights, ceilings.maxFreeNights - 1);
  return { nights, guests: ceilings.maxGuests };
}

/** What we ask for in return (owner's needs). Shown to the creator as • bullets. */
export const DEFAULT_DELIVERABLES = [
  "1 Reel of your stay as a collab post with @rajkuthirhomestays",
  "1 carousel post of the villa and garden",
  "5 or more Stories across the stay, tagging @rajkuthirhomestays and our location",
  "A Story highlight of the stay kept up for at least 30 days",
  "Everything posted within 7 days of check-out, with the Paid Partnership label",
  "Raw photos and clips we can use on our page and ads, with credit to you",
  BOOKING_REEL_DELIVERABLE,
] as const;

/** What an extra night costs the creator when we stretch the offer. */
export const EXTRA_NIGHT_DELIVERABLE = "one more Reel";

/**
 * The deliverables as lines for the code message, matching the offer the creator accepted. The stored note is
 * deliverablesNote()'s short form (or the owner's own words); the standard notes map back to the full list.
 */
export function agreedDeliverables(note: string | null): string[] {
  if (!note || note === deliverablesNote(false)) return [...DEFAULT_DELIVERABLES];
  if (note === deliverablesNote(true)) return ["2 Reels of your stay as collab posts with @rajkuthirhomestays", ...DEFAULT_DELIVERABLES.slice(1)];
  const own = note.split(";").map((s) => s.trim()).filter(Boolean);
  if (!own.some((s) => /paid partnership/i.test(s))) own.push("Posted with the Paid Partnership label, tagging @rajkuthirhomestays");
  if (!own.some((s) => /book/i.test(s))) own.push(BOOKING_REEL_DELIVERABLE);
  return own;
}

/** Short form for the owner's card and the approved offer (stored up to 300 characters). */
export function deliverablesNote(extraNight = false): string {
  return [
    extraNight ? "2 collab Reels" : "1 collab Reel",
    "1 carousel",
    "5+ Stories tagging us and our location",
    "30-day Story highlight",
    "posted within 7 days of check-out with the Paid Partnership label",
    "raw photos/clips for our page and ads, credited",
    "Reel shows the website booking with the code",
  ].join("; ");
}

const DEPOSIT_LINE = "A refundable ₹2,500 security deposit applies at check-in, as for every guest, and is returned after check-out.";
const CAFE_LINE = "Meals are available at Cafe Soi on our campus, open 10 am to 9 pm.";
const BUDGET_LINE =
  "We're a small, family-run homestay, and this season our creator budget covers hosting only, not paid fees.";
const NEXT_PHASE_LINE =
  "We're planning to work with paid creators in a later phase, and we'd be glad to keep you in mind when that starts.";

const nightsText = (n: number) => `${n} night${n === 1 ? "" : "s"}`;
/** "2-night" as in "a 2-night stay". */
const nightAdj = (n: number) => `${n}-night`;

/** The offer message: our needs, the stay, and the soft weeknight / off-peak steer. */
/** The booking steps for an offer, before the code is issued. */
function offerBookingSteps(offer: HostingOffer): string {
  return collabBookingSteps({ channel: "instagram", code: null, free: true, minNights: offer.nights, maxNights: null, maxGuests: offer.guests, weekdaysOnly: true });
}

export function formatHostingOffer(handle: string, offer: HostingOffer): string {
  return [
    `Thanks${handle ? `, ${handle}` : ""}! We've gone through your Insights and we'd love to host you.`,
    "",
    `Our offer: a complimentary ${nightAdj(offer.nights)} weeknight stay (Sunday to Thursday, when the villa and garden are calmest for shooting) at our private 2-bedroom villa, up to ${offer.guests} guests, pets welcome. This season our creator budget covers hosting, not paid fees.`,
    "",
    "In return:",
    ...DEFAULT_DELIVERABLES.map((d) => `• ${d}`),
    "",
    `Meals are at Cafe Soi on campus (10 am to 9 pm).`,
    "",
    offerBookingSteps(offer),
    "",
    "Reply yes and our host will send your code, or tell us what you'd change.",
  ].join("\n");
}

export type CreatorReply =
  | { kind: "accept" }
  | { kind: "decline" }
  | { kind: "cash" }
  | { kind: "more_nights"; nights: number | null }
  | { kind: "food" }
  | { kind: "peak_dates" }
  | { kind: "dates"; from: string; to: string | null }
  | { kind: "other" };

const ACCEPT = /\b(yes|yeah|yep|sure|ok(ay)?|deal|done|sounds (good|great|perfect)|works for me|happy to|i'?m in|accept(ed)?|agreed?|confirm(ed)?|let'?s do it|perfect|great)\b/i;
const DECLINE = /\b(not interested|no thanks|pass on this|can'?t do|won'?t be able|decline|not for me|not possible)\b/i;
const CASH = /\b(paid|payment|pay me|fee|fees|charges?|cash|budget|commercials?|rate ?card|barter only not|₹|rs\.?|inr|rupees|\d+\s*k\b)/i;
const NIGHTS = /(\d+)\s*(?:nights?|days?)/i;
const MORE_NIGHTS = /\b(more nights?|longer stay|extra nights?|extend|\d+\s*(nights?|days?))\b/i;
const COUNTER = /\b(but|instead|could we|can we|how about|what about|more|extra|longer|rather)\b/i;
const FOOD = /\b(food|meals?|breakfast|lunch|dinner|f&b|complimentary meal)\b/i;
const PEAK_WORDS = /\b(poush ?mela|christmas|xmas|new year|nye|31st|basanta|basant|holi|dol ?jatra|puja|durga|diwali|long weekend|festival)\b/i;

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const DATE_RANGE = /(\d{1,2})(?:st|nd|rd|th)?\s*(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*)?\s*(?:to|till|until|-|–)\s*(\d{1,2})(?:st|nd|rd|th)?\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/i;
const ONE_DATE = /(\d{1,2})(?:st|nd|rd|th)?\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/i;

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** Dates like "12 to 14 Jan" or "24th Dec", rolled into the next year when already past. */
export function extractStayDates(text: string, todayIso: string): { from: string; to: string | null } | null {
  const [ty, tm, td] = todayIso.split("-").map(Number) as [number, number, number];
  const yearFor = (m: number, d: number) => (m < tm || (m === tm && d < td) ? ty + 1 : ty);
  const range = DATE_RANGE.exec(text);
  if (range) {
    const toM = MONTHS[range[4]!.slice(0, 3).toLowerCase()]!;
    const fromM = range[2] ? MONTHS[range[2].slice(0, 3).toLowerCase()]! : toM;
    const fromD = Number(range[1]);
    const toD = Number(range[3]);
    if (fromD < 1 || fromD > 31 || toD < 1 || toD > 31) return null;
    const fy = yearFor(fromM, fromD);
    const toY = toM < fromM ? fy + 1 : fy;
    return { from: iso(fy, fromM, fromD), to: iso(toY, toM, toD) };
  }
  const one = ONE_DATE.exec(text);
  if (one) {
    const m = MONTHS[one[2]!.slice(0, 3).toLowerCase()]!;
    const d = Number(one[1]);
    if (d < 1 || d > 31) return null;
    return { from: iso(yearFor(m, d), m, d), to: null };
  }
  return null;
}

/** True when a stay touching [from, to] overlaps any peak (to defaults to the next day). */
export function touchesPeak(from: string, to: string | null, peaks: readonly PeakRange[]): boolean {
  const end = to ?? from;
  return peaks.some((p) => from <= p.endDate && end >= p.startDate);
}

export function classifyCreatorReply(text: string, peaks: readonly PeakRange[], todayIso: string): CreatorReply {
  const t = text.trim();
  if (!t) return { kind: "other" };
  if (DECLINE.test(t)) return { kind: "decline" };
  if (CASH.test(t) && !/\bno (fee|payment|charges?)\b/i.test(t)) return { kind: "cash" };
  const dates = extractStayDates(t, todayIso);
  if (PEAK_WORDS.test(t) || (dates && touchesPeak(dates.from, dates.to, peaks))) return { kind: "peak_dates" };
  const countering = COUNTER.test(t);
  if (MORE_NIGHTS.test(t) && (countering || !ACCEPT.test(t))) {
    const n = NIGHTS.exec(t);
    return { kind: "more_nights", nights: n ? Number(n[1]) : null };
  }
  if (FOOD.test(t)) return { kind: "food" };
  if (ACCEPT.test(t) && !countering) return { kind: "accept" };
  if (dates) return { kind: "dates", from: dates.from, to: dates.to };
  return { kind: "other" };
}

export type CmoState = {
  handle: string;
  tier: CreatorTier;
  offer: HostingOffer;
  /** Concessions or holds already spent on counters. */
  rounds: number;
  cashAsks: number;
};

export type CmoDecision = {
  /** Message to the creator, or null when the host takes over without a further line. */
  reply: string | null;
  /** The (possibly improved) offer now standing. */
  offer: HostingOffer;
  rounds: number;
  cashAsks: number;
  outcome: "accepted" | "countered" | "held" | "declined" | "to_host";
  /** Why, for the owner's card. */
  note: string;
};

/** Counters we answer before the host takes over. */
export const MAX_ROUNDS = 2;

/** The CMO decision on the creator's answer to the standing offer. */
export function cmoDecide(state: CmoState, reply: CreatorReply, ceilings: CollabCeilings): CmoDecision {
  const base = { offer: state.offer, rounds: state.rounds, cashAsks: state.cashAsks };
  const hi = `Thanks${state.handle ? `, ${state.handle}` : ""}`;
  const toHost = (note: string, line: string | null = `${hi}. Our host Sourja will look at this personally and get back to you soon.`): CmoDecision => ({
    ...base,
    reply: line,
    outcome: "to_host",
    note,
  });

  if (reply.kind === "accept" || reply.kind === "dates") {
    return {
      ...base,
      reply:
        `Wonderful, ${state.handle || "thank you"}! We're so glad to have you. ` +
        `Our host Sourja will confirm your ${nightAdj(state.offer.nights)} weeknight stay and send your booking code shortly. ` +
        `If you have weeknight dates in mind, share them here and we'll check them.\n\n` +
        offerBookingSteps(state.offer),
      outcome: "accepted",
      note: `Creator accepted ${nightsText(state.offer.nights)} for the listed deliverables.`,
    };
  }

  if (reply.kind === "decline") {
    return {
      ...base,
      reply: `Thanks for considering us${state.handle ? `, ${state.handle}` : ""}, it was lovely to connect. If you're ever planning a trip to Santiniketan, our doors are open.`,
      outcome: "declined",
      note: "Creator declined.",
    };
  }

  if (state.rounds >= MAX_ROUNDS) return toHost("Counter after the limit of rounds; needs the host.");

  if (reply.kind === "cash") {
    if (state.cashAsks >= 1) return toHost("Creator asked for a paid fee twice; needs the host's call.");
    return {
      ...base,
      cashAsks: state.cashAsks + 1,
      rounds: state.rounds + 1,
      reply: [
        `Thanks for being upfront${state.handle ? `, ${state.handle}` : ""}, we really appreciate it.`,
        `${BUDGET_LINE} ${NEXT_PHASE_LINE}`,
        `For now, we'd genuinely love to host you for the complimentary ${nightAdj(state.offer.nights)} stay. Would you be open to that?`,
      ].join("\n\n"),
      outcome: "held",
      note: "Creator asked for a fee; explained hosting-only budget and held the offer.",
    };
  }

  if (reply.kind === "peak_dates") {
    return {
      ...base,
      rounds: state.rounds + 1,
      reply: [
        `${hi}! Those dates fall in our festival peak, when Santiniketan is crowded and we keep the villa for regular bookings.`,
        "A weeknight stay just before or after would give you the garden and the villa at their calmest, which makes for much better content. Would that work for you?",
      ].join("\n\n"),
      outcome: "held",
      note: "Creator asked for peak dates; steered to off-peak weeknights.",
    };
  }

  if (reply.kind === "more_nights") {
    const wanted = reply.nights ?? state.offer.nights + 1;
    const ceiling = ceilings.maxFreeNights;
    const earns = state.tier === "strong" || state.tier === "standard";
    if (wanted <= state.offer.nights) {
      return { ...base, reply: null, outcome: "to_host", note: "Counter asked for no more than the offer; host to read it." };
    }
    if (earns && state.offer.nights < ceiling) {
      const nights = Math.min(ceiling, wanted);
      return {
        ...base,
        offer: { ...state.offer, nights },
        rounds: state.rounds + 1,
        reply:
          `${hi}! Your audience is a great fit for us, so we can stretch to a complimentary ${nightAdj(nights)} weeknight stay if you add ${EXTRA_NIGHT_DELIVERABLE} to the list. ` +
          "Shall we go ahead?",
        outcome: "countered",
        note: `Conceded to ${nightsText(nights)} (ceiling ${ceiling}) for a ${state.tier} creator, for ${EXTRA_NIGHT_DELIVERABLE}.`,
      };
    }
    if (wanted > ceiling && earns && state.offer.nights >= ceiling) {
      return toHost(`Creator wants ${nightsText(wanted)}, above the ceiling of ${ceiling}.`);
    }
    return {
      ...base,
      rounds: state.rounds + 1,
      reply:
        `Thanks for coming back to us${state.handle ? `, ${state.handle}` : ""}. As a small, family-run homestay, ` +
        `the ${nightAdj(state.offer.nights)} stay is the most we can host this season, but we'd make it a really good one. Would that work for you?`,
      outcome: "held",
      note: `Held at ${nightsText(state.offer.nights)} (${state.tier} creator).`,
    };
  }

  if (reply.kind === "food") {
    return {
      ...base,
      rounds: state.rounds + 1,
      reply: `${hi}! The hosting covers the villa itself. ${CAFE_LINE} Would the stay work for you on that basis?`,
      outcome: "held",
      note: "Creator asked about meals; pointed to Cafe Soi.",
    };
  }

  return toHost("Reply needs a person to read it.");
}

/** Followers and average likes+comments of the last posts, from a Graph `business_discovery` reply. */
export function parsePublicStats(payload: unknown): { followers: number | null; avgEngagement: number | null } | null {
  const bd = (payload as { business_discovery?: unknown } | null)?.business_discovery as
    | { followers_count?: unknown; media?: { data?: Array<{ like_count?: unknown; comments_count?: unknown }> } }
    | undefined;
  if (!bd || typeof bd !== "object") return null;
  const followers = typeof bd.followers_count === "number" && bd.followers_count >= 0 ? Math.round(bd.followers_count) : null;
  const posts = Array.isArray(bd.media?.data) ? bd.media!.data! : [];
  const totals = posts
    .map((p) => (typeof p.like_count === "number" ? p.like_count : 0) + (typeof p.comments_count === "number" ? p.comments_count : 0))
    .filter((n) => Number.isFinite(n));
  const avgEngagement = totals.length ? Math.round(totals.reduce((a, b) => a + b, 0) / totals.length) : null;
  if (followers === null && avgEngagement === null) return null;
  return { followers, avgEngagement };
}

/** `@handle` to the bare username Graph expects, or null. */
export function graphUsername(handle: string): string | null {
  const u = handle.trim().replace(/^@/, "");
  return /^[A-Za-z0-9._]{1,30}$/.test(u) ? u : null;
}

/* ------------------------------------------------------------------ */
/* Learning from negotiations (owner, 13 Dec: "keep learning from the  */
/* negotiations and update our negotiation styles"). Outcomes are      */
/* logged without message text; the summary proposes style changes for */
/* the owner to approve. Nothing here changes the style by itself.     */
/* ------------------------------------------------------------------ */

export type NegotiationLogRow = {
  tier: CreatorTier | null;
  /** "opening" for the first offer, else the creator's reply kind. */
  event: CreatorReply["kind"] | "opening";
  outcome: CmoDecision["outcome"] | "offered";
  offeredNights: number | null;
  rounds: number;
};

export type NegotiationSummary = {
  offers: number;
  accepted: number;
  declined: number;
  toHost: number;
  acceptRate: number | null;
  avgRoundsToAccept: number | null;
  byTier: Record<string, { offers: number; accepted: number }>;
  counters: Record<string, number>;
  /** Plain-language proposals for the owner; empty when there is too little data. */
  suggestions: string[];
};

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);

export function summarizeNegotiations(rows: readonly NegotiationLogRow[]): NegotiationSummary {
  const offers = rows.filter((r) => r.event === "opening").length;
  const accepted = rows.filter((r) => r.outcome === "accepted");
  const declined = rows.filter((r) => r.outcome === "declined").length;
  const toHost = rows.filter((r) => r.outcome === "to_host").length;
  const byTier: Record<string, { offers: number; accepted: number }> = {};
  for (const r of rows) {
    const t = r.tier ?? "unknown";
    byTier[t] ??= { offers: 0, accepted: 0 };
    if (r.event === "opening") byTier[t].offers += 1;
    if (r.outcome === "accepted") byTier[t].accepted += 1;
  }
  const counters: Record<string, number> = {};
  for (const r of rows) {
    if (r.event === "opening" || r.event === "accept" || r.event === "dates") continue;
    counters[r.event] = (counters[r.event] ?? 0) + 1;
  }
  const counterTotal = Object.values(counters).reduce((a, b) => a + b, 0);
  const concededThenAccepted = accepted.filter((r) => r.rounds > 0).length;

  const suggestions: string[] = [];
  if (offers >= 5) {
    if (pct(counters["cash"] ?? 0, counterTotal) >= 40 && counterTotal >= 5) {
      suggestions.push(
        `${pct(counters["cash"] ?? 0, counterTotal)}% of counters ask for a fee. Say the hosting-only budget in the opening offer, so fewer chats need a second round.`,
      );
    }
    if (accepted.length >= 3 && pct(concededThenAccepted, accepted.length) >= 60) {
      suggestions.push(
        `${pct(concededThenAccepted, accepted.length)}% of accepted deals came after a counter. Opening standard creators at the full free-night limit could close deals in one message.`,
      );
    }
    if (pct(toHost, offers) >= 30) {
      suggestions.push(`${pct(toHost, offers)}% of offers end up with you. Allowing one more round, or clearer replies, would save your time.`);
    }
    if (pct(counters["peak_dates"] ?? 0, counterTotal) >= 25 && counterTotal >= 4) {
      suggestions.push("Many creators ask for peak dates. Naming two or three open weeknight windows in the offer would avoid that round.");
    }
    const small = byTier["small"];
    if (small && small.offers >= 4 && pct(small.accepted, small.offers) < 20) {
      suggestions.push("Small creators rarely accept. Raising the bar for an automatic offer would cut wasted chats.");
    }
    for (const [tier, t] of Object.entries(byTier)) {
      if (tier !== "small" && t.offers >= 4 && pct(t.accepted, t.offers) >= 80) {
        suggestions.push(`${tier} creators accept ${pct(t.accepted, t.offers)}% of offers. We could ask them for a little more.`);
      }
    }
  }
  return {
    offers,
    accepted: accepted.length,
    declined,
    toHost,
    acceptRate: offers ? pct(accepted.length, offers) : null,
    avgRoundsToAccept: accepted.length ? Math.round((accepted.reduce((a, r) => a + r.rounds, 0) / accepted.length) * 10) / 10 : null,
    byTier,
    counters,
    suggestions,
  };
}

const HOME_MARKET = /kolkata|calcutta|howrah|bengal|santiniketan|bolpur|durgapur|asansol|siliguri/i;
const STAY_NICHE = /travel|stay|homestay|villa|hotel|trip|getaway|wander|explore|tourism|vlog/i;
const FOOD_NICHE = /food|cafe|café|restaurant|\beat|cook|recipe/i;

export type CreatorAnalysisInput = CreatorStats & {
  handle: string;
  /** 30-day views from Insights (stored as avgViews elsewhere). */
  creator?: CreatorInsights | null;
};

/**
 * The owner's read of a creator, sent with every offer and proposal (owner's ask, 22 Dec 2026): audience fit,
 * reach, engagement, content, following, a verdict and what to ask for. Only what the screenshots and the
 * public profile showed; a missing number says so instead of guessing.
 */
export function creatorAnalysis(input: CreatorAnalysisInput): string {
  const n = (v: number) => Math.round(v).toLocaleString("en-IN");
  const c = input.creator ?? null;
  const a = assessCreator(input);
  const followers = input.publicFollowers ?? input.followers;
  const views = input.avgViews;
  const niche = c?.niche ?? null;
  const stayNiche = Boolean(niche && STAY_NICHE.test(niche)) || input.mentionsStay;
  const foodNiche = Boolean(niche && FOOD_NICHE.test(niche));
  const home = c?.topCity ? HOME_MARKET.test(c.topCity) : null;

  const audience = c?.topCity
    ? `top city ${c.topCity}, ${home ? "our main weekend market" : "outside our main Kolkata market"}.`
    : "top city not shown in what they sent.";
  const reach = [
    followers !== null && followers !== undefined ? `${n(followers)} followers` : "followers not shown",
    views !== null && views !== undefined ? `${n(views)} views${c?.viewers30d ? ` and ${n(c.viewers30d)} viewers` : ""} in 30 days` : null,
    c?.nonFollowerPct !== null && c?.nonFollowerPct !== undefined ? `${Math.round(c.nonFollowerPct)}% of views from non-followers` : null,
  ].filter(Boolean).join("; ");
  const rate = c?.interactions30d && views ? (c.interactions30d / views) * 100 : null;
  const engagement =
    rate !== null
      ? `${n(c!.interactions30d!)} interactions on ${n(views!)} views (${rate.toFixed(1)}%), ${rate < 1 ? "weak" : rate < 3 ? "fair" : "good"}.`
      : input.publicAvgEngagement !== null && input.publicAvgEngagement !== undefined
        ? `about ${n(input.publicAvgEngagement)} likes and comments per recent post.`
        : "not shown, so check a few of their recent Reels' likes before approving.";
  const content = niche
    ? `${niche}; ${stayNiche ? "already features stays or trips." : "no stays or trips seen."}`
    : stayNiche ? "already features stays." : "not clear from what they sent.";
  const ratio = c?.following && followers ? c.following / followers : null;
  const following =
    ratio !== null
      ? `follows ${n(c!.following!)} against ${n(followers!)} followers${ratio >= 0.6 ? ", which can mean follow-for-follow growth." : "."}`
      : null;
  const benefit = stayNiche
    ? "a good fit for bookings as well as reach"
    : foodNiche || niche
      ? "expect views more than bookings, since their audience comes for other content"
      : "benefit unclear until you see their content";
  const verdict = `${a.tier.replace("_", " ")} creator (score ${a.score}${a.statsMismatch ? "; Insights and public profile disagree" : ""}); ${benefit}${home ? ", mainly reach in our Kolkata market" : ""}.`;
  const ask = foodNiche
    ? "a Reel that pairs Cafe Soi meals with the villa as a weekend getaway, with our location tagged."
    : stayNiche
      ? "a stay Reel that shows the drive from Kolkata, the villa and the garden, with our location tagged."
      : "a Reel that shows the villa as a weekend getaway from Kolkata, with our location tagged.";

  return [
    `Profile analysis: ${input.handle || "creator"}`,
    `• Audience: ${audience}`,
    `• Reach: ${reach}.`,
    `• Engagement: ${engagement}`,
    `• Content: ${content}`,
    following ? `• Following: ${following}` : null,
    `• Verdict: ${verdict}`,
    `• Ask for: ${ask}`,
  ].filter(Boolean).join("\n");
}
