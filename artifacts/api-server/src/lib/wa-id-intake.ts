import { createHash } from "node:crypto";
import { pool } from "@workspace/db";

import { hashesOnStay } from "./document-hashes";
import { ensureGuestDocumentMail, rememberFile } from "./guest-id-mail";
import { adminUploadStack, stayIdsVerified } from "./guest-onboarding-repo";
import { checkUploadedIds } from "./id-check";
import { idCheckOn } from "./id-check-rules";
import { assignmentsFromRead, placeOf } from "./id-read-rules";
import { missingSides, documentLabel } from "./guest-id-rules";
import { inOrder } from "./wa-id-batch-rules.ts";
import { slotsForBooking } from "./guest-id-slots";
import type { StackAssignment } from "./stack-sort";
import { readIdFiles } from "./id-reader";
import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { checkedIdNote, chatIdCard, chatIdFilename, chatIdNote, idMime, pairSlot, type ChatIdOutcome } from "./wa-id-intake-rules.ts";
import { extractWaMedia } from "./wa-crm-rules";
import { downloadWhatsappMedia } from "./whatsapp-client";
import { stayForPhone } from "./wa-stay";

/**
 * An ID a guest sends in the WhatsApp chat (a photo the media reader classed
 * as an ID, or a PDF that reads as one) is filed to their stay exactly like an
 * emailed ID: held as submitted, then Claude's ID check (West Bengal Govt
 * guidelines) verifies it or rejects it with reasons and sends that guest alone
 * the upload link; once every ID is verified the stay's messages follow.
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
ALTER TABLE wa_chat_ids ADD COLUMN IF NOT EXISTS slot int, ADD COLUMN IF NOT EXISTS id_type text;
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

/** The filing for a nameless side that belongs with the other side this chat sent in the last 15 minutes. */
async function pairedAssignment(
  bookingId: string,
  phone: string,
  lone: { idType: StackAssignment["idType"]; side: string; foreign: boolean },
  filename: string,
): Promise<StackAssignment[] | null> {
  const { rows } = await pool.query<{ slot: number; id_type: string }>(
    `SELECT slot, id_type FROM wa_chat_ids
      WHERE phone = $1 AND booking_id = $2 AND outcome = 'filed' AND slot IS NOT NULL
        AND created_at > now() - interval '15 minutes'
      ORDER BY created_at DESC`,
    [phone, bookingId],
  );
  if (!rows.length) return null;
  // Another photo from this chat that was never read or filed could be the side that belongs there: don't guess.
  const { rowCount: unread } = await pool.query(
    `SELECT 1 FROM wa_chat_ids WHERE phone = $1 AND outcome IN ('waiting', 'failed') AND resolved_at IS NULL
        AND created_at > now() - interval '15 minutes' LIMIT 1`,
    [phone],
  );
  if (unread) return null;
  const onStay = await slotsForBooking(bookingId);
  const sides = new Map<number, Set<string>>();
  for (const row of onStay) {
    if (row.status === "rejected") continue;
    const set = sides.get(row.slot) ?? new Set<string>();
    set.add(row.side);
    sides.set(row.slot, set);
  }
  const slot = pairSlot(lone, rows.map((r) => ({ slot: r.slot, idType: r.id_type })), sides);
  const guest = slot == null ? undefined : onStay.find((row) => row.slot === slot);
  if (slot == null || !guest) return null;
  return [{
    filename,
    slot,
    guestName: guest.guestName,
    guestAge: guest.guestAge,
    idType: lone.idType,
    side: lone.side,
    foreign: lone.foreign,
    documentType: documentLabel(slot, lone.idType, lone.side, guest.guestName),
  }];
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

/** What the stay still waits for, in words with no names or numbers from any document. */
async function owedIds(bookingId: string): Promise<string[]> {
  const rows = await slotsForBooking(bookingId);
  const slots = [...new Set(rows.map((r) => r.slot))];
  const owed = slots.flatMap((slot) => {
    const mine = rows.filter((r) => r.slot === slot);
    if (mine.some((r) => r.status === "rejected")) return [`guest ${slot}: a new ID photo`];
    return missingSides(mine).map((side) => `guest ${slot}: the ${side.toLowerCase()}`);
  });
  const booked = (await pool.query<{ guests: number | null }>("SELECT guests FROM bookings WHERE id = $1", [bookingId])).rows[0]?.guests ?? 0;
  if (booked > slots.length) owed.push(`an ID for ${booked - slots.length} more guest(s)`);
  return owed;
}

/** Whether this number has a stay still waiting for IDs: its photos are read past the per-number daily count. */
export async function awaitsIds(phone: string): Promise<boolean> {
  const stay = await stayForPhone(phone).catch(() => null);
  return stay ? !(await stayIdsVerified(stay.bookingId).catch(() => true)) : false;
}

/**
 * Files one ID file from the chat and returns the note Hermes gets in its place. Never throws:
 * a failure still gives Hermes a "received" note and puts the file on the Needs you list.
 */
type ChatFile = { phone: string; waId: string; bytes: Buffer; mimeType: string | null; filename?: string | null; batched?: boolean };

export function fileChatId(input: ChatFile): Promise<string> {
  return inOrder(input.phone, () => fileNext(input));
}

async function fileNext(input: ChatFile): Promise<string> {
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
    // Only a photo that still counts on this stay is a duplicate: one that was turned down is checked again.
    if ((await hashesOnStay(stay.bookingId)).has(sha)) return await settle(input, stay.bookingId, "duplicate");

    const files = [{ filename: chatIdFilename(mime, input.filename, input.waId), mimeType: mime, fileData: input.bytes }];
    const reads = await readIdFiles(files).catch(() => null);
    if (!reads) return await settle(input, stay.bookingId, "failed", "the ID could not be read automatically");
    // One side with no name on it (usually a back): it goes with the other side this chat just sent;
    // otherwise it is held (and read again once that side is filed) and the guest is asked for both sides together (owner's rule, 14 Dec 2026). Never guessed onto a guest, never rejected.
    let paired: StackAssignment[] | null = null;
    const lone = reads.length === 1 && !reads[0]!.name.trim() ? placeOf(reads[0]!) : null;
    if (reads.length === 1 && !reads[0]!.name.trim()) {
      if (!lone) return await settle(input, stay.bookingId, "unclear");
      paired = await pairedAssignment(stay.bookingId, input.phone, lone, files[0]!.filename);
      if (!paired) return await settle(input, stay.bookingId, "unclear");
    }
    const upload = await adminUploadStack({
      bookingId: stay.bookingId,
      uploadedBy: `whatsapp:${input.phone.replace(/\D/g, "").slice(-4)}`,
      checkRules: true,
      holdUnsorted: true,
      sortWith: async (party, leadName) => paired ?? assignmentsFromRead(reads, files, party, leadName),
      files,
    });
    if (!upload.ok) {
      if (upload.reason === "unsorted") return await settle(input, stay.bookingId, "unclear");
      return await settle(input, stay.bookingId, "failed", upload.reason);
    }

    for (const placed of upload.assignments) {
      await rememberFile({ documentId: placed.documentId, sha, subject: "WhatsApp chat", from: `whatsapp:${input.phone.replace(/\D/g, "").slice(-4)}` }).catch(() => undefined);
    }
    const note = await settle(input, stay.bookingId, "filed");
    const held = await pool.query<{ wa_id: string }>("SELECT wa_id FROM wa_chat_ids WHERE phone = $1 AND outcome = 'unclear' AND created_at > now() - interval '30 minutes'", [input.phone]);
    for (const row of held.rows) void recheckChatImage(row.wa_id).catch(() => undefined);
    const placed = upload.assignments[0];
    const idType = placed ? (await slotsForBooking(stay.bookingId)).find((row) => row.documentId === placed.documentId)?.idType : undefined;
    if (placed && idType) {
      await pool.query("UPDATE wa_chat_ids SET slot = $2, id_type = $3 WHERE wa_id = $1", [input.waId, placed.slot, idType]).catch(() => undefined);
    }
    // Claude's check runs after Hermes has its note, so the guest isn't kept waiting; it messages only a rejected guest.
    if (idCheckOn()) {
      const slots = [...new Set(upload.assignments.map((a) => a.slot))];
      const check = checkUploadedIds(stay.bookingId, slots, "chat", input.batched).catch((err) => {
        logger.warn({ err: err instanceof Error ? err.message : "unknown", bookingId: stay.bookingId }, "ID check after a WhatsApp ID failed");
        return null;
      });
      // The guest gets the answer in this reply; a slow check carries on and messages them if it turns the ID down.
      // A batched photo waits for the check: nothing replies until the whole batch is done.
      if (input.batched) {
        await check;
        return note;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = await Promise.race([check, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 20_000); })]);
      clearTimeout(timer);
      if (done?.ran) return checkedIdNote(done.rejected.length, await owedIds(stay.bookingId), await stayIdsVerified(stay.bookingId));
    }
    return note;
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Filing an ID from WhatsApp failed");
    return await settle(input, null, "failed", "something went wrong while filing it").catch(() => chatIdNote("failed"));
  }
}

