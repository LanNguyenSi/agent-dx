/**
 * Every refusal code of `spec-gate drift`: a precondition that does not hold
 * or a path the check cannot judge is `{ ok: false, code }` with no report.
 * The CLI exit 2 and the stderr line are checked in `cli.test.ts`.
 *
 * `output-too-large` is exercised by the shared git runner tests
 * (`test/lint/git`), which inject an oversized output directly; nothing an
 * offline repository can produce drives the drift runner to it. `git-failed`
 * is reached below by removing an object the default commit's tree needs.
 */
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "../canonical/helpers.js";
import { runDrift } from "../../src/drift/index.js";
import {
  REMOTE_MAIN,
  SPEC_REL,
  commitOnBranch,
  makeDriftRepo,
  driftRequest,
  type DriftOptions,
  type DriftRepo,
} from "./helpers.js";
import { fixtureText } from "../exporters/repo.js";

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

async function refusal(
  r: DriftRepo,
  to?: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const result = runDrift(r.spec, { ...driftRequest(r, to), ...extra });
  if (result.ok) {
    throw new Error(
      `expected a refusal, got a report with ${result.report.hits.length} hits`,
    );
  }
  return result.code;
}

/** A commit that shares no history with the default branch, off the work tree. */
async function unrelatedCommit(dir: string): Promise<string> {
  const emptyTree = await git(
    dir,
    ["hash-object", "-t", "tree", "/dev/null"],
    20,
  );
  return git(dir, ["commit-tree", emptyTree, "-m", "unrelated"], 20);
}

/** A commit added ahead of the default branch (its parent is the default tip). */
async function commitAheadOfDefault(dir: string): Promise<string> {
  fs.writeFileSync(`${dir}/ahead.md`, "ahead\n");
  await git(dir, ["add", "-A"], 21);
  await git(dir, ["commit", "-q", "-m", "ahead"], 21);
  return git(dir, ["rev-parse", "HEAD"], 21);
}

