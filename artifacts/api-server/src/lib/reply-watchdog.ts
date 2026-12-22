/**
 * Every minute: a guest whose latest WhatsApp or Instagram message got no answer within two minutes gets the fixed
 * holding line (once, no AI needed), the owner gets a red Telegram alert he can answer by replying, and the AI turn is
 * queued again with the whole chat. The same on both channels (one brain). Same eligibility as each channel's own
 * auto-reply (no staff, no owner-held chats, the host's own number and Instagram ids left out).
 */
import { pool } from "@workspace/db";
import { HERMES_ERROR_HANDOFF_TEXT } from "./ai-retry-rules";
import { enqueueAiRetry, queueWaErrorRetry } from "./ai-retry-queue";
import { aiRetryDedupeKey } from "./ai-retry-rules";
import { handoffContext, igHandoffContext, ticketForChannel } from "./handoff-repo";
import { handoffTelegramBody } from "./handoff-rules";
import { igConnected, sendIgText } from "./ig-client";
import { recordBotReplyIg } from "./ig-repo";
import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { hermesInstagramOn, instagramOn } from "./owner-settings-state";
import { holdingReplyOn, replyAfter, unansweredDedupeKey, unansweredTitle, watchdogStep } from "./reply-watchdog-rules";
import { staffRole } from "./staff-wa";
import { shouldAutoReply } from "./wa-webhook-rules";
import { sendText } from "./whatsapp-client";

// The host's own number (in the hand-off line) talks to Hermes as its admin, not as a guest.
const HOST_TAIL = HERMES_ERROR_HANDOFF_TEXT.replace(/\D/g, "").slice(-10);

type Waiting = {
  target: string;
  messageId: string;
  at: Date;
  outbound: Array<{ msgType: string; text: string | null }> | null;
};

async function waitingWhatsapp(): Promise<Waiting[]> {
  const { rows } = await pool.query<{ phone: string; wa_id: string; created_at: Date; outbound: Waiting["outbound"] }>(
    `SELECT c.phone, m.wa_id, m.created_at,
            (SELECT json_agg(json_build_object('msgType', o.msg_type, 'text', o.body_text))
               FROM wa_inbound_messages o
              WHERE o.phone = c.phone AND o.direction = 'outbound' AND o.created_at > m.created_at) AS outbound
       FROM wa_conversations c
       JOIN LATERAL (
         SELECT wa_id, created_at, msg_type FROM wa_inbound_messages
          WHERE phone = c.phone AND direction = 'inbound'
          ORDER BY created_at DESC LIMIT 1
       ) m ON m.msg_type <> 'reaction'
      WHERE c.state = 'bot'
        AND c.last_inbound_at > now() - interval '24 hours'
        AND c.last_inbound_at < now() - interval '2 minutes'`,
  );
  return rows.map((r) => ({ target: r.phone, messageId: r.wa_id, at: r.created_at, outbound: r.outbound }));
}

