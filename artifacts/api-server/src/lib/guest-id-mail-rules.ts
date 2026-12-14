import { createHash } from "node:crypto";

/**
 * Which stay an emailed ID belongs to.
 *
 * The owner's guests send their Aadhaar/passport as attachments, one email per
 * booking. This is the reading half: match the message to a booking, decide
 * whether the attachments really are IDs, and leave everything else alone.
 * Pure, so the rules can be tested without a mailbox or a database.
 */

export type BookingCandidate = {
  bookingId: string;
  /** Raj Kuthir's own reference, RK-17SEP-7K4MQ. */
  reference: string | null;
  /** The channel's number: MakeMyTrip, Booking.com, Airbnb. */
  externalRef: string | null;
  /** The guest's address on file, when there is one. */
  guestEmail: string | null;
};

export type MailIdentity = {
  from: string;
  subject: string;
  body: string;
  filenames: string[];
};

export type MailMatch = { bookingId: string; via: "sender" | "reference" | "externalRef" };

/** Upper-case letters and digits only, so RK-17sep 7k4mq and RK17SEP7K4MQ agree. */
export function normaliseRef(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function addressOf(value: string): string {
  const angled = value.match(/<([^>]+)>/);
  return (angled?.[1] ?? value).trim().toLowerCase();
}

/**
 * The booking this email is about, or null.
 *
 * The sender's own address is the strongest signal (the guest writing from the
 * address on file), then our reference typed into the subject or body, then the
 * channel's number. Candidates are tried in the order given, so the caller
 * decides which booking wins when a guest has stayed more than once.
 */
export function bookingForMail(mail: MailIdentity, candidates: BookingCandidate[]): MailMatch | null {
  const from = addressOf(mail.from);
  if (from) {
    const bySender = candidates.find((candidate) => candidate.guestEmail?.trim().toLowerCase() === from);
    if (bySender) return { bookingId: bySender.bookingId, via: "sender" };
  }

  const text = normaliseRef([mail.subject, mail.body, ...mail.filenames].join(" "));

  for (const candidate of candidates) {
    const reference = candidate.reference ? normaliseRef(candidate.reference) : "";
    if (reference.length >= 6 && text.includes(reference)) {
      return { bookingId: candidate.bookingId, via: "reference" };
    }
  }

  for (const candidate of candidates) {
    const external = candidate.externalRef ? normaliseRef(candidate.externalRef) : "";
    // Short channel numbers collide with dates and amounts; five is the floor.
    if (external.length >= 5 && text.includes(external)) {
      return { bookingId: candidate.bookingId, via: "externalRef" };
    }
  }

  return null;
}

const ID_WORDS = /(aadha?ar|adha?ar|uidai|\bkyc\b|\bids?\b|\bdocuments?\b|id proof|photo id|passport|driving|licen[cs]e|voter|\bepic\b|birth certificate|school id|guest id|id document)/i;

/**
 * Does this email look like it carries IDs?
 *
 * Attachments are filed automatically and marked verified, so a photo of the
 * room or a payment screenshot must not slip in: the subject or one of the
 * filenames has to say what it is.
 */
export function looksLikeIdMail(subject: string, filenames: string[]): boolean {
  return ID_WORDS.test([subject, ...filenames].join(" "));
}

const ALLOWED = /^(application\/pdf|image\/jpe?g|image\/png)$/i;
const IMAGE_BY_EXTENSION = /\.(jpe?g|png)$/i;

/** Small enough to be a signature logo, large enough to be a photo. */
export const MIN_ID_BYTES = 5 * 1024;
export const MAX_ID_BYTES = 15 * 1024 * 1024;

/** A PDF, JPG or PNG of a plausible size — not an inline logo or an icon. */
export function looksLikeIdAttachment(file: { filename: string; contentType: string; size: number }): boolean {
  const typeOk = ALLOWED.test(file.contentType) || (file.contentType === "" && IMAGE_BY_EXTENSION.test(file.filename));
  if (!typeOk) return false;
  return file.size >= MIN_ID_BYTES && file.size <= MAX_ID_BYTES;
}

/**
 * The email itself, once handled, so it is never read or sent to Claude again,
 * whether the mailbox is re-read, the look-back runs or a sync repeats. Keyed
 * by its Message-ID header; a mail without one by its sender, subject, date
 * and attachment hashes. Kept in the database rather than as a Gmail label,
 * because the sync only reads the mailbox and never changes it.
 */
export function idMailKey(message: { messageId?: string; from: string; subject: string; date?: string }, shas: string[]): string {
  const id = message.messageId?.trim();
  if (id) return `mid:${id.slice(0, 400)}`;
  const basis = [message.from, message.subject, message.date ?? "", ...[...shas].sort()].join("\n");
  return `hash:${createHash("sha256").update(basis).digest("hex")}`;
}
