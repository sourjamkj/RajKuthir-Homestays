import { pool } from "@workspace/db";
import { logger } from "./logger";
import { updateContact } from "./enquiries-repo";
import { isStopRequest } from "./guest-consent-rules";

/**
 * Adds the consent record columns to guest_contacts. Additive and idempotent;
 * runs before the startup schema check so the Drizzle schema matches.
 */
export async function ensureGuestConsentColumns(): Promise<void> {
  await pool.query(
    `ALTER TABLE IF EXISTS guest_contacts
       ADD COLUMN IF NOT EXISTS marketing_consent_at timestamptz,
       ADD COLUMN IF NOT EXISTS marketing_consent_source text`,
  );
}

/**
 * A guest who sends STOP on WhatsApp is opted out of offers at once. Nothing
 * is sent back: a reply would be a new automatic message.
 */
export async function optOutOnStop(phone: string, text: string | null): Promise<boolean> {
  if (!isStopRequest(text)) return false;
  await updateContact(phone, { marketingOptOut: true }, "whatsapp_stop");
  logger.info({ phoneLast4: phone.slice(-4) }, "Guest sent STOP on WhatsApp: opted out of offers");
  return true;
}
