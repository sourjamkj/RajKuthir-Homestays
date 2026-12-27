import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assessCreator,
  creatorAnalysis,
  classifyCreatorReply,
  cmoDecide,
  deliverablesNote,
  extractStayDates,
  formatHostingOffer,
  openingOffer,
  parsePublicStats,
  publicStatsFailure,
  summarizeNegotiations,
  touchesPeak,
  MAX_ROUNDS,
  type CmoState,
} from "./collab-cmo-rules.ts";
import { DEFAULT_COLLAB_CEILINGS, type CollabCeilings } from "./owner-settings-rules.ts";
import { collabNegotiateStep, initialCollabEntry, type CollabStepOptions } from "./collab-negotiation-rules.ts";
import type { IgEvent } from "./ig-rules.ts";

const PEAKS = [
  { startDate: "2026-12-22", endDate: "2027-01-01", name: "Poush Mela + New Year" },
  { startDate: "2027-03-19", endDate: "2027-03-22", name: "Basanta Utsav" },
];
const TODAY = "2026-12-13";
const CEIL3: CollabCeilings = { ...DEFAULT_COLLAB_CEILINGS, maxFreeNights: 3, minNights: 2 };

const ev = (text: string): IgEvent => ({ mid: "m", igsid: "1", direction: "in", msgType: "text", text, timestampMs: 1 });
const state = (over: Partial<CmoState> = {}): CmoState => ({
  handle: "@trailsofbengal",
  tier: "standard",
  offer: { nights: 2, guests: 4 },
  rounds: 0,
  cashAsks: 0,
  ...over,
});

const publicStats = (business_discovery: object) => parsePublicStats({ business_discovery })!;
const reel = (view_count: number, like_count: number, caption = "") => ({ view_count, like_count, comments_count: 10, caption });

describe("assessCreator", () => {
  it("rates a big travel creator strong and a tiny account too small", () => {
    assert.equal(assessCreator({ followers: 80_000, avgViews: 30_000, contentTheme: "travel", mentionsStay: true }).tier, "strong");
    assert.equal(assessCreator({ followers: 15_000, avgViews: 6_000, contentTheme: "food", mentionsStay: false }).tier, "standard");
    assert.equal(assessCreator({ followers: 900, avgViews: 120, contentTheme: null, mentionsStay: false }).tier, "too_small");
    assert.equal(assessCreator({ followers: null, avgViews: null, contentTheme: null, mentionsStay: false }).tier, "too_small");
  });

  it("flags Insights that disagree with the public profile", () => {
    const a = assessCreator({ followers: 60_000, avgViews: 20_000, contentTheme: "travel", mentionsStay: false, publicStats: publicStats({ followers_count: 8_000 }) });
    assert.equal(a.statsMismatch, true);
  });
});

describe("openingOffer", () => {
  it("gives strong creators the ceiling and others one night less, never below the minimum stay", () => {
    assert.deepEqual(openingOffer("strong", CEIL3), { nights: 3, guests: 4 });
    assert.deepEqual(openingOffer("standard", CEIL3), { nights: 2, guests: 4 });
    assert.deepEqual(openingOffer("small", DEFAULT_COLLAB_CEILINGS), { nights: 2, guests: 4 });
    assert.equal(openingOffer("too_small", CEIL3), null);
    assert.equal(openingOffer("strong", { ...CEIL3, maxFreeNights: 1 }), null);
  });
});

describe("formatHostingOffer", () => {
  const msg = formatHostingOffer("@trailsofbengal", { nights: 2, guests: 4 });
  it("lists our needs as bullets and states the deposit, weeknights and cafe", () => {
    assert.ok(msg.includes("• 1 Reel"));
    assert.ok(msg.includes("hosting, not paid fees"));
    assert.ok(msg.includes("• 1 carousel post"));
    assert.ok(msg.includes("Story highlight"));
    assert.ok(msg.includes("₹2,500 security deposit"));
    assert.ok(/weeknight/i.test(msg));
    assert.ok(msg.includes("Cafe Soi"));
    // The only link is the booking page, which the Instagram link filter keeps.
    assert.deepEqual(msg.match(/https?:\/\/\S+/g), ["https://rajkuthirhomestays.casa/rates#rates-book-online"]);
  });
  it("carries the booking steps and asks the Reel to show the booking", () => {
    for (const s of ["How to book:", "Enter the code our host sends you at checkout", "security deposit online before check-in", "uploads their ID", "from 12 noon", "by 11 AM", "The code works once"]) {
      assert.ok(msg.includes(s), s);
    }
    assert.ok(msg.includes("Show in your Reel how you booked on our website with the code"));
  });
  it("never offers cash or promises meals", () => {
    assert.ok(!/\b(fee|payment|paid stay|meals included|free food)\b/i.test(msg));
  });
});

