import { test } from "node:test";
import assert from "node:assert/strict";
import { truncate } from "../src/truncate.js";

test("returns short text unchanged", () => {
  assert.equal(truncate("hello", 10), "hello");
});
