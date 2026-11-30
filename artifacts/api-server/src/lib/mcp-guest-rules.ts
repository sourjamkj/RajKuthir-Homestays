import { timingSafeEqual } from "node:crypto";

/** The agent's token, compared in constant time. False when HERMES_MCP_TOKEN is unset or short. */
export function guestTokenMatches(authorization: string | undefined, expected = process.env["HERMES_MCP_TOKEN"]?.trim()): boolean {
  if (!expected || expected.length < 24 || !authorization?.startsWith("Bearer ")) return false;
  const given = Buffer.from(authorization.slice("Bearer ".length).trim());
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** The website's Book & Pay with this stay filled in (read by raj-kuthir lib/book-link.ts). */
export function bookUrlFor(party: { checkIn: string; checkOut: string; adults: number; children: number; pets: number }): string {
  const query = new URLSearchParams({
    in: party.checkIn,
    out: party.checkOut,
    adults: String(party.adults),
    children: String(party.children),
    pets: String(party.pets),
  });
  return `https://rajkuthirhomestays.casa/rates?${query.toString()}#rates-book-online`;
}
