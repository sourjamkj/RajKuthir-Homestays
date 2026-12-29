import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  collabAskHandle,
  collabAskInsights,
  collabAwaitingOwner,
  collabHandOff,
  collabNegotiateStep,
  initialCollabEntry,
  adoptHostOffer,
  buildProposalInput,
  latestHostOffer,
  alreadySent,
  asksForCall,
  collabCallAnswer,
  acceptanceRecorded,
  COLLAB_CALL_LATER,
  instagramHandle,
  settledByCode,
  reopenedAfterExpiry,
  codeHeld,
  type CollabEntry,
} from "./collab-negotiation-rules.ts";
import { deskHandover, deskLink, deskWelcome } from "./collab-handoff-rules.ts";
import { creatorDatesReply } from "./collab-dates-rules.ts";
import { formatApprovedCollabOffer } from "./collab-rules.ts";
import type { IgEvent } from "./ig-rules.ts";
import type { IgMediaAnalysis } from "./ig-multimodal-rules.ts";

const baseEvent = (text: string): IgEvent => ({
  mid: "m_1",
  igsid: "12345",
  direction: "in",
  msgType: "text",
  text,
  timestampMs: 1_700_000_000_000,
});

describe("collab-negotiation-rules", () => {
  it("collabAskInsights formats cleanly when handle is empty", () => {
    const msg = collabAskInsights("");
    assert.ok(!msg.includes("Thanks, ."));
    assert.ok(msg.startsWith("Thanks."));
  });

  it("asks for handle when starting fresh", () => {
    const entry = initialCollabEntry("12345", "instagram");
    const res = collabNegotiateStep(entry, [baseEvent("Hi there")], null);
    assert.equal(res.next.state, "asking_handle");
    assert.ok(res.reply?.includes("Instagram handle"));
  });

  it("moves to asking_insights when handle is provided", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "asking_handle";
    entry.creatorHandle = "@creator_one";
    const res = collabNegotiateStep(entry, [baseEvent("Hi there")], null);
    assert.equal(res.next.state, "asking_insights");
    assert.equal(res.next.creatorHandle, "@creator_one");
    assert.ok(res.reply?.includes("Insights"));
  });

  it("sends the creator to the owner once handle and insights are both present (no dates asked)", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "asking_insights";
    entry.creatorHandle = "@creator_one";
    entry.insightsSummary = "45K followers";
    const res = collabNegotiateStep(entry, [baseEvent("Hi")], {
      summary: "45K followers, 12K avg views",
      handle: "@creator_one",
      followers: 45000,
      avgViews: 12000,
      contentTheme: "travel",
      mentionsStay: true,
    });
    assert.equal(res.submitProposal, true);
    assert.equal(res.reply, null);
    assert.equal(res.next.creatorHandle, "@creator_one");
    assert.equal(res.next.followers, 45000);
  });

  it("submits to the owner when the media analysis brings the handle with the insights", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "asking_handle";
    entry.insightsSummary = "45K followers";
    const res = collabNegotiateStep(entry, [baseEvent("Hi")], {
      summary: "45K followers, 12K avg views",
      handle: "@creator_one",
      followers: 45000,
      avgViews: 12000,
      contentTheme: "travel",
      mentionsStay: true,
    });
    assert.equal(res.submitProposal, true);
    assert.equal(res.reply, null);
  });

  it("asks for handle when already asking_insights but only gets insights", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "asking_insights";
    entry.insightsSummary = "45K followers";
    const res = collabNegotiateStep(entry, [baseEvent("image")], null);
    assert.equal(res.next.state, "asking_handle");
    assert.ok(res.reply?.includes("@handle"));
  });

  it("returns null reply when already awaiting_owner_approval", () => {
    const entry = initialCollabEntry("12345", "instagram");
    entry.state = "awaiting_owner_approval";
    entry.creatorHandle = "@creator_one";
    const res = collabNegotiateStep(entry, [baseEvent("Hi")], null);
    assert.equal(res.next.state, "awaiting_owner_approval");
    assert.equal(res.reply, null);
    assert.equal(res.submitProposal, false);
  });

  it("collabAskHandle asks for handle and insights", () => {
    const msg = collabAskHandle("instagram");
    assert.ok(msg.includes("Instagram handle"));
    assert.ok(msg.includes("Insights"));
  });

  it("collabAskInsights asks for insights with handle", () => {
    const msg = collabAskInsights("@creator_one");
    assert.ok(msg.includes("@creator_one"));
    assert.ok(msg.includes("Insights"));
  });

  it("sends legacy mid-negotiation chats straight to the owner", () => {
    for (const state of ["negotiating_dates", "negotiating_rate"] as const) {
      const entry = initialCollabEntry("12345", "instagram");
      entry.state = state;
      entry.creatorHandle = "@creator_one";
      entry.insightsSummary = "45K followers";
      const res = collabNegotiateStep(entry, [baseEvent("12 to 14 Jan, 2 people")], null);
      assert.equal(res.submitProposal, true, state);
      assert.equal(res.reply, null, state);
    }
  });

  it("asks for insights when only the handle arrives in text", () => {
    const entry = initialCollabEntry("12345", "instagram");
    const res = collabNegotiateStep(entry, [baseEvent("my handle is @travel_with_rk")], null);
    assert.equal(res.submitProposal, false);
    assert.equal(res.next.state, "asking_insights");
    assert.ok(res.reply?.includes("Insights"));
  });

  it("never asks a creator about dates, budgets, discounts or prices", () => {
    const leaks = /\b(dates?|budget|discount|rates?|price|per night|percentage|hold)\b|₹|total|advance/i;
    const replies = [
      collabAskHandle("instagram"),
      collabAskHandle("whatsapp"),
      collabAskInsights("@creator_one"),
      collabAwaitingOwner("@creator_one"),
      collabHandOff("@creator_one"),
    ];
    const entry = initialCollabEntry("12345", "instagram");
    for (const state of ["asking_handle", "asking_insights", "negotiating_dates", "negotiating_rate"] as const) {
      for (const text of ["Hi, collab?", "@creator_one", "45K followers 12K avg views", "15 Dec to 17 Dec"]) {
        const r = collabNegotiateStep({ ...entry, state }, [baseEvent(text)], null).reply;
        if (r) replies.push(r);
      }
    }
    for (const r of replies) assert.ok(!leaks.test(r), r);
  });

  it("owner hand-over lines read cleanly without a handle", () => {
    assert.ok(collabAwaitingOwner("").startsWith("Thanks. "));
    assert.ok(collabHandOff("").startsWith("Thanks. "));
  });
});

