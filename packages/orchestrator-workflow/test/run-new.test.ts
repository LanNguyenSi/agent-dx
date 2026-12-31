// A separate file from run-check.test.ts: these commands write run
// directories, markers and pointers into real temporary git repositories,
// where the run check tests only read.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATES = join(PACKAGE_DIR, "assets/templates");
const CLI = join(PACKAGE_DIR, "src/cli.ts");
const TSX = pathToFileURL(
  createRequire(import.meta.url).resolve("tsx/esm"),
).href;

// The real path, so the pointers the CLI writes compare equal on systems
// whose temporary directory is reached through a symbolic link.
const root = realpathSync(mkdtempSync(join(tmpdir(), "ow-run-new-")));
let counter = 0;

// chmod has no effect for root, so the rows that rely on it are skipped there.
const isRoot = process.getuid?.() === 0;
// A write that fails after every check passed: renaming over a file with the
// user-immutable flag fails with EPERM. `chflags uchg` exists on macOS and
// the BSDs only; Linux needs root for the same (`chattr +i`).
const hasUchg = process.platform === "darwin" && !isRoot;
const modesToRestore: Array<[string, number]> = [];
const immutable: string[] = [];

/** Sets `mode` on `path` until the end of the file's tests, then `restore`. */
function withMode(path: string, mode: number, restore = 0o755): void {
  chmodSync(path, mode);
  modesToRestore.push([path, restore]);
}

/** Makes `dir` read-only until the end of the file's tests. */
function makeReadOnly(dir: string): void {
  withMode(dir, 0o555);
}

/** Sets the user-immutable flag on `file` until the end of the file's tests. */
function makeImmutable(file: string): void {
  const result = spawnSync("chflags", ["uchg", file], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`chflags failed: ${result.stderr}`);
  immutable.push(file);
}

afterAll(() => {
  for (const file of immutable) spawnSync("chflags", ["nouchg", file]);
  for (const [path, mode] of modesToRestore) chmodSync(path, mode);
  rmSync(root, { recursive: true, force: true });
});

function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ["--import", TSX, CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd, encoding: "utf8", timeout: 30_000 },
  );
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

/** A fresh directory with the templates installed where `init` puts them. */
function workspace(): string {
  counter += 1;
  const ws = join(root, `ws-${counter}`);
  mkdirSync(join(ws, ".ai", "workflow"), { recursive: true });
  cpSync(TEMPLATES, join(ws, ".ai", "workflow", "templates"), {
    recursive: true,
  });
  return ws;
}

/** A git repository under `parent`: one commit, `.ai/run` ignored, unless told otherwise. */
function repo(
  parent: string,
  name: string,
  { commit = true, ignore = true }: { commit?: boolean; ignore?: boolean } = {},
): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  if (commit) git(dir, "commit", "-q", "--allow-empty", "-m", "base");
  if (ignore) writeFileSync(join(dir, ".gitignore"), "/.ai/run\n");
  return dir;
}

const head = (dir: string) => git(dir, "rev-parse", "HEAD");
const pointerOf = (dir: string) => join(dir, ".ai", "run");
const readPointer = (dir: string) =>
  existsSync(pointerOf(dir)) ? readFileSync(pointerOf(dir), "utf8") : null;
const runsIn = (ws: string) =>
  existsSync(join(ws, ".ai", "runs"))
    ? readdirSync(join(ws, ".ai", "runs"))
    : [];
const createdRun = (stdout: string) => {
  const match = /^created: (.+)$/m.exec(stdout);
  if (match === null) throw new Error(`no created line in: ${stdout}`);
  return match[1];
};

/** A run directory that `run check` accepts, made by the CLI itself. */
function liveRun(ws: string, slug: string): string {
  const other = repo(ws, `seed-${slug}`);
  const result = cli(["run", "new", slug, "--repo", other], ws);
  if (result.status !== 0) throw new Error(result.stderr);
  return createdRun(result.stdout);
}

function goalMarkers(runDir: string): string[] {
  return readFileSync(join(runDir, "00-goal.md"), "utf8")
    .split("\n")
    .filter((line) =>
      /^<!-- (solution-acceptance: (run-base|mode)|outward:)/.test(line),
    );
}

function checkJson(runDir: string, cwd: string) {
  const result = cli(["run", "check", "--format", "json", runDir], cwd);
  return { status: result.status, report: JSON.parse(result.stdout) };
}

