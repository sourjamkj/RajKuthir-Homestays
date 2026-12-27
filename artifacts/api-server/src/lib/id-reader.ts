import { logger } from "./logger";
import { geminiUsage, llmLogFields } from "./llm-cost-rules.ts";
import { idModelOrder, isGeminiModel, compareChecks, compareReads } from "./id-model-rules.ts";
import { parseRead, readPrompt, READ_SCHEMA, type FileRead } from "./id-read-rules.ts";
import { CHECK_BATCH, CHECK_SCHEMA, checkBatches, checkPrompt, expectedLine, parseCheck, type ExpectedFile, type FileCheck } from "./id-check-rules.ts";

/**
 * Reads ID files with Claude, or Gemini when ID_READER_MODEL names one (Claude then backs it up): for an emailed stack, who each file belongs to,
 * the ID type, the side, adult or child, Indian or foreign (id-read-rules.ts);
 * for any upload, whether it is the ID the guest said it is (id-check-rules.ts).
 *
 * The owner approved sending emailed ID photos to Anthropic's API (13 Dec 2026),
 * and asked the same day for Claude to check and verify every guest ID. On 15 Dec 2026 they allowed Gemini
 * (paid Google AI Studio key) to read and sort IDs too, chosen with ID_READER_MODEL. No ID number is asked for, and nothing read is logged.
 * Returns null when there is no ANTHROPIC_API_KEY, a file is too large to
 * send, the call fails or the answer does not cover every file; the caller
 * then sorts by file name as before.
 */

const API_URL = "https://api.anthropic.com/v1/messages";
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

/** Gemini is skipped for 30 minutes after a failed ID call, then tried first again (as Hermes does). */
const GEMINI_SKIP_MS = 30 * 60 * 1000;
let geminiSkipUntil = 0;

type Asked = { ok: true; value: unknown } | { ok: false };

async function askClaude(content: Array<Record<string, unknown>>, schema: unknown, what: string, requestedModel: string, effort: boolean, files: number): Promise<Asked> {
  const key = process.env["ANTHROPIC_API_KEY"]?.trim();
  if (!key) return { ok: false };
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
        output_config: { ...(effort ? { effort: "medium" } : {}), format: { type: "json_schema", schema } },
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
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : error, files, model: requestedModel }, `${what} failed`);
    return { ok: false };
  }
}

/** The same question to Gemini (Google AI Studio, paid key): same files, prompt and JSON schema. */
/**
 * The site's own Gemini key for reading IDs and chat images. GEMINI_MEDIA_API_KEY (from a separate Google project)
 * keeps these reads off Hermes's daily quota; Google counts free-tier requests per project, not per key.
 */
export function siteGeminiKey(): string | undefined {
  return (process.env["GEMINI_MEDIA_API_KEY"] || process.env["GEMINI_API_KEY"] || process.env["GOOGLE_API_KEY"])?.trim() || undefined;
}

async function askGemini(files: IdFile[], labels: string[], prompt: string, schema: unknown, what: string, requestedModel: string): Promise<Asked> {
  const key = siteGeminiKey();
  if (!key) {
    logger.warn({ model: requestedModel }, `${what}: no GEMINI_API_KEY on this service, using Claude`);
    return { ok: false };
  }
  const parts: Array<Record<string, unknown>> = [];
  for (const [i, file] of files.entries()) {
    if (file.fileData.length > (file.mimeType === "application/pdf" ? MAX_PDF_BYTES : MAX_IMAGE_BYTES)) return { ok: false };
    const mimeType = file.mimeType === "application/pdf" || file.mimeType === "image/png" || file.mimeType === "image/webp" ? file.mimeType : "image/jpeg";
    parts.push({ text: labels[i] ?? `File ${i + 1}:` }, { inlineData: { mimeType, data: file.fileData.toString("base64") } });
  }
  parts.push({ text: prompt });
  const started = Date.now();
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(requestedModel)}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema, maxOutputTokens: 16000 },
      }),
      signal: AbortSignal.timeout(120_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      modelVersion?: string;
      usageMetadata?: unknown;
      candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      promptFeedback?: { blockReason?: string };
      error?: { message?: string };
    };
    if (!response.ok) throw new Error(body.error?.message ?? `HTTP ${response.status}`);
    const cand = body.candidates?.[0];
    logger.info(
      llmLogFields({ feature: what, requestedModel, usedModel: body.modelVersion, usage: geminiUsage(body.usageMetadata), ms: Date.now() - started, stopReason: cand?.finishReason, env: process.env }),
      "LLM call",
    );
    if (body.promptFeedback?.blockReason) throw new Error(`Gemini blocked the request (${body.promptFeedback.blockReason}).`);
    const text = cand?.content?.parts?.filter((part) => !part.thought).map((part) => part.text ?? "").join("").trim();
    if (!text) throw new Error(`Gemini returned no text (${cand?.finishReason ?? "no candidate"}).`);
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : error, files: files.length, model: requestedModel }, `${what} failed`);
    return { ok: false };
  }
}

/**
 * One structured question over a list of ID files. ID_READER_MODEL picks the model (id-model-rules.ts):
 * a Gemini model is backed up by Sonnet, then Opus; a Claude model keeps its server-side fallback.
 * Null when every model failed or a file is too large to send. The text before each file (`labels`)
 * carries no ID data, and nothing is logged but counts, cost and the error.
 * `model` (the shadow comparison) asks that one model only, with no backup.
 */
