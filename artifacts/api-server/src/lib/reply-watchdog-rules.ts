/**
 * The last line of defence behind Hermes: a guest message that got no answer within a couple of minutes.
 * Pure rules; reply-watchdog.ts reads the chats and acts. Owner's words, 21 Dec 2026: "make sure guest is never unanswered".
 */
import { HERMES_ERROR_HANDOFF_TEXT } from "./ai-retry-rules.ts";

/** A normal Hermes turn takes seconds; one with a model switch can take about a minute. */
export const WATCHDOG_AFTER_MS = 2 * 60_000;
/** Older than a day the WhatsApp chat window is closed and the retry queue gives up anyway. */
export const WATCHDOG_WINDOW_MS = 24 * 60 * 60_000;
/** A holding line hours late reads oddly (e.g. the first run after a deploy): past this, only the alert and retry. */
export const HOLDING_MAX_MS = 15 * 60_000;

/** What the guest got after their latest message: nothing, only the polite hand-off line, or a real answer. */
export type ReplyAfter = "none" | "handoff" | "answered";

export function replyAfter(outbound: Array<{ msgType: string; text: string | null }>): ReplyAfter {
  if (outbound.some((m) => m.msgType !== "template" && (m.text ?? "").trim() && (m.text ?? "").trim() !== HERMES_ERROR_HANDOFF_TEXT)) {
    return "answered";
  }
  return outbound.length ? "handoff" : "none";
}

/** The fixed holding reply is on unless REPLY_WATCHDOG_HOLDING=off (both channels). */
export const holdingReplyOn = (env: Record<string, string | undefined> = process.env): boolean =>
  env["REPLY_WATCHDOG_HOLDING"]?.trim().toLowerCase() !== "off";

export type WatchdogStep = { alert: true; holding: boolean; retry: boolean } | null;

/**
 * Null when the chat is fine or not the assistant's to answer. Otherwise, the same on WhatsApp and Instagram (one brain,
 * owner's rule): always alert the owner, send the fixed holding line only when the guest got nothing at all (never
 * twice), and queue an AI retry. Both channels allow free replies for 24 hours after the guest's message.
 */
export function watchdogStep(input: {
  channel: "whatsapp" | "instagram";
  lastInboundAt: Date;
  after: ReplyAfter;
  now: Date;
  holdingOn: boolean;
}): WatchdogStep {
  const age = input.now.getTime() - input.lastInboundAt.getTime();
  if (age < WATCHDOG_AFTER_MS || age >= WATCHDOG_WINDOW_MS) return null;
  if (input.after === "answered") return null;
  return { alert: true, holding: input.holdingOn && input.after === "none" && age < HOLDING_MAX_MS, retry: true };
}

/** The red Telegram alert's title; the body is handoffTelegramBody, so the owner can answer by replying to it. */
export function unansweredTitle(channel: "whatsapp" | "instagram", minutes: number, held: boolean): string {
  const where = channel === "instagram" ? "Instagram" : "WhatsApp";
  return `🔴 Guest unanswered on ${where} for ${Math.max(1, Math.round(minutes))} min${held ? " (holding reply sent)" : ""}`;
}

/** One alert per guest message, however often the watchdog runs or the server restarts. */
export const unansweredDedupeKey = (channel: "whatsapp" | "instagram", messageId: string): string => `no-reply:${channel}:${messageId}`;

/** Meta's "Business eligibility payment issue": the WhatsApp prepaid balance or payment method can't pay for messages. */
export const isWhatsappPaymentError = (status: string, errorCode: string | undefined): boolean =>
  status === "failed" && String(errorCode ?? "").trim() === "131042";

export function whatsappPaymentAlert(now: Date) {
  return {
    title: "🔴 WhatsApp messages are failing: top up the balance",
    body: "Meta refused a WhatsApp message for a payment problem (code 131042), usually an empty prepaid balance. Guest messages like ID reminders and deposit requests stop until you add money in Meta Business Suite > Billing & payments.",
    dedupeKey: `wa-payment-issue:${now.toISOString().slice(0, 13)}`,
  };
}
