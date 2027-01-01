/**
 * The guest templates rewritten for the 10-step booking flow (owner's ask, 21 Dec 2026:
 * "redesign all the required templates for the new flow... to maintain consistency").
 *
 * One voice: "Hello {{1}}," then the point, facts as short bold-labelled lines, no
 * claim that a later step has happened (the old confirmation said "your ID is
 * verified", the old ID reminder said the confirmation and Wi-Fi follow verification).
 *
 * The only guest flow since 22 Dec 2026 (owner: "There shouldnt be any v2 version...this is
 * what the actual version should be for everyone"); the _v2 suffix is only Meta's template name. Each new template takes the same variables, buttons and header as the
 * one it replaces, so the switch only swaps names, except rk_stay_details_v2: it
 * replaces the Wi-Fi poster welcome with a "Stay details" button to the deposit page,
 * which shows the Wi-Fi and contacts only while the guest is staying (they stop at
 * the 11 am check-out). Submit-ready bodies: docs/whatsapp-templates-v3.md. Pure.
 */

export const STAY_DETAILS_TEMPLATE = "rk_stay_details_v2";
export const CONFIRMATION_V2_TEMPLATE = "rk_booking_confirmation_v2";

/** The first ID request after the confirmation; repeats use rk_id_reminder. Same variables and "Upload IDs" button. */
export const ID_REQUEST_TEMPLATE = "rk_id_request_v1";
export const ID_REQUEST_BODY =
  "Hello {{1}}, please add a photo ID for every guest staying with us on {{2}}. IDs are checked as per West Bengal Government guidelines, and we need them before check-in.\n\n" +
  "Use the button below, or send clear photos of the front and back here in this chat.\n\n" +
  "Need a hand? Just reply here.";

/** Old approved name -> its replacement. Staff, review, balance and offer templates are not here: they stay as they are. */
export const V2_NAMES: Readonly<Record<string, string>> = {
  rk_payment_received_id: "rk_payment_received_v2",
  rk_booking_received: "rk_booking_received_v2",
  rk_booking_confirmation_pdf: CONFIRMATION_V2_TEMPLATE,
  rk_verification_reminder: "rk_id_reminder_v2",
  rk_verification_reminder_deposit: "rk_id_reminder_v2",
  rk_checkin_reminder: "rk_checkin_reminder_v2",
  rk_checkin_reminder_btn: "rk_checkin_reminder_v2",
  rk_checkin_deposit: "rk_deposit_due_v2",
  rk_checkout_today: "rk_checkout_v2",
  rk_checkout_deposit: "rk_checkout_v2",
  rk_deposit_refunded: "rk_deposit_refunded_v2",
};

/** The name actually sent: the replacement while the switch is on, the name as given otherwise. */
export function v2TemplateName(name: string): string {
  return V2_NAMES[name] ?? name;
}

/**
 * The approved bodies, word for word as submitted to Meta, with `{{n}}` placeholders.
 * The footer of every one is "Raj Kuthir Homestays – Sobuj Potro".
 */
export const V2_BODIES: Readonly<Record<string, string>> = {
  rk_payment_received_v2:
    "Hello {{1}}, thank you, we have received your payment and your stay at Raj Kuthir Homestays – Sobuj Potro is booked.\n\n" +
    "*Dates:* {{2}} to {{3}}\n*Booking ref:* {{4}}\n*Paid:* ₹{{5}}\n*Balance:* ₹{{6}}\n\n" +
    "Your booking confirmation with the house rules follows in a moment. Please upload a photo ID for every guest with the button below.\n\n" +
    "Need a hand with the IDs? Just reply here.",
  rk_booking_received_v2:
    "Hello {{1}}, thank you for choosing Raj Kuthir Homestays – Sobuj Potro. Your stay from {{2}} to {{3}} is booked (ref {{4}}).\n\n" +
    "*Check-in:* 12 noon\n*Check-out:* 11 am\n*Security deposit:* ₹2,500, paid online at check-in and refunded after check-out\n\n" +
    "Your booking confirmation with the house rules follows in a moment, then a link to upload a photo ID for every guest.\n\n" +
    "Any questions about your booking? Just reply here.",
  rk_booking_confirmation_v2:
    "Hello {{1}}, your booking confirmation (ref {{2}}) is attached, with the house rules. Please keep it handy for check-in.\n\n" +
    "*Check-in:* 12 noon\n*Check-out:* 11 am\n*Security deposit:* ₹2,500, paid online at check-in and refunded after check-out\n\n" +
    "Any questions about your stay? Just reply here.",
  rk_id_reminder_v2:
    "Hello {{1}}, we still need a photo ID for every guest before your stay on {{2}}. IDs are checked as per West Bengal Government guidelines, and we need them before check-in.\n\n" +
    "Please upload them with the button below, or send clear photos of the front and back here in this chat.\n\n" +
    "Need a hand? Just reply here.",
  rk_checkin_reminder_v2:
    "Hello {{1}}, we look forward to welcoming you tomorrow, {{2}}.\n\n" +
    "*Check-in:* from 12 noon\n*Caretaker:* {{3}}, please let them know when you expect to arrive\n*Security deposit:* ₹2,500, paid online when you arrive. We send you the link at check-in.\n\n" +
    "Directions are on the button below. To share your arrival time or ask anything, just reply here.",
  // The rk_checkin_v4 wording: the ask now goes only once the IDs have passed, so it no longer asks for them.
  rk_deposit_due_v2:
    "Hello {{1}}, to complete your check-in at Raj Kuthir Homestays – Sobuj Potro, please open *Check in* below and pay the refundable security deposit of *₹2,500*.\n\n" +
    "Your Wi-Fi details and contacts open on the same page once you're done. Our caretaker is on {{2}} if you need anything meanwhile.\n\n" +
    "The deposit is refunded after check-out, once the villa is checked. Any trouble? Just reply here.",
  rk_stay_details_v2:
    "Hello {{1}}, thank you, your security deposit is received. Welcome to Raj Kuthir Homestays – Sobuj Potro!\n\n" +
    "Your Wi-Fi details, important contacts and check-in details are on the button below. They stay available until check-out at 11 am.\n\n" +
    "For anything during your stay, just message us here.",
  rk_checkout_v2:
    "Hello {{1}}, check-out is at 11 am today.\n\n" +
    "Before you leave, please call our caretaker on {{2}} so the villa can be checked together. Once it is checked, we refund your ₹2,500 security deposit.\n\n" +
    "Any questions about check-out? Just reply here. Thank you for staying with us, and safe travels!",
  rk_deposit_refunded_v2:
    "Hello {{1}}, your ₹2,500 security deposit has been refunded (refund ref {{2}}).\n\n" +
    "Refunds to UPI usually arrive the same day. Card and bank refunds can take 5 to 7 working days to show.\n\n" +
    "Any questions about the refund? Just reply here. Thank you for staying with us.",
};

