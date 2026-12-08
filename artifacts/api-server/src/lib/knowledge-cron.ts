import { logger } from "./logger";
import { mineKnowledgeCandidates } from "./whatsapp-knowledge";
import { sendOwnerTelegramMessage } from "./telegram-owner";

/**
 * Daily: propose pending knowledge from the owner's replies, and tell the owner on
 * Telegram only when there is something new. Never approves anything. Idempotent,
 * so several instances or restarts cannot duplicate candidates or messages.
 * Off with KNOWLEDGE_DAILY_MINE=off.
 */
const DAY = 24 * 60 * 60 * 1000;
let started = false;

export function startKnowledgeCron(): void {
  if (started || process.env["KNOWLEDGE_DAILY_MINE"] === "off") return;
  started = true;
  const run = () => {
    mineKnowledgeCandidates()
      .then(async (r) => {
        if (r.proposed) {
          logger.info(r, "Knowledge suggestions mined");
          await sendOwnerTelegramMessage(`Hermes has ${r.proposed} new suggested ${r.proposed === 1 ? "fact" : "facts"} learned from your replies. Review them in Admin > WhatsApp > Agent knowledge. Nothing is active until you approve it.`);
        }
      })
      .catch((error) => logger.error({ err: error }, "Knowledge mining failed"));
  };
  setInterval(run, DAY).unref?.();
  setTimeout(run, 10 * 60_000).unref?.();
  logger.info("Daily knowledge mining scheduled");
}
