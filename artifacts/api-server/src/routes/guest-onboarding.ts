import { Router, type IRouter } from "express";
import { and, eq, gte, isNull } from "drizzle-orm";
import { pool } from "@workspace/db";
import { db, bookings, guestOnboarding, guestDocuments } from "@workspace/db";
import { requireAdmin, sessionOf } from "../lib/admin-auth";
import {
  buildManagementDto,
  createOrRefreshManagementAccess,
  createOrRefreshOnboarding,
  findOnboarding,
  getAdminDocument,
  getManagementDocument,
  listAdminDocuments,
  listManagementDocuments,
  listAdminGuestStays,
  rejectGuestDocuments,
  currentRejection,
  partyForPage,
  removeTurnedDownGuest,
  submitGuestOnboarding,
  verifyGuestDocuments,
  adminUploadDocument,
  adminUploadStack,
  partyCoverageLookup,
  guestContactFor,
  stayIdsVerified,
  moveDocumentToGuest,
} from "../lib/guest-onboarding-repo";
import { depositTokenFor } from "../lib/deposit-repo";
import { emailConfirmationFirstTime, guestEmailFor } from "../lib/invoices";
import { effectiveOnboardingStatus } from "../lib/verification-state";
import { documentDownloadHeaders } from "../lib/document-security";
import { buildAdminIdPack, managementPackEnabled } from "../lib/management-pack";
import { ensureAlertsTable } from "../lib/caretaker-alerts";
import { sendTemplate, uploadMedia } from "../lib/whatsapp-client";
import { packTemplateParams } from "../lib/management-pack-rules";
import { istMoment, addDays, istDateOf } from "../lib/review-rules";
import { istDate, toE164 } from "../lib/caretaker-rules";
import { logger } from "../lib/logger";
import { runNotifications } from "../lib/notifications";
import { isWhatsappConfigured } from "../lib/whatsapp-client";
import { rejectionReasonProblem } from "../lib/document-rejection-rules";
import { fileProblem, idCheckOn } from "../lib/id-check-rules";
import { checkIdFiles } from "../lib/id-reader";
import { checkDocumentUpload } from "../lib/document-security";
import { createLimiter } from "../lib/rate-limit";
import { notifyOwner } from "../lib/owner-alerts";
import { checkUploadedIds } from "../lib/id-check";
import { digilockerHelpOn, isIdType, MAX_FILES_PER_SUBMIT, PDF_BOTH_SIDES, RATE_LADDER_MAX, type GuestAge } from "../lib/guest-id-rules";
import { getLadder } from "../lib/rates-repo";
import { EXTRA_GUEST_PAISE } from "../lib/party";

const router: IRouter = Router();
const MAX_TEXT = 500;

function clean(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v ? v.slice(0, max) : null;
}

/** A route param that must be a uuid, or null. */
function bookingIdOf(value: unknown): string | null {
  if (typeof value !== "string" || !/^[0-9a-f-]{36}$/i.test(value)) return null;
  return value;
}

function cleanToken(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

router.get("/admin/guest-stays", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ stays: await listAdminGuestStays() });
});

router.post("/admin/guest-stays/:bookingId/onboarding", requireAdmin, async (req, res) => {
  const bookingId = Array.isArray(req.params.bookingId) ? "" : req.params.bookingId;
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  const result = await createOrRefreshOnboarding(bookingId);
  if (!result) {
    res.status(404).json({ error: "Booking not found." });
    return;
  }
  // The token goes after the '#'. A fragment is never sent to a server, so it
  // cannot reach the proxy access log, a Referer header or our own logs — see
  // the note in PreArrival.tsx. Everything after this point is unchanged: the
  // page still POSTs the token to /guest/onboarding/lookup.
  const base = `${req.protocol}://${req.get("host")}`;
  const url = `${base}/pre-arrival#${encodeURIComponent(result.token)}`;
  res.json({
    url,
    verificationDeadline: result.verificationDeadline,
    expiresAt: result.expiresAt,
    booking: {
      id: result.booking.id,
      guestName: result.booking.guestName,
      guestPhone: result.booking.guestPhone,
    },
  });
});

