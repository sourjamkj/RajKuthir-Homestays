import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { firstAuthenticationResults } from "./payment-mail-rules";

import { OWN_MAIL_HEADER } from "./gmail-api";
import { logger } from "./logger";
import { bodyText, isSentAsAttachment } from "./mail-body";
import type { MailAttachment, MailboxRead, MailMessage, SyncableAccount } from "./mail-sync";

/**
 * The only file that talks IMAP.
 *
 * Everything interesting about reading a mailbox is in mail-sync.ts, which is
 * testable. This is the boring half: open a connection, ask for the messages
 * after a UID, hand back plain objects, always close.
 *
 * Two choices worth knowing about:
 *
 * 1. It asks for `uid > sinceUid` rather than for unseen mail. Read state
 *    belongs to the person reading the mailbox, not to us — marking a booking
 *    email as read behind the owner's back, or skipping one because they
 *    opened it on their phone first, are both wrong.
 *
 * 2. It reads at most MAX_PER_RUN messages. A first run against a mailbox with
 *    ten years of mail in it should take several short runs rather than one
 *    that times out, and the high-water mark means each run resumes where the
 *    last stopped.
 */

const MAX_PER_RUN = 200;
const CONNECT_TIMEOUT_MS = 20_000;

/**
 * Raw RFC822 source in, readable text out.
 *
 * The raw source is MIME: base64 or quoted-printable, usually HTML-only for
 * these senders. simpleParser undoes the transfer encoding and hands back the
 * parts; bodyText picks the right one and flattens it the same way every time.
 * Handing a parser the raw source instead would feed it base64 and it would
 * politely find no booking in it.
 */
/**
 * Largest attachment kept from an email. OTA vouchers are ~100 KB; a phone
 * photo of an Aadhaar is a few megabytes, so 15 MB covers both without
 * letting a misconfigured mailbox hold up a sync.
 */
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;

/** ID documents arrive as photos as often as PDFs. */
const KEPT_TYPES = /^(application\/pdf|image\/jpe?g|image\/png)$/i;
const KEPT_EXTENSIONS = /\.(pdf|jpe?g|png)$/i;

function imageByName(filename: string | undefined): boolean {
  return /\.(jpe?g|png)$/i.test(filename ?? "");
}

function attachmentName(filename: string | undefined, contentType: string | undefined): string {
  if (filename) return filename;
  if (/pdf/i.test(contentType ?? "")) return "document.pdf";
  if (/png/i.test(contentType ?? "")) return "photo.png";
  return "photo.jpg";
}

async function readableBody(
  source: Buffer | string | undefined,
): Promise<{ body: string; attachments: MailAttachment[] }> {
  if (!source) return { body: "", attachments: [] };

  try {
    const parsed = await simpleParser(source);
    const own = parsed.headers.has(OWN_MAIL_HEADER.toLowerCase());
    // PDFs, JPGs and PNGs: OTA vouchers and statements, and the guest IDs the
    // owner receives at the same address. Anything else (calendars, vCards,
    // tracking pixels) is dropped here and never stored.
    // Mail the site itself sent (an owner alert) brings none: its PDFs are ours, not a guest's.
    const attachments = (own ? [] : (parsed.attachments ?? []))
      // Pictures drawn inside the body (a logo, a signature photo) are dropped;
      // files sent as attachments are kept even with a Content-ID, as Gmail sends them.
      .filter(isSentAsAttachment)
      .filter((file) => KEPT_TYPES.test(file.contentType ?? "") || KEPT_EXTENSIONS.test(file.filename ?? ""))
      .filter((file) => file.content && file.content.length <= MAX_ATTACHMENT_BYTES)
      .map((file) => ({
        filename: attachmentName(file.filename, file.contentType),
        contentType: file.contentType || (imageByName(file.filename) ? "image/jpeg" : "application/pdf"),
        content: file.content,
      }));
    return { body: bodyText({ text: parsed.text, html: parsed.html }), attachments };
  } catch (error) {
    logger.warn({ err: error }, "Could not parse message body");
    return { body: "", attachments: [] };
  }
}

/** The sender as a bare address, which is what a parser matches on. */
function addressOf(envelopeFrom: Array<{ address?: string | null }> | undefined): string {
  return envelopeFrom?.[0]?.address ?? "";
}

export function imapClient(account: SyncableAccount): ImapFlow {
  const client = new ImapFlow({
    host: account.host,
    port: account.port,
    secure: account.secure,
    auth: { user: account.username, pass: account.password },
    // imapflow logs the whole session at debug, credentials included.
    logger: false,
    socketTimeout: CONNECT_TIMEOUT_MS,
  });
  // An 'error' event with no listener kills the whole process (Node's rule). imapflow emits one on
  // a failed login or a dropped socket, even when the awaited call also rejects; the sync just fails this run.
  client.on("error", (error: Error & { code?: string }) => {
    logger.warn({ code: error.code ?? null, err: error.message }, "Mailbox connection error");
  });
  return client;
}

