import { fillChannelBookingFromPdf } from "./ledger-repo";
import { logger } from "./logger";
import { parseBookingComPdfText } from "./mail-parsers/bookingcom-pdf";
import type { MailMessage } from "./mail-sync";
import { isOtaPdf } from "./ota-documents-rules";
import { pdfText } from "./pdf-text";

/**
 * Booking.com reservation PDFs in the mailbox, from any sender (the owner
 * forwards the extranet printout), fill in the guest, party and money on
 * the booking Booking.com's "New booking!" notice already made. Never throws.
 */
export async function fillBookingsFromPdfMail(messages: MailMessage[]): Promise<number> {
  let filled = 0;
  for (const message of messages) {
    for (const file of message.attachments ?? []) {
      if (!isOtaPdf(file)) continue;
      try {
        const pdf = parseBookingComPdfText(pdfText(file.content));
        if (!pdf || pdf.cancelled) continue;
        const outcome = await fillChannelBookingFromPdf({ source: "bookingCom", ...pdf });
        if (outcome === "filled") filled += 1;
        logger.info({ externalRef: pdf.externalRef, outcome }, "Booking.com PDF read from email");
      } catch (error) {
        logger.warn({ err: error instanceof Error ? error.message : error }, "Booking.com PDF from email not applied");
      }
    }
  }
  return filled;
}
