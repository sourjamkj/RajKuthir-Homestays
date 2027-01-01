import type { Booking } from "@workspace/db";
import { buildEnquiryFollowUp } from "./enquiry-followup.ts";

import type { Quote } from "./enquiry-quote.ts";
import { formatDeadline, HOLD_HOURS } from "./enquiry-hold.ts";
import { BALANCE_TEMPLATE, owedBalancePaise } from "./balance-reminder-rules.ts";
import { COLLAB_CAFE_TEMPLATE, COLLAB_DELIVERABLES_TEMPLATE, collabWelcomeTemplate, deliverablesParam, dueDateOf } from "./collab-stay-rules.ts";
import { CONFIRMATION_V2_TEMPLATE, STAY_DETAILS_TEMPLATE, stayDetailsParams, v2Preview, v2TemplateName } from "./templates-v2.ts";
import {
  REVIEW_TEMPLATE_NAMES,
  pickReviewVariant,
  reviewRequestText,
  variantFromTemplateName,
  type ReviewVariant,
} from "./review-rules.ts";

/**
 * The four message templates, and how a booking fills them in.
 *
 * `name` must match a template approved in Meta > WhatsApp Manager exactly,
 * and the number of `{{n}}` placeholders in Meta's body must match the
 * `params` array below or the send is rejected. `preview` exists so the owner
 * can read what a guest will receive without logging into Meta.
 *
 * Category matters for cost and consent: utility templates are transactional
 * and cheap; marketing templates need opt-in and are billed higher. Keep the
 * category here in step with what was submitted for approval.
 */

export type MessageKind =
  | "booking_confirmed"
  | "checkin_reminder"
  | "checkin_welcome"
  | "checkout_today"
  | "review_request"
  | "verification_reminder"
  | "booking_received"
  | "checkin_deposit"
  | "deposit_refunded"
  | "owner_new_booking"
  | "balance_due"
  | "collab_welcome"
  | "collab_deliverables"
  | "collab_cafe_dinner";

export type TemplateSpec = {
  name: string;
  category: "utility" | "marketing";
  languageCode: string;
  params: string[];
  preview: string;
};

const CONTACT = {
  hostPhone: "+91 62903 99165",
  caretakerPhone: "+91 78726 85558",
  mapsUrl: "https://maps.app.goo.gl/aEdaJaaeEy1DZ8Ps8?g_st=ac",
  reviewUrl: "https://maps.app.goo.gl/Ptrm6eaXuXNoiXBbA?g_st=ac",
  /** Google's "write a review" box for the listing — same as CONFIG.leaveReviewUrl. */
  leaveReviewUrl: "https://g.page/r/CR9H9DboJM75EBM/review",
};