describe("host's own offer typed in the chat", () => {
  const ev = (direction: "in" | "echo", text: string, atMs: number, sentBy: string | null = null): IgEvent => ({
    mid: `m${atMs}`, igsid: "1", direction, msgType: "text", text, timestampMs: atMs, sentBy,
  });
  const offerText = "Our offer: a complimentary 2-night weeknight stay at our villa, for up to 4 guests.";

  it("reads nights and guests from the host's echo, never from Hermes's own", () => {
    assert.deepEqual(latestHostOffer([ev("in", "collab?", 1), ev("echo", offerText, 2)]), { nights: 2, guests: 4, atMs: 2 });
    assert.equal(latestHostOffer([ev("echo", offerText, 2, "hermes")]), null);
    assert.equal(latestHostOffer([ev("echo", "Our collaboration includes 1 Night Hosted Stay for 2", 2)]), null);
    assert.equal(latestHostOffer([ev("echo", "we can host you for 1 complimentary weeknight", 3)])?.nights, 1);
  });

  it("reopens a parked chat only for an offer typed after it was parked", () => {
    const parked: CollabEntry = { ...initialCollabEntry("1", "instagram"), state: "awaiting_owner_approval", updatedAt: new Date(1000).toISOString() };
    assert.equal(adoptHostOffer(parked, { nights: 2, guests: 4, atMs: 500 }, null, 4), null);
    const next = adoptHostOffer(parked, { nights: 2, guests: null, atMs: 2000 }, "@ani", 3);
    assert.equal(next?.state, "offered");
    assert.equal(next?.proposedNights, 2);
    assert.equal(next?.proposedParty, 3);
    assert.equal(next?.creatorHandle, "@ani");
    assert.ok(next?.insightsSummary);
  });

  it("leaves a live offer or a deal alone, and picks up a fresh chat whatever the time", () => {
    for (const state of ["offered", "proposed", "approved"] as const) {
      assert.equal(adoptHostOffer({ ...initialCollabEntry("1", "instagram"), state }, { nights: 2, guests: 4, atMs: Date.now() + 1e6 }, null, 4), null);
    }
    assert.equal(adoptHostOffer(initialCollabEntry("1", "instagram"), { nights: 2, guests: 4, atMs: 0 }, null, 4)?.state, "offered");
  });

  it("an accept after the host's offer goes to the Approve card", () => {
    const entry = adoptHostOffer(initialCollabEntry("1", "instagram"), { nights: 2, guests: 4, atMs: 0 }, "@ani", 4)!;
    const step = collabNegotiateStep(entry, [ev("in", "Yes, works for me", 5)], null, {
      offerMode: true,
      ceilings: { maxPercent: 15, maxFreeNights: 2, minNightlyInr: 0, minNights: 2, maxGuests: 4, weekdaysOnly: true, allowPeak: false, expiresDays: 30 } as never,
      peaks: [],
      todayIso: "2026-12-23",
    });
    assert.equal(step.submitProposal, true);
    assert.ok(buildProposalInput(step.next, { maxPercent: 15, maxFreeNights: 2, minNightlyInr: 0, minNights: 2, maxGuests: 4, weekdaysOnly: true, allowPeak: false, expiresDays: 30 }));
  });
});

