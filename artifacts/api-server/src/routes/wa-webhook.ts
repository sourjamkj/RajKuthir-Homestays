/**
 * WhatsApp Cloud API webhook endpoint.
 *
 * Mounted directly on the Express app (not under /api) because Meta's
 * webhook verification sends a plain GET that must return hub.challenge
 * as-is.
 *
 *   GET  /webhooks/whatsapp   — verification handshake
 *   POST /webhooks/whatsapp   — inbound messages and status callbacks
 *
 * The POST handler verifies the signature and waits for durable storage (and
 * acceptance of any booking Flow submission) before acknowledging, so Meta
 * retries failures. Bot/agent dispatch happens after the 200 response.
 */

import { optOutOnStop } from "../lib/guest-consent";
import { welcomeCreatorOnWhatsapp } from "../lib/collab-desk";
import { Router, type IRouter } from "express";
import { createHmac } from "node:crypto";
import { logger } from "../lib/logger";
import {
  verifySignature,
  parseWebhookPayload,
  storeInbound,
  updateMessageStatus,
  shouldAutoReply,
  getOrCreateConversation,
  setConversationState,
  storeOutbound,
} from "../lib/wa-webhook";
import { filterWebhookForHermes } from "../lib/wa-webhook-rules";
import { expectedPhoneNumberIdMatches, parseWaFlowAnswers } from "../lib/wa-flow-rules.ts";
import { acceptWaFlowSubmission } from "../lib/wa-flow-enquiry";
import { sendBookingEnquiryFlow } from "../lib/whatsapp-client";
import { captureWhatsappProspect } from "../lib/enquiries-repo";
import { staffRole } from "../lib/staff-wa";
import { demoteInflightToPending, enqueueAiRetry } from "../lib/ai-retry-queue";
import { aiRetryDedupeKey, allowAiForward } from "../lib/ai-retry-rules";
import { notifyOwner } from "../lib/owner-alerts";
import { isWhatsappPaymentError, whatsappPaymentAlert } from "../lib/reply-watchdog-rules";
import { ownerReplyFailedAlert } from "../lib/handoff-rules";
import { pool } from "@workspace/db";
import { noteWhatsappImages } from "../lib/media-read";
import { answerIdBatch, filedIdMessages } from "../lib/wa-id-batch";
import { annotateImageCaptions } from "../lib/media-read-rules";
import { waLog } from "../lib/wa-log";
import { phoneEnd } from "../lib/wa-log-rules.ts";

const router: IRouter = Router();

/* ------------------------------------------------------------------ *
 * GET: Meta's verification handshake
 * ------------------------------------------------------------------ */

router.get("/webhooks/whatsapp", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  const verifyToken = process.env["WHATSAPP_VERIFY_TOKEN"]?.trim();
  if (!verifyToken) {
    logger.warn("WHATSAPP_VERIFY_TOKEN is not set — webhook verification will fail");
    res.sendStatus(403);
    return;
  }

  if (mode === "subscribe" && token === verifyToken) {
    logger.info("WhatsApp webhook verified");
    res.status(200).send(challenge);
    return;
  }

  logger.warn({ mode, tokenMatch: token === verifyToken }, "WhatsApp webhook verification failed");
  res.sendStatus(403);
});

/* ------------------------------------------------------------------ *
 * POST: inbound messages and status callbacks
 *
 * The raw body is stashed on req by the verify callback in app.ts so
 * we can check the HMAC signature. If the body is not a Buffer (e.g.
 * the middleware was not set up), we reject the request.
 * ------------------------------------------------------------------ */

