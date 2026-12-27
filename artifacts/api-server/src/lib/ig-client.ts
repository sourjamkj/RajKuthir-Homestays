/**
 * Transport for sending Instagram DMs and Book & Pay button cards.
 *
 * Environment: INSTAGRAM_ACCESS_TOKEN, INSTAGRAM_ACCOUNT_ID.
 */

import { IG_API_VERSION, igGraphHost, isUnifiedLoginToken } from "./ig-token-rules.ts";
import { graphUsername, parsePublicStats, PUBLIC_POSTS, publicStatsFailure, type CreatorLookup } from "./collab-cmo-rules.ts";

const TIMEOUT_MS = 10_000;
const SAFE_ORIGIN = "https://rajkuthirhomestays.casa/";

export type IgSendResult = { ok: true; mid: string } | { ok: false; error: string };

// A refreshed token (ig-token.ts) replaces the one in the environment until the owner sets a new one.
let refreshed: string | null = null;
export const setRefreshedToken = (token: string | null): void => {
  refreshed = token;
};
export const activeToken = (): string | undefined => refreshed ?? process.env["INSTAGRAM_ACCESS_TOKEN"]?.trim();

export const igConnected = (): boolean => Boolean(activeToken() && process.env["INSTAGRAM_ACCOUNT_ID"]?.trim());

async function postIgMessage(message: Record<string, unknown>, igsid: string, fetchFn: typeof fetch = fetch): Promise<IgSendResult> {
  const token = activeToken();
  const accountId = process.env["INSTAGRAM_ACCOUNT_ID"]?.trim();
  if (!token || !accountId) return { ok: false, error: "Instagram is not connected" };
  try {
    const response = await fetchFn(`${igGraphHost(token)}/${IG_API_VERSION}/${accountId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: { id: igsid }, message }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => ({}))) as {
      message_id?: unknown;
      error?: { message?: unknown };
    };
    if (!response.ok) {
      const detail = typeof body.error?.message === "string" ? body.error.message.split(token).join("[redacted]").slice(0, 200) : `HTTP ${response.status}`;
      return { ok: false, error: `Instagram rejected the message: ${detail}` };
    }
    if (typeof body.message_id !== "string" || !body.message_id) return { ok: false, error: "Instagram returned no message id." };
    return { ok: true, mid: body.message_id };
  } catch {
    return { ok: false, error: "Could not reach Instagram." };
  }
}

/** One text DM. No retries: a failed send is re-triggered by the owner, as with WhatsApp. */
export function sendIgText(igsid: string, text: string, fetchFn: typeof fetch = fetch): Promise<IgSendResult> {
  return postIgMessage({ text }, igsid, fetchFn);
}

/** Instagram Generic Template CTA button card, restricted strictly to rajkuthirhomestays.casa URLs. */
export async function sendIgButtonCard(
  igsid: string,
  input: { title: string; subtitle: string; url: string; buttonTitle: string },
  fetchFn: typeof fetch = fetch,
): Promise<IgSendResult> {
  if (!input.url.startsWith(SAFE_ORIGIN)) return { ok: false, error: "Refused unsafe button URL." };
  return postIgMessage(
    {
      attachment: {
        type: "template",
        payload: {
          template_type: "generic",
          elements: [
            {
              title: input.title.slice(0, 80),
              subtitle: input.subtitle.slice(0, 80),
              default_action: { type: "web_url", url: input.url },
              buttons: [{ type: "web_url", url: input.url, title: input.buttonTitle.slice(0, 20) }],
            },
          ],
        },
      },
    },
    igsid,
    fetchFn,
  );
}

/** Fetches historical Instagram DM threads via Graph Conversations API (EAA / Unified Login tokens supported). */
export async function fetchIgConversationsPage(
  input: { limit?: number; after?: string | null } = {},
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true; payload: unknown } | { ok: false; error: string }> {
  const token = activeToken();
  const accountId = process.env["INSTAGRAM_ACCOUNT_ID"]?.trim();
  if (!token || !accountId) return { ok: false, error: "Instagram is not connected" };
  const params = new URLSearchParams({
    platform: "instagram",
    limit: String(Math.max(1, Math.min(25, input.limit ?? 20))),
    fields: "id,updated_time,participants,messages.limit(20){id,created_time,from,to,message,attachments}",
  });
  if (input.after) params.set("after", input.after);
  try {
    const url = `${igGraphHost(token)}/${IG_API_VERSION}/${accountId}/conversations?${params.toString()}`;
    const response = await fetchFn(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await response.json().catch(() => ({}))) as { error?: { message?: unknown } };
    if (!response.ok) {
      const detail = typeof body.error?.message === "string" ? body.error.message.split(token).join("[redacted]").slice(0, 200) : `HTTP ${response.status}`;
      return { ok: false, error: `Instagram conversations sync failed: ${detail}` };
    }
    return { ok: true, payload: body };
  } catch {
    return { ok: false, error: "Could not reach Instagram conversations API." };
  }
}

/**
 * Public profile numbers for a creator (Meta's Business Discovery, on the Facebook Graph host; free, read-only).
 * Never throws: without numbers it says why. Captions are only matched against patterns, never returned.
 */
export async function fetchCreatorPublicStats(handle: string, fetchFn: typeof fetch = fetch): Promise<CreatorLookup> {
  const none = (reason: string): CreatorLookup => ({ stats: null, reason });
  const token = activeToken();
  const accountId = process.env["INSTAGRAM_ACCOUNT_ID"]?.trim();
  const username = graphUsername(handle);
  if (!token || !accountId) return none("Instagram isn't connected on the site");
  if (!username) return none("This isn't a valid Instagram name");
  if (!isUnifiedLoginToken(token)) return none("The site's Instagram sign-in is a kind that can't look up other accounts");
  const fields = `business_discovery.username(${username}){followers_count,follows_count,media.limit(${PUBLIC_POSTS}){caption,like_count,comments_count,view_count}}`;
  try {
    const response = await fetchFn(
      `${igGraphHost(token)}/${IG_API_VERSION}/${accountId}?fields=${encodeURIComponent(fields)}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT_MS) },
    );
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) return none(publicStatsFailure(response.status, body));
    const stats = parsePublicStats(body);
    return stats ? { stats, reason: null } : none("Meta answered without any numbers");
  } catch {
    return none("Meta didn't answer in time");
  }
}
