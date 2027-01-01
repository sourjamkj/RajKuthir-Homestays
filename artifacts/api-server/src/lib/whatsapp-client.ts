import { logger } from "./logger";
import { phoneEnd } from "./wa-log-rules.ts";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";

/**
 * Transport for Meta's WhatsApp Cloud API.
 *
 * Deliberately the only file that knows the provider exists — everything
 * upstream deals in `sendTemplate(...)`, so swapping to a BSP (Twilio,
 * Gupshup, 360dialog) means rewriting this file and nothing else.
 *
 * Required environment:
 *   WHATSAPP_ENABLED           "true" to actually send. Anything else and
 *                              messages are queued and previewed but never
 *                              leave the building. Off by default on purpose.
 *   WHATSAPP_PHONE_NUMBER_ID   from Meta > WhatsApp > API Setup
 *   WHATSAPP_ACCESS_TOKEN      permanent system-user token, not the 24h one
 *   WHATSAPP_DEFAULT_COUNTRY   digits, no '+'. Defaults to 91 (India).
 */

const GRAPH_VERSION = "v21.0";

const ENABLED = process.env["WHATSAPP_ENABLED"] === "true";
const PHONE_NUMBER_ID = process.env["WHATSAPP_PHONE_NUMBER_ID"]?.trim();
const ACCESS_TOKEN = process.env["WHATSAPP_ACCESS_TOKEN"]?.trim();
const DEFAULT_COUNTRY =
  process.env["WHATSAPP_DEFAULT_COUNTRY"]?.replace(/\D/g, "") || "91";

export function isWhatsappConfigured(): boolean {
  return Boolean(PHONE_NUMBER_ID && ACCESS_TOKEN);
}

/** Sending is a two-key switch: configured *and* explicitly enabled. */
export function isWhatsappEnabled(): boolean {
  return ENABLED && isWhatsappConfigured();
}

/**
 * Turns however a number was written into what the Cloud API wants: digits
 * only, country code included, no '+'.
 *
 * The same guest arrives as "+91 62903 99165" from one channel, "06290399165"
 * from another and "6290399165" typed into the enquiry form. All three are
 * one person and one WhatsApp account.
 *
 * Returns null rather than guessing when the number cannot be trusted — a
 * wrong number here means messaging a stranger.
 */
export function toWhatsappNumber(raw: string | null | undefined): string | null {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) return null;

  // Some sources write the international prefix as 00 rather than +.
  if (digits.startsWith("00")) digits = digits.slice(2);

  // A single leading 0 is the Indian domestic trunk prefix, not part of the
  // number: 06290399165 -> 6290399165.
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);

  // Bare national number: add the country code.
  if (digits.length === 10) digits = DEFAULT_COUNTRY + digits;

  // E.164 allows 8-15 digits including the country code. Anything outside
  // that is a typo, an extension, or a landline written oddly.
  if (digits.length < 11 || digits.length > 15) return null;

  return digits;
}

export type SendResult =
  | { ok: true; providerMessageId: string }
  /** `unknownOutcome`: Meta may have accepted it (timeout, or no id returned), so a resend could duplicate. */
  | { ok: false; error: string; retryable: boolean; unknownOutcome?: boolean; code?: number };

/** Errors from a connection that never opened (DNS, refused, dropped during TLS): the request was never written. */
const neverConnected = new WeakSet<object>();
channel("undici:client:connectError").subscribe((message) => {
  const { error } = message as { error?: unknown };
  if (error && typeof error === "object") neverConnected.add(error);
});

/** A send that threw. Every one is logged. Only a request that may have reached Meta has an unknown outcome. */
function thrownSend(error: unknown, kind: string, to: string): Extract<SendResult, { ok: false }> & { unknownOutcome: boolean } {
  const cause = error instanceof Error ? (error.cause as { code?: string; message?: string } | undefined) : undefined;
  const unknownOutcome = !(cause && typeof cause === "object" && neverConnected.has(cause));
  const detail = cause?.code ?? cause?.message ?? (error instanceof Error ? error.message : "Network error.");
  logger.warn({ area: "whatsapp", kind, err: detail, reachedMeta: unknownOutcome ? "unknown" : "no", phoneEnd: phoneEnd(to) }, "WhatsApp send failed: network");
  return { ok: false, error: unknownOutcome ? detail : `Could not connect to WhatsApp (${detail})`, retryable: true, unknownOutcome };
}

/**
 * Sends one pre-approved template.
 *
 * Business-initiated WhatsApp messages must use a template Meta has approved;
 * free-form text is only allowed inside the 24-hour window after the guest
 * messages first. Everything this app sends is business-initiated, so
 * everything here is a template.
 */
