/**
 * The outcomes of the check that a repository on disk cannot be made to
 * produce: the final lint refusing to run after the git inputs resolved,
 * `HEAD` or the default ref moving while it runs, and a git read failing in the middle of a
 * condition. The lint and the git primitives are wrapped so a test can act in
 * that moment; without a hook every wrapped function is the real one.
 */
import { execFileSync } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkApproval } from "../../src/approve/index.js";
import type { LintRunResult } from "../../src/lint/index.js";
import type { RuleContext, RuleFinding } from "../../src/lint/types.js";
import { REMOTE_MAIN } from "../lint/git-helpers.js";
import {
  build,
  check,
  checkLanded,
  cond,
  failing,
  hostFor,
  land,
  requestFor,
} from "./helpers.js";

const seam = vi.hoisted(() => ({
  /** Replaces the result of the final lint. */
  // eslint-disable-next-line no-unused-vars
  afterLint: undefined as ((result: unknown) => unknown) | undefined,
  /** Called before `isAncestor`; may throw. */
  // eslint-disable-next-line no-unused-vars
  onAncestor: undefined as ((a: string, b: string) => void) | undefined,
  /** Called before `resolveRef` with the number of the call; may throw. */
  // eslint-disable-next-line no-unused-vars
  onResolveRef: undefined as ((call: number) => void) | undefined,
  resolveRefCalls: 0,
  /** Replaces the findings of the `.spec-gate/` rule for a call without inputs. */
  configFindings: undefined as unknown[] | undefined,
}));

vi.mock("../../src/lint/run.js", async (original) => {
  const actual = await original<typeof import("../../src/lint/run.js")>();
  return {
    ...actual,
    lintSpecDir: (...args: Parameters<typeof actual.lintSpecDir>) => {
      const result = actual.lintSpecDir(...args);
      return seam.afterLint === undefined ? result : seam.afterLint(result);
    },
  };
});

vi.mock("../../src/lint/git/index.js", async (original) => {
  const actual = await original<typeof import("../../src/lint/git/index.js")>();
  return {
    ...actual,
    isAncestor: (repo: string, a: string, b: string) => {
      seam.onAncestor?.(a, b);
      return actual.isAncestor(repo, a, b);
    },
    resolveRef: (repo: string, ref: string) => {
      seam.resolveRefCalls += 1;
      seam.onResolveRef?.(seam.resolveRefCalls);
      return actual.resolveRef(repo, ref);
    },
  };
});

vi.mock("../../src/lint/rules/refs.js", async (original) => {
  const actual =
    await original<typeof import("../../src/lint/rules/refs.js")>();
  return {
    ...actual,
    checkSpecChangesConfig: (ctx: RuleContext) =>
      seam.configFindings !== undefined && ctx.inputs.spec.state === "absent"
        ? (seam.configFindings as RuleFinding[])
        : actual.checkSpecChangesConfig(ctx),
  };
});

beforeEach(() => {
  seam.afterLint = undefined;
  seam.onAncestor = undefined;
  seam.onResolveRef = undefined;
  seam.resolveRefCalls = 0;
  seam.configFindings = undefined;
});

/** The error the git primitives throw; taken from the wrapped module. */
async function gitError(): Promise<Error> {
  const { LintGitError } = await import("../../src/lint/git/index.js");
  return new LintGitError("git-failed", "git could not compare two commits");
}

