/**
 * Inbox auto-convert: reads every WhatsApp + Instagram conversation, categorizes
 * each as collab / lead / other, and (only when the owner switches
 * `hermesAutoConvert` on) replies.
 *
 * Default OFF and ships unticked: nothing is sent to a guest until the owner
 * ticks the switch in /admin Settings. WhatsApp free-form sending belongs to
 * Hermes, so WhatsApp leads/collabs are handed to the owner for follow-up from
 * the inbox; Instagram messages are sent from here (this service owns IG
 * sending). Every collab first reply asks for handle + Insights only; no terms
 * are ever stated.
 */
import { listWaConversations, type WaInboxConversation } from "./wa-webhook";
import {
  categorizeConversation,
  collabFirstReply,
  type ConversationCategory,
} from "./inbox-categorize-rules";
import { hermesAutoConvertOn } from "./owner-settings-state";
import { notifyOwner } from "./owner-alerts";
import {
  getIgBotContext,
  listIgConversations,
  listIgMessages,
  recordBotReplyIg,
} from "./ig-repo";
import { sendIgText, igConnected } from "./ig-client";
import { withinReplyWindow } from "./ig-rules";
import { igNeedsOwnerHandoff } from "./ig-bridge-rules";

type InboxChat = {
  channel: "whatsapp" | "instagram";
  id: string; // phone or igsid
  category: ConversationCategory;
  lastInboundAt: Date | null;
  lastText: string | null;
  state: string;
};

type InboxConvertPlan = {
  chat: InboxChat;
  /** What would be sent, or null when nothing is auto-sent. */
  wouldSend: string | null;
  /** Reason nothing was sent (switch off, window closed, not applicable, ...). */
  skipped: string | null;
};

function chatTexts(row: WaInboxConversation): string[] {
  return row.lastMessageText ? [row.lastMessageText] : [];
}

/** Scan every bot-owned conversation and return a plan, never sending by itself. */
export async function planInboxConvert(): Promise<{
  scanned: number;
  plans: InboxConvertPlan[];
}> {
  const [waRows, igRows] = await Promise.all([
    listWaConversations(200).catch(() => [] as WaInboxConversation[]),
    listIgConversations(200).catch(() => [] as { igsid: string; state: string; lastInboundAt: Date | null }[]),
  ]);

  const plans: InboxConvertPlan[] = [];
  for (const row of waRows) {
    const category = categorizeConversation(chatTexts(row));
    plans.push({
      chat: {
        channel: "whatsapp",
        id: row.phone,
        category,
        lastInboundAt: row.lastInboundAt,
        lastText: row.lastMessageText,
        state: row.state,
      },
      wouldSend: null,
      skipped: null,
    });
  }
  for (const row of igRows) {
    const rows = await listIgMessages(row.igsid, 5).catch(() => [] as { direction: string; bodyText: string | null }[]);
    const inbound = [...rows].reverse().find((m) => m.direction === "in");
    const texts = inbound ? [inbound.bodyText ?? ""] : [];
    const category = categorizeConversation(texts);
    plans.push({
      chat: {
        channel: "instagram",
        id: row.igsid,
        category,
        lastInboundAt: row.lastInboundAt,
        lastText: inbound?.bodyText ?? null,
        state: row.state,
      },
      wouldSend: null,
      skipped: null,
    });
  }

  const switchedOn = hermesAutoConvertOn();
  for (const plan of plans) {
    if (!switchedOn) {
      plan.skipped = "switch_off";
      continue;
    }
    const { chat } = plan;
    if (chat.state !== "bot") {
      plan.skipped = "owner_handled";
      continue;
    }
    if (chat.category === "collab") {
      plan.wouldSend = collabFirstReply(chat.channel);
      plan.skipped = null;
    } else if (chat.category === "lead") {
      plan.wouldSend =
        "Thanks for thinking of Raj Kuthir Homestays – Sobuj Potro. What dates and how many guests, and I’ll check availability and price for you.";
      plan.skipped = null;
    } else {
      plan.skipped = "not_a_lead_or_collab";
    }
  }

  return { scanned: plans.length, plans };
}

