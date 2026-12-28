import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Read as text: site.ts needs Vite's import.meta.env, so node can't import it.
const site = readFileSync(new URL("./site.ts", import.meta.url), "utf8");
const list = site.slice(site.indexOf("export const NEIGHBOURHOOD"), site.indexOf("] as const;"));

test("every place opens its own Google Maps listing", () => {
  const titles = list.match(/title: '/g) ?? [];
  const ids = [...list.matchAll(/placeId: '(ChIJ[\w-]{23})'/g)].map((m) => m[1]);
  assert.ok(titles.length > 18);
  assert.equal(ids.length, titles.length);
  assert.equal(new Set(ids).size, ids.length);
});

test("the haat is the same distance everywhere it is written", () => {
  const km = /title: 'Sonajhuri Khoai Haat',[^}]*distance: '~(\d+) km'/.exec(list)?.[1];
  assert.ok(km);
  for (const file of ["../components/HomeStory.tsx", "../pages/PetFriendly.tsx"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const m of source.matchAll(/Sonajhuri (?:Khoai )?Haat\D{0,20}?(\d+) km/g)) assert.equal(m[1], km, file);
  }
});
