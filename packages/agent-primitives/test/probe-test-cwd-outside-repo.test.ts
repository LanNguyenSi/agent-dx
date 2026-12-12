import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  probe,
  probePlan,
  type ProbeOptions,
  type ProbePlanOptions,
  type ProbeResult,
} from "../src/probe/index.js";
import type { PlanMutantSpec } from "../src/probe/plan.js";
import { expectNoIsolationLeftovers } from "./helpers/no-leftovers.js";
import { spawnCli } from "./helpers/spawn-cli.js";

/**
 * A test command that BEGINS by `cd`-ing into another copy of the
 * project runs its suite against an unmutated tree while the mutant sits
 * in the tree this run opened, so every mutant reads as `survived`. The
 * `-i worktree` escape scan (`escapingRootMentions`) cannot see that: it
 * refuses a command naming the ROOT out, while this command names
 * somewhere else entirely, and under `-i inplace` that scan does not run
 * at all. So `openRunSetup` refuses a test command whose leading `cd`
 * (the only thing read: no shell parsing) leaves the containment root,
 * under either mode.
 *
 * This file is new rather than a table added to `plan.test.ts` or
 * `probe-refusal-contract.test.ts` because the rule has to be pinned at
 * both library entries and at the CLI, under both isolation modes, and
 * neither existing harness carries the other's (one is `probePlan()`
 * only, the other drives `probe()`'s envelope-shape contract).
 */

const FIXTURE_JS = [
  "function isPositive(n) {",
  "  return n > 0;",
  "}",
  "module.exports = { isPositive };",
  "",
].join("\n");

/** Reads `fixture.js` from its OWN cwd, records line 2 in a `runs.txt`
 * there, and exits non-zero for any mutant of it. Running it in another
 * copy is therefore observable twice: in what it records, and in the
 * verdict the run reports. */
const CHECK_JS = [
  "const fs = require('node:fs');",
  "const content = fs.readFileSync('fixture.js', 'utf8');",
  "fs.appendFileSync('runs.txt', content.split('\\n')[1] + '\\n');",
  "const { isPositive } = require('./fixture.js');",
  "if (isPositive(5) !== true) process.exit(1);",
  "if (isPositive(0) !== false) process.exit(1);",
  // A line `zero-tests.ts` reads as a test summary, so a run of this
  // check is never reported as `no_tests_executed`.
  "console.log('# tests 1');",
  "",
].join("\n");

/** The same check one directory down, reading the target through
 * `../fixture.js`: the positive control's command (`cd pkg && node
 * check.js`) leaves the invocation cwd behind and still sees the mutant. */
const PKG_CHECK_JS = [
  "const fs = require('node:fs');",
  "const content = fs.readFileSync('../fixture.js', 'utf8');",
  "fs.appendFileSync('runs.txt', content.split('\\n')[1] + '\\n');",
  "const { isPositive } = require('../fixture.js');",
  "if (isPositive(5) !== true) process.exit(1);",
  "if (isPositive(0) !== false) process.exit(1);",
  // A line `zero-tests.ts` reads as a test summary, so a run of this
  // check is never reported as `no_tests_executed`.
  "console.log('# tests 1');",
  "",
].join("\n");

/** The mutant every row is measured with: `return n > 0;` -> `return false;`. */
const MUTANT: PlanMutantSpec = {
  file: "fixture.js",
  line: 2,
  form: "replace",
  replaceText: "  return false;",
};

interface Fixture {
  /** Everything below lives here; only `repo` is the containment root. */
  base: string;
  repo: string;
  /** A sibling copy of the project, outside the repository. */
  copy: string;
  /** A second sibling copy whose directory name carries a space. */
  spacedCopy: string;
  /** A third sibling copy whose name merely STARTS with `copy`'s. */
  copyrc: string;
  /** `<repo>/linkout`: a symlink inside the repository pointing at
   * `copy`. */
  linkOut: string;
  /** A plain file outside the repository. */
  outsideFile: string;
  /** A directory no row has any business in, used as `HOME` by the rows
   * whose `cd` has no target of its own and so lands in the shell's home. */
  home: string;
  logs: string;
  lockDir: string;
}

