import { ID_TYPES, PASSPORT_EXTRA_PAGE, PDF_BOTH_SIDES, VISA_SIDE, documentLabel, type GuestAge, type IdTypeKey } from "./guest-id-rules.ts";
import type { StackAssignment, StackGuest } from "./stack-sort.ts";

/**
 * Turning what Claude read off a stack of emailed ID photos into guest cards.
 *
 * File names say nothing ("1000042771.jpg"), so the email path asks the model
 * which person, ID type and side each file is. This file is the pure half: the
 * prompt, the answer's shape, and the mapping onto the same slots, types and
 * sides the pre-arrival form uses. No ID number is asked for or kept.
 *
 * Pure: no imports with side effects, tested in id-read-rules.test.ts.
 */

export const READ_ID_TYPES = ["aadhaar", "passport", "oci", "dl", "voter", "school", "birth", "other"] as const;
export const READ_SIDES = ["front", "back", "both", "photo_page", "visa", "other"] as const;

export type FileRead = {
  index: number;
  /** Same number on every file of one person's ID. */
  person: number;
  name: string;
  idType: (typeof READ_ID_TYPES)[number];
  side: (typeof READ_SIDES)[number];
  indianNational: boolean;
  under18: boolean;
};

export const READ_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["files"],
  properties: {
    files: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "person", "name", "idType", "side", "indianNational", "under18"],
        properties: {
          index: { type: "integer" },
          person: { type: "integer" },
          name: { type: "string" },
          idType: { type: "string", enum: [...READ_ID_TYPES] },
          side: { type: "string", enum: [...READ_SIDES] },
          indianNational: { type: "boolean" },
          under18: { type: "boolean" },
        },
      },
    },
  },
} as const;

export function readPrompt(fileCount: number, today: string): string {
  return [
    `These ${fileCount} files are identity documents a guest emailed to an Indian homestay, in order, numbered from 1.`,
    "For every file, say:",
    "- index: its number.",
    "- person: a number shared by every file of the same person's ID (1 for the first person who appears, 2 for the next, and so on). The back of a card belongs to the same person as its front, even when no name is printed on it.",
    "- name: the holder's full name as printed, or an empty string if this file shows none.",
    "- idType: aadhaar, passport, oci (Overseas Citizen of India card or booklet), dl (driving licence), voter, school (school ID), birth (birth certificate), or other if it is not one of these or not an ID.",
    "- side: front or back for cards, or both when this one file shows the front and the back of the same card; for a passport, photo_page for the page with the photo and visa for an Indian visa, back for any other page; for an OCI card, front for the page with the photo and back for the other; other if none fits.",
    "- indianNational: false when the document shows the holder is not an Indian citizen (a foreign passport, an OCI card, a foreign visa holder), otherwise true.",
    `- under18: true when the date of birth shows the holder is under 18 on ${today}.`,
    "Do not copy any ID number or date of birth into your answer.",
  ].join("\n");
}

