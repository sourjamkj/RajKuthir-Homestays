import { findByEnquiryId } from "./book-pay-repo";
import { pool } from "@workspace/db";
import { convertEnquiry } from "./enquiry-convert-service";
import { holdExpiryOf } from "./enquiry-hold";
import { SITE } from "./enquiry-followup";
import { offerUrl } from "./enquiry-offer-rules";
import { offerTokenFor } from "./enquiry-offers";
import { termsOf } from "./enquiry-terms";
import { loadPricer } from "./enquiry-view";
import { getEnquiry, markQuoteSent, setAdvancePaid, setBookingDetails } from "./enquiries-repo";
import { currentDeal, receivedAmount } from "./enquiry-conversion";
import { sendConfirmation } from "./invoices";
import { logger } from "./logger";
import { MAX_HEADS_INPUT } from "./party";
import { sendTemplate, toWhatsappNumber } from "./whatsapp-client";
import { guestApiSendingOn } from "./whatsapp-mode";
import { buildEnquiryQuoteTemplate, upiDetails } from "./whatsapp-templates";

/**
 * The two enquiry actions that do real work — sending the quote and booking
 * with the owner's details — in one place, so the web console, the phone app
 * and the Claude connector all run exactly the same code.
 *
 * Each returns either the response body or the HTTP status and the reason,
 * never throws for a refusal the owner should read.
 */

export type ActionResult<T> = { ok: true; body: T } | { ok: false; status: number; body: Record<string, unknown> };

const refuse = (status: number, error: string): ActionResult<never> => ({ ok: false, status, body: { error } });

/**
 * Sends the guest their quote and the UPI details to confirm with (or, with
 * the Business API off, returns the wa.me link for the owner to send).
 *
 * The order matters: price it, send it, and only then record it. The quote is
 * the owner's agreed price when he set one, else the rate card.
 */
