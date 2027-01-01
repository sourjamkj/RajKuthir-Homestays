import crypto from "node:crypto";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  bookingGuests,
  bookings,
  bookingSecurityDeposits,
  db,
  pool,
  guestDocuments,
  guestOnboarding,
  guestManagementAccess,
  guests,
  normalisePhone,
  securityDepositPayments,
  securityDepositRefunds,
} from "@workspace/db";

import {
  MANAGEMENT_FORBIDDEN_KEYS as FORBIDDEN_KEYS,
  CHECK_OUT_LOCAL,
  RESEND_GRACE_HOURS,
  deadlineForIssue,
  linkExpiry,
  readinessOf,
  verificationDeadline,
  type Readiness,
} from "./guest-verification-rules.ts";
import {
  authoriseAdminDocument,
  authoriseManagementDocument,
  checkDocumentUpload,
  type AllowedDocumentMime,
} from "./document-security.ts";
import { openFile, sealFile } from "./id-file-crypto.ts";
import { guestLookupPhones, whatsappReadyPhone } from "./phone-format.ts";
import { missingSides, moveTarget, documentLabel, partyProblem, replacedRejections, MAX_FILES_PER_SUBMIT, type GuestSlotInput, type IdTypeKey } from "./guest-id-rules.ts";
import { sortStack, stackProblem, type StackAssignment, type StackGuest } from "./stack-sort.ts";
import { ensureGuestDocumentSlots, slotsForBooking, documentIdsForSlot, listedGuestCounts, verifiedGuestCoverage, verifiedGuestCoverageAll } from "./guest-id-slots.ts";
import { logger } from "./logger";
import { depositByToken } from "./deposit-repo";
import { depositPageOpen, looksLikeDepositToken } from "./deposit-rules.ts";
import { todayInIndia } from "./guest-lookup";
import { guestEmailFor } from "./invoices";
import { encryptionAvailable, open as openSecret, seal as sealSecret } from "./secret-box.ts";
import { notifyOwner } from "./owner-alerts";
import { effectiveOnboardingStatus, documentsSayVerified, idsCoverParty } from "./verification-state.ts";
import { scheduleForBooking } from "./notifications";
import { nextRepeat } from "./notifications-repeat";
import { ensureDocumentHashes, hashesOnStay, rememberHash } from "./document-hashes.ts";

const TOKEN_BYTES = 32;

/**
 * Channels that hide the guest's real number behind a relay or leave it out.
 * A message sent to that number goes to the OTA, not to the guest.
 */
const OTA_SOURCES = new Set(["bookingCom", "airbnb", "makeMyTrip"]);


/**
 * Recorded in guest_documents.verified_by on documents that were accepted
 * simply because they arrived (before 13 Dec 2026). New uploads are no longer
 * auto-verified: a photo of a bed passed that way. Kept so the console can
 * still mark those older rows "not opened yet".
 */
export const VERIFIED_ON_UPLOAD = "auto:on-upload";

export type GuestDocumentInput = {
  documentType: string;
  documentNumber?: string | null;
  source?: string;
  originalFilename?: string | null;
  mimeType?: string | null;
  dataBase64: string;
};

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function makeGuestOnboardingToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString("base64url");
}

