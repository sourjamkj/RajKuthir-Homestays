/**
 * Moving an accepted Instagram creator to the WhatsApp booking desk (owner, 27 Dec 2026: "if needed they can
 * be transfered to whtsapp chat"). Only after a recorded acceptance; negotiation stays on Instagram.
 *
 * The creator gets a wa.me link to the booking desk with a prefilled message that carries a one-time reference.
 * Their first message from that link ties the WhatsApp number to the deal, so they repeat nothing. The
 * reference is random (16 characters), works for one phone only and lapses after 30 days, so a stranger
 * can't claim someone else's deal. Pure.
 */
import { randomBytes } from "node:crypto";
import { BUSINESS } from "./invoice-rules.ts";

/** The booking desk's WhatsApp number, digits only. Never the host's own number. */
export const DESK_WA_DIGITS = BUSINESS.whatsapp.replace(/\D/g, "");

export const HANDOFF_TTL_DAYS = 30;

export function newHandoffToken(): string {
  return randomBytes(12).toString("base64url");
}

const REF_RE = /\bRKC-([A-Za-z0-9_-]{16})(?![A-Za-z0-9_-])/;

/** The reference a creator's WhatsApp message carries, if any. */
export function handoffTokenIn(text: string | null | undefined): string | null {
  return text?.match(REF_RE)?.[1] ?? null;
}

/** The link that opens the booking desk chat with the reference already typed. No apostrophes: they stay unescaped. */
export function deskLink(token: string, handle: string | null): string {
  const text = `Hello Raj Kuthir, this is ${handle ?? "a creator"} for my creator stay. Ref RKC-${token}`;
  return `https://wa.me/${DESK_WA_DIGITS}?text=${encodeURIComponent(text)}`;
}

/** Instagram's link filter keeps this one link and no other wa.me link. */
export const DESK_LINK_RE = new RegExp(`https://wa\\.me/${DESK_WA_DIGITS}\\?text=[A-Za-z0-9%._~-]+`, "g");

/** Added to the acceptance on Instagram. */
export function deskInvite(link: string): string {
  return `To make booking easy, you can continue on WhatsApp with our booking desk. Tap this link and send the message that opens: ${link}`;
}

/** The handover on Instagram once they've accepted and asked for a call: the desk link, never the host's number. */
export function deskHandover(link: string): string {
  return `Our host, Sourja, will take it from here. Tap this link to continue on WhatsApp with our booking desk, and Sourja can call you from there: ${link}`;
}

export type HandoffRow = { phone: string | null; createdAt: Date };
export type ClaimResult = "claimed" | "already_yours" | "taken" | "expired";

/** The deal's latest reference to give again, or null to make a new one (a new acceptance, or it has lapsed). */
export function reusableReference(latest: { token: string; createdAt: Date } | null, fresh: boolean, now: Date): string | null {
  if (fresh || !latest) return null;
  return now.getTime() - latest.createdAt.getTime() > HANDOFF_TTL_DAYS * 86_400_000 ? null : latest.token;
}

/** Whether this phone may tie itself to the deal behind the reference. */
export function claimOutcome(row: HandoffRow, phone: string, now: Date): ClaimResult {
  if (now.getTime() - row.createdAt.getTime() > HANDOFF_TTL_DAYS * 86_400_000) return "expired";
  if (!row.phone) return "claimed";
  return row.phone === phone ? "already_yours" : "taken";
}

/** The desk's first message on WhatsApp. */
export function deskWelcome(input: { handle: string | null; nights: number | null; guests: number | null; codeFollows: boolean; codeSent?: string | null }): string {
  const stay = input.nights ? `${input.nights} nights, any number of guests` : "your creator stay";
  const next = input.codeFollows
    ? "Your booking code and the booking steps are in the next message."
    : input.codeSent
      ? `Your booking code is ${input.codeSent}, as sent on Instagram. Ask us here if anything about booking is unclear.`
      : "Sourja is reviewing it now, and your booking code will come here in this chat.";
  const call = input.codeFollows || input.codeSent ? "Our host, Sourja, now has your number and can call you to talk it through." : "Sourja now has your number too and can call you to talk it through.";
  return `Hi ${input.handle ?? "there"}, welcome to the Raj Kuthir booking desk! We have your creator stay from Instagram: ${stay}. ${next} ${call}`;
}
