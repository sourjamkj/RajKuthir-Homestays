import { gmailConfig, mailFor, rawMessage, sendViaGmail, type Attachment } from "./gmail-api";
import { listForSync } from "./mail-repo";
import { logger } from "./logger";
import { ownerAlertEmailSetting } from "./owner-settings-state";
import { sendTemplate, toWhatsappNumber } from "./whatsapp-client";
import { guestApiSendingOn } from "./whatsapp-mode";

/**
 * Getting Book & Pay messages out, over whatever is already set up.
 *
 * EMAIL goes out through the Gmail API over HTTPS when GMAIL_CLIENT_ID,
 * GMAIL_CLIENT_SECRET and GMAIL_REFRESH_TOKEN are set (see gmail-api.ts:
 * Railway blocks outbound SMTP below the Pro plan). Otherwise it goes
 * through the mailbox the owner already connected in the console
 * for reading OTA emails (mail_accounts). An app password that can read over
 * IMAP can send over SMTP, so there is no new credential to manage; the SMTP
 * host is derived from the IMAP one (imap.gmail.com -> smtp.gmail.com).
 * The owner's own alerts are put in that mailbox's inbox over
 * IMAP instead, which works on every Railway plan.
 * nodemailer is loaded on demand, never at startup — the same rule as the
 * IMAP adapter (see mail-runner.ts): a mail problem must not stop the site.
 *
 * WHATSAPP goes through the Cloud API only when it is configured AND an
 * approved template name for that message is set. Meta refuses free text to
 * a number that has not messaged first, so without a template the honest
 * answer is "not sent", and the console offers a wa.me link instead.
 *
 * Every function here resolves to true/false. None of them throws: a failed
 * notification must never undo a confirmed booking or a submitted payment.
 */

function smtpHostFor(imapHost: string): string {
  const host = imapHost.trim().toLowerCase();
  if (host.startsWith("imap.")) return `smtp.${host.slice(5)}`;
  if (host === "outlook.office365.com") return "smtp.office365.com";
  return host;
}

/** Sends one email. One to a guest that does not go alerts the owner (app list, push, Telegram), never silently. */
export async function sendEmail(
  to: string | null,
  subject: string,
  text: string,
  attachments?: Attachment[],
): Promise<boolean> {
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return false;
  const sent = await deliverEmail(to, subject, text, attachments);
  if (!sent && to !== (await ownerEmail())) {
    const { notifyOwner } = await import("./owner-alerts"); // owner-alerts imports this file
    await notifyOwner({
      event: "message_failed",
      title: "🔴 An email to a guest did not go out",
      body: `"${subject}" to ${to} was not sent. Send it yourself, or check the guest got it on WhatsApp.`,
      href: "/admin/guests",
      // Retried sends (the hold-expired notice) alert once a day, not every run.
      dedupeKey: `email-failed:${to}:${subject}:${new Date().toISOString().slice(0, 10)}`,
    });
  }
  return sent;
}

async function deliverEmail(to: string, subject: string, text: string, attachments?: Attachment[]): Promise<boolean> {

  try {
    // A database outage must not stop the email that reports it.
    const [account] = await listForSync().catch(() => []);
    const gmail = gmailConfig();

    // Gmail API over HTTPS when it is set up: the only way out of Railway
    // without a Pro plan (outbound SMTP is blocked). Sends as the authorised
    // Gmail account; GMAIL_SENDER only sets the From line.
    if (gmail) {
      const from = process.env["GMAIL_SENDER"]?.trim() || account?.username || null;
      const result = await sendViaGmail(gmail, await rawMessage(mailFor(from, to, subject, text, attachments)));
      if (result.ok) {
        logger.info({ provider: "gmail-api", messageId: result.id }, "Email sent");
        return true;
      }
      // Never log the recipient or the body: both carry guest details.
      logger.error({ provider: "gmail-api", err: result.error }, "Book & Pay email failed");
      return false;
    }

    if (!account) {
      logger.info("No mailbox connected; skipping Book & Pay email");
      return false;
    }

    // The owner's own alerts: no sending needed, the message goes straight into the mailbox he connected.
    if (to === (await ownerEmail())) {
      const { appendToInbox } = await import("./mail-imap");
      await appendToInbox(account, await rawMessage(mailFor(account.username, to, subject, text, attachments)));
      logger.info({ provider: "imap" }, "Email put in the owner's inbox");
      return true;
    }

    // SMTP through the connected mailbox: works locally and on Railway Pro.
    // Short timeouts so a blocked port fails in seconds, not minutes.
    const nodemailer = await import("nodemailer");
    const transport = nodemailer.createTransport({
      host: smtpHostFor(account.host),
      port: 465,
      secure: true,
      auth: { user: account.username, pass: account.password },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
    });

    const info = await transport.sendMail(mailFor(account.username, to, subject, text, attachments));
    logger.info({ provider: "smtp", messageId: info.messageId }, "Email sent");
    return true;
  } catch (error) {
    // Never log the recipient or the body: both carry guest details.
    logger.error({ err: error instanceof Error ? error.message : error }, "Book & Pay email failed");
    return false;
  }
}

/** Where owner alerts go: Settings, else OWNER_ALERT_EMAIL, else the connected mailbox itself. */
export async function ownerEmail(): Promise<string | null> {
  const configured = ownerAlertEmailSetting();
  if (configured) return configured;
  try {
    const [account] = await listForSync();
    return account?.username ?? null;
  } catch {
    return null;
  }
}

/**
 * A WhatsApp template send, if the Cloud API and the named template are both
 * configured. `templateEnv` names the env var holding the approved template.
 */
export async function sendWhatsappTemplate(
  phone: string | null | undefined,
  templateEnv: string,
  params: string[],
): Promise<boolean> {
  const templateName = process.env[templateEnv]?.trim();
  const to = toWhatsappNumber(phone);
  if (!guestApiSendingOn() || !templateName || !to) return false;

  const result = await sendTemplate({ to, templateName, params }).catch(() => null);
  if (!result?.ok) {
    logger.warn({ templateEnv, error: result && !result.ok ? result.error : "threw" }, "Book & Pay WhatsApp send failed");
    return false;
  }
  return true;
}
