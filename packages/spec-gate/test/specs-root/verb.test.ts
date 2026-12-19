/**
 * `runApproveCheck` and the spec root: the verb tells the adapter about the
 * root of the settings at the `--default-ref` commit, and only when it is not
 * the default, so an adapter built for a repository without the key is built
 * exactly as before.
 */
import { describe, expect, it } from "vitest";
import {
  TOKEN_VARIABLE,
  checkApproval,
  runApproveCheck,
  type ApproveCheckArgs,
  type ApproveReport,
  type ApproveRequest,
} from "../../src/approve/index.js";
import {
  reviewPathsOfOption,
  type GitHubHostOptions,
  type HostAdapter,
} from "../../src/host/index.js";
import { REMOTE_MAIN } from "../lint/git-helpers.js";
import {
  cond,
  hostFor,
  land,
  landedPull,
  type Landed,
} from "../approve/helpers.js";
import { configWith, rooted, type Rooted } from "./helpers.js";

const HOST = {} as unknown as HostAdapter;

const REPORT = {
  format: "spec-gate-approve/1",
  spec: "tiny-valid",
  approved: true,
} as unknown as ApproveReport;

/** What the verb gave the adapter and the check for a repository at `dir`. */
async function runFor(
  dir: string,
  over: Partial<ApproveCheckArgs> = {},
): Promise<{ options: GitHubHostOptions; request: ApproveRequest }> {
  const seen: GitHubHostOptions[] = [];
  const requests: ApproveRequest[] = [];
  const args: ApproveCheckArgs = {
    specDir: `${dir}/specs/s1`,
    repo: dir,
    defaultRef: REMOTE_MAIN,
    githubRepo: "acme/widgets",
    pr: "7",
    ...over,
  };
  await runApproveCheck(
    args,
    { [TOKEN_VARIABLE]: "spec-gate-root-token-0d2c" },
    {
      createHost: (options) => {
        seen.push(options);
        return HOST;
      },
      check: async (request) => {
        requests.push(request);
        return { kind: "report", report: REPORT };
      },
    },
  );
  expect(seen).toHaveLength(1);
  expect(requests).toHaveLength(1);
  return { options: seen[0]!, request: requests[0]! };
}

/** The options the verb gave the adapter for a repository at `dir`. */
async function optionsFor(
  dir: string,
  over: Partial<ApproveCheckArgs> = {},
): Promise<GitHubHostOptions> {
  return (await runFor(dir, over)).options;
}

describe("runApproveCheck: the spec root handed to the adapter", () => {
  it("specs_root absent: no specsRoot option", async () => {
    const s = await rooted(null);
    expect(await optionsFor(s.dir)).not.toHaveProperty("specsRoot");
  });

  it("specs_root: specs written out: no specsRoot option", async () => {
    const s = await rooted("specs");
    expect(await optionsFor(s.dir)).not.toHaveProperty("specsRoot");
  });

  it("specs_root: docs/specs: specsRoot docs/specs", async () => {
    const s = await rooted("docs/specs");
    expect(await optionsFor(s.dir)).toMatchObject({
      repository: "acme/widgets",
      pullRequest: 7,
      specsRoot: "docs/specs",
    });
  });

  it("the head naming another root does not reach the adapter: the tip decides", async () => {
    const s = await rooted("docs/specs");
    await s.repo.commit(
      { ".spec-gate/config.yaml": configWith("other/specs") },
      "the pull request changes the root",
    );
    expect(await optionsFor(s.dir)).toMatchObject({ specsRoot: "docs/specs" });
  });

  it("settings that do not parse: no specsRoot option", async () => {
    const s = await rooted(null, {
      config: "specs_root: ../elsewhere\n",
      propose: false,
    });
    expect(await optionsFor(s.dir)).not.toHaveProperty("specsRoot");
  });

  it("a default ref that does not resolve: no specsRoot option", async () => {
    const s = await rooted("docs/specs");
    const options = await optionsFor(s.dir, {
      defaultRef: "refs/remotes/origin/none",
    });
    expect(options).not.toHaveProperty("specsRoot");
  });

  it("a directory that is no repository: no specsRoot option", async () => {
    const options = await optionsFor("/nonexistent/spec-gate-root-test");
    expect(options).not.toHaveProperty("specsRoot");
  });
});

