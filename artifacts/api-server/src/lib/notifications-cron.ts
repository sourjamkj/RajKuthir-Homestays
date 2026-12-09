import { logger } from "./logger";
import { runNotifications } from "./notifications";
import { isWhatsappConfigured } from "./whatsapp-client";
import { jobFailed, jobOk, jobStarted } from "./ops-watch";
import { runInboxConvert } from "./inbox-convert";

/**
 * Runs the scheduler and drains the outbox every 15 minutes. Frequent enough
 * that a confirmation feels prompt, rare enough that a stuck message backs
 * off rather than hammering the provider.
 *
 * Mirrors startCalendarCron: unref'd so it never holds the process open, and
 * every error is swallowed and logged, because a failed send must not take
 * the API server down with it.
 */

let started = false;
const POLL_INTERVAL_MS = 15 * 60 * 1000;

export function startNotificationsCron(): void {
  if (started) return;
  started = true;

  if (!isWhatsappConfigured()) {
    logger.info(
      "WhatsApp is not configured — notification scheduling is idle. " +
        "Set WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_ACCESS_TOKEN to enable it.",
    );
    return;
  }

  const poll = () => {
    runNotifications()
      .then((result) => {
        jobOk("notifications");
        if (result.attempted > 0) {
          logger.info(result, "WhatsApp outbox drained");
        }
      })
      .catch((error) => {
        jobFailed("notifications", error);
        logger.error({ err: error }, "Notification run failed unexpectedly");
      });
  };

  jobStarted("notifications");
  const interval = setInterval(poll, POLL_INTERVAL_MS);
  interval.unref?.();

  setTimeout(poll, 30_000);

  logger.info({ intervalMs: POLL_INTERVAL_MS }, "Notification polling scheduled");
}

/**
 * Inbox auto-convert poll: categorizes every bot-owned WhatsApp/Instagram
 * conversation and auto-sends only when `hermesAutoConvert` is on (off by
 * default, ships unticked). Swallowing errors keeps a misconfigured channel
 * from taking the process down.
 */
let inboxConvertStarted = false;
const INBOX_CONVERT_INTERVAL_MS = 15 * 60 * 1000;

export function startInboxConvertCron(): void {
  if (inboxConvertStarted) return;
  inboxConvertStarted = true;

  const poll = () => {
    runInboxConvert()
      .then((result) => {
        jobOk("inbox_convert");
        if (result.sent > 0) {
          logger.info(result, "Inbox auto-convert sent messages");
        }
      })
      .catch((error) => {
        jobFailed("inbox_convert", error);
        logger.error({ err: error }, "Inbox auto-convert run failed unexpectedly");
      });
  };

  jobStarted("inbox_convert");
  const interval = setInterval(poll, INBOX_CONVERT_INTERVAL_MS);
  interval.unref?.();
  setTimeout(poll, 30_000);
  logger.info({ intervalMs: INBOX_CONVERT_INTERVAL_MS }, "Inbox auto-convert polling scheduled");
}
