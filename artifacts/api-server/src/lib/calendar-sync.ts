import { logger } from "./logger";
import { fetchFeed, parseIcs, type ImportSource } from "./ics-utils";
import { currentReleases, replaceSourceEvents } from "./calendar-repo";
import { isReleased, stuckAfterRelease } from "./calendar-release-rules.ts";
import { notifyOwner } from "./owner-alerts";
import { reconcileAssumedCheckouts } from "./ledger-repo";
import { getFeedUrls } from "./settings-repo";

export const SOURCE_DEFINITIONS: Array<{
  key: ImportSource;
  label: string;
}> = [
  { key: "bookingCom", label: "Booking.com" },
  { key: "airbnb", label: "Airbnb" },
  { key: "makeMyTrip", label: "MakeMyTrip" },
];

/**
 * Fallback feed URLs from the environment. The owner-editable values saved
 * from the admin dashboard take precedence over these — see runSync.
 */
const ENV_FEED_URLS: Record<ImportSource, string | undefined> = {
  bookingCom: process.env.RAJ_KUTHIR_BOOKING_ICAL_URL,
  airbnb: process.env.RAJ_KUTHIR_AIRBNB_ICAL_URL,
  makeMyTrip: process.env.RAJ_KUTHIR_MAKEMYTRIP_ICAL_URL,
};

export type SyncSourceStatus = {
  source: ImportSource;
  label: string;
  status: "connected" | "missing" | "error";
  eventCount: number;
  message: string;
  lastSyncedAt: string | null;
};

export type CalendarSyncResult = {
  syncedAt: string;
  totalEvents: number;
  sources: SyncSourceStatus[];
};

let activeSync: Promise<CalendarSyncResult> | null = null;

/**
 * Last completed sync, kept in memory so the admin dashboard can show
 * per-source status on load without forcing a fresh round-trip to every OTA.
 * Resets on restart, which is fine — the cron runs 10s after boot.
 */
let lastSyncResult: CalendarSyncResult | null = null;

export function getLastSyncResult(): CalendarSyncResult | null {
  return lastSyncResult;
}

/** True while a sync is in flight, so the UI can show it as running. */
export function isSyncInFlight(): boolean {
  return activeSync !== null;
}

async function runSync(
  overrides: Partial<Record<ImportSource, string | null | undefined>>,
): Promise<CalendarSyncResult> {
  const syncedAt = new Date().toISOString();
  const sources: SyncSourceStatus[] = [];
  let totalEvents = 0;

  // Owner-saved URLs win over environment variables. A DB failure here must
  // not take the whole sync down — fall back to the environment.
  const stored = await getFeedUrls().catch((error) => {
    logger.warn({ err: error }, "Could not read saved feed URLs");
    return null;
  });

  const releases = await currentReleases();
  for (const definition of SOURCE_DEFINITIONS) {
    const url =
      overrides[definition.key] ||
      stored?.[definition.key] ||
      ENV_FEED_URLS[definition.key];

    if (!url) {
      sources.push({
        source: definition.key,
        label: definition.label,
        status: "missing",
        eventCount: 0,
        message: "Add an iCal feed URL to connect this source.",
        lastSyncedAt: null,
      });
      continue;
    }

    try {
      // Nights the owner has just freed: the OTA's copy of the old block is ignored
      // until the OTA has reopened them (calendar-release-rules.ts).
      const parsed = parseIcs(await fetchFeed(url), definition.key);
      const events = parsed.filter((event) => !isReleased(event, releases));
      // Freed nights the OTA still shows blocked: only its extranet can reopen them, so tell the owner once.
      for (const { release } of stuckAfterRelease(parsed.map((e) => ({ ...e, source: definition.key })), releases, new Date())) {
        await notifyOwner({
          event: "ota_booking",
          title: `${definition.label} still shows freed dates blocked`,
          body: `${release.startDate} to ${release.endDate} were freed here, but ${definition.label} still blocks them. It does not reopen them by itself: open them in the ${definition.label} extranet. Until then they are ignored here; from ${release.until.slice(0, 16).replace("T", " ")} UTC they will block the other channels again.`,
          href: "/admin",
          dedupeKey: `ota-stuck:${definition.key}:${release.until}`,
        }).catch(() => undefined);
      }
      const count = await replaceSourceEvents(definition.key, events);
      totalEvents += count;
      sources.push({
        source: definition.key,
        label: definition.label,
        status: "connected",
        eventCount: count,
        message: count
          ? "Feed synced and saved."
          : "Feed connected; no blocked dates found.",
        lastSyncedAt: syncedAt,
      });
      logger.info(
        { source: definition.key, eventCount: count },
        "Calendar feed synced",
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unable to read this feed.";
      sources.push({
        source: definition.key,
        label: definition.label,
        status: "error",
        eventCount: 0,
        message,
        lastSyncedAt: null,
      });
      logger.warn(
        { source: definition.key, err: message },
        "Calendar feed sync failed",
      );
    }
  }

  // Booking.com bookings first seen in a notice email had to guess their
  // check-out; the feed now knows it.
  await reconcileAssumedCheckouts("bookingCom").catch((error) => {
    logger.warn({ err: error instanceof Error ? error.message : error }, "Could not reconcile Booking.com check-outs");
  });

  const result = { syncedAt, totalEvents, sources };
  lastSyncResult = result;
  return result;
}

export function syncCalendarSources(
  overrides: Partial<Record<ImportSource, string | null | undefined>> = {},
): Promise<CalendarSyncResult> {
  if (!activeSync) {
    activeSync = runSync(overrides).finally(() => {
      activeSync = null;
    });
  }

  return activeSync;
}