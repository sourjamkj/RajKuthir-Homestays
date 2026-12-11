import assert from "node:assert/strict";
import test from "node:test";

import { buildCategorizedCrmRecords } from "./guest-crm-rules.ts";

const EMPTY_INPUT = {
  today: "2026-12-11",
  bookings: [],
  enquiries: [],
  kycGuests: [],
  deposits: [],
  reviews: [],
  paymentRequests: [],
  waConversations: [],
  igConversations: [],
  existingContacts: [],
  caretakerPhones: [],
  managementPhones: [],
};

test("buildCategorizedCrmRecords merges multi-table phone records and categorizes VIP, upcoming, lead, collab, cancelled, and staff", () => {
  const results = buildCategorizedCrmRecords({
    ...EMPTY_INPUT,
    caretakerPhones: ["919000011111"],
    managementPhones: [],
    bookings: [
      {
        id: "b-vip-1",
        source: "direct",
        reference: "RK-VIP-1",
        guestName: "Ananya Sen",
        guestPhone: "+91 98765 43210",
        checkIn: "2026-10-10",
        checkOut: "2026-10-12",
        guests: 4,
        pets: 1,
        status: "confirmed",
        grossPaise: 1_400_000,
        note: null,
      },
      {
        id: "b-vip-2",
        source: "airbnb",
        reference: "RK-VIP-2",
        guestName: "Ananya S.",
        guestPhone: "9876543210",
        checkIn: "2026-12-20",
        checkOut: "2026-12-22",
        guests: 2,
        pets: 0,
        status: "confirmed",
        grossPaise: 1_400_000,
        note: null,
      },
      {
        id: "b-cancelled",
        source: "makeMyTrip",
        reference: "RK-CAN-1",
        guestName: "Cancelled Guest",
        guestPhone: "919111122222",
        checkIn: "2026-11-01",
        checkOut: "2026-11-03",
        guests: 2,
        pets: 0,
        status: "cancelled",
        grossPaise: 900_000,
        note: null,
      },
    ],
    kycGuests: [
      {
        fullName: "Ananya Sen Roy",
        phone: "9876543210",
        email: "ananya@example.com",
        city: "Kolkata",
        state: "West Bengal",
        country: "India",
        bookingId: "b-vip-2",
        onboardingStatus: "verified",
        verifiedDocs: 2,
      },
    ],
    deposits: [
      { bookingId: "b-vip-2", payStatus: "paid", refundStatus: null },
    ],
    reviews: [
      { matchedBookingId: "b-vip-1", reviewerName: "Ananya", rating: 5 },
    ],
    enquiries: [
      {
        id: "e-quoted",
        name: "Rohan Das",
        phone: "9830098300",
        email: "rohan@example.com",
        checkIn: "2026-12-28",
        checkOut: "2026-12-30",
        adults: 4,
        children: 0,
        pets: 0,
        requests: null,
        status: "contacted",
        quotedTotalPaise: 1_200_000,
        convertedBookingId: null,
        createdAt: new Date("2026-12-10T10:00:00Z"),
      },
      {
        id: "e-lead",
        name: "Meera Basu",
        phone: "9831198311",
        email: null,
        checkIn: "2026-12-24",
        checkOut: "2026-12-25",
        adults: 2,
        children: 0,
        pets: 1,
        requests: "Bringing a golden retriever",
        status: "new",
        quotedTotalPaise: null,
        convertedBookingId: null,
        createdAt: new Date("2026-12-11T08:00:00Z"),
      },
    ],
    waConversations: [
      {
        phone: "919000011111",
        state: "human",
        lastGuestMessageAt: new Date("2026-12-11T09:00:00Z"),
        contactName: null,
        tags: [],
        hostNotes: null,
        category: null,
        inboundTexts: ["Reached property"],
      },
      {
        phone: "919999988888",
        state: "bot",
        lastGuestMessageAt: new Date("2026-12-11T07:00:00Z"),
        contactName: null,
        profileName: "Neha Blogger",
        tags: ["Warm"],
        hostNotes: "Check reel reach",
        category: null,
        inboundTexts: ["Hi, interested in an influencer collab @nehatravels"],
      },
    ],
    igConversations: [
      {
        igsid: "ig-creator-1",
        username: "kunal_vlogs",
        displayName: "Kunal Vlogs",
        state: "bot",
        lastInboundAt: new Date("2026-12-09T12:00:00Z"),
        category: "collab",
        collabState: "asking_insights",
        collabHandle: "@kunal_vlogs",
        inboundTexts: ["Looking for barter stay collab next month"],
      },
    ],
    existingContacts: [
      {
        phone: "9876543210",
        marketingOptOut: false,
        note: "Prefers black tea",
        tags: "coffee-lover",
      },
    ],
  });

  const byKey = new Map(results.map((r) => [r.contactKey, r]));

  const vip = byKey.get("ph:9876543210");
  assert.ok(vip);
  assert.equal(vip.category, "repeat_vip");
  assert.equal(vip.waCategory, "converted");
  assert.equal(vip.fullName, "Ananya Sen Roy");
  assert.equal(vip.city, "Kolkata");
  assert.equal(vip.staysCount, 2);
  assert.equal(vip.totalSpentPaise, 2_800_000);
  assert.equal(vip.petsEver, true);
  assert.equal(vip.kycVerified, true);
  assert.equal(vip.depositStatus, "paid");
  assert.equal(vip.reviewRating, 5);
  assert.equal(vip.marketingOptOut, false);
  assert.equal(vip.hostNotes, "Prefers black tea");
  assert.ok(vip.tags.includes("Repeat VIP"));
  assert.ok(vip.tags.includes("Pet Guest"));
  assert.ok(vip.tags.includes("KYC Verified"));
  assert.ok(vip.tags.includes("Deposit Paid"));
  assert.ok(vip.tags.includes("5★ Review"));
  assert.ok(vip.tags.includes("coffee-lover"));

  const quoted = byKey.get("ph:9830098300");
  assert.ok(quoted);
  assert.equal(quoted.category, "quoted_hold");
  assert.equal(quoted.waCategory, "lead");
  assert.equal(quoted.marketingOptOut, true);

  const lead = byKey.get("ph:9831198311");
  assert.ok(lead);
  assert.equal(lead.category, "active_lead");
  assert.equal(lead.petsEver, true);
  assert.ok(lead.tags.includes("Pet Guest"));

  const cancelled = byKey.get("ph:9111122222");
  assert.ok(cancelled);
  assert.equal(cancelled.category, "cancelled_only");
  assert.equal(cancelled.staysCount, 0);
  assert.equal(cancelled.cancelledStays, 1);

  const waCollab = byKey.get("ph:9999988888");
  assert.ok(waCollab);
  assert.equal(waCollab.category, "creator_collab");
  assert.equal(waCollab.fullName, "Neha Blogger");
  assert.equal(waCollab.hostNotes, "Check reel reach");
  assert.ok(waCollab.tags.includes("Warm"));
  assert.ok(waCollab.tags.includes("Creator / Collab"));

  const staff = byKey.get("ph:9000011111");
  assert.ok(staff);
  assert.equal(staff.category, "caretaker");

  const igCollab = byKey.get("ig:ig-creator-1");
  assert.ok(igCollab);
  assert.equal(igCollab.category, "creator_collab");
  assert.equal(igCollab.igHandle, "@kunal_vlogs");
  assert.ok(igCollab.tags.includes("Instagram"));
});

