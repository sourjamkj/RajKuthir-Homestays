/**
 * What to do when Meta refuses (or may not have received) a scheduled WhatsApp send.
 * Pure: no database, no network. Automatic retry and the circuit breaker are
 * switched on with WHATSAPP_AUTO_RETRY=on; off, every failure stays final and
 * alerts the owner, as before.
 */

export type FailureAction =
  /** Safe to try again: Meta did not accept it. */
  | { kind: "retry"; delayMs: number; why: string }
  /** Meta may have it already. Never resend automatically; a person checks the chat. */
  | { kind: "unknown"; why: string }
  /** Final. The text says what the owner can do. */
  | { kind: "stop"; why: string }
  /** Final for this message, and everything on the same template (or everything) is held for a while. */
  | { kind: "circuit"; scope: "kind" | "global"; holdMs: number; why: string };

export const MAX_AUTO_ATTEMPTS = 6;

/** The owner moves an unsent message: strictly in the future, and not after the stay ends (check-out day, IST). */
export function validateReschedule(sendAfter: unknown, now: Date, checkOut: string | null): { ok: true; at: Date } | { ok: false; error: string } {
  const at = typeof sendAfter === "string" ? new Date(sendAfter) : null;
  if (!at || Number.isNaN(at.getTime())) return { ok: false, error: "Pick a valid date and time." };
  if (at.getTime() < now.getTime() + 60_000) return { ok: false, error: "Pick a time in the future." };
  if (checkOut) {
    const end = new Date(`${checkOut}T23:59:00+05:30`);
    if (at.getTime() > end.getTime()) return { ok: false, error: "That is after the stay ends." };
  }
  return { ok: true, at };
}

/**
 * The owner edits the template variables of an unsent message. Same count as queued, no links
 * (guests never get raw links), no line breaks (Meta rejects them in a variable), sensible length.
 */
export function validateParams(next: unknown, current: string[]): { ok: true; params: string[] } | { ok: false; error: string } {
  if (!Array.isArray(next) || next.length !== current.length || next.some((v) => typeof v !== "string")) {
    return { ok: false, error: `Send exactly ${current.length} text value(s).` };
  }
  for (const v of next as string[]) {
    if (!v.trim() || v.length > 600) return { ok: false, error: "Each value must be 1 to 600 characters." };
    if (/[\r\n\t]/.test(v)) return { ok: false, error: "No line breaks in a value." };
    if (/https?:\/\/|www\./i.test(v)) return { ok: false, error: "No links: guests get buttons, not raw links." };
  }
  return { ok: true, params: next as string[] };
}

/** The preview the owner sees, with each changed value swapped in. */
export function previewWith(preview: string, before: string[], after: string[]): string {
  return before.reduce((text, old, i) => (old !== after[i] && old ? text.split(old).join(after[i]!) : text), preview);
}
/**
 * Telegram buttons on a failed-send alert. Callback data `wm:<r|c|m>:<uuid>` is 40 bytes (limit 64).
 * A message Meta accepted but failed to deliver can only be retried; one that never left can also be
 * cancelled or marked as sent by hand.
 */
export function outboxButtons(id: string, deliveryFailed: boolean): Array<Array<[label: string, data: string]>> {
  return deliveryFailed
    ? [[["Retry", `wm:r:${id}`]]]
    : [[["Retry", `wm:r:${id}`], ["Cancel", `wm:c:${id}`]], [["I sent it myself", `wm:m:${id}`]]];
}
const MINUTE = 60_000;

/** 1, 2, 4, 8, 16, 32 minutes. */
export function backoffMs(attempts: number): number {
  return Math.min(2 ** Math.max(attempts, 0), 32) * MINUTE;
}

export function autoRetryOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["WHATSAPP_AUTO_RETRY"]?.trim().toLowerCase() === "on";
}

const TEMPLATE_CODES = new Set([132000, 132001, 132005, 132007, 132012, 132015, 132016]);
const GLOBAL_CODES = new Set([0, 190, 131005, 131031]);
const RETRY_CODES = new Set([1, 2, 4, 130429, 131000, 131056, 80007]);
const UNREACHABLE_CODES = new Set([131026, 131021, 131030]);

/** Meta accepted the send, then reported a passing failure ("Something went wrong", throttling): worth one more try. */
export function isTransientDeliveryFailure(errorCode: string | null | undefined): boolean {
  const code = Number(errorCode);
  return Number.isInteger(code) && code !== 131049 && RETRY_CODES.has(code);
}

