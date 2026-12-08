import { randomBytes } from "node:crypto";

import { advanceOf, nightsOf, type Quote } from "./enquiry-quote.ts";
import { isWeekendNight } from "./pricing.ts";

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
  if (ctx.channel === "hermes" && !coupon.hermesAllowed) return "This code can only be used on our website.";
  if (ctx.touchesPeak) return "This code is not valid on peak dates.";
  const nights = nightsOf(ctx.checkIn, ctx.checkOut);
  if (nights.length < coupon.minNights) return `This code needs at least ${coupon.minNights} night${coupon.minNights === 1 ? "" : "s"}.`;
  if (coupon.maxNights !== null && nights.length > coupon.maxNights) return `This code covers at most ${coupon.maxNights} night${coupon.maxNights === 1 ? "" : "s"}.`;
  if (coupon.maxGuests !== null && ctx.guests > coupon.maxGuests) return `This code is for up to ${coupon.maxGuests} guest${coupon.maxGuests === 1 ? "" : "s"}.`;
  if (!coupon.allowPets && ctx.pets > 0) return "This code is not valid for stays with pets.";
  if ((coupon.stayFrom && ctx.checkIn < coupon.stayFrom) || (coupon.stayTo && ctx.checkOut > coupon.stayTo)) {
    return "This code is not valid for those dates.";
  }
  if (coupon.weekdaysOnly && nights.some(isWeekendNight)) {
    return "This code is valid for Sunday to Thursday nights only.";
  }
  return null;
}

const wholeRupees = (paise: number) => Math.round(paise / 100) * 100;

/** The quote's money after the code. Percent takes off the whole bill; a rate caps each room night; the advance share is unchanged. */
export function applyCoupon(quote: Quote, coupon: Coupon) {
  let total = quote.totalPaise;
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
