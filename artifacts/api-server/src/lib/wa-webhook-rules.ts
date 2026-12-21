/**
 * Pure functions for the WhatsApp webhook layer.
 *
 * Split out of wa-webhook.ts so tests can run without @workspace/db (which
 * opens a connection pool at import time and throws without DATABASE_URL).
 *
 * Everything here is deterministic and side-effect-free except for reading
 * process.env — no logger, no pool, no I/O.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { autoreplyEnabled } from "./owner-settings-state.ts";

/**
 * Normalise a phone number for WhatsApp. Duplicates the logic from
 * whatsapp-client.ts rather than importing it — that file's import
 * chain pulls in ./logger which uses bare module specifiers that
 * break under `node --test`.
 */
function toWhatsappNumber(raw: string | null | undefined): string | null {
  const DEFAULT_COUNTRY =
    process.env["WHATSAPP_DEFAULT_COUNTRY"]?.replace(/\D/g, "") || "91";
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) return null;
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 10) digits = DEFAULT_COUNTRY + digits;
  if (digits.length < 11 || digits.length > 15) return null;
  return digits;
}

/* ------------------------------------------------------------------ *
 * Configuration helpers
 * ------------------------------------------------------------------ */

/** Settings first; WHATSAPP_AUTOREPLY_ENABLED on Railway until the owner sets it. */
export function isAutoReplyEnabled(): boolean {
  return autoreplyEnabled();
}

export function testNumbers(): Set<string> {
  const raw = process.env["WHATSAPP_TEST_NUMBERS"]?.trim() ?? "";
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

/** Whether the bot should reply to this number. */
export function shouldAutoReply(phone: string): boolean {
  if (isAutoReplyEnabled()) return true;
  return testNumbers().has(phone);
}

/* ------------------------------------------------------------------ *
 * Signature verification
 * ------------------------------------------------------------------ */

/**
 * Verifies the X-Hub-Signature-256 header against the raw body.
 * Returns true if the signature is valid, false otherwise.
 */
export function verifySignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
  const secret = process.env["WHATSAPP_APP_SECRET"]?.trim() ?? "";
  if (!secret) return false;
  if (!signatureHeader) return false;

  const parts = signatureHeader.split("=");
  if (parts.length !== 2 || parts[0] !== "sha256" || !/^[a-f0-9]{64}$/i.test(parts[1]!)) return false;

  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const received = Buffer.from(parts[1]!, "hex");
  if (received.length !== expected.length) return false;
  return timingSafeEqual(expected, received);
}

/* ------------------------------------------------------------------ *
 * 24h window check
 * ------------------------------------------------------------------ */

/** True if the last inbound is within the 24h window. */
export function isWithin24h(lastInbound: Date | null, now = new Date()): boolean {
  if (!lastInbound) return false;
  const age = now.getTime() - lastInbound.getTime();
  return age >= 0 && age < 24 * 60 * 60 * 1000;
}

/* ------------------------------------------------------------------ *
 * Parse the Cloud API webhook payload
 * ------------------------------------------------------------------ */

export type InboundMessage = {
  waId: string;
  phone: string;
  type: string;
  text: string | null;
  payload: unknown;
  timestamp: number;
  phoneNumberId: string | null;
  profileName?: string | null;
};

type WaWebhookEntry = {
  changes?: Array<{
    value?: {
      messaging_product?: string;
      metadata?: { phone_number_id?: string };
      contacts?: Array<{
        wa_id?: string;
        profile?: { name?: string };
      }>;
      messages?: Array<{
        id?: string;
        from?: string;
        timestamp?: string;
        type?: string;
        text?: { body?: string };
        interactive?: { type?: string; button_reply?: { id?: string; title?: string }; list_reply?: { id?: string; title?: string }; nfm_reply?: { name?: string; response_json?: unknown } };
        [key: string]: unknown;
      }>;
      statuses?: Array<{
        id?: string;
        status?: string;
        timestamp?: string;
        errors?: Array<{ code?: number; title?: string }>;
      }>;
      // smb_message_echoes: what the owner sends from the WhatsApp Business app on a coexistence number.
      message_echoes?: Array<{ id?: string; to?: string; timestamp?: string; type?: string; text?: { body?: string } }>;
    };
  }>;
};

export type ParsedInbound = {
  messages: InboundMessage[];
  statuses: Array<{ waId: string; status: string; timestamp: number; errorCode?: string; errorTitle?: string }>;
  flows: Array<{ waId: string; phone: string; timestamp: number; phoneNumberId: string | null; responseJson: unknown }>;
  /** Messages the owner sent from the WhatsApp Business app (coexistence echoes): recorded, and they mean he took the chat. */
  ownerEchoes?: Array<{ waId: string; phone: string; timestamp: number; type: string; text: string | null }>;
};