/* ------------------------------------------------------------------ *
 * Free-form text — allowed only inside the 24-hour customer-service
 * window (the guest messaged us within the last 24 hours).
 * ------------------------------------------------------------------ */

export async function sendText(input: { to: string; text: string }): Promise<SendResult> {
  const result = await postText(input);
  if (result.ok) await mirrorToInbox(input.to, result.providerMessageId, "text", input.text, { source: "send_text" });
  return result;
}

/**
 * Every message the business sends shows in the console's WhatsApp inbox,
 * whichever code path sent it (quotes, confirmations, Book & Pay, invoices).
 * Callers that store their own richer copy still do; theirs replaces this one.
 * Never fails the send: the guest already has the message.
 */
async function mirrorToInbox(to: string, waId: string, type: string, text: string, payload: unknown): Promise<void> {
  try {
    const inbox = await import("./wa-webhook");
    const phone = toWhatsappNumber(to) ?? to;
    await inbox.getOrCreateConversation(phone);
    await inbox.storeOutbound({ waId, phone, type, text, payload });
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Sent WhatsApp message not mirrored to the inbox");
  }
}

async function postText(input: {
  to: string;
  text: string;
}): Promise<SendResult> {
  if (!isWhatsappEnabled()) {
    return { ok: false, error: "WhatsApp sending is disabled or not configured.", retryable: false };
  }

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: input.to,
        type: "text",
        text: { body: input.text },
      }),
    });

    const body = (await response.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string; code?: number };
    };

    if (!response.ok) {
      const message = body.error?.message ?? `HTTP ${response.status}`;
      const retryable = response.status === 429 || response.status >= 500;
      logger.warn({ area: "whatsapp", status: response.status, code: body.error?.code, message, phoneEnd: phoneEnd(input.to) }, "WhatsApp text send rejected");
      return { ok: false, error: message, retryable };
    }

    const providerMessageId = body.messages?.[0]?.id;
    if (!providerMessageId) {
      return { ok: false, error: "Provider returned no message id.", retryable: true };
    }
    return { ok: true, providerMessageId };
  } catch (error) {
    return thrownSend(error, "text", input.to);
  } finally {
    clearTimeout(timeout);
  }
}

/* ------------------------------------------------------------------ *
 * Interactive messages — buttons and lists, the bot's main UX.
 * ------------------------------------------------------------------ */

export type InteractiveButton = { id: string; title: string };
export type InteractiveListRow = { id: string; title: string; description?: string };
export type InteractiveListSection = { title: string; rows: InteractiveListRow[] };

export type InteractiveMessage =
  | { type: "button"; body: string; buttons: InteractiveButton[] }
  | { type: "list"; body: string; buttonText: string; sections: InteractiveListSection[] }
  /** One link button (owner's rule: never a bare link in WhatsApp text). Inside the 24-hour window only. */
  | { type: "cta_url"; body: string; buttonText: string; url: string };

export async function sendInteractive(input: {
  to: string;
  message: InteractiveMessage;
}): Promise<SendResult> {
  if (!isWhatsappEnabled()) {
    return { ok: false, error: "WhatsApp sending is disabled or not configured.", retryable: false };
  }

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  let interactive: Record<string, unknown>;
  if (input.message.type === "button") {
    interactive = {
      type: "button",
      body: { text: input.message.body },
      action: {
        buttons: input.message.buttons.map((b) => ({
          type: "reply",
          reply: { id: b.id, title: b.title },
        })),
      },
    };
  } else if (input.message.type === "cta_url") {
    interactive = {
      type: "cta_url",
      body: { text: input.message.body },
      action: { name: "cta_url", parameters: { display_text: input.message.buttonText.slice(0, 20), url: input.message.url } },
    };
  } else {
    interactive = {
      type: "list",
      body: { text: input.message.body },
      action: {
        button: input.message.buttonText,
        sections: input.message.sections,
      },
    };
  }

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: input.to,
        type: "interactive",
        interactive,
      }),
    });

    const body = (await response.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string; code?: number };
    };

    if (!response.ok) {
      const message = body.error?.message ?? `HTTP ${response.status}`;
      const retryable = response.status === 429 || response.status >= 500;
      logger.warn({ area: "whatsapp", status: response.status, code: body.error?.code, message, phoneEnd: phoneEnd(input.to) }, "WhatsApp interactive send rejected");
      return { ok: false, error: message, retryable };
    }

    const providerMessageId = body.messages?.[0]?.id;
    if (!providerMessageId) {
      return { ok: false, error: "Provider returned no message id.", retryable: true };
    }
    return { ok: true, providerMessageId };
  } catch (error) {
    return thrownSend(error, "interactive", input.to);
  } finally {
    clearTimeout(timeout);
  }
}