export function classifyFailure(
  outcome: { error: string; retryable: boolean; unknownOutcome?: boolean; code?: number },
  attempts: number,
): FailureAction {
  const { code } = outcome;
  if (outcome.unknownOutcome) {
    return { kind: "unknown", why: `Outcome unknown: ${outcome.error}. Check the chat, then Retry or Mark sent.` };
  }
  if (code !== undefined && TEMPLATE_CODES.has(code)) {
    return { kind: "circuit", scope: "kind", holdMs: 30 * MINUTE, why: `Template problem at Meta (code ${code}): ${outcome.error}` };
  }
  if (code !== undefined && GLOBAL_CODES.has(code)) {
    return { kind: "circuit", scope: "global", holdMs: 30 * MINUTE, why: `WhatsApp account or token problem (code ${code}): ${outcome.error}` };
  }
  if (code !== undefined && UNREACHABLE_CODES.has(code)) {
    return { kind: "stop", why: `Guest unreachable on WhatsApp (code ${code}): ${outcome.error}` };
  }
  if (code === 131049) {
    return attempts >= 1
      ? { kind: "stop", why: `Meta limits marketing sends to this guest (131049): ${outcome.error}` }
      : { kind: "retry", delayMs: 24 * 60 * MINUTE, why: "Meta ecosystem limit, one retry tomorrow" };
  }
  if ((code !== undefined && RETRY_CODES.has(code)) || (code === undefined && outcome.retryable)) {
    return attempts + 1 >= MAX_AUTO_ATTEMPTS
      ? { kind: "stop", why: `Gave up after ${MAX_AUTO_ATTEMPTS} tries: ${outcome.error}` }
      : { kind: "retry", delayMs: backoffMs(attempts), why: outcome.error };
  }
  return { kind: "stop", why: outcome.error };
}

/**
 * A confirmation or balance PDF refused for a missing booking detail ("Not sent: Add the total…")
 * goes again by itself once that detail is filled in (Sourja, 21 Dec 2026: Subhashis's confirmation
 * stayed failed after his total was added). `problemNow` is what still stops the PDF, or null.
 */
export function retryWhenFixed(error: string | null, problemNow: string | null): boolean {
  return !!error && error.startsWith("Not sent: Add ") && problemNow === null;
}

/** The owner's alert for a failed guest message: who, which booking, and why, in plain words. */
export function failedMessageAlert(m: {
  label: string;
  phone: string;
  guestName: string | null;
  reference: string | null;
  error: string | null;
}): { title: string; body: string } {
  const who = m.guestName?.trim() || `+${m.phone}`;
  const ref = m.reference ? ` (${m.reference})` : "";
  const why = (m.error ?? "").replace(/^Not sent:\s*/, "").slice(0, 160);
  const fix = m.error?.startsWith("Not sent: Add ")
    ? " Fill that in and it goes by itself."
    : "";
  return {
    title: `🔴 ${m.label} to ${who} did not go out`,
    body: `${who}${ref}${why ? `: ${why}` : ""}${fix}`,
  };
}

/** What each guest message kind is called in the console and in alerts. */
export const KIND_LABELS: Record<string, string> = {
  booking_confirmed: "Confirmation PDF",
  checkin_reminder: "Arrival reminder",
  checkin_welcome: "Check-in welcome",
  checkout_today: "Checkout reminder",
  review_request: "Review request",
  verification_reminder: "ID reminder",
  booking_received: "Booking received",
  checkin_deposit: "Deposit request",
  deposit_refunded: "Deposit refunded",
  balance_due: "Balance reminder",
  enquiry_quote: "Quote",
};

const FIRST_KINDS = ["booking_received", "booking_confirmed"];

/**
 * The order a drain sends in: a stay's first messages before anything else, then oldest first. An OTA guest's
 * ID request is queued at booking and waits for the number, so by send_after alone it would arrive before the
 * confirmation that introduces it (Sanjeeb Kumar Paul, 22 Dec 2026).
 */
export function sendOrder<T extends { kind: string; sendAfter: Date }>(messages: T[]): T[] {
  const rank = (kind: string) => (FIRST_KINDS.includes(kind) ? FIRST_KINDS.indexOf(kind) : FIRST_KINDS.length);
  return [...messages].sort((a, b) => rank(a.kind) - rank(b.kind) || a.sendAfter.getTime() - b.sendAfter.getTime());
}
