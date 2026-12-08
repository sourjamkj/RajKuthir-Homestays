import { randomBytes } from "node:crypto";

const CODE_RE = /Ref #([A-HJ-NP-Z2-9]{6})/g;

export function newTicketCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
  return Array.from(randomBytes(6), (b) => alphabet[b % alphabet.length]).join("");
}

/** Guest words shown to the owner: no forged "Ref #" marker, no long digit runs (IDs, cards), one line, capped. */
export function safeGuestText(text: string | null | undefined, max = 1000): string {
  return (text ?? "").replace(/Ref\s*#/gi, "").replace(/\d[\d\s-]{7,}\d/g, "…").replace(/\s+/g, " ").trim().slice(0, max);
}

/** The ticket code of the alert the owner replied to: the last marker in its text, or null. */
export function codeFromAlertText(text: string | null | undefined): string | null {
  const all = [...(text ?? "").matchAll(CODE_RE)];
  return all.length ? all[all.length - 1]![1]! : null;
}

export function handoffTelegramBody(input: {
  phone: string;
  firstName: string | null;
  stay: string | null;
  questions: string[];
  code: string;
}): string {
  // Telegram cuts a message at 4000 characters: keep the Ref marker inside it.
  const per = Math.min(1000, Math.floor(3000 / Math.max(1, input.questions.length)));
  const said = input.questions.map((q) => safeGuestText(q, per)).filter(Boolean);
  return [
    `Guest: +${input.phone}${input.firstName ? ` (${input.firstName})` : ""}`,
    input.stay ? `Booking: ${input.stay}` : null,
    said.length ? `Their question, exactly:\n${said.map((q) => `“${q}”`).join("\n")}` : "No message text (media or button).",
    "Reply to this message to answer them on WhatsApp.",
    `Ref #${input.code}`,
  ].filter((line) => line !== null).join("\n");
}
