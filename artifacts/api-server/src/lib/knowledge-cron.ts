import { logger } from "./logger";
import { knowledgeToNudge, markNudged, mineKnowledgeCandidates, type KnowledgeEntry } from "./whatsapp-knowledge";
import { ticketForChannel } from "./handoff-repo";
import { sendOwnerTelegramMessage } from "./telegram-owner";
import { findKnowledgeGaps } from "./wa-knowledge-gaps";
import { isQuietHourIST } from "./wa-knowledge-rules";

/**
 * Every 3 h, and a few minutes after a hand-off or an owner reply: list the general questions Hermes couldn't answer,
 * propose pending knowledge from the owner's WhatsApp and Instagram replies (idempotent), then ask the owner
 * on Telegram, one message with buttons per open item (max 5 per run): approve/reject a new
 * suggestion, or "still true"/"no longer true" for a fact nearing its review date. An item that
 * is still open is re-sent with fresh buttons every 3 h, up to 8 times, then quiet for a week.
 * Old buttons never expire; the site re-checks the state on every tap. Nothing is approved here.
 * Silent 11 pm to 7 am IST. Off with KNOWLEDGE_DAILY_MINE=off.
 */
const EVERY = 3 * 60 * 60 * 1000;
/** Long enough for the reply to be stored and for a second message from the guest. */
const SOON = 3 * 60_000;
let started = false;
let soon: ReturnType<typeof setTimeout> | null = null;
let running: Promise<void> = Promise.resolve();

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

async function sendCard(e: KnowledgeEntry) {
  const again = e.nudgeCount ? "Reminder: " : "";
  if (e.status !== "pending") {
    return sendOwnerTelegramMessage(`${again}Is this still true?\n\n${e.topic}: ${e.fact}\n\nHermes stops using it on ${e.reviewBy?.slice(0, 10)} unless you confirm.`, [[["Still true", `kn:y:${e.id}`], ["No longer true", `kn:n:${e.id}`]]]);
  }
  const buttons: Array<Array<[string, string]>> = [[["Approve", `kn:a:${e.id}`], ["Reject", `kn:r:${e.id}`]]];
  if (e.answerFrom || !e.fact) {
    // A reply to this card is the answer itself (routes/ops-handoff.ts); it goes to Hermes, never to a guest.
    const code = await ticketForChannel("knowledge", e.id);
    return sendOwnerTelegramMessage(e.fact
      ? `${again}Hermes couldn't answer a guest's question.\n\nGuest asked: ${e.topic}\nProposed answer: ${e.fact}\n(from ${e.answerFrom})\n\nApprove and Hermes gives this answer itself from the next chat. To change it, reply to this message with the right answer. Neither one messages a guest.\nRef #${code}`
      : `${again}Hermes couldn't answer a guest's question, and I found no answer on your website or in your past replies.\n\nGuest asked: ${e.topic}\n\nReply to this message with the answer, and Hermes gives it itself from the next chat. It isn't sent to the guest.\nRef #${code}`,
      e.fact ? buttons : [[["Not needed", `kn:r:${e.id}`]]]);
  }
  return sendOwnerTelegramMessage(e.minedKey?.startsWith("mined:q:")
    ? `${again}A guest asked Hermes something it couldn't answer, and you replied.\n\nGuest asked: ${e.topic}\nYour answer: ${e.fact}\n\nApprove and Hermes gives this answer itself next time. Nothing is active until you approve it.`
    : `Hermes learned a possible new fact from your replies (${e.evidenceCount ?? 0} replies)${e.nudgeCount ? ", reminder" : ""}:\n\n${e.topic}: ${e.fact}\n\nNothing is active until you approve it.`, buttons);
}

async function run(): Promise<void> {
  const gaps = await findKnowledgeGaps().catch((error) => {
    logger.error({ err: error instanceof Error ? error.message : "unknown" }, "Check for questions Hermes missed failed");
    return null;
  });
  if (gaps?.checked) logger.info(gaps, "Checked for questions Hermes missed");
  const mined = await mineKnowledgeCandidates();
  if (mined.proposed) logger.info(mined, "Knowledge suggestions mined");
  if (isQuietHourIST(new Date())) return;
  for (const e of await knowledgeToNudge()) {
    const sent = await sendCard(e);
    if (!sent.ok) { logger.warn({ reason: "reason" in sent ? sent.reason : "unknown", topic: clip(e.topic, 40) }, "Knowledge nudge not sent"); break; }
    await markNudged(e.id);
    logger.info({ id: e.id, reminder: !!e.nudgeCount }, "Question card sent to the owner");
  }
}

/** One run at a time, so two triggers never send the same card twice. */
const tick = () => {
  running = running.then(run).catch((error) => logger.error({ err: error }, "Knowledge mining failed"));
};

/** After a hand-off or an owner reply: the owner's card comes in minutes, not at the next 3-hourly run. */
export function checkKnowledgeSoon(): void {
  if (!started || soon) return;
  soon = setTimeout(() => { soon = null; tick(); }, SOON);
  soon.unref?.();
}

export function startKnowledgeCron(): void {
  if (started || process.env["KNOWLEDGE_DAILY_MINE"] === "off") return;
  started = true;
  setInterval(tick, EVERY).unref?.();
  setTimeout(tick, 10 * 60_000).unref?.();
  logger.info("Knowledge mining and owner prompts scheduled (every 3 h)");
}
