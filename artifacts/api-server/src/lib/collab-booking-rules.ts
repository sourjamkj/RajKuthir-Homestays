/**
 * The "How to book" block every collab message carries once an offer is made or a code is issued
 * (owner, 27 Dec 2026: "Why ... u miss the booking process everytime??"). One block, used by the offer,
 * the acceptance line and the code message, so they can't drift apart. Pure.
 */
import { CANONICAL_HOST } from "./site-host.ts";
import { CHECK_IN_LOCAL, CHECK_OUT_LOCAL } from "./guest-verification-rules.ts";
import { SECURITY_DEPOSIT_PAISE } from "./party.ts";

/** Where a creator books with their code. */
export const COLLAB_BOOK_URL = `https://${CANONICAL_HOST}/rates#rates-book-online`;

/** The deliverable that shows the booking: the owner wants every Reel to show it. */
export const BOOKING_REEL_DELIVERABLE = "Show in your Reel how you booked on our website with the code (a quick screen recording works)";

/** "12:00:00+05:30" → "12 noon", "11:00:00+05:30" → "11 AM". */
export function houseTime(local: string): string {
  const h = Number(local.slice(0, 2));
  if (h === 12) return "12 noon";
  return `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`;
}

export type CollabBookingInput = {
  channel: "instagram" | "whatsapp";
  /** The creator's code, or null before it is issued. */
  code: string | null;
  free: boolean;
  minNights: number;
  maxNights: number | null;
  maxGuests: number;
  weekdaysOnly: boolean;
  stayFrom?: string | null;
  stayTo?: string | null;
};

/** The WhatsApp steps' first line: every sender of it also sends the booking page button (sendCollabBookButton). */
export const WA_BOOK_LINE = 'Tap the "Book online" button under this message to open our booking page';
export const BOOK_BUTTON_TEXT = "Book online";

export function bookButtonBody(code: string | null): string {
  return code ? `Book your stay on our website and enter ${code} at checkout.` : "Book your stay on our website.";
}

/** True when a WhatsApp message promises the booking page button. */
export function needsBookButton(text: string): boolean {
  return text.includes(WA_BOOK_LINE);
}

export function collabBookingSteps(input: CollabBookingInput): string {
  const nights = input.maxNights && input.maxNights > input.minNights ? `${input.minNights} to ${input.maxNights}` : `${input.minNights}`;
  const when = [
    input.weekdaysOnly ? "from Sunday to Thursday" : "outside peak dates",
    input.stayFrom && input.stayTo ? `between ${input.stayFrom} and ${input.stayTo}` : null,
  ].filter(Boolean).join(", ");
  const deposit = `₹${(SECURITY_DEPOSIT_PAISE / 100).toLocaleString("en-IN")}`;
  // WhatsApp: the site's rule is buttons, not raw links, so the booking page comes as a button after this message.
  const open = input.channel === "whatsapp" ? WA_BOOK_LINE : `Open ${COLLAB_BOOK_URL}`;
  const code = input.code
    ? `Enter your code ${input.code} at checkout`
    : "Enter the code our host sends you at checkout";
  return [
    "How to book:",
    `• ${open}`,
    `• Pick ${nights} nights ${when}. The website shows which dates are open`,
    `• ${code}${input.free ? " and the stay becomes complimentary" : " and your creator price is applied"}, for up to ${input.maxGuests} guests`,
    `• Pay the refundable ${deposit} security deposit online before check-in`,
    "• Each guest uploads their ID on the link we send after booking",
    `• Check-in is from ${houseTime(CHECK_IN_LOCAL)} and check-out is by ${houseTime(CHECK_OUT_LOCAL)}`,
    "• The code works once, and dates are confirmed only when you book, so please book early",
  ].join("\n");
}

const COLLAB_CODE_RE = /\bRK-[A-Z0-9]{4}-[A-Z0-9]{4}\b/;
const OFFER_RE = /\b(complimentary|free (stay|nights?)|hosting offer|creator stay)\b/i;

/** The collab code a message names, if any. */
export function collabCodeIn(text: string): string | null {
  return text.match(COLLAB_CODE_RE)?.[0] ?? null;
}

/** A draft to a creator that makes an offer or gives a code, and doesn't already carry the steps. */
export function draftNeedsBookingSteps(text: string, collabChat: boolean): boolean {
  if (text.includes("How to book:")) return false;
  return collabCodeIn(text) !== null || (collabChat && OFFER_RE.test(text));
}