describe("condition 4 and the final lint", { timeout: 60_000 }, () => {
  it("holds when the lint ran untouched: the final lint, with git inputs, nothing skipped", async () => {
    const s = await build();
    let seen: LintRunResult | undefined;
    seam.afterLint = (result) => {
      seen = result as LintRunResult;
      return result;
    };
    const report = await check(s);
    expect(seen).toMatchObject({
      ok: true,
      report: { mode: "final", ok: true, skipped: [] },
    });
    expect(cond(report, 4)).toMatchObject({ ok: true, code: "ok" });
    expect(report.approved).toBe(true);
  });

  it("the lint could not run: lint-failed", async () => {
    const s = await build();
    seam.afterLint = () => ({ ok: false, message: "usage" });
    const report = await check(s);
    expect(cond(report, 4)).toMatchObject({ ok: false, code: "lint-failed" });
    expect(report.approved).toBe(false);
    expect(failing(report)).toEqual([4]);
  });

  it("HEAD moved while the lint ran: head-moved", async () => {
    const s = await build();
    seam.afterLint = (result) => {
      execFileSync(
        "git",
        ["-C", s.dir, "checkout", "-q", "--detach", s.draft],
        { stdio: "ignore" },
      );
      return result;
    };
    const report = await check(s);
    expect(cond(report, 4)).toMatchObject({ ok: false, code: "head-moved" });
    expect(report.head).toBe(s.head);
    expect(report.approved).toBe(false);
    expect(failing(report)).toEqual([4]);
  });

  /** Moves the default ref to `commit`, as a fetch would while the lint runs. */
  function moveRef(dir: string, commit: string): void {
    execFileSync("git", ["-C", dir, "update-ref", REMOTE_MAIN, commit], {
      stdio: "ignore",
    });
  }

  it("the default ref moved while the lint ran: default-ref-moved, no ref value in the message", async () => {
    const s = await build();
    seam.afterLint = (result) => {
      moveRef(s.dir, s.draft);
      return result;
    };
    const report = await check(s);
    expect(cond(report, 4)).toMatchObject({
      ok: false,
      code: "default-ref-moved",
    });
    expect(JSON.stringify(cond(report, 4))).not.toContain(s.draft);
    expect(JSON.stringify(cond(report, 4))).not.toContain(REMOTE_MAIN);
    expect(report.approved).toBe(false);
    expect(failing(report)).toEqual([4]);
  });

  it("the default ref moved while the lint ran, after the merge: default-ref-moved", async () => {
    const m = await land(await build(), "merge-commit");
    seam.afterLint = (result) => {
      moveRef(m.dir, m.draft);
      return result;
    };
    const report = await checkLanded(m);
    expect(cond(report, 4)).toMatchObject({
      ok: false,
      code: "default-ref-moved",
    });
    expect(report.approved).toBe(false);
    expect(failing(report)).toEqual([4]);
  });

  it.each(["open", "open with --base", "merged"] as const)(
    "the default ref moved right after the check resolved it, %s: not approved, condition 4 fails",
    async (mode) => {
      const s = await build();
      const m = mode === "merged" ? await land(s, "merge-commit") : undefined;
      // Building the repository resolved refs too; count from here. The
      // first call is the resolution of the git inputs, whose commit the
      // whole check works from; the ref moves before the next read.
      seam.resolveRefCalls = 0;
      seam.onResolveRef = (call) => {
        if (call === 2) moveRef(s.dir, s.draft);
      };
      const over = mode === "open with --base" ? { base: s.c1 } : {};
      const report =
        m === undefined ? await check(s, {}, over) : await checkLanded(m);
      expect(cond(report, 4)).toMatchObject({
        ok: false,
        code: "default-ref-moved",
      });
      expect(report.approved).toBe(false);
      expect(failing(report)).toEqual([4]);
    },
  );

  it.each(["open", "open with --base", "merged"] as const)(
    "the default ref moved before the check began, from the commit the caller resolved, %s: not approved, condition 4 fails",
    async (mode) => {
      const s = await build();
      const m = mode === "merged" ? await land(s, "merge-commit") : undefined;
      const resolved = m === undefined ? s.c1 : m.landed;
      moveRef(s.dir, s.draft);
      const over = {
        defaultCommit: resolved,
        ...(mode === "open with --base" ? { base: s.c1 } : {}),
      };
      const report =
        m === undefined
          ? await check(s, {}, over)
          : await checkLanded(m, {}, over);
      expect(cond(report, 4)).toMatchObject({
        ok: false,
        code: "default-ref-moved",
      });
      expect(report.approved).toBe(false);
      expect(failing(report)).toEqual([4]);
    },
  );

  it("a commit handed in that the ref does not name is never approved, though the rest holds", async () => {
    const s = await build();
    const report = await check(s, {}, { defaultCommit: s.draft });
    expect(cond(report, 4)).toMatchObject({
      ok: false,
      code: "default-ref-moved",
    });
    expect(report.approved).toBe(false);
  });

  it("a commit handed in that the ref names is the commit the check works from: approved as without it", async () => {
    const s = await build();
    const report = await check(s, {}, { defaultCommit: s.c1 });
    expect(report.approved).toBe(true);
    expect(failing(report)).toEqual([]);
  });

  it("the default ref cannot be read again after the lint: git-failed, a report and no exception", async () => {
    const s = await build();
    const error = await gitError();
    // The throw fires on every resolveRef after the lint returned.
    let lintRan = false;
    seam.afterLint = (result) => {
      lintRan = true;
      return result;
    };
    seam.onResolveRef = () => {
      if (lintRan) throw error;
    };
    const report = await check(s);
    expect(cond(report, 4)).toMatchObject({
      ok: false,
      code: "git-failed",
      message: "the default ref could not be read again",
    });
    expect(report.approved).toBe(false);
    expect(failing(report)).toEqual([4]);
  });
});

