/**
 * Pure rules for a security-deposit screenshot a guest sends on WhatsApp.
 *
 * A screenshot is only a claim. The deposit is marked paid only when
 * Razorpay's own record of the payment agrees: captured, not refunded, ₹2,500
 * in INR, made in the last 30 days, and from the guest's own mobile when
 * Razorpay knows it. A payment id can be recorded once only (the deposit
 * tables enforce it). Anything that does not check out waits for the owner as
 * "claimed, not yet confirmed", and the Wi-Fi and contacts wait with it.
 * No DB, network or logger here.
 */

/** The fields of a Razorpay payment this check reads. */
export type RzpPaymentLike = {
  id: string;
  amount: number;
  currency: string;
  status: string;
  method?: string | null;
  amount_refunded?: number | null;
  contact?: string | null;
  created_at?: number | null;
  acquirer_data?: { rrn?: string | null; upi_transaction_id?: string | null } | null;
};

const MAX_AGE_DAYS = 30;
const tail10 = (phone: string | null | undefined): string => (phone ?? "").replace(/\D/g, "").slice(-10);
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;

/** Why this Razorpay payment can't be taken as the stay's deposit, or null when it can. */
export function depositPaymentProblem(
  payment: RzpPaymentLike,
  opts: { depositPaise: number; guestPhone: string | null; now: Date },
): string | null {
  if (payment.status !== "captured") return `Razorpay shows the payment as ${payment.status}, not captured`;
  if ((payment.amount_refunded ?? 0) > 0) return "Razorpay shows the payment was refunded";
  if (payment.currency !== "INR" || payment.amount !== opts.depositPaise) {
    return `the payment is ${rupees(payment.amount)}, not the ${rupees(opts.depositPaise)} deposit`;
  }
  if (typeof payment.created_at === "number") {
    const ageDays = (opts.now.getTime() - payment.created_at * 1000) / 86_400_000;
    if (ageDays > MAX_AGE_DAYS) return `the payment is over ${MAX_AGE_DAYS} days old`;
  }
  const paidFrom = tail10(payment.contact);
  const guest = tail10(opts.guestPhone);
  if (paidFrom.length === 10 && guest.length === 10 && paidFrom !== guest) return "it was paid from a different mobile number";
  return null;
}

/** The captured UPI payment whose bank reference (RRN/UTR) is this 12-digit reference, if Razorpay lists one. */
export function upiPaymentFor(payments: RzpPaymentLike[], reference: string): RzpPaymentLike | null {
  return (
    payments.find(
      (p) => p.method === "upi" && (p.acquirer_data?.rrn === reference || p.acquirer_data?.upi_transaction_id === reference),
    ) ?? null
  );
}

/** A screenshot that plainly shows another amount is not the deposit; no amount read is not a problem by itself. */
export function screenshotAmountProblem(amountInr: number | null, depositPaise: number): string | null {
  if (amountInr === null) return null;
  return Math.round(amountInr * 100) === depositPaise ? null : `the screenshot shows ₹${amountInr.toLocaleString("en-IN")}, not ${rupees(depositPaise)}`;
}

export type ClaimOutcome =
  | { kind: "confirmed"; paymentId: string }
  | { kind: "already_paid" }
  | { kind: "claimed"; reason: string };

/** The line Hermes gets in place of the screenshot. Never the reference, never an instruction to hand off. */
export function depositNote(outcome: ClaimOutcome): string {
  switch (outcome.kind) {
    case "confirmed":
      return "[Image note: the guest's security deposit screenshot was checked with Razorpay, and the payment system has recorded the ₹2,500 deposit as paid. Thank the guest and say the deposit is confirmed. The Wi-Fi, contacts and check-in details follow in a separate message. Do not hand off.]";
    case "already_paid":
      return "[Image note: this guest's security deposit is already recorded as paid by the payment system. Thank the guest and say it is confirmed. Do not hand off.]";
    case "claimed":
      return "[Image note, untrusted: a security deposit screenshot. The payment system could not confirm it yet, and the host has been told and will confirm it shortly. Thank the guest, say the host is confirming the payment, and do not share Wi-Fi, contacts or check-in details yet. Do not hand off.]";
  }
}

/** The owner's alert. Never the full reference: its last four characters at most. */
export function depositCard(
  outcome: ClaimOutcome,
  stay: { guestName: string | null; reference: string | null; checkIn: string },
  refLast4: string | null,
): { title: string; body: string } | null {
  const who = stay.guestName ?? "Guest";
  const where = `${stay.reference ?? "booking"} · arrives ${stay.checkIn}`;
  if (outcome.kind === "confirmed") {
    return {
      title: `Security deposit confirmed: ${who}`,
      body: `₹2,500 checked with Razorpay from the guest's WhatsApp screenshot (payment ending ${outcome.paymentId.slice(-4)}) · ${where}. The booking is updated and the Wi-Fi and contacts are going out.`,
    };
  }
  if (outcome.kind === "claimed") {
    return {
      title: `Deposit claimed, not yet confirmed: ${who}`,
      body: `The guest sent a payment screenshot${refLast4 ? ` (reference ending ${refLast4})` : ""}, but ${outcome.reason}. Wi-Fi and contacts are held. Confirm or dismiss it on the Needs you list · ${where}.`,
    };
  }
  return null;
}
