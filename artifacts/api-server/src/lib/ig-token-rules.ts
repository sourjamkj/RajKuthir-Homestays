/** Pure rules for keeping the 60-day Instagram token alive (no database, network or logger). */

const DAY_MS = 24 * 60 * 60 * 1000;
export const IG_API_VERSION = "v25.0";
export const REFRESH_EVERY_DAYS = 7;
export const WARN_BEFORE_DAYS = 10;

/** Meta Unified Login issues EAA... tokens routed via graph.facebook.com rather than graph.instagram.com. */
export const isUnifiedLoginToken = (token: string): boolean => token.trim().startsWith("EAA");

export const igGraphHost = (token: string): string =>
  isUnifiedLoginToken(token) ? "https://graph.facebook.com" : "https://graph.instagram.com";

export const unifiedVerifyUrl = (accountId: string | undefined): string => {
  const id = accountId?.trim();
  return `https://graph.facebook.com/${IG_API_VERSION}/${id ? `${id}?fields=id` : "me?fields=id"}`;
};

export const formatMetaTokenError = (
  status: number,
  body: { error?: { message?: unknown; code?: unknown } } | null,
  token: string,
): string => {
  const detail = typeof body?.error?.message === "string" ? body.error.message.split(token).join("[redacted]").slice(0, 160) : "no detail";
  return `HTTP ${status}, code ${String(body?.error?.code ?? "?")}: ${detail}`;
};

export const shouldAlertTokenFailure = (failures: number, expiresAt: Date | null = null, now: Date = new Date()): boolean =>
  failures >= 3 || expiresSoon(expiresAt, now);

/** A refresh needs a token at least 24 h old; we refresh weekly so 60 days is never close. */
export const refreshDue = (refreshedAt: Date | null, now: Date = new Date()): boolean =>
  refreshedAt === null || now.getTime() - refreshedAt.getTime() >= REFRESH_EVERY_DAYS * DAY_MS;

export const expiresSoon = (expiresAt: Date | null, now: Date = new Date()): boolean =>
  expiresAt !== null && expiresAt.getTime() - now.getTime() < WARN_BEFORE_DAYS * DAY_MS;

/** Meta's answer {access_token, expires_in (seconds)} or null if it is not usable. */
export function parseRefresh(body: unknown, now: Date = new Date()): { token: string; expiresAt: Date } | null {
  const b = body as { access_token?: unknown; expires_in?: unknown } | null;
  if (typeof b?.access_token !== "string" || !b.access_token || typeof b.expires_in !== "number" || !(b.expires_in > 0)) return null;
  return { token: b.access_token, expiresAt: new Date(now.getTime() + b.expires_in * 1000) };
}