function makeFixture(): Fixture {
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "agent-primitives-testcwd-")),
  );
  const repo = path.join(base, "repo");
  fs.mkdirSync(path.join(repo, "pkg"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  git("config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(repo, "fixture.js"), FIXTURE_JS);
  fs.writeFileSync(path.join(repo, "check.js"), CHECK_JS);
  fs.writeFileSync(path.join(repo, "pkg", "check.js"), PKG_CHECK_JS);
  git("add", "-A");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
  const copyOf = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "fixture.js"), FIXTURE_JS);
    fs.writeFileSync(path.join(dir, "check.js"), CHECK_JS);
  };
  const copy = path.join(base, "copy");
  copyOf(copy);
  const spacedCopy = path.join(base, "my copy");
  copyOf(spacedCopy);
  const copyrc = path.join(base, "copyrc");
  copyOf(copyrc);
  const outsideFile = path.join(base, "not-a-directory");
  fs.writeFileSync(outsideFile, "x\n");
  const linkOut = path.join(repo, "linkout");
  fs.symlinkSync(copy, linkOut);
  const home = path.join(base, "home");
  fs.mkdirSync(home, { recursive: true });
  // Created empty: the helpers that assert nothing was left behind read
  // it, and a run that never takes a lock would not have created it.
  const lockDir = path.join(base, "locks");
  fs.mkdirSync(lockDir, { recursive: true });
  return {
    base,
    repo,
    copy,
    spacedCopy,
    copyrc,
    linkOut,
    outsideFile,
    home,
    logs: path.join(base, "logs"),
    lockDir,
  };
}

const tmpDirs: string[] = [];
let savedLockDir: string | undefined;

/** A fresh fixture, in its own lock directory, cleaned up afterwards. */
function fixture(): Fixture {
  const fx = makeFixture();
  tmpDirs.push(fx.base);
  savedLockDir = process.env.AGENT_PRIMITIVES_LOCK_DIR;
  process.env.AGENT_PRIMITIVES_LOCK_DIR = fx.lockDir;
  return fx;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (savedLockDir === undefined) delete process.env.AGENT_PRIMITIVES_LOCK_DIR;
  else process.env.AGENT_PRIMITIVES_LOCK_DIR = savedLockDir;
  savedLockDir = undefined;
});

/** Nothing ran: neither the repository nor any copy has a `runs.txt`. */
function expectNeverRan(fx: Fixture): void {
  for (const dir of [
    fx.repo,
    path.join(fx.repo, "pkg"),
    fx.copy,
    fx.spacedCopy,
    fx.copyrc,
  ]) {
    expect(fs.existsSync(path.join(dir, "runs.txt"))).toBe(false);
  }
}

/** What every refused row asserts, in one place: the two phrases that
 * make the refusal readable, and that the run left nothing behind. */
function expectRefusal(
  warnings: string[],
  fx: Fixture,
  channel: string,
  tree: string,
): void {
  const message = warnings.join("\n");
  expect(message).toContain(channel);
  expect(message).toContain(tree);
  expect(message).toContain(`containment root ${fx.repo}`);
  expectNeverRan(fx);
  expectNoIsolationLeftovers(fx.repo, fx.lockDir);
}

