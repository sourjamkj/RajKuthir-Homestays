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
type Nudgeable = { id: string; status: string; kind?: string; reviewBy?: string; nudgedAt?: string };

/** Entries worth one Telegram prompt: new mined suggestions, and approved facts due for review within 14 days (re-asked after 7). */
export function pickNudges<T extends Nudgeable>(entries: T[], now: Date, cap = 5): T[] {
  const t = now.getTime();
  return entries.filter((e) =>
    (e.status === "pending" && e.kind === "mined" && !e.nudgedAt) ||
    (e.status === "approved" && !!e.reviewBy && Date.parse(e.reviewBy) - t <= 14 * DAY_MS && (!e.nudgedAt || t - Date.parse(e.nudgedAt) >= 7 * DAY_MS)),
  ).slice(0, cap);
}
