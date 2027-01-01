import { createHash } from "node:crypto";
import { pool } from "@workspace/db";

import { adminUploadStack, stayIdsVerified } from "./guest-onboarding-repo";
import { hashesOnStay } from "./document-hashes";
import { notifyOwner } from "./owner-alerts";
import { logger } from "./logger";
import { MAX_FILES_PER_SUBMIT } from "./guest-id-rules";
import { assignmentsFromRead, placeOf } from "./id-read-rules";
import { readIdFiles } from "./id-reader";
import { idCheckOn } from "./id-check-rules";
import { checkUploadedIds } from "./id-check";
import type { MailMessage, SyncableAccount } from "./mail-sync";
import {
  bookingForMail,
  idMailKey,
  looksLikeIdAttachment,
  looksLikeIdMail,
  type BookingCandidate,
} from "./guest-id-mail-rules";

/**
 * Guest IDs that arrive by email are filed as they are read.
 *
 * The owner's guests send their Aadhaar or passport to the same mailbox the
 * site already parses for OTA mail, one email per booking. Each message is
 * matched to a stay (sender address, then our RK-… reference, then the
 * channel's number), its PDF/JPG/PNG attachments are sorted into guests by the
 * same rules as the console's stack upload, and filed verified.
 *
 * Everything is deduplicated by the file's SHA-256 in `guest_document_mail`,
 * so re-reading a mailbox — which the sync does after every parser fix — never
 * files the same photo twice. Never throws: a mailbox problem must not stop
 * the booking import.
 */

const SQL = `
CREATE TABLE IF NOT EXISTS guest_document_mail (
  document_id   uuid PRIMARY KEY REFERENCES guest_documents(id) ON DELETE CASCADE,
  sha256        text NOT NULL,
  email_subject text,
  from_address  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS guest_document_mail_sha_uniq ON guest_document_mail (sha256);
CREATE TABLE IF NOT EXISTS guest_id_mail_done (
  mail_key   text PRIMARY KEY,
  outcome    text NOT NULL,
  booking_id uuid,
  done_at    timestamptz NOT NULL DEFAULT now()
);
`;

let ready: Promise<boolean> | null = null;

export function ensureGuestDocumentMail(): Promise<boolean> {
  if (!ready) {
    ready = pool.query(SQL).then(
      () => true,
      (error: unknown) => {
        logger.error({ err: error }, "Could not create guest_document_mail");
        ready = null;
        return false;
      },
    );
  }
  return ready;
}

type CandidateRow = {
  bookingId: string;
  reference: string | null;
  externalRef: string | null;
  guestEmail: string | null;
};

/**
 * Confirmed stays that could still be waiting for IDs, newest first so a
 * returning guest's latest booking wins the sender match.
 *
 * The guest row is joined on the last ten digits of the number, not on the
 * string: `guests.phone` is written as ten digits by the pre-arrival form while
 * a channel booking carries `+91 98765 43210` or `919876543210`. Matching the
 * raw strings is what made an admin upload answer "Guest not found".
 */
async function candidates(): Promise<BookingCandidate[]> {
  const { rows } = await pool.query<CandidateRow>(
    `SELECT b.id AS "bookingId", b.reference, b.external_ref AS "externalRef", g.email AS "guestEmail"
       FROM bookings b
       LEFT JOIN guests g
         ON right(regexp_replace(g.phone, '[^0-9]', '', 'g'), 10)
          = right(regexp_replace(b.guest_phone, '[^0-9]', '', 'g'), 10)
      WHERE b.status = 'confirmed' AND b.check_out >= (current_date - 30)
      ORDER BY b.check_in DESC`,
  );
  const out = new Map<string, CandidateRow>();
  for (const row of rows) {
    const seen = out.get(row.bookingId);
    if (!seen) out.set(row.bookingId, row);
    else if (!seen.guestEmail && row.guestEmail) seen.guestEmail = row.guestEmail;
  }
  return [...out.values()];
}

export async function alreadyFiled(sha: string): Promise<boolean> {
  const { rowCount } = await pool.query("SELECT 1 FROM guest_document_mail WHERE sha256 = $1 LIMIT 1", [sha]);
  return (rowCount ?? 0) > 0;
}