describe("a first-message collab request (@potherpanchali_, 25 Dec 2026)", () => {
  it("without the account (WhatsApp) gets the handle question, with no booking greeting or dates line", () => {
    const events = ["Hi.", "Can we collaborate", "!?"].map((t, i) => ({ ...baseEvent(t), mid: `m${i}`, timestampMs: i }));
    const step = collabNegotiateStep(initialCollabEntry("1", "instagram"), events, null, {
      offerMode: true,
      ceilings: { maxPercent: 15, maxFreeNights: 2, minNightlyInr: 0, minNights: 2, maxGuests: 4, weekdaysOnly: true, allowPeak: false, expiresDays: 30 } as never,
      peaks: [],
      todayIso: "2026-12-25",
      publicStats: null,
    } as never);
    assert.equal(step.next.state, "asking_handle");
    assert.ok(step.reply);
    assert.match(step.reply!, /handle/i);
    assert.doesNotMatch(step.reply!, /dates|number of guests|quote|availability/i);
  });
});

describe("@potherpanchali_ on Instagram, 25-27 Dec 2026: the account is the handle", () => {
  const offerOff = { offerMode: false, ceilings: {} as never, peaks: [], todayIso: "2026-12-27", publicStats: null } as never;
  const handle = instagramHandle("potherpanchali_");
  const at = (text: string | null, i: number, direction: "in" | "echo" = "in"): IgEvent => ({ ...baseEvent(text ?? ""), text, direction, mid: `m${i}`, timestampMs: i });

  it("reads the account as the handle", () => {
    assert.equal(instagramHandle("PotherPanchali_"), "@potherpanchali_");
    assert.equal(instagramHandle("@x.y"), "@x.y");
    assert.equal(instagramHandle(null), null);
  });

  it("first reply asks only for Insights, never the handle", () => {
    const entry = { ...initialCollabEntry("1156603586993669", "instagram"), creatorHandle: handle };
    const step = collabNegotiateStep(entry, ["Hi.", "Can we collaborate", "!?"].map((t, i) => at(t, i)), null, offerOff);
    assert.equal(step.next.state, "asking_insights");
    assert.match(step.reply!, /Insights/);
    assert.doesNotMatch(step.reply!, /handle|dates|quote|availability/i);
  });

  it("the Insights screenshots complete the submission with no handle question", () => {
    const entry = { ...initialCollabEntry("1156603586993669", "instagram"), creatorHandle: handle, state: "asking_insights" as const };
    const insights: IgMediaAnalysis = {
      handle: null, followers: null, avgViews: 2_805_812, contentTheme: "insights", mentionsStay: false, summary: "30-day views 2,805,812", raw: null,
    } as IgMediaAnalysis;
    const step = collabNegotiateStep(entry, [at("image", 10)], insights, offerOff);
    assert.equal(step.submitProposal, true);
    assert.equal(step.next.creatorHandle, "@potherpanchali_");
    assert.equal(step.reply, null);
  });

  it("spots their ask for a number or a call", () => {
    assert.equal(asksForCall("You can share your number so that we can talk over a phone call.\nThanks."), true);
    assert.equal(asksForCall("Can we talk on a call?"), true);
    assert.equal(asksForCall("Shared my Instagram insights"), false);
    assert.equal(asksForCall("And i would like in January...and number of head will be 4 to 5 max."), false);
  });

  it("before the terms are agreed, a call ask gets no number and the negotiation goes on", () => {
    const next = "Thanks, @potherpanchali_. Could you also share a screenshot of your Instagram Insights for the last 30 days? Our host will review and get back to you.";
    const text = collabCallAnswer(next, false, "");
    assert.ok(text.startsWith(COLLAB_CALL_LATER));
    assert.ok(text.includes(next));
    assert.doesNotMatch(text, /\d{5}/);
    assert.doesNotMatch(collabCallAnswer(null, false, ""), /\d{5}/);
  });

  it("continued to an accepted offer, the call ask gets the handover with the number", () => {
    const ceilings = { maxPercent: 15, maxFreeNights: 2, minNightlyInr: 0, minNights: 2, maxGuests: 4, weekdaysOnly: true, allowPeak: false, expiresDays: 30 } as never;
    const offerOn = { offerMode: true, ceilings, peaks: [], todayIso: "2026-12-27", publicStats: null } as never;
    const strong: IgMediaAnalysis = {
      handle: null, followers: 120_000, avgViews: 90_000, contentTheme: "travel", mentionsStay: false, summary: "30-day views 2,805,812", raw: null,
    } as IgMediaAnalysis;
    const asking = { ...initialCollabEntry("1156603586993669", "instagram"), creatorHandle: handle, state: "asking_insights" as const };
    const offered = collabNegotiateStep(asking, [at("image", 10)], strong, offerOn);
    assert.equal(offered.next.state, "offered");
    assert.ok(offered.reply);

    const askText = "Sounds good, we'd love to come in January. You can share your number so that we can talk over a phone call.";
    assert.equal(asksForCall(askText), true);
    const accepted = collabNegotiateStep(offered.next, [at(offered.reply, 11, "echo"), at(askText, 12)], null, offerOn);
    assert.equal(accepted.submitProposal, true, "the acceptance in the same message as the call ask still counts");
    assert.ok(accepted.reply!.includes("How to book:"), "the acceptance carries the booking steps");
    const handover = collabCallAnswer(accepted.reply, true, deskHandover(deskLink("abcdefghijklmnop", "@potherpanchali_")), "How to book:\n• steps");
    assert.equal(handover.split("How to book:").length, 2, "the steps appear once");
    assert.match(handover, /Our host, Sourja, will take it from here\. Tap this link to continue on WhatsApp with our booking desk/);
    assert.match(handover, /https:\/\/wa\.me\/918420113934\?text=/);
    assert.doesNotMatch(handover, /62903/, "the host's own number stays private");
    assert.equal(acceptanceRecorded(["accepted"]), true, "the acceptance this turn is logged before the call answer");
  });

  it("the handle line Hermes sent four times would now be held back after the first", () => {
    const line = "Thanks for sharing your Insights! Could you also share your Instagram @handle so our host can review?";
    const events = [at("image", 1), at(line, 2, "echo"), at("image", 3)];
    assert.equal(alreadySent(events, line), true);
    assert.equal(alreadySent(events.slice(0, 1), line), false);
  });
});