describe("extractStayDates / touchesPeak", () => {
  it("reads ranges and single dates and rolls past months to next year", () => {
    assert.deepEqual(extractStayDates("can we do 12 to 14 Jan?", TODAY), { from: "2027-01-12", to: "2027-01-14" });
    assert.deepEqual(extractStayDates("24th Dec works", TODAY), { from: "2026-12-24", to: null });
    assert.deepEqual(extractStayDates("30 Dec - 2 Jan", TODAY), { from: "2026-12-30", to: "2027-01-02" });
    assert.equal(extractStayDates("next month sometime", TODAY), null);
  });
  it("spots peak overlap", () => {
    assert.equal(touchesPeak("2026-12-30", "2027-01-02", PEAKS), true);
    assert.equal(touchesPeak("2027-01-12", "2027-01-14", PEAKS), false);
  });
});

describe("classifyCreatorReply", () => {
  const c = (t: string) => classifyCreatorReply(t, PEAKS, TODAY).kind;
  it("reads the common answers", () => {
    assert.equal(c("Yes, sounds good!"), "accept");
    assert.equal(c("Not interested, thanks"), "decline");
    assert.equal(c("My charges are 15k per reel"), "cash");
    assert.equal(c("We'd need paid collab only"), "cash");
    assert.equal(c("Could we do 3 nights instead?"), "more_nights");
    assert.equal(c("Will meals be included?"), "food");
    assert.equal(c("Can we come for Poush Mela?"), "peak_dates");
    assert.equal(c("How about 30 Dec to 1 Jan"), "peak_dates");
    assert.equal(c("12 to 14 Jan"), "dates");
    assert.equal(c("hmm let me think about my schedule"), "other");
    assert.equal(c("Yes but can we do 3 nights?"), "more_nights");
    assert.equal(c("Yes, 2 nights works for me"), "accept");
  });
});

describe("cmoDecide", () => {
  it("accepts and keeps the offer", () => {
    const d = cmoDecide(state(), { kind: "accept" }, CEIL3);
    assert.equal(d.outcome, "accepted");
    assert.ok(d.reply?.includes("Sourja will confirm"));
  });

  it("answers a first fee ask with the low-budget and later-phase lines, then hands a second to the host", () => {
    const first = cmoDecide(state(), { kind: "cash" }, CEIL3);
    assert.equal(first.outcome, "held");
    assert.ok(first.reply?.includes("hosting only, not paid fees"));
    assert.ok(first.reply?.includes("later phase"));
    assert.ok(!/\bwill (pay|book you|hire)\b|guarantee/i.test(first.reply ?? ""));
    const second = cmoDecide(state({ cashAsks: 1, rounds: 1 }), { kind: "cash" }, CEIL3);
    assert.equal(second.outcome, "to_host");
  });

  it("concedes one night up to the ceiling for an earning creator, then holds", () => {
    const d = cmoDecide(state(), { kind: "more_nights", nights: 4 }, CEIL3);
    assert.equal(d.outcome, "countered");
    assert.equal(d.offer.nights, 3);
    assert.ok(d.reply?.includes("one more Reel"));
    const again = cmoDecide(state({ offer: { nights: 3, guests: 4 }, rounds: 1 }), { kind: "more_nights", nights: 4 }, CEIL3);
    assert.equal(again.outcome, "to_host");
  });

  it("holds for a small creator instead of conceding", () => {
    const d = cmoDecide(state({ tier: "small" }), { kind: "more_nights", nights: 3 }, CEIL3);
    assert.equal(d.outcome, "held");
    assert.equal(d.offer.nights, 2);
  });

  it("steers peak-date asks to weeknights and meal asks to the cafe", () => {
    const peak = cmoDecide(state(), { kind: "peak_dates" }, CEIL3);
    assert.equal(peak.outcome, "held");
    assert.ok(/weeknight/i.test(peak.reply ?? ""));
    const food = cmoDecide(state(), { kind: "food" }, CEIL3);
    assert.ok(food.reply?.includes("Cafe Soi"));
  });

  it("hands to the host after the round limit or an unclear reply", () => {
    assert.equal(cmoDecide(state({ rounds: MAX_ROUNDS }), { kind: "food" }, CEIL3).outcome, "to_host");
    assert.equal(cmoDecide(state(), { kind: "other" }, CEIL3).outcome, "to_host");
  });

  it("closes a decline warmly", () => {
    const d = cmoDecide(state(), { kind: "decline" }, CEIL3);
    assert.equal(d.outcome, "declined");
  });
});

describe("deliverablesNote", () => {
  it("fits the 300-character card field and adds the Reel for an extra night", () => {
    assert.ok(deliverablesNote().length <= 300);
    assert.ok(deliverablesNote(true).startsWith("2 collab Reels"));
  });
});

