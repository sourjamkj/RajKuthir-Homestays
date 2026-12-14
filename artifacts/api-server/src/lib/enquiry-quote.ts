import {
  breakdownOf,
  petCharge,
  surchargePerNight,
  type Party,
  type PartyBreakdown,
} from "./party.ts";

/**
 * Turning an enquiry into a price.
 *
 * An enquiry is what a stranger typed into a form; a quote is a number we are
 * willing to be held to. Everything awkward in between lives here: missing
 * dates, a check-out before the check-in, an occupancy nobody has priced.
 *
 * Nothing in this file reads the database or the clock. The nightly rate is
 * injected as `nightlyRate`, which in production is `rateForNight` bound to
 * the live plan — so the whole of the money logic can be tested against a
 * handful of made-up rates in milliseconds. Who is in the party, and what
 * that adds, is party.ts; this file is about the stay.
 *
 * The rule throughout: when a quote cannot be produced honestly, return the
 * reason instead of a number. A wrong price sent to a guest over WhatsApp is
 * not a bug you get to take back.
 */

/** How much of the total is asked for up front, the balance at check-in. */
export const ADVANCE_PERCENT = 50;

/**
 * Peak dates (Poush Mela, Christmas–New Year, Basanta Utsav … the peak periods
 * on the rate plan) are paid in full at booking: those nights cannot be resold
 * at short notice, so the cancellation policy needs the money in hand.
 */
export const PEAK_ADVANCE_PERCENT = 100;

export type QuoteInput = Party & {
  checkIn: string | null;
  checkOut: string | null;
};

/** The standing price for one night at a given occupancy, in paise. */
export type NightlyRate = (isoDate: string, guests: number) => number;

export type Quote = {
  checkIn: string;
  checkOut: string;
  nights: number;
  /** Everyone sleeping here, children included. */
  guests: number;
  breakdown: PartyBreakdown;
  /** The nights themselves, before extra heads and pets. */
  roomPaise: number;
  /** Extra heads, across the whole stay. */
  extraGuestPaise: number;
  /** Pets: 1 pet 1 night ₹1,000; 2+ pets or 2 nights ₹750 each for the stay; from three nights ₹375 each per night. */
  petPaise: number;
  totalPaise: number;
  advancePaise: number;
  balancePaise: number;
  /** Share of the total asked up front: 100 when the stay touches a peak period. */
  advancePercent: number;
  /** The peak period this stay touches (full payment at booking), or null. */
  peak: string | null;
  /** Each night's room price for the party (before extra heads and pets), for the night-by-night lines. */
  nightly?: { date: string; paise: number }[];
};

export type QuoteResult =
  | ({ ok: true } & Quote)
  | { ok: false; reason: string };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/**
 * Every night of a stay, check-in included and check-out excluded — the same
 * half-open convention the calendar and the bookings ledger already use.
 * Capped, so a typo in a year cannot walk a loop for a decade.
 */
export function nightsOf(checkIn: string, checkOut: string): string[] {
  const start = Date.parse(`${checkIn}T00:00:00Z`);
  const end = Date.parse(`${checkOut}T00:00:00Z`);

  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return [];
  }

  const nights: string[] = [];
  for (let time = start; time < end && nights.length < 366; time += DAY_MS) {
    nights.push(new Date(time).toISOString().slice(0, 10));
  }

  return nights;
}

/**
 * The advance, rounded up to a whole rupee.
 *
 * Half of an odd total lands on a half-paise amount, and "please send
 * ₹7,499.50" reads like a phishing message. Rounding up rather than to
 * nearest keeps the balance honest: the guest is never asked for more in
 * total than the stay costs, because the balance is whatever is left.
 */
export function advanceOf(totalPaise: number, percent: number = ADVANCE_PERCENT): number {
  const share = (totalPaise * percent) / 100;
  // Never more than the stay costs, whatever percentage is configured.
  return Math.min(totalPaise, Math.ceil(share / 100) * 100);
}

