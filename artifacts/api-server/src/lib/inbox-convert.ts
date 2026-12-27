/**
 * Multi-inbox reader, categorizer, and safe auto-converter:
 * - Optionally pulls historical Instagram DM threads via Graph API (`/{ig}/conversations?platform=instagram`).
 * - Reads ALL WhatsApp conversations (excluding staff), Instagram conversations (excluding owner Reels),
 *   and unconverted website/manual enquiries (`enquiries`), categorizing each as
 *   `converted` | `collab` | `lead` | `other`.
 * - Persists `category` + ready `draft_reply` on WhatsApp/Instagram threads for the inbox UI.
 * - Sends auto-replies ONLY when `hermesAutoConvert` is switched ON (default OFF, unticked),
 *   strictly within the channel's 24h customer-service window, ONLY on unanswered inbound threads
 *   (never re-sending after an outbound/echo reply), respecting ₹2,500 deposit, no-raw-links-on-WA,
 *   and collab secrecy rules.
 */

import { listEnquiries } from "./enquiries-repo";
import { fetchIgConversationsPage, igConnected, sendIgText } from "./ig-client";
import {
  getIgBotContext,
  listIgConversations,
  listIgMessages,
  recordBotReplyIg,
  setIgConversationCategory,
  upsertBackfilledIgConversation,
} from "./ig-repo";
import { extractGraphMediaMap, parseIgGraphConversations, withinReplyWindow } from "./ig-rules";
import {
  categorizeConversation,
  collabFirstReply,
  hasCollabSubmission,
  lastMessageIsUnansweredInbound,
  leadFollowUpReply,
  type ConversationCategory,
} from "./inbox-categorize-rules";
import { analyzeConversationMedia } from "./ig-multimodal";
import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { hermesAutoConvertOn, hermesInstagramOn } from "./owner-settings-state";
import { staffRole } from "./staff-wa";
import {
  listWaConversations,
  listWaMessages,
  setWaConversationCategory,
  type WaInboxConversation,
} from "./wa-webhook";
import { isWithin24h } from "./wa-webhook-rules";

const IG_SYNC_MAX_PAGES = 3;
const IG_CRON_SYNC_COOLDOWN_MS = 30 * 60_000;
let lastIgGraphSyncMs = 0;

export type ScannedInboxItem = {
  channel: "whatsapp" | "instagram" | "enquiry";
  id: string;
  label: string;
  category: ConversationCategory;
  state: string;
  windowOpen: boolean;
  unanswered: boolean;
  collabSubmissionReady: boolean;
  texts: string[];
  alreadyAskedCollab: boolean;
  draftReply: string | null;
  /** Multimodal analysis of any media (Reel, image, Insights screenshot) in the thread. */
  mediaAnalysis: { handle: string | null; followers: number | null; avgViews: number | null; contentTheme: string; mentionsStay: boolean; summary: string } | null;
};

export type InboxSyncSummary = {
  igBackfill: { syncedMessages: number; conversations: number; error: string | null };
  counts: { total: number; converted: number; collab: number; lead: number; other: number };
  items: ScannedInboxItem[];
};

