import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Windows looks for `git` in the child's current directory before PATH, and
// a POSIX machine cannot reproduce that lookup, so the contract is pinned at
// the spawn: git never starts in the target repository and is pointed at it
// with `-C`. A new file because no existing suite mocks `node:child_process`
// to read the options of the git children (the others run real git).
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: vi.fn(),
  spawn: vi.fn(),
}));

import { spawn, spawnSync } from "node:child_process";
import { revExists, runGitBytes } from "../src/drift/git.js";
import { drift } from "../src/drift/index.js";
import { doctor } from "../src/doctor/index.js";
import { REPO_SELECTION_ENV_VARS } from "../src/git-env.js";
import { readProcesses } from "../src/guard/ps.js";
import { hygiene } from "../src/hygiene/index.js";
import { patch } from "../src/patch/index.js";
import { listRegisteredWorktrees } from "../src/probe/isolation.js";
import {
  applyPatchForReal,
  computeMutant,
  listPatchTouchedPaths,
} from "../src/probe/mutant.js";
import { checkoutIdentity } from "../src/snapshot/git.js";
import { readGitState } from "../src/verify/evidence.js";
import { gitBytes, gitText } from "../src/worktree/git.js";
import { realGitPath } from "./helpers/git-shim.js";

const mockedSpawnSync = vi.mocked(spawnSync);
const mockedSpawn = vi.mocked(spawn);

interface GitSpawn {
  command: string;
  /** True for a child that IS a git: started under the plain name, or
   * started by the absolute path one of the entries resolved from PATH
   * (doctor resolves its `git` before spawning it, so its child is not
   * the bare name). */
  isGit: boolean;
  /** The `timeout` the child was started with. */
  timeout: number | undefined;
  /** What git was started with: the bounded wrapper's own arguments
   * (`/bin/sh -c <trampoline> sh git`) are not part of it. */
  gitArgs: string[];
  cwd: string | undefined;
  env: NodeJS.ProcessEnv | undefined;
}

/** Every child the entry started, through `spawnSync` (the drift, patch,
 * snapshot, verify, worktree and doctor commands) or `spawn` (the probe's
 * argv runner). */
function gitSpawns(): GitSpawn[] {
  return [...mockedSpawnSync.mock.calls, ...mockedSpawn.mock.calls].map(
    ([command, args, options]) => {
      const argv = [...((args as readonly string[] | undefined) ?? [])];
      const bounded = command === "/bin/sh" && argv[3] === "git";
      return {
        command: bounded ? "git" : command,
        isGit: bounded || command === "git" || path.basename(command) === "git",
        gitArgs: bounded ? argv.slice(4) : argv,
        cwd: (options as { cwd?: string } | undefined)?.cwd,
        env: (options as { env?: NodeJS.ProcessEnv } | undefined)?.env,
        timeout: (options as { timeout?: number } | undefined)?.timeout,
      };
    },
  );
}

/** The git children that work ON a repository: a `--version` capture is
 * left out, since it names no repository (doctor's tool loop captures the
 * `--version` of the `git` binary before the worktree listing runs), so it
 * carries no `-C` and needs no repository-free environment. */
function repoSpawns(): GitSpawn[] {
  return gitSpawns().filter((s) => s.isGit && !s.gitArgs.includes("--version"));
}

/** A child that has already exited with `code` and no output, for the argv
 * runner. */
function exitedChild(code = 0): ReturnType<typeof spawn> {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    pid: number;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 0;
  setImmediate(() => child.emit("close", code));
  return child as unknown as ReturnType<typeof spawn>;
}

const tmpDirs: string[] = [];
function tmpRepo(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "agent-primitives-git-cwd-")),
  );
  tmpDirs.push(dir);
  fs.mkdirSync(path.join(dir, ".git"));
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface Row {
  /** The command or function that reaches the spawn site. */
  entry: string;
  /** The git subcommand that identifies the site's call among the others
   * the entry makes. */
  subcommand: string;
  /** What the mocked git prints, for the entries that read it: the same for
   * every call unless it looks at the call's arguments. */
  stdout: (repo: string, gitArgs: string[]) => string | Buffer;
  /** The repository path as the caller spells it. */
  spell: (repo: string) => string;
  /** `logs` is a fresh directory outside the repository for the log files
   * and scratch directories of the probe's argv runner. */
  run: (repo: string, logs: string) => void | Promise<unknown>;
  /** For the sites that run git in a scratch directory under `logs` instead
   * of in the repository: the name prefix of that directory. Its absolute
   * path, a direct child of `logs`, is then what `-C` must name instead of
   * the repository. */
  scratchPrefix?: string;
  /** Stands in for the git process the probe's argv runner starts: its exit
   * code (default 0), after any change it makes to the scratch directory
   * named by `-C`. */
  git?: (gitArgs: string[]) => number;
  /** When set, every git child of this entry that works on a repository is
   * started with an environment that holds none of the variables choosing a
   * repository (`REPO_SELECTION_ENV_VARS`). */
  envWithoutRepoSelection?: boolean;
  /** When set, the limit every git child of the entry is started with. */
  timeoutMs?: number;
}

