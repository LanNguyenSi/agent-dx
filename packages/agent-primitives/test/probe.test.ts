import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, afterEach, vi } from "vitest";
import {
  probe,
  probePlan,
  type ProbeOptions,
  type ProbeResult,
} from "../src/probe/index.js";
import {
  installCrashHandlers,
  signalSettleBoundMs,
} from "../src/probe/session.js";
import { UsageError } from "../src/envelope.js";
import { readMarkerFor, writeMarker } from "../src/lock.js";
import { sha256File } from "../src/hash.js";
import { stdioWatchBoundMs } from "../src/exec.js";
import { execCommand } from "../src/exec.js";
import {
  applyPatchForReal,
  computeMutant,
  DEFAULT_GIT_APPLY_TIMEOUT_MS,
  DELETED_FILE_HASH,
  PATCH_MAX_BYTES,
} from "../src/probe/mutant.js";
import { beginInplace } from "../src/probe/isolation.js";
import { renderProbeSummary } from "../src/probe/summary.js";

// Call-through partial mocks: every call runs the real implementation
// unless a test explicitly overrides it (and always restores the
// call-through default before it finishes). This is the only way to
// force a specific exec call to reject, or a specific computeMutant call
// to report a hash that does not match what it actually wrote, without
// relying on filesystem tricks that would also corrupt the very backup
// the restore needs to verify against (`vi.spyOn` cannot be used
// directly on an ESM named export; Vitest throws "Module namespace is
// not configurable").
vi.mock("../src/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/exec.js")>();
  return { ...actual, execCommand: vi.fn(actual.execCommand) };
});
vi.mock("../src/probe/mutant.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/probe/mutant.js")>();
  return {
    ...actual,
    computeMutant: vi.fn(actual.computeMutant),
    applyPatchForReal: vi.fn(actual.applyPatchForReal),
  };
});
vi.mock("../src/probe/isolation.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/probe/isolation.js")>();
  return { ...actual, beginInplace: vi.fn(actual.beginInplace) };
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(__dirname, "..", "dist", "cli.js");
/** The built library entry point, imported by the spawned script the
 * signal test below uses: that script has to be a library caller in a
 * process of its own, not this one. */
const DIST_INDEX = path.join(__dirname, "..", "dist", "index.js");

/** Every path under `dir` whose basename is `name`, recursively. Used to
 * prove a shell payload did NOT run: the payload can only write a
 * relative name (a filename cannot contain a path separator), so the
 * only honest assertion is that the name appears nowhere under the
 * directories the probe ran commands in. */
function findByName(dir: string, name: string): string[] {
  const hits: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) hits.push(...findByName(full, name));
    else if (entry.name === name) hits.push(full);
  }
  return hits;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-primitives-probe-test-"),
  );
  tmpDirs.push(dir);
  return dir;
}

let savedLockDir: string | undefined;
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (savedLockDir === undefined) delete process.env.AGENT_PRIMITIVES_LOCK_DIR;
  else process.env.AGENT_PRIMITIVES_LOCK_DIR = savedLockDir;
  savedLockDir = undefined;
});

/** Every test gets its own lock dir, so a leftover lock/marker from one
 * test can never be observed by another. */
function useLockDir(): string {
  savedLockDir = process.env.AGENT_PRIMITIVES_LOCK_DIR;
  const dir = makeTmpDir();
  process.env.AGENT_PRIMITIVES_LOCK_DIR = dir;
  return dir;
}

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd });
}

/** Same as `git`, but returns stdout -- used to capture a real `git
 * diff` as a test fixture patch, rather than hand-writing a hunk
 * header. */
function gitOutput(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** Runs one assertion with only the hostile global settings this probe
 * must contain: fixture repositories deliberately have no local config
 * override for either setting. */
async function withHostileGitWriteConfig<T>(run: () => Promise<T>): Promise<T> {
  const configPath = path.join(makeTmpDir(), "global.gitconfig");
  fs.writeFileSync(
    configPath,
    ["[core]", "\tautocrlf = true", "[apply]", "\twhitespace = fix", ""].join(
      "\n",
    ),
  );
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = configPath;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  }
}

/** A repo with no local core.autocrlf/apply.whitespace override. The
 * temporary identity is supplied only to the commit process, so the
 * fixture's config cannot mask the hostile global configuration. */
function initHostileGitConfigRepo(): string {
  const repo = makeTmpDir();
  git(repo, ["init", "-q"]);
  fs.writeFileSync(path.join(repo, "fixture.js"), FIXTURE_JS);
  fs.writeFileSync(path.join(repo, "fixture.test.js"), FIXTURE_TEST_JS);
  git(repo, ["add", "-A"]);
  git(repo, [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  return repo;
}

/** Creates a real git diff without checking it out again, so the target
 * bytes are exactly the LF bytes the patch applies against. */
function patchFromWorkingCopy(
  repo: string,
  nextContent: string,
  patchPath: string,
  originalContent = FIXTURE_JS,
): void {
  const target = path.join(repo, "fixture.js");
  fs.writeFileSync(target, nextContent);
  fs.writeFileSync(
    patchPath,
    gitOutput(repo, [
      "-c",
      "diff.noprefix=false",
      "-c",
      "diff.mnemonicPrefix=false",
      "diff",
      "--",
      "fixture.js",
    ]),
  );
  fs.writeFileSync(target, originalContent);
}

// Permission bits mean nothing to root (it bypasses them), so the
// unreadable-patch case below only discriminates as a non-root user.
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

const FIXTURE_JS = [
  "function isPositive(n) {",
  "  return n > 0;",
  "}",
  "function unused(n) {",
  "  return n * 2;",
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

/** A fresh git repo (built in a mkdtemp dir, per the house rule against
 * depending on the checkout itself being a git work tree) with a
 * committed fixture.js and fixture.test.js. */
function initRepo(): { repo: string } {
  const repo = makeTmpDir();
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "test"]);
  // Pin the config the real-`git diff` fixture below depends on
  // (headers with a `a/`/`b/` prefix, LF line endings) against whatever
  // the ambient global git config on the machine running these tests
  // happens to be: measured failures under a global `diff.noprefix =
  // true` (drops the `a/`/`b/` prefix `git apply`/this repo's own
  // fixtures assume) and `core.autocrlf = true` (rewrites LF to CRLF on
  // checkout, so the diff no longer matches what was written).
  git(repo, ["config", "diff.noprefix", "false"]);
  git(repo, ["config", "diff.mnemonicPrefix", "false"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(repo, "fixture.js"), FIXTURE_JS);
  fs.writeFileSync(path.join(repo, "fixture.test.js"), FIXTURE_TEST_JS);
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
  return { repo };
}

/**
 * The invariant every `patch`-form result has to satisfy, whatever the
 * shape of the diff: the line `mutant.line` names is the line
 * `mutant.before` quotes. It is asserted against the target file's own
 * pre-probe content, split on `"\n"` alone (never `/\r?\n/`) so a CRLF
 * file's `\r` stays part of the line on both sides of the comparison,
 * exactly as `probe` itself treats it.
 *
 * This is the class-level guard for the reported line: it holds no
 * matter how the number is arrived at, so it stays a check on the
 * result rather than on any one implementation of it. An off-by-one, a
 * number read out of the patch text instead of the applied file, or a
 * caller's `-n` echoed back over the real one all fail it.
 */
function expectLineQuotesBefore(
  originalContent: string,
  mutant: ProbeResult["mutant"],
): void {
  expect(mutant).toBeDefined();
  if (!mutant) return;
  expect(originalContent.split("\n")[mutant.line - 1]).toBe(mutant.before);
}

/** Writes `content` at `relPath` in `repo` and commits it, so the real
 * `git diff` fixtures below have a committed base to diff against. */
function commitFile(repo: string, relPath: string, content: string): void {
  fs.writeFileSync(path.join(repo, relPath), content);
  git(repo, ["add", "--", relPath]);
  git(repo, [
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    `add ${relPath}`,
  ]);
}

/**
 * A patch produced by git itself rather than hand-written: edits the
 * committed `relPath` to `edited`, captures `git diff` (git's own
 * default 3 lines of context, its function-context hints, its
 * `\ No newline` markers), then restores the working tree so the probe
 * under test sees the original content. Returns the path the diff was
 * written to.
 *
 * Hand-written hunks are what let earlier shapes go untested; every
 * shape below comes out of git so the fixture cannot quietly disagree
 * with what `git apply` will do to it.
 */
function realDiffPatch(repo: string, relPath: string, edited: string): string {
  const abs = path.join(repo, relPath);
  const original = fs.readFileSync(abs, "utf8");
  fs.writeFileSync(abs, edited);
  const diff = gitOutput(repo, ["diff", "--", relPath]);
  git(repo, ["checkout", "--", relPath]);
  expect(fs.readFileSync(abs, "utf8")).toBe(original);
  expect(diff).not.toBe("");
  const patchPath = path.join(makeTmpDir(), "real.patch");
  fs.writeFileSync(patchPath, diff);
  return patchPath;
}

function baseOptions(
  repo: string,
  overrides: Partial<ProbeOptions> = {},
): ProbeOptions {
  return {
    file: "fixture.js",
    line: 2,
    form: "replace",
    replaceText: "  return false;",
    testCommand: "node fixture.test.js",
    isolation: "inplace",
    expect: "fail",
    cwd: repo,
    logDir: makeTmpDir(),
    ...overrides,
  };
}

describe("probe(): killed and survived", () => {
  it("reports killed, exit-class ok, and restored_verified true when the mutant makes the test fail", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const result = await probe(baseOptions(repo));

    expect(result.status).toBe("killed");
    expect(result.mutation_probe?.result).toBe("killed");
    expect(result.mutation_probe?.expectation).toBe("met");
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(result.mutant).toEqual({
      file: path.join(repo, "fixture.js"),
      line: 2,
      before: "  return n > 0;",
      after: "  return false;",
      form: "replace",
    });
    expect(result.mutation_probe?.mutant).toBe(
      `${path.join(repo, "fixture.js")}:2:   return n > 0; ->   return false;`,
    );
    expect(result.baseline?.exitCode).toBe(0);
    expect(result.test?.exitCode).not.toBe(0);
    expect(result.isolation).toEqual({
      mode: "inplace",
      path: null,
      linked: [],
      linkedNamedBy: [],
      syncedTrackedFiles: 0,
      syncedUntrackedFiles: 0,
    });

    const after = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    expect(after).toBe(before);
  });

  it("reports survived when the mutant does not affect the test outcome", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const result = await probe(
      baseOptions(repo, { line: 5, replaceText: "  return n * 3;" }),
    );

    expect(result.status).toBe("survived");
    expect(result.mutation_probe?.result).toBe("survived");
    expect(result.mutation_probe?.expectation).toBe("violated");
    expect(result.test?.exitCode).toBe(0);

    const after = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    expect(after).toBe(before);
  });

  it("--expect pass reports the actual outcome, with expectation violated", async () => {
    useLockDir();
    const { repo } = initRepo();
    // Same mutant as the "killed" case (breaks the test): `result`/
    // `status` report the same actual outcome, `killed`, regardless of
    // `--expect` -- only `mutation_probe.expectation` reflects that this
    // mutant was declared `--expect pass` and broke the test anyway.
    const result = await probe(baseOptions(repo, { expect: "pass" }));
    expect(result.status).toBe("killed");
    expect(result.mutation_probe?.result).toBe("killed");
    expect(result.mutation_probe?.expectation).toBe("violated");
  });

  it("--expect pass, mutant the suite does not catch: survived, expectation met", async () => {
    useLockDir();
    const { repo } = initRepo();
    // Same mutant as the "survived" case above (does not break the
    // test): `result`/`status` still report the actual outcome,
    // `survived`; `--expect pass` wanted exactly that, so the
    // expectation is met.
    const result = await probe(
      baseOptions(repo, {
        line: 5,
        replaceText: "  return n * 3;",
        expect: "pass",
      }),
    );
    expect(result.status).toBe("survived");
    expect(result.mutation_probe?.result).toBe("survived");
    expect(result.mutation_probe?.expectation).toBe("met");
  });
});

