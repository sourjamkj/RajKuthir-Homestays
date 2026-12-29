import { pool } from "@workspace/db";

import { openFile, sealFile } from "./id-file-crypto";
import { logger } from "./logger";
import { extractWaMedia } from "./wa-crm-rules";
import { ensureWaInboundTables } from "./wa-webhook";
import { downloadWhatsappMedia, isWhatsappConfigured } from "./whatsapp-client";

/**
 * Our own copy of the files guests send in the WhatsApp chat. Meta deletes them after 7 days, so the
 * console's older chat photos stopped opening (29 Dec 2026). Sealed like guest IDs, since many are IDs.
 * shortcut: files over 5 MB are not kept and copies go after 90 days (the database volume is 500 MB), raise both on a bigger volume.
 */
const MAX_KEPT_BYTES = 5 * 1024 * 1024;

const SQL = `
CREATE TABLE IF NOT EXISTS wa_media (
  media_id   text PRIMARY KEY,
  mime_type  text,
  file_data  bytea, -- null: too large to keep, or already gone at Meta, so it is not fetched again
  created_at timestamptz NOT NULL DEFAULT now()
);`;

let ready: Promise<unknown> | null = null;
function ensureTable(): Promise<unknown> {
  ready ??= pool.query(SQL).catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

/** The saved copy, else the file from Meta, saved on the way. A database problem never stops the download. */
export async function chatMedia(mediaId: string): ReturnType<typeof downloadWhatsappMedia> {
  try {
    await ensureTable();
    const { rows } = await pool.query<{ mime_type: string; file_data: Buffer }>(
      "SELECT mime_type, file_data FROM wa_media WHERE media_id = $1 AND file_data IS NOT NULL",
      [mediaId],
    );
    if (rows[0]) return { ok: true, bytes: openFile(rows[0].file_data), mimeType: rows[0].mime_type };
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Saved chat file could not be read");
  }

  const got = await downloadWhatsappMedia(mediaId);
  const never = got.ok ? got.bytes.length > MAX_KEPT_BYTES : got.status === 410 || got.status === 413;
  if (got.ok || never) {
    await pool
      .query("INSERT INTO wa_media (media_id, mime_type, file_data) VALUES ($1, $2, $3) ON CONFLICT (media_id) DO NOTHING", [
        mediaId,
        got.ok ? got.mimeType : null,
        got.ok && !never ? sealFile(got.bytes) : null,
      ])
      .catch((error) => logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Chat file not saved"));
  }
  return got;
}

/** Saves every file guests sent in the last 7 days that has no copy yet, and drops copies older than 90 days. */
export async function saveRecentChatMedia(): Promise<number> {
  if (!isWhatsappConfigured()) return 0;
  await ensureWaInboundTables();
  await ensureTable();
  await pool.query("DELETE FROM wa_media WHERE created_at < now() - interval '90 days'");
  const { rows } = await pool.query<{ msg_type: string; payload: unknown }>(
    `SELECT m.msg_type, m.payload FROM wa_inbound_messages m
      WHERE m.direction = 'inbound' AND m.msg_type IN ('image', 'document', 'audio', 'video', 'sticker')
        AND m.created_at > now() - interval '7 days'
        AND NOT EXISTS (SELECT 1 FROM wa_media w WHERE w.media_id = m.payload -> m.msg_type ->> 'id')
      ORDER BY m.created_at LIMIT 50`,
  );
  let saved = 0;
  for (const row of rows) {
    const media = extractWaMedia(row.msg_type, row.payload);
    if (media && (await chatMedia(media.mediaId)).ok) saved += 1;
  }
  if (saved) logger.info({ saved }, "Chat files saved");
  return saved;
}
