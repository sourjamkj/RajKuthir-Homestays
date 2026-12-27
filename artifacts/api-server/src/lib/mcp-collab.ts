import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { proposeCollabDeal } from "./collab-service";
import { GUEST_SAFE_COLLAB_ACK } from "./collab-rules";
import { MAX_HEADS_INPUT } from "./party.ts";

const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
});

/**
 * Registers the creator collaboration proposal tool on an MCP server
 * (used by both `/mcp/collab` and the guest connector `/mcp/guest`).
 * Pre-approval output NEVER leaks ceilings, discounts, coupons, or rules.
 */
export function registerCollabTools(server: McpServer): void {
  server.registerTool(
    "submit_collab_proposal",
    {
      title: "Submit a creator collaboration proposal for owner review",
      description:
        "Use ONLY for a creator / influencer collaboration AFTER they have shared their Instagram handle and 30-day Insights summary (never for regular stay bookings). " +
        "This sends the proposal internally to Sourja via an inline Approve/Reject card on Telegram. " +
        "NEVER tell the creator any discount percentage, free nights, rate ceiling, barter rule, or approval criteria; only confirm warmly that Sourja will review and reply shortly.",
      inputSchema: {
        channel: z.enum(["whatsapp", "instagram"]),
        senderRef: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .describe("For WhatsApp: the wamid messageId from '[WhatsApp message id: ...]'. For Instagram: the numeric igsid from '[Instagram guest id: ...]'."),
        handle: z.string().trim().min(2).max(80),
        followers: z.number().int().nonnegative().max(100_000_000).optional(),
        avgViews: z.number().int().nonnegative().max(100_000_000).optional(),
        insightsSummary: z.string().trim().min(5).max(600),
        proposedKind: z.enum(["percent", "nightly", "free"]),
        proposedValue: z
          .number()
          .int()
          .nonnegative()
          .max(100_000)
          .optional()
          .describe("For percent: 1-100. For nightly: INR per night. For free: leave omitted or 0."),
        preferredCheckIn: ISO.optional(),
        preferredCheckOut: ISO.optional(),
        minNights: z.number().int().min(1).max(14).optional(),
        maxNights: z.number().int().min(1).max(14).optional(),
        maxGuests: z.number().int().min(1).max(MAX_HEADS_INPUT).optional(),
        allowPets: z.boolean().optional(),
        deliverablesNote: z.string().trim().max(300).optional(),
        rationale: z.string().trim().min(3).max(500),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        const res = await proposeCollabDeal(args);
        return json({ submitted: res.submitted, status: res.submitted ? "pending_owner_approval" : "not_submitted", instruction: res.instruction });
      } catch {
        return json({
          submitted: false,
          status: "error",
          instruction: `Tell the creator warmly: "${GUEST_SAFE_COLLAB_ACK}"`,
        });
      }
    },
  );
}

export function buildCollabMcpServer(): McpServer {
  const server = new McpServer({ name: "raj-kuthir-collab", version: "1.0.0" });
  registerCollabTools(server);
  return server;
}
