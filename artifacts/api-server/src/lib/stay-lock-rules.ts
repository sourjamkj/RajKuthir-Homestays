import { createHash, randomBytes } from "node:crypto";

/**
 * The stay page's lock (owner, 28 Dec 2026: the private link alone "is flawed"; "If Tap, no details needed; if
 * forwarded, enter details to login"; "I don't need One-time Code involvement in anyway"). Each phone gets in once:
 * - the tap: the guest sends a ready WhatsApp message, and the reply to the booking's own number has a button that opens the page;
 * - or the booking ID and mobile number, typed.
 * Accepted by the owner: someone who holds the link and knows both details gets in. Pure.
 */
export const STAY_COOKIE = "rk_stay";

/** A secret for one phone (its cookie) or one button (its link). Only the hash is stored, so the table opens nobody's page. */
export const newSecret = () => randomBytes(24).toString("base64url");
export const secretHash = (secret: string) => createHash("sha256").update(secret).digest("hex");

export function secretFrom(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32}$/.test(value) ? value : null;
}

/** The ready message behind the page's WhatsApp button (StayLock.tsx sends exactly this). */
export const isStayTap = (text: string | null) => /^\s*open my stay page\s*[.!]?\s*$/i.test(text ?? "");

/** The cookie lives until the 11 am check-out, like the page itself. */
export const cookieMaxAge = (checkOut: string, now: Date) => Math.max(0, Date.parse(`${checkOut}T11:00:00+05:30`) - now.getTime());