describe("a call ask is settled only on a recorded acceptance", () => {
  it("an Insights-only chat at the host's card (offer switch off) gets no number", () => {
    // Handle and Insights reached awaiting_owner_approval with no offer made: nothing was accepted, nothing logged.
    assert.equal(acceptanceRecorded([]), false);
    assert.doesNotMatch(collabCallAnswer(null, acceptanceRecorded([]), "x"), /62903/);
  });
  it("a legacy row from the old rate negotiation gets no number", () => {
    assert.equal(acceptanceRecorded(["countered", "to_host"]), false);
  });
  it("a creator who said yes to an offer is settled", () => {
    assert.equal(acceptanceRecorded(["countered", "accepted"]), true);
  });
});

describe("a creator who already has a code stays settled (@potherpanchali_, 27 Dec)", () => {
  const ev = (direction: "in" | "echo", text: string, atMs: number, sentBy: string | null = null): IgEvent => ({
    mid: `m${atMs}`, igsid: "1", direction, msgType: "text", text, timestampMs: atMs, sentBy,
  });
  // Parked on the Approve card at 8:01 PM; Sourja approved at 10:35 PM and the site sent the code.
  const parked: CollabEntry = { ...initialCollabEntry("1", "instagram"), state: "awaiting_owner_approval", creatorHandle: "@potherpanchali_", proposedNights: 2, updatedAt: new Date(1000).toISOString() };
  const codeMessage = formatApprovedCollabOffer({
    channel: "instagram", handle: "@potherpanchali_", couponCode: "RK-ZBX5-ZRY1", proposedKind: "free", proposedValue: 0,
    minNights: 2, maxNights: 2, maxGuests: 4, allowPets: true, weekdaysOnly: true, stayFrom: null, stayTo: null, expiresOn: "2027-01-26", deliverablesNote: null,
  });
  const events = [ev("echo", codeMessage, 2000, "owner"), ev("in", "Ok", 3000)];

  it("the code message itself reads like a host offer, which is what reopened the chat before", () => {
    const offer = latestHostOffer(events);
    assert.ok(offer);
    assert.equal(adoptHostOffer(parked, offer!, null, 4)?.state, "offered");
  });

  it('replying "Ok" after the code: no new card, no new code, no "code coming" message', () => {
    const settled = settledByCode(parked, true);
    assert.equal(settled?.state, "approved");
    assert.equal(adoptHostOffer(settled!, latestHostOffer(events)!, null, 4), null);
    const step = collabNegotiateStep(settled!, events, null, { offerMode: true, ceilings: { minNights: 2, maxNights: 3, maxGuests: 4, weekdaysOnly: true } as never, peaks: [], todayIso: "2026-12-27", publicStats: null });
    assert.equal(step.submitProposal, false);
    assert.equal(step.reply, null);
    // No code yet, or already settled or with the host: nothing changes.
    assert.equal(settledByCode(parked, false), null);
    assert.equal(settledByCode({ ...parked, state: "approved" }, true), null);
    assert.equal(settledByCode({ ...parked, state: "handed_off" }, true), null);
  });

  it("dates and the desk welcome name the code they have, never a code still to come", () => {
    const cal = { taken: [], peaks: [], held: [] };
    const dates = creatorDatesReply({ nights: 2, asked: null, todayIso: "2026-12-27", cal, code: "RK-ZBX5-ZRY1" }).reply;
    assert.ok(dates.includes("with your code RK-ZBX5-ZRY1"));
    assert.doesNotMatch(dates, /sends your booking code|code will come/);
    const welcome = deskWelcome({ handle: "@potherpanchali_", nights: 2, guests: null, codeFollows: false, codeSent: "RK-ZBX5-ZRY1" });
    assert.ok(welcome.includes("Your booking code is RK-ZBX5-ZRY1"));
    assert.doesNotMatch(welcome, /code will come|reviewing/);
    // Before any code, the old wording stands.
    assert.match(creatorDatesReply({ nights: 2, asked: null, todayIso: "2026-12-27", cal }).reply, /sends your booking code/);
  });

  it("a new card waits until the earlier code has expired (owner, 27 Dec)", () => {
    // Unexpired code: the reply settles the chat and nothing new is offered.
    const settled = settledByCode(parked, true)!;
    assert.equal(reopenedAfterExpiry(settled, true), null);
    const held = collabNegotiateStep(settled, [...events, ev("in", "Can we do another collab?", 4000)], null, { offerMode: true, ceilings: { minNights: 2, maxNights: 3, maxGuests: 4, weekdaysOnly: true } as never, peaks: [], todayIso: "2026-12-27", publicStats: null });
    assert.equal(held.submitProposal, false);
    assert.equal(held.reply, null);
    // Expired code: the chat starts afresh, keeping who they are, so a new offer and card can follow.
    assert.equal(settledByCode(settled, false), null);
    const fresh = reopenedAfterExpiry(settled, false);
    assert.equal(fresh?.state, "asking_handle");
    assert.equal(fresh?.creatorHandle, "@potherpanchali_");
    assert.equal(fresh?.proposedNights, null);
    // A host offer typed after that is picked up again, which is what leads to a new Approve card.
    assert.equal(adoptHostOffer(fresh!, { nights: 2, guests: null, atMs: Date.now() + 1000 }, null, 4)?.state, "offered");
    // A chat that isn't settled is left alone.
    assert.equal(reopenedAfterExpiry(parked, false), null);
  });

  it("only a switched-on code inside its use-by date holds back a new card", () => {
    assert.equal(codeHeld({ active: true, expiresOn: "2027-01-26" }, "2026-12-28"), true);
    assert.equal(codeHeld({ active: true, expiresOn: "2027-01-26" }, "2027-01-26"), true, "valid through its use-by day");
    assert.equal(codeHeld({ active: true, expiresOn: "2027-01-26" }, "2027-01-27"), false);
    assert.equal(codeHeld({ active: true, expiresOn: null }, "2030-01-01"), true);
    // Switched off by Sourja: the creator is free for a new card, like an expired code.
    assert.equal(codeHeld({ active: false, expiresOn: "2027-01-26" }, "2026-12-28"), false);
    assert.equal(codeHeld({ active: false, expiresOn: null }, "2026-12-28"), false);
    // While a code is held the old card can't make a second one; once it's off, the chat reopens.
    const settled = settledByCode(parked, codeHeld({ active: true, expiresOn: "2027-01-26" }, "2026-12-28"))!;
    assert.equal(settled.state, "approved");
    assert.equal(reopenedAfterExpiry(settled, codeHeld({ active: false, expiresOn: "2027-01-26" }, "2026-12-28"))?.state, "asking_handle");
  });
});

