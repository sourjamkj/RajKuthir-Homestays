import { db } from "@workspace/db";

import { applyCoupon, couponProblem, normaliseCode, type Coupon } from "./coupon-rules";
import { findCoupon, usesLeft } from "./coupons-repo";
import { nightsOf, type QuoteResult } from "./enquiry-quote";

type OkQuote = Extract<QuoteResult, { ok: true }>;
import { peakFor, type PeakPeriod } from "./pricing";

/**
 * A guest's code against a stay: the server's own quote with the code applied, or why not.
 * Nothing the browser says about money is read. Unknown, malformed and switched-off codes
 * all get the same words, so a wrong guess learns nothing.
 */
export const BAD_CODE = "That code isn't valid. Please check it and try again.";

export type CouponQuote =
  | { ok: true; coupon: Coupon; quote: OkQuote; discountPaise: number; use: { id: string; listTotalPaise: number } }
  | { ok: false; error: string };

export async function quoteWithCoupon(input: {
  raw: unknown;
  quote: OkQuote;
  peaks: PeakPeriod[];
  today: string;
  channel: "web" | "hermes";
}): Promise<CouponQuote> {
  const code = normaliseCode(input.raw);
  const coupon = code ? await findCoupon(db, code) : null;
  if (!coupon) return { ok: false, error: BAD_CODE };

  const { quote } = input;
  const problem = couponProblem(coupon, {
    checkIn: quote.checkIn,
    checkOut: quote.checkOut,
    guests: quote.guests,
    pets: quote.breakdown.pets,
    touchesPeak: quote.peak !== null || nightsOf(quote.checkIn, quote.checkOut).some((night) => peakFor(input.peaks, night) !== null),
    usesLeft: await usesLeft(db, coupon),
    today: input.today,
    channel: input.channel,
  });
  if (problem) return { ok: false, error: problem };

  const applied = applyCoupon(quote, coupon);
  const { discountPaise, ...money } = applied;
  return { ok: true, coupon, quote: { ...quote, ...money }, discountPaise, use: { id: coupon.id, listTotalPaise: quote.totalPaise } };
}
