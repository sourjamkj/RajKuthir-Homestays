import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CHECK_IN_LOCAL,
  CHECK_OUT_LOCAL,
  MANAGEMENT_FORBIDDEN_KEYS,
  VERIFICATION_LEAD_HOURS,
  RESEND_GRACE_HOURS,
  deadlineForIssue,
  deadlinePassed,
  financialLeaks,
  linkExpiry,
  readinessOf,
  verificationDeadline,
} from "./guest-verification-rules.ts";

/**
 * Behavioural tests for guest pre-arrival verification.
 *
 * These execute the real functions rather than reading the source, which is
 * why the rules were moved out of guest-onboarding-repo.ts: that module
 * imports @workspace/db, so nothing inside it could be run without a live
 * Postgres. What is asserted here is arithmetic and policy, neither of which
 * needs a database.
 *
 * Run with:  node --test src/lib/
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const clientRoot = path.join(repoRoot, "artifacts/raj-kuthir");

const ADMIN_GUESTS_TSX = readFileSync(
  path.join(clientRoot, "src/pages/AdminGuests.tsx"),
  "utf8",
);

const ONBOARDING_REPO_TS = readFileSync(path.join(here, "guest-onboarding-repo.ts"), "utf8");
const ONBOARDING_ROUTES_TS = readFileSync(
  path.join(here, "../routes/guest-onboarding.ts"),
  "utf8",
);

const NO_DOCS = { count: 0, submitted: 0, verified: 0, rejected: 0 };

// ============================================================ THE DEADLINE

test("deadline · is exactly 48 hours before noon IST on the check-in day", () => {
  // Check-in 17 Sep 2026, 12:00 IST = 06:30 UTC. Less 48h = 15 Sep, 06:30 UTC.
  const deadline = verificationDeadline("2026-09-17");
  assert.equal(deadline.toISOString(), "2026-09-15T06:30:00.000Z");
});

test("deadline · uses the published check-in hour, not an hour earlier", () => {
  assert.equal(CHECK_IN_LOCAL, "12:00:00+05:30");
  assert.equal(CHECK_OUT_LOCAL, "11:00:00+05:30");
  assert.equal(VERIFICATION_LEAD_HOURS, 48);

  // Anchored to 11:00 the deadline would be 05:30Z — an hour early, which is
  // the bug this constant replaced.
  assert.notEqual(
    verificationDeadline("2026-09-17").toISOString(),
    "2026-09-15T05:30:00.000Z",
  );
});

test("deadline · holds across a month boundary and a leap day", () => {
  assert.equal(verificationDeadline("2026-10-01").toISOString(), "2026-09-29T06:30:00.000Z");
  assert.equal(verificationDeadline("2028-03-01").toISOString(), "2028-02-28T06:30:00.000Z");
});

test("deadline · passes only once the moment has arrived", () => {
  const deadline = verificationDeadline("2026-09-17");
  assert.equal(deadlinePassed(deadline, new Date("2026-09-15T06:29:59Z")), false);
  assert.equal(deadlinePassed(deadline, new Date("2026-09-15T06:30:00Z")), true, "the boundary itself counts as passed");
  assert.equal(deadlinePassed(deadline, new Date("2026-09-16T00:00:00Z")), true);
});

// ============================================================ LINK EXPIRY

test("expiry · a future stay's link lasts until check-out", () => {
  const expiry = linkExpiry("2026-09-25", new Date("2026-09-17T00:00:00Z"));
  assert.equal(expiry.toISOString(), "2026-09-25T05:30:00.000Z");
});

test("expiry · a stay already over gets a rolling window instead of a dead link", () => {
  const now = new Date("2026-10-01T00:00:00Z");
  const expiry = linkExpiry("2026-09-25", now);
  assert.ok(expiry > now, "an elapsed stay must not produce an already-expired link");
  assert.equal(expiry.toISOString(), "2026-10-31T00:00:00.000Z");
});

// ================================================================ READINESS

test("readiness · no documents and time remaining is awaiting_documents", () => {
  assert.equal(
    readinessOf({
      onboardingStatus: "pending",
      verificationDeadline: verificationDeadline("2026-09-17"),
      documents: NO_DOCS,
      now: new Date("2026-09-10T00:00:00Z"),
    }),
    "awaiting_documents",
  );
});

test("readiness · uploaded but unverified is documents_submitted", () => {
  assert.equal(
    readinessOf({
      onboardingStatus: "submitted",
      verificationDeadline: verificationDeadline("2026-09-17"),
      documents: { count: 2, submitted: 2, verified: 0, rejected: 0 },
      now: new Date("2026-09-10T00:00:00Z"),
    }),
    "documents_submitted",
  );
});

test("readiness · every document verified is ready", () => {
  assert.equal(
    readinessOf({
      onboardingStatus: "verified",
      verificationDeadline: verificationDeadline("2026-09-17"),
      documents: { count: 2, submitted: 0, verified: 2, rejected: 0 },
      now: new Date("2026-09-10T00:00:00Z"),
    }),
    "ready",
  );
});

test("readiness · a missed deadline is reported, not enforced", () => {
  const state = readinessOf({
    onboardingStatus: "pending",
    verificationDeadline: verificationDeadline("2026-09-17"),
    documents: NO_DOCS,
    now: new Date("2026-09-16T00:00:00Z"),
  });

  // It surfaces as a status for a human to act on. Nothing in this module
  // cancels a booking or decides a refund, which is the property's call.
  assert.equal(state, "deadline_passed");
  // Check the CODE, not the prose. The comment in that module says it does
  // not cancel or refund, and a naive grep would trip over the word it uses
  // to promise that.
  const rulesCode = readFileSync(path.join(here, "guest-verification-rules.ts"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  assert.ok(
    !/cancel|refund/i.test(rulesCode),
    "the rules module must not make cancellation or refund decisions",
  );
});

test("readiness · a guest who complied stays ready even if verified late", () => {
  assert.equal(
    readinessOf({
      onboardingStatus: "verified",
      verificationDeadline: verificationDeadline("2026-09-17"),
      documents: { count: 1, submitted: 0, verified: 1, rejected: 0 },
      now: new Date("2026-09-16T12:00:00Z"), // after the deadline
    }),
    "ready",
    "verified documents must outrank a passed clock",
  );
});

test("readiness · an explicit block outranks everything", () => {
  assert.equal(
    readinessOf({
      onboardingStatus: "blocked",
      verificationDeadline: verificationDeadline("2026-09-17"),
      documents: { count: 1, submitted: 0, verified: 1, rejected: 0 },
      now: new Date("2026-09-10T00:00:00Z"),
    }),
    "blocked",
  );
});

test("readiness · a rejected document does not read as ready", () => {
  assert.equal(
    readinessOf({
      onboardingStatus: "submitted",
      verificationDeadline: verificationDeadline("2026-09-17"),
      documents: { count: 2, submitted: 1, verified: 1, rejected: 1 },
      now: new Date("2026-09-10T00:00:00Z"),
    }),
    "documents_submitted",
  );
});

// =================================================== NO MONEY TO MANAGEMENT

test("management · the leak detector catches what it is meant to catch", () => {
  // Guard the guard: a detector that never fires proves nothing.
  assert.deepEqual(financialLeaks({ guestName: "A", checkIn: "2026-09-17" }), []);
  assert.equal(financialLeaks({ grossPaise: 1 }).length, 1);
  assert.equal(financialLeaks({ nested: { receivedPaise: 1 } }).length, 1);
  assert.equal(financialLeaks({ note: "Balance due ₹31,500" }).length, 1);
  assert.equal(financialLeaks(["Total: Rs 45000"]).length, 1);
});

test("management · a representative DTO carries no financial field", () => {
  const dto = {
    guestName: "Reetuparna Bhattacharjee",
    guestPhone: "+91 98041 43366",
    checkIn: "2026-09-17",
    checkOut: "2026-09-25",
    documents: { count: 1, submitted: 1, verified: 0, rejected: 0 },
    readiness: "documents_submitted" as const,
    verificationDeadline: verificationDeadline("2026-09-17").toISOString(),
  };

  assert.deepEqual(financialLeaks(dto), []);

  for (const banned of ["grossPaise", "receivedPaise", "commissionPaise", "taxPaise"]) {
    assert.ok(!(banned in dto), `${banned} reached the management DTO`);
  }
});

test("management · buildManagementDto never selects a financial column", () => {
  const body = ONBOARDING_REPO_TS.slice(
    ONBOARDING_REPO_TS.indexOf("export async function buildManagementDto"),
    ONBOARDING_REPO_TS.indexOf("export async function createOrRefreshManagementAccess"),
  );

  assert.ok(body.length > 0, "buildManagementDto not found");
  for (const column of ["grossPaise", "receivedPaise", "commissionPaise", "taxPaise"]) {
    assert.ok(
      !body.includes(`bookings.${column}`),
      `buildManagementDto selects bookings.${column}`,
    );
  }
  // It must whitelist columns rather than select the whole row.
  assert.ok(
    !/\.select\(\)\s*\.from\(bookings\)/.test(body),
    "buildManagementDto selects the entire booking row instead of naming columns",
  );
});

test("management · the message is built from the DTO, not the admin booking row", () => {
  assert.match(
    ADMIN_GUESTS_TSX,
    /function buildManagementMessage\(\s*dto: ManagementGuestVerification,/,
    "buildManagementMessage no longer takes the whitelisted DTO",
  );
  assert.ok(
    !/buildManagementMessage\(stay,/.test(ADMIN_GUESTS_TSX),
    "a management message is still being built from the booking row",
  );

  // The client-side mirror of the DTO must not grow a money field.
  const dtoType = ADMIN_GUESTS_TSX.slice(
    ADMIN_GUESTS_TSX.indexOf("type ManagementGuestVerification = {"),
    ADMIN_GUESTS_TSX.indexOf("type GuestStay = {"),
  );
  assert.ok(dtoType.length > 0, "the client DTO type was not found");
  assert.deepEqual(
    MANAGEMENT_FORBIDDEN_KEYS.filter((key) => dtoType.includes(key)),
    [],
    "a forbidden key appears in the client management type",
  );
});

test("management · the endpoint returns the DTO alongside the access link", () => {
  assert.match(
    ONBOARDING_ROUTES_TS,
    /const management = await buildManagementDto\(bookingId\);/,
    "the management-access route does not build the whitelisted DTO",
  );
  assert.match(ONBOARDING_ROUTES_TS, /management,\s*\/\/ Never fall back[\s\S]*managementWhatsapp: toE164\(process\.env\["MANAGEMENT_WHATSAPP"\]\),\s*\}\);/);
});

// ============================================== THE GUEST MESSAGE (OPPOSITE)

test("guest message · does carry the money, and the verification link first", () => {
  const builder = ADMIN_GUESTS_TSX.slice(
    ADMIN_GUESTS_TSX.indexOf("function buildGuestWhatsAppMessage"),
    ADMIN_GUESTS_TSX.indexOf("function buildManagementMessage"),
  );
  assert.ok(builder.length > 0, "buildGuestWhatsAppMessage not found");

  // The guest is entitled to their own booking's figures.
  for (const field of ["total", "advance", "balance"]) {
    assert.ok(builder.includes(`${field}`), `the guest message dropped ${field}`);
  }
  assert.ok(/₹\$\{total\}/.test(builder), "the guest message no longer shows a total in rupees");

  // And the mandatory link must be present and near the top — above the money.
  assert.ok(builder.includes("${verificationUrl}"), "the verification URL is missing");
  assert.ok(
    builder.indexOf("${verificationUrl}") < builder.indexOf("Booking Details"),
    "the verification link must appear before the booking/financial section",
  );
  assert.match(builder, /48 hours/, "the 48-hour requirement is not stated to the guest");
});

test("guest message · the URL is encoded when it goes into the wa.me link", () => {
  assert.match(
    ADMIN_GUESTS_TSX,
    // waNumber() adds the 91 country code to a bare 10-digit number.
    /wa\.me\/\$\{waNumber\(stay\.guestPhone\)\}\?text=\$\{encodeURIComponent\(message\)\}/,
    "the guest WhatsApp deep link does not URL-encode its message",
  );
});

// ================================================= ARRIVAL PACK UNTOUCHED

test("arrival pack · the /welcome flow is not touched by any of this", () => {
  const guestRoutes = readFileSync(path.join(here, "../routes/guest.ts"), "utf8");
  const guestLookup = readFileSync(path.join(here, "guest-lookup.ts"), "utf8");

  // What the Arrival Pack depends on still exists; the poster PDF, whose QR goes stale, is no longer served.
  assert.match(guestRoutes, /router\.post\("\/guest\/lookup"/);
  assert.doesNotMatch(guestRoutes, /pack\.pdf/);
  assert.match(guestLookup, /export async function lookupBooking/);

  // It authenticates on booking reference + phone, as before.
  assert.match(guestLookup, /normalisePhone\(current\.guestPhone\)/);
  assert.match(guestLookup, /reason: "phone_mismatch"/);

  // And the onboarding feature must not have reached into it.
  for (const source of [guestRoutes, guestLookup]) {
    assert.ok(
      !/guestOnboarding|guest_onboarding|buildManagementDto/.test(source),
      "the Arrival Pack now depends on the onboarding feature",
    );
  }
});

// ==================================================== QUOTE DELIVERY PATH
// Until the WhatsApp Business API is approved, a quote goes out as a wa.me
// link from the owner's own WhatsApp. These pin the behaviour that made that
// possible, because the previous version answered 502 and recorded nothing.

const ENQUIRY_ROUTES_TS = readFileSync(path.join(here, "../routes/enquiries.ts"), "utf8");
// The quote is sent by lib/enquiry-actions.ts (shared by the console, the app
// and the Claude connector); the route only calls it.
const QUOTE_SEND_TS = readFileSync(path.join(here, "enquiry-actions.ts"), "utf8");
const ENQUIRIES_REPO_TS = readFileSync(path.join(here, "enquiries-repo.ts"), "utf8");

test("quote · an unconfigured WhatsApp API no longer fails the request", () => {
  // The send is attempted only when the API is actually configured (and the
  // owner's Settings have WhatsApp on the Business API, not manual).
  assert.match(
    QUOTE_SEND_TS,
    /const apiMode = guestApiSendingOn\(\)[\s\S]*?const auto = apiMode\s*\?\s*await sendTemplate\(/,
    "the quote route still calls sendTemplate unconditionally",
  );
  // A 502 may only follow a real API failure, never a missing configuration.
  assert.match(QUOTE_SEND_TS, /if \(auto && !auto\.ok\)/);
});

test("quote · the manual path returns an encoded wa.me link and is labelled honestly", () => {
  assert.match(
    QUOTE_SEND_TS,
    /https:\/\/wa\.me\/\$\{to\}\?text=\$\{encodeURIComponent\(template\.preview\)\}/,
    "the manual quote link is missing or not URL-encoded",
  );
  // "sent" is a claim this server cannot make about a deep link.
  assert.match(QUOTE_SEND_TS, /delivery: \(?auto \? "api" : "manual_whatsapp"/);
  assert.ok(
    !/delivery: "sent"/.test(QUOTE_SEND_TS),
    "the manual path claims delivery it cannot verify",
  );
});

test("quote · manual WhatsApp launch does not start the hold; explicit confirmation does", () => {
  // A deep link is only prepared; only the API-accepted send records immediately.
  assert.match(QUOTE_SEND_TS, /const updated = auto[\s\S]*?await markQuoteSent\(/);
  assert.match(QUOTE_SEND_TS, /export async function confirmManualEnquiryQuote/);
  assert.match(QUOTE_SEND_TS, /No prepared WhatsApp quote is awaiting confirmation/);
  assert.match(ENQUIRY_ROUTES_TS, /confirm-manual-send/);
  assert.match(ENQUIRIES_REPO_TS, /export async function clearQuoteSent/);

  // The undo exists for clearing a prepared/recorded quote if needed.
  assert.match(ENQUIRY_ROUTES_TS, /router\.delete\("\/enquiries\/:id\/quote"/);
  assert.match(ENQUIRY_ROUTES_TS, /await sendEnquiryQuote\(id\)/, "the quote route no longer uses the shared send");
  assert.match(ENQUIRIES_REPO_TS, /export async function clearQuoteSent/);

  // The undo must clear the amounts too, not just the timestamp.
  const clear = ENQUIRIES_REPO_TS.slice(
    ENQUIRIES_REPO_TS.indexOf("export async function clearQuoteSent"),
  ).slice(0, 400);
  for (const field of ["quotedTotalPaise: null", "quotedAdvancePaise: null", "quoteSentAt: null"]) {
    assert.ok(clear.includes(field), `clearQuoteSent leaves ${field.split(":")[0]} behind`);
  }
});

test("quote · the send button is gated on UPI, not on the WhatsApp API", () => {
  assert.match(
    ENQUIRY_ROUTES_TS,
    /quotingReady: upiDetails\(\) !== null,/,
    "quotingReady still requires the WhatsApp API, which keeps the button dead",
  );
  assert.ok(
    !/quotingReady: isWhatsappEnabled\(\)/.test(ENQUIRY_ROUTES_TS),
    "quotingReady is gated on WhatsApp configuration again",
  );
});

test("quote · the client opens WhatsApp inside the click, not in onSuccess", () => {
  const mutation = ADMIN_GUESTS_TSX.slice(
    ADMIN_GUESTS_TSX.indexOf("const sendQuote = useMutation"),
    ADMIN_GUESTS_TSX.indexOf("const withdrawQuote = useMutation"),
  );
  assert.ok(mutation.length > 0, "sendQuote mutation not found");
  // Popup blockers kill window.open once the stack has left the click.
  assert.match(mutation, /mutationFn: async \(id: string\)/);
  assert.match(mutation, /window\.open\(result\.whatsappUrl/);
  assert.ok(
    !/onSuccess:[\s\S]*window\.open/.test(mutation),
    "WhatsApp is opened from onSuccess, where mobile browsers will block it",
  );
});

// ================================================== ADMIN CONSOLE HEADER
// Five hand-rolled headers had drifted: only the dashboard carried the full
// navigation, and the arrival-pack page had no sign-out at all.

const ADMIN_PAGES = [
  "AdminDashboard.tsx",
  "AdminEarnings.tsx",
  "AdminRates.tsx",
  "AdminGuests.tsx",
  "AdminGuestInfo.tsx",
] as const;

const ADMIN_HEADER_TSX = readFileSync(
  path.join(clientRoot, "src/components/AdminHeader.tsx"),
  "utf8",
);

test("admin header · every console page uses the shared header", () => {
  for (const page of ADMIN_PAGES) {
    const source = readFileSync(path.join(clientRoot, "src/pages", page), "utf8");
    assert.match(source, /<AdminHeader\s/, `${page} does not render AdminHeader`);
    assert.ok(
      source.includes("from '@/components/AdminHeader'"),
      `${page} does not import AdminHeader`,
    );
    // No page may keep a hand-rolled one, or the drift starts again.
    assert.ok(!/<header[\s>]/.test(source), `${page} still has its own <header>`);
  }
});

test("admin header · carries every destination and a way out", () => {
  for (const href of [
    "/admin",
    "/admin/guest-info",
    "/admin/guests",
    "/admin/earnings",
    "/admin/rates",
  ]) {
    assert.ok(
      ADMIN_HEADER_TSX.includes(`href: '${href}'`),
      `the console header cannot reach ${href}`,
    );
  }
  assert.match(ADMIN_HEADER_TSX, /Sign out/, "the header has no sign-out");
  assert.match(ADMIN_HEADER_TSX, /useLogout/);
  // The page you are on is shown but not a link to itself.
  assert.match(ADMIN_HEADER_TSX, /aria-current="page"/);
});

// ============================================ THE QUOTE POPUP TRAP
// A blocked popup left the quote recorded as sent with no WhatsApp and no
// button to retry, because the button hides once quoteSentAt is set.

test("quote · a blocked popup is detected rather than silently swallowed", () => {
  const mutation = ADMIN_GUESTS_TSX.slice(
    ADMIN_GUESTS_TSX.indexOf("const sendQuote = useMutation"),
    ADMIN_GUESTS_TSX.indexOf("const withdrawQuote = useMutation"),
  );
  assert.ok(mutation.length > 0, "sendQuote mutation not found");

  // window.open returns null when blocked; that has to be checked.
  assert.match(
    mutation,
    /window\.open\([^)]*\) !== null/,
    "the return value of window.open is not checked, so a blocked popup passes as sent",
  );
  assert.match(mutation, /opened/, "the mutation does not report whether it opened");
});

test("quote · a blocked popup offers a real link, which cannot be blocked", () => {
  assert.match(
    ADMIN_GUESTS_TSX,
    /!sendQuote\.data\?\.opened/,
    "nothing branches on the popup having been blocked",
  );
  assert.match(
    ADMIN_GUESTS_TSX,
    /href=\{sendQuote\.data\.whatsappUrl\}/,
    "a blocked popup gives the owner no way to reach WhatsApp",
  );
});

test("quote · can always be re-sent, not only once", () => {
  assert.match(
    ADMIN_GUESTS_TSX,
    /button-resend-quote-/,
    "there is no way to re-send a quote once quoteSentAt is set",
  );
  // And it must be inside the branch that renders when a quote HAS been sent.
  // Sliced forward from the conditional to its else arm — an earlier version
  // of this test sliced to the first occurrence of "Send quote", which sits
  // ABOVE this branch in the file, so the slice ran backwards and silently
  // compared an empty string.
  const branchStart = ADMIN_GUESTS_TSX.indexOf("{quoted && row.quoteSentAt && (");
  assert.ok(branchStart > -1, "the quoteSentAt branch is gone");
  const branchEnd = ADMIN_GUESTS_TSX.indexOf("\n                            )}", branchStart);
  const sentBranch = ADMIN_GUESTS_TSX.slice(
    branchStart,
    branchEnd > -1 ? branchEnd : branchStart + 4000,
  );
  assert.ok(
    sentBranch.includes("button-resend-quote-"),
    "the re-send button is not shown on an enquiry whose quote was already sent",
  );
});


// ============================================== VERIFIED ON UPLOAD, VETO AFTER

test("issue · a link sent in good time keeps the normal 48-hour deadline", () => {
  // Issued a fortnight out: nothing special happens, the rule is the rule.
  const now = new Date("2026-10-01T09:00:00Z");
  assert.equal(
    deadlineForIssue("2026-10-15", "2026-10-18", now).toISOString(),
    verificationDeadline("2026-10-15").toISOString(),
  );
});

test("issue · a link re-sent after the deadline is not born expired", () => {
  // The owner rejects a blurred ID the evening before arrival. The standard
  // deadline went by yesterday, so reusing it would hand the guest a link the
  // submit route refuses on sight — the guest would be locked out of fixing
  // the very thing they were just asked to fix.
  const now = new Date("2026-10-14T12:00:00Z");
  const issued = deadlineForIssue("2026-10-15", "2026-10-18", now);

  assert.ok(issued.getTime() > now.getTime(), "the re-issued deadline is already past");
  assert.equal(
    issued.getTime(),
    now.getTime() + RESEND_GRACE_HOURS * 3600_000,
    "the grace window is not the one the constant declares",
  );
});

test("issue · the grace window never runs past check-out", () => {
  // A stay that ends in three hours does not get a twelve-hour window: there
  // is nothing left to verify a guest for once they have gone.
  const now = new Date("2026-10-18T02:30:00Z"); // 08:00 IST on the 18th
  const issued = deadlineForIssue("2026-10-15", "2026-10-18", now);
  assert.equal(issued.toISOString(), new Date(`2026-10-18T${CHECK_OUT_LOCAL}`).toISOString());
});

test("submit · a guest's upload waits for management's Verify, it is never auto-verified", () => {
  // 13 Dec 2026: a photo of a bed went up through the guest link and read as
  // verified, because every completed upload was. Only a person's check counts.
  const submit = ONBOARDING_REPO_TS.slice(
    ONBOARDING_REPO_TS.indexOf("export async function submitGuestOnboarding"),
    ONBOARDING_REPO_TS.indexOf("export async function listAdminGuestStays"),
  );

  assert.doesNotMatch(submit, /status: "verified"/, "a guest's upload is marked verified without anyone looking");
  assert.doesNotMatch(submit, /verifiedBy: VERIFIED_ON_UPLOAD/, "a guest's upload is still auto-verified");
  assert.match(submit, /status: "submitted"/, "a guest's upload does not wait for management");
});

test("mail · emailed and WhatsApp chat IDs are held for the check, never auto-verified", () => {
  const stack = ONBOARDING_REPO_TS.slice(ONBOARDING_REPO_TS.indexOf("const fromEmail = input.uploadedBy.startsWith(\"email:\")"));
  assert.match(stack, /const fromChat = input\.uploadedBy\.startsWith\("whatsapp:"\)/, "chat IDs are not told apart");
  assert.match(stack, /\?\? \(fromEmail \|\| fromChat \? "nobody has opened them yet\." : null\)/, "emailed or chat IDs can still be auto-verified");
});

test("readiness · uploaded in time and waiting on management is not a missed deadline", () => {
  assert.equal(
    readinessOf({
      onboardingStatus: "submitted",
      verificationDeadline: verificationDeadline("2026-09-17"),
      documents: { count: 2, submitted: 2, verified: 0, rejected: 0 },
      now: new Date("2026-09-16T12:00:00Z"), // after the deadline
    }),
    "documents_submitted",
  );
});

test("submit · a resubmission supersedes the documents that were rejected", () => {
  // Readiness asks that EVERY live document be verified. Leaving the rejected
  // ones live would mean a guest who did exactly as asked could never reach
  // ready, no matter how many times they uploaded.
  const submit = ONBOARDING_REPO_TS.slice(
    ONBOARDING_REPO_TS.indexOf("export async function submitGuestOnboarding"),
  );
  const softDelete = submit.indexOf('eq(guestDocuments.status, "rejected")');
  const insert = submit.indexOf("tx.insert(guestDocuments)");

  assert.ok(softDelete > -1, "rejected documents are not superseded on resubmission");
  assert.ok(insert > -1, "the new documents are not inserted");
  assert.ok(softDelete < insert, "the old documents are cleared after the new ones are added");
  assert.match(submit, /deletedAt: new Date\(\)/, "rejected documents are hard-deleted, not soft");
});

test("reject · un-verifies, records the reason, and reopens the stay", () => {
  const reject = ONBOARDING_REPO_TS.slice(
    ONBOARDING_REPO_TS.indexOf("export async function rejectGuestDocuments"),
    ONBOARDING_REPO_TS.indexOf("export async function verifyGuestDocuments"),
  );

  assert.match(reject, /status: "rejected"/);
  assert.match(reject, /rejectionReason/, "a rejection with no reason tells the guest nothing");
  assert.match(reject, /status: "pending"/, "the onboarding row still reads as settled");
  assert.match(reject, /return \{ rejected: 0 \}/, "rejecting nothing reports success");
});

test("reject · the route refuses a booking with nothing to reject", () => {
  const route = ONBOARDING_ROUTES_TS.slice(
    ONBOARDING_ROUTES_TS.indexOf('router.post("/admin/guest-stays/:bookingId/reject"'),
  ).slice(0, 1500);

  assert.match(route, /requireAdmin/, "the reject route is not behind the admin session");
  assert.match(route, /res\.status\(409\)/, "rejecting nothing is reported as a success");
});

test("documents · the owner can read them without minting a management link", () => {
  // Before this, the only way to look at a guest's ID was to issue a bearer
  // token meant for someone else and open it yourself.
  assert.match(
    ONBOARDING_ROUTES_TS,
    /router\.get\("\/admin\/guest-stays\/:bookingId\/documents", requireAdmin/,
    "there is no admin-side document list",
  );

  const file = ONBOARDING_ROUTES_TS.slice(
    ONBOARDING_ROUTES_TS.indexOf('/documents/:documentId/file"'),
  ).slice(0, 1600);

  assert.match(file, /requireAdmin/, "the document bytes are not behind the admin session");
  assert.match(file, /no-store/, "a government ID is served cacheable");
  assert.match(
    file,
    /eq\(guestDocuments\.bookingId, bookingId\)|getAdminDocument\(bookingId, documentId\)/,
    "a document id alone opens a document, without its booking",
  );
});

test("documents · the list does not ship the file bytes", () => {
  const list = ONBOARDING_REPO_TS.slice(
    ONBOARDING_REPO_TS.indexOf("export async function listAdminDocuments"),
    ONBOARDING_REPO_TS.indexOf("export async function getAdminDocument"),
  );
  assert.ok(list.length > 0, "listAdminDocuments is gone");
  assert.ok(!list.includes("fileData"), "the document list carries every scan as base64");
});

test("console · the owner can open each document and reject in place", () => {
  assert.match(ADMIN_GUESTS_TSX, /button-view-documents-/, "no way to view the documents");
  assert.match(ADMIN_GUESTS_TSX, /link-open-document-/, "no way to open a single document");
  assert.match(ADMIN_GUESTS_TSX, /button-reject-resend-/, "no way to reject and ask again");
  assert.match(
    ADMIN_GUESTS_TSX,
    /input-reject-reason-/,
    "a rejection cannot be explained to the guest",
  );
});

test("console · rejection happens before the new link is sent", () => {
  const flow = ADMIN_GUESTS_TSX.slice(
    ADMIN_GUESTS_TSX.indexOf("const rejectAndResend"),
  ).slice(0, 1800);

  const reject = flow.indexOf("rejectDocuments.mutateAsync");
  // The new link is minted by the onboarding route, then sent with the reason.
  const resend = flow.indexOf("/onboarding`");

  assert.ok(reject > -1 && resend > -1, "the reject-and-resend flow is gone");
  assert.ok(
    reject < resend,
    "the link goes out while the old documents still read as verified",
  );
});

test("console · an automatic verification is labelled as one", () => {
  // A caretaker reading "Verified" on a document nobody opened is exactly the
  // wrong thing to be confident about at the front door.
  assert.match(
    ADMIN_GUESTS_TSX,
    /VERIFIED_ON_UPLOAD = 'auto:on-upload'/,
    "the console cannot tell an automatic verification from a human one",
  );
  assert.match(
    ADMIN_GUESTS_TSX,
    /not yet opened by anyone/,
    "an unopened document is presented as though someone had checked it",
  );
});

test("MakeMyTrip stays: the ID deadline is check-in time, since their number arrives 24 hours before", () => {
  // Noon IST on check-in day.
  assert.equal(verificationDeadline("2026-12-24", "makeMyTrip").toISOString(), "2026-12-24T06:30:00.000Z");
  // Every other channel keeps 48 hours before check-in.
  assert.equal(verificationDeadline("2026-12-24", "bookingCom").toISOString(), "2026-12-22T06:30:00.000Z");
  assert.equal(verificationDeadline("2026-12-24").toISOString(), "2026-12-22T06:30:00.000Z");
  // Number revealed the day before: a link issued then is still inside the deadline.
  const dayBefore = new Date("2026-12-23T07:00:00.000Z");
  assert.equal(deadlineForIssue("2026-12-24", "2026-12-26", dayBefore, "makeMyTrip").toISOString(), "2026-12-24T06:30:00.000Z");
  // The same moment on another channel is past the standard deadline, so it gets the grace window.
  assert.equal(deadlineForIssue("2026-12-24", "2026-12-26", dayBefore, "bookingCom").toISOString(), "2026-12-23T19:00:00.000Z");
});
