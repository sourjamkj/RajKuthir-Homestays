/**
 * Pure rules for the Instagram DM webhook (dark ingest: stores messages, sends nothing).
 *
 * No database, network or logger here, so the tests run without @workspace/db.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

const DAY_MS = 24 * 60 * 60 * 1000;

/** True if the guest's last message is under 24h old: the window for a free-form reply. */
export function withinReplyWindow(lastInboundAt: Date | null, now: Date = new Date()): boolean {
  return lastInboundAt !== null && now.getTime() - lastInboundAt.getTime() < DAY_MS;
}

/** An owner-held chat goes back to Hermes this long after he last took it (Sourja, 14 Dec 2026: "after 1 hour"). */
export const IG_HUMAN_RETURN_HOURS = 1;

export const IG_REPLY_MAX_BYTES = 1000;

/**
 * First reason an owner reply must not go out (the HTTP status and message to show), or null if it may send.
 * `text` is already trimmed. Checked in this order, so the owner sees the most basic problem first.
 */
export function replyProblem(c: {
  igsid: string;
  text: string;
  switchOn: boolean;
  connected: boolean;
  lastInboundAt: Date | null;
  msSinceLastSend: number;
  now?: Date;
}): { status: number; error: string } | null {
  if (!c.switchOn) return { status: 409, error: "Instagram is switched off" };
  if (!c.connected) return { status: 503, error: "Instagram is not connected" };
  if (!/^\d{1,32}$/.test(c.igsid)) return { status: 400, error: "Invalid Instagram account id." };
  if (!c.text) return { status: 400, error: "Enter a message before sending." };
  if (bytes(c.text) > IG_REPLY_MAX_BYTES) {
    return { status: 413, error: `Message is over ${IG_REPLY_MAX_BYTES} bytes. Shorten it; it is not cut for you.` };
  }
  if (!withinReplyWindow(c.lastInboundAt, c.now)) {
    return { status: 409, error: "The 24-hour reply window is closed. The guest must message again first." };
  }
  // shortcut: single instance; a second instance would not see this timestamp.
  if (c.msSinceLastSend < 1000) return { status: 429, error: "Wait a second before sending again." };
  return null;
}

/** Owner alert only for a guest message that was just stored (not an echo, not a retry), and only with the switch on. */
export const shouldAlertNewDm = (freshEvents: IgEvent[], switchOn: boolean): boolean =>
  switchOn && freshEvents.some((ev) => ev.direction === "in");

/** Verifies X-Hub-Signature-256 ("sha256=<hex>") over the raw body. False if the secret or header is missing. */
export function verifySignature(rawBody: Buffer, signatureHeader: string | undefined, appSecret: string | undefined): boolean {
  if (!appSecret || !signatureHeader) return false;
  const match = /^sha256=([a-f0-9]{64})$/i.exec(signatureHeader);
  if (!match) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(match[1]!, "hex"));
}

export type IgMsgType = "text" | "attachment" | "story_reply" | "unsupported" | "deleted";

export type IgEvent = {
  mid: string;
  /** The guest's Instagram-scoped id, whichever side of the message they were on. */
  igsid: string;
  direction: "in" | "echo";
  msgType: IgMsgType;
  /** Text for text and story replies; the attachment type for attachments (never a URL). */
  text: string | null;
  timestampMs: number;
  /** Media URLs - only set by callers that have them (DB rows, multimodal analysis).
   *  parseMessaging deliberately does NOT populate this (security: URLs never logged). */
  mediaUrls?: string[];
  /** Who wrote an echo ('hermes', 'owner', or null for the Instagram app); only set from DB rows. */
  sentBy?: string | null;
};

/** A single media attachment extracted from the DB (URLs included - DB only, never logged). */
export type IgMediaAttachment = {
  type: string; // "image", "video", "reel", "carousel", ...
  url: string | null;
  title: string | null;
  mimeType: string | null;
};

type Party = { id?: unknown };
type RawMessaging = {
  sender?: Party;
  recipient?: Party;
  timestamp?: unknown;
  message?: {
    mid?: unknown;
    text?: unknown;
    is_echo?: unknown;
    is_deleted?: unknown;
    is_unsupported?: unknown;
    reply_to?: { story?: unknown };
    attachments?: Array<{ type?: unknown; payload?: { title?: unknown; url?: unknown } }>;
  };
};

