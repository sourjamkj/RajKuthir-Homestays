import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { hermesCouponQuote, priceCheck, readParty, startGuestBookingHold } from "../routes/book";
import { pool } from "@workspace/db";
import { acceptWaFlowSubmission } from "./wa-flow-enquiry";
import { logger } from "./logger";
import {
  expectedPhoneNumberIdMatches,
  parseWaFlowAnswers,
} from "./wa-flow-rules.ts";
import { shouldAutoReply } from "./wa-webhook-rules.ts";
import { hermesGuestThreadsOn, hermesInstagramOn, hermesMay, instagramOn } from "./owner-settings-state.ts";
import { bookUrlFor, igWhatsappHandoffOn, igWhatsappHandoffResult } from "./mcp-guest-rules.ts";
import { guestApiSendingOn } from "./whatsapp-mode";
import { registerCollabTools } from "./mcp-collab";
import { approvedKnowledgeText } from "./whatsapp-knowledge";
import { withinReplyWindow } from "./ig-rules.ts";
import { guestKeyFromPhone, REQUEST_KINDS, REQUEST_STATUSES } from "./guest-requests-rules.ts";
import { guestKeyForIg, linkIgToPhone, listGuestRequests, trackGuestRequest } from "./guest-requests";
import { recordGuestQuote } from "./guest-quotes";
import { balanceOnlineLink, balancePaymentLink } from "./balance-payment";
import { balanceSettled, guestDues } from "./invoices";
import { notifyOwner } from "./owner-alerts";
import { normalisePhone, todayInIndia } from "./guest-lookup";
import { depositTokenFor } from "./deposit-repo";
import { SITE_ORIGIN } from "./seo";
import { rupees } from "./whatsapp-templates";
import { sendInteractive, toWhatsappNumber } from "./whatsapp-client";
import { getOrCreateConversation, storeOutbound } from "./wa-webhook";
import type { QuoteParty } from "./guest-quotes-rules.ts";
import { stayIdsVerified } from "./guest-onboarding-repo";
import { extraGuestNote, MAX_HEADS_INPUT } from "./party.ts";

const flowResponseSchema = z
  .object({
    flow_token: z.string().max(512).optional(),
    check_in: z.string(),
    check_out: z.string(),
    adults: z.union([z.string(), z.number()]),
    children: z.union([z.string(), z.number()]),
    bringing_pets: z.union([z.boolean(), z.string()]),
    pet_count: z.union([z.string(), z.number()]).optional(),
  })
  .strict();

/**
 * The guest-facing connector for the WhatsApp agent (Hermes) at /mcp/guest.
 *
 * Unlike the owner's connector (mcp-tools.ts), it exposes only guest-safe
 * capabilities: live availability/pricing and a temporary Book & Pay hold
 * for the guest's own accepted dates. It never exposes the owner's tools,
 * guest lists, existing bookings or cancellations. A change to the guest's
 * own stay waits for the owner's Approve, except added guests, which wait only
 * for the guest's payment (request_stay_change).
 */

const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

const acceptedQuoteSchema = z.object({
  checkIn: ISO,
  checkOut: ISO,
  adults: z.number().int().min(1).max(MAX_HEADS_INPUT),
  children: z.number().int().min(0).max(MAX_HEADS_INPUT),
  pets: z.number().int().min(0).max(4),
  totalPaise: z.number().int().positive().safe(),
  advancePaise: z.number().int().nonnegative().safe(),
  offerStep: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  coupon: z.string().trim().min(4).max(40).optional(),
});

function stayFieldsMatch(
  q: { checkIn: string; checkOut: string; adults: number; children: number; pets: number },
  i: { checkIn: string; checkOut: string; adults: number; children: number; pets: number },
): boolean {
  return q.checkIn === i.checkIn && q.checkOut === i.checkOut && q.adults === i.adults && q.children === i.children && q.pets === i.pets;
}

/** A hold made by an agent becomes (or continues) the guest's booking thread, one per guest across both channels. */
async function recordHoldThread(guestKey: string | null, reference: string, channel: "whatsapp" | "instagram"): Promise<void> {
  if (!guestKey || !hermesGuestThreadsOn()) return;
  await trackGuestRequest(guestKey, {
    kind: "booking",
    status: "waiting_on_guest",
    note: `Hold ${reference}: payment link sent on ${channel === "instagram" ? "Instagram" : "WhatsApp"}, waiting for the advance`,
    channel,
  }).catch(() => undefined);
}

/**
 * The one booking a guest's number points to. Money is only ever talked about for exactly one match: with none
 * or several, the owner is alerted and nothing is quoted. A stay counts until a week after check-out.
 */
