import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkPath } from "../src/engine.js";
import { defaultConfig } from "../src/config.js";
import { allPacks } from "../src/packs/registry.js";

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slop-walk-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("walk + ignore globs", () => {
  it("does not descend into node_modules", () => {
    fs.mkdirSync(path.join(tmp, "node_modules", "deep"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "node_modules", "deep", "evil.md"),
      "</result>",
    );
    fs.writeFileSync(path.join(tmp, "real.md"), "</result>");

    const summary = checkPath(tmp, {
      packs: allPacks,
      config: defaultConfig(),
    });
    expect(summary.filesScanned).toBe(1);
    expect(summary.violations).toHaveLength(1);
    expect(summary.violations[0].path).toContain("real.md");
  });

  it("does not descend into dist or build or coverage", () => {
    for (const dir of ["dist", "build", "coverage", ".git"]) {
      fs.mkdirSync(path.join(tmp, dir), { recursive: true });
      fs.writeFileSync(path.join(tmp, dir, "x.md"), "</result>");
    }
    fs.writeFileSync(path.join(tmp, "real.md"), "</result>");

    const summary = checkPath(tmp, {
      packs: allPacks,
      config: defaultConfig(),
    });
    expect(summary.filesScanned).toBe(1);
  });

  it("scans nested non-ignored directories", () => {
    fs.mkdirSync(path.join(tmp, "src", "deep", "nest"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src", "deep", "nest", "x.md"),
      "</result>",
    );

    const summary = checkPath(tmp, {
      packs: allPacks,
      config: defaultConfig(),
    });
    expect(summary.filesScanned).toBe(1);
    expect(summary.violations).toHaveLength(1);
  });

  // `notScanned` for a single target the library was handed: a target under a
  // built-in ignore directory names itself with a reason instead of vanishing
  // from the count, and an empty directory names itself as `no-files`. A target
  // that scans files carries no `notScanned` at all (the scans above: `dist`
  // above, `src/deep` here).
  it("names a single-file target under a built-in ignore directory", () => {
    fs.mkdirSync(path.join(tmp, "dist"), { recursive: true });
    const target = path.join(tmp, "dist", "x.md");
    fs.writeFileSync(target, "</result>");

    const summary = checkPath(target, {
      packs: allPacks,
      config: defaultConfig(),
    });
    expect(summary.filesScanned).toBe(0);
    expect(summary.notScanned).toEqual([
      { path: target, reason: "ignored-by-default" },
    ]);
  });

  it("names an empty directory target with no-files", () => {
    const dir = path.join(tmp, "empty");
    fs.mkdirSync(dir);

    const summary = checkPath(dir, {
      packs: allPacks,
      config: defaultConfig(),
    });
    expect(summary.filesScanned).toBe(0);
    expect(summary.notScanned).toEqual([{ path: dir, reason: "no-files" }]);
  });
});