/** "2026-09-14" -> "14 Sep 2026", which is how a guest reads a date. */
export function prettyDate(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  if (!year || !month || !day) return iso;
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

function nightsBetween(checkIn: string, checkOut: string): number {
  const start = Date.parse(`${checkIn}T00:00:00Z`);
  const end = Date.parse(`${checkOut}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.max(0, Math.round((end - start) / 86_400_000));
}

const SOURCE_LABEL: Record<string, string> = {
  direct: "website",
  bookingCom: "Booking.com",
  airbnb: "Airbnb",
  makeMyTrip: "MakeMyTrip",
};

/**
 * The checkout template handed to Meta: rk_checkout_deposit (call the
 * caretaker, deposit refund) once WHATSAPP_CHECKOUT_TEMPLATE names it, the
 * approved rk_checkout_today until then. Same two params either way.
 */
export function checkoutTemplateName(): string {
  return process.env["WHATSAPP_CHECKOUT_TEMPLATE"]?.trim() || "rk_checkout_today";
}

/** The ID-request template: rk_verification_reminder_deposit (states the deposit) once WHATSAPP_VERIFICATION_TEMPLATE names it. Same two params. */
export function verificationTemplateName(): string {
  return process.env["WHATSAPP_VERIFICATION_TEMPLATE"]?.trim() || "rk_verification_reminder";
}

/** The Booking Confirmation PDF template name (document header + [firstName, bookingRef]). */
export function confirmationTemplateName(): string {
  return process.env["WHATSAPP_CONFIRMATION_TEMPLATE"]?.trim() || "rk_booking_confirmation_pdf";
}

/** The Guest Invoice PDF template name when configured on Railway (document header + [firstName, invoiceNumber]). */
export function invoiceTemplateName(): string | null {
  return process.env["WHATSAPP_INVOICE_TEMPLATE"]?.trim() || null;
}

/**
 * Owner's rule (8 Dec 2026): a guest never gets a bare link in WhatsApp text, always a call-to-action button.
 * WHATSAPP_BUTTON_TEMPLATES=on sends the "_btn" twin of a template that carried a link in its body
 * (review ask, plain arrival reminder), without that link param: the link is the template's static button.
 * The old template keeps working until Meta approves the twin. `always` (the review ask) never sends the link in the body, whatever the switch says.
 */
export function buttonTwin(name: string, params: string[], dropLast: boolean, always = false): { name: string; params: string[] } {
  if (!always && process.env["WHATSAPP_BUTTON_TEMPLATES"]?.trim().toLowerCase() !== "on") return { name, params };
  return { name: `${name}_btn`, params: dropLast ? params.slice(0, -1) : params };
}

/** First name only — "Dear Mr Sourja Mukherjee" reads like a bank letter. */
function firstName(full: string | null): string {
  const name = (full ?? "").trim().split(/\s+/)[0];
  return name || "there";
}

export function buildTemplate(...args: Parameters<typeof specOf>): TemplateSpec {
  const spec = specOf(...args);
  // The Outbox shows the words the guest really gets (templates-v2.ts), never the retired ones.
  const sent = args[0] === "checkin_welcome"
    ? v2Preview(STAY_DETAILS_TEMPLATE, stayDetailsParams(spec.params))
    : v2Preview(v2TemplateName(spec.name), spec.params);
  return sent ? { ...spec, preview: sent } : spec;
}

function specOf(
  kind: MessageKind,
  booking: Booking,
  /** collab_* only: the agreed posts, as one line (collab-stay-rules deliverablesParam). */
  deliverables?: string,
  /** collab_welcome only: the code includes the free Cafe Soi dinner. */
  cafeDinner = true,
): TemplateSpec {
  const guest = firstName(booking.guestName);
  const arrive = prettyDate(booking.checkIn);
  const depart = prettyDate(booking.checkOut);
  const nights = nightsBetween(booking.checkIn, booking.checkOut);

  switch (kind) {
    case "booking_confirmed":
      // The confirmation PDF with the house rules, after ID verification. Sent
      // by invoices.ts as WHATSAPP_CONFIRMATION_TEMPLATE with the PDF header.
      return {
        name: "rk_booking_confirmation_pdf",
        category: "utility",
        languageCode: "en",
        params: [guest, booking.reference ?? ""],
        // The guest gets rk_booking_confirmation_v2 (invoices.ts), so show its words.
        preview:
          v2Preview(CONFIRMATION_V2_TEMPLATE, [guest, booking.reference ?? ""]) ??
          `Hello ${guest}, thank you — your ID is verified. Your booking confirmation for ${arrive} to ${depart} ` +
          `is attached, with the house rules. See you soon!`,
      };

    case "checkin_reminder":
      return {
        name: "rk_checkin_reminder",
        category: "utility",
        languageCode: "en",
        params: [guest, arrive, CONTACT.caretakerPhone],
        preview:
          `Hello ${guest}, we are looking forward to seeing you tomorrow, ${arrive}. ` +
          `Check-in is from 12 noon. Directions: ${CONTACT.mapsUrl} — ` +
          `our caretaker is on ${CONTACT.caretakerPhone} if anything comes up on the way.`,
      };

    case "checkin_welcome":
      // Sent with the Wi-Fi poster PDF as its Document header (notifications.ts).
      return {
        name: "rk_checkin_welcome",
        category: "utility",
        languageCode: "en",
        params: [guest, CONTACT.caretakerPhone],
        preview:
          `Hello ${guest} 🌿 Welcome to Raj Kuthir Homestays – Sobuj Potro! The villa is ready for you from 12 noon today. ` +
          `The attached poster has the Wi-Fi QR code (open your phone camera and scan it to connect) and our important contact numbers. ` +
          `Caretaker (arrival, meals, local help): ${CONTACT.caretakerPhone}.`,
      };

    case "checkin_deposit":
      return {
        name: "rk_checkin_deposit",
        category: "utility",
        languageCode: "en",
        params: [guest, CONTACT.caretakerPhone],
        preview:
          `Welcome, ${guest}! Your villa is ready from 12 noon today. To complete check-in, please tap *Pay deposit* below to pay the refundable security deposit of *₹2,500* securely online. ` +
          `Once it is received, we will send the house rules and Wi-Fi details. Caretaker: ${CONTACT.caretakerPhone}.`,
      };

    case "deposit_refunded":
      return {
        name: "rk_deposit_refunded",
        category: "utility",
        languageCode: "en",
        params: [guest],
        preview:
          `Hello ${guest}, thank you for staying with us! Your refundable security deposit of *₹2,500* has been refunded to your original payment method. ` +
          `Your bank may take a few working days to show it.`,
      };

    case "checkout_today":
      return {
        name: "rk_checkout_today",
        category: "utility",
        languageCode: "en",
        params: [guest, CONTACT.caretakerPhone],
        preview:
          `Good morning ${guest}! Check-out is by 11 am today. Before you leave, please call our caretaker on ${CONTACT.caretakerPhone} ` +
          `so the villa can be checked together — that lets us refund your security deposit quickly and smoothly. ` +
          `Thank you for staying with us, travel safely.`,
      };

    case "collab_welcome": {
      const posts = deliverablesParam(deliverables);
      const due = prettyDate(dueDateOf(booking.checkOut));
      return {
        name: collabWelcomeTemplate(cafeDinner),
        category: "utility",
        languageCode: "en",
        params: [guest, posts, due],
        preview: renderTemplatePreview(collabWelcomeTemplate(cafeDinner), [guest, posts, due]),
      };
    }

    case "collab_deliverables": {
      const posts = deliverablesParam(deliverables);
      const due = prettyDate(dueDateOf(booking.checkOut));
      return {
        name: COLLAB_DELIVERABLES_TEMPLATE,
        category: "utility",
        languageCode: "en",
        params: [guest, posts, due],
        preview: renderTemplatePreview(COLLAB_DELIVERABLES_TEMPLATE, [guest, posts, due]),
      };
    }

    case "collab_cafe_dinner": {
      const params = [booking.guestName?.trim() || guest, arrive, depart, booking.reference ?? "-", String(booking.guests ?? 1)];
      return {
        name: COLLAB_CAFE_TEMPLATE,
        category: "utility",
        languageCode: "en",
        params,
        preview: renderTemplatePreview(COLLAB_CAFE_TEMPLATE, params),
      };
    }

    case "booking_received":
      return {
        name: "rk_booking_received",
        category: "utility",
        languageCode: "en",
        params: [guest, arrive, depart, booking.reference ?? ""],
        preview:
          `Hello ${guest}, thank you for choosing Raj Kuthir Homestays – Sobuj Potro! Your stay from ${arrive} to ${depart} is confirmed (ref ${booking.reference ?? ""}).\n` +
          `• Check-in 12 noon • Check-out 11 am\n• Refundable security deposit: *₹2,500*, paid before check-in and refunded after check-out once the villa is checked.\n` +
          `Your ID upload link follows in a moment.`,
      };

    case "verification_reminder":
      // The "Upload ID" button's URL ends in a fresh pre-arrival token, added at
      // send time (notifications.ts), so no token is ever stored in the outbox.
      return {
        name: "rk_verification_reminder",
        category: "utility",
        languageCode: "en",
        params: [guest, arrive],
        preview:
          `Hello ${guest}, your stay at Raj Kuthir Homestays – Sobuj Potro begins on ${arrive}. ` +
          `Please complete the mandatory guest information and ID document verification (Upload ID below) at least 48 hours before your check-in time. ` +
          `⚠️ Failure to complete the mandatory verification within this timeframe may result in check-in being denied without refund, in accordance with the booking terms. ` +
          `Your confirmation, arrival details and Wi-Fi pack follow once your ID is verified.`,
      };

    case "owner_new_booking": {
      const via = SOURCE_LABEL[booking.source] ?? booking.source;
      const party = booking.guests ? String(booking.guests) : "?";
      const ref = booking.reference ?? "no ref";
      return {
        name: "rk_owner_new_booking",
        category: "utility",
        languageCode: "en",
        params: [booking.guestName?.trim() || "Guest", arrive, depart, party, via, ref],
        preview: `New booking: ${booking.guestName ?? "Guest"}, ${arrive} to ${depart}, ${party} guests, via ${via}. Ref ${ref}.`,
      };
    }

    case "balance_due": {
      // Sent with a freshly built confirmation PDF as its Document header; the amount is worked out again at send time (invoices.ts).
      const ref = booking.reference ?? "";
      return {
        name: BALANCE_TEMPLATE,
        category: "utility",
        languageCode: "en",
        params: [guest, rupees(owedBalancePaise(booking)), ref],
        preview: renderTemplatePreview(BALANCE_TEMPLATE, [guest, rupees(owedBalancePaise(booking)), ref]),
      };
    }

    case "review_request":
      // Three variants since Oct 2026 — see review-rules.ts for the choice.
      return reviewTemplate(pickReviewVariant({ pets: booking.pets, nights }).variant, booking);
  }
}


/** One review-request variant for a booking: first name only, the links are the template's buttons. */
export function reviewTemplate(variant: ReviewVariant, booking: Pick<Booking, "guestName">): TemplateSpec {
  const guest = firstName(booking.guestName);
  return {
    name: REVIEW_TEMPLATE_NAMES[variant],
    category: "marketing",
    languageCode: "en",
    params: [guest],
    preview: reviewRequestText(variant, guest),
  };
}

/* ---------------------------------------------------------------------- *
 * The enquiry quote
 *
 * Deliberately not one of the four `MessageKind`s above. Those go through the
 * outbox, which lives in `whatsapp_messages` and in the `message_kind`
 * Postgres enum; adding a fifth would mean altering an enum in a table that
 * does not exist in production yet. A quote is sent once, by hand, from the
 * enquiries screen, and recorded on the enquiry row itself — so it needs none
 * of that machinery and does not wait for it.
 * ---------------------------------------------------------------------- */

/**
 * Where to send the money, read from the environment rather than committed.
 *
 * A UPI handle in a git history is there permanently and travels with every
 * clone and fork. It is also the one thing here most likely to change — a new
 * bank, a new handle — and a Railway variable changes in a minute, whereas a
 * value baked into an approved WhatsApp template takes days to re-approve.
 * Hence `{{8}}`: the payee reaches Meta as a parameter, not as fixed text.
 *
 * Read per call so a change takes effect on restart, without a rebuild.
 */
export function upiDetails(): { id: string; name: string } | null {
  const id = process.env["RAJ_KUTHIR_UPI_ID"]?.trim();
  const name = process.env["RAJ_KUTHIR_UPI_NAME"]?.trim();
  return id && name ? { id, name } : null;
}

/** Paise to the way a price is written in India: 1,24,500 rather than 124,500. */
export function rupees(paise: number): string {
  const value = paise / 100;
  return new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(value);
}

/**
 * The quote a guest receives after enquiring.
 *
 * Every figure here comes from `quoteForEnquiry`, which refuses rather than
 * guesses, so this function never has to decide what to do about a missing
 * price — by the time it is called there is one.
 */
export function buildEnquiryQuoteTemplate(input: {
  guestName: string | null;
  /** The rate-card quote, or the owner's agreed price with its breakdown (withAgreedPrice). */
  quote: Quote & { agreed?: boolean; priceNote?: string | null };
  upi: { id: string; name: string };
  /** When the dates stop being held. Derived, never stored — see enquiry-hold. */
  holdExpiresAt: Date;
  /** The guest's ready-to-pay link (dates and price filled in), when there is one. */
  offerUrl?: string | null;
}): TemplateSpec {
  const guest = firstName(input.guestName);
  const arrive = prettyDate(input.quote.checkIn);
  const depart = prettyDate(input.quote.checkOut);
  const nights = String(input.quote.nights);
  const guests = String(input.quote.guests);
  const total = rupees(input.quote.totalPaise);
  const advance = rupees(input.quote.advancePaise);
  const deadline = formatDeadline(input.holdExpiresAt);
  const payee = `${input.upi.id} (${input.upi.name})`;

  return {
    name: "rk_enquiry_quote",
    category: "utility",
    languageCode: "en",
    params: [
      guest,
      arrive,
      depart,
      nights,
      guests,
      total,
      advance,
      deadline,
      payee,
    ],
    /*
      The manual-WhatsApp message (and the record of what was quoted). The
      Business API template's parameters above are unchanged; this text adds
      the owner's breakdown, says "in full" when nothing is left to pay at
      check-in, and links the photos, the food and the live calendar.
    */
    // The owner's enquiry format (Nov 2026), the same text as the "Reply on
    // WhatsApp" message, plus how long the dates are held and UPI as the
    // fallback. The Business API template's parameters above are unchanged.
    preview: buildEnquiryFollowUp(
      {
        name: input.guestName ?? "",
        checkIn: input.quote.checkIn,
        checkOut: input.quote.checkOut,
        adults: input.quote.guests,
        children: 0,
        pets: input.quote.breakdown.pets,
        status: "new",
        createdAt: input.holdExpiresAt,
        quoteSentAt: null,
      },
      {
        quote: { ok: true, ...input.quote },
        datesTaken: null,
        returning: false,
        now: input.holdExpiresAt,
        offerUrl: input.offerUrl ?? null,
        sending: { holdUntil: deadline, upi: payee },
      },
    ),
  };
}

/**
 * The hold window, in words, for the enquiry form and the house rules.
 * One place, so the page and the message can never disagree about it.
 */
export const HOLD_WINDOW_TEXT = `${HOLD_HOURS} hours`;

/**
 * Renders the exact guest-facing WhatsApp body for manual/console template sends,
 * so the owner sees in /admin/whatsapp what the guest actually receives.
 */
export function renderTemplatePreview(
  templateName: string,
  params: readonly string[],
  headerFilename?: string | null,
): string {
  const p = (idx: number, fallback = "") => (params[idx] ?? "").trim() || fallback;
  const attachment = headerFilename ? `\n[Attachment: ${headerFilename}]` : "";
  // Old internal names go out under their replacements (templates-v2.ts), so show those words.
  const v2 = v2Preview(v2TemplateName(templateName), params);
  if (v2) return `${v2}${attachment}`;

  switch (templateName) {
    case "rk_verification_reminder":
      return (
        `Hello ${p(0, "there")}, your stay at Raj Kuthir Homestays – Sobuj Potro begins on ${p(1)}. ` +
        `Please complete the mandatory guest information and ID document verification (Upload ID below) at least 48 hours before your check-in time. ` +
        `⚠️ Failure to complete the mandatory verification within this timeframe may result in check-in being denied without refund, in accordance with the booking terms. ` +
        `Your confirmation, arrival details and Wi-Fi pack follow once your ID is verified.`
      );

    case "rk_verification_reminder_deposit":
      return (
        `Hello ${p(0, "there")}, your stay at Raj Kuthir Homestays – Sobuj Potro begins on ${p(1)}. ` +
        `Please complete the mandatory guest information and ID document verification (Upload ID below) at least 48 hours before check-in. ` +
        `⚠️ Failure to verify within this timeframe may result in check-in being denied without refund. ` +
        `Note: a refundable ₹2,500 security deposit is required before/at check-in (refunded after check-out once the villa is checked). ` +
        `Your confirmation, arrival details and Wi-Fi pack follow once verified.`
      );

    case "rk_id_rejected":
      return (
        `Hello ${p(0, "there")}, we checked the IDs for your stay on ${p(1)}, and we need a new photo for:\n\n${p(2)}\n\n` +
        `Please send what is named above again with the button below, or send clear photos of the front and back here in this chat. ` +
        `Good light and all four corners in the picture help most.\n\nNeed a hand? Just reply here.`
      );

    case "rk_extra_payment":
      return (
        `Hello ${p(0, "there")}, the change to your stay at Raj Kuthir Homestays – Sobuj Potro (ref ${p(1)}) comes to *₹${p(2)}*, payable directly to us. ` +
        `Tap Pay now below to complete it securely. If you have already paid, please reply with the payment screenshot. Thank you! Team Raj Kuthir Homestays – Sobuj Potro`
      );

    case "rk_poush_mela_info":
      return (
        `Hello ${p(0, "there")}, your stay with us at Raj Kuthir Homestays – Sobuj Potro (ref ${p(1)}) falls in Poush Mela week. ` +
        `Poush Mela 2026 runs from 23 to 28 December on the Purbapalli field in Santiniketan, and opens with the prayer at Chhatimtala at 7:30 am on 23 December. ` +
        `It is a green mela: no plastic bags, and no meat or alcohol is sold on the ground. Roads are slow this week, so please leave extra time, and our caretaker can help you find a toto. ` +
        `The full programme, map and official links are here: https://rajkuthirhomestays.casa/poush-mela-stay-shantiniketan\n\n` +
        `Have a question? Reply with one word and we will help:\n• MELA for dates and venue\n• PROGRAMME for event times\n• TRAFFIC for getting around\n• STAY for your stay with us\n\n` +
        `Team Raj Kuthir Homestays – Sobuj Potro`
      );

    case "rk_collab_cafe_dinner":
      return (
        `Hello Cafe Soi team, a collab guest of Raj Kuthir Homestays – Sobuj Potro has checked in: ${p(0)}, staying ${p(1)} to ${p(2)} (ref ${p(3)}). ` +
        `One dinner for all ${p(4)} guests in the booking is complimentary and billed to Raj Kuthir Homestays. The guest will show their check-in message at the counter. ` +
        `For any question, please call +91 62903 99165. Thank you!`
      );

    // Worded as booking updates: Meta flagged the first "dinner is on us" wording as Marketing (23 Dec 2026).
    case "rk_collab_welcome":
      return (
        `Hello ${p(0, "there")}, your check-in at Raj Kuthir Homestays – Sobuj Potro is complete. Your collab booking includes dinner at Cafe Soi on our campus for everyone in the booking, on one evening of your stay: please show this message at the counter. ` +
        `As agreed, the posts for your stay are: ${p(1)}, due by ${p(2)} with the Paid Partnership label and tagging @rajkuthirhomestays. Team Raj Kuthir Homestays – Sobuj Potro`
      );

    case "rk_collab_deliverables":
      return (
        `Hello ${p(0, "there")}, a reminder about your collab stay at Raj Kuthir Homestays – Sobuj Potro: the posts agreed for your booking are ${p(1)}, due by ${p(2)} with the Paid Partnership label and tagging @rajkuthirhomestays. ` +
        `Please reply here with the links once they are live. Team Raj Kuthir Homestays – Sobuj Potro`
      );

    case "rk_balance_due":
      return (
        `Hello ${p(0, "there")}, a gentle reminder that the balance of *₹${p(1)}* for your stay at Raj Kuthir Homestays – Sobuj Potro (ref ${p(2)}) is still due. ` +
        `You can scan the UPI QR code in the attached booking confirmation, or reply *UPI* for our UPI details or *ONLINE* for a secure card / net banking payment link. ` +
        `If you have already paid, please reply with the payment screenshot and we will update your booking. ` +
        `The refundable ₹2,500 security deposit is separate. Thank you! Team Raj Kuthir Homestays – Sobuj Potro${attachment}`
      );

    case "rk_checkin_deposit":
      return (
        `Welcome, ${p(0, "there")}! Your villa is ready from 12 noon today. To complete check-in, please tap Pay deposit below to pay the refundable security deposit of *₹2,500* securely online. ` +
        `Once it is received, we will send the house rules and Wi-Fi details. Caretaker: ${p(1, CONTACT.caretakerPhone)}.`
      );

    case "rk_booking_received":
      return (
        `Hello ${p(0, "there")}, thank you for choosing Raj Kuthir Homestays – Sobuj Potro! Your stay from ${p(1)} to ${p(2)} is confirmed (ref ${p(3)}).\n` +
        `• Check-in 12 noon • Check-out 11 am\n• Refundable security deposit: *₹2,500*, paid before check-in and refunded after check-out once the villa is checked.\n` +
        `Your ID upload link follows in a moment.`
      );

    case "rk_checkin_reminder":
    case "rk_checkin_reminder_btn":
      return (
        `Hello ${p(0, "there")}, we are looking forward to seeing you tomorrow, ${p(1)}. ` +
        `Check-in is from 12 noon. Caretaker: ${p(2, CONTACT.caretakerPhone)}.`
      );

    case "rk_checkout_today":
    case "rk_checkout_deposit":
      return (
        `Good morning ${p(0, "there")}! Check-out is by 11 am today. Before you leave, please call our caretaker on ${p(1, CONTACT.caretakerPhone)} ` +
        `so the villa can be checked together — that lets us refund your ₹2,500 security deposit quickly and smoothly.`
      );

    case "rk_deposit_refunded":
      return (
        `Hello ${p(0, "there")}, thank you for staying with us! Your refundable security deposit of *₹2,500* has been refunded (ref ${p(1, "-")}).`
      );

    case "rk_booking_confirmation_pdf":
      return (
        `Hello ${p(0, "there")}, thank you — your ID is verified. Your booking confirmation (ref ${p(1)}) is attached, with the house rules. See you soon!${attachment}`
      );

    case "rk_review_general":
    case "rk_review_general_btn":
    case "rk_review_pet":
    case "rk_review_pet_btn":
    case "rk_review_short":
    case "rk_review_short_btn":
      return `Hi ${p(0, "there")}, thank you for staying with us at Raj Kuthir Homestays – Sobuj Potro! We'd really appreciate a quick Google review about your stay${p(1) ? `: ${p(1)}` : "."}`;

    case "rk_review_thanks_general":
    case "rk_review_thanks_pet":
    case "rk_review_thanks_short":
      return reviewRequestText(variantFromTemplateName(templateName) ?? "general", p(0, "there"));

    default:
      if (templateName === confirmationTemplateName()) {
        return `Hello ${p(0, "there")}, please find your booking confirmation (ref ${p(1)}) attached, with the house rules. See you soon!${attachment}`;
      }
      if (invoiceTemplateName() && templateName === invoiceTemplateName()) {
        return `Hello ${p(0, "there")}, thank you for staying at Raj Kuthir Homestays – Sobuj Potro! Please find your invoice (${p(1, "-")}) attached.${attachment}`;
      }
      return `${params.filter(Boolean).join(" · ")}${attachment}`.trim() || templateName;
  }
}
