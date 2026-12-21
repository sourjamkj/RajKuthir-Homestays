import { Router, type IRouter } from "express";

import { requireAdmin } from "../lib/admin-auth";
import { buildDesk } from "../lib/desk-rules";
import { readDesk } from "../lib/desk-repo";
import { todayInIndia } from "../lib/guest-lookup";

const router: IRouter = Router();

/** The Front desk: every guest once, whichever way they reached us, and who is coming and going this week. */
router.get("/admin/desk", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(buildDesk(await readDesk(todayInIndia())));
});

export default router;
