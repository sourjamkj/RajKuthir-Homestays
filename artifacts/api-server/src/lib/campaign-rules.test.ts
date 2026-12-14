import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FIRST_NAME,
  campaignAudience,
  firstName,
  inSendingHours,
  paramsFor,
  parseCampaignInput,
  placeholderCount,
  renderBody,
  type AudienceContact,
} from "./campaign-rules.ts";

const base: AudienceContact = {
  phone: "9000000001",
  name: "Riya Sen",
  marketingOptOut: false,
  marketingConsentAt: "2026-12-14T10:00:00Z",
  marketingConsentSource: "owner",
  category: "past_guest",
  bookingSources: ["direct"],
};

test("only guests with a recorded yes, no OTA booking and not staff are in the audience", () => {
  const a = campaignAudience([
    base,
    { ...base, phone: "9000000002", marketingOptOut: true, marketingConsentSource: "whatsapp_stop" },
    { ...base, phone: "9000000003", marketingConsentAt: null },
    { ...base, phone: "9000000004", bookingSources: ["direct", "airbnb"] },
    { ...base, phone: "9000000005", category: "caretaker" },
    { ...base, phone: "9000000001" },
  ]);
  assert.deepEqual(a.recipients, [{ phone: "9000000001", firstName: "Riya" }]);
  assert.deepEqual(a.left, { noRecordedYes: 1, optedOut: 1, ota: 1, staff: 1 });
});

test("first name falls back to 'there'", () => {
  assert.equal(firstName("  Arpita Sarkar "), "Arpita");
  assert.equal(firstName(null), "there");
  assert.equal(firstName("9"), "there");
});

test("the blanks in the body must all be filled", () => {
  assert.equal(placeholderCount("Hi {{1}}, {{2}} off till {{3}}"), 3);
  const ok = parseCampaignInput({ name: "Poush Mela", templateName: "rk_offer_poush", body: "Hi {{1}}, {{2}} off", params: [FIRST_NAME, "10%"] });
  assert.equal(ok.ok, true);
  const short = parseCampaignInput({ name: "x", templateName: "rk_offer", body: "Hi {{1}}, {{2}} off", params: [FIRST_NAME] });
  assert.equal(short.ok, false);
  const badName = parseCampaignInput({ name: "x", templateName: "RK Offer", body: "Hi", params: [] });
  assert.equal(badName.ok, false);
});

test("each guest gets their own first name in the message", () => {
  const params = paramsFor([FIRST_NAME, "10%"], "Riya");
  assert.deepEqual(params, ["Riya", "10%"]);
  assert.equal(renderBody("Hi {{1}}, {{2}} off", params), "Hi Riya, 10% off");
});

test("offers go out only from 9 am to 9 pm India time", () => {
  assert.equal(inSendingHours(new Date("2026-12-14T03:29:00Z")), false); // 8:59 am IST
  assert.equal(inSendingHours(new Date("2026-12-14T03:30:00Z")), true); // 9:00 am IST
  assert.equal(inSendingHours(new Date("2026-12-14T15:29:00Z")), true); // 8:59 pm IST
  assert.equal(inSendingHours(new Date("2026-12-14T15:30:00Z")), false); // 9:00 pm IST
});
