import { advanceOf } from "./enquiry-quote.ts";

/**
 * The WhatsApp agent's direct-booking offer. The agent only picks a step;
 * the server turns it into money: step 0 = list price, 1 = half the owner's
 * cap, 2 = the full cap. Only room nights are discounted, each night stays
 * at or above the floor, and peak stays never get an offer. Pure.
 */
export const OFFER_STEPS = [0, 1, 2] as const;
export type OfferStep = (typeof OFFER_STEPS)[number];

export function offerPercent(step: OfferStep, maxPercent: number): number {
  const cap = Number.isInteger(maxPercent) && maxPercent > 0 ? maxPercent : 0;
  return step === 2 ? cap : step === 1 ? Math.floor(cap / 2) : 0;
}

export type OfferableQuote = {
  nightly: { date: string; paise: number }[];
  extraGuestPaise: number;
  petPaise: number;
  advancePercent: number;
};

export type OfferedPrice = {
  percent: number;
  roomPaise: number;
  totalPaise: number;
  advancePaise: number;
  balancePaise: number;
  savedPaise: number;
};

export function applyOffer(quote: OfferableQuote, percent: number, floorPaise: number, peak: boolean): OfferedPrice {
  const pct = peak ? 0 : percent;
  const fullRoom = quote.nightly.reduce((sum, n) => sum + n.paise, 0);
  // Whole rupees per night; never below the floor, and never above the night's own price.
  const roomPaise = quote.nightly.reduce((sum, n) => {
    const offered = Math.round((n.paise * (100 - pct)) / 100 / 100) * 100;
    return sum + Math.min(n.paise, Math.max(floorPaise, offered));
  }, 0);
  const totalPaise = roomPaise + quote.extraGuestPaise + quote.petPaise;
  const advancePaise = advanceOf(totalPaise, quote.advancePercent);
  return {
    percent: roomPaise < fullRoom ? pct : 0,
    roomPaise,
    totalPaise,
    advancePaise,
    balancePaise: totalPaise - advancePaise,
    savedPaise: fullRoom - roomPaise,
  };
}
