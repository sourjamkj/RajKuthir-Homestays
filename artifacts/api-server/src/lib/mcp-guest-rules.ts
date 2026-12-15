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

/** Instagram holds also go to the guest's WhatsApp (IG_WHATSAPP_HANDOFF=on). Off by default: it is a new outward message. */
export function igWhatsappHandoffOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["IG_WHATSAPP_HANDOFF"]?.trim().toLowerCase() === "on";
}

/** What Hermes is told after the WhatsApp hand-off, so the Instagram reply never claims a message that did not go. */
export function igWhatsappHandoffResult(sentByApi: boolean, phone: string): { sent: boolean; note: string } {
  if (!sentByApi) return { sent: false, note: "Nothing was sent on WhatsApp. Do not mention WhatsApp; carry on here on Instagram." };
  const last4 = phone.replace(/\D/g, "").slice(-4);
  return {
    sent: true,
    note: `The quote and payment details also went to the guest's WhatsApp (number ending ${last4}). Tell them warmly that we will continue the booking on WhatsApp, where they can reply, and still share the payUrl here.`,
  };
}
