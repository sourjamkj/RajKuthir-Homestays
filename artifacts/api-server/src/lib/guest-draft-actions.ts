import { audit } from "./owner-devices";
import { claimDraft, finishDraft, type GuestDraft } from "./guest-drafts";
import { type DraftAction, istTime } from "./guest-drafts-rules";
import { relayAnswer } from "./handoff-rules";
import { resumeIgChat } from "./ig-bridge";
import { sendOwnerIgReply } from "./ig-owner-reply";
import { splitMessage } from "./ig-rules";
import { queueWaResumeReply } from "./ai-retry-queue";
import { logger } from "./logger";
import { sendOwnerWhatsappReply } from "./wa-owner-reply";
import { sendCollabBookButton } from "./collab-handoff";
import { collabCodeIn, needsBookButton } from "./collab-booking-rules";
import { getOrCreateConversation, setConversationState } from "./wa-webhook";

const channelName = (d: GuestDraft) => (d.channel === "instagram" ? "Instagram" : "WhatsApp");

/**
 * The owner's send / Hermes / cancel on one of Ryan's drafts. The stored text goes exactly as drafted,
 * once: a second tap finds it already taken and says what happened to it. Returns the line for Telegram.
 */
export async function actOnDraft(draft: GuestDraft, action: DraftAction): Promise<string> {
  if (draft.status !== "draft") {
    const when = draft.doneAt ? ` at ${istTime(new Date(draft.doneAt))}` : "";
    const what = draft.status === "sent" ? `was sent to ${draft.who}${when}` : draft.status === "hermes" ? `was handed to Hermes${when}` : draft.status === "cancelled" ? `was cancelled${when}` : draft.status === "failed" ? `failed to send${when}: ${draft.result ?? "unknown reason"}` : "is being sent right now";
    return relayAnswer(draft.status === "sent", `Draft #${draft.code} ${what}. Nothing new was sent.`);
  }

  if (action === "cancel") {
    if (!(await claimDraft(draft.code, "cancelled"))) return relayAnswer(false, `Draft #${draft.code} was already handled. Nothing new was sent.`);
    return relayAnswer(true, `Draft #${draft.code} cancelled. Nothing was sent to ${draft.who}.`);
  }

  if (action === "hermes") {
    if (!(await claimDraft(draft.code, "hermes"))) return relayAnswer(false, `Draft #${draft.code} was already handled. Nothing new was sent.`);
    if (draft.channel === "instagram") await resumeIgChat(draft.target);
    else {
      await getOrCreateConversation(draft.target);
      await setConversationState(draft.target, "bot");
      void queueWaResumeReply(draft.target).catch(() => undefined);
    }
    void audit({ via: "web", deviceId: null, action: `${draft.channel}.conversation.resume`, detail: { draft: draft.code, actor: "ryan-telegram" } });
    return relayAnswer(true, `Hermes is answering ${draft.who} on ${channelName(draft)} again. Your draft was not sent. Hermes replies now to anything of theirs still waiting, and to their next message.`);
  }

  if (!(await claimDraft(draft.code, "sending"))) return relayAnswer(false, `Draft #${draft.code} was already handled. Nothing new was sent.`);
  if (draft.channel === "instagram") {
    // Instagram takes 1000 bytes a message: a long draft goes as whole paragraphs, a second apart (the send throttle).
    const pieces = splitMessage(draft.body);
    let result: Awaited<ReturnType<typeof sendOwnerIgReply>> = { ok: false, status: 400, error: "empty draft" };
    for (const [i, piece] of pieces.entries()) {
      if (i > 0) await new Promise((r) => setTimeout(r, 1_100));
      result = await sendOwnerIgReply(draft.target, piece);
      if (!result.ok && i > 0) {
        await finishDraft(draft.code, "failed", `part ${i + 1} of ${pieces.length}: ${result.error}`);
        return relayAnswer(false, `Only part of Draft #${draft.code} reached ${draft.who} on Instagram (${i} of ${pieces.length} messages): ${result.error}`);
      }
      if (!result.ok) break;
    }
    if (!result.ok) {
      // Nothing left Meta: the draft can be sent again once the reason is fixed.
      await finishDraft(draft.code, "draft", result.error);
      logger.warn({ status: result.status, error: result.error }, "Ryan draft not sent on Instagram");
      return relayAnswer(false, `Not sent to ${draft.who} on Instagram: ${result.error}`);
    }
    await finishDraft(draft.code, "sent", result.mid);
    void audit({ via: "web", deviceId: null, action: "instagram.owner_reply", detail: { igsid: draft.target, providerMessageId: result.mid, characterCount: draft.body.length, actor: "ryan-draft" } });
    return relayAnswer(true, `Sent to ${draft.who} on Instagram at ${istTime(new Date())}, exactly as drafted (Draft #${draft.code}). Hermes answers their next message, knowing what you said.`);
  }
  const result = await sendOwnerWhatsappReply(draft.target, draft.body, "telegram");
  if (!result.ok) {
    await finishDraft(draft.code, "draft", result.error);
    logger.warn({ status: result.status, code: result.code }, "Ryan draft not sent on WhatsApp");
    return relayAnswer(false, `Not sent to ${draft.who} on WhatsApp: ${result.error}`);
  }
  await finishDraft(draft.code, "sent", result.providerMessageId);
  const button = needsBookButton(draft.body) ? await sendCollabBookButton(draft.target, collabCodeIn(draft.body)) : ({ ok: true } as const);
  void audit({ via: "web", deviceId: null, action: "whatsapp.owner_reply", detail: { providerMessageId: result.providerMessageId, characterCount: draft.body.length, actor: "ryan-draft" } });
  return relayAnswer(true, `Sent to ${draft.who} on WhatsApp at ${istTime(new Date())}, exactly as drafted (Draft #${draft.code}).${button.ok ? "" : ` The Book online button didn't go (${button.error}), so they have no link to the booking page.`} Hermes answers their next message, knowing what you said.`);
}
