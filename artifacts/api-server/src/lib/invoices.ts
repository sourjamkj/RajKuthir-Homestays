import { and, desc, eq, gte, inArray, isNotNull, lte } from "drizzle-orm";
import { bookingGuests, bookings, db, enquiries, guests, pool, type Booking, type Enquiry, type PaymentRequest } from "@workspace/db";

import { logger } from "./logger";
import { sendEmail } from "./book-pay-notify";
import QRCode from "qrcode";
import { renderInvoicePdf } from "./invoice-pdf";
import { dueDateOf, postsList } from "./collab-stay-rules";
import { collabStayOf } from "./coupons-repo";
import { withHouseRules } from "./house-rules";
import { upiIntentUrl } from "./book-pay-rules";
import { rupees, upiDetails } from "./whatsapp-templates";
import { CONFIRMATION_V2_TEMPLATE } from "./templates-v2";
import { BALANCE_TEMPLATE } from "./balance-reminder-rules";
import { balancePaymentFor } from "./balance-payment";
import { ensureBookingChargesTable, listCharges } from "./booking-charges-repo";
import { directExtrasFor } from "./booking-extension-repo";
import { depositRecordFor } from "./deposit-repo";
import { listBookingPayments } from "./guest-payments-repo";
import { documentsForRefs, type OtaDocumentMeta } from "./ota-documents";
import { createHash, randomBytes } from "node:crypto";
import { SITE_ORIGIN } from "./seo";
import { sendTemplate, toWhatsappNumber, uploadMedia, type SendResult } from "./whatsapp-client";
import { paymentSourceForBooking, recordDelivery, recentUndelivered } from "./cashfree-repo";
import { methodLabel } from "./cashfree-rules";
import {
  advanceReceiptLine,
  deliverOnChannels,
  dueForRetry,
  type ConfirmationDelivery,
} from "./confirmation-delivery";
import {
  keptLine,
  AUTO_EMAIL_SOURCES,
  SEND_WINDOW_DAYS,
  autoEmailDecision,
  financialYear,
  invoiceContent,
  invoiceEmail,
  invoiceNumber,
  confirmationMoney,
  confirmationProblem,
  invoiceProblem,
  invoiceWhatsappParams,
  confirmationEmail,
  invoiceWhatsappText,
  istDateOf,
  nextSequence,
  OTA_SOURCES,
  paymentMethodLine,
  pdfFilename,
  type InvoiceContent,
} from "./invoice-rules";
import { guestApiSendingOn } from "./whatsapp-mode";
import { onlinePaymentMode } from "./cashfree-service";
import { showManualUpi } from "./owner-settings-rules";
import { autoSendKinds, manualUpiEnabled } from "./owner-settings-state";

/**
 * Guest invoices: issued once per booking with a number that never changes,
 * rendered as a PDF on demand from the booking's current figures, and
 * emailed automatically at noon on check-out day for our own bookings.
 *
 * The table is created at boot (additive). It keeps the number, the issue
 * date and the email record; the PDF itself is always rendered fresh, so a
 * corrected total shows on a re-download without re-numbering.
 */

export const INVOICES_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS guest_invoices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id  uuid REFERENCES bookings(id) ON DELETE SET NULL,
  number      text NOT NULL,
  issued_on   date NOT NULL,
  emailed_at  timestamptz,
  email_to    text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS guest_invoice_number_uniq  ON guest_invoices (number);
