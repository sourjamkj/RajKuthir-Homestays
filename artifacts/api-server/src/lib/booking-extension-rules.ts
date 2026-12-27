import { rangesOverlap, type DateRange } from "./availability.ts";
import { nightsOf } from "./enquiry-quote.ts";
import { breakdownOf, EXTRA_GUEST_PAISE, MAX_HEADS_INPUT, petCharge, surchargePerNight } from "./party.ts";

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

export type Party = { guests: number | null; pets: number | null };

/** Sourja's suggested rate (21 Dec 2026, from 49 past stays): each guest added within the rate card's five, per night. Above five it is EXTRA_GUEST_PAISE. */
// shortcut: the default lives in code and is editable per change in the console; move it to Settings if it changes often.
export const EXTRA_GUEST_NIGHT_PAISE = 50_000;

/**
 * Why this change cannot be made here, or null. A change only adds: nights,
 * guests or pets (fewer is an edit of the booking, and nothing is refunded
 * here). With `chargeOnly` the owner adds an extra charge with nothing else
 * changing (a guest already added by hand, a late checkout).
 */
export function extensionProblem(
  old: Stay & Partial<Party>,
  next: Stay & Partial<Party>,
  today: string,
  chargeOnly = false,
): string | null {
  if (!ISO.test(next.checkIn) || !ISO.test(next.checkOut)) return "Choose valid dates.";
  if (next.checkIn > old.checkIn || next.checkOut < old.checkOut) {
    return "A change can only add nights; to shorten a stay, edit the booking.";
  }
  const guests = next.guests ?? old.guests ?? null;
  const pets = next.pets ?? old.pets ?? 0;
  if (guests !== null && (!Number.isInteger(guests) || guests < 1 || guests > MAX_HEADS_INPUT)) return "Check the number of guests.";
  if (!Number.isInteger(pets) || pets < 0 || pets > 6) return "Choose between 0 and 6 pets.";
  if ((old.guests != null && guests !== null && guests < old.guests) || pets < (old.pets ?? 0)) {
    return "A change can only add guests or pets. To take back a change you just made, press Undo on this stay; for fewer than booked, edit the booking.";
  }
  const sameDates = next.checkIn === old.checkIn && next.checkOut === old.checkOut;
  const sameParty = guests === (old.guests ?? null) && pets === (old.pets ?? 0);
  if (sameDates && sameParty && !chargeOnly) return "Add a night, a guest or a pet, or enter an extra charge.";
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
      /** The stay's own price per night (its total over its nights), the floor for added nights. */
      ownNightPaise: number;
      addedGuests: number;
      /** One rate for every added guest, or null when some fall within five and some above. */
      extraGuestNightPaise: number | null;
      extraGuestPaise: number;
      petPaise: number;
      totalPaise: number;
    }
  | { ok: false; reason: string };

/**
 * The price of a change, by Sourja's rule (21 Dec 2026): each added night at
 * the stay's own price per night, never below today's rate card for the party;
 * each added guest for every night of the new stay, at EXTRA_GUEST_NIGHT_PAISE up to
 * five guests and EXTRA_GUEST_PAISE above (or the one rate the owner typed);
 * pets pay the difference in the pet charge. Guests are all treated as adults
 * (the ledger does not split out children). The owner can change the total.
 */
