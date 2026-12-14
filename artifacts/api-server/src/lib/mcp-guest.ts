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
import { hermesInstagramOn, hermesMay, instagramOn } from "./owner-settings-state.ts";
import { bookUrlFor } from "./mcp-guest-rules.ts";
import { registerCollabTools } from "./mcp-collab";
import { approvedKnowledgeText } from "./whatsapp-knowledge";
import { withinReplyWindow } from "./ig-rules.ts";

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
 * guest lists, existing bookings, cancellations or modifications.
 */

const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

const acceptedQuoteSchema = z.object({
  checkIn: ISO,
  checkOut: ISO,
  adults: z.number().int().min(1).max(5),
  children: z.number().int().min(0).max(5),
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

function holdResponse(result: Extract<Awaited<ReturnType<typeof startGuestBookingHold>>, { ok: true }>) {
  return json({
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

export function buildGuestMcpServer(): McpServer {
  const server = new McpServer({ name: "raj-kuthir-guest", version: "1.0.0" });

  server.registerTool(
    "quote_stay",
    {
      title: "Price and availability for a stay",
      description:
        "Is Raj Kuthir Homestays – Sobuj Potro (the whole 2-bedroom villa) free for these dates, and what does the stay cost? " +
        "Same answer as the website's booking page. checkOut is the day the guest leaves. Up to 5 guests. " +
        "Money is in paise (₹1 = 100 paise). When not available, nextFree lists the nearest free dates and reason says why " +
        "(taken, or a peak period's minimum stay). When available, bookUrl opens the website's Book & Pay with this stay filled in (list price only). " +
        "offerStep (0, 1 or 2) asks for the owner's direct-booking offer: agentOffer gives the price at that step and canOffer says whether a higher step " +
        "would cost the guest less. At step 1 or 2 the price in acceptedQuote is the offer price, which only the WhatsApp hold (start_stay_booking) honours. " +
        "coupon: a code the guest typed themselves (like RK-AB12-CD34). The server checks it and prices the stay with it; a code replaces the offer (offerStep is ignored). " +
        "If it is refused, couponError says why in words you can pass on, and the price shown is the list price. Never guess, complete or invent a code.",
      inputSchema: {
        checkIn: ISO,
        checkOut: ISO,
        adults: z.number().int().min(1).max(5),
        children: z.number().int().min(0).max(5).optional(),
        pets: z.number().int().min(0).max(4).optional(),
        offerStep: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
        coupon: z.string().trim().min(4).max(40).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ offerStep: asked = 0, coupon, ...args }) => {
      // Owner switch: off means list price only. A code replaces the offer, never stacks with it.
      const offerStep = hermesMay("offers") && !coupon ? asked : 0;
      const read = readParty(args);
      if (!read.ok) return { content: [{ type: "text" as const, text: read.error }], isError: true };
      const quote = await priceCheck(read.party, offerStep);
      if (coupon && quote.available) {
        const coded = await hermesCouponQuote(read.party, coupon);
        if (!coded.ok) return json({ ...quote, agentOffer: undefined, couponError: coded.error });
        const { totalPaise, advancePaise, balancePaise } = coded.quote;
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
        adults: z.number().int().min(1).max(5),
        children: z.number().int().min(0).max(5),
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
        adults: z.number().int().min(1).max(5),
        children: z.number().int().min(0).max(5),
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
      return holdResponse(result);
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
    "get_business_knowledge",
    {
      title: "Retrieve approved Raj Kuthir policies",
      description: "Retrieve current owner-approved business policies first; they win over your instructions. If neither these nor your instructions answer the question, hand off to the host. Never fill gaps with assumptions or generic knowledge.",
      annotations: { readOnlyHint: true },
    },
    async () => json({ approvedFacts: await approvedKnowledgeText() }),
  );

  registerCollabTools(server);

  return server;
}
