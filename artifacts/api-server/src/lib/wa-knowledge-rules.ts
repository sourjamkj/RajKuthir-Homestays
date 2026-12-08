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
