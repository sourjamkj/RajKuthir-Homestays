import { Router, type IRouter } from "express";

import { requireAdmin } from "../lib/admin-auth";
import {
  campaignsEnabled,
  cancelCampaign,
  createCampaign,
  deleteDraft,
  failedRecipients,
  getCampaign,
  listCampaigns,
  loadAudience,
  startCampaign,
} from "../lib/campaign-repo";
import { FIRST_NAME, paramsFor, parseCampaignInput, renderBody } from "../lib/campaign-rules";
import { recordOwnerAudit } from "./wa-inbox";

const router: IRouter = Router();
const isId = (raw: unknown): raw is string => typeof raw === "string" && /^[0-9a-f-]{36}$/i.test(raw);

/** Who a campaign would reach right now, with a sample message. */
async function audienceView() {
  const audience = await loadAudience();
  return {
    count: audience.recipients.length,
    sample: audience.recipients.slice(0, 8).map((r) => r.firstName),
    left: audience.left,
  };
}

router.get("/admin/campaigns", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ enabled: campaignsEnabled(), firstNameMarker: FIRST_NAME, campaigns: await listCampaigns(), audience: await audienceView() });
});

router.post("/admin/campaigns", requireAdmin, async (req, res) => {
  const parsed = parseCampaignInput(req.body);
  if (!parsed.ok) {
    res.status(422).json({ error: parsed.error });
    return;
  }
  const id = await createCampaign(parsed.value);
  recordOwnerAudit(res, "campaign.draft", { id, templateName: parsed.value.templateName });
  res.status(201).json({ id });
});

router.get("/admin/campaigns/:id", requireAdmin, async (req, res) => {
  const id = req.params.id;
  if (!isId(id)) {
    res.status(400).json({ error: "Invalid campaign." });
    return;
  }
  const campaign = await getCampaign(id);
  if (!campaign) {
    res.status(404).json({ error: "That campaign no longer exists." });
    return;
  }
  const audience = await audienceView();
  res.setHeader("Cache-Control", "no-store");
  res.json({
    campaign,
    audience,
    preview: renderBody(campaign.body, paramsFor(campaign.params, audience.sample[0] ?? "Riya")),
    problems: campaign.status === "draft" ? [] : await failedRecipients(id),
  });
});

/**
 * The owner's Send. `recipients` must be the count the owner was shown; if the
 * guest list changed since, nothing starts and the new count comes back.
 */
router.post("/admin/campaigns/:id/send", requireAdmin, async (req, res) => {
  const id = req.params.id;
  const expected = Number(req.body?.recipients);
  if (!isId(id) || !Number.isInteger(expected) || expected < 1) {
    res.status(400).json({ error: "Invalid request." });
    return;
  }
  if (!campaignsEnabled()) {
    res.status(503).json({ error: "Campaign sending is switched off. Set WHATSAPP_CAMPAIGNS=on in Railway to allow it." });
    return;
  }
  const outcome = await startCampaign(id, expected);
  if (!outcome.ok) {
    const error =
      outcome.reason === "audience_changed"
        ? `The guest list changed: this would now reach ${outcome.recipients} guests. Check it and press Send again.`
        : outcome.reason === "empty"
          ? "No guest has a recorded yes to offers yet."
          : "This campaign was already sent or stopped.";
    res.status(409).json({ error, recipients: outcome.recipients ?? null });
    return;
  }
  recordOwnerAudit(res, "campaign.send", { id, recipients: outcome.recipients });
  res.json({ started: true, recipients: outcome.recipients });
});

router.post("/admin/campaigns/:id/cancel", requireAdmin, async (req, res) => {
  const id = req.params.id;
  if (!isId(id)) {
    res.status(400).json({ error: "Invalid campaign." });
    return;
  }
  const done = await cancelCampaign(id);
  if (done) recordOwnerAudit(res, "campaign.stop", { id });
  res.json({ stopped: done });
});

router.delete("/admin/campaigns/:id", requireAdmin, async (req, res) => {
  const id = req.params.id;
  if (!isId(id)) {
    res.status(400).json({ error: "Invalid campaign." });
    return;
  }
  res.json({ deleted: await deleteDraft(id) });
});

export default router;