/** Launches Meta's published booking-enquiry Flow inside the guest's 24-hour chat window. */
export async function sendBookingEnquiryFlow(input: { to: string }): Promise<SendResult> {
  if (!isWhatsappEnabled()) return { ok: false, error: "WhatsApp sending is disabled or not configured.", retryable: false };
  const flowId = process.env["WHATSAPP_BOOKING_FLOW_ID"]?.trim();
  if (!flowId) return { ok: false, error: "WhatsApp booking Flow is not configured.", retryable: false };
  try {
    const response = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        messaging_product: "whatsapp", recipient_type: "individual", to: input.to, type: "interactive",
        interactive: {
          type: "flow",
          header: { type: "text", text: "Raj Kuthir Homestays – Sobuj Potro" },
          body: { text: "Share your dates and guest details to send a booking enquiry." },
          footer: { text: "Enquiry only · No booking or date hold" },
          action: { name: "flow", parameters: { flow_message_version: "3", flow_id: flowId, flow_token: randomUUID(), flow_cta: "Plan your stay", flow_action: "navigate", flow_action_payload: { screen: "BOOKING_ENQUIRY", data: { today: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10) } } } },
        },
      }),
    });
    const result = await response.json().catch(() => ({})) as { messages?: Array<{ id?: string }>; error?: { message?: string } };
    if (!response.ok || !result.messages?.[0]?.id) {
      return { ok: false, error: result.error?.message ?? `HTTP ${response.status}`, retryable: response.status === 429 || response.status >= 500 };
    }
    return { ok: true, providerMessageId: result.messages[0].id };
  } catch (error) {
    return thrownSend(error, "flow", input.to);
  }
}

/* ------------------------------------------------------------------ *
 * Mark a message as read — cosmetic but polite.
 * ------------------------------------------------------------------ */

export async function markRead(messageId: string): Promise<void> {
  if (!isWhatsappEnabled()) return;
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`;
  try {
    await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        status: "read",
        message_id: messageId,
      }),
    });
  } catch {
    // Best effort; if it fails, we don't care.
  }
}

/* ------------------------------------------------------------------ *
 * Templates — business-initiated, outside the 24-hour window.
 * ------------------------------------------------------------------ */

type TemplateSend = {
  to: string;
  templateName: string;
  languageCode?: string;
  params: string[];
  /** A document header (e.g. the invoice PDF), from uploadMedia. The template must have a Document header. */
  headerDocument?: { mediaId: string; filename: string };
  /** The variable end of the template's first (dynamic) URL button, e.g. an offer token. */
  urlButtonParam?: string;
  /** The text the guest reads, for the inbox copy, when the template is not one of ours (campaigns). */
  preview?: string;
  /** Sent by a person (console, Ryan), so the automation never repeats it (owner's rule, 22 Dec 2026). */
  manual?: boolean;
};

export async function sendTemplate(given: TemplateSend): Promise<SendResult> {
  // The 10-step flow's rewritten guest templates go out under their new names (templates-v2.ts).
  const { v2TemplateName, NEWEST_NAMES, NO_REPLY_NAMES, TEMPLATE_UNAVAILABLE } = await import("./templates-v2");
  const input = { ...given, templateName: v2TemplateName(given.templateName) };
  // The version without the old buttons once Meta has approved it; the approved one until then. The stored
  // name stays the same either way, so manual-send rules keep matching.
  const [first = input.templateName, ...older] = [NEWEST_NAMES[input.templateName], NO_REPLY_NAMES[input.templateName], input.templateName]
    .filter((name): name is string => Boolean(name));
  let result = await postTemplate({ ...input, templateName: first });
  for (const templateName of older) {
    if (result.ok || result.code === undefined || !TEMPLATE_UNAVAILABLE.has(result.code)) break;
    result = await postTemplate({ ...input, templateName });
  }
  if (result.ok) {
    const { renderTemplatePreview } = await import("./whatsapp-templates");
    await mirrorToInbox(
      input.to,
      result.providerMessageId,
      "template",
      input.preview ?? renderTemplatePreview(input.templateName, input.params, input.headerDocument?.filename),
      { source: "send_template", templateName: input.templateName, params: input.params, ...(input.manual ? { manual: true } : {}) },
    );
  }
  return result;
}

async function postTemplate(input: TemplateSend): Promise<SendResult> {
  if (!isWhatsappEnabled()) {
    return {
      ok: false,
      error: "WhatsApp sending is disabled or not configured.",
      retryable: false,
    };
  }

  const url = `https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: input.to,
        type: "template",
        template: {
          name: input.templateName,
          language: { code: input.languageCode ?? "en" },
          components: [
            ...(input.headerDocument
              ? [
                  {
                    type: "header",
                    parameters: [
                      {
                        type: "document",
                        document: { id: input.headerDocument.mediaId, filename: input.headerDocument.filename },
                      },
                    ],
                  },
                ]
              : []),
            ...(input.params.length
              ? [
                  {
                    type: "body",
                    parameters: input.params.map((text) => ({
                      type: "text",
                      text,
                    })),
                  },
                ]
              : []),
            ...(input.urlButtonParam
              ? [{ type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: input.urlButtonParam }] }]
              : []),
          ],
        },
      }),
    });

    const body = (await response.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string; code?: number };
    };

    if (!response.ok) {
      const message = body.error?.message ?? `HTTP ${response.status}`;
      // 4xx other than 429 means the request itself is wrong — a bad number,
      // an unapproved template, a revoked token. Retrying cannot fix any of
      // those, and retrying a bad number just annoys whoever owns it.
      const retryable = response.status === 429 || response.status >= 500;

      logger.warn(
        { area: "whatsapp", status: response.status, code: body.error?.code, message, template: input.templateName, phoneEnd: phoneEnd(input.to) },
        "WhatsApp send rejected",
      );
      return { ok: false, error: message, retryable, code: body.error?.code };
    }

    const providerMessageId = body.messages?.[0]?.id;
    if (!providerMessageId) {
      return { ok: false, error: "Provider returned no message id.", retryable: true, unknownOutcome: true };
    }

    return { ok: true, providerMessageId };
  } catch (error) {
    // Network failure or the 15s abort: unknown outcome unless the connection never opened.
    return thrownSend(error, input.templateName, input.to);
  } finally {
    clearTimeout(timeout);
  }
}

