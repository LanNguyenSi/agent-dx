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
 * Where an isolated run puts its copy, its backup and its cleanup when
 * `--log-dir` is reached through a symlink that is re-pointed while the
 * run is under way.
 *
 * The log dir is placed physically once, before the run directory
 * exists. `git worktree add`, the tracked diff, the owner record and
 * the sync's logs are spelled from the placed path; right after the add
 * the copy must be at the path git was handed. The backup of every
 * target is taken in the placed run directory, and the removal at the
 * end is handed the placed copy. The log dir's own spelling is reported
 * (`isolation.path`) and asked about once, as the sync's last step.
 */

vi.setConfig({ testTimeout: 60_000 });

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "agent-primitives-placement-test-")),
  );
  tmpDirs.push(dir);
  return dir;
}

let savedLockDir: string | undefined;
let lockDirSet = false;

afterEach(() => {
  vi.restoreAllMocks();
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

/** One block of `git worktree list --porcelain` per registered
 * worktree, the main one included. */
function worktreeBlocks(repo: string): string[] {
  return git(repo, ["worktree", "list", "--porcelain"])
    .split("\n\n")
    .filter((block) => block.trim().length > 0);
}

const ORIGINAL_LINE = "return n > 0;";
const MUTANT_LINE = "return true;";

const FIXTURE_JS = [
  "function isPositive(n) {",
  `  ${ORIGINAL_LINE}`,
  "}",
  "module.exports = { isPositive };",
  "",
].join("\n");

interface Observation {
  /** The physical cwd the test command ran in. */
  cwd: string;
  /** Line 2 of `fixture.js` beside the test script that ran. */
  own: string;
  /** Line 2 of the SOURCE tree's `pkg/fixture.js` at that moment. */
  source: string;
}

/**
 * A repository whose test script `pkg/observe.js` records, on every
 * run, where it ran and what both its own copy of the fixture and the
 * source tree's fixture held at that moment, then asserts on the
 * fixture. `extra` is appended to the script and runs before the
 * assertions; `run` in it is the zero-based count of earlier runs (0
 * for the baseline, 1 for the mutant's run).
 */
function observedRepo(
  options: {
    extra?: (repo: string) => string;
  } = {},
): { repo: string; observations: () => Observation[] } {
  const repo = makeTmpDir();
  const seen = path.join(makeTmpDir(), "seen.jsonl");
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "test"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, ["config", "maintenance.auto", "false"]);
  git(repo, ["config", "gc.auto", "0"]);
  fs.mkdirSync(path.join(repo, "pkg"));
  fs.writeFileSync(path.join(repo, "pkg", "fixture.js"), FIXTURE_JS);
  fs.writeFileSync(
    path.join(repo, "pkg", "observe.js"),
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const assert = require('node:assert');",
      "const line2 = (f) => fs.readFileSync(f, 'utf8').split('\\n')[1].trim();",
      `const seen = ${JSON.stringify(seen)};`,
      "const run = fs.existsSync(seen)",
      "  ? fs.readFileSync(seen, 'utf8').split('\\n').filter((l) => l.length > 0).length",
      "  : 0;",
      "fs.appendFileSync(seen, JSON.stringify({",
      "  cwd: fs.realpathSync(process.cwd()),",
      "  own: line2(path.join(__dirname, 'fixture.js')),",
      `  source: line2(${JSON.stringify(path.join(repo, "pkg", "fixture.js"))}),`,
      "}) + '\\n');",
      options.extra?.(repo) ?? "",
      "const { isPositive } = require('./fixture.js');",
      "assert.strictEqual(isPositive(5), true);",
      "assert.strictEqual(isPositive(-5), false);",
      "",
    ].join("\n"),
  );
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
  return {
    repo,
    observations: () =>
      fs.existsSync(seen)
        ? fs
            .readFileSync(seen, "utf8")
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as Observation)
        : [],
  };
}

function sourceFixture(repo: string): string {
  return fs.readFileSync(path.join(repo, "pkg", "fixture.js"), "utf8");
}

function line2(file: string): string {
  return fs.readFileSync(file, "utf8").split("\n")[1].trim();
}

/** A log dir that exists as `real` and is handed to the run as `alias`,
 * a symlink to it. */
function aliasedLogDir(): { real: string; alias: string } {
  const real = makeTmpDir();
  const alias = path.join(makeTmpDir(), "to-logs");
  fs.symlinkSync(real, alias);
  return { real, alias };
}

