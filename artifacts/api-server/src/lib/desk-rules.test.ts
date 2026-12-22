import { test } from "node:test";
import assert from "node:assert/strict";

import { buildDesk, dayName, matchesDeskFilter, phoneKey, type DeskInput } from "./desk-rules.ts";

const base: DeskInput = {
  today: "2026-12-21",
  now: "2026-12-21T11:00:00Z",
  guests: [],
  stays: [],
  chats: [],
  needsYou: [],
  staffPhones: [],
};

const guest = (over: Partial<DeskInput["guests"][number]>) => ({
  contactKey: "phone:9051000237",
  phone: "9051000237",
  whatsappPhone: "919051000237",
  igsid: null,
  igHandle: null,
  fullName: "Ritika Banerjee",
  category: "active_lead",
  sources: ["direct"],
  lastSeenAt: "2026-12-10T10:00:00Z",
  ...over,
});

test("phone keys are the last 10 digits", () => {
  assert.equal(phoneKey("+91 90510 00237"), "9051000237");
  assert.equal(phoneKey("919051000237"), "9051000237");
  assert.equal(phoneKey("12345"), null);
});

test("days read as today, tomorrow or a short date", () => {
  assert.equal(dayName("2026-12-21", "2026-12-21"), "today");
  assert.equal(dayName("2026-12-21", "2026-12-22"), "tomorrow");
  assert.match(dayName("2026-12-21", "2026-12-25"), /Fri.*25.*Dec/);
});

test("one person from the website, WhatsApp and a booking", () => {
  const view = buildDesk({
    ...base,
    guests: [guest({})],
    chats: [{ channel: "whatsapp", id: "919051000237", name: "Ritika", lastText: "Is parking free?", lastAt: "2026-12-21T09:00:00Z", fromGuest: true }],
    stays: [{ id: "b1", reference: "RK-24DEC-ABCDE", name: "Ritika B", phone: "+91 90510 00237", source: "direct", checkIn: "2026-12-24", checkOut: "2026-12-26", guests: 2, verifiedDocs: 2, depositPaid: false }],
  });
  assert.equal(view.people.length, 1);
  const p = view.people[0]!;
  assert.equal(p.name, "Ritika Banerjee");
  assert.equal(p.phone, "919051000237");
  assert.deepEqual(p.channels.sort(), ["Website", "WhatsApp"]);
  assert.equal(p.stage, "arriving");
  assert.equal(p.group, "now");
  assert.equal(p.waiting, true);
  assert.equal(p.line, "“Is parking free?”");
  assert.equal(p.stayId, "b1");
  assert.equal(view.movements.length, 1);
  assert.equal(view.movements[0]!.kind, "arriving");
});

test("a Needs you item leads the line and the list", () => {
  const view = buildDesk({
    ...base,
    guests: [guest({}), guest({ contactKey: "phone:9000000001", phone: "9000000001", whatsappPhone: null, fullName: "Arjun Sen", lastSeenAt: "2026-12-21T10:00:00Z" })],
    needsYou: [{ key: "f1", kind: "failed_message", phone: "919051000237", name: "Ritika", title: "Quote didn't reach WhatsApp", detail: "Resend it", due: "2026-12-21" }],
  });
  assert.equal(view.people[0]!.name, "Ritika Banerjee");
  assert.equal(view.people[0]!.tone, "bad");
  assert.equal(view.people[0]!.line, "Quote didn't reach WhatsApp. Resend it");
  assert.equal(view.people[1]!.group, "week");
  assert.equal(view.counts.needs_you, 1);
});

test("caretaker and management never appear as guests", () => {
  const view = buildDesk({
    ...base,
    staffPhones: ["919800000001"],
    guests: [guest({ category: "caretaker", contactKey: "c", phone: "9800000002" })],
    chats: [{ channel: "whatsapp", id: "919800000001", name: "Sushrita", lastText: "Room 2 is ready", lastAt: "2026-12-21T09:00:00Z", fromGuest: true }],
    stays: [{ id: "b9", reference: null, name: "Walk-in", phone: "9800000001", source: "manual", checkIn: "2026-12-21", checkOut: "2026-12-22", guests: 1, verifiedDocs: 0, depositPaid: false }],
    needsYou: [{ key: "n", kind: "deposit", phone: "919800000001", name: null, title: "Deposit", detail: null, due: "2026-12-21" }],
  });
  assert.equal(view.people.length, 0);
  assert.equal(view.movements.length, 0);
  assert.equal(view.loose.length, 0);
});

