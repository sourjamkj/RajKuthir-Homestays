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
