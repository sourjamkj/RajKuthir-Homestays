import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCrmTemplateOptions,
  computeThreadFlags,
  extractWaLocation,
  extractWaMedia,
  matchesCrmThread,
  normalizeCrmTags,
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
    assert.equal(byName.get("rk_checkin_welcome_deposit")?.attachmentKind, "wifi_poster_pdf");
    assert.equal(byName.get("rk_verification_reminder_deposit")?.requiresUrlToken, "verification");
    assert.deepEqual(byName.get("rk_verification_reminder_deposit")?.defaultParams, ["Riya", "15 Dec 2026"]);
    assert.equal(byName.get("rk_checkin_deposit")?.requiresUrlToken, "deposit");
    assert.ok(byName.has("rk_deposit_refunded"));
    assert.equal(byName.get("rk_review_pet")?.category, "marketing");
  });
});
