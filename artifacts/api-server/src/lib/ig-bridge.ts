/**
 * Hermes answers Instagram DMs through its api_server (OpenAI-style, stateless). Off unless BOTH console
 * switches (`instagram`, `hermesInstagram`) are on and HERMES_API_URL / HERMES_API_KEY are set.
 * Logs carry a short hash of the sender, never message text.
 */

import { createHash } from "node:crypto";
import { logger } from "./logger";
import { buildChat, composeReply, igNeedsOwnerHandoff, needsIntro, IG_SYSTEM_PROMPT, MAX_SENDS_PER_HOUR } from "./ig-bridge-rules";
import { igHandoffContext, ticketForChannel } from "./handoff-repo";
import { handoffTelegramBody, looksLikeCollab, profilesIn } from "./handoff-rules";
import { withinReplyWindow } from "./ig-rules";
import { sendIgText, igConnected } from "./ig-client";
import { getIgBotContext, listIgMessages, recordBotReplyIg } from "./ig-repo";
import { notifyOwner } from "./owner-alerts";
import { hermesInstagramOn, instagramOn } from "./owner-settings-state";

const HERMES_TIMEOUT_MS = 90_000;
// shortcut: in-memory, single instance; a second instance could answer one burst twice. Add a DB lock if the API ever scales out.
const busy = new Set<string>();

const tag = (igsid: string) => createHash("sha256").update(igsid).digest("hex").slice(0, 12);

async function askHermes(chat: { role: string; content: string }[]): Promise<string | null> {
  const base = process.env["HERMES_API_URL"]?.trim();
  const key = process.env["HERMES_API_KEY"]?.trim();
  if (!base || !key) return null;
  const response = await fetch(`${base.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "hermes-agent", stream: false, messages: [{ role: "system", content: IG_SYSTEM_PROMPT }, ...chat] }),
    signal: AbortSignal.timeout(HERMES_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Hermes HTTP ${response.status}`);
  const body = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
  const text = body.choices?.[0]?.message?.content;
  return typeof text === "string" ? text : null;
}

async function notifyIgHandoff(igsid: string, reason: "handoff" | "error"): Promise<void> {
  const [ctx, code] = await Promise.all([
    igHandoffContext(igsid).catch(() => ({ label: `Instagram: account ending ${igsid.slice(-4)}`, questions: [] as string[], attachments: 0 })),
    ticketForChannel("instagram", igsid).catch(() => null),
  ]);
  const collab = looksLikeCollab(ctx.questions) ? { profiles: profilesIn(ctx.questions), attachments: ctx.attachments } : undefined;
  const title = reason === "error" ? "Instagram assistant couldn't reply" : collab ? "Collab request on Instagram" : "Instagram guest wants host";
  const body = code
    ? handoffTelegramBody({ channel: "instagram", guestLabel: ctx.label, firstName: null, stay: null, questions: ctx.questions, code, collab })
    : "Open the console to answer it yourself.";
  const dedupeKey = `ig-handoff:${igsid}:${new Date().toISOString().slice(0, 13)}`;
  await notifyOwner({ event: "guest_wants_host", title, body, dedupeKey, href: "/admin/instagram", email: { subject: title, text: body } }).catch(
    () => undefined,
  );
}

/** Answers the guest's newest text DM, once. Never throws; every failure is an owner alert, not a retry loop. */
export async function maybeAutoReply(igsid: string): Promise<void> {
  if (!instagramOn() || !hermesInstagramOn() || !igConnected() || busy.has(igsid)) return;
  busy.add(igsid);
  const who = tag(igsid);
  try {
    const ctx = await getIgBotContext(igsid);
    if (!ctx || ctx.state !== "bot" || !withinReplyWindow(ctx.lastInboundAt)) return;
    if (ctx.sentLastHour >= MAX_SENDS_PER_HOUR) {
      logger.warn({ who }, "Instagram auto-reply paused: send cap reached");
      return;
    }
    const chat = buildChat(await listIgMessages(igsid, 30));
    if (!chat) return; // already answered, or an attachment
    const guestTexts = chat.filter((m) => m.role === "user").map((m) => m.content);
    const text = await askHermes(chat);
    const pieces = text ? composeReply(text, needsIntro(ctx.introSentAt, ctx.previousAt)) : [];
    if (!pieces.length) {
      logger.warn({ who }, "Instagram auto-reply: Hermes gave nothing usable");
      await notifyIgHandoff(igsid, "error");
      return;
    }
    const intro = needsIntro(ctx.introSentAt, ctx.previousAt);
    for (const [i, piece] of pieces.entries()) {
      const sent = await sendIgText(igsid, piece);
      if (!sent.ok) {
        logger.warn({ who, error: sent.error }, "Instagram auto-reply send failed");
        await notifyIgHandoff(igsid, "error");
        return;
      }
      await recordBotReplyIg(igsid, sent.mid, piece, intro && i === 0);
    }
    logger.info({ who, pieces: pieces.length, intro }, "Instagram auto-reply sent");
    if (igNeedsOwnerHandoff(guestTexts, text)) {
      await notifyIgHandoff(igsid, "handoff");
    }
  } catch (error) {
    logger.error({ who, err: error instanceof Error ? error.message : "unknown" }, "Instagram auto-reply failed");
    await notifyIgHandoff(igsid, "error");
  } finally {
    busy.delete(igsid);
  }
}
