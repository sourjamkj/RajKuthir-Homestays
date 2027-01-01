import app from "./app";
import { backfillChannelCommission } from "./lib/channel-commission";
import { logger } from "./lib/logger";
import { startCalendarCron } from "./lib/calendar-cron";
import { seedWifiFromPosterOnce } from "./lib/guest-info-repo";
import { startAiRetryCron, startInboxConvertCron, startNotificationsCron } from "./lib/notifications-cron";
import { ensureAiRetryQueueTable } from "./lib/ai-retry-queue";
import { startMailCron } from "./lib/mail-cron";
import { startCaretakerAlerts } from "./lib/caretaker-alerts";
import { startManagementPack } from "./lib/management-pack";
import { scheduleAirbnbBackfill, scheduleBookingComBackfill, scheduleGuestIdBackfill, scheduleOtaDocumentBackfill, scheduleRazorpayMailBackfill } from "./lib/mail-runner";
import { startBookPayCron } from "./lib/book-pay-cron";
import { ensureCashfreeTables } from "./lib/cashfree-migrate";
import { ensureGuestPaymentsTable } from "./lib/guest-payments-repo";
import { ensureBookPayTables } from "./lib/book-pay-migrate";
import { ensureBookingChargesTable } from "./lib/booking-charges-repo";
import { ensureBookingExtensionsTable } from "./lib/booking-extension-repo";
import { ensureStayChangesTable } from "./lib/stay-change-repo";
import { startReviewsCron } from "./lib/reviews-cron";
import { startKnowledgeCron } from "./lib/knowledge-cron";
import { startBookingHygiene } from "./lib/booking-dedupe";
import { startInvoiceEmails } from "./lib/invoices";
import { startInvoiceSelfCheck } from "./lib/invoice-selfcheck";
import { runSchemaCheck } from "./lib/schema-check";
import { ensureWaInboundTables } from "./lib/wa-webhook";
import { ensureIgTables } from "./lib/ig-repo";
import { startIgTokenCron } from "./lib/ig-token";
import { ensureOwnerAppTables } from "./lib/owner-devices";
import { ensureCaretakerMessagesTable } from "./lib/caretaker-messages";
import { ensureOwnerAlertsTable } from "./lib/owner-alerts";
import { ensureEnquiryTermsTable } from "./lib/enquiry-terms";
import { ensureCouponTables } from "./lib/coupons-repo";
import { ensureCollabTables } from "./lib/collab-repo";
import { ensureCollabNegotiationTables } from "./lib/collab-negotiate";
import { ensureEnquiryOffersTable } from "./lib/enquiry-offers";
import { ensureBookingEditsTable } from "./lib/booking-edits";
import { ensureRyanBookingUpdatesTable } from "./lib/booking-update-repo";
import { ensureEnquiryHoldColumn } from "./lib/enquiries-repo";
import { ensureFlowMigration } from "./lib/wa-flow-enquiry";
import { ensureGuestDocumentSlots } from "./lib/guest-id-slots";
import { ensureComplianceTables } from "./lib/compliance-repo";
import { applySalePlanOnce } from "./lib/rate-plan-sale-nov-2026";
import { ensureMcpTables } from "./lib/mcp-oauth";
import { startOwnerAlertWatch } from "./lib/owner-alerts-watch";
import { startOwnerSettingsRefresh } from "./lib/owner-settings";
import { startOpsWatch } from "./lib/ops-watch";
import { scrapeAndCategorizeGuestsToCrm } from "./lib/guest-crm-sync";
import { ensureGuestConsentColumns } from "./lib/guest-consent";
import { ensureCampaignTables, startCampaignCron } from "./lib/campaign-repo";
import { backfillChatIdsOnce, retryUnreadImages, saveRecentChatMedia } from "./lib/media-read";
import { clearReplacedRejectionsOnce, recheckPartyCoverageOnce } from "./lib/guest-onboarding-repo";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// Every enquiry query reads hold_expires_at, so the column exists before the first request.
await ensureEnquiryHoldColumn().catch((error) => logger.error({ err: error }, "Could not add enquiries.hold_expires_at"));
// Likewise every code check at checkout reads coupons.cafe_dinner.
await ensureCouponTables();

