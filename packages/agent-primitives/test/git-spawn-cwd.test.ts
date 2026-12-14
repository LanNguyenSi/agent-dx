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
import { patch } from "../src/patch/index.js";
import { listRegisteredWorktrees } from "../src/probe/isolation.js";
import { applyPatchForReal } from "../src/probe/mutant.js";
import { checkoutIdentity } from "../src/snapshot/git.js";
import { readGitState } from "../src/verify/evidence.js";
import { gitBytes, gitText } from "../src/worktree/git.js";

const mockedSpawnSync = vi.mocked(spawnSync);
const mockedSpawn = vi.mocked(spawn);

interface GitSpawn {
  command: string;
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
      };
    },
  );
}

/** A child that has already exited 0 with no output, for the argv runner. */
function exitedChild(): ReturnType<typeof spawn> {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    pid: number;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 0;
  setImmediate(() => child.emit("close", 0));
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
  /** What the mocked git prints, for the entries that read it. */
  stdout: (repo: string) => string | Buffer;
  /** The repository path as the caller spells it. */
  spell: (repo: string) => string;
  run: (repo: string) => void | Promise<unknown>;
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
    mockedSpawn.mockImplementation(() => exitedChild());
  });

  it.each(ROWS)("$entry", async (row) => {
    const repo = tmpRepo();
    mockedSpawnSync.mockReturnValue({
      status: 0,
      signal: null,
      stdout: row.stdout(repo),
      stderr: "",
      output: [],
      pid: 0,
    } as unknown as ReturnType<typeof spawnSync>);

    await row.run(row.spell(repo));

    const spawns = gitSpawns().filter(
      (s) => s.command === "git" && s.gitArgs.includes(row.subcommand),
    );
    expect(spawns.length).toBeGreaterThan(0);
    for (const spawn of spawns) {
      // `-C` comes first, before every other argument (`-c` included),
      // and names the repository as an absolute path, whatever way the
      // caller spelled it.
      expect(spawn.gitArgs[0]).toBe("-C");
      expect(spawn.gitArgs[1]).toBe(repo);
      expect(path.isAbsolute(spawn.gitArgs[1])).toBe(true);
      // The child starts beside the running node binary, not in the repo.
      expect(spawn.cwd).toBe(path.dirname(process.execPath));
      expect(path.resolve(spawn.cwd as string)).not.toBe(repo);
    }
    // No git child of the entry escapes the rule: none lacks `-C`.
    for (const spawn of gitSpawns().filter((s) => s.command === "git")) {
      expect(spawn.gitArgs[0]).toBe("-C");
      expect(spawn.cwd).toBe(path.dirname(process.execPath));
    }
  });
});
