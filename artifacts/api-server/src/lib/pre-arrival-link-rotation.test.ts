import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const notifications = readFileSync(new URL("./notifications.ts", import.meta.url), "utf8");
const repo = readFileSync(new URL("./guest-onboarding-repo.ts", import.meta.url), "utf8");

function body(source: string, signature: string): string {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `${signature} not found`);
  // Up to the function's closing brace at column 0.
  const end = source.indexOf("\n}\n", start);
  assert.notEqual(end, -1, `${signature} has no closing brace`);
  return source.slice(start, end + 2);
}

/**
 * From 9 Dec 2026 every guest's pre-arrival link answered "invalid or has
 * expired": the notifications sweep (every 2 minutes) called
 * createOrRefreshOnboarding for each unverified booking, and that replaces
 * the link token. The sweep must only create a missing row.
 */
test("the notifications sweep never issues a new pre-arrival link", () => {
  const schedule = body(notifications, "export async function scheduleForBooking(");
  assert.doesNotMatch(schedule, /createOrRefreshOnboarding\(/);
  assert.match(schedule, /ensureOnboarding\(booking\)/);
});

test("ensureOnboarding never replaces an existing link, and only moves a pending deadline later", () => {
  const ensure = body(repo, "export async function ensureOnboarding(");
  const onConflict = ensure.slice(ensure.indexOf(".onConflictDoUpdate("));
  assert.doesNotMatch(onConflict, /tokenHash|expiresAt|lastSentAt/);
  assert.match(onConflict, /set: \{ verificationDeadline: sql`greatest\(/);
  assert.match(onConflict, /setWhere: eq\(guestOnboarding\.status, "pending"\)/);
  assert.doesNotMatch(ensure, /\.update\(/);
});

/**
 * The guest keeps one ID link until it runs out (owner's rule, 14 Dec 2026):
 * the reminder resends the same link, and only an expired one is replaced.
 */
test("the ID reminder reuses the guest's link until it expires, and waits for every guest", () => {
  const issue = body(notifications, "async function issueIdLinkIfUnverified(");
  assert.match(issue, /stayIdsVerified\(bookingId\)/);
  assert.match(issue, /idLinkForReminder\(bookingId\)/);
  assert.doesNotMatch(issue, /createOrRefreshOnboarding\(/);
  const reuse = body(repo, "export async function idLinkForReminder(");
  assert.match(reuse, /row\.expiresAt\.getTime\(\) > now\.getTime\(\) \+ LINK_REUSE_MARGIN_MS/);
  assert.match(reuse, /hashToken\(token\) === row\.tokenHash/);
  // Reusing the link changes nothing but when it was last sent.
  assert.match(reuse, /\.set\(\{ lastSentAt: now \}\)/);
  assert.doesNotMatch(reuse, /\.set\(\{[^}]*tokenHash/);
  assert.match(reuse, /return \(await createOrRefreshOnboarding\(bookingId\)\)\?\.token \?\? null;/);
});

test("the one-time re-check of verified stays sends nothing itself", () => {
  const recheck = body(repo, "export async function recheckPartyCoverageOnce(");
  assert.doesNotMatch(recheck, /runNotifications|sendWhatsapp|notifyOwner|send_after = now\(\)/);
  assert.match(recheck, /nextRepeat\("verification_reminder"/);
});