const absolute = (repo: string): string => repo;

/** A directory outside the repository for the log files of the probe's
 * argv runner. */
function logDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-primitives-logs-"));
  tmpDirs.push(dir);
  return dir;
}

const ROWS: Row[] = [
  {
    entry: "drift/git runGit, unbounded (revExists)",
    subcommand: "rev-parse",
    stdout: () => "",
    spell: absolute,
    run: (repo) => void revExists(repo, "HEAD"),
  },
  {
    entry: "drift/git runGit, relative repo path (revExists)",
    subcommand: "rev-parse",
    stdout: () => "",
    spell: (repo) => path.relative(process.cwd(), repo),
    run: (repo) => void revExists(repo, "HEAD"),
  },
  {
    entry: "drift/git runGit, bounded (worktree gitText)",
    subcommand: "rev-parse",
    stdout: () => "abc\n",
    spell: absolute,
    run: (repo) => void gitText(repo, ["rev-parse", "HEAD"]),
  },
  {
    entry: "drift/git runGitBytes (worktree gitBytes)",
    subcommand: "ls-files",
    stdout: () => Buffer.from(""),
    spell: absolute,
    run: (repo) => void gitBytes(repo, ["ls-files", "-z"]),
  },
  {
    // No command reaches the unbounded form of runGitBytes (the worktree
    // wrapper always bounds it), so it is driven directly.
    entry: "drift/git runGitBytes, unbounded (direct)",
    subcommand: "ls-files",
    stdout: () => Buffer.from(""),
    spell: absolute,
    run: (repo) => void runGitBytes(repo, ["ls-files", "-z"]),
  },
  {
    entry: "drift/git guardedGit (drift)",
    subcommand: "diff",
    stdout: () => "abc\n",
    spell: absolute,
    run: (repo) => drift({ cwd: repo, base: "base", head: "head" }),
    timeoutMs: 300_000,
  },
  {
    // A commit for every lookup and an empty listing of changed files: the
    // listing of uncommitted changes is the last call.
    entry: "drift/git guardedGit (hygiene)",
    subcommand: "status",
    stdout: (_repo, gitArgs) =>
      gitArgs.includes("rev-parse") || gitArgs.includes("merge-base")
        ? "abc\n"
        : "",
    spell: absolute,
    run: (repo) => void hygiene({ cwd: repo, base: "base" }),
    timeoutMs: 300_000,
  },
  {
    entry: "patch/branch-guard runGit (patch)",
    subcommand: "symbolic-ref",
    stdout: () => "",
    spell: absolute,
    run: (repo) =>
      void patch({
        cwd: repo,
        edits: [{ file: "a.txt", old: "a", new: "b" }],
        dryRun: true,
      }),
  },
  {
    entry: "patch/index git directory lookup (patch)",
    subcommand: "rev-parse",
    stdout: () => "",
    spell: absolute,
    run: (repo) =>
      void patch({
        cwd: repo,
        edits: [{ file: "a.txt", old: "a", new: "b" }],
        dryRun: true,
      }),
  },
  {
    entry: "snapshot/git (checkoutIdentity)",
    subcommand: "rev-parse",
    stdout: (repo) => Buffer.from(`${repo}\n`),
    spell: absolute,
    run: (repo) => void checkoutIdentity(repo),
  },
  {
    entry: "probe/isolation gitArgv (listRegisteredWorktrees)",
    subcommand: "worktree",
    stdout: () => "",
    spell: absolute,
    envWithoutRepoSelection: true,
    run: (repo) => listRegisteredWorktrees(repo, logDir()),
  },
  {
    entry:
      "probe/isolation gitArgv, relative repo path (listRegisteredWorktrees)",
    subcommand: "worktree",
    stdout: () => "",
    spell: (repo) => path.relative(process.cwd(), repo),
    run: (repo) => listRegisteredWorktrees(repo, logDir()),
  },
  {
    entry: "probe/mutant applyPatchForReal",
    subcommand: "apply",
    stdout: () => "",
    spell: absolute,
    envWithoutRepoSelection: true,
    run: (repo) =>
      applyPatchForReal(path.join(repo, "m.patch"), repo, logDir()),
  },
  {
    entry: "probe/mutant listPatchTouchedPaths (patch listing)",
    subcommand: "apply",
    stdout: () => "",
    spell: absolute,
    scratchPrefix: "patch-list-",
    run: (repo, logs) =>
      listPatchTouchedPaths(path.join(repo, "m.patch"), logs, {}),
  },
  {
    // The numstat call fails, so the dry run ends there.
    entry: "probe/mutant computePatch numstat (computeMutant)",
    subcommand: "--numstat",
    stdout: () => "",
    spell: absolute,
    scratchPrefix: "mutant-dry-run-",
    git: (gitArgs) => (gitArgs.includes("--numstat") ? 1 : 0),
    run: (repo, logs) =>
      computeMutant(
        {
          form: "patch",
          file: path.join(repo, "a.txt"),
          patchPath: path.join(repo, "m.patch"),
        },
        { root: repo, logDir: logs, originalContent: "a\n" },
      ),
  },
  {
    // The numstat call lists nothing, the dry-run apply itself fails.
    entry: "probe/mutant computePatch dry-run apply (computeMutant)",
    subcommand: "apply",
    stdout: () => "",
    spell: absolute,
    scratchPrefix: "mutant-dry-run-",
    git: (gitArgs) => (gitArgs.includes("--numstat") ? 0 : 1),
    run: (repo, logs) =>
      computeMutant(
        {
          form: "patch",
          file: path.join(repo, "a.txt"),
          patchPath: path.join(repo, "m.patch"),
        },
        { root: repo, logDir: logs, originalContent: "a\n" },
      ),
  },
  {
    // The dry-run apply "writes" a result that differs by more than one
    // line, which is what makes the probe read the change back through
    // `git diff --no-index`.
    entry: "probe/mutant applied-diff excerpt (computeMutant)",
    subcommand: "diff",
    stdout: () => "",
    spell: absolute,
    scratchPrefix: "mutant-diff-",
    envWithoutRepoSelection: true,
    git: (gitArgs) => {
      if (gitArgs.includes("apply") && !gitArgs.includes("--numstat")) {
        fs.writeFileSync(path.join(gitArgs[1], "a.txt"), "b\nc\n");
      }
      return 0;
    },
    run: (repo, logs) =>
      computeMutant(
        {
          form: "patch",
          file: path.join(repo, "a.txt"),
          patchPath: path.join(repo, "m.patch"),
        },
        { root: repo, logDir: logs, originalContent: "a\nb\n" },
      ),
  },
  {
    entry: "verify/evidence git (readGitState)",
    subcommand: "rev-parse",
    stdout: () => "abc\n",
    spell: absolute,
    run: (repo) => void readGitState(repo),
  },
  {
    // The only git child of a `doctor` run that reads a repository: the
    // `stale-worktree` listing. It is started by the absolute path `doctor`
    // resolved from PATH (so `command` is not the bare name), pointed at the
    // containment root of the cwd it was handed, with `-C` in front. The
    // `--version` capture the same run makes names no repository and is
    // excluded by `repoSpawns()`.
    entry: "doctor/index runWorktreeList (doctor)",
    subcommand: "worktree",
    stdout: () => "",
    spell: absolute,
    envWithoutRepoSelection: true,
    run: (repo, logs) =>
      doctor({
        required: [],
        optional: [],
        cwd: repo,
        pathEnv: path.dirname(realGitPath()),
        lockDir: logs,
      }),
  },
];

