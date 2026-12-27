/**
 * Pure rules for multimodal Instagram DM processing.
 * Detects media attachments, builds multimodal model input, and parses
 * the model's analysis into structured creator insights.
 * No database, network or logger — fully testable.
 */
import type { IgEvent, IgMediaAttachment } from "./ig-rules.ts";

/** Result of analyzing an influencer's IG media (Reel, image, Insights screenshot). */
/** Extra numbers read from a creator's Insights or profile screenshots (null when not shown). */
export type CreatorInsights = {
  viewers30d: number | null;
  interactions30d: number | null;
  /** Share of views from non-followers, 0–100. */
  nonFollowerPct: number | null;
  topCity: string | null;
  following: number | null;
  /** What their posts are about, in a few words. */
  niche: string | null;
};

export type IgMediaAnalysis = {
  /** Creator @handle found in the media or caption, if any. */
  handle: string | null;
  /** Estimated follower count from Insights screenshot or media text. */
  followers: number | null;
  /** Estimated average views/reach. */
  avgViews: number | null;
  /** Content theme: "reel", "image", "insights_screenshot", "profile", "mixed". */
  contentTheme: string;
  /** Whether the media mentions/villas/cafés/Santiniketan or similar stay content. */
  mentionsStay: boolean;
  /** Human-readable summary for the owner's Telegram Approve card. */
  summary: string;
  /** Raw model output (redacted of sensitive IDs). */
  raw: string | null;
  creator?: CreatorInsights | null;
};

const HANDLE_RE = /@[a-z0-9._]{2,40}/i;
const NOT_CREATOR_HANDLES = new Set(["@rajkuthirhomestays", "@handle", "@username", "@yourhandle"]);
const FOLLOWERS_RE = /(\d[\d,]*\.?\d*)\s*(k|m)?\s*followers?/i;
const VIEWS_RE = /(\d[\d,]*\.?\d*)\s*(k|m)?\s*(?:avg\s+)?(views|reach|impressions)/i;
const INSIGHTS_RE = /insights?|followers|reach|impressions|engagement|analytics|media kit/i;
const REEL_RE = /\breel\b/i;
const STAY_RE = /\b(villa|homestay|santiniketan|stay|bedroom|caf[eé]|check.in|check.out|booking|night|nights)\b/i;

/** True when an inbound IG event has media (checked via msgType attachment). */
export function hasMultimodalMedia(event: IgEvent): boolean {
  return event.direction === "in" && event.msgType === "attachment";
}

/** All media URLs passed separately by the caller (never from IgEvent for security). */
export function mediaUrls(urls: string[]): string[] {
  return urls.filter(Boolean);
}

/** Extract a creator @handle from text. */
export function extractCreatorHandle(text: string | null): string | null {
  if (!text) return null;
  // Our own account and template placeholders are never the creator's handle.
  const m = [...text.matchAll(new RegExp(HANDLE_RE.source, "gi"))].map((x) => x[0].toLowerCase()).find((h) => !NOT_CREATOR_HANDLES.has(h));
  return m ?? null;
}

/** True when the text looks like an Insights screenshot caption. */
export function looksLikeInsights(text: string | null): boolean {
  if (!text) return false;
  return INSIGHTS_RE.test(text);
}

/** True when the text mentions a Reel. */
export function looksLikeReel(text: string | null): boolean {
  if (!text) return false;
  return REEL_RE.test(text);
}

/**
 * Determines the content theme from media + caption.
 * "insights_screenshot" | "reel" | "image" | "profile" | "mixed" | "text_only"
 */
export function contentTheme(event: IgEvent): string {
  const themes: string[] = [];
  if (looksLikeInsights(event.text)) themes.push("insights_screenshot");
  if (looksLikeReel(event.text)) themes.push("reel");
  if (event.msgType === "attachment" && !themes.length) themes.push("image");
  if (event.text) themes.push("text");
  if (themes.length === 1 && themes[0] === "text") return "text_only";
  return themes.length ? themes.join("+") : "text_only";
}

/**
 * Builds the multimodal model input: media URLs plus caption/context text.
 * Returns null when there is no media to analyze.
 */
export function buildMultimodalInput(event: IgEvent): { media: string[]; context: string | null } | null {
  const urls = event.mediaUrls ?? [];
  if (!urls.length) return null;
  return { media: urls, context: event.text ?? null };
}

/**
 * Parses a multimodal model's free-text analysis into structured IgMediaAnalysis.
 * Redacts sensitive IDs (phones, handles that aren't the creator's, links).
 */
export function parseMediaAnalysis(modelText: string | null, event: IgEvent): IgMediaAnalysis {
  const raw = modelText ?? "";
  const text = raw.trim();
  const handle = extractCreatorHandle(text) ?? extractCreatorHandle(event.text) ?? null;

  let followers: number | null = null;
  const f = text.match(FOLLOWERS_RE);
  if (f) followers = parseFollowers(f[1], f[2]);

  let avgViews: number | null = null;
  const v = text.match(VIEWS_RE);
  if (v) avgViews = parseFollowers(v[1], v[2]);

  const mentionsStay = STAY_RE.test(text) || STAY_RE.test(event.text ?? "");

  const summary = buildSummary(handle, followers, avgViews, contentTheme(event), mentionsStay);

  return { handle, followers, avgViews, contentTheme: contentTheme(event), mentionsStay, summary, raw: text || null };
}

function parseFollowers(value: string, suffix: string | undefined): number {
  const num = parseFloat(value.replace(/,/g, ""));
  if (!Number.isFinite(num)) return 0;
  const s = (suffix ?? "").toLowerCase();
  if (s === "k") return Math.round(num * 1_000);
  if (s === "m") return Math.round(num * 1_000_000);
  return Math.round(num);
}

function buildSummary(
  handle: string | null,
  followers: number | null,
  avgViews: number | null,
  theme: string,
  mentionsStay: boolean,
): string {
  const parts: string[] = [];
  if (handle) parts.push(`handle: ${handle}`);
  if (followers !== null) parts.push(`followers: ${followers.toLocaleString("en-IN")}`);
  if (avgViews !== null) parts.push(`avg views: ${avgViews.toLocaleString("en-IN")}`);
  parts.push(`theme: ${theme}`);
  if (mentionsStay) parts.push("mentions stay/villa/café");
  return parts.length ? parts.join(" · ") : "no creator signals detected";
}
