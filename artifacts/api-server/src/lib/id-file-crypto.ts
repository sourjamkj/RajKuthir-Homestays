import { encryptionAvailable, open, seal } from "./secret-box.ts";

/**
 * Guest ID scans are sealed (AES-256-GCM, the same key as mailbox passwords)
 * before they go into guest_documents.file_data, stored as the sealed text's
 * bytes. A real scan starts with JPEG/PNG/PDF magic bytes, never "v1.", so old
 * plaintext rows still open as they are.
 * shortcut: with no usable key the file is stored as before (uploads must not fail), and the 75 existing rows stay plaintext until backfilled.
 */
const PREFIX = Buffer.from("v1.");

export function sealFile(bytes: Buffer): Buffer {
  return encryptionAvailable() ? Buffer.from(seal(bytes.toString("base64"))) : bytes;
}

export function openFile<T extends Buffer | null>(stored: T): T | Buffer {
  if (!stored || !stored.subarray(0, PREFIX.length).equals(PREFIX)) return stored;
  return Buffer.from(open(stored.toString("utf8")), "base64");
}