describe(
  "a git read fails in the middle of the check",
  { timeout: 60_000 },
  () => {
    it("inside a condition: git-failed for that condition, a report and no exception", async () => {
      const s = await build();
      const error = await gitError();
      // The comparison of the head with the reference commit, which only
      // condition 2 makes.
      seam.onAncestor = (a, b) => {
        if (a === s.head && b === s.c1) throw error;
      };
      const report = await check(s);
      expect(cond(report, 2)).toMatchObject({ ok: false, code: "git-failed" });
      expect(report.approved).toBe(false);
      expect(failing(report)).toEqual([2]);
    });

    it("the comparison under .spec-gate/ could not be made: git-failed for condition 7", async () => {
      const s = await build();
      seam.configFindings = [
        {
          file: "repo:.spec-gate",
          path: "$",
          code: "git-failed",
          message: "x",
        },
      ];
      const report = await check(s);
      expect(cond(report, 7)).toMatchObject({ ok: false, code: "git-failed" });
      expect(report.approved).toBe(false);
      expect(failing(report)).toEqual([7]);
    });

    it("a failed comparison beside a changed path is git-failed, not a count of paths", async () => {
      const s = await build();
      seam.configFindings = [
        {
          file: "repo:.spec-gate/a",
          path: "$",
          code: "spec-changes-config",
          message: "x",
        },
        {
          file: "repo:.spec-gate",
          path: "$",
          code: "git-failed",
          message: "x",
        },
      ];
      const report = await check(s);
      expect(cond(report, 7)).toMatchObject({ ok: false, code: "git-failed" });
    });
  },
);

/** The id of an annotated tag object that points at `commit`: an object id that is not a commit id. */
function tagObjectOf(dir: string, commit: string): string {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();
  git("tag", "-a", "-m", "tag", "an-annotated-tag", commit);
  return git("rev-parse", "an-annotated-tag");
}

describe("the git inputs are refused", { timeout: 60_000 }, () => {
  it.each([
    {
      name: "the default ref does not resolve",
      over: () => ({ defaultRef: "refs/remotes/origin/gone" }),
      message: "approve-check: --default-ref does not resolve to a commit",
    },
    {
      name: "the default ref is not a full ref name",
      over: () => ({ defaultRef: "main" }),
      message:
        "approve-check: --default-ref is not a valid full ref name under refs/ (for example refs/remotes/origin/main)",
    },
    {
      name: "the base is not on the default ref",
      over: (s: { draft: string }) => ({ base: s.draft }),
      message: "approve-check: --base is not on --default-ref",
    },
    {
      name: "a commit handed in, and the default ref is not a full ref name",
      over: (s: { c1: string }) => ({
        defaultRef: "main",
        defaultCommit: s.c1,
      }),
      message:
        "approve-check: --default-ref is not a valid full ref name under refs/ (for example refs/remotes/origin/main)",
    },
    {
      name: "a commit handed in, and the default ref has a character outside the set of a full ref name",
      over: (s: { c1: string }) => ({
        defaultRef: "refs/remotes/origin/a@b",
        defaultCommit: s.c1,
      }),
      message:
        "approve-check: --default-ref is not a valid full ref name under refs/ (for example refs/remotes/origin/main)",
    },
    {
      name: "a commit handed in, and the default ref is a name git refuses",
      over: (s: { c1: string }) => ({
        defaultRef: "refs/remotes/origin/a..b",
        defaultCommit: s.c1,
      }),
      message:
        "approve-check: --default-ref is not a valid full ref name under refs/ (for example refs/remotes/origin/main)",
    },
    {
      name: "a commit handed in that is not in the repository",
      over: () => ({ defaultCommit: "0".repeat(40) }),
      message:
        "approve-check: defaultCommit is not the full id of a commit in the repository",
    },
    {
      name: "a commit handed in that is an abbreviation",
      over: (s: { c1: string }) => ({ defaultCommit: s.c1.slice(0, 12) }),
      message:
        "approve-check: defaultCommit is not the full id of a commit in the repository",
    },
    {
      name: "a commit handed in that is the id of a tag object",
      over: (s: { c1: string; dir: string }) => ({
        defaultCommit: tagObjectOf(s.dir, s.c1),
      }),
      message:
        "approve-check: defaultCommit is not the full id of a commit in the repository",
    },
    {
      name: "a commit handed in that is empty",
      over: () => ({ defaultCommit: "" }),
      message:
        "approve-check: defaultCommit is not the full id of a commit in the repository",
    },
    {
      name: "a commit handed in that is no text",
      over: () => ({ defaultCommit: 12 as never }),
      message: "approve-check: defaultCommit must be the full id of a commit",
    },
  ])("$name: refused before the host is asked", async ({ over, message }) => {
    const s = await build();
    const host = hostFor(s);
    const result = await checkApproval(requestFor(s, host, over(s)));
    expect(result).toEqual({ kind: "refused", message });
    expect(host.calls).toEqual([]);
  });

  it("the base is judged against the commit handed in, not against the ref as it is now", async () => {
    const s = await build();
    // The ref moved on to the commit that holds the base; the commit the
    // caller resolved earlier does not.
    execFileSync("git", ["-C", s.dir, "update-ref", REMOTE_MAIN, s.draft], {
      stdio: "ignore",
    });
    const host = hostFor(s);
    const result = await checkApproval(
      requestFor(s, host, { base: s.draft, defaultCommit: s.c1 }),
    );
    expect(result).toEqual({
      kind: "refused",
      message: "approve-check: --base is not on --default-ref",
    });
    expect(host.calls).toEqual([]);
  });
});