/** Puts one finished message in the account's own inbox. For the owner's mail to himself: no SMTP, which Railway blocks. */
export async function appendToInbox(account: SyncableAccount, raw: Buffer): Promise<void> {
  const client = imapClient(account);
  await client.connect();
  try {
    await client.append("INBOX", raw);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

export async function readMailbox(
  account: SyncableAccount,
  sinceUid: number,
): Promise<MailboxRead> {
  const client = imapClient(account);

  await client.connect();

  try {
    const lock = await client.getMailboxLock(account.folder);

    try {
      const mailbox = client.mailbox;
      const uidValidity =
        mailbox && typeof mailbox !== "boolean"
          ? String(mailbox.uidValidity)
          : "0";

      const messages: MailMessage[] = [];

      // `${n}:*` is IMAP for "from n to the end". A mailbox whose highest UID
      // is below n returns that one message, which the engine then filters
      // out by UID — hence the belt-and-braces check in syncAccount.
      const range = `${Math.max(sinceUid + 1, 1)}:*`;

      for await (const message of client.fetch(
        range,
        { uid: true, envelope: true, source: true },
        { uid: true },
      )) {
        if (messages.length >= MAX_PER_RUN) break;
        if (typeof message.uid !== "number" || message.uid <= sinceUid) continue;

        const { body, attachments } = await readableBody(message.source);
        const authResults = firstAuthenticationResults(message.source);
        messages.push({
          uid: message.uid,
          messageId: message.envelope?.messageId ?? undefined,
          from: addressOf(message.envelope?.from),
          subject: message.envelope?.subject ?? "",
          date: message.envelope?.date ? new Date(message.envelope.date).toISOString() : undefined,
          body,
          authResults,
          attachments,
        });
      }

      logger.info(
        {
          account: account.label,
          folder: account.folder,
          fetched: messages.length,
          attachments: messages.reduce((total, message) => total + (message.attachments?.length ?? 0), 0),
          sinceUid,
        },
        "Mailbox read",
      );

      return { uidValidity, messages };
    } finally {
      lock.release();
    }
  } finally {
    // logout() is the polite close; if it fails the socket still has to go,
    // or a failed run leaks a connection the provider will eventually refuse.
    await client.logout().catch(() => client.close());
  }
}

/**
 * Every message in the folder from one sender's domain, oldest first — for a
 * one-off backfill when a new parser is added. Uses IMAP SEARCH so only the
 * matching messages are downloaded, never the whole mailbox.
 */
export async function readBySender(
  account: SyncableAccount,
  senderDomain: string,
  limit = 1000,
): Promise<MailMessage[]> {
  return readSearch(account, { from: senderDomain }, limit, { senderDomain });
}

/** Every message in the folder that arrived on or after `since`, oldest first, newest `limit` kept. */
export async function readSince(account: SyncableAccount, since: Date, limit = 300): Promise<MailMessage[]> {
  return readSearch(account, { since }, limit, { since: since.toISOString() });
}

async function readSearch(
  account: SyncableAccount,
  query: { from?: string; since?: Date },
  limit: number,
  label: Record<string, string>,
): Promise<MailMessage[]> {
  const client = imapClient(account);

  await client.connect();

  try {
    const lock = await client.getMailboxLock(account.folder);
    try {
      const found = await client.search(query, { uid: true });
      const uids = (Array.isArray(found) ? found : []).sort((a, b) => a - b).slice(-limit);
      if (uids.length === 0) return [];

      const messages: MailMessage[] = [];
      for await (const message of client.fetch(
        uids,
        { uid: true, envelope: true, source: true },
        { uid: true },
      )) {
        if (typeof message.uid !== "number") continue;
        const { body, attachments } = await readableBody(message.source);
        const authResults = firstAuthenticationResults(message.source);
        messages.push({
          uid: message.uid,
          messageId: message.envelope?.messageId ?? undefined,
          from: addressOf(message.envelope?.from),
          subject: message.envelope?.subject ?? "",
          date: message.envelope?.date ? new Date(message.envelope.date).toISOString() : undefined,
          body,
          authResults,
          attachments,
        });
      }

      logger.info({ account: account.label, ...label, fetched: messages.length }, "Mailbox backfill read");
      return messages.sort((a, b) => a.uid - b.uid);
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => client.close());
  }
}
