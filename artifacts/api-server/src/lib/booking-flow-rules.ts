/**
 * The owner's 10-step booking flow (15 Dec 2026): payment → confirmation + house rules →
 * ID upload and reminders → IDs to management 24 hours before check-in → arrival reminder →
 * deposit at check-in → welcome only after the deposit → check-out, refund, review. Pure.
 */

export type GuestTier = "in_house" | "booked" | "not_guest";

/**
 * Who is asking, for steps 8 and 9 (owner, 15 Dec 2026). In-house: a confirmed stay whose
 * deposit is paid and every guest's ID verified (owner, 31 Dec 2026), from check-in day until the 11 am check-out (IST). Only in-house guests get
 * the Wi-Fi, contact list and check-in details, and Hermes's top priority. Booked: a stay not
 * yet in-house. Anyone else (an enquiry, a stranger, a past guest) gets none of it.
 */
export function guestTier(
  stay: { status: string; checkIn: string; checkOut: string; depositPaid: boolean; idsVerified: boolean; balancePaid: boolean } | null,
  now: Date,
): GuestTier {
  if (!stay || stay.status !== "confirmed") return "not_guest";
  if (now.getTime() >= Date.parse(`${stay.checkOut}T11:00:00+05:30`)) return "not_guest";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  return stay.depositPaid && stay.idsVerified && stay.balancePaid && today >= stay.checkIn ? "in_house" : "booked";
}

/** The line Hermes reads in the case file, so it knows what it may share. */
export function tierLine(tier: GuestTier, checkOut: string | null): string {
  if (tier === "in_house") {
    return `Guest tier: IN-HOUSE (staying now, IDs verified, deposit and any balance paid, until ${checkOut ?? "check-out"} 11 am). Top priority: answer every doubt fully; you may share the caretaker's and host's numbers and the check-in details.`;
  }
  if (tier === "booked") {
    return "Guest tier: BOOKED, not staying yet (or an ID is missing, or the deposit or a balance is unpaid). Don't share the Wi-Fi, the contact list or check-in details; they come on check-in day once every guest's ID is verified, the deposit is paid and no balance is left.";
  }
  return "Guest tier: NOT A GUEST (enquiry, past guest or unknown). Never share the caretaker's number, Wi-Fi, the contact list or check-in details.";
}