describe("drift refusals", () => {
  it("unknown-argument: an extra argument the verb does not know", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    expect(await refusal(r, undefined, { unknownArguments: 1 })).toBe(
      "unknown-argument",
    );
  });

  it("to-invalid: --to is not a full commit id", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    expect(await refusal(r, "deadbeef")).toBe("to-invalid");
  });

  it("git-input-invalid: --repo is not a git work tree", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const result = runDrift(r.spec, {
      repo: r.dir + "/nope",
      defaultRef: "refs/remotes/origin/main",
      to: r.default,
    });
    expect(!result.ok && result.code).toBe("git-input-invalid");
  });

  it("not-merged: a work-tree-only change of bindings.yaml is not read", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    fs.appendFileSync(`${r.spec}/bindings.yaml`, "# work tree only\n");
    expect(await refusal(r)).toBe("not-merged");
  });

  it("not-proposed: a draft spec is refused", async () => {
    const r = await repo({ draft: true, steps: [{ "docs/a.md": "x\n" }] });
    expect(await refusal(r)).toBe("not-proposed");
  });

  it("to-not-a-commit: --to is well formed but no commit of the repository", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    expect(await refusal(r, "0".repeat(40))).toBe("to-not-a-commit");
  });

  it("base-untrusted: the spec's base_commit is not a commit of the repository", async () => {
    // A well-formed commit id that no commit of the repository holds; an
    // all-zero id would be read as the integer 0 by the YAML parser, so a
    // non-numeric hex run stands in for it.
    const spec = fixtureText("spec.md")
      .split("0123456789abcdef0123456789abcdef01234567")
      .join("f".repeat(40));
    const r = await repo({ spec, steps: [{ "docs/a.md": "x\n" }] });
    expect(await refusal(r)).toBe("base-untrusted");
  });

  it("base-untrusted: base_commit is a real commit, but on a side branch", async () => {
    // The base_commit is the full id of a commit that exists in the
    // repository (the `isCommit` half of the check passes) yet sits on a
    // branch of its own, so it is not an ancestor of the default commit
    // (the `isAncestor` half fails). This is the arm a non-existent commit
    // id cannot reach: removing the `isAncestor` conjunct survives there.
    const r = await repo({
      sideBranchBase: true,
      steps: [{ "docs/a.md": "x\n" }],
    });
    expect(await refusal(r)).toBe("base-untrusted");
  });

  it("to-before-base: --to is base_commit's parent on the default branch", async () => {
    // --to is a real commit on the default branch and an ancestor of
    // base_commit, not base_commit or a descendant of it: it opens a range
    // that runs backwards, so the to-before-base check refuses it (the
    // range it would measure is empty in the wrong direction).
    const r = await repo({
      preBase: true,
      steps: [{ "docs/a.md": "x\n" }],
    });
    expect(await refusal(r, r.preBase)).toBe("to-before-base");
  });

  it("to-before-base: --to shares no history with base_commit", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const to = await unrelatedCommit(r.dir);
    expect(await refusal(r, to)).toBe("to-before-base");
  });

  it("to-not-on-default: --to is ahead of the default branch", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const to = await commitAheadOfDefault(r.dir);
    expect(await refusal(r, to)).toBe("to-not-on-default");
  });

  it("nongoal-path-not-canonical: a Non-goal path with a '.' segment", async () => {
    // `..` is refused by the spec parser itself; a '.' segment passes the
    // parser's relative-path check and is refused by the export path rule.
    const spec = fixtureText("spec.md").replace(
      "src/legacy.ts, src/auth/**",
      "src/./evil.ts",
    );
    const r = await repo({ spec, steps: [{ "docs/a.md": "x\n" }] });
    expect(await refusal(r)).toBe("nongoal-path-not-canonical");
  });

  it("nongoal-glob-unsupported: a Non-goal path with a '?' character", async () => {
    const spec = fixtureText("spec.md").replace(
      "src/legacy.ts, src/auth/**",
      "src/legacy?.ts",
    );
    const r = await repo({ spec, steps: [{ "docs/a.md": "x\n" }] });
    expect(await refusal(r)).toBe("nongoal-glob-unsupported");
  });

  it("binding-path-not-canonical: a binding file with a '..' segment", async () => {
    const r = await repo({
      bindings: "TP-1:\n  status: new\n  file: ../evil.ts\n",
      steps: [{ "docs/a.md": "x\n" }],
    });
    expect(await refusal(r)).toBe("binding-path-not-canonical");
  });

  it("binding-path-glob: a binding file with a '*' character", async () => {
    const r = await repo({
      bindings: "TP-1:\n  status: new\n  file: test/*.ts\n",
      steps: [{ "docs/a.md": "x\n" }],
    });
    expect(await refusal(r)).toBe("binding-path-glob");
  });

  it("spec-invalid: the merged check refuses a spec.md that does not parse", async () => {
    // A merged-check parse code reached through `drift`: the bad spec.md is
    // committed on the default branch (so the work tree matches it and the
    // byte-equality holds) but does not parse, and the refusal is the
    // export merged check's own code rather than a drift precondition.
    const spec = fixtureText("spec.md").replace("## Acceptance", "## Wishes");
    const r = await repo({ spec, steps: [{ "docs/a.md": "x\n" }] });
    expect(await refusal(r)).toBe("spec-invalid");
  });
});

