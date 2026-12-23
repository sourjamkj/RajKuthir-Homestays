/**
 * What a guest is told on WhatsApp when Claude turns down an ID, and when (owner's rule, 13 Dec 2026:
 * "automatically reject it immediately and resend the link with the reasons specified"). Pure.
 */

/** How the ID reached us: only the upload page shows the guest the reason by itself. */
export type IdUploadVia = "page" | "email" | "chat";

export type RejectedId = { slot: number; name: string; reason: string };

/**
 * The first rejection goes at once. Another within this time waits for it to pass, then goes as one message
 * with whatever is still turned down by then; nothing goes if the guest has fixed it. In the chat the guest
 * has no page showing the reason, so only photos sent together are joined.
 */
const GAP_MS: Record<IdUploadVia, number> = { page: 10 * 60_000, email: 10 * 60_000, chat: 60_000 };

export function rejectionSendAt(lastNotice: Date | null, via: IdUploadVia, now: Date): Date {
  return new Date(Math.max(now.getTime(), (lastNotice?.getTime() ?? 0) + GAP_MS[via]));
}

/** The approved template that carries the reason once the 24-hour window is closed; unset until Meta approves rk_id_rejected. */
export function idRejectedTemplateName(env: NodeJS.ProcessEnv = process.env): string | null {
  return env["WHATSAPP_ID_REJECTED_TEMPLATE"]?.trim() || null;
}

/** "Guest 2 (Rahul Sen): The back is blurred…", cut so a full party still fits WhatsApp's 1,024 characters. */
function lines(rejected: readonly RejectedId[]): Array<{ who: string; reason: string }> {
  const room = Math.floor(560 / Math.max(1, rejected.length)) - 45;
  return rejected.map((r) => {
    const reason = r.reason.replace(/\s+/g, " ").trim() || "It could not be accepted.";
    return {
      who: `Guest ${r.slot}${r.name.trim() ? ` (${r.name.trim().slice(0, 30)})` : ""}`,
      reason: reason.length > room ? `${reason.slice(0, room - 1).trimEnd()}…` : reason,
    };
  });
}

/** The chat message inside the 24-hour window; an "Upload again" button follows it. */
export function idRejectedText(input: { firstName: string; arrive: string; rejected: readonly RejectedId[]; missing: number }): string {
  const one = input.rejected.length === 1;
  return [
    `Hello ${input.firstName}, we checked the IDs for your stay on ${input.arrive}, and ${one ? "one needs" : `${input.rejected.length} need`} a new photo:`,
    lines(input.rejected).map((r) => `• *${r.who}:* ${r.reason}`).join("\n"),
    input.missing > 0
      ? `We also still need an ID for ${input.missing} more guest${input.missing === 1 ? "" : "s"}.`
      : `Only ${one ? "this ID is" : "these IDs are"} needed again.`,
    "Please tap *Upload again* below, or send clear photos of the front and back here in this chat. Good light and all four corners in the picture help most.",
    "Team Raj Kuthir Homestays – Sobuj Potro",
  ].join("\n\n");
}

/** The template's {{1}} name, {{2}} arrival date and {{3}} reasons, on one line as Meta requires. */
export function idRejectedParams(input: { firstName: string; arrive: string; rejected: readonly RejectedId[] }): string[] {
  return [input.firstName, input.arrive, lines(input.rejected).map((r) => `${r.who}: ${r.reason}`).join(" | ")];
}

export type ReminderRow = { status: string; sentAt: Date | null; sendAfter: Date; toPhone: string; error: string | null };

const istTime = (at: Date) =>
  new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" }).format(at);

/** The owner's line on what the guest really got, read from the outbox after the send was tried. */
export function whatGuestGot(input: { row: ReminderRow | null; since: Date; now: Date; via: IdUploadVia; rejected: boolean; reasonSent: boolean }): string {
  const { row, rejected } = input;
  if (row?.sentAt && row.sentAt >= input.since) {
    if (!rejected) return "The upload link went to the guest on WhatsApp.";
    return input.reasonSent
      ? "The guest got the reason and the upload link on WhatsApp."
      : "The guest got the upload link on WhatsApp, without the reason; the page it opens shows it.";
  }
  const seen = rejected && input.via === "page" ? " The upload page shows them the reason." : "";
  if (!row?.toPhone) return `No WhatsApp went: the booking has no number.${seen}`;
  if (row.error) return `WhatsApp did not go: ${row.error.slice(0, 160).replace(/\.$/, "")}.${seen}`;
  if (row.status === "draft") return `No WhatsApp went: it waits for your Send in the outbox.${seen}`;
  if (row.status === "pending" && row.sendAfter > input.now) {
    return rejected
      ? `They were messaged about this minutes ago, so the next WhatsApp goes after ${istTime(row.sendAfter)} if it still isn't fixed.${seen}`
      : `The next ID reminder goes ${istTime(row.sendAfter)}.`;
  }
  return `No WhatsApp has gone yet: it is waiting in the outbox.${seen}`;
}
