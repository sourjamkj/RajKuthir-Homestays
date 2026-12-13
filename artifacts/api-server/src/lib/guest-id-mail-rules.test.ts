import { test } from "node:test";
import assert from "node:assert/strict";

import {
  bookingForMail,
  idMailKey,
  looksLikeIdAttachment,
  looksLikeIdMail,
  MAX_ID_BYTES,
  MIN_ID_BYTES,
  normaliseRef,
  type BookingCandidate,
} from "./guest-id-mail-rules.ts";

const candidates: BookingCandidate[] = [
  { bookingId: "b-1", reference: "RK-17SEP-7K4MQ", externalRef: "MMT7745129", guestEmail: "riya@example.com" },
  { bookingId: "b-2", reference: "RK-20OCT-3PX8N", externalRef: "HMQ9Z2K4", guestEmail: null },
];

const mail = (over: Partial<{ from: string; subject: string; body: string; filenames: string[] }>) => ({
  from: "someone@example.com",
  subject: "",
  body: "",
  filenames: [],
  ...over,
});

test("the guest's own address wins over anything typed in the email", () => {
  const match = bookingForMail(
    mail({ from: "Riya <Riya@Example.com>", subject: "IDs for RK-20OCT-3PX8N" }),
    candidates,
  );
  assert.deepEqual(match, { bookingId: "b-1", via: "sender" });
});

test("our reference in the subject, however it is typed", () => {
  const match = bookingForMail(mail({ subject: "Aadhaar — rk 17sep 7k4mq" }), candidates);
  assert.deepEqual(match, { bookingId: "b-1", via: "reference" });
});

test("our reference in the body", () => {
  const match = bookingForMail(mail({ body: "Booking RK-20OCT-3PX8N, sending our IDs." }), candidates);
  assert.deepEqual(match, { bookingId: "b-2", via: "reference" });
});

test("the channel's number, when the guest quotes it", () => {
  const match = bookingForMail(mail({ body: "Our MakeMyTrip booking is MMT7745129." }), candidates);
  assert.deepEqual(match, { bookingId: "b-1", via: "externalRef" });
});

test("nothing that matches means no filing", () => {
  assert.equal(bookingForMail(mail({ subject: "Hello", body: "Is the cottage free?" }), candidates), null);
});

test("short channel numbers are not matched inside dates or amounts", () => {
  const short: BookingCandidate[] = [
    { bookingId: "b-3", reference: null, externalRef: "1234", guestEmail: null },
  ];
  assert.equal(bookingForMail(mail({ body: "Paid 1234 rupees on 12/3" }), short), null);
});

test("only emails that say they carry IDs are filed", () => {
  assert.equal(looksLikeIdMail("Our Aadhaar cards", []), true);
  assert.equal(looksLikeIdMail("IDs for the stay", []), true);
  assert.equal(looksLikeIdMail("Sending our documents", []), true);
  assert.equal(looksLikeIdMail("IDs for the stay", ["aadhar-front.jpg"]), true);
  assert.equal(looksLikeIdMail("Passport page", []), true);
  assert.equal(looksLikeIdMail("Photo of the room", ["IMG_2231.jpg"]), false);
  assert.equal(looksLikeIdMail("Payment screenshot", []), false);
});

test("attachments must be a real ID file, not a logo", () => {
  assert.equal(looksLikeIdAttachment({ filename: "a.jpg", contentType: "image/jpeg", size: 200_000 }), true);
  assert.equal(looksLikeIdAttachment({ filename: "a.pdf", contentType: "application/pdf", size: 300_000 }), true);
  assert.equal(looksLikeIdAttachment({ filename: "logo.png", contentType: "image/png", size: 2_000 }), false);
  assert.equal(looksLikeIdAttachment({ filename: "note.txt", contentType: "text/plain", size: 40_000 }), false);
  assert.equal(looksLikeIdAttachment({ filename: "huge.jpg", contentType: "image/jpeg", size: MAX_ID_BYTES + 1 }), false);
  assert.equal(looksLikeIdAttachment({ filename: "ok.jpg", contentType: "image/jpeg", size: MIN_ID_BYTES }), true);
});

test("a missing content type still counts when the name is an image", () => {
  assert.equal(looksLikeIdAttachment({ filename: "IMG_2231.JPG", contentType: "", size: 100_000 }), true);
});

test("references normalise to letters and digits", () => {
  assert.equal(normaliseRef("rk-17sep-7k4mq"), "RK17SEP7K4MQ");
  assert.equal(normaliseRef(" RK 17 SEP 7K4MQ "), "RK17SEP7K4MQ");
});

test("an ID email is marked done by its Message-ID, so it is never read again", () => {
  const mail = { messageId: "<CAF1x@mail.gmail.com>", from: "a@gmail.com", subject: "Booking ID : RK-17DEC-ABCDE", date: "2026-12-13T03:59:54Z" };
  assert.equal(idMailKey(mail, ["b", "a"]), "mid:<CAF1x@mail.gmail.com>");
  // Without one, the same mail always gives the same key, whatever order the files come in.
  const bare = { ...mail, messageId: undefined };
  assert.equal(idMailKey(bare, ["a", "b"]), idMailKey(bare, ["b", "a"]));
  assert.notEqual(idMailKey(bare, ["a", "b"]), idMailKey(bare, ["a", "c"]));
  assert.match(idMailKey(bare, ["a"]), /^hash:[0-9a-f]{64}$/);
});