function ownerIgIds(): Set<string> {
  const raw = process.env["INSTAGRAM_OWNER_IGSIDS"]?.trim();
  if (!raw) return new Set();
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

/** Pulls up to 60 recent historical Instagram DM threads from Graph API without sending anything. */
export async function syncInstagramHistory(): Promise<{
  syncedMessages: number;
  conversations: number;
  error: string | null;
}> {
  const accountId = process.env["INSTAGRAM_ACCOUNT_ID"]?.trim();
  if (!igConnected() || !accountId) {
    const missing: string[] = [];
    if (!process.env["INSTAGRAM_ACCESS_TOKEN"]?.trim()) missing.push("INSTAGRAM_ACCESS_TOKEN");
    if (!accountId) missing.push("INSTAGRAM_ACCOUNT_ID");
    return {
      syncedMessages: 0,
      conversations: 0,
      error: `Instagram not connected: ${missing.join(", ")} not set on Railway`,
    };
  }
  let after: string | null = null;
  let syncedMessages = 0;
  let conversations = 0;
  for (let page = 0; page < IG_SYNC_MAX_PAGES; page++) {
    const res = await fetchIgConversationsPage({ limit: 20, after });
    if (!res.ok) {
      return { syncedMessages, conversations, error: res.error };
    }
    const parsed = parseIgGraphConversations(res.payload, accountId);
    const mediaByMid = extractGraphMediaMap(res.payload, accountId);
    for (const conv of parsed.conversations) {
      conversations += 1;
      syncedMessages += await upsertBackfilledIgConversation(conv, mediaByMid).catch(() => 0);
    }
    if (!parsed.nextCursor) break;
    after = parsed.nextCursor;
  }
  lastIgGraphSyncMs = Date.now();
  return { syncedMessages, conversations, error: null };
}

function waTextsFromHistory(
  row: WaInboxConversation,
  msgs: Awaited<ReturnType<typeof listWaMessages>>,
): { allTexts: string[]; inboundTexts: string[]; alreadyAskedCollab: boolean } {
  const inboundTexts = msgs.filter((m) => m.direction === "inbound" && m.text).map((m) => m.text!.trim());
  const outboundTexts = msgs.filter((m) => m.direction === "outbound" && m.text).map((m) => m.text!.trim());
  if (!inboundTexts.length && row.lastMessageDirection === "inbound" && row.lastMessageText) {
    inboundTexts.push(row.lastMessageText.trim());
  }
  const allTexts = [...inboundTexts, ...outboundTexts.filter((t) => /insights/i.test(t) === false)];
  const alreadyAskedCollab = outboundTexts.some((t) => /Insights for the last 30 days/i.test(t));
  return { allTexts: allTexts.length ? allTexts : inboundTexts, inboundTexts, alreadyAskedCollab };
}

const INBOX_CONCURRENCY = 5;

/** Bounded concurrent worker pool so multi-chat scans/replies run in parallel without overloading DB or LLM APIs. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx]!);
      }
    }),
  );
  return results;
}

/**
 * Syncs + reads every WhatsApp conversation, Instagram conversation, and unconverted enquiry,
 * persists category + draft replies, and sends ZERO guest messages.
 */
export async function syncAndCategorizeInboxes(options: { fetchIgGraph?: boolean } = {}): Promise<InboxSyncSummary> {
  const igBackfill = options.fetchIgGraph
    ? await syncInstagramHistory()
    : { syncedMessages: 0, conversations: 0, error: null };

  const [waRows, igRows, enquiries] = await Promise.all([
    listWaConversations(200).catch((): WaInboxConversation[] => []),
    listIgConversations(200).catch((): Awaited<ReturnType<typeof listIgConversations>> => []),
    listEnquiries(200).catch((): Awaited<ReturnType<typeof listEnquiries>> => []),
  ]);

  const ownerIgs = ownerIgIds();
  const nonStaffWa = waRows.filter((row) => !staffRole(row.phone));
  const nonOwnerIg = igRows.filter((row) => !ownerIgs.has(row.igsid));
  const openEnquiries = enquiries.filter(
    (enq) => !enq.convertedBookingId && enq.status !== "converted" && enq.status !== "closed",
  );

  const [waItems, igItems] = await Promise.all([
    mapWithConcurrency(nonStaffWa, INBOX_CONCURRENCY, async (row): Promise<ScannedInboxItem> => {
      const msgs = await listWaMessages(row.phone, 15).catch((): Awaited<ReturnType<typeof listWaMessages>> => []);
      const { inboundTexts, alreadyAskedCollab } = waTextsFromHistory(row, msgs);
      const hasBooking = Boolean(row.assignedBookingId);
      const category = categorizeConversation({
        texts: inboundTexts.length ? inboundTexts : row.lastMessageText ? [row.lastMessageText] : [],
        hasBooking,
        bookingStatus: row.bookingStatus,
      });
      const collabSubmissionReady =
        category === "collab" &&
        hasCollabSubmission(
          inboundTexts,
          msgs.filter((m) => m.direction === "inbound" && (m.type === "image" || m.type === "document")).length,
        );
      const draftReply =
        category === "collab" && !collabSubmissionReady
          ? collabFirstReply("whatsapp", inboundTexts)
          : category === "lead"
            ? leadFollowUpReply("whatsapp", inboundTexts)
            : null;

      await setWaConversationCategory(row.phone, category, draftReply).catch(() => undefined);

      const unanswered = msgs.length
        ? lastMessageIsUnansweredInbound(msgs)
        : row.lastMessageDirection === "inbound";

      return {
        channel: "whatsapp",
        id: row.phone,
        label: row.phone,
        category,
        state: row.state,
        windowOpen: isWithin24h(row.lastInboundAt),
        unanswered,
        collabSubmissionReady,
        texts: inboundTexts,
        alreadyAskedCollab,
        draftReply,
        mediaAnalysis: null,
      };
    }),
    mapWithConcurrency(nonOwnerIg, INBOX_CONCURRENCY, async (row): Promise<ScannedInboxItem> => {
      const msgs = (await listIgMessages(row.igsid, 15).catch((): Awaited<ReturnType<typeof listIgMessages>> => [])).filter(
        (m) => m.msgType !== "deleted",
      );
      const inboundTexts = msgs.filter((m) => m.direction === "in" && m.bodyText).map((m) => m.bodyText!.trim());
      const attachmentCount = msgs.filter((m) => m.direction === "in" && m.msgType === "attachment").length;
      const alreadyAskedCollab = msgs.some(
        (m) => m.direction === "echo" && /Insights for the last 30 days/i.test(m.bodyText ?? ""),
      );

      // Multimodal analysis of media in this thread (Reels, images, Insights screenshots).
      // URLs are taken from the DB row (never logged); only short hashes go to logs.
      const mediaUrls: string[] = [];
      const mediaContexts: string[] = [];
      for (const m of msgs) {
        if (m.direction !== "in" || !m.media?.length) continue;
        for (const att of m.media) {
          if (att.url) mediaUrls.push(att.url);
        }
        if (m.bodyText) mediaContexts.push(m.bodyText);
      }
      const mediaAnalysis = mediaUrls.length
        ? await analyzeConversationMedia(row.igsid, mediaUrls, mediaContexts.length ? mediaContexts.join(" | ") : null).catch(
            () => null,
          )
        : null;

      let category = categorizeConversation({ texts: inboundTexts });
      // Upgrade to collab when media analysis reveals a creator submission (handle + Insights stats).
      if (category === "other" && mediaAnalysis && mediaAnalysis.handle && (mediaAnalysis.followers !== null || mediaAnalysis.avgViews !== null)) {
        category = "collab";
      }
      const collabSubmissionReady = category === "collab" && hasCollabSubmission(inboundTexts, attachmentCount);
      const draftReply =
        category === "collab" && !collabSubmissionReady
          ? collabFirstReply("instagram", inboundTexts, row.username ?? null)
          : category === "lead"
            ? leadFollowUpReply("instagram", inboundTexts)
            : null;

      await setIgConversationCategory(row.igsid, category, draftReply).catch(() => undefined);

      return {
        channel: "instagram",
        id: row.igsid,
        label: row.username ? `@${row.username}` : row.displayName ?? row.igsid,
        category,
        state: row.state,
        windowOpen: withinReplyWindow(row.lastInboundAt),
        unanswered: lastMessageIsUnansweredInbound(msgs),
        collabSubmissionReady,
        texts: inboundTexts,
        alreadyAskedCollab,
        draftReply,
        mediaAnalysis: mediaAnalysis
          ? {
              handle: mediaAnalysis.handle,
              followers: mediaAnalysis.followers,
              avgViews: mediaAnalysis.avgViews,
              contentTheme: mediaAnalysis.contentTheme,
              mentionsStay: mediaAnalysis.mentionsStay,
              summary: mediaAnalysis.summary,
            }
          : null,
      };
    }),
  ]);

  const enquiryItems: ScannedInboxItem[] = openEnquiries.map((enq) => {
    const texts = [
      enq.requests ?? "",
      enq.checkIn ? `Check-in ${enq.checkIn}` : "",
      enq.adults ? `${enq.adults} adults` : "",
    ].filter(Boolean);
    const category = categorizeConversation({ texts });
    const draftReply =
      category === "collab"
        ? collabFirstReply("whatsapp", texts)
        : category === "lead"
          ? leadFollowUpReply("draft", texts)
          : null;
    return {
      channel: "enquiry",
      id: enq.id,
      label: `${enq.name} (${enq.phone})`,
      category,
      state: enq.status,
      windowOpen: false,
      unanswered: enq.status === "new",
      collabSubmissionReady: false,
      texts,
      alreadyAskedCollab: false,
      draftReply,
      mediaAnalysis: null,
    };
  });

  const items: ScannedInboxItem[] = [...waItems, ...igItems, ...enquiryItems];

  const counts = {
    total: items.length,
    converted: items.filter((i) => i.category === "converted").length,
    collab: items.filter((i) => i.category === "collab").length,
    lead: items.filter((i) => i.category === "lead").length,
    other: items.filter((i) => i.category === "other").length,
  };
  return { igBackfill, counts, items };
}

/** Plan conversion actions without sending any outbound guest message. */
export async function planInboxConvert(options: { fetchIgGraph?: boolean } = {}) {
  const summary = await syncAndCategorizeInboxes(options);
  const switchedOn = hermesAutoConvertOn();
  const plans = summary.items.map((item) => {
    let wouldSend: string | null = null;
    let skipped: string | null = null;
    if (!switchedOn) {
      skipped = "switch_off";
    } else if (item.category === "converted" || item.category === "other") {
      skipped = item.category === "converted" ? "already_converted" : "not_a_lead_or_collab";
    } else if (!item.unanswered) {
      skipped = "already_replied";
    } else if (item.channel !== "enquiry" && item.state !== "bot") {
      skipped = "owner_handled";
    } else if (item.category === "collab" && item.collabSubmissionReady) {
      skipped = "collab_ready_for_owner_review";
    } else if (item.category === "collab" && item.alreadyAskedCollab) {
      skipped = "collab_already_asked";
    } else {
      wouldSend = item.draftReply;
      // Hermes reads the whole chat and answers it; this fixed text once asked a guest for dates they had just given (14 Dec 2026).
      // A closed window still goes to the owner with the draft, as before.
      skipped =
        item.channel === "instagram" && !item.windowOpen ? "reply_window_closed"
        : item.channel === "instagram" && hermesInstagramOn() ? "hermes_answers"
        : null;
    }
    return { item, wouldSend, skipped };
  });
  return { summary, plans };
}

/**
 * Syncs + categorizes all inboxes, and ONLY when `hermesAutoConvert` is switched ON sends safe
 * open-window IG nudges and hands WA / closed-window >24h threads with ready drafts to the owner.
 */
export async function runInboxConvert(options: { fetchIgGraph?: boolean } = {}): Promise<{
  scanned: number;
  counts: InboxSyncSummary["counts"];
  igSyncedMessages: number;
  sent: number;
  skipped: number;
  results: Array<{ id: string; channel: string; category: string; sent: boolean; skipped: string | null }>;
}> {
  const fetchIgGraph =
    options.fetchIgGraph ?? Date.now() - lastIgGraphSyncMs >= IG_CRON_SYNC_COOLDOWN_MS;
  const { summary, plans } = await planInboxConvert({ fetchIgGraph });

  if (!hermesAutoConvertOn()) {
    return {
      scanned: summary.counts.total,
      counts: summary.counts,
      igSyncedMessages: summary.igBackfill.syncedMessages,
      sent: 0,
      skipped: plans.length,
      results: [],
    };
  }

  const results = await mapWithConcurrency(plans, INBOX_CONCURRENCY, async ({ item, wouldSend, skipped: preSkip }) => {
    if (preSkip) {
      if (preSkip === "collab_ready_for_owner_review" || preSkip === "reply_window_closed") {
        await handChatToOwner(item, item.draftReply ?? "Creator shared handle & Insights — review for collab offer.").catch(
          () => undefined,
        );
      }
      return { id: item.id, channel: item.channel, category: item.category, sent: false, skipped: preSkip };
    }

    if (item.channel === "instagram" && wouldSend) {
      const outcome = await sendIgConvert(item, wouldSend);
      return {
        id: item.id,
        channel: "instagram",
        category: item.category,
        sent: outcome.sent,
        skipped: outcome.skipped,
      };
    }

    if ((item.channel === "whatsapp" || item.channel === "enquiry") && wouldSend) {
      const handed = await handChatToOwner(item, wouldSend);
      return {
        id: item.id,
        channel: item.channel,
        category: item.category,
        sent: false,
        skipped: handed.handed ? "owner_follow_up" : handed.skipped ?? "not_handed",
      };
    }

    return { id: item.id, channel: item.channel, category: item.category, sent: false, skipped: "no_reply" };
  });

  const sent = results.filter((r) => r.sent).length;
  const skipped = results.length - sent;
  const skipReasons: Record<string, number> = {};
  for (const r of results) {
    if (!r.sent && r.skipped) skipReasons[r.skipped] = (skipReasons[r.skipped] ?? 0) + 1;
  }
  logger.info({ scanned: summary.counts.total, sent, skipped, skipReasons }, "Inbox auto-convert cycle finished");
  return {
    scanned: summary.counts.total,
    counts: summary.counts,
    igSyncedMessages: summary.igBackfill.syncedMessages,
    sent,
    skipped,
    results,
  };
}

async function sendIgConvert(
  item: ScannedInboxItem,
  text: string,
): Promise<{ sent: boolean; skipped: string | null }> {
  if (!igConnected()) return { sent: false, skipped: "ig_not_connected" };
  const ctx = await getIgBotContext(item.id).catch(() => null);
  if (!ctx) return { sent: false, skipped: "no_conversation_record" };
  if (ctx.state !== "bot") return { sent: false, skipped: "owner_handled" };
  if (!withinReplyWindow(ctx.lastInboundAt)) return { sent: false, skipped: "reply_window_closed" };
  if (ctx.sentLastHour >= 10) return { sent: false, skipped: "send_cap_reached" };

  const sent = await sendIgText(item.id, text);
  if (!sent.ok) return { sent: false, skipped: sent.error };
  await recordBotReplyIg(item.id, sent.mid, text, false).catch(() => undefined);
  return { sent: true, skipped: null };
}

async function handChatToOwner(
  item: ScannedInboxItem,
  suggestedText: string,
): Promise<{ handed: boolean; skipped?: string | null }> {
  if (item.category === "other" || item.category === "converted") {
    return { handed: false, skipped: "no_action" };
  }
  const href =
    item.channel === "instagram"
      ? "/admin/instagram"
      : item.channel === "whatsapp"
        ? "/admin/whatsapp"
        : "/admin/enquiries";
  try {
    await notifyOwner({
      event: "guest_wants_host",
      title: `Inbox ${item.category}: ${item.channel} (${item.label})`,
      body: [
        `Category: ${item.category}${item.windowOpen ? " (24h window open)" : " (24h window closed — use console/template/manual follow-up)"}`,
        `Latest inbound: ${item.texts.at(-1) ?? "(no text)"}`,
        `Draft reply: ${suggestedText}`,
      ].join("\n"),
      dedupeKey: `inbox-convert:${item.channel}:${item.id}`,
      href,
    });
    return { handed: true };
  } catch {
    return { handed: false, skipped: "alert_failed" };
  }
}
