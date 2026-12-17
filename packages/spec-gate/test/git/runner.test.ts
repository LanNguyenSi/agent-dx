/**
 * The one git runner: where the child starts, which program it runs, what the
 * repository argument means, and what a git that does not finish in time says.
 * Every case goes through the three public entry points of the package (the
 * lint's reads, the digest's reads and intake's calls), which share the runner.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertCommit,
  assertRepo,
  repoToplevel,
} from "../../src/canonical/git.js";
import { DigestError } from "../../src/canonical/errors.js";
import {
  REPO_LAYOUT_ARGS,
  parseRepoLayout,
} from "../../src/canonical/git-hardening.js";
import {
  ProcessFailure,
  runGitAsync,
  runGitSync,
} from "../../src/git/runner.js";
import { runGit as intakeRunGit } from "../../src/intake/git.js";
import { LintGitError, runGit as lintRunGit } from "../../src/lint/git/exec.js";
import { resolveHead } from "../../src/lint/git/index.js";
import { plainHistory } from "../lint/git-helpers.js";
import { scratch } from "../lint/helpers.js";

const REAL_GIT = fs.realpathSync(
  ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"].find((p) =>
    fs.existsSync(p),
  )!,
);

const saved = { ...process.env };
const savedCwd = process.cwd();

beforeEach(() => {
  process.chdir(savedCwd);
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  Object.assign(process.env, saved);
});

/**
 * A `git` that records its start directory, its `$0` and its first two
 * arguments, then runs the real git. `SHIM_SLEEP` makes it hang instead.
 */
