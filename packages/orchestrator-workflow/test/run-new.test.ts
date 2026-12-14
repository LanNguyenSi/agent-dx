// A separate file from run-check.test.ts: these commands write run
// directories, markers and pointers into real temporary git repositories,
// where the run check tests only read.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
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

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function cli(args: string[], cwd: string) {
  return spawnSync(process.execPath, ["--import", TSX, CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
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
    setup: (ws: string) => { args: string[]; pointerDir?: string };
    status: number;
    message: string;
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
  ];

  it.each(refusals)(
    "refuses $name (exit $status) and leaves nothing behind",
    ({ setup, status, message }) => {
      const ws = workspace();
      const { args, pointerDir } = setup(ws);
      const runsBefore = runsIn(ws);
      const pointerBefore =
        pointerDir === undefined ? null : readPointer(pointerDir);
      const excludeBefore =
        pointerDir === undefined
          ? null
          : readFileSync(join(pointerDir, ".git", "info", "exclude"), "utf8");
      const slugFirst = args.includes("../escape") ? [] : ["blocked"];
      const result = cli(["run", "new", ...slugFirst, ...args], ws);
      expect(result.status).toBe(status);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message);
      expect(runsIn(ws)).toEqual(runsBefore);
      if (pointerDir !== undefined) {
        expect(readPointer(pointerDir)).toBe(pointerBefore);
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
  }> = [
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
  ];

  it.each(refusals)(
    "refuses $name (exit $status) and leaves 00-goal.md as it was",
    ({ args, status, message }) => {
      const ws = workspace();
      const bound = repo(ws, "alpha");
      const runDir = createdRun(
        cli(["run", "new", "demo", "--repo", bound], ws).stdout,
      );
      const goal = readFileSync(join(runDir, "00-goal.md"), "utf8");
      const result = cli(["run", "bind", ...args(ws, runDir, bound)], ws);
      expect(result.status).toBe(status);
      expect(result.stderr).toContain(message);
      expect(readFileSync(join(runDir, "00-goal.md"), "utf8")).toBe(goal);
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

  it("exits 0 and says so when no pointer names the run", () => {
    const ws = workspace();
    const result = cli(["run", "close", join(ws, ".ai", "runs", "none")], ws);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no pointer naming this run was found");
  });

  it("is a usage error without a run and without a pointer", () => {
    const result = cli(["run", "close"], workspace());
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("no .ai/run pointer");
  });
});