/** Null unless the answer covers each file exactly once with a usable reading. */
export function parseRead(raw: unknown, fileCount: number): FileRead[] | null {
  const files = (raw as { files?: unknown })?.files;
  if (!Array.isArray(files) || files.length !== fileCount) return null;
  const out: FileRead[] = [];
  const seen = new Set<number>();
  for (const entry of files as Array<Record<string, unknown>>) {
    const index = Number(entry?.index);
    const person = Number(entry?.person);
    if (!Number.isInteger(index) || index < 1 || index > fileCount || seen.has(index)) return null;
    if (!Number.isInteger(person) || person < 1) return null;
    if (!READ_ID_TYPES.includes(entry.idType as FileRead["idType"])) return null;
    if (!READ_SIDES.includes(entry.side as FileRead["side"])) return null;
    seen.add(index);
    out.push({
      index,
      person,
      name: typeof entry.name === "string" ? entry.name.replace(/\s+/g, " ").trim().slice(0, 120) : "",
      idType: entry.idType as FileRead["idType"],
      side: entry.side as FileRead["side"],
      indianNational: entry.indianNational !== false,
      under18: entry.under18 === true,
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** The site's ID type and side for one reading; null when the form has no place for it. */
export function placeOf(read: FileRead): { idType: IdTypeKey; side: string; foreign: boolean } | null {
  switch (read.idType) {
    case "aadhaar":
    case "dl":
    case "voter":
      if (read.side === "both") return { idType: read.idType, side: PDF_BOTH_SIDES, foreign: false };
      if (read.side === "front" || read.side === "back") {
        return { idType: read.idType, side: read.side === "front" ? "Front" : "Back", foreign: false };
      }
      return null;
    case "school":
    case "birth":
      return { idType: read.idType, side: ID_TYPES[read.idType].sides[0], foreign: false };
    case "passport": {
      const foreign = !read.indianNational;
      if (read.side === "photo_page" || read.side === "front" || read.side === "both") return { idType: "passport", side: "Photo page", foreign };
      if (read.side === "visa") return { idType: "passport", side: VISA_SIDE, foreign };
      if (read.side === "back") return { idType: "passport", side: PASSPORT_EXTRA_PAGE, foreign };
      return null;
    }
    // The owner's call (13 Dec 2026): an OCI card is filed as the passport type, its photo page as
    // the photo page and its other side as the Indian visa, for a foreign national.
    case "oci":
      if (read.side === "front" || read.side === "photo_page") return { idType: "passport", side: "Photo page", foreign: true };
      if (read.side === "back" || read.side === "visa") return { idType: "passport", side: VISA_SIDE, foreign: true };
      return null;
    default:
      return null;
  }
}

function tokens(name: string): string[] {
  return name.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 3);
}

function shared(a: string, b: string): number {
  const left = new Set(tokens(a));
  return tokens(b).filter((word) => left.has(word)).length;
}

/** The candidate sharing the most name words with `name`; family members share a surname, so one word is not enough when another candidate shares more. */
function bestByName<T>(name: string, candidates: T[], nameOf: (candidate: T) => string): T | undefined {
  let best: { candidate: T; score: number } | undefined;
  let tie = false;
  for (const candidate of candidates) {
    const score = shared(name, nameOf(candidate));
    if (!score) continue;
    if (!best || score > best.score) {
      best = { candidate, score };
      tie = false;
    } else if (score === best.score) {
      tie = true;
    }
  }
  return best && !tie ? best.candidate : undefined;
}

/**
 * Whether two written names can be one person: every word of the shorter is in the longer, an initial
 * standing for a word. A shared surname is not enough (seen 1 Jan 2027).
 */
export function sameName(a: string, b: string): boolean {
  const words = (name: string) => name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length) as [string[], string[]];
  if (!short.length) return false;
  const left = [...long];
  // Full words first, so an initial can't use up the word another part of the name needs.
  return [...short].sort((x, y) => y.length - x.length).every((word) => {
    const i = left.findIndex((other) => other === word || ((word.length === 1 || other.length === 1) && other[0] === word[0]));
    if (i < 0) return false;
    left.splice(i, 1);
    return true;
  });
}

/**
 * One assignment per file, in file order, or null when any file cannot be
 * placed (then the caller sorts by file name instead).
 *
 * Each person becomes one guest card. A person whose name matches a guest
 * already on the stay keeps that guest's number; otherwise the lead guest
 * named on the booking is Guest 1 and the rest follow in the order they
 * appear. The name, adult or child, ID type and sides are what was read.
 */
export function assignmentsFromRead(
  reads: FileRead[],
  files: Array<{ filename: string }>,
  party: StackGuest[],
  leadName: string | null,
): StackAssignment[] | null {
  if (reads.length !== files.length) return null;
  const placed = reads.map((read) => placeOf(read));
  if (placed.some((place) => !place)) return null;

  type Person = { person: number; name: string; age: GuestAge; foreign: boolean };
  const people = new Map<number, Person>();
  for (const [i, read] of reads.entries()) {
    const known = people.get(read.person) ?? { person: read.person, name: "", age: "adult" as GuestAge, foreign: false };
    if (!known.name && read.name) known.name = read.name;
    if (read.under18) known.age = "child";
    if (placed[i]!.foreign) known.foreign = true;
    people.set(read.person, known);
  }
  if ([...people.values()].some((person) => !person.name)) return null;

  const named = party.filter((guest) => !/^Guest \d+$/.test(guest.name.trim()));
  const slotOf = new Map<number, number>();
  const taken = new Set<number>();
  for (const person of people.values()) {
    const match = bestByName(person.name, named.filter((guest) => !taken.has(guest.slot) && sameName(person.name, guest.name)), (guest) => guest.name);
    if (match) {
      slotOf.set(person.person, match.slot);
      taken.add(match.slot);
    }
  }
  if (!named.length && leadName) {
    const lead = bestByName(leadName, [...people.values()].filter((person) => !slotOf.has(person.person)), (person) => person.name);
    if (lead) {
      slotOf.set(lead.person, 1);
      taken.add(1);
    }
  }
  // A person whose name matches nobody on the stay goes to the first guest with no ID on file yet,
  // never onto a guest who already has one (an ID sent later in the chat is the next guest's).
  // Nor onto a place another name's file holds, even a rejected one. `filled` is set only for places read from files.
  const filled = new Set(party.filter((guest) => guest.filled || (guest.filled === false && named.includes(guest))).map((guest) => guest.slot));
  let next = 1;
  for (const person of [...people.values()].sort((a, b) => a.person - b.person)) {
    if (slotOf.has(person.person)) continue;
    while (taken.has(next) || filled.has(next)) next += 1;
    slotOf.set(person.person, next);
    taken.add(next);
  }

  return reads.map((read, i) => {
    const person = people.get(read.person)!;
    const place = placed[i]!;
    const slot = slotOf.get(read.person)!;
    return {
      filename: files[i]!.filename,
      slot,
      guestName: person.name,
      guestAge: person.age,
      idType: place.idType,
      side: place.side,
      foreign: person.foreign,
      documentType: documentLabel(slot, place.idType, place.side, person.name),
    };
  });
}
