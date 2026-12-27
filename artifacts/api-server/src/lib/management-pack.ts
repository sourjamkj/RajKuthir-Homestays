import { and, eq, gte, isNull } from "drizzle-orm";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { bookings, db, guestDocuments, guestOnboarding, pool } from "@workspace/db";

import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { isWhatsappConfigured, sendTemplate, uploadMedia } from "./whatsapp-client";
import { ensureAlertsTable } from "./caretaker-alerts";
import { logStaffSend } from "./staff-wa";
import { istDate, toE164 } from "./caretaker-rules";
import { bytesMatchMime } from "./document-security";
import { getAdminDocument, listAdminDocuments, partyCoverageLookup, stayIdsVerified } from "./guest-onboarding-repo";
import { documentsSayVerified, effectiveOnboardingStatus } from "./verification-state";
import { packDocumentsReady, packDue, packFilename, packTemplateParams, type PackBooking } from "./management-pack-rules";
import { withoutTestStays } from "./test-stay-filter";

/**
 * The guests' verified IDs as one PDF, sent from the business number to Sobuj
 * Potro management 24 hours before check-in (rules: management-pack-rules.ts).
 *
 * Off until both are set (neither is secret):
 *   WHATSAPP_MANAGEMENT_TEMPLATE  the Meta-approved template with a Document header
 *   MANAGEMENT_WHATSAPP           management's WhatsApp number
 *
 * Sent once per booking, recorded in caretaker_alerts (kind "id_pack"); a failed
 * send retries every 5 minutes, then stops and alerts the owner.
 */

const KIND = "id_pack";
const MAX_ATTEMPTS = 5;
const INTERVAL_MS = 5 * 60 * 1000;

function template(): string | null {
  return process.env["WHATSAPP_MANAGEMENT_TEMPLATE"]?.trim() || null;
}

function recipient(): string | null {
  return toE164(process.env["MANAGEMENT_WHATSAPP"]);
}

export function managementPackEnabled(): boolean {
  return Boolean(template() && recipient()) && isWhatsappConfigured();
}

// The standard PDF font only knows Latin characters; a Bengali or Hindi name must not sink the whole pack.
const safe = (text: string) => text.replace(/[^\x20-\x7e\u00a0-\u00ff\u2013\u2022]/g, "?");

