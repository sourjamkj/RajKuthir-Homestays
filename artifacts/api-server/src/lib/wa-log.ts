import { logger } from "./logger";
import { payloadLogFields, phoneEnd, senderLabel, senderOf, whatsappDebugOn } from "./wa-log-rules.ts";

/**
 * WhatsApp's own logger. Every line carries area "whatsapp", so the logs can
 * be filtered to it. Detailed lines log at debug, and WHATSAPP_DEBUG_LOGS=off
 * turns them off without touching the rest of the site's logs.
 */
export const waLog = logger.child({ area: "whatsapp" }, { level: whatsappDebugOn(process.env) ? "debug" : "info" });

/** One line per message stored in the inbox, in or out, with who sent it. Never the text. */
export function logStoredMessage(input: {
  direction: "inbound" | "outbound";
  waId: string;
  phone: string;
  type: string;
  payload?: unknown;
}): void {
  try {
    const sender = senderOf(input.direction, input.payload);
    waLog.info(
      {
        event: input.direction === "outbound" ? "wa_out" : "wa_in",
        sentBy: sender,
        waId: input.waId,
        phoneEnd: phoneEnd(input.phone),
        msgType: input.type,
        ...payloadLogFields(input.payload),
      },
      input.direction === "outbound"
        ? `WhatsApp sent by ${senderLabel(sender)}`
        : "WhatsApp message from a guest",
    );
  } catch {
    // Logging never breaks a send or a webhook.
  }
}

/** A status callback from Meta. Failures always log; sent/delivered/read only in debug mode. */
export function logStatus(input: {
  waId: string;
  status: string;
  errorCode?: string | null;
  errorTitle?: string | null;
  phone?: string | null;
  direction?: string | null;
  payload?: unknown;
}): void {
  try {
    const fields = {
      event: "wa_status",
      status: input.status,
      waId: input.waId,
      ...(input.phone ? { phoneEnd: phoneEnd(input.phone) } : {}),
      ...(input.direction ? { sentBy: senderOf(input.direction, input.payload) } : {}),
      ...payloadLogFields(input.payload),
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      ...(input.errorTitle ? { errorTitle: input.errorTitle.slice(0, 200) } : {}),
    };
    if (input.status === "failed") waLog.warn(fields, "WhatsApp message failed at Meta");
    else waLog.debug(fields, `WhatsApp message ${input.status}`);
  } catch {
    // Logging never breaks a webhook.
  }
}
