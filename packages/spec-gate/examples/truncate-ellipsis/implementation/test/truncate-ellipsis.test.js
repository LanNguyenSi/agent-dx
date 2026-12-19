import { test } from "node:test";
import assert from "node:assert/strict";
import { truncate } from "../src/truncate.js";

test("marks a cut text with the ellipsis, inside max", () => {
  assert.equal(truncate("hello world", 5), "hell…");
  assert.equal(truncate("abcdefgh", 3), "ab…");
  assert.equal(truncate("abcdef", 5), "abcd…");
});

test("returns a text of exactly max characters whole", () => {
  assert.equal(truncate("abcde", 5), "abcde");
});
