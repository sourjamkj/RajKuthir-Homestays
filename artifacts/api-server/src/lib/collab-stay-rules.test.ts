import { test } from "node:test";
import assert from "node:assert/strict";

import { cafePhone, collabMessagesOn, collabWelcomeAt, deliverablesParam, postsList, postsNote, dueDateOf, firstDeliverablesReminder, isOwnerAlertStep, nextDeliverablesStep, reminderPosts } from "./collab-stay-rules.ts";
import { buildTemplate } from "./whatsapp-templates.ts";
import type { Booking } from "@workspace/db";

const ist = (s: string) => new Date(`${s}+05:30`);

test("collab messages stay off until COLLAB_MESSAGES=on", () => {
  assert.equal(collabMessagesOn({}), false);
  assert.equal(collabMessagesOn({ COLLAB_MESSAGES: " ON " }), true);
});

test("check-in notes queued for the 12 noon check-in; posts due 7 days after check-out", () => {
  assert.equal(collabWelcomeAt("2027-01-18").getTime(), ist("2027-01-18T12:00:00").getTime());
  assert.equal(dueDateOf("2027-01-20"), "2027-01-27");
});

test("post notes: day before check-in, check-out day, day 5, day 7, then the day-8 owner alert, then nothing", () => {
  const [cin, out] = ["2027-01-18", "2027-01-20"];
  const first = firstDeliverablesReminder(cin, out, ist("2027-01-01T09:00:00"));
  assert.equal(first.getTime(), ist("2027-01-17T10:00:00").getTime());
  const steps = [first];
  for (let next = nextDeliverablesStep(cin, out, first); next; next = nextDeliverablesStep(cin, out, next)) steps.push(next);
  assert.deepEqual(steps.map((d) => d.getTime()), ["2027-01-17T10", "2027-01-20T10", "2027-01-25T11", "2027-01-27T11", "2027-01-28T11"].map((t) => ist(`${t}:00:00`).getTime()));
  assert.equal(isOwnerAlertStep(out, steps[3]!), false);
  assert.equal(isOwnerAlertStep(out, steps[4]!), true);
  // Booked on check-out day: the pre-arrival note is long gone, so the check-out one is next.
  assert.equal(firstDeliverablesReminder(cin, out, ist("2027-01-20T09:00:00")).getTime(), steps[1]!.getTime());
});

test("only the note before the stay asks the guest to confirm", () => {
  assert.match(reminderPosts("1 Reel", "2027-01-18", ist("2027-01-17T10:00:00")), /^1 Reel \(please reply to confirm/);
  assert.equal(reminderPosts("1 Reel", "2027-01-18", ist("2027-01-20T10:00:00")), "1 Reel");
  assert.equal(reminderPosts("1 Reel", "2027-01-18", ist("2027-01-17T12:00:00"), true), "1 Reel", "already sent once");
});

test("deliverables go in as one line; the standard list when the code has none", () => {
  assert.equal(deliverablesParam("1 Reel;\n 1 carousel"), "1 Reel; 1 carousel");
  assert.match(deliverablesParam(null), /1 collab Reel; 1 carousel/);
});

test("Cafe Soi number: COLLAB_CAFE_PHONE, else the website's café number", () => {
  assert.equal(cafePhone({}), "+91 98308 36670");
  assert.equal(cafePhone({ COLLAB_CAFE_PHONE: "+91 90000 00000" }), "+91 90000 00000");
});

test("templates carry no line breaks in parameters (Meta refuses them)", () => {
  const booking = { guestName: "Roshni Das", checkIn: "2027-01-18", checkOut: "2027-01-20", reference: "RK-18JAN-TEST1", guests: 3 } as unknown as Booking;
  for (const kind of ["collab_welcome", "collab_deliverables", "collab_cafe_dinner"] as const) {
    const spec = buildTemplate(kind, booking, "1 Reel; 1 carousel");
    assert.ok(spec.params.every((p) => !p.includes("\n")), kind);
    assert.ok(spec.preview.length > 50, kind);
  }
  assert.match(buildTemplate("collab_welcome", booking).preview, /your check-in at Raj Kuthir Homestays – Sobuj Potro is complete\. Your collab booking includes dinner at Cafe Soi on our campus for everyone in the booking/);
  assert.match(buildTemplate("collab_deliverables", booking, "1 Reel").preview, /the posts agreed for your booking are 1 Reel, due by 27 Jan 2027/);
  assert.match(buildTemplate("collab_cafe_dinner", booking).preview, /Roshni Das, staying 18 Jan 2027 to 20 Jan 2027 \(ref RK-18JAN-TEST1\)\. One dinner for all 3 guests/);
});

test("a code without the dinner: the check-in note has the posts and no dinner", () => {
  const booking = { guestName: "Roshni Das", checkIn: "2027-01-18", checkOut: "2027-01-20", reference: "RK-18JAN-TEST1", guests: 8 } as unknown as Booking;
  const spec = buildTemplate("collab_welcome", booking, "1 Reel; 1 carousel", false);
  assert.equal(spec.name, "rk_collab_deliverables"); // approved, same three parameters
  assert.deepEqual(spec.params, buildTemplate("collab_welcome", booking, "1 Reel; 1 carousel").params);
  assert.doesNotMatch(spec.preview, /dinner|cafe/i);
  assert.match(spec.preview, /the posts agreed for your booking are 1 Reel; 1 carousel, due by 27 Jan 2027/);
});

test("the agreed posts: console lines in, one list out", () => {
  assert.equal(postsNote(" • 1 Reel\n\n- 1 carousel; 5+ Stories "), "1 Reel; 1 carousel; 5+ Stories");
  assert.equal(postsNote("  \n"), null);
  assert.deepEqual(postsList("1 Reel; 1 carousel"), ["1 Reel", "1 carousel"]);
  assert.ok(postsList(null).length > 1, "no list on the code: the standard one");
});
