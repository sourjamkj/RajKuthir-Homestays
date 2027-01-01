import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCrmTemplateOptions,
  computeThreadFlags,
  extractWaLocation,
  extractWaMedia,
  isBookedThread,
  matchesCrmThread,
  normalizeCrmTags,
  phoneKey,
  pickStay,
  stayStageOf,
} from "./wa-crm-rules.ts";

describe("extractWaMedia & extractWaLocation", () => {
  it("extracts image/document metadata without exposing raw webhook fields", () => {
    const media = extractWaMedia("image", {
      id: "wamid.1",
      secretField: "ignore",
      image: { id: "media-999", mime_type: "image/jpeg", caption: "Aadhaar front" },
    });
    assert.deepEqual(media, {
      kind: "image",
      mediaId: "media-999",
      mimeType: "image/jpeg",
      filename: null,
      caption: "Aadhaar front",
    });
    assert.equal(extractWaMedia("text", { text: { body: "hi" } }), null);
  });

  it("extracts valid location metadata", () => {
    const loc = extractWaLocation("location", {
      location: { latitude: 23.67, longitude: 87.68, name: "Bolpur", address: "Santiniketan" },
    });
    assert.deepEqual(loc, { latitude: 23.67, longitude: 87.68, name: "Bolpur", address: "Santiniketan" });
    assert.equal(extractWaLocation("location", { location: { latitude: "bad" } }), null);
  });
});

describe("normalizeCrmTags", () => {
  it("trims, deduplicates case-insensitively, and enforces bounds", () => {
    assert.deepEqual(normalizeCrmTags(["  VIP ", "vip", "Pet guest", "", "   "]), ["VIP", "Pet guest"]);
  });
});

describe("computeThreadFlags", () => {
  const now = new Date("2026-12-11T10:00:00.000Z");

  it("marks unread and needsReply accurately when guest sent latest message", () => {
    const flags = computeThreadFlags({
      lastInboundAt: new Date("2026-12-11T09:30:00.000Z"),
      lastReadAt: new Date("2026-12-11T09:00:00.000Z"),
      lastMessageDirection: "outbound",
      lastSubstantiveOutboundAt: new Date("2026-12-11T09:00:00.000Z"),
      staffRole: null,
      now,
    });
    assert.equal(flags.unread, true);
    assert.equal(flags.needsReply, true);
    assert.equal(flags.windowHoursLeft, 23.5);
  });

  it("never marks staff chats as unread or needing reply", () => {
    const flags = computeThreadFlags({
      lastInboundAt: new Date("2026-12-11T09:30:00.000Z"),
      lastReadAt: null,
      lastMessageDirection: "inbound",
      lastSubstantiveOutboundAt: null,
      staffRole: "caretaker",
      now,
    });
    assert.equal(flags.unread, false);
    assert.equal(flags.needsReply, false);
  });
});