router.post("/webhooks/whatsapp", async (req, res) => {
  const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
  if (!rawBody) {
    logger.warn("WhatsApp webhook: no raw body available for signature check");
    res.sendStatus(400);
    return;
  }

  const signature = req.headers["x-hub-signature-256"] as string | undefined;
  if (!verifySignature(rawBody, signature)) {
    logger.warn("WhatsApp webhook: invalid signature — rejecting payload");
    res.sendStatus(401);
    return;
  }

  let parsed: ReturnType<typeof parseWebhookPayload>;
  try {
    parsed = parseWebhookPayload(req.body);
  } catch (error) {
    logger.warn({ err: error }, "WhatsApp webhook payload could not be parsed");
    res.sendStatus(400);
    return;
  }

  // Meta is acknowledged only after every message and status update in this
  // delivery is durable. ON CONFLICT makes Meta retries safe and idempotent.
  const newMessages: ReturnType<typeof parseWebhookPayload>["messages"] = [];
  const acceptedFlowIds = new Set<string>();
  const acceptedFlowPhones = new Map<string, string>();
  try {
    for (const msg of parsed.messages) {
      if (!expectedPhoneNumberIdMatches(msg.phoneNumberId)) {
        waLog.warn({ waId: msg.waId }, "WhatsApp event did not match configured business phone number");
        continue;
      }
      const isNew = await storeInbound(msg);
      if (isNew) newMessages.push(msg);
      // Idempotent capture must run on duplicate webhook retries too. If the
      // first attempt stored the message but prospect capture failed, Meta's
      // retry sees storeInbound=false; still retry capture so the prospect
      // cannot be permanently lost.
      // Staff are not guests: no prospect, and (below) never the guest AI.
      if (!staffRole(msg.phone)) await captureWhatsappProspect(msg.phone);
      // STOP opts the guest out of offers; idempotent, so Meta retries are safe.
      await optOutOnStop(msg.phone, msg.text);
    }
    for (const st of parsed.statuses) {
      await updateMessageStatus(st.waId, st.status, st.timestamp, st.errorCode, st.errorTitle);
      if (st.status === "failed") void alertIfOwnerReplyFailed(st.waId, st.errorTitle ?? st.errorCode ?? null);
      if (isWhatsappPaymentError(st.status, st.errorCode)) {
        void notifyOwner({ event: "guest_wants_host", ...whatsappPaymentAlert(new Date()), urgent: true, href: "/admin/whatsapp" }).catch(() => undefined);
      }
    }
    // The owner wrote from the WhatsApp Business app: record it in the thread and hand him the chat, as a console reply does.
    for (const echo of parsed.ownerEchoes ?? []) {
      await storeOutbound({ waId: echo.waId, phone: echo.phone, type: echo.type, text: echo.text, payload: { source: "owner_app" } });
      await getOrCreateConversation(echo.phone);
      await setConversationState(echo.phone, "human");
    }
    // Booking Flow submissions: sender from Meta, never a Flow field. Retries re-enter the
    // idempotent enquiry service, so a failure here returns 503 and Meta tries again.
    for (const flow of parsed.flows) {
      if (!expectedPhoneNumberIdMatches(flow.phoneNumberId) || !shouldAutoReply(flow.phone)) continue;
      if (!parseWaFlowAnswers(flow.responseJson)) {
        logger.warn({ waId: flow.waId }, "Malformed WhatsApp booking Flow response");
        continue;
      }
      const accepted = await acceptWaFlowSubmission({ messageId: flow.waId, senderPhone: flow.phone, responseJson: flow.responseJson });
      // The enquiry is always recorded; a chat the owner has taken over never goes to the AI.
      const humanOwned = (await getOrCreateConversation(flow.phone)).state === "human";
      if (accepted.newlyCreated && !humanOwned) acceptedFlowIds.add(flow.waId);
      if (accepted.newlyCreated && !humanOwned) acceptedFlowPhones.set(flow.waId, flow.phone);
    }
  } catch (error) {
    logger.error({ err: error }, "WhatsApp webhook persistence failed; asking Meta to retry");
    res.sendStatus(503);
    return;
  }

  res.sendStatus(200);
  if (newMessages.length) {
    void dispatchNewMessages(newMessages, parsed.messages.length, req.body, rawBody, signature!);
  }
  // Hermes sees only newly accepted, validated Flow submissions, so it can answer with the
  // matching quote; the API already sent the acknowledgement and Hermes must not repeat it.
  const hermesUrl = process.env["HERMES_WEBHOOK_URL"]?.trim();
  if (acceptedFlowIds.size && hermesUrl) {
    void (async () => {
      const flowKeys: string[] = [];
      for (const waId of acceptedFlowIds) {
        const phone = acceptedFlowPhones.get(waId) ?? "";
        const dedupeKey = aiRetryDedupeKey("wa_flow_forward", waId);
        flowKeys.push(dedupeKey);
        await enqueueAiRetry({
          kind: "wa_flow_forward",
          dedupeKey,
          targetKey: phone,
          payload: { phone, waId, body: filterWebhookForHermes(req.body, new Set([waId]), true) },
          status: "inflight",
        }).catch(() => undefined);
      }
      await forwardSigned(hermesUrl, filterWebhookForHermes(req.body, acceptedFlowIds, true), flowKeys);
    })();
  }
});

