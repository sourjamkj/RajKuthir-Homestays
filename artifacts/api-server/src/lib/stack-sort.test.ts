import { test } from "node:test";
import assert from "node:assert/strict";

import { guessIdType, guessSide, sortStack, stackProblem, type StackGuest } from "./stack-sort.ts";
import { PDF_BOTH_SIDES } from "./guest-id-rules.ts";

const couple: StackGuest[] = [
  { slot: 1, name: "Riya Sen", age: "adult" },
  { slot: 2, name: "Arnab Sen", age: "adult" },
];

test("named files land on the guest they name, with the side the name says", () => {
  const out = sortStack(
    [
      { filename: "riya-front.jpg" },
      { filename: "riya-back.jpg" },
      { filename: "arnab-front.jpg" },
      { filename: "arnab-back.jpg" },
    ],
    couple,
  );
  assert.deepEqual(out.map((file) => [file.slot, file.side]), [
    [1, "Front"],
    [1, "Back"],
    [2, "Front"],
    [2, "Back"],
  ]);
  assert.equal(out[2].documentType.startsWith("Guest 2 · Aadhaar · Front"), true);
});

test("anonymous photos still pair up: one front and one back per guest", () => {
  const out = sortStack(
    [{ filename: "IMG_2231.jpg" }, { filename: "IMG_2232.jpg" }, { filename: "IMG_2233.jpg" }, { filename: "IMG_2234.jpg" }],
    couple,
  );
  const sides = new Map<number, string[]>();
  for (const file of out) sides.set(file.slot, [...(sides.get(file.slot) ?? []), file.side]);
  assert.deepEqual(sides.get(1)?.sort(), ["Back", "Front"]);
  assert.deepEqual(sides.get(2)?.sort(), ["Back", "Front"]);
});

test("one two-sided e-Aadhaar PDF covers a guest", () => {
  const out = sortStack([{ filename: "aadhaar-riya.pdf" }, { filename: "aadhaar-arnab.pdf" }], couple);
  assert.deepEqual(out.map((file) => [file.slot, file.side]), [
    [1, PDF_BOTH_SIDES],
    [2, PDF_BOTH_SIDES],
  ]);
});

test("'guest 2' in the filename wins over a name guess", () => {
  const out = sortStack([{ filename: "guest_2_back.jpg" }, { filename: "guest 2 front.jpg" }], couple);
  assert.deepEqual(out.map((file) => file.slot), [2, 2]);
});

test("a passport page is one side, not front/back", () => {
  assert.equal(guessIdType("arnab-passport.pdf"), "passport");
  assert.equal(guessSide("arnab-passport-back.pdf", "passport"), "Photo page");
});

test("an unmatched guest list still files everything under Guest 1", () => {
  const out = sortStack([{ filename: "scan.jpg" }], []);
  assert.equal(out.length, 1);
  assert.equal(out[0].slot, 1);
  assert.equal(out[0].guestName, "Guest 1");
});

test("more files than guests keeps filling the guest who still needs a side", () => {
  const out = sortStack(
    [{ filename: "a.jpg" }, { filename: "b.jpg" }, { filename: "c.jpg" }],
    [{ slot: 1, name: "Riya Sen", age: "adult" }],
  );
  assert.deepEqual(out.map((file) => file.side), ["Front", "Back", "Front"]);
});

test("children keep their age, so the printed sheet says child", () => {
  const out = sortStack([{ filename: "school-id.jpg" }], [{ slot: 3, name: "Mira Sen", age: "child" }]);
  assert.equal(out[0].guestAge, "child");
  assert.equal(out[0].idType, "school");
  assert.equal(out[0].documentType, "Guest 3 · School ID · Front – Mira Sen");
});

test("a driving licence is recognised and keeps its own sides", () => {
  assert.equal(guessIdType("DL-Riya.jpg"), "dl");
  assert.equal(guessSide("DL-Riya-back.jpg", "dl"), "Back");
});

test("an emailed stack is verified only when it meets the pre-arrival rule", () => {
  const complete = sortStack(
    [{ filename: "riya-front.jpg" }, { filename: "riya-back.jpg" }, { filename: "arnab-front.jpg" }, { filename: "arnab-back.jpg" }],
    couple,
  );
  assert.equal(stackProblem(complete, 2, []), null);

  // A missing back side holds the whole stack for review.
  const noBack = sortStack([{ filename: "riya-front.jpg" }, { filename: "riya-back.jpg" }, { filename: "arnab-front.jpg" }], couple);
  assert.match(stackProblem(noBack, 2, []) ?? "", /back of Arnab Sen's Aadhaar/);

  // Fewer guests than booked: one ID per guest, children included.
  const onlyRiya = sortStack([{ filename: "riya-front.jpg" }, { filename: "riya-back.jpg" }], couple);
  assert.match(stackProblem(onlyRiya, 2, []) ?? "", /Add an ID for Guest 2/);
  // ...unless that guest's ID is already on file.
  assert.equal(stackProblem(onlyRiya, 2, [2]), null);

  // Two ID types on one guest cannot be one card.
  const mixed = sortStack([{ filename: "riya-aadhaar-front.jpg" }, { filename: "riya-passport.jpg" }], couple);
  assert.match(stackProblem(mixed, 1, []) ?? "", /two different ID types/);
});

test("an unread photo sent later goes to the guest with no ID on file", () => {
  const party: StackGuest[] = [
    { slot: 1, name: "Pramit Basak", age: "adult", filled: true },
    { slot: 2, name: "Guest 2", age: "adult" },
  ];
  assert.deepEqual(sortStack([{ filename: "whatsapp-1.jpg" }], party).map((a) => a.slot), [2]);
});