describe("parsePublicStats", () => {
  it("takes medians, so one viral Reel doesn't set the figure", () => {
    const s = publicStats({ followers_count: 42_000, follows_count: 300, media: { data: [reel(1_000, 100), reel(3_000, 300), reel(900_000, 9_000)] } });
    assert.equal(s.followers, 42_000);
    assert.equal(s.following, 300);
    assert.equal(s.views, 3_000);
    assert.equal(s.likes, 300);
    assert.equal(s.per100Views, 10.333333333333334);
  });
  it("leaves hidden likes out instead of reading them as 0", () => {
    const s = publicStats({ media: { data: [reel(1_000, 200), { view_count: 5_000, comments_count: 10 }, { view_count: 5_000, comments_count: 10 }] } });
    assert.equal(s.likes, 200);
    assert.equal(s.likesHidden, 2);
  });
  it("sets ad-like captions apart from the rest", () => {
    const s = publicStats({ media: { data: [reel(100_000, 9, "Morning in Birbhum"), reel(80_000, 9), reel(4_000, 9, "Stay here! Use code X10 #ad"), reel(3_000, 9, "In collaboration with a cafe")] } });
    assert.deepEqual([s.promoPosts, s.promoViews, s.regularViews], [2, 3_500, 90_000]);
  });
  it("is null when Meta sent no numbers", () => {
    assert.equal(parsePublicStats({ error: { message: "x" } }), null);
    assert.equal(parsePublicStats({ business_discovery: { id: "1" } }), null);
  });
});

describe("publicStatsFailure", () => {
  it("says what stopped the lookup, never Meta's own text", () => {
    const say = (code: number, error_subcode?: number) => publicStatsFailure(400, { error: { code, error_subcode, message: "SECRET" } });
    assert.match(say(110, 2207013), /no business or creator account/);
    assert.match(say(190), /needs a new one/);
    assert.match(say(10), /instagram_manage_insights/);
    assert.match(say(4), /limit/);
    assert.match(say(100), /code 100/);
    assert.match(publicStatsFailure(502, null), /HTTP 502/);
    assert.doesNotMatch([10, 100, 190].map((c) => say(c)).join(), /SECRET/);
  });
});

describe("collabNegotiateStep in offer mode", () => {
  const opts: CollabStepOptions = { offerMode: true, ceilings: CEIL3, peaks: PEAKS, todayIso: TODAY, publicStats: null };
  const media = { summary: "48K followers, 15K avg views, travel reels", handle: "@trailsofbengal", followers: 48_000, avgViews: 15_000, contentTheme: "travel", mentionsStay: true };

  it("makes the opening offer once handle and Insights are in", () => {
    const res = collabNegotiateStep(initialCollabEntry("1", "instagram"), [ev("here are my insights")], media, opts);
    assert.equal(res.next.state, "offered");
    assert.equal(res.next.proposedKind, "free");
    assert.ok((res.next.proposedNights ?? 0) >= CEIL3.minNights);
    assert.ok(res.reply?.includes("Our offer"));
    assert.equal(res.submitProposal, false);
  });

  it("sends an accepted offer to the owner and keeps a peak ask in negotiation", () => {
    const offered = collabNegotiateStep(initialCollabEntry("1", "instagram"), [ev("insights")], media, opts).next;
    const yes = collabNegotiateStep(offered, [ev("Yes, works for me")], null, opts);
    assert.equal(yes.submitProposal, true);
    const peak = collabNegotiateStep(offered, [ev("Can we come 24 Dec to 26 Dec?")], null, opts);
    assert.equal(peak.next.state, "offered");
    assert.equal(peak.submitProposal, false);
    assert.equal(peak.next.proposedCheckIn, null);
  });

  it("hands a too-small account to the host without an offer", () => {
    const res = collabNegotiateStep(
      initialCollabEntry("1", "instagram"),
      [ev("insights")],
      { ...media, followers: 600, avgViews: 80, contentTheme: "text_only", mentionsStay: false },
      opts,
    );
    assert.equal(res.next.state, "handed_off");
    assert.equal(res.handToHost, true);
  });

  it("keeps the old owner-first flow when offer mode is off", () => {
    const res = collabNegotiateStep(initialCollabEntry("1", "instagram"), [ev("insights")], media, { ...opts, offerMode: false });
    assert.equal(res.submitProposal, true);
    assert.equal(res.reply, null);
  });
});

