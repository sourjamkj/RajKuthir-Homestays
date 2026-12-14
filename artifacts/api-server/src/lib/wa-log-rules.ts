/**
 * Pure rules for WhatsApp logs: who sent a message, what a log line may carry,
 * and whether the detailed (debug) lines are on.
 *
 * Log lines never carry message text, a full phone number, an ID image or a
 * payment secret. A phone shows as its last 4 digits only.
 */

/** Who wrote an outbound message, or "guest" for one that came in. */
export type WaSender =
  | "claude" // Hermes answered with Claude
  | "nvidia" // Hermes answered with NVIDIA Nemotron
  | "gemini" // Hermes answered with Google Gemini (backup when Nemotron is down)
  | "ai" // Hermes answered, model not reported (older Hermes build)
  | "owner" // Sourja, from the console, Telegram or a template sent by hand
  | "automatic" // the site's own scheduled or triggered messages
  | "staff_alert" // a message to staff (caretaker, owner alerts)
  | "guest";

const LABELS: Record<WaSender, string> = {
  claude: "Claude",
  nvidia: "NVIDIA",
  gemini: "Gemini",
  ai: "AI",
  owner: "You",
  automatic: "Automatic",
  staff_alert: "Staff alert",
  guest: "Guest",
};

export function senderLabel(sender: WaSender): string {
  return LABELS[sender];
}

/** The model Hermes reported for a reply, as a sender. Anything unknown reads as plain "ai". */
export function hermesSender(model: unknown): WaSender {
  if (typeof model !== "string") return "ai";
  const m = model.trim().toLowerCase();
  if (m === "claude") return "claude";
  if (m === "nvidia" || m === "nemotron") return "nvidia";
  if (m === "gemini") return "gemini";
  return "ai";
}

/** Who sent a stored message, read from its direction and the payload its sender stored. */
export function senderOf(direction: string, payload: unknown): WaSender {
  if (direction !== "outbound") return "guest";
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  switch (p["source"]) {
    case "hermes":
      return hermesSender(p["model"]);
    case "owner_inbox":
    case "admin_template":
      return "owner";
    case "notifications":
    case "send_text":
      return "automatic";
    default:
      // Staff sends store only { template }; anything else the site sent is automatic.
      return typeof p["template"] === "string" && !p["source"] ? "staff_alert" : "automatic";
  }
}

/** The last 4 digits of a phone number, the only part a log line may show. */
export function phoneEnd(phone: unknown): string {
  return String(phone ?? "").replace(/\D/g, "").slice(-4);
}

/**
 * Detailed WhatsApp logs (every status callback, every routing step) are on
 * unless WHATSAPP_DEBUG_LOGS is off/false/0. With them off, one line per
 * message in or out and every failure still log.
 */
export function whatsappDebugOn(env: Record<string, string | undefined>): boolean {
  const value = (env["WHATSAPP_DEBUG_LOGS"] ?? "").trim().toLowerCase();
  return !["off", "false", "0", "no"].includes(value);
}

/** Fields safe to log about a message's payload: kind, template, booking id. Never params or text. */
export function payloadLogFields(payload: unknown): Record<string, string> {
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const out: Record<string, string> = {};
  for (const [from, to] of [
    ["kind", "kind"],
    ["templateName", "template"],
    ["template", "template"],
    ["bookingId", "bookingId"],
    ["via", "via"],
  ] as const) {
    const v = p[from];
    if (typeof v === "string" && v && !out[to]) out[to] = v.slice(0, 80);
  }
  return out;
}
