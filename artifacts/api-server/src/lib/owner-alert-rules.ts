import type { ActivityItem } from "./activity-rules";
import type { OwnerEvent } from "./owner-settings-rules";

/**
 * What the owner's phone says, in a line or two, for each thing that happens.
 * Pure. These go to the owner only, so amounts are fine here (unlike the
 * caretaker's messages).
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function shortDay(iso: string | null | undefined): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return "?";
  const [, m, d] = iso.slice(0, 10).split("-").map(Number);
  return `${d} ${MONTHS[m! - 1]}`;
}

export const stayText = (checkIn: string | null, checkOut: string | null) => `${shortDay(checkIn)} → ${shortDay(checkOut)}`;

export const rupees = (paise: number) => `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;

/** "6:45 pm" in India. */
export function istTime(at: Date): string {
  return new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" }).format(at).toLowerCase();
}

/** "8 guests", or "8 guests (6 adults, 2 children)". */
export function partyText(adults: number | null, children: number | null): string {
  const a = adults ?? 0;
  const c = children ?? 0;
  const total = `${a + c} guest${a + c === 1 ? "" : "s"}`;
  return c > 0 ? `${total} (${a} adult${a === 1 ? "" : "s"}, ${c} child${c === 1 ? "" : "ren"})` : total;
}

/** A code that makes the stay free confirms it at once with no hold or payment alert, so this is the owner's booking alert. */
export function freeStayAlert(x: { guestName: string; reference: string; checkIn: string | null; checkOut: string | null; party: string; codeLabel: string }) {
  return {
    title: `New booking with a code: ${x.guestName}`,
    body: `${stayText(x.checkIn, x.checkOut)} · ${x.party} · ${x.reference} · ${x.codeLabel}. Confirmed, nothing to pay for the stay.`,
  };
}

export function holdAlert(x: { party: string; guestName: string; checkIn: string | null; checkOut: string | null; advancePaise: number; payBy: Date }) {
  return {
    title: `New booking: ${x.guestName}`,
    body: `${stayText(x.checkIn, x.checkOut)} · ${x.party} · ${rupees(x.advancePaise)} advance due by ${istTime(x.payBy)}. Payment pending.`,
  };
}

export function utrAlert(x: { party: string; guestName: string; checkIn: string | null; checkOut: string | null; advancePaise: number; utr: string; hasScreenshot: boolean }) {
  return {
    title: `Payment to confirm: ${x.guestName}`,
    body: `${rupees(x.advancePaise)} advance · UTR ${x.utr}${x.hasScreenshot ? " + screenshot" : ""} · ${stayText(x.checkIn, x.checkOut)} · ${x.party}. Check the bank, then confirm.`,
  };
}

export function reviewAlert(x: { reviewerName: string | null; rating: number | null; text: string | null }) {
  const stars = x.rating ? `${x.rating}★` : "New";
  const text = (x.text ?? "").replace(/\s+/g, " ").trim();
  return {
    title: `${stars} Google review from ${x.reviewerName?.trim() || "a guest"}`,
    body: text ? (text.length > 140 ? `${text.slice(0, 139)}…` : text) : "No text, just the rating. A reply is drafted for you.",
  };
}

export function checkinTomorrowAlert(x: { guestName: string | null; source: string; checkIn: string; checkOut: string; guests: number | null }) {
  const who = x.guestName?.trim() || "A guest";
  const party = x.guests ? ` · ${x.guests} guest${x.guests === 1 ? "" : "s"}` : "";
  return { title: `Check-in tomorrow: ${who}`, body: `${stayText(x.checkIn, x.checkOut)}${party} · ${sourceName(x.source)}` };
}

export function sourceName(source: string): string {
  return ({ direct: "Direct", bookingCom: "Booking.com", airbnb: "Airbnb", makeMyTrip: "MakeMyTrip", manual: "Owner block" } as Record<string, string>)[source] ?? source;
}

/**
 * Which alert an activity item becomes. Website bookings the owner confirmed
 * himself, and Book & Pay steps (alerted where they happen), are not pushed
 * again from here.
 */
