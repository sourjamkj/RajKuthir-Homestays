/**
 * Collab negotiation orchestrator:
 * - Hermes proposes a creator collaboration inside sourja-set `collabCeilings`.
 * - Persists `pending` proposal, sends Ryan inline Approve/Reject card on Telegram,
 *   and returns ONLY a non-leaking acknowledgement back to the guest agent.
 * - ONLY after Sourja taps Approve (Telegram `cl:a:<id>` or web Console), creates the
 *   single-use `RK-XXXX-XXXX` collaborator coupon and sends the templated offer (if 24h
 *   window is open; otherwise saves draft in inbox UI for manual send).
 */

import { pool } from "@workspace/db";
import { nextFreeWindows } from "./book-pay-rules";
import { listPublicBlocks } from "./calendar-repo";
import {
  addDaysIso,
  collabOfferExpired,
  GUEST_SAFE_COLLAB_ACK,
  formatApprovedCollabOffer,
  formatCollabTelegramCard,
  validateCollabProposal,
  type CollabProposalInput,
} from "./collab-rules";
import { codedCollabOfferForSender,
  claimPendingCollabOffer,
  createOrReusePendingCollabOffer,
  getCollabOffer,
  markCollabCouponAndDelivery,
  recordCollabTrace,
  type StoredCollabOffer,
} from "./collab-repo";
import { creatorAnalysis, type CreatorAnalysisInput } from "./collab-cmo-rules";
import { createCoupon, ensureCouponTables } from "./coupons-repo";
import { fetchCreatorPublicStats, igConnected, sendIgButtonCard, sendIgText, type IgSendResult } from "./ig-client";
import { getIgBotContext, recordOutboundIg, setIgConversationCategory } from "./ig-repo";
import { splitMessage, withinReplyWindow } from "./ig-rules";
import { handoffPhoneFor, sendCollabBookButton, sendDeskText } from "./collab-handoff";
import { needsBookButton } from "./collab-booking-rules";
import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { collabCeilings, hermesCollabOn } from "./owner-settings-state";
import { getPeaks } from "./rates-repo";
import { sendOwnerTelegramMessage } from "./telegram-owner";
import { sendOwnerWhatsappReply } from "./wa-owner-reply";
import { setWaConversationCategory } from "./wa-webhook";

