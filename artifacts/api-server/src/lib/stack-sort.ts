import { ID_TYPES, PASSPORT_EXTRA_PAGE, PDF_BOTH_SIDES, type GuestAge, type GuestSlotInput, type IdTypeKey, documentLabel, partyProblem } from "./guest-id-rules.ts";

/**
 * Sorting a stack of ID files into the guests of one stay.
 *
 * The owner drops every ID for a booking at once — two photos per guest,
 * sometimes a single two-sided e-Aadhaar PDF, sometimes a passport page — and
 * does not want to answer eight dropdowns to file them. Everything here is a
 * guess from the filename plus the guest list; the result is shown back to him
 * after upload, and a wrong guess is corrected by re-uploading that guest, not
 * by silently moving someone else's ID.
 *
 * Pure: used by the admin route and by its tests, no imports with side effects.
 */

export type StackGuest = {
  slot: number;
  name: string;
  age: GuestAge;
  /** The guest already has an ID on file that isn't rejected: a new person's file goes to an open guest first. */
  filled?: boolean;
};

export type StackFile = { filename: string };

export type StackAssignment = {
  filename: string;
  slot: number;
  guestName: string;
  guestAge: GuestAge;
  idType: IdTypeKey;
  side: string;
  documentType: string;
  /** A foreign national, so the passport needs the Indian visa too. Known only when the photos were read. */
  foreign?: boolean;
};

const FILLER = new Set(["guest", "guests", "the", "and", "img", "image", "scan", "copy", "photo", "side", "front", "back", "document", "doc"]);

function words(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

const BACK = /(^|[^a-z])(back|backside|reverse|pichha|pichhe|piche|b[-_ ]?side)([^a-z]|$)/i;

/** Aadhaar, passport, licence, voter, school ID, birth certificate — or Aadhaar. */
export function guessIdType(filename: string): IdTypeKey {
  const text = filename.toLowerCase();
  if (/passport|\bpass\b/.test(text)) return "passport";
  if (/aadha?ar|adha?ar|uidai/.test(text)) return "aadhaar";
  if (/driving|licen[cs]e|\bdl\b/.test(text)) return "dl";
  if (/voter|\bepic\b/.test(text)) return "voter";
  if (/school/.test(text)) return "school";
  if (/birth/.test(text)) return "birth";
  return "aadhaar";
}

/** "Back" when the name says so, otherwise the type's first side. */
export function guessSide(filename: string, idType: IdTypeKey): string {
  const sides = ID_TYPES[idType].sides;
  if (sides.length > 1 && BACK.test(filename)) return sides[1];
  return sides[0];
}

function tokens(name: string): string[] {
  return words(name).filter((word) => word.length >= 3 && !FILLER.has(word));
}

/** Slot named in the filename as "guest 2" / "guest_2" / "g2", if any. */
function slotInName(filename: string): number | null {
  const match = words(filename).join(" ").match(/\b(?:guest|g)\s*([1-9])\b/);
  return match ? Number(match[1]) : null;
}

function guestByWord(filename: string, guests: StackGuest[]): StackGuest | null {
  const haystack = ` ${words(filename).join(" ")} `;
  let best: { guest: StackGuest; score: number } | null = null;
  for (const guest of guests) {
    const score = tokens(guest.name).filter((token) => haystack.includes(` ${token} `)).length;
    if (score > 0 && (!best || score > best.score)) best = { guest, score };
  }
  return best?.guest ?? null;
}

/** The guest who still needs this side, else the one with the fewest files. */
function nextGuest(guests: StackGuest[], side: string, sidesOf: Map<number, Set<string>>): StackGuest {
  const needs = guests.filter((guest) => !sidesOf.get(guest.slot)?.has(side));
  // An open guest before one who already has an ID on file: an ID sent later is usually the next guest's.
  if (needs.length) return needs.find((guest) => !guest.filled) ?? needs[0];
  return guests.reduce((fewest, guest) =>
    (sidesOf.get(guest.slot)?.size ?? 0) < (sidesOf.get(fewest.slot)?.size ?? 0) ? guest : fewest,
  );
}

function remember(sidesOf: Map<number, Set<string>>, slot: number, side: string) {
  const set = sidesOf.get(slot) ?? new Set<string>();
  if (side === PDF_BOTH_SIDES) {
    set.add("Front");
    set.add("Back");
  } else {
    set.add(side);
  }
  sidesOf.set(slot, set);
}

/**
 * One assignment per file, in the order the files arrived, so the console can
 * print "Guest 2 · Aadhaar · Back — IMG_2231.jpg" against each upload.
 */
export function sortStack(files: StackFile[], guests: StackGuest[]): StackAssignment[] {
  const party = guests.length ? [...guests].sort((a, b) => a.slot - b.slot) : [{ slot: 1, name: "Guest 1", age: "adult" as GuestAge }];
  const sidesOf = new Map<number, Set<string>>();

  return files.map((file) => {
    const idType = guessIdType(file.filename);
    const twoSided = ID_TYPES[idType].sides.includes("Front") && ID_TYPES[idType].sides.includes("Back");
    const isPdf = /\.pdf$/i.test(file.filename);
    const named = slotInName(file.filename);
    const guest =
      (named != null ? party.find((candidate) => candidate.slot === named) : undefined) ??
      guestByWord(file.filename, party) ??
      null;

    const baseSide = guessSide(file.filename, idType);
    const target = guest ?? nextGuest(party, baseSide, sidesOf);
    let side = isPdf && twoSided && !sidesOf.get(target.slot)?.size ? PDF_BOTH_SIDES : baseSide;

    // An anonymous photo guessed "Front" is the back when the guest already
    // sent a front and still owes one: two WhatsApp photos, no names.
    if (!guest && twoSided && side !== PDF_BOTH_SIDES) {
      const have = sidesOf.get(target.slot) ?? new Set<string>();
      const missing = ["Front", "Back"].filter((needed) => !have.has(needed));
      if (have.has(side) && missing.length === 1) side = missing[0];
    }

    remember(sidesOf, target.slot, side);

    return {
      filename: file.filename,
      slot: target.slot,
      guestName: target.name,
      guestAge: target.age,
      idType,
      side,
      documentType: documentLabel(target.slot, idType, side, target.name),
    };
  });
}

/**
 * The pre-arrival page's own rule (partyProblem) applied to a sorted stack:
 * one complete ID per booked guest, children included, of a type accepted for
 * that age, with every side it needs (and the Indian visa for a foreign
 * national). Null when the stack passes. It checks the sorting: types come
 * from the file names, or from the photos when they were read.
 */
export function stackProblem(assignments: StackAssignment[], booked: number, keptSlots: number[]): string | null {
  const bySlot = new Map<number, GuestSlotInput>();
  for (const placed of assignments) {
    const slot = bySlot.get(placed.slot) ?? {
      slot: placed.slot,
      name: placed.guestName,
      age: placed.guestAge,
      idType: placed.idType,
      foreign: placed.foreign === true,
      files: [],
    };
    if (slot.idType !== placed.idType) return `Guest ${placed.slot} has files of two different ID types.`;
    if (placed.foreign) slot.foreign = true;
    // Extra passport pages are more than the rule asks for, never less.
    if (!(placed.idType === "passport" && placed.side === PASSPORT_EXTRA_PAGE)) slot.files.push({ side: placed.side });
    bySlot.set(placed.slot, slot);
  }
  const slots = [...bySlot.values()];
  return partyProblem({ booked, keptSlots: keptSlots.filter((kept) => !bySlot.has(kept)), slots });
}