function formatAttachmentBody(
  attachments: NonNullable<NonNullable<RawMessaging["message"]>["attachments"]>,
  text: string | null,
): string | null {
  const attType = str(attachments[0]?.type);
  const title = stripUrls(str(attachments[0]?.payload?.title) ?? "");
  const note = stripUrls(text ?? "");
  const label = title ? `${attType ?? "attachment"}: ${title}` : attType;
  const combined = [note, label].filter((part): part is string => Boolean(part)).join("\n");
  return combined || null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/**
 * Extracts media attachments (type + title only, never URLs) from a raw IG webhook
 * message's `attachments` array. URLs are kept out of IgEvent for security (they are
 * stored separately in the DB and passed directly to the multimodal model).
 * Returns empty array when no media.
 */
export function extractMediaAttachments(
  attachments: NonNullable<NonNullable<RawMessaging["message"]>["attachments"]>,
): { type: string; title: string | null }[] {
  const out: { type: string; title: string | null }[] = [];
  for (const a of attachments) {
    const type = str(a?.type) ?? "attachment";
    const payload = a?.payload as { url?: unknown; title?: unknown } | undefined;
    const title = str(payload?.title);
    out.push({ type, title });
  }
  return out;
}

/**
 * Flattens an Instagram webhook into message events for one account. Entries for other
 * account ids are ignored. Reads, reactions and postbacks carry no `message`, so they are skipped.
 * An echo is a message the account sent: its guest is the recipient, so that is the igsid.
 */
export function parseMessaging(payload: unknown, accountId: string): IgEvent[] {
  const out: IgEvent[] = [];
  if (!accountId || !payload || typeof payload !== "object") return out;
  if ((payload as { object?: unknown }).object !== "instagram") return out;
  const entries = (payload as { entry?: unknown }).entry;
  if (!Array.isArray(entries)) return out;

  for (const entry of entries as Array<{ id?: unknown; messaging?: unknown }>) {
    if (entry?.id !== accountId || !Array.isArray(entry.messaging)) continue;
    for (const ev of entry.messaging as RawMessaging[]) {
      const m = ev?.message;
      if (!m) continue;
      const mid = str(m.mid);
      const sender = str(ev.sender?.id);
      const recipient = str(ev.recipient?.id);
      const timestampMs = Number(ev.timestamp);
      if (!mid || !sender || !recipient || !Number.isFinite(timestampMs)) continue;

      const echo = m.is_echo === true;
      const attachments = Array.isArray(m.attachments) ? m.attachments : [];
      const text = str(m.text);
      let msgType: IgMsgType;
      let body: string | null = null;
      if (m.is_deleted === true) msgType = "deleted";
      else if (m.is_unsupported === true) msgType = "unsupported";
      else if (m.reply_to?.story) {
        msgType = "story_reply";
        body = text;
      } else if (attachments.length) {
        msgType = "attachment";
        body = formatAttachmentBody(attachments, text);
      } else if (text) {
        msgType = "text";
        body = text;
      } else msgType = "unsupported";

      out.push({
        mid,
        igsid: echo ? recipient : sender,
        direction: echo ? "echo" : "in",
        msgType,
        text: body,
        timestampMs,
      });
    }
  }
  return out;
}

export type IgGraphConversation = {
  igsid: string;
  username: string | null;
  displayName: string | null;
  events: IgEvent[];
};

type GraphParticipant = { id?: unknown; username?: unknown; name?: unknown };
type GraphMessage = {
  id?: unknown;
  created_time?: unknown;
  from?: GraphParticipant;
  to?: { data?: GraphParticipant[] };
  message?: unknown;
  attachments?: { data?: Array<{ type?: unknown; mime_type?: unknown; name?: unknown }> };
};

/**
 * Parses Meta Graph `/{ig-account}/conversations?platform=instagram` pages into
 * normalized chronological events per guest IGSID, stripping external URLs.
 */
export function parseIgGraphConversations(
  payload: unknown,
  accountId: string,
): { conversations: IgGraphConversation[]; nextCursor: string | null } {
  const conversations: IgGraphConversation[] = [];
  if (!accountId || !payload || typeof payload !== "object") return { conversations, nextCursor: null };
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return { conversations, nextCursor: null };

  for (const row of data as Array<{
    participants?: { data?: GraphParticipant[] };
    messages?: { data?: GraphMessage[] };
  }>) {
    const participants = Array.isArray(row?.participants?.data) ? row.participants!.data : [];
    const guest = participants.find((p) => {
      const id = str(p?.id);
      return id && id !== accountId;
    });
    const guestId = str(guest?.id);
    const msgs = Array.isArray(row?.messages?.data) ? row.messages!.data : [];
    let resolvedIgsid = guestId;
    const events: IgEvent[] = [];

    for (const m of msgs) {
      const mid = str(m?.id);
      const fromId = str(m?.from?.id);
      const createdAt = typeof m?.created_time === "string" ? Date.parse(m.created_time) : NaN;
      if (!mid || !fromId || !Number.isFinite(createdAt)) continue;
      const echo = fromId === accountId;
      const toGuest = Array.isArray(m?.to?.data) ? str(m.to!.data.find((t) => str(t?.id) && str(t?.id) !== accountId)?.id) : null;
      const igsid = resolvedIgsid ?? (echo ? toGuest : fromId);
      if (!igsid || igsid === accountId) continue;
      if (!resolvedIgsid) resolvedIgsid = igsid;

      const rawText = str(m.message);
      const rawAtts = Array.isArray(m?.attachments?.data) ? m.attachments!.data : [];
      let msgType: IgMsgType = "unsupported";
      let body: string | null = null;
      if (rawAtts.length) {
        msgType = "attachment";
        const attKind = str(rawAtts[0]?.type) ?? str(rawAtts[0]?.mime_type)?.split("/")[0] ?? "attachment";
        const note = rawText ? stripUrls(rawText) : "";
        body = [note, attKind].filter(Boolean).join("\n") || "attachment";
      } else if (rawText) {
        msgType = "text";
        body = rawText;
      }
      events.push({ mid, igsid, direction: echo ? "echo" : "in", msgType, text: body, timestampMs: createdAt });
    }

    if (resolvedIgsid && /^\d{1,32}$/.test(resolvedIgsid) && events.length > 0) {
      events.sort((a, b) => a.timestampMs - b.timestampMs);
      conversations.push({
        igsid: resolvedIgsid,
        username: str(guest?.username),
        displayName: str(guest?.name),
        events,
      });
    }
  }

  const paging = (payload as { paging?: { next?: unknown; cursors?: { after?: unknown } } }).paging;
  const nextCursor = paging?.next ? str(paging.cursors?.after) : null;
  return { conversations, nextCursor };
}

/** UTF-8 byte length of a string. */
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/** Longest prefix of whole code points that fits in `max` bytes. */
function prefixWithin(s: string, max: number): string {
  let out = "";
  for (const ch of s) {
    if (bytes(out + ch) > max) break;
    out += ch;
  }
  return out;
}

/**
 * Splits a message for Instagram (1000 bytes a message) at paragraph breaks where it can, so a
 * list like "How to book" stays in one piece; a paragraph too long by itself falls back to splitByBytes.
 */
export function splitMessage(text: string, max = 1000): string[] {
  const pieces: string[] = [];
  let cur = "";
  for (const para of text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)) {
    const joined = cur ? `${cur}\n\n${para}` : para;
    if (bytes(joined) <= max) {
      cur = joined;
      continue;
    }
    if (cur) pieces.push(cur);
    if (bytes(para) <= max) cur = para;
    else {
      pieces.push(...splitByBytes(para, max));
      cur = "";
    }
  }
  if (cur) pieces.push(cur);
  return pieces;
}

