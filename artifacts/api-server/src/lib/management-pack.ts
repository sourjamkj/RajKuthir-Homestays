import { and, eq, gte } from "drizzle-orm";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { bookings, db, guestOnboarding, pool } from "@workspace/db";

import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { isWhatsappConfigured, sendTemplate, uploadMedia } from "./whatsapp-client";
import { ensureAlertsTable } from "./caretaker-alerts";
import { istDate, toE164 } from "./caretaker-rules";
import { bytesMatchMime } from "./document-security";
import { getAdminDocument, listAdminDocuments } from "./guest-onboarding-repo";
import { packDue, packFilename, packTemplateParams, type PackBooking } from "./management-pack-rules";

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
  const listed = (await listAdminDocuments(bookingId)).filter((d) => d.status === "verified");
  if (!listed.length) return null;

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
    const bytes = doc?.fileData ? new Uint8Array(doc.fileData) : null;
    try {
      if (bytes && bytesMatchMime(bytes, "application/pdf")) {
        const source = await PDFDocument.load(bytes, { ignoreEncryption: true });
        for (const page of await pack.copyPages(source, source.getPageIndices())) pack.addPage(page);
      } else if (bytes && (bytesMatchMime(bytes, "image/jpeg") || bytesMatchMime(bytes, "image/png"))) {
        const image = bytesMatchMime(bytes, "image/jpeg") ? await pack.embedJpg(bytes) : await pack.embedPng(bytes);
        const page = pack.addPage([595, 842]);
        const scale = Math.min(515 / image.width, 742 / image.height, 1);
        const w = image.width * scale;
        const h = image.height * scale;
        page.drawText(safe(label), { x: 40, y: 805, size: 11, font: bold });
        page.drawImage(image, { x: (595 - w) / 2, y: 780 - h, width: w, height: h });
      } else {
        // shortcut: WebP can't go into a PDF without an image library; management opens it from the console link instead.
        lines.push(`${label}: not included (file type), see the console`);
        continue;
      }
      lines.push(label);
      included += 1;
    } catch (error) {
      logger.warn({ err: error, bookingId, documentId: listedDoc.id }, "An ID could not be added to the management pack");
      lines.push(`${label}: could not be added, see the console`);
    }
  }
  if (!included) return null;

  const [guest, checkIn, checkOut, guests, reference] = packTemplateParams(b);
  const ink = rgb(0.1, 0.18, 0.15);
  cover.drawText("Raj Kuthir Homestays – Sobuj Potro · Bungalow 148", { x: 40, y: 790, size: 12, font: bold, color: ink });
  cover.drawText("Guest ID documents (verified)", { x: 40, y: 760, size: 20, font: bold, color: ink });
  const facts = [`Guest: ${guest}`, `Check-in: ${checkIn}, 12 noon`, `Check-out: ${checkOut}, 11 am`, `Guests: ${guests}`, `Booking: ${reference}`];
  facts.forEach((text, i) => cover.drawText(safe(text), { x: 40, y: 720 - i * 20, size: 12, font, color: ink }));
  cover.drawText("Documents in this file:", { x: 40, y: 600, size: 12, font: bold, color: ink });
  lines.slice(0, 30).forEach((text, i) => cover.drawText(`• ${safe(text)}`, { x: 50, y: 578 - i * 17, size: 10, font, color: ink }));
  return { pdf: await pack.save(), included };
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
        guests: bookings.guests,
        reference: bookings.reference,
        onboarding: guestOnboarding.status,
      })
      .from(bookings)
      .leftJoin(guestOnboarding, eq(guestOnboarding.bookingId, bookings.id))
      .where(and(eq(bookings.status, "confirmed"), gte(bookings.checkOut, istDate(now))));

    const records = new Map(
      (await pool.query<{ booking_id: string; status: string; attempts: number }>(
        "select booking_id, status, attempts from caretaker_alerts where kind = $1 and recipient = $2",
        [KIND, to],
      )).rows.map((r) => [r.booking_id, r]),
    );

    for (const b of rows) {
      const record = records.get(b.id);
      if (record && (record.status === "sent" || record.attempts >= MAX_ATTEMPTS)) continue;
      if (!packDue(b, b.onboarding === "verified", now)) continue;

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
