import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { beginWorktree, cleanupWorktree } from "../src/probe/isolation.js";

/**
 * The callers that print why a path could not be placed, for a refusal
 * that carries no errno: the cleanup gate and the link policy. Each
 * names the fixed reason the resolver gave (`kernel disagrees`, `proc
 * magic link`), never a stand-in word.
 *
 * A refusal without an errno needs a path the kernel reaches where the
 * walk finds nothing, or a link the kernel follows by handle. macOS has
 * the first as a file's resource fork, Linux the second as a `/proc`
 * descriptor link; each row runs where its shape exists.
 */

const tmpDirs: string[] = [];
const openFds: number[] = [];

function makeTmpDir(): string {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "agent-primitives-sites-test-")),
  );
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const fd of openFds.splice(0)) {
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed.
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Whether this volume gives a file a resource fork under
 * `<file>/..namedfork/rsrc` (macOS, on a filesystem that has forks). */
const hasNamedForks = (() => {
  if (process.platform !== "darwin") return false;
  const probeDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-primitives-fork-probe-"),
  );
  try {
    const file = path.join(probeDir, "f");
    fs.writeFileSync(file, "data\n");
    fs.writeFileSync(path.join(file, "..namedfork", "rsrc"), "fork\n");
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
})();
const onLinux = process.platform === "linux";

/** The resource fork of a file outside every root: the kernel opens it,
 * the walk finds no such directory entry. */
function outsideFork(): string {
  const victim = path.join(makeTmpDir(), "victim.txt");
  fs.writeFileSync(victim, "data\n");
  const fork = path.join(victim, "..namedfork", "rsrc");
  fs.writeFileSync(fork, "fork\n");
  return fork;
}

/** `/proc/<pid>/fd/<n>` of a directory that is removed once it is open,
 * held open until the test ends. */
function removedDirectoryFd(): string {
  const dir = path.join(makeTmpDir(), "gone");
  fs.mkdirSync(dir);
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  openFds.push(fd);
  fs.rmdirSync(dir);
  return `/proc/${String(process.pid)}/fd/${String(fd)}`;
}

/** A recorded worktree path of the probe's own scratch shape whose `wt`
 * is a symlink to `target`. */
function recordedWorktree(target: string): { logDir: string; wt: string } {
  const logDir = makeTmpDir();
  const runDir = path.join(logDir, "wt-00000000-0000-4000-8000-000000000000");
  fs.mkdirSync(runDir);
  const wt = path.join(runDir, "wt");
  fs.symlinkSync(target, wt);
  return { logDir, wt };
}

describe("the cleanup gate names why a recorded worktree path cannot be placed", () => {
  it.skipIf(!hasNamedForks)(
    "macOS: a recorded path that leads into a file's resource fork is refused with the cause 'kernel disagrees'",
    async () => {
      const { logDir, wt } = recordedWorktree(outsideFork());

      const result = await cleanupWorktree(makeTmpDir(), wt, logDir, {});

      expect(result).toMatchObject({
        ok: false,
        refused: true,
        detail:
          `refusing to remove ${wt}: it cannot be placed physically ` +
          `(${wt}, kernel disagrees), so whether it lies in the probe's ` +
          "scratch area is not established",
      });
      expect(fs.lstatSync(wt).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(!onLinux)(
    "Linux: a recorded path that leads through a /proc descriptor link of a removed directory is refused with the cause 'proc magic link'",
    async () => {
      const { logDir, wt } = recordedWorktree(removedDirectoryFd());

      const result = await cleanupWorktree(makeTmpDir(), wt, logDir, {});

      expect(result).toMatchObject({
        ok: false,
        refused: true,
        detail:
          `refusing to remove ${wt}: it cannot be placed physically ` +
          `(${wt}, proc magic link), so whether it lies in the probe's ` +
          "scratch area is not established",
      });
      expect(fs.lstatSync(wt).isSymbolicLink()).toBe(true);
    },
  );
});

describe("the link policy names why a discovered directory's target cannot be resolved", () => {
  function git(cwd: string, args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" });
  }

  it.skipIf(!onLinux)(
    "Linux: a discovered node_modules that is a symlink to a /proc descriptor link of a removed directory is skipped with the cause 'proc magic link'",
    async () => {
      const repo = makeTmpDir();
      git(repo, ["init", "-q"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "test"]);
      fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
      fs.writeFileSync(path.join(repo, "fixture.js"), "module.exports = 1;\n");
      git(repo, ["add", "-A"]);
      git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
      fs.symlinkSync(removedDirectoryFd(), path.join(repo, "node_modules"));
      const logDir = makeTmpDir();

      const result = await beginWorktree({
        root: repo,
        cwd: repo,
        logDir,
        links: [],
        mutatedPaths: [path.join(repo, "fixture.js")],
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.linked).toEqual([]);
      const skipped = result.warnings.filter((w) =>
        w.includes("its target cannot be resolved"),
      );
      expect(skipped).toHaveLength(1);
      expect(skipped[0]).toContain(path.join(repo, "node_modules"));
      expect(skipped[0]).toContain(
        "its target cannot be resolved (proc magic link)",
      );
      const cleanup = await cleanupWorktree(repo, result.worktreePath, logDir, {
        scratchRoot: logDir,
      });
      expect(cleanup.ok).toBe(true);
    },
  );
});