export async function rememberFile(input: {
  documentId: string;
  sha: string;
  subject: string;
  from: string;
}): Promise<void> {
  await pool.query(
    `INSERT INTO guest_document_mail (document_id, sha256, email_subject, from_address)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [input.documentId, input.sha, input.subject.slice(0, 300), input.from.slice(0, 300)],
  );
}

async function mailDone(key: string): Promise<boolean> {
  const { rowCount } = await pool.query("SELECT 1 FROM guest_id_mail_done WHERE mail_key = $1", [key]);
  return (rowCount ?? 0) > 0;
}

async function markMailDone(key: string, outcome: string, bookingId: string): Promise<void> {
  await pool.query(
    `INSERT INTO guest_id_mail_done (mail_key, outcome, booking_id) VALUES ($1, $2, $3) ON CONFLICT (mail_key) DO NOTHING`,
    [key, outcome, bookingId],
  );
}

export type IdMailResult = { filed: number; matched: number; unmatched: number; failed: number };

/**
 * Files the ID attachments in this batch. Returns what happened so the sync
 * log can say "2 emails, 6 files" rather than staying silent.
 */
export async function fileGuestIdEmails(messages: MailMessage[]): Promise<IdMailResult> {
  const result: IdMailResult = { filed: 0, matched: 0, unmatched: 0, failed: 0 };
  try {
    if (!messages.some((message) => message.attachments?.length)) return result;
    if (!(await ensureGuestDocumentMail())) return result;

    const list = await candidates();
    if (!list.length) return result;

    for (const message of messages) {
      const attachments = (message.attachments ?? []).filter((file) =>
        looksLikeIdAttachment({ filename: file.filename, contentType: file.contentType, size: file.content.length }),
      );
      if (!attachments.length) continue;

      const names = attachments.map((file) => file.filename);
      const named = looksLikeIdMail(message.subject, names);

      const shas = attachments.map((file) => createHash("sha256").update(file.content).digest("hex"));
      const key = idMailKey(message, shas);
      if (await mailDone(key)) continue;

      const match = bookingForMail(
        { from: message.from, subject: message.subject, body: message.body, filenames: names },
        list,
      );
      // Without those words, only a mail from the guest's own address or quoting our reference is looked into.
      if (!named && match?.via !== "sender" && match?.via !== "reference") continue;
      if (!match) {
        result.unmatched += 1;
        logger.info({ subject: message.subject, files: names.length }, "ID-like email matched no booking, left alone");
        continue;
      }

      // A stay whose IDs are complete takes no more: a second copy, even the same ID re-photographed, is a duplicate.
      if (await stayIdsVerified(match.bookingId)) {
        logger.info({ bookingId: match.bookingId, files: names.length }, "ID email for a stay whose IDs are complete, left alone");
        await markMailDone(key, "stay_complete", match.bookingId);
        continue;
      }

      // One list for both routes: files already on the stay, from this mailbox or the guest's link, are skipped.
      const onStay = await hashesOnStay(match.bookingId);
      const fresh: Array<{ file: (typeof attachments)[number]; sha: string }> = [];
      const seenHere = new Set<string>();
      for (const [i, file] of attachments.entries()) {
        const sha = shas[i]!;
        if (seenHere.has(sha)) continue;
        seenHere.add(sha);
        if (onStay.has(sha) || (await alreadyFiled(sha))) continue;
        fresh.push({ file, sha });
      }
      if (!fresh.length) {
        await markMailDone(key, "already_on_stay", match.bookingId);
        continue;
      }

      let batch = fresh.slice(0, MAX_FILES_PER_SUBMIT);
      let files = batch.map(({ file }) => ({
        filename: file.filename,
        mimeType: file.contentType || "application/octet-stream",
        fileData: file.content,
      }));
      let reads: Awaited<ReturnType<typeof readIdFiles>> = null;
      if (!named) {
        reads = await readIdFiles(files);
        if (!reads) continue; // the reader is out for now: the next sync tries again
        const isId = reads.map((read) => Boolean(placeOf(read)));
        batch = batch.filter((_, i) => isId[i]);
        files = files.filter((_, i) => isId[i]);
        reads = reads.filter((_, i) => isId[i]).map((read, i) => ({ ...read, index: i + 1 }));
        if (!files.length) {
          await markMailDone(key, "not_an_id", match.bookingId);
          continue;
        }
      }
      const upload = await adminUploadStack({
        bookingId: match.bookingId,
        uploadedBy: `email:${message.from || "unknown"}`.slice(0, 100),
        checkRules: true,
        // File names like 1000042771.jpg say nothing, so the photos themselves are read for name, type and side.
        sortWith: async (party, leadName) => {
          reads ??= await readIdFiles(files);
          return reads ? assignmentsFromRead(reads, files, party, leadName) : null;
        },
        files,
      });

      if (!upload.ok) {
        result.failed += 1;
        logger.warn({ bookingId: match.bookingId, reason: upload.reason }, "ID email could not be filed");
        await notifyOwner({
          event: "documents_uploaded",
          title: "ID email could not be filed",
          body: `${message.subject || "An email"} carried IDs, matched a stay, but was not filed: ${upload.reason}. Upload it from the console for that stay.`,
          href: `/admin/guests#stay-${match.bookingId}`,
          dedupeKey: `id-mail-failed:${match.bookingId}:${new Date().toISOString().slice(0, 10)}`,
        }).catch(() => undefined);
        continue;
      }

      result.matched += 1;
      result.filed += upload.uploaded;

      for (const [index, placed] of upload.assignments.entries()) {
        const sha = batch[index]?.sha;
        if (!sha) continue;
        await rememberFile({
          documentId: placed.documentId,
          sha,
          subject: message.subject,
          from: message.from,
        });
      }
      await markMailDone(key, upload.held ? "held_for_review" : "filed", match.bookingId);
      // Claude checks the filed IDs as it does a guest's own upload, when the owner has it on.
      if (idCheckOn()) {
        await checkUploadedIds(match.bookingId, [...new Set(upload.assignments.map((a) => a.slot))], "email").catch((err) => {
          logger.warn({ err: err instanceof Error ? err.message : err, bookingId: match.bookingId }, "ID check after an email failed");
        });
      }

      logger.info(
        { bookingId: match.bookingId, via: match.via, files: upload.uploaded, readFromPhotos: upload.readFromPhotos, heldForReview: upload.held },
        upload.held ? "Guest IDs from email held for review" : "Guest IDs filed from email",
      );
    }
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : error }, "Filing guest IDs from email failed");
  }
  return result;
}

