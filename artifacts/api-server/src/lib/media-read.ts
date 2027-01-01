import { createHash } from "node:crypto";
import { pool } from "@workspace/db";
import { askAboutFiles, siteGeminiKey } from "./id-reader";
import { logger } from "./logger";
import { extractWaMedia } from "./wa-crm-rules";
import { dropOldChatMedia, keepChatMedia } from "./wa-media";
import { ensureWaInboundTables } from "./wa-webhook";
import { downloadWhatsappMedia, isWhatsappConfigured } from "./whatsapp-client";
import { notifyOwner } from "./owner-alerts";
import { takeMediaBudget } from "./media-usage";
import { handleDepositScreenshot } from "./deposit-claim";
import { awaitsIds, documentIsId, ensureChatIdsTable, fileChatId, holdUnreadImage, releaseWaitingImage, waitingImages } from "./wa-id-intake";
import { allowMediaRead, createReadCache, MEDIA_PROMPT, MEDIA_SCHEMA, ownerCardFor, parseMediaRead, sniffImage, summaryNote, type MediaRead, type ReaderShare } from "./media-read-rules";

/**
 * Reads one screenshot (design: plans/media-understanding-design.md). Off unless MEDIA_READER=on.
 * Gemini reads first and Claude Haiku is the backup (owner, 15 Dec 2026); each has its own daily limits.
 * The reader keeps only the extract and logs nothing it read. A chat photo that is not an ID is also copied, sealed (wa-media.ts).
 * Images only go to Gemini (Google AI Studio, paid key) or the Anthropic API, never to Nemotron or any other model.
 */
const DEFAULT_MODEL = "claude-haiku-5-5";
const DEFAULT_GEMINI_MODEL = "gemini-3.6-flash";
const MAX_BYTES = 5 * 1024 * 1024;

export const mediaReaderOn = (): boolean => process.env["MEDIA_READER"]?.trim().toLowerCase() === "on";
const tag = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

/** The Gemini model for images; null when MEDIA_READER_GEMINI_MODEL=off or the service has no Gemini key. */
function geminiModel(): string | null {
  const set = process.env["MEDIA_READER_GEMINI_MODEL"]?.trim();
  if (set?.toLowerCase() === "off") return null;
  if (!siteGeminiKey()) return null;
  return set || DEFAULT_GEMINI_MODEL;
}

/** Reads by image content hash: the Instagram inbox scan sees the same images every 15 minutes. */
const readCache = createReadCache<MediaRead>();

/**
 * The same reads, kept in the database: every restart read the whole inbox's images again and used up Gemini's free
 * daily requests, which Hermes shares (27 Dec 2026). Only the hash and the extract are kept, never the image, and a
 * payment screenshot is not kept at all (its extract holds the payment reference).
 * shortcut: rows are never pruned (one small row per image), prune by created_at if the table grows large.
 */
let readsTable: Promise<unknown> | null = null;
const ensureReadsTable = () =>
  (readsTable ??= pool
    .query("CREATE TABLE IF NOT EXISTS media_reads (sha256 text PRIMARY KEY, read jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now())")
    .catch((e: { code?: string }) => {
      if (e?.code === "23505" || e?.code === "42P07") return; // two reads at once both tried to create it
      readsTable = null;
      throw e;
    }));

/** A database problem only means the image is read again. */
export async function savedRead(sha256: string): Promise<MediaRead | null> {
  try {
    await ensureReadsTable();
    const { rows } = await pool.query<{ read: MediaRead }>("SELECT read FROM media_reads WHERE sha256 = $1", [sha256]);
    return rows[0]?.read ?? null;
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Saved image read not found: database error");
    return null;
  }
}

export async function saveRead(sha256: string, read: MediaRead): Promise<void> {
  if (read.klass === "payment_proof") return;
  try {
    await ensureReadsTable();
    await pool.query("INSERT INTO media_reads (sha256, read) VALUES ($1, $2) ON CONFLICT (sha256) DO NOTHING", [sha256, JSON.stringify(read)]);
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Image read not saved");
  }
}

/** Null when the switch is off, every model's limit is hit, the file is not a usable image or every call fails. */
export async function readImage(bytes: Buffer, who: string, onLimit?: () => void, expected = false): Promise<MediaRead | null> {
  if (!mediaReaderOn() || bytes.length > MAX_BYTES) return null;
  const mime = sniffImage(bytes);
  if (!mime) return null;
  const key = createHash("sha256").update(bytes).digest("hex");
  const cached = readCache.get(key) ?? (await savedRead(key));
  if (cached) {
    readCache.set(key, cached);
    return cached;
  }
  const gemini = geminiModel();
  const order: Array<{ share: ReaderShare; model: string }> = [
    ...(gemini ? [{ share: "gemini" as const, model: gemini }] : []),
    { share: "claude", model: process.env["MEDIA_READER_MODEL"]?.trim() || DEFAULT_MODEL },
  ];
  let tried = false;
  for (const { share, model } of order) {
    if (!allowMediaRead(who, share, Date.now(), expected)) continue;
    if (!(await takeMediaBudget())) return null;
    tried = true;
    const raw = await askAboutFiles([{ filename: "image", mimeType: mime, fileData: bytes }], ["Image:"], MEDIA_PROMPT, MEDIA_SCHEMA, "Reading a chat image", model);
    const read = raw ? parseMediaRead(raw) : null;
    if (read) {
      readCache.set(key, read);
      await saveRead(key, read);
      return read;
    }
  }
  if (!tried) {
    logger.warn({ who: tag(who) }, "Image not read: daily read limit reached for every model");
    onLimit?.();
  }
  return null;
}

