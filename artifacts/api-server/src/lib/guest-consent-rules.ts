/**
 * Marketing consent, the pure part. Who may get offers is decided by
 * guest_contacts.marketing_opt_out; these rules only read a guest's WhatsApp
 * text for a STOP request and say where a recorded choice came from.
 */

export const CONSENT_SOURCES = ["owner", "whatsapp_stop"] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

/** Whole-message words that mean "no more offers". Nothing else counts. */
const STOP_WORDS = new Set(["STOP", "STOP ALL", "UNSUBSCRIBE", "OPT OUT", "OPTOUT"]);

/**
 * True only when the whole message is a STOP request ("stop", "STOP.",
 * " Unsubscribe "). A sentence that merely contains the word, like "stop by
 * at 5", is not one.
 */
export function isStopRequest(text: string | null | undefined): boolean {
  if (!text) return false;
  const words = text
    .trim()
    .replace(/[.!\s]+$/u, "")
    .replace(/[-_]/g, " ")
    .replace(/\s+/g, " ")
    .toUpperCase();
  return STOP_WORDS.has(words);
}

export function consentSource(raw: unknown): ConsentSource {
  return raw === "whatsapp_stop" ? "whatsapp_stop" : "owner";
}
