import { pool } from "@workspace/db";
import { llmLogFields } from "./llm-cost-rules.ts";
import { logger } from "./logger";
import { llmsTxt, PAGES } from "./seo";
import { HOUSE_RULES, NOTICES } from "./stay-pack-rules.ts";
import { GAP_SCHEMA, GAP_SYSTEM, gapPrompt, hermesExchanges, readGaps, type Exchange, type Source } from "./wa-knowledge-gaps-rules.ts";
import { pairOwnerAnswers, redactPii } from "./wa-knowledge-mine-rules.ts";
import { addKnowledgeGaps, chatRows, listBusinessKnowledge } from "./whatsapp-knowledge";

const MODEL = "claude-haiku-5-5";
const MARK = "hermes_gap_check_at";
const BATCH = 25;

/** Our own published words, and what the owner has told guests before. Phone numbers, links and codes are taken out. */
function sourcesFrom(ownerReplies: string[]): Source[] {
  const faqs = Object.values(PAGES).flatMap((p) => p.faq ?? []);
  return [
    { label: "your website's facts", text: llmsTxt().split("## Pages")[0]! },
    { label: "your house rules", text: [...HOUSE_RULES.map((r) => `${r.title}: ${r.text}${r.charge ? ` (${r.charge})` : ""}`), ...NOTICES].join("\n") },
    { label: "your website's questions and answers", text: faqs.map((f) => `${f.q} ${f.a}`).join("\n") },
    { label: "your past replies to guests", text: ownerReplies.join("\n") },
  ].map((s) => ({ ...s, text: redactPii(s.text) }));
}

async function askModel(key: string, exchanges: Exchange[], sources: Source[], listed: string[]): Promise<string> {
  const started = Date.now();
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 8000,
      output_config: { format: { type: "json_schema", schema: GAP_SCHEMA } },
      system: GAP_SYSTEM,
      messages: [{ role: "user", content: gapPrompt(exchanges, sources, listed) }],
    }),
    signal: AbortSignal.timeout(90_000),
  });
  const body = (await response.json().catch(() => ({}))) as { model?: string; stop_reason?: string; usage?: unknown; content?: Array<{ type?: string; text?: string }>; error?: { message?: string } };
  if (!response.ok) throw new Error(body.error?.message ?? `HTTP ${response.status}`);
  logger.info(llmLogFields({ feature: "Questions Hermes missed", requestedModel: MODEL, usedModel: body.model, usage: body.usage, ms: Date.now() - started, stopReason: body.stop_reason, env: process.env }), "LLM call");
  if (body.stop_reason !== "end_turn") throw new Error(`Stopped early (${body.stop_reason})`);
  return body.content?.find((part) => part.type === "text")?.text ?? "";
}

/**
 * Reads what guests asked Hermes since the last check (30 days back the first time) and lists each general question
 * it didn't answer for the owner to approve or answer. Sends nothing to guests. The mark moves only past chats that
 * were checked, so a failed call is tried again next time.
 */
export async function findKnowledgeGaps(now = new Date()): Promise<{ checked: number; added: number }> {
  const key = process.env["ANTHROPIC_API_KEY"]?.trim();
  if (!key) return { checked: 0, added: 0 };
  const { rows: mark } = await pool.query<{ value: string | null }>("SELECT value FROM app_settings WHERE key = $1", [MARK]);
  const since = new Date(mark[0]?.value ?? now.getTime() - 30 * 86_400_000);
  const rows = await chatRows();
  const exchanges = hermesExchanges(rows, since).sort((a, b) => a.at.getTime() - b.at.getTime());
  if (!exchanges.length) return { checked: 0, added: 0 };
  // shortcut: the newest 150 owner replies are searched, raise it if older answers are missed
  const replies = pairOwnerAnswers(rows).sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 150).map((p) => `Q: ${(p.ask ?? p.question).slice(0, 300)} A: ${p.answer.slice(0, 500)}`);
  const sources = sourcesFrom(replies);
  let added = 0;
  for (let i = 0; i < exchanges.length; i += BATCH) {
    const batch = exchanges.slice(i, i + BATCH);
    const listed = (await listBusinessKnowledge()).filter((e) => e.scope !== "owner_strategy").map((e) => `${e.topic}${e.status === "approved" ? `: ${e.fact}` : ""}`);
    added += await addKnowledgeGaps(readGaps(await askModel(key, batch, sources, listed), batch, sources));
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [MARK, batch.at(-1)!.at.toISOString()],
    );
  }
  return { checked: exchanges.length, added };
}
