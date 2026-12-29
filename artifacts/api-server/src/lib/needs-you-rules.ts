/**
 * Pure rules for the console's "Needs you" list: one line per thing the owner
 * has to act on across all guests, soonest first. Built from rows the repo
 * reads; no DB, no network.
 */

export type NeedsYouKind = "failed_message" | "unmatched_payment" | "deposit_claim" | "chat_id" | "ids" | "deposit" | "balance" | "refund" | "quote";

export type NeedsYouItem = {
  key: string;
  kind: NeedsYouKind;
  phone: string | null;
  name: string | null;
  title: string;
  detail: string | null;
  /** YYYY-MM-DD the item matters by; today for anything already due. */
  due: string;
  /** A deposit claim the owner can confirm or dismiss from the list. */
  claimId?: string;
  /** An ID sent in the chat that the site couldn't file; the owner marks it done once filed. */
  chatIdId?: string;
};

export type UpcomingStay = {
  id: string;
  reference: string | null;
  name: string | null;
  phone: string | null;
  checkIn: string;
  guests: number | null;
  grossPaise: number | null;
  receivedPaise: number | null;
  /** Guests with a verified ID, however many files each sent. */
  verifiedDocs: number;
  depositPaid: boolean;
  /** The booking's channel: a channel guest paid the channel in full, so gross minus received is its fees, never owed. */
  source?: string;
};

/** Channels the guest pays in full at booking (the gap to what reaches us is their commission and tax). */
const CHANNEL_SOURCES = new Set(["airbnb", "bookingCom", "makeMyTrip"]);

export type NeedsYouInput = {
  today: string;
  failed: { id: string; phone: string; label: string; name: string | null }[];
  unmatched: { id: string; phone: string | null; amountPaise: number; paidOn: string }[];
  upcoming: UpcomingStay[];
  refundsDue: { bookingId: string; reference: string | null; name: string | null; phone: string | null; checkOut: string }[];
  lapsingQuotes: { enquiryId: string; name: string | null; phone: string | null; holdExpiresAt: string }[];
  /** Deposit screenshots the site couldn't confirm with Razorpay. */
  depositClaims?: { id: string; bookingId: string; phone: string; name: string | null; reference: string | null; amountPaise: number | null; createdAt: string }[];
  /** IDs guests sent in the WhatsApp chat that couldn't be matched to a stay or filed. */
  chatIds?: { id: string; phone: string; outcome: "unmatched" | "failed"; reason: string | null; createdAt: string }[];
};

const rupees = (paise: number) => `₹${Math.round(paise / 100).toLocaleString("en-IN")}`;
const shortDay = (iso: string) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

/** WhatsApp inbox phones are 91 + 10 digits; bookings hold them in any shape. */
export function inboxPhone(raw: string | null | undefined): string | null {
  const digits = (raw ?? "").replace(/\D/g, "");
  if (digits.length === 10) return "91" + digits;
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  return digits.length >= 10 ? digits : null;
}

const KIND_ORDER: NeedsYouKind[] = ["failed_message", "deposit_claim", "chat_id", "unmatched_payment", "refund", "quote", "ids", "deposit", "balance"];

export function needsYouItems(input: NeedsYouInput): NeedsYouItem[] {
  const { today } = input;
  const items: NeedsYouItem[] = [];
  for (const f of input.failed) {
    items.push({ key: `failed:${f.id}`, kind: "failed_message", phone: inboxPhone(f.phone), name: f.name, title: `${f.label} didn't go out`, detail: null, due: today });
  }
  const claimed = new Set<string>();
  for (const c of input.depositClaims ?? []) {
    claimed.add(c.bookingId);
    items.push({
      key: `claim:${c.id}`,
      kind: "deposit_claim",
      phone: inboxPhone(c.phone),
      name: c.name,
      title: "Deposit claimed, not yet confirmed",
      detail: [c.amountPaise != null ? rupees(c.amountPaise) : null, c.reference ? `ref ending ${c.reference}` : null, "Wi-Fi and contacts held"].filter(Boolean).join(" · "),
      due: today,
      claimId: c.id,
    });
  }
  for (const c of input.chatIds ?? []) {
    items.push({
      key: `chat-id:${c.id}`,
      kind: "chat_id",
      phone: inboxPhone(c.phone),
      name: null,
      title: c.outcome === "unmatched" ? "ID sent on WhatsApp, no booking found" : "ID sent on WhatsApp couldn't be filed",
      detail: c.outcome === "unmatched" ? "Link the chat to the booking, then upload it" : (c.reason ?? "Upload it from the console"),
      due: today,
      chatIdId: c.id,
    });
  }
  for (const p of input.unmatched) {
    items.push({
      key: `payment:${p.id}`,
      kind: "unmatched_payment",
      phone: inboxPhone(p.phone),
      name: null,
      title: `${rupees(p.amountPaise)} on Razorpay isn't on a booking`,
      detail: `Paid ${shortDay(p.paidOn)}`,
      due: today,
    });
  }
  for (const r of input.refundsDue) {
    items.push({
      key: `refund:${r.bookingId}`,
      kind: "refund",
      phone: inboxPhone(r.phone),
      name: r.name,
      title: "Deposit refund due",
      detail: `Checked out ${shortDay(r.checkOut)}${r.reference ? ` · ${r.reference}` : ""}`,
      due: today,
    });
  }
  for (const q of input.lapsingQuotes) {
    const ends = new Date(q.holdExpiresAt);
    items.push({
      key: `quote:${q.enquiryId}`,
      kind: "quote",
      phone: inboxPhone(q.phone),
      name: q.name,
      title: "Quote hold ends soon with no advance",
      detail: `Ends ${ends.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "short", hour: "numeric", minute: "2-digit" })}`,
      due: today,
    });
  }
  for (const s of input.upcoming) {
    const base = { phone: inboxPhone(s.phone), name: s.name, due: s.checkIn > today ? s.checkIn : today };
    const arrives = `${s.checkIn < today ? "Staying since" : "Arrives"} ${shortDay(s.checkIn)}${s.reference ? ` · ${s.reference}` : ""}`;
    const needed = Math.max(s.guests ?? 1, 1);
    if (s.verifiedDocs < needed) {
      items.push({ ...base, key: `ids:${s.id}`, kind: "ids", title: `IDs ${s.verifiedDocs} of ${needed} verified`, detail: arrives });
    }
    if (!s.depositPaid && !claimed.has(s.id)) {
      items.push({ ...base, key: `deposit:${s.id}`, kind: "deposit", title: "₹2,500 deposit not paid", detail: arrives });
    }
    const balance = (s.grossPaise ?? 0) - (s.receivedPaise ?? 0);
    if (s.grossPaise != null && balance > 0 && !CHANNEL_SOURCES.has(s.source ?? "")) {
      items.push({ ...base, key: `balance:${s.id}`, kind: "balance", title: `${rupees(balance)} balance due${s.checkIn < today ? "" : " at check-in"}`, detail: arrives });
    }
  }
  return items.sort((a, b) => a.due.localeCompare(b.due) || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
}
