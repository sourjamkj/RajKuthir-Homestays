import { Router, type IRouter } from "express";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { reviewKnowledgeCandidate } from "../lib/whatsapp-knowledge";
import { isValidKnowledgeCandidateId } from "../lib/wa-knowledge-rules";

const router: IRouter = Router();
const ACTIONS = { approve: "approve", reject: "reject", reconfirm: "reconfirm", retire: "retire" } as const;

// Telegram button taps via Agent Ryan. Bearer RYAN_TOKEN; 404 for everyone else and while it is unset.
// Idempotent: the store only changes an entry from the state the tap applies to, so a double tap is a no-op.
router.post("/ops/knowledge/review", async (req, res) => {
  if (!guestTokenMatches(req.headers.authorization, process.env["RYAN_TOKEN"]?.trim() ?? "")) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const id = req.body?.id;
  const action = ACTIONS[req.body?.action as keyof typeof ACTIONS];
  if (!isValidKnowledgeCandidateId(id) || !action) {
    res.status(400).json({ error: "Invalid knowledge review request." });
    return;
  }
  const entry = await reviewKnowledgeCandidate(id, action, "owner-telegram");
  if (!entry) {
    res.status(404).json({ error: "That fact no longer exists." });
    return;
  }
  const done = { approve: "approved", reject: "rejected", reconfirm: "approved", retire: "rejected" }[action];
  const text = action === "approve" && !entry.fact
    ? "There is no answer to approve yet. Reply to that message with the answer."
    : entry.status !== done
    ? `Already handled: "${entry.topic}" is now ${entry.status}.`
    : action === "approve" ? `Approved: "${entry.topic}". Hermes can use it until ${entry.reviewBy?.slice(0, 10)}.`
    : action === "reconfirm" ? `Thanks, "${entry.topic}" stays active until ${entry.reviewBy?.slice(0, 10)}.`
    : action === "retire" ? `Retired: "${entry.topic}". Hermes no longer uses it.`
    : `Rejected: "${entry.topic}".`;
  res.json({ text });
});

export default router;
