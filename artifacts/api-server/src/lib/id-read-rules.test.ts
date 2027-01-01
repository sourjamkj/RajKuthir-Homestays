import { test } from "node:test";
import assert from "node:assert/strict";

import { assignmentsFromRead, parseRead, placeOf, sameName, type FileRead } from "./id-read-rules.ts";
import { stackProblem, type StackGuest } from "./stack-sort.ts";

const files = (n: number) => Array.from({ length: n }, (_, i) => ({ filename: `10000427${i}.jpg` }));
const placeholders = (n: number): StackGuest[] =>
  Array.from({ length: n }, (_, i) => ({ slot: i + 1, name: `Guest ${i + 1}`, age: "adult" as const }));

const read = (index: number, person: number, name: string, idType: FileRead["idType"], side: FileRead["side"], extra: Partial<FileRead> = {}): FileRead => ({
  index, person, name, idType, side, indianNational: true, under18: false, ...extra,
});

// A family of five, photographed front then back: Indian passport, two OCI holders (one a child), two Aadhaar.
const family: FileRead[] = [
  read(1, 1, "Arun Basu", "passport", "photo_page"),
  read(2, 1, "", "passport", "back"),
  read(3, 2, "Mira Basu Roy", "oci", "front", { indianNational: false }),
  read(4, 2, "", "oci", "back", { indianNational: false }),
  read(5, 3, "Tapan Basu", "aadhaar", "front"),
  read(6, 3, "", "aadhaar", "back"),
  read(7, 4, "Lata Basu", "aadhaar", "front"),
  read(8, 4, "", "aadhaar", "back"),
  read(9, 5, "Kabir Roy", "oci", "front", { indianNational: false, under18: true }),
  read(10, 5, "", "oci", "back", { indianNational: false, under18: true }),
];

test("a read stack fills one card per person, with the name, age, type and sides read", () => {
  const out = assignmentsFromRead(family, files(10), placeholders(5), "Arun Basu");
  assert.ok(out);
  assert.deepEqual(out.map((a) => [a.slot, a.guestName, a.idType, a.side]), [
    [1, "Arun Basu", "passport", "Photo page"],
    [1, "Arun Basu", "passport", "Address page"],
    [2, "Mira Basu Roy", "passport", "Photo page"],
    [2, "Mira Basu Roy", "passport", "Indian visa"],
    [3, "Tapan Basu", "aadhaar", "Front"],
    [3, "Tapan Basu", "aadhaar", "Back"],
    [4, "Lata Basu", "aadhaar", "Front"],
    [4, "Lata Basu", "aadhaar", "Back"],
    [5, "Kabir Roy", "passport", "Photo page"],
    [5, "Kabir Roy", "passport", "Indian visa"],
  ]);
  assert.equal(out[8]!.guestAge, "child");
  assert.equal(out[2]!.foreign, true);
  assert.equal(out[0]!.documentType, "Guest 1 · Passport · Photo page – Arun Basu");
  // ...and it passes the same rule as the pre-arrival form.
  assert.equal(stackProblem(out, 5, []), null);
});

test("the lead guest on the booking is Guest 1 wherever their ID sits in the mail", () => {
  const out = assignmentsFromRead(family, files(10), placeholders(5), "Lata Basu");
  assert.equal(out?.find((a) => a.guestName === "Lata Basu")?.slot, 1);
  assert.equal(out?.find((a) => a.guestName === "Arun Basu")?.slot, 2);
  // A shared surname alone picks nobody: the booking name "Basu" is two people.
  const unclear = assignmentsFromRead(family, files(10), placeholders(5), "Basu");
  assert.equal(unclear?.find((a) => a.guestName === "Arun Basu")?.slot, 1, "order of appearance then");
});

test("a guest already on the stay keeps their number", () => {
  const party: StackGuest[] = [{ slot: 1, name: "Tapan Basu", age: "adult" }, { slot: 2, name: "Lata Basu", age: "adult" }];
  const out = assignmentsFromRead(family.slice(4, 8), files(4), party, null);
  assert.deepEqual(out?.map((a) => a.slot), [1, 1, 2, 2]);
});

test("a foreign national's passport without the Indian visa is held for review", () => {
  const out = assignmentsFromRead([read(1, 1, "Mira Roy", "passport", "photo_page", { indianNational: false })], files(1), placeholders(1), null);
  assert.ok(out);
  assert.match(stackProblem(out, 1, []) ?? "", /indian visa of Mira Roy's Passport/);
});

test("anything the form has no place for falls back to file-name sorting", () => {
  assert.equal(assignmentsFromRead([read(1, 1, "Arun Basu", "other", "front")], files(1), placeholders(1), null), null);
  assert.equal(assignmentsFromRead([read(1, 1, "", "aadhaar", "front")], files(1), placeholders(1), null), null, "a person with no readable name");
});

test("an answer that misses or repeats a file is not used", () => {
  const ok = { files: family.slice(0, 2) };
  assert.equal(parseRead(ok, 2)?.length, 2);
  assert.equal(parseRead(ok, 3), null);
  assert.equal(parseRead({ files: [family[0], family[0]] }, 2), null);
  assert.equal(parseRead({ files: [{ ...family[0], idType: "pan" }] }, 1), null);
  assert.equal(parseRead(null, 1), null);
});

test("an ID sent later for a new person goes to the next guest with no ID, never onto a guest who has one", () => {
  // Pramit's stay: 2 guests, his own ID on file; the second guest's ID arrives in the chat.
  const party: StackGuest[] = [
    { slot: 1, name: "Pramit Basak", age: "adult", filled: true },
    { slot: 2, name: "Guest 2", age: "adult" },
  ];
  const out = assignmentsFromRead([read(1, 1, "Riya Sen", "aadhaar", "front")], files(1), party, "Pramit Basak");
  assert.deepEqual(out?.map((a) => a.slot), [2]);
  // The same guest resending their own ID still lands on their own place.
  const again = assignmentsFromRead([read(1, 1, "Pramit Basak", "aadhaar", "front")], files(1), party, "Pramit Basak");
  assert.deepEqual(again?.map((a) => a.slot), [1]);
});

test("a relative with the same surname never gets another guest's place", () => {
  const party: StackGuest[] = [
    { slot: 1, name: "Asha Sen", age: "adult", filled: true },
    { slot: 2, name: "Guest 2", age: "adult" },
  ];
  const out = assignmentsFromRead([read(1, 1, "Ravi Sen", "aadhaar", "front")], files(1), party, "Meena Sen");
  assert.deepEqual(out!.map((a) => [a.slot, a.guestName]), [[2, "Ravi Sen"]]);
  // A rejected file keeps its owner's place too.
  party[0]!.filled = false;
  assert.equal(assignmentsFromRead([read(1, 1, "Ravi Sen", "aadhaar", "front")], files(1), party, null)![0]!.slot, 2);
  // The same person written differently still matches.
  for (const name of ["ASHA SEN", "Asha Kumari Sen", "A. Sen", "Sen Asha"]) assert.equal(sameName(name, "Asha Sen"), true, name);
  for (const name of ["Ravi Sen", "R Sen", ""]) assert.equal(sameName(name, "Asha Sen"), false, name);
});

test("one photo showing both sides is filed as both", () => {
  assert.equal(placeOf({ index: 1, person: 1, name: "A", idType: "aadhaar", side: "both", indianNational: true, under18: false })?.side, "Front and back (PDF)");
});
