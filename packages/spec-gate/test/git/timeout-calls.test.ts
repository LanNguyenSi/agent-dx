/**
 * The limit every git call of a run receives, read off the runner entry
 * points the calls go through (a spy that passes each call on to the real
 * runner): no case waits for a timeout.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("../../src/git/runner.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/git/runner.js")>();
  return {
    ...real,
    runGitSync: vi.fn(real.runGitSync),
    runGitAsync: vi.fn(real.runGitAsync),
    runGitRemote: vi.fn(real.runGitRemote),
  };
});

import { assertCommit, readCommandsFile } from "../../src/canonical/git.js";
import { DigestError } from "../../src/canonical/errors.js";
import { intakeFile } from "../../src/adapters/file.js";
import { intakeGithub } from "../../src/adapters/github.js";
import { runGitAsync, runGitRemote, runGitSync } from "../../src/git/runner.js";
import { IntakeError } from "../../src/intake/index.js";
import { LintGitError, runGit } from "../../src/lint/git/exec.js";
import { resolveHead } from "../../src/lint/git/index.js";
import { git } from "../canonical/helpers.js";
import { plainHistory } from "../lint/git-helpers.js";

const saved = { ...process.env };

/**
 * The asynchronous calls of a run: the local ones and the two that talk to a
 * remote, which have an entry point of their own.
 */
const asyncCalls = () => [
  ...vi.mocked(runGitAsync).mock.calls,
  ...vi.mocked(runGitRemote).mock.calls,
];

function clearAsync(): void {
  vi.mocked(runGitAsync).mockClear();
  vi.mocked(runGitRemote).mockClear();
}

beforeEach(() => {
  vi.mocked(runGitSync).mockClear();
  clearAsync();
  delete process.env["SPEC_GATE_GIT_TIMEOUT"];
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  Object.assign(process.env, saved);
});

const syncLimits = (): number[] =>
  vi.mocked(runGitSync).mock.calls.map((call) => call[2].timeoutMs);
const asyncLimits = (): number[] =>
  asyncCalls().map((call) => call[2].timeoutMs);

/** The subcommand of a call: the first argument that is not a `-c <pair>`. */
function subcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-c") {
      i += 1;
      continue;
    }
    return args[i]!;
  }
  return "";
}

describe("a verb that has no flag (lint reads and digest reads)", () => {
  async function runBoth(): Promise<void> {
    const { repo, c1 } = await plainHistory();
    resolveHead(repo.dir);
    assertCommit(repo.dir, c1);
    readCommandsFile(repo.dir, c1);
  }

  it("env absent: every call gets the default of 30 seconds", async () => {
    await runBoth();
    const limits = syncLimits();
    expect(limits.length).toBeGreaterThan(4);
    expect(new Set(limits)).toEqual(new Set([30_000]));
  });

  it("env '45': every call gets 45 seconds", async () => {
    process.env["SPEC_GATE_GIT_TIMEOUT"] = "45";
    await runBoth();
    const limits = syncLimits();
    expect(limits.length).toBeGreaterThan(4);
    expect(new Set(limits)).toEqual(new Set([45_000]));
  });

  it("an explicit limit passed to the lint's runGit wins over the environment", async () => {
    const { repo } = await plainHistory();
    process.env["SPEC_GATE_GIT_TIMEOUT"] = "45";
    runGit(repo.dir, ["rev-parse", "HEAD"], 9000);
    expect(syncLimits()).toEqual([9000]);
  });

  for (const value of ["", "abc", "0", "3601", " 45"]) {
    it(`env ${JSON.stringify(value)}: the lint's runGit and the digest's reads refuse before any git call`, async () => {
      const { repo, c1 } = await plainHistory();
      vi.mocked(runGitSync).mockClear();
      process.env["SPEC_GATE_GIT_TIMEOUT"] = value;
      let lint: unknown;
      try {
        runGit(repo.dir, ["rev-parse", "HEAD"]);
      } catch (err) {
        lint = err;
      }
      expect(lint).toBeInstanceOf(LintGitError);
      expect((lint as LintGitError).code).toBe("git-failed");
      expect((lint as LintGitError).message).toContain("SPEC_GATE_GIT_TIMEOUT");
      let digest: unknown;
      try {
        assertCommit(repo.dir, c1);
      } catch (err) {
        digest = err;
      }
      expect(digest).toBeInstanceOf(DigestError);
      expect((digest as DigestError).code).toBe("git-failed");
      expect((digest as DigestError).message).toContain(
        "SPEC_GATE_GIT_TIMEOUT",
      );
      expect(vi.mocked(runGitSync)).not.toHaveBeenCalled();
    });
  }
});