/**
 * Splits text into pieces of at most `max` UTF-8 bytes, breaking at spaces. A single word longer
 * than the limit is cut between code points, never inside one. Sentence-aware breaks are not done.
 */
export function splitByBytes(text: string, max = 1000): string[] {
  const pieces: string[] = [];
  let cur = "";
  for (const word of text.match(/\S+\s*/g) ?? []) {
    let rest = word;
    while (bytes(rest) > max) {
      const head = prefixWithin(rest, max);
      if (cur.trim()) pieces.push(cur.trimEnd());
      cur = "";
      pieces.push(head.trimEnd());
      rest = rest.slice(head.length);
    }
    if (bytes(cur + rest) > max) {
      if (cur.trim()) pieces.push(cur.trimEnd());
      cur = "";
    }
    cur += rest;
  }
  if (cur.trim()) pieces.push(cur.trimEnd());
  return pieces.filter((p) => p.length > 0);
}

const SCHEME_LINK = /\b(?:https?:\/\/|www\.)[^\s<>"']*[^\s<>"'.,;:!?)\]}]/gi;
const BARE_LINK = /\b(?:[a-z0-9-]+\.)+(?:com|in|org|net|co|io|me|app|casa|link|info|biz|ly|gl|page|site|online|shop|store|xyz)\b(?:\/[^\s<>"']*)?/gi;

/** Removes http(s) links, www. links and bare domain-looking links such as example.com/x. */
export function stripUrls(text: string): string {
  return text.replace(SCHEME_LINK, "").replace(BARE_LINK, "").replace(/ {2,}/g, " ").trim();
}

function cleanHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function cleanAttachmentTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().slice(0, 200);
  return trimmed || null;
}

/**
 * Extracts attachment URLs/metadata keyed by message id (`mid`) from a Meta webhook payload.
 * Kept separate from `parseMessaging` so `IgEvent` stays URL-free for logs.
 */
export function extractMessagingMediaMap(payload: unknown, accountId: string): Map<string, IgMediaAttachment[]> {
  const map = new Map<string, IgMediaAttachment[]>();
  const body = payload as {
    object?: unknown;
    entry?: Array<{ messaging?: Array<Record<string, unknown>> }>;
  } | null;
  if (!body || body.object !== "instagram" || !Array.isArray(body.entry)) return map;

  for (const entry of body.entry) {
    if (!Array.isArray(entry?.messaging)) continue;
    for (const ev of entry.messaging) {
      const senderId = (ev.sender as { id?: unknown } | undefined)?.id;
      const recipientId = (ev.recipient as { id?: unknown } | undefined)?.id;
      const msg = ev.message as {
        mid?: unknown;
        is_deleted?: unknown;
        attachments?: Array<{ type?: unknown; payload?: { url?: unknown; title?: unknown }; mime_type?: unknown }>;
        reply_to?: { story?: { url?: unknown } };
      } | undefined;
      if (typeof senderId !== "string" || typeof recipientId !== "string" || !msg || typeof msg.mid !== "string") continue;
      if (msg.is_deleted === true) continue;
      if (senderId !== accountId && recipientId !== accountId) continue;

      const items: IgMediaAttachment[] = [];
      if (Array.isArray(msg.attachments)) {
        for (const att of msg.attachments) {
          const type = typeof att?.type === "string" && att.type.trim() ? att.type.trim() : "attachment";
          const url = cleanHttpUrl(att?.payload?.url);
          const title = cleanAttachmentTitle(att?.payload?.title);
          const mimeType = typeof att?.mime_type === "string" && att.mime_type.trim() ? att.mime_type.trim() : null;
          items.push({ type, url, title, mimeType });
        }
      }
      const storyUrl = cleanHttpUrl(msg.reply_to?.story?.url);
      if (storyUrl) {
        items.push({ type: "story_reply", url: storyUrl, title: "Story reply", mimeType: null });
      }
      if (items.length > 0) map.set(msg.mid, items);
    }
  }
  return map;
}

/**
 * Extracts attachment URLs/metadata keyed by Graph message `id` from a Graph API `/conversations` payload.
 * Kept separate from `parseIgGraphConversations` so `IgEvent` stays URL-free for logs.
 */
export function extractGraphMediaMap(payload: unknown, accountId: string): Map<string, IgMediaAttachment[]> {
  const map = new Map<string, IgMediaAttachment[]>();
  const root = payload as {
    data?: Array<{
      participants?: { data?: Array<{ id?: unknown }> };
      messages?: {
        data?: Array<{
          id?: unknown;
          from?: { id?: unknown };
          attachments?: {
            data?: Array<{
              type?: unknown;
              mime_type?: unknown;
              name?: unknown;
              file_url?: unknown;
              url?: unknown;
              image_data?: { url?: unknown };
              video_data?: { url?: unknown };
            }>;
          };
        }>;
      };
    }>;
  } | null;
  if (!root || !Array.isArray(root.data)) return map;

  for (const conv of root.data) {
    const msgs = conv?.messages?.data;
    if (!Array.isArray(msgs)) continue;
    const hasAccount = Array.isArray(conv?.participants?.data)
      ? conv.participants.data.some((p) => p?.id === accountId)
      : true;
    if (!hasAccount) continue;
    for (const m of msgs) {
      if (typeof m?.id !== "string" || !Array.isArray(m.attachments?.data)) continue;
      const items: IgMediaAttachment[] = [];
      for (const att of m.attachments.data) {
        const mimeType = typeof att?.mime_type === "string" && att.mime_type.trim() ? att.mime_type.trim() : null;
        const type =
          typeof att?.type === "string" && att.type.trim()
            ? att.type.trim()
            : mimeType?.startsWith("image/")
              ? "image"
              : mimeType?.startsWith("video/")
                ? "video"
                : "attachment";
        const url = cleanHttpUrl(att?.image_data?.url ?? att?.video_data?.url ?? att?.file_url ?? att?.url);
        const title = cleanAttachmentTitle(att?.name);
        items.push({ type, url, title, mimeType });
      }
      if (items.length > 0) map.set(m.id, items);
    }
  }
  return map;
}