function recordingShim(): { dir: string; program: string; log: string } {
  const dir = fs.mkdtempSync(path.join(scratch(), "shim-"));
  const log = path.join(dir, "start.log");
  const program = path.join(dir, "git");
  fs.writeFileSync(
    program,
    [
      "#!/bin/sh",
      'if [ -n "$SHIM_SLEEP" ]; then exec sleep "$SHIM_SLEEP"; fi',
      `printf '%s\\n%s\\n%s\\n%s\\n' "$(pwd -P)" "$0" "$1" "$2" >> "${log}"`,
      `exec "${REAL_GIT}" "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return { dir, program, log };
}

/** Puts `dir` first on PATH, as an absolute entry. */
function pathFirst(dir: string): void {
  process.env["PATH"] = `${dir}${path.delimiter}${saved["PATH"] ?? ""}`;
}

function recorded(
  log: string,
): { pwd: string; zero: string; c: string; repo: string }[] {
  const lines = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").split("\n")
    : [];
  const calls: { pwd: string; zero: string; c: string; repo: string }[] = [];
  for (let i = 0; i + 3 < lines.length; i += 4) {
    calls.push({
      pwd: lines[i]!,
      zero: lines[i + 1]!,
      c: lines[i + 2]!,
      repo: lines[i + 3]!,
    });
  }
  return calls;
}

/** One call per entry point, each reading the repository at `repo`. */
interface EntryPoint {
  name: string;
  // eslint-disable-next-line no-unused-vars
  call: (repo: string, commit: string) => Promise<unknown> | unknown;
}

const ENTRY_POINTS: EntryPoint[] = [
  { name: "a lint read (resolveHead)", call: (repo) => resolveHead(repo) },
  {
    name: "a digest read (assertCommit)",
    call: (repo, commit) => assertCommit(repo, commit),
  },
  {
    name: "an intake call (runGit)",
    call: (repo) => intakeRunGit(repo, ["rev-parse", "HEAD"]),
  },
];

describe("where the git child starts and which git it runs", () => {
  for (const entry of ENTRY_POINTS) {
    it(`${entry.name}: the child starts in the directory of the node binary and $0 is an absolute path`, async () => {
      const { repo, c1 } = await plainHistory();
      const caller = fs.realpathSync(scratch());
      process.chdir(caller);
      const shim = recordingShim();
      pathFirst(shim.dir);
      await entry.call(repo.dir, c1);
      const calls = recorded(shim.log);
      expect(calls.length).toBeGreaterThan(0);
      const expected = fs.realpathSync(path.dirname(process.execPath));
      for (const call of calls) {
        expect(call.pwd).toBe(expected);
        expect(call.pwd).not.toBe(fs.realpathSync(repo.dir));
        expect(call.pwd).not.toBe(caller);
        expect(path.isAbsolute(call.zero)).toBe(true);
        expect(call.zero).toBe(shim.program);
        // -C names the repository by an absolute path
        expect(call.c).toBe("-C");
        expect(call.repo).toBe(repo.dir);
      }
    });
  }

  it("the repository argument of -C is made absolute before the child starts, for every entry point", async () => {
    const { repo, c1 } = await plainHistory();
    const shim = recordingShim();
    pathFirst(shim.dir);
    process.chdir(path.dirname(repo.dir));
    const relative = path.basename(repo.dir);
    for (const entry of ENTRY_POINTS) {
      await entry.call(relative, c1);
    }
    const calls = recorded(shim.log);
    expect(calls.length).toBeGreaterThanOrEqual(ENTRY_POINTS.length);
    for (const call of calls) {
      expect(path.isAbsolute(call.repo)).toBe(true);
      expect(fs.realpathSync(call.repo)).toBe(fs.realpathSync(repo.dir));
    }
  });
});

/** A `git` that writes the environment it was started with to `log`, then runs the real git. */
function envShim(): { dir: string; log: string } {
  const dir = fs.mkdtempSync(path.join(scratch(), "envshim-"));
  const log = path.join(dir, "env.log");
  fs.writeFileSync(
    path.join(dir, "git"),
    ["#!/bin/sh", `env >> "${log}"`, `exec "${REAL_GIT}" "$@"`, ""].join("\n"),
    { mode: 0o755 },
  );
  return { dir, log };
}

describe("the token of the host API is not given to a git child", () => {
  // Not a real token.
  const TOKEN_VALUE = "ghp_spec-gate-made-up-token-6d1e";

  const runners: EntryPoint[] = [
    ...ENTRY_POINTS,
    {
      name: "the synchronous runner (runGitSync)",
      call: (repo) =>
        runGitSync(repo, ["rev-parse", "HEAD"], { timeoutMs: 20_000 }),
    },
    {
      name: "the asynchronous runner without a fetch (runGitAsync)",
      call: (repo) =>
        runGitAsync(repo, ["rev-parse", "HEAD"], { timeoutMs: 20_000 }),
    },
    {
      name: "the asynchronous runner with a fetch (runGitAsync, fetching)",
      call: (repo) =>
        runGitAsync(repo, ["rev-parse", "HEAD"], {
          timeoutMs: 20_000,
          fetching: true,
        }),
    },
  ];

  for (const runner of runners) {
    it(`${runner.name}: the child sees no GITHUB_TOKEN and the token text is nowhere in its environment`, async () => {
      const { repo, c1 } = await plainHistory();
      const shim = envShim();
      pathFirst(shim.dir);
      process.env["GITHUB_TOKEN"] = TOKEN_VALUE;
      // A variable that must still arrive: the stub really records the
      // environment of the child, and this one is the control.
      process.env["SPEC_GATE_TEST_CONTROL"] = "arrives";
      await runner.call(repo.dir, c1);
      const seen = fs.readFileSync(shim.log, "utf8");
      expect(seen).toContain("SPEC_GATE_TEST_CONTROL=arrives");
      expect(seen).not.toMatch(/^GITHUB_TOKEN=/m);
      expect(seen).not.toContain(TOKEN_VALUE);
    });
  }
});

describe("a git planted in the repository or in the caller's directory is never run", () => {
  /** An executable `git` that writes `marker` when it is started. */
  function plant(dir: string, marker: string): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "git"),
      `#!/bin/sh\necho planted > "${marker}"\nexit 0\n`,
      { mode: 0o755 },
    );
  }

  for (const entry of ENTRY_POINTS) {
    it(`${entry.name}: with '.' and an empty entry on PATH, the shim runs and the planted files do not`, async () => {
      const { repo, c1 } = await plainHistory();
      const caller = fs.realpathSync(scratch());
      const markers = fs.mkdtempSync(path.join(scratch(), "markers-"));
      const inRepo = path.join(markers, "repo.marker");
      const inCaller = path.join(markers, "caller.marker");
      const inSub = path.join(markers, "sub.marker");
      plant(repo.dir, inRepo);
      plant(caller, inCaller);
      plant(path.join(caller, "bin"), inSub);
      process.chdir(caller);
      const shim = recordingShim();
      // '.', an empty entry, a relative directory, then the shim directory
      process.env["PATH"] = [
        ".",
        "",
        "bin",
        shim.dir,
        saved["PATH"] ?? "",
      ].join(path.delimiter);
      await entry.call(repo.dir, c1);
      expect(fs.existsSync(inRepo)).toBe(false);
      expect(fs.existsSync(inCaller)).toBe(false);
      expect(fs.existsSync(inSub)).toBe(false);
      expect(recorded(shim.log).length).toBeGreaterThan(0);
    });
  }

  it("with only relative and empty entries left on PATH, no git is found and nothing planted runs", async () => {
    const { repo, c1 } = await plainHistory();
    const caller = fs.realpathSync(scratch());
    const markers = fs.mkdtempSync(path.join(scratch(), "markers-"));
    const inRepo = path.join(markers, "repo.marker");
    const inCaller = path.join(markers, "caller.marker");
    plant(repo.dir, inRepo);
    plant(caller, inCaller);
    process.chdir(caller);
    process.env["PATH"] = [".", ""].join(path.delimiter);
    expect(() => resolveHead(repo.dir)).toThrow(LintGitError);
    expect(() => assertCommit(repo.dir, c1)).toThrow(
      /not installed or not on PATH/,
    );
    await expect(intakeRunGit(repo.dir, ["rev-parse", "HEAD"])).rejects.toThrow(
      /not installed or not on PATH/,
    );
    expect(fs.existsSync(inRepo)).toBe(false);
    expect(fs.existsSync(inCaller)).toBe(false);
  });

  it("an unset PATH finds no git either", async () => {
    const { repo } = await plainHistory();
    delete process.env["PATH"];
    expect(() => lintRunGit(repo.dir, ["rev-parse", "HEAD"])).toThrow(
      LintGitError,
    );
  });
});

