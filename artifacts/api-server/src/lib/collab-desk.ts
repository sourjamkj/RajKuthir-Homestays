/**
 * An accepted Instagram creator writing to the WhatsApp booking desk from their link: the desk ties the number
 * to the deal, welcomes them, sends the code if Sourja already approved it and it hasn't reached them, and
 * gives Sourja the number. Everything else they write goes to Hermes as usual.
 */
import { claimHandoff, sendDeskText } from "./collab-handoff";
import { deskWelcome, handoffTokenIn } from "./collab-handoff-rules";
import { getCollabEntryState } from "./collab-negotiate";
import { collabDealSummary } from "./collab-negotiation-rules";
import { codedCollabOfferForSender, latestCollabOfferForSender, markCollabCouponAndDelivery, type StoredCollabOffer } from "./collab-repo";
import { formatApprovedCollabOffer } from "./collab-rules";
import { logger } from "./logger";
import { notifyOwner } from "./owner-alerts";
import { setWaConversationCategory } from "./wa-webhook";

/** The approved-code message as WhatsApp gets it; the booking page follows as a button. */
export function whatsappOfferText(offer: StoredCollabOffer, code: string): string {
  return formatApprovedCollabOffer({
    channel: "whatsapp",
    handle: offer.handle,
    couponCode: code,
    proposedKind: offer.proposedKind,
    proposedValue: offer.proposedValue,
    minNights: offer.minNights,
    maxNights: offer.maxNights,
    maxGuests: offer.maxGuests,
    allowPets: offer.allowPets,
    weekdaysOnly: offer.weekdaysOnly,
    stayFrom: offer.stayFrom,
    stayTo: offer.stayTo,
    expiresOn: offer.expiresOn,
    deliverablesNote: offer.deliverablesNote,
  });
}

/** True when the message was a creator's first message from their desk link and the desk answered it. Never throws. */
export async function welcomeCreatorOnWhatsapp(phone: string, text: string | null): Promise<boolean> {
  const token = handoffTokenIn(text);
  if (!token) return false;
  try {
    const claim = await claimHandoff(token, phone);
    if (!claim) return false;
    if (claim.result === "taken") {
      logger.warn("A WhatsApp number sent a creator reference that another number already claimed");
      await notifyOwner({
        event: "guest_wants_host",
        title: "A creator reference was used from a second number",
        body: `+${phone} sent the WhatsApp reference of a creator deal that another number already holds. Hermes answers them as any guest; the deal stays with the first number.`,
        dedupeKey: `collab-desk-taken:${token}:${phone}`,
        href: "/admin/whatsapp",
      }).catch(() => undefined);
      return false;
    }
    // A repeat from the same number, or a lapsed reference: Hermes answers, with the deal in its case file.
    if (claim.result !== "claimed") return false;

    const [entry, offer] = await Promise.all([getCollabEntryState(claim.igsid).catch(() => null), codedCollabOfferForSender(claim.igsid).then((c) => c ?? latestCollabOfferForSender(claim.igsid)).catch(() => null)]);
    const handle = entry?.creatorHandle ?? offer?.handle ?? null;
    // Approved, but the code never reached them (Instagram window closed or the send failed): it goes here now.
    const code = offer?.couponCode && offer.status !== "sent" ? offer.couponCode : null;
    const welcome = deskWelcome({ handle, nights: entry?.proposedNights ?? offer?.maxNights ?? null, guests: entry?.proposedParty ?? offer?.maxGuests ?? null, codeFollows: Boolean(code), codeSent: offer?.couponCode && !code ? offer.couponCode : null });
    const greeted = await sendDeskText(phone, welcome);
    let codeLine = offer?.couponCode
      ? offer.status === "sent" ? `Code ${offer.couponCode} already reached them on Instagram.` : `Code ${offer.couponCode} has NOT reached them yet.`
      : "No code yet: it waits for your Approve.";
    if (code && offer) {
      // Sent even when the welcome failed: an approved code must reach them, or Sourja hears plainly that it didn't.
      const offerText = whatsappOfferText(offer, code);
      const sent = await sendDeskText(phone, offerText, code);
      if (sent.ok) {
        await markCollabCouponAndDelivery(offer.id, { status: "sent", couponId: offer.couponId!, couponCode: code, offerText });
        codeLine = `Code ${code} sent to them here on WhatsApp just now.${sent.buttonError ? ` The Book online button didn't go (${sent.buttonError}), so they have no link to the booking page.` : ""}`;
      } else {
        codeLine = `Code ${code} has NOT reached them: the WhatsApp send failed (${sent.error}). Send it from the console.`;
      }
    }
    await setWaConversationCategory(phone, "collab", null).catch(() => undefined);
    await notifyOwner({
      event: "guest_wants_host",
      title: `${handle ?? "A creator"} moved to WhatsApp`,
      body: `${entry ? collabDealSummary(entry, offer?.deliverablesNote ?? null) : `Handle: ${handle ?? "not known"}`}\nWhatsApp: +${phone} (you can call them)\n${codeLine}${greeted.ok ? "" : `\nThe desk's welcome didn't go: ${greeted.error}.`}`,
      dedupeKey: `collab-desk:${token}`,
      href: "/admin/whatsapp",
    }).catch(() => undefined);
    return greeted.ok;
  } catch (error) {
    logger.error({ err: error }, "Creator WhatsApp handover failed; Hermes answers instead");
    return false;
  }
}
