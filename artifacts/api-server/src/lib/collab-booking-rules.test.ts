import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BOOKING_REEL_DELIVERABLE, bookButtonBody, collabBookingSteps, plainDate, collabCodeIn, draftNeedsBookingSteps, houseTime, needsBookButton, COLLAB_BOOK_URL, WA_BOOK_LINE } from "./collab-booking-rules.ts";
import { COLLAB_INTRO, MAX_PIECES } from "./ig-bridge-rules.ts";
import { deliverablesNote, formatHostingOffer } from "./collab-cmo-rules.ts";
import { collabCallAnswer, collabCallLater } from "./collab-negotiation-rules.ts";
import { creatorDatesReply } from "./collab-dates-rules.ts";
import { deskHandover, deskLink } from "./collab-handoff-rules.ts";
import { formatApprovedCollabOffer } from "./collab-rules.ts";
import { splitMessage } from "./ig-rules.ts";
import { composeReply } from "./ig-bridge-rules.ts";

const base = { code: "RK-GDCR-98VS", free: true, minNights: 2, maxNights: null, maxGuests: 4, weekdaysOnly: true, stayFrom: "2027-01-03", stayTo: "2027-02-26" };

describe("collab booking steps", () => {
  it("has every step, with the site's own times, deposit and link", () => {
    const s = collabBookingSteps({ ...base, channel: "instagram" });
    for (const part of [
      `Open ${COLLAB_BOOK_URL}`,
      "Pick 2 nights from Sunday to Thursday, outside peak dates, checking in from 3 January and out by 26 February",
      "Enter your code RK-GDCR-98VS at checkout and the stay becomes complimentary, for any number of guests",
      "refundable ₹2,500 security deposit online before check-in",
      "Each guest uploads their ID",
      "Check-in is from 12 noon and check-out is by 11 AM",
      "The code works once, and dates are confirmed only when you book",
    ]) assert.ok(s.includes(part), part);
  });

  it("on WhatsApp points to the booking page button that every sender adds", () => {
    const s = collabBookingSteps({ ...base, channel: "whatsapp", code: "RK-AB12-CD34" });
    // The site's rule: guests get buttons, not raw links in the text.
    assert.doesNotMatch(s, /https?:|rajkuthirhomestays\.casa/);
    assert.ok(s.includes(WA_BOOK_LINE));
    assert.ok(needsBookButton(s));
    assert.ok(!needsBookButton(collabBookingSteps({ ...base, channel: "instagram" })));
    assert.equal(bookButtonBody("RK-AB12-CD34"), "Book your stay on our website and enter RK-AB12-CD34 at checkout.");
    assert.ok(bookButtonBody("RK-AB12-CD34").length <= 1024);
    assert.match(COLLAB_BOOK_URL, /^https:\/\/rajkuthirhomestays\.casa\/rates#rates-book-online$/);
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
    assert.ok(msg.includes(BOOKING_REEL_DELIVERABLE));
    const pieces = splitMessage(msg);
    assert.ok(pieces.every((p) => Buffer.byteLength(p) <= 1000));
    assert.ok(pieces.some((p) => p.includes("How to book:") && p.includes("The code works once")), "the steps stay in one message");
  });

  it("Instagram's link filter keeps the booking link", () => {
    const pieces = composeReply(collabBookingSteps({ ...base, channel: "instagram" }), false);
    assert.ok(pieces.join("\n").includes(COLLAB_BOOK_URL));
  });
});

describe("the longest collab messages fit Instagram's pieces without losing their end", () => {
  const steps = collabBookingSteps({ ...base, code: null, channel: "instagram", stayFrom: null, stayTo: null });
  const handover = deskHandover(deskLink("abcdefghijklmnop", "@potherpanchali_"));
  const offer = formatHostingOffer("@potherpanchali_", { nights: 2, guests: 4 });
  const acceptance =
    "Wonderful, @potherpanchali_! We're so glad to have you. Our host Sourja will confirm your 2-night weeknight stay and send your booking code shortly. " +
    "If you have weeknight dates in mind, share them here and we'll check them.\n\n" + steps;
  const cal = { taken: [{ startDate: "2026-12-26", endDate: "2026-12-31" }], peaks: [{ startDate: "2026-12-31", endDate: "2027-01-02", label: "New Year" }], held: [] };
  const dates = creatorDatesReply({ nights: 2, asked: { from: "2026-12-28", to: "2026-12-30" }, todayIso: "2026-12-27", cal }).reply + "\n\n" + steps;
  const longest = {
    "call ask with the offer": collabCallLater(offer),
    "acceptance, steps and handover": collabCallAnswer(acceptance, true, handover),
    "dates, steps and handover": collabCallAnswer(dates, true, handover, steps),
  };
  for (const [name, text] of Object.entries(longest)) {
    it(name, () => {
      const pieces = composeReply(text, true, COLLAB_INTRO);
      assert.ok(pieces.length <= MAX_PIECES, `${name}: ${pieces.length} pieces`);
      const sent = pieces.join("\n\n");
      const lastLine = text.trim().split("\n").pop()!;
      assert.ok(sent.includes(lastLine), `${name} keeps its last line`);
    });
  }
});

describe("Ryan's collab drafts get the booking steps", () => {
  it("adds them to a draft that names a code or makes an offer in a creator chat", () => {
    assert.equal(collabCodeIn("Your code: RK-GDCR-98VS"), "RK-GDCR-98VS");
    assert.equal(draftNeedsBookingSteps("Hi Ani, your code is RK-GDCR-98VS", false), true);
    assert.equal(draftNeedsBookingSteps("We'd love to host you for a complimentary 2-night stay", true), true);
  });
  it("leaves alone a draft that has them, a plain guest reply, or a guest asking about free parking", () => {
    assert.equal(draftNeedsBookingSteps("RK-GDCR-98VS\n\nHow to book:\n• ...", false), false);
    assert.equal(draftNeedsBookingSteps("Check-in is from 12 noon.", true), false);
    assert.equal(draftNeedsBookingSteps("Parking is free and inside the gate.", false), false);
  });
});

describe("the approved-code message reads plainly", () => {
  // Ani's real code: stays checking in from 3 January, out by 1 March, book by 28 February, 2 nights exactly.
  const ani = {
    handle: "@mechfoodie", couponCode: "RK-GDCR-98VS", proposedKind: "free" as const, proposedValue: 0,
    minNights: 2, maxNights: 2, maxGuests: 4, allowPets: true, weekdaysOnly: true,
    stayFrom: "2027-01-03", stayTo: "2027-03-01", expiresOn: "2027-02-28", deliverablesNote: null,
  };

  it("writes dates in words", () => {
    assert.equal(plainDate("2027-01-03"), "3 January");
    assert.equal(plainDate("2027-03-01"), "1 March");
    assert.equal(plainDate("2026-12-31"), "31 December");
  });

  for (const channel of ["instagram", "whatsapp"] as const) {
    it(`on ${channel}: each limit once, no ISO dates, the nights the code allows`, () => {
      const msg = formatApprovedCollabOffer({ ...ani, channel });
      assert.doesNotMatch(msg, /\d{4}-\d{2}-\d{2}/);
      assert.doesNotMatch(msg, /valid until|2\+ nights/);
      // One stay window and one last day to book, each said once.
      assert.equal(msg.split("out by 1 March").length - 1, 1);
      assert.equal(msg.split("Book by 28 February").length - 1, 1);
      assert.ok(msg.includes("Pick 2 nights"));
      assert.ok(msg.includes("Your booking code: RK-GDCR-98VS"));
      // The agreed deliverables, one per line, from the shared list.
      assert.ok(msg.includes("What we agreed in return:\n• 1 Reel of your stay as a collab post with @rajkuthirhomestays"));
      assert.ok(msg.endsWith("Team Raj Kuthir Homestays – Sobuj Potro"));
    });
  }

  it("a code with no top limit says so, and matches the offer's deliverables", () => {
    const msg = formatApprovedCollabOffer({ ...ani, channel: "whatsapp", maxNights: null, deliverablesNote: deliverablesNote(true) });
    assert.ok(msg.includes("Pick 2 or more nights"));
    assert.ok(msg.includes("• 2 Reels of your stay as collab posts with @rajkuthirhomestays"));
  });

  it("fits Instagram's three messages without losing its last line", () => {
    const pieces = composeReply(formatApprovedCollabOffer({ ...ani, channel: "instagram" }), false);
    assert.ok(pieces.length <= MAX_PIECES);
    assert.ok(pieces.join("\n").endsWith("Team Raj Kuthir Homestays – Sobuj Potro"));
  });
});

