import { randomBytes } from "node:crypto";

import { advanceOf, nightsOf, type Quote } from "./enquiry-quote.ts";
import { isWeekendNight, peakFor, type PeakPeriod } from "./pricing.ts";

/**
 * Collaborator coupon codes: which stays a code covers and what it takes off.
 * Pure: no database, no clock. The checkout calls couponProblem first, then
 * applyCoupon on the server's own quote, so no price from the browser is ever read.
 * The refundable security deposit is not part of any quote and no code can touch it.
 */

export type CouponKind = "percent" | "nightly" | "free";

export type Coupon = {
  id: string;
  code: string;
  label: string;
  kind: CouponKind;
  /** percent: 1–100 off the whole bill; nightly: the room price per night in paise; free: 0. */
  value: number;
  minNights: number;
  maxNights: number | null;
  /** Kept on older codes but no longer checked: a code never limits the party (owner, 27 Dec 2026). */
  maxGuests: number | null;
  allowPets: boolean;
  /** Only Sunday–Thursday nights (the weekday rate), never Friday or Saturday. */
  weekdaysOnly: boolean;
  /** Every night must fall on or after stayFrom and before stayTo (half-open, like peaks). */
  stayFrom: string | null;
  stayTo: string | null;
  hermesAllowed: boolean;
  maxUses: number;
  /** Last day the code can be used (India date), or null. */
  expiresOn: string | null;
  active: boolean;
  /** One free dinner at Cafe Soi for everyone in the booking. */
  cafeDinner: boolean;
};

/** Crockford base32 without I L O U: no look-alikes. 8 characters = 40 bits, shown as RK-XXXX-XXXX. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function newCode(): string {
  const bytes = randomBytes(8);
  const chars = Array.from(bytes, (b) => ALPHABET[b % 32]!).join("");
  return `RK-${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** What the guest typed, as the stored form: upper case, no spaces; "rk xxxx xxxx" works. */
export function normaliseCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const squashed = raw.toUpperCase().replace(/[\s_-]+/g, "");
  const body = squashed.startsWith("RK") ? squashed.slice(2) : squashed;
  return /^[0-9A-Z]{8}$/.test(body) ? `RK-${body.slice(0, 4)}-${body.slice(4)}` : null;
}

export type CouponContext = {
  checkIn: string;
  checkOut: string;
  guests: number;
  pets: number;
  /** True when any night of the stay is in a peak period. */
  touchesPeak: boolean;
  /** Uses of this code still open (maxUses minus live and confirmed redemptions). */
  usesLeft: number;
  today: string;
  channel: "web" | "hermes";
};

/** Why this code cannot cover this stay, in words the guest can act on; null when it can. */
export function couponProblem(coupon: Coupon, ctx: CouponContext): string | null {
  if (!coupon.active || (coupon.expiresOn && ctx.today > coupon.expiresOn)) return "This code has expired.";
  if (ctx.usesLeft <= 0) return "This code has already been used.";
  // A free stay confirms at once with nothing paid; only the website flow does that.
  if (ctx.channel === "hermes" && (!coupon.hermesAllowed || coupon.kind === "free")) return "This code can only be used on our website.";
  if (ctx.touchesPeak) return "This code is not valid on peak dates.";
  const nights = nightsOf(ctx.checkIn, ctx.checkOut);
  if (nights.length < coupon.minNights) return `This code needs at least ${coupon.minNights} night${coupon.minNights === 1 ? "" : "s"}.`;
  if (coupon.maxNights !== null && nights.length > coupon.maxNights) return `This code covers at most ${coupon.maxNights} night${coupon.maxNights === 1 ? "" : "s"}.`;
  if (!coupon.allowPets && ctx.pets > 0) return "This code is not valid for stays with pets.";
  if ((coupon.stayFrom && ctx.checkIn < coupon.stayFrom) || (coupon.stayTo && ctx.checkOut > coupon.stayTo)) {
    return "This code is not valid for those dates.";
  }
  if (coupon.weekdaysOnly && nights.some(isWeekendNight)) {
    return "This code is valid for Sunday to Thursday nights only.";
  }
  return null;
}

const shortDay = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/**
 * Why a new code's stay window can't be saved: it includes a peak night, which no code covers
 * (Sourja, 24 Dec 2026: "collab codes do not work on any peak dates"). The checkout refuses peak
 * nights anyway; this stops a code being made for dates it could never be used on. Null when fine.
 */
export function windowPeakProblem(stayFrom: string | null, stayTo: string | null, peaks: PeakPeriod[]): string | null {
  if (!stayFrom || !stayTo) return null;
  for (const night of nightsOf(stayFrom, stayTo)) {
    const peak = peakFor(peaks, night);
    if (peak) {
      const lastNight = nightsOf(peak.startDate, peak.endDate).at(-1) ?? peak.startDate;
      return `Those dates include ${peak.label} (nights of ${shortDay(peak.startDate)} to ${shortDay(lastNight)}), and codes can't be used on peak dates. Pick dates outside it.`;
    }
  }
  return null;
}