describe("git children never start in the target repository", () => {
  beforeEach(() => {
    mockedSpawnSync.mockReset();
    mockedSpawn.mockReset();
  });

  it.each(ROWS)("$entry", async (row) => {
    const repo = tmpRepo();
    const logs = logDir();
    mockedSpawn.mockImplementation((_command, args) => {
      const gitArgs = [...((args as readonly string[] | undefined) ?? [])];
      return exitedChild(row.git?.(gitArgs) ?? 0);
    });
    mockedSpawnSync.mockImplementation(
      (_command, args) =>
        ({
          status: 0,
          signal: null,
          stdout: row.stdout(repo, [
            ...((args as readonly string[] | undefined) ?? []),
          ]),
          stderr: "",
          output: [],
          pid: 0,
        }) as unknown as ReturnType<typeof spawnSync>,
    );

    // For the entries that must not hand the environment's choice of
    // repository on: set every variable that makes one in the environment
    // the entry runs under. They stay set until the assertions below have
    // run (`afterEach` removes them), since a child that was handed
    // `process.env` itself is recorded by reference and would read as clean
    // after a restore.
    if (row.envWithoutRepoSelection === true) {
      for (const name of REPO_SELECTION_ENV_VARS) vi.stubEnv(name, repo);
    }
    await row.run(row.spell(repo), logs);

    const spawns = repoSpawns().filter((s) =>
      s.gitArgs.includes(row.subcommand),
    );
    expect(spawns.length).toBeGreaterThan(0);
    for (const spawn of spawns) {
      // `-C` comes first, before every other argument (`-c` included),
      // and names the directory git works in as an absolute path, whatever
      // way the caller spelled it: the repository, or for the probe's
      // scratch directories that directory.
      expect(spawn.gitArgs[0]).toBe("-C");
      expect(path.isAbsolute(spawn.gitArgs[1])).toBe(true);
      if (row.scratchPrefix === undefined) {
        expect(spawn.gitArgs[1]).toBe(repo);
      } else {
        expect(path.dirname(spawn.gitArgs[1])).toBe(logs);
        expect(
          path.basename(spawn.gitArgs[1]).startsWith(row.scratchPrefix),
        ).toBe(true);
      }
      // The child starts beside the running node binary, not in the repo
      // and not in the scratch directory.
      expect(spawn.cwd).toBe(path.dirname(process.execPath));
      expect(path.resolve(spawn.cwd as string)).not.toBe(repo);
      expect(path.resolve(spawn.cwd as string)).not.toBe(spawn.gitArgs[1]);
    }
    if (row.envWithoutRepoSelection === true) {
      // No git child of the entry is handed the environment's choice of
      // repository: the variables that name one are absent from every
      // child's own environment, which the entry had to build rather than
      // pass `process.env` through.
      for (const spawn of repoSpawns()) {
        expect(spawn.env, JSON.stringify(spawn.gitArgs)).toBeDefined();
        for (const name of REPO_SELECTION_ENV_VARS) {
          expect(
            Object.hasOwn(spawn.env as NodeJS.ProcessEnv, name),
            `${name} reached ${JSON.stringify(spawn.gitArgs)}`,
          ).toBe(false);
        }
      }
    }
    if (row.timeoutMs !== undefined) {
      for (const spawn of repoSpawns()) {
        expect(spawn.timeout).toBe(row.timeoutMs);
      }
    }
    // No git child of the entry escapes the rule: none lacks `-C`.
    for (const spawn of repoSpawns()) {
      expect(spawn.gitArgs[0]).toBe("-C");
      expect(spawn.cwd).toBe(path.dirname(process.execPath));
    }
  });
});

