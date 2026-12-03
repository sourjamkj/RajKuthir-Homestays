import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { priceCheck, readParty, startGuestBookingHold } from "../routes/book";
import { pool } from "@workspace/db";
import { acceptWaFlowSubmission } from "./wa-flow-enquiry";
import { logger } from "./logger";
import {
  expectedPhoneNumberIdMatches,
  parseWaFlowAnswers,
} from "./wa-flow-rules.ts";
import { shouldAutoReply } from "./wa-webhook-rules.ts";
import { bookUrlFor } from "./mcp-guest-rules.ts";
import { approvedKnowledgeText } from "./whatsapp-knowledge";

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
        "would cost the guest less. At step 1 or 2 the price in acceptedQuote is the offer price, which only the WhatsApp hold (start_stay_booking) honours.",
      inputSchema: {
        checkIn: ISO,
        checkOut: ISO,
        adults: z.number().int().min(1).max(5),
        children: z.number().int().min(0).max(5).optional(),
        pets: z.number().int().min(0).max(4).optional(),
        offerStep: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ offerStep = 0, ...args }) => {
      const read = readParty(args);
      if (!read.ok) return { content: [{ type: "text" as const, text: read.error }], isError: true };
      const quote = await priceCheck(read.party, offerStep);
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
        acceptedQuote: z.object({
          checkIn: ISO,
          checkOut: ISO,
          adults: z.number().int().min(1).max(5),
          children: z.number().int().min(0).max(5),
          pets: z.number().int().min(0).max(4),
          totalPaise: z.number().int().positive().safe(),
          advancePaise: z.number().int().nonnegative().safe(),
          offerStep: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
        }),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ acceptedQuote, messageId, ...input }) => {
      if (
        acceptedQuote.checkIn !== input.checkIn ||
        acceptedQuote.checkOut !== input.checkOut ||
        acceptedQuote.adults !== input.adults ||
        acceptedQuote.children !== input.children ||
        acceptedQuote.pets !== input.pets
      ) {
        logger.warn({ reason: "quote_mismatch" }, "WhatsApp hold refused");
        return { content: [{ type: "text" as const, text: "The stay details do not match the accepted quote. Re-check availability and ask the guest to accept the current quote." }], isError: true };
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
    "search_guest_conversations",
    {
      title: "Search historical WhatsApp conversations",
      description: "Fallback evidence lookup when the approved policy store has no answer. Search existing guest WhatsApp messages by concise topic keywords. Results identify the speaker as guest, owner (only when the message was sent through the authenticated owner inbox), Hermes, or unknown. Owner messages are evidence of owner statements; Hermes replies and guest claims are not policy. Search results are historical evidence, may be outdated or contradictory, and must never be treated as approved policy without clear owner confirmation. Return only relevant matching messages; do not infer missing facts.",
      inputSchema: { query: z.string().trim().min(2).max(180) },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const terms = [...new Set(query.toLowerCase().split(/[^\\p{L}\\p{N}]+/u).filter((word) => word.length >= 3))].slice(0, 6);
      if (!terms.length) return json({ matches: [], reason: "Use at least one meaningful topic keyword." });
      const patterns = terms.map((term) => `%${term}%`);
      const { rows } = await pool.query<{
        phone: string; direction: string; body_text: string; created_at: Date;
        source: string | null;
      }>(
        `SELECT phone, direction, body_text, created_at, payload->>'source' AS source
         FROM wa_inbound_messages
         WHERE body_text IS NOT NULL
           AND body_text ILIKE ANY($1::text[])
         ORDER BY created_at DESC
         LIMIT 12`,
        [patterns],
      );
      return json({
        matches: rows.map((row) => ({
          speaker: row.direction === "inbound" ? "guest"
            : row.source === "owner_inbox" ? "owner"
            : row.source === "hermes" ? "hermes" : "unknown",
          text: row.body_text,
          timestamp: row.created_at.toISOString(),
        })),
        warning: "Historical chat evidence only. Owner statements may be used as evidence when clear and consistent; Hermes replies and guest statements are not policy. If evidence is missing, unclear, outdated or conflicting, hand off to the host.",
      });
    },
  );

  server.registerTool(
    "get_business_knowledge",
    {
      title: "Retrieve approved Raj Kuthir policies",
      description: "Retrieve current owner-approved business policies first. If the exact answer is absent, use search_guest_conversations to inspect relevant historical WhatsApp exchanges. Never fill gaps with assumptions or generic knowledge.",
      annotations: { readOnlyHint: true },
    },
    async () => json({ approvedFacts: await approvedKnowledgeText() }),
  );

  return server;
}