router.post("/guest/onboarding/lookup", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const token = cleanToken(req.body?.token);
  const found = token ? await findOnboarding(token) : null;
  if (!found) {
    res.status(404).json({ error: "This verification link is invalid or has expired." });
    return;
  }

  const now = new Date();
  const deadlinePassed = now >= found.onboarding.verificationDeadline;
  res.json({
    booking: {
      reference: found.booking.reference,
      guestName: found.booking.guestName,
      guestPhone: found.booking.guestPhone,
      checkIn: found.booking.checkIn,
      checkOut: found.booking.checkOut,
      guests: found.booking.guests,
      pets: found.booking.pets,
    },
    contact: await guestContactFor(found.booking.id, found.booking.guestPhone),
    // Every ID is in and verified: the page offers the way on instead of the form.
    complete: await stayIdsVerified(found.booking.id),
    next: await depositPagePath(found.booking.id),
    verificationDeadline: found.onboarding.verificationDeadline,
    deadlinePassed,
    status: found.onboarding.status,
    // Why the last upload was turned down, so the guest sees it on the page
    // they re-upload from. Null once they upload again.
    rejection: await currentRejection(found.booking.id),
    // Show the "download from DigiLocker, then upload" help (owner's switch).
    digilockerHelp: digilockerHelpOn(),
    // One card per guest: who is already accepted, who must re-upload, and
    // what an extra guest costs per night.
    party: {
      booked: found.booking.guests ?? 1,
      ...(await partyForPage(found.booking.id)),
      extraRates: await extraRates(),
    },
  });
});

/** The booking's deposit page, where the guest goes after the IDs; it opens the stay page once everything is in. */
async function depositPagePath(bookingId: string): Promise<string | null> {
  const deposit = await depositTokenFor(bookingId).catch(() => null);
  return deposit ? `/deposit/${deposit.token}` : null;
}

async function extraRates() {
  try {
    const ladder = await getLadder();
    return { includedGuests: ladder.includedGuests, ladderPaise: ladder.extraGuestPaise, ladderMax: RATE_LADDER_MAX, abovePaise: EXTRA_GUEST_PAISE };
  } catch {
    return null;
  }
}

