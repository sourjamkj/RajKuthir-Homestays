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
