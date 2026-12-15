import { rangesOverlap, type DateRange } from "./availability.ts";
import { nightsOf } from "./enquiry-quote.ts";
import { breakdownOf, petCharge, surchargePerNight } from "./party.ts";

/**
 * Extending a confirmed stay into free nights before or after it.
 *
 * Pure: the rate plan, the taken nights and "today" are passed in. Only the
 * ADDED nights are priced (the original stay keeps whatever was agreed, OTA or
 * direct), at today's rate card for the booking's party. The weekly discount
 * and a peak minimum stay are judged on the whole new stay, so a 5 + 2 night
 * extension earns the weekly rate on the 2 new nights and a peak night can be
 * added only if the new stay meets the peak minimum.
 */

/** Furthest the dashboard looks for free nights after / before a stay. */
export const MAX_NIGHTS_AFTER = 14;
export const MAX_NIGHTS_BEFORE = 7;

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(iso: string, days: number): string {
  const at = new Date(`${iso}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

const nightTaken = (night: string, taken: readonly DateRange[]) =>
  taken.some((range) => rangesOverlap({ startDate: night, endDate: addDays(night, 1) }, range));

/** Free nights straight after check-out, up to `max`. */
export function freeNightsAfter(checkOut: string, taken: readonly DateRange[], max = MAX_NIGHTS_AFTER): number {
  let count = 0;
  while (count < max && !nightTaken(addDays(checkOut, count), taken)) count += 1;
  return count;
}

/** Free nights straight before check-in, up to `max`, never reaching back before today. */
export function freeNightsBefore(checkIn: string, taken: readonly DateRange[], today: string, max = MAX_NIGHTS_BEFORE): number {
  let count = 0;
  while (count < max) {
    const night = addDays(checkIn, -(count + 1));
    if (night < today || nightTaken(night, taken)) break;
    count += 1;
  }
  return count;
}

export type Stay = { checkIn: string; checkOut: string };

/** The nights the extension adds: before the old check-in and after the old check-out. */
export function addedRanges(old: Stay, next: Stay): DateRange[] {
  const out: DateRange[] = [];
  if (next.checkIn < old.checkIn) out.push({ startDate: next.checkIn, endDate: old.checkIn });
  if (next.checkOut > old.checkOut) out.push({ startDate: old.checkOut, endDate: next.checkOut });
  return out;
}

/** Why these new dates cannot extend this stay, or null. */
export function extensionProblem(old: Stay, next: Stay, today: string): string | null {
  if (!ISO.test(next.checkIn) || !ISO.test(next.checkOut)) return "Choose valid dates.";
  if (next.checkIn > old.checkIn || next.checkOut < old.checkOut) {
    return "An extension can only add nights; to shorten a stay, edit the booking.";
  }
  if (next.checkIn === old.checkIn && next.checkOut === old.checkOut) return "Add at least one night.";
  if (next.checkIn < old.checkIn && next.checkIn < today) return "The new check-in cannot be in the past.";
  if (old.checkOut < today) return "This stay has already ended.";
  const added = addedRanges(old, next).reduce((n, r) => n + nightsOf(r.startDate, r.endDate).length, 0);
  if (added > MAX_NIGHTS_AFTER + MAX_NIGHTS_BEFORE) return "That is too many nights to add here; send a new quote instead.";
  return null;
}

export type ExtensionPricing = {
  /** Each night's room price for the party over the WHOLE new stay (weekly and last-minute applied). */
  nightPrices: (nights: string[], ratedGuests: number) => number[];
  minimumStay: (nights: string[]) => { minNights: number; label: string } | null;
};

export type ExtensionQuote =
  | {
      ok: true;
      addedNights: number;
      perNight: Array<{ date: string; paise: number }>;
      roomPaise: number;
      extraGuestPaise: number;
      petPaise: number;
      totalPaise: number;
    }
  | { ok: false; reason: string };

/**
 * The price of the added nights. Guests are the booking's head count, all
 * treated as adults (the ledger does not split out children); pets pay the
 * difference between the pet charge for the new and the old length.
 */
export function priceExtension(
  old: Stay,
  next: Stay,
  party: { guests: number | null; pets: number | null },
  pricing: ExtensionPricing,
): ExtensionQuote {
  const breakdown = breakdownOf({ adults: party.guests, children: 0, pets: party.pets });
  if (breakdown.heads < 1) return { ok: false, reason: "Add the number of guests to this booking first." };

  const nights = nightsOf(next.checkIn, next.checkOut);
  const minimum = pricing.minimumStay(nights);
  if (minimum && nights.length < minimum.minNights) {
    return { ok: false, reason: `${minimum.label} has a ${minimum.minNights}-night minimum stay.` };
  }

  const prices = pricing.nightPrices(nights, breakdown.ratedGuests);
  const added = new Set(addedRanges(old, next).flatMap((r) => nightsOf(r.startDate, r.endDate)));
  const perNight = nights.flatMap((date, i) => (added.has(date) ? [{ date, paise: prices[i] ?? 0 }] : []));
  if (perNight.some((n) => n.paise <= 0)) return { ok: false, reason: "No rate is set for one of those nights." };

  const roomPaise = perNight.reduce((sum, n) => sum + n.paise, 0);
  const extraGuestPaise = surchargePerNight(breakdown) * perNight.length;
  const oldNights = nightsOf(old.checkIn, old.checkOut).length;
  const petPaise = Math.max(0, petCharge(breakdown, nights.length) - petCharge(breakdown, oldNights));

  return {
    ok: true,
    addedNights: perNight.length,
    perNight,
    roomPaise,
    extraGuestPaise,
    petPaise,
    totalPaise: roomPaise + extraGuestPaise + petPaise,
  };
}

/** The line added to the booking's note, so the ledger says what changed and when. */
export function extensionNote(old: Stay, next: Stay, amountPaise: number, onDate: string): string {
  const rupees = `₹${(amountPaise / 100).toLocaleString("en-IN")}`;
  return `Extended ${old.checkIn}–${old.checkOut} → ${next.checkIn}–${next.checkOut} (${rupees} added) on ${onDate}`;
}