/** Execute the plan: send Instagram messages, hand WhatsApp to the owner. Never throws. */
export async function runInboxConvert(): Promise<{
  scanned: number;
  sent: number;
  skipped: number;
  results: Array<{ id: string; channel: string; category: string; sent: boolean; skipped: string | null }>;
}> {
  const { scanned, plans } = await planInboxConvert();
  if (!hermesAutoConvertOn()) {
    return { scanned, sent: 0, skipped: plans.length, results: [] };
  }

  let sent = 0;
  let skipped = 0;
  const results: Array<{ id: string; channel: string; category: string; sent: boolean; skipped: string | null }> = [];

  for (const plan of plans) {
    const { chat } = plan;
    if (chat.channel === "instagram") {
      const outcome = await sendIgConvert(chat, plan.wouldSend ?? "");
      if (outcome.sent) {
        sent += 1;
        results.push({ id: chat.id, channel: "instagram", category: chat.category, sent: true, skipped: null });
      } else {
        skipped += 1;
        results.push({ id: chat.id, channel: "instagram", category: chat.category, sent: false, skipped: outcome.skipped });
      }
    } else {
      // WhatsApp free-form sending belongs to Hermes: hand the categorized chat to the owner.
      const outcome = await handWhatsAppToOwner(chat, plan.wouldSend ?? "");
      if (outcome.handed) {
        skipped += 1;
        results.push({ id: chat.id, channel: "whatsapp", category: chat.category, sent: false, skipped: "owner_follow_up" });
      } else {
        skipped += 1;
        results.push({ id: chat.id, channel: "whatsapp", category: chat.category, sent: false, skipped: outcome.skipped ?? "not_handed" });
      }
    }
  }

  return { scanned, sent, skipped, results };
}

async function sendIgConvert(
  chat: InboxChat,
  text: string,
): Promise<{ sent: boolean; skipped: string | null }> {
  if (!igConnected()) return { sent: false, skipped: "ig_not_connected" };
  const ctx = await getIgBotContext(chat.id).catch(() => null);
  if (!ctx) return { sent: false, skipped: "no_conversation_record" };
  if (ctx.state !== "bot") return { sent: false, skipped: "owner_handled" };
  if (!withinReplyWindow(ctx.lastInboundAt)) return { sent: false, skipped: "reply_window_closed" };
  if (ctx.sentLastHour >= 10) return { sent: false, skipped: "send_cap_reached" };
  // Never auto-reply to a collab-style outreach with a quote; collabFirstReply is the only collab text.
  if (chat.category === "collab" && igNeedsOwnerHandoff([chat.lastText ?? ""], collabFirstReply("instagram"))) {
    return { sent: false, skipped: "needs_owner_handoff" };
  }
  const sent = await sendIgText(chat.id, text);
  if (!sent.ok) return { sent: false, skipped: sent.error };
  await recordBotReplyIg(chat.id, sent.mid, text, false).catch(() => undefined);
  return { sent: true, skipped: null };
}

async function handWhatsAppToOwner(
  chat: InboxChat,
  wouldSend: string,
): Promise<{ handed: boolean; skipped?: string | null }> {
  // Only hand genuine leads or collabs to the owner; other chats need no action.
  if (chat.category === "other") return { handed: false, skipped: "no_action" };
  try {
    await notifyOwner({
      event: "guest_wants_host",
      title: `Inbox ${chat.category}: ${chat.channel}`,
      body: `Categorized as ${chat.category}.\n${chat.lastText ?? "(no text)"}\nWould send: ${wouldSend}\nReply from the WhatsApp / Instagram inbox.`,
      dedupeKey: `inbox-convert:${chat.channel}:${chat.id}`,
      href: "/admin/whatsapp/inbox",
    }).catch(() => undefined);
    return { handed: true };
  } catch {
    return { handed: false, skipped: "alert_failed" };
  }
}
