import { Router, type IRouter } from "express";
import { requireAdmin, sessionOf } from "../lib/admin-auth";
import { audit } from "../lib/owner-devices";
import { logger } from "../lib/logger";
import type { Response } from "express";
import { isWithin24h } from "../lib/wa-webhook-rules";
import { sendOwnerWhatsappReply } from "../lib/wa-owner-reply";
import {
  getOrCreateConversation,
  listWaConversations,
  listWaMessages,
  setConversationState,
  storeOutbound,
} from "../lib/wa-webhook";
import { toWhatsappNumber, isWhatsappEnabled, sendTemplate } from "../lib/whatsapp-client";
import { renderTemplatePreview, verificationTemplateName } from "../lib/whatsapp-templates";
import { staffContacts, staffRole } from "../lib/staff-wa";
import { readFile } from "node:fs/promises";
import { findPackPdf } from "../lib/arrival-pack";
import { withHouseRules } from "../lib/house-rules";
import { uploadMedia } from "../lib/whatsapp-client";

const router: IRouter = Router();

function phoneFromParam(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 32) return null;
  return toWhatsappNumber(value);
}

function limitFromQuery(value: unknown, fallback = 100): number {
  const parsed = typeof value === "string" ? Number(value) : fallback;
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 200) : fallback;
}

export function recordOwnerAudit(res: Response, action: string, detail: Record<string, unknown>): void {
  const session = sessionOf(res);
  void audit({
    via: session.via,
    deviceId: session.via === "app" ? session.deviceId : null,
    action,
    detail,
  });
}

router.use("/admin/whatsapp", requireAdmin);

/** Owner-only inbox conversation summaries. */
router.get("/admin/whatsapp/conversations", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const rows = await listWaConversations(100);
  res.json({
    conversations: rows.map((row) => ({
      ...row,
      replyWindowOpen: isWithin24h(row.lastInboundAt),
      staffRole: staffRole(row.phone),
    })),
    // Staff always listed, even before the first message, so the owner can open their log.
    staff: staffContacts(),
  });
});

/** Owner-only message history for one guest. Raw provider payloads are withheld. */
router.get("/admin/whatsapp/conversations/:phone/messages", async (req, res) => {
  const phone = phoneFromParam(Array.isArray(req.params.phone) ? null : req.params.phone);
  if (!phone) {
    res.status(400).json({ error: "Invalid WhatsApp phone number." });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({ phone, messages: await listWaMessages(phone, limitFromQuery(req.query.limit)) });
});

/** Human takeover is sticky until the owner explicitly resumes the agent. */
router.post("/admin/whatsapp/conversations/:phone/takeover", async (req, res) => {
  const phone = phoneFromParam(Array.isArray(req.params.phone) ? null : req.params.phone);
  if (!phone) {
    res.status(400).json({ error: "Invalid WhatsApp phone number." });
    return;
  }
  await getOrCreateConversation(phone);
  await setConversationState(phone, "human");
  recordOwnerAudit(res, "whatsapp.conversation.takeover", { phone });
  res.json({ phone, state: "human" });
});

router.post("/admin/whatsapp/conversations/:phone/resume", async (req, res) => {
  const phone = phoneFromParam(Array.isArray(req.params.phone) ? null : req.params.phone);
  if (!phone) {
    res.status(400).json({ error: "Invalid WhatsApp phone number." });
    return;
  }
  await getOrCreateConversation(phone);
  await setConversationState(phone, "bot");
  recordOwnerAudit(res, "whatsapp.conversation.resume", { phone });
  res.json({ phone, state: "bot" });
});

/**
 * Manual text reply. It deliberately uses free-form text only while the
 * WhatsApp 24-hour customer-service window is open. Outside that window the
 * owner must use an approved template via the existing template workflow.
 */
router.post("/admin/whatsapp/conversations/:phone/reply", async (req, res) => {
  const phone = phoneFromParam(Array.isArray(req.params.phone) ? null : req.params.phone);
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!phone || !text || text.length > 4096) {
    res.status(400).json({ error: "Enter a valid phone number and a message of 1–4096 characters." });
    return;
  }
  const result = await sendOwnerWhatsappReply(phone, text, "console");
  if (!result.ok) {
    res.status(result.status).json({ error: result.error, ...(result.code ? { code: result.code } : {}), ...(result.retryable !== undefined ? { retryable: result.retryable } : {}) });
    return;
  }

  recordOwnerAudit(res, "whatsapp.owner_reply", {
    phone,
    providerMessageId: result.providerMessageId,
    characterCount: text.length,
  });
  res.json({ sent: true, phone, state: "human", providerMessageId: result.providerMessageId });
});

