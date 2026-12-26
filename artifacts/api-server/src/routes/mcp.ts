import express, { Router, type IRouter } from "express";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { buildGuestMcpServer } from "../lib/mcp-guest";
import { buildCollabMcpServer } from "../lib/mcp-collab";
import { guestTokenMatches } from "../lib/mcp-guest-rules";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { clearAttempts, recordFailedAttempt, requireAdmin, tooManyAttempts, verifyAdminPassword } from "../lib/admin-auth";
import { logger } from "../lib/logger";
import { buildMcpServer } from "../lib/mcp-tools";
import { hermesCaseFileOn, hermesGeminiFirstOn, hermesNemotronOn, recordNvidiaKeyReport } from "../lib/owner-settings-state";
import { waCaseFile } from "../lib/guest-case-file";
import {
  CONSENT_SECRET,
  connectorStatus,
  createAuthorizationCode,
  mcpOAuthProvider,
  revokeAllConnectorAccess,
} from "../lib/mcp-oauth";
import { consentPage, MCP_SCOPE, readConsent, redirectWith } from "../lib/mcp-oauth-rules";
import { audit } from "../lib/owner-devices";
import { notifyOwner } from "../lib/owner-alerts";
import { handoffAlert } from "../lib/owner-alert-rules";
import { checkKnowledgeSoon } from "../lib/knowledge-cron";
import { guestHasConverted, handoffContext, ticketForPhone, tierForPhone } from "../lib/handoff-repo";
import { handoffTelegramBody, looksLikeCollab, profilesIn } from "../lib/handoff-rules";
import { completeAiRetriesForTarget, queueWaErrorRetry } from "../lib/ai-retry-queue";

/**
 * The Raj Kuthir connector for Claude: an MCP server at /mcp, behind OAuth.
 *
 * The owner adds https://rajkuthirhomestays.casa/mcp as a custom connector in
 * Claude; Claude registers itself, the owner signs in on this site's own page
 * with the admin password (it never passes through Claude), and the tools can
 * then add and update enquiries, send quotes, mark advances and create
 * bookings for him. Mounted at the root: OAuth discovery lives at
 * /.well-known/*, /authorize, /token, /register and /revoke.
 */

const BASE = (process.env["PUBLIC_BASE_URL"]?.trim() || "https://rajkuthirhomestays.casa").replace(/\/$/, "");
const MCP_URL = new URL(`${BASE}/mcp`);

const router: IRouter = Router();

router.use(
  mcpAuthRouter({
    provider: mcpOAuthProvider,
    issuerUrl: new URL(BASE),
    resourceServerUrl: MCP_URL,
    scopesSupported: [MCP_SCOPE],
    resourceName: "Raj Kuthir Homestays – Sobuj Potro",
  }),
);

/** The owner's answer on the password page. */
router.post("/oauth/consent", express.urlencoded({ extended: false, limit: "16kb" }), async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");

  const signed = String(req.body?.request ?? "");
  const request = readConsent(signed, CONSENT_SECRET());
  if (!request) {
    res.status(400).type("text/plain").send("This sign-in page has expired. Go back to Claude and press Connect again.");
    return;
  }

  // The redirect must still be one this client registered.
  const client = await mcpOAuthProvider.clientsStore.getClient(request.clientId);
  if (!client || !client.redirect_uris.map(String).includes(request.redirectUri)) {
    res.status(400).type("text/plain").send("This sign-in request is not valid. Go back to Claude and press Connect again.");
    return;
  }

  if (req.body?.decision !== "allow") {
    res.redirect(303, redirectWith(request.redirectUri, { error: "access_denied", error_description: "The owner did not allow it.", state: request.state }));
    return;
  }

  const key = `mcp:${req.ip ?? "unknown"}`;
  const page = (error: string, status: number) =>
    res.status(status).type("html").send(consentPage({ signed, clientName: request.clientName, redirectHost: new URL(request.redirectUri).host, error }));

  if (tooManyAttempts(key)) {
    page("Too many wrong passwords. Wait 15 minutes and try again.", 429);
    return;
  }
  const password = String(req.body?.password ?? "");
  if (!password || password.length > 512 || !(await verifyAdminPassword(password))) {
    recordFailedAttempt(key);
    logger.warn({ clientId: request.clientId }, "Claude connector sign-in: wrong password");
    page("That password is not right.", 401);
    return;
  }
  clearAttempts(key);

  const code = await createAuthorizationCode({
    clientId: request.clientId,
    codeChallenge: request.codeChallenge,
    redirectUri: request.redirectUri,
    scopes: request.scopes,
    resource: request.resource,
  });
  void audit({ via: "web", deviceId: null, action: "claude.connected", detail: { client: request.clientName } });
  res.redirect(303, redirectWith(request.redirectUri, { code, state: request.state }));
});

