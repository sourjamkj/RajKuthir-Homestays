/**
 * Hermes answers Instagram DMs through its api_server (OpenAI-style, stateless). Off unless BOTH console
 * switches (`instagram`, `hermesInstagram`) are on and HERMES_API_URL / HERMES_API_KEY are set.
 * Routes strictly to NVIDIA Nemotron (`ig-nemotron`) by default; calls Claude API (`hermes-agent`)
 * ONLY when the `hermesInstagramClaudeFailover` toggle is switched on and Nemotron fails.
 * With `hermesInstagramShared` on, `ig-hermes` lets Hermes route each turn as on WhatsApp, with Claude as the backup.
 * Logs carry a short hash of the sender, never message text.
 */

import { createHash } from "node:crypto";
import { logger } from "./logger";
import {
  buildChat,
  composeReply,
  COLLAB_INTRO,
  extractIgActionLink,
  igCollabEngineRuns,
  igCollabRouteNote,
  igNeedsOwnerHandoff,
  igSharedPrompt,
  igSystemPromptWithFacts,
  MAX_SENDS_PER_HOUR,
  needsIntro,
  ownerReelInsight,
  selectIgModelOrder,
  settleWaitMs,
  HANDBACK_HISTORY_MAX,
  HISTORY_MAX,
  type IgChatRow,
  type IgAnsweredBy,
  type IgModelAlias,
} from "./ig-bridge-rules";
import { checkKnowledgeSoon } from "./knowledge-cron";
import { igHandoffContext, ticketForChannel } from "./handoff-repo";
import { handoffTelegramBody, looksLikeCollab, profilesIn } from "./handoff-rules";
import { withinReplyWindow, type IgEvent } from "./ig-rules";
import { sendIgButtonCard, sendIgText, igConnected } from "./ig-client";
import { getIgBotContext, listIgMessages, markIgBotSending, recordBotReplyIg, returnIdleIgChatsToBot, setIgConversationState } from "./ig-repo";
import { analyzeConversationMedia } from "./ig-multimodal";
import { runCollabNegotiationStep, getCollabEntryState } from "./collab-negotiate";
import { instagramHandle, latestHostOffer } from "./collab-negotiation-rules";
import { recordCollabTrace } from "./collab-repo";
import { notifyOwner } from "./owner-alerts";
import {
  hermesCollabOfferOn,
  hermesCollabOn,
  hermesInstagramClaudeFailoverOn,
  hermesInstagramOn,
  hermesInstagramSharedOn,
  hermesCaseFileOn,
  hermesMay,
  instagramOn,
  recordNvidiaKeyReport,
} from "./owner-settings-state";
import { addKnowledgeCandidate, approvedKnowledgeText } from "./whatsapp-knowledge";
import { completeAiRetryByKey, enqueueAiRetry } from "./ai-retry-queue";
import { aiRetryDedupeKey } from "./ai-retry-rules";
import { igCaseFile } from "./guest-case-file";
import { HANDBACK_NOTE } from "./guest-case-file-rules";

const HERMES_TIMEOUT_MS = 120_000;
// shortcut: in-memory, single instance; a second instance could answer one burst twice. Add a DB lock if the API ever scales out.
const busy = new Set<string>();
// Chats that got a message while their reply was being worked on: answered again once it is done.
const again = new Set<string>();

const tag = (igsid: string) => createHash("sha256").update(igsid).digest("hex").slice(0, 12);

/** Instagram ids whose inbound Reels are treated as owner strategy input, never guest auto-replies.
 * Dormant unless INSTAGRAM_OWNER_IGSIDS is set. */
