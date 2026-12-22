import { Router, type IRouter } from "express";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { todayInIndia } from "../lib/guest-lookup";
import { applyBookingUpdate, previewBookingUpdate, type IncomingFile } from "../lib/booking-update-repo";
import { logger } from "../lib/logger";

/**
 * Agent Ryan's /booking (Sourja, 21 Dec 2026): the owner sends a channel PDF, a photo, a screenshot or
 * plain text on Telegram, the site reads it and answers with the before and after, and the stay changes
 * only when the owner taps Save. No AI on Ryan's side; the reading happens here. Every save is in the
 * booking edit history as "Ryan". Off unless RYAN_BOOKING_UPDATES=on.
 * Bearer RYAN_TOKEN; 404 for everyone else and while it is unset.
 */
const router: IRouter = Router();
const ryan = (authorization: string | undefined) => guestTokenMatches(authorization, process.env["RYAN_TOKEN"]?.trim() ?? "");
const on = () => process.env["RYAN_BOOKING_UPDATES"]?.trim().toLowerCase() === "on";

const MIME = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
const MAX_FILES = 4;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

function filesOf(body: unknown): IncomingFile[] | { error: string } {
  const list = (body as { files?: unknown })?.files;
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_FILES) return { error: `Send at most ${MAX_FILES} files at a time.` };
  const files: IncomingFile[] = [];
  let total = 0;
  for (const f of list as Array<{ mime?: unknown; data?: unknown }>) {
    const mime = typeof f?.mime === "string" ? f.mime.toLowerCase() : "";
    if (!MIME.has(mime) || typeof f.data !== "string") return { error: "Only PDFs and photos (JPEG, PNG, WebP) can be read." };
    const fileData = Buffer.from(f.data, "base64");
    total += fileData.length;
    if (!fileData.length || total > MAX_TOTAL_BYTES) return { error: "Those files are too large (8 MB in all)." };
    files.push({ mimeType: mime, fileData });
  }
  return files;
}

router.post("/ops/bookings/update-preview", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  if (!on()) {
    res.status(409).json({ error: "Booking updates from Ryan are off. Turn on RYAN_BOOKING_UPDATES on the site to use them." });
    return;
  }
  const text = typeof req.body?.text === "string" ? req.body.text.slice(0, 4000) : "";
  const files = filesOf(req.body);
  if ("error" in files) {
    res.status(400).json({ error: files.error });
    return;
  }
  if (!files.length && !text.trim()) {
    res.status(400).json({ error: "Send a file, a photo or the change in words." });
    return;
  }
  try {
    const preview = await previewBookingUpdate(text, files, todayInIndia());
    if (!preview.ok) {
      res.status(422).json({ error: preview.error });
      return;
    }
    res.json(preview);
  } catch (error) {
    logger.error({ err: error }, "Ryan booking update preview failed");
    res.status(500).json({ error: "Could not read that just now. Nothing was changed; try again in a minute." });
  }
});

router.post("/ops/bookings/update-apply", async (req, res) => {
  if (!ryan(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  if (!on()) {
    res.status(409).json({ error: "Booking updates from Ryan are off." });
    return;
  }
  const id = typeof req.body?.id === "string" && /^[0-9a-f-]{36}$/i.test(req.body.id) ? req.body.id : null;
  const action = req.body?.action === "save" ? "save" : req.body?.action === "cancel" ? "cancel" : null;
  if (!id || !action) {
    res.status(400).json({ error: "Invalid request." });
    return;
  }
  const result = await applyBookingUpdate(id, action === "save");
  if (!result.ok) {
    res.status(409).json({ error: result.error });
    return;
  }
  res.json({ ...result, saved: action === "save" });
});

export default router;
