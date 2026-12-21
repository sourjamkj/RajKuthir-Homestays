/**
 * Durable Postgres queue for AI-dependent guest activities (WhatsApp forwards,
 * WhatsApp Flow forwards, failed Hermes AI turns, and Instagram auto-replies).
 * Ensures zero messages are lost during Hermes deploys, restarts, or AI API outages,
 * and resumes automatically as soon as an AI engine responds again.
 */

import { createHmac } from "node:crypto";
import { pool } from "@workspace/db";
import {
  aiRetryDedupeKey,
  buildWaReplayWebhookBody,
  HERMES_ERROR_HANDOFF_TEXT,
  INFLIGHT_TIMEOUT_MS,
  isSubstantiveOutboundReply,
  missedByHermes,
  nextRetryDelayMs,
  replayDelayMs,
  retryDropReason,
  type AiRetryKind,
  type AiRetryStatus,
} from "./ai-retry-rules";
import { logger } from "./logger";
import { missedMessageAlert } from "./owner-alert-rules";
import { notifyOwner } from "./owner-alerts";
import { hermesGuestThreadsOn, hermesInstagramClaudeFailoverOn, hermesInstagramSharedOn, hermesNemotronOn } from "./owner-settings-state";
import { lastOwnerMessageSql } from "./wa-takeover-rules";
import { emitWaInboxEvent } from "./wa-events";