/**
 * Send a template message via the WhatsApp Business API.
 * Body: { phone, templateName?, params[], urlButtonParam?, headerDocument? }
 * If templateName is omitted, uses the current active verification template via verificationTemplateName().
 * phone: E.164 digits (no +), e.g. "919876543210"
 */
router.post("/admin/whatsapp/send-template", async (req, res) => {
  const phone = phoneFromParam(Array.isArray(req.body?.phone) ? null : req.body?.phone);
  const templateName = typeof req.body?.templateName === "string" ? req.body.templateName.trim() : "";
  const params = Array.isArray(req.body?.params) ? req.body.params.map(String) : [];
  const urlButtonParam = typeof req.body?.urlButtonParam === "string" ? req.body.urlButtonParam.trim() : undefined;
  const headerDocument = req.body?.headerDocument && typeof req.body.headerDocument === "object"
    ? { mediaId: String(req.body.headerDocument.mediaId), filename: String(req.body.headerDocument.filename) }
    : undefined;

  if (!phone) {
    res.status(400).json({ error: "Phone number is required." });
    return;
  }

  if (!isWhatsappEnabled()) {
    res.status(503).json({ error: "WhatsApp Business API is not enabled or not configured." });
    return;
  }

  // Honor WHATSAPP_VERIFICATION_TEMPLATE (e.g. rk_verification_reminder_deposit) when omitted or legacy name passed.
  const finalTemplateName =
    !templateName || templateName === "rk_verification_reminder"
      ? verificationTemplateName()
      : templateName;
  if (!/^[a-z0-9_]{1,64}$/.test(finalTemplateName)) {
    res.status(400).json({ error: "Invalid WhatsApp template name." });
    return;
  }

  try {
    let finalHeaderDocument = headerDocument;

    // Special handling for checkin_welcome: upload Wi-Fi poster + house rules PDF as document header
    if (finalTemplateName === "rk_checkin_welcome") {
      const packPdf = findPackPdf();
      if (!packPdf) {
        res.status(500).json({ error: "Wi-Fi poster PDF (assets/arrival-pack.pdf) is missing." });
        return;
      }
      const filename = "raj-kuthir-wifi-and-contacts.pdf";
      const pdfWithRules = await withHouseRules(await readFile(packPdf));
      const media = await uploadMedia({ bytes: pdfWithRules, mimeType: "application/pdf", filename });
      if (!media.ok) {
        res.status(500).json({ error: `Poster upload refused: ${media.error}` });
        return;
      }
      finalHeaderDocument = { mediaId: media.mediaId, filename };
    }

    const result = await sendTemplate({
      to: phone,
      templateName: finalTemplateName,
      languageCode: "en",
      params,
      urlButtonParam,
      headerDocument: finalHeaderDocument,
    });

    if (!result.ok) {
      res.status(result.retryable ? 502 : 503).json({ error: result.error, retryable: result.retryable });
      return;
    }

    // Mirror the full guest-facing message into the inbox so the owner sees what the guest saw
    const preview = renderTemplatePreview(finalTemplateName, params, finalHeaderDocument?.filename);
    await getOrCreateConversation(phone);
    await storeOutbound({
      waId: result.providerMessageId,
      phone,
      type: "template",
      text: preview,
      payload: { source: "admin_template", templateName: finalTemplateName, params },
    });
    recordOwnerAudit(res, "whatsapp.send_template", {
      phone,
      templateName: finalTemplateName,
      providerMessageId: result.providerMessageId,
    });

    res.json({ sent: true, providerMessageId: result.providerMessageId });
  } catch (error) {
    logger.error({ err: error }, "Failed to send template message");
    res.status(500).json({ error: "Failed to send template message." });
  }
});

export default router;
