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
 * symlink. The copy's root is placed physically once, before `git
 * worktree add` (`probe-logdir-physical-placement.test.ts` covers the
 * placement itself), and everything that judges a path in the copy or
 * hands one on spells the copy from that one path: the escape check of the
 * recreated untracked symlinks, the link destinations, the
 * non-directory-ancestor check, the postcondition and the mapped cwd.
 *
 * The mutant is written, and `--pre` and the test command run, by that
 * same path: the copy's physical root joined with the offset the
 * PHYSICAL target or cwd has from the physical repository root. Neither
 * a log-dir symlink re-pointed at the source tree nor a `--file` or cwd
 * spelled through a symlink that leads back into the source tree sends
 * the mutant, or the test command, there.
 *
 * The last group pins what an untracked symlink that leaves the copy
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

  it("the symlink re-pointed while the sync runs: the ancestor check and the postcondition keep judging the copy where it physically is, and the sync is then refused because the copy's reported path no longer leads to it", async () => {
    const repo = initRepo();
    const logs = aliasedLogDir();
    const decoyLogs = makeTmpDir();
    let runName: string | undefined;
    // Re-pointed after the copy's root has been placed and before the
    // link loop and the postcondition: at the moment the link policy's
    // tracked-file listing returns. The decoy carries a FILE where the
    // copy has the directory `pkg`.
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
    const asGiven = path.join(logs.alias, runName, "wt");
    // The spelling through the log dir now leads to the decoy.
    expect(fs.statSync(path.join(asGiven, "pkg")).isFile()).toBe(true);
    // Refused by the last check, not by the postcondition: the
    // postcondition judged `<physical>/pkg`, a directory of the copy,
    // and had nothing to say.
    expect(result).toMatchObject({
      ok: false,
      reason: "worktree_sync_failed",
      detail:
        `${asGiven} no longer leads to the isolation copy at ${physical}; ` +
        "an ancestor of the log dir changed while the sync ran",
      worktreePath: asGiven,
    });
    // The ancestor check judged `<physical>/pkg` too: the link below it
    // was created, in the copy.
    expect(fs.readlinkSync(path.join(physical, "pkg", "node_modules"))).toBe(
      path.join(repo, "pkg", "node_modules"),
    );
    // Nothing was created in the decoy.
    expect(fs.readdirSync(decoy)).toEqual(["pkg"]);
    expect(fs.readFileSync(path.join(decoy, "pkg"), "utf8")).toBe(
      "a file, not a directory\n",
    );

    fs.unlinkSync(logs.alias);
    fs.symlinkSync(logs.real, logs.alias);
    const cleanup = await cleanupWorktree(repo, asGiven, logs.alias, {
      scratchRoot: logs.alias,
    });
    expect(cleanup.ok).toBe(true);
  });

  it("the symlink re-pointed while the untracked files are copied: the copy goes on into the physical root, nothing lands where the log dir's spelling now leads, and the sync is refused", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "pkg", "untracked.txt"), "new\n");
    const logs = aliasedLogDir();
    const decoyLogs = makeTmpDir();
    let runName: string | undefined;
    // Re-pointed inside the untracked-file copy, right before the one
    // untracked file is written. The decoy has a directory `pkg`, so a
    // copy spelled through the log dir would succeed there.
    const realCopy = fs.copyFileSync.bind(fs);
    vi.spyOn(fs, "copyFileSync").mockImplementation(((
      src: fs.PathLike,
      dest: fs.PathLike,
      mode?: number,
    ) => {
      if (
        runName === undefined &&
        String(src) === path.join(repo, "pkg", "untracked.txt")
      ) {
        runName = fs.readdirSync(logs.real).find((n) => n.startsWith("wt-"));
        if (runName === undefined) throw new Error("no run directory yet");
        fs.mkdirSync(path.join(decoyLogs, runName, "wt", "pkg"), {
          recursive: true,
        });
        fs.unlinkSync(logs.alias);
        fs.symlinkSync(decoyLogs, logs.alias);
      }
      realCopy(src, dest, mode);
    }) as typeof fs.copyFileSync);

    const result = await beginWorktree(beginOptions(repo, logs.alias));

    expect(runName).toBeDefined();
    if (runName === undefined) return;
    const physical = path.join(logs.real, runName, "wt");
    expect(
      fs.readFileSync(path.join(physical, "pkg", "untracked.txt"), "utf8"),
    ).toBe("new\n");
    expect(fs.readdirSync(path.join(decoyLogs, runName, "wt", "pkg"))).toEqual(
      [],
    );
    expect(result).toMatchObject({
      ok: false,
      reason: "worktree_sync_failed",
      detail:
        `${path.join(logs.alias, runName, "wt")} no longer leads to the ` +
        `isolation copy at ${physical}; an ancestor of the log dir changed ` +
        "while the sync ran",
    });

    vi.restoreAllMocks();
    fs.unlinkSync(logs.alias);
    fs.symlinkSync(logs.real, logs.alias);
    const cleanup = await cleanupWorktree(
      repo,
      path.join(logs.alias, runName, "wt"),
      logs.alias,
      { scratchRoot: logs.alias },
    );
    expect(cleanup.ok).toBe(true);
  });

  it("a cwd that resolves outside the repository root has no place in the copy: the sync is refused instead of mapping it by its spelling", async () => {
    const repo = initRepo();
    const elsewhere = makeTmpDir();
    const logDir = makeTmpDir();

    const result = await beginWorktree({
      ...beginOptions(repo, logDir),
      cwd: elsewhere,
    });

    expect(result).toMatchObject({
      ok: false,
      reason: "worktree_sync_failed",
      detail:
        `the invocation cwd ${elsewhere} resolves to ${elsewhere}, outside ` +
        `the repository root ${repo}, so it has no place in the isolation copy`,
    });
    if (result.ok || result.worktreePath === undefined) return;
    const cleanup = await cleanupWorktree(repo, result.worktreePath, logDir, {
      scratchRoot: logDir,
    });
    expect(cleanup.ok).toBe(true);
  });
});

/** Line 2 of the fixture: unmutated, and as the mutant leaves it. */
const ORIGINAL_LINE = "return n > 0;";
const MUTANT_LINE = "return true;";

interface Observation {
  /** The physical cwd the test command ran in. */
  cwd: string;
  /** Line 2 of `fixture.js` beside the test script that ran. */
  own: string;
  /** Line 2 of the SOURCE tree's `pkg/fixture.js` at that moment. */
  source: string;
}

/**
 * A repository like `initRepo`'s whose test script `pkg/observe.js`
 * records, on every run, where it ran and what both its own copy of the
 * fixture and the source tree's fixture held at that moment, then
 * asserts like the plain fixture test. The second run of a probe is the
 * mutant's, so its record says where the mutant was while it was
 * applied. `extra` is appended to the script and runs before the
 * assertions; `beforeCommit` adds to the tree before the one commit.
 */
function observedRepo(
  options: {
    extra?: (repo: string) => string;
    beforeCommit?: (repo: string) => void;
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
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
  fs.mkdirSync(path.join(repo, "pkg", "node_modules", "dep"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(repo, "pkg", "node_modules", "dep", "index.js"),
    "module.exports = 1;\n",
  );
  fs.writeFileSync(path.join(repo, "pkg", "fixture.js"), FIXTURE_JS);
  fs.writeFileSync(
    path.join(repo, "pkg", "observe.js"),
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const assert = require('node:assert');",
      "const line2 = (f) => fs.readFileSync(f, 'utf8').split('\\n')[1].trim();",
      `fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({`,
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
  options.beforeCommit?.(repo);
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

describe("a log-dir symlink re-pointed at the source tree, through probe()", () => {
  /** `<decoy>/<run>/wt -> <repo>`: what the log dir's spelling leads to
   * once `alias` is re-pointed at the decoy is the operator's own tree. */
  function repointAtSourceTree(
    repo: string,
    logs: { real: string; alias: string },
    decoyLogs: string,
  ): void {
    const runName = fs.readdirSync(logs.real).find((n) => n.startsWith("wt-"));
    if (runName === undefined) throw new Error("no run directory yet");
    fs.mkdirSync(path.join(decoyLogs, runName), { recursive: true });
    fs.symlinkSync(repo, path.join(decoyLogs, runName, "wt"));
    fs.unlinkSync(logs.alias);
    fs.symlinkSync(decoyLogs, logs.alias);
  }

  it("re-pointed while the sync runs: the run is refused (worktree_sync_failed) before any mutant is written, so nothing reaches the source tree", async () => {
    useLockDir();
    const { repo, observations } = observedRepo();
    const logs = aliasedLogDir();
    const decoyLogs = makeTmpDir();
    let repointed = false;
    // The link loop clears the destination right before it creates the
    // `pkg/node_modules` link: after the copy's root is placed, before
    // the postcondition.
    const realRm = fs.rmSync.bind(fs);
    vi.spyOn(fs, "rmSync").mockImplementation(((
      target: fs.PathLike,
      options?: fs.RmOptions,
    ) => {
      if (
        !repointed &&
        String(target).endsWith(path.join("wt", "pkg", "node_modules"))
      ) {
        repointed = true;
        repointAtSourceTree(repo, logs, decoyLogs);
      }
      realRm(target, options);
    }) as typeof fs.rmSync);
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

    const result = await probe({
      file: path.join("pkg", "fixture.js"),
      line: 2,
      form: "replace",
      replaceText: `  ${MUTANT_LINE}`,
      testCommand: "node pkg/observe.js",
      isolation: "worktree",
      expect: "fail",
      cwd: repo,
      logDir: logs.alias,
    });

    expect(repointed).toBe(true);
    // The verdict is a refusal: the copy's reported path leads to the
    // source tree now, and a run whose record names a tree that is not
    // the copy does not start.
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("worktree_sync_failed");
    expect(
      result.warnings.filter((w) =>
        w.includes("no longer leads to the isolation copy at"),
      ),
    ).toHaveLength(1);
    // No mutant was written anywhere, and no command ran.
    expect(mutantWrites).toEqual([]);
    expect(observations()).toEqual([]);
    expect(sourceFixture(repo)).toBe(FIXTURE_JS);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
  });

  it.each([
    [
      "replace",
      (): Record<string, unknown> => ({
        file: path.join("pkg", "fixture.js"),
        line: 2,
        form: "replace",
        replaceText: `  ${MUTANT_LINE}`,
      }),
    ],
    [
      "patch",
      (): Record<string, unknown> => {
        const patchFile = path.join(makeTmpDir(), "mutant.patch");
        fs.writeFileSync(
          patchFile,
          [
            "--- a/pkg/fixture.js",
            "+++ b/pkg/fixture.js",
            "@@ -1,4 +1,4 @@",
            " function isPositive(n) {",
            `-  ${ORIGINAL_LINE}`,
            `+  ${MUTANT_LINE}`,
            " }",
            " module.exports = { isPositive };",
            "",
          ].join("\n"),
        );
        return { form: "patch", patchPath: patchFile };
      },
    ],
  ])(
    "re-pointed after the sync, while the baseline runs (%s mutant): the mutant is written to the physical copy and both test runs happen there; the restore reads the backup in the physical run directory and the removal takes the physical copy, so the run ends with its verdict, the copy gone and the source tree as it was",
    async (_form, mutantOptions) => {
      useLockDir();
      const logs = aliasedLogDir();
      const decoyLogs = makeTmpDir();
      const flag = path.join(makeTmpDir(), "repointed");
      // The test command itself re-points the symlink on its first run,
      // the baseline: after the sync returned, before the mutant is
      // written.
      const { repo, observations } = observedRepo({
        extra: (repoPath) =>
          [
            `if (!fs.existsSync(${JSON.stringify(flag)})) {`,
            `  fs.writeFileSync(${JSON.stringify(flag)}, '1');`,
            `  const run = fs.readdirSync(${JSON.stringify(logs.real)}).find((n) => n.startsWith('wt-'));`,
            `  fs.mkdirSync(path.join(${JSON.stringify(decoyLogs)}, run), { recursive: true });`,
            `  fs.symlinkSync(${JSON.stringify(repoPath)}, path.join(${JSON.stringify(decoyLogs)}, run, 'wt'));`,
            `  fs.unlinkSync(${JSON.stringify(logs.alias)});`,
            `  fs.symlinkSync(${JSON.stringify(decoyLogs)}, ${JSON.stringify(logs.alias)});`,
            "}",
          ].join("\n"),
      });

      const result = await probe({
        ...mutantOptions(),
        testCommand: "node pkg/observe.js",
        isolation: "worktree",
        expect: "fail",
        cwd: repo,
        logDir: logs.alias,
      } as Parameters<typeof probe>[0]);

      expect(fs.existsSync(flag)).toBe(true);
      const runName = fs
        .readdirSync(logs.real)
        .find((n) => n.startsWith("wt-"));
      expect(runName).toBeDefined();
      if (runName === undefined) return;
      const physical = path.join(logs.real, runName, "wt");
      // Both runs happened in the physical copy; the mutant's run saw
      // the mutant in the copy while the source tree held the original.
      expect(observations()).toEqual([
        { cwd: physical, own: ORIGINAL_LINE, source: ORIGINAL_LINE },
        { cwd: physical, own: MUTANT_LINE, source: ORIGINAL_LINE },
      ]);
      // The backup was taken in the physical run directory, so the
      // restore found it although the log dir's spelling leads to the
      // decoy by now: the mutant's run is a verdict, restored and
      // verified.
      expect(result.status).toBe("killed");
      expect(result.reason).toBeUndefined();
      expect(result.mutation_probe?.restored_verified).toBe(true);
      // The removal took the physical copy, not what the spelling leads
      // to: the copy is gone from disk and from git's registry, and the
      // decoy's link to the source tree was neither followed nor
      // unlinked.
      expect(fs.existsSync(physical)).toBe(false);
      expect(
        git(repo, ["worktree", "list", "--porcelain"])
          .split("\n\n")
          .filter((block) => block.trim().length > 0),
      ).toHaveLength(1);
      expect(fs.readlinkSync(path.join(decoyLogs, runName, "wt"))).toBe(repo);
      expect(
        result.warnings.filter((w) => w.includes("was not removed")),
      ).toEqual([]);
      expect(sourceFixture(repo)).toBe(FIXTURE_JS);
      expect(git(repo, ["status", "--porcelain"])).toBe("");
    },
  );
});

describe("a --file or cwd spelled through a symlink that points back into the source tree by absolute path", () => {
  it.each([
    ["tracked", "--file", true, true],
    ["untracked", "--file", false, true],
    ["tracked", "cwd", true, false],
    ["untracked", "cwd", false, false],
  ] as const)(
    "a %s link, used for %s: the mutant is written to the copy and the test command runs in the copy; the run is killed there and the source tree never holds the mutant",
    async (_kind, _use, tracked, throughFile) => {
      useLockDir();
      // `<repo>/alias -> <repo>/pkg`, by absolute path: the copy's
      // `alias` is the same link, so it leads into the SOURCE tree.
      const link = (repoPath: string): void => {
        fs.symlinkSync(
          path.join(repoPath, "pkg"),
          path.join(repoPath, "alias"),
        );
      };
      const { repo, observations } = observedRepo(
        tracked ? { beforeCommit: link } : {},
      );
      if (!tracked) link(repo);
      const logDir = makeTmpDir();

      const result = await probe({
        ...(throughFile
          ? {
              file: path.join("alias", "fixture.js"),
              cwd: repo,
              testCommand: "node pkg/observe.js",
            }
          : {
              file: "fixture.js",
              cwd: path.join(repo, "alias"),
              testCommand: "node observe.js",
            }),
        line: 2,
        form: "replace",
        replaceText: `  ${MUTANT_LINE}`,
        isolation: "worktree",
        expect: "fail",
        logDir,
      });

      const runName = fs.readdirSync(logDir).find((n) => n.startsWith("wt-"));
      expect(runName).toBeDefined();
      if (runName === undefined) return;
      const copy = path.join(logDir, runName, "wt");
      const ranIn = throughFile ? copy : path.join(copy, "pkg");
      expect(observations()).toEqual([
        { cwd: ranIn, own: ORIGINAL_LINE, source: ORIGINAL_LINE },
        { cwd: ranIn, own: MUTANT_LINE, source: ORIGINAL_LINE },
      ]);
      expect(result.status).toBe("killed");
      expect(sourceFixture(repo)).toBe(FIXTURE_JS);
      // An untracked link that leaves the copy is still warned about; a
      // tracked one never was.
      expect(
        result.warnings.filter((w) => w.startsWith("untracked symlink alias ")),
      ).toHaveLength(tracked ? 0 : 1);
    },
  );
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
