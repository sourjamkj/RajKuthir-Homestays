import { Router, type IRouter } from "express";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { getMessageById, markSentManually, retryMessage, setMessageStatus } from "../lib/notifications-repo";
import { runNotifications } from "../lib/notifications";
import { isWhatsappConfigured } from "../lib/whatsapp-client";
import { recordOwnerAudit } from "./wa-inbox";

const router: IRouter = Router();
const ACTIONS = { r: "retry", c: "cancel", m: "sent" } as const;

/**
 * Agent Ryan Telegram button callback (`wm:r|c|m:<id>`): retry, cancel or "I sent it myself" for a
 * failed WhatsApp message. Bearer RYAN_TOKEN; 404 when it does not match. Same rules as the console.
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
  const done =
    action === "retry" ? await retryMessage(id)
    : action === "cancel" ? await setMessageStatus(id, "cancelled")
    : await markSentManually(id, "telegram");
  recordOwnerAudit(res, `outbox.${action}`, { messageId: id, changed: Boolean(done) });
  if (!done) {
    res.json({ text: `Nothing to do: this message is already ${before.status}.` });
    return;
  }
  if (action === "retry" && isWhatsappConfigured()) await runNotifications().catch(() => undefined);
  const now = await getMessageById(id);
  const text = action === "retry" ? `Retry started. Status now: ${now?.status ?? "unknown"}.` : action === "cancel" ? "Cancelled." : "Marked as sent by you.";
  res.json({ text });
});

export default router;
