import { caretakerWhatsappNumber } from "./owner-settings-state";
import { getOrCreateConversation, setAssignedBooking, storeOutbound } from "./wa-webhook";
import { toWhatsappNumber } from "./whatsapp-client";
import { staffRoleOf, staffSendText, type StaffContact, type StaffRole } from "./staff-wa-rules";
import { logger } from "./logger";

/** Numbers come from settings/env, never from code (the repo is public). */
export function staffContacts(): StaffContact[] {
  const out: StaffContact[] = [];
  const caretaker = toWhatsappNumber(caretakerWhatsappNumber());
  if (caretaker) out.push({ role: "caretaker", phone: caretaker });
  const management = toWhatsappNumber(process.env["MANAGEMENT_WHATSAPP"]);
  if (management) out.push({ role: "management", phone: management });
  return out;
}

export const staffRole = (phone: string): StaffRole | null => staffRoleOf(phone, staffContacts());

/**
 * Mirrors an API-sent staff message into the inbox so the owner can see what went out and, via
 * the status webhooks, when it was delivered and read. Never throws: logging must not undo a send.
 */
export async function logStaffSend(input: { to: string; providerMessageId: string; templateName: string; params: string[]; note?: string; bookingId?: string }): Promise<void> {
  try {
    const phone = toWhatsappNumber(input.to);
    if (!phone) return;
    await getOrCreateConversation(phone);
    await storeOutbound({
      waId: input.providerMessageId,
      phone,
      type: "template",
      text: staffSendText(input.templateName, input.params, input.note),
      payload: { template: input.templateName },
    });
    if (input.bookingId) await setAssignedBooking(phone, input.bookingId);
  } catch (error) {
    logger.warn({ err: error }, "Could not log a staff WhatsApp message");
  }
}