router.post("/guest/onboarding/submit", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const body = req.body ?? {};
  // IDs come grouped by guest now. A page opened before this change still
  // posts loose documents: ask for a reload rather than accept an upload
  // that cannot be checked against the guest count.
  if (!Array.isArray(body.guests)) {
    res.status(400).json({ error: "This page was updated. Please reload it and add one ID for each guest." });
    return;
  }
  const party = (body.guests as any[]).slice(0, MAX_FILES_PER_SUBMIT).map((g) => ({
    slot: Number(g?.slot),
    name: clean(g?.name, 120) ?? "",
    age: (g?.age === "child" ? "child" : "adult") as GuestAge,
    idType: clean(g?.idType, 20) ?? "",
    foreign: g?.foreign === true,
    files: (Array.isArray(g?.files) ? g.files.slice(0, 3) : []).map((f: any) => ({
      // Only a PDF may stand in for both sides.
      side: (() => {
        const side = clean(f?.side, 30) ?? "";
        const isPdf = f?.mimeType === "application/pdf" || /\.pdf$/i.test(String(f?.originalFilename ?? ""));
        // A photo may claim both sides only while the ID check is there to see them.
        return side === PDF_BOTH_SIDES && !isPdf && !idCheckOn() ? "Front" : side;
      })(),
      documentType: "",
      source: "upload",
      originalFilename: clean(f?.originalFilename, 180),
      mimeType: clean(f?.mimeType, 100),
      dataBase64: typeof f?.dataBase64 === "string" ? f.dataBase64 : "",
    })),
  }));
  if (party.reduce((n, g) => n + g.files.length, 0) > MAX_FILES_PER_SUBMIT) {
    res.status(400).json({ error: "Too many files in one upload." });
    return;
  }
  const documents: any[] = [];
  const token = cleanToken(body.token);
  const before = token ? await findOnboarding(token) : null;
  const hadEmail = before ? Boolean(await guestEmailFor(before.booking.id)) : true;
  const email = clean(body.email, 160);
  const result = await submitGuestOnboarding({
    token,
    fullName: clean(body.fullName, 160) ?? "",
    phone: clean(body.phone, 40) ?? "",
    email,
    address: clean(body.address, 500),
    city: clean(body.city, 100),
    state: clean(body.state, 100),
    country: clean(body.country, 100),
    party,
    documents: documents.map((doc: any) => ({
      documentType: clean(doc?.documentType, 80) ?? "",
      documentNumber: clean(doc?.documentNumber, 100),
      source: clean(doc?.source, 40) ?? "upload",
      originalFilename: clean(doc?.originalFilename, 180),
      mimeType: clean(doc?.mimeType, 100),
      dataBase64: typeof doc?.dataBase64 === "string" ? doc.dataBase64 : "",
    })),
  });

  if (!result.ok) {
    const status = result.reason === "invalid_link" ? 404 : 400;
    const uploadErrors: Record<string, string> = {
      corrupt_document: "One of the ID files is damaged or unreadable. The entire submission was rejected. Please upload a fresh, clear scan or photo.",
      password_protected_document: "Password-protected PDFs are not accepted. Please remove the password and upload the ID again, or upload clear photos instead.",
      unsupported_document_type: "Please upload an ID as PDF, JPG, or PNG. WebP and other file types cannot be included in the management PDF.",
    };
    res.status(status).json({ error: uploadErrors[result.reason] ?? result.reason.replaceAll("_", " ") });
    return;
  }
  // The first address this booking gets: the confirmation goes there, once.
  if (email && !hadEmail) {
    void emailConfirmationFirstTime(result.bookingId).catch((err) => logger.warn({ err, bookingId: result.bookingId }, "Confirmation email after ID upload failed"));
  }
  // Claude checks the IDs now, so the guest sees on this page which ones to upload again.
  const check = idCheckOn() && result.slots.length
    ? await checkUploadedIds(result.bookingId, result.slots).catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : err, bookingId: result.bookingId }, "ID check failed");
      return { ran: false as const };
    })
    : { ran: false as const };
  const rejected = check.ran ? check.rejected.map(({ slot, reason }) => ({ slot, reason })) : [];
  res.json({ saved: true, status: rejected.length ? "rejected" : check.ran ? "verified" : "submitted", rejected, next: await depositPagePath(result.bookingId) });
});

// 60 looks an hour per booking: a big party retaking photos fits, a script can't run up the bill.
const checkLimiter = createLimiter(60, 60 * 60 * 1000);

/**
 * One photo, checked as it is added, so the guest retakes it there and then. Nothing is stored; submit checks
 * again. `checked: false` (switch off, reader slow or down) lets the upload go on and be checked later.
 */
router.post("/guest/onboarding/check", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const token = cleanToken(req.body?.token);
  const found = token ? await findOnboarding(token) : null;
  if (!found) {
    res.status(404).json({ error: "This verification link is invalid or has expired." });
    return;
  }
  const idType = clean(req.body?.idType, 20) ?? "";
  const side = clean(req.body?.side, 30) ?? "";
  if (!idCheckOn() || !isIdType(idType) || !side || !checkLimiter(found.booking.id)) {
    res.json({ checked: false });
    return;
  }
  const doc = await checkDocumentUpload({ documentType: "ID", mimeType: req.body?.mimeType, dataBase64: req.body?.dataBase64 });
  if (!doc.ok) {
    res.json({ checked: false });
    return;
  }
  const expected = { slot: 1, name: clean(req.body?.name, 120) ?? "", idType, side };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const checks = await Promise.race([
    checkIdFiles([{ filename: clean(req.body?.filename, 180) ?? "id", mimeType: doc.mimeType, fileData: doc.bytes, expected }]),
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 25_000); }),
  ]).catch(() => null);
  clearTimeout(timer);
  if (!checks?.[0]) {
    res.json({ checked: false });
    return;
  }
  // With no name typed yet there is nothing to compare it with; submit compares.
  const problem = fileProblem(expected, expected.name ? checks[0] : { ...checks[0], nameMatches: "not_shown" });
  res.json({ checked: true, ok: !problem, reason: problem, bothSides: Boolean(checks[0].bothSides) });
});

