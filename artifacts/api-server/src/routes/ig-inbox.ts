import { Router, type IRouter } from "express";
import { requireAdmin } from "../lib/admin-auth";
import { listIgConversations, listIgMessages } from "../lib/ig-repo";
import { sendOwnerIgReply } from "../lib/ig-owner-reply";
import { withinReplyWindow } from "../lib/ig-rules";
import { recordOwnerAudit } from "./wa-inbox";

const router: IRouter = Router();

function limitFromQuery(value: unknown, fallback = 100): number {
  const parsed = typeof value === "string" ? Number(value) : fallback;
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 200) : fallback;
}

router.use("/admin/instagram", requireAdmin);

/** Owner-only, read-only Instagram conversation list. Nothing is sent from here. */
router.get("/admin/instagram/conversations", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const rows = await listIgConversations(100);
  res.json({
    conversations: rows.map((row) => ({ ...row, replyWindowOpen: withinReplyWindow(row.lastInboundAt) })),
  });
});

/** Owner-only message history for one guest. Provider mids are withheld. */
router.get("/admin/instagram/conversations/:igsid/messages", async (req, res) => {
  const igsid = Array.isArray(req.params.igsid) ? null : req.params.igsid;
  if (!igsid || !/^\d{1,32}$/.test(igsid)) {
    res.status(400).json({ error: "Invalid Instagram account id." });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({ igsid, messages: await listIgMessages(igsid, limitFromQuery(req.query.limit)) });
});

/** Owner-typed reply only. Nothing sends from automation. */
router.post("/admin/instagram/conversations/:igsid/reply", async (req, res) => {
  const igsid = Array.isArray(req.params.igsid) ? "" : req.params.igsid;
  const text = typeof req.body?.text === "string" ? req.body.text : "";
  const sent = await sendOwnerIgReply(igsid, text);
  if (!sent.ok) {
    res.status(sent.status).json({ error: sent.error });
    return;
  }
  recordOwnerAudit(res, "instagram.owner_reply", { providerMessageId: sent.mid, characterCount: text.trim().length });
  res.json({ sent: true, igsid, state: "human", ...(sent.stored ? {} : { warning: "Sent, but not saved here yet." }) });
});

export default router;