describe("CLI: orchestrator-workflow run new", { timeout: 120_000 }, () => {
  // Each row is one option combination; `markers` are the marker lines the
  // new 00-goal.md must carry, byte for byte, and `note` whether stdout asks
  // for the operator-instruction record in 03-decisions.md.
  const rows: Array<{
    name: string;
    repos: string[];
    flags: string[];
    markers: (sha: Record<string, string>) => string[];
    note: boolean;
  }> = [
    {
      name: "defaults with one repository",
      repos: ["alpha"],
      flags: [],
      markers: (sha) => [
        `<!-- solution-acceptance: run-base = ${sha.alpha} -->`,
        `<!-- solution-acceptance: run-base[alpha] = ${sha.alpha} -->`,
        "<!-- solution-acceptance: mode = delegated -->",
        "<!-- outward: classes = none -->",
      ],
      note: false,
    },
    {
      name: "two repositories, single mode, both outward classes",
      repos: ["alpha", "beta"],
      flags: ["--mode", "single", "--outward", "open-pr, push-branch"],
      markers: (sha) => [
        `<!-- solution-acceptance: run-base = ${sha.alpha} -->`,
        `<!-- solution-acceptance: run-base[alpha] = ${sha.alpha} -->`,
        `<!-- solution-acceptance: run-base[beta] = ${sha.beta} -->`,
        "<!-- solution-acceptance: mode = single -->",
        "<!-- outward: classes = push-branch, open-pr -->",
      ],
      note: true,
    },
    {
      name: "batch mode and an explicit none",
      repos: ["alpha"],
      flags: ["--mode", "batch", "--outward", "none"],
      markers: (sha) => [
        `<!-- solution-acceptance: run-base = ${sha.alpha} -->`,
        `<!-- solution-acceptance: run-base[alpha] = ${sha.alpha} -->`,
        "<!-- solution-acceptance: mode = batch -->",
        "<!-- outward: classes = none -->",
      ],
      note: false,
    },
    {
      name: "--no-repo outside a git work tree",
      repos: [],
      flags: ["--no-repo"],
      markers: () => [
        "<!-- solution-acceptance: run-base = none -->",
        "<!-- solution-acceptance: mode = delegated -->",
        "<!-- outward: classes = none -->",
      ],
      note: false,
    },
    {
      name: "--no-repo with single mode and an explicit outward none",
      repos: [],
      flags: ["--no-repo", "--mode", "single", "--outward", "none"],
      markers: () => [
        "<!-- solution-acceptance: run-base = none -->",
        "<!-- solution-acceptance: mode = single -->",
        "<!-- outward: classes = none -->",
      ],
      note: false,
    },
  ];

  it.each(rows)(
    "$name: writes the markers, a pointer per repository, and passes run check",
    ({ repos, flags, markers, note }) => {
      const ws = workspace();
      const dirs = repos.map((name) => repo(ws, name));
      const sha = Object.fromEntries(
        repos.map((name, i) => [name, head(dirs[i])]),
      );
      const result = cli(
        ["run", "new", "demo", ...dirs.flatMap((d) => ["--repo", d]), ...flags],
        ws,
      );
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      const runDir = createdRun(result.stdout);
      expect(runsIn(ws)).toEqual([runDir.split("/").at(-1)]);
      expect(runDir).toMatch(/\/\.ai\/runs\/\d{4}-\d{2}-\d{2}-demo$/);
      expect(goalMarkers(runDir)).toEqual(markers(sha));
      for (const dir of dirs) {
        expect(readPointer(dir)).toBe(`${runDir}\n`);
        expect(statSync(pointerOf(dir)).mode & 0o777).toBe(0o600);
      }
      expect(readPointer(ws)).toBeNull();
      expect(result.stdout.includes("run-base: none")).toBe(repos.length === 0);
      expect(result.stdout.includes("ACTION REQUIRED")).toBe(note);
      if (note) expect(result.stdout).toContain("03-decisions.md");
      const check = checkJson(runDir, ws);
      expect(check.status).toBe(0);
      expect(check.report).toMatchObject({ findings: [], warnings: [] });
    },
  );

  it("without --repo binds the repository of the current directory", () => {
    const dir = repo(root, `cwd-repo-${++counter}`);
    mkdirSync(join(dir, ".ai", "workflow"), { recursive: true });
    cpSync(TEMPLATES, join(dir, ".ai", "workflow", "templates"), {
      recursive: true,
    });
    const result = cli(["run", "new", "here"], dir);
    expect(result.status).toBe(0);
    const runDir = createdRun(result.stdout);
    expect(runDir.startsWith(join(dir, ".ai", "runs"))).toBe(true);
    expect(readPointer(dir)).toBe(`${runDir}\n`);
    // `run check` without an argument follows the pointer it wrote.
    const check = cli(["run", "check"], dir);
    expect(check.status).toBe(0);
    expect(check.stdout).toContain(`run: ${runDir}`);
  });

  // --no-repo inside a git work tree resolves no repository: whatever state
  // the repository or its pointer is in, both stay as they are.
  const noRepoRows: Array<{
    name: string;
    options?: { commit?: boolean; ignore?: boolean };
    existing: (ws: string) => string | null;
    flags: string[];
  }> = [
    { name: "no pointer", existing: () => null, flags: [] },
    {
      name: "a pointer to a live run",
      existing: (ws) => `${liveRun(ws, "other")}\n`,
      flags: [],
    },
    {
      name: "a pointer to a deleted run and --force",
      existing: (ws) => `${join(ws, "gone")}\n`,
      flags: ["--force"],
    },
    {
      name: "a repository that does not ignore the pointer",
      options: { ignore: false },
      existing: () => null,
      flags: [],
    },
    {
      name: "an unborn HEAD",
      options: { commit: false },
      existing: () => null,
      flags: [],
    },
  ];

  it.each(noRepoRows)(
    "--no-repo in a git work tree with $name: run-base none, pointer untouched",
    ({ options, existing, flags }) => {
      const ws = workspace();
      const dir = repo(ws, "alpha", options);
      cpSync(join(ws, ".ai", "workflow"), join(dir, ".ai", "workflow"), {
        recursive: true,
      });
      const content = existing(ws);
      if (content !== null) writeFileSync(pointerOf(dir), content);
      const result = cli(
        ["run", "new", "analysis", "--no-repo", ...flags],
        dir,
      );
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(goalMarkers(createdRun(result.stdout))[0]).toBe(
        "<!-- solution-acceptance: run-base = none -->",
      );
      expect(readPointer(dir)).toBe(content);
      expect(result.stdout).not.toContain("pointer:");
    },
  );

  it("creates the run under --runs-dir", () => {
    const ws = workspace();
    const dir = repo(ws, "alpha");
    const result = cli(
      ["run", "new", "elsewhere", "--repo", dir, "--runs-dir", "runs-here"],
      ws,
    );
    expect(result.status).toBe(0);
    expect(createdRun(result.stdout).startsWith(join(ws, "runs-here"))).toBe(
      true,
    );
    expect(runsIn(ws)).toEqual([]);
  });

  // GIT_DIR and GIT_WORK_TREE in the caller's environment name another
  // repository; the run-base and the ignore check still come from --repo.
  const gitEnvRows: Array<{
    name: string;
    env: (other: string) => NodeJS.ProcessEnv;
    alphaIgnores: boolean;
    status: number;
  }> = [
    {
      name: "GIT_DIR",
      env: (other) => ({ GIT_DIR: join(other, ".git") }),
      alphaIgnores: true,
      status: 0,
    },
    {
      name: "GIT_DIR and GIT_WORK_TREE",
      env: (other) => ({
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
      }),
      alphaIgnores: true,
      status: 0,
    },
    {
      name: "GIT_DIR of a repository that ignores the pointer",
      env: (other) => ({ GIT_DIR: join(other, ".git") }),
      alphaIgnores: false,
      status: 1,
    },
  ];

  it.each(gitEnvRows)(
    "$name naming another repository: run-base and ignore check come from --repo",
    ({ env, alphaIgnores, status }) => {
      const ws = workspace();
      const alpha = repo(ws, "alpha", { ignore: alphaIgnores });
      const other = repo(ws, "other");
      git(other, "commit", "-q", "--allow-empty", "-m", "second");
      writeFileSync(join(other, ".git", "info", "exclude"), "/.ai/run\n");
      const result = cli(
        ["run", "new", "demo", "--repo", alpha],
        ws,
        env(other),
      );
      expect(result.status).toBe(status);
      expect(readPointer(other)).toBeNull();
      if (status !== 0) {
        expect(result.stderr).toContain("is not ignored in");
        expect(readPointer(alpha)).toBeNull();
        return;
      }
      const runDir = createdRun(result.stdout);
      expect(goalMarkers(runDir)[0]).toBe(
        `<!-- solution-acceptance: run-base = ${head(alpha)} -->`,
      );
      expect(readPointer(alpha)).toBe(`${runDir}\n`);
    },
  );

  // An existing pointer: which state wins over the new run, with and
  // without --force. `action` is the word stdout reports for the pointer.
  const pointerRows: Array<{
    name: string;
    existing: (ws: string) => string | null;
    force: boolean;
    action: string;
  }> = [
    {
      name: "no pointer",
      existing: () => null,
      force: false,
      action: "(written)",
    },
    {
      name: "a pointer to a deleted run",
      existing: (ws) => `${join(ws, "gone")}\n`,
      force: false,
      action: "(replaced",
    },
    {
      name: "a pointer to a directory without 00-goal.md",
      existing: (ws) => {
        mkdirSync(join(ws, "empty-run"));
        return `${join(ws, "empty-run")}\n`;
      },
      force: false,
      action: "(replaced",
    },
    {
      name: "a pointer to a live run, with --force",
      existing: (ws) => `${liveRun(ws, "other")}\n`,
      force: true,
      action: "(replaced",
    },
  ];

  it.each(pointerRows)(
    "$name: the pointer ends up naming the new run",
    ({ existing, force, action }) => {
      const ws = workspace();
      const dir = repo(ws, "alpha");
      const content = existing(ws);
      if (content !== null) {
        mkdirSync(join(dir, ".ai"), { recursive: true });
        writeFileSync(pointerOf(dir), content);
      }
      const result = cli(
        ["run", "new", "next", "--repo", dir, ...(force ? ["--force"] : [])],
        ws,
      );
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(readPointer(dir)).toBe(`${createdRun(result.stdout)}\n`);
      expect(result.stdout).toContain(action);
    },
  );

  // Every refusal: its exit code, its message, no run directory left behind,
  // and the pointer as it was.
  const refusals: Array<{
    name: string;
    // `unchanged`: directories whose entries must be the same afterwards.
    setup: (ws: string) => {
      args: string[];
      pointerDir?: string;
      unchanged?: string[];
    };
    status: number;
    message: string;
    /** Text the message must not carry. */
    absent?: string;
    skip?: string;
  }> = [
    {
      name: "installed templates missing",
      setup: (ws) => {
        unlinkSync(join(ws, ".ai", "workflow", "templates", "02-tasks.md"));
        return { args: ["--repo", repo(ws, "alpha")] };
      },
      status: 1,
      message: "orchestrator-workflow init",
    },
    {
      name: "an unknown outward class",
      setup: (ws) => ({
        args: ["--repo", repo(ws, "alpha"), "--outward", "push-branch,merge"],
      }),
      status: 2,
      message: 'unknown outward class "merge"',
    },
    {
      name: "an unknown mode",
      setup: (ws) => ({
        args: ["--repo", repo(ws, "alpha"), "--mode", "parallel"],
      }),
      status: 2,
      message: "unknown --mode",
    },
    {
      name: "a slug that is a path",
      setup: (ws) => ({ args: ["--repo", repo(ws, "alpha"), "../escape"] }),
      status: 2,
      message: "invalid run slug",
    },
    {
      name: "an unborn HEAD",
      setup: (ws) => ({
        args: ["--repo", repo(ws, "alpha", { commit: false })],
      }),
      status: 1,
      message: "unborn branch",
    },
    {
      name: "a path outside any git work tree",
      setup: (ws) => {
        mkdirSync(join(ws, "plain"));
        return { args: ["--repo", join(ws, "plain")] };
      },
      status: 1,
      message: "is not inside a git work tree",
      // The way out named for a run without --repo is not offered here.
      absent: "--no-repo",
    },
    {
      name: "no --repo outside a git work tree",
      setup: () => ({ args: [] }),
      status: 1,
      message:
        "name the repository the run changes with --repo <path>, or pass --no-repo",
    },
    {
      name: "--repo before --no-repo",
      setup: (ws) => ({ args: ["--repo", repo(ws, "alpha"), "--no-repo"] }),
      status: 2,
      message: "cannot be combined with --repo",
    },
    {
      name: "--no-repo before --repo",
      setup: (ws) => ({ args: ["--no-repo", "--repo", repo(ws, "alpha")] }),
      status: 2,
      message: "cannot be combined with --repo",
    },
    {
      name: "--no-repo with an outward class",
      setup: () => ({ args: ["--no-repo", "--outward", "push-branch"] }),
      status: 2,
      message: "cannot be combined with an --outward class",
    },
    {
      name: "--no-repo with --mode batch",
      setup: () => ({ args: ["--no-repo", "--mode", "batch"] }),
      status: 2,
      message: "cannot be combined with --mode batch",
    },
    {
      // The flag conflict is reported before the templates are looked at.
      name: "--no-repo with --repo and installed templates missing",
      setup: (ws) => {
        unlinkSync(join(ws, ".ai", "workflow", "templates", "02-tasks.md"));
        return { args: ["--no-repo", "--repo", join(ws, "nowhere")] };
      },
      status: 2,
      message: "cannot be combined with --repo",
    },
    {
      name: "a pointer that is not ignored",
      setup: (ws) => {
        const dir = repo(ws, "alpha", { ignore: false });
        return { args: ["--repo", dir], pointerDir: dir };
      },
      status: 1,
      message: "add the line `/.ai/run`",
    },
    {
      name: "a symbolic link at .ai",
      setup: (ws) => {
        const dir = repo(ws, "alpha");
        mkdirSync(join(ws, "outside"));
        symlinkSync(join(ws, "outside"), join(dir, ".ai"));
        return { args: ["--repo", dir], pointerDir: dir };
      },
      status: 1,
      message: ".ai is a symbolic link",
    },
    {
      name: "a symbolic link at .ai/run",
      setup: (ws) => {
        const dir = repo(ws, "alpha");
        mkdirSync(join(dir, ".ai"));
        writeFileSync(join(ws, "target"), "");
        symlinkSync(join(ws, "target"), pointerOf(dir));
        return { args: ["--repo", dir], pointerDir: dir };
      },
      status: 1,
      message: ".ai/run is a symbolic link",
    },
    {
      name: "a pointer to a live run without --force",
      setup: (ws) => {
        const live = liveRun(ws, "other");
        const dir = repo(ws, "alpha");
        mkdirSync(join(dir, ".ai"));
        writeFileSync(pointerOf(dir), `${live}\n`);
        return { args: ["--repo", dir], pointerDir: dir };
      },
      status: 1,
      message: "already names the live run",
    },
    {
      // Refused before anything is written: the first repository keeps the
      // pointer --force would have replaced.
      name: "a second repository with a read-only root",
      setup: (ws) => {
        const live = liveRun(ws, "other");
        const first = repo(ws, "alpha");
        mkdirSync(join(first, ".ai"));
        writeFileSync(pointerOf(first), `${live}\n`);
        const second = repo(ws, "beta");
        makeReadOnly(second);
        return {
          args: ["--repo", first, "--repo", second, "--force"],
          pointerDir: first,
        };
      },
      status: 1,
      message: "is not writable",
      skip: isRoot ? "chmod has no effect for root" : undefined,
    },
    {
      // Fails after the run directory and two pointers were written: the
      // replaced pointer is put back, the new one and its .ai removed, no
      // temporary file is left, and the run directory and the runs
      // directories this call created are removed.
      name: "a third pointer that cannot be replaced",
      setup: (ws) => {
        const live = liveRun(ws, "other");
        const first = repo(ws, "alpha");
        mkdirSync(join(first, ".ai"));
        // Not 0600, so the put-back pointer must keep its own mode.
        writeFileSync(pointerOf(first), `${live}\n`, { mode: 0o644 });
        chmodSync(pointerOf(first), 0o644);
        const second = repo(ws, "gamma");
        const third = repo(ws, "beta");
        mkdirSync(join(third, ".ai"));
        writeFileSync(pointerOf(third), `${join(ws, "gone")}\n`);
        makeImmutable(pointerOf(third));
        return {
          unchanged: [second, join(third, ".ai")],
          args: [
            "--repo",
            first,
            "--repo",
            second,
            "--repo",
            third,
            "--force",
            "--runs-dir",
            "new-runs/deep",
          ],
          pointerDir: first,
        };
      },
      status: 1,
      message: "cannot write",
      skip: hasUchg ? undefined : "needs chflags uchg (macOS, not root)",
    },
    {
      // A pointer --force would replace, in an .ai that cannot be written:
      // refused before anything is created.
      name: "a read-only .ai with a dead pointer",
      setup: (ws) => {
        const dir = repo(ws, "alpha");
        mkdirSync(join(dir, ".ai"));
        writeFileSync(pointerOf(dir), `${join(ws, "gone")}\n`);
        makeReadOnly(join(dir, ".ai"));
        return { args: ["--repo", dir, "--force"], pointerDir: dir };
      },
      status: 1,
      message: "is not writable",
      skip: isRoot ? "chmod has no effect for root" : undefined,
    },
    {
      // Fails after the run directory was created, on every platform: the
      // run directory and the runs directories this call created are removed.
      name: "an installed template that cannot be read",
      setup: (ws) => {
        withMode(
          join(ws, ".ai", "workflow", "templates", "02-tasks.md"),
          0o000,
          0o644,
        );
        const dir = repo(ws, "alpha");
        return {
          args: ["--repo", dir, "--runs-dir", "new/deep"],
          pointerDir: dir,
        };
      },
      status: 1,
      message: "EACCES",
      skip: isRoot ? "chmod has no effect for root" : undefined,
    },
  ];

  it.for(refusals)(
    "refuses $name (exit $status) and leaves nothing behind",
    ({ setup, status, message, absent, skip }, context) => {
      context.skip(skip !== undefined, skip);
      const ws = workspace();
      const { args, pointerDir, unchanged = [] } = setup(ws);
      const runsBefore = runsIn(ws);
      const wsBefore = readdirSync(ws).sort();
      const entriesBefore = unchanged.map((dir) => readdirSync(dir).sort());
      const pointerBefore =
        pointerDir === undefined ? null : readPointer(pointerDir);
      const modeOf = (dir: string) =>
        existsSync(pointerOf(dir))
          ? statSync(pointerOf(dir)).mode & 0o777
          : null;
      const modeBefore = pointerDir === undefined ? null : modeOf(pointerDir);
      const excludeBefore =
        pointerDir === undefined
          ? null
          : readFileSync(join(pointerDir, ".git", "info", "exclude"), "utf8");
      const slugFirst = args.includes("../escape") ? [] : ["blocked"];
      const result = cli(["run", "new", ...slugFirst, ...args], ws);
      expect(result.status).toBe(status);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message);
      if (absent !== undefined) expect(result.stderr).not.toContain(absent);
      expect(runsIn(ws)).toEqual(runsBefore);
      expect(readdirSync(ws).sort()).toEqual(wsBefore);
      expect(unchanged.map((dir) => readdirSync(dir).sort())).toEqual(
        entriesBefore,
      );
      if (pointerDir !== undefined) {
        expect(readPointer(pointerDir)).toBe(pointerBefore);
        expect(modeOf(pointerDir)).toBe(modeBefore);
        expect(
          readFileSync(join(pointerDir, ".git", "info", "exclude"), "utf8"),
        ).toBe(excludeBefore);
      }
    },
  );

  it("an unknown option is a usage error (exit 2)", () => {
    const ws = workspace();
    expect(cli(["run", "new", "x", "--bogus"], ws).status).toBe(2);
    expect(runsIn(ws)).toEqual([]);
  });

  // The outside directory holds a further file, which a followed link would
  // copy into the run.
  it.each([
    [join(".ai", "workflow", "templates"), "with the templates", true],
    [join(".ai", "workflow"), "with the templates", true],
    [".ai", "with the templates", true],
    [join(".ai", "workflow", "templates"), "without templates", false],
  ])(
    "refuses a symbolic link at %s to a directory %s",
    (linked, _label, filled) => {
      const ws = workspace();
      const outside = join(root, `outside-${counter}`);
      const templates = join(ws, ".ai", "workflow", "templates");
      writeFileSync(join(templates, "private.txt"), "outside");
      if (!filled) rmSync(join(templates, "00-goal.md"));
      renameSync(join(ws, linked), outside);
      symlinkSync(outside, join(ws, linked));

      const runs = join(ws, "runs");
      const result = cli(
        ["run", "new", "demo", "--no-repo", "--runs-dir", runs],
        ws,
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `Refusing to follow the symbolic link ${join(ws, linked)} (it points to ${outside})`,
      );
      expect(existsSync(runs)).toBe(false);
    },
  );
});

