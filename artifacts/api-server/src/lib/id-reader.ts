import { logger } from "./logger";
import { llmLogFields } from "./llm-cost-rules.ts";
import { parseRead, readPrompt, READ_SCHEMA, type FileRead } from "./id-read-rules.ts";
import { CHECK_SCHEMA, checkPrompt, expectedLine, parseCheck, type ExpectedFile, type FileCheck } from "./id-check-rules.ts";

/**
 * Reads ID files with Claude: for an emailed stack, who each file belongs to,
 * the ID type, the side, adult or child, Indian or foreign (id-read-rules.ts);
 * for any upload, whether it is the ID the guest said it is (id-check-rules.ts).
 *
 * The owner approved sending emailed ID photos to Anthropic's API (13 Dec 2026),
 * and asked the same day for Claude to check and verify every guest ID. No ID number is asked for, and nothing read is logged.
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
  const mediaType = file.mimeType === "image/png" || file.mimeType === "image/webp" ? file.mimeType : "image/jpeg";
  return { type: "image", source: { type: "base64", media_type: mediaType, data } };
}

/**
 * One Claude call over a list of ID files with a structured answer. Null when
 * there is no ANTHROPIC_API_KEY, a file is too large to send, or the call fails.
 * The text before each file (`labels`) carries no ID data, and nothing is logged but the error.
 */
export async function askAboutFiles(files: IdFile[], labels: string[], prompt: string, schema: unknown, what: string, model?: string): Promise<unknown | null> {
  const key = process.env["ANTHROPIC_API_KEY"]?.trim();
  if (!key || !files.length) return null;

  const content: Array<Record<string, unknown>> = [];
  for (const [i, file] of files.entries()) {
    const part = block(file);
    if (!part) return null;
    content.push({ type: "text", text: labels[i] ?? `File ${i + 1}:` }, part);
  }
  content.push({ type: "text", text: prompt });

  const requestedModel = model ?? (process.env["ID_READER_MODEL"]?.trim() || DEFAULT_MODEL);
  const started = Date.now();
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
        model: requestedModel,
        max_tokens: 16000,
        fallbacks: "default",
        output_config: { ...(model ? {} : { effort: "medium" }), format: { type: "json_schema", schema } },
        messages: [{ role: "user", content }],
      }),
      signal: AbortSignal.timeout(120_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      model?: string;
      stop_reason?: string;
      usage?: unknown;
      content?: Array<{ type?: string; text?: string }>;
      error?: { message?: string };
    };
    if (!response.ok) throw new Error(body.error?.message ?? `HTTP ${response.status}`);
    logger.info(
      llmLogFields({ feature: what, requestedModel, usedModel: body.model, usage: body.usage, ms: Date.now() - started, stopReason: body.stop_reason, env: process.env }),
      "LLM call",
    );
    if (body.stop_reason === "refusal") throw new Error("The model declined to read the files.");
    const text = body.content?.filter((part) => part.type === "text").map((part) => part.text ?? "").join("").trim();
    if (!text) throw new Error("The model returned no text.");
    return JSON.parse(text);
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : error, files: files.length }, `${what} failed`);
    return null;
  }
}

const today = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);

export async function readIdFiles(files: IdFile[], now = new Date()): Promise<FileRead[] | null> {
  const raw = await askAboutFiles(files, files.map((_, i) => `File ${i + 1}:`), readPrompt(files.length, today(now)), READ_SCHEMA, "Reading emailed IDs");
  const reads = raw ? parseRead(raw, files.length) : null;
  if (raw && !reads) logger.warn({ files: files.length }, "Reading emailed IDs: the answer did not cover every file; sorting by file name");
  return reads;
}

/** Claude's check of each uploaded ID against what the guest said it is (id-check-rules.ts). Null when it could not run. */
export async function checkIdFiles(files: Array<IdFile & { expected: ExpectedFile }>, now = new Date()): Promise<FileCheck[] | null> {
  const raw = await askAboutFiles(files, files.map((f, i) => expectedLine(i + 1, f.expected)), checkPrompt(files.length, today(now)), CHECK_SCHEMA, "Checking guest IDs");
  const checks = raw ? parseCheck(raw, files.length) : null;
  if (raw && !checks) logger.warn({ files: files.length }, "Checking guest IDs: the answer did not cover every file");
  return checks;
}
