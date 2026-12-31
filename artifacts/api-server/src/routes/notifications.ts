import { Router, type IRouter } from "express";
import { requireAdmin, sessionOf } from "../lib/admin-auth";
import { audit } from "../lib/owner-devices";
import {
  editMessageParams,
  getMessageById,
  listRecentMessages,
  markSentManually,
  pausedBookingIds,
  retryMessage,
  rescheduleMessage,
  setBookingPaused,
  setMessageStatus,
  restoreMessage,
  setPaused,
} from "../lib/notifications-repo";
import { previewWith, validateParams, validateReschedule } from "../lib/outbox-rules";
import { pool } from "@workspace/db";
import { runNotifications, scheduleUpcoming } from "../lib/notifications";
import { isWhatsappConfigured } from "../lib/whatsapp-client";
import { guestApiSendingOn } from "../lib/whatsapp-mode";
import { whatsappMode } from "../lib/owner-settings-state";
import { ensureReviewTables } from "../lib/reviews-migrate";

const router: IRouter = Router();

// Everything here is the guest message outbox: phone numbers and message
// bodies. Admin only, without exception.
router.use("/notifications", requireAdmin);

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function idFrom(raw: unknown): string {
  return Array.isArray(raw) ? "" : String(raw ?? "");
}

/** The outbox, newest first, plus whether sending is actually switched on. */
router.get("/notifications", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  // The Outbox schema is additive and may not exist yet on an older production
  // database. Ensure it before Drizzle selects the newly-added columns/enums.
  if (!(await ensureReviewTables())) {
    res.status(503).json({ error: "WhatsApp Outbox storage is not ready. The schema migration failed; check API logs." });
    return;
  }
  res.json({
    configured: isWhatsappConfigured(),
    enabled: guestApiSendingOn(),
    mode: whatsappMode(),
    messages: await listRecentMessages(200),
    pausedBookingIds: await pausedBookingIds(),
  });
});

/** Immediately drains all due pending outbox messages instead of waiting for the next 2-minute poll. */
router.post("/notifications/drain", async (_req, res) => {
  if (!isWhatsappConfigured()) {
    res.status(503).json({ error: "WhatsApp API is not configured." });
    return;
  }
  const result = await runNotifications();
  res.json(result);
});

const SEND_DEDUPE_WINDOW_MS = 5 * 60_000;

/** Releases a draft or scheduled message so it sends immediately. Guards against rapid double-sends. */
router.post("/notifications/:id/approve", async (req, res) => {
  const id = idFrom(req.params.id);

  if (!isUuid(id)) {
    res.status(400).json({ error: "Invalid message id." });
    return;
  }

  const existing = await getMessageById(id);
  if (!existing) {
    res.status(404).json({ error: "That message no longer exists." });
    return;
  }
  // Meta took it but could not deliver it: resending cannot duplicate anything, so no wait.
  const undelivered = existing.deliveryStatus === "failed";
  if (!undelivered && existing.sentAt && Date.now() - existing.sentAt.getTime() < SEND_DEDUPE_WINDOW_MS) {
    res.status(409).json({ error: "This message was just sent. Wait a few minutes before sending again." });
    return;
  }

  // Refuse to approve when WhatsApp mode is "manual" — the owner must send from their own phone.
  const currentMode = whatsappMode();
  if (currentMode === "manual") {
    res.status(409).json({
      error: "WhatsApp is in manual mode. Send this message from your own WhatsApp using the provided link, then mark it sent.",
      code: "WHATSAPP_MANUAL_MODE",
    });
    return;
  }

  const updated = undelivered ? await retryMessage(id) : await setMessageStatus(id, "pending", true);

  if (!updated) {
    res.status(404).json({ error: "That message no longer exists." });
    return;
  }

  // Send now rather than at the next 2-minute run (quiet hours still apply),
  // and wait for the drain so the caller's immediate refresh shows the updated status.
  if (isWhatsappConfigured()) await runNotifications().catch(() => undefined);
  res.json((await getMessageById(id)) ?? updated);
});

router.post("/notifications/:id/cancel", async (req, res) => {
  const id = idFrom(req.params.id);

  if (!isUuid(id)) {
    res.status(400).json({ error: "Invalid message id." });
    return;
  }

  const updated = await setMessageStatus(id, "cancelled");

  if (!updated) {
    res.status(404).json({ error: "That message no longer exists." });
    return;
  }

  res.json(updated);
});

