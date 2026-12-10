/**
 * Pure rules for Instagram collab outreach handling.
 *
 * Hermes NEVER negotiates terms with creators. The flow is:
 *   asking_handle → asking_insights → awaiting_owner_approval
 *   Ask for Instagram handle → Ask for Insights screenshot → Hand off to owner on Telegram (Approve tap)
 * No dates, rates, discounts, deliverables, or barter rules are ever discussed with the creator.
 * No DB, network, or logger — fully testable.
 */
import type { IgEvent } from "./ig-rules";
import {
  extractCreatorHandle,
  looksLikeInsights,
  type IgMediaAnalysis as IgMediaAnalysisType,
} from "./ig-multimodal-rules.ts";

export type CollabState =
  | "asking_handle"
  | "asking_insights"
  | "awaiting_owner_approval"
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
  offerId: string | null;
  updatedAt: string;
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
    offerId: null,
    updatedAt: new Date().toISOString(),
  };
}

/** First reply to a collab outreach: thanks + ask for handle + Insights only. NEVER reveals terms. */
export function collabAskHandle(channel: "instagram" | "whatsapp"): string {
  const where = channel === "instagram" ? "on Instagram" : "on WhatsApp";
  return `Thank you for reaching out to Raj Kuthir Homestays – Sobuj Potro. We're a private villa with an attached café on campus in Santiniketan. Could you please share your Instagram handle and a screenshot of your Instagram Insights for the last 30 days? Our host will review and get back to you.`;
}

/** Reply when we have the handle but still need Insights. */
export function collabAskInsights(handle: string): string {
  const handlePart = handle ? `, ${handle}` : "";
  return `Thanks${handlePart}. Could you also share a screenshot of your Instagram Insights for the last 30 days? Our host will review and get back to you.`;
}

/** Reply when the proposal is with the owner awaiting Approve tap. */
export function collabAwaitingOwner(handle: string): string {
  return `Thanks, ${handle}. I've shared your details with our host, Sourja, who will review and get back to you shortly.`;
}

/** Reply when we need to hand off to the owner (complex request). */
export function collabHandOff(handle: string): string {
  return `Thanks, ${handle}. Our host Sourja will review your request personally and get back to you.`;
}

/** Determine the next state and reply based on the current state and inbound events. */
export function collabNegotiateStep(
  entry: CollabEntry,
  events: IgEvent[],
  mediaAnalysis: IgMediaAnalysisType | null,
): { next: CollabEntry; reply: string | null; submitProposal: boolean } {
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
            state: "awaiting_owner_approval",
            creatorHandle,
            followers,
            avgViews,
            insightsSummary: insightsSummary ?? "",
            contentTheme,
            mentionsStay,
            updatedAt: new Date().toISOString(),
          },
          reply: null, // Hand off to owner immediately; no reply to creator needed
          submitProposal: true,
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
            state: "awaiting_owner_approval",
            creatorHandle,
            followers,
            avgViews,
            insightsSummary: insightsSummary ?? "",
            contentTheme,
            mentionsStay,
            updatedAt: new Date().toISOString(),
          },
          reply: null,
          submitProposal: true,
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

    case "awaiting_owner_approval":
    case "approved":
    case "handed_off":
      return { next: entry, reply: null, submitProposal: false };

    default:
      return { next: entry, reply: null, submitProposal: false };
  }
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
  const proposedKind: "percent" | "nightly" | "free" = "percent";
  const proposedValue = Math.min(10, ceilings.maxPercent ?? 10);
  const minNights = ceilings.minNights;
  const maxGuests = ceilings.maxGuests;

  return {
    channel: entry.channel,
    senderId: entry.igsid,
    handle: entry.creatorHandle,
    followers: entry.followers,
    avgViews: entry.avgViews,
    insightsSummary: entry.insightsSummary,
    proposedKind,
    proposedValue,
    preferredCheckIn: null,
    preferredCheckOut: null,
    minNights,
    maxNights: null,
    maxGuests,
    allowPets: true,
    deliverablesNote: null,
    rationale: `Creator outreach via ${entry.channel}. ${entry.contentTheme ?? ""} ${entry.mentionsStay ? "Mentions stay/villa content." : ""}`.trim(),
  };
}
