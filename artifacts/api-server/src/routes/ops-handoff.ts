import { Router, type IRouter } from "express";
import { queueWaResumeReply } from "../lib/ai-retry-queue";
import { audit } from "../lib/owner-devices";
import { markTicketReplied, ticketTarget } from "../lib/handoff-repo";
import { codeFromAlertText, relayAnswer } from "../lib/handoff-rules";
import { sendOwnerIgReply } from "../lib/ig-owner-reply";
import { resumeIgChat } from "../lib/ig-bridge";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { logger } from "../lib/logger";
import { isHeldBack } from "../lib/wa-knowledge-gaps-rules";
import { reviewKnowledgeCandidate } from "../lib/whatsapp-knowledge";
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
    res.status(400).json({ message: relayAnswer(false, "Not sent. Reply directly to a guest alert, with 1–4096 characters of text.") });
    return;
  }
  const found = await ticketTarget(code);
  if (!found) {
    res.status(404).json({ message: relayAnswer(false, "Not sent. I don't know that alert (it may be from before this feature).") });
    return;
  }
  if (found.channel === "knowledge") {
    if (/^(skip|ignore|reject|not needed)[.!]?$/i.test(text)) {
      await reviewKnowledgeCandidate(found.target, "reject", "owner-telegram");
      res.json({ message: relayAnswer(true, "Dropped. Hermes won't ask you this again.") });
      return;
    }
    if (isHeldBack(text)) {
      res.status(400).json({ message: relayAnswer(false, "Not saved: Wi-Fi details, passwords and phone numbers never go into what Hermes tells every guest.") });
      return;
    }
    const entry = await reviewKnowledgeCandidate(found.target, "approve", "owner-telegram", text);
    res.json({ message: !entry ? relayAnswer(false, "Not saved: that question no longer exists.")
      : entry.fact !== text.slice(0, 2000) ? relayAnswer(false, `Not saved: "${entry.topic}" was already ${entry.status}. Change it in the console.`)
      : relayAnswer(true, `Saved for Hermes, not sent to any guest.\n${entry.topic}: ${entry.fact}`) });
    return;
  }
  if (found.channel === "instagram") {
    if (/^\/?(resume|bot)$/i.test(text)) {
      await resumeIgChat(found.target);
      void audit({ via: "web", deviceId: null, action: "instagram.conversation.resume", detail: { igsid: found.target, actor: "ryan-telegram" } });
      res.json({ message: relayAnswer(true, "Hermes is answering that Instagram chat again, starting with any guest message left waiting.") });
      return;
    }
    const result = await sendOwnerIgReply(found.target, text);
    if (!result.ok) {
      logger.warn({ status: result.status, error: result.error }, "Telegram Instagram handoff reply not sent");
      const suffix = result.status === 409 ? " Open https://rajkuthirhomestays.casa/admin/instagram." : "";
      res.status(result.status).json({ message: relayAnswer(false, `Not sent on Instagram: ${result.error}${suffix}`) });
      return;
    }
    await markTicketReplied(code).catch(() => undefined);
    void audit({
      via: "web",
      deviceId: null,
      action: "instagram.owner_reply",
      detail: { igsid: found.target, providerMessageId: result.mid, characterCount: text.length, actor: "ryan-telegram" },
    });
    res.json({ message: relayAnswer(true, 'Sent on Instagram, exactly as you typed it. Hermes answers their next message, knowing what you said; reply "resume" to this alert to have it answer now.') });
    return;
  }
  const phone = found.target;
  if (/^\/?(resume|bot)$/i.test(text)) {
    await getOrCreateConversation(phone);
    await setConversationState(phone, "bot");
    void queueWaResumeReply(phone).catch(() => undefined);
    void audit({ via: "web", deviceId: null, action: "whatsapp.conversation.resume", detail: { phone, actor: "ryan-telegram" } });
    res.json({ message: relayAnswer(true, `Hermes is answering +${phone} again, starting with anything the guest asked that is still open.`) });
    return;
  }
  const result = await sendOwnerWhatsappReply(phone, text, "telegram");
  if (!result.ok) {
    logger.warn({ status: result.status, code: result.code }, "Telegram handoff reply not sent");
    res.status(result.status).json({
      message: relayAnswer(false, result.code === "outside_customer_service_window"
        ? `Not sent: the 24-hour WhatsApp window with +${phone} is closed, so free text isn't allowed. Open https://rajkuthirhomestays.casa/admin/whatsapp and send an approved template.`
        : `Not sent on WhatsApp: ${result.error}${result.retryable ? " You can reply again to retry." : ""}`),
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
  res.json({ message: relayAnswer(true, `Sent to +${phone} on WhatsApp, exactly as you typed it. Hermes answers their next message, knowing what you said; reply "resume" to this alert to have it answer now. You get a red alert if WhatsApp later reports it undelivered.`) });
});

export default router;
