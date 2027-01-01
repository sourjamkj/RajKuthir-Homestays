/**
 * One ID per guest, grouped by guest.
 *
 * The pre-arrival page shows one card per guest on the booking. Each card
 * names the guest, says adult or child, picks an ID type, and fills exactly
 * the photo slots that type needs (Aadhaar: front and back; passport: the
 * photo page, plus the visa for a foreign national). Submit is refused until
 * every guest the booking covers has a complete card — on the phone first,
 * and here again, so it cannot be bypassed.
 *
 * Every guest uploads an ID, children included (the owner's rule). Children
 * may use a school ID or a birth certificate as well as Aadhaar or passport.
 *
 * A guest party can grow: the guest may add any number of cards beyond the
 * booked count, and the page shows the extra charge the rates imply.
 *
 * Pure: no imports with side effects, so the page, the console and the tests
 * can all lean on it.
 */

export type GuestAge = "adult" | "child";

export type IdTypeKey = "aadhaar" | "passport" | "dl" | "voter" | "school" | "birth";

export const ID_TYPES: Record<IdTypeKey, { label: string; sides: string[]; adult: boolean; child: boolean }> = {
  aadhaar: { label: "Aadhaar", sides: ["Front", "Back"], adult: true, child: true },
  passport: { label: "Passport", sides: ["Photo page"], adult: true, child: true },
  dl: { label: "Driving licence", sides: ["Front", "Back"], adult: true, child: false },
  voter: { label: "Voter ID", sides: ["Front", "Back"], adult: true, child: false },
  school: { label: "School ID", sides: ["Front"], adult: false, child: true },
  birth: { label: "Birth certificate", sides: ["Certificate"], adult: false, child: true },
};

export const VISA_SIDE = "Indian visa";
/** A passport's other pages (address, family names) sent by email: filed with it, never required. */
export const PASSPORT_EXTRA_PAGE = "Address page";
/**
 * One PDF holding both sides of a two-sided ID: the e-Aadhaar download, a
 * scanned licence. Guests send exactly that, and asking them to split it
 * into two photos is what made the page refuse real IDs.
 */
export const PDF_BOTH_SIDES = "Front and back (PDF)";
/** Top of the rate ladder (pricing.ts LADDER_MAX_GUESTS); above it the extra-guest rate applies. */
export const RATE_LADDER_MAX = 5;
// shortcut: 100 files in one go (50 guests, front and back) so one upload can't exhaust the server; send in batches if a bigger group ever comes.
export const MAX_FILES_PER_SUBMIT = 100;

export function isIdType(value: unknown): value is IdTypeKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ID_TYPES, value);
}

export function requiredSides(idType: IdTypeKey, foreign: boolean): string[] {
  const sides = [...ID_TYPES[idType].sides];
  if (foreign && idType === "passport") sides.push(VISA_SIDE);
  return sides;
}

/** Sides one guest's ID still lacks: what their type needs, less the files not turned down. */
export function missingSides(files: ReadonlyArray<{ idType: string; side: string; status: string }>): string[] {
  const have = files.filter((f) => f.status !== "rejected");
  const type = have[0]?.idType;
  const sides = have.map((f) => f.side);
  if (!isIdType(type) || sides.includes(PDF_BOTH_SIDES)) return [];
  return requiredSides(type, sides.includes(VISA_SIDE)).filter((s) => !sides.includes(s));
}

export type SlotFile = { side: string };
export type GuestSlotInput = {
  slot: number;
  name: string;
  age: GuestAge;
  idType: string;
  foreign: boolean;
  files: SlotFile[];
};

/**
 * Null when this submission, together with the guests already accepted
 * (`keptSlots`), covers the booking with a complete ID for each guest;
 * otherwise one sentence the guest can act on.
 */
export function partyProblem(input: { booked: number; keptSlots: number[]; slots: GuestSlotInput[] }): string | null {
  const booked = Math.max(1, input.booked || 1);
  // Any number of extra guests, but no slot number far past the cards sent.
  const last = booked + input.keptSlots.length + input.slots.length;
  const seen = new Set<number>(input.keptSlots);

  for (const slot of input.slots) {
    const label = `Guest ${slot.slot}`;
    if (!Number.isInteger(slot.slot) || slot.slot < 1 || slot.slot > last) return `${label} is not a guest on this booking.`;
    if (seen.has(slot.slot)) return `${label} appears twice. Each guest needs one card.`;
    seen.add(slot.slot);
    if (!slot.name.trim()) return `Enter the full name for ${label}.`;
    if (slot.age !== "adult" && slot.age !== "child") return `Say whether ${label} is an adult or a child.`;
    if (!isIdType(slot.idType)) return `Choose an ID type for ${label}.`;
    const type = ID_TYPES[slot.idType];
    if (slot.age === "child" ? !type.child : !type.adult) {
      return `${type.label} is not accepted for ${slot.age === "child" ? "a child" : "an adult"} (${label}).`;
    }
    const sides = requiredSides(slot.idType, slot.foreign);
    let have = slot.files.map((f) => f.side);
    // A both-sides PDF stands in for the front and the back.
    if (have.includes(PDF_BOTH_SIDES) && sides.includes("Front") && sides.includes("Back")) {
      have = have.flatMap((s) => (s === PDF_BOTH_SIDES ? ["Front", "Back"] : [s]));
    }
    const need = sides;
    for (const side of need) {
      const count = have.filter((s) => s === side).length;
      if (count === 0) return `Add the ${side.toLowerCase()} of ${slot.name.trim()}'s ${type.label}.`;
      if (count > 1) return `Only one ${side.toLowerCase()} per guest, please (${label}).`;
    }
    const extra = have.find((s) => !need.includes(s));
    if (extra) return `${label}: "${extra}" is not part of a ${type.label}.`;
  }

  for (let n = 1; n <= booked; n += 1) {
    // Enough guests is enough: an extra one may stand in for a place number.
    if (!seen.has(n) && seen.size < booked) return `Your booking is for ${booked} guest${booked === 1 ? "" : "s"}. Add an ID for Guest ${n}.`;
  }
  return null;
}

