import { createHash } from "node:crypto";
import { pool } from "@workspace/db";

import { hashesOnStay } from "./document-hashes";
import { alreadyFiled, ensureGuestDocumentMail, rememberFile } from "./guest-id-mail";
import { adminUploadStack, stayIdsVerified } from "./guest-onboarding-repo";
import { checkUploadedIds } from "./id-check";
import { idCheckOn } from "./id-check-rules";
import { assignmentsFromRead } from "./id-read-rules";
import { readIdFiles } from "./id-reader";
import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { chatIdCard, chatIdFilename, chatIdNote, idMime, type ChatIdOutcome } from "./wa-id-intake-rules.ts";
import { stayForPhone } from "./wa-stay";

/**
 * An ID a guest sends in the WhatsApp chat (a photo the media reader classed
 * as an ID, or a PDF that reads as one) is filed to their stay exactly like an
 * emailed ID: held as submitted, then Claude's ID check (West Bengal Govt
 * guidelines) verifies it or rejects it with reasons and sends that guest alone
 * a fresh upload link; once every ID is verified the stay's messages follow.
 * Anything that can't be matched or filed waits on the Needs you list.
 * The file and anything read off it are never logged.
 */

const SQL = `
CREATE TABLE IF NOT EXISTS wa_chat_ids (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wa_id       text NOT NULL UNIQUE,
  phone       text NOT NULL,
  booking_id  uuid REFERENCES bookings(id) ON DELETE SET NULL,
  outcome     text NOT NULL,
  reason      text,
  resolved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wa_chat_ids_open_idx ON wa_chat_ids (created_at DESC) WHERE resolved_at IS NULL AND outcome IN ('unmatched', 'failed');
`;

let ready: Promise<void> | null = null;
export function ensureChatIdsTable(): Promise<void> {
  ready ??= pool.query(SQL).then(
    () => undefined,
    (error) => {
      ready = null;
      throw error;
    },
  );
  return ready;
}

async function remember(waId: string, phone: string, bookingId: string | null, outcome: ChatIdOutcome, reason: string | null): Promise<boolean> {
  await ensureChatIdsTable();
  const { rowCount } = await pool.query(
    `INSERT INTO wa_chat_ids (wa_id, phone, booking_id, outcome, reason) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (wa_id) DO NOTHING`,
    [waId, phone, bookingId, outcome, reason?.slice(0, 300) ?? null],
  );
  return (rowCount ?? 0) > 0;
}

/** Whether this WhatsApp message was already handled (Meta retries a delivery). */
async function seen(waId: string): Promise<ChatIdOutcome | null> {
  await ensureChatIdsTable();
  const { rows } = await pool.query<{ outcome: ChatIdOutcome }>("SELECT outcome FROM wa_chat_ids WHERE wa_id = $1", [waId]);
  return rows[0]?.outcome ?? null;
}

async function settle(
  input: { phone: string; waId: string },
  bookingId: string | null,
  outcome: ChatIdOutcome,
  reason: string | null = null,
): Promise<string> {
  const fresh = await remember(input.waId, input.phone, bookingId, outcome, reason).catch(() => false);
  const card = fresh ? chatIdCard(outcome, reason) : null;
  if (card) {
    void notifyOwner({ event: "documents_uploaded", ...card, href: "/admin/whatsapp", dedupeKey: `chat-id:${input.waId}` }).catch(() => undefined);
  }
  logger.info({ area: "whatsapp", event: "chat_id", bookingId, outcome }, "ID from WhatsApp chat handled");
  return chatIdNote(outcome);
}

/**
 * Files one ID file from the chat and returns the note Hermes gets in its place. Never throws:
 * a failure still gives Hermes a "received" note and puts the file on the Needs you list.
 */
export async function fileChatId(input: { phone: string; waId: string; bytes: Buffer; mimeType: string | null; filename?: string | null }): Promise<string> {
  try {
    const before = await seen(input.waId);
    if (before) return chatIdNote(before);
    const mime = idMime(input.mimeType);
    if (!mime) return await settle(input, null, "failed", "the file type isn't PDF, JPG or PNG");
    const stay = await stayForPhone(input.phone);
    if (!stay) return await settle(input, null, "unmatched");
    if (await stayIdsVerified(stay.bookingId)) return await settle(input, stay.bookingId, "complete");

    const sha = createHash("sha256").update(input.bytes).digest("hex");
    await ensureGuestDocumentMail();
    if ((await hashesOnStay(stay.bookingId)).has(sha) || (await alreadyFiled(sha))) return await settle(input, stay.bookingId, "duplicate");

    const files = [{ filename: chatIdFilename(mime, input.filename, input.waId), mimeType: mime, fileData: input.bytes }];
    const upload = await adminUploadStack({
      bookingId: stay.bookingId,
      uploadedBy: `whatsapp:${input.phone.replace(/\D/g, "").slice(-4)}`,
      checkRules: true,
      sortWith: async (party, leadName) => {
        const reads = await readIdFiles(files);
        return reads ? assignmentsFromRead(reads, files, party, leadName) : null;
      },
      files,
    });
    if (!upload.ok) return await settle(input, stay.bookingId, "failed", upload.reason);

    for (const placed of upload.assignments) {
      await rememberFile({ documentId: placed.documentId, sha, subject: "WhatsApp chat", from: `whatsapp:${input.phone.replace(/\D/g, "").slice(-4)}` }).catch(() => undefined);
    }
    const note = await settle(input, stay.bookingId, "filed");
    // Claude's check runs after Hermes has its note, so the guest isn't kept waiting; it messages only a rejected guest.
    if (idCheckOn()) {
      const slots = [...new Set(upload.assignments.map((a) => a.slot))];
      void checkUploadedIds(stay.bookingId, slots).catch((err) => {
        logger.warn({ err: err instanceof Error ? err.message : "unknown", bookingId: stay.bookingId }, "ID check after a WhatsApp ID failed");
      });
    }
    return note;
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Filing an ID from WhatsApp failed");
    return await settle(input, null, "failed", "something went wrong while filing it").catch(() => chatIdNote("failed"));
  }
}

/** Whether a PDF (or photo) sent as a WhatsApp document is an ID: Claude reads it as a known ID type. */
export async function documentIsId(bytes: Buffer, mimeType: string | null, filename: string | null): Promise<boolean> {
  const mime = idMime(mimeType);
  if (!mime || bytes.length < 10_000 || bytes.length > 15 * 1024 * 1024) return false;
  const reads = await readIdFiles([{ filename: chatIdFilename(mime, filename, "doc"), mimeType: mime, fileData: bytes }]).catch(() => null);
  return Boolean(reads?.length && reads.every((r) => r.idType !== "other"));
}

export type OpenChatId = { id: string; phone: string; outcome: "unmatched" | "failed"; reason: string | null; createdAt: string };

export async function openChatIds(): Promise<OpenChatId[]> {
  await ensureChatIdsTable();
  const { rows } = await pool.query<OpenChatId>(
    `SELECT id, phone, outcome, reason, created_at::text AS "createdAt" FROM wa_chat_ids
      WHERE resolved_at IS NULL AND outcome IN ('unmatched', 'failed') AND created_at > now() - interval '14 days'
      ORDER BY created_at DESC LIMIT 30`,
  );
  return rows;
}

export async function resolveChatId(id: string): Promise<boolean> {
  await ensureChatIdsTable();
  const { rowCount } = await pool.query("UPDATE wa_chat_ids SET resolved_at = now() WHERE id = $1 AND resolved_at IS NULL", [id]);
  return (rowCount ?? 0) > 0;
}