const wholeRupees = (paise: number) => Math.round(paise / 100) * 100;

/** The quote's money after the code. Percent takes off the whole bill; a rate caps each room night; the advance share is unchanged. */
export function applyCoupon(quote: Quote, coupon: Coupon) {
  let total = quote.totalPaise;
  // Guests above five included (owner, 27 Dec 2026: "Free for creators").
  if (coupon.kind === "free") total = 0;
  else if (coupon.kind === "percent") total = wholeRupees((quote.totalPaise * (100 - coupon.value)) / 100);
  else {
    // shortcut: without per-night prices the list price stays, when quotes always carry them.
    const room = quote.nightly ? quote.nightly.reduce((sum, n) => sum + Math.min(n.paise, coupon.value), 0) : quote.roomPaise;
    total = room + quote.extraGuestPaise + quote.petPaise;
  }
  total = Math.min(total, quote.totalPaise);
  const advancePaise = advanceOf(total, quote.advancePercent);
  return { totalPaise: total, advancePaise, balancePaise: total - advancePaise, discountPaise: quote.totalPaise - total };
}

/** Why a code cannot be added to a hold the guest already has (the pay page), or null. */
export function holdCouponProblem(h: {
  awaitingPayment: boolean;
  utrSubmitted: boolean;
  alreadyCoded: boolean;
  currentTotalPaise: number;
  newTotalPaise: number;
}): string | null {
  if (!h.awaitingPayment) return "This booking is no longer waiting for payment.";
  if (h.utrSubmitted) return "A payment is already being checked for this booking, so a code can't be added now. Please WhatsApp us.";
  if (h.alreadyCoded) return "A code is already applied to this booking.";
  // Codes never stack with an offer the guest already has; they only ever lower the price.
  if (h.newTotalPaise >= h.currentTotalPaise) return "Your booking already has a price as good as this code.";
  return null;
}

/** Admin input check: what is wrong with a code about to be created, or null. */
export function couponInputProblem(c: Pick<Coupon, "kind" | "value" | "minNights" | "maxNights" | "maxGuests" | "maxUses">): string | null {
  if (c.kind === "percent" && !(Number.isInteger(c.value) && c.value >= 1 && c.value <= 100)) return "Percent off must be a whole number from 1 to 100.";
  if (c.kind === "nightly" && !(Number.isInteger(c.value) && c.value > 0 && c.value % 100 === 0)) return "The nightly rate must be a whole number of rupees above 0.";
  if (!Number.isInteger(c.minNights) || c.minNights < 1) return "Minimum nights must be at least 1.";
  if (c.maxNights !== null && (!Number.isInteger(c.maxNights) || c.maxNights < c.minNights)) return "Maximum nights cannot be below the minimum.";
  if (c.maxGuests !== null && (!Number.isInteger(c.maxGuests) || c.maxGuests < 1)) return "Maximum guests must be at least 1.";
  if (!Number.isInteger(c.maxUses) || c.maxUses < 1 || c.maxUses > 1000) return "Uses must be between 1 and 1000.";
  return null;
}

export type NewCouponInput = Omit<Coupon, "id" | "code" | "active">;

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const orNull = (v: unknown) => (v === null || v === undefined || v === "" ? null : v);

/** A create-code request body as a coupon, or the first thing wrong with it. */
export function parseNewCoupon(body: unknown): { ok: true; value: NewCouponInput } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const kind = b.kind;
  if (kind !== "percent" && kind !== "nightly" && kind !== "free") return { ok: false, error: "Choose percent off, a nightly rate or free." };
  const label = typeof b.label === "string" ? b.label.trim().slice(0, 80) : "";
  if (label.length < 2) return { ok: false, error: "Add a label, for example the collaborator's name." };
  const date = (v: unknown) => (typeof orNull(v) === "string" && ISO.test(v as string) ? (v as string) : null);
  for (const key of ["stayFrom", "stayTo", "expiresOn"]) {
    if (orNull(b[key]) !== null && date(b[key]) === null) return { ok: false, error: "Dates must look like 2026-12-20." };
  }
  const num = (v: unknown) => (orNull(v) === null ? null : Number(v));
  const value: NewCouponInput = {
    label, kind, value: kind === "free" ? 0 : Number(b.value),
    minNights: Number(b.minNights ?? 2), maxNights: num(b.maxNights), maxGuests: num(b.maxGuests),
    allowPets: b.allowPets === true, weekdaysOnly: b.weekdaysOnly === true,
    stayFrom: date(b.stayFrom), stayTo: date(b.stayTo), hermesAllowed: b.hermesAllowed === true,
    maxUses: Number(b.maxUses ?? 1), expiresOn: date(b.expiresOn),
    // On unless switched off, as every code had it before there was a choice.
    cafeDinner: b.cafeDinner !== false,
  };
  if (value.stayFrom && value.stayTo && value.stayTo <= value.stayFrom) return { ok: false, error: "The stay window must end after it starts." };
  const problem = couponInputProblem(value);
  return problem ? { ok: false, error: problem } : { ok: true, value };
}
