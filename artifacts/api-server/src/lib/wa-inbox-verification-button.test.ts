import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Regression tests for the ID-request template send.
 *
 * The console composer sends only the phone, the template name and the body
 * parameters. The "Upload ID" URL button parameter is built on the server from
 * the guest's booking, and Meta rejects the whole message with #131008
 * "Required parameter is missing" when that button is absent.
 *
 * Source assertions, like guest-verification-rules.test.ts: the route imports
 * @workspace/db, so the query cannot run here without a live Postgres.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const WA_INBOX_TS = readFileSync(path.join(here, "../routes/wa-inbox.ts"), "utf8");

test("verification send · matches the booking on the last ten digits", () => {
  // Guests type "+91 …", a leading 0, spaces, or just ten digits. The booking
  // stores whichever they typed, so only the last ten digits compare reliably.
  const sql =
    "right(regexp_replace(COALESCE(b.guest_phone, ''), '\\\\D', '', 'g'), 10) = right($1, 10)";
  assert.ok(
    WA_INBOX_TS.includes(sql),
    "the verification booking lookup no longer compares the last ten digits",
  );
  assert.ok(
    !/b\.guest_phone\s*=\s*\$1/.test(WA_INBOX_TS),
    "an exact guest_phone comparison is back; +91-prefixed bookings will miss",
  );
});

test("verification send · refuses clearly when no upload link can be built", () => {
  assert.match(
    WA_INBOX_TS,
    /if \(isVerificationTemplate && !finalUrlButtonParam\) \{\s*res\.status\(422\)/,
    "a missing ID button is still sent to Meta and returned as #131008",
  );
});