router.post("/guest/onboarding/remove", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const token = cleanToken(req.body?.token);
  const found = token ? await findOnboarding(token) : null;
  if (!found) {
    res.status(404).json({ error: "This verification link is invalid or has expired." });
    return;
  }
  const slot = Number(req.body?.slot);
  const out = await removeTurnedDownGuest(found.booking.id, found.booking.guests ?? 1, slot);
  if (out !== "removed") {
    res.status(409).json({ error: out === "needed" ? "Your booking needs an ID for this guest. Change the name if it is wrong, and upload it again." : "That entry can't be removed." });
    return;
  }
  void notifyOwner({
    event: "documents_uploaded",
    title: "A guest removed a turned-down ID entry",
    body: `${found.booking.guestName ?? "Guest"} (${found.booking.checkIn} → ${found.booking.checkOut}): guest ${slot}. The files stay on record.`,
    href: `/admin/guests#stay-${found.booking.id}`,
    dedupeKey: `id-entry-removed:${found.booking.id}:${slot}:${Date.now()}`,
  }).catch(() => undefined);
  void runNotifications().catch((err) => logger.warn({ err, bookingId: found.booking.id }, "Send after removing an ID entry failed"));
  res.json({ ok: true });
});

router.post("/admin/guest-stays/:bookingId/management-access", requireAdmin, async (req, res) => {
  const bookingId = Array.isArray(req.params.bookingId) ? "" : req.params.bookingId;
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  const result = await createOrRefreshManagementAccess(bookingId);
  if (!result) {
    res.status(404).json({ error: "Booking not found." });
    return;
  }

  // The management message is composed from THIS payload, not from the admin
  // booking row the console already holds. buildManagementDto selects only
  // whitelisted columns, so no financial field is fetched, serialised or sent
  // on the management path at all — see ManagementGuestVerificationDTO.
  const management = await buildManagementDto(bookingId);
  if (!management) {
    res.status(404).json({ error: "Booking not found." });
    return;
  }

  // Fragment, not path — this token opens scans of a guest's government ID.
  const base = `${req.protocol}://${req.get("host")}`;
  res.json({
    url: `${base}/management-documents#${encodeURIComponent(result.token)}`,
    expiresAt: result.expiresAt,
    management,
    // Never fall back to the host's own number for a management handoff.
    managementWhatsapp: toE164(process.env["MANAGEMENT_WHATSAPP"]),
  });
});

router.post("/management/documents/lookup", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const token = cleanToken(req.body?.token);
  const result = token ? await listManagementDocuments(token) : null;
  if (!result) {
    res.status(404).json({ error: "This document access link is invalid or has expired." });
    return;
  }
  res.json(result);
});

router.post("/management/documents/file", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const token = cleanToken(req.body?.token);
  const documentId = cleanToken(req.body?.documentId);
  if (!/^[0-9a-f-]{36}$/i.test(documentId)) {
    res.status(400).json({ error: "Invalid document id." });
    return;
  }
  const result = token ? await getManagementDocument(token, documentId) : null;
  if (!result) {
    res.status(404).json({ error: "Document not found or access link expired." });
    return;
  }
  // Fixed octet-stream + attachment: the uploader's MIME claim is never echoed.
  res.set(documentDownloadHeaders(result.document));
  res.send(result.document.fileData);
});

/**
 * The owner's document list for one stay.
 *
 * This is the "I can view the documents" half of the veto: without it the only
 * way to actually look at a guest's ID was to mint a management link and open
 * it, which is a bearer token for someone else's eyes.
 */
router.get("/admin/guest-stays/:bookingId/documents", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const bookingId = bookingIdOf(req.params.bookingId);
  if (!bookingId) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  res.json({ documents: await listAdminDocuments(bookingId) });
});

/**
 * One document's bytes.
 *
 * no-store matters more here than anywhere else in this file: the response is
 * a scan of somebody's government ID, and a cached copy on a shared machine is
 * exactly the leak the whole token design exists to prevent. The booking id is
 * part of the lookup, so a document id on its own opens nothing.
 */