describe("probe: a test command whose leading cd leaves the tree it mutates", () => {
  interface Row {
    name: string;
    command: (fx: Fixture) => string;
    /** The isolation the row runs under; `worktree` is the CLI default. */
    isolation: "inplace" | "worktree";
    /** The invocation cwd, relative to the repository (`""` is its
     * root); also what a relative `cd` is resolved against. */
    cwdRel?: string;
    /** Handed to `--pre` instead, for the row that pins `--pre`'s scope. */
    viaPre?: boolean;
    /** Run the test command with `HOME` pointing into the fixture, for
     * the rows whose `cd` names no target of its own: without it they
     * would land in the home directory of whoever ran the suite. */
    atHome?: boolean;
    /** Expected for a refused row: the channel phrase and the phrase
     * naming the tree that was left. */
    refused?: { channel: string; tree: string };
    /** Expected for a row this rule must not refuse. */
    outcome?: { status: string; reason?: string };
  }

  const out = (tree: string) => ({
    channel: "the test command (-t) begins with",
    tree,
  });
  const WORKTREE = "the isolated copy this run mutates";
  const WORKING = "the working tree this run mutates";

  const rows: Row[] = [
    {
      name: "refuses an absolute cd into a sibling copy, -i inplace",
      command: (fx) => `cd ${fx.copy} && node check.js`,
      isolation: "inplace",
      refused: out(WORKING),
    },
    {
      name: "refuses an absolute cd into a sibling copy, -i worktree",
      command: (fx) => `cd ${fx.copy} && node check.js`,
      isolation: "worktree",
      refused: out(WORKTREE),
    },
    {
      name: "refuses a relative cd that climbs out of the repository",
      command: () => "cd ../copy && node check.js",
      isolation: "inplace",
      refused: out(WORKING),
    },
    {
      // The invocation cwd is where a relative `cd` is resolved from, and
      // a plan entry's `file` too, so the row whose cwd is `pkg` would
      // have to name `../fixture.js`; the splice onto the cwd and the two
      // directions a relative target can go are pinned row by row in
      // `containment.test.ts`'s `testCommandCwdEscape()` table instead.
      name: "refuses a cd from a subdirectory up and out of the repository",
      command: () => "cd ../.. && node check.js",
      isolation: "inplace",
      cwdRel: "pkg",
      refused: out(WORKING),
    },
    {
      name: "refuses a single-quoted cd into a copy whose directory name has a space",
      command: (fx) => `cd '${fx.spacedCopy}' && node check.js`,
      isolation: "inplace",
      refused: out(WORKING),
    },
    {
      name: "refuses a double-quoted cd into the same copy",
      command: (fx) => `cd "${fx.spacedCopy}" && node check.js`,
      isolation: "inplace",
      refused: out(WORKING),
    },
    {
      name: "refuses a backslash-escaped cd into the same copy",
      command: (fx) =>
        `cd ${fx.spacedCopy.replace(/ /g, "\\ ")} && node check.js`,
      isolation: "inplace",
      refused: out(WORKING),
    },
    {
      name: "refuses a cd into a symlink that sits inside the repository and points out of it",
      command: (fx) => `cd ${fx.linkOut} && node check.js`,
      isolation: "inplace",
      refused: out(WORKING),
    },
    {
      name: "refuses a cd into the SIBLING `<copy>rc`, so no name-prefix reading of the target can let it through",
      command: (fx) => `cd ${fx.copyrc} && node check.js`,
      isolation: "inplace",
      refused: out(WORKING),
    },
    {
      name: "refuses a cd terminated by `;` rather than by `&&`",
      command: (fx) => `cd ${fx.copy}; node check.js`,
      isolation: "inplace",
      refused: out(WORKING),
    },
    {
      // The positive control: a `cd` into a subdirectory of the same
      // repository, in both modes, with the target read through
      // `../fixture.js`. The mutant is still seen, so this row fails if
      // the rule ever refuses a command that stays inside.
      name: "leaves a cd into a subdirectory of the same repository alone (positive control)",
      command: () => "cd pkg && node check.js",
      isolation: "inplace",
      outcome: { status: "killed" },
    },
    {
      name: "leaves the same cd alone under -i worktree (positive control)",
      command: () => "cd pkg && node check.js",
      isolation: "worktree",
      outcome: { status: "killed" },
    },
    {
      name: "leaves a cd to the invocation cwd itself alone (positive control)",
      command: () => "cd . && node check.js",
      isolation: "inplace",
      outcome: { status: "killed" },
    },
    {
      name: "leaves a cd to the repository root alone under -i inplace, where that root is the tree being mutated (positive control)",
      command: (fx) => `cd ${fx.repo} && node check.js`,
      isolation: "inplace",
      outcome: { status: "killed" },
    },
    {
      // Only the FIRST command is read, by decision: this one checks the
      // repository, so the mutant is seen and the trailing `cd` cannot
      // change the verdict.
      name: "leaves a cd that is not the first command alone (positive control)",
      command: (fx) => `node check.js && cd ${fx.copy}`,
      isolation: "inplace",
      outcome: { status: "killed" },
    },
    {
      // `--pre` runs in an invocation of its own: its `cd` cannot move
      // the test command's cwd, so this rule leaves `--pre` to the
      // escape scan. Had the two phases shared one shell, this command
      // would have run in the copy and reported `survived`.
      name: "leaves a leading cd in --pre alone, whose own invocation ends there (positive control)",
      command: (fx) => `cd ${fx.copy}`,
      isolation: "inplace",
      viaPre: true,
      outcome: { status: "killed" },
    },
    {
      name: "does not refuse a cd into a path that does not exist (a typo, or a miscased spelling): the run's own cd fails and the baseline goes red",
      command: (fx) =>
        `cd ${path.join(fx.base, "no-such-copy")} && node check.js`,
      isolation: "inplace",
      outcome: { status: "inconclusive", reason: "baseline_failed" },
    },
    {
      name: "does not refuse a cd into a file, which no test can run in",
      command: (fx) => `cd ${fx.outsideFile} && node check.js`,
      isolation: "inplace",
      outcome: { status: "inconclusive", reason: "baseline_failed" },
    },
    {
      name: "does not refuse a bare cd, whose target is the shell's home directory",
      command: () => "cd && node check.js",
      isolation: "inplace",
      atHome: true,
      outcome: { status: "inconclusive", reason: "baseline_failed" },
    },
    {
      name: "does not refuse a cd to ~, which this rule does not expand",
      command: () => "cd ~ && node check.js",
      isolation: "inplace",
      atHome: true,
      outcome: { status: "inconclusive", reason: "baseline_failed" },
    },
    {
      // An unset `$REPO` leaves `cd` with an empty target, which the shell
      // this package runs commands through treats as "stay where you
      // are": the mutant is seen, so the row is a positive control as
      // much as a scope note.
      name: "does not refuse a cd whose target is an expansion rather than a path",
      command: () => 'cd "$REPO" && node check.js',
      isolation: "inplace",
      outcome: { status: "killed" },
    },
  ];

  it.each(rows)("$name", async (row) => {
    const fx = fixture();
    const cwd =
      row.cwdRel === undefined ? fx.repo : path.join(fx.repo, row.cwdRel);
    const command = row.command(fx);
    const options: ProbePlanOptions = {
      mutants: [MUTANT],
      testCommand: row.viaPre === true ? "node check.js" : command,
      ...(row.viaPre === true ? { preCommand: command } : {}),
      isolation: row.isolation,
      expect: "fail",
      cwd,
      logDir: fx.logs,
      ...(row.atHome === true ? { env: { HOME: fx.home } } : {}),
    };

    const result = await probePlan(options);

    if (row.refused !== undefined) {
      expect(result.status).toBe("usage_error");
      expect(result.reason).toBe("test_command_escapes_isolation");
      expectRefusal(result.warnings, fx, row.refused.channel, row.refused.tree);
      // A plan records one baseline slot per distinct test command; the
      // refusal ends the plan before any of them runs.
      expect(result.baselines.map((b) => b.status)).toEqual(["not_run"]);
      expect(result.baselines.map((b) => b.reason)).toEqual([undefined]);
    } else {
      expect(result.reason).not.toBe("test_command_escapes_isolation");
      expect(result.status).toBe(row.outcome?.status);
      expect(result.reason).toBe(row.outcome?.reason);
      if (row.outcome?.status === "killed") {
        expect(result.results.map((r) => r.status)).toEqual(["killed"]);
      }
    }
  });

  it("refuses the single probe's -t the same way, before the lock or any baseline", async () => {
    const fx = fixture();
    const options: ProbeOptions = {
      file: "fixture.js",
      line: 2,
      form: "replace",
      replaceText: "  return false;",
      testCommand: `cd ${fx.copy} && node check.js`,
      isolation: "inplace",
      expect: "fail",
      cwd: fx.repo,
      logDir: fx.logs,
    };

    const result: ProbeResult = await probe(options);

    expect(result.status).toBe("usage_error");
    expect(result.reason).toBe("test_command_escapes_isolation");
    expectRefusal(
      result.warnings,
      fx,
      "the test command (-t) begins with",
      "the working tree this run mutates",
    );
    expect(result.baseline).toBeUndefined();
    expect(result.mutant).toBeUndefined();
    expect(result.mutation_probe).toBeUndefined();
    // Nothing was ever applied to the tree either.
    expect(fs.readFileSync(path.join(fx.repo, "fixture.js"), "utf8")).toBe(
      FIXTURE_JS,
    );
  });

  it("names a plan entry's own test command by its plan path, first entry and later entry alike", async () => {
    const first = fixture();
    const firstResult = await probePlan({
      mutants: [
        { ...MUTANT, testCommand: `cd ${first.copy} && node check.js` },
        { ...MUTANT, testCommand: "node check.js" },
      ],
      isolation: "inplace",
      expect: "fail",
      cwd: first.repo,
      logDir: first.logs,
    });
    expect(firstResult.reason).toBe("test_command_escapes_isolation");
    const firstName = firstResult.warnings.join("\n");
    expect(firstName).toContain("plan.mutants[0].test begins with");
    expect(firstName).not.toContain("the test command (-t)");
    expect(firstResult.results.map((r) => r.status)).toEqual([
      "not_run",
      "not_run",
    ]);
    expectNeverRan(first);

    const later = fixture();
    const laterResult = await probePlan({
      mutants: [
        MUTANT,
        {
          ...MUTANT,
          line: 4,
          testCommand: `cd ${later.copy} && node check.js`,
        },
      ],
      testCommand: "node check.js",
      isolation: "inplace",
      expect: "fail",
      cwd: later.repo,
      logDir: later.logs,
    });
    expect(laterResult.reason).toBe("test_command_escapes_isolation");
    const laterName = laterResult.warnings.join("\n");
    // The later entry's own command is the one named; the clean
    // plan-level command is not.
    expect(laterName).toContain("plan.mutants[1].test begins with");
    expect(laterName).not.toContain("the test command (-t)");
    expect(laterResult.results.map((r) => r.status)).toEqual([
      "not_run",
      "not_run",
    ]);
    expectNeverRan(later);
  });

  it("leaves the check to the caller under --allow-outside, whose target was allowed outside this root to begin with", async () => {
    const fx = fixture();
    const result = await probePlan({
      mutants: [MUTANT],
      testCommand: `cd ${fx.copy} && node check.js`,
      isolation: "inplace",
      expect: "fail",
      allowOutside: true,
      cwd: fx.repo,
      logDir: fx.logs,
    });

    // Documented opt-out: `--allow-outside` says what this run mutates
    // may lie outside the containment root, so a rule defined by that
    // root cannot judge it. The wrong verdict the rule would have
    // refused is what the opt-out trades away, and it is pinned here so
    // the trade stays a decision rather than becoming an accident.
    expect(result.reason).not.toBe("test_command_escapes_isolation");
    expect(result.status).toBe("survived");
    expect(result.results.map((r) => r.status)).toEqual(["survived"]);
  });
});

