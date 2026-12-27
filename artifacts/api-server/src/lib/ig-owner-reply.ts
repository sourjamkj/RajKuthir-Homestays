import { igConnected, sendIgText } from "./ig-client";
import { getIgLastInboundAt, recordOutboundIg } from "./ig-repo";
import { checkKnowledgeSoon } from "./knowledge-cron";
import { replyProblem } from "./ig-rules";
import { instagramOn } from "./owner-settings-state";

export type IgOwnerReplyResult =
  | { ok: true; mid: string; stored: boolean }
  | { ok: false; status: number; error: string };

/** Last owner send, in ms. Shared across console and Telegram so the 1s spacing holds everywhere. */
let lastSendAt = 0;

/** Validates, sends and records an owner Instagram DM reply, handing the thread to a human. */
export async function sendOwnerIgReply(igsid: string, rawText: string): Promise<IgOwnerReplyResult> {
  const text = rawText.trim();
  const problem = replyProblem({
    igsid,
    text,
    switchOn: instagramOn(),
    connected: igConnected(),
    lastInboundAt: await getIgLastInboundAt(igsid),
    msSinceLastSend: Date.now() - lastSendAt,
  });
  if (problem) return { ok: false, status: problem.status, error: problem.error };

  lastSendAt = Date.now();
  const sent = await sendIgText(igsid, text);
  if (!sent.ok) return { ok: false, status: 502, error: sent.error };
  // Already sent: storage failure must not fail the response (a retry would double-send).
  const stored = await recordOutboundIg(igsid, sent.mid, text).then(() => true, () => false);
  checkKnowledgeSoon();
  return { ok: true, mid: sent.mid, stored };
}
