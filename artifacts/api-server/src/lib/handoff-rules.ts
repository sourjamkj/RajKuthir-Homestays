import { randomBytes } from "node:crypto";

const CODE_RE = /Ref #([A-HJ-NP-Z2-9]{6})/g;

export function newTicketCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
  return Array.from(randomBytes(6), (b) => alphabet[b % alphabet.length]).join("");
}

/** Guest words shown to the owner: no forged "Ref #" marker, no long digit runs (IDs, cards), one line, capped. */
export function safeGuestText(text: string | null | undefined, max = 300): string {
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
  const said = input.questions.map((q) => safeGuestText(q)).filter(Boolean);
  return [
    `+${input.phone}${input.firstName ? ` · ${input.firstName}` : ""}${input.stay ? ` · ${input.stay}` : ""}`,
    said.length ? `They wrote:\n${said.map((q) => `“${q}”`).join("\n")}` : "No message text (media or button).",
    "Reply to this message to answer them on WhatsApp.",
    `Ref #${input.code}`,
  ].join("\n");
}
