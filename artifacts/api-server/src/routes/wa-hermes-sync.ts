import { Router, type IRouter } from "express";
import { timingSafeEqual } from "node:crypto";
import { storeOutbound } from "../lib/wa-webhook";
import { completeAiRetriesForTarget } from "../lib/ai-retry-queue";
import { isSubstantiveOutboundReply } from "../lib/ai-retry-rules";
import { logger } from "../lib/logger";
import { hermesSender } from "../lib/wa-log-rules.ts";
import { recordQuoteFromText } from "../lib/guest-quotes";

const router: IRouter = Router();

function authorized(value: string | undefined): boolean {
  const expected = process.env["HERMES_INBOX_SYNC_TOKEN"]?.trim() ?? "";
  if (!expected || !value?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(value.slice(7));
  const secret = Buffer.from(expected);
  return supplied.length === secret.length && timingSafeEqual(supplied, secret);
}

function normalizePhone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const digits = value.replace(/\D/g, "");
  return digits.length >= 11 && digits.length <= 15 ? digits : null;
}

/**
 * Internal Hermes callback. It mirrors a message only after Meta has accepted
 * the outbound send and Hermes has received the provider wamid.
 */
router.post("/internal/whatsapp/hermes-outbound", async (req, res) => {
  if (!authorized(req.headers.authorization)) {
    res.sendStatus(401);
    return;
  }

  const body = req.body as Record<string, unknown> | null;
  const waId = typeof body?.waId === "string" ? body.waId.trim() : "";
  const phone = normalizePhone(body?.phone);
  const text = typeof body?.text === "string" ? body.text : null;
  const timestamp = typeof body?.timestamp === "number" ? body.timestamp : undefined;
  // Which model wrote the reply ("claude" or "nvidia"); older Hermes builds send none.
  const sender = hermesSender(body?.model);

  if (
    !/^wamid\.[A-Za-z0-9._=-]{8,512}$/.test(waId) ||
    !phone ||
    text === null ||
    text.length === 0 ||
    text.length > 4096 ||
    (timestamp !== undefined && (!Number.isFinite(timestamp) || timestamp <= 0))
  ) {
    res.status(400).json({ error: "Invalid outbound WhatsApp message." });
    return;
  }

  try {
    await storeOutbound({
      waId,
      phone,
      type: "text",
      text,
      payload: { source: "hermes", ...(sender !== "ai" ? { model: sender } : {}), ...(timestamp ? { providerTimestamp: timestamp } : {}) },
    });
    if (isSubstantiveOutboundReply(text)) {
      void completeAiRetriesForTarget(phone, true);
    }
    // Backstop for a quote Hermes priced without naming the guest: its list-price link names the stay.
    void recordQuoteFromText(phone, text, "hermes");
    res.status(202).json({ accepted: true, waId });
  } catch (error) {
    logger.error({ err: error, waId }, "Could not persist Hermes outbound WhatsApp message");
    res.sendStatus(503);
  }
});

export default router;