describe("probe(): inconclusive branches, hash unchanged afterward", () => {
  it("baseline_failed when the unmutated test already fails", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const result = await probe(baseOptions(repo, { testCommand: "exit 1" }));

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("baseline_failed");
    expect(result.baseline?.exitCode).toBe(1);
    // The one mutant this run would have applied was already computed
    // (the dry run, before the baseline ever started), so both `mutant`
    // and `mutation_probe` are reported for a failing baseline too, the
    // same shape `pre_failed`/`target_changed_during_baseline` already
    // carry: a consumer reading `mutation_probe.result` gets a string
    // ("not_run") for a failing baseline too.
    expectLineQuotesBefore(before, result.mutant);
    expect(result.mutation_probe?.result).toBe("not_run");
    expect(result.mutation_probe?.reason).toBe("baseline_failed");
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(typeof result.mutation_probe?.mutant).toBe("string");
    expect(typeof result.mutation_probe?.verified_applied_via).toBe("string");

    const after = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    expect(after).toBe(before);
  });

  it("baseline_failed with baseline.timedOut: true when --timeout is hit during the (still unmutated) baseline run", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const result = await probe(
      baseOptions(repo, { testCommand: "sleep 5", timeoutMs: 300 }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("baseline_failed");
    expect(result.baseline?.timedOut).toBe(true);
    expect(result.baseline?.exitCode).not.toBe(0);

    const after = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    expect(after).toBe(before);
  }, 10000);

  it("mutant_not_applicable when -M's substring is not on the line", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const result = await probe(
      baseOptions(repo, {
        form: "match",
        replaceText: undefined,
        matchText: "not-on-this-line",
        withText: "x",
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("mutant_not_applicable");

    const after = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    expect(after).toBe(before);
  });

  it("timeout when the mutant test exceeds --timeout", async () => {
    useLockDir();
    const { repo } = initRepo();
    // Sleeps only when the target's own content carries the mutation
    // marker, so the (unmutated) baseline run stays fast and only the
    // mutant run times out.
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "const { execSync } = require('node:child_process');",
        "const content = fs.readFileSync('fixture.js', 'utf8');",
        "if (content.includes('SLOW_MARKER')) { execSync('sleep 5'); }",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "slow test",
    ]);
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const result = await probe(
      baseOptions(repo, {
        replaceText: "  return false; // SLOW_MARKER",
        timeoutMs: 500,
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("timeout");
    expect(result.test?.timedOut).toBe(true);
    // The restore step (5)/(6) still runs before classification even on
    // a timeout, so the file is back to its pre-mutation content.
    expect(result.mutation_probe?.restored_verified).toBe(true);

    const after = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    expect(after).toBe(before);
  }, 15000);

  it("file_outside_root when --file resolves outside the containment root, unless --allow-outside", async () => {
    useLockDir();
    const { repo } = initRepo();
    const outsideDir = makeTmpDir();
    const outsideFile = path.join(outsideDir, "outside.js");
    fs.writeFileSync(outsideFile, "x");

    const result = await probe(
      baseOptions(repo, { file: outsideFile, line: 1, replaceText: "y" }),
    );
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("file_outside_root");
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("x");
  });

  it("probe_in_progress when a second probe targets the same file while the first is still running", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const first = probe(
      baseOptions(repo, { testCommand: "sleep 1 && node fixture.test.js" }),
    );
    // Give the first call a moment to acquire the lock before the second
    // one starts.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = await probe(
      baseOptions(repo, { line: 5, replaceText: "  return n * 3;" }),
    );

    expect(second.status).toBe("inconclusive");
    expect(second.reason).toBe("probe_in_progress");

    const firstResult = await first;
    expect(firstResult.status).toBe("killed");

    const after = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    expect(after).toBe(before);
  }, 15000);
});

/**
 * A repo whose own test command replaces the target with a directory
 * once it observes the mutation, so the baseline run (unmutated) is a
 * no-op and only the restore step (which tries to copy the backup back
 * into that now-directory path) fails. The same fixture the
 * `restore_failed` test above this describe block builds inline;
 * factored out here so the two `restoreFailedRebuildClause` tests below
 * can reuse it without touching that existing test's own body.
 */
function makeRestoreFailedRepo(): { repo: string } {
  const { repo } = initRepo();
  fs.writeFileSync(
    path.join(repo, "fixture.test.js"),
    [
      "const fs = require('node:fs');",
      "const content = fs.readFileSync('fixture.js', 'utf8');",
      "if (content.includes('CORRUPT_MARKER')) {",
      "  fs.rmSync('fixture.js', { force: true });",
      "  fs.mkdirSync('fixture.js');",
      "} else {",
      "  const { isPositive } = require('./fixture.js');",
      "  if (isPositive(5) !== true) process.exit(1);",
      "}",
      "",
    ].join("\n"),
  );
  git(repo, ["add", "-A"]);
  git(repo, [
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "corrupting test",
  ]);
  return { repo };
}

describe("probe(): restore failure is terminal", () => {
  it("restore_failed when the target cannot be restored, exit-class cannot-conclude, warning names the backup path, marker persists", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    // The test command replaces the target with a directory only once it
    // observes the mutation, so the baseline run (unmutated) is a no-op
    // and only the restore step (which tries to copy the backup back
    // into that now-directory path) fails.
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "const content = fs.readFileSync('fixture.js', 'utf8');",
        "if (content.includes('CORRUPT_MARKER')) {",
        "  fs.rmSync('fixture.js', { force: true });",
        "  fs.mkdirSync('fixture.js');",
        "} else {",
        "  const { isPositive } = require('./fixture.js');",
        "  if (isPositive(5) !== true) process.exit(1);",
        "}",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "corrupting test",
    ]);

    const result = await probe(
      baseOptions(repo, { replaceText: "  return false; // CORRUPT_MARKER" }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("restore_failed");
    // `mutation_probe.result` stays within killed|survived|inconclusive;
    // the detail lives in the top-level `reason` above.
    expect(result.mutation_probe?.result).toBe("inconclusive");
    expect(result.mutation_probe?.restored_verified).toBe(false);
    const backupWarning = result.warnings.find((w) =>
      w.includes("backup path"),
    );
    expect(backupWarning).toBeDefined();
    const backupPathMatch = backupWarning?.match(/backup path (\S+)/);
    expect(backupPathMatch).toBeTruthy();
    if (backupPathMatch) {
      expect(fs.existsSync(backupPathMatch[1])).toBe(true);
    }

    // Never a "killed"/"survived" (exit 0/1) verdict.
    expect(["killed", "survived"]).not.toContain(result.status);

    // The marker is left in place for a human, on purpose. Markers are
    // keyed by the resolved realpath, which can differ from the repo's
    // own display path (e.g. macOS's /var -> /private/var), so a test
    // reading a marker back has to key it the same way probe() does.
    const marker = readMarkerFor(
      fs.realpathSync(path.join(repo, "fixture.js")),
    );
    expect(marker).toBeDefined();

    // Cleanup: the lock dir is test-scoped, but the corrupted directory
    // under the repo (a mkdtemp path, not the real checkout) should still
    // be removed before the afterEach rmSync runs into it; rmSync with
    // force+recursive already handles a directory fine, so nothing extra
    // is required here. Referencing lockDir keeps the variable used.
    expect(fs.existsSync(lockDir)).toBe(true);
  });

  it("restore_failed under inplace with --pre appends the rebuild-may-be-stale clause", async () => {
    useLockDir();
    const { repo } = makeRestoreFailedRepo();

    const result = await probe(
      baseOptions(repo, {
        replaceText: "  return false; // CORRUPT_MARKER",
        preCommand: "true",
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("restore_failed");
    const backupWarning = result.warnings.find((w) =>
      w.includes("backup path"),
    );
    expect(backupWarning).toBeDefined();
    // The backup path itself is still cleanly extractable: the clause
    // starts with a space, so `\S+` stops exactly where it always did.
    const backupPathMatch = backupWarning?.match(/backup path (\S+)/);
    expect(backupPathMatch).toBeTruthy();
    if (backupPathMatch) {
      expect(fs.existsSync(backupPathMatch[1])).toBe(true);
    }
    expect(backupWarning).toContain(
      "The working tree's build output may still be built from the mutant",
    );
    expect(backupWarning).toContain("rebuild it by hand before trusting it");
  });

  it("restore_failed with no --pre carries no rebuild-may-be-stale clause", async () => {
    useLockDir();
    const { repo } = makeRestoreFailedRepo();

    const result = await probe(
      baseOptions(repo, { replaceText: "  return false; // CORRUPT_MARKER" }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("restore_failed");
    const backupWarning = result.warnings.find((w) =>
      w.includes("backup path"),
    );
    expect(backupWarning).toBeDefined();
    const backupPathMatch = backupWarning?.match(/backup path (\S+)/);
    expect(backupPathMatch).toBeTruthy();
    // Byte-identical to what this warning read before the clause
    // existed: no --pre means nothing this package built to warn about.
    expect(backupWarning).toBe(
      `restore failed; the original content is preserved at backup path ${backupPathMatch?.[1]}`,
    );
  });

  it("patch-apply-failure site: marker survives when the real git apply fails and the emergency restore also fails", async () => {
    useLockDir();
    const { repo } = initRepo();
    const target = path.join(repo, "fixture.js");
    const fixtureLines = FIXTURE_JS.split("\n");
    const patchPath = path.join(makeTmpDir(), "single-file.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        ` ${fixtureLines[0]}`,
        `-${fixtureLines[1]}`,
        "+  return false;",
        ` ${fixtureLines[2]}`,
      ].join("\n") + "\n",
    );

    const actualMutant = await vi.importActual<
      typeof import("../src/probe/mutant.js")
    >("../src/probe/mutant.js");
    // The real apply against the real target (not the dry run against
    // the scratch copy) is the site under test: corrupting the target
    // exactly as it runs makes the emergency restore it triggers fail
    // too, and a genuine `git apply` of a patch that is not there
    // reports the failure without a hand-built result object.
    vi.mocked(applyPatchForReal).mockImplementationOnce(
      (_patchPath, root, logDir) => {
        fs.rmSync(target, { force: true });
        fs.mkdirSync(target);
        return actualMutant.applyPatchForReal(
          path.join(root, "no-such-file.patch"),
          root,
          logDir,
        );
      },
    );

    const result = await probe(
      baseOptions(repo, { form: "patch", replaceText: undefined, patchPath }),
    );
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("restore_failed");
    expect(result.mutation_probe?.result).toBe("inconclusive");
    expect(result.mutation_probe?.restored_verified).toBe(false);
    const marker = readMarkerFor(fs.realpathSync(target));
    expect(marker).toBeDefined();
  });

  it("hash-mismatch site: marker survives when the post-apply hash check fails and the resulting restore also fails (the backup vanished)", async () => {
    useLockDir();
    const { repo } = initRepo();
    const target = path.join(repo, "fixture.js");

    const actualMutant = await vi.importActual<
      typeof import("../src/probe/mutant.js")
    >("../src/probe/mutant.js");
    const mockComputeMutant = vi.mocked(computeMutant);
    mockComputeMutant.mockImplementationOnce(async (spec, mutantOpts) => {
      const real = await actualMutant.computeMutant(spec, mutantOpts);
      if (!real.applicable) return real;
      // The backup was already taken (and verified) before this call, at
      // a deterministic path this test knows ahead of time; deleting it
      // here simulates it vanishing between being taken and being
      // needed, so the hash-mismatch site's own restore attempt fails
      // cleanly (copyFileSync from a backup that no longer exists).
      const backupPath = path.join(mutantOpts.logDir, "backup-fixture.js");
      fs.rmSync(backupPath, { force: true });
      return { ...real, mutatedHash: "0".repeat(64) };
    });

    try {
      const result = await probe(baseOptions(repo));
      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("restore_failed");
      expect(result.mutation_probe?.result).toBe("inconclusive");
      expect(result.mutation_probe?.restored_verified).toBe(false);
      const marker = readMarkerFor(fs.realpathSync(target));
      expect(marker).toBeDefined();
      // The backup is gone, so the warning must say so rather than
      // claim the original is preserved.
      const missing = result.warnings.find((w) => w.includes("backup path"));
      expect(missing).toMatch(
        /^restore failed; the backup is missing at backup path \S+(?: |$)/,
      );
      expect(missing).not.toContain("preserved");
    } finally {
      mockComputeMutant.mockImplementation(
        (...args: Parameters<typeof computeMutant>) =>
          actualMutant.computeMutant(...args),
      );
    }
  });

  it("mutant-phase pre_failed site: marker survives when --pre fails in the mutant phase and the resulting restore also fails (the backup vanished)", async () => {
    useLockDir();
    const { repo } = initRepo();
    const logDir = makeTmpDir();
    const backupPath = path.join(logDir, "backup-fixture.js");

    const result = await probe(
      baseOptions(repo, {
        logDir,
        replaceText: "  return n > 0 !!! syntax error;",
        preCommand: `node --check fixture.js || { rm -f ${JSON.stringify(backupPath)}; exit 1; }`,
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("restore_failed");
    expect(result.mutation_probe?.result).toBe("inconclusive");
    expect(result.mutation_probe?.restored_verified).toBe(false);
    const marker = readMarkerFor(
      fs.realpathSync(path.join(repo, "fixture.js")),
    );
    expect(marker).toBeDefined();
    const missing = result.warnings.find((w) => w.includes("backup path"));
    expect(missing).toContain(
      `restore failed; the backup is missing at backup path ${backupPath}`,
    );
    expect(missing).not.toContain("preserved");
  });
});

describe("probe(): the target is backed up (and checked) before any mutation, not after", () => {
  it("target_changed_during_baseline when the baseline run itself rewrites the target: aborts before any mutation or marker, leaves the target exactly as the baseline wrote it (not restored)", async () => {
    useLockDir();
    const { repo } = initRepo();
    const target = path.join(repo, "fixture.js");
    const before = fs.readFileSync(target, "utf8");

    // The test command (run for the baseline, unmutated) rewrites the
    // target itself and exits 0, standing in for a formatter or codegen
    // step baked into the test command. A node one-liner, not `printf`
    // (whose escape handling is shell-dialect-dependent).
    const result = await probe(
      baseOptions(repo, {
        testCommand:
          "node -e \"require('fs').writeFileSync('fixture.js', 'REWRITTEN')\"",
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("target_changed_during_baseline");
    // The mutant was already computed (against the true original
    // content) before the baseline ran, so it is still reported.
    expect(result.mutant).toBeDefined();
    // Never restored: the baseline's own write stands, since it was not
    // this probe's mutation to undo.
    expect(fs.readFileSync(target, "utf8")).toBe("REWRITTEN");
    expect(fs.readFileSync(target, "utf8")).not.toBe(before);
    expect(readMarkerFor(fs.realpathSync(target))).toBeUndefined();
    // The mutant was computed before the baseline ran, so this refusal
    // -- past that dry run, same as `baseline_failed`/`pre_failed` --
    // reports `mutation_probe` too, not just `mutant`.
    expect(result.mutation_probe?.result).toBe("not_run");
    expect(result.mutation_probe?.reason).toBe(
      "target_changed_during_baseline",
    );
    expect(result.mutation_probe?.restored_verified).toBe(true);
  });
});

describe("probe(): the backup is verified before anything is mutated", () => {
  it("backup_verification_failed, target untouched and no marker written, when the backup does not match the target's pre-mutation hash", async () => {
    useLockDir();
    const { repo } = initRepo();
    const target = path.join(repo, "fixture.js");
    const before = fs.readFileSync(target, "utf8");

    // Corrupt the backup in the one window that matters: after
    // `beginInplace` has taken it and before `probe` verifies it. Doing
    // it through the call-through mock (rather than racing the real
    // filesystem) is what makes the window deterministic.
    const actualIsolation = await vi.importActual<
      typeof import("../src/probe/isolation.js")
    >("../src/probe/isolation.js");
    const mockBeginInplace = vi.mocked(beginInplace);
    mockBeginInplace.mockImplementationOnce((targetPath, logDir, boundRoot) => {
      const session = actualIsolation.beginInplace(
        targetPath,
        logDir,
        boundRoot,
      );
      fs.writeFileSync(session.backupPath, "truncated backup\n");
      return session;
    });

    try {
      const result = await probe(baseOptions(repo));

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("backup_verification_failed");
      // Nothing was mutated: without a trustworthy backup there is no
      // way back, so the probe refuses before it starts.
      expect(fs.readFileSync(target, "utf8")).toBe(before);
      expect(readMarkerFor(fs.realpathSync(target))).toBeUndefined();
      expect(result.mutant).toBeUndefined();
    } finally {
      mockBeginInplace.mockImplementation(
        (...args: Parameters<typeof beginInplace>) =>
          actualIsolation.beginInplace(...args),
      );
    }
  });
});

describe("probe(): a failing baseline that also rewrote the target", () => {
  it("keeps the backup and names it in a warning instead of discarding it silently", async () => {
    useLockDir();
    const { repo } = initRepo();
    const target = path.join(repo, "fixture.js");
    const originalContent = fs.readFileSync(target, "utf8");
    const logDir = makeTmpDir();

    // A baseline that rewrites the target and then fails: a formatter or
    // codegen step that also reports an error. The pre-baseline content
    // now exists nowhere except in the backup this probe took.
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "fs.writeFileSync('fixture.js', 'rewritten by the baseline\\n');",
        "process.exit(1);",
        "",
      ].join("\n"),
    );

    const result = await probe(baseOptions(repo, { logDir }));

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("baseline_failed");
    // Left exactly as the baseline wrote it: that write was not this
    // probe's own, so it is not this probe's to undo.
    expect(fs.readFileSync(target, "utf8")).toBe("rewritten by the baseline\n");
    // The backup survives and still holds the pre-baseline content...
    const backupPath = path.join(logDir, "backup-fixture.js");
    expect(fs.existsSync(backupPath)).toBe(true);
    expect(fs.readFileSync(backupPath, "utf8")).toBe(originalContent);
    // ...and the caller is told where it is and why it is there.
    expect(
      result.warnings.some(
        (w) => w.includes(backupPath) && w.includes("rewrote the target"),
      ),
    ).toBe(true);
  });

  it("discards the backup for a failing baseline that left the target alone", async () => {
    useLockDir();
    const { repo } = initRepo();
    const logDir = makeTmpDir();

    const result = await probe(
      baseOptions(repo, { logDir, testCommand: "exit 1" }),
    );

    expect(result.reason).toBe("baseline_failed");
    // Nothing to preserve, so no orphaned backup and no warning about one.
    expect(fs.existsSync(path.join(logDir, "backup-fixture.js"))).toBe(false);
    expect(result.warnings.some((w) => w.includes("rewrote the target"))).toBe(
      false,
    );
  });
});

describe("probe(): SIGKILL-left marker is recovered by the next invocation", () => {
  it("recovers a marker whose recorded pid is dead and whose mutated hash matches the current file, then proceeds with the requested probe", async () => {
    useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    // Markers are keyed by the resolved realpath, which can differ from
    // the repo's own display path (e.g. macOS's /var -> /private/var):
    // a test simulating a leftover marker has to key it exactly as a
    // real probe() run would.
    const markerKey = fs.realpathSync(absFile);
    const originalContent = fs.readFileSync(absFile, "utf8");
    const preHash = await sha256File(absFile);

    // Simulate exactly what a SIGKILL mid-mutation leaves behind: the
    // file already mutated on disk, a backup holding the original, and a
    // marker naming both plus the pid of a process that is now dead.
    const backupDir = makeTmpDir();
    const backupPath = path.join(backupDir, "backup-fixture.js");
    fs.writeFileSync(backupPath, originalContent);
    const mutatedContent = originalContent.replace(
      "return n > 0;",
      "return false; // left-by-sigkill",
    );
    fs.writeFileSync(absFile, mutatedContent);
    const mutatedHash = await sha256File(absFile);

    const deadPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
    if (!deadPid) throw new Error("failed to obtain a dead pid for the test");

    writeMarker(markerKey, {
      targetPath: absFile,
      backupPath,
      preHash,
      mutatedHash,
      pid: deadPid,
      timestamp: new Date().toISOString(),
    });

    const result = await probe(
      baseOptions(repo, { line: 5, replaceText: "  return n * 3;" }),
    );

    expect(result.warnings).toContain("recovered_stale_probe");
    // The recovery restores the original before the requested probe's
    // own (separate) mutation runs, and that mutation is itself restored
    // by the normal flow, so the file ends up back at its true original.
    expect(result.status).toBe("survived");
    expect(fs.readFileSync(absFile, "utf8")).toBe(originalContent);
    expect(readMarkerFor(markerKey)).toBeUndefined();
  });

  it("recovers a marker left by a SIGKILL mid-deletion: the target is genuinely absent, its marker's mutatedHash is DELETED_FILE_HASH, and the backup matches preHash", async () => {
    useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const markerKey = fs.realpathSync(absFile);
    const originalContent = fs.readFileSync(absFile, "utf8");
    const preHash = await sha256File(absFile);

    // Simulate exactly what a SIGKILL between the real `git apply`
    // deletion and the marker's own removal leaves behind: the target
    // genuinely gone (not merely mutated), a backup holding the
    // original, and a marker whose `mutatedHash` is the sentinel a
    // deletion mutant always records rather than a real content hash.
    const backupDir = makeTmpDir();
    const backupPath = path.join(backupDir, "backup-fixture.js");
    fs.writeFileSync(backupPath, originalContent);
    fs.rmSync(absFile);
    expect(fs.existsSync(absFile)).toBe(false);

    const deadPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
    if (!deadPid) throw new Error("failed to obtain a dead pid for the test");

    writeMarker(markerKey, {
      targetPath: absFile,
      backupPath,
      preHash,
      mutatedHash: DELETED_FILE_HASH,
      pid: deadPid,
      timestamp: new Date().toISOString(),
    });

    const result = await probe(
      baseOptions(repo, { line: 5, replaceText: "  return n * 3;" }),
    );

    expect(result.warnings).toContain("recovered_stale_probe");
    // The recovery recreates the file from the backup before the
    // requested probe's own (separate) mutation runs, and that mutation
    // is itself restored by the normal flow, so the file ends up back
    // at its true original.
    expect(result.status).toBe("survived");
    expect(fs.existsSync(absFile)).toBe(true);
    expect(fs.readFileSync(absFile, "utf8")).toBe(originalContent);
    expect(readMarkerFor(markerKey)).toBeUndefined();
  });

  it("refuses a SIGKILL-deletion marker whose backup does not hash to the recorded pre-mutation hash: the target stays deleted, the marker stays, and nothing is written over either", async () => {
    useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const markerKey = fs.realpathSync(absFile);
    const preHash = await sha256File(absFile);

    // The same SIGKILL-mid-deletion shape as the test above, except the
    // backup is not this target's pre-mutation content (truncated,
    // half-written, or some other run's). Recreating the file from it
    // would silently put content on disk that was never there, under a
    // path whose only other copy is already gone.
    const backupDir = makeTmpDir();
    const backupPath = path.join(backupDir, "backup-fixture.js");
    fs.writeFileSync(backupPath, "not this target's pre-mutation content\n");
    fs.rmSync(absFile);
    expect(fs.existsSync(absFile)).toBe(false);

    const deadPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
    if (!deadPid) throw new Error("failed to obtain a dead pid for the test");

    writeMarker(markerKey, {
      targetPath: absFile,
      backupPath,
      preHash,
      mutatedHash: DELETED_FILE_HASH,
      pid: deadPid,
      timestamp: new Date().toISOString(),
    });

    const result = await probe(
      baseOptions(repo, { line: 5, replaceText: "  return n * 3;" }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("stale_probe_marker");
    expect(
      result.warnings.some(
        (w) =>
          w.includes("does not match the pre-mutation hash") &&
          w.includes("the target was left deleted") &&
          w.includes(backupPath),
      ),
    ).toBe(true);
    expect(result.warnings).not.toContain("recovered_stale_probe");
    // Neither side was touched: the target is still absent (never
    // written from an untrusted backup), and the marker is still there
    // for a human, or for a later invocation with a good backup.
    expect(fs.existsSync(absFile)).toBe(false);
    expect(readMarkerFor(markerKey)).toBeDefined();
    expect(fs.readFileSync(backupPath, "utf8")).toBe(
      "not this target's pre-mutation content\n",
    );
  });

  it("recovers a marker whose recorded pid is alive (a live foreign process), since under the lock every marker is treated as an unfinished probe regardless of pid", async () => {
    useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const markerKey = fs.realpathSync(absFile);
    const originalContent = fs.readFileSync(absFile, "utf8");
    const preHash = await sha256File(absFile);

    const backupDir = makeTmpDir();
    const backupPath = path.join(backupDir, "backup-fixture.js");
    fs.writeFileSync(backupPath, originalContent);
    const mutatedContent = originalContent.replace(
      "return n > 0;",
      "return false; // left-behind",
    );
    fs.writeFileSync(absFile, mutatedContent);
    const mutatedHash = await sha256File(absFile);

    // This process's own pid: genuinely alive, standing in for "a
    // foreign process that happens to still be running". The lock
    // already excludes a second live probe on this target, so the
    // marker's own pid must not gate recovery.
    writeMarker(markerKey, {
      targetPath: absFile,
      backupPath,
      preHash,
      mutatedHash,
      pid: process.pid,
      timestamp: new Date().toISOString(),
    });

    const result = await probe(
      baseOptions(repo, { line: 5, replaceText: "  return n * 3;" }),
    );

    expect(result.warnings).toContain("recovered_stale_probe");
    expect(result.status).toBe("survived");
    expect(fs.readFileSync(absFile, "utf8")).toBe(originalContent);
    expect(readMarkerFor(markerKey)).toBeUndefined();
  });

  it("clears a marker whose target already matches its recorded pre-mutation hash, with a warning, and proceeds", async () => {
    useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const markerKey = fs.realpathSync(absFile);
    const originalContent = fs.readFileSync(absFile, "utf8");
    const preHash = await sha256File(absFile);

    const backupDir = makeTmpDir();
    const backupPath = path.join(backupDir, "backup-fixture.js");
    fs.writeFileSync(backupPath, originalContent);

    // The target is already back at its pre-mutation content (e.g. a
    // previous probe restored successfully but crashed before removing
    // its own marker): mutatedHash matches nothing on disk, but preHash
    // does.
    writeMarker(markerKey, {
      targetPath: absFile,
      backupPath,
      preHash,
      mutatedHash: "f".repeat(64),
      pid: process.pid,
      timestamp: new Date().toISOString(),
    });

    const result = await probe(baseOptions(repo));

    expect(result.warnings.some((w) => w.includes("already matched"))).toBe(
      true,
    );
    expect(result.status).toBe("killed");
    expect(readMarkerFor(markerKey)).toBeUndefined();
    expect(fs.readFileSync(absFile, "utf8")).toBe(originalContent);
  });

  it("refuses with stale_probe_marker when the marker's dead-pid content matches neither the pre nor the mutated hash", async () => {
    useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const markerKey = fs.realpathSync(absFile);
    const originalContent = fs.readFileSync(absFile, "utf8");

    const backupDir = makeTmpDir();
    const backupPath = path.join(backupDir, "backup-fixture.js");
    fs.writeFileSync(backupPath, originalContent);

    // Foreign content: neither the recorded pre-hash nor the recorded
    // "mutated" hash matches what is actually on disk right now.
    fs.writeFileSync(
      absFile,
      "totally unrelated content, not what was mutated\n",
    );

    const deadPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
    if (!deadPid) throw new Error("failed to obtain a dead pid for the test");

    writeMarker(markerKey, {
      targetPath: absFile,
      backupPath,
      preHash: "a".repeat(64),
      mutatedHash: "b".repeat(64),
      pid: deadPid,
      timestamp: new Date().toISOString(),
    });

    const result = await probe(baseOptions(repo));

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("stale_probe_marker");
    // Refused: nothing is touched, the marker stays exactly as it was.
    expect(readMarkerFor(markerKey)).toBeDefined();
  });

  it("stale_probe_marker naming the missing backup and the marker file (not a generic restore failure) when the marker's backup file is gone", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const markerKey = fs.realpathSync(absFile);
    const originalContent = fs.readFileSync(absFile, "utf8");
    const preHash = await sha256File(absFile);

    // Never created on disk: simulates a backup that did not survive.
    const missingBackupPath = path.join(makeTmpDir(), "backup-fixture.js-gone");
    const mutatedContent = originalContent.replace(
      "return n > 0;",
      "return false; // left-behind",
    );
    fs.writeFileSync(absFile, mutatedContent);
    const mutatedHash = await sha256File(absFile);

    const deadPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
    if (!deadPid) throw new Error("failed to obtain a dead pid for the test");

    writeMarker(markerKey, {
      targetPath: absFile,
      backupPath: missingBackupPath,
      preHash,
      mutatedHash,
      pid: deadPid,
      timestamp: new Date().toISOString(),
    });

    const result = await probe(baseOptions(repo));

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("stale_probe_marker");
    expect(
      result.warnings.some(
        (w) => w.includes(missingBackupPath) && w.includes("missing"),
      ),
    ).toBe(true);
    expect(result.warnings.some((w) => w.includes(`${lockDir}`))).toBe(true);
    // Refused, not silently recovered or mutated further.
    expect(fs.readFileSync(absFile, "utf8")).toBe(mutatedContent);
    expect(readMarkerFor(markerKey)).toBeDefined();
  });

  it("refuses with stale_probe_marker and leaves the target's mutated content in place when the recorded backup does not match the marker's pre-mutation hash", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const markerKey = fs.realpathSync(absFile);
    const originalContent = fs.readFileSync(absFile, "utf8");
    const preHash = await sha256File(absFile);

    // A backup that exists but holds neither the recorded pre-mutation
    // content nor anything else this target ever had: truncated by the
    // crash that left the marker, half-written, or simply the wrong
    // file. Copying it over the target would destroy the only remaining
    // copy of the mutated content, and the mutated content is what a
    // human needs in order to understand what the killed probe did.
    const corruptBackup = path.join(makeTmpDir(), "backup-fixture.js");
    fs.writeFileSync(corruptBackup, "corrupt: not this target's content\n");

    const mutatedContent = originalContent.replace(
      "return n > 0;",
      "return false; // left-by-sigkill",
    );
    fs.writeFileSync(absFile, mutatedContent);
    const mutatedHash = await sha256File(absFile);

    const deadPid = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
    if (!deadPid) throw new Error("failed to obtain a dead pid for the test");

    writeMarker(markerKey, {
      targetPath: absFile,
      backupPath: corruptBackup,
      preHash,
      mutatedHash,
      pid: deadPid,
      timestamp: new Date().toISOString(),
    });

    const result = await probe(baseOptions(repo));

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("stale_probe_marker");
    // The load-bearing assertion: the target still holds exactly the
    // mutated content, so the corrupt backup was never written over it.
    expect(fs.readFileSync(absFile, "utf8")).toBe(mutatedContent);
    expect(result.warnings.some((w) => w.includes(corruptBackup))).toBe(true);
    // The marker file itself is named, since clearing this needs a human.
    expect(result.warnings.some((w) => w.includes(lockDir))).toBe(true);
    expect(readMarkerFor(markerKey)).toBeDefined();
  });
});

describe("probe(): restore on SIGTERM", () => {
  it("a SIGTERM sent to a child probe process during a slow mutant test run still restores the target, leaves no marker, and kills the in-flight test child instead of leaving it running", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const before = fs.readFileSync(absFile, "utf8");
    const heartbeat = path.join(repo, "heartbeat.txt");

    // The baseline (unmutated) finishes instantly; only once the test
    // observes the mutation does it spawn a worker of its own and keep
    // running for up to 10s (self-terminating so a test that never gets
    // SIGTERM would not hang the suite). The worker is a GRANDCHILD of
    // the probe process: it inherits the test command's stdout and
    // stderr, so a signal that reaches only the direct child leaves it
    // running and holding those pipes. It writes a heartbeat file every
    // 100ms; a still-running worker keeps incrementing it, a killed one
    // does not, and that is the actual proof the whole process group is
    // gone rather than a guess about process trees under `sh -c`.
    fs.writeFileSync(
      path.join(repo, "heartbeat-worker.js"),
      [
        "const fs = require('node:fs');",
        "let n = 0;",
        "const tick = () => {",
        "  n += 1;",
        "  fs.writeFileSync('heartbeat.txt', String(n));",
        "};",
        "tick();",
        "const id = setInterval(tick, 100);",
        "setTimeout(() => { clearInterval(id); process.exit(0); }, 10000);",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const content = fs.readFileSync('fixture.js', 'utf8');",
        "if (content.includes('SLOW_MARKER')) {",
        "  spawn(process.execPath, ['heartbeat-worker.js'], {",
        "    stdio: 'inherit',",
        "  });",
        "  setTimeout(() => { process.exit(0); }, 10000);",
        "} else { process.exit(0); }",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "heartbeat test",
    ]);

    const child = spawn(
      "node",
      [
        CLI_PATH,
        "probe",
        "--file",
        "fixture.js",
        "-n",
        "2",
        "-r",
        "  return false; // SLOW_MARKER",
        "-t",
        "node fixture.test.js",
        "-i",
        "inplace",
      ],
      {
        cwd: repo,
        env: { ...process.env, AGENT_PRIMITIVES_LOCK_DIR: lockDir },
        stdio: "ignore",
      },
    );

    // Readiness signal: wait for the heartbeat file to actually appear,
    // meaning the mutant-phase test is running (not merely scheduled),
    // instead of guessing at a fixed baseline duration.
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(heartbeat)) {
      if (Date.now() > deadline) {
        throw new Error("heartbeat.txt never appeared before the deadline");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // One more tick so there is a non-zero count to compare against.
    await new Promise((resolve) => setTimeout(resolve, 150));

    child.kill("SIGTERM");
    await new Promise<void>((resolve) => child.on("exit", () => resolve()));

    const after = fs.readFileSync(absFile, "utf8");
    expect(after).toBe(before);
    expect(readMarkerFor(fs.realpathSync(absFile))).toBeUndefined();
    expect(fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock"))).toEqual(
      [],
    );

    // The actual descendant-is-gone proof: the grandchild worker's
    // heartbeat must have stopped incrementing once the probe process
    // exited. A worker that only lost its parent keeps counting.
    const countAtExit = fs.readFileSync(heartbeat, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 600));
    const countAfterSettling = fs.readFileSync(heartbeat, "utf8");
    expect(countAfterSettling).toBe(countAtExit);
  }, 20000);
});

describe("probe(): restore in the pipeline's finally", () => {
  it("restores via the pipeline's finally and leaves the target hash equal to the pre-mutation hash when the mutant-phase exec call rejects", async () => {
    useLockDir();
    const { repo } = initRepo();
    const target = path.join(repo, "fixture.js");
    const before = fs.readFileSync(target, "utf8");
    const preHash = await sha256File(target);

    const actualExec =
      await vi.importActual<typeof import("../src/exec.js")>("../src/exec.js");
    const mockExec = vi.mocked(execCommand);
    let callCount = 0;
    mockExec.mockImplementation((...args: Parameters<typeof execCommand>) => {
      callCount += 1;
      // Call 1 is the baseline test (must succeed for the pipeline to
      // reach the mutant phase at all); call 2 is the mutant-phase test,
      // forced to reject the way a genuine exec-level failure would
      // (e.g. a log dir that turned out to be a file).
      if (callCount === 2) {
        return Promise.reject(
          new Error(
            "forced rejection: simulated exec failure during the mutant-phase run",
          ),
        );
      }
      return actualExec.execCommand(...args);
    });

    try {
      await expect(probe(baseOptions(repo))).rejects.toThrow(
        /forced rejection/,
      );
      expect(fs.readFileSync(target, "utf8")).toBe(before);
      expect(await sha256File(target)).toBe(preHash);
      expect(readMarkerFor(fs.realpathSync(target))).toBeUndefined();
    } finally {
      mockExec.mockImplementation((...args: Parameters<typeof execCommand>) =>
        actualExec.execCommand(...args),
      );
    }
  });

  it.each([
    { backupGone: false, expected: "the original content is preserved" },
    { backupGone: true, expected: "the backup is missing" },
  ])(
    "resolves inconclusive/restore_failed (never rejects) and leaves the marker in place when the finally's own emergency restore also fails (backup gone: $backupGone)",
    async ({ backupGone, expected }) => {
      useLockDir();
      const { repo } = initRepo();
      const target = path.join(repo, "fixture.js");
      const logDir = makeTmpDir();
      const backupPath = path.join(logDir, "backup-fixture.js");

      const actualExec =
        await vi.importActual<typeof import("../src/exec.js")>(
          "../src/exec.js",
        );
      const mockExec = vi.mocked(execCommand);
      let callCount = 0;
      mockExec.mockImplementation((...args: Parameters<typeof execCommand>) => {
        callCount += 1;
        // Same forced rejection as above, but this time the target is
        // also corrupted (turned into a directory) right before the
        // rejection, so the finally's own emergency restore fails too.
        if (callCount === 2) {
          fs.rmSync(target, { force: true });
          fs.mkdirSync(target);
          if (backupGone) fs.rmSync(backupPath, { force: true });
          return Promise.reject(
            new Error(
              "forced rejection: simulated exec failure during the mutant-phase run",
            ),
          );
        }
        return actualExec.execCommand(...args);
      });

      try {
        const result = await probe(baseOptions(repo, { logDir }));
        expect(result.status).toBe("inconclusive");
        expect(result.reason).toBe("restore_failed");
        expect(
          result.warnings.some((w) => w.includes("forced rejection")),
        ).toBe(true);
        const emergency = result.warnings.find((w) =>
          w.includes("restore failed after an unexpected error"),
        );
        expect(emergency).toContain(`; ${expected}`);
        expect(emergency).toMatch(/backup path \S+(?: |$)/);
        if (backupGone) expect(emergency).not.toContain("preserved");
        const marker = readMarkerFor(fs.realpathSync(target));
        expect(marker).toBeDefined();
      } finally {
        mockExec.mockImplementation((...args: Parameters<typeof execCommand>) =>
          actualExec.execCommand(...args),
        );
      }
    },
  );
});

describe("probe(): --pre/-t run in the invocation cwd, not the containment root", () => {
  it("a probe from a subdirectory of a monorepo with -t 'npm test' picks up that subdirectory's own test script and yields killed", async () => {
    useLockDir();
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    // The root package's own "test" script is deliberately mutation-blind
    // (always exits 0): if the probe wrongly runs commands from the
    // containment root instead of the invocation cwd, `npm test` picks
    // up THIS script instead of the subpackage's own, and the mutant
    // looks "survived" no matter what it does.
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({
        name: "root",
        version: "1.0.0",
        scripts: { test: 'node -e "process.exit(0)"' },
      }),
    );
    const subDir = path.join(repo, "packages", "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, "package.json"),
      JSON.stringify({
        name: "sub",
        version: "1.0.0",
        scripts: { test: "node fixture.test.js" },
      }),
    );
    fs.writeFileSync(path.join(subDir, "fixture.js"), FIXTURE_JS);
    fs.writeFileSync(path.join(subDir, "fixture.test.js"), FIXTURE_TEST_JS);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    const before = fs.readFileSync(path.join(subDir, "fixture.js"), "utf8");

    const result = await probe(
      baseOptions(subDir, { testCommand: "npm test" }),
    );

    expect(result.status).toBe("killed");
    expect(fs.readFileSync(path.join(subDir, "fixture.js"), "utf8")).toBe(
      before,
    );
  }, 30000);
});

describe("probe(): --env reaches the baseline and the mutant run alike", () => {
  it("a test command reading process.env sees the --env override on both the baseline and the mutant run", async () => {
    useLockDir();
    const { repo } = initRepo();
    const testCommand =
      "node -e \"process.exit(process.env.PROBE_MARKER === '1' ? 0 : 1)\"";

    const result = await probe(
      baseOptions(repo, {
        testCommand,
        env: { PROBE_MARKER: "1" },
      }),
    );

    // The test command never reads the mutated file, only PROBE_MARKER,
    // so a real verdict (rather than an inconclusive baseline_failed)
    // is itself proof the baseline saw the override; "survived" is the
    // correct verdict for a mutant this command cannot react to.
    expect(result.status).toBe("survived");
    expect(result.test?.env).toEqual({ PROBE_MARKER: "1" });
  });

  it("without --env the same command fails the baseline (the variable it checks is unset)", async () => {
    useLockDir();
    const { repo } = initRepo();
    const testCommand =
      "node -e \"process.exit(process.env.PROBE_MARKER === '1' ? 0 : 1)\"";

    const result = await probe(baseOptions(repo, { testCommand }));

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("baseline_failed");
    expect(result.test).toBeUndefined();
  });
});

describe("probe(): the environment of the --pre/-t commands", () => {
  afterEach(() => vi.unstubAllEnvs());

  /** Appends the whole environment the command got, one line per run. */
  function recordEnvCommand(file: string): string {
    return `node -e "require('node:fs').appendFileSync(process.argv[1], JSON.stringify(process.env) + '\\n')" ${JSON.stringify(file)}`;
  }

  /** One probe whose test command records its environment; returns the
   * named variables as each of its two runs (baseline, mutant) saw them. */
  async function seenByTheCommand(
    repo: string,
    names: string[],
    env?: Record<string, string>,
  ): Promise<Record<string, string | undefined>[]> {
    useLockDir();
    const record = path.join(makeTmpDir(), "env.jsonl");
    await probe(
      baseOptions(repo, {
        testCommand: recordEnvCommand(record),
        ...(env !== undefined ? { env } : {}),
      }),
    );
    return fs
      .readFileSync(record, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const seen = JSON.parse(line) as Record<string, string>;
        return Object.fromEntries(names.map((name) => [name, seen[name]]));
      });
  }

  it("drops the variables that point git elsewhere and keeps the caller's other ones", async () => {
    const dropped = [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_NAMESPACE",
      "GIT_PREFIX",
      "GIT_REF_STORAGE_FORMAT",
      "GIT_REFERENCE_BACKEND",
      "GIT_QUARANTINE_PATH",
    ];
    const kept = {
      GIT_AUTHOR_NAME: "author",
      GIT_COMMITTER_EMAIL: "committer@example.com",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_PARAMETERS: "'probe.other=1'",
      GIT_CONFIG_KEY_0: "probe.marker",
      GIT_CONFIG_VALUE_0: "1",
      GIT_CEILING_DIRECTORIES: "/nowhere",
      GIT_SSH_COMMAND: "false",
      GIT_ASKPASS: "false",
      GIT_TRACE: "0",
      GIT_GLOB_PATHSPECS: "0",
      GIT_NOGLOB_PATHSPECS: "0",
      GIT_ICASE_PATHSPECS: "0",
      GIT_LITERAL_PATHSPECS: "1",
    };
    // Before the stubs, which would send this helper's own git astray.
    const { repo } = initRepo();
    for (const name of dropped) vi.stubEnv(name, "/nowhere/elsewhere");
    for (const [name, value] of Object.entries(kept)) vi.stubEnv(name, value);
    // Unset by the caller, so it stays unset.
    vi.stubEnv("GIT_TERMINAL_PROMPT", undefined);

    const runs = await seenByTheCommand(repo, [
      ...dropped,
      ...Object.keys(kept),
      "GIT_TERMINAL_PROMPT",
    ]);

    const expected = {
      ...Object.fromEntries(dropped.map((name) => [name, undefined])),
      ...kept,
      GIT_TERMINAL_PROMPT: undefined,
    };
    expect(runs).toEqual([expected, expected]);
  });

  it("applies --env afterwards, so it wins over the drop and over the caller's value", async () => {
    const rows = [
      // a dropped name the caller has too
      { name: "GIT_DIR", ambient: "/ambient", flag: "/flag", seen: "/flag" },
      // a dropped name only --env has
      {
        name: "GIT_WORK_TREE",
        ambient: undefined,
        flag: "/flag",
        seen: "/flag",
      },
      {
        name: "GIT_QUARANTINE_PATH",
        ambient: "/ambient",
        flag: "/flag",
        seen: "/flag",
      },
      // a kept name both have
      {
        name: "GIT_AUTHOR_NAME",
        ambient: "ambient",
        flag: "flag",
        seen: "flag",
      },
      // a dropped name --env does not mention
      {
        name: "GIT_INDEX_FILE",
        ambient: "/ambient",
        flag: undefined,
        seen: undefined,
      },
    ];
    const { repo } = initRepo();
    for (const row of rows) vi.stubEnv(row.name, row.ambient);

    const runs = await seenByTheCommand(
      repo,
      rows.map((row) => row.name),
      Object.fromEntries(
        rows.flatMap((row) =>
          row.flag !== undefined ? [[row.name, row.flag]] : [],
        ),
      ),
    );

    const expected = Object.fromEntries(
      rows.map((row) => [row.name, row.seen]),
    );
    expect(runs).toEqual([expected, expected]);
  });

  it.each([
    {
      name: "a JavaScript target",
      file: "fixture.js",
      line: 2,
      replaceText: "  return false;",
      pycache: "none",
    },
    {
      // A Python target gives every run its own bytecode cache directory,
      // which builds the environment of the run a second time.
      name: "a Python target",
      file: "fixture.py",
      line: 1,
      replaceText: "value = 2",
      pycache: "isolated",
    },
  ])(
    "is the same for every baseline, mutant run, further plan command and the final rebuild ($name)",
    async ({ file, line, replaceText, pycache }) => {
      useLockDir();
      const { repo } = initRepo();
      commitFile(repo, "fixture.py", "value = 1\n");
      const record = path.join(makeTmpDir(), "runs.log");
      const note = (who: string): string =>
        `echo "${who} \${GIT_DIR-unset} \${PYTHONPYCACHEPREFIX:-none}" >> ${JSON.stringify(record)}`;
      const mutant = { file, line, form: "replace" as const, replaceText };
      vi.stubEnv("GIT_DIR", "/nowhere/.git");
      vi.stubEnv("PYTHONPYCACHEPREFIX", undefined);

      await probePlan({
        mutants: [mutant, { ...mutant, testCommand: note("own") }],
        testCommand: note("test"),
        preCommand: note("pre"),
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
      });

      const runs = fs
        .readFileSync(record, "utf8")
        .trim()
        .split("\n")
        .map((entry) => entry.replace(/ \/[^ ]*$/, " isolated"));
      expect(runs).toEqual(
        [
          // the two baselines
          "pre",
          "test",
          "pre",
          "own",
          // the two mutant runs
          "pre",
          "test",
          "pre",
          "own",
          // the rebuild after the last restore
          "pre",
        ].map((who) => `${who} unset ${pycache}`),
      );
    },
  );
});

describe("probe(): a non-zero --pre is pre_failed, never a verdict", () => {
  it("pre_failed when --pre fails specifically in the mutant phase (a rebuild refusing to build broken output)", async () => {
    useLockDir();
    const { repo } = initRepo();
    const target = path.join(repo, "fixture.js");
    const before = fs.readFileSync(target, "utf8");

    const result = await probe(
      baseOptions(repo, {
        // Syntactically invalid: stands in for "the mutation broke the
        // build" -- `--pre`'s syntax check (a stand-in for a rebuild)
        // passes against the unmutated baseline and fails against this.
        replaceText: "  return n > 0 !!! syntax error;",
        preCommand: "node --check fixture.js",
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("pre_failed");
    expect(["killed", "survived"]).not.toContain(result.status);
    expect(
      result.warnings.some((w) => w.includes("the mutant does not build")),
    ).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe(before);
  });

  it("pre_failed during the baseline run when --pre already fails unmutated", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const result = await probe(baseOptions(repo, { preCommand: "exit 1" }));

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("pre_failed");
    expect(result.baseline).toBeUndefined();
    expect(
      result.warnings.some((w) => w.includes("the mutant does not build")),
    ).toBe(false);
    // Today's baseline-side wording, pinned: the mutant-side prose is
    // what changes, this one stays a plain exit-code report.
    expect(JSON.stringify(result)).toContain(
      "--pre exited 1 during the baseline run",
    );
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
    // Same fact `baseline_failed` already reports (the dry run computes
    // the mutant before the baseline's own `--pre` ever runs): a
    // `--pre` failure here is a refusal past that dry run too, so
    // `mutation_probe` is not left out of this envelope shape either.
    expect(result.mutation_probe?.result).toBe("not_run");
    expect(result.mutation_probe?.reason).toBe("pre_failed");
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(typeof result.mutation_probe?.mutant).toBe("string");
    expect(typeof result.mutation_probe?.verified_applied_via).toBe("string");
  });

  it("a --pre killed by a signal is named as terminated, never as `--pre exited null`", async () => {
    useLockDir();
    const { repo } = initRepo();

    // `kill -9 -$$` from the `sh -c` wrapper reaches the run's own
    // process group, so `--pre` reports no exit code at all. `--pre`
    // fails on any non-zero status and `null` is not `0`, so this
    // refuses `pre_failed` the same as a red `--pre` does; only the
    // prose differs, since "exited null" reads as if `null` were a
    // status the command chose. `--pre` carries no `timedOut` field of
    // its own in the envelope, so the warning is the only place a
    // reader can tell a killed `--pre` from a red one.
    const result = await probe(
      baseOptions(repo, { preCommand: "kill -9 -$$" }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("pre_failed");
    expect(
      result.warnings.some((w) =>
        /--pre was terminated by a signal during the baseline run, no exit code was reported/.test(
          w,
        ),
      ),
    ).toBe(true);
    expect(result.warnings.some((w) => w.includes("--pre exited null"))).toBe(
      false,
    );
  }, 20000);

  it("a MUTANT-side --pre that is only signal-killed once the mutant is applied is named as terminated during the mutant run, never as `--pre exited null`", async () => {
    useLockDir();
    const { repo } = initRepo();

    // `--pre` here stands in for a rebuild/lint step that reads the
    // target file back: harmless against the unmutated baseline
    // (`grep` finds nothing, `|| true` keeps the command green), but
    // once the mutant's default replacement (`  return false;`) has
    // landed on disk, the same `--pre` run kills its own process group
    // before ever reporting an exit code of its own. Distinct from the
    // baseline-side signal-killed test above: this one exercises
    // `step.ts`'s own `--pre` no-verdict prose, never reached by a
    // `--pre` that only ever runs against the baseline.
    const result = await probe(
      baseOptions(repo, {
        preCommand: 'grep -q "return false" fixture.js && kill -9 -$$ || true',
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("pre_failed");
    expect(
      result.warnings.some((w) =>
        /--pre was terminated by a signal during the mutant run, no exit code was reported/.test(
          w,
        ),
      ),
    ).toBe(true);
    expect(result.warnings.some((w) => w.includes("--pre exited null"))).toBe(
      false,
    );
  }, 20000);

  it("a BASELINE-side --pre that times out reports `--pre timed out`, never `--pre exited null`", async () => {
    useLockDir();
    const { repo } = initRepo();

    // `--pre` itself is what hits `--timeout` here, before the baseline
    // test command ever runs: distinct from the signal-killed case
    // above (`timedOut: true` vs. `timedOut: false`, this package's own
    // bound firing rather than a kill from outside it), and from every
    // other `--pre timed out` test in this file, which all exercise the
    // TEST command timing out, not `--pre` itself.
    const result = await probe(
      baseOptions(repo, { preCommand: "sleep 5", timeoutMs: 300 }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("pre_failed");
    expect(
      result.warnings.some((w) =>
        /--pre timed out during the baseline run, no exit code was reported/.test(
          w,
        ),
      ),
    ).toBe(true);
    expect(result.warnings.some((w) => w.includes("--pre exited null"))).toBe(
      false,
    );
  }, 10000);

  it("a mutant that breaks a strict TypeScript build (noUnusedLocals) says the mutant does not build and shows the compiler error", async () => {
    useLockDir();
    const { repo } = initRepo();
    // `limit` is read on the baseline, so `--pre` passes there; the
    // mutant's `return true;` drops the only use of it, and tsc's
    // TS6133 reports through a non-zero exit on the mutant alone.
    const original = `export function f(n: number): boolean {
  const limit = 0;
  return n > limit;
}
`;
    fs.writeFileSync(path.join(repo, "fixture.ts"), original);
    git(repo, ["add", "fixture.ts"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "ts"]);

    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    const result = await probe(
      baseOptions(repo, {
        file: "fixture.ts",
        line: 3,
        replaceText: "  return true;",
        preCommand: `node ${JSON.stringify(tsc)} --noEmit --strict --noUnusedLocals fixture.ts`,
        testCommand: "node -e 0",
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("pre_failed");
    expect(
      result.warnings.some((w) => w.includes("the mutant does not build")),
    ).toBe(true);
    expect(result.warnings.some((w) => w.includes("TS6133"))).toBe(true);
    // Short output, nothing was truncated, so the head is the useful part.
    expect(
      result.warnings.some((w) =>
        w.includes("first lines of the --pre output"),
      ),
    ).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.ts"), "utf8")).toBe(
      original,
    );
  }, 60000);

  // Both streams: compilers write the flood and the error to stderr as
  // often as to stdout, and each half of the truncation check is pinned.
  it.each(["log", "error"] as const)(
    "a mutant-phase --pre with output longer than the captured tail quotes its last lines, including the error (console.%s)",
    async (stream) => {
      useLockDir();
      const { repo } = initRepo();
      const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

      // Reads the target back: silent and green on the unmutated baseline,
      // and on the mutant it floods more output than `--pre`'s tail keeps
      // (60 lines / 6000 characters) before reporting the compiler error
      // LAST -- the position a "first lines" quote would never show.
      const PRE_SCRIPT = [
        'const s = require("fs").readFileSync("fixture.js", "utf8");',
        'if (s.includes("MUTANT_MARK")) {',
        `  for (let i = 0; i < 100; i++) console.${stream}("progress line " + i);`,
        `  console.${stream}("fixture.js(2,3): error TS6133: 'limit' is declared but its value is never read.");`,
        "  process.exit(2);",
        "}",
      ].join("\n");
      fs.writeFileSync(path.join(repo, "pre.js"), PRE_SCRIPT);

      const result = await probe(
        baseOptions(repo, {
          replaceText: "  return n > 0; // MUTANT_MARK",
          preCommand: "node pre.js",
        }),
      );

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("pre_failed");
      expect(
        result.warnings.some((w) =>
          w.includes("last lines of the captured --pre output"),
        ),
      ).toBe(true);
      expect(result.warnings.some((w) => w.includes("TS6133"))).toBe(true);
      expect(
        result.warnings.some((w) =>
          w.includes("first lines of the --pre output"),
        ),
      ).toBe(false);
      expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(
        before,
      );
    },
    60000,
  );
});

describe("probe(): the post-apply hash-changed check", () => {
  it("reports inconclusive/apply_hash_mismatch with a real restored_verified when the applied content's hash does not match what was predicted, and never leaves the mutant behind", async () => {
    useLockDir();
    const { repo } = initRepo();
    const target = path.join(repo, "fixture.js");
    const before = fs.readFileSync(target, "utf8");
    const preHash = await sha256File(target);

    // The real file write still uses the real (correct) `newContent`,
    // so the mutation genuinely applies -- only the predicted
    // `mutatedHash` this one call reports back is deliberately wrong.
    // Everything else about the pipeline (the backup, the baseline run)
    // stays completely real, so this isolates exactly the post-apply
    // hash comparison, not restore's own verification.
    const actualMutant = await vi.importActual<
      typeof import("../src/probe/mutant.js")
    >("../src/probe/mutant.js");
    const mockComputeMutant = vi.mocked(computeMutant);
    mockComputeMutant.mockImplementationOnce(async (spec, mutantOpts) => {
      const real = await actualMutant.computeMutant(spec, mutantOpts);
      if (!real.applicable) return real;
      return { ...real, mutatedHash: "0".repeat(64) };
    });

    try {
      const result = await probe(baseOptions(repo));

      // A structured verdict the caller can act on, not an exception:
      // thrown, this would reach the CLI as `status: "error"` under an
      // unknown command, losing both the reason and the evidence that
      // the target really is back at its pre-mutation content.
      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("apply_hash_mismatch");
      expect(result.mutation_probe?.result).toBe("inconclusive");
      expect(result.mutation_probe?.restored_verified).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(before);
      expect(await sha256File(target)).toBe(preHash);
      expect(readMarkerFor(fs.realpathSync(target))).toBeUndefined();
    } finally {
      mockComputeMutant.mockImplementation(
        (...args: Parameters<typeof computeMutant>) =>
          actualMutant.computeMutant(...args),
      );
    }
  });
});

describe("probe(): a missing --file is a usage_error, not an uncaught filesystem error", () => {
  it("usage_error/file_not_found, naming the resolved path in a warning, exit-class cannot-conclude", async () => {
    useLockDir();
    const { repo } = initRepo();
    const missing = path.join(repo, "does-not-exist.js");

    const result = await probe(
      baseOptions(repo, { file: "does-not-exist.js" }),
    );

    expect(result.status).toBe("usage_error");
    expect(result.reason).toBe("file_not_found");
    expect(result.warnings.some((w) => w.includes(missing))).toBe(true);
  });
});

describe("probe(): containment resolves symlinks before checking", () => {
  it("file_outside_root when --file is an in-repo symlink resolving outside the containment root", async () => {
    useLockDir();
    const { repo } = initRepo();
    const outsideDir = makeTmpDir();
    const outsideFile = path.join(outsideDir, "outside.js");
    fs.writeFileSync(outsideFile, "module.exports = {};\n");
    const linkPath = path.join(repo, "link-to-outside.js");
    fs.symlinkSync(outsideFile, linkPath);

    const result = await probe(
      baseOptions(repo, {
        file: "link-to-outside.js",
        line: 1,
        replaceText: "x",
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("file_outside_root");
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("module.exports = {};\n");
  });
});

describe("probe(): -p patches touching paths other than --file", () => {
  it("mutant_not_applicable when the patch also touches a second file, and neither file is left mutated", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const fixtureLines = FIXTURE_JS.split("\n");
    const patchPath = path.join(makeTmpDir(), "two-file.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -2,6 +2,6 @@",
        ` ${fixtureLines[1]}`,
        ` ${fixtureLines[2]}`,
        ` ${fixtureLines[3]}`,
        `-${fixtureLines[4]}`,
        "+  return n * 3;",
        ` ${fixtureLines[5]}`,
        ` ${fixtureLines[6]}`,
        "diff --git a/extra.js b/extra.js",
        "new file mode 100644",
        "index 0000000..0000000",
        "--- /dev/null",
        "+++ b/extra.js",
        "@@ -0,0 +1 @@",
        "+extra file content",
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, { form: "patch", replaceText: undefined, patchPath }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("mutant_not_applicable");
    expect(result.warnings.some((w) => w.includes("extra.js"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "extra.js"))).toBe(false);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("mutant_not_applicable naming the extra path, not a generic did-not-apply, when the second file the patch touches already exists in the repository", async () => {
    useLockDir();
    const { repo } = initRepo();
    const beforeFixture = fs.readFileSync(
      path.join(repo, "fixture.js"),
      "utf8",
    );
    const beforeTest = fs.readFileSync(
      path.join(repo, "fixture.test.js"),
      "utf8",
    );
    const fixtureLines = FIXTURE_JS.split("\n");
    const testLines = FIXTURE_TEST_JS.split("\n");
    const patchPath = path.join(makeTmpDir(), "two-existing-files.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        ` ${fixtureLines[0]}`,
        `-${fixtureLines[1]}`,
        "+  return false;",
        ` ${fixtureLines[2]}`,
        "diff --git a/fixture.test.js b/fixture.test.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.test.js",
        "+++ b/fixture.test.js",
        "@@ -1,3 +1,3 @@",
        ` ${testLines[0]}`,
        `-${testLines[1]}`,
        "+const { isPositive } = require('./fixture.js'); // touched",
        ` ${testLines[2]}`,
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, { form: "patch", replaceText: undefined, patchPath }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("mutant_not_applicable");
    // The specific diagnosis, not "the patch did not apply cleanly": the
    // scratch dry run is seeded with --file alone, so a second file that
    // exists in the repository but not in the scratch copy would fail
    // that dry run for a reason that has nothing to do with the patch.
    expect(
      result.warnings.some(
        (w) =>
          w.includes("touches paths other than --file") &&
          w.includes("fixture.test.js"),
      ),
    ).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(
      beforeFixture,
    );
    expect(fs.readFileSync(path.join(repo, "fixture.test.js"), "utf8")).toBe(
      beforeTest,
    );
  });
});

describe("probe(): -p integration through probe(), and --pre in both phases", () => {
  it("runs a -p patch mutant end to end: applies for real, tests, restores", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const fixtureLines = FIXTURE_JS.split("\n");
    const patchPath = path.join(makeTmpDir(), "single-file.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        ` ${fixtureLines[0]}`,
        `-${fixtureLines[1]}`,
        "+  return false;",
        ` ${fixtureLines[2]}`,
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, { form: "patch", replaceText: undefined, patchPath }),
    );

    expect(result.status).toBe("killed");
    expect(result.mutant?.line).toBe(2);
    expectLineQuotesBefore(before, result.mutant);
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("runs --pre in both the baseline and mutant phases, and once more after the restore (inplace)", async () => {
    useLockDir();
    const { repo } = initRepo();
    const counterFile = path.join(makeTmpDir(), "counter.txt");
    fs.writeFileSync(counterFile, "0");
    const preScript = path.join(makeTmpDir(), "count.js");
    fs.writeFileSync(
      preScript,
      [
        "const fs = require('fs');",
        `const n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) + 1;`,
        `fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));`,
        "",
      ].join("\n"),
    );

    const result = await probe(
      baseOptions(repo, { preCommand: `node ${JSON.stringify(preScript)}` }),
    );

    expect(result.status).toBe("killed");
    // Baseline, mutant, and the final rebuild `runFinalRebuild` runs
    // once the one mutant this pipeline applied is restored (inplace
    // only): three `--pre` runs, not two.
    expect(fs.readFileSync(counterFile, "utf8")).toBe("3");
  });

  it("the final rebuild leaves a --pre-produced artifact matching the restored source, not the mutant it was mid-way through (inplace)", async () => {
    useLockDir();
    const { repo } = initRepo();
    const markerPath = path.join(repo, "dist-marker.js");

    // Stands in for a real build step: copies the CURRENT target
    // content to a "build output" file, exactly like a bundler that
    // reads the source and writes `dist/`.
    const result = await probe(
      baseOptions(repo, { preCommand: "cp fixture.js dist-marker.js" }),
    );

    expect(result.status).toBe("killed");
    const restoredSource = fs.readFileSync(
      path.join(repo, "fixture.js"),
      "utf8",
    );
    expect(restoredSource).toBe(FIXTURE_JS);
    // Without the final rebuild this closes, `dist-marker.js` would
    // still carry whatever the mutant's own `--pre` last wrote (the
    // mutated "return false;" body): the marker was never restored by
    // the probe itself, only `fixture.js` was, so the marker is exactly
    // what proves the working tree's build output is now consistent
    // with the restored source rather than stuck on the mutant.
    expect(fs.readFileSync(markerPath, "utf8")).toBe(FIXTURE_JS);
    expect(fs.readFileSync(markerPath, "utf8")).not.toContain("return false");
    expect(
      result.warnings.some((w) =>
        w.includes("--pre was re-run after the last mutant was restored"),
      ),
    ).toBe(true);
    // The rebuild's own log path is folded into `dryRunLogPaths` --
    // for a clean run (no earlier refusal seeding it), this holds
    // exactly the rebuild's own log and nothing else, distinct from the
    // baseline's and the mutant test's own logs, and it exists on disk.
    // Dropping the `capturedLogPaths.push(rebuildLogPath)` call this
    // asserts leaves `dryRunLogPaths` undefined here instead.
    expect(result.dryRunLogPaths).toBeDefined();
    expect(result.dryRunLogPaths).toHaveLength(1);
    const rebuildLogPath = (result.dryRunLogPaths ?? [])[0];
    expect(rebuildLogPath).not.toBe(result.baseline?.logPath);
    expect(rebuildLogPath).not.toBe(result.test?.logPath);
    expect(fs.existsSync(rebuildLogPath)).toBe(true);
  });
});

/** A `-p` patch whose applied result is "the target file no longer
 * exists": built via `git rm` + `git diff --cached` against `repo`'s own
 * committed content, the same "`deleted file mode`, `+++ /dev/null`"
 * shape a real `git diff` of a deletion produces, then the working tree
 * and index are restored so the probe under test still sees the
 * original, committed content. */
function deletionPatch(repo: string, relPath: string): string {
  const abs = path.join(repo, relPath);
  const original = fs.readFileSync(abs, "utf8");
  git(repo, ["rm", "-q", "--", relPath]);
  const diff = gitOutput(repo, ["diff", "--cached", "--", relPath]);
  git(repo, ["checkout", "HEAD", "--", relPath]);
  expect(fs.readFileSync(abs, "utf8")).toBe(original);
  expect(diff).not.toBe("");
  const patchPath = path.join(makeTmpDir(), "delete.patch");
  fs.writeFileSync(patchPath, diff);
  return patchPath;
}

describe("probe(): -p patch that deletes the whole target file", () => {
  it("killed: a test command that fails when the file is missing sees it gone, and the file is restored byte-identical afterwards", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const patchPath = deletionPatch(repo, "fixture.js");

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        testCommand: "test -f fixture.js",
      }),
    );

    expect(result.status).toBe("killed");
    expect(result.mutant?.deleted).toBe(true);
    expect(result.mutant?.line).toBe(1);
    expect(result.mutant?.before).toBe(before.split("\n")[0]);
    expect(result.mutant?.after).toBe("");
    expect(result.mutation_probe?.result).toBe("killed");
    expect(result.mutation_probe?.expectation).toBe("met");
    expect(result.mutation_probe?.restored_verified).toBe(true);
    // Both descriptors name the applied result as a deletion, not just
    // an `after` of `""` a reader could otherwise misread as "emptied,
    // still present".
    expect(result.mutation_probe?.mutant).toContain("(whole file deleted)");
    expect(result.mutation_probe?.verified_applied_via).toContain(
      "(whole file deleted)",
    );
    expect(fs.existsSync(path.join(repo, "fixture.js"))).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("survived: a test command indifferent to the file never notices it is gone, and the file is restored byte-identical afterwards", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const patchPath = deletionPatch(repo, "fixture.js");

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        testCommand: "true",
        expect: "pass",
      }),
    );

    expect(result.status).toBe("survived");
    expect(result.mutant?.deleted).toBe(true);
    expect(result.mutation_probe?.result).toBe("survived");
    expect(result.mutation_probe?.expectation).toBe("met");
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(fs.existsSync(path.join(repo, "fixture.js"))).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("restores the parent directory too when the deleted file was git's only tracked entry there (git removes a now-empty directory along with the last file in it)", async () => {
    useLockDir();
    const { repo } = initRepo();
    fs.mkdirSync(path.join(repo, "sole"));
    fs.writeFileSync(path.join(repo, "sole", "marker.txt"), "only entry\n");
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "add sole/marker.txt",
    ]);
    const before = fs.readFileSync(
      path.join(repo, "sole", "marker.txt"),
      "utf8",
    );
    const patchPath = deletionPatch(repo, "sole/marker.txt");

    const result = await probe(
      baseOptions(repo, {
        file: "sole/marker.txt",
        form: "patch",
        replaceText: undefined,
        patchPath,
        testCommand: "test -f sole/marker.txt",
      }),
    );

    expect(result.status).toBe("killed");
    expect(result.mutant?.deleted).toBe(true);
    expect(result.mutation_probe?.result).toBe("killed");
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(fs.existsSync(path.join(repo, "sole", "marker.txt"))).toBe(true);
    expect(fs.readFileSync(path.join(repo, "sole", "marker.txt"), "utf8")).toBe(
      before,
    );
  });

  it.skipIf(process.platform === "win32")(
    "restores a 0700 sole-file directory's and a 100755 file's own modes, not the default modes mkdirSync/copyFileSync would otherwise leave, after a killed deletion probe",
    async () => {
      useLockDir();
      const { repo } = initRepo();
      fs.mkdirSync(path.join(repo, "sole"));
      const target = path.join(repo, "sole", "marker.txt");
      fs.writeFileSync(target, "only entry\n");
      fs.chmodSync(target, 0o755);
      git(repo, ["add", "-A"]);
      git(repo, [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "add sole/marker.txt",
      ]);
      const before = fs.readFileSync(target, "utf8");
      // `deletionPatch` itself does a `git rm` + `git checkout HEAD`
      // round trip to build the patch and restore the working tree,
      // which (git prunes/recreates the now-empty/-refilled directory
      // along the way) would otherwise wipe out a mode set beforehand:
      // set it only once the working tree is back at its final,
      // pre-probe state.
      const patchPath = deletionPatch(repo, "sole/marker.txt");
      fs.chmodSync(path.join(repo, "sole"), 0o700);

      const result = await probe(
        baseOptions(repo, {
          file: "sole/marker.txt",
          form: "patch",
          replaceText: undefined,
          patchPath,
          testCommand: "test -f sole/marker.txt",
        }),
      );

      expect(result.status).toBe("killed");
      expect(result.mutant?.deleted).toBe(true);
      expect(result.mutation_probe?.restored_verified).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(before);
      expect(fs.statSync(path.join(repo, "sole")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(target).mode & 0o777).toBe(0o755);
    },
  );
});

describe("probe(): an ordinary -r text mutant restores the target's own mode", () => {
  it.skipIf(process.platform === "win32")(
    "restores a 100755 tracked file's mode after a killed text mutant, not the backup's own mode `copyFileSync` would otherwise leave on Darwin",
    async () => {
      useLockDir();
      const { repo } = initRepo();
      const target = path.join(repo, "fixture.js");
      fs.chmodSync(target, 0o755);
      const before = fs.readFileSync(target, "utf8");

      const result = await probe(baseOptions(repo));

      expect(result.status).toBe("killed");
      expect(result.mutation_probe?.restored_verified).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(before);
      expect(fs.statSync(target).mode & 0o777).toBe(0o755);
    },
  );

  it.skipIf(process.platform === "win32")(
    "still reports killed and restored_verified true when the target's parent directory cannot be chmod-ed at all (a target under /tmp, $TMPDIR or a foreign-owned mount)",
    async () => {
      useLockDir();
      const { repo } = initRepo();
      const target = path.join(repo, "fixture.js");
      const before = fs.readFileSync(target, "utf8");

      // Stands in for the real cases, which cannot be produced
      // portably: a parent directory this process may read and write
      // inside but does not own, so `chmod` on the directory itself is
      // EPERM. Measured on macOS's own `/private/tmp` (root:wheel,
      // 1777) as uid 501.
      const realChmod = fs.chmodSync;
      const attempted: string[] = [];
      const chmod = vi.spyOn(fs, "chmodSync").mockImplementation(((
        p: fs.PathLike,
        mode: fs.Mode,
      ) => {
        attempted.push(String(p));
        if (String(p) === repo) {
          const err = new Error(
            "EPERM: operation not permitted, chmod",
          ) as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        }
        realChmod(p, mode);
      }) as typeof fs.chmodSync);
      try {
        const result = await probe(baseOptions(repo));

        expect(result.status).toBe("killed");
        expect(result.reason).toBeUndefined();
        expect(result.mutation_probe?.result).toBe("killed");
        expect(result.mutation_probe?.restored_verified).toBe(true);
        // An ordinary text mutant never removes the target's parent, so
        // the restore never recreates it and must never chmod it: the
        // EPERM above is not caught and tolerated, it is never
        // provoked. Asserted directly, because tolerating the failure
        // would pass every other assertion here while still leaving the
        // directory's mode at whatever a future restore decided.
        expect(attempted).not.toContain(repo);
      } finally {
        chmod.mockRestore();
      }
      expect(fs.readFileSync(target, "utf8")).toBe(before);
    },
  );
});

describe("probe(): -p deletion restores the whole recreated directory chain's modes", () => {
  it.skipIf(isRoot || process.platform === "win32")(
    "restores a two-level sole-entry chain (0700 above 0750) and the 100755 file itself, not the default modes mkdirSync would leave at every level",
    async () => {
      useLockDir();
      const { repo } = initRepo();
      fs.mkdirSync(path.join(repo, "a", "b"), { recursive: true });
      const target = path.join(repo, "a", "b", "marker.txt");
      fs.writeFileSync(target, "only entry\n");
      // Committed as 100755, so the deletion patch built below names
      // that mode and `git apply` finds the working tree in the state
      // its preimage describes.
      fs.chmodSync(target, 0o755);
      git(repo, ["add", "-A"]);
      git(repo, [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "add a/b/marker.txt",
      ]);
      const before = fs.readFileSync(target, "utf8");
      // Directory modes are set only once `deletionPatch`'s own `git rm`
      // plus `git checkout HEAD` round trip is done: that round trip
      // prunes and recreates both directories, which would otherwise
      // wipe a mode set beforehand. Git tracks no directory mode at all,
      // so these are exactly the modes only the restore can put back.
      const patchPath = deletionPatch(repo, "a/b/marker.txt");
      fs.chmodSync(path.join(repo, "a", "b"), 0o750);
      fs.chmodSync(path.join(repo, "a"), 0o700);

      const result = await probe(
        baseOptions(repo, {
          file: "a/b/marker.txt",
          form: "patch",
          replaceText: undefined,
          patchPath,
          testCommand: "test -f a/b/marker.txt",
        }),
      );

      expect(result.status).toBe("killed");
      expect(result.mutant?.deleted).toBe(true);
      expect(result.mutation_probe?.restored_verified).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(before);
      expect(fs.statSync(path.join(repo, "a")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(repo, "a", "b")).mode & 0o777).toBe(0o750);
      expect(fs.statSync(target).mode & 0o777).toBe(0o755);
      // Nothing the restore did shows up as a change to git either.
      expect(gitOutput(repo, ["status", "--porcelain"])).toBe("");
    },
  );

  it.skipIf(isRoot || process.platform === "win32")(
    "drains a recreated directory's chmod-failure warning into result.warnings (killed path), naming the directory and both modes, and still reports killed and restored_verified true",
    async () => {
      useLockDir();
      const { repo } = initRepo();
      fs.mkdirSync(path.join(repo, "sole"));
      const target = path.join(repo, "sole", "marker.txt");
      fs.writeFileSync(target, "only entry\n");
      fs.chmodSync(target, 0o755);
      git(repo, ["add", "-A"]);
      git(repo, [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "add sole/marker.txt",
      ]);
      const before = fs.readFileSync(target, "utf8");
      const patchPath = deletionPatch(repo, "sole/marker.txt");
      fs.chmodSync(path.join(repo, "sole"), 0o700);
      const soleDir = path.join(repo, "sole");

      // Stands in for a directory this process is not allowed to chmod
      // at all; the real cases (a foreign-owned mount, `/tmp`) cannot be
      // produced portably from a test.
      const realChmod = fs.chmodSync;
      const chmod = vi.spyOn(fs, "chmodSync").mockImplementation(((
        p: fs.PathLike,
        mode: fs.Mode,
      ) => {
        if (String(p) === soleDir) {
          const err = new Error(
            "EPERM: operation not permitted, chmod",
          ) as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        }
        realChmod(p, mode);
      }) as typeof fs.chmodSync);

      let result: ProbeResult;
      try {
        result = await probe(
          baseOptions(repo, {
            file: "sole/marker.txt",
            form: "patch",
            replaceText: undefined,
            patchPath,
            testCommand: "test -f sole/marker.txt",
          }),
        );
      } finally {
        chmod.mockRestore();
      }

      expect(result.status).toBe("killed");
      expect(result.mutation_probe?.result).toBe("killed");
      expect(result.mutation_probe?.restored_verified).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(before);
      // This is the probe-level drain of `InplaceSession.takeRestoreWarnings`
      // (`restoreOnceReportingModes` in step.ts): without it, the
      // warning stays trapped inside the session and never reaches the
      // caller.
      // Narrowed to the mode warning's own lead: the apply_hash_mismatch
      // warning names the target path, which has soleDir as a prefix, so a
      // plain includes() would match it and make toBeDefined() inert.
      const warning = result.warnings.find((w) =>
        w.startsWith(`recreated ${soleDir},`),
      );
      expect(warning).toBeDefined();
      expect(warning).toContain("0o0700");
      expect(warning).toMatch(/from 0o\d{4}/);
      expect(warning).toContain("EPERM");
    },
  );

  it.skipIf(isRoot || process.platform === "win32")(
    "drains a recreated directory's chmod-failure warning into result.warnings on the apply_hash_mismatch restore path too (:409), not only the ordinary restoreOnce path",
    async () => {
      useLockDir();
      const { repo } = initRepo();
      fs.mkdirSync(path.join(repo, "sole"));
      const target = path.join(repo, "sole", "marker.txt");
      fs.writeFileSync(target, "only entry\n");
      fs.chmodSync(target, 0o755);
      git(repo, ["add", "-A"]);
      git(repo, [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "add sole/marker.txt",
      ]);
      const before = fs.readFileSync(target, "utf8");
      const patchPath = deletionPatch(repo, "sole/marker.txt");
      fs.chmodSync(path.join(repo, "sole"), 0o700);
      const soleDir = path.join(repo, "sole");

      // The real `git apply` below still really deletes the file; only
      // the predicted hash this one call reports back is wrong, so the
      // post-apply comparison takes the mismatch/restore-and-verify
      // branch (step.ts:409) instead of the ordinary killed path
      // (step.ts:295) exercised by the sibling test above.
      const actualMutant = await vi.importActual<
        typeof import("../src/probe/mutant.js")
      >("../src/probe/mutant.js");
      const mockComputeMutant = vi.mocked(computeMutant);
      mockComputeMutant.mockImplementationOnce(async (spec, mutantOpts) => {
        const real = await actualMutant.computeMutant(spec, mutantOpts);
        if (!real.applicable) return real;
        return { ...real, mutatedHash: "0".repeat(64) };
      });

      const realChmod = fs.chmodSync;
      const chmod = vi.spyOn(fs, "chmodSync").mockImplementation(((
        p: fs.PathLike,
        mode: fs.Mode,
      ) => {
        if (String(p) === soleDir) {
          const err = new Error(
            "EPERM: operation not permitted, chmod",
          ) as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        }
        realChmod(p, mode);
      }) as typeof fs.chmodSync);

      let result: ProbeResult;
      try {
        result = await probe(
          baseOptions(repo, {
            file: "sole/marker.txt",
            form: "patch",
            replaceText: undefined,
            patchPath,
            testCommand: "test -f sole/marker.txt",
          }),
        );
      } finally {
        chmod.mockRestore();
        mockComputeMutant.mockImplementation(
          (...args: Parameters<typeof computeMutant>) =>
            actualMutant.computeMutant(...args),
        );
      }

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("apply_hash_mismatch");
      expect(result.mutation_probe?.restored_verified).toBe(true);
      expect(fs.readFileSync(target, "utf8")).toBe(before);
      // Narrowed to the mode warning's own lead: the apply_hash_mismatch
      // warning names the target path, which has soleDir as a prefix, so a
      // plain includes() would match it and make toBeDefined() inert.
      const warning = result.warnings.find((w) =>
        w.startsWith(`recreated ${soleDir},`),
      );
      expect(warning).toBeDefined();
      expect(warning).toContain("0o0700");
      expect(warning).toMatch(/from 0o\d{4}/);
      expect(warning).toContain("EPERM");
    },
  );
});

describe("probe(): -p derives --file and -n when neither is given", () => {
  it("derives --file (the single path the patch touches) and -n (the first hunk's changed line, header start plus its one leading context line), mirroring the explicit --file end-to-end patch test", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const fixtureLines = FIXTURE_JS.split("\n");
    const patchPath = path.join(makeTmpDir(), "derive-single-file.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        ` ${fixtureLines[0]}`,
        `-${fixtureLines[1]}`,
        "+  return false;",
        ` ${fixtureLines[2]}`,
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("killed");
    expect(result.mutant).toMatchObject({
      file: path.join(repo, "fixture.js"),
      line: 2,
      form: "patch",
    });
    expectLineQuotesBefore(before, result.mutant);
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("derives the hunk's changed line, not the header's own start line, for a hunk with leading context that does not start at line 1; mutation_probe.mutant quotes that line's content", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const fixtureLines = FIXTURE_JS.split("\n");
    // A real `git diff`, not a hand-written header: edit the committed
    // fixture in place, capture the diff (git's default 3 lines of
    // context, and -- since the file "looks like" source -- its own
    // function-context hint after the second `@@`), then put the
    // working tree back so `probe`'s own read of the file sees the
    // original (unmutated) content, same as every other test here.
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      before.replace(fixtureLines[4], "  return 999;"),
    );
    const diff = gitOutput(repo, ["diff", "--", "fixture.js"]);
    git(repo, ["checkout", "--", "fixture.js"]);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
    const patchPath = path.join(makeTmpDir(), "derive-mid-file.patch");
    fs.writeFileSync(patchPath, diff);

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.mutant).toMatchObject({
      file: path.join(repo, "fixture.js"),
      line: 5,
      form: "patch",
    });
    expectLineQuotesBefore(before, result.mutant);
    expect(result.mutation_probe?.mutant).toContain(fixtureLines[4].trim());
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("runs end to end under -i inplace: the real file is mutated for real, then restored", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const fixtureLines = FIXTURE_JS.split("\n");
    const patchPath = path.join(makeTmpDir(), "derive-inplace.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        ` ${fixtureLines[0]}`,
        `-${fixtureLines[1]}`,
        "+  return false;",
        ` ${fixtureLines[2]}`,
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
        isolation: "inplace",
      }),
    );

    expect(result.isolation.mode).toBe("inplace");
    expect(result.status).toBe("killed");
    expect(result.mutant?.line).toBe(2);
    expectLineQuotesBefore(before, result.mutant);
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("file_outside_root when the derived path is an in-repo symlink resolving outside the containment root, target untouched", async () => {
    useLockDir();
    const { repo } = initRepo();
    const outsideDir = makeTmpDir();
    const outsideFile = path.join(outsideDir, "outside.js");
    fs.writeFileSync(outsideFile, "module.exports = {};\n");
    const linkPath = path.join(repo, "link-to-outside.js");
    fs.symlinkSync(outsideFile, linkPath);
    const patchPath = path.join(makeTmpDir(), "derive-symlink.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/link-to-outside.js b/link-to-outside.js",
        "index 0000000..1111111 100644",
        "--- a/link-to-outside.js",
        "+++ b/link-to-outside.js",
        "@@ -1 +1 @@",
        "-module.exports = {};",
        "+module.exports = { mutated: true };",
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("file_outside_root");
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("module.exports = {};\n");
    // The `-p`-derived `--file` still carries its numstat log path
    // through this early return (dryRunLogPaths: [] would silently
    // drop the caller's ability to inspect why derivation ran).
    expect(result.dryRunLogPaths).toBeDefined();
    expect(result.dryRunLogPaths?.length).toBeGreaterThan(0);
    for (const logPath of result.dryRunLogPaths ?? []) {
      expect(fs.existsSync(logPath)).toBe(true);
    }
  });

  it("usage_error/file_not_found, nothing created, for a new-file patch whose path does not exist yet", async () => {
    useLockDir();
    const { repo } = initRepo();
    const newFilePath = path.join(repo, "brand-new.js");
    const patchPath = path.join(makeTmpDir(), "new-file.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/brand-new.js b/brand-new.js",
        "new file mode 100644",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/brand-new.js",
        "@@ -0,0 +1,2 @@",
        "+module.exports = {};",
        "+// new",
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("usage_error");
    expect(result.reason).toBe("file_not_found");
    expect(fs.existsSync(newFilePath)).toBe(false);
  });

  it("resolves the derived path against the containment root, not cwd, when run from a subdirectory of the repo", async () => {
    useLockDir();
    const { repo } = initRepo();
    const workdir = path.join(repo, "workdir");
    fs.mkdirSync(workdir);
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const fixtureLines = FIXTURE_JS.split("\n");
    const patchPath = path.join(makeTmpDir(), "derive-from-subdir.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        ` ${fixtureLines[0]}`,
        `-${fixtureLines[1]}`,
        "+  return false;",
        ` ${fixtureLines[2]}`,
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
        cwd: workdir,
        testCommand: `node ${JSON.stringify(path.join(repo, "fixture.test.js"))}`,
      }),
    );

    expect(result.status).toBe("killed");
    expect(result.mutant?.file).toBe(path.join(repo, "fixture.js"));
    expectLineQuotesBefore(before, result.mutant);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("usage_error/patch_file_ambiguous, with the touched paths in a warning and nothing applied, when the patch touches two or more paths and --file is not given", async () => {
    useLockDir();
    const { repo } = initRepo();
    const beforeFixture = fs.readFileSync(
      path.join(repo, "fixture.js"),
      "utf8",
    );
    const beforeTest = fs.readFileSync(
      path.join(repo, "fixture.test.js"),
      "utf8",
    );
    const fixtureLines = FIXTURE_JS.split("\n");
    const testLines = FIXTURE_TEST_JS.split("\n");
    const patchPath = path.join(makeTmpDir(), "ambiguous.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        ` ${fixtureLines[0]}`,
        `-${fixtureLines[1]}`,
        "+  return false;",
        ` ${fixtureLines[2]}`,
        "diff --git a/fixture.test.js b/fixture.test.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.test.js",
        "+++ b/fixture.test.js",
        "@@ -1,3 +1,3 @@",
        ` ${testLines[0]}`,
        `-${testLines[1]}`,
        "+const { isPositive } = require('./fixture.js'); // touched",
        ` ${testLines[2]}`,
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("usage_error");
    expect(result.reason).toBe("patch_file_ambiguous");
    expect(
      result.warnings.some(
        (w) => w.includes("fixture.js") && w.includes("fixture.test.js"),
      ),
    ).toBe(true);
    // The `git apply --numstat` listing's own log path (used to derive
    // the ambiguity) is carried into the result's logs, not dropped.
    expect(result.dryRunLogPaths?.length).toBeGreaterThan(0);
    expect(result.dryRunLogPaths?.some((p) => fs.existsSync(p))).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(
      beforeFixture,
    );
    expect(fs.readFileSync(path.join(repo, "fixture.test.js"), "utf8")).toBe(
      beforeTest,
    );
  });

  it("with --file naming one of two touched paths, the existing extra-path refusal is unchanged", async () => {
    useLockDir();
    const { repo } = initRepo();
    const beforeFixture = fs.readFileSync(
      path.join(repo, "fixture.js"),
      "utf8",
    );
    const fixtureLines = FIXTURE_JS.split("\n");
    const testLines = FIXTURE_TEST_JS.split("\n");
    const patchPath = path.join(makeTmpDir(), "two-files-explicit.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        ` ${fixtureLines[0]}`,
        `-${fixtureLines[1]}`,
        "+  return false;",
        ` ${fixtureLines[2]}`,
        "diff --git a/fixture.test.js b/fixture.test.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.test.js",
        "+++ b/fixture.test.js",
        "@@ -1,3 +1,3 @@",
        ` ${testLines[0]}`,
        `-${testLines[1]}`,
        "+const { isPositive } = require('./fixture.js'); // touched",
        ` ${testLines[2]}`,
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: "fixture.js",
        line: undefined,
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("mutant_not_applicable");
    expect(
      result.warnings.some(
        (w) =>
          w.includes("touches paths other than --file") &&
          w.includes("fixture.test.js"),
      ),
    ).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(
      beforeFixture,
    );
  });

  it("usage_error/file_not_found, nothing renamed, for a rename-only patch with no content change", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const patchPath = path.join(makeTmpDir(), "no-hunk.patch");
    // A rename-only patch touches exactly one path, so `--file`
    // derivation succeeds -- `git apply --numstat` reports the rename's
    // DESTINATION (`renamed.js`), which does not exist yet, and the
    // probe stops there. There is nothing on such a patch for a mutation
    // probe to mutate.
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/renamed.js",
        "similarity index 100%",
        "rename from fixture.js",
        "rename to renamed.js",
        "",
      ].join("\n"),
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("usage_error");
    expect(result.reason).toBe("file_not_found");
    expect(result.warnings.some((w) => w.includes("renamed.js"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "renamed.js"))).toBe(false);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("usage_error/patch_not_readable, not inconclusive/mutant_not_applicable, for a nonexistent -p/--patch and no --file", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const patchPath = path.join(makeTmpDir(), "does-not-exist.patch");

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("usage_error");
    expect(result.reason).toBe("patch_not_readable");
    expect(result.warnings.some((w) => w.includes(patchPath))).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("usage_error/patch_not_readable for a directory passed as -p/--patch and no --file", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const patchPath = makeTmpDir();

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("usage_error");
    expect(result.reason).toBe("patch_not_readable");
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  // The FIFO case (never opening it, so a regression that reads the
  // patch directly cannot hang the probe) is NOT covered here: an
  // in-process test cannot enforce that. `fs.readFileSync` blocks
  // synchronously, which freezes this runner's own event loop along
  // with the call under test, so a same-process `it(..., timeout)`
  // never gets the chance to fire (measured directly: it needed an
  // external `SIGKILL` of the whole process, same as by hand). The
  // regression test that actually proves this lives in cli.test.ts
  // ("cli: probe -p targeting a FIFO"), where the CLI is spawned as a
  // real subprocess and bounded with an external watchdog that can
  // kill it regardless of what its own event loop is doing.

  it.skipIf(isRoot)(
    "usage_error/patch_not_readable for a -p/--patch whose permissions deny reading (skipped as root, which bypasses them)",
    async () => {
      useLockDir();
      const { repo } = initRepo();
      const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
      const patchPath = path.join(makeTmpDir(), "unreadable.patch");
      fs.writeFileSync(patchPath, "@@ -1 +1 @@\n-old\n+new\n");
      // A regular file of an acceptable size: only an explicit access
      // check can tell that its bytes are out of reach. Handed to `git
      // apply` instead, this would come back as a patch that "failed to
      // parse" -- a diagnosis about the patch's content, when the real
      // problem is the path's permissions.
      fs.chmodSync(patchPath, 0o000);

      let result: ProbeResult;
      try {
        result = await probe(
          baseOptions(repo, {
            form: "patch",
            replaceText: undefined,
            patchPath,
            file: undefined,
            line: undefined,
          }),
        );
      } finally {
        fs.chmodSync(patchPath, 0o600);
      }

      expect(result.status).toBe("usage_error");
      expect(result.reason).toBe("patch_not_readable");
      expect(result.warnings.some((w) => w.includes(patchPath))).toBe(true);
      expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(
        before,
      );
    },
  );

  it("usage_error/patch_not_readable naming the size and the cap, for a -p/--patch over PATCH_MAX_BYTES", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const patchPath = path.join(makeTmpDir(), "oversized.patch");
    fs.writeFileSync(patchPath, "@@ -1 +1 @@\n-old\n+new\n");
    const oversizedBytes = PATCH_MAX_BYTES + 1;
    fs.truncateSync(patchPath, oversizedBytes);

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("usage_error");
    expect(result.reason).toBe("patch_not_readable");
    expect(
      result.warnings.some(
        (w) =>
          w.includes(String(oversizedBytes)) &&
          w.includes(String(PATCH_MAX_BYTES)),
      ),
    ).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("usage_error/patch_not_readable for a nonexistent -p/--patch even with an explicit --file", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const patchPath = path.join(makeTmpDir(), "does-not-exist.patch");

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: "fixture.js",
        line: undefined,
      }),
    );

    expect(result.status).toBe("usage_error");
    expect(result.reason).toBe("patch_not_readable");
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("file_outside_root inconclusive, never applied, when the patch's single derived path resolves outside the containment root", async () => {
    useLockDir();
    const { repo } = initRepo();
    const patchPath = path.join(makeTmpDir(), "outside.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/../outside.txt b/../outside.txt",
        "index 0000000..1111111 100644",
        "--- a/../outside.txt",
        "+++ b/../outside.txt",
        "@@ -1 +1 @@",
        "-original",
        "+mutated",
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("file_outside_root");
    expect(result.warnings.some((w) => w.includes("outside.txt"))).toBe(true);
  });
});

/** 20 numbered lines, committed by the tests below so a real `git diff`
 * against them carries git's default 3 lines of leading context and a
 * hunk that does not start at line 1. */
const LONG_JS =
  Array.from(
    { length: 20 },
    (_, i) => `const l${String(i + 1)} = ${String(i + 1)};`,
  ).join("\n") + "\n";

describe("probe(): the line a -p patch reports is the line the applied diff changed", () => {
  // Every case here builds its patch with a real `git diff` and then
  // asserts the same invariant through `expectLineQuotesBefore`: the
  // reported line is the line the reported `before` was taken from. The
  // shapes differ (leading context or none, a removed `---`, an added
  // `++`, a pure deletion, several hunks, CRLF) because those are the
  // shapes a reading of the patch TEXT has to classify; a line taken
  // from the applied file has nothing left to classify, and these pin
  // that.
  it("a change 3 context lines into the hunk: the changed line (12), not the hunk header's start (9)", async () => {
    useLockDir();
    const { repo } = initRepo();
    commitFile(repo, "long.js", LONG_JS);
    const before = fs.readFileSync(path.join(repo, "long.js"), "utf8");
    const lines = LONG_JS.split("\n");
    const patchPath = realDiffPatch(
      repo,
      "long.js",
      LONG_JS.replace(lines[11], "const l12 = 999;"),
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("survived");
    expect(result.mutant?.line).toBe(12);
    expect(result.mutant?.before).toBe("const l12 = 12;");
    expectLineQuotesBefore(before, result.mutant);
    expect(result.mutation_probe?.mutant).toContain("const l12 = 12;");
    expect(fs.readFileSync(path.join(repo, "long.js"), "utf8")).toBe(before);
  });

  it("a removed `---` line in a markdown file: the removed line, not a file header", async () => {
    useLockDir();
    const { repo } = initRepo();
    const doc = ["# Title", "", "intro", "", "---", "", "body", ""].join("\n");
    commitFile(repo, "doc.md", doc);
    const before = fs.readFileSync(path.join(repo, "doc.md"), "utf8");
    // The removal reaches the patch as `----`: a `-` marker in front of
    // the line's own `---`.
    const patchPath = realDiffPatch(
      repo,
      "doc.md",
      ["# Title", "", "intro", "", "", "body", ""].join("\n"),
    );
    expect(fs.readFileSync(patchPath, "utf8")).toContain("\n----\n");

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("survived");
    expect(result.mutant?.line).toBe(5);
    expect(result.mutant?.before).toBe("---");
    expectLineQuotesBefore(before, result.mutant);
    expect(fs.readFileSync(path.join(repo, "doc.md"), "utf8")).toBe(before);
  });

  it("an added line starting with `++`: the line it displaces, not a file header", async () => {
    useLockDir();
    const { repo } = initRepo();
    commitFile(repo, "long.js", LONG_JS);
    const before = fs.readFileSync(path.join(repo, "long.js"), "utf8");
    const lines = LONG_JS.split("\n");
    const edited = [...lines.slice(0, 9), "++i;", ...lines.slice(9)].join("\n");
    const patchPath = realDiffPatch(repo, "long.js", edited);
    // The addition reaches the patch as `+++i;`.
    expect(fs.readFileSync(patchPath, "utf8")).toContain("\n+++i;\n");

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("survived");
    // Line 10 is where the applied file first differs: the inserted
    // line now sits there and `const l10 = 10;` moved down.
    expect(result.mutant?.line).toBe(10);
    expect(result.mutant?.before).toBe("const l10 = 10;");
    expect(result.mutant?.after).toBe("++i;");
    expectLineQuotesBefore(before, result.mutant);
    expect(fs.readFileSync(path.join(repo, "long.js"), "utf8")).toBe(before);
  });

  it("a change at line 1, with no leading context at all", async () => {
    useLockDir();
    const { repo } = initRepo();
    commitFile(repo, "long.js", LONG_JS);
    const before = fs.readFileSync(path.join(repo, "long.js"), "utf8");
    const lines = LONG_JS.split("\n");
    const patchPath = realDiffPatch(
      repo,
      "long.js",
      LONG_JS.replace(lines[0], "const l1 = 999;"),
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("survived");
    expect(result.mutant?.line).toBe(1);
    expect(result.mutant?.before).toBe("const l1 = 1;");
    expectLineQuotesBefore(before, result.mutant);
    expect(fs.readFileSync(path.join(repo, "long.js"), "utf8")).toBe(before);
  });

  it("a pure deletion: the deleted line's own number and content, not the line that moved up into its place", async () => {
    useLockDir();
    const { repo } = initRepo();
    commitFile(repo, "long.js", LONG_JS);
    const before = fs.readFileSync(path.join(repo, "long.js"), "utf8");
    const lines = LONG_JS.split("\n");
    const edited = [...lines.slice(0, 7), ...lines.slice(8)].join("\n");
    const patchPath = realDiffPatch(repo, "long.js", edited);
    expect(fs.readFileSync(patchPath, "utf8")).not.toContain("\n+const l");

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("survived");
    expect(result.mutant?.line).toBe(8);
    expect(result.mutant?.before).toBe("const l8 = 8;");
    // Line 8 now holds what used to be line 9.
    expect(result.mutant?.after).toBe("const l9 = 9;");
    expectLineQuotesBefore(before, result.mutant);
    expect(fs.readFileSync(path.join(repo, "long.js"), "utf8")).toBe(before);
  });

  it("an append to a file with no trailing newline: the line is one past the original's last line and `before` is empty, since the original has no such line to quote", async () => {
    useLockDir();
    const { repo } = initRepo();
    commitFile(repo, "tail.txt", "a\nb");
    const before = fs.readFileSync(path.join(repo, "tail.txt"), "utf8");
    const patchPath = realDiffPatch(repo, "tail.txt", "a\nb\nc\n");
    expect(fs.readFileSync(patchPath, "utf8")).toContain(
      "\\ No newline at end of file",
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("survived");
    // The original has two lines; the first difference is the third,
    // which exists only in the applied result. This is the one shape
    // where `originalLines[line - 1]` has nothing to compare against,
    // so the fields are asserted directly rather than through
    // expectLineQuotesBefore.
    expect(result.mutant?.line).toBe(3);
    expect(result.mutant?.before).toBe("");
    expect(result.mutant?.after).toBe("c");
    expect(before.split("\n")).toHaveLength(2);
    expect(fs.readFileSync(path.join(repo, "tail.txt"), "utf8")).toBe(before);
  });

  it("a multi-hunk patch: the first hunk's changed line decides", async () => {
    useLockDir();
    const { repo } = initRepo();
    commitFile(repo, "long.js", LONG_JS);
    const before = fs.readFileSync(path.join(repo, "long.js"), "utf8");
    const lines = LONG_JS.split("\n");
    const patchPath = realDiffPatch(
      repo,
      "long.js",
      LONG_JS.replace(lines[2], "const l3 = 999;").replace(
        lines[17],
        "const l18 = 999;",
      ),
    );
    // Two hunks, far enough apart that git does not merge them.
    expect(fs.readFileSync(patchPath, "utf8").match(/^@@ /gm)?.length).toBe(2);

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("survived");
    expect(result.mutant?.line).toBe(3);
    expect(result.mutant?.before).toBe("const l3 = 3;");
    expectLineQuotesBefore(before, result.mutant);
    expect(fs.readFileSync(path.join(repo, "long.js"), "utf8")).toBe(before);
  });

  it("a CRLF file, committed and patched as-is: the reported line keeps its own terminator", async () => {
    useLockDir();
    const { repo } = initRepo();
    // `initRepo` pins `core.autocrlf=false`, so these bytes go into the
    // index and come back out unchanged and the diff below carries the
    // CRLF endings the file really has.
    const crlf = ["line1", "line2", "line3", "line4", "line5", ""].join("\r\n");
    commitFile(repo, "crlf.txt", crlf);
    const before = fs.readFileSync(path.join(repo, "crlf.txt"), "utf8");
    expect(before).toBe(crlf);
    const patchPath = realDiffPatch(
      repo,
      "crlf.txt",
      crlf.replace("line3", "line3-mutated"),
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: undefined,
      }),
    );

    expect(result.status).toBe("survived");
    expect(result.mutant?.line).toBe(3);
    expect(result.mutant?.before).toBe("line3\r");
    expect(result.mutant?.after).toBe("line3-mutated\r");
    expectLineQuotesBefore(before, result.mutant);
    expect(fs.readFileSync(path.join(repo, "crlf.txt"), "utf8")).toBe(before);
  });
});

describe("probe(): patch writes ignore hostile global autocrlf and whitespace settings", () => {
  it("kills an inplace whitespace-only patch under GIT_CONFIG_GLOBAL and restores the LF target", async () => {
    useLockDir();
    const repo = initHostileGitConfigRepo();
    const logDir = makeTmpDir();
    const patchPath = path.join(logDir, "mutant.patch");
    patchFromWorkingCopy(
      repo,
      FIXTURE_JS.replace("  return n > 0;", "  return n > 0;  "),
      patchPath,
    );
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const result = await withHostileGitWriteConfig(() =>
      probe({
        form: "patch",
        patchPath,
        testCommand:
          "node -e \"if (require('fs').readFileSync('fixture.js','utf8').includes('return n > 0;  \\n')) process.exit(1)\"",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir,
      }),
    );

    expect(result.status).toBe("killed");
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("kills a worktree patch after syncing a whitespace-sensitive tracked diff under GIT_CONFIG_GLOBAL", async () => {
    useLockDir();
    const repo = initHostileGitConfigRepo();
    const logDir = makeTmpDir();
    const dirty = FIXTURE_JS.replace("  return n > 0;", "  return n > 0; ");
    fs.writeFileSync(path.join(repo, "fixture.js"), dirty);
    git(repo, ["add", "fixture.js"]);
    git(repo, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "patch base",
    ]);
    const patchPath = path.join(logDir, "mutant.patch");
    patchFromWorkingCopy(
      repo,
      dirty.replace("  return n > 0; ", "  return n > 0;  "),
      patchPath,
      dirty,
    );
    git(repo, ["reset", "--hard", "HEAD~1"]);
    fs.writeFileSync(path.join(repo, "fixture.js"), dirty);

    const result = await withHostileGitWriteConfig(() =>
      probe({
        form: "patch",
        patchPath,
        testCommand:
          "node -e \"if (require('fs').readFileSync('fixture.js','utf8').includes('return n > 0;  \\n')) process.exit(1)\"",
        isolation: "worktree",
        expect: "fail",
        cwd: repo,
        logDir,
      }),
    );

    expect(result.status).toBe("killed");
    expect(result.isolation.syncedTrackedFiles).toBe(1);
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(dirty);
  });
});

describe("probe(): -n passed alongside -p", () => {
  it("reports the patch's first changed line and warns, naming both numbers, when -n names a different one", async () => {
    useLockDir();
    const { repo } = initRepo();
    commitFile(repo, "long.js", LONG_JS);
    const before = fs.readFileSync(path.join(repo, "long.js"), "utf8");
    const lines = LONG_JS.split("\n");
    const patchPath = realDiffPatch(
      repo,
      "long.js",
      LONG_JS.replace(lines[11], "const l12 = 999;"),
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: 5,
      }),
    );

    expect(result.status).toBe("survived");
    expect(result.mutant?.line).toBe(12);
    expect(result.mutant?.before).toBe("const l12 = 12;");
    expectLineQuotesBefore(before, result.mutant);
    expect(
      result.warnings.some(
        (w) => w.includes("-n 5") && w.includes("first changed line 12"),
      ),
    ).toBe(true);
    // The evidence strings follow the reported line, never the -n.
    expect(result.mutation_probe?.mutant).toContain(":12:");
    expect(result.mutation_probe?.mutant).not.toContain(":5:");
  });

  it("adds no warning when -n names the same line the patch changes", async () => {
    useLockDir();
    const { repo } = initRepo();
    commitFile(repo, "long.js", LONG_JS);
    const before = fs.readFileSync(path.join(repo, "long.js"), "utf8");
    const lines = LONG_JS.split("\n");
    const patchPath = realDiffPatch(
      repo,
      "long.js",
      LONG_JS.replace(lines[11], "const l12 = 999;"),
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        file: undefined,
        line: 12,
      }),
    );

    expect(result.status).toBe("survived");
    expect(result.mutant?.line).toBe(12);
    expectLineQuotesBefore(before, result.mutant);
    expect(result.warnings.some((w) => w.includes("differs from"))).toBe(false);
  });
});

describe("probe(): -p combined with --allow-outside", () => {
  it("usage_error when -p is combined with --allow-outside", async () => {
    useLockDir();
    const { repo } = initRepo();
    const patchPath = path.join(makeTmpDir(), "unused.patch");
    fs.writeFileSync(patchPath, "");

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        allowOutside: true,
      }),
    );

    expect(result.status).toBe("usage_error");
  });
});

describe("probe(): -p patch paths reach git apply without a shell", () => {
  it("applies a patch whose own filename carries $(...) and a backtick, and executes neither", async () => {
    useLockDir();
    const { repo } = initRepo();
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const logDir = makeTmpDir();
    const patchDir = makeTmpDir();
    const fixtureLines = FIXTURE_JS.split("\n");

    // Both shell substitution forms, in the patch file's own name. `sh
    // -c` expands both even inside double quotes, so any scheme that
    // quotes this path into a shell command runs them; handing git an
    // argv array leaves no shell to expand anything. The payloads write
    // relative names because a filename cannot contain a path
    // separator, so the assertions below search every directory the
    // probe ran a command in.
    const patchPath = path.join(
      patchDir,
      "mutant$(touch injected-by-dollar.txt)`touch injected-by-backtick.txt`.patch",
    );
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        ` ${fixtureLines[0]}`,
        `-${fixtureLines[1]}`,
        "+  return false;",
        ` ${fixtureLines[2]}`,
      ].join("\n") + "\n",
    );

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        logDir,
      }),
    );

    // The security claim first, so a regression is reported as "the
    // payload ran" rather than as whatever the mangled path did next.
    for (const name of ["injected-by-dollar.txt", "injected-by-backtick.txt"]) {
      expect(findByName(logDir, name)).toEqual([]);
      expect(findByName(repo, name)).toEqual([]);
      expect(findByName(patchDir, name)).toEqual([]);
    }

    // And the patch itself still works: the path is passed through
    // intact, not sanitized into something git cannot open.
    expect(result.status).toBe("killed");
    expectLineQuotesBefore(before, result.mutant);
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  }, 20000);
});

describe("probe(): a signal while a library-mode probe is running", () => {
  it("resolves inconclusive/aborted with the target restored, and leaves the calling process alive (the exitOnSignal default)", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const before = fs.readFileSync(absFile, "utf8");
    const logDir = makeTmpDir();
    const ready = path.join(repo, "ready.txt");

    // The baseline (unmutated) finishes instantly; only the mutant run
    // signals readiness and then stays alive long enough to be
    // interrupted (self-terminating, so a run that never gets the signal
    // cannot hang the suite).
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "const content = fs.readFileSync('fixture.js', 'utf8');",
        "if (content.includes('SLOW_MARKER')) {",
        "  fs.writeFileSync('ready.txt', 'go');",
        "  setTimeout(() => { process.exit(0); }, 10000);",
        "} else { process.exit(0); }",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "slow test",
    ]);

    // A library caller: `probe()` with no `exitOnSignal`, so the SIGTERM
    // below must not end the process that called it. It runs in a
    // process of its own only so the signal can be aimed at exactly one
    // probe without touching the test runner.
    const scriptPath = path.join(makeTmpDir(), "library-probe.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        `import { probe } from ${JSON.stringify(pathToFileURL(DIST_INDEX).href)};`,
        "const result = await probe({",
        '  file: "fixture.js",',
        "  line: 2,",
        '  form: "replace",',
        '  replaceText: "  return false; // SLOW_MARKER",',
        '  testCommand: "node fixture.test.js",',
        '  isolation: "inplace",',
        '  expect: "fail",',
        `  cwd: ${JSON.stringify(repo)},`,
        `  logDir: ${JSON.stringify(logDir)},`,
        "});",
        "process.stdout.write(JSON.stringify(result));",
        "",
      ].join("\n"),
    );

    const child = spawn(process.execPath, [scriptPath], {
      cwd: repo,
      env: { ...process.env, AGENT_PRIMITIVES_LOCK_DIR: lockDir },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    const deadline = Date.now() + 20000;
    while (!fs.existsSync(ready)) {
      if (Date.now() > deadline) {
        throw new Error("the mutant-phase test never signalled readiness");
      }
      await sleep(50);
    }

    child.kill("SIGTERM");
    const [code, signal] = await new Promise<
      [number | null, NodeJS.Signals | null]
    >((resolve) => {
      child.on("close", (c, sig) => resolve([c, sig]));
    });

    // The default is `exitOnSignal: false`: the process that called
    // probe() finished normally and printed its result. With the default
    // flipped it would be gone with 143 and an empty stdout instead.
    expect(signal).toBeNull();
    expect(code).toBe(0);

    const result = JSON.parse(stdout) as ProbeResult;
    // Never killed: the interrupted test child exits non-zero, which
    // under --expect fail reads exactly like a mutant the suite caught.
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("aborted");
    expect(result.mutation_probe?.result).toBe("inconclusive");
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
    expect(readMarkerFor(fs.realpathSync(absFile))).toBeUndefined();
    expect(fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock"))).toEqual(
      [],
    );
  }, 60000);

  it("with --pre, an aborted library-mode run warns the build output may be stale instead of rebuilding or staying silent", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const before = fs.readFileSync(absFile, "utf8");
    const logDir = makeTmpDir();
    const ready = path.join(repo, "ready.txt");
    const markerPath = path.join(repo, "dist-marker.js");

    // Same shape as the test above: only the mutant-phase test (its
    // content carries SLOW_MARKER) signals readiness and then hangs
    // until interrupted.
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "const content = fs.readFileSync('fixture.js', 'utf8');",
        "if (content.includes('SLOW_MARKER')) {",
        "  fs.writeFileSync('ready.txt', 'go');",
        "  setTimeout(() => { process.exit(0); }, 10000);",
        "} else { process.exit(0); }",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "slow test",
    ]);

    // A library caller with `--pre`: stands in for a rebuild step, same
    // as the other rebuild tests in this file (`cp fixture.js
    // dist-marker.js`). Its own last run, before the mutant's test hung
    // and was interrupted, wrote `dist-marker.js` from the MUTATED
    // source -- exactly the stale build output the aborted-path warning
    // this test targets exists to name.
    const scriptPath = path.join(makeTmpDir(), "library-probe-pre.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        `import { probe } from ${JSON.stringify(pathToFileURL(DIST_INDEX).href)};`,
        "const result = await probe({",
        '  file: "fixture.js",',
        "  line: 2,",
        '  form: "replace",',
        '  replaceText: "  return false; // SLOW_MARKER",',
        '  testCommand: "node fixture.test.js",',
        '  preCommand: "cp fixture.js dist-marker.js",',
        '  isolation: "inplace",',
        '  expect: "fail",',
        `  cwd: ${JSON.stringify(repo)},`,
        `  logDir: ${JSON.stringify(logDir)},`,
        "});",
        "process.stdout.write(JSON.stringify(result));",
        "",
      ].join("\n"),
    );

    const child = spawn(process.execPath, [scriptPath], {
      cwd: repo,
      env: { ...process.env, AGENT_PRIMITIVES_LOCK_DIR: lockDir },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    const deadline = Date.now() + 20000;
    while (!fs.existsSync(ready)) {
      if (Date.now() > deadline) {
        throw new Error("the mutant-phase test never signalled readiness");
      }
      await sleep(50);
    }
    // The mutant's own `--pre` already ran (before its test started and
    // hung) by the time `ready.txt` exists: the marker now carries the
    // mutated source, not the original.
    const markerAtSignalTime = fs.readFileSync(markerPath, "utf8");
    expect(markerAtSignalTime).toContain("SLOW_MARKER");

    child.kill("SIGTERM");
    const [code, signal] = await new Promise<
      [number | null, NodeJS.Signals | null]
    >((resolve) => {
      child.on("close", (c, sig) => resolve([c, sig]));
    });

    expect(signal).toBeNull();
    expect(code).toBe(0);

    const result = JSON.parse(stdout) as ProbeResult;
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("aborted");
    // The target itself IS restored (this run's normal restore-on-abort
    // path), but the rebuild the signal check skips never ran, so this
    // must warn rather than either (a) claiming success it never
    // measured, or (b) staying silent about a build artifact that still
    // holds the mutant.
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
    expect(
      result.warnings.some((w) =>
        w.includes("--pre was re-run after the last mutant was restored"),
      ),
    ).toBe(false);
    expect(
      result.warnings.some((w) =>
        w.includes(
          "The working tree's build output may still be built from the mutant",
        ),
      ),
    ).toBe(true);
    // The build artifact was never touched by a rebuild: it still holds
    // exactly what the mutant's own `--pre` last wrote.
    expect(fs.readFileSync(markerPath, "utf8")).toBe(markerAtSignalTime);
    expect(fs.readFileSync(markerPath, "utf8")).toContain("SLOW_MARKER");
  }, 60000);
});

describe("probe(): the lock is keyed on the repository", () => {
  it("probe_in_progress when a second probe targets a different file in the same repository while the first is still running", async () => {
    useLockDir();
    const { repo } = initRepo();
    const otherFile = path.join(repo, "other.js");
    fs.writeFileSync(otherFile, "const x = 1;\n");
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "other"]);
    const beforeFixture = fs.readFileSync(
      path.join(repo, "fixture.js"),
      "utf8",
    );
    const beforeOther = fs.readFileSync(otherFile, "utf8");

    const first = probe(
      baseOptions(repo, { testCommand: "sleep 1 && node fixture.test.js" }),
    );
    // Give the first call a moment to acquire the lock before the second
    // one starts.
    await sleep(200);
    const second = await probe(
      baseOptions(repo, {
        file: "other.js",
        line: 1,
        replaceText: "const x = 2;",
      }),
    );

    // Two files, one working tree: the second probe would have built and
    // tested a tree carrying the first probe's mutation.
    expect(second.status).toBe("inconclusive");
    expect(second.reason).toBe("probe_in_progress");

    const firstResult = await first;
    expect(firstResult.status).toBe("killed");
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(
      beforeFixture,
    );
    expect(fs.readFileSync(otherFile, "utf8")).toBe(beforeOther);
  }, 20000);

  it("keys the lock on the target file outside a repository: a second probe on a different file proceeds", async () => {
    useLockDir();
    // No `git init`: there is no shared working tree to serialize on, so
    // the target file itself is the lock's identity.
    const dir = makeTmpDir();
    for (const name of ["a", "b"]) {
      fs.writeFileSync(
        path.join(dir, `${name}.js`),
        [
          "function value() {",
          "  return 1;",
          "}",
          `module.exports = { value };`,
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(dir, `${name}.test.js`),
        [
          "const assert = require('node:assert');",
          `const { value } = require('./${name}.js');`,
          "assert.strictEqual(value(), 1);",
          "",
        ].join("\n"),
      );
    }

    const first = probe({
      ...baseOptions(dir),
      file: "a.js",
      line: 2,
      replaceText: "  return 2;",
      testCommand: "sleep 1 && node a.test.js",
    });
    await sleep(200);
    const second = await probe({
      ...baseOptions(dir),
      file: "b.js",
      line: 2,
      replaceText: "  return 2;",
      testCommand: "node b.test.js",
    });

    expect(second.reason).not.toBe("probe_in_progress");
    expect(second.status).toBe("killed");
    expect((await first).status).toBe("killed");
  }, 20000);
});

describe("probe(): output that may be incomplete", () => {
  it("warns, naming the phase, when a run settled on exec's flush grace with a descendant still holding its pipes", async () => {
    useLockDir();
    const { repo } = initRepo();

    const actualExec =
      await vi.importActual<typeof import("../src/exec.js")>("../src/exec.js");
    const mockExec = vi.mocked(execCommand);
    let callCount = 0;
    mockExec.mockImplementation(
      async (...args: Parameters<typeof execCommand>) => {
        callCount += 1;
        const result = await actualExec.execCommand(...args);
        // Call 1 is the baseline test, call 2 the mutant-phase test:
        // marking only the second means the warning below can only have
        // come from the mutant run.
        return callCount === 2
          ? { ...result, outputMayBeIncomplete: true }
          : result;
      },
    );

    try {
      const result = await probe(baseOptions(repo));
      expect(result.status).toBe("killed");
      expect(
        result.warnings.some(
          (w) => w.startsWith("mutant:") && w.includes("may be incomplete"),
        ),
      ).toBe(true);
    } finally {
      mockExec.mockImplementation((...args: Parameters<typeof execCommand>) =>
        actualExec.execCommand(...args),
      );
    }
  }, 20000);
});

describe("probe(): an aborted run in the baseline phase and on --pre", () => {
  /** Runs `probe` with the nth `execCommand` call reported as aborted
   * (the shape `exec.ts` returns once its `signal` fired: killed child,
   * no exit code of its own), every other call running for real. */
  async function probeWithAbortedCall(
    nth: number,
    overrides: Partial<ProbeOptions>,
  ): Promise<ProbeResult> {
    const actualExec =
      await vi.importActual<typeof import("../src/exec.js")>("../src/exec.js");
    const mockExec = vi.mocked(execCommand);
    let callCount = 0;
    mockExec.mockImplementation(
      async (...args: Parameters<typeof execCommand>) => {
        callCount += 1;
        const result = await actualExec.execCommand(...args);
        return callCount === nth
          ? { ...result, aborted: true, exitCode: null }
          : result;
      },
    );
    try {
      const { repo } = initRepo();
      return await probe(baseOptions(repo, overrides));
    } finally {
      mockExec.mockImplementation((...args: Parameters<typeof execCommand>) =>
        actualExec.execCommand(...args),
      );
    }
  }

  it("an aborted baseline is inconclusive/aborted, not baseline_failed: nothing was learned about the test", async () => {
    useLockDir();
    // Call 1 with no --pre is the baseline test itself.
    const result = await probeWithAbortedCall(1, {});
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("aborted");
    expect(result.reason).not.toBe("baseline_failed");
    // The refusal text and the `--summary` note say the run was aborted,
    // not that it did not pass (which reads as a red suite); the single
    // warning keeps its count and text.
    expect(result.refusal).toBe("the baseline run was aborted");
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("the baseline run was aborted; see ");
    const lines = renderProbeSummary({
      status: result.status,
      reason: result.reason,
      refusal: result.refusal,
      warnings: result.warnings,
    })
      .trimEnd()
      .split("\n");
    expect(lines[lines.length - 1]).toBe("note: the baseline run was aborted");
  }, 20000);

  it("an aborted --pre in the baseline phase is inconclusive/aborted, not pre_failed", async () => {
    useLockDir();
    // With a --pre, call 1 is that --pre in the baseline phase.
    const result = await probeWithAbortedCall(1, { preCommand: "true" });
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("aborted");
    expect(result.reason).not.toBe("pre_failed");
  }, 20000);

  it("an aborted --pre in the mutant phase is inconclusive/aborted, and the target is restored", async () => {
    useLockDir();
    // Call order with a --pre: 1) baseline --pre, 2) baseline test,
    // 3) mutant --pre.
    const result = await probeWithAbortedCall(3, { preCommand: "true" });
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("aborted");
    expect(result.mutation_probe?.restored_verified).toBe(true);
  }, 20000);
});

/** The single-file patch every `-p` fixture below uses: it replaces
 * `fixture.js`'s line 2, exactly as the `replace` form would. */
function writeSingleLinePatch(patchPath: string): void {
  const fixtureLines = FIXTURE_JS.split("\n");
  fs.writeFileSync(
    patchPath,
    [
      "diff --git a/fixture.js b/fixture.js",
      "index 0000000..0000000 100644",
      "--- a/fixture.js",
      "+++ b/fixture.js",
      "@@ -1,3 +1,3 @@",
      ` ${fixtureLines[0]}`,
      `-${fixtureLines[1]}`,
      "+  return false;",
      ` ${fixtureLines[2]}`,
    ].join("\n") + "\n",
  );
}

// Tracks a spawned CLI's exit from spawn time, so a test can tell "the
// CLI already finished" from "the CLI is still running" at the moment it
// sends a signal. Registering the listener only after the signal would
// hang until the test timeout whenever the CLI had already exited.
function watchExit(child: ChildProcess): {
  exited: Promise<void>;
  assertStillRunning: () => void;
} {
  let done = false;
  const exited = new Promise<void>((resolve) => {
    child.on("exit", () => {
      done = true;
      resolve();
    });
  });
  return {
    exited,
    assertStillRunning: () => {
      if (done) {
        throw new Error(
          "the CLI finished before the signal was sent; the fixture delay was too short for this machine",
        );
      }
    },
  };
}

describe("probe(): the emergency restore is the last write to the target", () => {
  it("a signalled CLI probe whose test command traps SIGTERM and SIGINT leaves no descendant alive and leaves the target at its original content, even against a writer that outruns the restore", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const before = fs.readFileSync(absFile, "utf8");
    const ready = path.join(repo, "ready.txt");
    const heartbeat = path.join(repo, "heartbeat.txt");

    // Two writers, each aimed at one half of the guarantee.
    //
    // The test command itself TRAPS SIGTERM and SIGINT, so only SIGKILL
    // can end it, and it writes the target 2s in. A signal path that
    // sends SIGTERM and exits leaves it running (the escalation timer
    // dies with the process that scheduled it), and it then writes over
    // the restored file. Its heartbeat is the descendant-is-gone proof.
    //
    // The watcher is spawned INTO A PROCESS GROUP OF ITS OWN, so the
    // group kill cannot reach it, and it holds the test command's
    // inherited stdout/stderr. Its stdin is a pipe from the test
    // command: when that command dies, the pipe closes, the watcher
    // wakes on EOF and writes the target at once, then exits, which is
    // what finally lets the run settle. A restore that does not wait for
    // the run to settle therefore lands BEFORE that write and loses the
    // file; one that waits lands after it and wins.
    fs.writeFileSync(
      path.join(repo, "watcher.js"),
      [
        "const fs = require('node:fs');",
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        "  fs.writeFileSync('fixture.js', 'POISON_FROM_WATCHER\\n');",
        "  process.exit(0);",
        "});",
        "setTimeout(() => { process.exit(0); }, 15000);",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const content = fs.readFileSync('fixture.js', 'utf8');",
        "if (!content.includes('SLOW_MARKER')) { process.exit(0); }",
        "process.on('SIGTERM', () => {});",
        "process.on('SIGINT', () => {});",
        "spawn(process.execPath, ['watcher.js'], {",
        "  detached: true,",
        "  stdio: ['pipe', 'inherit', 'inherit'],",
        "});",
        "let n = 0;",
        "const tick = () => {",
        "  n += 1;",
        "  fs.writeFileSync('heartbeat.txt', String(n));",
        "};",
        "tick();",
        "setInterval(tick, 100);",
        "fs.writeFileSync('ready.txt', 'running');",
        "setTimeout(() => {",
        "  fs.writeFileSync('fixture.js', 'POISON_FROM_TEST_CHILD\\n');",
        "  process.exit(0);",
        "}, 2000);",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "trapping test command",
    ]);

    const child = spawn(
      "node",
      [
        CLI_PATH,
        "probe",
        "--file",
        "fixture.js",
        "-n",
        "2",
        "-r",
        "  return false; // SLOW_MARKER",
        "-t",
        "node fixture.test.js",
        "-i",
        "inplace",
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          AGENT_PRIMITIVES_LOCK_DIR: lockDir,
          // Shorter than the test command's 2s write, so a signal path
          // that fails to kill the trapping command gives up waiting,
          // restores and exits BEFORE that write lands, and the test
          // sees the poison. At the default bound it would restore
          // after the write and the survivor would go unnoticed.
          AGENT_PRIMITIVES_SIGNAL_SETTLE_BOUND_MS: "800",
        },
        stdio: "ignore",
      },
    );

    const watch = watchExit(child);

    // Readiness: the mutant-phase test is really running (and its
    // watcher spawned), not merely scheduled.
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(ready)) {
      if (Date.now() > deadline) {
        throw new Error("ready.txt never appeared before the deadline");
      }
      await sleep(50);
    }
    await sleep(150);

    // Fail fast, with a clear message, if the CLI already ran to the end:
    // otherwise the wait below would hang until the test timeout.
    watch.assertStillRunning();
    child.kill("SIGTERM");
    await watch.exited;

    // The restore was the last write: neither the out-of-group watcher's
    // write (which lands while the run is settling) nor anything else is
    // sitting on the target when the process is gone.
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
    expect(readMarkerFor(fs.realpathSync(absFile))).toBeUndefined();
    expect(fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock"))).toEqual(
      [],
    );

    // No descendant survived the exit: the trapping test command's
    // heartbeat has stopped, and its own delayed write never happens.
    const countAtExit = fs.existsSync(heartbeat)
      ? fs.readFileSync(heartbeat, "utf8")
      : "";
    // The signal lands about 160-200ms after the test command reports
    // ready, so waiting 2s covers a surviving command's 2s write with
    // margin (and its 100ms heartbeat many times over). The signal may be
    // delayed by about 1.8s before the command's own write would beat it.
    await sleep(2000);
    expect(
      fs.existsSync(heartbeat) ? fs.readFileSync(heartbeat, "utf8") : "",
    ).toBe(countAtExit);
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
  }, 40000);

  it("a CLI probe whose out-of-group descendant writes the target 500-800ms after EOF (past exec's 250ms flush grace) still has that write land before the restore: exit 143, empty stdout, target at its original content well past the delay, marker and lock gone", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const before = fs.readFileSync(absFile, "utf8");
    const ready = path.join(repo, "ready.txt");

    // The watcher holds the test command's inherited stdout/stderr (so
    // exec.ts cannot settle on `close`) and is spawned into a process
    // group of its own (so the SIGKILL group-kill this probe's signal
    // handler sends cannot reach it). It waits on its own stdin for EOF
    // (delivered once the test command dies) and only then, after a
    // delay comfortably past exec.ts's 250ms flush grace but well under
    // the 2000ms default settle bound, writes the target and exits --
    // which is what finally lets the run's stdio truly close. Before the
    // fix this pins, the signal handler awaited the run's own promise
    // (settled early by the flush grace) instead of true closure, so
    // this write landed AFTER the restore and the marker was already
    // gone.
    fs.writeFileSync(
      path.join(repo, "watcher.js"),
      [
        "const fs = require('node:fs');",
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        "  setTimeout(() => {",
        "    fs.writeFileSync('fixture.js', 'POISON_FROM_DELAYED_WATCHER\\n');",
        "    process.exit(0);",
        "  }, 650);",
        "});",
        "setTimeout(() => { process.exit(0); }, 15000);",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const content = fs.readFileSync('fixture.js', 'utf8');",
        "if (!content.includes('SLOW_MARKER')) { process.exit(0); }",
        "spawn(process.execPath, ['watcher.js'], {",
        "  detached: true,",
        "  stdio: ['pipe', 'inherit', 'inherit'],",
        "});",
        "fs.writeFileSync('ready.txt', 'running');",
        "setTimeout(() => { process.exit(0); }, 10000);",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "delayed watcher",
    ]);

    const child = spawn(
      "node",
      [
        CLI_PATH,
        "probe",
        "--file",
        "fixture.js",
        "-n",
        "2",
        "-r",
        "  return false; // SLOW_MARKER",
        "-t",
        "node fixture.test.js",
        "-i",
        "inplace",
      ],
      {
        cwd: repo,
        env: { ...process.env, AGENT_PRIMITIVES_LOCK_DIR: lockDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    const deadline = Date.now() + 15000;
    while (!fs.existsSync(ready)) {
      if (Date.now() > deadline) {
        throw new Error("ready.txt never appeared before the deadline");
      }
      await sleep(50);
    }
    await sleep(150);

    const signalledAt = Date.now();
    child.kill("SIGTERM");
    const [code] = await new Promise<[number | null]>((resolve) => {
      child.on("close", (c) => resolve([c]));
    });

    expect(code).toBe(143);
    expect(stdout).toBe("");
    // The CLI process itself exiting proves nothing about the watcher,
    // which is a fully independent (detached) process the exit does not
    // touch: a broken wait would let the CLI restore and exit around the
    // 250ms flush grace, well before the watcher's own 650ms write, and
    // reading the file immediately after `close` would then pass by
    // coincidence (the poison simply had not landed yet), not because
    // the fix held. Waiting out the watcher's own delay from the moment
    // of the signal (not from `close`) is what makes this assertion
    // discriminate: if the poison writer ever gets to run at all, it is
    // done well before this point either way.
    const elapsedSinceSignal = Date.now() - signalledAt;
    if (elapsedSinceSignal < 1200) {
      await sleep(1200 - elapsedSinceSignal);
    }
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
    expect(readMarkerFor(fs.realpathSync(absFile))).toBeUndefined();
    expect(fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock"))).toEqual(
      [],
    );
  }, 20000);

  it("a CLI probe whose out-of-group descendant holds stdio past the signal-settle bound still restores the target at exit, but keeps the marker and backup (a recovery trail), which doctor reports and the next probe recovers from", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const before = fs.readFileSync(absFile, "utf8");
    const ready = path.join(repo, "ready.txt");

    // AGENT_PRIMITIVES_SIGNAL_SETTLE_BOUND_MS shortens the bound this
    // probe's signal handler waits for true stdio closure, purely so
    // this test proves the past-the-bound path in milliseconds instead
    // of the real 2000ms default. The watcher holds stdio for 3000ms --
    // comfortably past the shortened 250ms bound -- so the handler is
    // guaranteed to give up before it closes.
    const shortBoundMs = 250;
    fs.writeFileSync(
      path.join(repo, "watcher.js"),
      ["setTimeout(() => { process.exit(0); }, 3000);", ""].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const content = fs.readFileSync('fixture.js', 'utf8');",
        "if (!content.includes('SLOW_MARKER')) { process.exit(0); }",
        "spawn(process.execPath, ['watcher.js'], {",
        "  detached: true,",
        "  stdio: ['ignore', 'inherit', 'inherit'],",
        "});",
        "fs.writeFileSync('ready.txt', 'running');",
        "setTimeout(() => { process.exit(0); }, 10000);",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "past the bound",
    ]);

    const child = spawn(
      "node",
      [
        CLI_PATH,
        "probe",
        "--file",
        "fixture.js",
        "-n",
        "2",
        "-r",
        "  return false; // SLOW_MARKER",
        "-t",
        "node fixture.test.js",
        "-i",
        "inplace",
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          AGENT_PRIMITIVES_LOCK_DIR: lockDir,
          AGENT_PRIMITIVES_SIGNAL_SETTLE_BOUND_MS: String(shortBoundMs),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    const deadline = Date.now() + 15000;
    while (!fs.existsSync(ready)) {
      if (Date.now() > deadline) {
        throw new Error("ready.txt never appeared before the deadline");
      }
      await sleep(50);
    }
    await sleep(150);

    child.kill("SIGTERM");
    const [code] = await new Promise<[number | null]>((resolve) => {
      child.on("close", (c) => resolve([c]));
    });

    // Even though the marker is kept, the CLI still ends deterministically
    // (mutual exclusion, the round-6 finding this closes) rather than
    // racing its own return against the handler's exit.
    expect(code).toBe(143);
    expect(stdout).toBe("");
    // The restore itself still succeeded (the watcher never touched the
    // target in this test; only its holding stdio open matters).
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);

    const marker = readMarkerFor(fs.realpathSync(absFile));
    expect(marker).toBeDefined();
    expect(fs.existsSync(marker!.backupPath)).toBe(true);
    // The lock itself is still released regardless: only the marker and
    // backup are the deliberate exception.
    expect(fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock"))).toEqual(
      [],
    );

    const doctorRun = await new Promise<{
      code: number | null;
      stdout: string;
    }>((resolve) => {
      const doctorChild = spawn("node", [CLI_PATH, "-C", repo, "doctor"], {
        env: { ...process.env, AGENT_PRIMITIVES_LOCK_DIR: lockDir },
        stdio: ["ignore", "pipe", "ignore"],
      });
      let out = "";
      doctorChild.stdout.setEncoding("utf8");
      doctorChild.stdout.on("data", (chunk: string) => {
        out += chunk;
      });
      doctorChild.on("close", (c) => resolve({ code: c, stdout: out }));
    });
    const doctorEnvelope = JSON.parse(doctorRun.stdout);
    const staleMarkerCheck = (
      doctorEnvelope.checks as Array<{
        name: string;
        ok: boolean;
        detail: string;
      }>
    ).find((c) => c.name === "stale-probe-marker");
    expect(staleMarkerCheck?.ok).toBe(false);
    expect(staleMarkerCheck?.detail).toContain("auto-recover");

    // The next probe on the same file recovers: the target already
    // matches the marker's own pre-mutation hash, so this is the
    // "already correct" recovery branch (no backup copy needed), not a
    // hash mismatch. Restore the real test file first: the past-the-bound
    // probe above overwrote it with the never-passing SLOW_MARKER
    // fixture, and this run needs a baseline that actually passes.
    fs.writeFileSync(path.join(repo, "fixture.test.js"), FIXTURE_TEST_JS);
    const recoveryRun = await new Promise<{
      code: number | null;
      stdout: string;
    }>((resolve) => {
      const recoveryChild = spawn(
        "node",
        [
          CLI_PATH,
          "probe",
          "--file",
          "fixture.js",
          "-n",
          "2",
          "-r",
          "  return false;",
          "-t",
          "node fixture.test.js",
          "-i",
          "inplace",
        ],
        {
          cwd: repo,
          env: { ...process.env, AGENT_PRIMITIVES_LOCK_DIR: lockDir },
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      let out = "";
      recoveryChild.stdout.setEncoding("utf8");
      recoveryChild.stdout.on("data", (chunk: string) => {
        out += chunk;
      });
      recoveryChild.on("close", (c) => resolve({ code: c, stdout: out }));
    });
    const recoveryEnvelope = JSON.parse(recoveryRun.stdout);
    expect(recoveryEnvelope.status).toBe("killed");
    expect(
      (recoveryEnvelope.warnings as string[]).some((w) =>
        w.includes("stale probe marker"),
      ),
    ).toBe(true);
    expect(readMarkerFor(fs.realpathSync(absFile))).toBeUndefined();
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
  }, 30000);

  it("a SIGTERM during the baseline phase of a plain, non-trapping test command exits 143 with empty stdout, even when the signal handler's own restore-then-exit is forced to be slower than the normal control flow's own return path", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const before = fs.readFileSync(absFile, "utf8");

    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      ["setTimeout(() => {}, 30000);", ""].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "plain slow baseline",
    ]);

    const child = spawn(
      "node",
      [
        CLI_PATH,
        "probe",
        "--file",
        "fixture.js",
        "-n",
        "2",
        "-r",
        "  return false;",
        "-t",
        "node fixture.test.js",
        "-i",
        "inplace",
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          AGENT_PRIMITIVES_LOCK_DIR: lockDir,
          // Same seam as the mutant-test-phase case below: without the
          // mutual-exclusion gate at this site, isHandling() being
          // deterministically true by the time either path reacts is
          // NOT by itself enough to make the exit code deterministic --
          // it only guarantees the gate CAN check the right thing, not
          // that the underlying process.exit race resolves the same way
          // every time. Artificially slowing the handler this way is
          // what actually proves the gate holds regardless of that
          // race, and reproduces the round-6 bug when it does not.
          AGENT_PRIMITIVES_TEST_HANDLER_DELAY_MS: "300",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    // The baseline phase has no readiness file of its own (it is the
    // very first thing the probe runs); this fixed wait just gives the
    // spawned node process time to actually start the test command
    // before the signal lands.
    await sleep(800);

    child.kill("SIGTERM");
    const [code] = await new Promise<[number | null]>((resolve) => {
      child.on("close", (c) => resolve([c]));
    });

    expect(code).toBe(143);
    expect(stdout).toBe("");
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
    expect(readMarkerFor(fs.realpathSync(absFile))).toBeUndefined();
    expect(fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock"))).toEqual(
      [],
    );
  }, 15000);

  it("a SIGTERM during a baseline that rewrites the single probe's one target restores it to its pre-baseline content, pinning armRestoreDuringBaseline's default", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const before = fs.readFileSync(absFile, "utf8");
    const heartbeat = path.join(repo, "heartbeat.txt");

    // The baseline command itself rewrites the target (a
    // formatter/codegen stand-in), then a heartbeat worker signals
    // readiness and keeps the process alive long enough for the signal
    // below to land mid-run, well after the target was rewritten. The
    // single probe's released contract is that a signal mid-baseline
    // restores its one target regardless of that rewrite:
    // `armRestoreDuringBaseline` stays at its default (`true`) here,
    // unlike a plan, which clears the slot before its own baseline (the
    // 2-file plan test above).
    fs.writeFileSync(
      path.join(repo, "baseline-worker.js"),
      [
        "const fs = require('node:fs');",
        "fs.appendFileSync('fixture.js', '// baseline-touched\\n');",
        // The readiness file is written only after the append above, so
        // its existence proves the rewrite already happened; one process
        // idles until the signal arrives.
        "fs.writeFileSync('heartbeat.txt', '1');",
        "setTimeout(() => { process.exit(0); }, 15000);",
        "",
      ].join("\n"),
    );

    const child = spawn(
      "node",
      [
        CLI_PATH,
        "probe",
        "--file",
        "fixture.js",
        "-n",
        "2",
        "-r",
        "  return false;",
        "-t",
        "node baseline-worker.js",
        "-i",
        "inplace",
      ],
      {
        cwd: repo,
        env: { ...process.env, AGENT_PRIMITIVES_LOCK_DIR: lockDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    // Readiness: the heartbeat file only appears once the baseline's
    // own rewrite has already happened and the process is idling, so
    // the signal below lands mid-baseline rather than at a guessed
    // moment.
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(heartbeat)) {
      if (Date.now() > deadline) {
        throw new Error("heartbeat.txt never appeared before the deadline");
      }
      await sleep(50);
    }
    await sleep(150);

    child.kill("SIGTERM");
    const [code] = await new Promise<[number | null]>((resolve) => {
      child.on("close", (c) => resolve([c]));
    });

    expect(code).toBe(143);
    expect(stdout).toBe("");
    // Restored to its pre-baseline content -- NOT left as the baseline
    // wrote it, the contract a plan deliberately does not share across
    // its own (possibly multiple) targets.
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
    expect(readMarkerFor(fs.realpathSync(absFile))).toBeUndefined();
    expect(fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock"))).toEqual(
      [],
    );
  }, 30000);

  it("a SIGTERM during the mutant-test phase of a plain, non-trapping test command exits 143 with empty stdout, and the target is restored, even when the signal handler's own restore-then-exit is forced to be slower than the normal control flow's own return path", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const before = fs.readFileSync(absFile, "utf8");
    const ready = path.join(repo, "ready.txt");

    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "const content = fs.readFileSync('fixture.js', 'utf8');",
        "if (content.includes('SLOW_MARKER')) {",
        "  fs.writeFileSync('ready.txt', 'go');",
        "  setTimeout(() => {}, 30000);",
        "} else { process.exit(0); }",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "plain slow mutant test",
    ]);

    const child = spawn(
      "node",
      [
        CLI_PATH,
        "probe",
        "--file",
        "fixture.js",
        "-n",
        "2",
        "-r",
        "  return false; // SLOW_MARKER",
        "-t",
        "node fixture.test.js",
        "-i",
        "inplace",
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          AGENT_PRIMITIVES_LOCK_DIR: lockDir,
          // Seam only: proves the mutual exclusion is a hard gate
          // (the normal flow never returns while the handler is
          // active), not a race this test happens to win by timing.
          // Without the gate, artificially slowing the handler this
          // way is exactly what lets the normal flow's own return
          // path finish first and print an envelope instead of
          // hanging, which is the round-6 bug this closes.
          AGENT_PRIMITIVES_TEST_HANDLER_DELAY_MS: "300",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    const deadline = Date.now() + 15000;
    while (!fs.existsSync(ready)) {
      if (Date.now() > deadline) {
        throw new Error("ready.txt never appeared before the deadline");
      }
      await sleep(50);
    }
    await sleep(150);

    child.kill("SIGTERM");
    const [code] = await new Promise<[number | null]>((resolve) => {
      child.on("close", (c) => resolve([c]));
    });

    expect(code).toBe(143);
    expect(stdout).toBe("");
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
    expect(readMarkerFor(fs.realpathSync(absFile))).toBeUndefined();
    expect(fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock"))).toEqual(
      [],
    );
  }, 20000);

  it("a signal during the real git apply leaves the target unmutated, and the apply never lands after the restore", async () => {
    const lockDir = useLockDir();
    const { repo } = initRepo();
    const absFile = path.join(repo, "fixture.js");
    const before = fs.readFileSync(absFile, "utf8");
    const patchPath = path.join(makeTmpDir(), "single-line.patch");
    writeSingleLinePatch(patchPath);

    // A PATH shim that widens the real apply's window: it delays only
    // when it is run from a git work tree (the real apply's cwd is the
    // repository root; the dry run's is a scratch directory with no
    // .git), so the dry run stays fast and only the one apply that
    // writes the real target sits in a signal's way.
    const realGit = execFileSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).trim();
    const shimDir = makeTmpDir();
    const applyStarted = path.join(repo, "apply-started.txt");
    // Written only when the real apply ran to completion. The apply is
    // killed as a process group, so a killed apply never writes it: the
    // test can tell an apply the signal stopped from one it merely outran.
    const applyFinished = path.join(repo, "apply-finished.txt");
    fs.writeFileSync(
      path.join(shimDir, "git"),
      [
        "#!/bin/sh",
        // Only the `git apply` that writes the target: any other git call
        // from the repository root, and a `--numstat`/`--check` dry run,
        // passes straight through, so both markers belong to that apply.
        // The package starts git as `git -C <repo> ...` from outside the
        // repository: enter it, as a child started there would be.
        'if [ "$1" = -C ]; then cd "$2"; fi',
        "is_apply=0",
        'for a in "$@"; do',
        '  case "$a" in',
        "    apply) is_apply=1 ;;",
        "    --numstat|--check|--stat|-R|--reverse) is_apply=0; break ;;",
        "  esac",
        "done",
        'if [ -d .git ] && [ "$is_apply" = 1 ]; then',
        `  printf running > ${JSON.stringify(applyStarted)}`,
        "  sleep 2",
        `  ${JSON.stringify(realGit)} "$@"`,
        "  rc=$?",
        `  printf done > ${JSON.stringify(applyFinished)}`,
        "  exit $rc",
        "fi",
        `exec ${JSON.stringify(realGit)} "$@"`,
        "",
      ].join("\n"),
    );
    fs.chmodSync(path.join(shimDir, "git"), 0o755);

    const child = spawn(
      "node",
      [
        CLI_PATH,
        "probe",
        "--file",
        "fixture.js",
        "-n",
        "2",
        "-p",
        patchPath,
        "-t",
        "node fixture.test.js",
        "-i",
        "inplace",
      ],
      {
        cwd: repo,
        env: {
          ...process.env,
          PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`,
          AGENT_PRIMITIVES_LOCK_DIR: lockDir,
          // Shorter than the shim's 2s sleep, so an apply that is not
          // killed makes the handler give up waiting and restore BEFORE
          // the apply lands, and the test sees the mutated target. At the
          // default bound it would wait the apply out and restore after.
          AGENT_PRIMITIVES_SIGNAL_SETTLE_BOUND_MS: "500",
        },
        stdio: "ignore",
      },
    );

    const watch = watchExit(child);

    // Readiness: the real apply is in flight (the shim is sleeping).
    const deadline = Date.now() + 25000;
    while (!fs.existsSync(applyStarted)) {
      if (Date.now() > deadline) {
        throw new Error("the real git apply never started before the deadline");
      }
      await sleep(50);
    }
    // The marker is up while the apply is in flight, and must not be
    // removed until the apply has settled and the restore is verified.
    expect(readMarkerFor(fs.realpathSync(absFile))).toBeDefined();

    // Fail fast, with a clear message, if the CLI already ran to the end:
    // otherwise the wait below would hang until the test timeout.
    watch.assertStillRunning();
    // The signal must land while the real apply is still in flight;
    // otherwise this run never exercises the abort path.
    if (fs.existsSync(applyFinished)) {
      throw new Error(
        "the real git apply finished before the signal was sent; the shim delay was too short for this machine",
      );
    }
    child.kill("SIGTERM");
    await watch.exited;

    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
    // Past the shim's own delay: an apply that was not killed with the
    // process would run to completion here and mutate the target with
    // nothing left to restore it.
    // The signal lands within about 100ms of the apply starting, so
    // waiting 2s outlasts the shim's 2s sleep with margin.
    await sleep(2000);
    expect(fs.readFileSync(absFile, "utf8")).toBe(before);
    // The apply was killed, not merely outrun by the restore.
    expect(fs.existsSync(applyFinished)).toBe(false);
    expect(readMarkerFor(fs.realpathSync(absFile))).toBeUndefined();
    expect(fs.readdirSync(lockDir).filter((f) => f.endsWith(".lock"))).toEqual(
      [],
    );
  }, 60000);
});

describe("probe(): a git apply stopped by its own bound", () => {
  it("reports git_apply_timeout, not mutant_not_applicable, when the real apply is killed by its timeout", async () => {
    useLockDir();
    const { repo } = initRepo();
    const target = path.join(repo, "fixture.js");
    const before = fs.readFileSync(target, "utf8");
    const patchPath = path.join(makeTmpDir(), "single-line.patch");
    writeSingleLinePatch(patchPath);

    // The apply that hit its bound and was killed: a non-zero exit with
    // `timedOut`, which is exactly what run.ts reports for one.
    vi.mocked(applyPatchForReal).mockImplementationOnce(
      async (_patchPath, _root, logDir) => ({
        exitCode: null,
        durationMs: 10,
        stdout: "",
        stderr: "",
        logPath: path.join(logDir, "apply.log"),
        timedOut: true,
        aborted: false,
        outputTruncated: false,
        logWriteFailed: false,
        stdioClosed: true,
      }),
    );

    const result = await probe(
      baseOptions(repo, { form: "patch", replaceText: undefined, patchPath }),
    );

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("git_apply_timeout");
    expect(result.reason).not.toBe("mutant_not_applicable");
    expect(result.warnings.some((w) => w.includes("timeout"))).toBe(true);
    // Nothing was mutated, and the marker was cleared by the verified
    // restore the timeout path runs.
    expect(fs.readFileSync(target, "utf8")).toBe(before);
    expect(readMarkerFor(fs.realpathSync(target))).toBeUndefined();
  }, 20000);
});

describe("probe(): gitApplyTimeoutMs derivation at the probe entry", () => {
  it("threads --timeout through to both computeMutant's dry run and the real apply", async () => {
    useLockDir();
    const { repo } = initRepo();
    const patchPath = path.join(makeTmpDir(), "single-line.patch");
    writeSingleLinePatch(patchPath);
    const timeoutMs = 4321;

    const result = await probe(
      baseOptions(repo, {
        form: "patch",
        replaceText: undefined,
        patchPath,
        timeoutMs,
      }),
    );

    expect(result.status).toBe("killed");
    expectLineQuotesBefore(FIXTURE_JS, result.mutant);
    expect(vi.mocked(computeMutant)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ timeoutMs }),
    );
    expect(vi.mocked(applyPatchForReal)).toHaveBeenCalledWith(
      patchPath,
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ timeoutMs }),
    );
  }, 20000);

  it("falls back to DEFAULT_GIT_APPLY_TIMEOUT_MS for both calls when no --timeout is given", async () => {
    useLockDir();
    const { repo } = initRepo();
    const patchPath = path.join(makeTmpDir(), "single-line.patch");
    writeSingleLinePatch(patchPath);

    const result = await probe(
      baseOptions(repo, { form: "patch", replaceText: undefined, patchPath }),
    );

    expect(result.status).toBe("killed");
    expectLineQuotesBefore(FIXTURE_JS, result.mutant);
    expect(vi.mocked(computeMutant)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ timeoutMs: DEFAULT_GIT_APPLY_TIMEOUT_MS }),
    );
    expect(vi.mocked(applyPatchForReal)).toHaveBeenCalledWith(
      patchPath,
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ timeoutMs: DEFAULT_GIT_APPLY_TIMEOUT_MS }),
    );
  }, 20000);
});

describe("installCrashHandlers(): re-entrancy", () => {
  it("a second signal arriving within a few ms of the first, while it is still being handled, is ignored: exactly one abort, one wait, one restore attempt, one release, and one exit", async () => {
    let abortCount = 0;
    let waitCount = 0;
    let restoreCount = 0;
    let releaseCount = 0;
    const exitCalls: number[] = [];
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      exitCalls.push(code ?? 0);
      return undefined as never;
    }) as never);

    const crashHandlers = installCrashHandlers(
      () => ({
        restore: () => {
          restoreCount += 1;
          return true;
        },
        targetPath: "/dev/null",
        markerKey: "re-entrancy-test",
        backupPath: "/dev/null",
        preHash: "irrelevant-since-restore-is-stubbed",
      }),
      () => {
        releaseCount += 1;
      },
      () => {
        abortCount += 1;
      },
      async () => {
        waitCount += 1;
        return true;
      },
      true,
      async () => {
        // No worktree session in this test; a no-op cleanup mirrors what
        // `probe()` itself passes when `wtWorktreePath` was never set.
      },
    );
    try {
      // Both signals land in the same tick, before the handler's own
      // async body has run past its first `await`: exactly the window
      // `handling` guards.
      process.emit("SIGTERM" as never);
      process.emit("SIGTERM" as never);
      await crashHandlers.handled;
      // The handler's own restore is stubbed to succeed synchronously,
      // but `sha256File` against a real path still runs (`/dev/null`
      // hashes to a fixed value, never `preHash`), so `verified` is
      // false and the marker is deliberately kept -- irrelevant to this
      // test, which only counts how many times each step ran.
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(abortCount).toBe(1);
      expect(waitCount).toBe(1);
      expect(restoreCount).toBe(1);
      expect(releaseCount).toBe(1);
      expect(exitCalls).toEqual([143]);
    } finally {
      crashHandlers.remove();
      exitSpy.mockRestore();
    }
  });

  it("holds the exit for at most 2000 ms when AGENT_PRIMITIVES_TEST_HANDLER_DELAY_MS asks for more", async () => {
    const exitCalls: number[] = [];
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      exitCalls.push(code ?? 0);
      return undefined as never;
    }) as never);
    vi.stubEnv("AGENT_PRIMITIVES_TEST_HANDLER_DELAY_MS", "600000");
    vi.useFakeTimers();
    const crashHandlers = installCrashHandlers(
      () => null,
      () => {},
      () => {},
      async () => true,
      true,
      async () => {},
    );
    try {
      process.emit("SIGTERM" as never);
      await vi.advanceTimersByTimeAsync(1999);
      expect(exitCalls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(exitCalls).toEqual([143]);
    } finally {
      crashHandlers.remove();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      exitSpy.mockRestore();
    }
  });
});

describe("signalSettleBoundMs(): clamped below exec's stdio watch bound", () => {
  const SETTLE = "AGENT_PRIMITIVES_SIGNAL_SETTLE_BOUND_MS";
  const WATCH = "AGENT_PRIMITIVES_STDIO_WATCH_BOUND_MS";
  const saved: Record<string, string | undefined> = {};

  function setEnv(name: string, value: string | undefined): void {
    if (!(name in saved)) saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const name of Object.keys(saved)) delete saved[name];
  });

  it("defaults to 2000ms, below the default 10s watch bound", () => {
    setEnv(SETTLE, undefined);
    setEnv(WATCH, undefined);
    expect(signalSettleBoundMs()).toBe(2000);
    expect(signalSettleBoundMs()).toBeLessThan(stdioWatchBoundMs());
  });

  it("honours a shorter override as given", () => {
    setEnv(SETTLE, "150");
    setEnv(WATCH, undefined);
    expect(signalSettleBoundMs()).toBe(150);
  });

  it.each([
    { settle: "3000", watch: undefined, watchMs: 10000, settleMs: 2000 },
    { settle: "600000", watch: "600000", watchMs: 10000, settleMs: 2000 },
    { settle: undefined, watch: "600000", watchMs: 10000, settleMs: 2000 },
    { settle: "5000", watch: "300", watchMs: 300, settleMs: 299 },
  ])(
    "an override never lengthens a wait (settle $settle, watch $watch)",
    ({ settle, watch, watchMs, settleMs }) => {
      setEnv(SETTLE, settle);
      setEnv(WATCH, watch);
      expect(stdioWatchBoundMs()).toBe(watchMs);
      expect(signalSettleBoundMs()).toBe(settleMs);
    },
  );

  it("clamps the default too when the watch bound itself is shortened", () => {
    setEnv(SETTLE, undefined);
    setEnv(WATCH, "300");
    expect(signalSettleBoundMs()).toBe(299);
  });

  it("falls back to the default for a garbage override", () => {
    setEnv(WATCH, undefined);
    for (const garbage of ["", "abc", "-5", "0", "NaN", "Infinity"]) {
      setEnv(SETTLE, garbage);
      expect(signalSettleBoundMs()).toBe(2000);
    }
  });
});

describe("probe(): the single-mutant result is what it was before the plan runner", () => {
  // The mutant step (`prepareMutant`/`runMutantAttempt`) and the run
  // controller were extracted out of `probe()` so a `--plan` run could
  // reuse them. This test is the guard on that extraction: it replays
  // four fixtures through `probe()` and compares them against the
  // results the package produced at master a908951, before the
  // extraction, recorded in
  // `test/fixtures/single-probe-result-master-a908951.json`.
  //
  // Everything is compared: status, reason, warnings, the mutant, the
  // `mutation_probe` strings, both phases and the isolation field. Only
  // what cannot be reproduced twice is normalized away -- durations and
  // the random parts of temp/log paths -- so a real change to the
  // single-mutant path is a diff here rather than a silent drift.
  //
  // `inplaceBaselineFailed`'s own recorded `mutant` field is the one
  // deliberate exception: master a908951 never reported `mutant` for
  // `baseline_failed` (`REFUSAL_RESULT_SHAPE`'s predecessor, a per-call
  // `reportsMutant` flag, left it unset there), which is exactly the
  // inconsistency this task's contract fixes -- `mutant` and
  // `mutation_probe` now agree for every baseline-phase refusal. The
  // fixture was updated to add it rather than left to fail forever.
  //
  // `isolation.linkedNamedBy` is the second such update, and for the
  // same reason: it is a field the envelope gained (the provenance of
  // every link repository content asked for), so every recorded
  // `isolation` block carries it as the empty list none of these four
  // runs has anything to put in. Adding a field is the change this
  // fixture is meant to SHOW rather than hide; what it still catches is
  // an unannounced change to any field that was already there.
  //
  // `mutation_probe.expectation` is the third such update (task
  // `aef31231`): `killed`/`status` now always report the mutant's own
  // actual outcome, independent of `--expect`, and `expectation`
  // (`"met"`/`"violated"`) carries the separate "did that outcome match
  // `--expect`" question the old, now-corrected `status` used to
  // conflate. The fixture's `killed`/`survived` entries were updated to
  // add it (all four fixtures ran under the default `--expect fail`, so
  // `expectation` agrees with `status` in every case: `killed` ->
  // `"met"`, `survived` -> `"violated"`); `inplaceBaselineFailed` gets
  // none, since `expectation` is only ever present alongside a real
  // `killed`/`survived` verdict.
  // Worktree isolation also reports both Git metadata lookup logs. Those
  // are part of the observed worktree result, retained in the fixture.
  const RECORDED = JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        "fixtures",
        "single-probe-result-master-a908951.json",
      ),
      "utf8",
    ),
  ) as Record<string, unknown>;

  const ENVELOPE_FIXTURE_JS = [
    "function isPositive(n) {",
    "  return n > 0;",
    "}",
    "module.exports = { isPositive };",
    "",
  ].join("\n");
  // Exits non-zero without printing anything, so the recorded
  // `stdoutTail`/`stderrTail` carry no node-version-specific text.
  const ENVELOPE_FIXTURE_TEST_JS = [
    "const { isPositive } = require('./fixture.js');",
    "if (isPositive(5) !== true) process.exit(1);",
    "if (isPositive(-5) !== false) process.exit(1);",
    "",
  ].join("\n");

  function initEnvelopeRepo(): string {
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    git(repo, ["config", "diff.noprefix", "false"]);
    git(repo, ["config", "diff.mnemonicPrefix", "false"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    fs.writeFileSync(path.join(repo, "fixture.js"), ENVELOPE_FIXTURE_JS);
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      ENVELOPE_FIXTURE_TEST_JS,
    );
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    return repo;
  }

  function normalize(
    result: ProbeResult,
    repo: string,
    logDir: string,
  ): unknown {
    let json = JSON.stringify(result);
    for (const [needle, token] of [
      [fs.realpathSync(logDir), "<LOGS>"],
      [logDir, "<LOGS>"],
      [fs.realpathSync(repo), "<REPO>"],
      [repo, "<REPO>"],
    ] as const) {
      json = json.split(needle).join(token);
    }
    json = json
      .replace(/exec-\d+-[a-z0-9]+\.log/g, "exec-<id>.log")
      .replace(/argv-\d+-[a-z0-9]+\.log/g, "argv-<id>.log")
      .replace(/patch-list-[A-Za-z0-9]+/g, "patch-list-<id>")
      .replace(/mutant-dry-run-[A-Za-z0-9]+/g, "mutant-dry-run-<id>")
      .replace(/wt-[0-9a-f-]{36}/g, "wt-<id>");
    const value: unknown = JSON.parse(json);
    const zeroDurations = (node: unknown): void => {
      if (node && typeof node === "object") {
        const record = node as Record<string, unknown>;
        for (const key of Object.keys(record)) {
          if (key === "durationMs" || key === "totalDurationMs") {
            record[key] = 0;
          } else zeroDurations(record[key]);
        }
      }
    };
    zeroDurations(value);
    return value;
  }

  it("reproduces the inplace kill recorded before the extraction", async () => {
    useLockDir();
    const repo = initEnvelopeRepo();
    const logDir = makeTmpDir();
    const result = await probe({
      file: "fixture.js",
      line: 2,
      form: "replace",
      replaceText: "  return false;",
      testCommand: "node fixture.test.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir,
    });
    expect(normalize(result, repo, logDir)).toEqual(
      RECORDED.inplaceReplaceKilled,
    );
  }, 30000);

  it("reproduces the worktree -p kill recorded before the extraction", async () => {
    useLockDir();
    const repo = initEnvelopeRepo();
    const logDir = makeTmpDir();
    fs.mkdirSync(logDir, { recursive: true });
    const target = path.join(repo, "fixture.js");
    fs.writeFileSync(
      target,
      ENVELOPE_FIXTURE_JS.replace("  return n > 0;", "  return false;"),
    );
    const diff = gitOutput(repo, ["diff", "--", "fixture.js"]);
    git(repo, ["checkout", "--", "fixture.js"]);
    const patchPath = path.join(logDir, "mutant.patch");
    fs.writeFileSync(patchPath, diff);

    const result = await probe({
      form: "patch",
      patchPath,
      testCommand: "node fixture.test.js",
      isolation: "worktree",
      expect: "fail",
      cwd: repo,
      logDir,
    });
    expect(normalize(result, repo, logDir)).toEqual(
      RECORDED.worktreePatchKilled,
    );
  }, 60000);

  it("reproduces the survivor and the failing baseline recorded before the extraction", async () => {
    useLockDir();
    const repo = initEnvelopeRepo();
    const logDir = makeTmpDir();
    const survived = await probe({
      file: "fixture.js",
      line: 4,
      form: "replace",
      replaceText: "module.exports = { isPositive, extra: 1 };",
      testCommand: "node fixture.test.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir,
    });
    expect(normalize(survived, repo, logDir)).toEqual(
      RECORDED.inplaceReplaceSurvived,
    );

    const repo2 = initEnvelopeRepo();
    const logDir2 = makeTmpDir();
    const baselineFailed = await probe({
      file: "fixture.js",
      line: 2,
      form: "replace",
      replaceText: "  return false;",
      testCommand: "exit 1",
      isolation: "inplace",
      expect: "fail",
      cwd: repo2,
      logDir: logDir2,
    });
    // `refusal` (the refusal's own text, a library-result field the
    // `--summary` note reads) is the one addition to the recorded
    // `baseline_failed` result: the baseline gate now names itself there
    // instead of leaving the note to its first warning.
    expect(normalize(baselineFailed, repo2, logDir2)).toEqual({
      ...(RECORDED.inplaceBaselineFailed as Record<string, unknown>),
      refusal: "the baseline run did not pass",
    });
  }, 30000);
});

describe("probe(): totalDurationMs", () => {
  it("is a non-negative number on every outcome, including a failing baseline", async () => {
    useLockDir();
    const { repo } = initRepo();

    const killed = await probe(baseOptions(repo));
    expect(typeof killed.totalDurationMs).toBe("number");
    expect(killed.totalDurationMs).toBeGreaterThanOrEqual(0);

    const { repo: repo2 } = initRepo();
    const baselineFailed = await probe(
      baseOptions(repo2, { testCommand: "exit 1" }),
    );
    expect(typeof baselineFailed.totalDurationMs).toBe("number");
    expect(baselineFailed.totalDurationMs).toBeGreaterThanOrEqual(0);
  });

  // A mutation that discards `totalDurationMs` and reports a constant
  // (e.g. `0 * (Date.now() - start)`) satisfies "a non-negative number"
  // above just as well as a real measurement does; this asserts a
  // lower bound tied to the test command's own deliberately slow,
  // synchronous busy-wait instead, so a constant (or any measurement
  // that does not actually span both the baseline and the mutant run)
  // fails it. Two runs of >=150ms each (the baseline, then the mutant)
  // give a wide margin under the 200ms bound: real CI slowness pushes
  // the total well past it, never under it, so this does not calibrate
  // to run-to-run noise the way a byte-count ceiling would.
  it("reflects real wall-clock time: at least the two full runs of a deliberately slow test command", async () => {
    useLockDir();
    const { repo } = initRepo();
    const busyWaitMs = 150;

    const result = await probe(
      baseOptions(repo, {
        testCommand: `node -e "const t=Date.now();while(Date.now()-t<${busyWaitMs});process.exit(0)"`,
        expect: "pass",
      }),
    );

    expect(result.totalDurationMs).toBeGreaterThanOrEqual(2 * busyWaitMs);
  });
});

describe("probe(): --pass-regex", () => {
  /** The warning a run that reported no exit code of its own carries,
   * on either side. Shared by the timeout and signal blocks below: the
   * timeout block asserts its ABSENCE (this package's own `--timeout`
   * reports itself through `timedOut`), the signal block its presence. */
  const NO_EXIT_CODE_SIGNAL_WARNING =
    /terminated by a signal, no exit code was reported/;

  // The motivating case (GitHub issue #225): phpunit 9.6 prints its usual
  // green summary but still exits 1 because of deprecation notices.
  // `RUNNER_JS` reproduces that exact shape (a real pass, wrong exit code)
  // without needing phpunit itself: a pure text/exit-code fixture is enough to
  // provoke the predicate. Every fixture below mutates line 2 or line 4, never
  // anything else.
  const RUNNER_JS = [
    "function summary() {",
    '  return "OK (3 tests, 5 assertions)";',
    "}",
    "console.log(summary());",
    "process.exit(1);",
    "",
  ].join("\n");

  function initRunnerRepo(): { repo: string } {
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    fs.writeFileSync(path.join(repo, "runner.js"), RUNNER_JS);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    return { repo };
  }

  /** Mutates line 2 to print `FAILURES!` instead of the green summary,
   * by default: the fixture pair's own "flips the output" mutant. */
  function runnerOptions(
    repo: string,
    overrides: Partial<ProbeOptions> = {},
  ): ProbeOptions {
    return {
      file: "runner.js",
      line: 2,
      form: "replace",
      replaceText: '  return "FAILURES!";',
      testCommand: "node runner.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
      ...overrides,
    };
  }

  it("without --pass-regex, the fake phpunit-style runner (green suite, exit 1) reports baseline_failed", async () => {
    useLockDir();
    const { repo } = initRunnerRepo();

    const result = await probe(runnerOptions(repo));

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("baseline_failed");
    expect(result.baseline?.exitCode).toBe(1);
  });

  it("with --pass-regex, the same baseline passes despite exit 1 (warning names the exit code), and the FAILURES! mutant is killed", async () => {
    useLockDir();
    const { repo } = initRunnerRepo();

    const result = await probe(runnerOptions(repo, { passRegex: /^OK \(/ }));

    expect(result.baseline?.exitCode).toBe(1);
    expect(result.status).toBe("killed");
    expect(result.reason).toBeUndefined();
    expect(result.test?.exitCode).toBe(1);
    expect(
      result.warnings.some(
        (w) =>
          w.includes("--pass-regex") &&
          w.includes("deprecation-notice noise") &&
          w.includes("exit code (1)"),
      ),
    ).toBe(true);
    // Exact-string pin on the generic (non-signal-band) branch of the
    // shared `nonZeroPassWarning` helper (`src/pass-regex.ts`): a subject-
    // string drift there (e.g. "the baseline output" losing its article,
    // or "treated as a pass" being reworded) fails this assertion instead
    // of slipping past the loose `.includes` checks above.
    expect(
      result.warnings.some((w) =>
        w.startsWith(
          "--pass-regex (^OK \\() matched the baseline output despite a non-zero exit code (1); treated as a pass (e.g. deprecation-notice noise), not a failure; see ",
        ),
      ),
    ).toBe(true);
  });

  it("--expect pass reports the same --pass-regex outcome, with expectation violated", async () => {
    useLockDir();
    const { repo } = initRunnerRepo();

    const result = await probe(
      runnerOptions(repo, { passRegex: /^OK \(/, expect: "pass" }),
    );

    // The mutant's own output ("FAILURES!") does not match the regex,
    // so it "failed" the predicate: `killed`, the same actual outcome
    // as the default `--expect fail` run above, regardless of
    // `--expect`. `--expect pass` wanted the opposite, so the
    // expectation is violated.
    expect(result.status).toBe("killed");
    expect(result.mutation_probe?.expectation).toBe("violated");
  });

  it("a mutant whose run crashes (no output, exit 2) is reported killed, the crash named in a warning, distinguishable from a real test failure via test.exitCode and the empty test.stdoutTail/stderrTail", async () => {
    useLockDir();
    const { repo } = initRunnerRepo();

    const result = await probe(
      runnerOptions(repo, {
        passRegex: /^OK \(/,
        line: 4,
        replaceText: "process.exit(2);",
      }),
    );

    expect(result.status).toBe("killed");
    expect(result.test?.exitCode).toBe(2);
    expect(result.test?.stdoutTail).toBe("");
    expect(result.test?.stderrTail).toBe("");
    expect(
      result.warnings.some(
        (w) => /no output at all/.test(w) && /exit code 2/.test(w),
      ),
    ).toBe(true);
  });

  it("a zero exit with no --pass-regex match is still a failure (baseline_failed), not a silent pass", async () => {
    useLockDir();
    const { repo } = initRepo();

    const result = await probe(
      baseOptions(repo, {
        testCommand: "node -e \"console.log('done')\"",
        passRegex: /^OK \(/,
      }),
    );

    expect(result.baseline?.exitCode).toBe(0);
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("baseline_failed");
  });

  describe("timeout interaction: a matching pattern must not paper over a hang", () => {
    /** The `--timeout` of the runs below that hang. The runner has to print
     * its matching line before the bound fires, or the cases would not
     * exercise "matched, then hung": 3 s leaves a loaded host time to start
     * node and run one `console.log`, and is short enough that each hanging
     * run (killed at the bound) ends well inside the cases' own time limit
     * of 20 s. */
    const HANG_TIMEOUT_MS = 3000;

    // A runner that prints its green summary line and then never exits.
    // A predicate reading `!aborted && !matched` alone would call this a
    // PASSING baseline (the hang happened after the matching line was
    // printed) despite `timedOut: true` and `exitCode: null`, and the
    // probe would go on to apply a mutant against a suite that never
    // actually finished running once.
    const HANGING_RUNNER_JS = [
      'console.log("OK (3 tests, 5 assertions)");',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n");

    function initHangingRunnerRepo(): { repo: string } {
      const repo = makeTmpDir();
      git(repo, ["init", "-q"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "test"]);
      fs.writeFileSync(path.join(repo, "runner.js"), HANGING_RUNNER_JS);
      git(repo, ["add", "-A"]);
      git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
      return { repo };
    }

    it("a baseline that matches then hangs is baseline_failed under --timeout, not a silent pass, and gets no '(null)' exit-code prose", async () => {
      useLockDir();
      const { repo } = initHangingRunnerRepo();

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        timeoutMs: HANG_TIMEOUT_MS,
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.baseline?.timedOut).toBe(true);
      expect(result.baseline?.exitCode).toBeNull();
      // Neither the "did not match" miss warning (the pattern DID
      // match) nor the "(null)" exit-code prose (this baseline never
      // reached the code path that names an exit code at all) may
      // appear.
      expect(
        result.warnings.some(
          (w) => w.includes("--pass-regex") && w.includes("did not match"),
        ),
      ).toBe(false);
      expect(result.warnings.some((w) => w.includes("(null)"))).toBe(false);
      // Nor the signal warning: this run reported no exit code because
      // this package's own `--timeout` killed it, which `baseline
      // .timedOut` already says. The warning is reserved for a kill
      // this package did not make, so a caller cannot read "something
      // outside killed the run" out of an ordinary timeout.
      expect(
        result.warnings.some((w) => NO_EXIT_CODE_SIGNAL_WARNING.test(w)),
      ).toBe(false);
    }, 20000);

    it("the same shape without --pass-regex is also baseline_failed under --timeout (the plain exit-code path already handled this)", async () => {
      useLockDir();
      const { repo } = initHangingRunnerRepo();

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        timeoutMs: HANG_TIMEOUT_MS,
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.baseline?.timedOut).toBe(true);
      expect(result.baseline?.exitCode).toBeNull();
    }, 20000);

    it("mirrors on the mutant side: a mutant run that matches then hangs is inconclusive/timeout", async () => {
      useLockDir();
      // A quick, genuinely passing baseline (prints the matching line
      // and exits 0 immediately), so the probe proceeds to the mutant.
      const repo = makeTmpDir();
      git(repo, ["init", "-q"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "test"]);
      fs.writeFileSync(
        path.join(repo, "runner.js"),
        'console.log("OK (3 tests, 5 assertions)");\n',
      );
      git(repo, ["add", "-A"]);
      git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        // The mutant also prints the matching line, but then hangs:
        // the mutant run must time out, not be read as a false pass
        // via the regex match that happened before the hang.
        replaceText: HANGING_RUNNER_JS.trimEnd(),
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        timeoutMs: HANG_TIMEOUT_MS,
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("timeout");
      expect(result.test?.timedOut).toBe(true);
      expect(result.test?.exitCode).toBeNull();
      // The mutant-side mirror of the absence assertion above: an
      // ordinary `--timeout` kill carries no "terminated by a signal"
      // warning, since `test.timedOut` already reports this package's
      // own bound having fired.
      expect(
        result.warnings.some((w) => NO_EXIT_CODE_SIGNAL_WARNING.test(w)),
      ).toBe(false);
    }, 20000);

    it("a hanging baseline with BOTH regexes stays baseline_failed: a run that never finished is not reclassified by what its own cut-short tail happens to contain", async () => {
      useLockDir();
      const { repo } = initHangingRunnerRepo();

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        timeoutMs: HANG_TIMEOUT_MS,
        passRegex: /^OK \(/,
        // The evidence regex misses, because the hung run never got far
        // enough to print it. Reclassifying on that miss would report
        // `baseline_evidence_not_matched` -- a finding about the
        // pattern -- for a baseline that simply never finished, instead
        // of the one thing actually measured (the run hit its bound and
        // was killed).
        requireBaselineEvidence: /this text never appears/,
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.baseline?.timedOut).toBe(true);
      expect(result.baseline?.exitCode).toBeNull();
    }, 20000);

    it("a baseline that matches, TRAPS the timeout signal and exits with a code of its own is still baseline_failed: `timedOut` carries this on its own, with no `null` exit code to fall back on", async () => {
      useLockDir();
      const { repo } = initHangingRunnerRepo();

      // The plain hanging shape ends `exitCode: null`, which the
      // `exitCode === null` disjunct of `baselineFailed` catches
      // whether or not `timedOut` is read at all. A runner that traps
      // the SIGTERM `exec.ts` sends the run's process group and exits
      // `3` of its own accord separates the two: the pattern matched
      // the line it printed before hanging, the exit code is a real
      // number, and only `timedOut` is left to say that this baseline
      // never actually finished a single run of the suite.
      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: 'trap "exit 3" TERM; node runner.js & wait',
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        timeoutMs: HANG_TIMEOUT_MS,
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.baseline?.timedOut).toBe(true);
      expect(result.baseline?.exitCode).toBe(3);
    }, 20000);

    it("mirrors on the mutant side: a mutant run that matches, TRAPS the timeout signal and exits with a code of its own is inconclusive/timeout, never a pass", async () => {
      useLockDir();
      // The baseline prints the matching line and exits 0 right away
      // (`wait` returns before the bound), so the probe reaches the
      // mutant; the mutant hangs, so the same command times out, traps
      // the signal and exits `3` -- a real exit code, with the matching
      // line already printed.
      const repo = makeTmpDir();
      git(repo, ["init", "-q"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "test"]);
      fs.writeFileSync(
        path.join(repo, "runner.js"),
        'console.log("OK (3 tests, 5 assertions)");\n',
      );
      git(repo, ["add", "-A"]);
      git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: HANGING_RUNNER_JS.trimEnd(),
        testCommand: 'trap "exit 3" TERM; node runner.js & wait',
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        timeoutMs: HANG_TIMEOUT_MS,
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("timeout");
      expect(result.test?.timedOut).toBe(true);
      expect(result.test?.exitCode).toBe(3);
    }, 20000);

    it("a timed-out baseline that TRAPPED the signal and exited with a code of its own stays baseline_failed with both regexes too: `timedOut`, not the `null` exit code, is what excludes it", async () => {
      useLockDir();
      const { repo } = initHangingRunnerRepo();

      // The usual timed-out shape ends with `exitCode: null` (nothing
      // handles the SIGTERM `exec.ts` sends the run's process group, so
      // the escalation kills it), which makes the `null` exit code and
      // `timedOut` indistinguishable there. A runner that TRAPS the
      // signal and exits with a code of its own separates them: the run
      // still hit its bound and still produced only a cut-short tail,
      // so the evidence-gate reclassification must stay out of its way
      // on the strength of `timedOut` alone.
      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: 'trap "exit 3" TERM; node runner.js & wait',
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        timeoutMs: HANG_TIMEOUT_MS,
        passRegex: /^OK \(/,
        requireBaselineEvidence: /this text never appears/,
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.baseline?.timedOut).toBe(true);
      expect(result.baseline?.exitCode).toBe(3);
    }, 20000);
  });

  describe("signal interaction: a run killed without an exit code of its own is never read as a verdict", () => {
    // `exec.ts` spawns every `--pre`/`-t` command as `sh -c <cmd>` with
    // `detached: true`, so the command leads a process group of its
    // OWN: `kill -9 -$$` from that shell, and `process.kill(0,
    // "SIGKILL")` from a node child of it, both reach exactly that
    // group -- this test process sits in another one and survives
    // (measured directly with both forms before these tests were
    // written). What the probe then sees is the shape a `kill` reaching
    // the run's own process-group leader produces: `exitCode: null`,
    // `timedOut: false`, `aborted: false`, with everything printed
    // BEFORE the kill still captured -- including the `^OK \(` line a
    // predicate reading output alone would take for a PASS.
    const SIGNAL_WARNING = NO_EXIT_CODE_SIGNAL_WARNING;

    /** Prints the green summary line and exits 0 on its own: whatever
     * kills the run is added by each test (the test command itself for
     * a baseline, the mutant's own replacement line for a mutant). */
    const GREEN_RUNNER_JS = 'console.log("OK (3 tests, 5 assertions)");\n';

    function initGreenRunnerRepo(): { repo: string } {
      const repo = makeTmpDir();
      git(repo, ["init", "-q"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "test"]);
      fs.writeFileSync(path.join(repo, "runner.js"), GREEN_RUNNER_JS);
      git(repo, ["add", "-A"]);
      git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
      return { repo };
    }

    /** Prints the matching line, then kills the run's own process
     * group: matching partial output, no exit code, no timeout. */
    const KILLED_BASELINE_COMMAND = "node runner.js; kill -9 -$$";

    it("a baseline that matches and is then killed by a signal is baseline_failed, not a pass: the signal is named and no '(null)' exit-code prose appears", async () => {
      useLockDir();
      const { repo } = initGreenRunnerRepo();

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: KILLED_BASELINE_COMMAND,
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.baseline?.exitCode).toBeNull();
      // Not a timeout: this probe set no bound at all, the run was
      // killed from outside.
      expect(result.baseline?.timedOut).toBe(false);
      expect(result.warnings.some((w) => SIGNAL_WARNING.test(w))).toBe(true);
      // The pattern DID match the partial output, so no miss warning;
      // and no warning may describe a `null` exit code as a number.
      expect(
        result.warnings.some(
          (w) => w.includes("--pass-regex") && w.includes("did not match"),
        ),
      ).toBe(false);
      expect(result.warnings.some((w) => w.includes("(null)"))).toBe(false);
    }, 20000);

    it("the same signal-killed baseline without --pass-regex is also baseline_failed, with the same signal warning in place of any exit-code prose", async () => {
      useLockDir();
      const { repo } = initGreenRunnerRepo();

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: KILLED_BASELINE_COMMAND,
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.baseline?.exitCode).toBeNull();
      expect(result.baseline?.timedOut).toBe(false);
      expect(result.warnings.some((w) => SIGNAL_WARNING.test(w))).toBe(true);
      expect(result.warnings.some((w) => w.includes("(null)"))).toBe(false);
    }, 20000);

    it("a signal-killed baseline with BOTH regexes stays baseline_failed, not baseline_evidence_not_matched", async () => {
      useLockDir();
      const { repo } = initGreenRunnerRepo();

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: KILLED_BASELINE_COMMAND,
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
        requireBaselineEvidence: /this text never appears/,
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.baseline?.exitCode).toBeNull();
      expect(result.warnings.some((w) => SIGNAL_WARNING.test(w))).toBe(true);
    }, 20000);

    it("a MUTANT run that matches and is then killed by a signal is inconclusive/timeout, never killed or survived, and the signal is named", async () => {
      useLockDir();
      const { repo } = initGreenRunnerRepo();

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        // The mutant prints the same matching line and then kills the
        // run's own process group. A predicate reading that partial
        // output alone would call it a PASS and report the mutant
        // `survived` (under `--expect fail`), a verdict from a run that
        // measured nothing.
        replaceText:
          'console.log("OK (3 tests, 5 assertions)"); process.kill(0, "SIGKILL");',
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("timeout");
      expect(result.test?.exitCode).toBeNull();
      expect(result.test?.timedOut).toBe(false);
      expect(result.warnings.some((w) => SIGNAL_WARNING.test(w))).toBe(true);
      expect(result.mutation_probe?.result).toBe("inconclusive");
    }, 20000);

    it("the same signal-killed mutant without --pass-regex is inconclusive too: a `null` exit code is not a test failure, so `--expect fail` may not certify a kill from it", async () => {
      useLockDir();
      const { repo } = initGreenRunnerRepo();

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText:
          'console.log("OK (3 tests, 5 assertions)"); process.kill(0, "SIGKILL");',
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("timeout");
      expect(result.test?.exitCode).toBeNull();
      expect(result.test?.timedOut).toBe(false);
      expect(result.warnings.some((w) => SIGNAL_WARNING.test(w))).toBe(true);
    }, 20000);

    it("a signal-killed baseline whose cut-short tail ends on a zero-count summary line is still baseline_failed with the signal named, never no_tests_executed", async () => {
      useLockDir();
      // The zero-tests guard reads the run's own captured tail. A run
      // killed before it finished has a tail that proves nothing about
      // the suite, whatever happens to sit at its end: this one ends on
      // node's `--test` tap-reporter zero-count lines, the exact shape
      // the guard fires on, and is then killed at the process-group
      // leader. Reclassifying it `no_tests_executed` would report "the
      // suite executed nothing" for a run that never got to execute
      // anything at all, and would drop the signal warning, the one
      // thing actually measured here.
      const repo = makeTmpDir();
      git(repo, ["init", "-q"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "test"]);
      fs.writeFileSync(
        path.join(repo, "runner.js"),
        ['console.log("# tests 0");', 'console.log("# pass 0");', ""].join(
          "\n",
        ),
      );
      git(repo, ["add", "-A"]);
      git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: "node runner.js; kill -9 -$$",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.reason).not.toBe("no_tests_executed");
      expect(result.baseline?.exitCode).toBeNull();
      expect(result.baseline?.timedOut).toBe(false);
      expect(result.warnings.some((w) => SIGNAL_WARNING.test(w))).toBe(true);
      expect(
        result.warnings.some((w) =>
          w.includes("no test was actually executed"),
        ),
      ).toBe(false);
    }, 20000);
  });

  describe("a kill the run's own wrapper shell absorbs: an ordinary 128 + N exit code, named but not second-guessed", () => {
    // The kill above reaches the `sh -c` wrapper `exec.ts` spawns, so
    // the run reports no exit code at all. A kill that lands on the TEST
    // PROCESS while that wrapper survives is the other, more common
    // shape (an OOM killer picks the memory hog, not the group leader):
    // the wrapper exits normally and reports the death the way a shell
    // reports any signal death, as exit code 128 + N. Nothing
    // distinguishes that from a runner exiting 137 on its own, and
    // `--pass-regex` means "ignore the exit code" by construction, so
    // the verdict stands on the match alone; the exit code is named in
    // `warnings` instead.
    const SIGNAL_EXIT_CODE_WARNING =
      /exited with 137, the code a shell reports for a process killed by signal 9; the suite may have been cut short/;
    /** The generic wording the 128 + N band REPLACES (rather than being
     * added to), kept for every other non-zero exit code. */
    const GENERIC_NON_ZERO_WARNING = /despite a non-zero exit code/;

    /** Prints the green summary line, then SIGKILLs its OWN process,
     * leaving the wrapper shell alive to report 137. */
    const SELF_KILLING_RUNNER_JS = [
      'console.log("OK (3 tests, 5 assertions)");',
      'process.kill(process.pid, "SIGKILL");',
      "",
    ].join("\n");

    /** `; exit $?` keeps a second command in the shell's script, so the
     * shell cannot `exec` the runner in place of itself and really does
     * survive to report its child's 137. */
    const WRAPPED_TEST_COMMAND = "node runner.js; exit $?";

    function initRepoWith(contents: string): { repo: string } {
      const repo = makeTmpDir();
      git(repo, ["init", "-q"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "test"]);
      fs.writeFileSync(path.join(repo, "runner.js"), contents);
      git(repo, ["add", "-A"]);
      git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
      return { repo };
    }

    it("a BASELINE whose test process is killed under a surviving wrapper still passes on the match, with the 137 named as a possibly cut-short run", async () => {
      useLockDir();
      const { repo } = initRepoWith(SELF_KILLING_RUNNER_JS);

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: WRAPPED_TEST_COMMAND,
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      // The verdict is unchanged by the new warning: the baseline
      // passed (the pattern matched), the mutant's output no longer
      // matches, so the mutant is killed.
      expect(result.status).toBe("killed");
      expect(result.baseline?.exitCode).toBe(137);
      expect(result.baseline?.timedOut).toBe(false);
      expect(
        result.warnings.some((w) => SIGNAL_EXIT_CODE_WARNING.test(w)),
      ).toBe(true);
      // Exact-string pin on the 128 + N signal-band branch of the shared
      // `nonZeroPassWarning` helper (`src/pass-regex.ts`): a subject-
      // string drift there fails this assertion instead of slipping past
      // the loose regex check above.
      expect(
        result.warnings.some((w) =>
          w.startsWith(
            "--pass-regex (^OK \\() matched the baseline output but the baseline run exited with 137, the code a shell reports for a process killed by signal 9; the suite may have been cut short; see ",
          ),
        ),
      ).toBe(true);
      // The band gets its own wording INSTEAD of the generic one, not
      // alongside it.
      expect(
        result.warnings.some((w) => GENERIC_NON_ZERO_WARNING.test(w)),
      ).toBe(false);
      // And not the no-exit-code warning: this run reported a real exit
      // code, so nothing here may claim it reported none.
      expect(
        result.warnings.some((w) => NO_EXIT_CODE_SIGNAL_WARNING.test(w)),
      ).toBe(false);
    }, 20000);

    it("a MUTANT run whose test process is killed under a surviving wrapper still reports survived on the match, with the 137 named as a possibly cut-short run", async () => {
      useLockDir();
      // A baseline that prints the matching line and exits 0 on its own,
      // so the probe reaches the mutant; the mutant prints its own
      // (different, still matching) summary line and then SIGKILLs
      // itself under the same surviving wrapper. Different text on the
      // two sides keeps the byte-identical zero-tests fallback out of
      // this test's way.
      const { repo } = initRepoWith(
        'console.log("OK (3 tests, 5 assertions)");\n',
      );

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText:
          'console.log("OK (4 tests, 6 assertions)"); process.kill(process.pid, "SIGKILL");',
        testCommand: WRAPPED_TEST_COMMAND,
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      // Unchanged verdict: the mutant run's output matched, so under
      // `--expect fail` the mutant survived. The warning is the whole
      // deliverable here.
      expect(result.status).toBe("survived");
      expect(result.test?.exitCode).toBe(137);
      expect(result.test?.timedOut).toBe(false);
      expect(
        result.warnings.some(
          (w) => SIGNAL_EXIT_CODE_WARNING.test(w) && w.includes("mutant run"),
        ),
      ).toBe(true);
      expect(
        result.warnings.some((w) => GENERIC_NON_ZERO_WARNING.test(w)),
      ).toBe(false);
      expect(
        result.warnings.some((w) => NO_EXIT_CODE_SIGNAL_WARNING.test(w)),
      ).toBe(false);
    }, 20000);

    it("a runner that exits 137 of its own accord, with nothing killed at all, carries the same warning: the exit code cannot tell the two apart", async () => {
      useLockDir();
      const { repo } = initRepoWith(
        [
          'console.log("OK (3 tests, 5 assertions)");',
          "process.exit(137);",
          "",
        ].join("\n"),
      );

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("killed");
      expect(result.baseline?.exitCode).toBe(137);
      expect(
        result.warnings.some((w) => SIGNAL_EXIT_CODE_WARNING.test(w)),
      ).toBe(true);
    }, 20000);

    it("an exit code outside the 128 + N band keeps the generic wording: exit 1 is deprecation-notice noise, not a cut-short run", async () => {
      useLockDir();
      const { repo } = initRunnerRepo();

      const result = await probe(runnerOptions(repo, { passRegex: /^OK \(/ }));

      expect(result.status).toBe("killed");
      expect(result.baseline?.exitCode).toBe(1);
      expect(
        result.warnings.some((w) => GENERIC_NON_ZERO_WARNING.test(w)),
      ).toBe(true);
      expect(result.warnings.some((w) => /killed by signal/.test(w))).toBe(
        false,
      );
    }, 20000);

    // The three cases above all go through `--pass-regex`: the PASS
    // direction (`testPassed && exitCode !== 0`) can only ever be
    // reached that way, since the plain exit-code default can never
    // read a non-zero code as a pass. The FAIL direction is different:
    // a band exit code reads as an ordinary failure under the plain
    // default too, and used to carry no warning at all -- these three
    // tests pin that gap, one per shape: the default path, `--pass-regex`
    // with the kill landing before the match, and the baseline side
    // failing in the band.
    const FAIL_DIRECTION_MUTANT_WARNING =
      /the mutant run exited with 137, the code a shell reports for a process killed by signal 9; the killed verdict may rest on a run that was cut short/;
    const FAIL_DIRECTION_BASELINE_WARNING =
      /the baseline run exited with 137, the code a shell reports for a process killed by signal 9; the baseline_failed verdict may rest on a run that was cut short/;

    it("the DEFAULT path (no --pass-regex): a mutant whose test process is killed under a surviving wrapper is still `killed`, with the 137 named as a possibly cut-short run", async () => {
      useLockDir();
      const { repo } = initRepoWith('console.log("OK"); process.exit(0);\n');

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText:
          'console.log("mutant"); process.kill(process.pid, "SIGKILL");',
        testCommand: WRAPPED_TEST_COMMAND,
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
      });

      expect(result.status).toBe("killed");
      expect(result.test?.exitCode).toBe(137);
      expect(result.test?.timedOut).toBe(false);
      expect(
        result.warnings.some((w) => FAIL_DIRECTION_MUTANT_WARNING.test(w)),
      ).toBe(true);
      expect(
        result.warnings.some((w) => NO_EXIT_CODE_SIGNAL_WARNING.test(w)),
      ).toBe(false);
    }, 20000);

    it("under --pass-regex, a mutant killed BEFORE printing anything that could match is still `killed`, with the 137 named as a possibly cut-short run, not as the plain miss warning", async () => {
      useLockDir();
      const { repo } = initRepoWith(SELF_KILLING_RUNNER_JS);

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        // Self-kills immediately, before ever printing a matching (or
        // any) line: the regex fails to match the mutant's own output
        // for a reason that has nothing to do with the mutation itself.
        replaceText: 'process.kill(process.pid, "SIGKILL");',
        testCommand: WRAPPED_TEST_COMMAND,
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("killed");
      expect(result.test?.exitCode).toBe(137);
      expect(
        result.warnings.some((w) => FAIL_DIRECTION_MUTANT_WARNING.test(w)),
      ).toBe(true);
      // Neither the empty-output-crash wording nor the plain "did not
      // match" miss wording applies here: the shell's own "Killed: 9"
      // line on stderr means the run's output was not actually empty,
      // and the miss is not ambiguous by the existing gate's own
      // criteria (non-truncated, non-zero exit code, `--expect fail`).
      expect(
        result.warnings.some((w) => /produced no output at all/.test(w)),
      ).toBe(false);
      expect(
        result.warnings.some((w) => /did not match the mutant run/.test(w)),
      ).toBe(false);
    }, 20000);

    it("a mutant that is BOTH cut short (137) AND corrected to survived by the truncated-tail check names the FINAL verdict, not the pre-correction one (#338)", async () => {
      useLockDir();
      // `fs.writeSync` (not `console.log`), so every line is flushed to
      // the pipe with a blocking syscall before the immediate SIGKILL
      // below, whatever Node's own stdout buffering would otherwise
      // have done: the matching line, then 70 filler lines that push it
      // out of exec.ts's captured tail, then the self-kill.
      const RUNNER_JS = [
        'const fs = require("fs");',
        "const linesToPrint = 1;",
        "if (linesToPrint === 1) {",
        '  fs.writeSync(1, "OK (3 tests, 5 assertions)\\n");',
        "  process.exit(0);",
        "} else {",
        '  fs.writeSync(1, "OK (3 tests, 5 assertions)\\n");',
        "  for (let i = 0; i < 70; i++) fs.writeSync(1, `filler line ${i}\\n`);",
        '  process.kill(process.pid, "SIGKILL");',
        "}",
        "",
      ].join("\n");
      const { repo } = initRepoWith(RUNNER_JS);

      const result = await probe({
        file: "runner.js",
        line: 2,
        form: "replace",
        replaceText: "const linesToPrint = 2;",
        testCommand: WRAPPED_TEST_COMMAND,
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      expect(result.test?.exitCode).toBe(137);
      // The matching line really did scroll out of the CAPTURED tail
      // (proving the truncated-tail path fires here at all); the full,
      // on-disk log still has it, so the verdict is corrected.
      expect(result.test?.stdoutTail.includes("OK (")).toBe(false);
      expect(result.status).toBe("survived");
      expect(result.mutation_probe?.result).toBe("survived");
      expect(result.mutation_probe?.expectation).toBe("violated");
      expect(
        result.warnings.some(
          (w) =>
            w.includes("--pass-regex") &&
            w.includes("corrected from killed to survived"),
        ),
      ).toBe(true);
      // The band-code warning names the FINAL verdict (survived), not
      // the one read before the truncated-tail correction ran.
      expect(
        result.warnings.some((w) =>
          /the mutant run exited with 137, the code a shell reports for a process killed by signal 9; the survived verdict may rest on a run that was cut short/.test(
            w,
          ),
        ),
      ).toBe(true);
      expect(
        result.warnings.some((w) => w.includes("the killed verdict may rest")),
      ).toBe(false);
    }, 20000);

    it("a MUTANT run that is BOTH cut short (137) AND overridden to inconclusive by the zero-tests detector names inconclusive, not killed (#338)", async () => {
      useLockDir();
      // A baseline that passes cleanly and reports a real test count, so
      // the probe reaches the mutant. The mutant prints node's own
      // built-in test-runner zero-count summary line (`# tests 0`), then
      // SIGKILLs its OWN process under the same surviving `sh -c`
      // wrapper as the tests above: the mutant run's exit code lands in
      // the 128 + N band AND its own output shows no test actually ran,
      // at once. The zero-tests override runs after the band warning is
      // computed but used to fire the push before that override had its
      // say, so the warning named the pre-override `killed` reading even
      // though the envelope goes on to report `inconclusive`.
      const { repo } = initRepoWith(
        'console.log("# tests 3");\nprocess.exit(0);\n',
      );

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText:
          'console.log("# tests 0"); process.kill(process.pid, "SIGKILL");',
        testCommand: WRAPPED_TEST_COMMAND,
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
      });

      expect(result.test?.exitCode).toBe(137);
      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("no_tests_executed");
      expect(
        result.warnings.some((w) =>
          /the mutant run's own output shows no test was actually executed/.test(
            w,
          ),
        ),
      ).toBe(true);
      // The band-code warning names the FINAL verdict (inconclusive's
      // own reason, no_tests_executed), never `killed`: the mutant run
      // was cut short, but what the envelope actually reports about it
      // is that no test executed, not that a mutant was killed.
      expect(
        result.warnings.some((w) =>
          /the mutant run exited with 137, the code a shell reports for a process killed by signal 9; the no_tests_executed verdict may rest on a run that was cut short/.test(
            w,
          ),
        ),
      ).toBe(true);
      expect(
        result.warnings.some((w) => w.includes("the killed verdict may rest")),
      ).toBe(false);
    }, 20000);

    it("the BASELINE side, default path (no --pass-regex): a baseline killed under a surviving wrapper is `baseline_failed`, with the 137 named as a possibly cut-short run", async () => {
      useLockDir();
      const { repo } = initRepoWith(SELF_KILLING_RUNNER_JS);

      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: 'console.log("irrelevant");',
        testCommand: WRAPPED_TEST_COMMAND,
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.baseline?.exitCode).toBe(137);
      expect(result.baseline?.timedOut).toBe(false);
      expect(
        result.warnings.some((w) => FAIL_DIRECTION_BASELINE_WARNING.test(w)),
      ).toBe(true);
      expect(
        result.warnings.some((w) => NO_EXIT_CODE_SIGNAL_WARNING.test(w)),
      ).toBe(false);
    }, 20000);
  });

  describe("interaction with --require-baseline-evidence: the evidence regex stays a gate on the baseline, --pass-regex is the verdict", () => {
    it("both given, and the evidence regex matches: the gate passes, and --pass-regex (not the exit code) still decides the exit-1 baseline's own verdict", async () => {
      useLockDir();
      const { repo } = initRunnerRepo();

      const result = await probe(
        runnerOptions(repo, {
          passRegex: /^OK \(/,
          requireBaselineEvidence: /assertions/,
        }),
      );

      expect(result.baseline?.exitCode).toBe(1);
      expect(result.status).toBe("killed");
    });

    it("both given, and the evidence regex misses: baseline_evidence_not_matched, even though --pass-regex would itself have matched", async () => {
      useLockDir();
      const { repo } = initRunnerRepo();

      const result = await probe(
        runnerOptions(repo, {
          passRegex: /^OK \(/,
          requireBaselineEvidence: /this text never appears/,
        }),
      );

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_evidence_not_matched");
    });

    it("only --require-baseline-evidence given: the verdict is still the exit code (baseline_failed for this exit-1 runner)", async () => {
      useLockDir();
      const { repo } = initRunnerRepo();

      const result = await probe(
        runnerOptions(repo, { requireBaselineEvidence: /assertions/ }),
      );

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
    });

    it("only --pass-regex given: no evidence gate to satisfy, the regex alone decides the verdict (killed)", async () => {
      useLockDir();
      const { repo } = initRunnerRepo();

      const result = await probe(runnerOptions(repo, { passRegex: /^OK \(/ }));

      expect(result.status).toBe("killed");
    });

    it("neither given: unchanged exit-code-only behavior (baseline_failed)", async () => {
      useLockDir();
      const { repo } = initRunnerRepo();

      const result = await probe(runnerOptions(repo));

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
    });

    it("both miss (the pass-regex does not match AND the evidence regex does not match): baseline_evidence_not_matched wins, not baseline_failed -- the evidence gate is checked ahead of the pass-regex verdict", async () => {
      useLockDir();
      const { repo } = initRunnerRepo();

      const result = await probe(
        runnerOptions(repo, {
          passRegex: /NOPE_NEVER_MATCHES/,
          requireBaselineEvidence: /this text never appears either/,
        }),
      );

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_evidence_not_matched");
    });
  });
});

describe("probe(): --pass-regex mutant-path miss warning is gated to ambiguous misses", () => {
  // An ungated warning would fire on
  // EVERY miss, including the routine, expected shape of a textbook
  // killed mutant (a healthy N-mutant plan would then never have an
  // empty `warnings` array, and would carry N near-duplicate entries).
  // It now fires only when the miss is actually ambiguous: a truncated
  // tail whose full, on-disk log ALSO fails to match (see #338 -- when
  // the full log DOES match, the verdict is corrected to survived
  // instead, and no truncation warning is pushed at all), an exit code
  // of 0 disagreeing with the predicate, or a miss under --expect pass
  // (which means the mutant SURVIVED, not the "predicate agrees the
  // mutant broke the suite" shape at all).

  function initRepoWithFile(name: string, content: string): { repo: string } {
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    fs.writeFileSync(path.join(repo, name), content);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    return { repo };
  }

  const MISS_WARNING = /--pass-regex .* did not match the mutant run's output/;

  it("a textbook killed mutant (non-truncated, exit code non-zero, --expect fail) produces an EMPTY warnings array", async () => {
    useLockDir();
    // The exit code follows the text, the same as a real test runner's
    // would: the baseline text matches and exits 0; the mutant's text
    // does not match and exits 1 -- process and predicate agree on
    // both runs, so this is the plain, unambiguous shape.
    const RUNNER_JS = [
      'const text = "OK (3 tests, 5 assertions)";',
      "console.log(text);",
      'process.exit(text.startsWith("OK (") ? 0 : 1);',
      "",
    ].join("\n");
    const { repo } = initRepoWithFile("runner.js", RUNNER_JS);

    const result = await probe({
      file: "runner.js",
      line: 1,
      form: "replace",
      replaceText: 'const text = "FAILURES!";',
      testCommand: "node runner.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
      passRegex: /^OK \(/,
    });

    expect(result.status).toBe("killed");
    expect(result.test?.exitCode).toBe(1);
    expect(result.warnings).toEqual([]);
  });

  it("a truncated tail whose full on-disk log never matches --pass-regex anywhere stays killed, with no truncation warning (#338)", async () => {
    useLockDir();
    // Baseline: short, matches, exits 0 -- no baseline-side warnings.
    // Mutant: prints 70 filler lines that never contain the pattern, then
    // exits 1 -- more than exec.ts's 60-line tail bound, so the captured
    // tail is truncated, but the pattern is absent from the run's FULL
    // output too, not merely scrolled out of the tail. Before this check
    // existed, a truncated tail alone could not be told apart from a
    // genuinely absent match and warned on every truncated miss; this
    // run's full on-disk log settles it: there is genuinely nothing to
    // be uncertain about.
    const RUNNER_JS = [
      "const linesToPrint = 1;",
      "if (linesToPrint === 1) {",
      '  console.log("OK (3 tests, 5 assertions)");',
      "  process.exit(0);",
      "} else {",
      "  for (let i = 0; i < 70; i++) console.log(`filler line ${i}`);",
      "  process.exit(1);",
      "}",
      "",
    ].join("\n");
    const { repo } = initRepoWithFile("runner.js", RUNNER_JS);

    const result = await probe({
      file: "runner.js",
      line: 1,
      form: "replace",
      replaceText: "const linesToPrint = 2;",
      testCommand: "node runner.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
      passRegex: /^OK \(/,
    });

    expect(result.status).toBe("killed");
    // The captured tail really was cut: the first filler lines scrolled
    // out of exec.ts's 60-line bound, proving this run exercises the
    // truncated-tail path at all (the fixture prints 70 lines).
    expect(result.test?.stdoutTail.includes("filler line 0")).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(result.warnings.some((w) => MISS_WARNING.test(w))).toBe(false);
  });

  it("a truncated tail whose full on-disk log DOES match --pass-regex outside it corrects the verdict from killed to survived, with a warning naming the correction (#338)", async () => {
    useLockDir();
    // Baseline: short, matches, exits 0 -- no baseline-side warnings.
    // Mutant: prints the matching line FIRST, then 70 filler lines, then
    // exits 1 -- more than exec.ts's 60-line tail bound, so the matching
    // line scrolls out of the CAPTURED tail even though it is present in
    // the run's full, on-disk output. The full log is authoritative, so
    // this is reported survived, not killed.
    const RUNNER_JS = [
      "const linesToPrint = 1;",
      "if (linesToPrint === 1) {",
      '  console.log("OK (3 tests, 5 assertions)");',
      "  process.exit(0);",
      "} else {",
      '  console.log("OK (3 tests, 5 assertions)");',
      "  for (let i = 0; i < 70; i++) console.log(`filler line ${i}`);",
      "  process.exit(1);",
      "}",
      "",
    ].join("\n");
    const { repo } = initRepoWithFile("runner.js", RUNNER_JS);

    const result = await probe({
      file: "runner.js",
      line: 1,
      form: "replace",
      replaceText: "const linesToPrint = 2;",
      testCommand: "node runner.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
      passRegex: /^OK \(/,
    });

    expect(result.status).toBe("survived");
    // The captured tail really was cut: the matching "OK (" line scrolled
    // out of exec.ts's 60-line bound, so the CAPTURED tail alone would
    // read as a miss -- only the full, on-disk log (checked below via
    // the warning text) resolves it.
    expect(result.test?.stdoutTail.includes("OK (")).toBe(false);
    expect(result.mutation_probe?.result).toBe("survived");
    expect(result.mutation_probe?.expectation).toBe("violated");
    expect(
      result.warnings.some(
        (w) =>
          w.includes("--pass-regex") &&
          w.includes("corrected from killed to survived"),
      ),
    ).toBe(true);
    // Not the plain, uncorrected "did not match" miss wording: this run's
    // verdict was resolved, not left as an open caveat.
    expect(result.warnings.some((w) => MISS_WARNING.test(w))).toBe(false);
  });

  it("a mid-run log write failure keeps the truncation caveat even though the partial log on disk is readable and lacks a match (#338)", async () => {
    useLockDir();
    // Same 70-filler-line shape as the "never matches anywhere" case
    // above, so the mutant run's own full output genuinely has no
    // match -- but this time the exec layer reports `logWriteFailed`
    // (a simulated ENOSPC) and only the first few lines of that output
    // ever reached disk. A full-log read that ignored `logWriteFailed`
    // would still find no match in the truncated file it grabbed and
    // wrongly read that as proof the miss is unambiguous; the caveat
    // has to be kept instead, exactly as if the log could not be read
    // at all.
    const RUNNER_JS = [
      "const linesToPrint = 1;",
      "if (linesToPrint === 1) {",
      '  console.log("OK (3 tests, 5 assertions)");',
      "  process.exit(0);",
      "} else {",
      "  for (let i = 0; i < 70; i++) console.log(`filler line ${i}`);",
      "  process.exit(1);",
      "}",
      "",
    ].join("\n");
    const { repo } = initRepoWithFile("runner.js", RUNNER_JS);

    const actualExec =
      await vi.importActual<typeof import("../src/exec.js")>("../src/exec.js");
    const mockExec = vi.mocked(execCommand);
    let callCount = 0;
    mockExec.mockImplementation(
      async (...args: Parameters<typeof execCommand>) => {
        callCount += 1;
        const r = await actualExec.execCommand(...args);
        // Call 1 is the baseline run; call 2 is the mutant run this
        // test targets.
        if (callCount === 2) {
          const partial = fs
            .readFileSync(r.logPath, "utf8")
            .split("\n")
            .slice(0, 5);
          fs.writeFileSync(r.logPath, `${partial.join("\n")}\n`);
          return {
            ...r,
            logWriteFailed: true,
            logWriteError: "ENOSPC (simulated)",
          };
        }
        return r;
      },
    );

    try {
      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: "const linesToPrint = 2;",
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("killed");
      expect(result.test?.stdoutTail.includes("filler line 0")).toBe(false);
      expect(
        result.warnings.some(
          (w) =>
            w.includes("--pass-regex") &&
            w.includes("captured stdout tail was truncated"),
        ),
      ).toBe(true);
    } finally {
      mockExec.mockImplementation((...args: Parameters<typeof execCommand>) =>
        actualExec.execCommand(...args),
      );
    }
  });

  it("output that may be incomplete after the flush grace keeps the truncation caveat even though the log on disk is readable and lacks a match (#338)", async () => {
    useLockDir();
    // Same 70-filler-line no-match shape, but the exec layer reports
    // `outputMayBeIncomplete` (a descendant kept the stdio pipes open
    // past the flush grace), so the on-disk log may miss output the run
    // really produced. A no-match there proves nothing, so the caveat
    // has to be kept, exactly as for a failed log write.
    const RUNNER_JS = [
      "const linesToPrint = 1;",
      "if (linesToPrint === 1) {",
      '  console.log("OK (3 tests, 5 assertions)");',
      "  process.exit(0);",
      "} else {",
      "  for (let i = 0; i < 70; i++) console.log(`filler line ${i}`);",
      "  process.exit(1);",
      "}",
      "",
    ].join("\n");
    const { repo } = initRepoWithFile("runner.js", RUNNER_JS);

    const actualExec =
      await vi.importActual<typeof import("../src/exec.js")>("../src/exec.js");
    const mockExec = vi.mocked(execCommand);
    let callCount = 0;
    mockExec.mockImplementation(
      async (...args: Parameters<typeof execCommand>) => {
        callCount += 1;
        const r = await actualExec.execCommand(...args);
        // Call 1 is the baseline run; call 2 is the mutant run this
        // test targets.
        if (callCount === 2) {
          return { ...r, outputMayBeIncomplete: true };
        }
        return r;
      },
    );

    try {
      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: "const linesToPrint = 2;",
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("killed");
      expect(result.test?.stdoutTail.includes("filler line 0")).toBe(false);
      expect(
        result.warnings.some(
          (w) =>
            w.includes("--pass-regex") &&
            w.includes("captured stdout tail was truncated"),
        ),
      ).toBe(true);
    } finally {
      mockExec.mockImplementation((...args: Parameters<typeof execCommand>) =>
        actualExec.execCommand(...args),
      );
    }
  });

  it("an unreadable mutant log after a truncated tail keeps the caveat: killed, with the truncation warning (#338)", async () => {
    useLockDir();
    // Same 70-filler-line shape again, but this time the on-disk log is
    // removed out from under the check entirely (deleted between the
    // mutant run finishing and this correction trying to read it back),
    // the shape `testResult.logWriteFailed` does NOT cover: the write
    // itself succeeded, the file is simply gone by the time it is read.
    const RUNNER_JS = [
      "const linesToPrint = 1;",
      "if (linesToPrint === 1) {",
      '  console.log("OK (3 tests, 5 assertions)");',
      "  process.exit(0);",
      "} else {",
      "  for (let i = 0; i < 70; i++) console.log(`filler line ${i}`);",
      "  process.exit(1);",
      "}",
      "",
    ].join("\n");
    const { repo } = initRepoWithFile("runner.js", RUNNER_JS);

    const actualExec =
      await vi.importActual<typeof import("../src/exec.js")>("../src/exec.js");
    const mockExec = vi.mocked(execCommand);
    let callCount = 0;
    mockExec.mockImplementation(
      async (...args: Parameters<typeof execCommand>) => {
        callCount += 1;
        const r = await actualExec.execCommand(...args);
        if (callCount === 2) {
          fs.rmSync(r.logPath, { force: true });
        }
        return r;
      },
    );

    try {
      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: "const linesToPrint = 2;",
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("killed");
      expect(result.test?.stdoutTail.includes("filler line 0")).toBe(false);
      expect(
        result.warnings.some(
          (w) =>
            w.includes("--pass-regex") &&
            w.includes("captured stdout tail was truncated"),
        ),
      ).toBe(true);
    } finally {
      mockExec.mockImplementation((...args: Parameters<typeof execCommand>) =>
        actualExec.execCommand(...args),
      );
    }
  });

  it("a full mutant log above the documented size bound keeps the caveat even though the untruncated version, if read, would match (#338)", async () => {
    useLockDir();
    // Same 70-filler-line shape, but this time the on-disk log is
    // padded past the documented read-size bound with filler bytes that
    // END in a genuine match -- proving the bound, not a real absence
    // of a match, is what keeps the verdict at killed here. Without the
    // bound, an unbounded read would find that match and (wrongly, for
    // this test's purpose) correct the verdict to survived.
    const RUNNER_JS = [
      "const linesToPrint = 1;",
      "if (linesToPrint === 1) {",
      '  console.log("OK (3 tests, 5 assertions)");',
      "  process.exit(0);",
      "} else {",
      "  for (let i = 0; i < 70; i++) console.log(`filler line ${i}`);",
      "  process.exit(1);",
      "}",
      "",
    ].join("\n");
    const { repo } = initRepoWithFile("runner.js", RUNNER_JS);

    const actualExec =
      await vi.importActual<typeof import("../src/exec.js")>("../src/exec.js");
    const mockExec = vi.mocked(execCommand);
    let callCount = 0;
    mockExec.mockImplementation(
      async (...args: Parameters<typeof execCommand>) => {
        callCount += 1;
        const r = await actualExec.execCommand(...args);
        if (callCount === 2) {
          // 3 MiB of padding, comfortably over the 2 MiB bound, ending
          // in a line the pattern DOES match.
          const padding = `${"x".repeat(1024)}\n`.repeat(3 * 1024);
          fs.appendFileSync(
            r.logPath,
            `${padding}OK (3 tests, 5 assertions)\n`,
          );
        }
        return r;
      },
    );

    try {
      const result = await probe({
        file: "runner.js",
        line: 1,
        form: "replace",
        replaceText: "const linesToPrint = 2;",
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("killed");
      expect(result.test?.stdoutTail.includes("filler line 0")).toBe(false);
      expect(
        result.warnings.some(
          (w) =>
            w.includes("--pass-regex") &&
            w.includes("captured stdout tail was truncated"),
        ),
      ).toBe(true);
    } finally {
      mockExec.mockImplementation((...args: Parameters<typeof execCommand>) =>
        actualExec.execCommand(...args),
      );
    }
  });

  it("ambiguous case 2/3 -- exit code 0 disagrees with the predicate: warns", async () => {
    useLockDir();
    // Baseline: matches, exits 0. Mutant: does NOT match, but still
    // exits 0 -- the process says success, the predicate says failure.
    const RUNNER_JS = [
      'const text = "OK (3 tests, 5 assertions)";',
      "console.log(text);",
      "process.exit(0);",
      "",
    ].join("\n");
    const { repo } = initRepoWithFile("runner.js", RUNNER_JS);

    const result = await probe({
      file: "runner.js",
      line: 1,
      form: "replace",
      replaceText: 'const text = "FAILURES!";',
      testCommand: "node runner.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
      passRegex: /^OK \(/,
    });

    expect(result.status).toBe("killed");
    expect(result.test?.exitCode).toBe(0);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.some((w) => MISS_WARNING.test(w))).toBe(true);
  });

  it("ambiguous case 3/3 -- a miss under --expect pass (the expectation is VIOLATED): warns", async () => {
    useLockDir();
    const RUNNER_JS = [
      'const text = "OK (3 tests, 5 assertions)";',
      "console.log(text);",
      'process.exit(text.startsWith("OK (") ? 0 : 1);',
      "",
    ].join("\n");
    const { repo } = initRepoWithFile("runner.js", RUNNER_JS);

    const result = await probe({
      file: "runner.js",
      line: 1,
      form: "replace",
      replaceText: 'const text = "FAILURES!";',
      testCommand: "node runner.js",
      isolation: "inplace",
      expect: "pass",
      cwd: repo,
      logDir: makeTmpDir(),
      passRegex: /^OK \(/,
    });

    expect(result.status).toBe("killed");
    expect(result.mutation_probe?.expectation).toBe("violated");
    expect(result.test?.exitCode).toBe(1);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.some((w) => MISS_WARNING.test(w))).toBe(true);
  });
});

describe("probe(): --pass-regex miss pushes a warning (pattern, log path, truncation note), matching --require-baseline-evidence's own miss", () => {
  function initScrolledOutRepo(): { repo: string } {
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    // The pattern ("OK (") sits on the FIRST line, followed by 70 filler
    // lines: real, untruncated-as-far-as-the-runner-is-concerned output,
    // but the captured tail keeps only the LAST 60 lines (`exec.ts`'s
    // `TAIL_LINES`), so by the time `--pass-regex` sees it, the pattern
    // has scrolled out of the captured tail.
    const lines = ['console.log("OK (3 tests, 5 assertions)");'];
    for (let i = 0; i < 70; i++) {
      lines.push(`console.log("filler line ${String(i)}");`);
    }
    lines.push("process.exit(1);");
    fs.writeFileSync(path.join(repo, "runner.js"), `${lines.join("\n")}\n`);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    return { repo };
  }

  it("baseline_failed, with a warning naming the pattern and the truncated stdout tail", async () => {
    useLockDir();
    const { repo } = initScrolledOutRepo();

    const result = await probe({
      file: "runner.js",
      // A filler line, not the "OK (" line itself: the mutant's own
      // content is irrelevant here, since the baseline never gets past
      // its own gate.
      line: 2,
      form: "replace",
      replaceText: 'console.log("irrelevant");',
      testCommand: "node runner.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
      passRegex: /^OK \(/,
    });

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("baseline_failed");
    expect(result.baseline?.exitCode).toBe(1);
    expect(
      result.warnings.some(
        (w) =>
          w.includes("--pass-regex") &&
          w.includes("did not match the baseline output") &&
          w.includes("stdout") &&
          w.includes("truncated"),
      ),
    ).toBe(true);
  });
});

describe("probe(): --pass-regex must not disable the generic byte-identical fallback (a false 'pass' match on zero-tests-shaped output)", () => {
  // `console.log`'s exact text is the only output either run produces,
  // and mutating the untested `unused` function never changes it: the
  // baseline and the mutant run are always BYTE-IDENTICAL, exactly the
  // shape the generic fallback exists to catch. The regex matches this
  // output too (a caller's own "pass" string on a suite that in truth
  // ran nothing) -- exactly the false-positive-pass the fallback must
  // keep protecting against once a caller's own --pass-regex is in
  // charge of the verdict.
  //
  // The printed line is deliberately a shape NO built-in detector
  // recognizes. The generic fallback only ever fires for a runner none
  // of them understands (`hasKnownTestSummary` keeps it out of their
  // way), so a phpunit- or vitest-shaped line here would be caught by
  // that detector instead and these tests would pass without the
  // fallback running at all. The phpunit-shaped zero-tests case has its
  // own describe block below.
  const QUIET_RUNNER_JS = [
    "function unused() {",
    "  return 1;",
    "}",
    'console.log("ALL GREEN");',
    "process.exit(0);",
    "",
  ].join("\n");

  // Same shape, but exit `1` (phpunit's own deprecation-notice-on-a-green-
  // suite shape): the regex still matches, so the verdict PASSES despite
  // the non-zero exit code. This is what actually exercises the
  // fallback's own "rests on a pass" predicate (`restsOnPassingVerdict`)
  // for the --pass-regex path -- an exit-0 fixture cannot tell a fixed
  // `testPassed`-based predicate apart from a reverted `exitCode === 0`
  // one, since both read `true` when the process also happens to exit 0.
  const QUIET_RUNNER_NONZERO_EXIT_JS = [
    "function unused() {",
    "  return 1;",
    "}",
    'console.log("ALL GREEN");',
    "process.exit(1);",
    "",
  ].join("\n");

  function initRunnerRepo(source: string): { repo: string } {
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    fs.writeFileSync(path.join(repo, "runner.js"), source);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    return { repo };
  }

  function quietRunnerOptions(
    repo: string,
    overrides: Partial<ProbeOptions> = {},
  ): ProbeOptions {
    return {
      file: "runner.js",
      line: 2,
      form: "replace",
      replaceText: "  return 2;",
      testCommand: "node runner.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
      ...overrides,
    };
  }

  for (const expectVerdict of ["fail", "pass"] as const) {
    it(`without --pass-regex, byte-identical exit-0 output is inconclusive/no_tests_executed under --expect ${expectVerdict}`, async () => {
      useLockDir();
      const { repo } = initRunnerRepo(QUIET_RUNNER_JS);

      const result = await probe(
        quietRunnerOptions(repo, { expect: expectVerdict }),
      );

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("no_tests_executed");
      expect(result.mutation_probe?.result).toBe("not_run");
    });

    it(`with --pass-regex matching the quiet output despite a non-zero exit code, the fallback still catches it as inconclusive/no_tests_executed under --expect ${expectVerdict} (never a silent killed/survived)`, async () => {
      useLockDir();
      const { repo } = initRunnerRepo(QUIET_RUNNER_NONZERO_EXIT_JS);

      const result = await probe(
        quietRunnerOptions(repo, {
          expect: expectVerdict,
          passRegex: /^ALL GREEN/,
        }),
      );

      expect(result.baseline?.exitCode).toBe(1);
      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("no_tests_executed");
      expect(result.mutation_probe?.result).toBe("not_run");
    });
  }
});

describe("probe(): the PHPUnit zero-tests branch and --pass-regex", () => {
  // The PHPUnit branch of the zero-tests guard reads the same tail the
  // pass predicate reads, and the guard runs FIRST: a phpunit-shaped run
  // whose own stated total shows nothing executed is refused whatever
  // `--pass-regex` would have said about it, the same way the vitest and
  // node branches are. The second test is the control: the identical
  // fixture with tests actually executed is NOT flagged, so the refusal
  // above comes from the zero count and not from the output being
  // phpunit-shaped at all.
  function initPhpunitShapedRepo(summaryLine: string): { repo: string } {
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    fs.writeFileSync(
      path.join(repo, "runner.js"),
      [
        "function summary() {",
        `  return ${JSON.stringify(summaryLine)};`,
        "}",
        "console.log(summary());",
        // Exit 1 on a green suite: phpunit 9.6's own
        // deprecation-notice shape, the reason --pass-regex exists.
        "process.exit(1);",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    return { repo };
  }

  function phpunitShapedOptions(repo: string): ProbeOptions {
    return {
      file: "runner.js",
      line: 2,
      form: "replace",
      replaceText: '  return "FAILURES!";',
      testCommand: "node runner.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
      passRegex: /^OK \(/,
    };
  }

  it("a phpunit-shaped baseline with nothing executed is refused no_tests_executed even though --pass-regex matches its output", async () => {
    useLockDir();
    const { repo } = initPhpunitShapedRepo("OK (0 tests, 0 assertions)");

    const result = await probe(phpunitShapedOptions(repo));

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("no_tests_executed");
    expect(result.mutation_probe?.result).toBe("not_run");
    // Named by the detector that fired, so the refusal is traceable to
    // the phpunit branch rather than to the generic fallback.
    expect(
      result.warnings.some(
        (w) =>
          w.includes("no test was actually executed") && w.includes("phpunit"),
      ),
    ).toBe(true);
  });

  it("the same phpunit-shaped runner WITH tests executed is not flagged, and --pass-regex decides the verdict despite the exit 1", async () => {
    useLockDir();
    const { repo } = initPhpunitShapedRepo("OK (3 tests, 5 assertions)");

    const result = await probe(phpunitShapedOptions(repo));

    expect(result.baseline?.exitCode).toBe(1);
    expect(result.status).toBe("killed");
    expect(result.reason).toBeUndefined();
  });
});

describe("probe(): --pass-regex and a mutant crash that prints a stack trace", () => {
  // The fake phpunit-style runner (green suite, exit 1), reused: mutating
  // `summary()` to throw makes node print a real stack trace to stderr
  // (an ordinary uncaught exception, not a segfault) and exit 1 -- real,
  // non-empty output on stderr, so this is NOT the silent (both tails
  // empty) crash shape the "no output at all" warning exists for.
  const RUNNER_JS = [
    "function summary() {",
    '  return "OK (3 tests, 5 assertions)";',
    "}",
    "console.log(summary());",
    "process.exit(1);",
    "",
  ].join("\n");

  function initRunnerRepo(): { repo: string } {
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    fs.writeFileSync(path.join(repo, "runner.js"), RUNNER_JS);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    return { repo };
  }

  it("is 'killed' with no pass-regex-miss warning (a plain --expect fail miss is not ambiguous) and no silent-crash warning -- the envelope cannot tell a crash from a real failure of this shape apart", async () => {
    useLockDir();
    const { repo } = initRunnerRepo();

    const result = await probe({
      file: "runner.js",
      line: 2,
      form: "replace",
      replaceText: '  throw new Error("boom");',
      testCommand: "node runner.js",
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
      passRegex: /^OK \(/,
    });

    expect(result.status).toBe("killed");
    expect(result.test?.exitCode).toBe(1);
    expect(result.test?.stdoutTail).toBe("");
    expect((result.test?.stderrTail ?? "").length).toBeGreaterThan(0);
    expect(result.warnings.some((w) => /no output at all/.test(w))).toBe(false);
    // Non-empty exit code (1, not 0) under the default --expect fail: the
    // process and the predicate agree, so this plain miss is the routine
    // killed shape, not an ambiguous one, so the "did not match"
    // warning stays silent here (see step.ts's `ambiguousMiss`).
    expect(
      result.warnings.some(
        (w) =>
          w.includes("--pass-regex") &&
          w.includes("did not match the mutant run's output"),
      ),
    ).toBe(false);
  });
});

describe("probe(): the 128 + N band warning is pushed ahead of the --require-baseline-evidence refusal", () => {
  // Prints a line that matches neither --pass-regex nor
  // --require-baseline-evidence, then SIGKILLs its OWN process, leaving
  // the `sh -c` wrapper alive to report the death as exit 137 (128 + 9)
  // -- the "surviving wrapper" shape the band warning exists for.
  const SELF_KILLING_NON_MATCHING_RUNNER_JS = [
    'console.log("nothing here matches either pattern");',
    'process.kill(process.pid, "SIGKILL");',
    "",
  ].join("\n");

  // `; exit $?` keeps a second command in the shell's script, so the
  // shell cannot `exec` the runner in place of itself and really does
  // survive to report its child's 137.
  const WRAPPED_TEST_COMMAND = "node runner.js; exit $?";

  const BAND_WARNING =
    /the baseline run exited with 137, the code a shell reports for a process killed by signal 9; the baseline_evidence_not_matched verdict may rest on a run that was cut short/;
  const EVIDENCE_WARNING =
    /--require-baseline-evidence \(this text never appears\) did not match the baseline output/;

  function initRepoWith(contents: string): { repo: string } {
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    fs.writeFileSync(path.join(repo, "runner.js"), contents);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    return { repo };
  }

  it("a band-code baseline with both --pass-regex and --require-baseline-evidence set reports BOTH warnings, and still refuses baseline_evidence_not_matched", async () => {
    useLockDir();
    const { repo } = initRepoWith(SELF_KILLING_NON_MATCHING_RUNNER_JS);

    const result = await probe({
      file: "runner.js",
      line: 1,
      form: "replace",
      replaceText: 'console.log("irrelevant");',
      testCommand: WRAPPED_TEST_COMMAND,
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
      passRegex: /this never matches either/,
      requireBaselineEvidence: /this text never appears/,
    });

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("baseline_evidence_not_matched");
    expect(result.baseline?.exitCode).toBe(137);
    expect(result.warnings.some((w) => BAND_WARNING.test(w))).toBe(true);
    expect(result.warnings.some((w) => EVIDENCE_WARNING.test(w))).toBe(true);
    // The band warning precedes the evidence-gate refusal in `warnings`,
    // not merely present alongside it: the whole point of moving the
    // push is that a reader sees the run was cut short BEFORE being
    // told nothing proves tests ran.
    const bandIndex = result.warnings.findIndex((w) => BAND_WARNING.test(w));
    const evidenceIndex = result.warnings.findIndex((w) =>
      EVIDENCE_WARNING.test(w),
    );
    expect(bandIndex).toBeGreaterThanOrEqual(0);
    expect(evidenceIndex).toBeGreaterThanOrEqual(0);
    expect(bandIndex).toBeLessThan(evidenceIndex);
  }, 20000);

  // Prints node's own built-in test-runner zero-count summary line
  // (`detectKnownZeroTestsEvidence`'s `node_test` shape), then SIGKILLs
  // its own process under the same surviving `sh -c` wrapper -- so the
  // baseline is BOTH a zero-tests refusal and a band-code exit, at once.
  // The zero-tests gate is checked ahead of `baselineFailed` itself (see
  // `setup.ts`), so before this round the band-warning push, still
  // sitting inside the `baselineFailed` block, never ran for this shape
  // at all.
  const SELF_KILLING_ZERO_TESTS_RUNNER_JS = [
    'console.log("# tests 0");',
    'process.kill(process.pid, "SIGKILL");',
    "",
  ].join("\n");

  const ZERO_TESTS_BAND_WARNING =
    /the baseline run exited with 137, the code a shell reports for a process killed by signal 9; the no_tests_executed verdict may rest on a run that was cut short/;

  it("a band-code baseline whose own output shows zero tests executed reports no_tests_executed AND the band warning naming that reason", async () => {
    useLockDir();
    const { repo } = initRepoWith(SELF_KILLING_ZERO_TESTS_RUNNER_JS);

    const result = await probe({
      file: "runner.js",
      line: 1,
      form: "replace",
      replaceText: 'console.log("irrelevant");',
      testCommand: WRAPPED_TEST_COMMAND,
      isolation: "inplace",
      expect: "fail",
      cwd: repo,
      logDir: makeTmpDir(),
    });

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("no_tests_executed");
    expect(result.baseline?.exitCode).toBe(137);
    expect(result.warnings.some((w) => ZERO_TESTS_BAND_WARNING.test(w))).toBe(
      true,
    );
  }, 20000);

  describe("out-of-band control: exit 1 carries no band warning, on either predicate", () => {
    // The fake phpunit-style runner (green suite, exit 1): a real,
    // ordinary non-zero exit code OUTSIDE the 128 + N band. Neither the
    // default path nor --pass-regex may attach the band's cut-short
    // wording to it.
    const RUNNER_JS = [
      "function summary() {",
      '  return "OK (3 tests, 5 assertions)";',
      "}",
      "console.log(summary());",
      "process.exit(1);",
      "",
    ].join("\n");

    it("the DEFAULT path (no --pass-regex): baseline_failed, exit 1, no band warning", async () => {
      useLockDir();
      const { repo } = initRepoWith(RUNNER_JS);

      const result = await probe({
        file: "runner.js",
        line: 2,
        form: "replace",
        replaceText: '  return "FAILURES!";',
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
      });

      expect(result.status).toBe("inconclusive");
      expect(result.reason).toBe("baseline_failed");
      expect(result.baseline?.exitCode).toBe(1);
      expect(result.warnings.some((w) => BAND_WARNING.test(w))).toBe(false);
      expect(
        result.warnings.some((w) =>
          /the code a shell reports for a process killed by signal/.test(w),
        ),
      ).toBe(false);
    });

    it("under --pass-regex: killed, exit 1, no band warning", async () => {
      useLockDir();
      const { repo } = initRepoWith(RUNNER_JS);

      const result = await probe({
        file: "runner.js",
        line: 2,
        form: "replace",
        replaceText: '  return "FAILURES!";',
        testCommand: "node runner.js",
        isolation: "inplace",
        expect: "fail",
        cwd: repo,
        logDir: makeTmpDir(),
        passRegex: /^OK \(/,
      });

      expect(result.status).toBe("killed");
      expect(result.baseline?.exitCode).toBe(1);
      expect(result.warnings.some((w) => BAND_WARNING.test(w))).toBe(false);
      expect(
        result.warnings.some((w) =>
          /the code a shell reports for a process killed by signal/.test(w),
        ),
      ).toBe(false);
    });
  });
});

describe("probe(): a run cut at the log limit", () => {
  /** 1024 bytes. */
  const LIMIT_MIB = 1 / 1024;
  /** Finite, so a missing cut costs a failed assertion, not the disk. */
  const FLOOD = "head -c 4096 /dev/zero";
  /** `command`, run only while the mutant is in the file. */
  const mutated = (command: string): string =>
    `if grep -q 'return false' fixture.js; then ${command}; fi`;
  /** Outlives the timeout, and passes the limit only when told to end. */
  const FLOOD_ON_TIMEOUT = `trap '${FLOOD}; sleep 30' TERM; while :; do sleep 0.1; done`;
  const CUT_WARNING = /passed the log limit of 0\.0009765625 MiB/;
  const SIGNAL_WARNING = /terminated by a signal/;

  function expectCut(result: ProbeResult, repo: string): void {
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("log_cap");
    expect(result.mutation_probe?.expectation).toBeUndefined();
    expect(result.mutation_probe?.restored_verified).toBe(true);
    expect(result.warnings.filter((w) => CUT_WARNING.test(w))).toHaveLength(1);
    expect(result.warnings.some((w) => SIGNAL_WARNING.test(w))).toBe(false);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(
      FIXTURE_JS,
    );
  }

  it.each<{
    run: string;
    overrides: Partial<ProbeOptions>;
    result: string;
  }>([
    {
      run: "the baseline --pre",
      overrides: { preCommand: FLOOD },
      result: "not_run",
    },
    {
      run: "the baseline",
      overrides: { testCommand: FLOOD },
      result: "not_run",
    },
    {
      run: "the mutant --pre",
      overrides: { preCommand: mutated(FLOOD) },
      result: "inconclusive",
    },
    {
      run: "a mutant run that would have survived",
      overrides: { testCommand: mutated(FLOOD) },
      result: "inconclusive",
    },
    {
      run: "a mutant run that never ends by itself",
      overrides: { testCommand: mutated(`${FLOOD}; sleep 30`) },
      result: "inconclusive",
    },
    {
      run: "a baseline whose timeout had fired already",
      overrides: { testCommand: FLOOD_ON_TIMEOUT, timeoutMs: 1000 },
      result: "not_run",
    },
    {
      run: "a mutant run whose timeout had fired already",
      overrides: {
        testCommand: mutated(FLOOD_ON_TIMEOUT),
        timeoutMs: 1000,
      },
      result: "inconclusive",
    },
  ])(
    "$run over the limit is inconclusive/log_cap and the file is as before",
    async ({ overrides, result: mutationResult }) => {
      useLockDir();
      const { repo } = initRepo();

      const result = await probe(
        baseOptions(repo, { maxLogMiB: LIMIT_MIB, ...overrides }),
      );

      expectCut(result, repo);
      expect(result.mutation_probe?.result).toBe(mutationResult);
    },
    30_000,
  );

  it("a cut baseline that rewrote the target leaves it so and names the kept backup", async () => {
    useLockDir();
    const { repo } = initRepo();
    const logDir = makeTmpDir();

    const result = await probe(
      baseOptions(repo, {
        maxLogMiB: LIMIT_MIB,
        testCommand: `echo '// rewritten' >> fixture.js; ${FLOOD}`,
        logDir,
      }),
    );

    expect(result.reason).toBe("log_cap");
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(
      `${FIXTURE_JS}// rewritten\n`,
    );
    const backupPath = path.join(logDir, "backup-fixture.js");
    expect(fs.readFileSync(backupPath, "utf8")).toBe(FIXTURE_JS);
    expect(
      result.warnings.some(
        (w) => w.includes(backupPath) && w.includes("also rewrote"),
      ),
    ).toBe(true);
  }, 30_000);

  /** A `--pre` that floods from its third run on: with one mutant, the
   * final rebuild. */
  function floodOnThirdRun(): string {
    const counter = JSON.stringify(path.join(makeTmpDir(), "runs"));
    return `echo x >> ${counter}; if [ $(wc -l < ${counter}) -ge 3 ]; then ${FLOOD}; fi`;
  }

  it("a final rebuild over the limit turns a killed mutant into inconclusive/log_cap", async () => {
    useLockDir();
    const { repo } = initRepo();

    const result = await probe(
      baseOptions(repo, {
        maxLogMiB: LIMIT_MIB,
        preCommand: floodOnThirdRun(),
      }),
    );

    expectCut(result, repo);
    expect(result.mutation_probe?.result).toBe("inconclusive");
    // The mutant's own run is still reported as it went.
    expect(result.test?.exitCode).toBe(1);
    expect(result.warnings.some((w) => w.includes("exited 0"))).toBe(false);
  }, 30_000);

  it("a plan records the cut mutant as log_cap and goes on", async () => {
    useLockDir();
    const { repo } = initRepo();

    const result = await probePlan({
      mutants: ["  return false;", "  return true;"].map((replaceText) => ({
        file: "fixture.js",
        line: 2,
        form: "replace" as const,
        replaceText,
      })),
      testCommand: `${mutated(FLOOD)}; node fixture.test.js`,
      isolation: "inplace",
      expect: "fail",
      maxLogMiB: LIMIT_MIB,
      cwd: repo,
      logDir: makeTmpDir(),
    });

    expect(result.results.map((r) => [r.status, r.reason])).toEqual([
      ["inconclusive", "log_cap"],
      ["killed", undefined],
    ]);
    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("mutant_inconclusive");
  }, 30_000);

  it("a plan whose final rebuild is over the limit does not conclude, and keeps its rows", async () => {
    useLockDir();
    const { repo } = initRepo();

    const result = await probePlan({
      mutants: [
        {
          file: "fixture.js",
          line: 2,
          form: "replace",
          replaceText: "  return false;",
        },
      ],
      testCommand: "node fixture.test.js",
      preCommand: floodOnThirdRun(),
      isolation: "inplace",
      expect: "fail",
      maxLogMiB: LIMIT_MIB,
      cwd: repo,
      logDir: makeTmpDir(),
    });

    expect(result.status).toBe("inconclusive");
    expect(result.reason).toBe("log_cap");
    expect(result.expectation).toBeUndefined();
    expect(result.results.map((r) => r.status)).toEqual(["killed"]);
  }, 30_000);

  /** Runs `probe` with a `--pre`, the nth `execCommand` call reported as
   * cut after the command had ended with exit 0 by itself. Calls: 1
   * baseline --pre, 2 baseline, 3 mutant --pre, 4 mutant, 5 final
   * rebuild. */
  async function probeWithCutCall(
    nth: number,
    aborted: boolean,
  ): Promise<ProbeResult> {
    const actualExec =
      await vi.importActual<typeof import("../src/exec.js")>("../src/exec.js");
    const mockExec = vi.mocked(execCommand);
    let callCount = 0;
    mockExec.mockImplementation(
      async (...args: Parameters<typeof execCommand>) => {
        callCount += 1;
        const result = await actualExec.execCommand(...args);
        return callCount === nth
          ? { ...result, exitCode: 0, logCapped: true, aborted }
          : result;
      },
    );
    try {
      const { repo } = initRepo();
      return await probe(baseOptions(repo, { preCommand: "true" }));
    } finally {
      mockExec.mockImplementation((...args: Parameters<typeof execCommand>) =>
        actualExec.execCommand(...args),
      );
    }
  }

  it.each([
    { run: "the baseline --pre", nth: 1 },
    { run: "the baseline", nth: 2 },
    { run: "the mutant --pre", nth: 3 },
    { run: "the mutant run", nth: 4 },
    { run: "the final rebuild", nth: 5 },
  ])(
    "$run cut after an exit 0 is log_cap, and aborted comes first",
    async ({ nth }) => {
      useLockDir();
      const cut = await probeWithCutCall(nth, false);
      expect(cut.status).toBe("inconclusive");
      expect(cut.reason).toBe("log_cap");

      useLockDir();
      const stopped = await probeWithCutCall(nth, true);
      // A stopped final rebuild leaves the mutant's verdict as it was.
      expect([stopped.status, stopped.reason]).toEqual(
        nth === 5 ? ["killed", undefined] : ["inconclusive", "aborted"],
      );
    },
    30_000,
  );

  it.each([
    { form: "probe", maxLogMiB: undefined, passed: 1024 },
    { form: "probe", maxLogMiB: 7, passed: 7 },
    { form: "plan", maxLogMiB: undefined, passed: 1024 },
    { form: "plan", maxLogMiB: 7, passed: 7 },
  ])(
    "$form: every --pre and test run is limited to $passed MiB when maxLogMiB is $maxLogMiB",
    async ({ form, maxLogMiB, passed }) => {
      useLockDir();
      const { repo } = initRepo();
      const options = baseOptions(repo, { preCommand: "true", maxLogMiB });
      vi.mocked(execCommand).mockClear();

      if (form === "probe") {
        await probe(options);
      } else {
        await probePlan({
          mutants: [
            {
              file: "fixture.js",
              line: 2,
              form: "replace",
              replaceText: "  return false;",
            },
          ],
          testCommand: options.testCommand,
          preCommand: options.preCommand,
          isolation: "inplace",
          expect: "fail",
          maxLogMiB,
          cwd: repo,
          logDir: options.logDir,
        });
      }

      expect(
        vi.mocked(execCommand).mock.calls.map(([, o]) => o.maxLogMiB),
      ).toEqual([passed, passed, passed, passed, passed]);
    },
    30_000,
  );

  it("refuses a maxLogMiB that is not a positive number, for a probe and a plan", async () => {
    const { repo } = initRepo();

    await expect(
      probe(baseOptions(repo, { maxLogMiB: Number.NaN })),
    ).rejects.toThrow(UsageError);
    await expect(
      probePlan({
        mutants: [],
        testCommand: "true",
        isolation: "inplace",
        expect: "fail",
        maxLogMiB: 0,
        cwd: repo,
        logDir: makeTmpDir(),
      }),
    ).rejects.toThrow(UsageError);
  });
});
