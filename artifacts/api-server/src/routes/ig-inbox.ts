import { Router, type IRouter } from "express";
import { requireAdmin } from "../lib/admin-auth";
import { getIgLastInboundAt, listIgConversations, listIgMessages, recordOutboundIg } from "../lib/ig-repo";
import { replyProblem, withinReplyWindow } from "../lib/ig-rules";
import { igConnected, sendIgText } from "../lib/ig-client";
import { instagramOn } from "../lib/owner-settings-state";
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

/** Last owner send, in ms. Enforces the one-second spacing. */
let lastSendAt = 0;

/** Owner-typed reply only. Nothing sends from automation. */
router.post("/admin/instagram/conversations/:igsid/reply", async (req, res) => {
  const igsid = Array.isArray(req.params.igsid) ? "" : req.params.igsid;
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  const problem = replyProblem({
    igsid,
    text,
    switchOn: instagramOn(),
    connected: igConnected(),
    lastInboundAt: await getIgLastInboundAt(igsid),
    msSinceLastSend: Date.now() - lastSendAt,
  });
  if (problem) {
    res.status(problem.status).json({ error: problem.error });
    return;
  }

  lastSendAt = Date.now();
  const sent = await sendIgText(igsid, text);
  if (!sent.ok) {
    res.status(502).json({ error: sent.error });
    return;
  }
  recordOwnerAudit(res, "instagram.owner_reply", { providerMessageId: sent.mid, characterCount: text.length });
  // Already sent: a storage failure must not read as a failed send (a retry would double-send); Meta's echo records it.
  const stored = await recordOutboundIg(igsid, sent.mid, text).then(() => true, () => false);
  res.json({ sent: true, igsid, state: "human", ...(stored ? {} : { warning: "Sent, but not saved here yet." }) });
});

export default router;
