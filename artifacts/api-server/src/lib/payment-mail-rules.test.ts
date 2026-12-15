import { test } from "node:test";
import assert from "node:assert/strict";
import { depositStayFor, firstAuthenticationResults, fromRazorpayVerified, mobileKey, parseRazorpayMail } from "./payment-mail-rules.ts";

const GMAIL_PASS =
  "mx.google.com; dkim=pass header.i=@razorpay.com header.s=s1 header.b=abc; spf=pass (google.com: domain of bounces@em.razorpay.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=bounces@em.razorpay.com; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=razorpay.com";

test("only the receiving server's Authentication-Results header is read", () => {
  const raw = [
    "Delivered-To: owner@gmail.com",
    "ARC-Authentication-Results: i=1; mx.google.com; dkim=fail",
    `Authentication-Results: ${GMAIL_PASS.slice(0, 40)}`,
    `  ${GMAIL_PASS.slice(40)}`,
    "Authentication-Results: forged.example; dkim=pass header.i=@razorpay.com; dmarc=pass",
    "From: Payments <no-reply@razorpay.com>",
    "",
    "Authentication-Results: in the body; dkim=pass",
  ].join("\r\n");
  assert.equal(firstAuthenticationResults(raw), GMAIL_PASS.slice(0, 40) + " " + GMAIL_PASS.slice(40));
  assert.equal(firstAuthenticationResults("From: a@b.c\r\n\r\nbody"), null);
  assert.equal(firstAuthenticationResults(undefined), null);
});

test("a Razorpay email counts only from Razorpay, DKIM-signed by Razorpay, with DMARC or SPF passing", () => {
  assert.equal(fromRazorpayVerified("no-reply@razorpay.com", GMAIL_PASS), true);
  assert.equal(fromRazorpayVerified("no-reply@razorpay.com", "mx.google.com; dkim=pass header.i=@razorpay.com; spf=pass smtp.mailfrom=x@razorpay.com"), true);
  assert.equal(fromRazorpayVerified("no-reply@razorpay.com", "mx.google.com; dkim=pass header.i=@sendgrid.net; dkim=pass header.i=@razorpay.com; dmarc=pass"), true);
  // Wrong sender, a look-alike domain, a failed or foreign signature, or no header at all: not trusted.
  assert.equal(fromRazorpayVerified("no-reply@razorpay.com.evil.in", GMAIL_PASS), false);
  assert.equal(fromRazorpayVerified("payments@razorpay-mail.com", GMAIL_PASS), false);
  assert.equal(fromRazorpayVerified("no-reply@razorpay.com", "mx.google.com; dkim=fail header.i=@razorpay.com; dmarc=fail"), false);
  assert.equal(fromRazorpayVerified("no-reply@razorpay.com", "mx.google.com; dkim=pass header.i=@evil.in; dmarc=pass"), false);
  assert.equal(fromRazorpayVerified("no-reply@razorpay.com", "mx.google.com; dkim=pass header.i=@razorpay.com; spf=softfail; dmarc=fail"), false);
  assert.equal(fromRazorpayVerified("no-reply@razorpay.com", null), false);
});

test("Razorpay's payment and refund emails give their ids; others give nothing", () => {
  assert.deepEqual(
    parseRazorpayMail("Razorpay | Payment successful for Rajkuthirhomestays", "₹2,500.00 Payment Successful Payment Id pay_UB5F7SynQgk2Wu Amount ₹2,500.00"),
    { kind: "payment", paymentId: "pay_UB5F7SynQgk2Wu" },
  );
  assert.deepEqual(
    parseRazorpayMail("Razorpay | Refund successful for Rajkuthirhomestays", "Refund Id rfnd_UBo5h6UzIpV6Oa Initiated On 14 Dec, 2026 Payment Id pay_UB5F7SynQgk2Wu"),
    { kind: "refund", refundId: "rfnd_UBo5h6UzIpV6Oa", paymentId: "pay_UB5F7SynQgk2Wu" },
  );
  assert.deepEqual(
    parseRazorpayMail("RRN update for refund tracking", "634810189590 RRN for refund ID: rfnd_UBo5h6UzIpV6Oa"),
    { kind: "refund", refundId: "rfnd_UBo5h6UzIpV6Oa", paymentId: null },
  );
  assert.equal(parseRazorpayMail("Your settlement has been processed!", "Settlement ID UAf1c2wV8VIaar"), null);
  assert.equal(parseRazorpayMail("Razorpay | Payment successful", "no id here"), null);
});

test("a ₹2,500 payment is a stay's deposit only when one stay fits the payer's mobile and dates", () => {
  const arpita = { bookingId: "a", phone: "+91 9804124527", checkIn: "2026-12-12", checkOut: "2026-12-14" };
  const other = { bookingId: "b", phone: "+919811111111", checkIn: "2026-12-12", checkOut: "2026-12-14" };
  assert.equal(depositStayFor({ contact: "+919804124527", paidOn: "2026-12-12" }, [arpita, other]), "a");
  assert.equal(depositStayFor({ contact: "9804124527", paidOn: "2026-11-28" }, [arpita]), "a", "from two weeks before check-in");
  assert.equal(depositStayFor({ contact: "9804124527", paidOn: "2026-11-27" }, [arpita]), null, "too early");
  assert.equal(depositStayFor({ contact: "9804124527", paidOn: "2026-12-15" }, [arpita]), null, "after check-out");
  assert.equal(depositStayFor({ contact: null, paidOn: "2026-12-12" }, [arpita]), null);
  assert.equal(depositStayFor({ contact: "9804124527", paidOn: "2026-12-12" }, [arpita, { ...arpita, bookingId: "c" }]), null, "two stays fit");
  assert.equal(mobileKey("+91 98041 24527"), "9804124527");
  assert.equal(mobileKey("12345"), null);
});
