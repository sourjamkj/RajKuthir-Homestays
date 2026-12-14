import { normaliseMobile } from "./phone.ts";

/**
 * Agent Ryan's /phone command: the owner adds a guest's number to one stay,
 * typically a MakeMyTrip stay whose number the channel reveals 24 hours
 * before check-in. Pure rules here; the route does the one write.
 */

// Our own reference (RK-24DEC-ABCDE) or the channel's booking ID (MakeMyTrip NH…, Booking.com digits).
export const BOOKING_REFERENCE = /^(RK-\d{2}[A-Z]{3}-[A-Z0-9]{5}|NH\d{8,20}|\d{8,12}|HM[A-Z0-9]{6,12})$/;

export type PhoneCommand = { reference: string; phone: string } | { error: string };

export const PHONE_USAGE = "Send: /phone <booking ID or RK reference> <mobile>, e.g. /phone NH24124530531044 98765 43210";

/** "NH24124530531044 +91 98765 43210" -> the booking reference and a normalised mobile. */
export function parsePhoneCommand(text: string): PhoneCommand {
  const [first, ...rest] = text.trim().split(/\s+/);
  const reference = (first ?? "").toUpperCase().replace(/^#/, "");
  if (!BOOKING_REFERENCE.test(reference)) return { error: `That is not a booking ID or RK reference. ${PHONE_USAGE}` };
  const phone = normaliseMobile(rest.join(""));
  if (!phone) return { error: "That is not an Indian mobile number (10 digits, starting 6-9)." };
  return { reference, phone };
}

/** Only the last four digits, so a reply never repeats the whole number. */
export function phoneEnding(phone: string): string {
  return phone.replace(/\D/g, "").slice(-4);
}

/** Why this stay's number may not be set, or null when it may. */
export function phoneUpdateProblem(
  booking: { status: string; checkOut: string; guestPhone: string | null },
  phone: string,
  today: string,
): string | null {
  if (booking.status !== "confirmed") return "That stay is not a confirmed booking.";
  if (booking.checkOut < today) return "That stay has already ended.";
  const had = (booking.guestPhone ?? "").replace(/\D/g, "");
  if (had && had.slice(-10) !== phone.replace(/\D/g, "").slice(-10)) {
    return `That stay already has a number ending ${phoneEnding(had)}. Change it in the console if it is wrong.`;
  }
  return null;
}
