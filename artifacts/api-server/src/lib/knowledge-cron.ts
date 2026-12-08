import { logger } from "./logger";
import { knowledgeToNudge, markNudged, mineKnowledgeCandidates } from "./whatsapp-knowledge";
import { sendOwnerTelegramMessage } from "./telegram-owner";

/**
 * Daily: propose pending knowledge from the owner's replies, then ask the owner on Telegram,
 * one message with buttons per item (max 5): approve/reject a new suggestion, or "still true"/
 * "no longer true" for a fact nearing its review date. Nothing is approved here; a button tap
 * (handled by Agent Ryan -> POST /api/ops/knowledge/review) is the owner's decision.
 * Quiet when there is nothing new. Off with KNOWLEDGE_DAILY_MINE=off.
 */
const DAY = 24 * 60 * 60 * 1000;
let started = false;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

async function run(): Promise<void> {
  const mined = await mineKnowledgeCandidates();
  if (mined.proposed) logger.info(mined, "Knowledge suggestions mined");
  for (const e of await knowledgeToNudge()) {
    const sent = e.status === "pending"
      ? await sendOwnerTelegramMessage(`Hermes learned a possible new fact from your replies (${e.evidenceCount ?? 0} replies):\n\n${e.topic}: ${e.fact}\n\nNothing is active until you approve it.`, [[["Approve", `kn:a:${e.id}`], ["Reject", `kn:r:${e.id}`]]])
      : await sendOwnerTelegramMessage(`Is this still true?\n\n${e.topic}: ${e.fact}\n\nHermes stops using it on ${e.reviewBy?.slice(0, 10)} unless you confirm.`, [[["Still true", `kn:y:${e.id}`], ["No longer true", `kn:n:${e.id}`]]]);
    if (!sent.ok) { logger.warn({ reason: "reason" in sent ? sent.reason : "unknown", topic: clip(e.topic, 40) }, "Knowledge nudge not sent"); break; }
    await markNudged(e.id);
  }
}

export function startKnowledgeCron(): void {
  if (started || process.env["KNOWLEDGE_DAILY_MINE"] === "off") return;
  started = true;
  const tick = () => void run().catch((error) => logger.error({ err: error }, "Knowledge mining failed"));
  setInterval(tick, DAY).unref?.();
  setTimeout(tick, 10 * 60_000).unref?.();
  logger.info("Daily knowledge mining scheduled");
}
