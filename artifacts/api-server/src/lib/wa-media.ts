import { pool } from "@workspace/db";

import { openFile, sealFile } from "./id-file-crypto";
import { logger } from "./logger";
import { downloadWhatsappMedia } from "./whatsapp-client";

/**
 * Our own copy of the files guests send in the WhatsApp chat. Meta deletes them after 7 days, so the
 * console's older chat photos stopped opening (29 Dec 2026). Sealed with the same key as guest IDs.
 * A guest's ID is never copied here: the stay holds the only copy. So a photo is kept only once the media reader
 * has said it is something else, and a document (often an ID PDF) not at all.
 * shortcut: files over 5 MB are not kept and copies go after 90 days (the database volume is 500 MB), raise both on a bigger volume.
 */
const MAX_KEPT_BYTES = 5 * 1024 * 1024;

const SQL = `
CREATE TABLE IF NOT EXISTS wa_media (
  media_id   text PRIMARY KEY,
  mime_type  text,
  file_data  bytea, -- null: not kept (an ID, unread, too large, or gone at Meta), so it is not fetched again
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

/** The saved copy, else the file from Meta. A database problem never stops the download. */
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
  return downloadWhatsappMedia(mediaId);
}

/** Keeps a sealed copy, or with null only notes that this file is not kept. Never throws. */
export async function keepChatMedia(mediaId: string, file: { bytes: Buffer; mimeType: string } | null): Promise<boolean> {
  const kept = file && file.bytes.length <= MAX_KEPT_BYTES ? file : null;
  try {
    await ensureTable();
    await pool.query(
      `INSERT INTO wa_media (media_id, mime_type, file_data) VALUES ($1, $2, $3)
       ON CONFLICT (media_id) DO UPDATE SET mime_type = EXCLUDED.mime_type, file_data = EXCLUDED.file_data WHERE wa_media.file_data IS NULL`,
      [mediaId, kept?.mimeType ?? null, kept ? sealFile(kept.bytes) : null],
    );
    return Boolean(kept);
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Chat file not saved");
    return false;
  }
}

export async function dropOldChatMedia(): Promise<void> {
  await ensureTable();
  await pool.query("DELETE FROM wa_media WHERE created_at < now() - interval '90 days'");
}