export async function createOrRefreshOnboarding(bookingId: string) {
  const booking = (await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
  if (!booking) return null;

  const token = makeGuestOnboardingToken();
  const tokenHash = hashToken(token);
  // deadlineForIssue, not verificationDeadline: re-sending a link after
  // rejecting a document must not hand the guest a deadline that has already
  // gone. See RESEND_GRACE_HOURS.
  const verification = deadlineForIssue(booking.checkIn, booking.checkOut, undefined, booking.source);
  const expires = linkExpiry(booking.checkOut);

  const existing = (await db.select().from(guestOnboarding).where(eq(guestOnboarding.bookingId, bookingId)).limit(1))[0];

  if (existing) {
    // "blocked" is set when a guest tried to submit after the deadline. Since
    // this call moves the deadline forward, leaving the row blocked would hand
    // the guest a link that the submit route still refuses. Any other status
    // is left alone: re-sending a link to a guest who already filed good
    // documents must not quietly un-verify them — only an explicit rejection
    // does that.
    await db.update(guestOnboarding).set({
      tokenHash,
      expiresAt: expires,
      verificationDeadline: verification,
      ...(existing.status === "blocked" ? { status: "pending" as const, completedAt: null } : {}),
      lastSentAt: new Date(),
    }).where(eq(guestOnboarding.id, existing.id));
  } else {
    await db.insert(guestOnboarding).values({
      bookingId,
      tokenHash,
      expiresAt: expires,
      verificationDeadline: verification,
      lastSentAt: new Date(),
    });
  }

  await rememberLinkToken(bookingId, token);
  return { token, verificationDeadline: verification, expiresAt: expires, booking };
}

/*
 * The guest keeps one ID link until it runs out at check-out (owner's rules, 14 and
 * 31 Dec 2026): a reminder resends the link the guest already has, and only an
 * expired one is replaced. The token itself
 * is kept sealed with the server key; the row still stores only its hash, so a
 * database read alone opens nothing.
 */
let linkTokensReady: Promise<boolean> | null = null;
function ensureLinkTokens(): Promise<boolean> {
  linkTokensReady ??= pool.query(
    `CREATE TABLE IF NOT EXISTS guest_link_tokens (
       booking_id uuid PRIMARY KEY,
       sealed text NOT NULL,
       updated_at timestamptz NOT NULL DEFAULT now()
     )`,
  ).then(() => true, (error) => {
    linkTokensReady = null;
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Could not create guest_link_tokens");
    return false;
  });
  return linkTokensReady;
}

async function rememberLinkToken(bookingId: string, token: string): Promise<void> {
  if (!encryptionAvailable() || !(await ensureLinkTokens())) return;
  await pool.query(
    `INSERT INTO guest_link_tokens (booking_id, sealed) VALUES ($1, $2)
     ON CONFLICT (booking_id) DO UPDATE SET sealed = EXCLUDED.sealed, updated_at = now()`,
    [bookingId, sealSecret(token)],
  ).catch((error) => logger.warn({ bookingId, err: error instanceof Error ? error.message : "unknown" }, "Could not keep the ID link token"));
}

/** Margin before expiry inside which a reminder issues a new link rather than one about to stop working. */
const LINK_REUSE_MARGIN_MS = 60 * 60 * 1000;

/**
 * The ID link for a reminder: the one the guest already has while it still
 * works, otherwise a fresh one (createOrRefreshOnboarding).
 */
export async function idLinkForReminder(bookingId: string, now = new Date(), sending = true): Promise<string | null> {
  const row = (
    await db.select({ tokenHash: guestOnboarding.tokenHash, expiresAt: guestOnboarding.expiresAt })
      .from(guestOnboarding).where(eq(guestOnboarding.bookingId, bookingId)).limit(1)
  )[0];
  const stillWorks = row && row.expiresAt.getTime() > now.getTime() + LINK_REUSE_MARGIN_MS;
  if (stillWorks && encryptionAvailable() && (await ensureLinkTokens())) {
    const { rows } = await pool.query<{ sealed: string }>("SELECT sealed FROM guest_link_tokens WHERE booking_id = $1", [bookingId]);
    try {
      const token = rows[0] ? openSecret(rows[0].sealed) : null;
      if (token && hashToken(token) === row.tokenHash) {
        if (sending) await db.update(guestOnboarding).set({ lastSentAt: now }).where(eq(guestOnboarding.bookingId, bookingId));
        return token;
      }
    } catch {
      // A token that no longer opens is replaced below.
    }
  }
  return (await createOrRefreshOnboarding(bookingId))?.token ?? null;
}

/**
 * Makes sure a booking has an onboarding row, without touching one that
 * exists. For the notifications sweep (every 2 minutes): calling
 * createOrRefreshOnboarding there replaced the link token on every run, so
 * every link a guest had been sent stopped working within minutes, and the
 * deadline kept moving. Only an explicit "issue a link" may rotate the token.
 */
export async function ensureOnboarding(booking: { id: string; checkIn: string; checkOut: string; source: string }): Promise<void> {
  await db.insert(guestOnboarding).values({
    bookingId: booking.id,
    // Never sent: the first real link comes from createOrRefreshOnboarding.
    tokenHash: hashToken(makeGuestOnboardingToken()),
    expiresAt: linkExpiry(booking.checkOut),
    verificationDeadline: deadlineForIssue(booking.checkIn, booking.checkOut, undefined, booking.source),
  }).onConflictDoUpdate({
    target: guestOnboarding.bookingId,
    // The token is never touched. A pending row's deadline only moves later, to the booking's
    // fixed standard one (a MakeMyTrip stay stamped under the 48-hour rule moves to check-in time).
    set: { verificationDeadline: sql`greatest(${guestOnboarding.verificationDeadline}, ${verificationDeadline(booking.checkIn, booking.source).toISOString()}::timestamptz)` },
    setWhere: eq(guestOnboarding.status, "pending"),
  });
}

/**
 * Everything management is allowed to be told about a stay.
 *
 * This type is the whitelist. It exists because the alternative — passing the
 * admin's booking row to a message builder and trusting whoever edits that
 * builder next not to interpolate a rupee figure — is a discipline problem,
 * and discipline problems come back. Here a financial field cannot be leaked
 * by accident because it is never fetched: buildManagementDto() names its
 * columns explicitly and `bookings.grossPaise`, `bookings.receivedPaise`,
 * commission and tax are not among them.
 *
 * Management gets what it needs to receive a guest at the door and nothing
 * that belongs to the owner's ledger.
 *
 * If you add a field here, it must be operational. Money is not operational.
 */
export type ManagementGuestVerificationDTO = {
  guestName: string | null;
  guestPhone: string | null;
  checkIn: string;
  checkOut: string;
  /** Per-status counts of the identity documents filed for this stay. */
  documents: {
    count: number;
    submitted: number;
    verified: number;
    rejected: number;
  };
  /** Operational readiness, derived — never the raw booking status. */
  readiness: Readiness;
  verificationDeadline: string | null;
};

/** Re-exported so callers of this repo need only one import. */
export const MANAGEMENT_FORBIDDEN_KEYS = FORBIDDEN_KEYS;

/**
 * Builds the management view of one booking, reading only whitelisted columns.
 */
export async function buildManagementDto(
  bookingId: string,
  now = new Date(),
): Promise<ManagementGuestVerificationDTO | null> {
  // Note what is NOT selected here. This is the whole security control.
  const booking = (
    await db
      .select({
        id: bookings.id,
        guestName: bookings.guestName,
        guestPhone: bookings.guestPhone,
        checkIn: bookings.checkIn,
        checkOut: bookings.checkOut,
      })
      .from(bookings)
      .where(eq(bookings.id, bookingId))
      .limit(1)
  )[0];

  if (!booking) return null;

  const onboarding = (
    await db
      .select({
        status: guestOnboarding.status,
        verificationDeadline: guestOnboarding.verificationDeadline,
      })
      .from(guestOnboarding)
      .where(eq(guestOnboarding.bookingId, bookingId))
      .limit(1)
  )[0];

  const docs = await db
    .select({ status: guestDocuments.status })
    .from(guestDocuments)
    .where(and(eq(guestDocuments.bookingId, bookingId), isNull(guestDocuments.deletedAt)));

  const documents = {
    count: docs.length,
    submitted: docs.filter((d) => d.status === "submitted").length,
    verified: docs.filter((d) => d.status === "verified").length,
    rejected: docs.filter((d) => d.status === "rejected").length,
  };

  return {
    guestName: booking.guestName,
    guestPhone: booking.guestPhone,
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    documents,
    readiness: readinessOf({
      onboardingStatus: onboarding?.status ?? null,
      verificationDeadline: onboarding?.verificationDeadline ?? null,
      documents,
      now,
    }),
    verificationDeadline: onboarding?.verificationDeadline?.toISOString() ?? null,
  };
}

export async function createOrRefreshManagementAccess(bookingId: string) {
  const booking = (await db.select().from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
  if (!booking) return null;

  const token = makeGuestOnboardingToken();
  const tokenHash = hashToken(token);
  // Management only needs the documents around this stay; keep the bearer link
  // short-lived beyond checkout rather than making it permanent.
  const expiresAt = new Date(`${booking.checkOut}T23:59:59+05:30`);
  expiresAt.setDate(expiresAt.getDate() + 7);

  const existing = (await db.select().from(guestManagementAccess).where(eq(guestManagementAccess.bookingId, bookingId)).limit(1))[0];
  if (existing) {
    await db.update(guestManagementAccess).set({ tokenHash, expiresAt }).where(eq(guestManagementAccess.id, existing.id));
  } else {
    await db.insert(guestManagementAccess).values({ bookingId, tokenHash, expiresAt });
  }

  return { token, expiresAt };
}

export async function findManagementAccess(token: string) {
  const hash = hashToken(token);
  const access = (await db.select().from(guestManagementAccess).where(eq(guestManagementAccess.tokenHash, hash)).limit(1))[0];
  if (!access || access.expiresAt <= new Date()) return null;
  const booking = (await db.select().from(bookings).where(eq(bookings.id, access.bookingId)).limit(1))[0];
  if (!booking || booking.status === "cancelled") return null;
  return { access, booking };
}

export async function listManagementDocuments(token: string) {
  const found = await findManagementAccess(token);
  if (!found) return null;
  const documents = await db
    .select({
      id: guestDocuments.id,
      documentType: guestDocuments.documentType,
      originalFilename: guestDocuments.originalFilename,
      mimeType: guestDocuments.mimeType,
      sizeBytes: guestDocuments.sizeBytes,
      status: guestDocuments.status,
      rejectionReason: guestDocuments.rejectionReason,
      uploadedAt: guestDocuments.uploadedAt,
    })
    .from(guestDocuments)
    .where(and(eq(guestDocuments.bookingId, found.booking.id), isNull(guestDocuments.deletedAt)))
    .orderBy(desc(guestDocuments.uploadedAt));

  return {
    booking: {
      guestName: found.booking.guestName,
      guestPhone: found.booking.guestPhone,
      checkIn: found.booking.checkIn,
      checkOut: found.booking.checkOut,
    },
    documents,
  };
}

export async function getManagementDocument(token: string, documentId: string) {
  const found = await findManagementAccess(token);
  if (!found) return null;
  // The SQL filter scopes the lookup to the link's booking; the authorise call
  // re-checks the same boundary in code, where it is unit-tested.
  const row = (await db
    .select()
    .from(guestDocuments)
    .where(and(eq(guestDocuments.id, documentId), eq(guestDocuments.bookingId, found.booking.id), isNull(guestDocuments.deletedAt)))
    .limit(1))[0];
  const document = authoriseManagementDocument(found.access, found.booking, documentId, row, new Date());
  return document ? { booking: found.booking, document: { ...document, fileData: openFile(document.fileData) } } : null;
}

export async function findOnboarding(token: string) {
  const hash = hashToken(token);
  let row: typeof guestOnboarding.$inferSelect | undefined = (await db.select().from(guestOnboarding).where(eq(guestOnboarding.tokenHash, hash)).limit(1))[0];
  // The check-in page sends its own stay link: IDs are added there, with no second link to lose or rotate.
  if (!row && looksLikeDepositToken(token)) row = await onboardingForStayLink(token);
  if (!row || row.expiresAt <= new Date()) return null;
  const booking = (await db.select().from(bookings).where(eq(bookings.id, row.bookingId)).limit(1))[0];
  if (!booking || booking.status === "cancelled") return null;
  return { onboarding: row, booking };
}

/** The stay's ID row for an open check-in link, made if the stay has none yet; closed after check-out day. */
async function onboardingForStayLink(token: string) {
  const stay = await depositByToken(token);
  if (!stay || !depositPageOpen(stay, todayInIndia())) return undefined;
  const booking = (await db.select().from(bookings).where(eq(bookings.id, stay.bookingId)).limit(1))[0];
  if (!booking) return undefined;
  await ensureOnboarding(booking);
  return (await db.select().from(guestOnboarding).where(eq(guestOnboarding.bookingId, booking.id)).limit(1))[0];
}

export async function submitGuestOnboarding(input: {
  token: string;
  fullName: string;
  phone: string;
  email?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  documents: GuestDocumentInput[];
  /**
   * One card per guest (guest-id-rules.ts). When present it replaces
   * `documents`: every file is labelled with its guest and side, the party
   * must cover the booking, and each file gets a slot row.
   */
  party?: Array<Omit<GuestSlotInput, "files"> & { files: Array<GuestDocumentInput & { side: string }> }>;
}) {
  const found = await findOnboarding(input.token);
  type Meta = { slot: number; name: string; age: string; idType: string; side: string };
  const meta: Meta[] = [];
  if (input.party) {
    input.documents = [];
    for (const g of input.party) {
      for (const f of g.files) {
        input.documents.push({ ...f, documentType: documentLabel(g.slot, g.idType as IdTypeKey, f.side, g.name) });
        meta.push({ slot: g.slot, name: g.name.trim(), age: g.age, idType: g.idType, side: f.side });
      }
    }
  }
  if (!found) return { ok: false as const, reason: "invalid_link" as const };

  const phone = normalisePhone(input.phone);
  if (!phone) return { ok: false as const, reason: "invalid_phone" as const };
  if (!input.fullName.trim()) return { ok: false as const, reason: "invalid_name" as const };
  if (!input.documents.length) return { ok: false as const, reason: "document_required" as string };
  if (input.party) {
    if (input.documents.length > MAX_FILES_PER_SUBMIT) return { ok: false as const, reason: "Too many files in one upload." as string };
    if (!(await ensureGuestDocumentSlots())) return { ok: false as const, reason: "Uploads are unavailable for a moment. Please try again." as string };
    // Guests whose IDs were accepted stay as they are; a re-upload only fills
    // the guests that were rejected or missing.
    // Same list the page locks, so it never asks for a guest that is refused here.
    const keptSlots = (await partyForPage(found.booking.id)).accepted.map((g) => g.slot);
    const problem = partyProblem({
      booked: found.booking.guests ?? 1,
      keptSlots,
      slots: input.party.map((g) => ({ ...g, files: g.files.map((f) => ({ side: f.side })) })),
    });
    if (problem) return { ok: false as const, reason: problem as string };
  }

  // Every document is checked before anything is written: MIME type is
  // mandatory and allowlisted, the bytes must match it, and size is capped.
  // See document-security.ts.
  const checked: Array<{ doc: GuestDocumentInput; bytes: Buffer; mimeType: AllowedDocumentMime }> = [];
  for (const doc of input.documents) {
    const check = await checkDocumentUpload(doc);
    if (!check.ok) return { ok: false as const, reason: check.reason as string };
    checked.push({ doc, bytes: check.bytes, mimeType: check.mimeType });
  }

  // The same file twice (front used as back, or one ID for two guests).
  const seenFiles = new Map<string, string>();
  const digests: string[] = [];
  for (const { doc, bytes } of checked) {
    const digest = crypto.createHash("sha256").update(bytes).digest("hex");
    const first = seenFiles.get(digest);
    if (first) return { ok: false as const, reason: `The same file was uploaded twice (${first} and ${doc.documentType}).` as string };
    seenFiles.set(digest, doc.documentType);
    digests.push(digest);
  }

  // A file already on this stay, whether it came by email or an earlier upload, is not taken twice.
  // The files of a guest being uploaded again are replaced below, so the same photo may come back for them.
  const resent = new Set(meta.map((m) => m.slot));
  const replacing = input.party ? (await slotsForBooking(found.booking.id)).filter((row) => resent.has(row.slot)).map((row) => row.documentId) : [];
  const onStay = await hashesOnStay(found.booking.id, replacing);
  const repeat = checked.findIndex((_, index) => onStay.has(digests[index]!));
  if (repeat >= 0) {
    return { ok: false as const, reason: `${checked[repeat]!.doc.documentType} is already on this booking. Please add a different photo for it.` as string };
  }
  const hashesReady = await ensureDocumentHashes();

  const result = await db.transaction(async (tx) => {
    const existing = (await tx.select().from(guests).where(eq(guests.phone, phone)).orderBy(desc(guests.updatedAt)).limit(1))[0];
    const guest = existing
      ? (await tx.update(guests).set({
          fullName: input.fullName.trim(),
          email: input.email?.trim() || existing.email,
          address: input.address?.trim() || existing.address,
          city: input.city?.trim() || existing.city,
          state: input.state?.trim() || existing.state,
          country: input.country?.trim() || existing.country,
          updatedAt: new Date(),
        }).where(eq(guests.id, existing.id)).returning())[0]
      : (await tx.insert(guests).values({
          fullName: input.fullName.trim(),
          phone,
          email: input.email?.trim() || null,
          address: input.address?.trim() || null,
          city: input.city?.trim() || null,
          state: input.state?.trim() || null,
          country: input.country?.trim() || null,
        }).returning())[0];

    if (!guest) throw new Error("Could not save guest");

    const pair = (await tx.select().from(bookingGuests).where(and(eq(bookingGuests.bookingId, found.booking.id), eq(bookingGuests.guestId, guest.id))).limit(1))[0];
    if (!pair) {
      await tx.insert(bookingGuests).values({ bookingId: found.booking.id, guestId: guest.id, isPrimary: true });
    }

    // Put the guest's own number on the booking when the booking cannot reach
    // them: an OTA booking carries the channel's relay number (or none), and
    // every WhatsApp action, the scheduled messages and the arrival-pack phone
    // check all read bookings.guest_phone. The guest typed this number
    // themselves through their private link, so it is the best one we have.
    // A direct booking keeps the number it was made with. The number it
    // replaces is kept in the note.
    const reachable = whatsappReadyPhone(input.phone);
    const bookingPhone = normalisePhone(found.booking.guestPhone);
    if (
      reachable &&
      bookingPhone !== phone &&
      (OTA_SOURCES.has(found.booking.source) || bookingPhone === null)
    ) {
      const was = found.booking.guestPhone ?? "none";
      await tx
        .update(bookings)
        .set({
          guestPhone: reachable,
          note: sql`concat_ws(' | ', ${bookings.note}, ${`Phone from pre-arrival form; booking had ${was}`}::text)`,
          updatedAt: new Date(),
        })
        .where(eq(bookings.id, found.booking.id));

      // Trigger scheduling now that the guest has provided their WhatsApp number.
      // This is especially important for OTA bookings that previously had no phone.
      await scheduleForBooking(found.booking, new Date());
    }

    // Documents the owner already rejected are superseded by this upload.
    // Without this they would sit alongside the new ones and hold the stay
    // out of "ready" for ever, because readiness asks that EVERY live document
    // be verified. They are soft-deleted, not removed: the row, the file and
    // the rejection reason all survive for the record.
    await tx
      .update(guestDocuments)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(guestDocuments.bookingId, found.booking.id),
          replacing.length
            ? or(eq(guestDocuments.status, "rejected"), inArray(guestDocuments.id, replacing))
            : eq(guestDocuments.status, "rejected"),
          isNull(guestDocuments.deletedAt),
        ),
      );

    // A grouped upload also supersedes any earlier ungrouped one, so the stay
    // is judged on one ID per guest and nothing else.
    if (input.party) {
      await tx
        .update(guestDocuments)
        .set({ deletedAt: new Date() })
        .where(
          and(
            eq(guestDocuments.bookingId, found.booking.id),
            isNull(guestDocuments.deletedAt),
            sql`${guestDocuments.id} NOT IN (SELECT document_id FROM guest_document_slots)`,
          ),
        );
    }

    const uploadedAt = new Date();

    for (const [index, { doc, bytes, mimeType }] of checked.entries()) {
      const [inserted] = await tx.insert(guestDocuments).values({
        guestId: guest.id,
        bookingId: found.booking.id,
        documentType: doc.documentType.trim(),
        documentNumber: doc.documentNumber?.trim() || null,
        source: doc.source?.trim() || "upload",
        originalFilename: doc.originalFilename?.trim() || null,
        mimeType,
        sizeBytes: bytes.length,
        fileData: sealFile(bytes),
        // Waits for management's Verify in the console (owner's rule, 13 Dec 2026):
        // an upload proves only that a file arrived, not that it is an ID.
        status: "submitted",
        verifiedAt: null,
        verifiedBy: null,
      }).returning({ id: guestDocuments.id });
      const slot = meta[index];
      if (slot && inserted) {
        await tx.execute(sql`
          INSERT INTO guest_document_slots (document_id, booking_id, slot, guest_name, guest_age, id_type, side)
          VALUES (${inserted.id}, ${found.booking.id}, ${slot.slot}, ${slot.name}, ${slot.age}, ${slot.idType}, ${slot.side})`);
      }
      if (hashesReady && inserted) {
        await tx.execute(sql`
          INSERT INTO guest_document_hashes (document_id, booking_id, sha256)
          VALUES (${inserted.id}, ${found.booking.id}, ${digests[index]!}) ON CONFLICT DO NOTHING`);
      }
    }

    await tx.update(guestOnboarding).set({
      status: "submitted",
      completedAt: uploadedAt,
    }).where(eq(guestOnboarding.id, found.onboarding.id));

    // Alert owner via Telegram that guest submitted documents
    await notifyOwner({
      event: "documents_uploaded",
      title: `Guest submitted ID documents`,
      body: `${found.booking.guestName ?? "Guest"} (${found.booking.checkIn} → ${found.booking.checkOut}) uploaded ${checked.length} document${checked.length === 1 ? "" : "s"} for review.`,
      href: `/admin/guests#stay-${found.booking.id}`,
      dedupeKey: `guest-docs-submitted:${found.booking.id}:${uploadedAt.getTime()}`,
    }, uploadedAt).catch((err) => {
      logger.warn({ err, bookingId: found.booking.id }, "Failed to send Telegram alert for guest document submission");
    });

    return guest;
  });

  return { ok: true as const, guest: result, bookingId: found.booking.id, slots: [...new Set(meta.map((m) => m.slot))] };
}