async function stayForDues(phone: string): Promise<{ id: string } | { count: number }> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM bookings
      WHERE status = 'confirmed' AND check_out >= $2::date - 7
        AND right(regexp_replace(coalesce(guest_phone, ''), '\\D', '', 'g'), 10) = $1
      LIMIT 2`,
    [phone, todayInIndia()],
  );
  return rows.length === 1 ? rows[0]! : { count: rows.length };
}

async function refuseDues(who: string, why: string) {
  await notifyOwner({
    event: "payment_submitted",
    title: "A guest is asking about their dues",
    body: `${who}: ${why} Hermes quoted no figures. Please reply to them.`,
    href: "/admin/desk",
    dedupeKey: `dues-unmatched:${who}:${todayInIndia()}`,
  });
  return json({ matched: false, note: "Quote no figure, reference or booking detail. Say our host Sourja will confirm it shortly (he has been told). On Instagram, you may also ask them to message us on WhatsApp from the number on their booking." });
}

/**
 * An Instagram hold continues on WhatsApp: the same quote goes to the guest's number as the approved rk_enquiry_quote
 * template, so they can reply there and Hermes carries on in the same guest thread. Never for a resumed hold (already sent).
 */
async function continueIgOnWhatsapp(enquiryId: string, phone: string): Promise<{ sent: boolean; note: string } | undefined> {
  if (!igWhatsappHandoffOn() || !guestApiSendingOn()) return undefined;
  try {
    // Dynamic import, like ig-bridge: enquiry-actions pulls in invoices and the whole send path.
    const { sendEnquiryQuote } = await import("./enquiry-actions");
    const sent = await sendEnquiryQuote(enquiryId);
    if (!sent.ok) logger.warn({ enquiryId, status: sent.status }, "Instagram hold: WhatsApp hand-off not sent");
    else logger.info({ enquiryId }, "Instagram hold continued on WhatsApp");
    return igWhatsappHandoffResult(sent.ok && sent.body.delivery === "api", phone);
  } catch (err) {
    logger.warn({ enquiryId, err: err instanceof Error ? err.message : "unknown" }, "Instagram hold: WhatsApp hand-off failed");
    return igWhatsappHandoffResult(false, phone);
  }
}

function holdResponse(
  result: Extract<Awaited<ReturnType<typeof startGuestBookingHold>>, { ok: true }>,
  whatsapp?: { sent: boolean; note: string },
) {
  return json({
    ...(whatsapp ? { whatsapp } : {}),
    ...(result.resumed
      ? {
          note: "This guest already has this exact hold (it may have been started on the other channel, WhatsApp or Instagram). Share this same link and say the booking is already in progress; never start a second one.",
        }
      : {}),
    holdCreated: true,
    confirmed: false,
    reference: result.reference,
    payUrl: result.payUrl,
    holdExpiresAt: result.holdExpiresAt,
    totalPaise: result.totalPaise,
    advancePaise: result.advancePaise,
    resumed: result.resumed,
    paymentInstructions: {
      onlinePaymentAutoConfirmsOnlyAfterProviderVerification: result.onlinePayment,
      upiAvailable: result.upiAvailable,
      upiUtrOrScreenshotNeedsOwnerVerification: result.upiAvailable,
    },
  });
}

/** Hermes's quote, onto the guest's file (WhatsApp number from the stored message, never from the agent). */
async function quoteForGuestFile(
  who: { messageId?: string; igsid?: string },
  party: QuoteParty,
  totalPaise: number,
  advancePaise: number,
): Promise<void> {
  let guestKey: string | null = null;
  let channel: "whatsapp" | "instagram" = "whatsapp";
  try {
    if (who.igsid) {
      guestKey = await guestKeyForIg(who.igsid);
      channel = "instagram";
    } else if (who.messageId) {
      const { rows } = await pool.query<{ phone: string }>(
        `SELECT phone FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'inbound' AND created_at > now() - interval '7 days' LIMIT 1`,
        [who.messageId],
      );
      guestKey = rows[0] ? guestKeyFromPhone(rows[0].phone) : null;
    }
  } catch {
    return; // A quote must never fail over its log line.
  }
  await recordGuestQuote({ ...party, guestKey, channel, sentBy: "hermes", totalPaise, advancePaise });
}

export function buildGuestMcpServer(): McpServer {
  const server = new McpServer({ name: "raj-kuthir-guest", version: "1.0.0" });

  server.registerTool(
    "quote_stay",
    {
      title: "Price and availability for a stay",
      description:
        "Is Raj Kuthir Homestays – Sobuj Potro (the whole 2-bedroom villa) free for these dates, and what does the stay cost? " +
        "Same answer as the website's booking page. checkOut is the day the guest leaves. Any number of guests is welcome and priced here; never refuse or hand off because of the number. " +
        `${extraGuestNote()} (already inside totalPaise; extraGuestPaise is that part for the whole stay). ` +
        "Money is in paise (₹1 = 100 paise). When not available, nextFree lists the nearest free dates and reason says why " +
        "(taken, or a peak period's minimum stay). When available, bookUrl opens the website's Book & Pay with this stay filled in (list price only). " +
        "offerStep (0, 1 or 2) asks for the owner's direct-booking offer: agentOffer gives the price at that step and canOffer says whether a higher step " +
        "would cost the guest less. At step 1 or 2 the price in acceptedQuote is the offer price, which only the WhatsApp hold (start_stay_booking) honours. " +
        "coupon: a code the guest typed themselves (like RK-AB12-CD34). The server checks it and prices the stay with it; a code replaces the offer (offerStep is ignored). " +
        "If it is refused, couponError says why in words you can pass on, and the price shown is the list price. Never guess, complete or invent a code. " +
        "Always identify the guest you are quoting: messageId (the guest's latest WhatsApp message id) on WhatsApp, or igsid (from the '[Instagram guest id: ...]' line) on Instagram, so the quote shows in our host's guest file.",
      inputSchema: {
        messageId: z.string().min(5).max(128).optional(),
        igsid: z.string().regex(/^\d{1,32}$/).optional(),
        checkIn: ISO,
        checkOut: ISO,
        adults: z.number().int().min(1).max(MAX_HEADS_INPUT),
        children: z.number().int().min(0).max(MAX_HEADS_INPUT).optional(),
        pets: z.number().int().min(0).max(4).optional(),
        offerStep: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
        coupon: z.string().trim().min(4).max(40).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ offerStep: asked = 0, coupon, messageId, igsid, ...args }) => {
      // Owner switch: off means list price only. A code replaces the offer, never stacks with it.
      const offerStep = hermesMay("offers") && !coupon ? asked : 0;
      const read = readParty(args);
      if (!read.ok) return { content: [{ type: "text" as const, text: read.error }], isError: true };
      const quote = await priceCheck(read.party, offerStep);
      // The guest file shows every price Hermes gives, before any hold. Logged at the price the guest sees.
      const logQuote = (totalPaise: number, advancePaise: number) => quoteForGuestFile({ messageId, igsid }, read.party, totalPaise, advancePaise);
      if (coupon && quote.available) {
        const coded = await hermesCouponQuote(read.party, coupon);
        if (!coded.ok) {
          if (quote.totalPaise !== undefined && quote.advancePaise !== undefined) await logQuote(quote.totalPaise, quote.advancePaise);
          return json({ ...quote, agentOffer: undefined, couponError: coded.error });
        }
        const { totalPaise, advancePaise, balancePaise } = coded.quote;
        await logQuote(totalPaise, advancePaise);
        return json({
          ...quote,
          agentOffer: undefined,
          totalPaise,
          advancePaise,
          balancePaise,
          coupon: { code: coded.coupon.code, label: coded.coupon.label, discountPaise: coded.discountPaise },
          acceptedQuote: { ...read.party, totalPaise, advancePaise, offerStep: 0, coupon: coded.coupon.code },
        });
      }
      const offer = quote.available ? quote.agentOffer : null;
      if (offer) await logQuote(offer.totalPaise, offer.advancePaise);
      return json({
        ...quote,
        ...(quote.available && offer
          ? {
              acceptedQuote: {
                ...read.party,
                totalPaise: offer.totalPaise,
                advancePaise: offer.advancePaise,
                offerStep,
              },
              // The website charges the list price, so it is only offered at step 0.
              ...(offer.percent === 0 ? { bookUrl: bookUrlFor(read.party) } : {}),
            }
          : {}),
      });
    },
  );

  server.registerTool(
    "start_stay_booking",
    {
      title: "Hold dates and create a payment link",
      description:
        "Use ONLY after the guest has explicitly accepted the exact quote from quote_stay. Copy the acceptedQuote object exactly from that tool result, and pass messageId: the id of the guest's latest inbound WhatsApp message in this chat (the server takes the guest's number from it; never supply a phone number). This creates a temporary hold and secure Book & Pay link, NOT a confirmed booking. The server rechecks dates, party and price; if anything changed it refuses and returns the updated quote for the guest to accept again. Verified Cashfree/Razorpay online payment confirms automatically through the existing payment service. UPI QR/UTR or a screenshot is NOT verified payment and stays pending for owner verification. Never claim the booking is confirmed merely because a payment claim or screenshot was sent.",
      inputSchema: {
        name: z.string().trim().min(2).max(120),
        // The guest's number comes from Meta's signed message, never from the agent (same rule as create_guest_enquiry).
        messageId: z.string().min(5).max(128),
        email: z.string().trim().email().max(200).optional(),
        requests: z.string().trim().max(1000).optional(),
        checkIn: ISO,
        checkOut: ISO,
        adults: z.number().int().min(1).max(MAX_HEADS_INPUT),
        children: z.number().int().min(0).max(MAX_HEADS_INPUT),
        pets: z.number().int().min(0).max(4),
        acceptedQuote: acceptedQuoteSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ acceptedQuote, messageId, ...input }) => {
      if (!stayFieldsMatch(acceptedQuote, input)) {
        logger.warn({ reason: "quote_mismatch" }, "WhatsApp hold refused");
        return { content: [{ type: "text" as const, text: "The stay details do not match the accepted quote. Re-check availability and ask the guest to accept the current quote." }], isError: true };
      }

      if (!hermesMay("hold")) {
        return { content: [{ type: "text" as const, text: "Holding dates is switched off. Hand off to the host." }], isError: true };
      }
      if (acceptedQuote.offerStep && !hermesMay("offers")) {
        return { content: [{ type: "text" as const, text: "Discount offers are switched off. Quote the list price again." }], isError: true };
      }
      const { rows } = await pool.query<{ phone: string }>(
        `SELECT phone FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'inbound' AND created_at > now() - interval '24 hours' LIMIT 1`,
        [messageId],
      );
      const phone = rows[0]?.phone;
      if (!phone || !shouldAutoReply(phone)) {
        // Only the id's shape is logged (a real Meta id starts "wamid."), never the guest's number.
        logger.warn(
          { reason: phone ? "auto_reply_off" : "message_not_found", idLooksLikeMeta: messageId.startsWith("wamid."), idLength: messageId.length },
          "WhatsApp hold refused",
        );
        return { content: [{ type: "text" as const, text: "No recent WhatsApp message from this guest was found. Hand off to the host." }], isError: true };
      }
      const result = await startGuestBookingHold({ ...input, phone, acceptedQuote });
      if (!result.ok) {
        logger.warn({ reason: result.reason }, "WhatsApp hold refused");
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          isError: true,
        };
      }
      await recordHoldThread(guestKeyFromPhone(phone), result.reference, "whatsapp");
      return holdResponse(result);
    },
  );

  server.registerTool(
    "start_ig_stay_booking",
    {
      title: "Hold dates and create a payment link for an Instagram guest",
      description:
        "Use on Instagram ONLY after the guest has explicitly accepted the exact quote from quote_stay AND given their full name and 10-digit Indian mobile number. Copy acceptedQuote verbatim from quote_stay, pass igsid from the '[Instagram guest id: ...]' system line (never invent or ask for igsid), and pass name and phone from the guest. Creates a temporary hold and secure Book & Pay link (payUrl), NOT a confirmed booking.",
      inputSchema: {
        igsid: z.string().regex(/^\d{1,32}$/),
        name: z.string().trim().min(2).max(120),
        phone: z.string().trim().min(8).max(24),
        email: z.string().trim().email().max(200).optional(),
        requests: z.string().trim().max(1000).optional(),
        checkIn: ISO,
        checkOut: ISO,
        adults: z.number().int().min(1).max(MAX_HEADS_INPUT),
        children: z.number().int().min(0).max(MAX_HEADS_INPUT),
        pets: z.number().int().min(0).max(4),
        acceptedQuote: acceptedQuoteSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ acceptedQuote, igsid, phone, ...input }) => {
      if (!stayFieldsMatch(acceptedQuote, input)) {
        logger.warn({ reason: "quote_mismatch" }, "Instagram hold refused");
        return { content: [{ type: "text" as const, text: "The stay details do not match the accepted quote. Re-check availability and ask the guest to accept the current quote." }], isError: true };
      }
      if (!hermesMay("hold")) {
        return { content: [{ type: "text" as const, text: "Holding dates is switched off. Hand off to the host." }], isError: true };
      }
      if (acceptedQuote.offerStep && !hermesMay("offers")) {
        return { content: [{ type: "text" as const, text: "Discount offers are switched off. Quote the list price again." }], isError: true };
      }
      if (!instagramOn() || !hermesInstagramOn()) {
        return { content: [{ type: "text" as const, text: "Instagram auto-reply is switched off. Hand off to the host." }], isError: true };
      }
      const { rows } = await pool.query<{ state: string; last_inbound_at: Date | null }>(
        `SELECT state, last_inbound_at FROM ig_conversations WHERE igsid = $1 LIMIT 1`,
        [igsid],
      );
      const conv = rows[0];
      if (!conv || conv.state !== "bot" || !withinReplyWindow(conv.last_inbound_at)) {
        logger.warn({ reason: conv ? `state_${conv.state}_or_window_closed` : "igsid_not_found" }, "Instagram hold refused");
        return { content: [{ type: "text" as const, text: "No active Instagram DM window was found for this guest. Hand off to the host." }], isError: true };
      }
      const result = await startGuestBookingHold({ ...input, phone, acceptedQuote, channel: "instagram" });
      if (!result.ok) {
        logger.warn({ reason: result.reason }, "Instagram hold refused");
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }], isError: true };
      }
      // The same mobile on WhatsApp and Instagram is one guest: one case file, one booking thread, one hold.
      if (hermesGuestThreadsOn()) await linkIgToPhone(igsid, phone).catch(() => undefined);
      await recordHoldThread(guestKeyFromPhone(phone), result.reference, "instagram");
      // The WhatsApp quote is priced from the rate card, so an offer-step price stays on Instagram only.
      const handOff = !result.resumed && !acceptedQuote.offerStep;
      return holdResponse(result, handOff ? await continueIgOnWhatsapp(result.enquiryId, phone) : undefined);
    },
  );

  server.registerTool(
    "create_guest_enquiry",
    {
      title: "Accept a WhatsApp booking enquiry",
      description:
        "Accept a validated Meta WhatsApp booking Flow response by its inbound WhatsApp message id. The server verifies that the submitted answers match the stored signed-webhook response and derives the guest phone from that record; never supply or infer a guest phone number. Returns an enquiry reference and current availability/quotation status. This records an enquiry only and never books or blocks dates.",
      inputSchema: {
        messageId: z.string().min(5).max(128),
        response: flowResponseSchema,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ messageId, response }) => {
      const { rows } = await pool.query<{ phone: string; payload: unknown }>(
        `SELECT phone, payload FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'inbound' LIMIT 1`,
        [messageId],
      );
      const stored = rows[0];
      const payload = stored?.payload as
        | {
            type?: string;
            phone_number_id?: string | null;
            interactive?: {
              type?: string;
              nfm_reply?: { name?: string; response_json?: unknown };
            };
          }
        | undefined;
      const responseJson = payload?.interactive?.nfm_reply?.response_json;
      const storedAnswers = parseWaFlowAnswers(responseJson);
      const suppliedAnswers = parseWaFlowAnswers(response);
      if (
        !stored ||
        !expectedPhoneNumberIdMatches(payload?.phone_number_id) ||
        payload?.type !== "interactive" ||
        payload.interactive?.type !== "nfm_reply" ||
        payload.interactive.nfm_reply?.name !== "flow" ||
        !storedAnswers ||
        !suppliedAnswers ||
        JSON.stringify(storedAnswers) !== JSON.stringify(suppliedAnswers) ||
        !shouldAutoReply(stored.phone)
      ) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                accepted: false,
                error: "No eligible booking enquiry was found.",
              }),
            },
          ],
          isError: true,
        };
      }
      const result = await acceptWaFlowSubmission({
        messageId,
        senderPhone: stored.phone,
        responseJson,
      });
      const { newlyCreated: _newlyCreated, ...publicResult } = result;
      return json(publicResult);
    },
  );

  server.registerTool(
    "send_stay_page",
    {
      title: "Send the staying guest their stay page button",
      description:
        "Use when a guest checking in today or staying now asks for the Wi-Fi, contacts, house rules or their stay page, or for help with check-in. Pass messageId (their latest WhatsApp message id); the stay comes from their number, never from you. " +
        "The server sends them a WhatsApp button to their stay page: the ID upload, the deposit payment once every ID has passed, then the Wi-Fi, contacts and house rules once every guest's ID is verified and no balance is left, which close at the 11 am check-out. " +
        "It opens on check-in day only. After it is sent, say in one line that the button is just above; never type the Wi-Fi, contacts or link yourself. If it is not sent, pass the reason on kindly.",
      inputSchema: { messageId: z.string().min(5).max(128) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ messageId }) => {
      // The guest's number comes from the stored message, never from the agent (as for holds).
      const { rows } = await pool.query<{ phone: string }>(
        `SELECT phone FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'inbound' AND created_at > now() - interval '7 days' LIMIT 1`,
        [messageId],
      );
      const last10 = normalisePhone(rows[0]?.phone);
      const to = toWhatsappNumber(rows[0]?.phone);
      if (!last10 || !to) return { content: [{ type: "text" as const, text: "No guest found for that messageId." }], isError: true };
      const today = todayInIndia();
      const { rows: stays } = await pool.query<{ id: string }>(
        `SELECT id FROM bookings
          WHERE status = 'confirmed' AND check_in <= $2::date AND check_out >= $2::date
            AND right(regexp_replace(coalesce(guest_phone, ''), '\\D', '', 'g'), 10) = $1
          ORDER BY check_in DESC LIMIT 1`,
        [last10, today],
      );
      if (!stays[0]) return json({ sent: false, reason: "No stay checks in today or is under way on this number; the stay page opens on check-in day." });
      const deposit = await depositTokenFor(stays[0].id);
      if (!deposit) return { content: [{ type: "text" as const, text: "This stay has no stay page yet; hand off." }], isError: true };
      const idsVerified = await stayIdsVerified(stays[0].id);
      const body = !deposit.paid
        ? idsVerified
          ? "Here is your stay page. Your IDs have passed: pay the refundable ₹2,500 security deposit there, and the Wi-Fi, contacts and house rules open on the same page."
          : "Here is your stay page. Add a photo ID for every guest there. The security deposit opens on the same page once every ID has passed."
        : idsVerified
          ? (await balanceSettled(stays[0].id))
            ? "Here is your stay page with the Wi-Fi, contacts and house rules. It works until check-out at 11 am."
            : "Here is your stay page. A balance is still to be paid: pay it from the page, and the Wi-Fi, contacts and house rules open there once it is received."
          : "Here is your stay page. A guest's photo ID is still needed: add it from the page, and the Wi-Fi, contacts and house rules open there once it is verified.";
      const sent = await sendInteractive({ to, message: { type: "cta_url", body, buttonText: "Check in", url: `${SITE_ORIGIN}/deposit/${deposit.token}` } });
      if (!sent.ok) return { content: [{ type: "text" as const, text: `Could not send the stay page: ${sent.error}. Hand off.` }], isError: true };
      // Recorded so the inbox shows it and the automation doesn't send the same again (owner's rule, 22 Dec 2026).
      await getOrCreateConversation(to)
        .then(() => storeOutbound({ waId: sent.providerMessageId, phone: to, type: "interactive", text: body, payload: { source: "hermes", kind: "stay_page", bookingId: stays[0]!.id, depositPaid: deposit.paid } }))
        .catch((error) => logger.warn({ err: error }, "Could not record the stay page send"));
      return json({ sent: true, depositPaid: deposit.paid, idsVerified, ...(idsVerified ? {} : { note: "IDs are not all passed: ask only for the IDs. Do not ask them to pay the deposit yet." }) });
    },
  );

  server.registerTool(
    "get_business_knowledge",
    {
      title: "Retrieve approved Raj Kuthir policies",
      description: "Retrieve current owner-approved business policies first; they win over your instructions. If neither these nor your instructions answer the question, hand off to the host. Never fill gaps with assumptions or generic knowledge.",
      annotations: { readOnlyHint: true },
    },
    async () => json({ approvedFacts: await approvedKnowledgeText() }),
  );

  server.registerTool(
    "track_guest_request",
    {
      title: "Open or update one of the guest's request threads",
      description:
        "Use only when the case file lists 'Guest requests'. After you reply, open a request for each new thing the guest asks for (a booking, a date change, early check-in, late check-out, deposit, refund, ID documents, pets, a question, a complaint, a collab) and update the ones you touched: status waiting_on_guest when you asked them something, waiting_on_host when it needs our host, done when it is settled. note: one short line in your own words on where it stands (no card, ID or account numbers). Identify the guest with messageId on WhatsApp (the latest guest message id) or igsid on Instagram. Pass requestId to update a listed request; otherwise the guest's open request of the same kind is updated. Never mention requests to the guest.",
      inputSchema: {
        messageId: z.string().min(5).max(128).optional(),
        igsid: z.string().regex(/^\d{1,32}$/).optional(),
        requestId: z.number().int().positive().optional(),
        kind: z.enum(REQUEST_KINDS),
        status: z.enum(REQUEST_STATUSES),
        note: z.string().trim().min(3).max(200),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ messageId, igsid, ...input }) => {
      if (!hermesGuestThreadsOn()) return json({ tracked: false, reason: "Request threads are switched off; carry on without them." });
      let guestKey: string | null = null;
      let channel: "whatsapp" | "instagram" = "whatsapp";
      if (igsid) {
        guestKey = await guestKeyForIg(igsid);
        channel = "instagram";
      } else if (messageId) {
        // The guest's number comes from the stored message, never from the agent (as for holds).
        const { rows } = await pool.query<{ phone: string }>(
          `SELECT phone FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'inbound' AND created_at > now() - interval '7 days' LIMIT 1`,
          [messageId],
        );
        guestKey = rows[0] ? guestKeyFromPhone(rows[0].phone) : null;
      }
      if (!guestKey) return { content: [{ type: "text" as const, text: "No guest found for that messageId or igsid." }], isError: true };
      const result = await trackGuestRequest(guestKey, { ...input, channel });
      if ("error" in result) return { content: [{ type: "text" as const, text: result.error }], isError: true };
      const open = await listGuestRequests(guestKey);
      return json({ tracked: true, requestId: result.id, created: result.created, open: open.map(({ id, kind, status, note }) => ({ id, kind, status, note })) });
    },
  );

  server.registerTool(
    "request_stay_change",
    {
      title: "Add guests to a confirmed stay, or ask the host for more nights, pets or a room heater",
      description:
        "Use when a guest with a confirmed booking asks for more guests, more nights (free nights right before or after their stay) or more pets, from any channel (website, Booking.com, Airbnb, MakeMyTrip). MORE GUESTS ALONE need no approval, whatever the number: the server prices them and gives the guest a payment link at once, and the stay changes by itself once it is paid; say what the result tells you and never hand off or say the host will confirm. On Instagram pass igsid instead of messageId; there it only adds guests. Everything else goes to the host as below. Pass messageId (the id on the first line of the guest's latest WhatsApp message; the server takes the guest's number from it, never supply one), only what changes: the NEW check-in and/or check-out, and the NEW total of guests and/or pets (not the difference); anything left out stays as booked. Pass reference only if the server asks which booking. The server finds their booking and prices the change. For nights, pets or a heater it sends it to the host for approval and never changes the booking: after the host approves, the guest gets a payment link on WhatsApp, and the booking changes only once that is paid. For those, tell the guest the price and that the host will confirm; never say it is approved or confirmed. A room heater is ₹400 a day: when a guest with a booking wants one and agrees to pay, pass heaterDays (the days they asked for, or the nights of their stay), alone or with other changes; the same host approval and payment link follow, and the charge is recorded on the booking. Fewer nights, guests or pets, early check-in or late check-out are not for this tool: hand those off as usual. If it returns an error, follow its text.",
      inputSchema: {
        messageId: z.string().min(5).max(128).optional(),
        igsid: z.string().regex(/^\d{1,32}$/).optional(),
        reference: z.string().trim().min(5).max(40).optional(),
        checkIn: ISO.optional(),
        checkOut: ISO.optional(),
        guests: z.number().int().min(1).max(MAX_HEADS_INPUT).optional(),
        pets: z.number().int().min(0).max(6).optional(),
        heaterDays: z.number().int().min(1).max(30).optional().describe("Days of room heater (₹400 a day), only once the guest has agreed to pay for it"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ messageId, igsid, ...input }) => {
      if (igsid) {
        // The mobile this Instagram account gave for its own hold (linkIgToPhone), never one from the agent.
        const key = await guestKeyForIg(igsid);
        const phone = key.startsWith("p:") ? key.slice(2) : null;
        const guestsAlone = input.guests !== undefined && !input.checkIn && !input.checkOut && input.pets === undefined && !input.heaterDays;
        if (!phone || !guestsAlone) {
          return {
            content: [{ type: "text" as const, text: "This can't be done from Instagram. Ask the guest to send the same request on WhatsApp to +91 84201 13934 from the number on their booking; it is handled there." }],
            isError: true,
          };
        }
        const { requestStayChange } = await import("./stay-change-service");
        const result = await requestStayChange({ phone, channel: "instagram", guests: input.guests, reference: input.reference });
        if (!result.ok) return { content: [{ type: "text" as const, text: result.text }], isError: true };
        return json({ sentToHost: !result.paymentLinkSent && !result.applied, approvalNeeded: !result.paymentLinkSent && !result.applied, pricePaise: result.quotedPaise, instruction: result.text });
      }
      const { rows } = await pool.query<{ phone: string }>(
        `SELECT phone FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'inbound' AND created_at > now() - interval '24 hours' LIMIT 1`,
        [messageId ?? ""],
      );
      const phone = rows[0]?.phone;
      if (!phone || !shouldAutoReply(phone)) {
        return { content: [{ type: "text" as const, text: "No recent WhatsApp message from this guest was found. Hand off to the host." }], isError: true };
      }
      // Dynamic import, like the other send paths: the service pulls in Razorpay and the WhatsApp sender.
      const { requestStayChange } = await import("./stay-change-service");
      const result = await requestStayChange({ phone, ...input });
      if (!result.ok) return { content: [{ type: "text" as const, text: result.text }], isError: true };
      return json({ sentToHost: !result.paymentLinkSent && !result.applied, approvalNeeded: !result.paymentLinkSent && !result.applied, pricePaise: result.quotedPaise, duplicate: result.duplicate, instruction: result.text });
    },
  );

  server.registerTool(
    "get_balance_payment",
    {
      title: "How the guest pays the balance of their stay",
      description:
        "Use when a guest replies UPI or ONLINE (or asks how to pay what is left of their stay) after our balance reminder. Pass messageId (the latest guest message id) and method: \"upi\" for our UPI details, \"online\" for a secure Razorpay link (card, net banking or UPI on Razorpay's page). The guest's stay and the amount come from our records, never from you or the guest. Share exactly what it returns; never type an amount, UPI ID or link yourself. If it says nothing is owed, thank them. If it returns an error, hand off to the host.",
      inputSchema: {
        messageId: z.string().min(5).max(128),
        method: z.enum(["upi", "online"]),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ messageId, method }) => {
      // The guest's number comes from the stored message, never from the agent (as for holds).
      const { rows } = await pool.query<{ phone: string }>(
        `SELECT phone FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'inbound' AND created_at > now() - interval '7 days' LIMIT 1`,
        [messageId],
      );
      const phone = normalisePhone(rows[0]?.phone);
      if (!phone) return { content: [{ type: "text" as const, text: "No guest found for that messageId." }], isError: true };
      const match = await stayForDues(phone);
      if (!("id" in match) && match.count > 1) return refuseDues(`Number ending ${phone.slice(-4)}`, "More than one booking is on this number.");
      const stays = "id" in match ? [match] : [];
      for (const stay of stays) {
        if (method === "online") {
          const out = await balanceOnlineLink(stay.id);
          if (out.ok) return json({ method, amountRupees: rupees(out.link.amountPaise), reference: out.link.reference, payLink: out.link.url, linkValidUntil: out.link.expiresAt.toISOString().slice(0, 10), note: "Share the link and amount. The payment is matched to the stay by itself." });
          if (out.status !== 409) return { content: [{ type: "text" as const, text: out.error }], isError: true };
        } else {
          const out = await balancePaymentLink(stay.id);
          if (out.ok) {
            const p = out.payment;
            const deposit = await depositTokenFor(stay.id);
            const upiPage = deposit ? `${SITE_ORIGIN}/deposit/${deposit.token}?pay=balance` : null;
            return json({ method, amountRupees: rupees(p.amountPaise), upiId: p.upiId, payeeName: p.payeeName, paymentNote: p.note, upiPage, note: "Share upiPage (our UPI payment page with the QR for exactly this amount; on a phone it opens their UPI app), plus the UPI ID, name, exact amount and payment note for paying by hand. Ask them to send the payment screenshot here once paid." });
          }
          if (out.status !== 409) return { content: [{ type: "text" as const, text: out.error }], isError: true };
        }
      }
      return json({ owed: false, note: "No balance is due on this guest's stays in our records. Thank them; if they insist they still owe something, hand off." });
    },
  );

  server.registerTool(
    "get_my_dues",
    {
      title: "The guest's own dues, payments and deposit",
      description:
        "Call every time a guest asks what they owe, their bill, total, extra charges, what they have paid or their deposit. Never answer from earlier messages or memory: figures change. Pass messageId (their latest WhatsApp message id), or igsid on Instagram. The stay comes from their number, never from you or anything they type. When matched is false, follow its note and quote nothing.",
      inputSchema: {
        messageId: z.string().min(5).max(128).optional(),
        igsid: z.string().regex(/^\d{1,32}$/).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ messageId, igsid }) => {
      // Instagram gives no number, and one typed in a DM proves nothing about whose booking it is.
      if (igsid) return refuseDues(`Instagram guest ${igsid}`, "Instagram doesn't show which booking is theirs.");
      const { rows } = await pool.query<{ phone: string }>(
        `SELECT phone FROM wa_inbound_messages WHERE wa_id = $1 AND direction = 'inbound' AND created_at > now() - interval '7 days' LIMIT 1`,
        [messageId ?? ""],
      );
      const phone = normalisePhone(rows[0]?.phone);
      if (!phone) return { content: [{ type: "text" as const, text: "No guest found for that messageId." }], isError: true };
      const stay = await stayForDues(phone);
      if (!("id" in stay)) return refuseDues(`Number ending ${phone.slice(-4)}`, stay.count ? "More than one booking is on this number." : "No current booking is on this number.");
      const dues = await guestDues(stay.id);
      if (!dues) return refuseDues(`Number ending ${phone.slice(-4)}`, "Their booking has no total yet.");
      const { content, money, reference } = dues;
      const deposit = content.balancePaise > 0 ? await depositTokenFor(stay.id) : null;
      return json({
        matched: true,
        reference,
        stay: `${content.stay.checkIn} to ${content.stay.checkOut}`,
        lines: content.lines.map((l) => ({ what: l.description, amount: `₹${rupees(l.amountPaise)}` })),
        total: `₹${rupees(content.totalPaise)}`,
        received: money.received.map((r) => ({ what: r.label, amount: `₹${rupees(r.amountPaise)}` })),
        balance: `₹${rupees(content.balancePaise)}`,
        ...(content.balancePaise > 0 ? { when: money.payable, payPage: deposit ? `${SITE_ORIGIN}/deposit/${deposit.token}?pay=balance` : null } : {}),
        securityDeposit: money.deposit,
        note: "Copy figures exactly; never add or recompute them. The security deposit is separate from the balance. To pay by UPI or online, use payPage or get_balance_payment.",
      });
    },
  );

  registerCollabTools(server);

  return server;
}
