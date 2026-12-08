import { Router, type IRouter } from "express";
import { audit } from "../lib/owner-devices";
import { markTicketReplied, ticketPhone } from "../lib/handoff-repo";
import { codeFromAlertText } from "../lib/handoff-rules";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { logger } from "../lib/logger";
import { sendOwnerWhatsappReply } from "../lib/wa-owner-reply";
import { getOrCreateConversation, setConversationState } from "../lib/wa-webhook";

const router: IRouter = Router();

/**
 * The owner's Telegram reply to a guest-handoff alert, relayed by Agent Ryan's gateway
 * (no AI): Bearer RYAN_TOKEN, 404 otherwise. The guest is found from the "Ref #CODE" in the
 * alert the owner replied to, never from text the owner typed.
 */
router.post("/ops/handoff/reply", async (req, res) => {
  if (!guestTokenMatches(req.headers.authorization, process.env["RYAN_TOKEN"]?.trim() ?? "")) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const alertText = typeof req.body?.alertText === "string" ? req.body.alertText : "";
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  const code = codeFromAlertText(alertText);
  if (!code || !text || text.length > 4096) {
    res.status(400).json({ message: "Not sent. Reply directly to a guest alert, with 1–4096 characters of text." });
    return;
  }
  const phone = await ticketPhone(code);
  if (!phone) {
    res.status(404).json({ message: "Not sent. I don't know that alert (it may be from before this feature)." });
    return;
  }
  if (/^\/?(resume|bot)$/i.test(text)) {
    await getOrCreateConversation(phone);
    await setConversationState(phone, "bot");
    void audit({ via: "web", deviceId: null, action: "whatsapp.conversation.resume", detail: { phone, actor: "ryan-telegram" } });
    res.json({ message: `Hermes is answering +${phone} again. Nothing was sent to the guest.` });
    return;
  }
  const result = await sendOwnerWhatsappReply(phone, text, "telegram");
  if (!result.ok) {
    logger.warn({ status: result.status, code: result.code }, "Telegram handoff reply not sent");
    res.status(result.status).json({
      message: result.code === "outside_customer_service_window"
        ? `Not sent: the 24-hour WhatsApp window with +${phone} is closed, so free text isn't allowed. Open https://rajkuthirhomestays.casa/admin/whatsapp and send an approved template.`
        : `Not sent: ${result.error}${result.retryable ? " You can reply again to retry." : ""}`,
    });
    return;
  }
  await markTicketReplied(code).catch(() => undefined);
  void audit({
    via: "web",
    deviceId: null,
    action: "whatsapp.owner_reply",
    detail: { phone, providerMessageId: result.providerMessageId, characterCount: text.length, actor: "ryan-telegram" },
  });
  res.json({ message: `Sent to +${phone} on WhatsApp. Hermes is paused for this guest; reply "resume" to this alert to hand back.` });
});

export default router;