type WaImageMsg = { waId: string; phone: string; type: string; payload: unknown };

/**
 * For each WhatsApp image or document in a delivery: download it, read it, and return the note Hermes gets in its
 * caption. An ID (photo or PDF) is filed to the guest's stay and checked; a deposit screenshot is checked with
 * Razorpay; anything else that needs a person sends the owner a card. Never throws.
 */
export async function noteWhatsappImages(messages: WaImageMsg[], batched = false): Promise<Map<string, string>> {
  const notes = new Map<string, string>();
  for (const msg of messages) {
    try {
      if (msg.type === "image" && mediaReaderOn()) {
        const note = await noteImage(msg, batched);
        if (note) notes.set(msg.waId, note);
      } else if (msg.type === "document") {
        const note = await noteDocument(msg, batched);
        if (note) notes.set(msg.waId, note);
      }
    } catch (error) {
      logger.warn({ who: tag(msg.phone), err: error instanceof Error ? error.message : "unknown" }, "WhatsApp media note failed");
    }
  }
  return notes;
}

async function noteImage(msg: WaImageMsg, batched = false): Promise<string | null> {
  const mediaId = (msg.payload as { image?: { id?: unknown } })?.image?.id;
  if (typeof mediaId !== "string") return null;
  let read: MediaRead | null = null;
  let file: { bytes: Buffer; mimeType: string } | null = null;
  let limited = false;
  try {
    const got = await downloadWhatsappMedia(mediaId);
    if (got.ok) {
      file = got;
      read = await readImage(got.bytes, msg.phone, () => (limited = true), await awaitsIds(msg.phone));
    }
  } catch (error) {
    logger.warn({ who: tag(msg.phone), err: error instanceof Error ? error.message : "unknown" }, "WhatsApp image read failed");
  }
  logger.info({ who: tag(msg.phone), klass: read?.klass ?? "unread" }, "WhatsApp image read");
  if (file && read && read.klass !== "id_document") await keepChatMedia(mediaId, file);
  // An ID goes onto the guest's stay and through the ID check; a deposit screenshot is checked with Razorpay.
  // The two never cross: only an image read as an ID is filed, only one read as a payment is checked.
  let handled: string | null = null;
  if (read?.klass === "id_document" && read.confidence >= 0.5 && file) {
    handled = await fileChatId({ phone: msg.phone, waId: msg.waId, bytes: file.bytes, mimeType: file.mimeType, batched });
  } else if (read?.klass === "payment_proof" && read.confidence >= 0.5) {
    handled = await handleDepositScreenshot({ phone: msg.phone, waId: msg.waId, read });
  }
  // The note for a held photo promises only that it will be read; the owner card is raised with it.
  if (limited) handled = await holdUnreadImage(msg.phone, msg.waId).catch(() => null);
  const card = handled || limited ? null : ownerCardFor(read);
  if (card) {
    void notifyOwner({ event: "guest_wants_host", ...card, href: "/admin/whatsapp", dedupeKey: `media:${msg.waId}` }).catch(() => undefined);
  }
  return handled ?? summaryNote(read);
}

/**
 * Images the daily limit turned away are read again; one that is an ID is filed and checked like any other.
 * Anything else only raises the usual owner card: no payment is matched this late.
 */
export async function retryUnreadImages(): Promise<void> {
  if (!mediaReaderOn() || !isWhatsappConfigured()) return;
  for (const row of await waitingImages()) {
    const mediaId = (row.payload as { image?: { id?: unknown } })?.image?.id;
    if (typeof mediaId !== "string") continue;
    const got = await downloadWhatsappMedia(mediaId);
    if (!got.ok) continue;
    const read = await readImage(got.bytes, row.phone, undefined, await awaitsIds(row.phone));
    if (!read) continue;
    await releaseWaitingImage(row.waId);
    if (read.klass === "id_document" && read.confidence >= 0.5) {
      await fileChatId({ phone: row.phone, waId: row.waId, bytes: got.bytes, mimeType: got.mimeType });
      continue;
    }
    const card = ownerCardFor(read);
    if (card) {
      void notifyOwner({ event: "guest_wants_host", ...card, href: "/admin/whatsapp", dedupeKey: `media:${row.waId}` }).catch(() => undefined);
    }
  }
}