async function waitingInstagram(): Promise<Waiting[]> {
  const { rows } = await pool.query<{ igsid: string; mid: string; created_at: Date; outbound: Waiting["outbound"] }>(
    `SELECT c.igsid, m.mid, m.created_at,
            (SELECT json_agg(json_build_object('msgType', o.msg_type, 'text', o.body_text))
               FROM ig_messages o
              WHERE o.igsid = c.igsid AND o.direction = 'echo' AND o.created_at > m.created_at) AS outbound
       FROM ig_conversations c
       JOIN LATERAL (
         SELECT mid, created_at FROM ig_messages
          WHERE igsid = c.igsid AND direction = 'in'
          ORDER BY created_at DESC LIMIT 1
       ) m ON true
      WHERE c.state = 'bot'
        AND c.last_inbound_at > now() - interval '24 hours'
        AND c.last_inbound_at < now() - interval '2 minutes'`,
  );
  const owners = new Set((process.env["INSTAGRAM_OWNER_IGSIDS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  return rows.filter((r) => !owners.has(r.igsid)).map((r) => ({ target: r.igsid, messageId: r.mid, at: r.created_at, outbound: r.outbound }));
}

async function act(channel: "whatsapp" | "instagram", w: Waiting, now: Date): Promise<boolean> {
  const step = watchdogStep({ channel, lastInboundAt: w.at, after: replyAfter(w.outbound ?? []), now, holdingOn: holdingReplyOn() });
  if (!step) return false;
  const dedupeKey = unansweredDedupeKey(channel, w.messageId);
  // Claim the message first: one alert, one holding line, however many ticks or restarts.
  const { rowCount } = await pool.query(
    `INSERT INTO reply_watchdog (dedupe_key) VALUES ($1) ON CONFLICT (dedupe_key) DO NOTHING`,
    [dedupeKey],
  );
  if (!rowCount) return false;

  let held = false;
  if (step.holding) held = await sendHolding(channel, w.target);
  if (step.retry) {
    // The retry runs a normal turn: WhatsApp gets the chat history and case file, Instagram its whole chat, and both
    // are told the holding line already went out (guest-case-file-rules whoSent, ig-bridge-rules buildChat).
    const queued = channel === "whatsapp"
      ? queueWaErrorRetry(w.target, "no_reply_watchdog", { delayMs: 30_000 })
      : enqueueAiRetry({
          kind: "ig_reply",
          dedupeKey: aiRetryDedupeKey("ig_reply", w.target),
          targetKey: w.target,
          payload: { igsid: w.target },
          delayMs: 30_000,
          lastError: "no_reply_watchdog",
        });
    void queued.catch(() => undefined);
  }

  const code = await ticketForChannel(channel, w.target).catch(() => null);
  const minutes = (now.getTime() - w.at.getTime()) / 60_000;
  let body: string;
  if (channel === "whatsapp") {
    const ctx = await handoffContext(w.target).catch(() => ({ firstName: null, stay: null, questions: [] as string[], attachments: 0 }));
    body = code ? handoffTelegramBody({ phone: w.target, ...ctx, code }) : `Guest: +${w.target}`;
  } else {
    const ctx = await igHandoffContext(w.target).catch(() => ({ label: "Instagram guest", questions: [] as string[], attachments: 0 }));
    body = code ? handoffTelegramBody({ channel, guestLabel: ctx.label, firstName: null, stay: null, questions: ctx.questions, code }) : ctx.label;
  }
  await notifyOwner({
    event: "guest_wants_host",
    title: unansweredTitle(channel, minutes, held),
    body,
    dedupeKey,
    urgent: true,
    href: channel === "instagram" ? "/admin/instagram" : "/admin/whatsapp",
  });
  logger.warn({ channel, held, retry: step.retry }, "Reply watchdog: guest unanswered, owner alerted");
  return true;
}

/** The fixed line, sent the way each channel's assistant sends, so the chat stays with the assistant. */
async function sendHolding(channel: "whatsapp" | "instagram", target: string): Promise<boolean> {
  try {
    if (channel === "whatsapp") return (await sendText({ to: target, text: HERMES_ERROR_HANDOFF_TEXT })).ok;
    const sent = await sendIgText(target, HERMES_ERROR_HANDOFF_TEXT);
    if (sent.ok) await recordBotReplyIg(target, sent.mid, HERMES_ERROR_HANDOFF_TEXT, false);
    return sent.ok;
  } catch (error) {
    logger.warn({ channel, err: error instanceof Error ? error.message : "unknown" }, "Reply watchdog: holding reply not sent");
    return false;
  }
}

let ready = false;
let running = false;

/** One pass over both inboxes. Never throws. */
export async function runReplyWatchdog(now = new Date()): Promise<number> {
  if (running) return 0;
  running = true;
  let alerted = 0;
  try {
    if (!ready) {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS reply_watchdog (dedupe_key text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())`,
      );
      ready = true;
    }
    if (process.env["HERMES_WEBHOOK_URL"]?.trim()) {
      for (const w of await waitingWhatsapp()) {
        if (staffRole(w.target) || w.target.replace(/\D/g, "").slice(-10) === HOST_TAIL || !shouldAutoReply(w.target)) continue;
        if (await act("whatsapp", w, now).catch((error) => (logger.error({ err: error }, "Reply watchdog failed on a WhatsApp chat"), false))) alerted += 1;
      }
    }
    if (instagramOn() && hermesInstagramOn() && igConnected()) {
      for (const w of await waitingInstagram()) {
        if (await act("instagram", w, now).catch((error) => (logger.error({ err: error }, "Reply watchdog failed on an Instagram chat"), false))) alerted += 1;
      }
    }
  } catch (error) {
    logger.error({ err: error }, "Reply watchdog pass failed");
  } finally {
    running = false;
  }
  return alerted;
}