describe("CLI: orchestrator-workflow run bind", { timeout: 120_000 }, () => {
  it("adds the keyed marker after the run-base lines and writes the pointer", () => {
    const ws = workspace();
    const alpha = repo(ws, "alpha");
    const beta = repo(ws, "beta");
    const created = cli(["run", "new", "demo", "--repo", alpha], ws);
    const runDir = createdRun(created.stdout);
    // No --run: the run the pointer in the current directory names.
    const result = cli(["run", "bind", beta], alpha);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(goalMarkers(runDir).slice(0, 3)).toEqual([
      `<!-- solution-acceptance: run-base = ${head(alpha)} -->`,
      `<!-- solution-acceptance: run-base[alpha] = ${head(alpha)} -->`,
      `<!-- solution-acceptance: run-base[beta] = ${head(beta)} -->`,
    ]);
    expect(readPointer(beta)).toBe(`${runDir}\n`);
    expect(checkJson(runDir, ws).report).toMatchObject({
      findings: [],
      warnings: [],
    });
  });

  const NONE_MARKER = "<!-- solution-acceptance: run-base = none -->";
  // A marker that says `none` in another form than the plain one gives way to
  // the bound repository like the plain one.
  const noneFormRow = (start: string, marker: string) => ({
    start,
    create: () => ["--no-repo"],
    edit: (goal: string) => goal.replace(NONE_MARKER, marker),
    printed: "run-base and ",
    after: ({ beta }: { beta: string }) => [
      `<!-- solution-acceptance: run-base = ${beta} -->`,
      `<!-- solution-acceptance: run-base[beta] = ${beta} -->`,
    ],
  });

  // `start` is the run's unkeyed run-base before the bind, `after` the one it
  // must carry afterwards: only `none` gives way to the bound repository.
  const bindRows: Array<{
    start: string;
    create: (alpha: string) => string[];
    edit?: (goal: string) => string;
    after: (sha: { alpha: string; beta: string }) => string[];
    /** What precedes `run-base[beta]` on the output line. */
    printed: string;
    /** `run check` findings before the bind; not looked at when left out. */
    findingsBefore?: string[];
    /** `run check` findings after the bind; none when left out. */
    findings?: string[];
    /** Text the written file holds, line endings included. */
    holds?: (sha: { beta: string }) => string;
  }> = [
    {
      start: "none",
      create: () => ["--no-repo"],
      printed: "run-base and ",
      after: ({ beta }) => [
        `<!-- solution-acceptance: run-base = ${beta} -->`,
        `<!-- solution-acceptance: run-base[beta] = ${beta} -->`,
      ],
    },
    {
      start: "TODO",
      create: () => ["--no-repo"],
      edit: (goal) => goal.replace("run-base = none", "run-base = TODO"),
      printed: "",
      after: ({ beta }) => [
        "<!-- solution-acceptance: run-base = TODO -->",
        `<!-- solution-acceptance: run-base[beta] = ${beta} -->`,
      ],
    },
    {
      start: "a sha",
      create: (alpha) => ["--repo", alpha],
      printed: "",
      after: ({ alpha, beta }) => [
        `<!-- solution-acceptance: run-base = ${alpha} -->`,
        `<!-- solution-acceptance: run-base[alpha] = ${alpha} -->`,
        `<!-- solution-acceptance: run-base[beta] = ${beta} -->`,
      ],
    },
    {
      ...noneFormRow(
        "none with a remark",
        "<!-- solution-acceptance: run-base = none (no repository) -->",
      ),
      findingsBefore: ["run-base-malformed"],
    },
    noneFormRow("NONE", "<!-- solution-acceptance: run-base = NONE -->"),
    noneFormRow(
      "none,later",
      "<!-- solution-acceptance: run-base = none,later -->",
    ),
    noneFormRow(
      "none in backticks",
      "<!-- solution-acceptance: run-base = `none` -->",
    ),
    noneFormRow("-none-", "<!-- solution-acceptance: run-base = -none- -->"),
    noneFormRow(
      "none without spaces",
      "<!--solution-acceptance:run-base=none-->",
    ),
    {
      ...noneFormRow("none with a remark in a CRLF file", ""),
      edit: (goal) =>
        goal
          .replace(
            NONE_MARKER,
            "<!-- solution-acceptance: run-base = none (later) -->",
          )
          .replaceAll("\n", "\r\n"),
      holds: ({ beta }) =>
        `\n<!-- solution-acceptance: run-base = ${beta} -->\r\n`,
    },
    {
      // Only begins with the letters of `none`: the line stays.
      start: "nonexistent",
      create: () => ["--no-repo"],
      edit: (goal) => goal.replace("run-base = none", "run-base = nonexistent"),
      printed: "",
      after: ({ beta }) => [
        "<!-- solution-acceptance: run-base = nonexistent -->",
        `<!-- solution-acceptance: run-base[beta] = ${beta} -->`,
      ],
      findings: ["run-base-malformed"],
    },
  ];

  it.each(bindRows)(
    "on a run with run-base $start: records the unkeyed and keyed run-base",
    ({ create, edit, after, printed, findingsBefore, findings, holds }) => {
      const ws = workspace();
      const alpha = repo(ws, "alpha");
      const beta = repo(ws, "beta");
      // Two empty commits made in the same second share a sha.
      git(beta, "commit", "-q", "--allow-empty", "-m", "second");
      const runDir = createdRun(
        cli(["run", "new", "demo", ...create(alpha)], ws).stdout,
      );
      const goalPath = join(runDir, "00-goal.md");
      if (edit !== undefined) {
        writeFileSync(goalPath, edit(readFileSync(goalPath, "utf8")));
      }
      const codes = () =>
        checkJson(runDir, ws).report.findings.map(
          (finding: { code: string }) => finding.code,
        );
      if (findingsBefore !== undefined) {
        expect(codes()).toEqual(findingsBefore);
      }
      const result = cli(["run", "bind", beta, "--run", runDir], ws);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        `\n${printed}run-base[beta]: ${head(beta)} (`,
      );
      const markers = goalMarkers(runDir).map((line) => line.trimEnd());
      expect(markers.slice(0, -2)).toEqual(
        after({ alpha: head(alpha), beta: head(beta) }),
      );
      if (holds !== undefined) {
        expect(readFileSync(goalPath, "utf8")).toContain(
          holds({ beta: head(beta) }),
        );
      }
      expect(readPointer(beta)).toBe(`${runDir}\n`);
      expect(codes()).toEqual(findings ?? []);
    },
  );

  it("leaves a pointer that already names the run as it is", () => {
    const ws = workspace();
    const runDir = liveRun(ws, "demo");
    const beta = repo(ws, "beta");
    mkdirSync(join(beta, ".ai"));
    writeFileSync(pointerOf(beta), `${runDir}\n`);
    const result = cli(["run", "bind", beta, "--run", runDir], ws);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `pointer: ${pointerOf(beta)} (already names this run)`,
    );
    expect(readPointer(beta)).toBe(`${runDir}\n`);
  });

  it.skipIf(isRoot)(
    "leaves a pointer that already names the run as it is in a read-only .ai",
    () => {
      const ws = workspace();
      const runDir = liveRun(ws, "demo");
      const beta = repo(ws, "beta");
      mkdirSync(join(beta, ".ai"));
      writeFileSync(pointerOf(beta), `${runDir}\n`);
      makeReadOnly(join(beta, ".ai"));
      const result = cli(["run", "bind", beta, "--run", runDir], ws);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        `pointer: ${pointerOf(beta)} (already names this run)`,
      );
    },
  );

  it("takes the run from --run", () => {
    const ws = workspace();
    const runDir = liveRun(ws, "demo");
    const beta = repo(ws, "beta");
    const result = cli(["run", "bind", beta, "--run", runDir], root);
    expect(result.status).toBe(0);
    expect(readPointer(beta)).toBe(`${runDir}\n`);
  });

  const refusals: Array<{
    name: string;
    args: (ws: string, runDir: string, bound: string) => string[];
    status: number;
    message: string;
    skip?: string;
    /** The run is created with --no-repo instead of bound to `bound`. */
    noRepo?: boolean;
    /** A hand edit of 00-goal.md before the bind. */
    edit?: (goal: string) => string;
  }> = [
    {
      // The bind would replace `none` and so end the finding unseen.
      name: "a none run with a keyed line for another repository",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          `run-base = none -->\n<!-- solution-acceptance: run-base[alpha] = ${"a".repeat(40)} -->`,
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "beside it (lines 4)",
    },
    {
      name: "a none run with a quoted unkeyed run-base",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          "run-base = none -->\n`solution-acceptance: run-base = TODO`",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "beside it (lines 4)",
    },
    // The refusals of a plain `none` hold for its other forms.
    {
      name: "a run-base NONE run with a keyed line for another repository",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          `run-base = NONE -->\n<!-- solution-acceptance: run-base[alpha] = ${"a".repeat(40)} -->`,
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "beside it (lines 4)",
    },
    {
      name: "an annotated none run with a quoted unkeyed run-base",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          "run-base = none (yet) -->\n`solution-acceptance: run-base = TODO`",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "beside it (lines 4)",
    },
    // A line by which grounding-mcp's completeness reader takes the run as
    // `none` would outlast the bind.
    {
      name: "a second unkeyed none line",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          "run-base = none -->\n<!-- solution-acceptance: run-base = none -->",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 3, 4. ",
    },
    {
      name: "two annotated none lines",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          "run-base = none (a) -->\n<!-- solution-acceptance: run-base = none (b) -->",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 3, 4. ",
    },
    {
      // Line 5 of the file as it is, though the keyed line is added above it.
      name: "an annotated none in a code fence below TODO",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          "run-base = TODO -->\n```\n  <!-- solution-acceptance: run-base = none (x) -->\n```",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 5. ",
    },
    {
      name: "a remark that names run-base = none",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none",
          "run-base = TODO (was run-base = none)",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 3. ",
    },
    {
      // The key differs in case only, which the reader does not tell apart.
      name: "a keyed marker with the value none",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          "run-base = TODO -->\n<!-- solution-acceptance: run-base[Beta] = none -->",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 4. ",
    },
    {
      name: "an indented keyed none in a code fence below TODO",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          "run-base = TODO -->\n```\n  <!-- solution-acceptance: run-base[beta] = none -->\n```",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 5. ",
    },
    {
      // The reader takes a value after every `run-base =`, also inside one.
      name: "two markers written without a space between them",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          "run-base = TODO--><!--solution-acceptance:run-base=none-->",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 3. ",
    },
    // Only a `none` line that is one closed comment naming run-base once is
    // replaced: rewriting any other would lose or uncover what it holds.
    {
      name: "a none marker whose comment ends on a later line",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          "run-base = none (no repository,\nanalysis only) -->",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 3. ",
    },
    {
      // Closing the first line would make this the run's live outward marker.
      name: "an outward marker inside the comment of the none marker",
      noRepo: true,
      edit: (goal) =>
        goal
          .replace("<!-- outward: classes = none -->\n", "")
          .replace(
            "run-base = none -->",
            "run-base = none (no repository)\n<!-- outward: classes = push-branch -->",
          ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 3. ",
    },
    {
      name: "text behind the comment of the none marker",
      noRepo: true,
      edit: (goal) =>
        goal.replace("run-base = none -->", "run-base = none -->X"),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 3. ",
    },
    {
      name: "a further comment behind the none marker",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none -->",
          "run-base = none --> <!-- keep this -->",
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 3. ",
    },
    {
      name: "a keyed marker named in the remark of the none marker",
      noRepo: true,
      edit: (goal) =>
        goal.replace(
          "run-base = none",
          `run-base = none (was run-base[alpha] = ${"a".repeat(40)})`,
        ),
      args: (ws, runDir) => [repo(ws, "beta"), "--run", runDir],
      status: 1,
      message: "by these lines: 3. ",
    },
    {
      name: "a repository already bound",
      args: (_ws, runDir, bound) => [bound, "--run", runDir],
      status: 1,
      message: "already has a run-base[",
    },
    {
      name: "a path outside any git work tree",
      args: (ws, runDir) => {
        mkdirSync(join(ws, "plain"));
        return [join(ws, "plain"), "--run", runDir];
      },
      status: 1,
      message: "is not inside a git work tree",
    },
    {
      name: "no --run and no pointer",
      args: (ws) => [repo(ws, "gamma")],
      status: 2,
      message: "no .ai/run pointer",
    },
    {
      // The pointer write fails after 00-goal.md was written: it is put back.
      name: "a pointer that cannot be replaced",
      args: (ws, runDir) => {
        const beta = repo(ws, "beta");
        mkdirSync(join(beta, ".ai"));
        writeFileSync(pointerOf(beta), `${join(ws, "gone")}\n`);
        makeImmutable(pointerOf(beta));
        return [beta, "--run", runDir];
      },
      status: 1,
      message: "cannot write",
      skip: hasUchg ? undefined : "needs chflags uchg (macOS, not root)",
    },
    {
      name: "a pointer to another live run, on a run with run-base none",
      noRepo: true,
      args: (ws, runDir) => {
        const beta = repo(ws, "beta");
        mkdirSync(join(beta, ".ai"));
        writeFileSync(pointerOf(beta), `${liveRun(ws, "other")}\n`);
        return [beta, "--run", runDir];
      },
      status: 1,
      message: "already names the live run",
    },
    {
      name: "a pointer that cannot be replaced, on a run with run-base none",
      noRepo: true,
      args: (ws, runDir) => {
        const beta = repo(ws, "beta");
        mkdirSync(join(beta, ".ai"));
        writeFileSync(pointerOf(beta), `${join(ws, "gone")}\n`);
        makeImmutable(pointerOf(beta));
        return [beta, "--run", runDir];
      },
      status: 1,
      message: "cannot write",
      skip: hasUchg ? undefined : "needs chflags uchg (macOS, not root)",
    },
  ];

  it.for(refusals)(
    "refuses $name (exit $status) and leaves 00-goal.md as it was",
    ({ args, status, message, skip, noRepo, edit }, context) => {
      context.skip(skip !== undefined, skip);
      const ws = workspace();
      const bound = repo(ws, "alpha");
      const runDir = createdRun(
        cli(
          [
            "run",
            "new",
            "demo",
            ...(noRepo === true ? ["--no-repo"] : ["--repo", bound]),
          ],
          ws,
        ).stdout,
      );
      const goalPath = join(runDir, "00-goal.md");
      if (edit !== undefined) {
        writeFileSync(goalPath, edit(readFileSync(goalPath, "utf8")));
      }
      const goal = readFileSync(goalPath, "utf8");
      const result = cli(["run", "bind", ...args(ws, runDir, bound)], ws);
      expect(result.status).toBe(status);
      expect(result.stderr).toContain(message);
      expect(readFileSync(join(runDir, "00-goal.md"), "utf8")).toBe(goal);
      if (edit !== undefined) {
        expect(existsSync(pointerOf(join(ws, "beta")))).toBe(false);
      }
    },
  );
});