const bearer = requireBearerAuth({
  verifier: mcpOAuthProvider,
  requiredScopes: [MCP_SCOPE],
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(MCP_URL),
});

/** Stateless Streamable HTTP: a fresh server per request, nothing kept between calls. */
router.post("/mcp", bearer, async (req, res) => {
  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    logger.error({ err: error }, "Claude connector request failed");
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  }
});

/**
 * The WhatsApp agent's guest connector: availability and price only, behind
 * its own token (HERMES_MCP_TOKEN). Never the owner's tools above.
 */
router.post("/mcp/guest", async (req, res) => {
  if (!guestTokenMatches(req.headers.authorization)) {
    res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized." }, id: null });
    return;
  }
  const server = buildGuestMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    logger.error({ err: error }, "Guest connector request failed");
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
});

/** Dedicated creator collaboration proposal connector (/mcp/collab, HERMES_MCP_TOKEN). */
router.post("/mcp/collab", async (req, res) => {
  if (!guestTokenMatches(req.headers.authorization)) {
    res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized." }, id: null });
    return;
  }
  const server = buildCollabMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    logger.error({ err: error }, "Collab connector request failed");
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
});

/** Hermes tells the owner a guest was handed over to him (same token as the guest connector). */
router.post("/mcp/guest/handoff", async (req, res) => {
  if (!guestTokenMatches(req.headers.authorization)) {
    res.status(401).json({ error: "Unauthorized." });
    return;
  }
  const phone = String(req.body?.phone ?? "").replace(/\D/g, "");
  const reason = req.body?.reason === "error" ? "error" : "handoff";
  if (!/^\d{8,15}$/.test(phone)) {
    res.status(400).json({ error: "phone must be 8 to 15 digits." });
    return;
  }
  const ctx: Awaited<ReturnType<typeof handoffContext>> = await handoffContext(phone).catch(() => ({ firstName: null, stay: null, questions: [] as string[], attachments: 0 }));
  const code = await ticketForPhone(phone).catch(() => null);
  const alert = handoffAlert({ phone, reason, lastText: ctx.questions.at(-1) ?? null, now: new Date() });
  // With a ticket the Telegram text is the guest's own words plus "reply to this message" (see /ops/handoff/reply).
  const collab = reason === "handoff" && looksLikeCollab(ctx.questions) ? { profiles: profilesIn(ctx.questions), attachments: ctx.attachments } : undefined;
  // Error alerts too (as on Instagram), so the owner can answer any of them by replying on Telegram.
  if (code) alert.body = handoffTelegramBody({ phone, ...ctx, code, collab });
  if (collab) alert.title = "Collab request (creator message)";
  // A guest staying now comes first (owner's step 8: P1).
  if (ctx.tier === "in_house") alert.title = `P1 · In-house guest · ${alert.title}`;
  // Answer at once: Hermes gives up after 10 s, and the email leg can hang on a
  // blocked SMTP port long after Telegram has been sent. Delivery carries on in the background.
  const sending = notifyOwner({ event: "guest_wants_host", ...alert, href: "/admin/whatsapp", email: { subject: alert.title, text: alert.body } });
  void sending.catch((error) => logger.error({ err: error }, "Guest handoff alert failed"));
  if (reason === "error") {
    void queueWaErrorRetry(phone, "hermes_ai_error").catch((error) => logger.error({ err: error }, "Could not queue failed WhatsApp turn"));
  } else {
    void completeAiRetriesForTarget(phone, true);
    checkKnowledgeSoon();
  }
  res.json({ ok: true, queued: true });
});

/** The WhatsApp agent asks whether a number has converted before each turn; a boolean only. */
router.post("/mcp/guest/stage", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!guestTokenMatches(req.headers.authorization)) {
    res.status(401).json({ error: "Unauthorized." });
    return;
  }
  const phone = String(req.body?.phone ?? "").replace(/\D/g, "");
  if (!/^\d{8,15}$/.test(phone)) {
    res.status(400).json({ error: "phone must be 8 to 15 digits." });
    return;
  }
  try {
    // inHouse: Hermes gives guests staying now its top model on every turn (owner's step 8).
    const inHouse = (await tierForPhone(phone)).tier === "in_house";
    res.json({ converted: await guestHasConverted(phone), inHouse });
  } catch (error) {
    logger.error({ err: error }, "Guest stage lookup failed");
    res.status(500).json({ error: "lookup failed" });
  }
});

