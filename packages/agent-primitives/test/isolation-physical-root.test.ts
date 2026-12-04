import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  beginWorktree,
  cleanupWorktree,
  type TrackGitCall,
} from "../src/probe/isolation.js";
import { probe } from "../src/probe/index.js";

/**
 * The isolation copy under a `--log-dir` that is reached through a
 * symlink. The copy's root is placed physically once, after `git
 * worktree add`, and everything that judges a path in the copy or hands
 * one on spells the copy from that one path: the escape check of the
 * recreated untracked symlinks, the link destinations, the
 * non-directory-ancestor check, the postcondition and the mapped cwd.
 *
 * The second group pins what an untracked symlink that leaves the copy
 * costs: a warning that names the link and where it resolves (or why it
 * cannot be placed), never a refused run.
 */

vi.setConfig({ testTimeout: 60_000 });

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "agent-primitives-physroot-test-")),
  );
  tmpDirs.push(dir);
  return dir;
}

let savedLockDir: string | undefined;
let lockDirSet = false;

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (lockDirSet) {
    if (savedLockDir === undefined) {
      delete process.env.AGENT_PRIMITIVES_LOCK_DIR;
    } else {
      process.env.AGENT_PRIMITIVES_LOCK_DIR = savedLockDir;
    }
    lockDirSet = false;
    savedLockDir = undefined;
  }
});

