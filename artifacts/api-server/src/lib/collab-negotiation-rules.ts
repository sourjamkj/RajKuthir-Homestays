/**
 * Pure rules for autonomous collab negotiation state machine.
 *
 * States:
 *   asking_handle   - waiting for creator to share @handle
 *   asking_insights - waiting for creator to share Insights screenshot
 *   negotiating     - going back and forth on dates/rates/discount
 *   proposed        - proposal submitted to owner, waiting for Approve tap
 *   approved        - owner approved, offer sent to creator
 *   handed_off      - handed to owner (complex negotiation needed)
 *
 * No DB, network, or logger — fully testable.
 */
import type { CollabCeilings } from "./owner-settings-rules.ts";
import type { IgMediaAnalysis } from "./ig-multimodal-rules.ts";
import {
  contentTheme,
  extractCreatorHandle,
  hasMultimodalMedia,
  looksLikeInsights,
  looksLikeReel,
  mediaUrls,
  parseMediaAnalysis,
  type IgMediaAnalysis as IgMediaAnalysisType,
} from "./ig-multimodal-rules.ts";
import type { IgEvent } from "./ig-rules.ts";

export type NegotiationState =
  | "asking_handle"
  | "asking_insights"
  | "negotiating"
  | "proposed"
  | "approved"
  | "handed_off";

export type NegotiationEntry = {
  igsid: string;
  channel: "instagram" | "whatsapp";
  state: NegotiationState;
  creatorHandle: string | null;
  followers: number | null;
  avgViews: number | null;
  insightsSummary: string | null;
  contentTheme: string | null;
  mentionsStay: boolean;
  proposedKind: "percent" | "nightly" | "free" | null;
  proposedValue: number | null;
  minNights: number | null;
  maxNights: number | null;
  maxGuests: number | null;
  allowPets: boolean | null;
  stayFrom: string | null;
  stayTo: string | null;
  deliverablesNote: string | null;
  rationale: string | null;
  offerId: string | null;
  updatedAt: string;
};

/** Initial state for a new collab conversation. */
export function initialNegotiation(igsid: string, channel: "instagram" | "whatsapp"): NegotiationEntry {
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
    proposedKind: null,
    proposedValue: null,
    minNights: null,
    maxNights: null,
    maxGuests: null,
    allowPets: null,
    stayFrom: null,
    stayTo: null,
    deliverablesNote: null,
    rationale: null,
    offerId: null,
    updatedAt: new Date().toISOString(),
  };
}

/** First reply to a collab outreach: thanks + ask for handle + Insights only. */
export function collabAskHandle(channel: "instagram" | "whatsapp"): string {
  const where = channel === "instagram" ? "on Instagram" : "on WhatsApp";
  return `Thank you for reaching out to Raj Kuthir Homestays – Sobuj Potro. We're a private villa with an attached café on campus in Santiniketan. Could you please share your Instagram handle and a screenshot of your Instagram Insights for the last 30 days? Our host will review and get back to you.`;
}

/** Reply when we have the handle but still need Insights. */
export function collabAskInsights(handle: string): string {
  return `Thanks${handle ? `, ${handle}` : ""}. Could you also share a screenshot of your Instagram Insights for the last 30 days (followers, reach, impressions)? Our host will review and get back to you.`;
}

/** Reply when negotiation is complete and proposal is with the owner. */
export function collabAwaitingOwner(handle: string): string {
  return `Thanks, ${handle}. I've shared your details with our host, Sourja, who will review and get back to you shortly.`;
}

/** Reply when we need to hand off to the owner (complex request). */
export function collabHandOff(handle: string): string {
  return `Thanks, ${handle}. Our host Sourja will review your request personally and get back to you.`;
}