/** The one `wt-<uuid>` directory under `logDir`. */
function runNameIn(logDir: string): string {
  const name = fs.readdirSync(logDir).find((n) => n.startsWith("wt-"));
  if (name === undefined) throw new Error(`no run directory in ${logDir}`);
  return name;
}

function repoint(alias: string, to: string): void {
  fs.unlinkSync(alias);
  fs.symlinkSync(to, alias);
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

function probeOptions(
  repo: string,
  logDir: string,
): Parameters<typeof probe>[0] {
  return {
    file: path.join("pkg", "fixture.js"),
    line: 2,
    form: "replace",
    replaceText: `  ${MUTANT_LINE}`,
    testCommand: "node pkg/observe.js",
    isolation: "worktree",
    expect: "fail",
    cwd: repo,
    logDir,
  };
}

/**
 * Runs `act` once, right after the owner record of the run directory
 * was written: the run directory exists, the log dir is placed, and
 * `git worktree add` has not run yet. `act` gets the physical run
 * directory. Returns whether it ran.
 */
function beforeTheAdd(act: (runDir: string) => void): () => boolean {
  let acted = false;
  const realWrite = fs.writeFileSync.bind(fs);
  vi.spyOn(fs, "writeFileSync").mockImplementation(((
    file: fs.PathOrFileDescriptor,
    data: string | NodeJS.ArrayBufferView,
    options?: fs.WriteFileOptions,
  ) => {
    realWrite(file, data, options);
    if (
      !acted &&
      typeof file === "string" &&
      path.basename(file) === "owner.json"
    ) {
      acted = true;
      act(path.dirname(file));
    }
  }) as typeof fs.writeFileSync);
  return () => acted;
}

/**
 * Runs `act` once, right after `git worktree add` returned: the first
 * thing the sync does next is ask whether a tracked-diff file is
 * already there.
 */
function rightAfterTheAdd(act: (runDir: string) => void): () => boolean {
  let acted = false;
  const realExists = fs.existsSync.bind(fs);
  vi.spyOn(fs, "existsSync").mockImplementation(((p: fs.PathLike) => {
    if (
      !acted &&
      typeof p === "string" &&
      path.basename(p) === "tracked.diff"
    ) {
      acted = true;
      act(path.dirname(p));
    }
    return realExists(p);
  }) as typeof fs.existsSync);
  return () => acted;
}

describe("beginWorktree places the log dir before it creates the copy", () => {
  it("git worktree add, the owner record and the sync's logs are spelled from the placed log dir; only the reported path keeps the log dir's own spelling", async () => {
    const { repo } = observedRepo();
    const logs = aliasedLogDir();
    let announced: string | undefined;

    const result = await beginWorktree({
      ...beginOptions(repo, logs.alias),
      onWorktreeAttempt: (p) => {
        announced = p;
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const runName = runNameIn(logs.real);
    const runDir = path.join(logs.real, runName);
    expect(result.runDir).toBe(runDir);
    expect(result.copyRoot).toBe(path.join(runDir, "wt"));
    // The caller is told the physical path before the add, and that is
    // the path git registered.
    expect(announced).toBe(result.copyRoot);
    expect(worktreeBlocks(repo)[1]).toContain(`worktree ${result.copyRoot}\n`);
    expect(result.worktreePath).toBe(path.join(logs.alias, runName, "wt"));
    expect(result.logPaths.length).toBeGreaterThan(0);
    expect(result.logPaths.map((p) => path.dirname(p))).toEqual(
      result.logPaths.map(() => runDir),
    );
    expect(fs.existsSync(path.join(runDir, "owner.json"))).toBe(true);

    const cleanup = await cleanupWorktree(repo, result.copyRoot, logs.real, {
      scratchRoot: logs.real,
    });
    expect(cleanup.ok).toBe(true);
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });

  it("a log dir that cannot be placed fails the sync before a run directory or a copy exists", async () => {
    const { repo } = observedRepo();
    const logs = aliasedLogDir();
    const nowhere = path.join(makeTmpDir(), "gone");
    // Re-pointed at a path that does not exist once the log dir itself
    // was found to be there, right before it is placed.
    let repointed = false;
    const realMkdir = fs.mkdirSync.bind(fs);
    vi.spyOn(fs, "mkdirSync").mockImplementation(((
      p: fs.PathLike,
      options?: fs.MakeDirectoryOptions | fs.Mode | null,
    ) => {
      const made = realMkdir(p, options);
      if (!repointed && String(p) === logs.alias) {
        repointed = true;
        repoint(logs.alias, nowhere);
      }
      return made;
    }) as typeof fs.mkdirSync);
    let announced = false;

    const result = await beginWorktree({
      ...beginOptions(repo, logs.alias),
      onWorktreeAttempt: () => {
        announced = true;
      },
    });

    expect(repointed).toBe(true);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("worktree_sync_failed");
    expect(result.detail).toContain(`placing the log dir ${logs.alias} failed`);
    expect(result.logPaths).toEqual([]);
    expect(result.worktreePath).toBeUndefined();
    expect(announced).toBe(false);
    expect(fs.readdirSync(logs.real)).toEqual([]);
    expect(fs.existsSync(nowhere)).toBe(false);
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });

  it("a symlinked ancestor re-pointed before git worktree add does not move the copy: git creates it at the placed path, nothing is created where the spelling leads now, and the sync is refused", async () => {
    const { repo } = observedRepo();
    const logs = aliasedLogDir();
    const decoyLogs = makeTmpDir();
    let runName: string | undefined;

    const result = await beginWorktree({
      ...beginOptions(repo, logs.alias),
      // Called before `git worktree add` runs. The decoy carries an
      // empty run directory of the same name, so an add spelled through
      // the log dir as given would succeed there.
      onWorktreeAttempt: () => {
        runName = runNameIn(logs.real);
        fs.mkdirSync(path.join(decoyLogs, runName));
        repoint(logs.alias, decoyLogs);
      },
    });

    expect(runName).toBeDefined();
    if (runName === undefined) return;
    const physical = path.join(logs.real, runName, "wt");
    const asGiven = path.join(logs.alias, runName, "wt");
    expect(result).toMatchObject({
      ok: false,
      reason: "worktree_sync_failed",
      detail:
        `${asGiven} no longer leads to the isolation copy at ${physical}; ` +
        "an ancestor of the log dir changed while the sync ran",
      worktreePath: asGiven,
    });
    // The copy is where it was placed, complete, and that is what git
    // registered; the decoy's run directory is still empty.
    expect(line2(path.join(physical, "pkg", "fixture.js"))).toBe(ORIGINAL_LINE);
    expect(worktreeBlocks(repo)[1]).toContain(`worktree ${physical}\n`);
    expect(fs.readdirSync(path.join(decoyLogs, runName))).toEqual([]);

    // Removed by the placed path, with the symlink still pointing at
    // the decoy.
    const cleanup = await cleanupWorktree(repo, physical, logs.real, {
      scratchRoot: logs.real,
    });
    expect(cleanup.ok).toBe(true);
    expect(worktreeBlocks(repo)).toHaveLength(1);
    expect(fs.existsSync(physical)).toBe(false);
  });

  it("re-pointed right after git worktree add returned, at a decoy whose wt is the source tree: the tracked diff is applied to the copy, never to the source tree, and the sync is refused", async () => {
    const { repo } = observedRepo();
    // An uncommitted tracked change, which the sync replays into the
    // copy with `git apply`.
    const dirty = FIXTURE_JS.replace(ORIGINAL_LINE, "return n >= 1;");
    fs.writeFileSync(path.join(repo, "pkg", "fixture.js"), dirty);
    const logs = aliasedLogDir();
    const decoyLogs = makeTmpDir();
    let runName: string | undefined;
    const track: TrackGitCall = (started) =>
      started.then((settled) => {
        const logPath = (settled as { logPath?: unknown }).logPath;
        if (
          runName === undefined &&
          typeof logPath === "string" &&
          path.basename(logPath) === "worktree-add.log"
        ) {
          runName = runNameIn(logs.real);
          fs.mkdirSync(path.join(decoyLogs, runName));
          fs.symlinkSync(repo, path.join(decoyLogs, runName, "wt"));
          repoint(logs.alias, decoyLogs);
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
    // The spelling through the log dir leads to the source tree now.
    expect(fs.realpathSync.native(path.join(logs.alias, runName, "wt"))).toBe(
      repo,
    );
    expect(result).toMatchObject({
      ok: false,
      reason: "worktree_sync_failed",
    });
    if (result.ok) return;
    expect(result.detail).toContain(
      `no longer leads to the isolation copy at ${physical}`,
    );
    // The diff was captured into the placed run directory and applied
    // to the placed copy.
    expect(fs.existsSync(path.join(logs.real, runName, "tracked.diff"))).toBe(
      true,
    );
    expect(fs.readdirSync(path.join(decoyLogs, runName))).toEqual(["wt"]);
    expect(
      fs.readFileSync(path.join(physical, "pkg", "fixture.js"), "utf8"),
    ).toBe(dirty);
    // The source tree holds its one uncommitted change, applied once.
    expect(sourceFixture(repo)).toBe(dirty);
    expect(git(repo, ["status", "--porcelain"])).toBe(" M pkg/fixture.js\n");

    const cleanup = await cleanupWorktree(repo, physical, logs.real, {
      scratchRoot: logs.real,
    });
    expect(cleanup.ok).toBe(true);
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });

  it("a link planted where the copy is to be created sends git's copy elsewhere: the check right after the add refuses the sync, names where the copy landed, and nothing further is synced", async () => {
    const { repo } = observedRepo();
    fs.writeFileSync(path.join(repo, "pkg", "untracked.txt"), "new\n");
    const logDir = makeTmpDir();
    const elsewhere = makeTmpDir();
    let placed: string | undefined;

    const result = await beginWorktree({
      ...beginOptions(repo, logDir),
      // `git worktree add` accepts a link to an empty directory as its
      // destination and creates the copy at the link's target.
      onWorktreeAttempt: (p) => {
        placed = p;
        fs.symlinkSync(elsewhere, p);
      },
    });

    expect(placed).toBeDefined();
    if (placed === undefined) return;
    expect(result).toEqual({
      ok: false,
      reason: "worktree_sync_failed",
      detail:
        `git worktree add created the isolation copy at ${elsewhere}, not at ` +
        `${placed}, where it was asked to: a link stood at that path or in ` +
        "a directory above it",
      logPaths: [path.join(path.dirname(placed), "worktree-add.log")],
      worktreePath: placed,
      landedAt: elsewhere,
    });
    // git did create and register the copy there...
    expect(worktreeBlocks(repo)[1]).toContain(`worktree ${elsewhere}\n`);
    // ...and the sync stopped at once: no tracked diff was captured and
    // the untracked file was not copied into it.
    expect(fs.existsSync(path.join(path.dirname(placed), "tracked.diff"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(elsewhere, "pkg", "untracked.txt"))).toBe(
      false,
    );

    git(repo, ["worktree", "remove", "--force", elsewhere]);
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });

  /**
   * The run directory swapped for a link to `elsewhere` before the add
   * and swapped back right after it, so the copy git registered at
   * `<elsewhere>/wt` is not reachable from the placed path.
   * `afterTheAdd` runs at the moment of the swap back.
   */
  async function swappedAroundTheAdd(
    repo: string,
    elsewhere: string,
    afterTheAdd: () => void = () => undefined,
  ) {
    const logDir = makeTmpDir();
    let placed: string | undefined;
    let swappedBack = false;
    const track: TrackGitCall = (started) =>
      started.then((settled) => {
        const logPath = (settled as { logPath?: unknown }).logPath;
        if (
          placed !== undefined &&
          !swappedBack &&
          typeof logPath === "string" &&
          path.basename(logPath) === "worktree-add.log"
        ) {
          const runDir = path.dirname(placed);
          fs.unlinkSync(runDir);
          fs.renameSync(`${runDir}.moved`, runDir);
          afterTheAdd();
          swappedBack = true;
        }
        return settled;
      });
    const result = await beginWorktree({
      ...beginOptions(repo, logDir),
      track,
      onWorktreeAttempt: (p) => {
        placed = p;
        const runDir = path.dirname(p);
        fs.renameSync(runDir, `${runDir}.moved`);
        fs.symlinkSync(elsewhere, runDir);
      },
    });
    expect(swappedBack).toBe(true);
    if (placed === undefined) throw new Error("no copy was announced");
    return { result, placed };
  }

  function addWorktreeAt(repo: string, where: string): void {
    git(repo, ["worktree", "add", "--detach", "--", where, "HEAD"]);
  }

  it("the run directory swapped for a link around the add and swapped back before the check: the copy git registered elsewhere is found through git's registry and handed on as landedAt, whatever else the registry holds", async () => {
    const { repo } = observedRepo();
    const elsewhere = makeTmpDir();
    const stray = path.join(elsewhere, "wt");
    // A copy that was already registered under the same name, and one
    // that appears during the add under another name: neither is it.
    const earlier = path.join(makeTmpDir(), "wt");
    addWorktreeAt(repo, earlier);
    const other = path.join(makeTmpDir(), "other");

    const { result, placed } = await swappedAroundTheAdd(repo, elsewhere, () =>
      addWorktreeAt(repo, other),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("worktree_sync_failed");
    expect(result.detail).toContain(
      `git worktree add created the isolation copy at ${stray}, not at ` +
        `${placed}`,
    );
    // Nothing is at the placed path any more, and git registered the
    // copy where the link led at the time of the add.
    expect(fs.existsSync(placed)).toBe(false);
    expect(worktreeBlocks(repo).join("\n")).toContain(`worktree ${stray}\n`);
    expect(result.landedAt).toBe(stray);

    for (const p of [stray, earlier, other]) {
      git(repo, ["worktree", "remove", "--force", "--force", p]);
    }
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });

  it("the same swap with a second new copy under the same name: git's registry does not say which is ours, so none is handed on and the failure points at `git worktree list`", async () => {
    const { repo } = observedRepo();
    const elsewhere = makeTmpDir();
    const stray = path.join(elsewhere, "wt");
    const second = path.join(makeTmpDir(), "wt");

    const { result, placed } = await swappedAroundTheAdd(repo, elsewhere, () =>
      addWorktreeAt(repo, second),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.landedAt).toBeUndefined();
    expect(result.detail).toBe(
      `the isolation copy is not at ${placed}, where git worktree add was ` +
        "asked to create it; if it was created somewhere else, " +
        `\`git -C ${repo} worktree list\` shows where`,
    );

    for (const p of [stray, second]) {
      git(repo, ["worktree", "remove", "--force", "--force", p]);
    }
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });

  it("a copy that is gone again right after the add is refused without a landing place", async () => {
    const { repo } = observedRepo();
    const logDir = makeTmpDir();
    let placed: string | undefined;
    const track: TrackGitCall = (started) =>
      started.then((settled) => {
        const logPath = (settled as { logPath?: unknown }).logPath;
        if (
          placed !== undefined &&
          typeof logPath === "string" &&
          path.basename(logPath) === "worktree-add.log"
        ) {
          fs.rmSync(placed, { recursive: true, force: true });
        }
        return settled;
      });

    const result = await beginWorktree({
      ...beginOptions(repo, logDir),
      track,
      onWorktreeAttempt: (p) => {
        placed = p;
      },
    });

    expect(placed).toBeDefined();
    if (placed === undefined) return;
    expect(result).toEqual({
      ok: false,
      reason: "worktree_sync_failed",
      detail:
        `the isolation copy is not at ${placed}, where git worktree add was ` +
        "asked to create it; if it was created somewhere else, " +
        `\`git -C ${repo} worktree list\` shows where`,
      logPaths: [path.join(path.dirname(placed), "worktree-add.log")],
      worktreePath: placed,
    });

    const cleanup = await cleanupWorktree(repo, placed, logDir, {
      scratchRoot: logDir,
    });
    expect(cleanup.ok).toBe(true);
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });
});

describe("a symlinked log-dir ancestor re-pointed around git worktree add, through probe()", () => {
  it("re-pointed between the run directory's creation and the add: the run ends worktree_sync_failed without a verdict, the source file is unchanged, and no copy is left registered or on disk", async () => {
    useLockDir();
    const { repo, observations } = observedRepo();
    const logs = aliasedLogDir();
    const decoyLogs = makeTmpDir();
    let runName: string | undefined;
    // The decoy carries an empty run directory of the same name: an add
    // spelled through the log dir as given would create the copy there
    // and the run would go on in it.
    const acted = beforeTheAdd((runDir) => {
      runName = path.basename(runDir);
      fs.mkdirSync(path.join(decoyLogs, runName));
      repoint(logs.alias, decoyLogs);
    });

    const result = await probe(probeOptions(repo, logs.alias));

    expect(acted()).toBe(true);
    if (runName === undefined) return;
    const physical = path.join(logs.real, runName, "wt");
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("worktree_sync_failed");
    expect(result.mutation_probe).toBeUndefined();
    expect(
      result.warnings.filter((w) =>
        w.includes(`no longer leads to the isolation copy at ${physical}`),
      ),
    ).toHaveLength(1);
    // No command ran, the source tree is as it was...
    expect(observations()).toEqual([]);
    expect(sourceFixture(repo)).toBe(FIXTURE_JS);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    // ...nothing was created where the spelling leads now, and the copy
    // git created at the placed path was removed through that path.
    expect(fs.readdirSync(path.join(decoyLogs, runName))).toEqual([]);
    expect(fs.existsSync(physical)).toBe(false);
    expect(worktreeBlocks(repo)).toHaveLength(1);
    expect(
      result.warnings.filter((w) => w.includes("was not removed")),
    ).toEqual([]);
  });

  it("re-pointed right after the add, at a decoy whose wt is the source tree: no mutant is written anywhere, the source file is unchanged, and the copy is removed", async () => {
    useLockDir();
    const { repo, observations } = observedRepo();
    const logs = aliasedLogDir();
    const decoyLogs = makeTmpDir();
    let runName: string | undefined;
    const acted = rightAfterTheAdd((runDir) => {
      runName = path.basename(runDir);
      fs.mkdirSync(path.join(decoyLogs, runName));
      fs.symlinkSync(repo, path.join(decoyLogs, runName, "wt"));
      repoint(logs.alias, decoyLogs);
    });
    // Every write of the mutant's text, by where it physically landed.
    const mutantWrites: string[] = [];
    const realWrite = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, "writeFileSync").mockImplementation(((
      file: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: fs.WriteFileOptions,
    ) => {
      realWrite(file, data, options);
      if (typeof file === "string" && String(data).includes(MUTANT_LINE)) {
        mutantWrites.push(fs.realpathSync.native(file));
      }
    }) as typeof fs.writeFileSync);

    const result = await probe(probeOptions(repo, logs.alias));

    expect(acted()).toBe(true);
    if (runName === undefined) return;
    const physical = path.join(logs.real, runName, "wt");
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("worktree_sync_failed");
    expect(result.mutation_probe).toBeUndefined();
    expect(mutantWrites).toEqual([]);
    expect(observations()).toEqual([]);
    expect(sourceFixture(repo)).toBe(FIXTURE_JS);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    // The decoy's link to the source tree was neither followed nor
    // unlinked by the removal, and the copy itself is gone.
    expect(fs.readlinkSync(path.join(decoyLogs, runName, "wt"))).toBe(repo);
    expect(fs.existsSync(physical)).toBe(false);
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });

  it("a link planted at the copy's own path, to a directory that is not of the scratch shape: the run is refused and a warning names the copy git registered there with the command that removes it", async () => {
    useLockDir();
    const { repo, observations } = observedRepo();
    const logDir = makeTmpDir();
    const stray = makeTmpDir();
    let placed: string | undefined;
    const acted = beforeTheAdd((runDir) => {
      placed = path.join(runDir, "wt");
      fs.symlinkSync(stray, placed);
    });

    const result = await probe(probeOptions(repo, logDir));

    expect(acted()).toBe(true);
    if (placed === undefined) return;
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("worktree_sync_failed");
    expect(result.mutation_probe).toBeUndefined();
    expect(
      result.warnings.filter((w) =>
        w.startsWith(
          `git worktree add created the isolation copy at ${stray}, not at ${placed}`,
        ),
      ),
    ).toHaveLength(1);
    expect(
      result.warnings.filter(
        (w) =>
          w.startsWith(
            `git created the isolation copy at ${stray}, not where this run ` +
              "placed it, and it was not removed (",
          ) &&
          w.includes("not of the probe's own scratch shape") &&
          w.endsWith(
            `run \`git -C ${repo} worktree remove --force --force -- ${stray}\` manually`,
          ),
      ),
    ).toHaveLength(1);
    // The planted link is gone, the copy it led git to is still there
    // and registered, exactly as the warning says.
    expect(fs.existsSync(placed)).toBe(false);
    expect(worktreeBlocks(repo)).toHaveLength(2);
    expect(worktreeBlocks(repo)[1]).toContain(`worktree ${stray}\n`);
    expect(observations()).toEqual([]);
    expect(sourceFixture(repo)).toBe(FIXTURE_JS);
    expect(git(repo, ["status", "--porcelain"])).toBe("");

    git(repo, ["worktree", "remove", "--force", "--force", stray]);
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });

  it("a link planted at the copy's own path, to a directory of the scratch shape: the copy git registered there is removed by the same cleanup, with no warning about it", async () => {
    useLockDir();
    const { repo } = observedRepo();
    const logDir = makeTmpDir();
    const stray = path.join(
      makeTmpDir(),
      "wt-00000000-0000-4000-8000-000000000000",
      "wt",
    );
    fs.mkdirSync(stray, { recursive: true });
    const acted = beforeTheAdd((runDir) => {
      fs.symlinkSync(stray, path.join(runDir, "wt"));
    });

    const result = await probe(probeOptions(repo, logDir));

    expect(acted()).toBe(true);
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("worktree_sync_failed");
    expect(
      result.warnings.filter((w) =>
        w.startsWith(`git worktree add created the isolation copy at ${stray}`),
      ),
    ).toHaveLength(1);
    expect(
      result.warnings.filter((w) => w.includes("was not removed")),
    ).toEqual([]);
    expect(fs.existsSync(stray)).toBe(false);
    expect(worktreeBlocks(repo)).toHaveLength(1);
    expect(sourceFixture(repo)).toBe(FIXTURE_JS);
  });
});

describe("the cleanup gate of a failed sync, through probe()", () => {
  it("the run directory swapped for a link around the add and swapped back before the check: a warning names the copy git registered elsewhere with the command that removes it", async () => {
    useLockDir();
    const { repo, observations } = observedRepo();
    const logDir = makeTmpDir();
    const elsewhere = makeTmpDir();
    const stray = path.join(elsewhere, "wt");
    let runDir: string | undefined;
    const acted = beforeTheAdd((d) => {
      runDir = d;
      fs.renameSync(d, `${d}.moved`);
      fs.symlinkSync(elsewhere, d);
    });
    // Swapped back as soon as the sync asks about the run directory
    // after git registered the copy at the link's target.
    let back = false;
    const realLstat = fs.lstatSync.bind(fs);
    vi.spyOn(fs, "lstatSync").mockImplementation(((
      p: fs.PathLike,
      o?: unknown,
    ) => {
      if (
        !back &&
        runDir !== undefined &&
        String(p) === runDir &&
        fs.existsSync(path.join(stray, ".git"))
      ) {
        back = true;
        fs.unlinkSync(runDir);
        fs.renameSync(`${runDir}.moved`, runDir);
      }
      return (realLstat as (p: fs.PathLike, o?: unknown) => fs.Stats)(p, o);
    }) as typeof fs.lstatSync);

    const result = await probe(probeOptions(repo, logDir));

    expect(acted()).toBe(true);
    expect(back).toBe(true);
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("worktree_sync_failed");
    expect(
      result.warnings.filter(
        (w) =>
          w.startsWith(
            `git created the isolation copy at ${stray}, not where this run ` +
              "placed it, and it was not removed (",
          ) &&
          w.endsWith(
            `run \`git -C ${repo} worktree remove --force --force -- ${stray}\` manually`,
          ),
      ),
    ).toHaveLength(1);
    expect(worktreeBlocks(repo)[1]).toContain(`worktree ${stray}\n`);
    expect(observations()).toEqual([]);
    expect(sourceFixture(repo)).toBe(FIXTURE_JS);

    git(repo, ["worktree", "remove", "--force", "--force", stray]);
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });

  it("an aliased log dir re-pointed before the add and a link planted at the copy's path: the planted link is removed through the placed path, not through the log dir as given", async () => {
    useLockDir();
    const { repo } = observedRepo();
    const logs = aliasedLogDir();
    const decoyLogs = makeTmpDir();
    const stray = makeTmpDir();
    let placed: string | undefined;
    const acted = beforeTheAdd((runDir) => {
      placed = path.join(runDir, "wt");
      fs.symlinkSync(stray, placed);
      repoint(logs.alias, decoyLogs);
    });

    const result = await probe(probeOptions(repo, logs.alias));

    expect(acted()).toBe(true);
    if (placed === undefined) return;
    expect(result.reason).toBe("worktree_sync_failed");
    // The link itself, not what it leads to, is looked at.
    expect(() => fs.lstatSync(placed ?? "")).toThrow();
    expect(
      result.warnings.filter((w) =>
        w.includes(`the worktree at ${placed} was not removed`),
      ),
    ).toEqual([]);

    git(repo, ["worktree", "remove", "--force", "--force", stray]);
    expect(worktreeBlocks(repo)).toHaveLength(1);
  });
});

describe("a symlinked log-dir ancestor re-pointed while the mutant's own test run is under way, through probe()", () => {
  it.each([
    [
      "a decoy whose wt is the source tree",
      (repo: string, decoyLogs: string): string[] => [
        `  fs.mkdirSync(path.join(${JSON.stringify(decoyLogs)}, runName));`,
        `  fs.symlinkSync(${JSON.stringify(repo)}, path.join(${JSON.stringify(decoyLogs)}, runName, 'wt'));`,
      ],
    ],
    ["an empty decoy", (): string[] => []],
  ])(
    "re-pointed at %s: the mutant is restored from the backup in the physical run directory and verified, the verdict stands, the copy is removed and the source file is byte-identical",
    async (_decoy, prepareDecoy) => {
      useLockDir();
      const logs = aliasedLogDir();
      const decoyLogs = makeTmpDir();
      const backups = path.join(makeTmpDir(), "backups.json");
      const { repo, observations } = observedRepo({
        // On the mutant's run only: record where the backup sits, then
        // re-point the symlink.
        extra: (repoPath) =>
          [
            "if (run === 1) {",
            `  const runName = fs.readdirSync(${JSON.stringify(logs.real)}).find((n) => n.startsWith('wt-'));`,
            `  fs.writeFileSync(${JSON.stringify(backups)}, JSON.stringify({`,
            `    inRunDir: fs.readdirSync(path.join(${JSON.stringify(logs.real)}, runName)).filter((n) => n.startsWith('backup-')),`,
            `    inLogDir: fs.readdirSync(${JSON.stringify(logs.real)}).filter((n) => n.startsWith('backup-')),`,
            "  }));",
            ...prepareDecoy(repoPath, decoyLogs),
            `  fs.unlinkSync(${JSON.stringify(logs.alias)});`,
            `  fs.symlinkSync(${JSON.stringify(decoyLogs)}, ${JSON.stringify(logs.alias)});`,
            "}",
          ].join("\n"),
      });

      const result = await probe(probeOptions(repo, logs.alias));

      const runName = runNameIn(logs.real);
      const physical = path.join(logs.real, runName, "wt");
      expect(observations()).toEqual([
        { cwd: physical, own: ORIGINAL_LINE, source: ORIGINAL_LINE },
        { cwd: physical, own: MUTANT_LINE, source: ORIGINAL_LINE },
      ]);
      // The backup was in the run directory beside the copy, never in
      // the log dir itself.
      expect(JSON.parse(fs.readFileSync(backups, "utf8"))).toEqual({
        inRunDir: ["backup-fixture.js"],
        inLogDir: [],
      });
      expect(fs.realpathSync.native(logs.alias)).toBe(decoyLogs);
      expect(result.status).toBe("killed");
      expect(result.reason).toBeUndefined();
      expect(result.mutation_probe?.restored_verified).toBe(true);
      expect(fs.existsSync(physical)).toBe(false);
      expect(worktreeBlocks(repo)).toHaveLength(1);
      expect(
        result.warnings.filter((w) => w.includes("was not removed")),
      ).toEqual([]);
      expect(sourceFixture(repo)).toBe(FIXTURE_JS);
      expect(git(repo, ["status", "--porcelain"])).toBe("");
    },
  );
});

describe("a log dir whose spelling stops leading anywhere while the baseline runs, through probe()", () => {
  it("re-pointed at a path that does not exist: whatever the run reports once its next exec log cannot be written, the copy is removed by its physical path and the source file is byte-identical", async () => {
    useLockDir();
    const logs = aliasedLogDir();
    const nowhere = path.join(makeTmpDir(), "gone");
    const { repo, observations } = observedRepo({
      extra: () =>
        [
          "if (run === 0) {",
          `  fs.unlinkSync(${JSON.stringify(logs.alias)});`,
          `  fs.symlinkSync(${JSON.stringify(nowhere)}, ${JSON.stringify(logs.alias)});`,
          "}",
        ].join("\n"),
    });

    // The run's own outcome is not what this pins (today the exec that
    // follows throws on the log dir it can no longer create): only what
    // is left behind.
    await probe(probeOptions(repo, logs.alias)).catch(() => undefined);

    const runName = runNameIn(logs.real);
    const physical = path.join(logs.real, runName, "wt");
    expect(observations()).toHaveLength(1);
    expect(fs.existsSync(physical)).toBe(false);
    expect(worktreeBlocks(repo)).toHaveLength(1);
    expect(fs.existsSync(nowhere)).toBe(false);
    expect(sourceFixture(repo)).toBe(FIXTURE_JS);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
  });
});