describe("intake: every git call of one run gets the same limit", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const dir of roots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A repository with a bare origin that holds its one commit, and a ticket. */
  async function fixture(): Promise<{ repo: string; ticket: string }> {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-timeout-")),
    );
    roots.push(root);
    const repo = path.join(root, "repo");
    const remote = path.join(root, "remote.git");
    fs.mkdirSync(repo);
    fs.mkdirSync(remote);
    await git(repo, ["init", "-q", "-b", "main"]);
    fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
    await git(repo, ["add", "base.txt"]);
    await git(repo, ["commit", "-q", "-m", "base"]);
    await git(remote, ["init", "-q", "--bare", "-b", "main"]);
    await git(repo, ["remote", "add", "origin", remote]);
    await git(repo, ["push", "-q", "origin", "HEAD:main"]);
    const ticket = path.join(root, "ticket.txt");
    fs.writeFileSync(ticket, "Goal: make the login page faster\n");
    return { repo, ticket };
  }

  async function run(
    flag: string | undefined,
    env: NodeJS.ProcessEnv,
    id: string,
  ): Promise<void> {
    const { repo, ticket } = await fixture();
    vi.mocked(runGitSync).mockClear();
    clearAsync();
    await intakeFile({
      sourcePath: ticket,
      id,
      repo,
      remote: "origin",
      attach: [],
      raw: true,
      check: false,
      gitTimeout: flag,
      env,
    });
  }

  /** Every call, the async intake calls and the sync lint reads, got `ms`. */
  function expectEveryCall(ms: number): void {
    const calls = asyncCalls();
    const names = calls.map((call) => subcommand(call[1]));
    // the three local calls the debt named, and the remote ones
    for (const name of [
      "config",
      "ls-remote",
      "check-ref-format",
      "fetch",
      "rev-parse",
    ]) {
      expect(names, name).toContain(name);
    }
    // two rev-parse reads and the layout check of the repository, which gets
    // the limit like the rest
    expect(names.filter((n) => n === "rev-parse")).toHaveLength(3);
    const layout = calls.filter((call) =>
      call[1].includes("--absolute-git-dir"),
    );
    expect(layout).toHaveLength(1);
    expect(layout[0]![1]).toContain("--show-toplevel");
    expect(layout[0]![2].timeoutMs).toBe(ms);
    expect(calls.map((call) => call[1].join(" ")).join("\n")).toContain(
      "--git-path",
    );
    expect(calls.map((call) => call[1].join(" ")).join("\n")).toContain(
      "--verify",
    );
    expect(new Set(asyncLimits())).toEqual(new Set([ms]));
    // the lint's git reads of the run (the spec root at the fetched commit)
    expect(syncLimits().length).toBeGreaterThan(0);
    expect(new Set(syncLimits())).toEqual(new Set([ms]));
  }

  it("env absent, no flag: the default of intake, 15 seconds, for every call", async () => {
    await run(undefined, {}, "sg-t-default");
    expectEveryCall(15_000);
  });

  it("env '45' alone: 45 seconds for every call", async () => {
    await run(undefined, { SPEC_GATE_GIT_TIMEOUT: "45" }, "sg-t-env");
    expectEveryCall(45_000);
  });

  it("flag alone: the flag for every call, the sync reads included", async () => {
    await run("20", {}, "sg-t-flag");
    expectEveryCall(20_000);
  });

  it("flag and a valid env: the flag wins for every call", async () => {
    await run("20", { SPEC_GATE_GIT_TIMEOUT: "45" }, "sg-t-both");
    expectEveryCall(20_000);
  });

  it("flag and an invalid env: the flag wins, the environment is not read", async () => {
    let reads = 0;
    const env: NodeJS.ProcessEnv = {};
    Object.defineProperty(env, "SPEC_GATE_GIT_TIMEOUT", {
      get() {
        reads += 1;
        return "abc";
      },
      enumerable: true,
    });
    await run("20", env, "sg-t-flag-bad-env");
    expectEveryCall(20_000);
    expect(reads).toBe(0);
  });

  async function refused(
    flag: string | undefined,
    env: NodeJS.ProcessEnv,
    mention: string,
    echoed: string,
  ): Promise<void> {
    const { repo, ticket } = await fixture();
    vi.mocked(runGitSync).mockClear();
    clearAsync();
    let caught: unknown;
    try {
      await intakeFile({
        sourcePath: ticket,
        id: "sg-t-refused",
        repo,
        remote: "origin",
        attach: [],
        raw: true,
        check: false,
        gitTimeout: flag,
        env,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(IntakeError);
    expect((caught as IntakeError).code).toBe("bad-git-timeout");
    expect((caught as IntakeError).message).toContain(mention);
    const withoutRange = (caught as IntakeError).message.replace(
      "1 to 3600",
      "",
    );
    if (echoed.trim() !== "") expect(withoutRange).not.toContain(echoed);
    expect(vi.mocked(runGitSync)).not.toHaveBeenCalled();
    expect(asyncCalls()).toEqual([]);
    expect(fs.existsSync(path.join(repo, "specs"))).toBe(false);
  }

  for (const value of ["", "abc", "0", "3601", " 45"]) {
    it(`env ${JSON.stringify(value)}: refused naming SPEC_GATE_GIT_TIMEOUT, no git call made`, async () => {
      await refused(
        undefined,
        { SPEC_GATE_GIT_TIMEOUT: value },
        "SPEC_GATE_GIT_TIMEOUT",
        value,
      );
    });
  }

  it("an invalid flag and a valid env: refused naming --git-timeout, no git call made", async () => {
    await refused(
      "abc",
      { SPEC_GATE_GIT_TIMEOUT: "45" },
      "--git-timeout",
      "abc",
    );
  });

  it("intake github: the flag reaches every git call that runs before the host is asked", async () => {
    const { repo } = await fixture();
    vi.mocked(runGitSync).mockClear();
    clearAsync();
    let caught: unknown;
    try {
      await intakeGithub({
        issue: "owner/name#1",
        id: "sg-t-github",
        repo,
        remote: "origin",
        raw: true,
        // nothing listens here: the host call fails after the git calls
        apiUrl: "http://127.0.0.1:1",
        gitTimeout: "20",
        env: { SPEC_GATE_GIT_TIMEOUT: "45" },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(IntakeError);
    expect(asyncLimits().length).toBeGreaterThan(0);
    expect(new Set(asyncLimits())).toEqual(new Set([20_000]));
    for (const limit of syncLimits()) expect(limit).toBe(20_000);
  });

  it("intake github: an env alone is the limit of every git call, the default is 15 seconds", async () => {
    for (const [env, expected] of [
      [{}, 15_000],
      [{ SPEC_GATE_GIT_TIMEOUT: "45" }, 45_000],
    ] as const) {
      const { repo } = await fixture();
      vi.mocked(runGitSync).mockClear();
      clearAsync();
      try {
        await intakeGithub({
          issue: "owner/name#1",
          id: "sg-t-github-env",
          repo,
          remote: "origin",
          raw: true,
          apiUrl: "http://127.0.0.1:1",
          env,
        });
      } catch {
        // the host call fails; the git calls before it are what is measured
      }
      expect(asyncLimits().length).toBeGreaterThan(0);
      expect(new Set(asyncLimits())).toEqual(new Set([expected]));
    }
  });

  it("intake github: a refused value stops before any git call", async () => {
    const { repo } = await fixture();
    clearAsync();
    let caught: unknown;
    try {
      await intakeGithub({
        issue: "owner/name#1",
        id: "sg-t-github-bad",
        repo,
        remote: "origin",
        raw: true,
        apiUrl: "http://127.0.0.1:1",
        env: { SPEC_GATE_GIT_TIMEOUT: "" },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(IntakeError);
    expect((caught as IntakeError).code).toBe("bad-git-timeout");
    expect(asyncCalls()).toEqual([]);
  });
});