test("a new Instagram chat and a payment with no phone still show", () => {
  const view = buildDesk({
    ...base,
    chats: [{ channel: "instagram", id: "ig123", name: "tanvi.travels", lastText: "New Year?", lastAt: "2026-12-21T08:00:00Z", fromGuest: true }],
    needsYou: [{ key: "u1", kind: "unmatched_payment", phone: null, name: null, title: "₹2,500 with no booking", detail: null, due: "2026-12-21" }],
  });
  assert.equal(view.people[0]!.key, "ig:ig123");
  assert.equal(view.people[0]!.stage, "enquiry");
  assert.equal(view.loose.length, 1);
  assert.equal(view.counts.needs_you, 2);
});

test("coming and going: staying, leaving today and arriving this week", () => {
  const stay = (id: string, phone: string, checkIn: string, checkOut: string, depositPaid = true) => ({
    id, reference: null, name: `Guest ${id}`, phone, source: "airbnb", checkIn, checkOut, guests: 2, verifiedDocs: 2, depositPaid,
  });
  const view = buildDesk({
    ...base,
    stays: [
      stay("a", "9000000001", "2026-12-20", "2026-12-22"),
      stay("b", "9000000002", "2026-12-19", "2026-12-21"),
      stay("c", "9000000003", "2026-12-21", "2026-12-23", false),
      stay("d", "9000000004", "2027-01-05", "2027-01-06"),
    ],
  });
  const kinds = Object.fromEntries(view.movements.map((m) => [m.name, m.kind]));
  assert.deepEqual(kinds, { "Guest a": "staying", "Guest b": "leaving", "Guest c": "arriving" });
  const c = view.movements.find((m) => m.name === "Guest c")!;
  assert.equal(c.note, "Arrives today, deposit not paid");
  assert.equal(c.tone, "warn");
  assert.equal(view.counts.staying, 2);
  assert.equal(view.counts.arriving, 2);
  assert.equal(view.people.find((p) => p.name === "Guest d")!.stage, "arriving");
});

test("filters match stages", () => {
  const view = buildDesk({ ...base, guests: [guest({ category: "quoted_hold" })] });
  const p = view.people[0]!;
  assert.equal(matchesDeskFilter(p, "quoted"), true);
  assert.equal(matchesDeskFilter(p, "enquiries"), false);
  assert.equal(matchesDeskFilter(p, "all"), true);
});

test("Review pending: checked-out guests with no Google review, with where the ask stands", () => {
  const stay = (over: Partial<NonNullable<DeskInput["reviewStays"]>[number]>) => ({
    id: "s1", name: "Rajarshi Ghosh", phone: "+16476679586", checkOut: "2026-12-19",
    reviewed: false, askStatus: null, askSentAt: null, askDelivery: null, ...over,
  });
  const view = buildDesk({
    ...base,
    guests: [guest({ category: "past_guest" })],
    staffPhones: ["917872685558"],
    reviewStays: [
      stay({}),
      stay({ id: "s2", name: "Ritika Banerjee", phone: "9051000237", askStatus: "pending", askSentAt: "2026-12-20T12:30:00Z", askDelivery: "failed" }),
      stay({ id: "s3", name: "Reviewed Guest", phone: "9000000003", reviewed: true }),
      stay({ id: "s4", name: "Reviewed Guest", phone: "9000000003", checkOut: "2026-12-20" }),
      stay({ id: "s5", name: "Caretaker", phone: "7872685558" }),
    ],
  });
  const pending = view.people.filter((p) => matchesDeskFilter(p, "review_pending"));
  assert.deepEqual(pending.map((p) => p.name).sort(), ["Rajarshi Ghosh", "Ritika Banerjee"], "a guest reviewed on any stay and staff are left out");
  assert.equal(view.counts.review_pending, 2);
  assert.match(pending.find((p) => p.name === "Ritika Banerjee")!.review!, /review asked .*20.*Dec, not delivered/);
  assert.match(pending.find((p) => p.name === "Rajarshi Ghosh")!.review!, /Left .*19.*Dec · review not asked yet/);
  assert.equal(pending.filter((p) => p.name === "Ritika Banerjee").length, 1, "joined to the guest already on the desk");
});
