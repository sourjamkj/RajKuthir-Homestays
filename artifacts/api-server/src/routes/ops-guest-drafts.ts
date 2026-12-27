import { Router, type IRouter } from "express";

import { actOnDraft } from "../lib/guest-draft-actions";
import { createDraft, draftByCode, latestOpenDraft, igChatByHandle, igLastInbound, waLastInbound } from "../lib/guest-drafts";
import { LATEST_DRAFT_MINUTES, draftCard, normaliseHandle, windowClosedLine, windowClosesAt, type DraftAction } from "../lib/guest-drafts-rules";
import { ticketTarget } from "../lib/handoff-repo";
import { relayAnswer } from "../lib/handoff-rules";
import { splitMessage, withinReplyWindow } from "../lib/ig-rules";
import { MAX_PIECES } from "../lib/ig-bridge-rules";
import { collabBookingSteps, collabCodeIn, draftNeedsBookingSteps } from "../lib/collab-booking-rules";
import { getCollabEntryState } from "../lib/collab-negotiate";
import { collabCeilings } from "../lib/owner-settings-state";
import { findCoupon } from "../lib/coupons-repo";
import { db } from "@workspace/db";
import { logger } from "../lib/logger";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { notifyOwner } from "../lib/owner-alerts";

const router: IRouter = Router();

const authorised = (auth: string | undefined) => guestTokenMatches(auth, process.env["RYAN_TOKEN"]?.trim() ?? "");

/**
 * Agent Ryan drafts a reply for a guest (scripts/guest_draft.py; Bearer RYAN_TOKEN, 404 otherwise).
 * Nothing is sent: the site posts the exact text to the owner's Telegram with Send / Hermes / Cancel,
 * and only when the guest can still be written to. Body: { ig: "@handle" } or { ref: "Ref code" }, text.
 */
router.post("/ops/guest-drafts", async (req, res) => {
  if (!authorised(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text) {
    res.status(400).json({ message: relayAnswer(false, "Not drafted: the text is empty.") });
    return;
  }
  try {
    let target: { channel: "instagram" | "whatsapp"; target: string; who: string; lastInboundAt: Date | null } | null = null;
    const handle = normaliseHandle(req.body?.ig);
    if (handle) {
      const chat = await igChatByHandle(handle);
      if (chat) target = { channel: "instagram", target: chat.igsid, who: `@${chat.username}`, lastInboundAt: chat.lastInboundAt };
    } else if (typeof req.body?.ref === "string" && /^[A-HJ-NP-Z2-9]{6}$/.test(req.body.ref.trim())) {
      const found = await ticketTarget(req.body.ref.trim());
      if (found?.channel === "instagram") {
        const chat = await igLastInbound(found.target);
        target = { channel: "instagram", target: found.target, who: chat.username ? `@${chat.username}` : "the guest", lastInboundAt: chat.lastInboundAt };
      } else if (found?.channel === "whatsapp") {
        target = { channel: "whatsapp", target: found.target, who: `the guest on +${found.target.slice(0, 2)}…${found.target.slice(-4)}`, lastInboundAt: await waLastInbound(found.target) };
      }
    }
    if (!target) {
      res.status(404).json({ message: relayAnswer(false, "Not drafted: I can't find that guest's chat. Give their Instagram @handle or the Ref code from the alert.") });
      return;
    }
    const channelName = target.channel === "instagram" ? "Instagram" : "WhatsApp";
    const body = await withBookingSteps(text, target.channel, target.target);
    if (target.channel === "instagram" && splitMessage(body).length > MAX_PIECES) {
      res.status(413).json({ message: relayAnswer(false, `Not drafted: on Instagram this would take more than ${MAX_PIECES} messages. Shorten it.`) });
      return;
    }
    if (!withinReplyWindow(target.lastInboundAt)) {
      res.status(409).json({ message: relayAnswer(false, windowClosedLine(target.who, channelName, target.lastInboundAt)) });
      return;
    }
    const code = await createDraft({ channel: target.channel, target: target.target, who: target.who, body });
    const card = draftCard({ code, who: target.who, channelName, text: body, closesAt: windowClosesAt(target.lastInboundAt)! });
    await notifyOwner({ event: "message_draft", title: card.title, body: card.body, href: target.channel === "instagram" ? "/admin/instagram" : "/admin/whatsapp", dedupeKey: `guest-draft:${code}`, buttons: card.buttons });
    res.json({ code, message: `Draft #${code} for ${target.who} is in Telegram with Send and Hermes buttons. Nothing has been sent yet.` });
  } catch (error) {
    logger.error({ err: error }, "Could not make a guest draft");
    res.status(500).json({ message: relayAnswer(false, "Not drafted: the site hit an error. Nothing was sent.") });
  }
});

/**
 * A collab draft that makes an offer or gives a code gets the shared booking steps (owner, 27 Dec), built from
 * the code's own terms when it names one. The owner sees the full text on the card before Send.
 */
async function withBookingSteps(text: string, channel: "instagram" | "whatsapp", target: string): Promise<string> {
  const collabChat = channel === "instagram" && (await getCollabEntryState(target).catch(() => null)) !== null;
  if (!draftNeedsBookingSteps(text, collabChat)) return text;
  const named = collabCodeIn(text);
  const coupon = named ? await findCoupon(db, named).catch(() => null) : null;
  const c = collabCeilings();
  const steps = collabBookingSteps({
    channel,
    code: coupon?.code ?? null,
    free: (coupon?.kind ?? "free") === "free",
    minNights: coupon?.minNights ?? c.minNights,
    maxNights: coupon?.maxNights ?? null,
    maxGuests: coupon?.maxGuests ?? c.maxGuests,
    weekdaysOnly: coupon?.weekdaysOnly ?? c.weekdaysOnly,
    stayFrom: coupon?.stayFrom ?? null,
    stayTo: coupon?.stayTo ?? null,
    orMore: coupon ? coupon.maxNights === null : false,
    bookBy: coupon?.expiresOn ?? null,
  });
  return `${text}\n\n${steps}`;
}

const ACTIONS: Record<string, DraftAction> = { s: "send", h: "hermes", c: "cancel" };

/** The owner's tap or words on a draft (Ryan's guest_send.py, no AI). `latest` is the newest waiting draft. */
router.post("/ops/guest-drafts/:code/:action", async (req, res) => {
  if (!authorised(req.headers.authorization)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  const action = ACTIONS[String(req.params.action)];
  const code = String(req.params.code);
  if (!action || (code !== "latest" && !/^[A-HJ-NP-Z2-9]{6}$/.test(code))) {
    res.status(400).json({ message: "Invalid button." });
    return;
  }
  const draft = code === "latest" ? await latestOpenDraft() : await draftByCode(code);
  if (!draft) {
    res.status(404).json({ message: relayAnswer(false, code === "latest" ? `No draft is waiting from the last ${LATEST_DRAFT_MINUTES} minutes, so nothing was sent. Reply "send" to the draft message itself.` : `I don't know Draft #${code}. Nothing was sent.`) });
    return;
  }
  res.json({ message: await actOnDraft(draft, action) });
});

export default router;