/**
 * Dispatch only newly persisted messages. A human-owned conversation is never
 * forwarded to the AI agent. For Hermes, forward the original signed body only
 * when every inbound message in the delivery is eligible; this avoids leaking
 * a human-owned chat from a mixed webhook batch into the agent.
 */
async function dispatchNewMessages(
  messages: ReturnType<typeof parseWebhookPayload>["messages"],
  payloadMessageCount: number,
  body: unknown,
  rawBody: Buffer,
  signature: string,
): Promise<void> {
  const hermesUrl = process.env["HERMES_WEBHOOK_URL"]?.trim();
  const eligible: typeof messages = [];
  // Guest media that won't reach the AI (the owner has the chat, or auto-reply is off) is still filed and checked:
  // an ID goes onto the stay, a deposit screenshot is checked with Razorpay.
  const notForAi: typeof messages = [];

  for (const msg of messages) {
    try {
      // Skip reaction messages (emoji reactions) - they are not conversation messages
      if (msg.type === "reaction") {
        waLog.debug({ event: "wa_route", waId: msg.waId, route: "none", reason: "reaction" }, "WhatsApp reaction not sent to the AI");
        continue;
      }
      if (staffRole(msg.phone)) {
        waLog.debug({ event: "wa_route", waId: msg.waId, phoneEnd: phoneEnd(msg.phone), route: "none", reason: "staff" }, "WhatsApp message from staff not sent to the AI");
        continue;
      }
      // An accepted Instagram creator's first message from their booking desk link: the desk answers it.
      if (await welcomeCreatorOnWhatsapp(msg.phone, msg.text ?? null)) {
        waLog.info({ event: "wa_route", waId: msg.waId, phoneEnd: phoneEnd(msg.phone), route: "collab_desk" }, "Creator moved from Instagram to the WhatsApp booking desk");
        continue;
      }
      const conversation = await getOrCreateConversation(msg.phone);
      if (conversation.state === "human") {
        waLog.info({ event: "wa_route", waId: msg.waId, phoneEnd: phoneEnd(msg.phone), route: "owner", reason: "human_owned" }, "WhatsApp AI dispatch skipped: conversation is human-owned");
        notForAi.push(msg);
        continue;
      }
      if (!shouldAutoReply(msg.phone)) {
        waLog.debug({ event: "wa_route", waId: msg.waId, phoneEnd: phoneEnd(msg.phone), route: "none", reason: "auto_reply_off" }, "WhatsApp auto-reply is off for this number");
        notForAi.push(msg);
        continue;
      }
      if (!allowAiForward(msg.phone)) {
        waLog.warn({ event: "wa_route", waId: msg.waId, phoneEnd: phoneEnd(msg.phone), route: "none", reason: "hourly_cap" }, "WhatsApp AI dispatch skipped: hourly message cap reached");
        void notifyOwner({
          event: "guest_wants_host",
          title: "Many messages from one number",
          body: "A number sent over 30 messages in an hour, so the AI stopped replying to it. Please check the chat.",
          dedupeKey: `ai-forward-cap:${msg.phone}:${new Date().toISOString().slice(0, 13)}`,
          href: "/admin/whatsapp",
        }).catch(() => undefined);
        continue;
      }
      // A Flow reply never goes to the AI raw; accepted ones are forwarded after validation (POST handler).
      if (msg.type === "interactive" && (msg.payload as { interactive?: { type?: string } })?.interactive?.type === "nfm_reply") continue;
      // Only once the Flow is published (WHATSAPP_BOOKING_FLOW_ID); until then these words go to the AI like any message.
      if (
        process.env["WHATSAPP_BOOKING_FLOW_ID"]?.trim() &&
        /^(enquiry|booking enquiry|check dates|availability|plan (my|a) stay)$/i.test(msg.text?.trim() ?? "")
      ) {
        const result = await sendBookingEnquiryFlow({ to: msg.phone });
        if (result.ok) {
          waLog.debug({ event: "wa_route", waId: msg.waId, phoneEnd: phoneEnd(msg.phone), route: "flow", reason: "flow_keyword" }, "WhatsApp booking Flow sent instead of an AI reply");
          continue;
        }
        waLog.warn({ retryable: result.retryable }, "Could not launch the WhatsApp booking Flow; passing the message on");
      }
      // WhatsApp adds an "unsupported" item to some albums; on its own it still goes to the AI.
      if (msg.type === "unsupported" && (await cameWithMedia(msg.phone))) {
        waLog.info({ event: "wa_route", waId: msg.waId, phoneEnd: phoneEnd(msg.phone), route: "none", reason: "album_unsupported" }, "WhatsApp album extra not sent to the AI");
        continue;
      }
      eligible.push(msg);
    } catch (error) {
      waLog.error({ err: error, waId: msg.waId, phoneEnd: phoneEnd(msg.phone) }, "Could not check WhatsApp conversation ownership");
    }
  }

  if (notForAi.length) void noteWhatsappImages(notForAi).catch(() => undefined);
  if (!eligible.length) return;
  for (const msg of eligible) {
    waLog.debug(
      { event: "wa_route", waId: msg.waId, phoneEnd: phoneEnd(msg.phone), route: hermesUrl ? "hermes" : "site_bot" },
      hermesUrl ? "WhatsApp message passed to Hermes" : "WhatsApp message passed to the site's own bot",
    );
  }

  if (hermesUrl) {
    // Screenshots: Claude reads each image and Hermes gets a short note in its caption (off unless MEDIA_READER=on).
    const notes = await noteWhatsappImages(eligible, true);
    // ID files for a stay are answered by the site, once per batch, not photo by photo. A caption still reaches the AI.
    const ids = await filedIdMessages([...notes.keys()]).catch(() => new Map<string, string>());
    for (let i = eligible.length - 1; i >= 0; i -= 1) {
      const msg = eligible[i]!;
      const bookingId = ids.get(msg.waId);
      const media = (msg.payload as Record<string, { caption?: string } | undefined> | null)?.[msg.type];
      if (!bookingId || media?.caption?.trim()) continue;
      answerIdBatch(msg.phone, bookingId);
      eligible.splice(i, 1);
    }
    if (!eligible.length) return;
    if (notes.size) {
      body = annotateImageCaptions(body, notes);
      rawBody = Buffer.alloc(0);
    }
    const keys: string[] = [];
    for (const msg of eligible) {
      const dedupeKey = aiRetryDedupeKey("wa_forward", msg.waId);
      keys.push(dedupeKey);
      await enqueueAiRetry({
        kind: "wa_forward",
        dedupeKey,
        targetKey: msg.phone,
        payload: { phone: msg.phone, waId: msg.waId, body: filterWebhookForHermes(body, new Set([msg.waId])) },
        status: "inflight",
      }).catch(() => undefined);
    }
    if (rawBody.length && eligible.length === payloadMessageCount && messages.length === payloadMessageCount) {
      await forwardToHermes(hermesUrl, rawBody, signature, keys);
      return;
    }
    // Mixed batch (a human-owned chat or a duplicate alongside): forward only the eligible
    // messages, re-signed with the same app secret, so no guest is silently dropped.
    await forwardSigned(hermesUrl, filterWebhookForHermes(body, new Set(eligible.map((msg) => msg.waId))), keys);
    return;
  }

  void noteWhatsappImages(eligible).catch(() => undefined); // IDs and deposit screenshots, as on the Hermes path
  for (const msg of eligible) {
    try {
      const { handleInbound } = await import("../lib/wa-bot");
      void handleInbound(msg).catch((error) => {
        waLog.error({ err: error, waId: msg.waId, phoneEnd: phoneEnd(msg.phone) }, "WhatsApp bot handler failed");
      });
    } catch (error) {
      waLog.error({ err: error, waId: msg.waId, phoneEnd: phoneEnd(msg.phone) }, "Failed to dispatch to WhatsApp bot");
    }
  }
}

