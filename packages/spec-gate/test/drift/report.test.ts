/**
 * The report rows of `spec-gate drift`: for each case of the truth table, the
 * `hits`, `interrupt_candidates`, `review_only` and `gaps` the report holds,
 * checked against the library. The exit code of each row is checked in
 * `cli.test.ts`; here a row is read from whether `hits` is empty.
 */
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { runDrift } from "../../src/drift/index.js";
import { makeDriftRepo, driftRequest, type DriftRepo } from "./helpers.js";

const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function repo(
  ...a: Parameters<typeof makeDriftRepo>
): Promise<DriftRepo> {
  const r = await makeDriftRepo(...a);
  roots.push(r.dir);
  return r;
}

async function report(r: DriftRepo, to?: string) {
  const result = runDrift(r.spec, driftRequest(r, to));
  if (!result.ok) {
    throw new Error(
      `expected a report, got refusal ${result.code}: ${result.message}`,
    );
  }
  return result.report;
}

describe("drift report", () => {
  it("reports no hit for a changed path no binding or Non-goal covers", async () => {
    const r = await repo({ steps: [{ "docs/readme.md": "x\n" }] });
    const rep = await report(r);
    expect(rep.format).toBe("spec-gate-drift/1");
    expect(rep.spec).toBe("tiny-valid");
    expect(rep.base_commit).toBe(r.base);
    expect(rep.to).toBe(r.default);
    expect(rep.hits).toEqual([]);
    expect(rep.interrupt_candidates).toEqual([]);
    expect(rep.gaps).toEqual(["discovery-not-read"]);
  });

  it("hits a path equal to a binding file", async () => {
    const r = await repo({ steps: [{ "test/auth.test.ts": "x\n" }] });
    const rep = await report(r);
    expect(rep.hits).toEqual([
      { path: "test/auth.test.ts", nongoals: [], bindings: ["TP-1", "TP-2"] },
    ]);
  });

  it("hits a path equal to a fixtures entry", async () => {
    const r = await repo({ steps: [{ "test/fixtures/users.json": "{}\n" }] });
    const rep = await report(r);
    expect(rep.hits).toEqual([
      {
        path: "test/fixtures/users.json",
        nongoals: [],
        bindings: ["TP-1", "TP-2"],
      },
    ]);
  });

  it("hits a path under a fixtures directory", async () => {
    const bindings =
      "TP-9:\n  status: new\n  fixtures:\n    - test/fixtures/\n";
    const r = await repo({
      bindings,
      steps: [{ "test/fixtures/sub/deep.json": "d\n" }],
    });
    const rep = await report(r);
    expect(rep.hits).toEqual([
      {
        path: "test/fixtures/sub/deep.json",
        nongoals: [],
        bindings: ["TP-9"],
      },
    ]);
  });

  it("hits a path equal to a Non-goal path and names it an interrupt candidate", async () => {
    const r = await repo({ steps: [{ "src/legacy.ts": "y\n" }] });
    const rep = await report(r);
    expect(rep.hits).toEqual([
      { path: "src/legacy.ts", nongoals: ["NG-1"], bindings: [] },
    ]);
    expect(rep.interrupt_candidates).toEqual(["NG-1"]);
  });

  it("hits a path a Non-goal glob covers", async () => {
    const r = await repo({ steps: [{ "src/auth/token.ts": "t\n" }] });
    const rep = await report(r);
    expect(rep.hits).toEqual([
      { path: "src/auth/token.ts", nongoals: ["NG-1"], bindings: [] },
    ]);
    expect(rep.interrupt_candidates).toEqual(["NG-1"]);
  });

  it("hits the old side of a rename from a covered path to an uncovered one", async () => {
    const r = await repo({
      baseFiles: { "src/legacy.ts": "alpha\n" },
      steps: [{ "src/legacy.ts": null, "build/out.ts": "alpha\n" }],
    });
    const rep = await report(r);
    expect(rep.hits).toEqual([
      { path: "src/legacy.ts", nongoals: ["NG-1"], bindings: [] },
    ]);
    expect(rep.hits.map((h) => h.path)).not.toContain("build/out.ts");
  });

  it("lists a Non-goal line without paths in review_only and never as a hit", async () => {
    const r = await repo({ steps: [{ "docs/x.md": "1\n" }] });
    const rep = await report(r);
    expect(rep.review_only).toEqual(["NG-2"]);
    expect(rep.interrupt_candidates).not.toContain("NG-2");
    expect(rep.hits).toEqual([]);
  });

  it("reports no hit when --to equals base_commit", async () => {
    const r = await repo({ steps: [{ "docs/readme.md": "x\n" }] });
    const rep = await report(r, r.base);
    expect(rep.base_commit).toBe(r.base);
    expect(rep.to).toBe(r.base);
    expect(rep.hits).toEqual([]);
  });

  it("sorts multiple covered hits by path", async () => {
    const r = await repo({
      steps: [{ "src/legacy.ts": "y\n", "test/auth.test.ts": "x\n" }],
    });
    const rep = await report(r);
    expect(rep.hits.map((h) => h.path)).toEqual([
      "src/legacy.ts",
      "test/auth.test.ts",
    ]);
    expect(rep.interrupt_candidates).toEqual(["NG-1"]);
  });

  it("emits the report keys in the fixed order", async () => {
    const r = await repo({ steps: [{ "src/legacy.ts": "y\n" }] });
    const rep = await report(r);
    expect(Object.keys(JSON.parse(JSON.stringify(rep)))).toEqual([
      "format",
      "spec",
      "base_commit",
      "to",
      "hits",
      "interrupt_candidates",
      "review_only",
      "gaps",
    ]);
    expect(Object.keys(JSON.parse(JSON.stringify(rep.hits[0])))).toEqual([
      "path",
      "nongoals",
      "bindings",
    ]);
  });
});
