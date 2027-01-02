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
  STDERR_CAPTURE_BYTES,
  STDERR_LINE_MAX,
  gitStderrLine,
  runGitAsync,
  runGitRemote,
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

/** Not a real token: what the tests put in `GITHUB_TOKEN`. */
const TOKEN_TEXT = "ghp_spec-gate-not-a-real-token-4f9c";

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

/**
 * What a message makes of git's stderr: the first line with a diagnostic
 * prefix, of a child that writes whatever the shim puts there. Every row goes
 * through an entry a verb uses (the digest's `repoToplevel`, the intake's
 * `runGit`, the lint's `runGit`, the runner's entry for a call to a remote),
 * because the line exists to be read by whoever reads the message.
 */
describe("the one line a message carries of git's stderr", () => {
  /**
   * A `git` that writes `err` to stderr and `out` to stdout, optionally after
   * flooding stderr with `floodBytes` bytes and instead of exiting (with
   * `hang`) sleeping; then it exits with `status`. It never runs the real git.
   */
  function writingShim(options: {
    err?: string;
    out?: string;
    floodBytes?: number;
    status?: number;
    hang?: boolean;
    stop?: boolean;
  }): string {
    const dir = fs.mkdtempSync(path.join(scratch(), "errshim-"));
    const files: Record<string, string> = {};
    if (options.err !== undefined) {
      files["err"] = path.join(dir, "err.bin");
      fs.writeFileSync(files["err"]!, Buffer.from(options.err, "utf8"));
    }
    if (options.out !== undefined) {
      files["out"] = path.join(dir, "out.bin");
      fs.writeFileSync(files["out"]!, Buffer.from(options.out, "utf8"));
    }
    fs.writeFileSync(
      path.join(dir, "git"),
      [
        "#!/bin/sh",
        ...(files.err === undefined ? [] : [`cat "${files.err}" 1>&2`]),
        ...(options.floodBytes === undefined
          ? []
          : [`head -c ${options.floodBytes} /dev/zero | tr "\\0" "x" 1>&2`]),
        ...(files.out === undefined ? [] : [`cat "${files.out}"`]),
        ...(options.hang === true ? ["sleep 30"] : []),
        ...(options.stop === true ? ["kill -9 $$"] : []),
        `exit ${options.status ?? 3}`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return dir;
  }

  /** The message of the `DigestError` of `repoToplevel` on a directory. */
  function digestReason(err: string): string {
    const dir = scratch();
    pathFirst(writingShim({ err }));
    process.env["LC_ALL"] = "C";
    let caught: unknown;
    try {
      repoToplevel(dir);
    } catch (err2) {
      caught = err2;
    }
    expect(caught).toBeInstanceOf(DigestError);
    expect((caught as DigestError).code).toBe("repo-not-found");
    return (caught as DigestError).message;
  }

  /** `start` behind filler lines, so that it ends where the kept bytes end. */
  function cutInside(start: string): string {
    const room = STDERR_CAPTURE_BYTES - start.length - 1;
    return `${"remote: filler\n".repeat(600).slice(0, room)}\n${start}`;
  }

  // Each row: the stderr of the child, and what the one line of the refusal
  // must and must not carry. The first rows are the precedence of the rule:
  // `fatal:` beats `error:` beats `warning:`, in whatever case the prefix is
  // written, and a line without one of the three is never shown: progress does
  // not stand in for a reason, and neither does what another program wrote. The
  // last row is a child that says nothing, which is what a refusal looked like
  // before the line existed.
  const lines: [string, string, string | null, string | null][] = [
    [
      "the fatal line, when progress, a warning and an error come first",
      "remote: Counting objects: 3, done.\nwarning: an old form\nerror: a side failure\nfatal: the real reason\n",
      "fatal: the real reason",
      "error: a side failure",
    ],
    [
      "the error line, when no fatal line follows it",
      "remote: done.\nwarning: an old form\nerror: the failing part\n",
      "error: the failing part",
      "warning: an old form",
    ],
    [
      "the warning line, when nothing worse is printed",
      "Receiving objects: 40% (2/5)\nwarning: an old form\n",
      "warning: an old form",
      "Receiving objects",
    ],
    [
      "a warning whose prefix is written in another case",
      "Receiving objects: 40% (2/5)\nWarning: an old form\n",
      "Warning: an old form",
      "Receiving objects",
    ],
    [
      "nothing, when no line carries a diagnostic prefix",
      "\nsome-helper get: some-helper: command not found\nand another line\n",
      null,
      "some-helper",
    ],
    [
      "the fatal line that follows progress closed only by a carriage return",
      "Receiving objects: 10%\rReceiving objects: 90%\rfatal: the real reason\n",
      "fatal: the real reason",
      "Receiving objects",
    ],
    [
      "a line with escape sequences and control characters",
      "fatal: red \u001b[31mdye\u001b[0m and a bell \u0007\n",
      "fatal: red ?[31mdye?[0m and a bell ?",
      "\u001b",
    ],
    [
      "a line with a C1 control, a line separator and a direction override",
      "fatal: a \u009b31m b \u2028 c \u202e d\n",
      "fatal: a ?31m b ? c ? d",
      "\u009b",
    ],
    [
      "a line longer than the cap",
      `fatal: ${"x".repeat(STDERR_LINE_MAX + 400)}\n`,
      `${"x".repeat(STDERR_LINE_MAX - "fatal: ".length - 3)}...`,
      `${"x".repeat(STDERR_LINE_MAX - "fatal: ".length - 2)}`,
    ],
    [
      "a line of exactly the cap, whole and without the dots",
      `fatal: ${"x".repeat(STDERR_LINE_MAX - "fatal: ".length)}\n`,
      `(fatal: ${"x".repeat(STDERR_LINE_MAX - "fatal: ".length)})`,
      "x...",
    ],
    // The coarse guard: a line that holds an at sign, or a `://` together with
    // a `?` or a `#`, is withheld whole, whatever the spelling of the URL or
    // the secret. Nothing is cut out of a line, so each of these rows shows
    // nothing and the digest falls back to its own reason.
    [
      "a URL whose user information is a password",
      "fatal: unable to access 'https://user:s3cr3tpassw0rd@example.invalid/r.git/': refused\n",
      null,
      "s3cr3tpassw0rd",
    ],
    [
      "a password that holds a slash",
      "fatal: unable to access 'http://user:pa/SSWORD@127.0.0.1:1/r.git/': refused\n",
      null,
      "SSWORD",
    ],
    [
      "a bare user at host from a git:// lookup",
      "fatal: unable to look up user:SECRET@git.invalid (port 9418)\n",
      null,
      "SECRET",
    ],
    [
      "a double-slash path quoted by git",
      "fatal: '//user:SECRET@host.invalid/r.git' does not appear to be a git repository\n",
      null,
      "SECRET",
    ],
    [
      "a bare secret at host quoted by git",
      "fatal: 'SECRET@host.invalid/r.git' does not appear to be a git repository\n",
      null,
      "SECRET",
    ],
    [
      "a query string on a URL",
      "fatal: unable to access 'http://127.0.0.1:1/r.git?private_token=QUESECRET': Failed\n",
      null,
      "QUESECRET",
    ],
    [
      "a fragment on a URL",
      "fatal: unable to access 'http://127.0.0.1:1/r.git#FRAGSECRET': Failed\n",
      null,
      "FRAGSECRET",
    ],
    [
      "a secret that holds the quote git puts around the URL",
      "fatal: unable to access 'http://user:SECRET' x@host.invalid/r.git/': refused\n",
      null,
      "SECRET",
    ],
    [
      "an at sign that stands for no URL",
      "fatal: log for 'HEAD' only has 1 entries: HEAD@{5}\n",
      null,
      "only has 1",
    ],
    [
      "a URL without user information or query, which git quotes",
      "fatal: unable to access 'https://example.invalid/r.git/': refused\n",
      "fatal: unable to access 'https://example.invalid/r.git/': refused",
      null,
    ],
    // The one at sign that is no secret: the `git` user of an ssh remote.
    [
      "git at a host, the user of an ssh remote, in a line with no other at sign",
      "fatal: git@host.invalid: Permission denied (publickey).\n",
      "fatal: git@host.invalid: Permission denied (publickey).",
      null,
    ],
    [
      "git at a host behind ssh://, quoted",
      "fatal: 'ssh://git@host.invalid/r.git' does not appear to be a git repository\n",
      "fatal: 'ssh://git@host.invalid/r.git' does not appear",
      null,
    ],
    [
      "a user whose name ends in git",
      "fatal: unable to look up xgit@host.invalid\n",
      null,
      "xgit",
    ],
    [
      "a password that holds a git at sign behind a slash",
      "fatal: unable to access 'http://user:SECRET//git@host.invalid/r.git/': refused\n",
      null,
      "SECRET",
    ],
    [
      "git at a host in a line that holds a second at sign",
      "fatal: git@host.invalid and SECRET@other.invalid\n",
      null,
      "SECRET",
    ],
    [
      "git at a host in a line that holds another URL",
      "fatal: http://user:SECRET git@host.invalid/r.git\n",
      null,
      "SECRET",
    ],
    [
      "a line with format-control characters (zero width, bidi marks, isolates)",
      "fatal: a \u200bb \u061cc \uFEFFd \u2066e\u2069f\n",
      "fatal: a ?b ?c ?d ?e?f",
      "\u2066",
    ],
    [
      "the token that straddles the length cap is still withheld whole",
      `fatal: ${"z".repeat(385)}${TOKEN_TEXT}tail\n`,
      null,
      TOKEN_TEXT,
    ],
    [
      "nothing, when the bound cuts the fatal line inside a password",
      `${cutInside("fatal: unable to access 'https://user:s3cr3t")}passw0rd@example.invalid/r.git/': refused\n`,
      null,
      "s3cr3t",
    ],
    [
      "nothing, when the bound cuts the fatal line inside the token",
      `${cutInside(`fatal: the credential ${TOKEN_TEXT.slice(0, -4)}`)}${TOKEN_TEXT.slice(-4)} was refused\n`,
      null,
      TOKEN_TEXT.slice(0, -4),
    ],
    [
      "a URL whose user information is the token",
      `fatal: unable to access 'https://user:${TOKEN_TEXT}@example.invalid/r.git/': refused\n`,
      null,
      TOKEN_TEXT,
    ],
    [
      "the token standing where no URL is",
      `fatal: the credential ${TOKEN_TEXT} was refused\n`,
      null,
      TOKEN_TEXT,
    ],
    ["nothing at all", "", null, "git said"],
  ];

  for (const [name, written, shown, absent] of lines) {
    it(`a digest refusal shows ${name}`, () => {
      process.env["GITHUB_TOKEN"] = TOKEN_TEXT;
      const message = digestReason(written);
      if (shown === null) {
        // Nothing to show: the reason the digest falls back to, and no clause.
        expect(message).toContain("(no top level)");
        expect(message).not.toContain("git said");
      } else {
        expect(message).toContain(shown);
      }
      if (absent !== null) expect(message).not.toContain(absent);
    });
  }

  it("the token of the environment is what is withheld, and without a token the same line is shown", () => {
    delete process.env["GITHUB_TOKEN"];
    const written = `fatal: the credential ${TOKEN_TEXT} was refused\n`;
    expect(digestReason(written)).toContain(
      `(fatal: the credential ${TOKEN_TEXT} was refused)`,
    );
  });

  it("a token is looked for in the line git wrote, read as the mask leaves it", () => {
    // `?` is a character a token may hold, and the mask writes it for a control
    // character, so a line of the child can read as the token where its bytes
    // did not hold it. The whole of such a line is withheld; a line that merely
    // looks like the token is shown.
    process.env["GITHUB_TOKEN"] = "ghp_a?b";
    expect(digestReason("fatal: ghp_a\u001fb was refused\n")).toContain(
      "(no top level)",
    );
    expect(digestReason("fatal: ghp_axb was refused\n")).toContain("ghp_axb");
  });

  it("a variable that ends in a newline withholds the line that holds its token", () => {
    process.env["GITHUB_TOKEN"] = `${TOKEN_TEXT}\n`;
    const message = digestReason(
      `fatal: the credential ${TOKEN_TEXT} was refused\n`,
    );
    expect(message).toContain("(no top level)");
    expect(message).not.toContain(TOKEN_TEXT);
  });

  it("a token that the mask changes is looked for in the line git wrote", () => {
    process.env["GITHUB_TOKEN"] = "madeUpTok\u200bvalue";
    const message = digestReason("fatal: madeUpTok\u200bvalue was refused\n");
    expect(message).toContain("(no top level)");
    expect(message).not.toContain("madeUpTok");
  });

  // A token with a line break inside is in no single line of the child, so
  // the whole stderr is searched before a line is chosen.
  it.each([
    [
      "the line that would be shown is part of the token",
      "fatal: the credential madeUp\nToken0123 was refused\n",
    ],
    [
      "the token stands in other lines than the one that would be shown",
      "fatal: the real reason\nremote: madeUp\nToken0123\n",
    ],
    [
      "the token crosses the bound of the bytes a line is taken from",
      `${cutInside("fatal: the credential madeUp\n")}Token0123 was refused\n`,
    ],
  ])(
    "a token with a line break inside withholds the text: %s",
    (_name, written) => {
      process.env["GITHUB_TOKEN"] = "madeUp\nToken0123";
      expect(digestReason(written)).toContain("(no top level)");
    },
  );

  // The same line where the runner reports the call itself as the failure: the
  // clause is there when the child said something and absent when it did not,
  // so a call that fails in silence reads exactly as it did before.
  const failures: [string, string, string | null][] = [
    [
      "a git that says why it is still running",
      "warning: still trying\n",
      "; git said: warning: still trying",
    ],
    ["a git that says nothing before it hangs", "", null],
    [
      "a git whose only line is cut in half by the bound",
      `fatal: ${"y".repeat(STDERR_CAPTURE_BYTES)}`,
      null,
    ],
  ];

  for (const [name, written, clause] of failures) {
    it(`${name}: the intake timeout message of the call carries ${clause === null ? "no clause at all" : `the clause ${JSON.stringify(clause)}`}`, async () => {
      const { repo } = await plainHistory();
      pathFirst(writingShim({ err: written, hang: true }));
      let caught: unknown;
      try {
        await intakeRunGit(repo.dir, ["rev-parse", "HEAD"], 400);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProcessFailure);
      expect((caught as ProcessFailure).kind).toBe("timeout");
      const message = (caught as ProcessFailure).message;
      expect(message).toContain("0.4 seconds");
      if (clause === null) expect(message).not.toContain("; git said");
      else expect(message).toContain(clause);
    });
  }

  it("a synchronous read that asks for stderr carries the line past the output cap", async () => {
    const { repo } = await plainHistory();
    pathFirst(
      writingShim({
        err: "fatal: the reason\n",
        floodBytes: 200_000,
        status: 0,
      }),
    );
    let caught: unknown;
    try {
      runGitSync(repo.dir, ["rev-parse", "HEAD"], {
        timeoutMs: 20_000,
        stderr: "pipe",
        maxOutputBytes: 4096,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProcessFailure);
    expect((caught as ProcessFailure).kind).toBe("output");
    expect((caught as ProcessFailure).message).toContain(
      "git wrote more than 4096 bytes; git said: fatal: the reason",
    );
  });

  it("a synchronous read whose git is stopped by a signal carries the line it wrote", async () => {
    const { repo } = await plainHistory();
    pathFirst(writingShim({ err: "fatal: the reason\n", stop: true }));
    let caught: unknown;
    try {
      runGitSync(repo.dir, ["rev-parse", "HEAD"], {
        timeoutMs: 20_000,
        stderr: "pipe",
      });
    } catch (err) {
      caught = err;
    }
    // A signal is not an exit status, and what the child wrote before it was
    // stopped is what the caller is told.
    expect(caught).toBeInstanceOf(ProcessFailure);
    expect((caught as ProcessFailure).kind).toBe("signal");
    expect((caught as ProcessFailure).message).toBe(
      "git was stopped before it finished; git said: fatal: the reason",
    );
  });

  it("a read that does not ask for stderr still succeeds behind a git that floods it", async () => {
    const { repo } = await plainHistory();
    pathFirst(
      writingShim({
        err: "fatal: not shown anywhere\n",
        floodBytes: 6 * 1024 * 1024,
        out: "ok\n",
        status: 0,
      }),
    );
    // The lint read drops stderr: reading it there would bound it by killing
    // the child, and this call succeeds today and must go on succeeding.
    const run = lintRunGit(repo.dir, ["rev-parse", "HEAD"]);
    expect([run.status, run.stdout.toString("utf8")]).toEqual([0, "ok\n"]);
  }, 30_000);

  it("a git that floods stderr neither blocks the asynchronous call nor grows it past the bound", async () => {
    const { repo } = await plainHistory();
    pathFirst(
      writingShim({
        err: "fatal: the reason\n",
        floodBytes: 16 * 1024 * 1024,
        out: "ok\n",
        status: 0,
      }),
    );
    const run = await intakeRunGit(repo.dir, ["rev-parse", "HEAD"], 30_000);
    // The child ran to its end: the pipe was drained the whole way.
    expect([run.status, run.stdout]).toEqual([0, "ok\n"]);
    // Only the bound of it was kept, whatever the child wrote.
    expect(run.stderr.length).toBe(STDERR_CAPTURE_BYTES);
    expect(gitStderrLine(run.stderr)).toBe("fatal: the reason");
  }, 30_000);

  it("a synchronous timeout carries the line the child wrote before it hung", async () => {
    const { repo } = await plainHistory();
    pathFirst(writingShim({ err: "warning: still trying\n", hang: true }));
    let caught: unknown;
    try {
      runGitSync(repo.dir, ["rev-parse", "HEAD"], {
        timeoutMs: 400,
        stderr: "pipe",
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProcessFailure);
    expect((caught as ProcessFailure).kind).toBe("timeout");
    expect((caught as ProcessFailure).message).toContain(
      "; git said: warning: still trying",
    );
  });

  it("a git that prints too much output carries the line it wrote to stderr", async () => {
    const { repo } = await plainHistory();
    pathFirst(
      writingShim({
        err: "fatal: the reason\n",
        out: "x".repeat(4 * 1024 * 1024 + 4096),
        status: 0,
      }),
    );
    let caught: unknown;
    try {
      await intakeRunGit(repo.dir, ["rev-parse", "HEAD"], 30_000);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProcessFailure);
    expect((caught as ProcessFailure).kind).toBe("output");
    expect((caught as ProcessFailure).message).toContain(
      "printed too much output; git said: fatal: the reason",
    );
  }, 30_000);

  it("an asynchronous git stopped by a signal carries the line it wrote", async () => {
    const { repo } = await plainHistory();
    pathFirst(writingShim({ err: "fatal: the reason\n", stop: true }));
    let caught: unknown;
    try {
      await intakeRunGit(repo.dir, ["rev-parse", "HEAD"], 30_000);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProcessFailure);
    expect((caught as ProcessFailure).kind).toBe("signal");
    expect((caught as ProcessFailure).message).toBe(
      "git was stopped before it finished; git said: fatal: the reason",
    );
  });

  // A call that talks to a remote hands out nothing its child wrote, however
  // the call ends: the message ends with fixed words, the failure holds no
  // stderr and the result has no place for one. The child writes a line git's
  // own rule would show, so a runner that treated the call like any other
  // would print the marker.
  const HINT =
    "; git's own text is not shown because it can hold credentials: run the same git ls-remote or git fetch by hand to read it";
  const remoteEnds: [
    string,
    Parameters<typeof writingShim>[0],
    number,
    "timeout" | "output" | "signal" | null,
    string,
  ][] = [
    ["exits with a status", { status: 3 }, 30_000, null, ""],
    [
      "does not finish in time",
      { hang: true },
      400,
      "timeout",
      "git did not finish within 0.4 seconds; the limit is set with SPEC_GATE_GIT_TIMEOUT",
    ],
    [
      "prints too much output",
      { out: "x".repeat(4 * 1024 * 1024 + 4096), status: 0 },
      30_000,
      "output",
      "git printed too much output",
    ],
    [
      "is stopped by a signal",
      { stop: true },
      30_000,
      "signal",
      "git was stopped before it finished",
    ],
  ];

  for (const [name, shim, timeoutMs, kind, lead] of remoteEnds) {
    it(`a call to a remote whose git ${name} hands out fixed words and nothing the child wrote`, async () => {
      const { repo } = await plainHistory();
      pathFirst(writingShim({ err: "fatal: QXZVKMWP stands here\n", ...shim }));
      let outcome: unknown;
      try {
        outcome = await runGitRemote(repo.dir, ["ls-remote", "origin"], {
          timeoutMs,
        });
      } catch (err) {
        outcome = err;
      }
      if (kind === null) {
        expect(outcome).toEqual({ status: 3, stdout: "", why: HINT });
      } else {
        expect(outcome).toBeInstanceOf(ProcessFailure);
        const failure = outcome as ProcessFailure;
        expect([failure.kind, failure.message]).toEqual([kind, lead + HINT]);
        expect(failure.stderr.length).toBe(0);
      }
    }, 30_000);
  }

  it("the length cap never leaves half of a surrogate pair", () => {
    const astral = "\u{1F600}";
    const message = digestReason(`fatal: ${"x".repeat(389)}${astral}tail\n`);
    expect(message).toContain("fatal:");
    // A cut through the astral character would leave a lone surrogate, which is
    // not a character: the whole message must be valid UTF-16.
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        message,
      ),
    ).toBe(false);
  });

  it("a digest read that outgrows the bound keeps git's line in its own message", async () => {
    const { repo, c1 } = await plainHistory();
    pathFirst(
      writingShim({ err: "fatal: the reason\n", floodBytes: 5 * 1024 * 1024 }),
    );
    let caught: unknown;
    try {
      assertCommit(repo.dir, c1);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DigestError);
    expect((caught as DigestError).code).toBe("git-failed");
    const message = (caught as DigestError).message;
    expect(message).toContain("which is more than the digest reads");
    expect(message).toContain("; git said: fatal: the reason");
  }, 30_000);
});
