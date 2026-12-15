/**
 * Pure rules for the guest-file quote log: which stay a sent message quoted, and when a
 * second record of the same quote is a repeat. No database, no network.
 */

export type QuoteParty = { checkIn: string; checkOut: string; adults: number; children: number; pets: number };

export type QuoteChannel = "whatsapp" | "instagram" | "book_pay";
export type QuoteSender = "owner" | "hermes" | "website";

export type QuoteRecord = QuoteParty & { totalPaise: number; advancePaise: number; sentAt: Date };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const BOOK_LINK = /https:\/\/rajkuthirhomestays\.casa\/rates\?([^\s#]+)/;

/**
 * The stay a sent message quoted, read from the Book & Pay link every quote carries (bookUrlFor in
 * mcp-guest-rules.ts: the guest file's "Put quote in reply" and Hermes's list-price quote). Null when
 * the message has no such link.
 */
export function partyFromQuoteText(text: string): QuoteParty | null {
  const found = BOOK_LINK.exec(text);
  if (!found) return null;
  const q = new URLSearchParams(found[1]);
  const checkIn = q.get("in") ?? "";
  const checkOut = q.get("out") ?? "";
  const count = (key: string) => {
    const raw = q.get(key);
    return raw !== null && /^\d{1,2}$/.test(raw) ? Number(raw) : null;
  };
  const adults = count("adults");
  const children = count("children") ?? 0;
  const pets = count("pets") ?? 0;
  if (!ISO_DATE.test(checkIn) || !ISO_DATE.test(checkOut) || checkOut <= checkIn || !adults) return null;
  return { checkIn, checkOut, adults, children, pets };
}

export const REPEAT_WINDOW_MS = 30 * 60_000;

/** The same stay at the same price, recorded again within half an hour (Hermes's price check, then its message). */
export function isRepeatQuote(last: QuoteRecord | null, next: QuoteRecord): boolean {
  if (!last) return false;
  return (
    last.checkIn === next.checkIn &&
    last.checkOut === next.checkOut &&
    last.adults === next.adults &&
    last.children === next.children &&
    last.pets === next.pets &&
    last.totalPaise === next.totalPaise &&
    last.advancePaise === next.advancePaise &&
    Math.abs(next.sentAt.getTime() - last.sentAt.getTime()) < REPEAT_WINDOW_MS
  );
}
