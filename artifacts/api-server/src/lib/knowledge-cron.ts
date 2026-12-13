import { logger } from "./logger";
import { knowledgeToNudge, markNudged, mineKnowledgeCandidates } from "./whatsapp-knowledge";
import { sendOwnerTelegramMessage } from "./telegram-owner";
import { isQuietHourIST } from "./wa-knowledge-rules";

/**
 * Every 3 h: propose pending knowledge from the owner's WhatsApp and Instagram replies (idempotent), then ask the owner
 * on Telegram, one message with buttons per open item (max 5 per run): approve/reject a new
 * suggestion, or "still true"/"no longer true" for a fact nearing its review date. An item that
 * is still open is re-sent with fresh buttons every 3 h, up to 8 times, then quiet for a week.
 * Old buttons never expire; the site re-checks the state on every tap. Nothing is approved here.
 * Silent 11 pm to 7 am IST. Off with KNOWLEDGE_DAILY_MINE=off.
 */
const EVERY = 3 * 60 * 60 * 1000;
let started = false;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

async function run(): Promise<void> {
  const mined = await mineKnowledgeCandidates();
  if (mined.proposed) logger.info(mined, "Knowledge suggestions mined");
  if (isQuietHourIST(new Date())) return;
  for (const e of await knowledgeToNudge()) {
    const asked = e.minedKey?.startsWith("mined:q:");
    const sent = e.status === "pending"
      ? await sendOwnerTelegramMessage(asked
        ? `${e.nudgeCount ? "Reminder: " : ""}A guest asked Hermes something it couldn't answer, and you replied.\n\nGuest asked: ${e.topic}\nYour answer: ${e.fact}\n\nApprove and Hermes gives this answer itself next time. Nothing is active until you approve it.`
        : `Hermes learned a possible new fact from your replies (${e.evidenceCount ?? 0} replies)${e.nudgeCount ? ", reminder" : ""}:\n\n${e.topic}: ${e.fact}\n\nNothing is active until you approve it.`, [[["Approve", `kn:a:${e.id}`], ["Reject", `kn:r:${e.id}`]]])
      : await sendOwnerTelegramMessage(`${e.nudgeCount ? "Reminder: " : ""}Is this still true?\n\n${e.topic}: ${e.fact}\n\nHermes stops using it on ${e.reviewBy?.slice(0, 10)} unless you confirm.`, [[["Still true", `kn:y:${e.id}`], ["No longer true", `kn:n:${e.id}`]]]);
    if (!sent.ok) { logger.warn({ reason: "reason" in sent ? sent.reason : "unknown", topic: clip(e.topic, 40) }, "Knowledge nudge not sent"); break; }
    await markNudged(e.id);
  }
}

export function startKnowledgeCron(): void {
  if (started || process.env["KNOWLEDGE_DAILY_MINE"] === "off") return;
  started = true;
  const tick = () => void run().catch((error) => logger.error({ err: error }, "Knowledge mining failed"));
  setInterval(tick, EVERY).unref?.();
  setTimeout(tick, 10 * 60_000).unref?.();
  logger.info("Knowledge mining and owner prompts scheduled (every 3 h)");
}
