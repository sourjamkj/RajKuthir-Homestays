/**
 * Instagram DM media analysis: currently a stub. The old path pasted raw CDN links as text to a
 * third-party model (MiniMax); a text model cannot open links, and creator media must only ever go
 * to Claude. Media is therefore not read until the Claude screenshot reader lands (next PR).
 * Callers keep their no-signal handling; nothing is logged beyond a short hash.
 */
import type { IgMediaAnalysis } from "./ig-multimodal-rules";

const NOT_READ: IgMediaAnalysis = {
  handle: null,
  followers: null,
  avgViews: null,
  contentTheme: "text_only",
  mentionsStay: false,
  summary: "media not read yet",
  raw: null,
};

/** Never throws; always returns a no-signal analysis. */
export async function analyzeConversationMedia(
  _igsid: string,
  _mediaUrls: string[],
  _context: string | null,
): Promise<IgMediaAnalysis> {
  return NOT_READ;
}
