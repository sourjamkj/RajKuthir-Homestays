/**
 * A guest's own request to change their confirmed stay (more nights, guests
 * or pets), made through Hermes. Sourja's rule (21 Dec 2026): any guest, from
 * any channel, can extend into free nights or add guests, after the owner's
 * approval and payment. So: Hermes files the request with the suggested price;
 * Sourja taps Approve or Reject on Telegram; Approve sends the guest a payment
 * link; the stay changes only once that link is paid. Pure rules here.
 *
 * Adding guests alone needs no approval since 27 Dec 2026 ("allow every number
 * of guests … Don't forward anything to me"): the link goes out at once.
 */

export const STAY_CHANGE_STATUSES = ["pending", "rejected", "link_sent", "applied", "failed", "expired", "refunding", "refunded"] as const;
export type StayChangeStatus = (typeof STAY_CHANGE_STATUSES)[number];

/** How long a payment link for an approved change stays payable (Sourja, 21 Dec: 30 minutes, so two guests can't pay for the same nights). */
export const STAY_CHANGE_LINK_MINUTES = 30;
/** The added nights stay held for everyone else this long after Approve: the link's 30 minutes plus two Book & Pay cron runs to apply a last-minute payment. */
export const STAY_CHANGE_HOLD_MINUTES = 40;
/** A request nobody decided on is dropped after this. */
export const STAY_CHANGE_PENDING_HOURS = 48;
/** A room heater, per day (Sourja, 22 Dec 2026). */
export const HEATER_PAISE_PER_DAY = 40_000;

export type StayChangeView = {
  guestName: string | null;
  reference: string;
  source: string;
  old: { checkIn: string; checkOut: string; guests: number | null; pets: number | null };
  next: { checkIn: string; checkOut: string; guests: number; pets: number };
  quotedPaise: number;
  /** The suggested price's parts, in the same shape as the console's quote. */
  parts: { addedNights: number; roomPaise: number; addedGuests: number; extraGuestNightPaise: number; extraGuestPaise: number; petPaise: number; heaterDays: number; heaterPaise: number };
};

const CHANNEL: Record<string, string> = { bookingCom: "Booking.com", airbnb: "Airbnb", makeMyTrip: "MakeMyTrip", direct: "website", manual: "direct" };