/**
 * Each template's buttons. No quick replies (owner, 31 Dec 2026: "Remove these unwanted buttons from every whatsapp
 * templates"): a link button stays only where it is the way to do the step. The send fills button 0's link end.
 */
export const V2_BUTTONS: Readonly<Record<string, { label: string; link: string }>> = {
  rk_payment_received_v2: { label: "Upload IDs", link: "same dynamic URL as on rk_payment_received_id" },
  rk_id_reminder_v2: { label: "Upload IDs", link: "same dynamic URL as on rk_verification_reminder" },
  rk_checkin_reminder_v2: { label: "Get directions", link: "https://maps.app.goo.gl/aEdaJaaeEy1DZ8Ps8" },
  rk_deposit_due_v2: { label: "Check in", link: "https://rajkuthirhomestays.casa/deposit/{{1}}" },
  rk_stay_details_v2: { label: "Stay details", link: "https://rajkuthirhomestays.casa/deposit/{{1}}" },
};

/**
 * The Meta name of each template's version without the old buttons. It is tried first; until Meta approves it
 * the send falls back to the approved name, so no guest is left without a message.
 */
export const NO_REPLY_NAMES: Readonly<Record<string, string>> = {
  rk_payment_received_v2: "rk_payment_received_v3",
  rk_booking_received_v2: "rk_booking_received_v3",
  rk_booking_confirmation_v2: "rk_booking_confirmation_v3",
  rk_id_reminder_v2: "rk_id_reminder_v3",
  rk_checkin_reminder_v2: "rk_checkin_reminder_v3",
  rk_deposit_due_v2: "rk_checkin_v3",
  rk_stay_details_v2: "rk_stay_details_v3",
  rk_checkout_v2: "rk_checkout_v3",
  // Not _v3: Meta already holds rk_deposit_refunded_v3 with 4 variables (submitted 29 Dec, used by PR 390).
  rk_deposit_refunded_v2: "rk_deposit_refunded_plain_v1",
};

/** A rewording on top of the button-free one, tried ahead of it; until Meta approves it the send moves down the list. */
export const NEWEST_NAMES: Readonly<Record<string, string>> = { rk_deposit_due_v2: "rk_checkin_v4" };

/**
 * Meta's codes for a template it can't send as given: not found or not approved yet, paused, disabled, or
 * holding other variables or buttons than we send. Each is a refusal, so sending the old one can't double up.
 */
export const TEMPLATE_UNAVAILABLE: ReadonlySet<number> = new Set([132001, 132015, 132016, 131008, 132000, 132012, 132018]);

/** How many `{{n}}` variables a body takes. */
export function variableCount(body: string): number {
  const seen = new Set(Array.from(body.matchAll(/\{\{(\d+)\}\}/g), (m) => m[1]));
  return seen.size;
}

/** The text a guest reads, for the inbox copy; null for a name that is not a v2 template. */
export function v2Preview(name: string, params: readonly string[]): string | null {
  const body = name === ID_REQUEST_TEMPLATE ? ID_REQUEST_BODY : V2_BODIES[name];
  if (!body) return null;
  return body.replace(/\{\{(\d+)\}\}/g, (_, n: string) => (params[Number(n) - 1] ?? "").trim() || "-");
}

/** rk_stay_details_v2 takes only the first name; the queued welcome row carries [name, caretaker phone]. */
export function stayDetailsParams(params: readonly string[]): string[] {
  return [params[0]?.trim() || "there"];
}
