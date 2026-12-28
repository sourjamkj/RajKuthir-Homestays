import { Router, type IRouter } from "express";
import { requireAdmin } from "../lib/admin-auth";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { ensureCollabTables, listCollabOffers, listCollabTrace } from "../lib/collab-repo";
import { creatorAnalysis, graphUsername } from "../lib/collab-cmo-rules";
import { fetchCreatorPublicStats } from "../lib/ig-client";
import { reviewCollabOffer } from "../lib/collab-service";
import { negotiationLearning } from "../lib/collab-negotiate";
import { logger } from "../lib/logger";
import { recordOwnerAudit } from "./wa-inbox";
import { priceCheck, readParty } from "../routes/book";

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

/** Agent Ryan's check of any creator (scripts/creator.py): the Approve card's analysis, from Meta's lookup alone. Read-only. */
router.get("/ops/collab/creator", async (req, res) => {
  if (!guestTokenMatches(req.headers.authorization, process.env["RYAN_TOKEN"]?.trim() ?? "")) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const name = graphUsername(typeof req.query["handle"] === "string" ? req.query["handle"] : "");
  if (!name) {
    res.status(400).json({ text: "Give an Instagram name, like @creator." });
    return;
  }
  const { stats, reason } = await fetchCreatorPublicStats(name);
  res.json({
    text: stats
      ? creatorAnalysis({ handle: `@${name}`, followers: null, avgViews: null, contentTheme: null, mentionsStay: false, publicStats: stats })
      : `No figures for @${name}. ${reason}.`,
  });
});

/** What creator negotiations taught us, with proposed style changes. Owner console or Ryan (RYAN_TOKEN). */
async function sendLearning(req: { query: Record<string, unknown> }, res: { setHeader: (k: string, v: string) => void; json: (b: unknown) => void; status: (n: number) => { json: (b: unknown) => void } }) {
  res.setHeader("Cache-Control", "no-store");
  const days = Math.max(7, Math.min(365, Number(req.query["days"]) || 90));
  try {
    res.json(await negotiationLearning(days));
  } catch (error) {
    logger.error({ err: error }, "Could not summarise collab negotiations");
    res.status(500).json({ error: "Could not load the negotiation summary." });
  }
}
router.get("/admin/collab/learning", requireAdmin, (req, res) => void sendLearning(req, res));
router.get("/ops/collab/learning", (req, res) => {
  if (!guestTokenMatches(req.headers.authorization, process.env["RYAN_TOKEN"]?.trim() ?? "")) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  void sendLearning(req, res);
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

/** How each creator chat was handled (route, offer engine step, owner card), newest first, so a miss can be traced. */
router.get("/admin/collab/trace", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    res.json({ trace: (await ensureCollabTables()) ? await listCollabTrace(100) : [] });
  } catch (error) {
    logger.error({ err: error }, "Could not list collab trace");
    res.status(500).json({ error: "Could not load the collab trace." });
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

/** Check availability and pricing for collab negotiation via quote_stay tool. */
router.post("/ops/collab/quote", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const { checkIn, checkOut, adults = 2, children = 0, pets = 0 } = req.body;

  if (!checkIn || !checkOut) {
    return res.status(400).json({ error: "checkIn and checkOut are required" });
  }

  try {
    const read = readParty({ checkIn, checkOut, adults, children, pets });
    if (!read.ok) {
      return res.status(400).json({ error: read.error || "Invalid party" });
    }

    const quote = await priceCheck(read.party, 0);

    return res.json({
      available: quote.available,
      checkIn,
      checkOut,
      nights: quote.nights,
      totalPaise: quote.totalPaise,
      advancePaise: quote.advancePaise,
      nextFree: quote.nextFree,
      reason: quote.reason,
    });
  } catch (error) {
    logger.error({ err: error }, "Collab quote failed");
    return res.status(500).json({ error: "Could not check availability" });
  }
});

export default router;
