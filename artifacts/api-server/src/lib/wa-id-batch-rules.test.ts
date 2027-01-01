import assert from "node:assert/strict";
import { test } from "node:test";

import { batcher, filing, idBatchText, inOrder } from "./wa-id-batch-rules.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("an album is filed one photo at a time and answered once", async () => {
  const replies: string[] = [];
  const order: number[] = [];
  let running = 0;
  const answer = batcher((phone) => replies.push(phone));
  await Promise.all([30, 5, 20, 1].map((ms, i) => inOrder("91", async () => {
    assert.equal(++running, 1);
    await sleep(ms);
    order.push(i);
    running -= 1;
  }).then(() => answer("91", "b1", 40))));
  assert.deepEqual(order, [0, 1, 2, 3]);
  await sleep(90);
  assert.deepEqual(replies, ["91"]);
  assert.equal(filing("91"), false);
});

test("the answer waits while a photo is still being filed, and one failure doesn't stop the next", async () => {
  const replies: string[] = [];
  const failed = inOrder("92", async () => { throw new Error("no"); });
  const slow = inOrder("92", () => sleep(60));
  batcher((phone) => replies.push(phone))("92", "b2", 10);
  await assert.rejects(failed);
  await sleep(30);
  assert.deepEqual(replies, []);
  await slow;
  await sleep(40);
  assert.deepEqual(replies, ["92"]);
});

test("the one reply says what is still needed, or that everything is accepted", () => {
  assert.match(idBatchText({ verified: true, owed: [], oneSide: false, extra: false }), /Every ID for your stay is accepted/);
  const short = idBatchText({ verified: false, owed: ["Asha Roy: the back"], oneSide: false, extra: true });
  assert.match(short, /• Asha Roy: the back/);
  assert.match(short, /press Remove/);
  assert.doesNotMatch(short, /accepted/);
});