/** Cover page (who, when, which IDs) and every verified ID: images one per page, PDFs page by page. */
export async function buildIdPack(bookingId: string, b: PackBooking): Promise<{ pdf: Uint8Array; included: number } | null> {
  const listed = await listAdminDocuments(bookingId);
  if (!listed.length) return null;

  // Never send a partial identity pack. If even one live document is pending,
  // rejected, or otherwise not verified, stop before producing any PDF.
  const incomplete = listed.filter((document) => document.status !== "verified");
  if (incomplete.length) {
    throw new Error(`Cannot build the management PDF: ${incomplete.length} ID document(s) are not verified.`);
  }

  const pack = await PDFDocument.create();
  const font = await pack.embedFont(StandardFonts.Helvetica);
  const bold = await pack.embedFont(StandardFonts.HelveticaBold);
  const cover = pack.addPage([595, 842]);
  const lines: string[] = [];
  let included = 0;

  for (const listedDoc of listed) {
    const doc = await getAdminDocument(bookingId, listedDoc.id);
    const label = listedDoc.guest
      ? `${listedDoc.guest.name ?? `Guest ${listedDoc.guest.slot}`} · ${listedDoc.guest.idType ?? listedDoc.documentType}${listedDoc.guest.side ? ` (${listedDoc.guest.side})` : ""}`
      : listedDoc.documentType;
    if (!doc?.fileData?.length) {
      throw new Error(`Cannot build the management PDF: an uploaded ID file is missing (${label}).`);
    }

    const bytes = new Uint8Array(doc.fileData);
    try {
      if (listedDoc.mimeType === "application/pdf" && bytesMatchMime(bytes, "application/pdf")) {
        // Do not bypass encryption: legacy password-protected files fail the
        // complete pack just like new uploads are rejected at the upload gate.
        const source = await PDFDocument.load(bytes);
        if (source.getPageCount() < 1) throw new Error("PDF has no readable pages.");
        for (const page of await pack.copyPages(source, source.getPageIndices())) pack.addPage(page);
      } else if (listedDoc.mimeType === "image/jpeg" && bytesMatchMime(bytes, "image/jpeg")) {
        const image = await pack.embedJpg(bytes);
        const page = pack.addPage([595, 842]);
        const scale = Math.min(515 / image.width, 742 / image.height, 1);
        const w = image.width * scale;
        const h = image.height * scale;
        page.drawText(safe(label), { x: 40, y: 805, size: 11, font: bold });
        page.drawImage(image, { x: (595 - w) / 2, y: 780 - h, width: w, height: h });
      } else if (listedDoc.mimeType === "image/png" && bytesMatchMime(bytes, "image/png")) {
        const image = await pack.embedPng(bytes);
        const page = pack.addPage([595, 842]);
        const scale = Math.min(515 / image.width, 742 / image.height, 1);
        const w = image.width * scale;
        const h = image.height * scale;
        page.drawText(safe(label), { x: 40, y: 805, size: 11, font: bold });
        page.drawImage(image, { x: (595 - w) / 2, y: 780 - h, width: w, height: h });
      } else {
        throw new Error(`Unsupported or mismatched ID file type for ${label}. Re-upload as PDF, JPG, or PNG.`);
      }
    } catch (error) {
      logger.warn({ err: error, bookingId, documentId: listedDoc.id }, "An ID could not be added to the management pack");
      throw new Error(`The management PDF was not created because an ID could not be read (${label}). Please request a fresh PDF, JPG, or PNG.`);
    }
    lines.push(label);
    included += 1;
  }

  const [guest, checkIn, checkOut] = packTemplateParams(b);
  const ink = rgb(0.1, 0.18, 0.15);
  cover.drawText("Raj Kuthir Homestays – Sobuj Potro", { x: 40, y: 790, size: 12, font: bold, color: ink });
  cover.drawText("Guest ID documents (verified)", { x: 40, y: 760, size: 20, font: bold, color: ink });
  const facts = [`Guest: ${guest}`, ...(b.guestPhone ? [`Mobile: ${b.guestPhone}`] : []), `Check-in: ${checkIn}, 12 noon`, `Check-out: ${checkOut}, 11 am`];
  facts.forEach((text, i) => cover.drawText(safe(text), { x: 40, y: 720 - i * 20, size: 12, font, color: ink }));
  cover.drawText("Documents in this file:", { x: 40, y: 600, size: 12, font: bold, color: ink });
  // 30 on the cover, then 40 to a page for a bigger group.
  lines.slice(0, 30).forEach((text, i) => cover.drawText(`• ${safe(text)}`, { x: 50, y: 578 - i * 17, size: 10, font, color: ink }));
  for (let from = 30, at = 1; from < lines.length; from += 40, at += 1) {
    const page = pack.insertPage(at, [595, 842]);
    lines.slice(from, from + 40).forEach((text, i) => page.drawText(`• ${safe(text)}`, { x: 50, y: 790 - i * 17, size: 10, font, color: ink }));
  }
  return { pdf: await pack.save(), included };
}

/** Build a downloadable PDF only for a live, confirmed, fully verified stay. */
export async function buildAdminIdPack(bookingId: string): Promise<
  | { ok: true; pdf: Uint8Array; filename: string }
  | { ok: false; status: 404 | 409 | 422; error: string }
> {
  const booking = (await db
    .select({
      id: bookings.id,
      status: bookings.status,
      checkIn: bookings.checkIn,
      checkOut: bookings.checkOut,
      guestName: bookings.guestName,
      guestPhone: bookings.guestPhone,
      onboarding: guestOnboarding.status,
    })
    .from(bookings)
    .leftJoin(guestOnboarding, eq(guestOnboarding.bookingId, bookings.id))
    .where(eq(bookings.id, bookingId))
    .limit(1))[0];

  if (!booking) return { ok: false, status: 404, error: "Booking not found." };
  if (booking.status !== "confirmed") return { ok: false, status: 409, error: "Only confirmed bookings can be sent to management." };
  // The documents decide, not the row: an ID the owner uploaded and marked
  // verified is verified, whether or not an onboarding row was ever created.
  // Reading only the row answered "Guest ID verification is not complete yet"
  // for a stay whose files he had just filed himself.
  const verified = await stayIdsVerified(bookingId);
  if (!verified) return { ok: false, status: 409, error: "Guest ID verification is not complete yet." };

  try {
    const built = await buildIdPack(bookingId, booking);
    if (!built) return { ok: false, status: 409, error: "No guest ID documents have been uploaded for this booking." };
    return { ok: true, pdf: built.pdf, filename: packFilename(booking) };
  } catch (error) {
    return {
      ok: false,
      status: 422,
      error: error instanceof Error ? error.message : "The guest ID PDF could not be created.",
    };
  }
}

let running = false;

