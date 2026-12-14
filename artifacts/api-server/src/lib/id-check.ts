import { and, eq, inArray, isNull } from "drizzle-orm";
import { bookings, db, guestDocuments } from "@workspace/db";

import { getAdminDocument, markStayAwaitingGuests, markStayVerifiedFromDocuments, partyCovered, rejectGuestDocuments } from "./guest-onboarding-repo";
import { slotsForBooking } from "./guest-id-slots.ts";
import { checkIdFiles } from "./id-reader";
import { slotReasons, type ExpectedFile } from "./id-check-rules.ts";
import { rearmIdReminder } from "./notifications-repo";
import { runNotifications, scheduleForBooking } from "./notifications";
import { autoSendKinds } from "./owner-settings-state";
import { notifyOwner } from "./owner-alerts";
import { isWhatsappConfigured } from "./whatsapp-client";
import { logger } from "./logger";
import type { IdTypeKey } from "./guest-id-rules.ts";

/** Recorded in guest_documents.verified_by when Claude's check accepted or rejected an ID. */
export const VERIFIED_BY_CLAUDE = "claude";

export type IdCheckResult =
  | { ran: false }
  | { ran: true; rejected: Array<{ slot: number; name: string; reason: string }>; verified: number };

/**
 * Claude checks the IDs just uploaded for these guests (owner's rule, 13 Dec 2026:
 * Claude alone verifies, under the West Bengal homestay rules).
 *
 * - a flagged guest's ID is rejected at once with the reason, and the ID request
 *   with a fresh link goes out again; that guest alone uploads again;
 * - a clean ID is marked verified by Claude, and once every ID on the stay is
 *   verified the stay is too, so the confirmation and arrival messages follow;
 * - if Claude can't run, nothing changes and the owner is told, so the console's
 *   Verify and Reject decide instead.
 *
 * No image, name read off an ID, or ID number is logged or sent to Telegram.
 */
export async function checkUploadedIds(bookingId: string, slots: number[]): Promise<IdCheckResult> {
  const booking = (await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
  if (!booking) return { ran: false };
  const rows = (await slotsForBooking(bookingId)).filter((r) => r.status === "submitted" && slots.includes(r.slot));
  if (!rows.length) return { ran: false };

  const files: Array<{ filename: string; mimeType: string; fileData: Buffer; expected: ExpectedFile }> = [];
  for (const row of rows) {
    const doc = await getAdminDocument(bookingId, row.documentId);
    if (!doc?.fileData) return { ran: false };
    files.push({
      filename: doc.originalFilename ?? "id",
      mimeType: doc.mimeType ?? "image/jpeg",
      fileData: doc.fileData,
      expected: { slot: row.slot, name: row.guestName, idType: row.idType as IdTypeKey, side: row.side },
    });
  }

  const checks = await checkIdFiles(files);
  const stay = `${booking.guestName ?? "Guest"} (${booking.checkIn} → ${booking.checkOut})`;
  if (!checks) {
    await notifyOwner({
      event: "documents_uploaded",
      title: "Claude could not check the IDs",
      body: `${stay}: ${rows.length} ID file${rows.length === 1 ? "" : "s"} are waiting. Open the stay and press Verify or Reject.`,
      href: `/admin/guests#stay-${bookingId}`,
      dedupeKey: `id-check-failed:${bookingId}:${Date.now()}`,
    }).catch(() => undefined);
    return { ran: false };
  }

  const reasons = slotReasons(files.map((f) => f.expected), checks);
  const rejected: Array<{ slot: number; name: string; reason: string }> = [];
  for (const [slot, reason] of reasons) {
    const result = await rejectGuestDocuments(bookingId, reason, VERIFIED_BY_CLAUDE, slot);
    if (result.rejected) rejected.push({ slot, name: rows.find((r) => r.slot === slot)?.guestName ?? `Guest ${slot}`, reason });
  }

  const cleanIds = rows.filter((r) => !reasons.has(r.slot)).map((r) => r.documentId);
  if (cleanIds.length) {
    await db.update(guestDocuments)
      .set({ status: "verified", verifiedAt: new Date(), verifiedBy: VERIFIED_BY_CLAUDE })
      .where(and(inArray(guestDocuments.id, cleanIds), eq(guestDocuments.status, "submitted"), isNull(guestDocuments.deletedAt)));
  }

  let stayVerified = false;
  let missingGuests = false;
  if (!rejected.length) stayVerified = await markStayVerifiedFromDocuments(bookingId, VERIFIED_BY_CLAUDE);
  // Every listed guest needs an ID: when some of the group has none yet, the ID request goes out again for the rest.
  if (!rejected.length && !stayVerified) missingGuests = !(await partyCovered(bookingId));
  // The stay waits on the guest again, so the reminder goes out with the link they already have.
  if (missingGuests) await markStayAwaitingGuests(bookingId);
  if (rejected.length || missingGuests) {
    const auto = autoSendKinds().includes("verification_reminder");
    if (!(await rearmIdReminder(bookingId, auto))) await scheduleForBooking(booking);
  }
  if (isWhatsappConfigured()) void runNotifications().catch((err) => logger.warn({ err, bookingId }, "Send after the ID check failed"));

  logger.info({ bookingId, files: rows.length, rejectedGuests: rejected.length, verifiedFiles: cleanIds.length, stayVerified, missingGuests }, "Claude checked guest IDs");
  await notifyOwner({
    event: "documents_uploaded",
    title: rejected.length ? `Claude turned down ${rejected.length} guest ID${rejected.length === 1 ? "" : "s"}` : "Claude verified the IDs",
    body: rejected.length
      ? `${stay}: ${rejected.map((r) => `Guest ${r.slot}: ${r.reason}`).join(" ")} The upload link went back to the guest.`
      : `${stay}: ${cleanIds.length} ID file${cleanIds.length === 1 ? "" : "s"} verified${stayVerified ? "; every guest is verified" : missingGuests ? `; ${booking.guests ?? "the"} guests are booked, so the upload link went back for the rest of the group` : ""}.`,
    href: `/admin/guests#stay-${bookingId}`,
    dedupeKey: `id-check:${bookingId}:${Date.now()}`,
  }).catch(() => undefined);

  return { ran: true, rejected, verified: cleanIds.length };
}