const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS ai_retry_queue (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL,
  dedupe_key    text UNIQUE NOT NULL,
  target_key    text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'pending',
  attempts      int NOT NULL DEFAULT 0,
  last_error    text,
  next_retry_at timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_retry_due_idx ON ai_retry_queue (status, next_retry_at);
CREATE INDEX IF NOT EXISTS ai_retry_target_idx ON ai_retry_queue (target_key, status);
`;

let migrated = false;
let draining = false;

export async function ensureAiRetryQueueTable(): Promise<void> {
  if (migrated) return;
  await pool.query(MIGRATION_SQL);
  migrated = true;
}

type QueueRow = {
  id: string;
  kind: AiRetryKind;
  dedupe_key: string;
  target_key: string;
  payload: Record<string, unknown>;
  status: AiRetryStatus;
  attempts: number;
  last_error: string | null;
  created_at: Date;
};

/** Inserts or refreshes a queued AI activity without losing payload on duplicate events. */
export async function enqueueAiRetry(input: {
  kind: AiRetryKind;
  dedupeKey: string;
  targetKey: string;
  payload: Record<string, unknown>;
  status?: "inflight" | "pending";
  delayMs?: number;
  lastError?: string | null;
}): Promise<void> {
  await ensureAiRetryQueueTable();
  const status = input.status ?? "pending";
  const delayMs = Math.max(0, input.delayMs ?? (status === "inflight" ? INFLIGHT_TIMEOUT_MS : 30_000));
  await pool.query(
    `INSERT INTO ai_retry_queue (kind, dedupe_key, target_key, payload, status, attempts, last_error, next_retry_at)
     VALUES ($1, $2, $3, $4, $5, 0, $6, now() + ($7 * interval '1 millisecond'))
     ON CONFLICT (dedupe_key) DO UPDATE
       SET kind = EXCLUDED.kind,
           target_key = EXCLUDED.target_key,
           payload = EXCLUDED.payload,
           status = EXCLUDED.status,
           last_error = COALESCE(EXCLUDED.last_error, ai_retry_queue.last_error),
           next_retry_at = EXCLUDED.next_retry_at,
           updated_at = now()`,
    [
      input.kind,
      input.dedupeKey,
      input.targetKey,
      JSON.stringify(input.payload),
      status,
      input.lastError ?? null,
      delayMs,
    ],
  );
  if (input.kind !== "ig_reply") emitWaInboxEvent("queue", input.targetKey);
}

/** Moves a failed live forward from inflight to pending so the 2-min worker retries it quickly. */
export async function demoteInflightToPending(dedupeKey: string, lastError: string): Promise<void> {
  await ensureAiRetryQueueTable();
  await pool.query(
    `UPDATE ai_retry_queue
        SET status = 'pending',
            last_error = $2,
            next_retry_at = now() + interval '30 seconds',
            updated_at = now()
      WHERE dedupe_key = $1 AND status IN ('inflight', 'pending')`,
    [dedupeKey, lastError.slice(0, 500)],
  );
  emitWaInboxEvent("queue");
}

/** Marks active retries for a phone/igsid completed and kicks recovery drain when live traffic succeeds. */
export async function completeAiRetriesForTarget(targetKey: string, triggerDrain = true, alertMissed = true): Promise<void> {
  try {
    await ensureAiRetryQueueTable();
    const { rows } = await pool.query<{ kind: string; status: string; last_error: string | null }>(
      `WITH prev AS (
         SELECT id, kind, status, last_error FROM ai_retry_queue
          WHERE target_key = $1 AND status IN ('inflight', 'pending') FOR UPDATE)
       UPDATE ai_retry_queue q SET status = 'completed', updated_at = now()
         FROM prev WHERE q.id = prev.id
       RETURNING prev.kind, prev.status, prev.last_error`,
      [targetKey],
    );
    if (alertMissed && rows.some((r) => missedByHermes({ kind: r.kind, status: r.status, lastError: r.last_error }))) {
      alertMissedMessage(targetKey);
    }
    emitWaInboxEvent("queue", targetKey);
    if (triggerDrain) void drainAiRetryQueue().catch(() => undefined);
  } catch (error) {
    logger.warn({ err: error, targetKey }, "Could not mark AI retries completed");
  }
}

export async function completeAiRetryByKey(dedupeKey: string, triggerDrain = true): Promise<void> {
  try {
    await ensureAiRetryQueueTable();
    await pool.query(
      `UPDATE ai_retry_queue
          SET status = 'completed', updated_at = now()
        WHERE dedupe_key = $1 AND status IN ('inflight', 'pending')`,
      [dedupeKey],
    );
    if (triggerDrain) void drainAiRetryQueue().catch(() => undefined);
  } catch (error) {
    logger.warn({ err: error, dedupeKey }, "Could not mark AI retry item completed");
  }
}

/** Queues all unanswered inbound WhatsApp messages for a phone when Hermes reported an AI error handoff. */
/**
 * Owner's Resume (console, Telegram or a held-message card): Hermes answers everything the guest asked that is still open,
 * in one message, knowing what our host said meanwhile (Hermes never saw the host's replies).
 */
export async function queueWaResumeReply(phone: string): Promise<void> {
  const { waCaseLines } = await import("./guest-case-file");
  const { formatCaseFile, HANDBACK_NOTE } = await import("./guest-case-file-rules");
  const lines = await waCaseLines(phone).catch(() => []);
  const context = `[${HANDBACK_NOTE}]\n${formatCaseFile({ stay: null, lines, includeChat: true })}`;
  await queueWaErrorRetry(phone, "owner_resumed", { delayMs: 0, context });
  void drainAiRetryQueue().catch(() => undefined);
}

let returningWa = false;

/**
 * With guest threads on: a WhatsApp chat the owner stopped replying to goes back to Hermes an hour after his last
 * message (Sourja, 14 Dec 2026: "I stop replying and AI should be taking over"), and Hermes answers what is still
 * open, knowing what he said. Owner messages from the console, templates or the WhatsApp app all count.
 */
export async function returnIdleWaChats(): Promise<number> {
  if (!hermesGuestThreadsOn() || returningWa) return 0;
  returningWa = true;
  try {
    const { rows } = await pool.query<{ phone: string }>(
      `UPDATE wa_conversations c SET state = 'bot', updated_at = now()
        WHERE c.state = 'human' AND COALESCE(${lastOwnerMessageSql("c.phone")}, c.updated_at) < now() - interval '1 hour'
        RETURNING c.phone`,
    );
    for (const { phone } of rows) {
      emitWaInboxEvent("conversation", phone);
      await queueWaResumeReply(phone).catch(() => undefined);
    }
    if (rows.length) logger.info({ count: rows.length }, "WhatsApp chats returned to Hermes after the owner's hour");
    return rows.length;
  } finally {
    returningWa = false;
  }
}

export async function queueWaErrorRetry(
  phone: string,
  lastError = "hermes_ai_error",
  options: { delayMs?: number; context?: string } = {},
): Promise<void> {
  await ensureAiRetryQueueTable();
  const { rows } = await pool.query<{
    wa_id: string;
    direction: string;
    body_text: string | null;
    payload: Record<string, unknown> | null;
    created_at: Date;
  }>(
    `SELECT wa_id, direction, body_text, payload, created_at
       FROM wa_inbound_messages
      WHERE phone = $1
      ORDER BY created_at DESC
      LIMIT 20`,
    [phone],
  );
  const unanswered: typeof rows = [];
  for (const r of rows) {
    if (r.direction === "outbound" && isSubstantiveOutboundReply(r.body_text)) break;
    if (r.direction === "inbound") unanswered.push(r);
  }
  const latest = unanswered[0];
  if (!latest) return;
  const combinedText = unanswered
    .slice(0, 5)
    .reverse()
    .map((r) => (r.body_text ?? "").trim())
    .filter(Boolean)
    .join("\n");

  // Close stale inflight markers for this phone so the single error-retry entry owns recovery.
  await pool.query(
    `UPDATE ai_retry_queue
        SET status = 'completed', updated_at = now()
      WHERE target_key = $1 AND status = 'inflight'`,
    [phone],
  );

  const phoneNumberId = process.env["WHATSAPP_PHONE_NUMBER_ID"]?.trim() ?? "";
  if (!phoneNumberId) return;
  const rawPayload =
    unanswered.length === 1 && !options.context
      ? latest.payload
      : undefined;
  const replayText = combinedText || (latest.body_text ?? "");
  const body = buildWaReplayWebhookBody({
    phoneNumberId,
    phone,
    waId: latest.wa_id,
    timestampSec: Math.floor(latest.created_at.getTime() / 1000),
    bodyText: options.context ? `${options.context}\n\nThe guest's open messages:\n${replayText}` : replayText,
    rawPayload,
  });

  await enqueueAiRetry({
    kind: "wa_error_retry",
    dedupeKey: aiRetryDedupeKey("wa_error_retry", phone),
    targetKey: phone,
    payload: { phone, waId: latest.wa_id, body },
    status: "pending",
    delayMs: options.delayMs ?? 2 * 60_000,
    lastError,
  });
}