export async function listAdminGuestStays() {
  const rows = await db
    .select({
      bookingId: bookings.id,
      reference: bookings.reference,
      source: bookings.source,
      externalRef: bookings.externalRef,
      createdAt: bookings.createdAt,
      guestName: bookings.guestName,
      guestPhone: bookings.guestPhone,
      checkIn: bookings.checkIn,
      checkOut: bookings.checkOut,
      guests: bookings.guests,
      pets: bookings.pets,
      status: bookings.status,
      grossPaise: bookings.grossPaise,
      receivedPaise: bookings.receivedPaise,
      onboardingStatus: guestOnboarding.status,
      verificationDeadline: guestOnboarding.verificationDeadline,
      onboardingId: guestOnboarding.id,
    })
    .from(bookings)
    .leftJoin(guestOnboarding, eq(guestOnboarding.bookingId, bookings.id))
    // Latest booking first; the admin table re-sorts on any column.
    .orderBy(desc(bookings.createdAt));

  // Deposit status per booking
  const depositRows = await db
    .select({
      bookingId: bookingSecurityDeposits.bookingId,
      token: bookingSecurityDeposits.token,
      amountPaise: bookingSecurityDeposits.amountPaise,
      paymentStatus: securityDepositPayments.status,
      refundStatus: securityDepositRefunds.status,
    })
    .from(bookingSecurityDeposits)
    .leftJoin(
      securityDepositPayments,
      and(
        eq(securityDepositPayments.depositId, bookingSecurityDeposits.id),
        eq(securityDepositPayments.status, "captured"),
      ),
    )
    .leftJoin(
      securityDepositRefunds,
      and(
        eq(securityDepositRefunds.paymentId, securityDepositPayments.id),
        inArray(securityDepositRefunds.status, ["pending", "processed"]),
      ),
    );

  const depositStatusByBooking = new Map<string, "none" | "pending" | "paid" | "refunded" | "refund_pending">();
  for (const d of depositRows) {
    let status: "none" | "pending" | "paid" | "refunded" | "refund_pending" = "none";
    if (d.paymentStatus === "captured") {
      if (d.refundStatus === "processed") status = "refunded";
      else if (d.refundStatus === "pending") status = "refund_pending";
      else status = "paid";
    } else if (d.token) {
      status = "pending";
    }
    depositStatusByBooking.set(d.bookingId, status);
  }

  const documents = await db
    .select({ bookingId: guestDocuments.bookingId, status: guestDocuments.status })
    .from(guestDocuments)
    .where(isNull(guestDocuments.deletedAt));

  const counts = new Map<string, { pending: number; submitted: number; verified: number; rejected: number }>();
  const statuses = new Map<string, Array<{ status: string }>>();
  for (const d of documents) {
    const c = counts.get(d.bookingId) ?? { pending: 0, submitted: 0, verified: 0, rejected: 0 };
    c[d.status] += 1;
    counts.set(d.bookingId, c);
    const list = statuses.get(d.bookingId) ?? [];
    list.push({ status: d.status });
    statuses.set(d.bookingId, list);
  }
  // Guests named on the uploaded IDs, to set against the booked count.
  const listed = await listedGuestCounts();
  const covered = await partyCoverageLookup();
  return rows.map((row) => ({
    ...row,
    // The documents are the source of truth: an admin upload is the owner's
    // own acceptance, so a stay whose every ID he uploaded reads as verified
    // even though no onboarding row was ever created or touched. Files alone
    // never make a stay verified while a listed guest has no ID on file.
    onboardingStatus: effectiveOnboardingStatus(row.onboardingStatus, statuses.get(row.bookingId) ?? [], covered(row.bookingId, row.guests)),
    guestsListed: listed.get(row.bookingId) ?? null,
    documents: counts.get(row.bookingId) ?? { pending: 0, submitted: 0, verified: 0, rejected: 0 },
    depositStatus: depositStatusByBooking.get(row.bookingId) ?? "none",
  }));
}

