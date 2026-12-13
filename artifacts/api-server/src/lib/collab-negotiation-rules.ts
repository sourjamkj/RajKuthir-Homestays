/**
 * Pure rules for autonomous Instagram collab negotiation.
 *
 * Hermes negotiates with creators like a human:
 *   asking_handle   → ask for Instagram handle
 *   asking_insights → ask for Insights screenshot
 *   negotiating     → back-and-forth on dates/rates using quote_stay tool
 *   proposed        → submitted to owner for Approve tap on Telegram
 *   approved        → owner approved, offer sent
 *   handed_off      → handed to owner manually
 *
 * No terms are ever finalized without owner's Approve tap.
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
  | "negotiating_dates"
  | "negotiating_rate"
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
    proposedCheckIn: null,
    proposedCheckOut: null,
    proposedNights: null,
    proposedParty: null,
    proposedKind: null,
    proposedValue: null,
    offerId: null,
    rationale: null,
    updatedAt: new Date().toISOString(),
  };
}

/** First reply to a collab outreach: thanks + ask for handle + Insights only. NEVER reveals terms. */
export function collabAskHandle(channel: "instagram" | "whatsapp"): string {
  // Instagram gets its greeting from COLLAB_INTRO in the same message; WhatsApp has none, so it is added here.
  const hi = channel === "whatsapp" ? "Hi, this is the Raj Kuthir Marketing Team 🙂 " : "";
  return `${hi}Thanks so much for reaching out! We're a private villa with an attached café on campus in Santiniketan. Could you share your Instagram handle and a screenshot of your Instagram Insights for the last 30 days? Our host will review it and get back to you. Looking forward to hearing from you!`;
}

/** Reply when we have the handle but still need Insights. */
export function collabAskInsights(handle: string): string {
  const handlePart = handle ? `, ${handle}` : "";
  return `Thanks${handlePart}. Could you also share a screenshot of your Instagram Insights for the last 30 days? Our host will review and get back to you.`;
}

/** Reply when we have handle + insights, starting date negotiation. */
export function collabAskDates(handle: string): string {
  return `Thanks, ${handle}. I've shared your details with our host. To check availability and propose the best rates for your collaboration, could you let me know:
1. What dates are you looking at? (check-in and check-out)
2. How many people will be staying?`;

}

/** Reply when we have dates but need to check availability. */
export function collabCheckingDates(handle: string): string {
  return `Thanks, ${handle}. Let me check availability for those dates and get back to you with the best options.`;
}

/** Reply when we have dates+party, negotiating rate/discount. */
export function collabNegotiatingRate(handle: string, checkIn: string, checkOut: string, nights: number): string {
  return `Thanks, ${handle}. I've checked availability for ${checkIn} to ${checkOut} (${nights} night${nights > 1 ? "s" : ""}). Our host can offer you a collaboration rate. What's your budget range per night, or would you prefer a percentage discount?`;
}

/** Reply when proposal is with the owner awaiting Approve tap. */
export function collabAwaitingOwner(handle: string): string {
  return `Thanks, ${handle}. I've shared your collaboration details with our host, Sourja, who will review and get back to you shortly.`;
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
  quoteResult: { available: boolean; checkIn: string; checkOut: string; nights: number; totalPaise: number; advancePaise: number; nextFree?: string[] } | null,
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
            state: "negotiating_dates",
            creatorHandle,
            followers,
            avgViews,
            insightsSummary: insightsSummary ?? "",
            contentTheme,
            mentionsStay,
            updatedAt: new Date().toISOString(),
          },
          reply: collabAskDates(creatorHandle),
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
            state: "negotiating_dates",
            creatorHandle,
            followers,
            avgViews,
            insightsSummary: insightsSummary ?? "",
            contentTheme,
            mentionsStay,
            updatedAt: new Date().toISOString(),
          },
          reply: collabAskDates(creatorHandle ?? ""),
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

    case "negotiating_dates": {
      // Try to parse dates from the guest's message
      const dateMatch = latestText.match(/(\d{1,2})\s*(?:to|to|–|-)\s*(\d{1,2})\s*(Dec|Dec|December|Jan|January|Feb|February|Mar|March|Apr|April|May|Jun|June|Jul|July|Aug|August|Sep|September|Oct|October|Nov|November|Dec|December)?/i);
      const hasDates = dateMatch !== null || /(check.?in|check.?out|dec|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d{1,2}\s*(to|–|-)\s*\d{1,2})/i.test(latestText);

      if (hasDates) {
        // We have dates - check availability via quote_stay (handled by caller)
        // Return state to indicate we need to call quote_stay
        return {
          next: {
            ...entry,
            state: "negotiating_rate",
            updatedAt: new Date().toISOString(),
          },
          reply: collabCheckingDates(creatorHandle ?? ""),
          submitProposal: false,
        };
      }
      return { next: entry, reply: collabAskDates(creatorHandle ?? ""), submitProposal: false };
    }

    case "negotiating_rate": {
      // We have quote results - propose rates
      if (quoteResult && quoteResult.available) {
        const totalRupees = Math.round(quoteResult.totalPaise / 100);
        const advanceRupees = Math.round(quoteResult.advancePaise / 100);
        return {
          next: {
            ...entry,
            state: "proposed",
            proposedCheckIn: quoteResult.checkIn,
            proposedCheckOut: quoteResult.checkOut,
            proposedNights: quoteResult.nights,
            updatedAt: new Date().toISOString(),
          },
          reply: `Great! For ${quoteResult.nights} night${quoteResult.nights > 1 ? "s" : ""} from ${quoteResult.checkIn} to ${quoteResult.checkOut}:

💰 Total: ₹${totalRupees}
💳 Advance: ₹${advanceRupees}
🔒 Refundable security deposit: ₹2,500

Shall I go ahead and hold these dates for you? Our host will confirm shortly.`,
          submitProposal: true,
        };
      }
      return { next: entry, reply: collabCheckingDates(creatorHandle ?? ""), submitProposal: false };
    }

    case "proposed":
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
    maxNights: null,
    maxGuests,
    allowPets: true,
    deliverablesNote: null,
    rationale: `Creator outreach via ${entry.channel}. ${entry.contentTheme ?? ""} ${entry.mentionsStay ? "Mentions stay/villa content." : ""}`.trim(),
  };
}
