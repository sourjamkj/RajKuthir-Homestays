/**
 * Pure rules: categorize one conversation's message texts as a collab outreach,
 * a guest booking lead, or other. No DB, network or logger.
 *
 * Collab = creator / influencer / barter outreach. Per SOUL.md the first auto
 * reply to a collab is only thanks + a request for handle and Insights; no
 * terms (stays, meals, cash, discounts, dates, deliverables, who decides) are
 * ever stated, and every collab is finalised only after the owner's Approve tap
 * on Telegram.
 *
 * Lead = a guest asking about dates, price or availability: quote then convert
 * through the normal guest flow (quote_stay -> start_stay_booking), with the
 * compulsory refundable ₹2,500 deposit stated.
 */
import { looksLikeCollab } from "./handoff-rules.ts";

export type ConversationCategory = "collab" | "lead" | "other";

/** Booking-enquiry words: a genuine guest lead about a stay. */
const LEAD_RE = /\b(book\w*|reserv\w*|hold|availab\w*|vacanc\w*|date|check.?in|check.?out|night|stay|price|rate|cost|charge|₹|rs\b|inr|quote|enquir\w*|inquir\w*|adult|child|guest|guest|villa|room|cottage|tariff|per night|nights?)\b/i;

/** Collab-specific words (narrower than looksLikeCollab so a wedding enquiry is a lead, not a collab). */
const COLLAB_SPECIFIC_RE = /\b(collab(oration)?s?|barter|influencer\w*|content creator|paid partnership|brand deal|media kit|sponsor\w*|reels?\s+(collab|deal|partnership)|insights)\b/i;

/** Handles or Instagram links the sender wrote themselves. */
const PROFILE_RE = /@[a-z0-9._]{3,30}|instagram\.com\//i;

export function categorizeConversation(texts: string[]): ConversationCategory {
  const joined = texts.join(" ");
  // A creator outreach wins: collabs are never auto-converted to bookings.
  if (COLLAB_SPECIFIC_RE.test(joined) || PROFILE_RE.test(joined)) return "collab";
  if (looksLikeCollab(texts)) return "collab";
  if (texts.some((t) => LEAD_RE.test(t))) return "lead";
  return "other";
}

/** First auto-reply body for a collab: thanks + ask for handle and Insights only. Never reveals terms. */
export function collabFirstReply(channel: "whatsapp" | "instagram"): string {
  const where = channel === "instagram" ? "on Instagram" : "on WhatsApp";
  return `Thank you for reaching out to Raj Kuthir Homestays – Sobuj Potro. We're a private villa with an attached café on campus in Santiniketan. Please share your Instagram handle and a screenshot of your Instagram Insights for the last 30 days, and our host will review and get back to you.`;
}