/**
 * Manual mode: the owner sent this from their own WhatsApp. Marks it sent so
 * the API can never send it again later, and logs who did it.
 */
router.post("/notifications/:id/sent-manually", async (req, res) => {
  const id = idFrom(req.params.id);

  if (!isUuid(id)) {
    res.status(400).json({ error: "Invalid message id." });
    return;
  }

  const session = sessionOf(res);
  const updated = await markSentManually(id, session.via);

  if (!updated) {
    res.status(409).json({ error: "That message was already sent or cancelled." });
    return;
  }

  void audit({
    via: session.via,
    deviceId: session.via === "app" ? session.deviceId : null,
    action: "whatsapp.sent_manually",
    detail: { messageId: id, kind: updated.kind },
  });
  res.json(updated);
});

/** Owner controls on one unsent message: pause, resume, move to another time, edit the variables. */
async function control(req: { params: Record<string, unknown> }, res: Parameters<typeof sessionOf>[0], action: string, run: (id: string, existing: NonNullable<Awaited<ReturnType<typeof getMessageById>>>) => Promise<{ error?: string; row?: unknown }>) {
  const id = idFrom(req.params["id"]);
  if (!isUuid(id)) return void (res as any).status(400).json({ error: "Invalid message id." });
  const existing = await getMessageById(id);
  if (!existing) return void (res as any).status(404).json({ error: "That message no longer exists." });
  const out = await run(id, existing);
  if (out.error || !out.row) return void (res as any).status(409).json({ error: out.error ?? "That message has already gone out or was cancelled." });
  const session = sessionOf(res);
  void audit({ via: session.via, deviceId: session.via === "app" ? session.deviceId : null, action: `whatsapp.${action}`, detail: { messageId: id, kind: existing.kind } });
  (res as any).json(out.row);
}

router.post("/notifications/:id/pause", (req, res) => control(req, res, "pause", async (id) => ({ row: await setPaused(id, true) })));
router.post("/notifications/:id/resume", (req, res) => control(req, res, "resume", async (id) => ({ row: await setPaused(id, false) })));
router.post("/notifications/:id/restore", (req, res) => control(req, res, "restore", async (id) => ({ row: await restoreMessage(id) })));

router.post("/notifications/:id/reschedule", (req, res) =>
  control(req, res, "reschedule", async (id, existing) => {
    const { rows } = existing.bookingId
      ? await pool.query<{ check_out: string }>("SELECT check_out::text FROM bookings WHERE id = $1", [existing.bookingId])
      : { rows: [] as Array<{ check_out: string }> };
    const check = validateReschedule(req.body?.sendAfter, new Date(), rows[0]?.check_out ?? null);
    return check.ok ? { row: await rescheduleMessage(id, check.at) } : { error: check.error };
  }),
);

router.patch("/notifications/:id", (req, res) =>
  control(req, res, "edit", async (id, existing) => {
    const check = validateParams(req.body?.templateParams, existing.templateParams);
    if (!check.ok) return { error: check.error };
    return { row: await editMessageParams(id, check.params, previewWith(existing.preview, existing.templateParams, check.params)) };
  }),
);

/** Pause or resume every unsent message of one booking (the owner is handling that guest personally). */
router.post("/notifications/bookings/:bookingId/:action", async (req, res) => {
  const bookingId = idFrom(req.params.bookingId);
  const action = idFrom(req.params.action);
  if (!isUuid(bookingId) || (action !== "pause" && action !== "resume")) {
    res.status(400).json({ error: "Invalid request." });
    return;
  }
  await setBookingPaused(bookingId, action === "pause", typeof req.body?.reason === "string" ? req.body.reason : undefined);
  const session = sessionOf(res);
  void audit({ via: session.via, deviceId: session.via === "app" ? session.deviceId : null, action: `whatsapp.booking_${action}`, detail: { bookingId } });
  res.json({ paused: action === "pause" });
});

/**
 * Re-runs the scheduler without sending, so the owner can see what would be
 * queued for current bookings before switching sending on.
 */
router.post("/notifications/refresh", async (_req, res) => {
  const queued = await scheduleUpcoming();
  res.json({ queued });
});

/** Schedules and drains now, rather than waiting for the 15-minute cron. */
router.post("/notifications/run", async (_req, res) => {
  res.json(await runNotifications());
});

export default router;
