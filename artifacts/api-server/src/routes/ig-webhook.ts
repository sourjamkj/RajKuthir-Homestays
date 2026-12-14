/**
 * Instagram DM webhook. Stores inbound and echo messages; Hermes may answer only if both console switches are on.
 *
 *   GET  /webhooks/instagram   verification handshake
 *   POST /webhooks/instagram   signed message deliveries
 *
 * Environment: INSTAGRAM_VERIFY_TOKEN, INSTAGRAM_APP_SECRET, INSTAGRAM_ACCOUNT_ID.
 */

import { Router, type IRouter } from "express";
import { logger } from "../lib/logger";
import { extractMessagingMediaMap, parseMessaging, shouldAlertNewDm, verifySignature, type IgEvent } from "../lib/ig-rules";
import { markIgMessagesDeleted, storeInboundIg } from "../lib/ig-repo";
import { notifyOwner } from "../lib/owner-alerts";
import { instagramOn } from "../lib/owner-settings-state";
import { maybeAutoReply } from "../lib/ig-bridge";

const router: IRouter = Router();

router.get("/webhooks/instagram", (req, res) => {
  const verifyToken = process.env["INSTAGRAM_VERIFY_TOKEN"]?.trim();
  if (!verifyToken) {
    logger.warn("INSTAGRAM_VERIFY_TOKEN is not set; Instagram verification refused");
    res.sendStatus(403);
    return;
  }
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === verifyToken) {
    res.status(200).send(req.query["hub.challenge"]);
    return;
  }
  res.sendStatus(403);
});

router.post("/webhooks/instagram", async (req, res) => {
  const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
  if (!rawBody) {
    res.sendStatus(400);
    return;
  }
  const signature = req.headers["x-hub-signature-256"] as string | undefined;
  if (!verifySignature(rawBody, signature, process.env["INSTAGRAM_APP_SECRET"]?.trim())) {
    logger.warn("Instagram webhook: signature rejected");
    res.sendStatus(401);
    return;
  }

  const accountId = process.env["INSTAGRAM_ACCOUNT_ID"]?.trim();
  if (!accountId) {
    // Not durable and not ours to drop: Meta retries until the account id is set.
    logger.error("INSTAGRAM_ACCOUNT_ID is not set; Instagram delivery not stored");
    res.sendStatus(503);
    return;
  }

  const parsed = parseMessaging(req.body, accountId);
  const mediaByMid = extractMessagingMediaMap(req.body, accountId);
  if (parsed.length === 0) {
    const entries = (req.body as { entry?: Array<{ id?: unknown; messaging?: unknown; changes?: unknown }> } | null)?.entry;
    if (Array.isArray(entries) && entries.length > 0) {
      logger.info(
        {
          object: (req.body as { object?: unknown } | null)?.object ?? null,
          entryIds: entries.map((e) => e?.id ?? null).slice(0, 5),
          hasMessaging: entries.some((e) => Array.isArray(e?.messaging)),
          hasChanges: entries.some((e) => Array.isArray(e?.changes)),
        },
        "Instagram webhook had no matching messaging events",
      );
    }
  }
  let fresh: IgEvent[];
  let unsentBotReplies: string[];
  try {
    unsentBotReplies = await markIgMessagesDeleted(parsed);
    fresh = await storeInboundIg(parsed, mediaByMid);
  } catch (error) {
    logger.error({ err: error }, "Instagram webhook persistence failed; asking Meta to retry");
    res.sendStatus(503);
    return;
  }
  // Best effort: the alert never changes the answer Meta gets. The text is never sent.
  if (shouldAlertNewDm(fresh, instagramOn())) {
    void notifyOwner({ event: "instagram_dm", title: "New Instagram message", body: "Open the console to read it." }).catch((error) =>
      logger.error({ err: error }, "Instagram owner alert failed"),
    );
  }
  // Hermes answers after Meta has its 200; maybeAutoReply is switch-gated and never throws.
  // An unsent Hermes reply leaves the guest's message waiting again, so Hermes answers it afresh (only while the chat is the bot's).
  for (const igsid of new Set([...fresh.filter((ev) => ev.direction === "in").map((ev) => ev.igsid), ...unsentBotReplies])) void maybeAutoReply(igsid);
  res.sendStatus(200);
});

export default router;
