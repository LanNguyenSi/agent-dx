import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// fchmodSync is replaced by a stub that can be told to fail; everything else
// in node:fs is the real module.
const state = vi.hoisted(() => ({ failFchmod: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    fchmodSync: (fd: number, mode: number) => {
      if (state.failFchmod) {
        throw Object.assign(new Error("EPERM: stubbed fchmod"), {
          code: "EPERM",
        });
      }
      return real.fchmodSync(fd, mode);
    },
  };
});

import { runExport } from "../src/commands/export.js";
import { FrictionDb } from "../src/db.js";

let tmp: string;
let dbPath: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "friction-log-fchmod-fail-"));
  dbPath = join(tmp, "db.sqlite");
  const db = new FrictionDb(dbPath);
  try {
    db.insertFriction({ title: "a", source: "manual" });
  } finally {
    db.close();
  }
});

afterEach(() => {
  state.failFchmod = false;
  rmSync(tmp, { recursive: true, force: true });
});

describe("export --out when fchmod fails", () => {
  it("fails loudly and leaves an existing regular file's content intact", () => {
    const outPath = join(tmp, "out.json");
    writeFileSync(outPath, "precious old content\n");
    state.failFchmod = true;

    expect(() => runExport({ format: "json", out: outPath, dbPath })).toThrow(
      /stubbed fchmod/,
    );

    expect(readFileSync(outPath, "utf8")).toBe("precious old content\n");
  });

  it("does not call fchmod for a device, so a failing fchmod cannot break /dev/null", () => {
    state.failFchmod = true;

    const res = runExport({ format: "json", out: "/dev/null", dbPath });

    expect(res.count).toBe(1);
  });
});