export async function askAboutFiles(files: IdFile[], labels: string[], prompt: string, schema: unknown, what: string, model?: string): Promise<unknown | null> {
  if (!files.length) return null;
  const content: Array<Record<string, unknown>> = [];
  for (const [i, file] of files.entries()) {
    const part = block(file);
    if (!part) return null;
    content.push({ type: "text", text: labels[i] ?? `File ${i + 1}:` }, part);
  }
  content.push({ type: "text", text: prompt });

  const order = model ? [model] : idModelOrder(process.env["ID_READER_MODEL"]);
  for (const [i, next] of order.entries()) {
    if (isGeminiModel(next)) {
      if (!model && Date.now() < geminiSkipUntil) continue;
      const asked = await askGemini(files, labels, prompt, schema, what, next);
      if (asked.ok) return asked.value;
      if (!model) geminiSkipUntil = Date.now() + GEMINI_SKIP_MS;
    } else {
      const asked = await askClaude(content, schema, what, next, !model, files.length);
      if (asked.ok) {
        if (i > 0) logger.warn({ model: next, tried: order.slice(0, i) }, `${what}: answered by a backup model`);
        return asked.value;
      }
    }
  }
  return null;
}

const today = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);

/**
 * ID_READER_SHADOW_MODEL (e.g. gemini-3.6-flash while ID_READER_MODEL is Sonnet): after each real read or check,
 * the same files go to that model in the background and only the agreement is logged ("ID model comparison"),
 * never its answer. Guests and stays are decided by the main model alone. Doubles ID cost while set.
 */
function shadowModel(): string | null {
  const shadow = process.env["ID_READER_SHADOW_MODEL"]?.trim();
  const main = idModelOrder(process.env["ID_READER_MODEL"])[0];
  return shadow && shadow !== main ? shadow : null;
}

export async function readIdFiles(files: IdFile[], now = new Date()): Promise<FileRead[] | null> {
  const labels = files.map((_, i) => `File ${i + 1}:`);
  const prompt = readPrompt(files.length, today(now));
  const raw = await askAboutFiles(files, labels, prompt, READ_SCHEMA, "Reading emailed IDs");
  const reads = raw ? parseRead(raw, files.length) : null;
  if (raw && !reads) logger.warn({ files: files.length }, "Reading emailed IDs: the answer did not cover every file; sorting by file name");
  const shadow = shadowModel();
  if (reads && shadow) {
    void askAboutFiles(files, labels, prompt, READ_SCHEMA, "Reading emailed IDs (comparison)", shadow)
      .then((other) => {
        const otherReads = other ? parseRead(other, files.length) : null;
        // Counts only: how many files the two models read the same way.
        const agreement = otherReads ? compareReads(reads, otherReads) : { files: files.length, failed: true };
        logger.info({ feature: "read", shadow, ...agreement }, "ID model comparison");
      })
      .catch(() => undefined);
  }
  return reads;
}

/** Claude's check of each uploaded ID against what the guest said it is (id-check-rules.ts). Null when it could not run. */
export async function checkIdFiles(files: Array<IdFile & { expected: ExpectedFile }>, now = new Date()): Promise<FileCheck[] | null> {
  if (files.length > CHECK_BATCH) {
    const parts = await Promise.all(checkBatches(files).map((batch) => checkIdFiles(batch, now)));
    if (parts.some((part) => part === null)) return null;
    return parts.flatMap((part, b) => part!.map((check) => ({ ...check, index: check.index + b * CHECK_BATCH })));
  }
  const labels = files.map((f, i) => expectedLine(i + 1, f.expected));
  const prompt = checkPrompt(files.length, today(now));
  const raw = await askAboutFiles(files, labels, prompt, CHECK_SCHEMA, "Checking guest IDs");
  const checks = raw ? parseCheck(raw, files.length) : null;
  if (raw && !checks) logger.warn({ files: files.length }, "Checking guest IDs: the answer did not cover every file");
  const shadow = shadowModel();
  if (checks && shadow) {
    void askAboutFiles(files, labels, prompt, CHECK_SCHEMA, "Checking guest IDs (comparison)", shadow)
      .then((other) => {
        const otherChecks = other ? parseCheck(other, files.length) : null;
        const expected = files.map((f) => f.expected);
        const agreement = otherChecks ? compareChecks(expected, checks, otherChecks) : { files: files.length, failed: true };
        logger.info({ feature: "check", shadow, ...agreement }, "ID model comparison");
      })
      .catch(() => undefined);
  }
  return checks;
}

/**
 * One structured question over text and files that are not IDs (Ryan's booking updates). Claude only:
 * BOOKING_READER_MODEL, else Sonnet. Null when the model failed or a file is too large to send.
 */
export async function askClaudeAbout(
  files: Array<{ filename: string; mimeType: string; fileData: Buffer }>,
  prompt: string,
  schema: unknown,
  what: string,
): Promise<unknown | null> {
  const content: Array<Record<string, unknown>> = [];
  for (const [i, file] of files.entries()) {
    const part = block(file);
    if (!part) return null;
    content.push({ type: "text", text: `File ${i + 1}:` }, part);
  }
  content.push({ type: "text", text: prompt });
  const model = process.env["BOOKING_READER_MODEL"]?.trim() || "claude-sonnet-5-5";
  const asked = await askClaude(content, schema, what, model, false, files.length);
  return asked.ok ? asked.value : null;
}
