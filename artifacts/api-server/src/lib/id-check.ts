import { and, eq, inArray, isNull } from "drizzle-orm";
import { bookings, db, guestDocuments, pool } from "@workspace/db";

import { allowReupload, getAdminDocument, markStayAwaitingGuests, markStayVerifiedFromDocuments, partyCovered, rejectGuestDocuments, retireRejections } from "./guest-onboarding-repo";
import { slotsForBooking } from "./guest-id-slots.ts";
import { checkIdFiles } from "./id-reader";
import { fileProblem, slotReasons, type ExpectedFile } from "./id-check-rules.ts";
import { rearmIdReminder } from "./notifications-repo";
import { guestGotLine, lastRejectionNotice } from "./id-rejection";
import { rejectionSendAt, type IdUploadVia } from "./id-rejection-rules.ts";
import { runNotifications, scheduleForBooking } from "./notifications";
import { autoSendKinds } from "./owner-settings-state";
import { notifyOwner } from "./owner-alerts";
import { isWhatsappConfigured } from "./whatsapp-client";
import { logger } from "./logger";
import { ID_TYPES, PDF_BOTH_SIDES, missingSides, type IdTypeKey } from "./guest-id-rules.ts";

/** Recorded in guest_documents.verified_by when Claude's check accepted or rejected an ID. */
export const VERIFIED_BY_CLAUDE = "claude";

export type IdCheckResult =
  | { ran: false }
  | { ran: true; rejected: Array<{ slot: number; name: string; reason: string }>; verified: number };

/**
 * Claude checks the IDs just uploaded for these guests (owner's rule, 13 Dec 2026:
 * Claude alone verifies, under the West Bengal homestay rules).
 *
 * - a flagged guest's ID is rejected at once, and the reason and upload link go to
 *   the guest on WhatsApp (id-rejection.ts); that guest alone uploads again;
 * - a clean ID is marked verified by Claude, and once every ID on the stay is
 *   verified the stay is too, so the confirmation and arrival messages follow;
 * - if Claude can't run, nothing changes and the owner is told, so the console's
 *   Verify and Reject decide instead.
 *
 * No image, name read off an ID, or ID number is logged or sent to Telegram.
 */