/** Whether this chat sent a photo, video or file within a few seconds of now (an album arrives as separate messages). */
async function cameWithMedia(phone: string): Promise<boolean> {
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  const { rowCount } = await pool.query(
    `SELECT 1 FROM wa_inbound_messages WHERE phone = $1 AND direction = 'inbound'
       AND msg_type IN ('image', 'video', 'document') AND created_at > now() - interval '30 seconds' LIMIT 1`,
    [phone],
  );
  return Boolean(rowCount);
}

/** Forwards a filtered webhook body to Hermes, re-signed with the same Meta app secret. */
async function forwardSigned(url: string, body: unknown, queueKeys: string[] = []): Promise<void> {
  const raw = Buffer.from(JSON.stringify(body));
  const secret = process.env["WHATSAPP_APP_SECRET"]?.trim() ?? "";
  await forwardToHermes(url, raw, `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`, queueKeys);
}

async function forwardToHermes(
  url: string,
  rawBody: Buffer,
  signature: string,
  queueKeys: string[] = [],
): Promise<void> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": signature },
      body: rawBody,
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) waLog.debug({ event: "wa_hermes", status: response.status, count: queueKeys.length }, "Hermes took the forwarded WhatsApp message");
    if (!response.ok) {
      waLog.warn({ event: "wa_hermes", status: response.status, count: queueKeys.length }, "Hermes agent refused a forwarded WhatsApp message");
      for (const k of queueKeys) void demoteInflightToPending(k, `hermes_http_${response.status}`).catch(() => undefined);
    }
  } catch (error) {
    waLog.error({ event: "wa_hermes", err: error, count: queueKeys.length }, "Could not reach the Hermes agent");
    const msg = error instanceof Error ? error.message : "hermes_unreachable";
    for (const k of queueKeys) void demoteInflightToPending(k, msg).catch(() => undefined);
  }
}

export default router;

/** The owner's own reply (console or Telegram) that Meta later failed to deliver: tell him in red, once. */
async function alertIfOwnerReplyFailed(waId: string, error: string | null): Promise<void> {
  try {
    const { rows } = await pool.query<{ phone: string }>(
      `SELECT phone FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'outbound' AND payload->>'source' = 'owner_inbox' LIMIT 1`,
      [waId],
    );
    if (!rows[0]) return;
    await notifyOwner({ event: "guest_wants_host", ...ownerReplyFailedAlert({ phone: rows[0].phone, error, waId }), urgent: true, href: "/admin/whatsapp" });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : "unknown" }, "Owner reply failure check skipped");
  }
}
