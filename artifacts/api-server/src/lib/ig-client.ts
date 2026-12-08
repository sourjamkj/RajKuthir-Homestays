/**
 * Transport for sending one Instagram DM. Used only for owner-typed replies; nothing sends automatically.
 *
 * Environment: INSTAGRAM_ACCESS_TOKEN, INSTAGRAM_ACCOUNT_ID.
 */

// Check Meta's current Graph API version on build day; change it here only.
const IG_API_VERSION = "v25.0";
const TIMEOUT_MS = 10_000;

export type IgSendResult = { ok: true; mid: string } | { ok: false; error: string };

// A refreshed token (ig-token.ts) replaces the one in the environment until the owner sets a new one.
let refreshed: string | null = null;
export const setRefreshedToken = (token: string | null): void => {
  refreshed = token;
};
export const activeToken = (): string | undefined => refreshed ?? process.env["INSTAGRAM_ACCESS_TOKEN"]?.trim();

export const igConnected = (): boolean => Boolean(activeToken() && process.env["INSTAGRAM_ACCOUNT_ID"]?.trim());

/** One text DM. No retries: a failed send is re-triggered by the owner, as with WhatsApp. */
export async function sendIgText(igsid: string, text: string, fetchFn: typeof fetch = fetch): Promise<IgSendResult> {
  const token = activeToken();
  const accountId = process.env["INSTAGRAM_ACCOUNT_ID"]?.trim();
  if (!token || !accountId) return { ok: false, error: "Instagram is not connected" };
  try {
    const response = await fetchFn(`https://graph.instagram.com/${IG_API_VERSION}/${accountId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ recipient: { id: igsid }, message: { text } }),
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