CREATE UNIQUE INDEX IF NOT EXISTS guest_invoice_booking_uniq ON guest_invoices (booking_id);
ALTER TABLE guest_invoices ADD COLUMN IF NOT EXISTS whatsapp_sent_at timestamptz;
ALTER TABLE guest_invoices ADD COLUMN IF NOT EXISTS whatsapp_to      text;
ALTER TABLE guest_invoices ADD COLUMN IF NOT EXISTS share_token_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS guest_invoice_share_uniq ON guest_invoices (share_token_hash);
`;

const ROW_COLS =
  "id, booking_id, number, to_char(issued_on, 'YYYY-MM-DD') AS issued_on, emailed_at, email_to, whatsapp_sent_at, whatsapp_to";

const LOCK_KEY = 7_302_031;

let ready: Promise<boolean> | null = null;

export function ensureInvoiceTables(): Promise<boolean> {
  if (!ready) {
    ready = pool
      .query(INVOICES_MIGRATION_SQL)
      .then(() => true)
      .catch((error) => {
        logger.error({ err: error }, "Could not create the invoices table");
        ready = null;
        return false;
      });
  }
  return ready;
}

type InvoiceRow = {
  id: string;
  booking_id: string | null;
  number: string;
  issued_on: string;
  emailed_at: Date | null;
  email_to: string | null;
  whatsapp_sent_at: Date | null;
  whatsapp_to: string | null;
};

async function invoiceRow(bookingId: string): Promise<InvoiceRow | null> {
  const { rows } = await pool.query<InvoiceRow>(
    `SELECT ${ROW_COLS} FROM guest_invoices WHERE booking_id = $1`,
    [bookingId],
  );
  return rows[0] ?? null;
}

/** The guest's email: from the enquiry the booking came from, else the one typed on the ID page. Bookings themselves hold none. */
export async function guestEmailFor(bookingId: string): Promise<string | null> {
  const [row] = await db
    .select({ email: enquiries.email })
    .from(enquiries)
    .where(and(eq(enquiries.convertedBookingId, bookingId), isNotNull(enquiries.email)))
    .orderBy(desc(enquiries.createdAt))
    .limit(1);
  if (row?.email?.trim()) return row.email.trim();
  const [typed] = await db
    .select({ email: guests.email })
    .from(bookingGuests)
    .innerJoin(guests, eq(guests.id, bookingGuests.guestId))
    .where(and(eq(bookingGuests.bookingId, bookingId), isNotNull(guests.email)))
    .orderBy(desc(guests.updatedAt))
    .limit(1);
  return typed?.email?.trim() || null;
}

/** The invoice number for a booking, issuing one the first time. */
async function issue(booking: Booking, now: Date): Promise<InvoiceRow> {
  const existing = await invoiceRow(booking.id);
  if (existing) return existing;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
    const again = await client.query<InvoiceRow>(
      `SELECT ${ROW_COLS} FROM guest_invoices WHERE booking_id = $1`,
      [booking.id],
    );
    if (again.rows[0]) {
      await client.query("COMMIT");
      return again.rows[0];
    }
    const issuedOn = istDateOf(now);
    const fy = financialYear(issuedOn);
    const { rows } = await client.query<{ number: string }>("SELECT number FROM guest_invoices WHERE number LIKE $1", [`RK/${fy}/%`]);
    const number = invoiceNumber(fy, nextSequence(fy, rows.map((row) => row.number)));
    const inserted = await client.query<InvoiceRow>(
      `INSERT INTO guest_invoices (booking_id, number, issued_on) VALUES ($1, $2, $3)
       RETURNING ${ROW_COLS}`,
      [booking.id, number, issuedOn],
    );
    await client.query("COMMIT");
    logger.info({ bookingId: booking.id, number }, "Invoice issued");
    return inserted.rows[0]!;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export type BuiltInvoice = { content: InvoiceContent; pdf: Uint8Array; filename: string };

export async function buildInvoice(
  bookingId: string,
  now = new Date(),
): Promise<{ ok: true; invoice: BuiltInvoice } | { ok: false; status: number; error: string }> {
  if (!(await ensureInvoiceTables())) return { ok: false, status: 503, error: "Invoices are not set up yet. Try again in a minute." };
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  if (!booking) return { ok: false, status: 404, error: "That booking no longer exists." };
  const problem = invoiceProblem(booking);
  if (problem) return { ok: false, status: 409, error: problem };

  const row = await issue(booking, now);
  const content = invoiceContent({
    booking,
    number: row.number,
    issuedOn: row.issued_on,
    email: (await guestEmailFor(booking.id)) ?? row.email_to,
    extras: await directExtrasFor(booking.id),
    charges: await listCharges(booking.id),
  });
  // How the guest paid: Booking.com requires it on the invoice (and the law expects it).
  const paid = OTA_SOURCES.includes(booking.source) || content.paidPaise <= 0 ? null : await paymentSourceForBooking(booking.id).catch(() => null);
  const receipt = paymentMethodLine({
    source: booking.source,
    paidPaise: content.paidPaise,
    receipt:
      paid && (paid.online || paid.utr)
        ? advanceReceiptLine({
            online: paid.online
              ? { method: methodLabel(paid.online.paymentGroup), paidAt: paid.online.paidAt, cfPaymentId: paid.online.cfPaymentId, feePaise: paid.online.feePaise }
              : null,
            utr: paid.utr,
          })
        : null,
  });
  // What was kept from the deposit, with its reason, read live so a re-made invoice follows any change.
  const kept = keptLine(await depositRecordFor(booking.id).catch(() => null));
  const pdf = await renderInvoicePdf(content, { receipt: [receipt, kept].filter(Boolean).join(" ") || null });
  return { ok: true, invoice: { content, pdf, filename: pdfFilename(`Invoice-${row.number}`, now) } };
}

/**
 * What a guest must clear, with the deposit, before the check-in details open (owner, 31 Dec 2026): the
 * confirmation's balance, less charges added after check-in began, so an in-stay extra never locks a guest out.
 * A channel's commission is never in it. 0 when no figure can be worked out, since nothing can then be asked for.
 */
export async function checkinBalancePaise(bookingId: string): Promise<number> {
  const balance = await confirmationBalance(bookingId);
  if (!balance.ok || balance.balancePaise <= 0) return 0;
  await ensureBookingChargesTable();
  const { rows } = await pool.query<{ later: number }>(
    `SELECT COALESCE(sum(amount_paise), 0)::int AS later FROM booking_charges
      WHERE booking_id = $1 AND created_at > ($2::date + time '12:00') AT TIME ZONE 'Asia/Kolkata'`,
    [bookingId, balance.booking.checkIn],
  );
  return Math.max(0, balance.balancePaise - rows[0]!.later);
}

/** For the gate: an unreadable balance counts as unpaid. */
export async function balanceSettled(bookingId: string): Promise<boolean> {
  return checkinBalancePaise(bookingId).then((owed) => owed === 0, () => false);
}

/** What the booking confirmation would show as still to pay, without building the PDF. */
export async function confirmationBalance(bookingId: string): Promise<{ ok: true; balancePaise: number; booking: Booking } | { ok: false; status: number; error: string }> {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  if (!booking) return { ok: false, status: 404, error: "That booking no longer exists." };
  const problem = confirmationProblem(booking);
  if (problem) return { ok: false, status: 409, error: problem };
  const content = invoiceContent({ booking, number: booking.reference ?? "", issuedOn: istDateOf(new Date()), email: null, extras: await directExtrasFor(booking.id) });
  return { ok: true, balancePaise: content.balancePaise, booking };
}

/** The confirmation's figures as recorded right now: the PDF and Hermes's "what do I owe" both read these. */
async function confirmationFigures(booking: Booking, now: Date) {
  const reference = booking.reference ?? booking.externalRef ?? booking.id.slice(0, 8).toUpperCase();
  const content = invoiceContent({
    booking,
    number: reference,
    issuedOn: istDateOf(now),
    email: await guestEmailFor(booking.id),
    extras: await directExtrasFor(booking.id),
    charges: await listCharges(booking.id),
  });

  const payments = await listBookingPayments(booking.id);
  const money = confirmationMoney({
    content,
    source: booking.source,
    receivedPaise: booking.receivedPaise,
    payments,
    deposit: await depositRecordFor(booking.id),
    today: istDateOf(now),
  });
  return { reference, content, payments, money };
}

/** What a guest may be told about their own stay's money. Read-only: sends, queues and records nothing. */
export async function guestDues(bookingId: string, now = new Date()) {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  if (!booking || confirmationProblem(booking)) return null;
  const { reference, content, money } = await confirmationFigures(booking, now);
  return { reference, content, money };
}

/**
 * The booking confirmation: the same layout, titled BOOKING CONFIRMATION,
 * with the booking reference, each payment and the deposit as the guest file
 * has them now, the balance and — when there is a balance and a UPI ID is configured — a QR for it.
 * Not numbered and not an invoice; nothing is stored.
 */
export async function buildConfirmation(
  bookingId: string,
  now = new Date(),
): Promise<{ ok: true; invoice: BuiltInvoice } | { ok: false; status: number; error: string }> {
  const [booking] = await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1);
  if (!booking) return { ok: false, status: 404, error: "That booking no longer exists." };
  const problem = confirmationProblem(booking);
  if (problem) return { ok: false, status: 409, error: problem };

  const figures = await confirmationFigures(booking, now);
  const { reference, content, payments, money } = figures;

  // The balance QR comes from the shared balance link, so the confirmation and the check-in QR never disagree.
  const payment = await balancePaymentFor(reference, content.balancePaise);
  // How the advance came in: online through Cashfree, or a UPI transfer with a UTR.
  const source = await paymentSourceForBooking(booking.id);
  const receipt =
    content.paidPaise > 0
      ? advanceReceiptLine({
          online: source.online
            ? {
                method: methodLabel(source.online.paymentGroup),
                paidAt: source.online.paidAt,
                cfPaymentId: source.online.cfPaymentId,
                feePaise: source.online.feePaise,
              }
            : null,
          utr: source.utr,
        })
      : null;
  // The receipt is the advance's own; next to later payments it has to say so.
  const receiptLine = receipt && payments.length > 0 ? `Advance: ${receipt}` : receipt;
  const collab = await collabStayOf(booking.reference);
  const pdf = await withHouseRules(await renderInvoicePdf(content, { kind: "confirmation", payment, receipt: receiptLine, money, asOf: now, collab: collab && { posts: postsList(collab.deliverablesNote), due: dueDateOf(booking.checkOut) } }));
  return { ok: true, invoice: { content, pdf, filename: pdfFilename(`Booking-Confirmation-${reference}`, now) } };
}

/**
 * The booking SUMMARY: what a guest gets the moment they book, before paying.
 * The same layout as the confirmation, titled BOOKING SUMMARY and marked
 * PAYMENT PENDING, with the advance due now, a UPI QR for exactly that
 * advance (the booking reference as the note) and the time the hold runs
 * out. Built from the Book & Pay request — no booking exists yet — and never
 * stored. Never says "confirmed".
 */
export async function buildBookingSummary(
  found: { request: PaymentRequest; enquiry: Enquiry },
  now = new Date(),
): Promise<{ ok: true; invoice: BuiltInvoice } | { ok: false; status: number; error: string }> {
  const { request, enquiry } = found;
  if (!enquiry.checkIn || !enquiry.checkOut) return { ok: false, status: 409, error: "This booking has no dates." };

  const content = invoiceContent({
    booking: {
      id: request.id,
      reference: request.reference,
      source: "direct",
      status: "confirmed",
      guestName: enquiry.name,
      guestPhone: enquiry.phone,
      checkIn: enquiry.checkIn,
      checkOut: enquiry.checkOut,
      guests: (enquiry.adults ?? 0) + (enquiry.children ?? 0),
      pets: enquiry.pets ?? 0,
      grossPaise: request.totalPaise,
      receivedPaise: 0,
    },
    number: request.reference,
    issuedOn: istDateOf(now),
    email: enquiry.email,
  });

  // Same rule as the pay page: no manual QR in the summary while the fallback is hidden.
  const upi = showManualUpi(manualUpiEnabled(), onlinePaymentMode() !== null) ? upiDetails() : null;
  const payment = upi
    ? {
        upiId: upi.id,
        payeeName: upi.name,
        note: request.reference,
        qrPng: new Uint8Array(
          await QRCode.toBuffer(
            upiIntentUrl({ upiId: upi.id, payeeName: upi.name, amountPaise: request.advancePaise, note: request.reference }),
            { type: "png", errorCorrectionLevel: "M", margin: 1, width: 360 },
          ),
        ),
      }
    : null;

  const pdf = await renderInvoicePdf(content, {
    kind: "summary",
    payment,
    summary: {
      advancePaise: request.advancePaise,
      advancePercent: request.advancePercent,
      payBy: request.status === "awaiting_payment" ? request.holdExpiresAt : null,
    },
  });
  return {
    ok: true,
    invoice: { content, pdf, filename: `Booking-Summary-${request.reference.replace(/[^\w-]+/g, "-")}.pdf` },
  };
}

/** Emails the invoice. `to` overrides the address on file (the owner may type one). */
export async function emailInvoice(
  bookingId: string,
  to: string | null,
  now = new Date(),
): Promise<{ ok: true; to: string } | { ok: false; status: number; error: string }> {
  const built = await buildInvoice(bookingId, now);
  if (!built.ok) return built;
  const address = to?.trim() || built.invoice.content.billedTo.email;
  if (!address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
    return { ok: false, status: 400, error: "There is no email address for this guest. Type one, or download the PDF and send it on WhatsApp." };
  }
  const message = invoiceEmail(built.invoice.content);
  const sent = await sendEmail(address, message.subject, message.text, [
    { filename: built.invoice.filename, content: built.invoice.pdf, contentType: "application/pdf" },
  ]);
  if (!sent) {
    return { ok: false, status: 502, error: "The email could not be sent. Check that a mailbox is connected (Calendar page → Mailboxes)." };
  }
  await pool.query("UPDATE guest_invoices SET emailed_at = $2, email_to = $3 WHERE booking_id = $1", [bookingId, now, address]);
  logger.info({ bookingId, number: built.invoice.content.number }, "Invoice emailed");
  return { ok: true, to: address };
}

/* ------------------------------- WhatsApp ------------------------------- */

/**
 * Invoices go by WhatsApp — the PDF attached as the template's document
 * header — when the Cloud API is on and WHATSAPP_INVOICE_TEMPLATE names an
 * approved template with a Document header and two body params (first
 * name, invoice number).
 */
export function invoiceWhatsappReady(): boolean {
  return guestApiSendingOn() && Boolean(process.env["WHATSAPP_INVOICE_TEMPLATE"]?.trim());
}

/** Sends the invoice PDF on WhatsApp through the Cloud API. */
export async function whatsappInvoice(
  bookingId: string,
  now = new Date(),
): Promise<{ ok: true; to: string } | { ok: false; status: number; error: string }> {
  if (!invoiceWhatsappReady()) {
    return { ok: false, status: 409, error: "WhatsApp sending is not set up (WHATSAPP_ENABLED and WHATSAPP_INVOICE_TEMPLATE)." };
  }
  const built = await buildInvoice(bookingId, now);
  if (!built.ok) return built;
  const to = toWhatsappNumber(built.invoice.content.billedTo.phone);
  if (!to) return { ok: false, status: 400, error: "There is no valid WhatsApp number on this booking." };

  const media = await uploadMedia({ bytes: built.invoice.pdf, mimeType: "application/pdf", filename: built.invoice.filename });
  if (!media.ok) return { ok: false, status: 502, error: `WhatsApp refused the PDF: ${media.error}` };

  const sent = await sendTemplate({
    to,
    templateName: process.env["WHATSAPP_INVOICE_TEMPLATE"]!.trim(),
    params: invoiceWhatsappParams(built.invoice.content),
    headerDocument: { mediaId: media.mediaId, filename: built.invoice.filename },
  });
  if (!sent.ok) return { ok: false, status: 502, error: `WhatsApp did not send it: ${sent.error}` };

  await pool.query("UPDATE guest_invoices SET whatsapp_sent_at = $2, whatsapp_to = $3 WHERE booking_id = $1", [bookingId, now, to]);
  logger.info({ bookingId, number: built.invoice.content.number }, "Invoice sent on WhatsApp");
  return { ok: true, to };
}

/**
 * Sends the booking confirmation PDF the moment a booking is confirmed, on
 * EVERY channel available — email (when the guest gave an address) AND
 * WhatsApp (when the Cloud API and WHATSAPP_CONFIRMATION_TEMPLATE are set
 * up) — independently, so one failing never stops the other. The PDF is
 * built once. The result is recorded in confirmation_deliveries, and a
 * failed send is retried by the Book & Pay cron. Never throws: a failed send
 * must not undo a booking; the console's Confirmation button remains.
 *
 * `emailMessage` replaces the standard confirmation email text (Book & Pay
 * sends its own, with the pre-arrival link).
 */
export async function deliverConfirmation(
  bookingId: string,
  options: { emailMessage?: { subject: string; text: string }; paymentRequestId?: string | null; whatsapp?: boolean } = {},
  now = new Date(),
): Promise<ConfirmationDelivery & { built: BuiltInvoice | null }> {
  try {
    const built = await buildConfirmation(bookingId, now);
    if (!built.ok) {
      return { email: "skipped", whatsapp: "skipped", emailTo: null, whatsappTo: null, notes: [built.error], built: null };
    }
    const { content, pdf, filename } = built.invoice;
    const attachment = { filename, content: pdf, contentType: "application/pdf" };
    const message = options.emailMessage ?? confirmationEmail(content);
    // The v2 confirmation (no "ID verified" line); it takes the same [first name, ref] and PDF header.
  const template = CONFIRMATION_V2_TEMPLATE;

    const result = await deliverOnChannels(content.billedTo.email, {
      sendEmail: (to) => sendEmail(to, message.subject, message.text, [attachment]),
      // whatsapp: false — Book & Pay sends its own WhatsApp message; the PDF follows ID verification.
      whatsapp:
        options.whatsapp !== false && guestApiSendingOn() && template
          ? { to: toWhatsappNumber(content.billedTo.phone), send: (to) => sendPdfTemplate(to, template, built.invoice) }
          : null,
    });

    const paymentRequestId = options.paymentRequestId ?? (await paymentSourceForBooking(bookingId)).paymentRequestId;
    await recordDelivery(bookingId, paymentRequestId, result, now);
    logger.info({ bookingId, email: result.email, whatsapp: result.whatsapp }, "Booking confirmation delivered");
    return { ...result, built: built.invoice };
  } catch (error) {
    logger.error({ err: error, bookingId }, "Sending the booking confirmation failed");
    return { email: "failed", whatsapp: "failed", emailTo: null, whatsappTo: null, notes: ["Could not send the confirmation."], built: null };
  }
}

/**
 * The confirmation by email only, for a booking that had no address until the guest typed one
 * (owner, 31 Dec 2026). The caller checks "had none"; a failure alerts the owner (sendEmail).
 */
export async function emailConfirmationFirstTime(bookingId: string): Promise<void> {
  const built = await buildConfirmation(bookingId, new Date());
  if (!built.ok) return;
  const { content, pdf, filename } = built.invoice;
  const message = confirmationEmail(content);
  await sendEmail(content.billedTo.email, message.subject, message.text, [{ filename, content: pdf, contentType: "application/pdf" }]);
}

/** The confirmation PDF as the Document header of the confirmation template. */
async function sendPdfTemplate(to: string, template: string, invoice: BuiltInvoice, params?: string[], manual = false): Promise<SendResult> {
  const { content, pdf, filename } = invoice;
  const media = await uploadMedia({ bytes: pdf, mimeType: "application/pdf", filename });
  if (!media.ok) return { ok: false, error: `PDF upload refused: ${media.error}`, retryable: true };
  const sent = await sendTemplate({
    to,
    templateName: template,
    // The booking reference, not the invoice number: it is what
    // the guest types into /welcome and the pre-arrival form.
    params: params ?? [content.billedTo.name.split(/\s+/)[0] || "there", content.stay.reference ?? content.number],
    headerDocument: { mediaId: media.mediaId, filename },
    manual,
  });
  return sent;
}

/**
 * The confirmation PDF (with the house rules) on WhatsApp only, for the
 * outbox: it goes once the guests' ID is verified. A booking the PDF cannot
 * be built for (no total yet, say) is "not sendable", not a retry.
 */
export async function sendConfirmationOnWhatsapp(
  bookingId: string,
  to: string,
  now = new Date(),
): Promise<SendResult> {
  // The v2 confirmation (no "ID verified" line); it takes the same [first name, ref] and PDF header.
  const template = CONFIRMATION_V2_TEMPLATE;
  if (!template) return { ok: false, error: "WHATSAPP_CONFIRMATION_TEMPLATE is not set", retryable: false };
  const built = await buildConfirmation(bookingId, now);
  if (!built.ok) return { ok: false, error: `Not sent: ${built.error}`, retryable: false };
  return sendPdfTemplate(to, template, built.invoice);
}

/**
 * A balance reminder: rk_balance_due with a confirmation PDF built now, so its
 * UPI QR is for exactly what is still owed. Without a UPI ID the PDF has no QR,
 * so it is refused rather than sent pointing at nothing.
 */
export async function sendBalanceReminderOnWhatsapp(bookingId: string, to: string, now = new Date(), manual = false): Promise<SendResult> {
  if (!upiDetails()) return { ok: false, error: "Not sent: RAJ_KUTHIR_UPI_ID / RAJ_KUTHIR_UPI_NAME are not set, so the PDF would have no QR", retryable: false };
  const built = await buildConfirmation(bookingId, now);
  if (!built.ok) return { ok: false, error: `Not sent: ${built.error}`, retryable: false };
  const { content } = built.invoice;
  if (content.balancePaise <= 0) return { ok: false, error: "Not sent: nothing left to pay", retryable: false };
  const first = content.billedTo.name.split(/\s+/)[0] || "there";
  return sendPdfTemplate(to, BALANCE_TEMPLATE, built.invoice, [first, rupees(content.balancePaise), content.stay.reference ?? content.number], manual);
}

/**
 * The older single-answer shape, for the enquiry routes. Email only: on
 * WhatsApp the PDF goes from the outbox, so sending it
 * here too gave guests two confirmations (Sourav Das, 14 Dec 2026).
 */
export async function sendConfirmation(
  bookingId: string,
  now = new Date(),
): Promise<{ via: "email" | "whatsapp" | null; to: string | null; note: string | null }> {
  const result = await deliverConfirmation(bookingId, { whatsapp: false }, now);
  if (result.email === "sent") return { via: "email", to: result.emailTo, note: "On WhatsApp the confirmation PDF follows from the Outbox." };
  return { via: null, to: null, note: "On WhatsApp the confirmation PDF goes from the Outbox." };
}

/**
 * Retries confirmations that reached nobody because a channel FAILED (not
 * merely skipped), a few minutes apart, for half an hour. Called by the
 * Book & Pay cron. Never throws.
 */
export async function retryConfirmations(now = new Date()): Promise<number> {
  let retried = 0;
  for (const row of await recentUndelivered(now)) {
    if (!dueForRetry(row, now)) continue;
    // On auto-send the outbox owns the WhatsApp PDF: a retry for a failed email must not send a second one.
    const result = await deliverConfirmation(row.bookingId, { paymentRequestId: row.paymentRequestId, whatsapp: !autoSendKinds().includes("booking_confirmed") }, now);
    retried += 1;
    logger.info({ bookingId: row.bookingId, email: result.email, whatsapp: result.whatsapp }, "Retried a booking confirmation");
  }
  return retried;
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * The manual path, when the Cloud API is not set up: a private link to the
 * PDF (token in the URL fragment, never in a server log) inside a message
 * the owner sends from their own WhatsApp. A new link replaces the old one.
 */
export async function invoiceShareMessage(
  bookingId: string,
  now = new Date(),
): Promise<{ ok: true; whatsappUrl: string | null; text: string } | { ok: false; status: number; error: string }> {
  const built = await buildInvoice(bookingId, now);
  if (!built.ok) return built;
  const token = randomBytes(24).toString("base64url");
  await pool.query("UPDATE guest_invoices SET share_token_hash = $2 WHERE booking_id = $1", [bookingId, hashToken(token)]);
  const text = invoiceWhatsappText(built.invoice.content, `${SITE_ORIGIN}/invoice#${token}`);
  const to = toWhatsappNumber(built.invoice.content.billedTo.phone);
  return { ok: true, text, whatsappUrl: to ? `https://wa.me/${to}?text=${encodeURIComponent(text)}` : null };
}

