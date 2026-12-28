/**
 * Pure rules for autonomous Instagram collab negotiation.
 *
 * The creator side only ever collects two things, then hands over to the host:
 *   asking_handle   → ask for Instagram handle
 *   asking_insights → ask for Insights screenshot
 *   (handle + Insights known) → proposal goes to the owner's Approve card; the creator hears
 *                     only that our host will review and get back to them
 *   awaiting_owner_approval / proposed / approved / handed_off → nothing more from the state machine
 *
 * The creator is never asked for dates, budgets or discounts and never shown a price: terms are
 * the host's to offer, and only after the owner's Approve tap. `negotiating_dates` / `negotiating_rate` are
 * legacy states kept for old rows; a chat found in one goes straight to the owner.
 * No DB, network, or logger — fully testable.
 */
import type { IgEvent } from "./ig-rules";
import type { CollabCeilings } from "./owner-settings-rules.ts";
import type { PeakRange } from "./collab-rules.ts";
import {
  assessCreator,
  classifyCreatorReply,
  cmoDecide,
  deliverablesNote,
  EXTRA_NIGHT_DELIVERABLE,
  formatHostingOffer,
  openingOffer,
  type CreatorTier,
  type NegotiationLogRow,
} from "./collab-cmo-rules.ts";
import {
  extractCreatorHandle,
  looksLikeInsights,
  type IgMediaAnalysis as IgMediaAnalysisType,
} from "./ig-multimodal-rules.ts";

export type CollabState =
  | "asking_handle"
  | "asking_insights"
  | "negotiating_dates"
  | "negotiating_rate"
  | "offered"
  | "awaiting_owner_approval"
  | "proposed"
  | "approved"
  | "handed_off";

export type CollabEntry = {
  igsid: string;
  channel: "instagram" | "whatsapp";
  state: CollabState;
  creatorHandle: string | null;
  followers: number | null;
  avgViews: number | null;
  insightsSummary: string | null;
  contentTheme: string | null;
  mentionsStay: boolean;
  // Negotiation state
  proposedCheckIn: string | null;
  proposedCheckOut: string | null;
  proposedNights: number | null;
  proposedParty: number | null;
  proposedKind: "percent" | "nightly" | "free" | null;
  proposedValue: number | null;
  offerId: string | null;
  rationale: string | null;
  /** CMO assessment and counter bookkeeping (offer mode). */
  creatorTier?: CreatorTier | null;
  negotiationRounds?: number;
  cashAsks?: number;
  updatedAt: string;
};

/** Offer mode: Hermes makes the hosting offer itself and handles counters (owner's design, 13 Dec). */
export type CollabStepOptions = {
  offerMode: boolean;
  ceilings: CollabCeilings;
  peaks: readonly PeakRange[];
  todayIso: string;
  /** Public profile numbers, when the lookup worked. */
  publicStats?: { followers: number | null; avgEngagement: number | null } | null;
};

export type CollabStepResult = {
  next: CollabEntry;
  reply: string | null;
  /** Send the (agreed) proposal to the owner's Approve card. */
  submitProposal: boolean;
  /** Tell the owner the chat needs them. */
  handToHost?: boolean;
  /** One line for the owner's card. */
  cmoNote?: string;
  /** What to log for learning (no message text). */
  learning?: NegotiationLogRow;
};