// The `ps` child of the guard is not a git child, but the same rule applies
// to it for the same reason: `ps` is named plainly, so a `PATH` entry
// decides which program runs, and an empty or relative entry is resolved
// against the CHILD's directory. The guard starts its command inside a
// repository, so a `ps` file that repository ships would be the program
// started, with the guard's own privileges, and its output the process
// table the guard then acts on. This is the suite that reads a child's
// start directory, so the guard's `ps` call is read here too; the guard's
// own suite cannot pin it, because every case of it that reaches a real
// `ps` is skipped where `ps` cannot run.
describe("the guard's ps child does not start in the directory it reads processes for", () => {
  beforeEach(() => {
    mockedSpawnSync.mockReset();
    mockedSpawn.mockReset();
  });

  it("starts beside the node binary, whatever the working directory is", () => {
    mockedSpawnSync.mockImplementation(
      () =>
        ({
          status: 0,
          signal: null,
          stdout: "",
          stderr: "",
          output: [],
          pid: 0,
        }) as unknown as ReturnType<typeof spawnSync>,
    );
    const dir = tmpRepo();
    // The working directory stands in for the repository the guard runs
    // its command in: without the neutral start directory the `ps` lookup
    // resolves against it.
    const before = process.cwd();
    process.chdir(dir);
    try {
      readProcesses();
    } finally {
      process.chdir(before);
    }
    const spawns = mockedSpawnSync.mock.calls.filter(
      ([command]) => path.basename(command) === "ps",
    );
    expect(spawns.length).toBe(1);
    const options = spawns[0]?.[2] as { cwd?: string } | undefined;
    expect(options?.cwd).toBe(path.dirname(process.execPath));
    expect(path.resolve(options?.cwd as string)).not.toBe(dir);
  });
});
