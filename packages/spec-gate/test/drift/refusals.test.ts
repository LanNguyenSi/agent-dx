/**
 * Every refusal code of `spec-gate drift`: a precondition that does not hold
 * or a path the check cannot judge is `{ ok: false, code }` with no report.
 * The CLI exit 2 and the stderr line are checked in `cli.test.ts`.
 */
import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { git } from "../canonical/helpers.js";
import { runDrift } from "../../src/drift/index.js";
import { makeDriftRepo, driftRequest, type DriftRepo } from "./helpers.js";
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
});
