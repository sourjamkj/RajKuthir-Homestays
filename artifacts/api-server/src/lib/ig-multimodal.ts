/**
 * Multimodal analysis for Instagram DM media (Reels, images, Insights screenshots).
 * Calls the configured multimodal model via the Hermes api_server (same endpoint as
 * the IG text bridge). Dormant unless `IG_MULTIMODAL_MODEL` is set — when unset,
 * callers fall back to text-only handling (current behaviour).
 *
 * No raw guest text is logged; only short hashes and analysis summaries.
 */
import { createHash } from "node:crypto";
import { logger } from "./logger";
import { hermesInstagramOn, instagramOn } from "./owner-settings-state";
import {
  contentTheme,
  parseMediaAnalysis,
  type IgMediaAnalysis,
} from "./ig-multimodal-rules";
import type { IgEvent } from "./ig-rules";

const HERMES_TIMEOUT_MS = 120_000;

const tag = (igsid: string) => createHash("sha256").update(igsid).digest("hex").slice(0, 12);

function multimodalModel(): string | null {
  return process.env["IG_MULTIMODAL_MODEL"]?.trim() || null;
}

/** True when multimodal analysis is available (model configured + IG switches on). */
export function multimodalAvailable(): boolean {
  return Boolean(instagramOn() && hermesInstagramOn() && multimodalModel());
}

async function askMultimodal(
  model: string,
  media: string[],
  context: string | null,
): Promise<string | null> {
  const base = process.env["HERMES_API_URL"]?.trim();
  const key = process.env["HERMES_API_KEY"]?.trim();
  if (!base || !key) return null;

  const systemPrompt = `You analyze Instagram DM media (Reels, images, Insights screenshots) for Raj Kuthir Homestays – Sobuj Potro, a private villa homestay in Santiniketan. Return ONLY a short plain-text analysis, no markdown, no model names. Include: creator @handle if visible, estimated followers, estimated avg views/reach, content theme (reel/image/insights_screenshot/profile), whether it mentions a stay/villa/café, and a one-line summary. Never invent numbers; say "not stated" when unsure.`;

  const userParts: string[] = [];
  if (context) userParts.push(`Caption/context: ${context}`);
  for (const url of media) userParts.push(`Media: ${url}`);

  const response = await fetch(`${base.replace(/\/$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userParts.join("\n") },
      ],
    }),
    signal: AbortSignal.timeout(HERMES_TIMEOUT_MS),
  });
  if (!response.ok) {
    logger.warn({ model }, `Instagram multimodal model HTTP ${response.status}`);
    return null;
  }
  const body = (await response.json().catch(() => ({}))) as {
    choices?: { message?: { content?: unknown } }[];
  };
  const text = body.choices?.[0]?.message?.content;
  return typeof text === "string" ? text : null;
}

/**
 * Analyzes media URLs from a conversation and returns a merged IgMediaAnalysis.
 * Never throws; returns a no-signal analysis on any failure.
 *
 * @param mediaUrls - Direct media URLs (from DB, never logged).
 * @param context - Caption/context text (redacted of sensitive data).
 */
export async function analyzeConversationMedia(
  igsid: string,
  mediaUrls: string[],
  context: string | null,
): Promise<IgMediaAnalysis> {
  const who = tag(igsid);
  if (!multimodalAvailable()) {
    return {
      handle: null,
      followers: null,
      avgViews: null,
      contentTheme: "text_only",
      mentionsStay: false,
      summary: "multimodal model not configured",
      raw: null,
    };
  }

  if (!mediaUrls.length) {
    return {
      handle: null,
      followers: null,
      avgViews: null,
      contentTheme: "text_only",
      mentionsStay: false,
      summary: "no media",
      raw: null,
    };
  }

  const model = multimodalModel()!;
  const raw = await askMultimodal(model, mediaUrls, context);

  const proxyEvent: IgEvent = {
    mid: `analysis:${Date.now()}`,
    igsid,
    direction: "in",
    msgType: "attachment",
    text: context,
    timestampMs: Date.now(),
  };

  return parseMediaAnalysis(raw ?? context ?? null, proxyEvent);
}
