import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { invoiceHealth } from "../lib/invoice-selfcheck";
import { openIncidents, opsStatus } from "../lib/ops-watch";
import { recentLogs } from "../lib/log-tail";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { diagnose } from "../lib/ops-diagnose";

const router: IRouter = Router();

router.get("/healthz", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json(data);
});

/**
 * Whether invoice and confirmation PDFs can be made right now, from the
 * hourly self-check on a fictional booking. No guest data; safe to be public.
 */
router.get("/health/invoices", async (_req, res) => {
  const result = await invoiceHealth();
  res.setHeader("Cache-Control", "no-store");
  res.status(result.ok ? 200 : 503).json(result);
});

/**
 * Overall status from the ops watch: ok / degraded / down, and which checks
 * are open since when. No error text, no guest data. 503 while a P0/P1 is
 * open, so the outside uptime monitor fails too.
 */
router.get("/health/ops", (_req, res) => {
  const { httpStatus, body } = opsStatus();
  res.setHeader("Cache-Control", "no-store");
  res.status(httpStatus).json(body);
});

/**
 * Ryan's private digest: open incidents with summaries, and the last
 * warnings/errors (sanitised: no secrets, emails, phone numbers). Bearer
 * RYAN_TOKEN (24+ chars); 404 for everyone else and while it is unset.
 */
// `?? ""`: undefined would fall back to guestTokenMatches' default, Hermes's token.
const isRyan = (auth: string | undefined) => guestTokenMatches(auth, process.env["RYAN_TOKEN"]?.trim() ?? "");

router.get("/ops/digest", (req, res) => {
  if (!isRyan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({
    checkedAt: new Date().toISOString(),
    commit: process.env["RAILWAY_GIT_COMMIT_SHA"] ?? null,
    status: opsStatus().body,
    incidents: openIncidents(),
    recent: recentLogs(),
  });
});

/**
 * Ryan's diagnose readout, read-only: job runs, the outbox messages that need attention and
 * why each has not gone, open template holds, and the last 200 warnings/errors. Operational
 * fields only (lib/ops-diagnose.ts). Same lock as the digest.
 */
router.get("/ops/diagnose", async (req, res) => {
  if (!isRyan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json(await diagnose());
});

export default router;
