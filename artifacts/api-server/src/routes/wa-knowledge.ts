import { Router, type IRouter } from "express";
import { requireAdmin, sessionOf } from "../lib/admin-auth";
import { audit } from "../lib/owner-devices";
import { addKnowledgeCandidate, mineKnowledgeCandidates, listBusinessKnowledge, reviewKnowledgeCandidate, type KnowledgeStatus } from "../lib/whatsapp-knowledge";
import { hermesMetrics } from "../lib/hermes-metrics";
import { isValidKnowledgeCandidateId } from "../lib/wa-knowledge-rules";

const router: IRouter = Router();
router.use("/admin/whatsapp/knowledge", requireAdmin);
router.use("/admin/whatsapp/metrics", requireAdmin);

router.get("/admin/whatsapp/knowledge", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const status = typeof req.query.status === "string" ? req.query.status : undefined;
  if (status && !["pending", "approved", "rejected"].includes(status)) {
    res.status(400).json({ error: "Invalid knowledge status." });
    return;
  }
  const scope = (typeof req.query.scope === "string" ? req.query.scope : undefined) as "guest" | "owner_strategy" | undefined;
  if (scope && !["guest", "owner_strategy"].includes(scope)) {
    res.status(400).json({ error: "Invalid knowledge scope." });
    return;
  }
  res.json({ entries: await listBusinessKnowledge(status as KnowledgeStatus | undefined, scope) });
});

router.post("/admin/whatsapp/knowledge/candidates", async (req, res) => {
  const topic = typeof req.body?.topic === "string" ? req.body.topic : "";
  const fact = typeof req.body?.fact === "string" ? req.body.fact : "";
  const source = typeof req.body?.source === "string" ? req.body.source : "owner console";
  const scope = req.body?.scope === "owner_strategy" ? "owner_strategy" : "guest";
  if (!topic.trim() || topic.length > 100 || !fact.trim() || fact.length > 2000 || source.length > 300) {
    res.status(400).json({ error: "Provide a topic (1–100 chars), fact (1–2,000 chars) and source (max 300 chars)." });
    return;
  }
  const entry = await addKnowledgeCandidate({ topic, fact, source, scope });
  const session = sessionOf(res);
  void audit({ via: session.via, deviceId: session.via === "app" ? session.deviceId : null, action: "whatsapp.knowledge.candidate_created", detail: { id: entry.id, topic: entry.topic } });
  res.status(201).json({ entry });
});

router.get("/admin/whatsapp/metrics", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const days = Math.min(Math.max(Math.floor(Number(req.query.days) || 30), 1), 365);
  res.json(await hermesMetrics(days));
});

router.post("/admin/whatsapp/knowledge/mine", async (_req, res) => {
  const counts = await mineKnowledgeCandidates();
  const session = sessionOf(res);
  void audit({ via: session.via, deviceId: session.via === "app" ? session.deviceId : null, action: "whatsapp.knowledge.mined", detail: counts });
  res.json(counts);
});

router.post("/admin/whatsapp/knowledge/:id/:decision", async (req, res) => {
  const id = String(req.params.id ?? "");
  const decision = req.params.decision;
  if (!isValidKnowledgeCandidateId(id) || (decision !== "approve" && decision !== "reject" && decision !== "reconfirm")) {
    res.status(400).json({ error: "Invalid knowledge review request." });
    return;
  }
  const session = sessionOf(res);
  const entry = await reviewKnowledgeCandidate(id, decision, session.via === "app" ? `owner-app:${session.deviceId}` : "owner");
  if (!entry) {
    res.status(404).json({ error: "Knowledge candidate not found." });
    return;
  }
  void audit({ via: session.via, deviceId: session.via === "app" ? session.deviceId : null, action: `whatsapp.knowledge.${decision === "reconfirm" ? "reconfirmed" : decision + "d"}`, detail: { id, topic: entry.topic } });
  res.json({ entry });
});

export default router;
