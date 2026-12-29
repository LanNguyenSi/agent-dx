import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Windows looks for `git` in the child's current directory before PATH, and
// a POSIX machine cannot reproduce that lookup, so the contract is pinned at
// the call: the child never starts in the scanned repository, and git is
// pointed at the repository with `-C`.
vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

import { execFileSync } from "node:child_process";
import { detectRepoRoot, runGit, runGitRaw } from "../src/git.js";

const mockedExec = vi.mocked(execFileSync);

describe("git child process", () => {
  const repoRoot = path.resolve(path.sep, "scanned", "repo");

  beforeEach(() => {
    mockedExec.mockReset();
    mockedExec.mockReturnValue("out\n");
  });

  function lastCall(): {
    file: string;
    args: string[];
    options: { cwd?: string };
  } {
    const call = mockedExec.mock.calls[mockedExec.mock.calls.length - 1];
    return {
      file: call[0] as string,
      args: call[1] as string[],
      options: call[2] as { cwd?: string },
    };
  }

  it("does not start git in the scanned repository", () => {
    runGit(["rev-parse", "HEAD"], repoRoot);
    const { options } = lastCall();
    expect(options.cwd).toBeDefined();
    expect(path.resolve(options.cwd as string)).not.toBe(repoRoot);
    expect(options.cwd).toBe(path.dirname(process.execPath));
  });

  it("points git at the repository with -C and keeps the caller's arguments after it", () => {
    runGit(["log", "-1", "--", ":(literal)docs/a.md"], repoRoot);
    const { file, args } = lastCall();
    expect(file).toBe("git");
    expect(args).toEqual([
      "-C",
      repoRoot,
      "log",
      "-1",
      "--",
      ":(literal)docs/a.md",
    ]);
  });

  it("does the same for the untrimmed variant", () => {
    runGitRaw(["show", "abc:docs/a.md"], repoRoot);
    const { args, options } = lastCall();
    expect(args.slice(0, 2)).toEqual(["-C", repoRoot]);
    expect(path.resolve(options.cwd as string)).not.toBe(repoRoot);
  });

  it("does the same when the root is found from a start directory", () => {
    mockedExec.mockReturnValue(`${repoRoot}\n`);
    expect(detectRepoRoot(path.join(repoRoot, "docs"))).toBe(repoRoot);
    const { args, options } = lastCall();
    expect(args).toEqual([
      "-C",
      path.join(repoRoot, "docs"),
      "rev-parse",
      "--show-toplevel",
    ]);
    expect(path.resolve(options.cwd as string)).not.toBe(repoRoot);
  });

  it("hands -C an absolute path when the caller passed a relative one", () => {
    runGit(["rev-parse", "HEAD"], path.join("..", "some", "repo"));
    const { args } = lastCall();
    expect(args[0]).toBe("-C");
    expect(path.isAbsolute(args[1])).toBe(true);
    expect(args[1]).toBe(path.resolve("..", "some", "repo"));
  });

  // The default limit cannot be waited out through the CLI, so the value and
  // the signal are pinned at the call.
  it.each([
    { name: "unset", value: undefined, expected: 60_000 },
    { name: "a positive whole number wins", value: "250", expected: 250 },
    { name: "empty", value: "", expected: 60_000 },
    { name: "zero", value: "0", expected: 60_000 },
    { name: "negative", value: "-5", expected: 60_000 },
    { name: "fraction", value: "1.5", expected: 60_000 },
    { name: "exponent", value: "1e3", expected: 60_000 },
    { name: "text", value: "soon", expected: 60_000 },
    { name: "past safe integers", value: "9".repeat(20), expected: 60_000 },
  ])("limits the call, OKF_KIT_GIT_TIMEOUT_MS $name", ({ value, expected }) => {
    vi.stubEnv("OKF_KIT_GIT_TIMEOUT_MS", value);
    runGit(["rev-parse", "HEAD"], repoRoot);
    vi.unstubAllEnvs();
    expect(lastCall().options).toMatchObject({
      timeout: expected,
      killSignal: "SIGKILL",
    });
  });

  it("still reports a git failure as null", () => {
    mockedExec.mockImplementation(() => {
      throw new Error("git failed");
    });
    expect(runGit(["rev-parse", "HEAD"], repoRoot)).toBeNull();
  });
});
