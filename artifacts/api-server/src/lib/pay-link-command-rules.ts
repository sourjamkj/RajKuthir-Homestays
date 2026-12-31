import { BOOKING_REFERENCE } from "./guest-phone-rules.ts";
import { toE164 } from "./caretaker-rules.ts";

/**
 * Agent Ryan's /paylink: the owner asks for a Razorpay payment link for an
 * extra charge on one stay (an extra guest, a late checkout). Pure parsing and
 * the Razorpay request body here; the route finds the stay and makes the call.
 * Ryan only hands the link back to the owner: nothing is sent to the guest.
 */

export type PayLinkCommand = { booking: string; amountPaise: number; note: string } | { error: string };

export const PAY_LINK_USAGE =
  "Send: /paylink <booking ID or RK reference> <amount in ₹> <what it is for>, e.g. /paylink RK-26DEC-A9JDH 1500 4th guest";

// shortcut: one link at most ₹50,000; raise it if a real charge ever needs more.
export const PAY_LINK_MAX_PAISE = 5_000_000;
export const PAY_LINK_DAYS = 7;

/** "RK-26DEC-A9JDH ₹1,500 4th guest" -> the booking, the amount in paise and the note. */
export function parsePayLinkCommand(text: string): PayLinkCommand {
  const [first, second, ...rest] = text.trim().split(/\s+/);
  const booking = (first ?? "").toUpperCase().replace(/^#/, "");
  if (!BOOKING_REFERENCE.test(booking)) return { error: `That is not a booking ID or RK reference. ${PAY_LINK_USAGE}` };
  const raw = (second ?? "").replace(/^(₹|rs\.?|inr)/i, "").replace(/,/g, "");
  if (!/^\d{1,6}$/.test(raw)) return { error: `Add the amount in whole rupees. ${PAY_LINK_USAGE}` };
  const amountPaise = Number(raw) * 100;
  if (amountPaise < 100 || amountPaise > PAY_LINK_MAX_PAISE) return { error: "The amount must be between ₹1 and ₹50,000." };
  const note = rest.join(" ").replace(/[^\p{L}\p{N} .,'&()/+-]/gu, "").trim().slice(0, 80);
  if (!note) return { error: `Say what the payment is for. ${PAY_LINK_USAGE}` };
  return { booking, amountPaise, note };
}

/** Why no link may be made for this stay, or null when it may. */
export function payLinkProblem(stay: { status: string; checkOut: string; reference: string | null }, today: string): string | null {
  if (stay.status !== "confirmed") return "That stay is not a confirmed booking.";
  if (stay.checkOut < today) return "That stay has already ended.";
  if (!stay.reference) return "That stay has no RK reference, so the payment could not be matched to it.";
  return null;
}

/**
 * Razorpay's POST /payment_links body. The RK reference goes in the description
 * and notes, which is how the mail sync and webhook file the payment on the stay.
 * Razorpay sends nothing itself: the owner forwards the link.
 */
export type CheckoutPrefill = { name?: string; contact?: string; email?: string };

/** What Razorpay needs to open on payment, not on "Contact details": only the values we actually hold. */
export function checkoutPrefill(name?: string | null, phone?: string | null, email?: string | null): CheckoutPrefill {
  const contact = toE164(phone);
  return { ...(name?.trim() ? { name: name.trim().slice(0, 50) } : {}), ...(contact ? { contact } : {}), ...(email?.trim() ? { email: email.trim() } : {}) };
}

export function payLinkRequest(input: { reference: string; amountPaise: number; note: string; now: Date; minutes?: number; tag?: string; customer?: CheckoutPrefill }) {
  return {
    ...(input.customer && Object.keys(input.customer).length ? { customer: input.customer } : {}),
    amount: input.amountPaise,
    currency: "INR",
    accept_partial: false,
    description: `${input.reference}: ${input.note}`.slice(0, 200),
    // Must be unique per link on the account, at most 40 characters.
    reference_id: `${input.reference}-${input.now.getTime().toString(36)}`.slice(0, 40),
    expire_by: Math.floor(input.now.getTime() / 1000) + (input.minutes ? input.minutes * 60 : PAY_LINK_DAYS * 86_400),
    notify: { sms: false, email: false },
    reminder_enable: false,
    notes: { booking_reference: input.reference, purpose: input.note, ...(input.tag ? { request: input.tag } : {}) },
  };
}