app.listen(port, (err) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening");

  // Keep the OTA calendars in sync automatically. This was wired up in
  // calendar-cron.ts but never actually started, so imports only ever ran
  // when someone manually clicked "Sync calendars" in the admin UI — if
  // that didn't happen regularly, feeds went stale and OTAs could double-book.
  // Started unconditionally (not gated on NODE_ENV) so it runs no matter
  // what env vars the hosting platform sets at runtime.
  startCalendarCron();

  // Queues and sends guest WhatsApp messages. Idle unless WhatsApp is
  // configured, and never sends unless WHATSAPP_ENABLED is explicitly true.
  startNotificationsCron();

  // Categorizes all WhatsApp, Instagram, and enquiry threads and auto-converts
  // only when `hermesAutoConvert` is switched ON (default OFF, unticked).
  startInboxConvertCron();

  // Durable recovery queue for failed/interrupted WhatsApp & Instagram AI turns.
  void ensureAiRetryQueueTable().catch((error) => logger.error({ err: error }, "Could not create AI retry queue table"));
  startAiRetryCron();

  // Reads OTA booking emails out of the configured mailboxes. Idle until a
  // mailbox is added in the admin screen, and skipped entirely when
  // MAIL_ENCRYPTION_KEY is unset, since the stored passwords cannot be
  // opened without it.
  startMailCron();

  // WhatsApp alerts to the caretaker (and the owner): new booking, the day
  // before check-in, the day before check-out. Manual queue until WHATSAPP_CARETAKER_TEMPLATE is set.
  startCaretakerAlerts();
  startManagementPack();

  // One-off: import every Booking.com email already in the mailbox (bookings,
  // guest names, cancellations). Skips itself once it has completed.
  scheduleBookingComBackfill();
  scheduleAirbnbBackfill();

  // One-off: file the PDFs (vouchers, statements) from OTA emails already in
  // the mailbox. New ones are filed by the mail sync as they arrive.
  scheduleOtaDocumentBackfill();

  // One-off: file guest ID emails the sync read while it was dropping Gmail
  // attachments. Deduplicated by file hash; skips itself once done.
  scheduleGuestIdBackfill();

  // One-off: read the last two weeks of Razorpay payment and refund emails,
  // each checked with Razorpay's API. Skips itself once done.
  scheduleRazorpayMailBackfill();

  // Releases unpaid Book & Pay holds and tells the guest. The dates free
  // themselves without it (holds are derived); this tidies and notifies.
  // Creates the Book & Pay tables if they are missing (additive, idempotent),
  // so online booking switches itself on with no hand-run SQL.
  // Cashfree tables reference payment_requests, so they come second.
  // The negotiation columns are added here too, not only on the first creator chat,
  // so the startup schema check below sees the finished table.
  // booking_extensions first and on its own: the email importer reads it, so a failure further down the chain must not skip it.
  const tablesReady = ensureBookingExtensionsTable()
    .catch((error) => logger.error({ err: error }, "Could not create booking_extensions"))
    .then(() => ensureBookPayTables())
    .then(ensureCashfreeTables)
    .then(ensureCouponTables)
    .then(ensureCollabTables)
    .then(ensureCollabNegotiationTables)
    .then(ensureGuestPaymentsTable)
    .then(ensureBookingChargesTable)
    .then(ensureStayChangesTable)
    .then(ensureGuestConsentColumns)
    .then(ensureCampaignTables)
    // Booking edit history: a trigger records every change to a booking, with who made it (Sourja, 21 Dec 2026).
    .then(ensureBookingEditsTable)
    .then(ensureRyanBookingUpdatesTable)
    .catch(() => false);
  startBookPayCron();
  // WhatsApp campaigns the owner started; idle unless WHATSAPP_CAMPAIGNS=on.
  void tablesReady.then(() => startCampaignCron());
  void tablesReady
    .then(() => backfillChannelCommission())
    .catch((error) => logger.error({ err: error }, "Could not fill in channel commission"));

  // WhatsApp inbound: creates wa_inbound_messages and wa_conversations
  // tables if missing. Additive, idempotent — like caretaker_alerts.
  void ensureWaInboundTables();
  // An empty Wi-Fi password in the Arrival pack is filled from the poster's QR, once ever.
  void seedWifiFromPosterOnce()
    .then((outcome) => logger.info({ outcome }, "Arrival pack Wi-Fi seed"))
    .catch((error) => logger.error({ err: error instanceof Error ? error.message : "unknown" }, "Could not fill the Arrival pack's Wi-Fi"));
  // IDs guests sent in the chat before chat ID filing existed: filed and checked once, a minute after start.
  setTimeout(() => void backfillChatIdsOnce(), 60_000);
  // Photos and voice notes guests send are copied before WhatsApp deletes them (7 days); IDs never are.
  const saveChatMedia = () =>
    void saveRecentChatMedia().catch((error) => logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Saving chat files failed"));
  setTimeout(saveChatMedia, 90_000);
  setInterval(saveChatMedia, 15 * 60_000);
  // Photos the reader's daily limit turned away are read and filed once there is room.
  setInterval(() => void retryUnreadImages().catch((error) => logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Reading held photos failed")), 15 * 60_000);
  // Stays marked verified with a guest's ID still missing wait on the guest again; once, and it sends nothing.
  setTimeout(() => void recheckPartyCoverageOnce(), 30_000);
  // Rejected IDs a newer accepted one has already replaced stop holding their stay back; once, and it sends nothing.
  setTimeout(() => void clearReplacedRejectionsOnce(), 20_000);
  // Categorize all historical guests across bookings, enquiries, KYC, WhatsApp & IG into the CRM.
  setTimeout(() => {
    void scrapeAndCategorizeGuestsToCrm().catch((error) => logger.warn({ err: error }, "Initial CRM guest scrape failed"));
  }, 12_000);
  setInterval(() => {
    void scrapeAndCategorizeGuestsToCrm().catch((error) => logger.warn({ err: error }, "Periodic CRM guest scrape failed"));
  }, 6 * 60 * 60 * 1000);
  // Instagram DM tables (ig_conversations, ig_messages): additive, idempotent.
  void ensureIgTables().catch((error) => logger.error({ err: error }, "Could not create Instagram tables"));
  startIgTokenCron();

  // Owner phone app and Settings console: creates owner_devices and
  // owner_audit if missing (additive), and loads the owner's settings, which
  // then refresh every minute. Until loaded, Railway values apply.
  void ensureOwnerAppTables();
  void ensureCaretakerMessagesTable();
  // Owner alerts: the app's alert list, phone pushes (Expo) and the owner
  // emails, per Settings. The watcher turns new activity (OTA bookings,
  // cancellations, ID uploads, WhatsApp drafts or failures) and the evening
  // check-in list into alerts, every two minutes.
  void ensureOwnerAlertsTable();
  // The owner's extra enquiry details (ages, note, agreed price): additive.
  void ensureEnquiryTermsTable();
  void ensureEnquiryOffersTable();
  // WhatsApp Flow enquiries: retry-safe submission id on enquiries (additive).
  void ensureFlowMigration().catch(() => undefined);
  // Which guest and side each uploaded ID file is: additive.
  void ensureGuestDocumentSlots();
  void ensureComplianceTables();
  void applySalePlanOnce();
  // The Claude connector's OAuth clients and tokens: additive.
  void ensureMcpTables();
  startOwnerAlertWatch();
  startOwnerSettingsRefresh();
  // Watches the database, the jobs above and the outbox; tells the owner once per incident.
  startOpsWatch();

  // Google reviews: queues review-request drafts for stays that just ended
  // and drafts replies to new reviews. Creates its tables (and the WhatsApp
  // outbox, if missing) at boot. Never posts or sends without the owner.
  startReviewsCron();
  startKnowledgeCron();

  // One guest, one stay, one booking: merges exact duplicates (and the ones
  // the owner named), and releases unpaid bookings back to enquiries once
  // their hold has passed. At boot, then hourly.
  startBookingHygiene();

  // Guest invoices: emailed at noon on check-out day for our own bookings
  // once fully paid. Creates its table at boot (additive).
  startInvoiceEmails();

  // Hourly test invoice + confirmation PDF; emails the owner when PDFs start
  // failing and when they recover. Status at /api/health/invoices.
  startInvoiceSelfCheck();

  // Says in the log whether the database still matches the Drizzle schema.
  // Four production 500s in one day came from that drift, each invisible until
  // one particular query ran; this turns the next one into a line at boot.
  //
  // Deliberately after listening, and deliberately not awaited: the site is
  // already serving by now, and a schema warning must never delay or prevent
  // a boot. runSchemaCheck resolves rather than rejects, and the catch is
  // belt and braces.
  void tablesReady.then(runSchemaCheck).catch((error) => {
    logger.error({ err: error }, "Schema check failed unexpectedly");
  });
});
