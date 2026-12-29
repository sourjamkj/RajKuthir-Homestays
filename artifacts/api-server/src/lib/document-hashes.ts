import { pool } from "@workspace/db";

import { logger } from "./logger";

/**
 * One list of the ID files on each stay, by SHA-256, shared by the two ways
 * IDs arrive: the guest's pre-arrival link and the mail sync. Each route
 * already refuses a file it has seen itself; this is what stops a guest who
 * emails their IDs and also uploads them through the link from ending up
 * with both copies on the stay.
 *
 * Earlier email filings are in guest_document_mail and are read too, so the
 * list is complete from the day it ships.
 */

const SQL = `
CREATE TABLE IF NOT EXISTS guest_document_hashes (
  document_id uuid PRIMARY KEY REFERENCES guest_documents(id) ON DELETE CASCADE,
  booking_id  uuid NOT NULL,
  sha256      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guest_document_hashes_booking_sha_idx ON guest_document_hashes (booking_id, sha256);
`;

let ready: Promise<boolean> | null = null;

export function ensureDocumentHashes(): Promise<boolean> {
  if (!ready) {
    ready = pool.query(SQL).then(
      () => true,
      (error: unknown) => {
        logger.error({ err: error }, "Could not create guest_document_hashes");
        ready = null;
        return false;
      },
    );
  }
  return ready;
}

/**
 * The hashes of the live, not-rejected files already on this stay, from
 * either route. A rejected file is about to be replaced, so the same photo
 * may come back for it; so are the files in `replacing`.
 */
export async function hashesOnStay(bookingId: string, replacing: string[] = []): Promise<Set<string>> {
  if (!(await ensureDocumentHashes())) return new Set();
  const { rows } = await pool.query<{ sha256: string }>(
    `SELECT h.sha256 FROM guest_document_hashes h
       JOIN guest_documents d ON d.id = h.document_id
      WHERE h.booking_id = $1 AND d.deleted_at IS NULL AND d.status <> 'rejected' AND d.id <> ALL($2::uuid[])
     UNION
     SELECT m.sha256 FROM guest_document_mail m
       JOIN guest_documents d ON d.id = m.document_id
      WHERE d.booking_id = $1 AND d.deleted_at IS NULL AND d.status <> 'rejected' AND d.id <> ALL($2::uuid[])`,
    [bookingId, replacing],
  ).catch((error: unknown) => {
    // guest_document_mail exists only once an ID email has been filed.
    if ((error as { code?: string })?.code === "42P01") {
      return pool.query<{ sha256: string }>(
        `SELECT h.sha256 FROM guest_document_hashes h
           JOIN guest_documents d ON d.id = h.document_id
          WHERE h.booking_id = $1 AND d.deleted_at IS NULL AND d.status <> 'rejected' AND d.id <> ALL($2::uuid[])`,
        [bookingId, replacing],
      );
    }
    throw error;
  });
  return new Set(rows.map((row) => row.sha256));
}

/** Records one filed document; the link route writes the same row inside its own transaction. */
export async function rememberHash(documentId: string, bookingId: string, sha256: string): Promise<void> {
  if (!(await ensureDocumentHashes())) return;
  await pool.query(
    `INSERT INTO guest_document_hashes (document_id, booking_id, sha256) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [documentId, bookingId, sha256],
  );
}