/* ------------------------------------------------------------------ *
 * Media — a file uploaded once, then sent by id (e.g. an invoice PDF).
 * ------------------------------------------------------------------ */

export async function uploadMedia(input: {
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
}): Promise<{ ok: true; mediaId: string } | { ok: false; error: string }> {
  if (!isWhatsappEnabled()) return { ok: false, error: "WhatsApp sending is disabled or not configured." };

  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", input.mimeType);
  form.append("file", new Blob([new Uint8Array(input.bytes)], { type: input.mimeType }), input.filename);

  try {
    const response = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/media`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await response.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
    if (!response.ok || !body.id) {
      const error = body.error?.message ?? `HTTP ${response.status}`;
      logger.warn({ status: response.status, error }, "WhatsApp media upload rejected");
      return { ok: false, error };
    }
    return { ok: true, mediaId: body.id };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Network error." };
  }
}

const MAX_DOWNLOAD_BYTES = 15 * 1024 * 1024;

/** Downloads an inbound/outbound WhatsApp Cloud API media asset by its mediaId for admin preview. */
export async function downloadWhatsappMedia(
  mediaId: string,
): Promise<{ ok: true; bytes: Buffer; mimeType: string } | { ok: false; status: number; error: string }> {
  if (!isWhatsappConfigured()) {
    return { ok: false, status: 503, error: "WhatsApp Cloud API credentials are not configured." };
  }
  if (!/^[A-Za-z0-9._-]{4,256}$/.test(mediaId)) {
    return { ok: false, status: 400, error: "Invalid WhatsApp media id." };
  }

  try {
    const metaRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${encodeURIComponent(mediaId)}`, {
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(15_000),
    });
    const meta = (await metaRes.json().catch(() => ({}))) as {
      url?: string;
      mime_type?: string;
      file_size?: number;
      error?: { message?: string };
    };
    if (!metaRes.ok || !meta.url) {
      logger.warn({ area: "whatsapp", status: metaRes.status, err: meta.error?.message }, "WhatsApp media lookup failed");
      // Meta drops a guest's file 7 days after the message; the id then no longer exists (4xx).
      const gone = metaRes.status === 400 || metaRes.status === 404;
      return { ok: false, status: gone ? 410 : 502, error: gone ? "WhatsApp no longer has this file: it deletes guests' files after 7 days." : (meta.error?.message ?? "Media lookup failed.") };
    }
    if (typeof meta.file_size === "number" && meta.file_size > MAX_DOWNLOAD_BYTES) {
      return { ok: false, status: 413, error: "Media file exceeds 15 MB preview limit." };
    }
    const fileRes = await fetch(meta.url, {
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!fileRes.ok) {
      return { ok: false, status: 502, error: `Media download failed (HTTP ${fileRes.status}).` };
    }
    const buf = Buffer.from(await fileRes.arrayBuffer());
    if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
      return { ok: false, status: 413, error: "Media file exceeds 15 MB preview limit." };
    }
    const mimeType = meta.mime_type || fileRes.headers.get("content-type") || "application/octet-stream";
    return { ok: true, bytes: buf, mimeType };
  } catch (error) {
    return { ok: false, status: 502, error: error instanceof Error ? error.message : "Media download failed." };
  }
}
