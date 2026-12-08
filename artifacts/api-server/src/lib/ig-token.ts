/**
 * Keeps the Instagram access token alive. A token lasts 60 days; Meta extends it when refreshed (token must be
 * at least 24 h old). The refreshed token is sealed in the database; it is used only while the environment token
 * is the one it was refreshed from, so a token the owner sets later in Railway always wins.
 * Failures alert the owner (no token in any log or alert).
 */

import { createHash } from "node:crypto";
import { logger } from "./logger";
import { activeToken, setRefreshedToken } from "./ig-client";
import { getIgTokenRow, saveIgTokenRow } from "./ig-repo";
import { expiresSoon, formatMetaTokenError, isUnifiedLoginToken, parseRefresh, refreshDue, shouldAlertTokenFailure, unifiedVerifyUrl } from "./ig-token-rules";
import { encryptionAvailable, open, seal } from "./secret-box";
import { notifyOwner } from "./owner-alerts";

const DAY = 24 * 60 * 60 * 1000;
// shortcut: in-memory, resets on deploy; a token that is merely under 24 h old fails once or twice, so alert only on a repeat.
let failures = 0;
const hashOf = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16);
const envToken = () => process.env["INSTAGRAM_ACCESS_TOKEN"]?.trim() ?? "";

const alert = (title: string, body: string) => notifyOwner({ event: "instagram_dm", title, body }).catch(() => undefined);

/** Loads the refreshed token if it descends from the current environment token. */
async function loadRefreshed(): Promise<void> {
  const env = envToken();
  const row = env && encryptionAvailable() ? await getIgTokenRow() : null;
  if (!row || row.envHash !== hashOf(env) || row.expiresAt.getTime() < Date.now()) return setRefreshedToken(null);
  try {
    setRefreshedToken(open(row.sealed));
  } catch {
    setRefreshedToken(null);
  }
}

export async function refreshIgTokenIfDue(
  fetchFn: typeof fetch = fetch,
  alertFn: (title: string, body: string) => Promise<unknown> = alert,
): Promise<void> {
  const env = envToken();
  if (!env) return;
  if (isUnifiedLoginToken(env)) {
    setRefreshedToken(null);
    try {
      const response = await fetchFn(unifiedVerifyUrl(process.env["INSTAGRAM_ACCOUNT_ID"]), {
        headers: { Authorization: `Bearer ${env}` },
        signal: AbortSignal.timeout(15_000),
      });
      const body = (await response.json().catch(() => null)) as { error?: { message?: unknown; code?: unknown } } | null;
      if (!response.ok) throw new Error(`Meta rejected the Unified Login token (${formatMetaTokenError(response.status, body, env)})`);
      failures = 0;
      logger.info("Instagram Unified Login token verified");
    } catch (error) {
      failures += 1;
      logger.error({ err: error instanceof Error ? error.message : "unknown" }, "Instagram token verification failed");
      if (shouldAlertTokenFailure(failures)) {
        await alertFn("Instagram token verification failed", "Check or regenerate the Instagram token in Meta and update Railway.");
      }
    }
    return;
  }
  await loadRefreshed();
  const row = await getIgTokenRow();
  const sameLineage = row?.envHash === hashOf(env);
  if (sameLineage && !refreshDue(row.refreshedAt) && !expiresSoon(row.expiresAt)) return;
  if (!encryptionAvailable()) {
    logger.warn("Instagram token refresh skipped: MAIL_ENCRYPTION_KEY is not usable");
    await alertFn("Instagram token cannot refresh", "Open the console; the Instagram token needs attention.");
    return;
  }
  try {
    const token = activeToken() ?? env;
    const response = await fetchFn(
      `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(token)}`,
      { signal: AbortSignal.timeout(15_000) },
    );
    const body = (await response.json().catch(() => null)) as { error?: { message?: unknown; code?: unknown } } | null;
    const parsed = response.ok ? parseRefresh(body) : null;
    if (!parsed) throw new Error(`Meta refused the refresh (${formatMetaTokenError(response.status, body, token)})`);
    failures = 0;
    await saveIgTokenRow(seal(parsed.token), hashOf(env), parsed.expiresAt);
    setRefreshedToken(parsed.token);
    logger.info({ expiresAt: parsed.expiresAt.toISOString() }, "Instagram token refreshed");
  } catch (error) {
    failures += 1;
    logger.error({ err: error instanceof Error ? error.message : "unknown" }, "Instagram token refresh failed");
    if (shouldAlertTokenFailure(failures, row?.expiresAt ?? null)) {
      await alertFn("Instagram token refresh failed", "Generate a new Instagram token in Meta and set it in Railway soon.");
    }
  }
}

/** Boot, then daily. Same shape as the other crons: unref'd timers, every error logged and swallowed. */
export function startIgTokenCron(): void {
  const run = () => void refreshIgTokenIfDue().catch((error) => logger.error({ err: error }, "Instagram token check failed"));
  setTimeout(run, 2 * 60_000).unref?.();
  setInterval(run, DAY).unref?.();
}