function todayIndiaIso(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

async function resolveInboundSender(
  channel: "whatsapp" | "instagram",
  senderRef: string,
): Promise<{ ok: true; senderId: string } | { ok: false; error: string }> {
  const ref = senderRef.trim();
  if (!ref) return { ok: false, error: "Sender identifier is required." };

  if (channel === "whatsapp") {
    // Expect either an inbound WhatsApp message id (`wamid...`, matching start_stay_booking)
    // or verify against an existing inbound wa_inbound_messages row by message id.
    const { rows } = await pool.query<{ phone: string }>(
      `SELECT phone FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'inbound' LIMIT 1`,
      [ref],
    );
    if (!rows[0]?.phone) {
      return { ok: false, error: "No matching inbound WhatsApp message found for that messageId." };
    }
    return { ok: true, senderId: rows[0].phone };
  }

  if (!/^\d{1,32}$/.test(ref)) {
    return { ok: false, error: "Invalid Instagram guest id." };
  }
  const { rows } = await pool.query<{ igsid: string }>(
    `SELECT igsid FROM ig_conversations WHERE igsid = $1 LIMIT 1`,
    [ref],
  );
  if (!rows[0]?.igsid) {
    return { ok: false, error: "No matching Instagram conversation found for that igsid." };
  }
  return { ok: true, senderId: rows[0].igsid };
}

async function upcomingEmptyWindows(today: string, minNights: number): Promise<string[]> {
  try {
    const [blocks, peaks] = await Promise.all([listPublicBlocks(), getPeaks()]);
    const taken = [...blocks, ...peaks.map((p) => ({ startDate: p.startDate, endDate: p.endDate }))];
    const start = addDaysIso(today, 2);
    const wanted = { startDate: start, endDate: addDaysIso(start, minNights) };
    return nextFreeWindows(wanted, taken, { today: start, limit: 3, horizonDays: 45, minNights }).map(
      (w) => `${w.startDate} → ${w.endDate}`,
    );
  } catch {
    return [];
  }
}

type ProposalInput = Omit<CollabProposalInput, "senderId"> & {
  senderRef: string;
  /** What the chat showed beyond the numbers; Hermes's own proposals have none. */
  creator?: Pick<CreatorAnalysisInput, "contentTheme" | "mentionsStay" | "creator">;
};

export async function proposeCollabDeal(input: ProposalInput): Promise<{
  submitted: boolean;
  offerId?: string;
  duplicate?: boolean;
  instruction: string;
  internalReason?: string;
}> {
  const traceOf = (detail: string) => recordCollabTrace({ channel: input.channel, senderRef: input.senderRef, handle: input.handle, event: "proposal", detail });
  let result: Awaited<ReturnType<typeof proposeCollabDealUntraced>>;
  try {
    result = await proposeCollabDealUntraced(input);
  } catch (error) {
    await traceOf(`failed: ${error instanceof Error ? error.message : "unknown"}`);
    throw error;
  }
  const asked = input.proposedKind === "free" ? `free stay up to ${input.maxNights ?? input.minNights ?? "?"} nights` : `${input.proposedKind} ${input.proposedValue ?? ""}`.trim();
  await traceOf(
    result.submitted
      ? [result.duplicate ? "already pending" : "new proposal", asked, result.trace].filter(Boolean).join(" · ")
      : `not submitted: ${result.internalReason ?? "unknown"}`,
  );
  if (result.analysis) await recordCollabTrace({ channel: input.channel, senderRef: input.senderRef, handle: input.handle, event: "analysis", detail: `on the Approve card\n${result.analysis}` });
  const { trace: _trace, analysis: _analysis, ...rest } = result;
  return rest;
}

async function proposeCollabDealUntraced(input: ProposalInput): Promise<{
  submitted: boolean;
  offerId?: string;
  duplicate?: boolean;
  instruction: string;
  internalReason?: string;
  trace?: string;
  analysis?: string;
}> {
  if (!hermesCollabOn()) {
    return {
      submitted: false,
      internalReason: "hermesCollab switch is OFF in Admin Settings.",
      instruction: `Say only: "${GUEST_SAFE_COLLAB_ACK}" Never mention discounts, coupons, nights, or approval rules.`,
    };
  }

  const resolved = await resolveInboundSender(input.channel, input.senderRef);
  if (!resolved.ok) {
    return {
      submitted: false,
      internalReason: resolved.error,
      instruction: `Say only: "${GUEST_SAFE_COLLAB_ACK}" Never mention internal errors or collab terms.`,
    };
  }

  const ceilings = collabCeilings();
  const peaks = await getPeaks().catch(() => []);
  const today = todayIndiaIso();
  const validated = validateCollabProposal(
    { ...input, senderId: resolved.senderId },
    ceilings,
    peaks,
    today,
  );
  if (!validated.ok) {
    return {
      submitted: false,
      internalReason: validated.internalReason,
      instruction: `Proposal did not pass server limits (${validated.internalReason}). Do NOT retry with limits or share any terms with the creator; say "${GUEST_SAFE_COLLAB_ACK}".`,
    };
  }

  const { offer, created } = await createOrReusePendingCollabOffer(validated.value);
  let cardTrace: string | undefined;
  let cardAnalysis: string | undefined;
  if (created) {
    const openWindows = await upcomingEmptyWindows(today, validated.value.minNights);
    // Every card carries the profile analysis (owner's ask, 22 Dec 2026), with Meta's own numbers looked up here so
    // no path to the card misses them: Hermes's offer, the host's own offer or Hermes's WhatsApp proposal.
    const { handle, followers, avgViews } = validated.value;
    const lookup = await fetchCreatorPublicStats(handle);
    if (lookup.reason) logger.info({ reason: lookup.reason }, "Creator lookup gave no numbers");
    const analysis = creatorAnalysis({
      contentTheme: null,
      mentionsStay: false,
      ...input.creator,
      handle,
      followers,
      avgViews,
      publicStats: lookup.stats,
      lookupReason: lookup.reason,
    });
    cardAnalysis = analysis;
    const cardText = `${formatCollabTelegramCard(validated.value, openWindows)}\n\n${analysis}`;
    const buttons: Array<Array<[string, string]>> = [
      [
        ["Approve & create code", `cl:a:${offer.id}`],
        ["Reject", `cl:r:${offer.id}`],
      ],
    ];
    const tg = await sendOwnerTelegramMessage(cardText, buttons).catch(() => ({ ok: false as const }));
    cardTrace = tg.ok ? "Telegram Approve card sent" : "Telegram card failed, console alert sent instead";
    if (!tg.ok) {
      await notifyOwner({
        event: "guest_wants_host",
        title: `Collab review: ${offer.handle}`,
        body: `${cardText}\nReview in /admin -> Collaborator codes.`,
        dedupeKey: `collab:${offer.id}`,
        href: "/admin/book-pay",
      }).catch(() => undefined);
    }
  }

  return {
    submitted: true,
    offerId: offer.id,
    duplicate: !created,
    trace: cardTrace,
    analysis: cardAnalysis,
    instruction: `Tell the creator warmly: "${GUEST_SAFE_COLLAB_ACK}" Never mention coupons, percentages, free nights, barter, or ceilings.`,
  };
}

export async function reviewCollabOffer(
  id: string,
  action: "approve" | "reject",
  reviewedBy: string,
): Promise<{ ok: boolean; status: string; text: string; offer?: StoredCollabOffer }> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return { ok: false, status: "invalid", text: "Invalid collab offer id." };
  }
  const existing = await getCollabOffer(id);
  if (!existing) {
    return { ok: false, status: "not_found", text: "That collab proposal no longer exists." };
  }

  const todayIst = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  if (action === "approve" && existing.status === "pending" && collabOfferExpired(existing.expiresOn, todayIst)) {
    return {
      ok: false,
      status: "expired",
      text: `This collab offer for ${existing.handle} expired on ${existing.expiresOn}, so I didn't approve it. Nothing was sent to the creator.`,
      offer: existing,
    };
  }

  if (action === "approve" && existing.status === "pending") {
    // One code per creator deal: a later card (a repeat "Ok", an old card) closes instead of minting a second one.
    const coded = await codedCollabOfferForSender(existing.senderId);
    if (coded && coded.id !== id) {
      const closed = await claimPendingCollabOffer(id, "rejected", `${reviewedBy}:already-coded`);
      return {
        ok: true,
        status: "rejected",
        text: `${existing.handle} already has code ${coded.couponCode}${coded.sentAt ? ", sent to them" : ""}. This card is closed, no second code was made and nothing was sent.`,
        offer: closed ?? existing,
      };
    }
  }

  const claimed = await claimPendingCollabOffer(id, action === "approve" ? "approved" : "rejected", reviewedBy);
  if (!claimed) {
    return {
      ok: true,
      status: existing.status,
      text: `Already handled: ${existing.handle} is ${existing.status}${existing.couponCode ? ` (${existing.couponCode})` : ""}.`,
      offer: existing,
    };
  }

  if (action === "reject") {
    return {
      ok: true,
      status: "rejected",
      text: `Rejected collab request for ${claimed.handle}. Nothing was sent to the creator.`,
      offer: claimed,
    };
  }

  await ensureCouponTables();
  const coupon = await createCoupon({
    label: `Collab ${claimed.handle}`,
    kind: claimed.proposedKind,
    value: claimed.proposedValue,
    minNights: claimed.minNights,
    maxNights: claimed.maxNights,
    maxGuests: claimed.maxGuests,
    allowPets: claimed.allowPets,
    weekdaysOnly: claimed.weekdaysOnly,
    stayFrom: claimed.stayFrom,
    stayTo: claimed.stayTo,
    hermesAllowed: false,
    maxUses: 1,
    expiresOn: claimed.expiresOn,
    cafeDinner: true, // switched off per code under Collaborator codes
  });

  const offerText = formatApprovedCollabOffer({ ...offerInputFor(claimed, coupon.code), channel: claimed.channel });

  if (claimed.channel === "instagram") {
    // A creator who moved to the WhatsApp booking desk gets the code there while that chat is open; never on both.
    const waPhone = await handoffPhoneFor(claimed.senderId).catch(() => null);
    if (waPhone) {
      const waText = formatApprovedCollabOffer({ ...offerInputFor(claimed, coupon.code), channel: "whatsapp" });
      const onWa = await sendDeskText(waPhone, waText, coupon.code);
      if (onWa.ok) {
        const updated = await markCollabCouponAndDelivery(id, { status: "sent", couponId: coupon.id, couponCode: coupon.code, offerText: waText });
        return { ok: true, status: "sent", text: `Approved ${claimed.handle}: created ${coupon.code} and sent it on WhatsApp (booking desk).${onWa.buttonError ? ` The Book online button didn't go (${onWa.buttonError}), so they have the code but no link to the booking page.` : ""}`, offer: updated ?? undefined };
      }
      logger.info({ collabId: id, reason: onWa.error }, "Collab code not sent on WhatsApp; trying Instagram");
    }
    const ctx = igConnected() ? await getIgBotContext(claimed.senderId).catch(() => null) : null;
    if (ctx && withinReplyWindow(ctx.lastInboundAt)) {
      // Instagram takes 1000 bytes a message: the offer and its "How to book" steps go as whole paragraphs.
      let sent: IgSendResult = { ok: false, error: "empty offer" };
      for (const piece of splitMessage(offerText)) {
        sent = await sendIgText(claimed.senderId, piece);
        if (!sent.ok) break;
        await recordOutboundIg(claimed.senderId, sent.mid, piece).catch(() => undefined);
      }
      if (sent.ok) {
        await sendIgButtonCard(claimed.senderId, {
          title: `Raj Kuthir Creator Invite (${coupon.code})`,
          subtitle: "₹2,500 refundable security deposit applies at check-in",
          url: "https://rajkuthirhomestays.casa/rates",
          buttonTitle: "View villa & dates",
        }).catch(() => undefined);
        const updated = await markCollabCouponAndDelivery(id, {
          status: "sent",
          couponId: coupon.id,
          couponCode: coupon.code,
          offerText,
        });
        return {
          ok: true,
          status: "sent",
          text: `Approved ${claimed.handle}: created ${coupon.code} and sent invite on Instagram.`,
          offer: updated ?? undefined,
        };
      }
      await setIgConversationCategory(claimed.senderId, "collab", offerText).catch(() => undefined);
      const updated = await markCollabCouponAndDelivery(id, {
        status: "send_failed",
        couponId: coupon.id,
        couponCode: coupon.code,
        offerText,
        sendError: sent.error,
      });
      return {
        ok: true,
        status: "send_failed",
        text: `Approved ${claimed.handle} (${coupon.code}), but IG send failed (${sent.error}). Saved in Instagram inbox draft.`,
        offer: updated ?? undefined,
      };
    }

    await setIgConversationCategory(claimed.senderId, "collab", offerText).catch(() => undefined);
    const updated = await markCollabCouponAndDelivery(id, {
      status: "approved",
      couponId: coupon.id,
      couponCode: coupon.code,
      offerText,
      sendError: "Instagram 24h window closed — copy offer from Console / Instagram inbox.",
    });
    return {
      ok: true,
      status: "approved",
      text: `Approved ${claimed.handle}: created ${coupon.code}. Instagram 24h window closed, so offer text is saved as draft in console.`,
      offer: updated ?? undefined,
    };
  }

  // WhatsApp: send free-form inside 24h window (zero raw links in text!), else draft for manual send.
  const wa = await sendOwnerWhatsappReply(claimed.senderId, offerText, "telegram");
  if (wa.ok) {
    const button = needsBookButton(offerText) ? await sendCollabBookButton(claimed.senderId, coupon.code) : ({ ok: true } as const);
    const updated = await markCollabCouponAndDelivery(id, {
      status: "sent",
      couponId: coupon.id,
      couponCode: coupon.code,
      offerText,
    });
    return {
      ok: true,
      status: "sent",
      text: `Approved ${claimed.handle}: created ${coupon.code} and sent invite on WhatsApp.${button.ok ? "" : ` The Book online button didn't go (${button.error}), so they have the code but no link to the booking page.`}`,
      offer: updated ?? undefined,
    };
  }

  await setWaConversationCategory(claimed.senderId, "collab", offerText).catch(() => undefined);
  logger.info({ collabId: id, code: coupon.code, reason: wa.error }, "Collab approved but WhatsApp 24h closed; drafted");
  const updated = await markCollabCouponAndDelivery(id, {
    status: "approved",
    couponId: coupon.id,
    couponCode: coupon.code,
    offerText,
    sendError: wa.error,
  });
  return {
    ok: true,
    status: "approved",
    text: `Approved ${claimed.handle}: created ${coupon.code}. WhatsApp reply unavailable (${wa.error}) — copy offer from Console / WhatsApp inbox.`,
    offer: updated ?? undefined,
  };
}

/** The approved-code message's inputs from a stored offer. */
function offerInputFor(o: StoredCollabOffer, couponCode: string) {
  return {
    handle: o.handle,
    couponCode,
    proposedKind: o.proposedKind,
    proposedValue: o.proposedValue,
    minNights: o.minNights,
    maxNights: o.maxNights,
    maxGuests: o.maxGuests,
    allowPets: o.allowPets,
    weekdaysOnly: o.weekdaysOnly,
    stayFrom: o.stayFrom,
    stayTo: o.stayTo,
    expiresOn: o.expiresOn,
    deliverablesNote: o.deliverablesNote,
  };
}
