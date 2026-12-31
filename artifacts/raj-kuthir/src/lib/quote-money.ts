/**
 * What the booking screens may conclude from the server's price. ₹0 is a real price
 * (a free collaborator code): test money with !== undefined or === 0, never for truth.
 */
type Quote = { available?: boolean; totalPaise?: number; advancePaise?: number };

export const isPriced = <Q extends Quote>(quote: Q | null): quote is Q & { totalPaise: number; advancePaise: number } =>
  Boolean(quote?.available) && quote?.totalPaise !== undefined && quote.advancePaise !== undefined;

export const isFreeStay = (quote: Quote | null): boolean => isPriced(quote) && quote.totalPaise === 0;

export const payButtonLabel = (quote: { totalPaise: number }, advance: string): string =>
  quote.totalPaise === 0 ? 'Confirm your free stay' : `Hold dates & pay ${advance}`;