export function priceExtension(
  old: Stay & Party & { grossPaise?: number | null },
  next: Stay & Partial<Party>,
  pricing: ExtensionPricing,
  ownerRatePaise?: number,
): ExtensionQuote {
  const before = breakdownOf({ adults: old.guests, children: 0, pets: old.pets });
  if (before.heads < 1) return { ok: false, reason: "Add the number of guests to this booking first." };
  const after = breakdownOf({ adults: next.guests ?? old.guests, children: 0, pets: next.pets ?? old.pets });

  const nights = nightsOf(next.checkIn, next.checkOut);
  const oldNights = nightsOf(old.checkIn, old.checkOut).length;
  const added = new Set(addedRanges(old, next).flatMap((r) => nightsOf(r.startDate, r.endDate)));
  if (added.size > 0) {
    const minimum = pricing.minimumStay(nights);
    if (minimum && nights.length < minimum.minNights) {
      return { ok: false, reason: `${minimum.label} has a ${minimum.minNights}-night minimum stay.` };
    }
  }

  const ownNightPaise = old.grossPaise && oldNights > 0 ? Math.round(old.grossPaise / oldNights) : 0;
  const card = pricing.nightPrices(nights, before.ratedGuests);
  const surcharge = surchargePerNight(before);
  const perNight: Array<{ date: string; paise: number }> = [];
  for (const [i, date] of nights.entries()) {
    if (!added.has(date)) continue;
    const rate = card[i] ?? 0;
    if (rate <= 0) return { ok: false, reason: "No rate is set for one of those nights." };
    perNight.push({ date, paise: Math.max(rate + surcharge, ownNightPaise) });
  }

  const roomPaise = perNight.reduce((sum, n) => sum + n.paise, 0);
  const addedGuests = Math.max(0, after.heads - before.heads);
  const addedAbove = after.extraGuests - before.extraGuests;
  const extraPerNight = ownerRatePaise === undefined
    ? (addedGuests - addedAbove) * EXTRA_GUEST_NIGHT_PAISE + addedAbove * EXTRA_GUEST_PAISE
    : addedGuests * ownerRatePaise;
  const extraGuestPaise = extraPerNight * nights.length;
  const petPaise = Math.max(0, petCharge(after, nights.length) - petCharge(before, oldNights));

  return {
    ok: true,
    addedNights: perNight.length,
    perNight,
    roomPaise,
    ownNightPaise,
    addedGuests,
    extraGuestNightPaise: ownerRatePaise ?? (addedAbove === 0 ? EXTRA_GUEST_NIGHT_PAISE : addedAbove === addedGuests ? EXTRA_GUEST_PAISE : null),
    extraGuestPaise,
    petPaise,
    totalPaise: roomPaise + extraGuestPaise + petPaise,
  };
}

/** The line added to the booking's note, so the ledger says what changed and when. */
export function extensionNote(old: Stay & Partial<Party>, next: Stay & Partial<Party>, amountPaise: number, onDate: string, what?: string): string {
  const rupees = `₹${(amountPaise / 100).toLocaleString("en-IN")}`;
  const dates = next.checkIn !== old.checkIn || next.checkOut !== old.checkOut ? `${old.checkIn}–${old.checkOut} → ${next.checkIn}–${next.checkOut}` : null;
  const others = [
    next.guests != null && next.guests !== old.guests ? `guests ${old.guests ?? "?"} → ${next.guests}` : null,
    next.pets != null && next.pets !== (old.pets ?? 0) ? `pets ${old.pets ?? 0} → ${next.pets}` : null,
    what?.trim().slice(0, 80) || null,
  ].filter(Boolean);
  const verb = dates && others.length === 0 ? "Extended" : "Changed";
  return `${verb} ${[dates, ...others].filter(Boolean).join(", ") || "stay"} (${rupees} added) on ${onDate}`;
}

/** The latest change recorded on a stay, as Undo needs it. */
export type RecordedChange = Stay & {
  newCheckIn: string;
  newCheckOut: string;
  oldCheckIn: string;
  oldCheckOut: string;
  oldGuests: number | null;
  newGuests: number | null;
  oldPets: number | null;
  newPets: number | null;
  amountPaise: number;
};

export type UndoPlan =
  | { ok: false; reason: string }
  /** restore is null when the booking was already put back by hand: only the extra charge goes. */
  | { ok: true; restore: { checkIn: string; checkOut: string; guests: number | null; pets: number | null; grossPaise: number | null } | null };

/**
 * How to take back the latest Change a stay (Sourja, 21 Dec 2026: a change
 * saved by mistake could not be put back). Refused once the guest has paid
 * anything directly since the change, since that money would need a refund.
 * When the booking still shows what the change made it, the old dates, party
 * and total come back; when someone already put it back by hand, only the
 * recorded extra goes, so the guest is no longer shown as owing it.
 */
export function undoPlan(
  current: { checkIn: string; checkOut: string; guests: number | null; pets: number | null; grossPaise: number | null },
  change: Omit<RecordedChange, "checkIn" | "checkOut">,
  paidSincePaise: number,
): UndoPlan {
  if (paidSincePaise > 0) {
    return { ok: false, reason: "The guest has already paid for a change on this stay, so it can't be undone here. Refund that payment first, then edit the booking." };
  }
  const sameDates = current.checkIn === change.newCheckIn && current.checkOut === change.newCheckOut;
  const sameGuests = change.newGuests === null || current.guests === change.newGuests;
  const samePets = change.newPets === null || (current.pets ?? 0) === change.newPets;
  if (!(sameDates && sameGuests && samePets)) return { ok: true, restore: null };
  return {
    ok: true,
    restore: {
      checkIn: change.oldCheckIn,
      checkOut: change.oldCheckOut,
      guests: change.newGuests === null ? current.guests : change.oldGuests,
      pets: change.newPets === null ? current.pets : change.oldPets,
      grossPaise: current.grossPaise === null ? null : Math.max(0, current.grossPaise - change.amountPaise),
    },
  };
}
