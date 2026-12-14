/**
 * Razorpay's own emails to the owner, read by the mail sync: "Payment
 * successful" (a guest paid by a Razorpay link or QR) and "Refund successful"
 * or "RRN update" (the owner refunded from the Razorpay dashboard). Pure rules
 * here; payment-mail.ts checks every id with Razorpay's API before anything
 * is recorded, so a forged email can at most cost one API call.
 */

/** Razorpay's sending domain; any subdomain counts (em.razorpay.com bounces). */
const RAZORPAY_DOMAIN = "razorpay.com";

function domainOf(address: string): string {
  return (address.split("@")[1] ?? "").trim().toLowerCase().replace(/>$/, "");
}

function isRazorpayDomain(domain: string): boolean {
  return domain === RAZORPAY_DOMAIN || domain.endsWith(`.${RAZORPAY_DOMAIN}`);
}

/**
 * The topmost Authentication-Results header of a raw RFC822 message: the one
 * the receiving mail server (Gmail) added. Any lower one could have been
 * written by the sender, so only the first is read. Null when there is none.
 */
export function firstAuthenticationResults(raw: Buffer | string | undefined): string | null {
  if (!raw) return null;
  const text = typeof raw === "string" ? raw : raw.subarray(0, 64 * 1024).toString("latin1");
  const end = text.search(/\r?\n\r?\n/);
  const head = (end === -1 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, " ");
  for (const line of head.split(/\r?\n/)) {
    const m = /^authentication-results:\s*(.*)$/i.exec(line);
    if (m) return m[1]!.trim();
  }
  return null;
}

/**
 * True only for mail from a Razorpay address that the receiving server says
 * passed DKIM signed by Razorpay, and DMARC or SPF. Without the header (a
 * mailbox that adds none) it is false: such mail is never read as a payment.
 */
export function fromRazorpayVerified(from: string, authResults: string | null | undefined): boolean {
  if (!isRazorpayDomain(domainOf(from)) || !authResults) return false;
  const results = authResults.toLowerCase();
  // A mail can carry several DKIM signatures (Razorpay's and its mail provider's): one must be Razorpay's.
  const signed = [...results.matchAll(/\bdkim=pass\b[^;]*?\bheader\.(?:i|d)=@?([a-z0-9.-]+)/g)].some((m) => isRazorpayDomain(m[1]!));
  if (!signed) return false;
  return /\bdmarc=pass\b/.test(results) || /\bspf=pass\b/.test(results);
}

export type RazorpayMail =
  | { kind: "payment"; paymentId: string }
  | { kind: "refund"; refundId: string; paymentId: string | null };

const PAYMENT_ID = /\bpay_[A-Za-z0-9]{8,30}\b/;
const REFUND_ID = /\brfnd_[A-Za-z0-9]{8,30}\b/;

/** What a Razorpay merchant email reports, or null for any other email. */
export function parseRazorpayMail(subject: string, body: string): RazorpayMail | null {
  const refund = REFUND_ID.exec(body)?.[0] ?? null;
  const payment = PAYMENT_ID.exec(body)?.[0] ?? null;
  if (/refund successful|rrn update/i.test(subject) && refund) return { kind: "refund", refundId: refund, paymentId: payment };
  if (/payment successful/i.test(subject) && payment && !refund) return { kind: "payment", paymentId: payment };
  return null;
}

/** Last ten digits of an Indian mobile, for matching a payer to a stay. */
export function mobileKey(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

export type DepositCandidate = { bookingId: string; phone: string | null; checkIn: string; checkOut: string };

/**
 * The one stay a ₹2,500 Razorpay payment is that stay's deposit for: the
 * payer's mobile is the stay's, and it was paid from two weeks before
 * check-in up to check-out day. Null when none or more than one fits; such a
 * payment waits on the owner instead. Dates are YYYY-MM-DD in India.
 */
export function depositStayFor(
  payment: { contact: string | null; paidOn: string },
  candidates: DepositCandidate[],
): string | null {
  const payer = mobileKey(payment.contact);
  if (!payer) return null;
  const fits = candidates.filter((c) => {
    if (mobileKey(c.phone) !== payer) return false;
    const opens = new Date(`${c.checkIn}T00:00:00Z`);
    opens.setUTCDate(opens.getUTCDate() - 14);
    return payment.paidOn >= opens.toISOString().slice(0, 10) && payment.paidOn <= c.checkOut;
  });
  return fits.length === 1 ? fits[0]!.bookingId : null;
}