function ownerIgIds(): Set<string> {
  const raw = process.env["INSTAGRAM_OWNER_IGSIDS"]?.trim();
  if (!raw) return new Set();
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

/** The reply, and which model wrote it ("nvidia" | "gemini" | "claude"; Hermes reports it for the shared engine, else the alias decides). */
async function askHermes(
  chat: { role: string; content: string }[],
  systemPrompt: string,
  model: IgModelAlias,
  chatKey: string,
): Promise<{ text: string | null; answeredBy: IgAnsweredBy; tokensIn?: number; tokensOut?: number }> {
  const base = process.env["HERMES_API_URL"]?.trim();
  const key = process.env["HERMES_API_KEY"]?.trim();
  const byAlias: IgAnsweredBy = model === "ig-nemotron" ? "nvidia" : "claude";
  if (!base || !key) return { text: null, answeredBy: byAlias };
  const response = await fetch(`${base.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    // The session key lets Hermes keep a chat on Claude once it moved there, exactly as on WhatsApp.
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Hermes-Session-Key": `ig-${chatKey}` },
    body: JSON.stringify({ model, stream: false, messages: [{ role: "system", content: systemPrompt }, ...chat] }),
    signal: AbortSignal.timeout(HERMES_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Hermes HTTP ${response.status} (${model})`);
  const body = (await response.json()) as { choices?: { message?: { content?: unknown } }[]; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } };
  const text = body.choices?.[0]?.message?.content;
  const reported = response.headers.get("x-rk-answered-by");
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  return {
    text: typeof text === "string" ? text : null,
    answeredBy: reported === "nvidia" || reported === "gemini" || reported === "claude" ? reported : byAlias,
    tokensIn: num(body.usage?.prompt_tokens),
    tokensOut: num(body.usage?.completion_tokens),
  };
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
  if (reason === "handoff" && !collab) checkKnowledgeSoon();
  const dedupeKey = `ig-handoff:${igsid}:${new Date().toISOString().slice(0, 13)}`;
  await notifyOwner({ event: "guest_wants_host", title, body, dedupeKey, href: "/admin/instagram", email: { subject: title, text: body } }).catch(
    () => undefined,
  );
}