/** Initial state for a new collab conversation. */
export function initialCollabEntry(igsid: string, channel: "instagram" | "whatsapp"): CollabEntry {
  return {
    igsid,
    channel,
    state: "asking_handle",
    creatorHandle: null,
    followers: null,
    avgViews: null,
    insightsSummary: null,
    contentTheme: null,
    mentionsStay: false,
    proposedCheckIn: null,
    proposedCheckOut: null,
    proposedNights: null,
    proposedParty: null,
    proposedKind: null,
    proposedValue: null,
    offerId: null,
    rationale: null,
    creatorTier: null,
    negotiationRounds: 0,
    cashAsks: 0,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * First reply to a collab outreach: thanks + ask for what we still need. NEVER reveals terms.
 * On Instagram the account they write from is their handle, so with `handle` known only Insights are asked for.
 */
export function collabAskHandle(channel: "instagram" | "whatsapp", handle?: string | null): string {
  // Instagram gets its greeting from COLLAB_INTRO in the same message; WhatsApp has none, so it is added here.
  const hi = channel === "whatsapp" ? "Hi, this is the Raj Kuthir Marketing Team 🙂 " : "";
  const ask = handle
    ? "Could you share a screenshot of your Instagram Insights for the last 30 days?"
    : "Could you share your Instagram handle and a screenshot of your Instagram Insights for the last 30 days?";
  return `${hi}Thanks so much for reaching out! We're a private villa with an attached café on campus in Santiniketan. ${ask} Our host will review it and get back to you. Looking forward to hearing from you!`;
}

/** The handle of an Instagram account, as the rest of the collab code writes it ("@name"). */
export function instagramHandle(username: string | null | undefined): string | null {
  const name = username?.trim().replace(/^@/, "").toLowerCase();
  return name ? `@${name}` : null;
}

const CALL_ASK_RE =
  /\b((share|send|give)( me)? (your|ur|the) (number|phone|contact|whats ?app)|(your|ur|contact|phone|mobile|whats ?app) (number|no)|phone call|(call|talk to|speak (to|with)) (you|the host|sourja)|(talk|speak) (over|on) (a )?(phone|call)|on (a )?call)\b/i;

/** True when the creator asks for a phone number or a call. */
export function asksForCall(text: string | null | undefined): boolean {
  return Boolean(text && CALL_ASK_RE.test(text));
}

/**
 * The negotiation is settled only on a recorded acceptance: the creator said yes to Hermes's offer or to
 * the host's own offer in the chat. A chat that reached the host's card with just a handle and Insights
 * (offer switch off, or an older row) is not settled, whatever its state.
 */
export function acceptanceRecorded(outcomes: readonly string[]): boolean {
  return outcomes.includes("accepted");
}

/** Said before the terms are agreed when a creator asks for a call: no number yet, the negotiation carries on in the same message. */
export const COLLAB_CALL_LATER = "We'd love to talk on a call, and we'll set one up as soon as the details are settled.";

/** When the engine has nothing else to say (the host already has the chat). */
export const COLLAB_CALL_LATER_HOST = "Our host, Sourja, has your details and will get back to you to settle them.";

/** Before the terms are agreed: the call answer, followed by whatever the negotiation needs next. */
export function collabCallLater(nextStep: string | null): string {
  return `${COLLAB_CALL_LATER} ${nextStep ?? COLLAB_CALL_LATER_HOST}`;
}

/** What a creator who asked for a call gets: the negotiation's next step before the deal is settled, the handover after. */
export function collabCallAnswer(reply: string | null, settled: boolean, handover: string, bookingSteps: string | null = null): string {
  if (!settled) return collabCallLater(reply);
  // The handover keeps the booking steps when the reply it follows doesn't already carry them.
  const steps = reply?.includes("How to book:") ? null : bookingSteps;
  return [reply, steps, handover].filter(Boolean).join("\n\n");
}

/** The deal, as the host's alert shows it at handover. */
export function collabDealSummary(entry: CollabEntry, deliverables: string | null): string {
  const n = (v: number | null) => (v === null ? null : v.toLocaleString("en-IN"));
  return [
    `Handle: ${entry.creatorHandle ?? "not known"}`,
    entry.followers !== null ? `Followers: ${n(entry.followers)}` : null,
    entry.avgViews !== null ? `Views: ${n(entry.avgViews)}` : null,
    entry.insightsSummary ? `Insights: ${entry.insightsSummary.slice(0, 200)}` : null,
    `Stay: ${entry.proposedNights ?? "?"} nights, ${entry.proposedParty ?? "?"} guests${entry.proposedCheckIn ? `, ${entry.proposedCheckIn} to ${entry.proposedCheckOut ?? "?"}` : ", dates not fixed"}`,
    deliverables ? `Deliverables: ${deliverables}` : null,
  ].filter(Boolean).join("\n");
}

/** True when this exact reply already went out in the chat, so it is never sent twice. */
export function alreadySent(events: readonly IgEvent[], reply: string): boolean {
  const line = reply.trim();
  return events.some((e) => e.direction === "echo" && typeof e.text === "string" && e.text.includes(line));
}

/** Reply when we have the handle but still need Insights. */
export function collabAskInsights(handle: string): string {
  const handlePart = handle ? `, ${handle}` : "";
  return `Thanks${handlePart}. Could you also share a screenshot of your Instagram Insights for the last 30 days? Our host will review and get back to you.`;
}

/** Reply when proposal is with the owner awaiting Approve tap. */
export function collabAwaitingOwner(handle: string): string {
  return `Thanks${handle ? `, ${handle}` : ""}. I've shared your collaboration details with our host, Sourja, who will review and get back to you shortly.`;
}

/** Reply when we need to hand off to the owner (complex request). */
export function collabHandOff(handle: string): string {
  return `Thanks${handle ? `, ${handle}` : ""}. Our host Sourja will review your request personally and get back to you.`;
}

/**
 * Determine the next state and reply. Once the handle and Insights are known the step asks for the
 * proposal to go to the owner (`submitProposal`); the caller sends the creator the host-will-review
 * line. With `options.offerMode` on, Hermes instead makes the hosting offer itself (collab-cmo-rules)
 * and reads the creator's answer; only an accepted deal goes to the owner's Approve card.
 */
export function collabNegotiateStep(
  entry: CollabEntry,
  events: IgEvent[],
  mediaAnalysis: IgMediaAnalysisType | null,
  options?: CollabStepOptions | null,
): CollabStepResult {
  const { state } = entry;
  if (state === "offered" && options?.offerMode) return answerOfferReply(entry, events, options);
  if (state === "awaiting_owner_approval" || state === "proposed" || state === "approved" || state === "handed_off") {
    return { next: entry, reply: null, submitProposal: false };
  }

  const latestInbound = [...events].filter((e) => e.direction === "in").pop();
  const latestText = latestInbound?.text ?? "";
  const handleFromText = extractCreatorHandle(latestText);

  let followers = entry.followers;
  let avgViews = entry.avgViews;
  let insightsSummary = entry.insightsSummary;
  let contentTheme = entry.contentTheme;
  let mentionsStay = entry.mentionsStay;
  let creatorHandle = entry.creatorHandle;

  if (mediaAnalysis) {
    if (mediaAnalysis.handle) creatorHandle = mediaAnalysis.handle;
    if (mediaAnalysis.followers !== null) followers = mediaAnalysis.followers;
    if (mediaAnalysis.avgViews !== null) avgViews = mediaAnalysis.avgViews;
    if (mediaAnalysis.summary) insightsSummary = mediaAnalysis.summary;
    if (mediaAnalysis.contentTheme) contentTheme = mediaAnalysis.contentTheme;
    mentionsStay = mediaAnalysis.mentionsStay;
  } else if (handleFromText) {
    creatorHandle = handleFromText;
  }
  if (!insightsSummary && latestText && looksLikeInsights(latestText)) {
    insightsSummary = latestText.slice(0, 600);
  }

  const merged: CollabEntry = {
    ...entry,
    creatorHandle,
    followers,
    avgViews,
    insightsSummary,
    contentTheme,
    mentionsStay,
    updatedAt: new Date().toISOString(),
  };
  const hasInsights = Boolean(insightsSummary) || mentionsStay || mediaAnalysis !== null;

  // Legacy rows parked mid-negotiation, and any chat with both pieces, are ready.
  if (state === "negotiating_dates" || state === "negotiating_rate" || state === "offered" || (creatorHandle && hasInsights)) {
    const ready: CollabEntry = { ...merged, insightsSummary: insightsSummary ?? "" };
    if (options?.offerMode && ready.creatorHandle) return makeOpeningOffer(ready, options);
    return { next: ready, reply: null, submitProposal: true };
  }

  if (hasInsights) {
    return {
      next: { ...merged, state: "asking_handle" },
      reply: "Thanks for sharing your Insights! Could you also share your Instagram @handle so our host can review?",
      submitProposal: false,
    };
  }
  if (creatorHandle) {
    // First contact with the handle already known (Instagram): the opening line asks for Insights only.
    const reply = state === "asking_handle" ? collabAskHandle(entry.channel, creatorHandle) : collabAskInsights(creatorHandle);
    return { next: { ...merged, state: "asking_insights" }, reply, submitProposal: false };
  }
  if (state === "asking_insights") {
    return { next: merged, reply: collabAskInsights(""), submitProposal: false };
  }
  return { next: { ...merged, state: "asking_handle" }, reply: collabAskHandle(entry.channel), submitProposal: false };
}

function makeOpeningOffer(entry: CollabEntry, options: CollabStepOptions): CollabStepResult {
  const assessment = assessCreator({
    followers: entry.followers,
    avgViews: entry.avgViews,
    contentTheme: entry.contentTheme,
    mentionsStay: entry.mentionsStay,
    publicFollowers: options.publicStats?.followers ?? null,
    publicAvgEngagement: options.publicStats?.avgEngagement ?? null,
  });
  const offer = openingOffer(assessment.tier, options.ceilings);
  const note = `CMO: ${assessment.tier} creator (score ${assessment.score}; ${assessment.reasons.join(", ") || "no numbers"})`;
  if (!offer || assessment.statsMismatch) {
    return {
      next: { ...entry, state: "handed_off", creatorTier: assessment.tier, rationale: note },
      reply: collabHandOff(entry.creatorHandle ?? ""),
      submitProposal: false,
      handToHost: true,
      cmoNote: assessment.statsMismatch ? `${note}. Insights and public profile disagree: check before offering.` : `${note}. Below the auto-offer bar.`,
    };
  }
  return {
    next: {
      ...entry,
      state: "offered",
      creatorTier: assessment.tier,
      proposedKind: "free",
      proposedValue: 0,
      proposedNights: offer.nights,
      proposedParty: offer.guests,
      negotiationRounds: 0,
      cashAsks: 0,
      rationale: note,
      updatedAt: new Date().toISOString(),
    },
    reply: formatHostingOffer(entry.creatorHandle ?? "", offer),
    submitProposal: false,
    cmoNote: `${note}. Offered ${offer.nights} complimentary nights.`,
    learning: { tier: assessment.tier, event: "opening", outcome: "offered", offeredNights: offer.nights, rounds: 0 },
  };
}

function answerOfferReply(entry: CollabEntry, events: IgEvent[], options: CollabStepOptions): CollabStepResult {
  const latest = [...events].filter((e) => e.direction === "in").pop();
  const reply = classifyCreatorReply(latest?.text ?? "", options.peaks, options.todayIso);
  const decision = cmoDecide(
    {
      handle: entry.creatorHandle ?? "",
      tier: entry.creatorTier ?? "standard",
      offer: { nights: entry.proposedNights ?? options.ceilings.minNights, guests: entry.proposedParty ?? options.ceilings.maxGuests },
      rounds: entry.negotiationRounds ?? 0,
      cashAsks: entry.cashAsks ?? 0,
    },
    reply,
    options.ceilings,
  );
  const next: CollabEntry = {
    ...entry,
    proposedNights: decision.offer.nights,
    proposedParty: decision.offer.guests,
    negotiationRounds: decision.rounds,
    cashAsks: decision.cashAsks,
    proposedCheckIn: reply.kind === "dates" && reply.to ? reply.from : entry.proposedCheckIn,
    proposedCheckOut: reply.kind === "dates" && reply.to ? reply.to : entry.proposedCheckOut,
    rationale: [entry.rationale, decision.note].filter(Boolean).join(". "),
    updatedAt: new Date().toISOString(),
  };
  const learning: NegotiationLogRow = {
    tier: entry.creatorTier ?? null,
    event: reply.kind,
    outcome: decision.outcome,
    offeredNights: decision.offer.nights,
    rounds: decision.rounds,
  };
  switch (decision.outcome) {
    case "accepted":
      return { next, reply: decision.reply, submitProposal: true, cmoNote: decision.note, learning };
    case "declined":
      return { next: { ...next, state: "handed_off" }, reply: decision.reply, submitProposal: false, cmoNote: decision.note, learning };
    case "to_host":
      return { next: { ...next, state: "handed_off" }, reply: decision.reply, submitProposal: false, handToHost: true, cmoNote: decision.note, learning };
    default:
      return { next: { ...next, state: "offered" }, reply: decision.reply, submitProposal: false, cmoNote: decision.note, learning };
  }
}

/** "a complimentary 2-night weeknight stay" (the engine's own wording, used in the host's drafts) or "2 complimentary weeknights". */
const HOST_OFFER_RE = /complimentary\s+(\d)[- ]night|\b(\d)\s+(?:free|complimentary)\s+(?:week)?nights?\b/i;
const HOST_OFFER_GUESTS_RE = /up to (\d{1,2}) guests/i;

export type HostOffer = { nights: number; guests: number | null; atMs: number };

/** The newest hosting offer the host typed himself (Instagram app or console), never one of Hermes's own. */
export function latestHostOffer(events: IgEvent[]): HostOffer | null {
  for (const e of [...events].reverse()) {
    if (e.direction !== "echo" || e.sentBy === "hermes" || !e.text) continue;
    const m = e.text.match(HOST_OFFER_RE);
    const nights = m ? Number(m[1] ?? m[2]) : 0;
    if (nights >= 1) return { nights, guests: Number(e.text.match(HOST_OFFER_GUESTS_RE)?.[1]) || null, atMs: e.timestampMs };
  }
  return null;
}

/**
 * Whether a creator's code still holds them: switched on and not past its use-by date (as at checkout). Only
 * then is a new Approve card held back (owner, 27 Dec 2026: "Only present a new approve or reject code once the
 * previous one is already expired"; a switched-off code frees them too).
 */
export function codeHeld(code: { active: boolean; expiresOn: string | null }, todayIst: string): boolean {
  return code.active && (code.expiresOn === null || todayIst <= code.expiresOn);
}

/**
 * A creator whose deal already has a code is settled: their chat moves to "approved" so a later reply ("Ok",
 * thanks) is never read as accepting a new offer, and no second card, code or "code coming" line follows.
 */
export function settledByCode(entry: CollabEntry, hasCode: boolean): CollabEntry | null {
  if (!hasCode || entry.state === "approved" || entry.state === "handed_off") return null;
  return { ...entry, state: "approved" };
}

/**
 * A settled creator whose code has since expired starts afresh (keeping who they are), so a new offer and a
 * new Approve card can follow. Null while the code is still valid or the chat isn't settled.
 */
export function reopenedAfterExpiry(entry: CollabEntry, hasLiveCode: boolean): CollabEntry | null {
  if (hasLiveCode || entry.state !== "approved") return null;
  return { ...initialCollabEntry(entry.igsid, entry.channel), creatorHandle: entry.creatorHandle };
}

/**
 * The host made the offer himself after the chat left the engine (handed off, stuck on an Approve card, or
 * never reached it), so the creator's next message is read as the answer to that offer: accept goes to the
 * Approve card, a counter to the CMO. Null when the engine already holds a live offer or a deal.
 */
export function adoptHostOffer(entry: CollabEntry, offer: HostOffer, handle: string | null, maxGuests: number): CollabEntry | null {
  if (entry.state === "offered" || entry.state === "proposed" || entry.state === "approved") return null;
  const asking = entry.state === "asking_handle" || entry.state === "asking_insights";
  // A parked chat only reopens for an offer typed after it was parked.
  if (!asking && offer.atMs <= Date.parse(entry.updatedAt)) return null;
  return {
    ...entry,
    state: "offered",
    creatorHandle: entry.creatorHandle ?? handle,
    insightsSummary: entry.insightsSummary || "Host made the offer directly in the Instagram chat",
    creatorTier: entry.creatorTier ?? "standard",
    proposedKind: "free",
    proposedValue: 0,
    proposedNights: offer.nights,
    proposedParty: offer.guests ?? maxGuests,
    negotiationRounds: 0,
    cashAsks: 0,
    rationale: [entry.rationale, `Host offered ${offer.nights} complimentary nights in the chat`].filter(Boolean).join(". "),
    updatedAt: new Date().toISOString(),
  };
}

/** Build a CollabProposalInput from a completed collab entry for owner Approve tap. */
export function buildProposalInput(
  entry: CollabEntry,
  ceilings: { maxPercent: number; maxFreeNights: number; minNightlyInr: number; minNights: number; maxGuests: number; weekdaysOnly: boolean; allowPeak: boolean; expiresDays: number },
): {
  channel: "instagram" | "whatsapp";
  senderId: string;
  handle: string;
  followers: number | null;
  avgViews: number | null;
  insightsSummary: string;
  proposedKind: "percent" | "nightly" | "free";
  proposedValue: number | null;
  preferredCheckIn: string | null;
  preferredCheckOut: string | null;
  minNights: number | null;
  maxNights: number | null;
  maxGuests: number | null;
  allowPets: boolean | null;
  deliverablesNote: string | null;
  rationale: string;
} | null {
  if (!entry.creatorHandle || !entry.insightsSummary) return null;

  // Conservative offer within ceilings — owner can adjust on Approve tap
  const proposedKind: "percent" | "nightly" | "free" = entry.proposedKind ?? "percent";
  const proposedValue = entry.proposedValue ?? Math.min(10, ceilings.maxPercent ?? 10);
  const minNights = entry.proposedNights ?? ceilings.minNights;
  const maxGuests = entry.proposedParty ?? ceilings.maxGuests;

  return {
    channel: entry.channel,
    senderId: entry.igsid,
    handle: entry.creatorHandle,
    followers: entry.followers,
    avgViews: entry.avgViews,
    insightsSummary: entry.insightsSummary,
    proposedKind,
    proposedValue,
    preferredCheckIn: entry.proposedCheckIn,
    preferredCheckOut: entry.proposedCheckOut,
    minNights,
    maxNights: entry.proposedKind === "free" ? entry.proposedNights : null,
    maxGuests,
    allowPets: true,
    deliverablesNote: entry.proposedKind === "free" ? deliverablesNote(Boolean(entry.rationale?.includes(EXTRA_NIGHT_DELIVERABLE))) : null,
    rationale:
      entry.rationale?.trim() ||
      `Creator outreach via ${entry.channel}. ${entry.contentTheme ?? ""} ${entry.mentionsStay ? "Mentions stay/villa content." : ""}`.trim(),
  };
}
