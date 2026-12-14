import { Router, type IRouter } from "express";
import { queueWaResumeReply } from "../lib/ai-retry-queue";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { getMessageById, markSentManually, rescheduleMessage, retryMessage, setMessageStatus } from "../lib/notifications-repo";
import { setConversationState } from "../lib/wa-webhook";
import { runNotifications } from "../lib/notifications";
import { isWhatsappConfigured } from "../lib/whatsapp-client";
import { recordOwnerAudit } from "./wa-inbox";

const router: IRouter = Router();
const ACTIONS = { r: "retry", c: "cancel", m: "sent", s: "send", h: "hold", b: "handback" } as const;

/**
 * Agent Ryan Telegram button callback (`wm:<action>:<id>`): retry, cancel or "I sent it myself" for a
 * failed WhatsApp message; send now, hold one more hour or hand the chat back to Hermes for one held
 * while the owner has the chat. Bearer RYAN_TOKEN; 404 when it does not match. Same rules as the console.
 */
router.post("/ops/outbox/:id/:action", async (req, res) => {
  if (!guestTokenMatches(req.headers.authorization, process.env["RYAN_TOKEN"]?.trim() ?? "")) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const id = String(req.params["id"]);
  const action = Object.values(ACTIONS).find((a) => a === req.params["action"]);
  if (!/^[0-9a-f-]{36}$/i.test(id) || !action) {
    res.status(400).json({ error: "Invalid outbox request." });
    return;
  }
  const before = await getMessageById(id);
  if (!before) {
    res.status(404).json({ error: "That message no longer exists." });
    return;
  }
  // Held-message actions act only on a message that has not gone; a late tap does nothing.
  const unsent = before.status === "pending";
  const done =
    action === "retry" ? await retryMessage(id)
    : action === "cancel" ? await setMessageStatus(id, "cancelled")
    : action === "send" ? (unsent ? await setMessageStatus(id, "pending", true) : null)
    : action === "hold" ? (unsent ? await rescheduleMessage(id, new Date(Date.now() + 3_600_000)) : null)
    : action === "handback" ? (unsent && before.toPhone ? (await setConversationState(before.toPhone, "bot"), void queueWaResumeReply(before.toPhone).catch(() => undefined), before) : null)
    : await markSentManually(id, "telegram");
  recordOwnerAudit(res, `outbox.${action}`, { messageId: id, changed: Boolean(done) });
  if (!done) {
    res.json({ text: `Nothing to do: this message is already ${before.status}.` });
    return;
  }
  if ((action === "retry" || action === "send" || action === "handback") && isWhatsappConfigured()) await runNotifications().catch(() => undefined);
  const now = await getMessageById(id);
  const text =
    action === "retry" ? `Retry started. Status now: ${now?.status ?? "unknown"}.`
    : action === "cancel" ? "Cancelled."
    : action === "send" ? `Sending now. Status: ${now?.status ?? "unknown"}.`
    : action === "hold" ? "Held for one more hour, then it goes."
    : action === "handback" ? `Chat handed back to Hermes; held messages go now. Status: ${now?.status ?? "unknown"}.`
    : "Marked as sent by you.";
  res.json({ text });
});

export default router;
