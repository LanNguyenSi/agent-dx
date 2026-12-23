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

const mockedSpawnSync = vi.mocked(spawnSync);
const mockedSpawn = vi.mocked(spawn);

interface GitSpawn {
  command: string;
  /** The `timeout` the child was started with. */
  timeout: number | undefined;
  /** What git was started with: the bounded wrapper's own arguments
   * (`/bin/sh -c <trampoline> sh git`) are not part of it. */
  gitArgs: string[];
  cwd: string | undefined;
}

/** Every child the entry started, through `spawnSync` (the drift, patch,
 * snapshot, verify and worktree commands) or `spawn` (the probe's argv
 * runner). */
function gitSpawns(): GitSpawn[] {
  return [...mockedSpawnSync.mock.calls, ...mockedSpawn.mock.calls].map(
    ([command, args, options]) => {
      const argv = [...((args as readonly string[] | undefined) ?? [])];
      const bounded = command === "/bin/sh" && argv[3] === "git";
      return {
        command: bounded ? "git" : command,
        gitArgs: bounded ? argv.slice(4) : argv,
        cwd: (options as { cwd?: string } | undefined)?.cwd,
        timeout: (options as { timeout?: number } | undefined)?.timeout,
      };
    },
  );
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

    await row.run(row.spell(repo), logs);

    const spawns = gitSpawns().filter(
      (s) => s.command === "git" && s.gitArgs.includes(row.subcommand),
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
    if (row.timeoutMs !== undefined) {
      for (const spawn of gitSpawns().filter((s) => s.command === "git")) {
        expect(spawn.timeout).toBe(row.timeoutMs);
      }
    }
    // No git child of the entry escapes the rule: none lacks `-C`.
    for (const spawn of gitSpawns().filter((s) => s.command === "git")) {
      expect(spawn.gitArgs[0]).toBe("-C");
      expect(spawn.cwd).toBe(path.dirname(process.execPath));
    }
  });
});
