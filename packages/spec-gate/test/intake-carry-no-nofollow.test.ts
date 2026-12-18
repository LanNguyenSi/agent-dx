/**
 * The carry-over read on a platform without `O_NOFOLLOW` (Windows, for one).
 * A file of its own, because the replaced constants hold for every module of
 * the file, and through the carry reader, because the built CLI of the other
 * carry tests cannot be given other constants.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IntakeError } from "../src/intake/index.js";
import { readCarrySource } from "../src/intake/carry.js";

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<
    typeof import("node:fs") & { default: typeof import("node:fs") }
  >();
  const constants = { ...real.constants, O_NOFOLLOW: undefined };
  const replaced = { ...real.default, constants };
  return { ...real, constants, default: replaced };
});

let repo = "";
beforeEach(() => {
  repo = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-carry-no-nofollow-")),
  );
  fs.mkdirSync(path.join(repo, "specs", "old-spec"), { recursive: true });
  fs.writeFileSync(path.join(repo, "specs", "old-spec", "spec.md"), "text\n");
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

it("refuses to read a carried file, because a link cannot be refused at the open", () => {
  expect(fs.constants.O_NOFOLLOW).toBeUndefined();
  let caught: unknown;
  try {
    readCarrySource(repo, "old-spec", "specs");
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(IntakeError);
  expect((caught as IntakeError).code).toBe("carry-file-invalid");
  expect((caught as IntakeError).message).toContain("no O_NOFOLLOW");
});
