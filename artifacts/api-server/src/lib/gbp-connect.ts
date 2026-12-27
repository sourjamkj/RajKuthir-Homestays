import { eq } from "drizzle-orm";
import { appSettings, db } from "@workspace/db";

import { logger } from "./logger";
import { pickReviewLocation } from "./review-rules";
import { open, seal } from "./secret-box";
import { SITE_ORIGIN } from "./seo";

/**
 * The owner's one-time Google sign-in for the Business Profile API.
 *
 * The OAuth client id and secret live in Railway (GBP_CLIENT_ID,
 * GBP_CLIENT_SECRET). The refresh token Google hands back is sealed in
 * app_settings, so it is never shown, copied or pasted by anyone.
 */

const CONNECTION_KEY = "gbp.connection";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REDIRECT_URI = `${SITE_ORIGIN}/api/admin/google/callback`;
export const GBP_CONNECT_URL = `${SITE_ORIGIN}/api/admin/google/connect`;

export type GbpClient = { clientId: string; clientSecret: string };
export type GbpConnection = { refreshToken: string; accountId: string; locationId: string };

export function gbpClient(): GbpClient | null {
  const clientId = process.env["GBP_CLIENT_ID"]?.trim();
  const clientSecret = process.env["GBP_CLIENT_SECRET"]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export async function loadGbpConnection(): Promise<GbpConnection | null> {
  const [row] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, CONNECTION_KEY));
  if (!row?.value) return null;
  try {
    return JSON.parse(open(row.value)) as GbpConnection;
  } catch (error) {
    // A changed MAIL_ENCRYPTION_KEY must read as "not connected", not take the reviews screen down.
    logger.error({ err: error instanceof Error ? error.message : "unknown" }, "Stored Google sign-in could not be opened");
    return null;
  }
}

export function gbpConsentUrl(client: GbpClient, state: string): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/business.manage",
    // offline + consent: without both, Google may leave the refresh token out.
    access_type: "offline",
    prompt: "consent select_account",
    state,
  }).toString();
  return url.toString();
}

export async function googleToken(client: GbpClient, grant: Record<string, string>) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...grant }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
  };
  if (!response.ok || !body.access_token) {
    throw new Error(`Google sign-in failed: ${body.error ?? `HTTP ${response.status}`}`);
  }
  return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresIn: body.expires_in ?? 3600 };
}

async function googleGet<T>(url: string, accessToken: string): Promise<T> {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(20_000) });
  const body = (await response.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(`Google: ${body.error?.message ?? `HTTP ${response.status}`}`);
  return body;
}

/** Swaps Google's one-time code for a lasting sign-in, finds the listing, and stores both sealed. */
export async function completeGbpConnect(client: GbpClient, code: string): Promise<void> {
  const token = await googleToken(client, { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI });
  if (!token.refreshToken) throw new Error("Google did not give a lasting sign-in. Open the connect link again.");

  // shortcut: first page only of accounts and locations, page through if the owner ever manages more than 100 listings.
  const { accounts = [] } = await googleGet<{ accounts?: Array<{ name: string }> }>(
    "https://mybusinessaccountmanagement.googleapis.com/v1/accounts",
    token.accessToken,
  );
  const listings: Array<{ account: string; location: string; title: string }> = [];
  for (const account of accounts) {
    const { locations = [] } = await googleGet<{ locations?: Array<{ name: string; title?: string }> }>(
      `https://mybusinessbusinessinformation.googleapis.com/v1/${account.name}/locations?readMask=name,title&pageSize=100`,
      token.accessToken,
    );
    listings.push(...locations.map((location) => ({ account: account.name, location: location.name, title: location.title ?? "" })));
  }
  const listing = pickReviewLocation(listings);
  if (!listing) throw new Error("That Google account does not manage the Raj Kuthir listing. Open the connect link again and choose the account that does.");

  const connection: GbpConnection = {
    refreshToken: token.refreshToken,
    accountId: listing.account.replace(/^accounts\//, ""),
    locationId: listing.location.replace(/^locations\//, ""),
  };
  const value = seal(JSON.stringify(connection));
  await db
    .insert(appSettings)
    .values({ key: CONNECTION_KEY, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
}
