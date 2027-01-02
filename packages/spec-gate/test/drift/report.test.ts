/**
 * The report rows of `spec-gate drift`: for each case of the truth table, the
 * `hits`, `interrupt_candidates`, `review_only` and `gaps` the report holds,
 * checked against the library. The exit code of each row is checked in
 * `cli.test.ts`; here a row is read from whether `hits` is empty.
 */
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runDrift } from "../../src/drift/index.js";
import {
  SPEC_REL,
  commitOnBranch,
  makeDriftRepo,
  driftRequest,
  type DriftRepo,
} from "./helpers.js";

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

  it("withholds a hit path that holds the token", async () => {
    const r = await repo({
      steps: [{ "src/auth/madeUpToken0123.ts": "t\n" }],
    });
    vi.stubEnv("GITHUB_TOKEN", "madeUpToken0123");
    try {
      expect((await report(r)).hits).toEqual([
        {
          path: "(withheld: it holds GITHUB_TOKEN)",
          nongoals: ["NG-1"],
          bindings: [],
        },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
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

describe("drift report with --allow-unmerged", () => {
  async function unmerged(r: DriftRepo, to: string) {
    const result = runDrift(r.spec, {
      ...driftRequest(r, to),
      allowUnmerged: true,
    });
    if (!result.ok) {
      throw new Error(
        `expected a report, got refusal ${result.code}: ${result.message}`,
      );
    }
    return result.report;
  }

  it("measures a --to that is ahead of the default branch and says that the flag was used", async () => {
    const r = await repo({ steps: [{ "docs/readme.md": "x\n" }] });
    const to = await commitOnBranch(r, { "src/legacy.ts": "y\n" });
    const rep = await unmerged(r, to);
    expect(rep.to).toBe(to);
    expect(rep.allow_unmerged).toBe(true);
    expect(rep.hits).toEqual([
      { path: "src/legacy.ts", nongoals: ["NG-1"], bindings: [] },
    ]);
    expect(rep.interrupt_candidates).toEqual(["NG-1"]);
    expect(Object.keys(JSON.parse(JSON.stringify(rep)))).toEqual([
      "format",
      "spec",
      "base_commit",
      "to",
      "allow_unmerged",
      "hits",
      "interrupt_candidates",
      "review_only",
      "gaps",
    ]);
  });

  it("for a --to on the default branch gives the report of the run without the flag, plus the marker", async () => {
    const r = await repo({ steps: [{ "src/legacy.ts": "y\n" }] });
    const plain = await report(r);
    expect("allow_unmerged" in plain).toBe(false);
    expect(await unmerged(r, r.default)).toEqual({
      ...plain,
      allow_unmerged: true,
    });
  });

  it("reads the bindings from the default-ref commit when the branch changed bindings.yaml, as bind does", async () => {
    const r = await repo({ steps: [{ "docs/readme.md": "x\n" }] });
    const bound =
      "TP-1:\n  status: new\n  file: test/other.test.ts\n" +
      "TP-2:\n  status: existing\n  selector: login works\n  file: test/auth.test.ts\n";
    const to = await commitOnBranch(r, {
      [`${SPEC_REL}/bindings.yaml`]: bound,
      "test/other.test.ts": "o\n",
      "test/auth.test.ts": "a\n",
    });
    const rep = await unmerged(r, to);
    // The default-ref bindings name test/auth.test.ts for TP-1 and TP-2 and
    // never test/other.test.ts.
    expect(rep.hits).toEqual([
      { path: "test/auth.test.ts", nongoals: [], bindings: ["TP-1", "TP-2"] },
    ]);
    // Without the flag the same work-tree bindings are not merged.
    const plain = runDrift(r.spec, driftRequest(r, r.default));
    expect(!plain.ok && plain.code).toBe("not-merged");
  });

  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  it.each<[string, (r: DriftRepo) => Promise<string>]>([
    [
      "a branch edit of the spec's Non-goal",
      async (r) =>
        commitOnBranch(r, {
          [`${SPEC_REL}/spec.md`]: fs
            .readFileSync(`${r.spec}/spec.md`, "utf8")
            .replace("src/legacy.ts, src/auth/**", "src/elsewhere.ts"),
          "src/legacy.ts": "y\n",
        }),
    ],
    [
      "a work-tree edit of the spec that was not committed",
      async (r) => {
        const to = await commitOnBranch(r, { "src/legacy.ts": "y\n" });
        fs.appendFileSync(`${r.spec}/spec.md`, "\nNothing here counts.\n");
        fs.appendFileSync(`${r.spec}/testplan.yaml`, "# not committed\n");
        fs.appendFileSync(`${r.spec}/bindings.yaml`, "# not committed\n");
        return to;
      },
    ],
  ])("%s does not change what the report says", async (_what, make) => {
    const r = await repo({ steps: [{ "docs/readme.md": "x\n" }] });
    const to = await make(r);
    const rep = await unmerged(r, to);
    expect(rep.hits).toEqual([
      { path: "src/legacy.ts", nongoals: ["NG-1"], bindings: [] },
    ]);
    expect(rep.interrupt_candidates).toEqual(["NG-1"]);
  });
});