describe("the repository argument means the same as before", () => {
  it("a relative repository path reads the repository the absolute path reads, for every spelling and every entry point", async () => {
    const { repo } = await plainHistory();
    const top = fs.realpathSync(repo.dir);
    fs.mkdirSync(path.join(repo.dir, "deep", "er"), { recursive: true });
    const abs = lintRunGit(repo.dir, [...REPO_LAYOUT_ARGS]);
    const absLayout = parseRepoLayout(abs.stdout.toString("utf8"));
    expect(absLayout?.toplevel).toBe(top);

    const spellings: { cwd: string; arg: string }[] = [
      { cwd: repo.dir, arg: "." },
      { cwd: path.dirname(repo.dir), arg: path.basename(repo.dir) },
      {
        cwd: path.dirname(path.dirname(repo.dir)),
        arg: `${path.basename(path.dirname(repo.dir))}/${path.basename(repo.dir)}`,
      },
      { cwd: path.join(repo.dir, "deep", "er"), arg: "." },
      { cwd: path.join(repo.dir, "deep"), arg: "er" },
      { cwd: path.join(repo.dir, "deep"), arg: ".." },
    ];
    for (const { cwd, arg } of spellings) {
      process.chdir(cwd);
      const label = `${arg} from ${cwd}`;
      const layout = parseRepoLayout(
        lintRunGit(arg, [...REPO_LAYOUT_ARGS]).stdout.toString("utf8"),
      );
      expect(layout, label).toEqual(absLayout);
      expect(repoToplevel(arg), label).toBe(top);
      expect(() => assertRepo(arg), label).not.toThrow();
      const intake = await intakeRunGit(arg, ["rev-parse", "--show-toplevel"]);
      expect(intake.stdout.trim(), label).toBe(top);
    }
  });

  it("a relative path out of a scratch directory next to the repository reads that repository", async () => {
    const { repo } = await plainHistory();
    const base = fs.realpathSync(scratch());
    process.chdir(base);
    const relative = path.relative(base, repo.dir);
    expect(relative.startsWith("..")).toBe(true);
    const top = fs.realpathSync(repo.dir);
    expect(repoToplevel(relative)).toBe(top);
    expect(() => assertRepo(relative)).not.toThrow();
    expect(
      parseRepoLayout(
        lintRunGit(relative, [...REPO_LAYOUT_ARGS]).stdout.toString("utf8"),
      )?.toplevel,
    ).toBe(top);
    expect(
      (
        await intakeRunGit(relative, ["rev-parse", "--show-toplevel"])
      ).stdout.trim(),
    ).toBe(top);
  });

  it("a linked worktree: the toplevel and the layout check are the ones of the absolute path", async () => {
    const { repo } = await plainHistory();
    const parent = fs.realpathSync(scratch());
    const linked = path.join(parent, "linked");
    await repo.sh("worktree", "add", "-q", linked, "-b", "wt");
    const absLayout = parseRepoLayout(
      lintRunGit(linked, [...REPO_LAYOUT_ARGS]).stdout.toString("utf8"),
    );
    expect(absLayout?.toplevel).toBe(linked);
    expect(absLayout?.gitDir).not.toBe(absLayout?.commonDir);
    expect(() => assertRepo(linked)).not.toThrow();
    for (const { cwd, arg } of [
      { cwd: linked, arg: "." },
      { cwd: parent, arg: "linked" },
      { cwd: path.dirname(parent), arg: `${path.basename(parent)}/linked` },
    ]) {
      process.chdir(cwd);
      const label = `${arg} from ${cwd}`;
      expect(
        parseRepoLayout(
          lintRunGit(arg, [...REPO_LAYOUT_ARGS]).stdout.toString("utf8"),
        ),
        label,
      ).toEqual(absLayout);
      expect(repoToplevel(arg), label).toBe(linked);
      expect(() => assertRepo(arg), label).not.toThrow();
      expect(
        (
          await intakeRunGit(arg, ["rev-parse", "--show-toplevel"])
        ).stdout.trim(),
        label,
      ).toBe(linked);
    }
  });
});