describe("matchesCrmThread", () => {
  const base = {
    phone: "919876543210",
    guestName: "Riya Sen",
    contactName: "Riya VIP",
    bookingReference: "RK-11DEC-AB12",
    lastMessageText: "Are pets allowed?",
    tags: ["Pet guest"],
    state: "bot" as const,
    category: "lead",
    needsReply: true,
    aiQueued: true,
    replyWindowOpen: true,
  };

  it("filters by CRM pipeline tabs and search queries", () => {
    assert.equal(matchesCrmThread(base, "needs_reply", ""), true);
    assert.equal(matchesCrmThread(base, "ai_queued", "pet guest"), true);
    assert.equal(matchesCrmThread(base, "human", ""), false);
    assert.equal(matchesCrmThread(base, "all", "RK-11DEC"), true);
    assert.equal(matchesCrmThread(base, "all", "nonexistent"), false);
  });

  it("shows only guests with a stay from today on under Upcoming", () => {
    assert.equal(matchesCrmThread({ ...base, stayStage: "upcoming", hasBooking: true }, "upcoming", ""), true);
    assert.equal(matchesCrmThread({ ...base, stayStage: "in_house", hasBooking: true }, "upcoming", ""), false);
    assert.equal(matchesCrmThread({ ...base, stayStage: "past", hasBooking: true }, "upcoming", ""), false);
    assert.equal(matchesCrmThread({ ...base, stayStage: null }, "upcoming", ""), false);
    assert.equal(matchesCrmThread({ ...base, stayStage: "in_house", hasBooking: true }, "in_house", ""), true);
    assert.equal(matchesCrmThread({ ...base, stayStage: "past", hasBooking: true }, "past_guest", ""), true);
  });

  it("files a converted lead under Booked, not Lead", () => {
    const booked = { ...base, category: "lead", hasBooking: true, stayStage: "upcoming" as const };
    assert.equal(matchesCrmThread(booked, "lead", ""), false);
    assert.equal(matchesCrmThread(booked, "converted", ""), true);
    assert.equal(isBookedThread(booked), true);
    const openLead = { ...base, category: "lead", hasBooking: false, stayStage: null };
    assert.equal(matchesCrmThread(openLead, "lead", ""), true);
    assert.equal(matchesCrmThread(openLead, "converted", ""), false);
  });

  it("does not count a chat whose only booking was cancelled as Booked", () => {
    const cancelledOnly = { ...base, category: "lead", bookingReference: "RK-OLD", hasBooking: false };
    assert.equal(matchesCrmThread(cancelledOnly, "converted", ""), false);
    assert.equal(matchesCrmThread({ ...cancelledOnly, category: "converted" }, "converted", ""), true);
  });

  it("filters unread chats", () => {
    assert.equal(matchesCrmThread({ ...base, unread: true }, "unread", ""), true);
    assert.equal(matchesCrmThread({ ...base, unread: false }, "unread", ""), false);
  });
});

describe("stay matching", () => {
  const today = "2026-12-13";
  const stay = (id: string, checkIn: string, checkOut: string, status = "confirmed") => ({
    bookingId: id,
    reference: "RK-" + id,
    status,
    checkIn,
    checkOut,
  });

  it("puts arrival today under upcoming, an ongoing stay in house, an ended one past", () => {
    assert.equal(stayStageOf(stay("a", "2026-12-13", "2026-12-15"), today), "upcoming");
    assert.equal(stayStageOf(stay("b", "2026-12-20", "2026-12-22", "pending"), today), "upcoming");
    assert.equal(stayStageOf(stay("c", "2026-12-11", "2026-12-13"), today), "in_house");
    assert.equal(stayStageOf(stay("d", "2026-12-10", "2026-12-12"), today), "past");
    assert.equal(stayStageOf(stay("e", "2026-12-20", "2026-12-22", "cancelled"), today), null);
  });

  it("prefers the stay in progress, then the next arrival, then the latest past stay", () => {
    const past = stay("p", "2026-10-01", "2026-10-03");
    const older = stay("o", "2026-01-01", "2026-01-03");
    const next = stay("n", "2026-12-24", "2026-12-26");
    const later = stay("l", "2027-01-10", "2027-01-12");
    const now = stay("h", "2026-12-12", "2026-12-14");
    assert.deepEqual(pickStay([past, later, next], today), { stay: next, stage: "upcoming" });
    assert.deepEqual(pickStay([past, next, now], today), { stay: now, stage: "in_house" });
    assert.deepEqual(pickStay([older, past], today), { stay: past, stage: "past" });
  });

  it("ignores cancelled bookings and counts a booking found twice once", () => {
    const cancelled = stay("x", "2026-12-20", "2026-12-22", "cancelled");
    assert.equal(pickStay([cancelled], today), null);
    const past = stay("p", "2026-10-01", "2026-10-03");
    assert.deepEqual(pickStay([cancelled, past, past], today), { stay: past, stage: "past" });
    assert.equal(pickStay([], today), null);
  });

  it("matches phones on their last ten digits", () => {
    assert.equal(phoneKey("+91 98765 43210"), "9876543210");
    assert.equal(phoneKey("09876543210"), "9876543210");
    assert.equal(phoneKey("919876543210"), "9876543210");
    assert.equal(phoneKey("12345"), null);
    assert.equal(phoneKey(null), null);
  });
});

