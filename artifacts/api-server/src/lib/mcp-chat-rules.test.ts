import { test } from "node:test";
import assert from "node:assert/strict";

import { maskIdNumbers } from "./mcp-chat-rules.ts";

test("ID numbers are masked; phone numbers, amounts and booking references are not", () => {
  for (const id of ["1234 5678 9012", "123456789012", "ABCDE1234F", "M1234567", "ABC1234567", "WB12 20150012345"]) {
    assert.equal(maskIdNumbers(`it is ${id} ok`), "it is [ID number hidden] ok", id);
  }
  const plain = "Call 9999900000 about RK-01JAN-ABCD2, Rs 2,500 on 2 Jan";
  assert.equal(maskIdNumbers(plain), plain);
});
