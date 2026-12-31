import { guestTier } from "../lib/booking-flow-rules";
import { stayIdsVerified } from "../lib/guest-onboarding-repo";
import { balanceSettled } from "../lib/invoices";
import { STAY_DETAILS_TEMPLATE } from "../lib/templates-v2";
import { Router, type IRouter } from "express";
import { queueWaResumeReply } from "../lib/ai-retry-queue";
import { requireAdmin, sessionOf } from "../lib/admin-auth";
import { audit } from "../lib/owner-devices";
import { logger } from "../lib/logger";
import type { Response } from "express";
import { isWithin24h } from "../lib/wa-webhook-rules";
import { sendOwnerWhatsappReply } from "../lib/wa-owner-reply";
import {
  getOrCreateConversation,
  getWaCrmContext,
  getWaMediaForMessage,
  listWaConversations,
  listWaMessages,
  markWaConversationRead,
  searchBookingsForCrm,
  setConversationState,
  storeOutbound,
  updateWaCrmMetadata,
} from "../lib/wa-webhook";
import { chatMedia } from "../lib/wa-media";
import { isWhatsappEnabled, markRead, sendTemplate, toWhatsappNumber, uploadMedia } from "../lib/whatsapp-client";
import { checkoutTemplateName, confirmationTemplateName, invoiceTemplateName, prettyDate, renderTemplatePreview, verificationTemplateName } from "../lib/whatsapp-templates";
import { buildCrmTemplateOptions } from "../lib/wa-crm-rules";
import { subscribeWaInboxEvents } from "../lib/wa-events";
import { priceCheck, readParty } from "./book";
import { bookUrlFor } from "../lib/mcp-guest-rules";
import { staffContacts, staffRole } from "../lib/staff-wa";
import { createOrRefreshOnboarding } from "../lib/guest-onboarding-repo";
import { bookings, db, pool } from "@workspace/db";
import { eq } from "drizzle-orm";
import { buildConfirmation, buildInvoice } from "../lib/invoices";
import { confirmationProblem, invoiceProblem } from "../lib/invoice-rules";
import { depositPaidAtFor, depositRefundReference, depositTokenFor } from "../lib/deposit-repo";
import { depositTemplatesOn } from "../lib/deposit-rules";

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

/** Real-time Server-Sent Events stream for the admin WhatsApp CRM. */
router.get("/admin/whatsapp/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-store, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type: "ready", at: new Date().toISOString() })}\n\n`);

  const unsub = subscribeWaInboxEvents((ev) => {
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
  });
  const keepalive = setInterval(() => {
    res.write(": ping\n\n");
  }, 25_000);
  keepalive.unref?.();

  req.on("close", () => {
    clearInterval(keepalive);
    unsub();
  });
});