export type AiEngineProbe = {
  configured: boolean;
  nemotronUp: boolean;
  claudeUp: boolean;
};

async function pingHermesModel(base: string, key: string, model: string): Promise<boolean> {
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        max_tokens: 4,
        messages: [{ role: "user", content: "Reply OK" }],
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
    const text = data.choices?.[0]?.message?.content;
    return typeof text === "string" && text.trim().length > 0;
  } catch {
    return false;
  }
}

const PROBE_TTL_MS = 5 * 60_000;
let probeCache: { at: number; value: AiEngineProbe } | null = null;

/**
 * Silently probes Hermes api_server models so queued turns only replay once an engine is actually up.
 * The "hermes-agent" probe is a full Claude agent turn (system prompt + tools), so the result is
 * reused for 5 minutes instead of being paid for on every 2-minute tick.
 */
export async function probeAiEngines(): Promise<AiEngineProbe> {
  if (probeCache && Date.now() - probeCache.at < PROBE_TTL_MS) return probeCache.value;
  const value = await probeAiEnginesNow();
  probeCache = { at: Date.now(), value };
  return value;
}

async function probeAiEnginesNow(): Promise<AiEngineProbe> {
  const base = process.env["HERMES_API_URL"]?.trim();
  const key = process.env["HERMES_API_KEY"]?.trim();
  if (!base || !key) {
    return { configured: false, nemotronUp: false, claudeUp: false };
  }
  const [nemotronUp, claudeUp] = await Promise.all([
    pingHermesModel(base, key, "ig-nemotron"),
    pingHermesModel(base, key, "hermes-agent"),
  ]);
  return { configured: true, nemotronUp, claudeUp };
}

async function markQueueState(id: string, status: AiRetryStatus, errorText?: string | null): Promise<void> {
  await pool.query(
    `UPDATE ai_retry_queue
        SET status = $2,
            last_error = COALESCE($3, last_error),
            updated_at = now()
      WHERE id = $1`,
    [id, status, errorText ? errorText.slice(0, 500) : null],
  );
}

