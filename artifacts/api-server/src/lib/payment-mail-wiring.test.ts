import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(join(here, file), "utf8");

test("the mail sync reads Razorpay emails, with the sender's authentication results", () => {
  const imap = read("mail-imap.ts");
  assert.equal((imap.match(/authResults,/g) ?? []).length, 2, "both readers carry the Authentication-Results header");
  const runner = read("mail-runner.ts");
  assert.match(runner, /await filePaymentEmails\(read\.messages\);/, "every sync files Razorpay emails");
  assert.match(read("../index.ts"), /scheduleRazorpayMailBackfill\(\);/, "the two-week look-back runs at startup");
});

test("an email is never trusted on its own word: every id is fetched from Razorpay", () => {
  const src = read("payment-mail.ts");
  assert.match(src, /fromRazorpayVerified\(message\.from, message\.authResults\)/);
  assert.match(src, /getRazorpayPayment\(config, paymentId\)/);
  assert.match(src, /getRazorpayRefund\(config, refundId\)/);
  assert.doesNotMatch(src, /runNotifications|sendTemplate|queueMessage/, "recording sends nothing to guests");
});

test("the look-back and the sync never message a guest, and never file the same deposit twice", () => {
  const src = read("payment-mail.ts");
  assert.match(src, /isSiteOrder\(payment\.order_id \?\? null, payment\.id\)/, "a payment already on a deposit (by pay_ id) is skipped");
  assert.match(src, /\?\.paid\) return "deposit already recorded"/, "a stay whose deposit is already paid, by any reference, is left alone");
  const repo = read("deposit-repo.ts");
  const refund = repo.slice(repo.indexOf("export async function recordDashboardDepositRefund"));
  assert.match(refund, /finishManualRefund\(/, "dashboard refunds are recorded as refunded outside the site");
  assert.doesNotMatch(refund.slice(0, refund.indexOf("\n}\n")), /allowManualRefundNotice|notify_guest = true/, "so no refund notice is allowed");
  const runner = read("mail-runner.ts");
  const backfill = runner.slice(runner.indexOf("export function scheduleRazorpayMailBackfill"));
  assert.doesNotMatch(backfill, /runNotifications/, "the look-back starts no sends");
  assert.match(backfill, /filePaymentEmails\(messages, \{ lookBack: true \}\)/, "the look-back runs in look-back mode");
  assert.match(src, /if \(bookingId && !lookBack\)/, "in look-back mode a deposit match is never recorded (it would release the welcome)");
  const notifications = read("notifications.ts");
  assert.match(
    notifications,
    /message\.kind === "checkin_welcome"[\s\S]{0,200}welcomeAllowedForDeposit\(deposit\.paidAt, deposit\.checkOut\)[\s\S]{0,120}cancelWithReason/,
    "a welcome whose deposit was recorded on or after check-out day is cancelled, not sent",
  );
});
