/**
 * Knowledge candidate IDs include stable, human-readable seeded IDs and UUIDs
 * generated for owner-submitted candidates. Keep this deliberately narrow:
 * IDs are a single URL path segment made only of ASCII letters, digits,
 * underscores and hyphens.
 */
export function isValidKnowledgeCandidateId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(value);
}

export const REVIEW_DAYS = 180;

export function reviewByFrom(approvedAt: string): string {
  return new Date(Date.parse(approvedAt) + REVIEW_DAYS * 86_400_000).toISOString();
}

/** A fact with no reviewBy (approved before expiry existed) never expires. */
export function isStale(entry: { reviewBy?: string }, now: Date): boolean {
  return !!entry.reviewBy && Date.parse(entry.reviewBy) <= now.getTime();
}

const DAY_MS = 86_400_000;
export const REMIND_EVERY_MS = 3 * 3_600_000;
export const MAX_REMINDERS = 8; // 8 x 3 h = 24 h, then quiet; asked again after 7 days if still open
type Nudgeable = { id: string; status: string; kind?: string; reviewBy?: string; nudgedAt?: string; nudgeCount?: number };

/** Entries worth a Telegram prompt now: unreviewed mined suggestions and approved facts due for review within 14 days. */
export function pickNudges<T extends Nudgeable>(entries: T[], now: Date, cap = 5): T[] {
  const t = now.getTime();
  const open = (e: T) => (e.status === "pending" && e.kind === "mined") ||
    (e.status === "approved" && !!e.reviewBy && Date.parse(e.reviewBy) - t <= 14 * DAY_MS);
  const due = (e: T) => {
    if (!e.nudgedAt) return true;
    const since = t - Date.parse(e.nudgedAt);
    return since >= 7 * DAY_MS || ((e.nudgeCount ?? 1) < MAX_REMINDERS && since >= REMIND_EVERY_MS);
  };
  return entries.filter((e) => open(e) && due(e)).slice(0, cap);
}

/** Overnight (11 pm to 7 am IST) Telegram prompts wait for the morning. */
export function isQuietHourIST(now: Date): boolean {
  const h = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) / 60 % 24;
  return h >= 23 || h < 7;
}