router.get("/admin/guest-stays/:bookingId/documents/:documentId/file", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  const bookingId = bookingIdOf(req.params.bookingId);
  const documentId = bookingIdOf(req.params.documentId);
  if (!bookingId || !documentId) {
    res.status(400).json({ error: "Invalid id." });
    return;
  }
  const document = await getAdminDocument(bookingId, documentId);
  if (!document) {
    res.status(404).json({ error: "Document not found." });
    return;
  }
  // Fixed octet-stream + attachment: the uploader's MIME claim is never echoed.
  res.set(documentDownloadHeaders(document));
  res.send(document.fileData);
});

/** Move one ID file to another guest of the same stay (filed under the wrong person). Body: { slot } or { guestName }. */
router.post("/admin/guest-stays/:bookingId/documents/:documentId/move", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const bookingId = bookingIdOf(req.params.bookingId);
  const documentId = bookingIdOf(req.params.documentId);
  if (!bookingId || !documentId) {
    res.status(400).json({ error: "Invalid id." });
    return;
  }
  const slot = Number.isInteger(req.body?.slot) && req.body.slot > 0 ? (req.body.slot as number) : null;
  const result = await moveDocumentToGuest(bookingId, documentId, slot, clean(req.body?.guestName, 120) ?? "");
  if (!result.ok) {
    res.status(409).json({ error: result.reason });
    return;
  }
  res.json(result);
  // Messages held for the IDs go now rather than at the next 15-minute run.
  if (result.stayVerified && isWhatsappConfigured()) void runNotifications().catch((err) => logger.warn({ err }, "Send after moving an ID failed"));
});

/**
 * Admin manual document upload.
 *
 * Owner can upload a document (PDF/JPG/PNG) on behalf of a guest.
 * The document is marked as verified immediately (owner-uploaded = pre-verified).
 * Body: multipart/form-data with fields:
 *   - file (the document file)
 *   - documentType (e.g., "Aadhaar Card", "Passport")
 *   - documentNumber (optional)
 *   - guestName (optional, for slot assignment)
 *   - guestAge (optional, "adult" or "child")
 *   - idType (optional, e.g., "aadhaar", "passport")
 *   - side (optional, "Front" or "Back")
 */
router.post("/admin/guest-stays/:bookingId/documents/upload", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const bookingId = bookingIdOf(req.params.bookingId);
  if (!bookingId) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }

  // Parse multipart form data
  const busboy = (await import("busboy")).default;
  const bb = busboy({ headers: req.headers, limits: { fileSize: 15 * 1024 * 1024 } });

  const fields: Record<string, string> = {};
  let fileBuffer: Buffer | null = null;
  let fileMimeType: string | null = null;
  let fileOriginalName: string | null = null;

  bb.on("file", (fieldname, file, info) => {
    const { filename, mimeType } = info;
    fileOriginalName = filename ?? "upload";
    fileMimeType = mimeType ?? "application/octet-stream";
    const chunks: Buffer[] = [];
    file.on("data", (chunk) => chunks.push(chunk));
    file.on("end", () => {
      fileBuffer = Buffer.concat(chunks);
    });
  });

  bb.on("field", (fieldname, val) => {
    fields[fieldname] = val;
  });

  bb.on("error", (err) => {
    logger.warn({ err, bookingId }, "Upload parse error");
    res.status(400).json({ error: "Upload parse error." });
  });

  bb.on("finish", async () => {
    try {
      if (!fileBuffer) {
        res.status(400).json({ error: "No file uploaded." });
        return;
      }
      if (!fields.documentType || !fields.documentType.trim()) {
        res.status(400).json({ error: "documentType is required." });
        return;
      }

      const session = sessionOf(res);
      const result = await adminUploadDocument({
        bookingId,
        documentType: fields.documentType,
        documentNumber: fields.documentNumber?.trim() || null,
        originalFilename: fileOriginalName ?? "upload",
        mimeType: fileMimeType ?? "application/octet-stream",
        fileData: fileBuffer,
        uploadedBy: session.via === "app" ? `app:${session.deviceId}` : "web",
        guestName: fields.guestName?.trim() || null,
        guestAge: fields.guestAge?.trim() || null,
        idType: fields.idType?.trim() || null,
        side: fields.side?.trim() || null,
      });

      if (!result.ok) {
        res.status(400).json({ error: result.reason });
        return;
      }

      res.json({ ok: true, documentId: result.documentId });
    } catch (err) {
      logger.error({ err, bookingId }, "Admin document upload failed");
      res.status(500).json({ error: "Upload failed." });
    }
  });

  req.pipe(bb);
});

