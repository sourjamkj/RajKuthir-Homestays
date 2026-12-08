export type HermesCounts = {
  guests: number; handoffs: number; quotes: number; advancePaid: number; converted: number; quoteMatches: number;
};

/** Percentage with one decimal, or null when there is nothing to divide by (never a fake 0 or 100). */
export function pct(n: number, d: number): number | null {
  return d > 0 ? Math.round((n / d) * 1000) / 10 : null;
}

export function hermesRates(c: HermesCounts) {
  return {
    handoffRatePct: pct(c.handoffs, c.guests), // guests who needed the owner / guests who wrote
    quoteToAdvancePct: pct(c.advancePaid, c.quotes),
    quoteToBookingPct: pct(c.converted, c.quotes),
    quoteAccuracyPct: pct(c.quoteMatches, c.converted), // converted bookings whose final total equals the quote
  };
}