/** The guest's side of the private link. */
export async function invoiceByToken(token: string): Promise<BuiltInvoice | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token) || !(await ensureInvoiceTables())) return null;
  const { rows } = await pool.query<{ booking_id: string | null }>(
    "SELECT booking_id FROM guest_invoices WHERE share_token_hash = $1",
    [hashToken(token)],
  );
  const bookingId = rows[0]?.booking_id;
  if (!bookingId) return null;
  const built = await buildInvoice(bookingId);
  return built.ok ? built.invoice : null;
}

function addDays(isoDate: string, days: number): string {
  const at = new Date(`${isoDate}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

async function recentOwnStays(now: Date): Promise<Booking[]> {
  const today = istDateOf(now);
  return db
    .select()
    .from(bookings)
    .where(
      and(
        inArray(bookings.source, [...AUTO_EMAIL_SOURCES]),
        eq(bookings.status, "confirmed"),
        gte(bookings.checkOut, addDays(today, -SEND_WINDOW_DAYS)),
        lte(bookings.checkOut, today),
      ),
    );
}

let running = false;

/**
 * Hourly: send the invoice for own stays that checked out, once, when fully
 * paid — by email, or by WhatsApp when there is no email and it is set up.
 */
export async function runInvoiceEmails(now = new Date()): Promise<{ sent: number; waiting: number }> {
  const result = { sent: 0, waiting: 0 };
  if (running || !(await ensureInvoiceTables())) return result;
  running = true;
  try {
    for (const booking of await recentOwnStays(now)) {
      const row = await invoiceRow(booking.id);
      const email = await guestEmailFor(booking.id);
      const decision = autoEmailDecision({
        booking,
        email,
        alreadyEmailed: Boolean(row?.emailed_at || row?.whatsapp_sent_at),
        whatsappTo: invoiceWhatsappReady() ? toWhatsappNumber(booking.guestPhone) : null,
        now,
      });
      if (!decision.send) {
        if (decision.kind === "waiting") result.waiting += 1;
        continue;
      }
      const sent =
        decision.channel === "email" ? await emailInvoice(booking.id, email, now) : await whatsappInvoice(booking.id, now);
      if (sent.ok) result.sent += 1;
    }
    if (result.sent) logger.info(result, "Check-out invoices emailed");
    return result;
  } catch (error) {
    logger.error({ err: error }, "Invoice email run failed");
    return result;
  } finally {
    running = false;
  }
}

export type InvoiceStatus = {
  number: string | null;
  issuedOn: string | null;
  emailedAt: Date | null;
  emailTo: string | null;
  email: string | null;
  /** What the automatic email is doing for this stay, in words. */
  autoStatus: string;
  /** Invoices can be sent through the WhatsApp Cloud API (else the WhatsApp button prepares a message). */
  whatsappReady: boolean;
  /** Something the owner can fix (record payment, add an email). */
  needsAction: boolean;
  canInvoice: boolean;
  problem: string | null;
  /** PDFs the OTA emailed for this booking — its voucher shows the taxes the guest paid. */
  otaDocuments: Array<Pick<OtaDocumentMeta, "id" | "kind" | "filename" | "createdAt">>;
};

/** Invoice state for the stays the console is showing. */
export async function invoiceStatuses(bookingIds: string[], now = new Date()): Promise<Record<string, InvoiceStatus>> {
  const out: Record<string, InvoiceStatus> = {};
  if (!bookingIds.length || !(await ensureInvoiceTables())) return out;
  const rows = await db.select().from(bookings).where(inArray(bookings.id, bookingIds));
  const { rows: invoices } = await pool.query<InvoiceRow>(
    `SELECT ${ROW_COLS} FROM guest_invoices WHERE booking_id = ANY($1::uuid[])`,
    [bookingIds],
  );
  const byBooking = new Map(invoices.map((row) => [row.booking_id, row]));
  const otaDocs = await documentsForRefs(rows.map((booking) => booking.externalRef ?? "").filter(Boolean));
  for (const booking of rows) {
    const invoice = byBooking.get(booking.id);
    const email = await guestEmailFor(booking.id);
    const decision = autoEmailDecision({
      booking,
      email,
      alreadyEmailed: Boolean(invoice?.emailed_at || invoice?.whatsapp_sent_at),
      whatsappTo: invoiceWhatsappReady() ? toWhatsappNumber(booking.guestPhone) : null,
      now,
    });
    const problem = invoiceProblem(booking);
    out[booking.id] = {
      number: invoice?.number ?? null,
      issuedOn: invoice?.issued_on ?? null,
      emailedAt: invoice?.emailed_at ?? null,
      emailTo: invoice?.email_to ?? null,
      email,
      autoStatus: invoice?.emailed_at
        ? `Emailed to ${invoice.email_to}`
        : invoice?.whatsapp_sent_at
          ? `Sent on WhatsApp to +${invoice.whatsapp_to}`
          : decision.send
            ? decision.channel === "email"
              ? "Emails within the hour"
              : "Goes on WhatsApp within the hour"
            : decision.reason,
      whatsappReady: invoiceWhatsappReady(),
      needsAction: !decision.send && decision.kind === "waiting",
      canInvoice: problem === null,
      problem,
      otaDocuments: (booking.externalRef ? otaDocs.get(booking.externalRef) ?? [] : []).map((doc) => ({
        id: doc.id,
        kind: doc.kind,
        filename: doc.filename,
        createdAt: doc.createdAt,
      })),
    };
  }
  return out;
}

let started = false;

export function startInvoiceEmails(): void {
  if (started) return;
  started = true;
  void ensureInvoiceTables();
  setTimeout(() => void runInvoiceEmails(), 2 * 60_000).unref?.();
  setInterval(() => void runInvoiceEmails(), 60 * 60_000).unref?.();
}