/** Answers the guest's newest inbound DM (text, story reply, or attachment), once. Never throws. */
export async function maybeAutoReply(igsid: string, options: { handBack?: boolean } = {}): Promise<void> {
  const who = tag(igsid);
  if (!instagramOn() || !hermesInstagramOn()) {
    logger.info({ who, instagramOn: instagramOn(), hermesInstagramOn: hermesInstagramOn() }, "Instagram auto-reply skipped: console switch off");
    return;
  }
  if (!igConnected()) {
    logger.warn({ who }, "Instagram auto-reply skipped: Instagram credentials not configured");
    return;
  }
  if (busy.has(igsid)) {
    again.add(igsid);
    return;
  }
  busy.add(igsid);
  let sending = false;
  try {
    const ctx = await getIgBotContext(igsid);
    if (!ctx) {
      logger.info({ who }, "Instagram auto-reply skipped: no conversation record");
      return;
    }
    if (ctx.state !== "bot") {
      logger.info({ who, state: ctx.state }, "Instagram auto-reply skipped: conversation handled by host");
      return;
    }
    // Messages and pictures sent close together get one answer: wait until the guest has paused.
    const wait = settleWaitMs(ctx.lastInboundAt, Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const rows = await listIgMessages(igsid, 60).catch(() => [] as IgChatRow[]);
    const ownerCaption = ownerReelInsight(igsid, [...ownerIgIds()], rows);
    if (ownerCaption !== null) {
      await addKnowledgeCandidate({ topic: "Owner Reel strategy", fact: ownerCaption, source: "Owner Reel (Instagram)", scope: "owner_strategy" }).catch(() => undefined);
      logger.info({ who }, "Instagram owner Reel recorded as owner_strategy knowledge candidate");
      return;
    }
    if (!withinReplyWindow(ctx.lastInboundAt)) {
      logger.info({ who }, "Instagram auto-reply skipped: 24h reply window closed");
      return;
    }
    if (ctx.sentLastHour >= MAX_SENDS_PER_HOUR) {
      logger.warn({ who }, "Instagram auto-reply paused: send cap reached");
      return;
    }
    // Multimodal analysis of any media (Reels, images, Insights screenshots) in this conversation.
    // Runs on every media-bearing inbound message so the model can see creator content for negotiation.
    // URLs are taken from the DB row (never logged); only short hashes go to logs.
    const mediaUrls: string[] = [];
    const mediaContexts: string[] = [];
    for (const r of rows) {
      if (r.direction !== "in" || !r.media?.length) continue;
      for (const m of r.media) {
        if (m.url) mediaUrls.push(m.url);
      }
      if (r.bodyText) mediaContexts.push(r.bodyText);
    }
    const mediaAnalysis = mediaUrls.length
      ? await analyzeConversationMedia(igsid, mediaUrls, mediaContexts.length ? mediaContexts.join(" | ") : null).catch(
          () => ({
            handle: null, followers: null, avgViews: null,
            contentTheme: "text_only", mentionsStay: false,
            summary: "multimodal analysis failed", raw: null,
          }),
        )
      : null;
    const chat = buildChat(rows, options.handBack ? HANDBACK_HISTORY_MAX : HISTORY_MAX);
    if (!chat) {
      logger.info({ who }, "Instagram auto-reply skipped: no pending inbound message");
      return;
    }
    const guestTexts = chat.filter((m) => m.role === "user").map((m) => m.content);
    const intro = needsIntro(ctx.introSentAt, ctx.previousAt);

    // Collab negotiation: if this looks like a creator outreach or we have an
    // existing negotiation, drive the state machine. Hermes negotiates using
    // guest tools and only comes to the owner for final Approve/Reject on Telegram.
    const existingEntry = await getCollabEntryState(igsid).catch(() => null);
    // Convert IgChatRow[] to IgEvent[] for the negotiation step.
    const events: IgEvent[] = rows.map((r) => ({
      mid: `stored:${r.createdAt.getTime()}`,
      igsid,
      direction: r.direction as "in" | "echo",
      msgType: r.msgType as IgEvent["msgType"],
      text: r.bodyText,
      timestampMs: r.createdAt.getTime(),
      mediaUrls: r.media?.map((m) => m.url).filter((u): u is string => u !== null) ?? [],
      sentBy: r.sentBy ?? null,
    }));
    // A chat where the host typed a hosting offer is a collab even when the creator's reply is just "yes".
    const isCollab = looksLikeCollab(guestTexts) || existingEntry !== null || latestHostOffer(events) !== null;
    const shared = hermesInstagramSharedOn();

    // On the shared engine Hermes's own rule only passes creators to the host, so the offer engine keeps creator chats while its switch is on.
    const collabOn = hermesCollabOn();
    const offerOn = hermesCollabOfferOn();
    const engine = igCollabEngineRuns(isCollab, shared, collabOn && offerOn);
    if (isCollab) {
      await recordCollabTrace({
        channel: "instagram",
        senderRef: igsid,
        handle: existingEntry?.creatorHandle ?? mediaAnalysis?.handle ?? null,
        event: "route",
        detail: igCollabRouteNote({ engine, shared, collab: collabOn, offer: offerOn, state: existingEntry?.state ?? null }),
      });
    }
    if (engine) {
      const { reply, submitted, handToHost } = await runCollabNegotiationStep(igsid, "instagram", events, mediaAnalysis, instagramHandle(ctx.username));
      if (submitted) {
        logger.info({ who }, "Instagram collab proposal submitted to owner");
      }
      if (handToHost) {
        logger.info({ who }, "Instagram collab handed to host");
        await notifyIgHandoff(igsid, "handoff");
      }
      if (reply) {
        const pieces = composeReply(reply, intro, COLLAB_INTRO);
        if (pieces.length) {
          await markIgBotSending(igsid, (sending = true));
          for (const [i, piece] of pieces.entries()) {
            const sent = await sendIgText(igsid, piece);
            if (!sent.ok) {
              logger.warn({ who, error: sent.error }, "Instagram auto-reply send failed");
              await enqueueAiRetry({
                kind: "ig_reply",
                dedupeKey: aiRetryDedupeKey("ig_reply", igsid),
                targetKey: igsid,
                payload: { igsid },
                delayMs: 60_000,
                lastError: sent.error ?? "ig_send_failed",
              }).catch(() => undefined);
              await notifyIgHandoff(igsid, "error");
              return;
            }
            await recordBotReplyIg(igsid, sent.mid, piece, intro && i === 0);
          }
        }
        logger.info({ who, route: "collab", pieces: pieces.length, intro }, "Instagram auto-reply sent");
        return;
      }
      if (handToHost) return;
      // Collab entry moved to awaiting_owner_approval or handed_off;
      // fall through to hand off to owner for Telegram Approve card.
    }

    const mediaContext = mediaAnalysis
      ? `\n\n[Creator media analysis] ${mediaAnalysis.summary}`
      : "";
    const permissions = { igsid, canHold: hermesMay("hold"), canOffer: hermesMay("offers") };
    // Shared engine: Hermes's own persona, house rules and knowledge tool cover the rest, so only Instagram's differences go here.
    const systemPrompt =
      (shared ? igSharedPrompt(permissions) : igSystemPromptWithFacts(await approvedKnowledgeText().catch(() => ""), permissions)) + mediaContext;
    const caseFile = hermesCaseFileOn() ? await igCaseFile(igsid).catch(() => null) : null;
    // The system prompt stays the same call to call so Claude's prompt cache holds; what changes per turn (the
    // hand-back rule, the case file) rides the newest guest turn instead.
    const fullPrompt = systemPrompt;
    const turnNotes = [options.handBack ? HANDBACK_NOTE : null, caseFile].filter(Boolean).join("\n\n");
    if (turnNotes) {
      const last = chat[chat.length - 1]!;
      chat[chat.length - 1] = { ...last, content: `${last.content}\n\n[Notes for you, not from the guest]\n${turnNotes}` };
    }
    const models = selectIgModelOrder(hermesInstagramClaudeFailoverOn(), shared);

    let rawReply: string | null = null;
    let pieces: string[] = [];
    let answeredBy: IgAnsweredBy | null = null;
    const tokens = { in: 0, out: 0 };
    let lastBy: IgAnsweredBy | null = null;
    let lastModel: IgModelAlias | null = null;
    for (const model of models) {
      // The second ig-hermes try is only for Gemini after Nemotron failed: skip it when Claude already had this turn.
      if (model === "ig-hermes" && lastModel === "ig-hermes" && lastBy === "claude") continue;
      lastModel = model;
      lastBy = null;
      try {
        const { text: candidate, answeredBy: by, tokensIn, tokensOut } = await askHermes(chat, fullPrompt, model, who);
        lastBy = by;
        tokens.in += tokensIn ?? 0;
        tokens.out += tokensOut ?? 0;
        const candidatePieces = candidate ? composeReply(candidate, intro) : [];
        if (candidatePieces.length) {
          if (by === "nvidia") recordNvidiaKeyReport(true);
          rawReply = candidate;
          pieces = candidatePieces;
          answeredBy = by;
          break;
        }
        logger.warn({ who, model }, "Instagram auto-reply: model gave nothing usable");
      } catch (err) {
        logger.warn({ who, model, err: err instanceof Error ? err.message : "unknown" }, "Instagram auto-reply model call failed");
      }
    }

    if (!pieces.length) {
      logger.warn({ who, shared, claudeFailover: shared || hermesInstagramClaudeFailoverOn() }, "Instagram auto-reply aborted: no model produced a reply");
      await enqueueAiRetry({
        kind: "ig_reply",
        dedupeKey: aiRetryDedupeKey("ig_reply", igsid),
        targetKey: igsid,
        payload: { igsid },
        delayMs: 60_000,
        lastError: "ig_models_unavailable",
      }).catch(() => undefined);
      await notifyIgHandoff(igsid, "error");
      return;
    }

    await markIgBotSending(igsid, (sending = true));
    for (const [i, piece] of pieces.entries()) {
      const sent = await sendIgText(igsid, piece);
      if (!sent.ok) {
        logger.warn({ who, error: sent.error }, "Instagram auto-reply send failed");
        await enqueueAiRetry({
          kind: "ig_reply",
          dedupeKey: aiRetryDedupeKey("ig_reply", igsid),
          targetKey: igsid,
          payload: { igsid },
          delayMs: 60_000,
          lastError: sent.error ?? "ig_send_failed",
        }).catch(() => undefined);
        await notifyIgHandoff(igsid, "error");
        return;
      }
      await recordBotReplyIg(igsid, sent.mid, piece, intro && i === 0);
    }
    const actionLink = extractIgActionLink(pieces.join("\n"));
    if (actionLink) {
      const btn = await sendIgButtonCard(igsid, {
        title: actionLink.kind === "pay" ? "Complete Advance Payment" : "Book Direct at Raj Kuthir",
        subtitle: "Raj Kuthir Homestays – Sobuj Potro",
        url: actionLink.url,
        buttonTitle: actionLink.kind === "pay" ? "Pay Advance" : "Book Direct",
      });
      if (btn.ok) {
        await recordBotReplyIg(igsid, btn.mid, `[${actionLink.kind === "pay" ? "Pay Advance" : "Book Direct"} button]`, false);
      } else {
        logger.warn({ who, error: btn.error }, "Instagram CTA button card skipped (text reply already sent)");
      }
    }
    logger.info(
      { who, route: answeredBy === "nvidia" ? "nemotron" : answeredBy === "gemini" ? "gemini" : "claude", shared, pieces: pieces.length, intro, hasButton: Boolean(actionLink), tokensIn: tokens.in, tokensOut: tokens.out },
      "Instagram auto-reply sent",
    );
    void completeAiRetryByKey(aiRetryDedupeKey("ig_reply", igsid), true);
    if (igNeedsOwnerHandoff(guestTexts, rawReply)) {
      await notifyIgHandoff(igsid, "handoff");
    }
  } catch (error) {
    logger.error({ who, err: error instanceof Error ? error.message : "unknown" }, "Instagram auto-reply failed");
    await enqueueAiRetry({
      kind: "ig_reply",
      dedupeKey: aiRetryDedupeKey("ig_reply", igsid),
      targetKey: igsid,
      payload: { igsid },
      delayMs: 60_000,
      lastError: error instanceof Error ? error.message : "ig_auto_reply_error",
    }).catch(() => undefined);
    await notifyIgHandoff(igsid, "error");
  } finally {
    if (sending) await markIgBotSending(igsid, false).catch(() => undefined);
    busy.delete(igsid);
    if (again.delete(igsid)) void maybeAutoReply(igsid);
  }
}

/** Owner's Resume (console or Telegram): Hermes takes the chat back and answers a guest message left waiting. */
export async function resumeIgChat(igsid: string): Promise<void> {
  await setIgConversationState(igsid, "bot");
  void maybeAutoReply(igsid, { handBack: true });
}

let returning = false;

/** Every chat the owner took over an hour ago goes back to Hermes, which answers anything left waiting. Never throws. */
export async function returnIdleIgChats(): Promise<number> {
  if (returning) return 0;
  returning = true;
  try {
    return await returnIdleIgChatsOnce();
  } finally {
    returning = false;
  }
}

async function returnIdleIgChatsOnce(): Promise<number> {
  const ids = await returnIdleIgChatsToBot().catch((err) => {
    logger.warn({ err: err instanceof Error ? err.message : "unknown" }, "Instagram idle-chat return failed");
    return [] as string[];
  });
  for (const igsid of ids) {
    logger.info({ who: tag(igsid) }, "Instagram chat returned to Hermes after owner hold expired");
    await maybeAutoReply(igsid, { handBack: true });
  }
  return ids.length;
}

/** Hands a media-bearing creator submission to the owner for collab review on Telegram. */
async function handIgMediaCollabToOwner(
  igsid: string,
  analysis: { handle: string | null; followers: number | null; avgViews: number | null; contentTheme: string; mentionsStay: boolean; summary: string; raw: string | null },
): Promise<void> {
  const who = tag(igsid);
  const ctx = await getIgBotContext(igsid).catch(() => null);
  const lines = [
    `Instagram collab submission (media analyzed)`,
    `Account: @${ctx?.username ?? igsid.slice(-4)}`,
    `Analysis: ${analysis.summary}`,
    `Theme: ${analysis.contentTheme}`,
    analysis.mentionsStay ? "Mentions stay/villa/café: yes" : null,
    analysis.handle ? `Creator handle: ${analysis.handle}` : null,
    analysis.followers !== null ? `Followers: ${analysis.followers.toLocaleString("en-IN")}` : null,
    analysis.avgViews !== null ? `Avg views: ${analysis.avgViews.toLocaleString("en-IN")}` : null,
    "",
    "Review in the Instagram inbox. Approve to create a collaborator coupon and send the templated offer.",
  ].filter(Boolean).join("\n");
  await notifyOwner({
    event: "guest_wants_host",
    title: `IG collab: ${analysis.handle ?? igsid.slice(-4)}`,
    body: lines,
    dedupeKey: `ig-media-collab:${igsid}`,
    href: "/admin/instagram",
  }).catch(() => undefined);
  logger.info({ who }, "Instagram media collab handed to owner");
}
