import { createHash } from "node:crypto";
import { askAboutFiles } from "./id-reader";
import { logger } from "./logger";
import { downloadWhatsappMedia } from "./whatsapp-client";
import { notifyOwner } from "./owner-alerts";
import { handleDepositScreenshot } from "./deposit-claim";
import { allowMediaRead, MEDIA_PROMPT, MEDIA_SCHEMA, ownerCardFor, parseMediaRead, sniffImage, summaryNote, type MediaRead } from "./media-read-rules";

/**
 * Reads one screenshot with Claude Haiku (design: plans/media-understanding-design.md). Off unless MEDIA_READER=on.
 * The image bytes live only in memory for this call; the extract is all that is kept or passed on, and nothing read is logged.
 * Images only go to the Anthropic API, never to Nemotron or any other model.
 */
const DEFAULT_MODEL = "claude-haiku-5-5";
const MAX_BYTES = 5 * 1024 * 1024;

export const mediaReaderOn = (): boolean => process.env["MEDIA_READER"]?.trim().toLowerCase() === "on";
const tag = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

/** Null when the switch is off, a cap is hit, the file is not a usable image or the call fails. */
export async function readImage(bytes: Buffer, who: string): Promise<MediaRead | null> {
  if (!mediaReaderOn() || bytes.length > MAX_BYTES) return null;
  const mime = sniffImage(bytes);
  if (!mime || !allowMediaRead(who)) return null;
  const raw = await askAboutFiles(
    [{ filename: "image", mimeType: mime, fileData: bytes }],
    ["Image:"],
    MEDIA_PROMPT,
    MEDIA_SCHEMA,
    "Reading a chat image",
    process.env["MEDIA_READER_MODEL"]?.trim() || DEFAULT_MODEL,
  );
  return raw ? parseMediaRead(raw) : null;
}

type WaImageMsg = { waId: string; phone: string; type: string; payload: unknown };

/**
 * For each WhatsApp image in a delivery: download it, read it, and return the note Hermes gets in the image's caption.
 * A payment, an instruction-bearing image or an unreadable one also sends the owner a card. Never throws.
 */
export async function noteWhatsappImages(messages: WaImageMsg[]): Promise<Map<string, string>> {
  const notes = new Map<string, string>();
  if (!mediaReaderOn()) return notes;
  for (const msg of messages) {
    const mediaId = msg.type === "image" ? (msg.payload as { image?: { id?: unknown } })?.image?.id : null;
    if (typeof mediaId !== "string") continue;
    let read: MediaRead | null = null;
    try {
      const file = await downloadWhatsappMedia(mediaId);
      if (file.ok) read = await readImage(file.bytes, msg.phone);
    } catch (error) {
      logger.warn({ who: tag(msg.phone), err: error instanceof Error ? error.message : "unknown" }, "WhatsApp image read failed");
    }
    // A deposit screenshot for a stay waiting on its deposit is checked with Razorpay instead of going to the owner.
    const depositNote = read?.klass === "payment_proof" && read.confidence >= 0.5
      ? await handleDepositScreenshot({ phone: msg.phone, waId: msg.waId, read })
      : null;
    notes.set(msg.waId, depositNote ?? summaryNote(read));
    const card = depositNote ? null : ownerCardFor(read);
    if (card) {
      void notifyOwner({ event: "guest_wants_host", ...card, href: "/admin/whatsapp", dedupeKey: `media:${msg.waId}` }).catch(() => undefined);
    }
    logger.info({ who: tag(msg.phone), klass: read?.klass ?? "unread" }, "WhatsApp image read");
  }
  return notes;
}