/** Owner-only inbox conversation summaries. */
router.get("/admin/whatsapp/conversations", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const limit = limitFromQuery(req.query.limit, 200);
  const phone = typeof req.query.phone === "string" && /^\d{10,15}$/.test(req.query.phone) ? req.query.phone : undefined;
  const rows = await listWaConversations(limit, phone);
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

/** Full CRM context for one conversation (notes, tags, booking, deposit, IDs, enquiry, AI queue). */
router.get("/admin/whatsapp/conversations/:phone/context", async (req, res) => {
  const phone = phoneFromParam(Array.isArray(req.params.phone) ? null : req.params.phone);
  if (!phone) {
    res.status(400).json({ error: "Invalid WhatsApp phone number." });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.json(await getWaCrmContext(phone));
});

/** Updates CRM metadata (name, tags, private host notes, or linked booking). */
router.patch("/admin/whatsapp/conversations/:phone/crm", async (req, res) => {
  const phone = phoneFromParam(Array.isArray(req.params.phone) ? null : req.params.phone);
  if (!phone) {
    res.status(400).json({ error: "Invalid WhatsApp phone number." });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const bookingId =
    body.assignedBookingId === null || body.assignedBookingId === ""
      ? null
      : typeof body.assignedBookingId === "string"
        ? body.assignedBookingId.trim()
        : undefined;
  if (bookingId && !/^[0-9a-f-]{36}$/i.test(bookingId)) {
    res.status(400).json({ error: "Invalid booking ID." });
    return;
  }
  // The form sends the name on every save, so only a name that was changed goes to the booking.
  const name = typeof body.contactName === "string" ? body.contactName.trim().slice(0, 120) : "";
  const before = name ? await getWaCrmContext(phone) : null;
  await updateWaCrmMetadata(phone, {
    ...(body.contactName !== undefined ? { contactName: typeof body.contactName === "string" ? body.contactName : null } : {}),
    ...(body.tags !== undefined ? { tags: Array.isArray(body.tags) ? body.tags.map(String) : [] } : {}),
    ...(body.hostNotes !== undefined ? { hostNotes: typeof body.hostNotes === "string" ? body.hostNotes : null } : {}),
    ...(bookingId !== undefined ? { assignedBookingId: bookingId } : {}),
  });
  if (before?.booking && name !== (before.contactName ?? before.booking.guestName)) {
    // The confirmation and invoice print the booking's name. Only on the guest's own booking: a companion's chat can be linked to it too.
    await pool.query(
      `UPDATE bookings SET guest_name = $2, updated_at = now()
        WHERE id = $1 AND right(regexp_replace(COALESCE(guest_phone, ''), '\\D', '', 'g'), 10) = right($3, 10)`,
      [before.booking.id, name, phone],
    );
  }
  recordOwnerAudit(res, "whatsapp.conversation.crm_update", { phone });
  res.json(await getWaCrmContext(phone));
});

/** Marks a thread read in CRM and sends a Meta read receipt for the latest inbound message. */
router.post("/admin/whatsapp/conversations/:phone/read", async (req, res) => {
  const phone = phoneFromParam(Array.isArray(req.params.phone) ? null : req.params.phone);
  if (!phone) {
    res.status(400).json({ error: "Invalid WhatsApp phone number." });
    return;
  }
  const latestWaId = await markWaConversationRead(phone);
  if (latestWaId) void markRead(latestWaId);
  res.json({ ok: true, markedWaId: latestWaId });
});

/** Server-computed live villa quote + prefilled Book & Pay link for CRM quick-quote insertion. */
router.post("/admin/whatsapp/conversations/:phone/quote", async (req, res) => {
  const phone = phoneFromParam(Array.isArray(req.params.phone) ? null : req.params.phone);
  if (!phone) {
    res.status(400).json({ error: "Invalid WhatsApp phone number." });
    return;
  }
  const parsed = readParty(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const checked = await priceCheck(parsed.party, 0);
  if (
    !checked.available ||
    !checked.checkIn ||
    !checked.checkOut ||
    checked.totalPaise === undefined ||
    checked.advancePaise === undefined
  ) {
    res.json({ available: false, reason: checked.reason, nextFree: checked.nextFree });
    return;
  }
  const bookUrl = bookUrlFor({
    checkIn: checked.checkIn,
    checkOut: checked.checkOut,
    adults: parsed.party.adults,
    children: parsed.party.children,
    pets: parsed.party.pets,
  });
  const totalRupees = Math.round(checked.totalPaise / 100);
  const advanceRupees = Math.round(checked.advancePaise / 100);
  const replyText =
    `Here is your stay quote for Raj Kuthir Homestays – Sobuj Potro (${prettyDate(checked.checkIn)} to ${prettyDate(checked.checkOut)}, ${checked.nights} night${checked.nights === 1 ? "" : "s"}):\n` +
    `• Villa total: ₹${totalRupees.toLocaleString("en-IN")}\n` +
    `• Advance to hold (${checked.advancePercent}%): ₹${advanceRupees.toLocaleString("en-IN")}\n` +
    `• Refundable security deposit: ₹2,500 (paid online before check-in, refunded after check-out)\n` +
    `• Book direct in one step: ${bookUrl}`;
  res.json({
    available: true,
    totalPaise: checked.totalPaise,
    advancePaise: checked.advancePaise,
    advancePercent: checked.advancePercent,
    nights: checked.nights,
    bookUrl,
    replyText,
  });
});

/** Admin proxy for WhatsApp Cloud media (guest IDs, payment screenshots, voice notes). */
router.get("/admin/whatsapp/media/:waId", async (req, res) => {
  const waId = typeof req.params.waId === "string" ? req.params.waId.trim() : "";
  if (!waId || waId.length > 256) {
    res.status(400).json({ error: "Invalid message id." });
    return;
  }
  const media = await getWaMediaForMessage(waId);
  if (!media) {
    res.status(404).json({ error: "No media found for this message." });
    return;
  }
  const downloaded = await chatMedia(media.mediaId);
  if (!downloaded.ok) {
    res.status(downloaded.status).json({ error: downloaded.error });
    return;
  }
  res.setHeader("Content-Type", downloaded.mimeType);
  res.setHeader("Cache-Control", "private, max-age=300");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (media.filename) {
    const safeName = media.filename.replace(/["\r\n]/g, "_");
    res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
  }
  res.send(downloaded.bytes);
});

/** Lists all enabled WhatsApp templates (including PDF & dynamic link templates) with defaults from the linked booking. */
router.get("/admin/whatsapp/templates", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const rawPhone = typeof req.query.phone === "string" ? phoneFromParam(req.query.phone) : null;
  const ctx = rawPhone ? await getWaCrmContext(rawPhone) : null;
  let confirmationErr: string | null = null;
  let invoiceErr: string | null = null;
  let refundRef: string | null = null;
  if (ctx?.booking?.id) {
    const [bRow] = await db.select().from(bookings).where(eq(bookings.id, ctx.booking.id)).limit(1);
    if (bRow) {
      confirmationErr = confirmationProblem(bRow);
      invoiceErr = invoiceProblem(bRow);
    }
    refundRef = await depositRefundReference(ctx.booking.id).catch(() => null);
  }
  const templates = buildCrmTemplateOptions({
    guestName: ctx?.booking?.guestName ?? ctx?.contactName ?? ctx?.latestEnquiry?.name ?? null,
    arrive: ctx?.booking?.checkIn ? prettyDate(ctx.booking.checkIn) : null,
    depart: ctx?.booking?.checkOut ? prettyDate(ctx.booking.checkOut) : null,
    reference: ctx?.booking?.reference ?? null,
    hasBooking: Boolean(ctx?.booking),
    confirmationReady: Boolean(ctx?.booking) && confirmationErr === null,
    confirmationProblem: confirmationErr,
    invoiceReady: Boolean(ctx?.booking) && invoiceErr === null,
    invoiceProblem: invoiceErr,
    depositPaid: ctx?.booking?.depositStatus === "paid",
    inHouse: guestTier(ctx?.booking ? { ...ctx.booking, depositPaid: ctx.booking.depositStatus === "paid", idsVerified: await stayIdsVerified(ctx.booking.id).catch(() => false), balancePaid: await balanceSettled(ctx.booking.id) } : null, new Date()) === "in_house",
    refundRef,
    pets: ctx?.booking?.pets ?? ctx?.latestEnquiry?.pets ?? null,
    verificationTemplate: verificationTemplateName(),
    checkoutTemplate: checkoutTemplateName(),
    confirmationTemplate: confirmationTemplateName(),
    invoiceTemplate: invoiceTemplateName(),
    depositTemplatesOn: depositTemplatesOn(process.env),
    buttonTemplatesOn: process.env["WHATSAPP_BUTTON_TEMPLATES"]?.trim().toLowerCase() === "on",
    poushMelaOn: process.env["WHATSAPP_POUSH_MELA_TEMPLATE"]?.trim().toLowerCase() === "on",
  });
  res.json({ templates });
});

/** Searches non-cancelled bookings so the owner can link an OTA conversation manually. */
router.get("/admin/whatsapp/bookings/search", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const q = typeof req.query.q === "string" ? req.query.q : "";
  res.json({ bookings: await searchBookingsForCrm(q) });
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
  // Hermes answers what the guest asked meanwhile, in one message, with the host's replies as context.
  void queueWaResumeReply(phone).catch(() => undefined);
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
  const params: string[] = Array.isArray(req.body?.params) ? req.body.params.map(String) : [];
  const urlButtonParam = typeof req.body?.urlButtonParam === "string" ? req.body.urlButtonParam.trim() : undefined;
  const requestedBookingId =
    typeof req.body?.bookingId === "string" && /^[0-9a-f-]{36}$/i.test(req.body.bookingId.trim())
      ? req.body.bookingId.trim()
      : null;
  const headerDocument = req.body?.headerDocument && typeof req.body.headerDocument === "object"
    ? { mediaId: String(req.body.headerDocument.mediaId), filename: String(req.body.headerDocument.filename) }
    : undefined;
  // Manual toggle: force a fresh verification token even if urlButtonParam was provided
  const forceFreshToken = req.body?.forceFreshToken === true;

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

  const confirmationTpl = confirmationTemplateName();
  const invoiceTpl = invoiceTemplateName();
  const crmCtx = await getWaCrmContext(phone).catch(() => null);
  // Only use CRM context booking if it's confirmed (getWaCrmContext now enforces this,
  // but defend in depth here as well).
  let resolvedBookingId: string | null =
    requestedBookingId ??
    (crmCtx?.booking?.status === "confirmed" ? crmCtx.booking.id : null) ??
    null;

  // Auto-generate verification token for verification templates when phone has a booking
  // forceFreshToken forces a new token even if urlButtonParam was explicitly provided
  let finalUrlButtonParam = urlButtonParam;
  const isVerificationTemplate = finalTemplateName === verificationTemplateName() || finalTemplateName === "rk_verification_reminder";
  const shouldGenerateToken = isVerificationTemplate && (!finalUrlButtonParam || forceFreshToken);
  if (shouldGenerateToken) {
    try {
      if (!resolvedBookingId) {
        const phoneNorm = toWhatsappNumber(phone);
        if (phoneNorm) {
          // Guests type "+91 …", a leading 0, spaces, or just the ten digits, and
          // the booking keeps whichever they typed. Comparing the last ten digits
          // is the only form that matches all of them; an equality check misses
          // "+919876543210" against "919876543210" and drops the button.
          const { rows } = await pool.query<{ id: string }>(
            `SELECT b.id FROM bookings b
               WHERE b.status = 'confirmed'
                 AND right(regexp_replace(COALESCE(b.guest_phone, ''), '\\D', '', 'g'), 10) = right($1, 10)
               ORDER BY b.check_in DESC LIMIT 1`,
            [phoneNorm],
          );
          resolvedBookingId = rows[0]?.id ?? null;
        }
      }
      if (resolvedBookingId) {
        const onboarding = await createOrRefreshOnboarding(resolvedBookingId);
        if (onboarding?.token) {
          finalUrlButtonParam = onboarding.token;
        }
      }
    } catch (e) {
      logger.warn({ err: e, phoneEnd: phone.replace(/\D/g, "").slice(-4) }, "Failed to auto-generate verification token, sending without button");
    }
  }

  // The ID-request templates carry an "Upload ID" URL button; Meta refuses the
  // send with #131008 when that parameter is absent. Say so in the console
  // instead of passing Meta's terse error through to the owner.
  if (isVerificationTemplate && !finalUrlButtonParam) {
    res.status(422).json({
      error:
        "No confirmed booking matches this number, so the ID verification link could not be created. " +
        "Open Guests → Send verification for this booking, or link the guest's booking to this chat first.",
    });
    return;
  }

  if (params.some((v) => !v.trim())) {
    const needsAllFilled = finalTemplateName !== invoiceTpl && finalTemplateName !== confirmationTpl;
    if (needsAllFilled) {
      res.status(422).json({ error: "Fill in every required template field before sending (empty fields are rejected by Meta)." });
      return;
    }
  }

  // Deposit URL button templates require the booking's deposit token.
  const needsDepositButton =
    finalTemplateName === "rk_checkin_deposit" ||
    finalTemplateName === "rk_checkin_reminder_deposit" ||
    finalTemplateName === "rk_checkin_welcome_deposit" ||
    finalTemplateName === STAY_DETAILS_TEMPLATE;
  if (needsDepositButton && !finalUrlButtonParam) {
    if (!resolvedBookingId) {
      res.status(422).json({ error: "Link a booking to this chat first so the security deposit payment link can be attached." });
      return;
    }
    const deposit = await depositTokenFor(resolvedBookingId);
    if (!deposit) {
      res.status(422).json({ error: "No refundable deposit link is available for this booking yet." });
      return;
    }
    finalUrlButtonParam = deposit.token;
  }

  try {
    let finalHeaderDocument = headerDocument;
    let finalParams = [...params];
    let markInvoiceSent = false;

    // Booking Confirmation + House Rules PDF (or customized WHATSAPP_CONFIRMATION_TEMPLATE)
    if (finalTemplateName === confirmationTpl && !finalHeaderDocument) {
      if (!resolvedBookingId) {
        res.status(422).json({ error: "Link a booking to this chat first so the Booking Confirmation PDF can be generated." });
        return;
      }
      const built = await buildConfirmation(resolvedBookingId);
      if (!built.ok) {
        res.status(built.status).json({ error: built.error });
        return;
      }
      const media = await uploadMedia({ bytes: built.invoice.pdf, mimeType: "application/pdf", filename: built.invoice.filename });
      if (!media.ok) {
        res.status(502).json({ error: `Confirmation PDF upload refused: ${media.error}` });
        return;
      }
      finalHeaderDocument = { mediaId: media.mediaId, filename: built.invoice.filename };
      const fallbackFirst = built.invoice.content.billedTo.name.split(/\s+/)[0] || "there";
      const fallbackRef = built.invoice.content.stay.reference ?? built.invoice.content.number;
      finalParams = [finalParams[0]?.trim() || fallbackFirst, finalParams[1]?.trim() || fallbackRef];
    }

    // Guest Invoice PDF (WHATSAPP_INVOICE_TEMPLATE)
    if (invoiceTpl && finalTemplateName === invoiceTpl && !finalHeaderDocument) {
      if (!resolvedBookingId) {
        res.status(422).json({ error: "Link a booking to this chat first so the Guest Invoice PDF can be issued." });
        return;
      }
      const built = await buildInvoice(resolvedBookingId);
      if (!built.ok) {
        res.status(built.status).json({ error: built.error });
        return;
      }
      const media = await uploadMedia({ bytes: built.invoice.pdf, mimeType: "application/pdf", filename: built.invoice.filename });
      if (!media.ok) {
        res.status(502).json({ error: `Invoice PDF upload refused: ${media.error}` });
        return;
      }
      finalHeaderDocument = { mediaId: media.mediaId, filename: built.invoice.filename };
      const fallbackFirst = built.invoice.content.billedTo.name.split(/\s+/)[0] || "there";
      finalParams = [finalParams[0]?.trim() || fallbackFirst, built.invoice.content.number];
      markInvoiceSent = true;
    }

    // Owner's steps 8-9: the Wi-Fi and contacts poster only to a guest staying now with the deposit paid.
    if (finalTemplateName === "rk_checkin_welcome" || finalTemplateName === "rk_checkin_welcome_deposit" || finalTemplateName === STAY_DETAILS_TEMPLATE) {
      const [stay] = resolvedBookingId
        ? await db.select({ status: bookings.status, checkIn: bookings.checkIn, checkOut: bookings.checkOut }).from(bookings).where(eq(bookings.id, resolvedBookingId)).limit(1)
        : [];
      const paid = resolvedBookingId ? (await depositPaidAtFor(resolvedBookingId).catch(() => null)) !== null : false;
      const idsVerified = resolvedBookingId ? await stayIdsVerified(resolvedBookingId).catch(() => false) : false;
      const balancePaid = resolvedBookingId ? await balanceSettled(resolvedBookingId) : false;
      if (!stay || guestTier({ ...stay, depositPaid: paid, idsVerified, balancePaid }, new Date()) !== "in_house") {
        res.status(422).json({ error: "The Wi-Fi and contacts go only to a guest staying now whose IDs are all verified, ₹2,500 deposit paid and no balance left. Link their booking, verify the IDs or record the payment first." });
        return;
      }
    }

    // Owner, 22 Dec 2026: guests get no PDF but the confirmation and the invoice; the welcome is the Stay details link.
    if (finalTemplateName === "rk_checkin_welcome" || finalTemplateName === "rk_checkin_welcome_deposit") {
      res.status(422).json({ error: "The Wi-Fi poster welcome is retired. Send \"Check-in welcome + Stay details link\" instead." });
      return;
    }

    const result = await sendTemplate({
      to: phone,
      templateName: finalTemplateName,
      languageCode: "en",
      params: finalParams,
      urlButtonParam: finalUrlButtonParam,
      headerDocument: finalHeaderDocument,
      manual: true,
    });

    if (!result.ok) {
      res.status(result.retryable ? 502 : 503).json({ error: result.error, retryable: result.retryable });
      return;
    }

    if (markInvoiceSent && resolvedBookingId) {
      await pool
        .query("UPDATE guest_invoices SET whatsapp_sent_at = now(), whatsapp_to = $2 WHERE booking_id = $1", [resolvedBookingId, phone])
        .catch(() => undefined);
    }

    // Mirror the full guest-facing message into the inbox so the owner sees what the guest saw
    const preview = renderTemplatePreview(finalTemplateName, finalParams, finalHeaderDocument?.filename);
    await getOrCreateConversation(phone);
    await storeOutbound({
      waId: result.providerMessageId,
      phone,
      type: "template",
      text: preview,
      // `manual` is what stops the automation repeating it; this copy replaces sendTemplate's own.
      payload: { source: "admin_template", templateName: finalTemplateName, params: finalParams, manual: true },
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