describe("drift refusals with --allow-unmerged", () => {
  function refusalWith(r: DriftRepo, to: string): string {
    const result = runDrift(r.spec, {
      ...driftRequest(r, to),
      allowUnmerged: true,
    });
    if (result.ok) throw new Error("expected a refusal, got a report");
    return result.code;
  }

  it("the refusal of a --to ahead of the default branch is the flag's alone", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const to = await commitOnBranch(r, { "docs/b.md": "y\n" });
    expect(await refusal(r, to)).toBe("to-not-on-default");
    const result = runDrift(r.spec, {
      ...driftRequest(r, to),
      allowUnmerged: true,
    });
    expect(result.ok).toBe(true);
  });

  // Every other refusal of the verb stays with the flag. Each row builds a
  // repository, names the commit `--to` takes, and the code it must refuse
  // with.
  it.each<
    [
      string,
      DriftOptions,
      // The base no-unused-vars rule reads the names in a signature as variables.
      // eslint-disable-next-line no-unused-vars
      (r: DriftRepo) => Promise<string>,
      string,
    ]
  >([
    [
      "to-before-base: --to is the parent of base_commit",
      { preBase: true },
      async (r) => r.preBase!,
      "to-before-base",
    ],
    [
      "to-before-base: --to shares no history with base_commit",
      {},
      async (r) => unrelatedCommit(r.dir),
      "to-before-base",
    ],
    [
      "to-not-a-commit: --to is no commit of the repository",
      {},
      async () => "0".repeat(40),
      "to-not-a-commit",
    ],
    [
      "base-untrusted: base_commit sits on a side branch",
      { sideBranchBase: true },
      async (r) => r.default,
      "base-untrusted",
    ],
    [
      "not-proposed: the spec at the default commit is a draft",
      { draft: true },
      async (r) => r.default,
      "not-proposed",
    ],
    [
      "binding-path-not-canonical: a binding file with a '..' segment",
      { bindings: "TP-1:\n  status: new\n  file: ../evil.ts\n" },
      async (r) => r.default,
      "binding-path-not-canonical",
    ],
    [
      "not-merged: the default commit holds no spec yet",
      {},
      async (r) => {
        await git(r.dir, ["update-ref", REMOTE_MAIN, r.base]);
        return r.default;
      },
      "not-merged",
    ],
  ])("%s", async (_what, options, toOf, code) => {
    const r = await repo({ ...options, steps: [{ "docs/a.md": "x\n" }] });
    expect(refusalWith(r, await toOf(r))).toBe(code);
  });

  it("probe-artefact-present: the default commit holds a probe artefact", async () => {
    const r = await repo({
      steps: [
        {
          "docs/a.md": "x\n",
          [`${SPEC_REL}/review/coldread.probe.md`]: "probe\n",
        },
      ],
    });
    const to = await commitOnBranch(r, { "docs/b.md": "y\n" });
    expect(refusalWith(r, to)).toBe("probe-artefact-present");
  });

  it("a probe artefact only in the work tree is not read: the default commit is the input", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const to = await commitOnBranch(r, { "docs/b.md": "y\n" });
    fs.mkdirSync(`${r.spec}/review`, { recursive: true });
    fs.writeFileSync(`${r.spec}/review/coldread.probe.md`, "probe\n");
    const result = runDrift(r.spec, {
      ...driftRequest(r, to),
      allowUnmerged: true,
    });
    expect(result.ok).toBe(true);
  });
});

describe("drift refusals that read the repository at the default commit", () => {
  /** Another copy of the spec directory on the default branch, at `rel`; returns the new tip. */
  async function copySpecTo(r: DriftRepo, rel: string): Promise<string> {
    fs.cpSync(r.spec, `${r.dir}/${rel}`, { recursive: true });
    await git(r.dir, ["add", "-A"], 30);
    await git(r.dir, ["commit", "-q", "-m", "a copy of the spec"], 30);
    const tip = await git(r.dir, ["rev-parse", "HEAD"], 30);
    await git(r.dir, ["update-ref", REMOTE_MAIN, tip], 30);
    return tip;
  }

  function run(r: DriftRepo, to: string, allowUnmerged: boolean) {
    return runDrift(r.spec, {
      ...driftRequest(r, to),
      ...(allowUnmerged ? { allowUnmerged: true } : {}),
    });
  }

  it("a parent of the spec directory that is a symlink is refused with the flag, whatever it points at", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    const to = await copySpecTo(r, "archive/s1");
    // The control: the same repository, no link, is read.
    expect(run(r, to, true).ok).toBe(true);
    // A branch that makes `specs` a link to the directory that holds a
    // merged copy of the same name would have that copy read instead.
    fs.rmSync(`${r.dir}/specs`, { recursive: true });
    fs.symlinkSync(`${r.dir}/archive`, `${r.dir}/specs`);
    const result = run(r, to, true);
    expect(result.ok ? "a report" : result.code).toBe("spec-dir-invalid");
  });

  it.each([false, true])(
    "a spec directory name git reads do not accept is path-invalid, with the flag %s",
    async (allowUnmerged) => {
      const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
      const to = await copySpecTo(r, "specs/s 1");
      const result = runDrift(`${r.dir}/specs/s 1`, {
        ...driftRequest(r, to),
        ...(allowUnmerged ? { allowUnmerged: true } : {}),
      });
      expect(result.ok ? "a report" : result.code).toBe("path-invalid");
    },
  );

  it("a tree of the default commit that git cannot read is git-failed with the flag", async () => {
    const r = await repo({ steps: [{ "docs/a.md": "x\n" }] });
    // The spec directory's own tree object goes missing: reading whether it
    // holds a probe artefact fails in git, and the run is refused.
    const tree = await git(r.dir, ["rev-parse", `${r.default}:${SPEC_REL}`]);
    fs.rmSync(`${r.dir}/.git/objects/${tree.slice(0, 2)}/${tree.slice(2)}`);
    const result = run(r, r.default, true);
    expect(result.ok ? "a report" : result.code).toBe("git-failed");
  });
});