describe("CLI: orchestrator-workflow run close", { timeout: 120_000 }, () => {
  it("removes the pointers by their text after the run directory is deleted", () => {
    const ws = workspace();
    const alpha = repo(ws, "alpha");
    const beta = repo(ws, "beta");
    const other = repo(ws, "other");
    const runDir = createdRun(
      cli(["run", "new", "demo", "--repo", alpha, "--repo", beta], ws).stdout,
    );
    const otherRun = liveRun(ws, "second");
    mkdirSync(join(other, ".ai"), { recursive: true });
    writeFileSync(pointerOf(other), `${otherRun}\n`);
    rmSync(runDir, { recursive: true });
    // From inside beta, with no argument: its own pointer names the run.
    const result = cli(
      ["run", "close", "--repo", alpha, "--repo", other],
      beta,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`removed: ${pointerOf(alpha)}`);
    expect(result.stdout).toContain(`removed: ${pointerOf(beta)}`);
    expect(result.stdout).toContain(`kept: ${pointerOf(other)}`);
    expect(readPointer(alpha)).toBeNull();
    expect(readPointer(beta)).toBeNull();
    expect(readPointer(other)).toBe(`${otherRun}\n`);
  });

  it("finds the repositories of the keyed markers while the run exists", () => {
    const ws = workspace();
    const alpha = repo(ws, "alpha");
    const beta = repo(join(ws, "wt"), "beta");
    const runDir = createdRun(
      cli(["run", "new", "demo", "--repo", alpha, "--repo", beta], ws).stdout,
    );
    const result = cli(["run", "close", runDir], root);
    expect(result.status).toBe(0);
    expect(readPointer(alpha)).toBeNull();
    expect(readPointer(beta)).toBeNull();
  });

  it("a template or a previous pointer over the read limit ends new and bind with exit 1 and no change", () => {
    const ws = workspace();
    const alpha = repo(ws, "alpha");
    const runDir = liveRun(ws, "demo");
    mkdirSync(join(alpha, ".ai"));
    writeFileSync(pointerOf(alpha), "/gone\n");
    truncateSync(pointerOf(alpha), 8 * 1024 * 1024 + 1);
    const bind = cli(["run", "bind", alpha, "--run", runDir, "--force"], ws);
    expect(bind.status).toBe(1);
    expect(bind.stderr).toContain(
      `${pointerOf(alpha)} is over the read limit of 8388608 bytes (8 MiB)`,
    );
    expect(statSync(pointerOf(alpha)).size).toBe(8 * 1024 * 1024 + 1);

    const template = join(ws, ".ai", "workflow", "templates", "00-goal.md");
    truncateSync(template, 8 * 1024 * 1024 + 1);
    const before = runsIn(ws);
    const created = cli(["run", "new", "next", "--no-repo"], ws);
    expect(created.status).toBe(1);
    expect(created.stderr).toContain(`${template} is over the read limit`);
    expect(runsIn(ws)).toEqual(before);
  });

  it("a 00-goal.md over the read limit ends bind and close with exit 1 and no change", () => {
    const ws = workspace();
    const alpha = repo(ws, "alpha");
    const beta = repo(ws, "beta");
    const runDir = createdRun(
      cli(["run", "new", "demo", "--repo", alpha], ws).stdout,
    );
    const goal = join(runDir, "00-goal.md");
    truncateSync(goal, 8 * 1024 * 1024 + 1);
    const words = `${goal} is over the read limit of 8388608 bytes (8 MiB)`;

    const bind = cli(["run", "bind", beta, "--run", runDir], ws);
    expect(bind.status).toBe(1);
    expect(bind.stderr).toContain(words);
    expect(readPointer(beta)).toBeNull();

    const close = cli(["run", "close", runDir, "--repo", alpha], ws);
    expect(close.status).toBe(1);
    expect(close.stderr).toContain(`${words}; no pointer was removed`);
    expect(readPointer(alpha)).toBe(`${runDir}\n`);
  });

  it("exits 0 and says so when no pointer names the run", () => {
    const ws = workspace();
    const result = cli(["run", "close", join(ws, ".ai", "runs", "none")], ws);
    expect(result.status).toBe(0);
    const runPath = join(ws, ".ai", "runs", "none");
    expect(result.stdout).toContain(
      `no pointer naming this run was found: compared with ${runPath}, checked ${ws}\n`,
    );
  });

  it("lists each checked directory once, in order, with control characters escaped", () => {
    const ws = workspace();
    const alpha = repo(ws, "alpha");
    const beta = repo(ws, "beta");
    const odd = join(ws, "odd\u001bdir");
    mkdirSync(odd);
    const runPath = join(ws, ".ai", "runs", "none");
    const result = cli(
      [
        "run",
        "close",
        runPath,
        "--repo",
        alpha,
        "--repo",
        beta,
        "--repo",
        alpha,
        "--repo",
        odd,
      ],
      ws,
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `compared with ${runPath}, checked ${alpha}, ${beta}, ${join(ws, "odd\\u001bdir")}, ${ws}\n`,
    );
    expect(result.stdout).not.toContain("\u001b");
  });

  it("is a usage error without a run and without a pointer", () => {
    const result = cli(["run", "close"], workspace());
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no .ai/run pointer");
  });
});
