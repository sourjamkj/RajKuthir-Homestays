import { isWithin24h } from "./wa-webhook-rules";
import { getOrCreateConversation, setConversationState, storeOutbound, updateMessageStatus } from "./wa-webhook";
import { completeAiRetriesForTarget } from "./ai-retry-queue";
import { isWhatsappEnabled, sendText } from "./whatsapp-client";
import { checkKnowledgeSoon } from "./knowledge-cron";
import { recordQuoteFromText } from "./guest-quotes";

export type OwnerReplyResult =
  | { ok: true; providerMessageId: string }
  | { ok: false; status: number; error: string; code?: string; retryable?: boolean };

/**
 * The owner's free-text reply to a guest, from the console or Telegram. Stored with
 * source "owner_inbox", which is what the auto-learning miner reads. Free text only
 * inside the 24-hour customer-service window.
 */
export async function sendOwnerWhatsappReply(phone: string, text: string, via: "console" | "telegram" | "claude"): Promise<OwnerReplyResult> {
  if (!isWhatsappEnabled()) return { ok: false, status: 503, error: "WhatsApp sending is disabled or not configured." };
  const conversation = await getOrCreateConversation(phone);
  if (!isWithin24h(conversation.lastInboundAt)) {
    return {
      ok: false,
      status: 409,
      error: "The 24-hour customer-service window is closed. Use an approved WhatsApp template instead.",
      code: "outside_customer_service_window",
    };
  }
  // Claim the conversation before sending so the agent cannot answer while the owner takes over.
  await setConversationState(phone, "human");
  void completeAiRetriesForTarget(phone, false, false); // the owner is in the chat: no "missed" alert
  const result = await sendText({ to: phone, text });
  if (!result.ok) return { ok: false, status: result.retryable ? 502 : 503, error: result.error, retryable: result.retryable };
  // Persist the provider ID before reporting success; Meta status webhooks advance this row later.
  await storeOutbound({ waId: result.providerMessageId, phone, type: "text", text, payload: { source: "owner_inbox", via } });
  await updateMessageStatus(result.providerMessageId, "sent", Math.floor(Date.now() / 1000));
  // A quote put in the reply from the guest file ("Put quote in reply") goes onto the guest file.
  void recordQuoteFromText(phone, text, "owner");
  checkKnowledgeSoon();
  return { ok: true, providerMessageId: result.providerMessageId };
}
