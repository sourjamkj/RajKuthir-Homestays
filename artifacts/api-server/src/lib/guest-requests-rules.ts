/**
 * One thread per guest request (Sourja, 14 Dec 2026: "every task is a new thread"). A guest is one key across
 * WhatsApp and Instagram: their mobile number once known, else their Instagram account. Pure; the repo stores it.
 */

export const REQUEST_KINDS = [
  "booking",
  "date_change",
  "early_checkin",
  "late_checkout",
  "deposit",
  "refund",
  "id_documents",
  "pets",
  "question",
  "complaint",
  "collab",
  "other",
] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

export const REQUEST_STATUSES = ["open", "waiting_on_guest", "waiting_on_host", "done"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export type GuestRequest = { id: number; kind: RequestKind; status: RequestStatus; note: string; channel: string; updatedAt: Date };

/** The guest's key from a phone: its last 10 digits, so +91 and local forms meet. Null when it isn't a number. */
export function guestKeyFromPhone(phone: string): string | null {
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 10 ? `p:${digits.slice(-10)}` : null;
}

export const guestKeyFromIg = (igsid: string): string => `ig:${igsid}`;

/**
 * Which stored request a tracking call updates: the id it names (if it is this guest's), else this guest's
 * open request of the same kind, so one booking stays one thread whichever channel it continues on. Null = new.
 */
export function requestToUpdate(open: GuestRequest[], input: { requestId?: number; kind: RequestKind }): GuestRequest | null {
  if (input.requestId !== undefined) return open.find((r) => r.id === input.requestId) ?? null;
  return open.find((r) => r.kind === input.kind && r.status !== "done") ?? null;
}

const STATUS_LABEL: Record<RequestStatus, string> = {
  open: "open",
  waiting_on_guest: "waiting on the guest",
  waiting_on_host: "waiting on our host",
  done: "done",
};

/** The case file's request section, with what Hermes is to do with it. Empty when there is nothing open. */
export function formatRequests(requests: GuestRequest[], now: Date = new Date()): string {
  const open = requests.filter((r) => r.status !== "done");
  // Settled in the last 48 h, on either channel: not to be answered again on the other one.
  const settled = requests.filter((r) => r.status === "done" && now.getTime() - r.updatedAt.getTime() < 48 * 3_600_000).slice(0, 5);
  const lines = [
    "Guest requests (one thread each, shared by WhatsApp and Instagram):",
    ...(open.length
      ? open.map((r) => `#${r.id} ${r.kind.replace(/_/g, " ")} · ${STATUS_LABEL[r.status]} · ${r.note} (${r.channel})`)
      : ["none open"]),
    ...(settled.length ? ["Settled recently (don't answer these again on either channel):", ...settled.map((r) => `#${r.id} ${r.kind.replace(/_/g, " ")} · ${r.note} (${r.channel})`)] : []),
    "In each reply, answer every open request the guest is waiting on. Then call track_guest_request for each one you touched: a new ask gets its own request, and a finished one is marked done. Never mention request numbers to the guest.",
  ];
  return lines.join("\n");
}