/**
 * Stay-level pricing rules, injected like `nightlyRate` so this file stays
 * pure: the weekly discount (which needs every night at once) and the
 * minimum stay of a peak period. Both optional; without them each night is
 * priced on its own and any length is accepted.
 */
export type StayRules = {
  nightPrices?: (nights: string[], ratedGuests: number) => number[];
  minimumStay?: (nights: string[]) => { minNights: number; label: string } | null;
  /** Share of the total asked up front. Defaults to ADVANCE_PERCENT. */
  advancePercent?: number;
  /** The moment the price is asked for; a last-minute stay is paid in full (owner's rule, 14 Dec 2026). */
  now?: Date;
};

/** Hours before the 12 noon check-in inside which a booking is last-minute and paid in full up front. */
export const LAST_MINUTE_HOURS = 48;

/** A stay whose check-in (12 noon IST) is within LAST_MINUTE_HOURS of now, or already begun. */
export function isLastMinute(checkIn: string, now: Date): boolean {
  return Date.parse(`${checkIn}T12:00:00+05:30`) - now.getTime() <= LAST_MINUTE_HOURS * 60 * 60 * 1000;
}

export function quoteForEnquiry(
  input: QuoteInput,
  nightlyRate: NightlyRate,
  rules: StayRules = {},
): QuoteResult {
  const { checkIn, checkOut } = input;

  if (!checkIn || !checkOut) {
    return { ok: false, reason: "No dates on this enquiry." };
  }

  if (!ISO_DATE.test(checkIn) || !ISO_DATE.test(checkOut)) {
    return { ok: false, reason: "The dates on this enquiry are not readable." };
  }

  if (checkOut <= checkIn) {
    return { ok: false, reason: "Check-out is not after check-in." };
  }

  const breakdown = breakdownOf(input);

  if (breakdown.heads < 1) {
    // Occupancy is the whole basis of the price here, so guessing "probably
    // two" would be inventing the number the guest is asked to pay.
    return { ok: false, reason: "No guest count on this enquiry." };
  }

  const nights = nightsOf(checkIn, checkOut);

  if (nights.length < 1) {
    return { ok: false, reason: "That date range is not a stay." };
  }

  const minimum = rules.minimumStay?.(nights) ?? null;
  if (minimum && nights.length < minimum.minNights) {
    return {
      ok: false,
      reason: `${minimum.label} has a ${minimum.minNights}-night minimum stay.`,
    };
  }

  const perNight = rules.nightPrices
    ? rules.nightPrices(nights, breakdown.ratedGuests)
    : nights.map((isoDate) => nightlyRate(isoDate, breakdown.ratedGuests));
  const roomPaise = perNight.reduce((total, paise) => total + paise, 0);

  if (roomPaise <= 0) {
    return {
      ok: false,
      reason: `No rate is set for ${breakdown.ratedGuests} guest${breakdown.ratedGuests === 1 ? "" : "s"}.`,
    };
  }

  const totalPaise =
    roomPaise + surchargePerNight(breakdown) * nights.length + petCharge(breakdown, nights.length);
  const lastMinute = rules.now ? isLastMinute(checkIn, rules.now) : false;
  const advancePercent = minimum || lastMinute ? PEAK_ADVANCE_PERCENT : (rules.advancePercent ?? ADVANCE_PERCENT);
  const advancePaise = advanceOf(totalPaise, advancePercent);

  return {
    ok: true,
    checkIn,
    checkOut,
    nights: nights.length,
    guests: breakdown.heads,
    breakdown,
    roomPaise,
    extraGuestPaise: surchargePerNight(breakdown) * nights.length,
    petPaise: petCharge(breakdown, nights.length),
    totalPaise,
    advancePaise,
    balancePaise: totalPaise - advancePaise,
    advancePercent,
    peak: minimum?.label ?? null,
    nightly: nights.map((date, i) => ({ date, paise: perNight[i]! })),
  };
}