/** The day ID filing went live; Gmail attachments were dropped from then until the fix. */
const ID_BACKFILL_SINCE = new Date("2026-12-12T00:00:00Z");
const ID_BACKFILL_KEY = "mail.backfill.guestIds.v1";

/**
 * One-off: files the ID emails the sync already passed over, once.
 *
 * The normal sync only reads above its high-water mark, so an ID email it read
 * while attachments were being dropped is never looked at again. This re-reads
 * the folder from ID_BACKFILL_SINCE through the same filing. Safe to repeat:
 * every file is deduplicated by its SHA-256. Remembered only when every mailbox
 * was read, so a failed attempt retries on the next start.
 */
export async function backfillGuestIdEmails(
  accounts: SyncableAccount[],
  readSince: (account: SyncableAccount, since: Date, limit: number) => Promise<MailMessage[]>,
): Promise<IdMailResult | null> {
  if (!accounts.length) return null;
  const { rows } = await pool.query<{ value: string }>("SELECT value FROM app_settings WHERE key = $1", [ID_BACKFILL_KEY]);
  if (rows[0]) return null;

  const total: IdMailResult = { filed: 0, matched: 0, unmatched: 0, failed: 0 };
  for (const account of accounts) {
    let messages: MailMessage[];
    try {
      messages = await readSince(account, ID_BACKFILL_SINCE, 300);
    } catch (error) {
      logger.warn({ err: error instanceof Error ? error.message : error }, "Guest ID email backfill read failed");
      return null; // try again on the next start
    }
    const result = await fileGuestIdEmails(messages);
    total.filed += result.filed;
    total.matched += result.matched;
    total.unmatched += result.unmatched;
    total.failed += result.failed;
  }

  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [ID_BACKFILL_KEY, JSON.stringify({ at: new Date().toISOString(), ...total })],
  );
  logger.info(total, "Guest ID email backfill finished");
  return total;
}