export function eventForActivity(item: Pick<ActivityItem, "kind" | "source">): OwnerEvent | null {
  switch (item.kind) {
    case "booking_new":
      return item.source && item.source !== "direct" ? "ota_booking" : null;
    case "ota_block":
      return "ota_booking";
    case "booking_cancelled":
      return "ota_cancellation";
    case "enquiry_new":
      return "enquiry";
    case "documents_uploaded":
      return "documents_uploaded";
    case "feedback":
      return "guest_feedback";
    default:
      return null;
  }
}

/** Tomorrow in India, YYYY-MM-DD. */
export function istTomorrow(now: Date): string {
  return new Date(now.getTime() + 330 * 60_000 + 86_400_000).toISOString().slice(0, 10);
}

/** The evening check-in alert goes once a day, from 18:00 IST. */
export function isEveningRun(now: Date): boolean {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return ist.getUTCHours() >= 18;
}

/** Hermes handed a guest over (or could not reply): one alert per guest per hour. */
export function handoffAlert(input: { phone: string; reason: "handoff" | "error"; lastText: string | null; now: Date }) {
  const guest = `+${input.phone}`;
  const said = input.lastText?.trim() ? ` They said: "${input.lastText.trim().slice(0, 140)}"` : "";
  return {
    title: input.reason === "error" ? "WhatsApp assistant couldn't reply" : "Guest wants to talk to you",
    body: `${guest} on WhatsApp.${said} Open the inbox and take over.`,
    dedupeKey: `handoff:${input.phone}:${input.now.toISOString().slice(0, 13)}`,
  };
}

/** Hermes answered a guest but never received an earlier message of theirs (see missedByHermes). */
export function missedMessageAlert(input: { phone: string; now: Date }) {
  return {
    title: "Guest message the assistant never saw",
    body: `+${input.phone} on WhatsApp. An earlier message of theirs did not reach the assistant, which has since answered a newer one. Open the chat and check nothing is left unanswered.`,
    dedupeKey: `ai-missed:${input.phone}:${input.now.toISOString().slice(0, 13)}`,
  };
}

/** How often the "get the MakeMyTrip number" alert repeats until the number is on the stay. */
export const PHONE_NEEDED_EVERY_HOURS = 2;

/**
 * Which repeat of the "get the guest's number" alert is due for a MakeMyTrip stay, or null when
 * none is: MakeMyTrip shows the number 24 hours before check-in (12:00 IST), so the alert starts
 * then and repeats every PHONE_NEEDED_EVERY_HOURS until check-in time. The caller only asks for
 * confirmed MakeMyTrip stays with no number and no verified ID.
 */
export function phoneNeededSlot(checkIn: string, now: Date): number | null {
  const checkInAt = new Date(`${checkIn}T12:00:00+05:30`).getTime();
  const from = checkInAt - 24 * 3600_000;
  if (now.getTime() < from || now.getTime() >= checkInAt) return null;
  return Math.floor((now.getTime() - from) / (PHONE_NEEDED_EVERY_HOURS * 3600_000));
}

/** First name and dates only; the booking IDs so the owner can find it on MakeMyTrip and answer Ryan. */
export function phoneNeededAlert(x: { guestName: string | null; reference: string | null; externalRef: string | null; checkIn: string; checkOut: string; repeat: number }) {
  const who = x.guestName?.trim().split(/\s+/)[0] || "A guest";
  const id = x.externalRef || x.reference || "<booking ID>";
  return {
    title: `${x.repeat > 0 ? "Still needed" : "Urgent"}: ${who}'s number from MakeMyTrip`,
    body:
      `${who}'s stay (${stayText(x.checkIn, x.checkOut)}) checks in at 12:00 PM on ${shortDay(x.checkIn)} and has no phone number, so the ID request cannot go out.` +
      ` MakeMyTrip booking ${x.externalRef ?? "?"}${x.reference ? ` (${x.reference})` : ""}.` +
      ` Copy the number from MakeMyTrip and send Ryan: /phone ${id} <mobile>`,
  };
}

