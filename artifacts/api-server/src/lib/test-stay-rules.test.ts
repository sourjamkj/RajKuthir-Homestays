import { test } from "node:test";
import assert from "node:assert/strict";
import { dropIds } from "./test-stay-rules.ts";

test("a test stay is left out and real stays are kept", () => {
  const rows = [{ id: "real-1" }, { id: "test-1" }, { id: "real-2" }];
  assert.deepEqual(dropIds(rows, new Set(["test-1"])), [{ id: "real-1" }, { id: "real-2" }]);
  assert.equal(dropIds(rows, new Set()), rows, "no test stays: the same rows, untouched");
});
