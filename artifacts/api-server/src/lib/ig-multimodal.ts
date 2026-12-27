/**
 * Instagram DM media analysis: Claude reads creator Insights screenshots and photos (lib/media-read.ts); off unless
 * MEDIA_READER=on and both Instagram switches are on. The file is fetched here, read, and dropped; nothing is stored.
 * Payment, ID and booking screenshots are never described on Instagram: the guest is moved to WhatsApp.
 * Never throws; any failure or a cap gives a no-signal analysis. Media never goes to a non-Claude model.
 */
import { createHash } from "node:crypto";
import { logger } from "./logger";
import { hermesInstagramOn, instagramOn } from "./owner-settings-state";
import { mergeCreatorReads, toIgAnalysis, type MediaRead } from "./media-read-rules";
import { mediaReaderOn, readImage } from "./media-read";
import type { IgMediaAnalysis } from "./ig-multimodal-rules";

const MAX_IMAGES = 3;
const MAX_BYTES = 5 * 1024 * 1024;
const tag = (igsid: string) => createHash("sha256").update(igsid).digest("hex").slice(0, 12);

async function fetchBytes(url: string): Promise<Buffer | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length <= MAX_BYTES ? buf : null;
  } catch {
    return null;
  }
}

export async function analyzeConversationMedia(igsid: string, mediaUrls: string[], _context: string | null): Promise<IgMediaAnalysis> {
  if (!mediaReaderOn() || !instagramOn() || !hermesInstagramOn() || !mediaUrls.length) {
    return toIgAnalysis(null, "media not read");
  }
  const reads: MediaRead[] = [];
  for (const url of mediaUrls.slice(-MAX_IMAGES)) {
    const bytes = await fetchBytes(url);
    const read = bytes ? await readImage(bytes, `ig:${igsid}`).catch(() => null) : null;
    if (read) reads.push(read);
  }
  // A private document wins, then the creator's Insights and profile reads together, then whatever was read last.
  const pick = reads.find((r) => ["payment_proof", "id_document", "ota_booking"].includes(r.klass)) ?? mergeCreatorReads(reads) ?? reads[reads.length - 1] ?? null;
  logger.info({ who: tag(igsid), klass: pick?.klass ?? "unread" }, "Instagram image read");
  return toIgAnalysis(pick);
}
