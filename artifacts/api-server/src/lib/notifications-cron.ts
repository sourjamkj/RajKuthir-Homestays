import { logger } from "./logger";
import { refreshQueuedPreviews, runNotifications } from "./notifications";
import { isWhatsappConfigured } from "./whatsapp-client";
import { jobFailed, jobOk, jobStarted } from "./ops-watch";
import { runInboxConvert } from "./inbox-convert";
import { drainAiRetryQueue } from "./ai-retry-queue";

/**
 * Runs the scheduler and drains the outbox every 2 minutes. Frequent enough
 * that due verification reminders and confirmations go out promptly, rare enough
 * that a stuck message backs off rather than hammering the provider.
 *
 * Mirrors startCalendarCron: unref'd so it never holds the process open, and
 * every error is swallowed and logged, because a failed send must not take
 * the API server down with it.
 */

let started = false;
const POLL_INTERVAL_MS = 2 * 60 * 1000;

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

  void refreshQueuedPreviews().catch((error) => logger.warn({ err: error }, "Could not refresh WhatsApp previews"));
  jobStarted("notifications");
  const interval = setInterval(poll, POLL_INTERVAL_MS);
  interval.unref?.();

  setTimeout(poll, 30_000);

  logger.info({ intervalMs: POLL_INTERVAL_MS }, "Notification polling scheduled");
}

let inboxConvertStarted = false;
const INBOX_CONVERT_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Periodically categorizes all WhatsApp, Instagram, and enquiry threads and
 * auto-replies only when `hermesAutoConvert` is switched ON (default OFF, unticked).
 */
export function startInboxConvertCron(): void {
  if (inboxConvertStarted) return;
  inboxConvertStarted = true;

  const poll = () => {
    runInboxConvert({ fetchIgGraph: true })
      .then((result) => {
        jobOk("inbox_convert");
        if (result.sent > 0) {
          logger.info(result, "Inbox auto-convert sent replies");
        }
        if (result.igSyncedMessages > 0) {
          logger.info(result, "Instagram backfill synced messages");
        }
      })
      .catch((error) => {
        jobFailed("inbox_convert", error);
        logger.error({ err: error }, "Inbox auto-convert poll failed unexpectedly");
      });
  };

  jobStarted("inbox_convert");
  const interval = setInterval(poll, INBOX_CONVERT_INTERVAL_MS);
  interval.unref?.();
  setTimeout(poll, 30_000);
  logger.info({ intervalMs: INBOX_CONVERT_INTERVAL_MS }, "Inbox auto-convert polling scheduled");
}

let aiRetryStarted = false;
const AI_RETRY_INTERVAL_MS = 2 * 60 * 1000;

/** Periodically probes AI engines and resumes queued WhatsApp/Instagram tasks once back up. */
export function startAiRetryCron(): void {
  if (aiRetryStarted) return;
  aiRetryStarted = true;

  const poll = () => {
    // Owner-held Instagram chats go back to Hermes an hour later; dynamic import like ai-retry-queue (ig-bridge pulls in a lot).
    void import("./ig-bridge").then((m) => m.returnIdleIgChats()).catch(() => undefined);
    void import("./ai-retry-queue").then((m) => m.returnIdleWaChats()).catch(() => undefined);
    drainAiRetryQueue()
      .then((result) => {
        jobOk("ai_retry_queue");
        if (result.attempted > 0) {
          logger.info(result, "AI retry queue tick finished");
        }
      })
      .catch((error) => {
        jobFailed("ai_retry_queue", error);
        logger.error({ err: error }, "AI retry queue poll failed unexpectedly");
      });
  };

  jobStarted("ai_retry_queue");
  const interval = setInterval(poll, AI_RETRY_INTERVAL_MS);
  interval.unref?.();
  setTimeout(poll, 30_000).unref?.();
  logger.info({ intervalMs: AI_RETRY_INTERVAL_MS }, "AI retry queue recovery scheduled");

  // Last line of defence: a guest message with no answer after two minutes (reply-watchdog.ts).
  const watch = () => void import("./reply-watchdog").then((m) => m.runReplyWatchdog()).catch(() => undefined);
  setInterval(watch, 60_000).unref?.();
  setTimeout(watch, 45_000).unref?.();
}