async function deferQueueItem(row: QueueRow, errorText: string): Promise<void> {
  const nextAttempts = row.attempts + 1;
  const delayMs = nextRetryDelayMs(nextAttempts);
  await pool.query(
    `UPDATE ai_retry_queue
        SET status = 'pending',
            attempts = $2,
            last_error = $3,
            next_retry_at = now() + ($4 * interval '1 millisecond'),
            updated_at = now()
      WHERE id = $1`,
    [row.id, nextAttempts, errorText.slice(0, 500), delayMs],
  );
}

function alertMissedMessage(phone: string): void {
  void notifyOwner({ event: "guest_wants_host", ...missedMessageAlert({ phone, now: new Date() }), href: "/admin/whatsapp" }).catch(() => undefined);
}

function giveUpAlert(row: QueueRow, drop: string): void {
  if (drop === "already_replied" && missedByHermes({ kind: row.kind, status: row.status, lastError: row.last_error })) {
    alertMissedMessage(row.target_key);
    return;
  }
  if (drop !== "too_many_attempts") return;
  void notifyOwner({
    event: "guest_wants_host",
    title: "AI could not answer a guest",
    body: "A guest message was retried several times without a reply, so automatic retries stopped. Please answer it yourself.",
    dedupeKey: `ai-retry-gave-up:${row.id}`,
    href: row.kind === "ig_reply" ? "/admin/instagram" : "/admin/whatsapp",
  }).catch(() => undefined);
}

async function hasSubstantiveWaReplyAfter(phone: string, after: Date): Promise<boolean> {
  const { rows } = await pool.query<{ body_text: string | null }>(
    `SELECT body_text
       FROM wa_inbound_messages
      WHERE phone = $1 AND direction = 'outbound' AND created_at > $2
      ORDER BY created_at DESC
      LIMIT 20`,
    [phone, after],
  );
  return rows.some((r) => isSubstantiveOutboundReply(r.body_text));
}

async function processWaQueueItem(row: QueueRow, getProbe: () => Promise<AiEngineProbe>): Promise<"replayed" | "deferred" | "dropped"> {
  const phone = row.target_key;
  const convRes = await pool.query<{ state: string; last_inbound_at: Date | null }>(
    `SELECT state, last_inbound_at FROM wa_conversations WHERE phone = $1 LIMIT 1`,
    [phone],
  );
  const conv = convRes.rows[0];
  const replied = await hasSubstantiveWaReplyAfter(phone, row.created_at);
  const drop = retryDropReason({
    conversationState: conv?.state ?? null,
    hasSubstantiveReplyAfter: replied,
    lastInboundAt: conv?.last_inbound_at ?? null,
    createdAt: row.created_at,
    attempts: row.attempts,
  });
  if (drop) {
    await markQueueState(row.id, "dropped", drop);
    giveUpAlert(row, drop);
    return "dropped";
  }

  const probe = row.kind === "wa_error_retry" ? await getProbe() : null;
  const anyEngineUp = !probe || !probe.configured || probe.claudeUp || (hermesNemotronOn() && probe.nemotronUp);
  if (!anyEngineUp) {
    await deferQueueItem(row, "ai_engines_still_unavailable");
    return "deferred";
  }

  const hermesUrl = process.env["HERMES_WEBHOOK_URL"]?.trim();
  const body = row.payload["body"];
  if (!hermesUrl || !body || typeof body !== "object") {
    await markQueueState(row.id, "dropped", "missing_hermes_webhook_or_payload");
    return "dropped";
  }

  const raw = Buffer.from(JSON.stringify(body));
  const secret = process.env["WHATSAPP_APP_SECRET"]?.trim() ?? "";
  const sig = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
  try {
    const res = await fetch(hermesUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": sig,
        "x-rk-retry": "1",
      },
      body: raw,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      await deferQueueItem(row, `hermes_http_${res.status}`);
      return "deferred";
    }
    // Keep inflight (3m minimum, longer with each attempt) until Hermes mirrors outbound or hands off; avoids losing a mid-turn crash.
    await pool.query(
      `UPDATE ai_retry_queue
          SET status = 'inflight',
              attempts = $2,
              next_retry_at = now() + ($3 * interval '1 millisecond'),
              updated_at = now()
        WHERE id = $1`,
      [row.id, row.attempts + 1, replayDelayMs(row.attempts + 1)],
    );
    return "replayed";
  } catch (error) {
    await deferQueueItem(row, error instanceof Error ? error.message : "hermes_unreachable");
    return "deferred";
  }
}