/**
 * The owner asks for a photo or PDF already in a chat to be read and checked again: it is filed like a new one.
 * A file already on the stay and still unchecked goes through the ID check instead. Returns what happened.
 */
export async function recheckChatImage(waId: string): Promise<{ ok: false; reason: string } | { ok: true; outcome: ChatIdOutcome; bookingId: string | null }> {
  await ensureChatIdsTable();
  const { rows } = await pool.query<{ phone: string; msg_type: string; payload: unknown }>(
    "SELECT phone, msg_type, payload FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'inbound' AND msg_type IN ('image', 'document')",
    [waId],
  );
  const row = rows[0];
  const media = row ? extractWaMedia(row.msg_type, row.payload) : null;
  if (!row || !media) return { ok: false, reason: "No photo or document from a guest has that message id." };
  const got = await downloadWhatsappMedia(media.mediaId);
  if (!got.ok) return { ok: false, reason: "WhatsApp no longer has that file (it keeps them 7 days). Upload it from the console." };
  await pool.query("DELETE FROM wa_chat_ids WHERE wa_id = $1", [waId]);
  await fileChatId({ phone: row.phone, waId, bytes: got.bytes, mimeType: media.mimeType ?? got.mimeType, filename: media.filename });
  const done = (await pool.query<{ outcome: ChatIdOutcome; booking_id: string | null }>("SELECT outcome, booking_id FROM wa_chat_ids WHERE wa_id = $1", [waId])).rows[0];
  if (!done) return { ok: false, reason: "The file could not be processed. Try again." };
  if (done.outcome === "duplicate" && done.booking_id && idCheckOn()) {
    const slots = [...new Set((await slotsForBooking(done.booking_id)).map((r) => r.slot))];
    await checkUploadedIds(done.booking_id, slots, "chat");
  }
  return { ok: true, outcome: done.outcome, bookingId: done.booking_id };
}

/** An image the reader's daily limit turned away: remembered so it is tried again, and the owner is told. */
export async function holdUnreadImage(phone: string, waId: string): Promise<string> {
  return settle({ phone, waId }, null, "waiting", "daily photo-reading limit");
}

export async function waitingImages(): Promise<Array<{ waId: string; phone: string; payload: unknown }>> {
  await ensureChatIdsTable();
  const { rows } = await pool.query<{ waId: string; phone: string; payload: unknown }>(
    `SELECT c.wa_id AS "waId", c.phone, m.payload FROM wa_chat_ids c JOIN wa_inbound_messages m ON m.wa_id = c.wa_id
      WHERE c.outcome = 'waiting' AND c.resolved_at IS NULL AND c.created_at > now() - interval '3 days'
      ORDER BY m.created_at LIMIT 20`,
  );
  return rows;
}

/** Forgets what was decided about a waiting image, so it can be filed now that it has been read. */
export async function releaseWaitingImage(waId: string): Promise<void> {
  await pool.query("DELETE FROM wa_chat_ids WHERE wa_id = $1 AND outcome = 'waiting'", [waId]);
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