export function parseWebhookPayload(body: unknown): ParsedInbound {
  const result: ParsedInbound = { messages: [], statuses: [], flows: [] };
  if (!body || typeof body !== "object" || !Array.isArray((body as { entry?: unknown }).entry)) return result;
  const payload = body as { entry: WaWebhookEntry[] };

  for (const entry of payload.entry) {
    if (!entry.changes) continue;
    for (const change of entry.changes) {
      const value = change.value;
      if (!value || value.messaging_product !== "whatsapp") continue;

      const contactNames = new Map<string, string>();
      if (Array.isArray(value.contacts)) {
        for (const c of value.contacts) {
          const id = c?.wa_id ? toWhatsappNumber(c.wa_id) : null;
          const name = typeof c?.profile?.name === "string" && c.profile.name.trim() ? c.profile.name.trim() : null;
          if (id && name) contactNames.set(id, name);
        }
      }

      // Inbound messages
      if (value.messages) {
        for (const msg of value.messages) {
          if (!msg.id || !msg.from || !msg.timestamp) continue;
          const timestamp = Number(msg.timestamp);
          if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
          const phone = toWhatsappNumber(msg.from);
          if (!phone) continue;

// WhatsApp reactions (emoji on a message) are not conversation
// messages — drop them so they never clutter the inbox as "[reaction message]".
if (msg.type === "reaction") continue;

          let text: string | null = null;
          if (msg.type === "text") {
            text = msg.text?.body ?? null;
          } else if (msg.type === "image" || msg.type === "video" || msg.type === "document") {
            const media = msg[msg.type] as { caption?: unknown; filename?: unknown } | undefined;
            const caption = typeof media?.caption === "string" && media.caption.trim() ? media.caption.trim() : null;
            const filename = typeof media?.filename === "string" && media.filename.trim() ? media.filename.trim() : null;
            text = caption ?? filename;
          } else if (msg.type === "button") {
            // A quick-reply button on one of our templates: the tap arrives as its label (e.g. "ID HELP").
            text = (msg["button"] as { text?: unknown } | undefined)?.text?.toString().trim() || null;
          } else if (msg.type === "interactive") {
            const interactive = msg.interactive;
            if (interactive?.type === "button_reply") {
              text = interactive.button_reply?.id ?? null;
            } else if (interactive?.type === "list_reply") {
              text = interactive.list_reply?.id ?? null;
            }
          }

          const profileName = contactNames.get(phone) ?? null;
          result.messages.push({
            waId: msg.id,
            phone,
            type: msg.type ?? "unknown",
            text,
            payload: {
              ...msg,
              phone_number_id: value.metadata?.phone_number_id ?? null,
              ...(profileName ? { profile_name: profileName } : {}),
            },
            timestamp,
            phoneNumberId: value.metadata?.phone_number_id ?? null,
            profileName,
          });
          const nfm = msg.type === "interactive" && msg.interactive?.type === "nfm_reply" ? msg.interactive.nfm_reply : undefined;
          if (nfm?.name === "flow" && typeof nfm.response_json !== "undefined") {
            result.flows.push({ waId: msg.id, phone, timestamp, phoneNumberId: value.metadata?.phone_number_id ?? null, responseJson: nfm.response_json });
          }
        }
      }

      // The owner's own messages from the phone app, so the thread misses nothing he said.
      if (value.message_echoes) {
        for (const echo of value.message_echoes) {
          const phone = echo.to ? toWhatsappNumber(echo.to) : null;
          const timestamp = Number(echo.timestamp);
          if (!echo.id || !phone || !Number.isFinite(timestamp) || timestamp <= 0) continue;
          (result.ownerEchoes ??= []).push({
            waId: echo.id,
            phone,
            timestamp,
            type: echo.type ?? "text",
            text: echo.type === "text" || !echo.type ? echo.text?.body ?? null : `[${echo.type} sent from the WhatsApp app]`,
          });
        }
      }

      // Status callbacks
      if (value.statuses) {
        for (const st of value.statuses) {
          if (!st.id || !st.status || !st.timestamp) continue;
          const timestamp = Number(st.timestamp);
          if (!Number.isFinite(timestamp) || timestamp <= 0) continue;
          result.statuses.push({
            waId: st.id,
            status: st.status,
            timestamp,
            errorCode: st.errors?.[0]?.code?.toString(),
            errorTitle: st.errors?.[0]?.title,
          });
        }
      }
    }
  }

  return result;
}

/** The webhook body with only the approved inbound message ids (no statuses), for Hermes. */
export function filterWebhookForHermes(body: unknown, allowedIds: ReadonlySet<string>, includeFlowReplies = false): unknown {
  if (!body || typeof body !== "object" || !Array.isArray((body as { entry?: unknown }).entry)) return { object: "whatsapp_business_account", entry: [] };
  const input = body as { [key: string]: unknown; entry: Array<{ [key: string]: unknown; changes?: Array<{ [key: string]: unknown; value?: Record<string, unknown> }> }> };
  return {
    ...input,
    entry: input.entry.map((entry) => ({
      ...entry,
      changes: entry.changes?.map((change) => {
        const value = change.value ?? {};
        const messages = Array.isArray(value.messages) ? value.messages.filter((raw) => {
          const msg = raw as { id?: string; type?: string; interactive?: { type?: string } };
          // Filter out reaction messages (emoji reactions) — they are not conversation messages
          if (msg.type === "reaction") return false;
          return Boolean(msg.id && allowedIds.has(msg.id) && (includeFlowReplies || !(msg.type === "interactive" && msg.interactive?.type === "nfm_reply")));
        }) : [];
        return { ...change, value: { ...value, messages, statuses: [] } };
      }).filter((change) => change.value?.messages && (change.value.messages as unknown[]).length),
    })).filter((entry) => entry.changes?.length),
  };
}