async function processIgQueueItem(row: QueueRow, getProbe: () => Promise<AiEngineProbe>): Promise<"replayed" | "deferred" | "dropped"> {
  const igsid = row.target_key;
  const convRes = await pool.query<{ state: string; last_inbound_at: Date | null }>(
    `SELECT state, last_inbound_at FROM ig_conversations WHERE igsid = $1 LIMIT 1`,
    [igsid],
  );
  const conv = convRes.rows[0];
  // The fixed "couldn't reply" line is not an answer (same rule as WhatsApp's isSubstantiveOutboundReply).
  const echoRes = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ig_messages WHERE igsid = $1 AND direction = 'echo' AND created_at > $2 AND coalesce(trim(body_text), '') <> $3`,
    [igsid, row.created_at, HERMES_ERROR_HANDOFF_TEXT],
  );
  const drop = retryDropReason({
    conversationState: conv?.state ?? null,
    hasSubstantiveReplyAfter: (echoRes.rows[0]?.n ?? 0) > 0,
    lastInboundAt: conv?.last_inbound_at ?? null,
    createdAt: row.created_at,
    attempts: row.attempts,
  });
  if (drop) {
    await markQueueState(row.id, "dropped", drop);
    giveUpAlert(row, drop);
    return "dropped";
  }

  const probe = await getProbe();
  const igEngineUp = !probe.configured || probe.nemotronUp || ((hermesInstagramClaudeFailoverOn() || hermesInstagramSharedOn()) && probe.claudeUp);
  if (!igEngineUp) {
    await deferQueueItem(row, "ig_ai_engines_still_unavailable");
    return "deferred";
  }

  const { maybeAutoReply } = await import("./ig-bridge");
  await maybeAutoReply(igsid);

  // Confirm whether maybeAutoReply actually recorded an echo after row.created_at.
  const check = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ig_messages WHERE igsid = $1 AND direction = 'echo' AND created_at > $2 AND coalesce(trim(body_text), '') <> $3`,
    [igsid, row.created_at, HERMES_ERROR_HANDOFF_TEXT],
  );
  if ((check.rows[0]?.n ?? 0) > 0) {
    await markQueueState(row.id, "completed");
    return "replayed";
  }
  await deferQueueItem(row, "ig_replay_did_not_produce_reply");
  return "deferred";
}

export type DrainSummary = {
  attempted: number;
  replayed: number;
  deferred: number;
  dropped: number;
};

/** Replays queued WhatsApp/Instagram AI tasks once engines are reachable. Single-flight. */
export async function drainAiRetryQueue(): Promise<DrainSummary> {
  if (draining) return { attempted: 0, replayed: 0, deferred: 0, dropped: 0 };
  draining = true;
  const summary: DrainSummary = { attempted: 0, replayed: 0, deferred: 0, dropped: 0 };
  try {
    await ensureAiRetryQueueTable();
    const { rows } = await pool.query<QueueRow>(
      `SELECT id, kind, dedupe_key, target_key, payload, status, attempts, last_error, created_at
         FROM ai_retry_queue
        WHERE status IN ('pending', 'inflight')
          AND next_retry_at <= now()
        ORDER BY created_at ASC
        LIMIT 25`,
    );
    if (!rows.length) return summary;

    // Probe only if an item needs it (wa_forward replays don't), and at most once per tick.
    let probing: Promise<AiEngineProbe> | undefined;
    const probe = () => (probing ??= probeAiEngines());
    for (const row of rows) {
      summary.attempted += 1;
      const outcome =
        row.kind === "ig_reply"
          ? await processIgQueueItem(row, probe)
          : await processWaQueueItem(row, probe);
      summary[outcome] += 1;
    }

    if (summary.replayed > 0) {
      logger.info(summary, "AI recovery queue replayed pending tasks");
      void notifyOwner({
        event: "guest_wants_host",
        title: "AI recovered — resumed queued messages",
        body: `Replayed ${summary.replayed} queued guest message(s) after AI/Hermes recovery.`,
        dedupeKey: `ai-queue-resumed:${new Date().toISOString().slice(0, 13)}`,
        href: "/admin/whatsapp",
      }).catch(() => undefined);
    }
    return summary;
  } catch (error) {
    logger.error({ err: error }, "AI retry queue drain failed");
    return summary;
  } finally {
    draining = false;
  }
}