describe("probe --plan: the CLI reports a sibling-copy plan as a refusal, not a verdict", () => {
  interface CliRow {
    name: string;
    /** The plan file, spelled against the fixture. */
    plan: (fx: Fixture) => Record<string, unknown>;
    status: string;
    reason?: string;
    /** Every `plan.results[].status`, so no verdict can hide in one. */
    results: string[];
    code: number;
  }

  const rows: CliRow[] = [
    {
      name: "a plan whose test command cd-s into a sibling copy, -i inplace",
      plan: (fx) => ({
        test: `cd ${fx.copy} && node check.js`,
        isolation: "inplace",
        mutants: [{ file: "fixture.js", line: 2, replace: "  return false;" }],
      }),
      status: "usage_error",
      reason: "test_command_escapes_isolation",
      results: ["not_run"],
      code: 2,
    },
    {
      name: "the same plan under the default -i worktree",
      plan: (fx) => ({
        test: `cd ${fx.copy} && node check.js`,
        mutants: [{ file: "fixture.js", line: 2, replace: "  return false;" }],
      }),
      status: "usage_error",
      reason: "test_command_escapes_isolation",
      results: ["not_run"],
      code: 2,
    },
    {
      name: "the same cd named by one mutant's own test command instead",
      plan: (fx) => ({
        mutants: [
          {
            file: "fixture.js",
            line: 2,
            replace: "  return false;",
            test: `cd ${fx.linkOut} && node check.js`,
          },
        ],
      }),
      status: "usage_error",
      reason: "test_command_escapes_isolation",
      results: ["not_run"],
      code: 2,
    },
    {
      // The positive control, as a row of the same table: the same plan
      // shape, `cd`-ing into a subdirectory of the repository instead of
      // out of it.
      name: "POSITIVE CONTROL: the same plan cd-ing into a subdirectory of the repository",
      plan: () => ({
        test: "cd pkg && node check.js",
        isolation: "inplace",
        mutants: [{ file: "fixture.js", line: 2, replace: "  return false;" }],
      }),
      status: "killed",
      results: ["killed"],
      code: 0,
    },
  ];

  it.each(rows)("$name", async (row) => {
    const fx = fixture();
    fs.mkdirSync(fx.logs, { recursive: true });
    const planPath = path.join(fx.logs, "plan.json");
    fs.writeFileSync(planPath, JSON.stringify(row.plan(fx)));

    const run = await spawnCli([
      "-C",
      fx.repo,
      "-l",
      path.join(fx.logs, "cli"),
      "-m",
      "100000",
      "probe",
      "--plan",
      planPath,
    ]);
    const envelope = JSON.parse(run.stdout) as {
      status: string;
      reason?: string;
      warnings: string[];
      plan?: { results: { status: string }[] };
    };

    expect(envelope.status).toBe(row.status);
    expect(envelope.reason).toBe(row.reason);
    expect(envelope.plan?.results.map((r) => r.status)).toEqual(row.results);
    expect(run.code).toBe(row.code);
    if (row.reason === undefined) {
      expect(envelope.warnings.join("\n")).not.toContain("begins with");
      expect(envelope.warnings.join("\n")).not.toContain(
        "test_command_escapes_isolation",
      );
    }
  });
});
