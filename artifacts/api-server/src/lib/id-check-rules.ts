import { ID_TYPES, PDF_BOTH_SIDES, type IdTypeKey } from "./guest-id-rules.ts";

/**
 * Claude's check of each uploaded ID, before management looks.
 *
 * The owner's call (13 Dec 2026, after a photo of a bed passed as an ID):
 * Claude reads every upload; anything it flags is rejected at once with the
 * reason, and the guest re-uploads only that guest's ID. A clean ID still
 * waits for management's Verify, which is the owner's rule for who verifies.
 *
 * This is the pure half: the switch, the prompt, the answer's shape, and the
 * reasons a guest is shown. No ID number or date of birth is asked for.
 */

/** Off until the owner sets ID_CLAUDE_CHECK=on on the api-server. */
export function idCheckOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["ID_CLAUDE_CHECK"]?.trim().toLowerCase() === "on";
}

/** What the guest said this file is. */
export type ExpectedFile = { slot: number; name: string; idType: IdTypeKey; side: string };

export const CHECK_ANSWERS = ["yes", "no", "not_shown"] as const;
type Answer = (typeof CHECK_ANSWERS)[number];

export type FileCheck = {
  index: number;
  isIdentityDocument: boolean;
  matchesExpected: boolean;
  readable: boolean;
  allCornersVisible: boolean;
  bothSides?: boolean;
  nameMatches: Answer;
  expired: Answer;
};

export const CHECK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["files"],
  properties: {
    files: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "isIdentityDocument", "matchesExpected", "readable", "allCornersVisible", "bothSides", "nameMatches", "expired"],
        properties: {
          index: { type: "integer" },
          isIdentityDocument: { type: "boolean" },
          matchesExpected: { type: "boolean" },
          readable: { type: "boolean" },
          allCornersVisible: { type: "boolean" },
          bothSides: { type: "boolean" },
          nameMatches: { type: "string", enum: [...CHECK_ANSWERS] },
          expired: { type: "string", enum: [...CHECK_ANSWERS] },
        },
      },
    },
  },
} as const;

const withArticle = (label: string) => `${/^[aeiou]/i.test(label) ? "an" : "a"} ${label}`;

/** Most files in one model call: above 20 the API refuses large photos. */
export const CHECK_BATCH = 18;

/** A big group's files in calls of at most CHECK_BATCH; each file is judged on its own, so the split changes no answer. */
export function checkBatches<T>(files: T[]): T[][] {
  return Array.from({ length: Math.ceil(files.length / CHECK_BATCH) }, (_, i) => files.slice(i * CHECK_BATCH, (i + 1) * CHECK_BATCH));
}

/** One line per file telling the model what the guest said it is. */
export function expectedLine(index: number, file: ExpectedFile): string {
  const side = file.side === PDF_BOTH_SIDES ? "both the front and the back, in one file," : `the ${file.side.toLowerCase()}`;
  return `File ${index}: should be ${side} of ${withArticle(ID_TYPES[file.idType]?.label ?? "photo ID")} for a guest named "${file.name}".`;
}

export function checkPrompt(fileCount: number, today: string): string {
  return [
    `These ${fileCount} files were uploaded by guests of an Indian homestay as their identity documents. Each file is preceded by what the guest said it is.`,
    "For every file, answer:",
    "- index: its number.",
    "- isIdentityDocument: true only if the file shows a real government or school identity document (Aadhaar, passport, OCI card, driving licence, voter ID, school ID, birth certificate, Indian visa). A photo of a room, a person, a screen with no document, or any other object is false.",
    "- matchesExpected: true if it is the document type and side the guest said. A single photo or PDF that holds both the front and the back of the card counts as the front. The back of an Aadhaar card counts even though it shows no photo.",
    "- bothSides: true only if this one file shows both the front and the back of the same card (side by side, one above the other, or on two pages).",
    "- readable: true if the holder's name, photo and ID number can be made out. Fine print (address lines, disclaimers, a second language) does not count, and two sides shown small in one picture are still readable when those can be made out.",
    "- allCornersVisible: true if no part of the document is cut off by the edge of the picture.",
    "- nameMatches: yes if the holder's name printed on it is the guest's name given (allow spelling, initials, a missing middle name or a different order), no if it is clearly someone else, not_shown if this side shows no name.",
    `- expired: yes if a printed expiry or validity date is before ${today}, no if it is on or after, not_shown if it shows none.`,
    "Do not copy any ID number, name or date of birth into your answer.",
  ].join("\n");
}

/** Null unless the answer covers each file exactly once. */
export function parseCheck(raw: unknown, fileCount: number): FileCheck[] | null {
  const files = (raw as { files?: unknown })?.files;
  if (!Array.isArray(files) || files.length !== fileCount) return null;
  const seen = new Set<number>();
  const out: FileCheck[] = [];
  for (const entry of files as Array<Record<string, unknown>>) {
    const index = Number(entry?.index);
    if (!Number.isInteger(index) || index < 1 || index > fileCount || seen.has(index)) return null;
    if (!CHECK_ANSWERS.includes(entry.nameMatches as Answer) || !CHECK_ANSWERS.includes(entry.expired as Answer)) return null;
    seen.add(index);
    out.push({
      index,
      isIdentityDocument: entry.isIdentityDocument === true,
      matchesExpected: entry.matchesExpected === true,
      readable: entry.readable === true,
      allCornersVisible: entry.allCornersVisible === true,
      bothSides: entry.bothSides === true,
      nameMatches: entry.nameMatches as Answer,
      expired: entry.expired as Answer,
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Why one file will not do, in words the guest can act on; null when it is fine. */
export function fileProblem(file: ExpectedFile, check: FileCheck): string | null {
  const label = ID_TYPES[file.idType]?.label ?? "ID";
  // A file with both sides has no one side to name: "the front and back (pdf)" meant nothing to a guest with a photo.
  const both = file.side === PDF_BOTH_SIDES;
  const part = both ? "ID" : file.side.toLowerCase();
  if (!check.isIdentityDocument) return `The ${both ? "file" : part} is not a photo of an ID`;
  if (!check.matchesExpected) return both ? `That file is not ${withArticle(label)}. Upload it, or pick the right ID type` : `The ${part} is not the ${part} of ${withArticle(label)}. Upload that side, or pick the right ID type`;
  if (file.side === PDF_BOTH_SIDES && !check.bothSides) return `Only one side of the ${label} is in that file. Add both the front and the back`;
  if (!check.readable) return `The ${part} is blurred or too dark to read`;
  if (!check.allCornersVisible) return `Part of the ${part} is cut off; all four corners must be visible`;
  if (check.expired === "yes") return `The ${label} has expired`;
  if (check.nameMatches === "no") return `The name on the ${label} does not match ${file.name || "the guest"}`;
  return null;
}

/** One reason per guest whose ID will not do, joining that guest's problems. */
export function slotReasons(files: ExpectedFile[], checks: FileCheck[]): Map<number, string> {
  const bySlot = new Map<number, string[]>();
  for (const [i, file] of files.entries()) {
    const check = checks.find((c) => c.index === i + 1);
    const problem = check ? fileProblem(file, check) : null;
    if (!problem) continue;
    const list = bySlot.get(file.slot) ?? [];
    if (!list.includes(problem)) list.push(problem);
    bySlot.set(file.slot, list);
  }
  return new Map([...bySlot].map(([slot, problems]) => [slot, `${problems.join(". ")}.`.slice(0, 500)]));
}