test("buildCategorizedCrmRecords distinguishes upcoming, past_guest, and general WhatsApp threads", () => {
  const results = buildCategorizedCrmRecords({
    ...EMPTY_INPUT,
    bookings: [
      {
        id: "b-up",
        source: "direct",
        reference: "RK-UP-1",
        guestName: "Upcoming Guest",
        guestPhone: "9832200001",
        checkIn: "2026-12-10",
        checkOut: "2026-12-13",
        guests: 2,
        pets: 0,
        status: "confirmed",
        grossPaise: 900_000,
        note: null,
      },
      {
        id: "b-past",
        source: "bookingCom",
        reference: "RK-PAST-1",
        guestName: "Past Guest",
        guestPhone: "9832200002",
        checkIn: "2026-11-10",
        checkOut: "2026-11-12",
        guests: 2,
        pets: 0,
        status: "confirmed",
        grossPaise: 900_000,
        note: null,
      },
    ],
    waConversations: [
      {
        phone: "919832200003",
        state: "bot",
        lastGuestMessageAt: new Date("2026-12-11T05:00:00Z"),
        contactName: null,
        tags: [],
        hostNotes: null,
        category: null,
        inboundTexts: ["Hello, where is the property gate?"],
      },
    ],
  });

  const byKey = new Map(results.map((r) => [r.contactKey, r]));
  assert.equal(byKey.get("ph:9832200001")?.category, "upcoming");
  assert.equal(byKey.get("ph:9832200002")?.category, "past_guest");
  assert.equal(byKey.get("ph:9832200003")?.category, "general");
});