/** Hermes asks for the guest's case file before every WhatsApp turn; null while the console switch is off. Never logged. */
router.post("/mcp/guest/case-file", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!guestTokenMatches(req.headers.authorization)) {
    res.status(401).json({ error: "Unauthorized." });
    return;
  }
  const phone = String(req.body?.phone ?? "").replace(/\D/g, "");
  if (!/^\d{8,15}$/.test(phone)) {
    res.status(400).json({ error: "phone must be 8 to 15 digits." });
    return;
  }
  if (!hermesCaseFileOn()) {
    res.json({ text: null });
    return;
  }
  try {
    res.json({ text: await waCaseFile(phone) });
  } catch (error) {
    logger.error({ err: error instanceof Error ? error.message : "unknown" }, "Guest case file lookup failed");
    res.json({ text: null });
  }
});

/** Hermes reports whether its NVIDIA key is set (a boolean, never the key) and asks whether Nemotron routing is on. */
router.post("/mcp/guest/routing", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!guestTokenMatches(req.headers.authorization)) {
    res.status(401).json({ error: "Unauthorized." });
    return;
  }
  if (typeof req.body?.nvidiaKeySet !== "boolean") {
    res.status(400).json({ error: "nvidiaKeySet must be true or false." });
    return;
  }
  recordNvidiaKeyReport(req.body.nvidiaKeySet);
  res.json({ nemotron: hermesNemotronOn(), geminiFirst: hermesGeminiFirstOn() });
});

/** Hermes tells the owner when Claude has been failing for 30 minutes (Nemotron takes plain enquiries), when it recovers,
 * and when the Gemini backup switched itself off (wrong key or no billing). */
router.post("/mcp/guest/failover", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!guestTokenMatches(req.headers.authorization)) {
    res.status(401).json({ error: "Unauthorized." });
    return;
  }
  const state = req.body?.state;
  if (state !== "started" && state !== "ended" && state !== "gemini_off" && state !== "model_down" && state !== "model_up") {
    res.status(400).json({ error: "state must be started, ended, gemini_off, model_down or model_up." });
    return;
  }
  if (state === "model_down" || state === "model_up") {
    const model = req.body?.model === "nemotron" ? "Nemotron (NVIDIA)" : "A backup model";
    const down = state === "model_down";
    await notifyOwner({
      event: "guest_wants_host",
      title: down ? `🔴 ${model} has been down for 30 minutes` : `${model} is answering again`,
      body: down
        ? "Hermes has moved its small-talk replies to the next model in the chain, so guests still get answers. Check the NVIDIA key and status if it stays down."
        : "The outage is over.",
      dedupeKey: `hermes-${state}:${String(req.body?.model ?? "")}:${new Date().toISOString().slice(0, 13)}`,
      href: "/admin/whatsapp",
    });
    res.json({ ok: true });
    return;
  }
  if (state === "gemini_off") {
    await notifyOwner({
      event: "guest_wants_host",
      title: "Gemini backup is off",
      body: "Gemini failed 3 times in a row, so Hermes stopped using it until the next restart. Check GEMINI_API_KEY and billing in Google AI Studio. Guests are not affected: Claude answers when Nemotron is down.",
      dedupeKey: `hermes-gemini-off:${new Date().toISOString().slice(0, 10)}`,
      href: "/admin/whatsapp",
    });
    res.json({ ok: true });
    return;
  }
  await notifyOwner({
    event: "guest_wants_host",
    title: state === "started" ? "Claude is down: Hermes is on Nemotron" : "Claude is back: Hermes is on Claude again",
    body:
      state === "started"
        ? "Claude has failed for 30 minutes (check the Anthropic usage limit). Nemotron now answers plain enquiries only. Payments, refunds, IDs and guests with a quote or booking get the host hand-off instead."
        : "Claude answers again. Nemotron failover is over.",
    dedupeKey: `hermes-failover-${state}:${new Date().toISOString().slice(0, 13)}`,
    href: "/admin/whatsapp",
  });
  res.json({ ok: true });
});

router.all(["/mcp", "/mcp/guest", "/mcp/collab"], (_req, res) => {
  res.setHeader("Allow", "POST");
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
});

/** Settings: is Claude connected; and disconnect it everywhere. */
router.get("/api/admin/claude-connector", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ url: MCP_URL.toString(), ...(await connectorStatus()) });
});

router.post("/api/admin/claude-connector/disconnect", requireAdmin, async (_req, res) => {
  const revoked = await revokeAllConnectorAccess();
  void audit({ via: "web", deviceId: null, action: "claude.disconnected", detail: { revoked } });
  res.json({ disconnected: true, revoked });
});

export default router;