describe("buildCrmTemplateOptions", () => {
  it("includes PDF, dynamic-link, utility, and review templates prefilled from booking context", () => {
    const opts = buildCrmTemplateOptions({
      guestName: "Riya Sen",
      arrive: "15 Dec 2026",
      depart: "17 Dec 2026",
      reference: "RK-15DEC-1234",
      hasBooking: true,
      verificationTemplate: "rk_verification_reminder_deposit",
      checkoutTemplate: "rk_checkout_deposit",
      confirmationTemplate: "rk_booking_confirmation_pdf",
      invoiceTemplate: "rk_invoice_pdf",
      depositTemplatesOn: true,
      depositPaid: false,
      pets: 1,
    });
    const byName = new Map(opts.map((o) => [o.name, o]));
    assert.equal(byName.get("rk_booking_confirmation_pdf")?.attachmentKind, "confirmation_pdf");
    assert.deepEqual(byName.get("rk_booking_confirmation_pdf")?.defaultParams, ["Riya", "RK-15DEC-1234"]);
    assert.equal(byName.get("rk_invoice_pdf")?.attachmentKind, "invoice_pdf");
    assert.equal(byName.get("rk_stay_details_v2")?.attachmentKind, null);
    assert.ok(!byName.has("rk_checkin_welcome_deposit") && !byName.has("rk_checkin_welcome"));
    assert.equal(byName.get("rk_verification_reminder_deposit")?.requiresUrlToken, "verification");
    assert.deepEqual(byName.get("rk_verification_reminder_deposit")?.defaultParams, ["Riya", "15 Dec 2026"]);
    assert.equal(byName.get("rk_checkin_deposit")?.requiresUrlToken, "deposit");
    assert.ok(byName.has("rk_deposit_refunded"));
    assert.equal(byName.get("rk_review_thanks_pet")?.category, "marketing");
    assert.ok(!byName.has("rk_review_pet_btn") && !byName.has("rk_booking_received"));
  });

  it("offers the Poush Mela template only when switched on, with the booking ref", () => {
    const base = { guestName: "Riya Sen", reference: "RK-15DEC-1234", hasBooking: true, verificationTemplate: "v", checkoutTemplate: "c" };
    assert.ok(!buildCrmTemplateOptions(base).some((o) => o.name === "rk_poush_mela_info"));
    const on = buildCrmTemplateOptions({ ...base, poushMelaOn: true }).find((o) => o.name === "rk_poush_mela_info");
    assert.deepEqual(on?.defaultParams, ["Riya", "RK-15DEC-1234"]);
    assert.equal(on?.category, "utility");
    assert.equal(buildCrmTemplateOptions({ ...base, hasBooking: false, reference: null, poushMelaOn: true }).find((o) => o.name === "rk_poush_mela_info")?.ready, false);
  });
});

describe("staff threads", () => {
  const staff = { phone: "917872685558", replyWindowOpen: true, staffRole: "caretaker", category: "converted", hasBooking: true, needsReply: true };
  it("show only under All and Staff", () => {
    assert.equal(matchesCrmThread(staff, "all", ""), true);
    assert.equal(matchesCrmThread(staff, "staff", ""), true);
    for (const tab of ["needs_reply", "upcoming", "converted", "lead", "window_closed"] as const) {
      assert.equal(matchesCrmThread(staff, tab, ""), false, tab);
    }
  });
  it("Staff holds no guest", () => {
    assert.equal(matchesCrmThread({ phone: "919800000000", replyWindowOpen: true, staffRole: null }, "staff", ""), false);
  });
});

it("the check-in welcome chip sends the Stay details link, not the old poster", () => {
  const opts = buildCrmTemplateOptions({ guestName: "Satavisha C", reference: "RK-1", hasBooking: true, verificationTemplate: "v", checkoutTemplate: "c" });
  const welcome = opts.find((o) => o.label.startsWith("Check-in welcome"))!;
  assert.equal(welcome.name, "rk_stay_details_v2");
  assert.equal(welcome.attachmentKind, null);
  assert.equal(welcome.requiresUrlToken, "deposit");
  assert.deepEqual(welcome.defaultParams, ["Satavisha"]);
});

it("Stay details is offered only to a guest staying now with the deposit paid", () => {
  const offer = (inHouse: boolean) =>
    buildCrmTemplateOptions({ hasBooking: true, inHouse, verificationTemplate: "v", checkoutTemplate: "c" })
      .find((t) => t.name === "rk_stay_details_v2")!;
  assert.equal(offer(false).ready, false);
  assert.equal(offer(true).ready, true);
});