/**
 * Rejected files that a newer accepted one has replaced: the same side of the same ID, or any side once the
 * guest's accepted files make a whole ID. A side nobody sent again stays rejected, so the stay keeps asking for it.
 * A rejection covers all of a guest's files, so an accepted one beside it always came later.
 */
export function replacedRejections(
  rows: ReadonlyArray<{ documentId: string; slot: number; idType: IdTypeKey; side: string; status: string }>,
): string[] {
  return rows.filter((r) => {
    if (r.status !== "rejected") return false;
    const guest = rows.filter((o) => o.slot === r.slot);
    const accepted = guest.filter((o) => o.status === "verified");
    const foreign = guest.some((o) => o.side === VISA_SIDE);
    return accepted.some((a) => {
      const sides = accepted.filter((o) => o.idType === a.idType).map((o) => o.side);
      return (a.idType === r.idType && a.side === r.side)
        || sides.includes(PDF_BOTH_SIDES)
        || requiredSides(a.idType, foreign).every((side) => sides.includes(side));
    });
  }).map((r) => r.documentId);
}

/**
 * Where the owner's "move this file to another guest" lands: a guest already on the stay keeps their
 * name, and a new place needs one, so a file is never left under someone else's.
 */
export function moveTarget(
  rows: ReadonlyArray<{ documentId: string; slot: number; guestName: string }>,
  documentId: string,
  slot: number | null,
  newName: string,
  booked: number,
): { slot: number; name: string } | { problem: string } {
  const doc = rows.find((row) => row.documentId === documentId);
  if (!doc) return { problem: "That file is not filed under a guest." };
  if (slot !== null) {
    const guest = rows.find((row) => row.slot === slot && row.documentId !== documentId);
    if (!guest || slot === doc.slot) return { problem: "Pick a different guest." };
    return { slot, name: guest.guestName };
  }
  const name = newName.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!name) return { problem: "Enter the guest's name." };
  const taken = new Set(rows.filter((row) => row.documentId !== documentId).map((row) => row.slot));
  let free = 1;
  while (taken.has(free)) free += 1;
  if (free > Math.max(1, booked)) return { problem: "Every booked guest already has a place. Add the guest to the booking first." };
  return { slot: free, name };
}

/** How the extra charge is worked out, sent to the page with the booking. */
export type ExtraGuestRates = {
  includedGuests: number;
  ladderPaise: number;
  ladderMax: number;
  abovePaise: number;
};

/**
 * Extra charge per night for guests listed beyond the booked count: the rate
 * ladder's per-guest step up to the ladder's top, the extra-adult rate above
 * it. Guests within the ladder's included count cost nothing extra.
 */
export function extraGuestPerNightPaise(booked: number, listed: number, rates: ExtraGuestRates): number {
  let total = 0;
  for (let n = Math.max(1, booked) + 1; n <= listed; n += 1) {
    if (n <= rates.includedGuests) continue;
    total += n <= rates.ladderMax ? rates.ladderPaise : rates.abovePaise;
  }
  return total;
}

/** "Guest 2 · Aadhaar · Front – Riya Sen", the label stored as the document type. */
export function documentLabel(slot: number, idType: IdTypeKey, side: string, name: string): string {
  return `Guest ${slot} · ${ID_TYPES[idType].label} · ${side} – ${name.trim()}`.slice(0, 80);
}

/**
 * DigiLocker help on the upload page: how to download an ID from DigiLocker
 * and upload the PDF here. Off until the owner sets DIGILOCKER_UPLOAD_HELP=on.
 */
// shortcut: guests download from DigiLocker and upload; a direct "Fetch from DigiLocker" needs approved partner credentials first.
export function digilockerHelpOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["DIGILOCKER_UPLOAD_HELP"]?.trim().toLowerCase() === "on";
}