describe("a git that does not finish in time", () => {
  /** The message must name the limit and the setting, not an argument or a path. */
  function expectLimitMessage(
    message: string,
    seconds: string,
    repoDir: string,
  ): void {
    expect(message).toContain(`${seconds} seconds`);
    expect(message).toContain("SPEC_GATE_GIT_TIMEOUT");
    expect(message).not.toContain(repoDir);
    expect(message).not.toContain("rev-parse");
    expect(message).not.toContain("-C");
  }

  it("the lint's runGit is git-failed and the message names the limit and the setting", async () => {
    const { repo } = await plainHistory();
    const shim = recordingShim();
    pathFirst(shim.dir);
    process.env["SHIM_SLEEP"] = "10";
    let caught: unknown;
    try {
      lintRunGit(repo.dir, ["rev-parse", "HEAD"], 300);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LintGitError);
    expect((caught as LintGitError).code).toBe("git-failed");
    expectLimitMessage((caught as LintGitError).message, "0.3", repo.dir);
  });

  it("the digest's reads are git-failed and the message names the limit set by the environment", async () => {
    const { repo, c1 } = await plainHistory();
    const shim = recordingShim();
    pathFirst(shim.dir);
    process.env["SHIM_SLEEP"] = "10";
    process.env["SPEC_GATE_GIT_TIMEOUT"] = "1";
    let caught: unknown;
    try {
      assertCommit(repo.dir, c1);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DigestError);
    expect((caught as DigestError).code).toBe("git-failed");
    expectLimitMessage((caught as DigestError).message, "1", repo.dir);
  });

  it("the shared runner throws a ProcessFailure of kind timeout, synchronously and asynchronously", async () => {
    const { repo } = await plainHistory();
    const shim = recordingShim();
    pathFirst(shim.dir);
    process.env["SHIM_SLEEP"] = "10";
    let sync: unknown;
    try {
      runGitSync(repo.dir, ["rev-parse", "HEAD"], { timeoutMs: 300 });
    } catch (err) {
      sync = err;
    }
    expect(sync).toBeInstanceOf(ProcessFailure);
    expect((sync as ProcessFailure).kind).toBe("timeout");
    expectLimitMessage((sync as ProcessFailure).message, "0.3", repo.dir);

    let asynchronous: unknown;
    try {
      await runGitAsync(repo.dir, ["rev-parse", "HEAD"], {
        timeoutMs: 300,
        timeoutHint:
          "the limit is set with --git-timeout or SPEC_GATE_GIT_TIMEOUT",
      });
    } catch (err) {
      asynchronous = err;
    }
    expect(asynchronous).toBeInstanceOf(ProcessFailure);
    expect((asynchronous as ProcessFailure).kind).toBe("timeout");
    const message = (asynchronous as ProcessFailure).message;
    expectLimitMessage(message, "0.3", repo.dir);
    expect(message).toContain("--git-timeout");
  });

  it("the intake runner names both settings when a call runs past a limit", async () => {
    const { repo } = await plainHistory();
    const shim = recordingShim();
    pathFirst(shim.dir);
    process.env["SHIM_SLEEP"] = "10";
    let caught: unknown;
    try {
      await intakeRunGit(repo.dir, ["rev-parse", "HEAD"], 300);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProcessFailure);
    expect((caught as ProcessFailure).kind).toBe("timeout");
    const message = (caught as ProcessFailure).message;
    expect(message).toContain("0.3 seconds");
    expect(message).toContain("--git-timeout");
    expect(message).toContain("SPEC_GATE_GIT_TIMEOUT");
    expect(message).not.toContain(repo.dir);
  });
});

describe("git's stderr", () => {
  it("is returned with stderr: 'pipe' and left out by default", async () => {
    const { repo } = await plainHistory();
    // a call that fails and says why
    const args = ["rev-parse", "--verify", "no-such-ref-name"];
    process.env["LC_ALL"] = "C";
    const piped = runGitSync(repo.dir, args, {
      timeoutMs: 20_000,
      stderr: "pipe",
    });
    expect(piped.status).not.toBe(0);
    expect(piped.stderr.toString("utf8").length).toBeGreaterThan(0);
    const dropped = runGitSync(repo.dir, args, { timeoutMs: 20_000 });
    expect(dropped.status).toBe(piped.status);
    expect(dropped.stderr.length).toBe(0);
  });

  it("is what a digest refusal quotes: a directory that is no repository carries git's reason", () => {
    process.env["LC_ALL"] = "C";
    const dir = scratch();
    let caught: unknown;
    try {
      repoToplevel(dir);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DigestError);
    expect((caught as DigestError).code).toBe("repo-not-found");
    expect((caught as DigestError).message).toContain("not a git repository");
  });
});