/**
 * Are this stay's IDs fully verified — by the row, or by the documents?
 *
 * The single answer used by the management pack and by the console's readiness
 * badge. The row alone is not enough: an admin upload creates the documents and
 * marks them verified without ever opening an onboarding row, which is what
 * made the pack refuse a stay the owner had just filed.
 */
export async function stayIdsVerified(bookingId: string): Promise<boolean> {
  const row = (
    await db.select({ status: guestOnboarding.status })
      .from(guestOnboarding)
      .where(eq(guestOnboarding.bookingId, bookingId))
      .limit(1)
  )[0];
  // Every guest the booking lists needs a verified ID, whatever the row says (owner's rule, 14 Dec 2026).
  if (!(await partyCovered(bookingId))) return false;
  if (row?.status === "verified") return true;
  if (await someSideMissing(bookingId)) return false;

  const documents = await db
    .select({ status: guestDocuments.status })
    .from(guestDocuments)
    .where(and(eq(guestDocuments.bookingId, bookingId), isNull(guestDocuments.deletedAt)));
  return documentsSayVerified(documents);
}

async function someSideMissing(bookingId: string): Promise<boolean> {
  const rows = await slotsForBooking(bookingId);
  return [...new Set(rows.map((r) => r.slot))].some((slot) => missingSides(rows.filter((r) => r.slot === slot)).length > 0);
}

/**
 * A stay with some guests' IDs still missing waits on the guest again: the
 * row goes back to pending, so the ID reminder (with the same link) carries on.
 */
export async function markStayAwaitingGuests(bookingId: string): Promise<void> {
  await db.update(guestOnboarding)
    .set({ status: "pending", completedAt: null })
    .where(and(eq(guestOnboarding.bookingId, bookingId), inArray(guestOnboarding.status, ["verified", "submitted"])));
}

const PARTY_RECHECK_KEY = "ids.recheck.partyCoverage.v1";

