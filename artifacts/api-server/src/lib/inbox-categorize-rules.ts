/**
 * Pure rules: categorize a conversation across recent messages as converted /
 * collab / lead / other, and compose safe first replies & drafts.
 * No DB, network or logger.
 *
 * Rules honoured here:
 * - Already converted guests (linked booking / paid advance) never receive cold lead nudges.
 * - Collaborations (creator / influencer / barter outreach): first reply ONLY thanks warmly
 *   (clarifying we are a private villa with an attached café on campus if café-pitched) and asks
 *   for handle + last-30-days Insights screenshots. ZERO terms, prices, discounts or limits.
 * - WhatsApp messages NEVER contain raw links (buttons/templates only outside 24h; no bare URLs).
 * - Drafted replies for the owner / IG lead nudges mention rajkuthirhomestays.casa & +91 84201 13934,
 *   plus the compulsory refundable ₹2,500 security deposit.
 */
import { looksLikeCollab } from "./handoff-rules.ts";

export type ConversationCategory = "converted" | "collab" | "lead" | "other";

export type CategorizeInput = {
  texts: string[];
  hasBooking?: boolean;
  bookingStatus?: string | null;
};

/** Booking-enquiry words indicating a genuine guest stay lead. */
const LEAD_RE =
  /\b(book\w*|reserv\w*|hold|availab\w*|vacanc\w*|dates?|check.?in|check.?out|nights?|stay\w*|pric\w*|rates?|cost\w*|charg\w*|rs\b|inr|quot\w*|enquir\w*|inquir\w*|adults?|child\w*|guests?|villa|room|cottage|tariff|wedding|weekend)\b|₹/i;

/** Creator / collaboration keywords stronger than generic wedding/event chatter. */
const COLLAB_SPECIFIC_RE =
  /\b(collab(oration)?s?|barter|influencer\w*|content creator|creator\b|paid partnership|brand deal|media kit|sponsor\w*|reels?\s+(collab|deal|partnership)|insights|pr\s+stay|hosted\s+stay)\b/i;

/** Handles or Instagram profile links written by the sender. */
const PROFILE_RE = /@[a-z0-9._]{3,30}|instagram\.com\//i;
const CAFE_MENTION_RE = /\b(caf[eé]|coffee|restaurant|brunch|dine|dining)\b/i;
const INSIGHTS_RE = /\b(insights?|followers?|reach|views|impressions|engagement|analytics|media kit)\b/i;

export function categorizeConversation(input: string[] | CategorizeInput): ConversationCategory {
  const opts: CategorizeInput = Array.isArray(input) ? { texts: input } : input;
  if (opts.hasBooking && opts.bookingStatus !== "cancelled") return "converted";
  const cleaned = opts.texts.map((t) => t.trim()).filter(Boolean);
  if (!cleaned.length) return "other";
  const joined = cleaned.join(" ");
  if (COLLAB_SPECIFIC_RE.test(joined) || PROFILE_RE.test(joined)) return "collab";
  if (looksLikeCollab(cleaned)) return "collab";
  if (cleaned.some((t) => LEAD_RE.test(t))) return "lead";
  return "other";
}

/** True when the creator already shared a handle/profile OR Insights screenshots/metrics in the thread. */
export function hasCollabSubmission(texts: string[], attachmentCount = 0): boolean {
  const joined = texts.join(" ");
  const hasHandle = PROFILE_RE.test(joined);
  const hasStats = attachmentCount > 0 || INSIGHTS_RE.test(joined);
  return hasHandle && hasStats;
}

/** Pure chronological check: prevents auto-convert cron from repeating unanswered-thread nudges. */
export function lastMessageIsUnansweredInbound(
  directionsOldestFirst: ReadonlyArray<{ direction: string }>,
): boolean {
  const last = directionsOldestFirst[directionsOldestFirst.length - 1];
  if (!last) return false;
  return last.direction === "in" || last.direction === "inbound";
}

/**
 * First auto-reply body for a collab: thanks (+ villa/café clarification if relevant) + ask for handle & Insights ONLY.
 * On Instagram the account they write from is their handle (`handle`), so only Insights are asked for.
 */
export function collabFirstReply(channel: "whatsapp" | "instagram", texts: string[] = [], handle: string | null = null): string {
  const cafeNote = texts.some((t) => CAFE_MENTION_RE.test(t))
    ? "To clarify, we're a private 2-bedroom villa homestay in Santiniketan with an attached café on campus. "
    : "We're a private 2-bedroom villa homestay with an attached café on campus in Santiniketan. ";
  return `Thank you for reaching out to Raj Kuthir Homestays – Sobuj Potro! ${cafeNote}Could you please share ${channel === "instagram" && handle ? "" : "your Instagram handle and "}screenshots of your Instagram Insights for the last 30 days? Our host will review and get back to you. Team Raj Kuthir Homestays – Sobuj Potro`;
}

/**
 * Lead follow-up reply / draft:
 * - WhatsApp copy contains ZERO raw URLs or bare domains (no raw-links rule).
 * - Instagram & owner drafts include direct-booking info, ₹2,500 refundable deposit note,
 *   and WhatsApp concierge +91 84201 13934.
 */
export function leadFollowUpReply(
  channel: "whatsapp" | "instagram" | "draft",
  texts: string[] = [],
): string {
  const cafeNote = texts.some((t) => CAFE_MENTION_RE.test(t))
    ? "We're a private 2-bedroom villa homestay in Santiniketan with an attached café on campus. "
    : "";
  if (channel === "whatsapp") {
    return `Thank you for reaching out to Raj Kuthir Homestays – Sobuj Potro. ${cafeNote}Please share your preferred check-in and check-out dates along with the number of adults, children, and pets, and I'll check live availability and exact pricing for you right away. Note: a refundable ₹2,500 security deposit applies to all stays. Team Raj Kuthir Homestays – Sobuj Potro`;
  }
  return `Thank you for reaching out to Raj Kuthir Homestays – Sobuj Potro. ${cafeNote}Share your check-in and check-out dates plus guest count (adults, children, pets) and we'll quote availability right away, or check instant rates on rajkuthirhomestays.casa (WhatsApp +91 84201 13934). A refundable ₹2,500 security deposit applies at check-in. Team Raj Kuthir Homestays – Sobuj Potro`;
}