const rupees = (paise: number) => `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;

export function prettyDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(Date.UTC(y!, m! - 1, d!)));
}

/** More guests and nothing else: priced and sent straight to the guest, with no Approve (owner, 27 Dec 2026). */
export function onlyAddsGuests(view: Pick<StayChangeView, "old" | "next"> & { parts?: Pick<StayChangeView["parts"], "heaterDays"> }): boolean {
  return (
    view.old.checkIn === view.next.checkIn &&
    view.old.checkOut === view.next.checkOut &&
    (view.old.pets ?? 0) === view.next.pets &&
    (view.parts?.heaterDays ?? 0) === 0 &&
    view.old.guests !== null &&
    view.next.guests > view.old.guests
  );
}

const firstName = (name: string | null) => (name ?? "").trim().split(/\s+/)[0] || "Guest";

/** What changes, in plain words: "26–29 Dec → 26–30 Dec, 3 → 4 guests, room heater for 2 days". */
export function changeSummary(view: Pick<StayChangeView, "old" | "next"> & { parts?: Pick<StayChangeView["parts"], "heaterDays"> }): string {
  const parts: string[] = [];
  if (view.old.checkIn !== view.next.checkIn || view.old.checkOut !== view.next.checkOut) {
    parts.push(`${prettyDay(view.old.checkIn)}–${prettyDay(view.old.checkOut)} → ${prettyDay(view.next.checkIn)}–${prettyDay(view.next.checkOut)}`);
  }
  if ((view.old.guests ?? 0) !== view.next.guests) parts.push(`${view.old.guests ?? "?"} → ${view.next.guests} guests`);
  if ((view.old.pets ?? 0) !== view.next.pets) parts.push(`${view.old.pets ?? 0} → ${view.next.pets} pets`);
  const days = view.parts?.heaterDays ?? 0;
  if (days > 0) parts.push(`room heater for ${days} day${days === 1 ? "" : "s"}`);
  return parts.join(", ");
}

/** " × ₹750 a night", or nothing when the added guests don't all cost the same (some within five, some above). */
const rateText = (p: StayChangeView["parts"]) => (p.extraGuestNightPaise > 0 ? ` × ${rupees(p.extraGuestNightPaise)} a night` : "");

/** The owner's Telegram card: who, what, the suggested price and what each button does. */
export function ownerCardText(view: StayChangeView): string {
  const p = view.parts;
  const breakdown = [
    p.addedNights > 0 ? `${p.addedNights} added night${p.addedNights === 1 ? "" : "s"} ${rupees(p.roomPaise)}` : null,
    p.addedGuests > 0 ? `${p.addedGuests} added guest${p.addedGuests === 1 ? "" : "s"}${rateText(p)} ${rupees(p.extraGuestPaise)}` : null,
    p.petPaise > 0 ? `pets ${rupees(p.petPaise)}` : null,
    p.heaterPaise > 0 ? `room heater ${p.heaterDays} day${p.heaterDays === 1 ? "" : "s"} × ${rupees(HEATER_PAISE_PER_DAY)} ${rupees(p.heaterPaise)}` : null,
  ].filter(Boolean);
  return [
    `Stay change asked on WhatsApp: ${firstName(view.guestName)}, ${view.reference} (${CHANNEL[view.source] ?? view.source}).`,
    changeSummary(view),
    `Suggested ${rupees(view.quotedPaise)}${breakdown.length ? ` (${breakdown.join(", ")})` : ""}.`,
    `Approve holds any added nights and sends the guest a ${rupees(view.quotedPaise)} payment link, valid ${STAY_CHANGE_LINK_MINUTES} minutes. The stay changes only once it is paid. Reject sends the guest nothing. For another amount, reject and use Change in the console.`,
  ].join("\n");
}

/** The guest's WhatsApp message with the Pay button (no raw link in the text). */
export function guestLinkText(view: StayChangeView): string {
  if (onlyAddsGuests(view)) {
    const p = view.parts;
    return [
      `Hello ${firstName(view.guestName)}, everyone is welcome! Going from ${view.old.guests} to ${view.next.guests} guests adds *${rupees(view.quotedPaise)}* to your stay (${p.addedGuests} more guest${p.addedGuests === 1 ? "" : "s"}${rateText(p)}).`,
      `Please pay it with the button below within ${STAY_CHANGE_LINK_MINUTES} minutes. Your booking is updated as soon as it is paid.`,
      "Team Raj Kuthir Homestays – Sobuj Potro",
    ].join("\n\n");
  }
  return [
    `Hello ${firstName(view.guestName)}, our host has approved your change: ${changeSummary(view)}.`,
    `The extra is *${rupees(view.quotedPaise)}*. Please pay it with the button below within ${STAY_CHANGE_LINK_MINUTES} minutes; we are holding the dates for you until then, and your booking is updated as soon as it is paid.`,
    "Team Raj Kuthir Homestays – Sobuj Potro",
  ].join("\n\n");
}

/** The guest's WhatsApp message once paid. */
export function guestAppliedText(view: StayChangeView): string {
  return [
    `Hello ${firstName(view.guestName)}, thank you, we have received ${rupees(view.quotedPaise)} and your booking ${view.reference} is updated: ${changeSummary(view)}.`,
    "Every guest uploads an ID before check-in, so please add the ID of anyone new with the same upload link.",
    "Team Raj Kuthir Homestays – Sobuj Potro",
  ].join("\n\n");
}

/** Is this paid link enough to make the change? Paid in full, captured. */
export function paidInFull(link: { status: string; amount: number; amount_paid?: number }, quotedPaise: number): boolean {
  return link.status === "paid" && (link.amount_paid ?? link.amount) >= quotedPaise;
}

/** A change waiting on the owner or on payment for too long is dropped. */
export function stayChangeExpired(row: { status: StayChangeStatus; createdAt: Date; decidedAt: Date | null }, now: Date): boolean {
  const hours = (from: Date) => (now.getTime() - from.getTime()) / 3_600_000;
  if (row.status === "pending") return hours(row.createdAt) > STAY_CHANGE_PENDING_HOURS;
  // The link dies at 30 minutes; the hold's 40 lets a last-minute payment be picked up before the request is dropped.
  if (row.status === "link_sent") return row.decidedAt !== null && hours(row.decidedAt) * 60 > STAY_CHANGE_HOLD_MINUTES;
  return false;
}

/** The nights an approved, unpaid change holds for others while its link is live: only the added nights. */
export function stayChangeHoldRanges(
  rows: Array<{ bookingId: string; oldCheckIn: string; oldCheckOut: string; newCheckIn: string; newCheckOut: string; decidedAt: Date | null }>,
  now: Date,
): Array<{ startDate: string; endDate: string; bookingId: string }> {
  return rows
    .filter((r) => r.decidedAt !== null && now.getTime() - r.decidedAt.getTime() <= STAY_CHANGE_HOLD_MINUTES * 60_000)
    .flatMap((r) => {
      const out: Array<{ startDate: string; endDate: string; bookingId: string }> = [];
      if (r.newCheckIn < r.oldCheckIn) out.push({ startDate: r.newCheckIn, endDate: r.oldCheckIn, bookingId: r.bookingId });
      if (r.newCheckOut > r.oldCheckOut) out.push({ startDate: r.oldCheckOut, endDate: r.newCheckOut, bookingId: r.bookingId });
      return out;
    });
}

/**
 * What goes back when a paid change could not be made: what is left of that
 * one Razorpay payment, never more than the change was quoted at (Sourja, 21
 * Dec: refunds only after their tap, and only that payment).
 */
export function stayChangeRefundPaise(
  payment: { status: string; amount: number; amount_refunded?: number | null; currency: string },
  quotedPaise: number,
): { ok: true; amountPaise: number } | { ok: false; error: string } {
  if (payment.currency !== "INR") return { ok: false, error: `the payment is in ${payment.currency}, not rupees` };
  const left = payment.amount - (payment.amount_refunded ?? 0);
  if (payment.status === "refunded" || left <= 0) return { ok: false, error: "Razorpay shows it as already refunded" };
  if (payment.status !== "captured") return { ok: false, error: `Razorpay shows the payment as ${payment.status}` };
  return { ok: true, amountPaise: Math.min(left, quotedPaise) };
}