describe("summarizeNegotiations", () => {
  const open = (tier: "strong" | "standard" | "small") => ({ tier, event: "opening" as const, outcome: "offered" as const, offeredNights: 2, rounds: 0 });
  it("stays quiet with too little data", () => {
    assert.deepEqual(summarizeNegotiations([open("standard")]).suggestions, []);
  });
  it("proposes naming the budget up front when fee asks dominate", () => {
    const rows = [
      ...Array.from({ length: 6 }, () => open("standard")),
      ...Array.from({ length: 4 }, () => ({ tier: "standard" as const, event: "cash" as const, outcome: "held" as const, offeredNights: 2, rounds: 1 })),
      { tier: "standard" as const, event: "food" as const, outcome: "held" as const, offeredNights: 2, rounds: 1 },
      { tier: "standard" as const, event: "accept" as const, outcome: "accepted" as const, offeredNights: 2, rounds: 1 },
    ];
    const s = summarizeNegotiations(rows);
    assert.equal(s.offers, 6);
    assert.equal(s.accepted, 1);
    assert.ok(s.suggestions.some((x) => x.includes("fee")));
  });
  it("suggests asking strong creators for more when they nearly always accept", () => {
    const rows = [
      ...Array.from({ length: 5 }, () => open("strong")),
      ...Array.from({ length: 5 }, () => ({ tier: "strong" as const, event: "accept" as const, outcome: "accepted" as const, offeredNights: 3, rounds: 0 })),
    ];
    assert.ok(summarizeNegotiations(rows).suggestions.some((x) => x.includes("ask them for a little more")));
  });
});

describe("creatorAnalysis", () => {
  it("reads a Kolkata food creator as reach more than bookings, with every line the owner asked for", () => {
    const text = creatorAnalysis({
      handle: "@mechfoodie",
      followers: 10_400,
      avgViews: 462_601,
      contentTheme: "insights_screenshot",
      mentionsStay: false,
      creator: { viewers30d: 281_184, interactions30d: 3_000, nonFollowerPct: 80, topCity: "Kolkata", following: 7_500, niche: "Kolkata food reviews" },
    });
    assert.match(text, /^Profile analysis: @mechfoodie/);
    assert.match(text, /Audience: top city Kolkata, our main weekend market/);
    assert.match(text, /Reach: 10,400 followers; 4,62,601 views and 2,81,184 viewers in 30 days; 80% of views from non-followers/);
    assert.match(text, /Engagement: 3,000 interactions on 4,62,601 views \(0\.6%\), weak/);
    assert.match(text, /Content: Kolkata food reviews; no stays or trips seen/);
    assert.match(text, /Following: follows 7,500 against 10,400 followers, which can mean follow-for-follow growth/);
    assert.match(text, /Verdict: .*expect views more than bookings.*Kolkata market/);
    assert.match(text, /Ask for: a Reel that pairs Cafe Soi meals/);
  });

  it("says what was not shown instead of guessing", () => {
    const text = creatorAnalysis({ handle: "@x", followers: null, avgViews: null, contentTheme: null, mentionsStay: false });
    assert.match(text, /top city not shown/);
    assert.match(text, /followers not shown/);
    assert.match(text, /Engagement: not shown/);
    assert.doesNotMatch(text, /Following:/);
  });

  it("shows Meta's figures, promo posts against the rest, and the gain", () => {
    const data = [...Array.from({ length: 8 }, () => reel(100_000, 13_000, "Village stay trip")), reel(4_000, 100, "#ad"), reel(4_000, 100, "#ad")];
    const text = creatorAnalysis({
      handle: "@x", followers: null, avgViews: 2_805_812, contentTheme: null, mentionsStay: false,
      publicStats: publicStats({ followers_count: 50_000, follows_count: 100, media: { data } }),
    });
    assert.match(text, /Reach: 50,000 followers; 28,05,812 views in 30 days/);
    assert.match(text, /Engagement: 1,00,000 views on a typical Reel \(10 read\), 13,000 likes, 10 comments; 13\.0 likes and comments per 100 views, good \(Meta, last 10 posts\)\./);
    assert.match(text, /Promo posts: 2 of the last 10 captions read like an ad \(a guess from the wording\); 4,000 views on those Reels against 1,00,000 on the rest/);
    assert.match(text, /You gain: a collab Reel that may reach about 4,000 to 1,00,000 views/);
    assert.match(text, /already features stays or trips/);
    assert.ok(text.length < 1500, "fits the trace's analysis limit");
  });

  it("never reads hidden likes as low engagement", () => {
    const text = creatorAnalysis({
      handle: "@x", followers: null, avgViews: null, contentTheme: null, mentionsStay: false,
      publicStats: publicStats({ followers_count: 9_000, media: { data: [{ view_count: 20_000, comments_count: 40 }] } }),
    });
    assert.match(text, /likes hidden by the creator on 1 of 1 posts, which is a setting and not low engagement/);
    assert.doesNotMatch(text, /weak| 0 likes/);
  });

  it("says why Meta gave nothing", () => {
    const text = creatorAnalysis({ handle: "@x", followers: null, avgViews: null, contentTheme: null, mentionsStay: false, lookupReason: "Meta didn't answer in time" });
    assert.match(text, /Meta lookup: no figures\. Meta didn't answer in time\./);
  });
});