export async function sendEnquiryQuote(
  id: string,
  /**
   * The "your dates are free again" message (dates-freed.ts): the same nine
   * figures under another approved template, whose "Book these dates" button
   * ends in the offer token. Only ever sent through the Business API.
   */
  options: { templateName?: string } = {},
) {
  if (options.templateName && !guestApiSendingOn()) return refuse(409, "The WhatsApp Business API is not switched on.");
  const enquiry = await getEnquiry(id);
  if (!enquiry) return refuse(404, "That enquiry no longer exists.");

  const upi = upiDetails();
  if (!upi) {
    return refuse(503, "RAJ_KUTHIR_UPI_ID and RAJ_KUTHIR_UPI_NAME are not set on the server, so there are no payment details to send.");
  }

  const to = toWhatsappNumber(enquiry.phone);
  if (!to) return refuse(422, "That phone number cannot be used for WhatsApp.");

  const quote = (await loadPricer())(enquiry, await termsOf(id));
  if (!quote.ok) return refuse(422, quote.reason);

  // The deadline the guest is told and the hold on the screen share this instant.
  const sentAt = new Date();
  const token = await offerTokenFor(id);
  const template = buildEnquiryQuoteTemplate({
    guestName: enquiry.name,
    quote,
    upi,
    holdExpiresAt: holdExpiryOf(sentAt),
    offerUrl: token ? offerUrl(SITE, token) : null,
  });
  if (options.templateName) {
    // Its button needs the offer link; without one Meta would reject the send.
    if (!token) return refuse(503, "Could not make the guest's booking link.");
    template.name = options.templateName;
  }

  // Persist the attempt before contacting Meta. This makes every API/manual
  // quote visible in the same Outbox and leaves a recoverable row if the
  // provider call or the subsequent status update fails.
  const apiMode = guestApiSendingOn();
  const queued = await pool.query<{ id: string }>(
    `INSERT INTO whatsapp_messages
       (enquiry_id, kind, status, to_phone, template_name, template_params, preview, send_after)
     VALUES ($1, 'enquiry_quote', $2::message_status, $3, $4, $5::jsonb, $6, now())
     RETURNING id`,
    [id, apiMode ? "pending" : "draft", to, template.name, JSON.stringify(template.params), template.preview],
  );
  const outboxId = queued.rows[0]?.id;
  if (!outboxId) return refuse(503, "Could not create the WhatsApp Outbox record.");

  // A manual wa.me launch is only a prepared draft, never proof of sending.
  const auto = apiMode
    ? await sendTemplate({
        to,
        templateName: template.name,
        languageCode: template.languageCode,
        params: template.params,
        urlButtonParam: options.templateName ? (token ?? undefined) : undefined,
      })
    : null;

  if (auto && !auto.ok) {
    await pool.query(
      "UPDATE whatsapp_messages SET status = 'failed', error = $2, updated_at = now() WHERE id = $1",
      [outboxId, auto.error.slice(0, 500)],
    );
    logger.error({ enquiryId: id, error: auto.error, retryable: auto.retryable }, "Could not send the enquiry quote");
    return refuse(502, auto.error);
  }
  if (auto?.ok) {
    await pool.query(
      `UPDATE whatsapp_messages SET status = 'sent', provider_message_id = $2,
         delivery_status = (SELECT status FROM wa_message_status_events WHERE wa_id = $2),
         sent_at = now(), error = NULL, updated_at = now() WHERE id = $1`,
      [outboxId, auto.providerMessageId],
    );
  }

  // A successful Business API response means Meta accepted the message.
  // A wa.me URL only opens a prefilled chat: it cannot prove the owner pressed
  // Send. Keep the enquiry unquoted until the owner explicitly confirms.
  const updated = auto
    ? await markQuoteSent(id, { totalPaise: quote.totalPaise, advancePaise: quote.advancePaise }, sentAt)
    : enquiry;

  logger.info(
    { enquiryId: id, nights: quote.nights, guests: quote.guests, delivery: auto ? "api" : "manual_whatsapp" },
    auto ? "Enquiry quote accepted by WhatsApp API" : "Enquiry quote prepared for manual WhatsApp send",
  );

  return {
    ok: true as const,
    body: {
      enquiry: updated,
      quote,
      preview: template.preview,
      delivery: (auto ? "api" : "manual_whatsapp") as "api" | "manual_whatsapp",
      quoteState: auto ? "sent" : "prepared",
      outboxMessageId: outboxId,
      whatsappUrl: auto ? null : `https://wa.me/${to}?text=${encodeURIComponent(template.preview)}`,
    },
  };
}


/**
 * The owner explicitly confirms that a manually prepared WhatsApp quote was
 * sent. Opening wa.me is not evidence of sending; this is the only manual
 * path that starts the 2-hour quote hold.
 */
export async function confirmManualEnquiryQuote(id: string) {
  const enquiry = await getEnquiry(id);
  if (!enquiry) return refuse(404, "That enquiry no longer exists.");
  const pending = await pool.query<{ id: string }>(
    `SELECT id FROM whatsapp_messages
     WHERE enquiry_id = $1 AND kind = 'enquiry_quote' AND status = 'draft'
     ORDER BY created_at DESC LIMIT 1`,
    [id],
  );
  if (!pending.rows[0]) return refuse(409, "No prepared WhatsApp quote is awaiting confirmation.");
  const quote = (await loadPricer())(enquiry, await termsOf(id));
  if (!quote.ok) return refuse(422, quote.reason);
  // A resend is another communication attempt, not a fresh 2-hour hold.
  const updated = enquiry.quoteSentAt
    ? enquiry
    : await markQuoteSent(
        id,
        { totalPaise: quote.totalPaise, advancePaise: quote.advancePaise },
        new Date(),
      );
  if (!updated) return refuse(404, "That enquiry no longer exists.");
  await pool.query(
    `UPDATE whatsapp_messages SET status = 'sent', provider_message_id = $2,
       sent_at = now(), error = NULL, updated_at = now()
     WHERE id = $1 AND status = 'draft'`,
    [pending.rows[0].id, "manual:owner-confirmed"],
  );
  logger.info({ enquiryId: id, resend: Boolean(enquiry.quoteSentAt) }, "Owner confirmed manual enquiry quote was sent");
  return { ok: true as const, body: { enquiry: updated, quoteState: "sent", alreadyConfirmed: Boolean(enquiry.quoteSentAt) } };
}