describe("runApproveCheck: one default commit for the whole command", () => {
  it("the check is handed the commit the spec root was read at", async () => {
    const s = await rooted("docs/specs");
    const { options, request } = await runFor(s.dir);
    expect(options).toMatchObject({ specsRoot: "docs/specs" });
    expect(request.defaultCommit).toBe(s.c1);
  });

  it("a default ref that does not resolve: the check is handed no commit", async () => {
    const s = await rooted("docs/specs");
    const { request } = await runFor(s.dir, {
      defaultRef: "refs/remotes/origin/none",
    });
    expect(request).not.toHaveProperty("defaultCommit");
  });

  type Mode = "open" | "with --base" | "with --merged";

  /** A real check on a host that answers for the paths the adapter was made for. */
  async function runMoving(
    s: Rooted,
    moveTo: string,
    mode: Mode = "open",
    landed?: Landed,
  ): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
    asked: string[];
  }> {
    const made: ReturnType<typeof hostFor>[] = [];
    const run = await runApproveCheck(
      {
        specDir: s.spec,
        repo: s.dir,
        defaultRef: REMOTE_MAIN,
        githubRepo: "acme/widgets",
        pr: "7",
        ...(mode === "with --base" ? { base: s.c1 } : {}),
        ...(mode === "with --merged" ? { merged: true } : {}),
      },
      { [TOKEN_VARIABLE]: "spec-gate-root-token-0d2c" },
      {
        createHost: (options) => {
          const host = hostFor(s, {
            ...(landed === undefined
              ? {}
              : { pullRequest: landedPull(landed) }),
            enforcement: Object.fromEntries(
              reviewPathsOfOption(options.specsRoot).map((p) => [
                p,
                "enforced",
              ]),
            ),
          });
          made.push(host);
          return host;
        },
        // The verb has read the ref by now; the ref moves before the check.
        check: async (request) => {
          await s.repo.setRef(REMOTE_MAIN, moveTo);
          return checkApproval(request);
        },
      },
    );
    return { ...run, asked: made.flatMap((host) => host.calls) };
  }

  it("the ref does not move, with --merged: approved, so the rows below fail for the move alone", async () => {
    const s = await rooted("docs/specs");
    const m = await land(s, "merge-commit");
    const run = await runMoving({ ...s, ...m }, m.landed, "with --merged", m);
    expect(run.exitCode).toBe(0);
  });

  const MOVES: { name: string; files: Record<string, string>; code: string }[] =
    [
      {
        name: "the same settings",
        files: { "README.md": "two\n" },
        code: "default-ref-moved",
      },
      {
        // The lint reads the ref itself, and its verdict is reported first.
        name: "another specs_root",
        files: { ".spec-gate/config.yaml": configWith("other/specs") },
        code: "lint-errors",
      },
    ];
  const MODES: Mode[] = ["open", "with --base", "with --merged"];

  it.each(MODES.flatMap((mode) => MOVES.map((move) => ({ mode, ...move }))))(
    "$mode: the ref moves to a commit with $name after the verb read it: not approved, $code, and the host is asked for the root the check worked from",
    async ({ mode, files, code }) => {
      const rootedS = await rooted("docs/specs");
      const m =
        mode === "with --merged"
          ? await land(rootedS, "merge-commit")
          : undefined;
      const s: Rooted = m === undefined ? rootedS : { ...rootedS, ...m };
      const from = m === undefined ? s.c1 : m.landed;
      const back = m === undefined ? "pr" : "main";
      await s.repo.checkout("moved", from);
      const moved = await s.repo.commit(files, "the default branch moves on");
      await s.repo.checkout(back);
      const run = await runMoving(s, moved, mode, m);
      expect(run.exitCode).toBe(1);
      const report = JSON.parse(run.stdout.split("\n")[0]!) as ApproveReport;
      expect(report.approved).toBe(false);
      expect(cond(report, 4)).toMatchObject({ ok: false, code });
      expect(cond(report, 6)).toMatchObject({ ok: true });
      expect(run.asked).toContain("reviewEnforcement docs/specs/");
    },
  );

  it("the ref moves to a commit with another spec root after the verb read it: the check refuses for the layout of the commit it read, never host-failed", async () => {
    const s = await rooted("docs/specs");
    // The verb reads a tip without `specs_root`; the ref then moves to the
    // tip whose root is docs/specs, which holds the spec directory.
    await s.repo.checkout("without-root", s.c1);
    const withoutRoot = await s.repo.commit(
      { ".spec-gate/config.yaml": configWith(null) },
      "no specs_root",
    );
    await s.repo.checkout("pr");
    await s.repo.setRef(REMOTE_MAIN, withoutRoot);
    const run = await runMoving(s, s.c1);
    expect(run.exitCode).toBe(2);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain(
      "the spec directory must be specs/<name>, one level below the spec root specs/ of the repository",
    );
    expect(run.asked).toEqual([]);
  });
});