/** Determine the next state and reply based on the current state and inbound events. */
export function negotiateStep(
  entry: NegotiationEntry,
  events: IgEvent[],
  mediaAnalysis: IgMediaAnalysisType | null,
): { next: NegotiationEntry; reply: string | null; submitProposal: boolean } {
  const { state } = entry;
  const latestInbound = [...events].filter((e) => e.direction === "in").pop();
  const latestText = latestInbound?.text ?? "";

  // Extract handle from any text
  const handleFromText = extractCreatorHandle(latestText);

  // Update media-derived fields if we have new analysis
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

  // Build insights summary from text if no media analysis
  if (!insightsSummary && latestText && looksLikeInsights(latestText)) {
    insightsSummary = latestText.slice(0, 600);
  }

  switch (state) {
    case "asking_handle":
      if (creatorHandle && (insightsSummary || mentionsStay || mediaAnalysis)) {
        return {
          next: {
            ...entry,
            state: "negotiating",
            creatorHandle,
            followers,
            avgViews,
            insightsSummary: insightsSummary ?? "",
            contentTheme,
            mentionsStay,
            updatedAt: new Date().toISOString(),
          },
          reply: collabNegotiatingReply(creatorHandle, followers, avgViews),
          submitProposal: false,
        };
      }
      if (creatorHandle) {
        return {
          next: { ...entry, state: "asking_insights", creatorHandle, updatedAt: new Date().toISOString() },
          reply: collabAskInsights(creatorHandle),
          submitProposal: false,
        };
      }
      if (insightsSummary || mentionsStay || mediaAnalysis) {
        return {
          next: {
            ...entry,
            followers,
            avgViews,
            insightsSummary: insightsSummary ?? entry.insightsSummary,
            contentTheme,
            mentionsStay,
            updatedAt: new Date().toISOString(),
          },
          reply: collabAskHandle(entry.channel),
          submitProposal: false,
        };
      }
      return { next: entry, reply: collabAskHandle(entry.channel), submitProposal: false };

    case "asking_insights":
      if (creatorHandle && (insightsSummary || mentionsStay || mediaAnalysis)) {
        return {
          next: {
            ...entry,
            state: "negotiating",
            creatorHandle,
            followers,
            avgViews,
            insightsSummary: insightsSummary ?? "",
            contentTheme,
            mentionsStay,
            updatedAt: new Date().toISOString(),
          },
          reply: collabNegotiatingReply(creatorHandle, followers, avgViews),
          submitProposal: false,
        };
      }
      if (insightsSummary || mentionsStay || mediaAnalysis) {
        return {
          next: {
            ...entry,
            state: "asking_handle",
            followers,
            avgViews,
            insightsSummary: insightsSummary ?? entry.insightsSummary,
            contentTheme,
            mentionsStay,
            updatedAt: new Date().toISOString(),
          },
          reply: "Thanks for sharing your Insights! Could you also share your Instagram @handle so our host can review?",
          submitProposal: false,
        };
      }
      return { next: entry, reply: collabAskInsights(creatorHandle ?? ""), submitProposal: false };

    case "negotiating":
      // Stay in negotiating until we have enough to propose
      // The proposal happens when we have handle + insights + dates
      if (creatorHandle && insightsSummary) {
        return {
          next: {
            ...entry,
            state: "proposed",
            creatorHandle,
            followers,
            avgViews,
            insightsSummary: insightsSummary ?? "",
            contentTheme,
            mentionsStay,
            updatedAt: new Date().toISOString(),
          },
          reply: collabAwaitingOwner(creatorHandle),
          submitProposal: true,
        };
      }
      return { next: entry, reply: collabNegotiatingReply(creatorHandle, followers, avgViews), submitProposal: false };

    case "proposed":
    case "approved":
    case "handed_off":
      return { next: entry, reply: null, submitProposal: false };

    default:
      return { next: entry, reply: null, submitProposal: false };
  }
}

/** Generate a negotiating reply that asks for dates and hints at what we can offer. */
function collabNegotiatingReply(handle: string | null, followers: number | null, avgViews: number | null): string {
  const stats = [];
  if (followers !== null) stats.push(`${followers.toLocaleString("en-IN")} followers`);
  if (avgViews !== null) stats.push(`${avgViews.toLocaleString("en-IN")} avg views`);
  const statsStr = stats.length ? ` (${stats.join(" · ")})` : "";

  return `Thanks${handle ? `, ${handle}` : ""}${statsStr}. To propose a collaboration to our host, could you share your preferred check-in and check-out dates and how many guests? We'll review within our off-peak availability and get back to you.`;
}

/** Build a CollabProposalInput from a completed negotiation entry. */
export function buildProposalInput(
  entry: NegotiationEntry,
  ceilings: CollabCeilings,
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

  // Default to a conservative offer within ceilings
  const proposedKind: "percent" | "nightly" | "free" = entry.proposedKind ?? "percent";
  const proposedValue = entry.proposedValue ?? (proposedKind === "percent" ? Math.min(10, ceilings.maxPercent ?? 10) : null);
  const minNights = entry.minNights ?? ceilings.minNights;
  const maxGuests = entry.maxGuests ?? ceilings.maxGuests;

  return {
    channel: entry.channel,
    senderId: entry.igsid,
    handle: entry.creatorHandle,
    followers: entry.followers,
    avgViews: entry.avgViews,
    insightsSummary: entry.insightsSummary,
    proposedKind,
    proposedValue,
    preferredCheckIn: entry.stayFrom,
    preferredCheckOut: entry.stayTo,
    minNights,
    maxNights: entry.maxNights,
    maxGuests,
    allowPets: entry.allowPets ?? true,
    deliverablesNote: entry.deliverablesNote,
    rationale: entry.rationale ?? `Creator outreach via ${entry.channel}. ${entry.contentTheme ?? ""} ${entry.mentionsStay ? "Mentions stay/villa content." : ""}`.trim(),
  };
}
