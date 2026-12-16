/**
 * The readers of spec files on a platform without `O_NOFOLLOW` (Windows, for
 * one). A file of its own, because the replaced constants hold for every
 * module of the file, and through the lint reader, because the built CLI of
 * the other tests cannot be given other constants.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readSpecFileBytes } from "../../src/lint/files.js";
import { tempDir } from "./helpers.js";

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<
    typeof import("node:fs") & { default: typeof import("node:fs") }
  >();
  const constants = { ...real.constants, O_NOFOLLOW: undefined };
  const replaced = { ...real.default, constants };
  return { ...real, constants, default: replaced };
});

let dir = "";
beforeEach(() => {
  dir = tempDir("spec-gate-no-nofollow-");
  fs.writeFileSync(path.join(dir, "real.md"), "text\n");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it("still reads a regular file", () => {
  expect(fs.constants.O_NOFOLLOW).toBeUndefined();
  const read = readSpecFileBytes(dir, "real.md");
  expect(read.ok && read.bytes.toString("utf8")).toBe("text\n");
});

it("still refuses a link", () => {
  fs.symlinkSync("real.md", path.join(dir, "spec.md"));
  const read = readSpecFileBytes(dir, "spec.md");
  expect(read.ok ? "read" : read.code).toBe("input-not-regular");
});