/**
 * Marks the money received (with what actually arrived: a guest may pay the
 * whole stay) or takes the mark off. One place for the console, the phone app
 * and the Claude connector. Left out, the amount is the current deal's advance.
 */
export async function markAdvanceReceived(id: string, paid: boolean, amountRupees?: unknown) {
  const enquiry = await getEnquiry(id);
  if (!enquiry) return refuse(404, "That enquiry no longer exists.");
  if (!paid) {
    const cleared = await setAdvancePaid(id, false);
    return cleared ? { ok: true as const, body: cleared } : refuse(404, "That enquiry no longer exists.");
  }
  const deal = currentDeal(enquiry, (await loadPricer())(enquiry, await termsOf(id)));
  const amount = receivedAmount(amountRupees, deal);
  if (!amount.ok) return refuse(400, amount.error);
  const updated = await setAdvancePaid(id, true, amount.receivedPaise);
  return updated ? { ok: true as const, body: updated } : refuse(404, "That enquiry no longer exists.");
}

/**
 * "Book with my details": dates, party, the agreed total and the advance
 * received, and the enquiry becomes a booking in one step, through the same
 * conversion (and duplicate rules) as Create booking.
 */
export async function bookEnquiryWithDetails(id: string, b: Record<string, unknown>) {
  const enquiry = await getEnquiry(id);
  if (!enquiry) return refuse(404, "That enquiry no longer exists.");
  if (enquiry.convertedBookingId) return refuse(409, "This enquiry is already booked.");

  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  const whole = (value: unknown, min: number, max: number) => {
    const n = Number(value ?? 0);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  };
  const checkIn = String(b.checkIn ?? "");
  const checkOut = String(b.checkOut ?? "");
  const adults = whole(b.adults, 1, MAX_HEADS_INPUT);
  const children = whole(b.children, 0, MAX_HEADS_INPUT);
  const pets = whole(b.pets, 0, 10);
  const total = whole(b.totalRupees, 1, 10_000_000);
  const advance = whole(b.advanceRupees, 0, 10_000_000);

  if (!ISO.test(checkIn) || !ISO.test(checkOut) || checkOut <= checkIn) {
    return refuse(400, "Check-in and check-out dates are needed, with check-out after check-in.");
  }
  if (adults === null || children === null || pets === null) return refuse(400, "Check the number of adults, children and pets.");
  if (total === null) return refuse(400, "Enter the total for the stay in rupees.");
  if (advance === null || advance > total) return refuse(400, "The advance must be between ₹0 and the total.");
  if (advance === 0 && b.confirmWithoutAdvance !== true) {
    return refuse(409, "No advance entered. Tick “Confirm without an advance” if you want to book it anyway.");
  }

  const updated = await setBookingDetails(id, {
    checkIn,
    checkOut,
    adults,
    children,
    pets,
    totalPaise: total * 100,
    advancePaise: advance * 100,
  });
  if (!updated) return refuse(404, "That enquiry no longer exists.");

  const paymentRequest = await findByEnquiryId(id);
  const outcome = await convertEnquiry(updated, { reference: paymentRequest?.reference ?? null });
  if (!outcome.ok) {
    const { ok: _ok, status, ...body } = outcome;
    return { ok: false as const, status, body: body as Record<string, unknown> };
  }

  logger.info({ enquiryId: id, bookingId: outcome.booking.id }, "Enquiry booked with the owner's details");
  // The confirmation PDF goes by email now; on WhatsApp it follows the verified ID (outbox).
  const confirmation = outcome.booking.status === "confirmed" ? await sendConfirmation(outcome.booking.id) : null;

  return {
    ok: true as const,
    body: {
      booking: {
        id: outcome.booking.id,
        reference: outcome.booking.reference,
        status: outcome.booking.status,
        checkIn: outcome.booking.checkIn,
        checkOut: outcome.booking.checkOut,
      },
      enquiry: outcome.enquiry,
      confirmation,
    },
  };
}
