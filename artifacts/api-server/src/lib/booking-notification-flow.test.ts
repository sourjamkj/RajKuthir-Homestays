import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
const ledger = source("./ledger-repo.ts");
const notifications = source("./notifications.ts");
const queue = source("./notifications-repo.ts");
const onboardingRoute = source("../routes/guest-onboarding.ts");

test("every booking ingestion/update path kicks the same notification scheduler", () => {
  const helper = ledger.slice(ledger.indexOf("function scheduleMessagesNow"), ledger.indexOf("/**", ledger.indexOf("function scheduleMessagesNow") + 1));
  assert.match(helper, /then\(\(\{ runNotifications \}\) => runNotifications\(\)\)/);
  assert.doesNotMatch(helper, /isWhatsappConfigured/);
  for (const name of ["createBooking", "upsertImportedBooking", "updateBooking", "mergeIntoBooking", "applyChannelNotice", "applyChannelDetails"]) {
    const start = ledger.indexOf(`export async function ${name}`);
    assert.notEqual(start, -1, `${name} exists`);
    const nextExport = ledger.indexOf("\nexport ", start + 1);
    const body = ledger.slice(start, nextExport === -1 ? undefined : nextExport);
    assert.match(body, /scheduleMessagesNow\(\)/, `${name} triggers the flow`);
  }
});

test("the initial ID request is immediately eligible, independent of lead time", () => {
  assert.match(notifications, /sendAfter: kind === "verification_reminder"\s*\? at\s*:\s*respectQuietHours\(at\)/);
  assert.match(notifications, /case "verification_reminder":[\s\S]*?return now;/);
});

test("confirmation and arrival messages are gated on verified onboarding", () => {
  assert.match(queue, /kind} not in \('checkin_reminder', 'checkin_welcome'\) or exists \([\s\S]*?o\.status = 'verified'/);
  assert.match(queue, /kind} <> 'booking_confirmed' or exists \([\s\S]*?o\.status = 'verified'/);
});

test("verification upload immediately runs the queue processor", () => {
  const submit = onboardingRoute.slice(onboardingRoute.indexOf('router.post("/guest/onboarding/submit"'), onboardingRoute.indexOf('router.post("/admin/guest-stays/:bookingId/management-access"'));
  assert.match(submit, /status: "verified"/);
  assert.match(submit, /runNotifications\(\)/);
  assert.match(notifications, /m\.kind = 'verification_reminder' AND m\.status IN \('draft', 'pending', 'failed'\)[\s\S]*?o\.status = 'verified'/);
});