/** `batched`: a chat photo whose answer comes once for the whole batch (wa-id-batch), so nothing is sent from here. */
export async function checkUploadedIds(bookingId: string, slots: number[], via: IdUploadVia = "page", batched = false): Promise<IdCheckResult> {
  const booking = (await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
  if (!booking) return { ran: false };
  const all = await slotsForBooking(bookingId);
  const owes = (slot: number) => missingSides(all.filter((r) => r.slot === slot)).length > 0;
  const rows = all.filter((r) => slots.includes(r.slot) && (r.status === "submitted" || (r.status === "verified" && owes(r.slot))));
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

  // An ID already accepted is only re-read to find its other side: a second opinion never turns it down.
  const reasons = slotReasons(files.map((f) => f.expected), checks.filter((k) => rows[k.index - 1]?.status !== "verified"));
  const rejected: Array<{ slot: number; name: string; reason: string }> = [];
  for (const [slot, reason] of reasons) {
    const accepted = all.filter((r) => r.slot === slot && r.status === "verified");
    if (!accepted.length) {
      const result = await rejectGuestDocuments(bookingId, reason, VERIFIED_BY_CLAUDE, slot);
      if (result.rejected) rejected.push({ slot, name: rows.find((r) => r.slot === slot)?.guestName ?? `Guest ${slot}`, reason });
      continue;
    }
    // A worse later photo never takes away a side already accepted: only the new files are turned down.
    const fresh = rows.filter((r) => r.slot === slot && r.status === "submitted").map((r) => r.documentId);
    if (!fresh.length) continue;
    await db.update(guestDocuments)
      .set({ status: "rejected", rejectionReason: reason, verifiedAt: new Date(), verifiedBy: VERIFIED_BY_CLAUDE })
      .where(and(inArray(guestDocuments.id, fresh), eq(guestDocuments.status, "submitted"), isNull(guestDocuments.deletedAt)));
    // With the ID already whole there is nothing to ask for: markStayVerifiedFromDocuments retires these files.
    if (missingSides(accepted).length) rejected.push({ slot, name: accepted[0]!.guestName, reason });
    else await retireRejections(fresh);
  }

  const cleanIds = rows.filter((r) => !reasons.has(r.slot)).map((r) => r.documentId);
  if (cleanIds.length) {
    await db.update(guestDocuments)
      .set({ status: "verified", verifiedAt: new Date(), verifiedBy: VERIFIED_BY_CLAUDE })
      .where(and(inArray(guestDocuments.id, cleanIds), eq(guestDocuments.status, "submitted"), isNull(guestDocuments.deletedAt)));
  }

  // One photo with both sides of the card counts as both, only because the check saw both.
  const passed = (i: number) => checks.some((k) => k.index === i + 1 && k.bothSides && !fileProblem(files[i]!.expected, k));
  const whole = rows.filter((r, i) => !reasons.has(r.slot) && passed(i) && ["Front", "Back"].includes(r.side) && ID_TYPES[r.idType as IdTypeKey]?.sides.includes("Back"));
  if (whole.length) await pool.query("UPDATE guest_document_slots SET side = $2 WHERE document_id = ANY($1::uuid[])", [whole.map((r) => r.documentId), PDF_BOTH_SIDES]);

  let missingGuests = false;
  // Also when another guest was just turned down: it clears the rejections these IDs replaced.
  const stayVerified = await markStayVerifiedFromDocuments(bookingId, VERIFIED_BY_CLAUDE);
  // Every listed guest needs an ID: when some of the group has none yet, the ID request goes out again for the rest.
  if (!rejected.length && !stayVerified) missingGuests = !(await partyCovered(bookingId));
  // The stay waits on the guest again, so the reminder goes out with the link they already have.
  if (missingGuests) await markStayAwaitingGuests(bookingId);
  const since = new Date();
  if (rejected.length || missingGuests) {
    const auto = autoSendKinds().includes("verification_reminder");
    let sendAfter = since;
    if (rejected.length) {
      await allowReupload(booking, since);
      sendAfter = rejectionSendAt((await lastRejectionNotice(bookingId))?.at ?? null, via, since);
    }
    // The outbox is only the fallback for a batch whose answer never runs.
    if (batched) sendAfter = new Date(Math.max(sendAfter.getTime(), since.getTime() + (rejected.length ? 60_000 : 24 * 3_600_000)));
    if (!(await rearmIdReminder(bookingId, auto, sendAfter))) await scheduleForBooking(booking);
  }

  logger.info({ bookingId, files: rows.length, rejectedGuests: rejected.length, verifiedFiles: cleanIds.length, stayVerified, missingGuests }, "Claude checked guest IDs");
  // Not awaited: the guest's page is waiting for the result. The owner hears after the send, so the alert states what really went.
  void (async () => {
    if (!batched && isWhatsappConfigured()) await runNotifications().catch((err) => logger.warn({ err, bookingId }, "Send after the ID check failed"));
    const got = batched && (rejected.length || missingGuests)
      ? "The guest gets one reply once their photos are in."
      : rejected.length || missingGuests
      ? await guestGotLine(bookingId, since, via, rejected.length > 0).catch(() => "Could not confirm what the guest got on WhatsApp; check the chat.")
      : "";
    await notifyOwner({
      event: "documents_uploaded",
      title: rejected.length ? `Claude turned down ${rejected.length} guest ID${rejected.length === 1 ? "" : "s"}` : "Claude verified the IDs",
      body: rejected.length
        ? `${stay}: ${rejected.map((r) => `Guest ${r.slot}: ${r.reason}`).join(" ")} ${got}`
        : `${stay}: ${cleanIds.length} ID file${cleanIds.length === 1 ? "" : "s"} verified${stayVerified ? "; every guest is verified" : missingGuests ? `; ${booking.guests ?? "the"} guests are booked, so IDs are still missing. ${got}` : ""}${missingGuests ? "" : "."}`,
      href: `/admin/guests#stay-${bookingId}`,
      dedupeKey: `id-check:${bookingId}:${since.getTime()}`,
    });
  })().catch((err) => logger.warn({ err: err instanceof Error ? err.message : "unknown", bookingId }, "Owner alert after the ID check failed"));

  return { ran: true, rejected, verified: cleanIds.length };
}
