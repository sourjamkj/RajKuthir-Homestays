import { fileProblem, type ExpectedFile, type FileCheck } from "./id-check-rules.ts";
import type { FileRead } from "./id-read-rules.ts";

/**
 * Which models read and check guest IDs, in order. ID_READER_MODEL picks the first; a Gemini model
 * (owner's choice, 15 Dec 2026) is backed up by Sonnet, then Opus. A Claude model keeps its own
 * server-side fallback, as before. The WB checks themselves (id-check-rules.ts) never change with the model.
 */
export const ID_DEFAULT_MODEL = "claude-opus-5-5";
export const ID_CLAUDE_BACKUPS = ["claude-sonnet-5-5", "claude-opus-5-5"] as const;

export const isGeminiModel = (model: string): boolean => model.trim().toLowerCase().startsWith("gemini");

export function idModelOrder(requested: string | undefined): string[] {
  const first = requested?.trim() || ID_DEFAULT_MODEL;
  if (!isGeminiModel(first)) return [first];
  return [first, ...ID_CLAUDE_BACKUPS];
}

/** Agreement between the answering model and a second, shadow model on the same files: verdicts only, no ID data. */
export function compareChecks(files: ExpectedFile[], main: FileCheck[], shadow: FileCheck[]) {
  let same = 0;
  let mainOnlyRejects = 0;
  let shadowOnlyRejects = 0;
  files.forEach((file, i) => {
    const a = main[i] ? fileProblem(file, main[i]!) === null : null;
    const b = shadow[i] ? fileProblem(file, shadow[i]!) === null : null;
    if (a === b) same += 1;
    else if (a === false) mainOnlyRejects += 1;
    else shadowOnlyRejects += 1;
  });
  return { files: files.length, same, mainOnlyRejects, shadowOnlyRejects };
}

/** Same for reading an emailed stack: same person grouping, ID type and side for each file. */
export function compareReads(main: FileRead[], shadow: FileRead[]) {
  const key = (reads: FileRead[], i: number) => {
    const r = reads[i];
    if (!r) return null;
    // Person numbers are labels: compare which earlier file each file is grouped with, not the number itself.
    const firstOfPerson = reads.findIndex((x) => x.person === r.person);
    return `${firstOfPerson}|${r.idType}|${r.side}|${r.under18}|${r.indianNational}`;
  };
  let same = 0;
  for (let i = 0; i < main.length; i += 1) if (key(main, i) === key(shadow, i)) same += 1;
  return { files: main.length, same, different: main.length - same };
}