/** A PDF or photo sent as a document: filed and checked when it reads as an ID, otherwise left to Hermes as before. */
async function noteDocument(msg: WaImageMsg, batched = false): Promise<string | null> {
  const doc = (msg.payload as { document?: { id?: unknown; mime_type?: unknown; filename?: unknown } })?.document;
  if (typeof doc?.id !== "string") return null;
  const mime = typeof doc.mime_type === "string" ? doc.mime_type : null;
  const filename = typeof doc.filename === "string" ? doc.filename : null;
  const got = await downloadWhatsappMedia(doc.id);
  if (!got.ok) return null;
  const isId = await documentIsId(got.bytes, mime ?? got.mimeType, filename);
  logger.info({ who: tag(msg.phone), isId }, "WhatsApp document read");
  if (!isId) return null;
  return fileChatId({ phone: msg.phone, waId: msg.waId, bytes: got.bytes, mimeType: mime ?? got.mimeType, filename, batched });
}

/**
 * Copies guests' recent photos, voice notes and videos before WhatsApp deletes them, and drops copies older than
 * 90 days. No image is sent to a model here: a photo is kept only if it was already read and is not an ID.
 */
export async function saveRecentChatMedia(): Promise<number> {
  await dropOldChatMedia();
  if (!isWhatsappConfigured()) return 0;
  await ensureWaInboundTables();
  const { rows } = await pool.query<{ msg_type: string; payload: unknown }>(
    `SELECT m.msg_type, m.payload FROM wa_inbound_messages m
      WHERE m.direction = 'inbound' AND m.msg_type IN ('image', 'audio', 'video', 'sticker')
        AND m.created_at > now() - interval '7 days'
        AND NOT EXISTS (SELECT 1 FROM wa_media w WHERE w.media_id = m.payload -> m.msg_type ->> 'id')
      ORDER BY m.created_at LIMIT 50`,
  );
  let saved = 0;
  for (const row of rows) {
    const media = extractWaMedia(row.msg_type, row.payload);
    if (!media) continue;
    const got = await downloadWhatsappMedia(media.mediaId);
    if (!got.ok) {
      if (got.status === 410 || got.status === 413) await keepChatMedia(media.mediaId, null);
      continue;
    }
    const read = row.msg_type === "image" ? await savedRead(createHash("sha256").update(got.bytes).digest("hex")) : null;
    const safe = row.msg_type !== "image" || (read !== null && read.klass !== "id_document");
    if (await keepChatMedia(media.mediaId, safe ? got : null)) saved += 1;
  }
  if (saved) logger.info({ saved }, "Chat files saved");
  return saved;
}

const CHAT_ID_BACKFILL_KEY = "wa.backfill.chatIds.v1";

/**
 * One-off, on the first start with chat ID filing: IDs guests sent in the chat in the last two days, before
 * this existed, are filed and checked the same way. Images are read again (inside the daily cap); only one read
 * as an ID is filed, and nothing else is done with any file (no deposit check, no owner card, no Hermes note).
 * Remembered once it has run, so it never repeats.
 */
export async function backfillChatIdsOnce(): Promise<void> {
  try {
    const done = await pool.query("SELECT 1 FROM app_settings WHERE key = $1", [CHAT_ID_BACKFILL_KEY]);
    if (done.rowCount) return;
    await ensureChatIdsTable();
    const { rows } = await pool.query<{ wa_id: string; phone: string; msg_type: string; payload: unknown }>(
      `SELECT m.wa_id, m.phone, m.msg_type, m.payload FROM wa_inbound_messages m
        WHERE m.direction = 'inbound' AND m.msg_type IN ('image', 'document') AND m.created_at > now() - interval '48 hours'
          AND NOT EXISTS (SELECT 1 FROM wa_chat_ids c WHERE c.wa_id = m.wa_id)
        ORDER BY m.created_at LIMIT 20`,
    );
    let filed = 0;
    for (const row of rows) {
      const msg = { waId: row.wa_id, phone: row.phone, type: row.msg_type, payload: row.payload };
      try {
        if (msg.type === "document") {
          if (await noteDocument(msg)) filed += 1;
          continue;
        }
        const mediaId = (msg.payload as { image?: { id?: unknown } })?.image?.id;
        if (typeof mediaId !== "string" || !mediaReaderOn()) continue;
        const got = await downloadWhatsappMedia(mediaId);
        if (!got.ok) continue;
        const read = await readImage(got.bytes, msg.phone);
        if (read?.klass === "id_document" && read.confidence >= 0.5) {
          await fileChatId({ phone: msg.phone, waId: msg.waId, bytes: got.bytes, mimeType: got.mimeType });
          filed += 1;
        }
      } catch (error) {
        logger.warn({ who: tag(msg.phone), err: error instanceof Error ? error.message : "unknown" }, "Chat ID backfill: one file failed");
      }
    }
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [CHAT_ID_BACKFILL_KEY, JSON.stringify({ at: new Date().toISOString(), looked: rows.length, filed })],
    );
    logger.info({ looked: rows.length, filed }, "Chat ID backfill done");
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Chat ID backfill failed; it will try again on the next start");
  }
}
