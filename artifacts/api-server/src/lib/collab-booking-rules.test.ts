import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collabBookingSteps, houseTime, COLLAB_BOOK_URL } from "./collab-booking-rules.ts";
import { formatApprovedCollabOffer } from "./collab-rules.ts";
import { splitMessage } from "./ig-rules.ts";
import { composeReply } from "./ig-bridge-rules.ts";

const base = { code: "RK-GDCR-98VS", free: true, minNights: 2, maxNights: null, maxGuests: 4, weekdaysOnly: true, stayFrom: "2027-01-03", stayTo: "2027-02-26" };

describe("collab booking steps", () => {
  it("has every step, with the site's own times, deposit and link", () => {
    const s = collabBookingSteps({ ...base, channel: "instagram" });
    for (const part of [
      `Open ${COLLAB_BOOK_URL}`,
      "Pick 2 nights from Sunday to Thursday, between 2027-01-03 and 2027-02-26",
      "Enter your code RK-GDCR-98VS at checkout and the stay becomes complimentary, for up to 4 guests",
      "refundable ₹2,500 security deposit online before check-in",
      "Each guest uploads their ID",
      "Check-in is from 12 noon and check-out is by 11 AM",
      "The code works once, and dates are confirmed only when you book",
    ]) assert.ok(s.includes(part), part);
  });

  it("keeps WhatsApp free of links", () => {
    const s = collabBookingSteps({ ...base, channel: "whatsapp" });
    assert.doesNotMatch(s, /https?:|rajkuthirhomestays\.casa/);
    assert.match(s, /Rates, then Book online/);
  });

  it("reads the house hours", () => {
    assert.equal(houseTime("12:00:00+05:30"), "12 noon");
    assert.equal(houseTime("11:00:00+05:30"), "11 AM");
    assert.equal(houseTime("15:00:00+05:30"), "3 PM");
  });

  it("the code message carries the steps and the Reel ask, and splits into whole paragraphs", () => {
    const msg = formatApprovedCollabOffer({
      channel: "instagram", handle: "@mechfoodie", couponCode: "RK-GDCR-98VS", proposedKind: "free", proposedValue: 0,
      minNights: 2, maxNights: 2, maxGuests: 4, allowPets: true, weekdaysOnly: true, stayFrom: "2027-01-03", stayTo: "2027-02-26",
      expiresOn: "2027-02-28", deliverablesNote: null,
    });
    assert.ok(msg.includes("How to book:"));
    assert.ok(msg.includes("showing in your Reel how you booked on our website with the code"));
    const pieces = splitMessage(msg);
    assert.ok(pieces.every((p) => Buffer.byteLength(p) <= 1000));
    assert.ok(pieces.some((p) => p.startsWith("How to book:") && p.includes("The code works once")), "the steps stay in one message");
  });

  it("Instagram's link filter keeps the booking link", () => {
    const pieces = composeReply(collabBookingSteps({ ...base, channel: "instagram" }), false);
    assert.ok(pieces.join("\n").includes(COLLAB_BOOK_URL));
  });
});
