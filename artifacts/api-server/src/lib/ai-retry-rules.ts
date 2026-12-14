/**
 * Pure scheduling and safety rules for the durable AI retry queue (`ai-retry-queue.ts`).
 * No DB or network access so unit tests run standalone.
 */

export type AiRetryKind = "wa_forward" | "wa_flow_forward" | "wa_error_retry" | "ig_reply";
export type AiRetryStatus = "inflight" | "pending" | "completed" | "dropped";

export const MAX_RETRY_AGE_MS = 24 * 60 * 60 * 1000;
export const INFLIGHT_TIMEOUT_MS = 3 * 60 * 1000;
/** Each replay is a full model turn; stop after this many so a turn that never completes cannot loop for 24 h. */
export const MAX_ATTEMPTS = 8;

const BACKOFF_STEPS_MS = [
  30_000,
  60_000,
  2 * 60_000,
  5 * 60_000,
  10 * 60_000,
  15 * 60_000,
  30 * 60_000,
];

/** Bounded exponential backoff: starts at 30s and caps at 30m to align with provider cooldowns. */
export function nextRetryDelayMs(attempts: number): number {
  const idx = Math.max(0, Math.min(BACKOFF_STEPS_MS.length - 1, Math.floor(attempts)));
  return BACKOFF_STEPS_MS[idx]!;
}

export function aiRetryDedupeKey(kind: AiRetryKind, targetId: string): string {
  return `${kind}:${targetId}`;
}

export const HERMES_ERROR_HANDOFF_TEXT =
  "Sorry, I couldn't reply just now. Our host Sourja will get back to you shortly, or you can call him on +91 62903 99165.";

/** True when an outbound text is a real agent/host reply rather than Hermes's error fallback notice. */
export function isSubstantiveOutboundReply(text: string | null | undefined): boolean {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return false;
  return trimmed !== HERMES_ERROR_HANDOFF_TEXT;
}

export type DropCheckInput = {
  conversationState: string | null;
  hasSubstantiveReplyAfter: boolean;
  lastInboundAt: Date | null;
  createdAt: Date;
  attempts?: number;
  now?: Date;
};

/** Wait before a replayed item is checked again: never shorter than the in-flight window, grows with attempts. */
export function replayDelayMs(attempts: number): number {
  return Math.max(INFLIGHT_TIMEOUT_MS, nextRetryDelayMs(attempts));
}

/**
 * A WhatsApp forward Hermes refused or could not be reached for, closed because Hermes has since
 * answered a newer message: Hermes never saw it, so the owner must. A timeout is left out (Hermes
 * may have it), and so is an AI error turn (Hermes already sent the owner a handoff alert for it).
 */
export function missedByHermes(row: { kind: string; status: string; lastError: string | null }): boolean {
  if (row.kind !== "wa_forward" && row.kind !== "wa_flow_forward") return false;
  if (row.status !== "pending" || !row.lastError) return false;
  return !/timeout|timed out|aborted/i.test(row.lastError);
}

/** Returns a drop reason when a queued AI activity must NOT be replayed, else null. */
export function retryDropReason(input: DropCheckInput): "human_owned" | "already_replied" | "window_expired" | "too_many_attempts" | null {
  if (input.conversationState === "human") return "human_owned";
  if (input.hasSubstantiveReplyAfter) return "already_replied";
  if ((input.attempts ?? 0) >= MAX_ATTEMPTS) return "too_many_attempts";
  const nowMs = (input.now ?? new Date()).getTime();
  if (nowMs - input.createdAt.getTime() >= MAX_RETRY_AGE_MS) return "window_expired";
  if (input.lastInboundAt && nowMs - input.lastInboundAt.getTime() >= MAX_RETRY_AGE_MS) return "window_expired";
  return null;
}

/** Builds a minimal Meta-compatible WhatsApp text webhook envelope for replaying a stored inbound message. */
export function buildWaReplayWebhookBody(input: {
  phoneNumberId: string;
  phone: string;
  waId: string;
  timestampSec: number;
  bodyText: string;
  rawPayload?: Record<string, unknown> | null;
}): Record<string, unknown> {
  const message: Record<string, unknown> =
    input.rawPayload && typeof input.rawPayload === "object" && input.rawPayload["id"]
      ? input.rawPayload
      : {
          from: input.phone,
          id: input.waId,
          timestamp: String(Math.floor(input.timestampSec)),
          type: "text",
          text: { body: input.bodyText },
        };
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "replay",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: input.phoneNumberId,
                phone_number_id: input.phoneNumberId,
              },
              contacts: [{ wa_id: input.phone }],
              messages: [message],
            },
          },
        ],
      },
    ],
  };
}

const FORWARD_LIMIT = 30;
const FORWARD_WINDOW_MS = 60 * 60_000;
const forwardLog = new Map<string, number[]>();

/** Per-phone cap on messages sent to the AI (a bot or loop can't run up the bill); false = hand to the owner. */
export function allowAiForward(phone: string, now = Date.now()): boolean {
  const recent = (forwardLog.get(phone) ?? []).filter((t) => now - t < FORWARD_WINDOW_MS);
  if (recent.length >= FORWARD_LIMIT) {
    forwardLog.set(phone, recent);
    return false;
  }
  forwardLog.set(phone, [...recent, now]);
  return true;
}