/**
 * Upload a whole stack of IDs for one stay at once.
 *
 * The owner drops everything he has for a booking — two photos per guest, or a
 * single two-sided e-Aadhaar — and the server sorts each file into a guest and
 * a side, then answers with what landed where so the console can show it.
 * Every file is stored verified, exactly like the single admin upload.
 */
router.post("/admin/guest-stays/:bookingId/documents/stack", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const bookingId = bookingIdOf(req.params.bookingId);
  if (!bookingId) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }

  const busboy = (await import("busboy")).default;
  const bb = busboy({
    headers: req.headers,
    limits: { fileSize: 15 * 1024 * 1024, files: MAX_FILES_PER_SUBMIT },
  });

  const files: Array<{ filename: string; mimeType: string; fileData: Buffer }> = [];
  let tooMany = false;

  bb.on("file", (_field, file, info) => {
    const chunks: Buffer[] = [];
    file.on("data", (chunk) => chunks.push(chunk));
    file.on("limit", () => {
      tooMany = true;
      file.resume();
    });
    file.on("end", () => {
      files.push({
        filename: info.filename ?? "upload",
        mimeType: info.mimeType ?? "application/octet-stream",
        fileData: Buffer.concat(chunks),
      });
    });
  });

  bb.on("error", (err) => {
    logger.warn({ err, bookingId }, "Stack upload parse error");
    res.status(400).json({ error: "Upload parse error." });
  });

  bb.on("filesLimit", () => {
    tooMany = true;
  });

  bb.on("finish", async () => {
    try {
      if (tooMany) {
        res.status(400).json({ error: "One of the files is larger than 15MB." });
        return;
      }
      if (!files.length) {
        res.status(400).json({ error: "No files uploaded." });
        return;
      }

      const session = sessionOf(res);
      const result = await adminUploadStack({
        bookingId,
        files,
        uploadedBy: session.via === "app" ? `app:${session.deviceId}` : "web",
      });

      if (!result.ok) {
        res.status(result.uploaded === 0 ? 400 : 500).json({ error: result.reason });
        return;
      }

      res.json({ ok: true, uploaded: result.uploaded, assignments: result.assignments });
    } catch (err) {
      logger.error({ err, bookingId }, "Admin stack upload failed");
      res.status(500).json({ error: "Upload failed." });
    }
  });

  req.pipe(bb);
});
/**
 * Download the complete, verified ID pack for the owner to attach to the
 * management WhatsApp handoff. The builder fails closed if any live file is
 * missing, unreadable, unsupported, encrypted, or not verified.
 */
/**
 * Send the complete verified ID pack directly through the business WhatsApp
 * Cloud API. A wa.me link cannot attach a server-generated PDF.
 */
