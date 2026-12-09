import { Router, type IRouter } from "express";
import { requireAdmin } from "../lib/admin-auth";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { ensureCollabTables, listCollabOffers } from "../lib/collab-repo";
import { reviewCollabOffer } from "../lib/collab-service";
import { logger } from "../lib/logger";
import { recordOwnerAudit } from "./wa-inbox";

const router: IRouter = Router();
const ACTIONS = { approve: "approve", reject: "reject" } as const;

/** Agent Ryan Telegram inline button callback (`cl:a:<id>` / `cl:r:<id>`). Bearer RYAN_TOKEN; 404 when unset. */
router.post("/ops/collab/review", async (req, res) => {
  if (!guestTokenMatches(req.headers.authorization, process.env["RYAN_TOKEN"]?.trim() ?? "")) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const id = typeof req.body?.id === "string" ? req.body.id : "";
  const action = ACTIONS[req.body?.action as keyof typeof ACTIONS];
  if (!/^[0-9a-f-]{36}$/i.test(id) || !action) {
    res.status(400).json({ error: "Invalid collab review request." });
    return;
  }
  const result = await reviewCollabOffer(id, action, "owner-telegram");
  if (result.status === "not_found") {
    res.status(404).json({ error: result.text });
    return;
  }
  res.json({ text: result.text });
});

/** Owner console queue of creator collab proposals (pending, approved, sent, rejected). */
router.get("/admin/collab/offers", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    res.json({ offers: (await ensureCollabTables()) ? await listCollabOffers(50) : [] });
  } catch (error) {
    logger.error({ err: error }, "Could not list collab offers");
    res.status(500).json({ error: "Could not load collab requests." });
  }
});

/** Web console fallback for Approve / Reject (identical atomic transition + coupon creation to Telegram tap). */
router.post("/admin/collab/offers/:id/review", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const id = Array.isArray(req.params.id) ? "" : req.params.id;
  const action = ACTIONS[req.body?.action as keyof typeof ACTIONS];
  if (!/^[0-9a-f-]{36}$/i.test(id) || !action) {
    res.status(400).json({ error: "Invalid collab review request." });
    return;
  }
  const result = await reviewCollabOffer(id, action, "owner-console");
  if (result.status === "not_found") {
    res.status(404).json({ error: result.text });
    return;
  }
  recordOwnerAudit(res, `collab.${action}`, { collabId: id, status: result.status });
  res.json(result);
});

export default router;
