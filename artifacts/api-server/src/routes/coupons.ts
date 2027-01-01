import { Router, type IRouter } from "express";

import { requireAdmin } from "../lib/admin-auth";
import { parseNewCoupon, windowPeakProblem } from "../lib/coupon-rules";
import { createCoupon, ensureCouponTables, listCoupons, markDeliverablesReceived, setCouponActive, setCouponDinner, setCouponPosts } from "../lib/coupons-repo";
import { postsNote } from "../lib/collab-stay-rules";
import { logger } from "../lib/logger";
import { getPeaks } from "../lib/rates-repo";

/**
 * The owner's collaborator codes: create, list with uses, switch off or on.
 * Owner only. The checkout checks every use (coupon-checkout.ts), peak nights included.
 */
const router: IRouter = Router();

router.get("/admin/coupons", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    res.json({ coupons: (await ensureCouponTables()) ? await listCoupons() : [] });
  } catch (error) {
    logger.error({ err: error }, "Could not list coupons");
    res.status(500).json({ error: "Could not load the codes." });
  }
});

router.post("/admin/coupons", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const parsed = parseNewCoupon(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    const peakProblem = windowPeakProblem(parsed.value.stayFrom, parsed.value.stayTo, await getPeaks());
    if (peakProblem) {
      res.status(400).json({ error: peakProblem });
      return;
    }
    if (!(await ensureCouponTables())) throw new Error("coupon tables missing");
    const coupon = await createCoupon(parsed.value);
    logger.info({ couponId: coupon.id, label: coupon.label, kind: coupon.kind }, "Coupon code created");
    res.status(201).json(coupon);
  } catch (error) {
    logger.error({ err: error }, "Could not create coupon");
    res.status(500).json({ error: "Could not create the code." });
  }
});

router.post("/admin/coupons/:id/active", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/.test(id) || typeof req.body?.active !== "boolean") {
    res.status(400).json({ error: "Say which code and whether it is on." });
    return;
  }
  try {
    await setCouponActive(id, req.body.active);
    res.status(204).end();
  } catch (error) {
    logger.error({ err: error }, "Could not switch coupon");
    res.status(500).json({ error: "Could not change the code." });
  }
});

/** The free Cafe Soi dinner on or off for a code. */
router.post("/admin/coupons/:id/cafe-dinner", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/.test(id) || typeof req.body?.cafeDinner !== "boolean") {
    res.status(400).json({ error: "Say which code and whether the dinner is included." });
    return;
  }
  try {
    await setCouponDinner(id, req.body.cafeDinner);
    logger.info({ couponId: id, cafeDinner: req.body.cafeDinner }, "Coupon dinner changed");
    res.status(204).end();
  } catch (error) {
    logger.error({ err: error }, "Could not change coupon dinner");
    res.status(500).json({ error: "Could not change the dinner." });
  }
});

/** The posts agreed on a code: what the confirmation, the stay page and the collab WhatsApp notes list. */
router.post("/admin/coupons/:id/posts", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const id = String(req.params.id);
  const posts = typeof req.body?.posts === "string" ? postsNote(req.body.posts) : undefined;
  // 500: it has to fit in one WhatsApp template variable beside the rest of the message.
  if (!/^[0-9a-f-]{36}$/.test(id) || posts === undefined || (posts?.length ?? 0) > 500) {
    res.status(400).json({ error: "Write the posts, one per line, in 500 characters or fewer." });
    return;
  }
  try {
    if (!(await ensureCouponTables())) throw new Error("coupon tables missing");
    await setCouponPosts(id, posts);
    logger.info({ couponId: id }, "Coupon agreed posts changed");
    res.status(204).end();
  } catch (error) {
    logger.error({ err: error }, "Could not change coupon posts");
    res.status(500).json({ error: "Could not save the posts." });
  }
});

/** The creator's posts are in: stops the post reminders for this code's stays. */
router.post("/admin/coupons/:id/deliverables-received", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/.test(id)) {
    res.status(400).json({ error: "Say which code." });
    return;
  }
  try {
    await markDeliverablesReceived(id);
    res.status(204).end();
  } catch (error) {
    logger.error({ err: error }, "Could not mark collab posts received");
    res.status(500).json({ error: "Could not save that." });
  }
});

export default router;