export async function runManagementPack(now = new Date()): Promise<{ sent: number; failed: number }> {
  if (!managementPackEnabled() || running) return { sent: 0, failed: 0 };
  running = true;
  const result = { sent: 0, failed: 0 };
  const to = recipient()!;
  try {
    await ensureAlertsTable();
    const rows = await db
      .select({
        id: bookings.id,
        status: bookings.status,
        checkIn: bookings.checkIn,
        checkOut: bookings.checkOut,
        guestName: bookings.guestName,
        guestPhone: bookings.guestPhone,
        guests: bookings.guests,
        onboarding: guestOnboarding.status,
      })
      .from(bookings)
      .leftJoin(guestOnboarding, eq(guestOnboarding.bookingId, bookings.id))
      .where(and(eq(bookings.status, "confirmed"), gte(bookings.checkOut, istDate(now))))
      .then(withoutTestStays);

    // Readiness comes from the documents as well as the row, so a stay whose
    // IDs the owner filed himself is not held back by an onboarding row that
    // was never created.
    const documentStatuses = await db
      .select({ bookingId: guestDocuments.bookingId, status: guestDocuments.status })
      .from(guestDocuments)
      .where(isNull(guestDocuments.deletedAt));
    const byBooking = new Map<string, Array<{ status: string }>>();
    for (const document of documentStatuses) {
      const list = byBooking.get(document.bookingId) ?? [];
      list.push({ status: document.status });
      byBooking.set(document.bookingId, list);
    }
    const covered = await partyCoverageLookup();
    const isVerified = (b: (typeof rows)[number]) =>
      effectiveOnboardingStatus(b.onboarding, byBooking.get(b.id) ?? [], covered(b.id, b.guests)) === "verified";

    const records = new Map(
      (await pool.query<{ booking_id: string; status: string; attempts: number }>(
        "select booking_id, status, attempts from caretaker_alerts where kind = $1 and recipient = $2",
        [KIND, to],
      )).rows.map((r) => [r.booking_id, r]),
    );

    for (const b of rows) {
      const record = records.get(b.id);
      if (record && (record.status === "sent" || record.status === "sending" || record.attempts >= MAX_ATTEMPTS)) continue;
      if (!packDue(b, isVerified(b), now)) continue;

      let error: string | null = null;
      try {
        const built = await buildIdPack(b.id, b);
        if (!built) error = "No verified ID files could be put in the pack";
        else {
          const filename = packFilename(b);
          const media = await uploadMedia({ bytes: built.pdf, mimeType: "application/pdf", filename });
          if (!media.ok) error = `PDF upload refused: ${media.error}`;
          else {
            const sent = await sendTemplate({
              to: to.replace(/^\+/, ""),
              templateName: template()!,
              params: packTemplateParams(b),
              headerDocument: { mediaId: media.mediaId, filename },
            });
            if (!sent.ok) error = sent.error;
            else await logStaffSend({ to, providerMessageId: sent.providerMessageId, templateName: template()!, params: packTemplateParams(b), note: `Guest ID pack (PDF: ${filename})`, bookingId: b.id });
          }
        }
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
      }

      const attempts = (record?.attempts ?? 0) + 1;
      await pool.query(
        `insert into caretaker_alerts (booking_id, kind, recipient, status, attempts, last_error, sent_at)
         values ($1, $2, $3, $4, 1, $5, $6)
         on conflict (booking_id, kind, recipient) do update
           set status = excluded.status, attempts = caretaker_alerts.attempts + 1, last_error = excluded.last_error, sent_at = excluded.sent_at`,
        [b.id, KIND, to, error ? "failed" : "sent", error?.slice(0, 300) ?? null, error ? null : now],
      );
      if (!error) {
        result.sent += 1;
        logger.info({ bookingId: b.id }, "Guest ID pack sent to management");
        continue;
      }
      result.failed += 1;
      logger.warn({ bookingId: b.id, error, attempts }, "Guest ID pack to management failed");
      if (attempts >= MAX_ATTEMPTS) {
        await notifyOwner({
          event: "message_failed",
          title: "Guest IDs not sent to management",
          body: `${b.guestName ?? "Guest"} · check-in ${b.checkIn}: ${error.slice(0, 120)}. Send the IDs from the console.`,
          href: `/admin/guests#stay-${b.id}`,
          dedupeKey: `id-pack-failed:${b.id}`,
        }, now);
      }
    }
  } catch (error) {
    logger.error({ err: error }, "Management ID pack run failed");
  } finally {
    running = false;
  }
  return result;
}

let started = false;

export function startManagementPack(): void {
  if (started) return;
  started = true;
  if (!managementPackEnabled()) {
    logger.info("Management ID pack is off; set WHATSAPP_MANAGEMENT_TEMPLATE and MANAGEMENT_WHATSAPP to switch it on.");
    return;
  }
  setInterval(() => void runManagementPack(), INTERVAL_MS).unref?.();
  setTimeout(() => void runManagementPack(), 120_000).unref?.();
}
