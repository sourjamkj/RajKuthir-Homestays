/**
 * The owner's 10-step booking flow (15 Dec 2026): payment → confirmation + house rules →
 * ID upload and reminders → IDs to management once verified → arrival reminder →
 * deposit at check-in → welcome only after the deposit → check-out, refund, review.
 * Off until BOOKING_FLOW_V2=on, so each change ships switched off. Pure.
 */
export function bookingFlowV2On(env: Record<string, string | undefined> = process.env): boolean {
  return env["BOOKING_FLOW_V2"]?.trim().toLowerCase() === "on";
}

export type GuestTier = "in_house" | "booked" | "not_guest";

/**
 * Who is asking, for steps 8 and 9 (owner, 15 Dec 2026). In-house: a confirmed stay whose
 * deposit is paid, from check-in day until the 11 am check-out (IST). Only in-house guests get
 * the Wi-Fi, contact list and check-in details, and Hermes's top priority. Booked: a stay not
 * yet in-house. Anyone else (an enquiry, a stranger, a past guest) gets none of it.
 */
export function guestTier(
  stay: { status: string; checkIn: string; checkOut: string; depositPaid: boolean } | null,
  now: Date,
): GuestTier {
  if (!stay || stay.status !== "confirmed") return "not_guest";
  if (now.getTime() >= Date.parse(`${stay.checkOut}T11:00:00+05:30`)) return "not_guest";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  return stay.depositPaid && today >= stay.checkIn ? "in_house" : "booked";
}

/** The line Hermes reads in the case file, so it knows what it may share. */
export function tierLine(tier: GuestTier, checkOut: string | null): string {
  if (tier === "in_house") {
    return `Guest tier: IN-HOUSE (staying now, deposit paid, until ${checkOut ?? "check-out"} 11 am). Top priority: answer every doubt fully; you may share the caretaker's and host's numbers and the check-in details.`;
  }
  if (tier === "booked") {
    return "Guest tier: BOOKED, not staying yet (or deposit unpaid). Don't share the Wi-Fi, the contact list or check-in details; they come once the deposit is paid on check-in day.";
  }
  return "Guest tier: NOT A GUEST (enquiry, past guest or unknown). Never share the caretaker's number, Wi-Fi, the contact list or check-in details.";
}