/**
 * Once, on the first start with the every-guest rule: stays already marked
 * verified while a listed guest has no verified ID go back to waiting on the
 * guest. Sends nothing. The ID reminder is put back on its usual schedule (the
 * next 10 am, 3 pm or 8 pm slot in the 48 hours before check-in), so the guest hears at the normal time, with their link.
 */
export async function recheckPartyCoverageOnce(now = new Date()): Promise<void> {
  try {
    const done = await pool.query("SELECT 1 FROM app_settings WHERE key = $1", [PARTY_RECHECK_KEY]);
    if (done.rowCount) return;
    const { rows } = await pool.query<{ booking_id: string; check_in: string; check_out: string }>(
      `SELECT o.booking_id, b.check_in::text, b.check_out::text
         FROM guest_onboarding o JOIN bookings b ON b.id = o.booking_id
        WHERE o.status = 'verified' AND b.status = 'confirmed'
          AND b.check_out >= (now() AT TIME ZONE 'Asia/Kolkata')::date`,
    );
    const reopened: string[] = [];
    for (const row of rows) {
      if (await partyCovered(row.booking_id)) continue;
      await markStayAwaitingGuests(row.booking_id);
      const next = nextRepeat("verification_reminder", row.check_in, row.check_out, now);
      if (next) {
        await pool.query(
          `UPDATE whatsapp_messages SET status = 'pending', send_after = $2, error = NULL, updated_at = now()
            WHERE booking_id = $1 AND kind = 'verification_reminder' AND status = 'cancelled' AND paused_at IS NULL`,
          [row.booking_id, next],
        );
      }
      reopened.push(row.booking_id);
    }
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [PARTY_RECHECK_KEY, JSON.stringify({ at: now.toISOString(), checked: rows.length, reopened: reopened.length })],
    );
    logger.info({ checked: rows.length, reopened: reopened.length, bookingIds: reopened }, "Party ID re-check done: stays missing a guest's ID wait on the guest again");
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Party ID re-check failed; it will try again on the next start");
  }
}

/** For lists of stays: whether each guest a booking lists has a verified ID, from one read. */
export async function partyCoverageLookup(): Promise<(bookingId: string, guests: number | null | undefined) => boolean> {
  const coverage = await verifiedGuestCoverageAll();
  return (bookingId, guests) =>
    idsCoverParty({ ...(coverage.get(bookingId) ?? { verifiedGuests: 0, slotted: false }), partySize: guests ?? null });
}

/** Whether each guest the booking lists has a verified ID (see idsCoverParty). */
export async function partyCovered(bookingId: string): Promise<boolean> {
  const booking = (await db.select({ guests: bookings.guests }).from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
  return idsCoverParty({ ...(await verifiedGuestCoverage(bookingId)), partySize: booking?.guests ?? null });
}

/**
 * A rejected ID stops counting once a newer one for that guest is accepted, however it arrived (upload page,
 * chat, email or console). Soft-deleted: the file and its reason stay on record.
 */
export async function retireRejections(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db.update(guestDocuments).set({ deletedAt: new Date() })
    .where(and(inArray(guestDocuments.id, ids), eq(guestDocuments.status, "rejected"), isNull(guestDocuments.deletedAt)));
}

const REPLACED_REJECTIONS_KEY = "ids.clear.replacedRejections.v1";

/**
 * Once, for stays left behind before the rule above: a guest who already has an accepted ID is no longer asked
 * for the one turned down earlier, whichever side came (owner's call, 29 Dec 2026). Sends nothing itself.
 */
export async function clearReplacedRejectionsOnce(): Promise<void> {
  try {
    const done = await pool.query("SELECT 1 FROM app_settings WHERE key = $1", [REPLACED_REJECTIONS_KEY]);
    if (done.rowCount) return;
    const { rows } = await pool.query<{ booking_id: string }>(
      `SELECT DISTINCT d.booking_id FROM guest_documents d JOIN bookings b ON b.id = d.booking_id
        WHERE d.status = 'rejected' AND d.deleted_at IS NULL AND b.status = 'confirmed'
          AND b.check_out >= (now() AT TIME ZONE 'Asia/Kolkata')::date`,
    );
    for (const { booking_id: bookingId } of rows) {
      const files = await slotsForBooking(bookingId);
      const accepted = files.filter((f) => f.status === "verified");
      const old = files.filter((f) => f.status === "rejected" && accepted.some((a) => a.slot === f.slot));
      if (!old.length) continue;
      await retireRejections(old.map((f) => f.documentId));
      // The deposit request and check-in messages wait on the row, so a stay that is now complete says so there too.
      const stayVerified = await markStayVerifiedFromDocuments(bookingId, "claude");
      const slots = new Set(old.map((f) => f.slot));
      const onFile = accepted.filter((a) => slots.has(a.slot)).map((a) => `Guest ${a.slot}: ${a.idType} ${a.side}`);
      logger.info({ bookingId, cleared: old.length, onFile, stayVerified }, "Replaced ID rejections cleared");
    }
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [REPLACED_REJECTIONS_KEY, JSON.stringify({ at: new Date().toISOString(), checked: rows.length })],
    );
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "Clearing replaced ID rejections failed; it will try again on the next start");
  }
}

/**
 * After an admin upload, record what the documents already prove.
 *
 * The owner uploading and marking the files verified *is* the verification, so
 * the onboarding row must agree — otherwise the console still says "not
 * verified" and the management pack refuses with "Guest ID verification is not
 * complete yet" for the very stay he just filed. Never un-verifies and never
 * lifts a block: only a set of live documents that are all verified flips the
 * row, and a rejected document leaves it exactly as it was.
 */