router.post("/admin/guest-stays/:bookingId/management-pack/send", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const bookingId = bookingIdOf(req.params.bookingId);
  if (!bookingId) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  if (!managementPackEnabled()) {
    res.status(503).json({ error: "Management PDF sending is not configured. Check WHATSAPP_ENABLED, WhatsApp Cloud API credentials, WHATSAPP_MANAGEMENT_TEMPLATE and MANAGEMENT_WHATSAPP." });
    return;
  }

  const built = await buildAdminIdPack(bookingId);
  if (!built.ok) {
    res.status(built.status).json({ error: built.error });
    return;
  }
  const management = await buildManagementDto(bookingId);
  if (!management) {
    res.status(404).json({ error: "Booking not found." });
    return;
  }

  const to = toE164(process.env["MANAGEMENT_WHATSAPP"]);
  if (!to) {
    res.status(503).json({ error: "Management WhatsApp recipient is invalid." });
    return;
  }

  await ensureAlertsTable();
  const key = [bookingId, "id_pack", to];
  const existing = (await pool.query<{ status: string; attempts: number }>(
    "select status, attempts from caretaker_alerts where booking_id = $1 and kind = $2 and recipient = $3",
    key,
  )).rows[0];
  if (existing?.status === "sent") {
    res.status(409).json({ error: "The management PDF has already been accepted by WhatsApp for this booking. Refusing to send a duplicate." });
    return;
  }
  if (existing?.status === "sending") {
    res.status(409).json({ error: "A management PDF send is already in progress for this booking." });
    return;
  }

  const reservation = await pool.query(
    `insert into caretaker_alerts (booking_id, kind, recipient, status, attempts)
     values ($1, 'id_pack', $2, 'sending', 1)
     on conflict (booking_id, kind, recipient) do update
       set status = 'sending', attempts = caretaker_alerts.attempts + 1, last_error = null
       where caretaker_alerts.status not in ('sent', 'sending') and caretaker_alerts.attempts < 5
     returning booking_id`,
    [bookingId, to],
  );
  if (reservation.rowCount !== 1) {
    res.status(409).json({ error: "A management PDF send is already complete, in progress, or has reached its retry limit." });
    return;
  }

  try {
    const media = await uploadMedia({ bytes: built.pdf, mimeType: "application/pdf", filename: built.filename });
    if (!media.ok) throw new Error(`PDF upload failed: ${media.error}`);
    const sent = await sendTemplate({
      to: to.replace(/^\+/, ""),
      templateName: process.env["WHATSAPP_MANAGEMENT_TEMPLATE"]!.trim(),
      params: packTemplateParams({ status: "confirmed", guestName: management.guestName, checkIn: management.checkIn, checkOut: management.checkOut }),
      headerDocument: { mediaId: media.mediaId, filename: built.filename },
    });
    if (!sent.ok) throw new Error(`WhatsApp send failed: ${sent.error}`);
    await pool.query(
      "update caretaker_alerts set status = 'sent', last_error = null, sent_at = now() where booking_id = $1 and kind = 'id_pack' and recipient = $2",
      [bookingId, to],
    );
    res.json({ sent: true, providerMessageId: sent.providerMessageId, recipient: to, filename: built.filename });
  } catch (error) {
    const message = error instanceof Error ? error.message : "WhatsApp document send failed.";
    await pool.query(
      "update caretaker_alerts set status = 'failed', last_error = $3, sent_at = null where booking_id = $1 and kind = 'id_pack' and recipient = $2",
      [bookingId, to, message.slice(0, 300)],
    );
    res.status(502).json({ error: message });
  }
});

/**
 * Get the management pack send schedule/status for all upcoming bookings.
 * Shows when each ID pack is due, its current status, and any errors.
 */
