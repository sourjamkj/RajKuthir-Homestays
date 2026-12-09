import { Router, type IRouter } from "express";
import { requireAdmin } from "../lib/admin-auth";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { runInboxConvert, syncAndCategorizeInboxes } from "../lib/inbox-convert";
import { logger } from "../lib/logger";

const router: IRouter = Router();

/** Read-only backfill & categorization scan across Instagram (Graph API + DB), WhatsApp, and Enquiries. Sends zero messages. */
router.post("/admin/inbox/sync", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const summary = await syncAndCategorizeInboxes({ fetchIgGraph: true });
    res.json({
      igBackfill: summary.igBackfill,
      counts: summary.counts,
      scanned: summary.counts.total,
    });
  } catch (error) {
    logger.error({ err: error }, "Inbox sync failed");
    res.status(500).json({ error: "Could not sync and categorize inboxes." });
  }
});

/** Admin manual trigger for categorized auto-convert (no-op send when hermesAutoConvert is OFF). */
router.post("/admin/inbox/convert", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    res.json(await runInboxConvert({ fetchIgGraph: true }));
  } catch (error) {
    logger.error({ err: error }, "Admin inbox convert failed");
    res.status(500).json({ error: "Inbox convert run failed." });
  }
});

/** Internal ops endpoint for Ryan/cron (Bearer RYAN_TOKEN, or 404 when unset). */
router.post("/ops/inbox/convert", async (req, res) => {
  if (!guestTokenMatches(req.headers.authorization, process.env["RYAN_TOKEN"]?.trim() ?? "")) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json(await runInboxConvert({ fetchIgGraph: true }));
});

export default router;