export async function markStayVerifiedFromDocuments(bookingId: string, admin: string): Promise<boolean> {
  await retireRejections(replacedRejections(await slotsForBooking(bookingId)));
  const rows = await db
    .select({ status: guestDocuments.status })
    .from(guestDocuments)
    .where(and(eq(guestDocuments.bookingId, bookingId), isNull(guestDocuments.deletedAt)));
  if (!documentsSayVerified(rows)) return false;
  // Every guest the booking lists needs a verified ID, not just every file on hand (owner's rule, 14 Dec 2026).
  if (!(await partyCovered(bookingId))) return false;
  // The owner's own Verify always wins; Claude's check also needs every side.
  if (admin === "claude" && (await someSideMissing(bookingId))) return false;

  const existing = (
    await db.select({ id: guestOnboarding.id, status: guestOnboarding.status })
      .from(guestOnboarding)
      .where(eq(guestOnboarding.bookingId, bookingId))
      .limit(1)
  )[0];

  const now = new Date();
  if (existing) {
    if (existing.status === "verified") return true;
    await db
      .update(guestOnboarding)
      .set({ status: "verified", completedAt: now })
      .where(eq(guestOnboarding.id, existing.id));
  } else {
    const booking = (await db.select({ checkIn: bookings.checkIn, checkOut: bookings.checkOut }).from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
    if (!booking) return false;
    // A row is needed for everything downstream (readiness, the reminder
    // schedule); the token is never sent, so its hash is of a value nobody
    // can use.
    await db.insert(guestOnboarding).values({
      bookingId,
      tokenHash: hashToken(makeGuestOnboardingToken()),
      expiresAt: linkExpiry(booking.checkOut),
      verificationDeadline: deadlineForIssue(booking.checkIn, booking.checkOut),
      status: "verified",
      completedAt: now,
    });
  }
  logger.info({ bookingId, admin }, "All IDs verified by admin; stay marked verified");
  return true;
}

/**
 * The owner's own view of the documents filed for one stay.
 *
 * Separate from listManagementDocuments even though the shape is close: that
 * one is reached with a bearer token that management holds, this one with the
 * admin session. Sharing a function between them would mean one edit could
 * widen management's access by accident, and what management may see is the
 * whole point of the management path.
 *
 * `fileData` is deliberately not selected — a list of six scans would be
 * megabytes of base64 in a JSON response nobody reads. The bytes come one at
 * a time from getAdminDocument.
 */
export async function listAdminDocuments(bookingId: string) {
  const [rows, slots] = await Promise.all([listAdminDocumentRows(bookingId), slotsForBooking(bookingId)]);
  const bySlot = new Map(slots.map((row) => [row.documentId, row]));
  // Which guest and side each file is, for the per-guest review. Null for an
  // earlier upload made before IDs were grouped by guest.
  return rows.map((row) => {
    const s = bySlot.get(row.id);
    return { ...row, guest: s ? { slot: s.slot, name: s.guestName, age: s.guestAge, idType: s.idType, side: s.side } : null };
  });
}

function listAdminDocumentRows(bookingId: string) {
  return db
    .select({
      id: guestDocuments.id,
      documentType: guestDocuments.documentType,
      documentNumber: guestDocuments.documentNumber,
      originalFilename: guestDocuments.originalFilename,
      mimeType: guestDocuments.mimeType,
      sizeBytes: guestDocuments.sizeBytes,
      status: guestDocuments.status,
      rejectionReason: guestDocuments.rejectionReason,
      uploadedAt: guestDocuments.uploadedAt,
      verifiedAt: guestDocuments.verifiedAt,
      verifiedBy: guestDocuments.verifiedBy,
    })
    .from(guestDocuments)
    .where(and(eq(guestDocuments.bookingId, bookingId), isNull(guestDocuments.deletedAt)))
    .orderBy(desc(guestDocuments.uploadedAt));
}

/**
 * The owner's correction of a file filed under the wrong guest. Its status stays; the stay is then
 * counted again, so it reads as verified only when every booked guest has a verified ID.
 */
export async function moveDocumentToGuest(bookingId: string, documentId: string, slot: number | null, newName: string) {
  const booking = (await db.select({ guests: bookings.guests }).from(bookings).where(eq(bookings.id, bookingId)).limit(1))[0];
  if (!booking) return { ok: false as const, reason: "Booking not found" };
  const rows = await slotsForBooking(bookingId);
  const target = moveTarget(rows, documentId, slot, newName, booking.guests ?? 1);
  if ("problem" in target) return { ok: false as const, reason: target.problem };
  const doc = rows.find((row) => row.documentId === documentId)!;
  const age = rows.find((row) => row.slot === target.slot && row.documentId !== documentId)?.guestAge ?? doc.guestAge;
  await pool.query("UPDATE guest_document_slots SET slot = $2, guest_name = $3, guest_age = $4 WHERE document_id = $1", [documentId, target.slot, target.name, age]);
  await db.update(guestDocuments)
    .set({ documentType: documentLabel(target.slot, doc.idType, doc.side, target.name) })
    .where(and(eq(guestDocuments.id, documentId), eq(guestDocuments.bookingId, bookingId)));
  const stayVerified = await markStayVerifiedFromDocuments(bookingId, "admin");
  if (!stayVerified && !(await partyCovered(bookingId))) await markStayAwaitingGuests(bookingId);
  return { ok: true as const, slot: target.slot, guestName: target.name, stayVerified };
}

/** One document's bytes, scoped to its booking so an id alone is not enough. */
export async function getAdminDocument(bookingId: string, documentId: string) {
  const row =
    (await db
      .select()
      .from(guestDocuments)
      .where(
        and(
          eq(guestDocuments.id, documentId),
          eq(guestDocuments.bookingId, bookingId),
          isNull(guestDocuments.deletedAt),
        ),
      )
      .limit(1))[0] ?? null;
  const document = authoriseAdminDocument(bookingId, documentId, row);
  return document ? { ...document, fileData: openFile(document.fileData) } : null;
}

/**
 * The owner's veto: these documents will not do, ask again.
 *
 * Un-verifies every live document for the stay, records why, and puts the
 * onboarding row back to pending so the stay stops reading as settled. It does
 * NOT send anything — issuing the new link is createOrRefreshOnboarding's job,
 * and keeping them apart means a rejection is never silently accompanied by a
 * message the owner did not see go out.
 *
 * Returns how many documents were rejected, so a caller can tell the owner
 * that something actually happened rather than reporting success on a no-op.
 */
export async function rejectGuestDocuments(
  bookingId: string,
  reason: string | null,
  admin: string,
  slot?: number | null,
) {
  // One guest's ID only, when a guest is named; the rest stay as they are.
  const onlyIds = slot ? await documentIdsForSlot(bookingId, slot) : null;
  if (onlyIds && onlyIds.length === 0) return { rejected: 0 };
  const scope = onlyIds
    ? and(eq(guestDocuments.bookingId, bookingId), isNull(guestDocuments.deletedAt), sql`${guestDocuments.id} = ANY(${`{${onlyIds.join(",")}}`}::uuid[])`)
    : and(eq(guestDocuments.bookingId, bookingId), isNull(guestDocuments.deletedAt));

  const live = await db.select({ id: guestDocuments.id }).from(guestDocuments).where(scope);

  if (live.length === 0) return { rejected: 0 };

  await db
    .update(guestDocuments)
    .set({
      status: "rejected",
      rejectionReason: reason?.trim() || null,
      verifiedAt: new Date(),
      verifiedBy: admin,
    })
    .where(scope);

  await db
    .update(guestOnboarding)
    .set({ status: "pending", completedAt: null })
    .where(eq(guestOnboarding.bookingId, bookingId));

  return { rejected: live.length };
}

/**
 * A guest whose ID Claude just turned down keeps the link they have and at least RESEND_GRACE_HOURS to use it.
 * Without this, a rejection near the deadline made the next message issue a new link, which ends the one
 * already open on the guest's upload page.
 */
export async function allowReupload(booking: { id: string; checkOut: string }, now = new Date()): Promise<void> {
  const grace = new Date(now.getTime() + RESEND_GRACE_HOURS * 60 * 60 * 1000);
  const checkOutAt = new Date(`${booking.checkOut}T${CHECK_OUT_LOCAL}`);
  const until = grace < checkOutAt ? grace : checkOutAt;
  await db.update(guestOnboarding)
    .set({ verificationDeadline: sql`greatest(${guestOnboarding.verificationDeadline}, ${until.toISOString()}::timestamptz)` })
    .where(and(eq(guestOnboarding.bookingId, booking.id), eq(guestOnboarding.status, "pending")));
}

/** The reason on the documents currently rejected for a booking, or null. */
/**
 * What the pre-arrival page needs to show one card per guest: the booked
 * count, guests already accepted (locked), guests rejected with the reason,
 * and the rates for any extra guest.
 */
export async function partyForPage(bookingId: string) {
  const rows = await slotsForBooking(bookingId);
  const verified = (await db.select({ status: guestOnboarding.status }).from(guestOnboarding).where(eq(guestOnboarding.bookingId, bookingId)).limit(1))[0]?.status === "verified";
  const all = [...new Set(rows.map((r) => r.slot))].sort((a, b) => a - b).map((slot) => {
    const mine = rows.filter((r) => r.slot === slot);
    const down = mine.find((r) => r.status === "rejected");
    const owed = down || verified ? [] : missingSides(mine);
    return {
      slot, name: mine[0]!.guestName, age: mine[0]!.guestAge, idType: mine[0]!.idType,
      rejected: Boolean(down) || owed.length > 0,
      reason: down ? down.rejectionReason : owed.length ? `The ${owed.join(" and ").toLowerCase()} is still needed. Add both sides here; one photo showing both is fine.` : null,
      // Nothing of theirs has been accepted, so the guest may remove the entry if the booking doesn't need it.
      removable: mine.every((r) => r.status === "rejected"),
    };
  });
  return {
    accepted: all.filter((g) => !g.rejected).map(({ slot, name, age, idType }) => ({ slot, name, age, idType })),
    rejected: all.filter((g) => g.rejected).map(({ slot, name, age, idType, reason, removable }) => ({ slot, name, age, idType, reason, removable })),
  };
}

/** The guest drops a turned-down entry the booking doesn't need: a wrong name or a duplicate. The files stay on record. */
export async function removeTurnedDownGuest(bookingId: string, booked: number, slot: number): Promise<"removed" | "needed" | "no"> {
  const rows = await slotsForBooking(bookingId);
  const mine = rows.filter((r) => r.slot === slot);
  if (!mine.length || mine.some((r) => r.status !== "rejected")) return "no";
  if (new Set(rows.map((r) => r.slot)).size - 1 < Math.max(1, booked)) return "needed";
  await retireRejections(mine.map((r) => r.documentId));
  await markStayVerifiedFromDocuments(bookingId, "claude");
  return "removed";
}

export async function currentRejection(bookingId: string): Promise<{ reason: string | null } | null> {
  const row = (
    await db
      .select({ reason: guestDocuments.rejectionReason })
      .from(guestDocuments)
      .where(
        and(
          eq(guestDocuments.bookingId, bookingId),
          eq(guestDocuments.status, "rejected"),
          isNull(guestDocuments.deletedAt),
        ),
      )
      .orderBy(desc(guestDocuments.verifiedAt))
      .limit(1)
  )[0];
  return row ? { reason: row.reason } : null;
}

export async function verifyGuestDocuments(bookingId: string, verified: boolean, admin: string) {
  await db.update(guestDocuments).set({
    status: verified ? "verified" : "rejected",
    verifiedAt: new Date(),
    verifiedBy: admin,
  }).where(and(eq(guestDocuments.bookingId, bookingId), isNull(guestDocuments.deletedAt)));

  // Verifying the files on hand doesn't verify the stay while a listed guest has no ID yet: it waits on the guest.
  const stayStatus = !verified ? "blocked" : (await partyCovered(bookingId)) ? "verified" : "pending";
  await db.update(guestOnboarding).set({
    status: stayStatus,
  }).where(eq(guestOnboarding.bookingId, bookingId));
}

/**
 * Admin manual document upload.
 * Owner can upload a document (PDF/JPG/PNG) on behalf of a guest.
 * The document is marked as verified immediately (owner-uploaded = pre-verified).
 */
export async function adminUploadDocument(input: {
  bookingId: string;
  documentType: string;
  documentNumber: string | null;
  originalFilename: string;
  mimeType: string;
  fileData: Buffer;
  uploadedBy: string;
  guestName?: string | null;
  guestAge?: string | null;
  idType?: string | null;
  side?: string | null;
}) {
  const booking = (await db.select().from(bookings).where(eq(bookings.id, input.bookingId)).limit(1))[0];
  if (!booking) return { ok: false as const, reason: "Booking not found" as const };

  if (!booking.guestPhone) return { ok: false as const, reason: "This booking has no phone number yet. Add one with Edit details, then upload." as const };
  const guest = await guestForBooking(booking);
  if (!guest) return { ok: false as const, reason: "This booking has no phone number yet. Add one with Edit details, then upload." as const };

  // Validate mime type
  const allowedMimes = ["application/pdf", "image/jpeg", "image/png", "image/jpg"];
  if (!allowedMimes.includes(input.mimeType)) {
    return { ok: false as const, reason: "Invalid file type. Only PDF, JPG, PNG allowed." as const };
  }

  // Size check (15MB)
  if (input.fileData.length > 15 * 1024 * 1024) {
    return { ok: false as const, reason: "File too large. Max 15MB." as const };
  }

  const uploadedAt = new Date();
  const sealed = sealFile(input.fileData);

  const [inserted] = await db.insert(guestDocuments).values({
    guestId: guest.id,
    bookingId: input.bookingId,
    documentType: input.documentType.trim(),
    documentNumber: input.documentNumber?.trim() || null,
    source: "admin_manual",
    originalFilename: input.originalFilename.trim(),
    mimeType: input.mimeType,
    sizeBytes: input.fileData.length,
    fileData: sealed,
    status: "verified",
    verifiedAt: uploadedAt,
    verifiedBy: input.uploadedBy,
  }).returning({ id: guestDocuments.id });

  // Link to guest slot if guest info provided
  if (input.guestName && inserted) {
    // Find or create a slot for this guest
    const existingSlots = await slotsForBooking(input.bookingId);
    const existingGuest = existingSlots.find(s => s.guestName.toLowerCase() === input.guestName!.toLowerCase());
    let slotNum: number;
    if (existingGuest) {
      slotNum = existingGuest.slot;
    } else {
      // Assign next available slot
      const used = new Set(existingSlots.map(s => s.slot));
      slotNum = 1;
      while (used.has(slotNum)) slotNum++;
    }

    await db.execute(sql`
      INSERT INTO guest_document_slots (document_id, booking_id, slot, guest_name, guest_age, id_type, side)
      VALUES (${inserted.id}, ${input.bookingId}, ${slotNum}, ${input.guestName}, ${input.guestAge ?? "adult"}, ${input.idType ?? "aadhaar"}, ${input.side ?? "Front"})
      ON CONFLICT (document_id) DO UPDATE SET
        guest_name = ${input.guestName},
        guest_age = ${input.guestAge ?? "adult"},
        id_type = ${input.idType ?? "aadhaar"},
        side = ${input.side ?? "Front"}`);
  }

  // The owner uploading and marking the file verified is the verification:
  // record it on the stay so the console and the management pack agree.
  await markStayVerifiedFromDocuments(input.bookingId, input.uploadedBy).catch((err) => {
    logger.warn({ err, bookingId: input.bookingId }, "Could not mark the stay verified after an admin upload");
  });

  // Log the activity
  await notifyOwner({
    event: "documents_uploaded",
    title: `Admin uploaded document`,
    body: `${input.uploadedBy} uploaded ${input.documentType} for ${input.guestName ?? booking.guestName ?? "guest"} (${booking.checkIn} → ${booking.checkOut}).`,
    href: `/admin/guests#stay-${input.bookingId}`,
    dedupeKey: `admin-doc-upload:${input.bookingId}:${inserted.id}:${uploadedAt.getTime()}`,
  }, uploadedAt).catch((err) => {
    logger.warn({ err, bookingId: input.bookingId }, "Failed to send Telegram alert for admin document upload");
  });

  return { ok: true as const, documentId: inserted.id };
}

/**
 * The guest row a booking's documents hang from.
 *
 * `guest_documents` needs a guest, and the guest row is normally created when
 * the guest fills the pre-arrival form themselves. A stay imported from an OTA
 * often has a phone but no row yet, and the phone arrives in the channel's own
 * format — so looking it up with the booking's raw string answered
 * "Guest not found" for a guest who is right there. Look up every shape the
 * number may have been stored in, and create the row when none matches: an
 * admin uploading on the guest's behalf is doing exactly what the form would
 * have done.
 */
async function guestForBooking(booking: typeof bookings.$inferSelect) {
  const phones = guestLookupPhones(booking.guestPhone);
  if (!phones.length) return null;

  for (const phone of phones) {
    const found = (await db.select().from(guests).where(eq(guests.phone, phone)).orderBy(desc(guests.updatedAt)).limit(1))[0];
    if (found) return found;
  }

  const [created] = await db.insert(guests).values({
    fullName: booking.guestName?.trim() || "Guest",
    phone: phones[0],
  }).returning();
  return created ?? null;
}

/**
 * Files a whole stack of IDs for one stay in a single call.
 *
 * The owner drops every photo he has for a booking; `sortStack` decides which
 * guest and which side each one is from the filename and the guest list, and
 * the answer is returned so the console can show exactly what landed where.
 * Every document is marked verified, as with the single admin upload.
 */
export async function adminUploadStack(input: {
  bookingId: string;
  uploadedBy: string;
  files: Array<{ filename: string; mimeType: string; fileData: Buffer }>;
  /** Hold the files for review unless they pass the pre-arrival page's ID rule (emailed IDs). */
  checkRules?: boolean;
  /** Sorts the files from what is on them (emailed IDs); null falls back to the file names. */
  sortWith?: (party: StackGuest[], leadName: string | null) => Promise<StackAssignment[] | null>;
  /** When sortWith can't tell whose a file is, file nothing (reason "unsorted") instead of sorting by file name. */
  holdUnsorted?: boolean;
}) {
  const booking = (await db.select().from(bookings).where(eq(bookings.id, input.bookingId)).limit(1))[0];
  if (!booking) return { ok: false as const, reason: "Booking not found" as const };
  if (!booking.guestPhone) return { ok: false as const, reason: "This booking has no phone number yet. Add one with Edit details, then upload." as const };

  const guest = await guestForBooking(booking);
  if (!guest) return { ok: false as const, reason: "This booking has no phone number yet. Add one with Edit details, then upload." as const };

  if (!input.files.length) return { ok: false as const, reason: "No files uploaded." as const };
  if (input.files.length > MAX_FILES_PER_SUBMIT) {
    return { ok: false as const, reason: `Too many files in one go. Max ${MAX_FILES_PER_SUBMIT}.` as const };
  }

  const allowedMimes = ["application/pdf", "image/jpeg", "image/png", "image/jpg"];
  for (const file of input.files) {
    if (!allowedMimes.includes(file.mimeType)) {
      return { ok: false as const, reason: `${file.filename}: only PDF, JPG and PNG are accepted.` as const };
    }
    if (file.fileData.length > 15 * 1024 * 1024) {
      return { ok: false as const, reason: `${file.filename} is larger than 15MB.` as const };
    }
  }

  const existing = await slotsForBooking(input.bookingId);
  const party: StackGuest[] = [];
  const seen = new Set<number>();
  const filledSlots = new Set(existing.filter((row) => row.status !== "rejected").map((row) => row.slot));
  for (const row of existing) {
    if (seen.has(row.slot)) continue;
    seen.add(row.slot);
    party.push({ slot: row.slot, name: row.guestName, age: row.guestAge === "child" ? "child" : "adult", filled: filledSlots.has(row.slot) });
  }
  // Guests the booking lists who have no ID on file yet are open places for the next ID (sent later, by link or in the chat).
  if (party.length) {
    const booked = Math.min(8, Math.max(1, booking.guests ?? 1));
    for (let slot = 1; slot <= booked; slot += 1) {
      if (!seen.has(slot)) party.push({ slot, name: `Guest ${slot}`, age: "adult" });
    }
    party.sort((a, b) => a.slot - b.slot);
  }
  if (!party.length) {
    const count = Math.min(8, Math.max(1, booking.guests ?? 1));
    const single = booking.guestName?.trim();
    for (let slot = 1; slot <= count; slot += 1) {
      party.push({ slot, name: count === 1 && single ? single : `Guest ${slot}`, age: "adult" });
    }
  }

  const read = input.sortWith ? await input.sortWith(party, booking.guestName ?? null) : null;
  if (!read && input.holdUnsorted) return { ok: false as const, reason: "unsorted" as const };
  const assignments = read ?? sortStack(input.files, party);
  const fromEmail = input.uploadedBy.startsWith("email:");
  const fromChat = input.uploadedBy.startsWith("whatsapp:");
  // Nobody has looked at emailed or chat IDs, so they always wait for the check, like a guest's own upload.
  const held = (input.checkRules
    ? stackProblem(assignments, booking.guests ?? party.length, [...seen])
    : null) ?? (fromEmail || fromChat ? "nobody has opened them yet." : null);
  const uploadedAt = new Date();
  const filed: Array<{ documentId: string; filename: string; slot: number; side: string; guestName: string; documentType: string }> = [];

  for (const [index, file] of input.files.entries()) {
    const placed = assignments[index];
    const [inserted] = await db.insert(guestDocuments).values({
      guestId: guest.id,
      bookingId: input.bookingId,
      documentType: placed.documentType,
      documentNumber: null,
      source: "admin_stack",
      originalFilename: file.filename.trim().slice(0, 200),
      mimeType: file.mimeType,
      sizeBytes: file.fileData.length,
      fileData: sealFile(file.fileData),
      status: held ? "submitted" : "verified",
      verifiedAt: held ? null : uploadedAt,
      verifiedBy: held ? null : input.uploadedBy,
    }).returning({ id: guestDocuments.id });

    await db.execute(sql`
      INSERT INTO guest_document_slots (document_id, booking_id, slot, guest_name, guest_age, id_type, side)
      VALUES (${inserted.id}, ${input.bookingId}, ${placed.slot}, ${placed.guestName}, ${placed.guestAge}, ${placed.idType}, ${placed.side})
      ON CONFLICT (document_id) DO UPDATE SET
        slot = ${placed.slot},
        guest_name = ${placed.guestName},
        guest_age = ${placed.guestAge},
        id_type = ${placed.idType},
        side = ${placed.side}`);

    await rememberHash(inserted.id, input.bookingId, crypto.createHash("sha256").update(file.fileData).digest("hex")).catch((err) => {
      logger.warn({ err, bookingId: input.bookingId }, "Could not record an ID file's fingerprint");
    });

    filed.push({
      documentId: inserted.id,
      filename: file.filename,
      slot: placed.slot,
      side: placed.side,
      guestName: placed.guestName,
      documentType: placed.documentType,
    });
  }

  const emailFrom = fromEmail ? input.uploadedBy.slice("email:".length) : null;

  // The owner's own upload is a person's check, so the stay is verified once the last guest's ID is in.
  if (!held) {
    await markStayVerifiedFromDocuments(input.bookingId, input.uploadedBy).catch((err) => {
      logger.warn({ err, bookingId: input.bookingId }, "Could not mark the stay verified after a stack upload");
    });
  } else {
    // Held files show the console's Verify button, which reads the onboarding row.
    await db.update(guestOnboarding).set({ status: "submitted", completedAt: uploadedAt })
      .where(and(eq(guestOnboarding.bookingId, input.bookingId), inArray(guestOnboarding.status, ["pending", "expired"])))
      .catch((err) => logger.warn({ err, bookingId: input.bookingId }, "Could not mark the stay submitted after a held upload"));
  }

  await notifyOwner({
    event: "documents_uploaded",
    title: held
      ? `IDs from ${fromChat ? "WhatsApp" : "email"} held for review — ${filed.length} file${filed.length === 1 ? "" : "s"}`
      : fromEmail
      ? `IDs filed from email — ${filed.length} file${filed.length === 1 ? "" : "s"}`
      : `${filed.length} ID file${filed.length === 1 ? "" : "s"} uploaded`,
    body: `${read ? "Read from the photos and sorted" : "Sorted"} into ${new Set(filed.map((file) => file.slot)).size} guest(s) for ${booking.guestName ?? "guest"} (${booking.checkIn} → ${booking.checkOut}).${
      held ? ` Not verified: ${held} Check them and verify the stay from the console.` : emailFrom ? ` From ${emailFrom}, passed the ID rules, marked verified.` : ""
    }`,
    href: `/admin/guests#stay-${input.bookingId}`,
    dedupeKey: `admin-stack-upload:${input.bookingId}:${uploadedAt.getTime()}`,
  }, uploadedAt).catch((err) => {
    logger.warn({ err, bookingId: input.bookingId }, "Failed to send Telegram alert for stack upload");
  });

  return { ok: true as const, uploaded: filed.length, assignments: filed, held, readFromPhotos: Boolean(read) };
}

export async function onboardingStatusOf(bookingId: string): Promise<string | null> {
  const [row] = await db.select({ status: guestOnboarding.status }).from(guestOnboarding).where(eq(guestOnboarding.bookingId, bookingId)).limit(1);
  return row?.status ?? null;
}

/** What we already hold about the booking contact, to fill the ID page: this booking's guest, else the same number's. */
export async function guestContactFor(bookingId: string, bookingPhone: string | null) {
  const pick = { email: guests.email, address: guests.address, country: guests.country };
  const [linked] = await db.select(pick).from(bookingGuests).innerJoin(guests, eq(guests.id, bookingGuests.guestId))
    .where(eq(bookingGuests.bookingId, bookingId)).orderBy(desc(guests.updatedAt)).limit(1);
  const phone = bookingPhone ? normalisePhone(bookingPhone) : null;
  const found = linked ?? (phone ? (await db.select(pick).from(guests).where(eq(guests.phone, phone)).orderBy(desc(guests.updatedAt)).limit(1))[0] : undefined);
  return { email: found?.email ?? (await guestEmailFor(bookingId)), address: found?.address ?? null, country: found?.country ?? null };
}
