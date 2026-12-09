import { Router, type IRouter } from "express";
import { requireAdmin } from "../lib/admin-auth";
import { runInboxConvert } from "../lib/inbox-convert";

const router: IRouter = Router();

/** One scan pass: categorize every bot-owned WhatsApp/Instagram conversation and
 * auto-send only when the owner has switched `hermesAutoConvert` on. Admin-only. */
router.post("/api/ops/inbox/convert", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const result = await runInboxConvert();
  res.json(result);
});

export default router;
