import { logger } from "./logger";
import { parseRead, readPrompt, READ_SCHEMA, type FileRead } from "./id-read-rules.ts";

/**
 * Reads a stack of emailed ID photos with Claude: who each file belongs to,
 * the ID type, the side, adult or child, Indian or foreign. The rules and the
 * mapping onto guest cards are in id-read-rules.ts.
 *
 * The owner approved sending emailed ID photos to Anthropic's API for this
 * (13 Dec 2026). No ID number is asked for, and nothing read is logged.
 * Returns null when there is no ANTHROPIC_API_KEY, a file is too large to
 * send, the call fails or the answer does not cover every file; the caller
 * then sorts by file name as before.
 */

const API_URL = "https://api.anthropic.com/v1/messages";
const DEFAULT_MODEL = "claude-opus-5-5";
/** The API's limit for one image. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 15 * 1024 * 1024;

type IdFile = { filename: string; mimeType: string; fileData: Buffer };

function block(file: IdFile): Record<string, unknown> | null {
  const data = file.fileData.toString("base64");
  if (file.mimeType === "application/pdf") {
    if (file.fileData.length > MAX_PDF_BYTES) return null;
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data } };
  }
  if (file.fileData.length > MAX_IMAGE_BYTES) return null;
  const mediaType = file.mimeType === "image/png" ? "image/png" : "image/jpeg";
  return { type: "image", source: { type: "base64", media_type: mediaType, data } };
}

export async function readIdFiles(files: IdFile[], now = new Date()): Promise<FileRead[] | null> {
  const key = process.env["ANTHROPIC_API_KEY"]?.trim();
  if (!key || !files.length) return null;

  const content: Array<Record<string, unknown>> = [];
  for (const [i, file] of files.entries()) {
    const part = block(file);
    if (!part) return null;
    content.push({ type: "text", text: `File ${i + 1}:` }, part);
  }
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
  content.push({ type: "text", text: readPrompt(files.length, today) });

  try {
    const response = await fetch(API_URL, {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        // On a safety decline the API retries on its fallback model instead of stopping.
        "anthropic-beta": "server-side-fallback-2026-07-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: process.env["ID_READER_MODEL"]?.trim() || DEFAULT_MODEL,
        max_tokens: 16000,
        fallbacks: "default",
        output_config: { effort: "medium", format: { type: "json_schema", schema: READ_SCHEMA } },
        messages: [{ role: "user", content }],
      }),
      signal: AbortSignal.timeout(120_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      stop_reason?: string;
      content?: Array<{ type?: string; text?: string }>;
      error?: { message?: string };
    };
    if (!response.ok) throw new Error(body.error?.message ?? `HTTP ${response.status}`);
    if (body.stop_reason === "refusal") throw new Error("The model declined to read the files.");
    const text = body.content?.filter((part) => part.type === "text").map((part) => part.text ?? "").join("").trim();
    if (!text) throw new Error("The model returned no text.");
    const reads = parseRead(JSON.parse(text), files.length);
    if (!reads) throw new Error("The answer did not cover every file.");
    return reads;
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : error, files: files.length }, "Reading emailed IDs failed; sorting by file name");
    return null;
  }
}
