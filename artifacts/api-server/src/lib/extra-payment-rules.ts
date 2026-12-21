/**
 * Pure rules for asking a guest to pay what is still due on a stay from the console (Sourja, 21 Dec 2026):
 * for a channel booking (Booking.com, Airbnb, MakeMyTrip) that is the extras added with the host, such as an
 * extra guest, charged directly and not through the channel. The message carries a Pay button.
 */

/** The Meta template for when the guest's 24-hour window is closed; needs Meta approval before it can send. */
export const EXTRA_PAYMENT_TEMPLATE = "rk_extra_payment";

const rupees = (paise: number) => `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;

export function firstNameOf(name: string | null | undefined): string {
  return (name ?? "").trim().split(/\s+/)[0] || "there";
}

/** The chat message inside the 24-hour window; the Pay button follows it. */
export function extraPaymentText(input: { name: string | null; amountPaise: number; reference: string; channel: boolean }): string {
  const what = input.channel ? "the change to your stay" : "the balance for your stay";
  return (
    `Hello ${firstNameOf(input.name)}, ${what} (ref ${input.reference}) comes to *${rupees(input.amountPaise)}*` +
    (input.channel ? ", payable directly to us and not through the booking site." : ".") +
    ` Tap *Pay ${rupees(input.amountPaise)}* below to pay securely. Thank you! Team Raj Kuthir Homestays – Sobuj Potro`
  );
}

/** The template's {{1}} name, {{2}} amount and {{3}} reference. */
export function extraPaymentParams(input: { name: string | null; amountPaise: number; reference: string }): string[] {
  return [firstNameOf(input.name), input.reference, Math.round(input.amountPaise / 100).toLocaleString("en-IN")];
}

/** The template's URL button opens the stay's payment page in balance mode: /deposit/<token>?pay=balance. */
export function extraPaymentButtonParam(depositToken: string): string {
  return `${depositToken}?pay=balance`;
}

export const OTA_CHANNELS: readonly string[] = ["bookingCom", "airbnb", "makeMyTrip"];