router.get("/admin/guest-stays/management-pack/schedule", requireAdmin, async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const now = new Date();
  const today = istDate(now);

  // Get all confirmed bookings with check-out >= today
  type BookingRow = {
    id: string;
    reference: string | null;
    guestName: string | null;
    guestPhone: string | null;
    checkIn: string;
    checkOut: string;
    status: string;
    guests: number | null;
    onboarding: string | null;
  };

  const rows = await db
    .select({
      id: bookings.id,
      reference: bookings.reference,
      guestName: bookings.guestName,
      guestPhone: bookings.guestPhone,
      checkIn: bookings.checkIn,
      checkOut: bookings.checkOut,
      status: bookings.status,
      guests: bookings.guests,
      onboarding: guestOnboarding.status,
    })
    .from(bookings)
    .leftJoin(guestOnboarding, eq(guestOnboarding.bookingId, bookings.id))
    .where(and(eq(bookings.status, "confirmed"), gte(bookings.checkOut, today)));
  const covered = await partyCoverageLookup();

  const to = toE164(process.env["MANAGEMENT_WHATSAPP"]);

  // Readiness from the documents as well as the row, so a stay whose IDs the
  // owner uploaded himself is not shown as unverified here.
  const documentStatuses = await db
    .select({ bookingId: guestDocuments.bookingId, status: guestDocuments.status })
    .from(guestDocuments)
    .where(isNull(guestDocuments.deletedAt));
  const docsByBooking = new Map<string, Array<{ status: string }>>();
  for (const document of documentStatuses) {
    const list = docsByBooking.get(document.bookingId) ?? [];
    list.push({ status: document.status });
    docsByBooking.set(document.bookingId, list);
  }

  // Get all id_pack alert records for these bookings
  const bookingIds = rows.map((r) => r.id);
  const records = new Map(
    bookingIds.length > 0
      ? (await pool.query<{ booking_id: string; status: string; attempts: number; last_error: string | null; sent_at: Date | null }>(
          `select booking_id, status, attempts, last_error, sent_at from caretaker_alerts where kind = 'id_pack' and booking_id = any($1::uuid[]) and recipient = $2`,
          [bookingIds, toE164(process.env["MANAGEMENT_WHATSAPP"] ?? "")],
        )).rows.map((r) => [r.booking_id, r])
      : [],
  );

  // Calculate due time for each booking (24h before check-in at 12:00 IST)
  const schedule = rows.map((b: BookingRow) => {
    const record = records.get(b.id);
    const dueAt = istMoment(addDays(b.checkIn, -1), 12);
    const isDue = now >= dueAt;
    const isOverdue = isDue && (!record || record.status !== "sent");
    const effectiveStatus = effectiveOnboardingStatus(b.onboarding, docsByBooking.get(b.id) ?? [], covered(b.id, b.guests));
    const isVerified = effectiveStatus === "verified";

    return {
      bookingId: b.id,
      reference: b.reference,
      guestName: b.guestName,
      checkIn: b.checkIn,
      checkOut: b.checkOut,
      onboardingStatus: effectiveStatus,
      dueAt: dueAt.toISOString(),
      isDue,
      isOverdue,
      isVerified,
      status: record?.status ?? (isVerified && isDue ? "pending" : "waiting"),
      attempts: record?.attempts ?? 0,
      lastError: record?.last_error ?? null,
      sentAt: record?.sent_at ?? null,
    };
  });

  res.json({ schedule, now: now.toISOString() });
});

router.get("/admin/guest-stays/:bookingId/management-pack.pdf", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  const bookingId = bookingIdOf(req.params.bookingId);
  if (!bookingId) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }

  const result = await buildAdminIdPack(bookingId);
  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Length", String(result.pdf.byteLength));
  res.send(Buffer.from(result.pdf));
});

/**
 * Reject what was filed, and say so.
 *
 * Deliberately does not send the new link. The console calls this, then calls
 * the onboarding route, so the owner watches the WhatsApp message being
 * composed rather than being told one went out.
 */
router.post("/admin/guest-stays/:bookingId/reject", requireAdmin, async (req, res) => {
  const bookingId = bookingIdOf(req.params.bookingId);
  if (!bookingId) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  const problem = rejectionReasonProblem(reason);
  if (problem) {
    res.status(400).json({ error: problem });
    return;
  }
  // A guest number rejects only that guest's ID; without one, the whole upload.
  const slot = Number.isInteger(req.body?.slot) && req.body.slot > 0 && req.body.slot <= 8 ? (req.body.slot as number) : null;
  const result = await rejectGuestDocuments(bookingId, reason, "admin", slot);
  if (result.rejected === 0) {
    res.status(409).json({ error: "There are no documents on this booking to reject." });
    return;
  }
  res.json(result);
});

router.post("/admin/guest-stays/:bookingId/verify", requireAdmin, async (req, res) => {
  const bookingId = Array.isArray(req.params.bookingId) ? "" : req.params.bookingId;
  if (!/^[0-9a-f-]{36}$/i.test(bookingId)) {
    res.status(400).json({ error: "Invalid booking id." });
    return;
  }
  await verifyGuestDocuments(bookingId, req.body?.verified === true, "admin");
  res.json({ saved: true });
  // Arrival messages held for this check go now rather than at the next 15-minute run.
  if (req.body?.verified === true && isWhatsappConfigured()) void runNotifications().catch((err) => logger.warn({ err }, "Post-verification send failed"));
});

export default router;
