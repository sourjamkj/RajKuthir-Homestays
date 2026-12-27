import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { claimOutcome, reusableReference, deskInvite, deskLink, deskWelcome, handoffTokenIn, newHandoffToken, DESK_WA_DIGITS, HANDOFF_TTL_DAYS } from "./collab-handoff-rules.ts";
import { composeReply, COLLAB_INTRO } from "./ig-bridge-rules.ts";

describe("moving an accepted creator to the WhatsApp booking desk", () => {
  it("uses the booking desk number, never the host's own", () => {
    assert.equal(DESK_WA_DIGITS, "918420113934");
    const link = deskLink(newHandoffToken(), "@potherpanchali_");
    assert.ok(link.startsWith("https://wa.me/918420113934?text="));
    assert.doesNotMatch(link, /6290399165/);
  });

  it("the reference is random and the prefilled message carries it back", () => {
    const a = newHandoffToken();
    assert.equal(a.length, 16);
    assert.notEqual(a, newHandoffToken());
    const typed = decodeURIComponent(deskLink(a, "@potherpanchali_").split("?text=")[1]!);
    assert.equal(typed, `Hello Raj Kuthir, this is @potherpanchali_ for my creator stay. Ref RKC-${a}`);
    assert.equal(handoffTokenIn(typed), a);
    assert.equal(handoffTokenIn("Ref RKC-short"), null);
    assert.equal(handoffTokenIn("hi"), null);
  });

  it("Instagram's link filter keeps the desk link whole", () => {
    const link = deskLink("abcdefghijklmnop", "@pother.panchali_");
    const sent = composeReply(`Wonderful!\n\n${deskInvite(link)}`, true, COLLAB_INTRO).join("\n");
    assert.ok(sent.includes(link));
  });

  it("only the first number may claim a reference, and only while it is fresh", () => {
    const now = new Date("2027-01-10T10:00:00Z");
    const fresh = new Date("2027-01-05T10:00:00Z");
    assert.equal(claimOutcome({ phone: null, createdAt: fresh }, "919000000001", now), "claimed");
    assert.equal(claimOutcome({ phone: "919000000001", createdAt: fresh }, "919000000001", now), "already_yours");
    assert.equal(claimOutcome({ phone: "919000000001", createdAt: fresh }, "919000000002", now), "taken");
    const old = new Date(now.getTime() - (HANDOFF_TTL_DAYS + 1) * 86_400_000);
    assert.equal(claimOutcome({ phone: null, createdAt: old }, "919000000001", now), "expired");
  });

  it("the desk's welcome has no links and says what comes next", () => {
    const waiting = deskWelcome({ handle: "@potherpanchali_", nights: 2, guests: 4, codeFollows: false });
    assert.equal(
      waiting,
      "Hi @potherpanchali_, welcome to the Raj Kuthir booking desk! We have your creator stay from Instagram: 2 nights, any number of guests. Sourja is reviewing it now, and your booking code will come here in this chat. Sourja now has your number too and can call you to talk it through.",
    );
    assert.doesNotMatch(waiting, /https?:|\.casa/);
    assert.match(deskWelcome({ handle: null, nights: null, guests: null, codeFollows: true }), /Your booking code and the booking steps are in the next message/);
  });

  it("gives each accepted deal its own reference, so a returning creator never gets a dead link", () => {
    const now = new Date("2027-03-01T10:00:00Z");
    const recent = { token: "AAAAAAAAAAAAAAAA", createdAt: new Date("2027-02-20T10:00:00Z") };
    const old = { token: "BBBBBBBBBBBBBBBB", createdAt: new Date(now.getTime() - (HANDOFF_TTL_DAYS + 1) * 86_400_000) };
    // A new acceptance (a second deal later) always gets a fresh reference, even if the old one is still fresh.
    assert.equal(reusableReference(recent, true, now), null);
    // The link given again for the same deal (a call request after accepting) reuses it while it is fresh...
    assert.equal(reusableReference(recent, false, now), recent.token);
    // ...but not once it has lapsed, so the link handed out after 30 days still works.
    assert.equal(reusableReference(old, false, now), null);
    assert.equal(reusableReference(null, false, now), null);
    // A fresh reference is claimable; the lapsed one would have been ignored.
    assert.equal(claimOutcome({ phone: null, createdAt: now }, "919800000000", now), "claimed");
    assert.equal(claimOutcome({ phone: null, createdAt: old.createdAt }, "919800000000", now), "expired");
  });
});
