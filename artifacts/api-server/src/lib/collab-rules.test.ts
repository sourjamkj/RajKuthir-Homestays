import test from "node:test";
import assert from "node:assert/strict";
import {
  collabOfferExpired,
  GUEST_SAFE_COLLAB_ACK,
  formatApprovedCollabOffer,
  formatCollabTelegramCard,
  normaliseCreatorHandle,
  validateCollabProposal,
} from "./collab-rules.ts";
import { DEFAULT_COLLAB_CEILINGS } from "./owner-settings-rules.ts";

test("normaliseCreatorHandle cleans urls and @ prefixes", () => {
  assert.equal(normaliseCreatorHandle("https://instagram.com/Travel_Creator/?hl=en"), "@travel_creator");
  assert.equal(normaliseCreatorHandle("  @@bengal.diaries  "), "@bengal.diaries");
  assert.equal(normaliseCreatorHandle("invalid handle with spaces"), null);
});

test("validateCollabProposal enforces ceilings and blocks peak dates by default", () => {
  const base = {
    channel: "instagram" as const,
    senderId: "180000001",
    handle: "@foodie_kol",
    followers: 42000,
    avgViews: 18000,
    insightsSummary: "42k followers, 68% Kolkata audience",
    proposedKind: "percent" as const,
    proposedValue: 40,
    preferredCheckIn: "2027-01-12",
    preferredCheckOut: "2027-01-14",
    rationale: "Empty mid-week slot",
  };
  const ok = validateCollabProposal(base, DEFAULT_COLLAB_CEILINGS, [{ startDate: "2026-12-24", endDate: "2026-12-28" }], "2026-12-09");
  assert.ok(ok.ok);
  assert.equal(ok.value.weekdaysOnly, true);
  assert.equal(ok.value.expiresOn, "2027-01-08");

  const tooHigh = validateCollabProposal({ ...base, proposedValue: 80 }, DEFAULT_COLLAB_CEILINGS, [], "2026-12-09");
  assert.equal(tooHigh.ok, false);

  const onPeak = validateCollabProposal(
    { ...base, preferredCheckIn: "2026-12-25", preferredCheckOut: "2026-12-27" },
    DEFAULT_COLLAB_CEILINGS,
    [{ startDate: "2026-12-24", endDate: "2026-12-28" }],
    "2026-12-09",
  );
  assert.equal(onPeak.ok, false);
});

test("guest acknowledgement never leaks internal collab terms or coupon details", () => {
  assert.doesNotMatch(GUEST_SAFE_COLLAB_ACK, /\b(discount|ceiling|barter|free|percent|off-peak|coupon|RK-)\b/i);
});

test("formatCollabTelegramCard states zero leaked terms and formats empty windows", () => {
  const res = validateCollabProposal(
    {
      channel: "whatsapp",
      senderId: "919999999999",
      handle: "calcutta_frames",
      followers: 30000,
      insightsSummary: "30k followers, strong reels",
      proposedKind: "free",
      minNights: 2,
      maxNights: 2,
      rationale: "Tue–Thu gap next week",
    },
    DEFAULT_COLLAB_CEILINGS,
    [],
    "2026-12-09",
  );
  assert.ok(res.ok);
  const card = formatCollabTelegramCard(res.value, ["2026-12-15 → 2026-12-17"]);
  assert.match(card, /@calcutta_frames/);
  assert.match(card, /Complimentary stay/);
  assert.match(card, /Nothing has been shared with the creator yet/);
  assert.match(card, /2,500/);
});

test("formatApprovedCollabOffer states ₹2,500 deposit, code, and keeps WhatsApp free of raw links", () => {
  const waOffer = formatApprovedCollabOffer({
    channel: "whatsapp",
    handle: "@calcutta_frames",
    couponCode: "RK-ABCD-EFGH",
    proposedKind: "percent",
    proposedValue: 40,
    minNights: 2,
    maxNights: 3,
    maxGuests: 4,
    allowPets: true,
    weekdaysOnly: true,
    stayFrom: null,
    stayTo: null,
    expiresOn: "2027-01-08",
    deliverablesNote: "1 Reel + 3 Stories",
  });
  assert.match(waOffer, /RK-ABCD-EFGH/);
  assert.match(waOffer, /2,500/);
  assert.match(waOffer, /Paid Partnership/i);
  assert.doesNotMatch(waOffer, /https?:\/\/|www\.|rajkuthirhomestays\.casa/i);

  const igOffer = formatApprovedCollabOffer({
    channel: "instagram",
    handle: "@calcutta_frames",
    couponCode: "RK-ABCD-EFGH",
    proposedKind: "free",
    proposedValue: 0,
    minNights: 2,
    maxNights: 2,
    maxGuests: 2,
    allowPets: false,
    weekdaysOnly: true,
    stayFrom: null,
    stayTo: null,
    expiresOn: "2027-01-08",
    deliverablesNote: null,
  });
  assert.match(igOffer, /rajkuthirhomestays\.casa/);
  assert.match(igOffer, /\+91 84201 13934/);
  assert.match(igOffer, /2,500/);
});

test("an offer past its use-by date counts as expired", () => {
  assert.equal(collabOfferExpired("2026-12-10", "2026-12-14"), true);
  assert.equal(collabOfferExpired("2026-12-14", "2026-12-14"), false);
  assert.equal(collabOfferExpired("2026-12-20", "2026-12-14"), false);
  assert.equal(collabOfferExpired(null, "2026-12-14"), false);
});