function useLockDir(): void {
  savedLockDir = process.env.AGENT_PRIMITIVES_LOCK_DIR;
  lockDirSet = true;
  process.env.AGENT_PRIMITIVES_LOCK_DIR = makeTmpDir();
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

const FIXTURE_JS = [
  "function isPositive(n) {",
  "  return n > 0;",
  "}",
  "module.exports = { isPositive };",
  "",
].join("\n");

const FIXTURE_TEST_JS = [
  "const assert = require('node:assert');",
  "const { isPositive } = require('./fixture.js');",
  "assert.strictEqual(isPositive(5), true);",
  "assert.strictEqual(isPositive(-5), false);",
  "",
].join("\n");

/**
 * A repository with a package directory `pkg` (the cwd of the run and
 * the directory the mutated file sits in) and a gitignored
 * `pkg/node_modules`, which the sync links into the copy at
 * `pkg/node_modules`: a destination with an ancestor segment, `pkg`,
 * that has to be a directory of the copy.
 */
function initRepo(): string {
  const repo = makeTmpDir();
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "test"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, ["config", "maintenance.auto", "false"]);
  git(repo, ["config", "gc.auto", "0"]);
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
  fs.mkdirSync(path.join(repo, "pkg", "node_modules", "dep"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(repo, "pkg", "node_modules", "dep", "index.js"),
    "module.exports = 1;\n",
  );
  fs.writeFileSync(path.join(repo, "pkg", "fixture.js"), FIXTURE_JS);
  fs.writeFileSync(path.join(repo, "pkg", "fixture.test.js"), FIXTURE_TEST_JS);
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
  return repo;
}

/** A log dir that exists as `real` and is handed to the run as `alias`,
 * a symlink to it. */
function aliasedLogDir(): { real: string; alias: string } {
  const real = makeTmpDir();
  const alias = path.join(makeTmpDir(), "to-logs");
  fs.symlinkSync(real, alias);
  return { real, alias };
}

function beginOptions(repo: string, logDir: string) {
  return {
    root: repo,
    cwd: path.join(repo, "pkg"),
    logDir,
    links: [],
    mutatedPaths: [path.join(repo, "pkg", "fixture.js")],
  };
}

describe("an isolation copy under a log dir reached through a symlink", () => {
  it("the mapped cwd is spelled from the copy's physical root, and an untracked symlink that stays inside the copy is not reported as leaving it", async () => {
    const repo = initRepo();
    // Untracked, and resolving inside the copy once it is recreated there.
    fs.symlinkSync("pkg", path.join(repo, "stays-inside"));
    const logs = aliasedLogDir();

    const result = await beginWorktree(beginOptions(repo, logs.alias));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The copy itself is still named through the log dir as given.
    expect(result.worktreePath.startsWith(`${logs.alias}${path.sep}`)).toBe(
      true,
    );
    const physical = path.join(
      logs.real,
      path.relative(logs.alias, result.worktreePath),
    );
    expect(fs.realpathSync.native(result.worktreePath)).toBe(physical);
    expect(result.mappedCwd).toBe(path.join(physical, "pkg"));
    expect(result.linked).toEqual([path.join(repo, "pkg", "node_modules")]);
    expect(result.warnings.filter((w) => w.includes("stays-inside"))).toEqual(
      [],
    );
    const cleanup = await cleanupWorktree(
      repo,
      result.worktreePath,
      logs.alias,
      { scratchRoot: logs.alias },
    );
    expect(cleanup.ok).toBe(true);
  });

  it("the symlink re-pointed while the sync runs: the ancestor check, the postcondition and the mapped cwd all keep judging the copy where it physically is, not the tree the log dir's spelling now leads to", async () => {
    const repo = initRepo();
    const logs = aliasedLogDir();
    const decoyLogs = makeTmpDir();
    let runName: string | undefined;
    // Re-pointed after the copy's root has been placed and before the
    // link loop, the postcondition and the mapped cwd: at the moment the
    // link policy's tracked-file listing returns. The decoy carries a
    // FILE where the copy has the directory `pkg`.
    const track: TrackGitCall = (started) =>
      started.then((settled) => {
        const logPath = (settled as { logPath?: unknown }).logPath;
        if (
          runName === undefined &&
          typeof logPath === "string" &&
          path.basename(logPath) === "link-tracked-files.log"
        ) {
          runName = fs.readdirSync(logs.real).find((n) => n.startsWith("wt-"));
          if (runName === undefined) throw new Error("no run directory yet");
          fs.mkdirSync(path.join(decoyLogs, runName, "wt"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(decoyLogs, runName, "wt", "pkg"),
            "a file, not a directory\n",
          );
          fs.unlinkSync(logs.alias);
          fs.symlinkSync(decoyLogs, logs.alias);
        }
        return settled;
      });

    const result = await beginWorktree({
      ...beginOptions(repo, logs.alias),
      track,
    });

    expect(runName).toBeDefined();
    if (runName === undefined) return;
    const physical = path.join(logs.real, runName, "wt");
    const decoy = path.join(decoyLogs, runName, "wt");
    // The spelling through the log dir now leads to the decoy.
    expect(
      fs.statSync(path.join(logs.alias, runName, "wt", "pkg")).isFile(),
    ).toBe(true);
    // The postcondition judged `<physical>/pkg`, a directory of the copy.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The ancestor check judged `<physical>/pkg` too: the link below it
    // was created, in the copy.
    expect(result.linked).toEqual([path.join(repo, "pkg", "node_modules")]);
    expect(
      result.warnings.filter((w) =>
        w.includes("is not a directory in the copy"),
      ),
    ).toEqual([]);
    expect(fs.readlinkSync(path.join(physical, "pkg", "node_modules"))).toBe(
      path.join(repo, "pkg", "node_modules"),
    );
    // The cwd the run is handed is the copy's, not the decoy's.
    expect(result.mappedCwd).toBe(path.join(physical, "pkg"));
    // Nothing was created in the decoy.
    expect(fs.readdirSync(decoy)).toEqual(["pkg"]);
    expect(fs.readFileSync(path.join(decoy, "pkg"), "utf8")).toBe(
      "a file, not a directory\n",
    );

    fs.unlinkSync(logs.alias);
    fs.symlinkSync(logs.real, logs.alias);
    const cleanup = await cleanupWorktree(
      repo,
      result.worktreePath,
      logs.alias,
      { scratchRoot: logs.alias },
    );
    expect(cleanup.ok).toBe(true);
  });
});

describe("an untracked symlink the sync recreates in the copy", () => {
  it("one that resolves outside the copy is a warning naming the link and where it resolves, never a refusal: the run completes and nothing is written through the link", async () => {
    useLockDir();
    const repo = initRepo();
    const outside = makeTmpDir();
    fs.writeFileSync(path.join(outside, "keep.txt"), "untouched\n");
    fs.symlinkSync(outside, path.join(repo, "leaves"));

    const result = await probe({
      file: path.join("pkg", "fixture.js"),
      line: 2,
      form: "replace",
      replaceText: "  return true;",
      testCommand: "node pkg/fixture.test.js",
      isolation: "worktree",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
    });

    expect(result.status).toBe("killed");
    expect(result.reason).toBeUndefined();
    const named = result.warnings.filter((w) =>
      w.startsWith("untracked symlink leaves "),
    );
    expect(named).toEqual([
      `untracked symlink leaves resolves to ${outside}, outside the ` +
        "isolation copy: the copy carries the same symlink the source tree " +
        "does, so a write through it is not isolated",
    ]);
    expect(fs.readdirSync(outside)).toEqual(["keep.txt"]);
    expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe(
      "untouched\n",
    );
  });

  it.each([
    [
      "link loop",
      (repo: string): void => {
        fs.symlinkSync("cyc2", path.join(repo, "cyc"));
        fs.symlinkSync("cyc", path.join(repo, "cyc2"));
        fs.symlinkSync(path.join("cyc", "x"), path.join(repo, "unplaced"));
      },
    ],
    [
      ".. after an unplaced component",
      (repo: string): void => {
        fs.symlinkSync(
          ["no-such-dir", "..", "x"].join(path.sep),
          path.join(repo, "unplaced"),
        );
      },
    ],
    [
      "proc magic link",
      (repo: string): void => {
        fs.symlinkSync(
          "/proc/agent-primitives-no-such-entry/fd/3",
          path.join(repo, "unplaced"),
        );
      },
    ],
  ])(
    "one that cannot be placed (%s) is a warning naming the link and that cause, and the sync still succeeds",
    async (cause, build) => {
      const repo = initRepo();
      build(repo);
      const logDir = makeTmpDir();

      const result = await beginWorktree(beginOptions(repo, logDir));

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(
        result.warnings.filter((w) =>
          w.startsWith("untracked symlink unplaced "),
        ),
      ).toEqual([
        `untracked symlink unplaced could not be resolved (${cause}), so ` +
          "whether it escapes the isolation copy is unknown: the copy " +
          "carries the same symlink the source tree does, so a write " +
          "through it is not isolated",
      ]);
      // Recreated as the same link, not followed and not dropped.
      expect(fs.readlinkSync(path.join(result.worktreePath, "unplaced"))).toBe(
        fs.readlinkSync(path.join(repo, "unplaced")),
      );
      const cleanup = await cleanupWorktree(repo, result.worktreePath, logDir, {
        scratchRoot: logDir,
      });
      expect(cleanup.ok).toBe(true);
    },
  );
});
