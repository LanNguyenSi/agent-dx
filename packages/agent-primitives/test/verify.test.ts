import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, afterEach } from "vitest";
import {
  verify,
  selectDetector,
  genericDetector,
  vitestDetector,
  tscDetector,
  eslintDetector,
  phpunitDetector,
  phpstanDetector,
  phpcsDetector,
  DEFAULT_CHECKS,
  DEFAULT_DETECTORS,
  VerifyUsageError,
  deriveCheckName,
} from "../src/verify/index.js";
import {
  DEFAULTS_FILE_MAX_BYTES,
  DEFAULTS_FILE_NAME,
} from "../src/probe/defaults-file.js";
import {
  phpunitZeroTestsVerdict,
  PROGRESS_COUNTER_LINE,
  stripAnsiSgr,
} from "../src/verify/detectors/phpunit.js";
import { UsageError } from "../src/envelope.js";
import type {
  Detector,
  DetectorParseResult,
  ExecLike,
} from "../src/verify/types.js";
import { execCommand } from "../src/exec.js";
import type { ExecResult } from "../src/exec.js";
import { compilePassRegex } from "../src/pass-regex.js";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, "fixtures");
const CAPTURED_DIR = path.join(FIXTURES_DIR, "captured");

/** Reads one captured real-tool-output fixture (see
 * test/fixtures/README.md for the tool versions these were captured
 * from). */
function readCaptured(name: string): string {
  return fs.readFileSync(path.join(CAPTURED_DIR, `${name}.txt`), "utf8");
}

/** The three-valued zero-tests reading for one phpunit output, verdict
 * only: `"zero"`, `"not_zero"`, or `"ambiguous"` (see
 * `phpunitZeroTestsVerdict` for what each one means). */
function zeroTests(output: string): string {
  return phpunitZeroTestsVerdict(output).verdict;
}

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-primitives-verify-test-"),
  );
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writePackageJson(cwd: string, scripts: Record<string, string>): void {
  fs.writeFileSync(
    path.join(cwd, "package.json"),
    JSON.stringify({ name: "verify-fixture", version: "0.0.0", scripts }),
  );
}

/** Stub execFn: never spawns a real process. Records every invoked
 * command (for fail-fast / order assertions) and returns a canned
 * ExecResult per command (default: exit 0, no output). */
function makeStubExec(responses: Record<string, Partial<ExecResult>> = {}): {
  fn: ExecLike;
  calls: string[];
} {
  const calls: string[] = [];
  const fn: ExecLike = async (cmd, options) => {
    calls.push(cmd);
    const r = responses[cmd] ?? {};
    return {
      exitCode: r.exitCode ?? 0,
      durationMs: r.durationMs ?? 1,
      stdoutTail: r.stdoutTail ?? "",
      stderrTail: r.stderrTail ?? "",
      logPath: r.logPath ?? path.join(options.logDir, "stub.log"),
      timedOut: r.timedOut ?? false,
      aborted: r.aborted ?? false,
      logWriteFailed: false,
      outputMayBeIncomplete: r.outputMayBeIncomplete ?? false,
      stdioClosed: r.stdioClosed ?? true,
      stdoutTruncated: r.stdoutTruncated ?? false,
      stderrTruncated: r.stderrTruncated ?? false,
    };
  };
  return { fn, calls };
}

describe("verify: check resolution", () => {
  it("an -x override wins over a package.json script of the same name", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { build: "should-not-run" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["build"],
      overrides: { build: "echo overridden" },
      execFn: fn,
    });
    expect(calls).toEqual(["echo overridden"]);
    expect(result.checks[0].command).toBe("echo overridden");
  });

  it("falls back to `npm run <name> --silent` when package.json has the script and no override is given", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { build: "tsc" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, checks: ["build"], execFn: fn });
    expect(calls).toEqual(["npm run build --silent"]);
    expect(result.checks[0]).toMatchObject({
      name: "build",
      command: "npm run build --silent",
      status: "pass",
    });
  });

  describe("explicit checks without -c run alone", () => {
    const names = (r: { checks: { name: string }[] }) =>
      r.checks.map((c) => c.name);
    const setup = () => {
      const cwd = makeTmpDir();
      writePackageJson(cwd, {
        build: "b",
        typecheck: "t",
        lint: "l",
        test: "x",
      });
      return cwd;
    };

    it("-x alone runs only the -x check, with no hint and no default list", async () => {
      const cwd = setup();
      const { fn, calls } = makeStubExec();
      const result = await verify({
        cwd,
        logDir: makeTmpDir(),
        overrides: { mycheck: "echo hi" },
        execFn: fn,
      });
      expect(names(result)).toEqual(["mycheck"]);
      expect(calls).toEqual(["echo hi"]);
      expect(result.warnings).toEqual([]);
    });

    it("several -x alone run exactly those checks", async () => {
      const cwd = setup();
      const result = await verify({
        cwd,
        logDir: makeTmpDir(),
        overrides: { a: "echo a", b: "echo b" },
        execFn: makeStubExec().fn,
      });
      expect(names(result)).toEqual(["a", "b"]);
      expect(result.warnings).toEqual([]);
    });

    it("--argv alone runs only the argv check", async () => {
      const cwd = setup();
      const { fn, calls } = makeStubExec();
      const result = await verify({
        cwd,
        logDir: makeTmpDir(),
        argvChecks: { t: ["echo", "x"] },
        execFn: fn,
      });
      expect(names(result)).toEqual(["t"]);
      expect(calls).toEqual(["echo x"]);
      expect(result.warnings).toEqual([]);
    });

    it("--argv together with -x and no -c runs just those two", async () => {
      const cwd = setup();
      const result = await verify({
        cwd,
        logDir: makeTmpDir(),
        overrides: { a: "echo a" },
        argvChecks: { t: ["echo", "x"] },
        execFn: makeStubExec().fn,
      });
      expect(names(result).sort()).toEqual(["a", "t"]);
      expect(result.warnings).toEqual([]);
    });

    it("-c with --argv keeps the listed checks and adds the argv check", async () => {
      const cwd = setup();
      const result = await verify({
        cwd,
        logDir: makeTmpDir(),
        checks: ["build"],
        argvChecks: { t: ["echo", "x"] },
        execFn: makeStubExec().fn,
      });
      expect(names(result)).toEqual(["build", "t"]);
    });

    it("-c with -x keeps the listed checks and adds the override-only check", async () => {
      const cwd = setup();
      const result = await verify({
        cwd,
        logDir: makeTmpDir(),
        checks: ["build"],
        overrides: { mycheck: "echo hi" },
        execFn: makeStubExec().fn,
      });
      expect(names(result)).toEqual(["build", "mycheck"]);
    });

    it("an empty -c with --argv runs only the argv check", async () => {
      const cwd = setup();
      const result = await verify({
        cwd,
        logDir: makeTmpDir(),
        checks: [],
        argvChecks: { t: ["echo", "x"] },
        execFn: makeStubExec().fn,
      });
      expect(names(result)).toEqual(["t"]);
    });

    it("neither -x, --argv nor -c runs the default list", async () => {
      const cwd = setup();
      const result = await verify({
        cwd,
        logDir: makeTmpDir(),
        execFn: makeStubExec().fn,
      });
      expect(names(result)).toEqual(["build", "typecheck", "lint", "test"]);
      expect(result.warnings).toEqual([]);
    });

    it("-c and no -x runs the listed checks only", async () => {
      const cwd = makeTmpDir();
      writePackageJson(cwd, { test: "x" });
      const result = await verify({
        cwd,
        logDir: makeTmpDir(),
        checks: ["test"],
        execFn: makeStubExec().fn,
      });
      expect(names(result)).toEqual(["test"]);
      expect(result.warnings).toEqual([]);
    });
  });

  it("a requested check with neither an override nor a matching script is an explicit no_script non-pass", async () => {
    const cwd = makeTmpDir();
    // A second, resolvable check keeps this run from being all-skipped
    // (which is its own status: "error" / nothing_verified case, covered
    // separately below): this test's own concern is per-check resolution.
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec({
      "npm run test --silent": { exitCode: 0 },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["lint", "test"],
      execFn: fn,
    });
    expect(calls).toEqual(["npm run test --silent"]);
    expect(result.checks[0].command).toBeUndefined();
    expect(result.checks[0]).toMatchObject({
      name: "lint",
      status: "skipped",
      reason: "no_script",
      failures: [],
    });
    expect(result.checks[0].summary.skipped).toBe(1);
    expect(result.warnings).toContain(
      "lint: no_script: no -x override or matching package.json script; pass -c with the checks this repo has",
    );
    expect(result.status).toBe("error");

    const overridden = await verify({
      cwd,
      logDir,
      checks: ["lint"],
      overrides: { lint: "echo ok" },
      execFn: fn,
    });
    expect(overridden.checks[0]).toMatchObject({
      name: "lint",
      command: "echo ok",
      status: "pass",
    });
    expect(overridden.status).toBe("pass");
  });

  it("a check name that appears only via -x (not in the requested/default list) still runs", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: [],
      overrides: { mycheck: "echo hi" },
      execFn: fn,
    });
    expect(calls).toEqual(["echo hi"]);
    expect(result.checks.map((c) => c.name)).toEqual(["mycheck"]);
  });
});

describe("verify: check order", () => {
  it("runs build, typecheck, lint, test in that order by default", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {
      build: "b",
      typecheck: "t",
      lint: "l",
      test: "te",
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, execFn: fn });
    expect(result.checks.map((c) => c.name)).toEqual(DEFAULT_CHECKS);
    expect(calls).toEqual([
      "npm run build --silent",
      "npm run typecheck --silent",
      "npm run lint --silent",
      "npm run test --silent",
    ]);
  });

  it("-c limits and orders the checks that are run", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {
      build: "b",
      typecheck: "t",
      lint: "l",
      test: "te",
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["test", "build"],
      execFn: fn,
    });
    expect(result.checks.map((c) => c.name)).toEqual(["test", "build"]);
    expect(calls).toEqual(["npm run test --silent", "npm run build --silent"]);
  });
});

describe("verify: --fail-fast", () => {
  it("stops after the first non-pass check; the next check's command is never invoked", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {
      build: "b",
      typecheck: "t",
      lint: "l",
      test: "te",
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec({
      "npm run build --silent": { exitCode: 1 },
    });
    const result = await verify({ cwd, logDir, failFast: true, execFn: fn });
    expect(calls).toEqual(["npm run build --silent"]);
    expect(result.checks.map((c) => c.name)).toEqual(["build"]);
    expect(result.status).toBe("fail");
  });

  it("stops on an error (exit 127) status too, not only on fail; the next check's command is never invoked", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {
      build: "b",
      typecheck: "t",
      lint: "l",
      test: "te",
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec({
      "npm run build --silent": { exitCode: 127 },
    });
    const result = await verify({ cwd, logDir, failFast: true, execFn: fn });
    expect(calls).toEqual(["npm run build --silent"]);
    expect(result.checks.map((c) => c.name)).toEqual(["build"]);
    expect(result.checks[0].status).toBe("error");
    expect(result.status).toBe("error");
  });

  it("stops on a timed-out first check too; the next check's command is never invoked", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {
      build: "b",
      typecheck: "t",
      lint: "l",
      test: "te",
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec({
      "npm run build --silent": { timedOut: true },
    });
    const result = await verify({ cwd, logDir, failFast: true, execFn: fn });
    expect(calls).toEqual(["npm run build --silent"]);
    expect(result.checks.map((c) => c.name)).toEqual(["build"]);
    expect(result.checks[0].status).toBe("error");
    expect(result.checks[0].timedOut).toBe(true);
    expect(result.status).toBe("error");
  });

  it("without --fail-fast, every check still runs after an earlier failure", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {
      build: "b",
      typecheck: "t",
      lint: "l",
      test: "te",
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec({
      "npm run build --silent": { exitCode: 1 },
    });
    const result = await verify({ cwd, logDir, failFast: false, execFn: fn });
    expect(calls).toEqual([
      "npm run build --silent",
      "npm run typecheck --silent",
      "npm run lint --silent",
      "npm run test --silent",
    ]);
    expect(result.checks).toHaveLength(4);
  });
});

describe("verify: shell exit code mapping", () => {
  it("maps shell exit 126 and 127 to status error, not fail", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { a: "x", b: "y" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run a --silent": { exitCode: 126 },
      "npm run b --silent": { exitCode: 127 },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["a", "b"],
      execFn: fn,
    });
    expect(result.checks[0].status).toBe("error");
    expect(result.checks[1].status).toBe("error");
    expect(result.status).toBe("error");
  });

  it("a genuine non-zero, non-126/127 exit maps to fail", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({ "npm run test --silent": { exitCode: 1 } });
    const result = await verify({ cwd, logDir, checks: ["test"], execFn: fn });
    expect(result.checks[0].status).toBe("fail");
    expect(result.status).toBe("fail");
  });
});

describe("verify: failures invariant for error checks", () => {
  it("a timed-out check with no parsed failures gets one synthetic failure naming timedOut, and summary.errors is 1", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": { timedOut: true, stdoutTail: "hang" },
    });
    const result = await verify({ cwd, logDir, checks: ["test"], execFn: fn });
    expect(result.checks[0].status).toBe("error");
    expect(result.checks[0].failures).toHaveLength(1);
    expect(result.checks[0].failures[0].message).toContain("timedOut");
    expect(result.checks[0].failures[0].message).toContain("hang");
    expect(result.checks[0].summary.errors).toBe(1);
    expect(result.status).toBe("error");
    expect(
      result.warnings.some((w) => w.includes("detector_matched_nothing")),
    ).toBe(true);
  });

  it("a 127 (not found) check with no parsed failures gets one synthetic failure naming the exit code, and summary.errors is 1", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { nope: "x" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run nope --silent": { exitCode: 127, stderrTail: "not found" },
    });
    const result = await verify({ cwd, logDir, checks: ["nope"], execFn: fn });
    expect(result.checks[0].status).toBe("error");
    expect(result.checks[0].failures).toHaveLength(1);
    expect(result.checks[0].failures[0].message).toContain("exit code 127");
    expect(result.checks[0].summary.errors).toBe(1);
    expect(result.status).toBe("error");
  });
});

describe("verify: failures invariant", () => {
  it("a fail status with a detector that parses zero failures gets one synthetic failure, never an empty list", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const nothingDetector: Detector = {
      name: "nothing",
      matches: () => true,
      parse: (): DetectorParseResult => ({
        summary: { passed: 0, failed: 0, skipped: 0, errors: 0, warnings: 0 },
        failures: [],
        warnings: [],
      }),
    };
    const { fn } = makeStubExec({
      "npm run test --silent": { exitCode: 1, stdoutTail: "boom" },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [nothingDetector],
    });
    expect(result.checks[0].status).toBe("fail");
    expect(result.checks[0].failures).toHaveLength(1);
    expect(result.checks[0].failures[0].message).toContain("exit code 1");
    expect(result.checks[0].failures[0].message).toContain("boom");
    expect(
      result.warnings.some((w) => w.includes("detector_matched_nothing")),
    ).toBe(true);
  });

  it("a pass status is never given a synthetic failure", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: makeStubExec({ "npm run test --silent": { exitCode: 0 } }).fn,
    });
    expect(result.checks[0].status).toBe("pass");
    expect(result.checks[0].failures).toEqual([]);
  });

  it("the invariant only increments the count when the detector itself reported 0 for it: a detector with an empty failures list but a nonzero failed count is left alone (never double counted)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    // Simulates a real shape: the `Tests` summary line survived the
    // captured tail (it is the very last line eslint/vitest print), but
    // the `FAIL` block itself was pushed out of the tail by a long diff,
    // so the detector's own `failures` list came back empty while its
    // `summary.failed` still correctly states 1.
    const partialDetector: Detector = {
      name: "partial",
      matches: () => true,
      parse: (): DetectorParseResult => ({
        summary: { passed: 0, failed: 1, skipped: 0, errors: 0, warnings: 0 },
        failures: [],
        warnings: [],
      }),
    };
    const { fn } = makeStubExec({
      "npm run test --silent": { exitCode: 1, stdoutTail: "boom" },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [partialDetector],
    });
    expect(result.checks[0].status).toBe("fail");
    // One synthetic entry is still added (the failures list was empty),
    // but the already-correct count of 1 is not bumped to 2.
    expect(result.checks[0].failures).toHaveLength(1);
    expect(result.checks[0].summary.failed).toBe(1);
  });
});

describe("verify: --max-failures", () => {
  it("caps each check's own failures list, failures-first, and marks truncatedByMaxFailures with the full list kept in fullChecks", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const manyFailuresDetector: Detector = {
      name: "many",
      matches: () => true,
      parse: (): DetectorParseResult => ({
        summary: { passed: 0, failed: 30, skipped: 0, errors: 0, warnings: 0 },
        failures: Array.from({ length: 30 }, (_, i) => ({ message: `f${i}` })),
        warnings: [],
      }),
    };
    const { fn } = makeStubExec({ "npm run test --silent": { exitCode: 1 } });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [manyFailuresDetector],
      maxFailures: 5,
    });
    expect(result.checks[0].failures).toHaveLength(5);
    expect(result.checks[0].failures[0].message).toBe("f0");
    expect(result.truncatedByMaxFailures).toBe(true);
    expect(result.fullChecks?.[0].failures).toHaveLength(30);
  });

  it("does not mark truncatedByMaxFailures when nothing exceeds the cap", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({ "npm run test --silent": { exitCode: 0 } });
    const result = await verify({ cwd, logDir, checks: ["test"], execFn: fn });
    expect(result.truncatedByMaxFailures).toBe(false);
    expect(result.fullChecks).toBeUndefined();
  });

  it("rejects maxFailures 0 as a usage error", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const err = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      maxFailures: 0,
    }).catch((e: unknown) => e);
    // verify's own refusal, carrying the reason the `verify` action puts in
    // the envelope, not a bare UsageError that would report
    // `command: "unknown"`.
    expect(err).toBeInstanceOf(VerifyUsageError);
    expect((err as VerifyUsageError).reason).toBe("usage_error");
    expect(calls).toEqual([]);
  });

  it("rejects a non-integer maxFailures as a usage error", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec();
    await expect(
      verify({ cwd, logDir, checks: ["test"], execFn: fn, maxFailures: 1.5 }),
    ).rejects.toThrow(UsageError);
  });
});

describe("verify: --fail-fast falls through a skipped check", () => {
  it("does not stop on a skipped check; a later fail still stops the run", async () => {
    const cwd = makeTmpDir();
    // No `build` script: the first default check resolves to skipped.
    writePackageJson(cwd, { typecheck: "t", lint: "l", test: "te" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, failFast: true, execFn: fn });
    expect(result.checks.map((c) => c.name)).toEqual(DEFAULT_CHECKS);
    expect(result.checks[0].status).toBe("skipped");
    expect(calls).toEqual([
      "npm run typecheck --silent",
      "npm run lint --silent",
      "npm run test --silent",
    ]);
    expect(result.status).toBe("error");
  });

  it("stops after the first check that actually fails, once past any leading skips", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { typecheck: "t", lint: "l", test: "te" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec({
      "npm run typecheck --silent": { exitCode: 1 },
    });
    const result = await verify({ cwd, logDir, failFast: true, execFn: fn });
    expect(calls).toEqual(["npm run typecheck --silent"]);
    expect(result.checks.map((c) => c.name)).toEqual(["build", "typecheck"]);
    expect(result.checks[0].status).toBe("skipped");
    expect(result.checks[1].status).toBe("fail");
    expect(result.status).toBe("error");
  });
});

describe("verify: check name validation", () => {
  it("a -c item that is not a valid check name runs as an implicit -x check under the derived name, with one canonical-form warning, not a usage error", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["npm run typecheck"],
      execFn: fn,
    });
    expect(calls).toEqual(["npm run typecheck"]);
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({
      name: "npm_run_typecheck",
      command: "npm run typecheck",
      status: "pass",
    });
    const implicitWarnings = result.warnings.filter((w) =>
      w.includes("implicit -x"),
    );
    expect(implicitWarnings).toHaveLength(1);
    expect(implicitWarnings[0]).toContain('"npm run typecheck"');
    expect(implicitWarnings[0]).toContain('"npm_run_typecheck"');
    expect(implicitWarnings[0]).toContain(
      `-c npm_run_typecheck -x 'npm_run_typecheck=npm run typecheck'`,
    );
  });

  it("rejects an -x override name carrying shell metacharacters before ever building a command", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    await expect(
      verify({
        cwd,
        logDir,
        checks: [],
        overrides: { "bad name": "echo hi" },
        execFn: fn,
      }),
    ).rejects.toThrow(UsageError);
    expect(calls).toEqual([]);
  });

  it("accepts names built only from letters, digits, underscore, dot, colon, and hyphen", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { "a.b:c-d_1": "x" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    await verify({ cwd, logDir, checks: ["a.b:c-d_1"], execFn: fn });
    expect(calls).toEqual(["npm run a.b:c-d_1 --silent"]);
  });

  it("a failing command item is a fail exactly as an explicit -x check would be (exit code propagates, no usage error)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec({ "exit 1": { exitCode: 1 } });
    const result = await verify({
      cwd,
      logDir,
      checks: ["exit 1"],
      execFn: fn,
    });
    expect(calls).toEqual(["exit 1"]);
    expect(result.checks[0]).toMatchObject({
      name: "exit_1",
      command: "exit 1",
      status: "fail",
      exitCode: 1,
    });
    expect(result.checks[0].failures).toHaveLength(1);
    expect(result.status).toBe("fail");
  });

  it("POSIX-quotes single quotes in the command inside the implicit -x warning's canonical form", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["echo 'hi'"],
      execFn: fn,
    });
    expect(calls).toEqual(["echo 'hi'"]);
    expect(result.checks[0]).toMatchObject({
      name: "echo_hi",
      command: "echo 'hi'",
      status: "pass",
    });
    const suffix = String.raw`-c echo_hi -x 'echo_hi=echo '\''hi'\'''`;
    expect(
      result.warnings.some(
        (w) => w.includes("implicit -x") && w.endsWith(suffix),
      ),
    ).toBe(true);
  });

  it("keeps the old hintless message for an invalid -x override name", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    let err: unknown;
    try {
      await verify({
        cwd,
        logDir,
        checks: [],
        overrides: { "bad name": "echo hi" },
        execFn: fn,
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toBe(
      `verify: invalid check name "bad name" (must match /^[A-Za-z0-9_.:-]+$/)`,
    );
    expect(calls).toEqual([]);
  });

  it("deriveCheckName derives a valid check name from any raw value", () => {
    expect(deriveCheckName("npm run typecheck")).toBe("npm_run_typecheck");
    expect(deriveCheckName("npm run typecheck:test")).toBe(
      "npm_run_typecheck:test",
    );
    expect(deriveCheckName("echo 'hi'")).toBe("echo_hi");
    expect(deriveCheckName(";;")).toBe("check");
    expect(deriveCheckName("--fix all")).toBe("fix_all");
    expect(deriveCheckName(".hidden")).toBe("hidden");
  });
});

describe("verify: duplicate check names", () => {
  it("-c d,d runs the check once, not twice", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { d: "x" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["d", "d"],
      execFn: fn,
    });
    expect(calls).toEqual(["npm run d --silent"]);
    expect(result.checks).toHaveLength(1);
  });
});

describe("verify: implicit -x from command -c items", () => {
  it.each([[""], ["   "], ["\t"]])(
    "an empty or whitespace-only item (%j) stays a usage error at the API, never a check that runs nothing",
    async (item) => {
      const cwd = makeTmpDir();
      writePackageJson(cwd, { test: "vitest run" });
      const logDir = makeTmpDir();
      const { fn, calls } = makeStubExec();
      const err = await verify({
        cwd,
        logDir,
        checks: [item],
        execFn: fn,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UsageError);
      expect((err as Error).message).toContain("invalid check name");
      expect(calls).toEqual([]);
    },
  );

  it("a plain name alone keeps today's meaning (npm run <name>) and carries no implicit -x warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "vitest run" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, checks: ["test"], execFn: fn });
    expect(calls).toEqual(["npm run test --silent"]);
    expect(result.checks[0]).toMatchObject({
      name: "test",
      command: "npm run test --silent",
      status: "pass",
    });
    expect(result.status).toBe("pass");
    expect(result.warnings).toEqual([]);
  });

  it("a -c value matching the name pattern but reading like a command (tsc) stays a check name, no warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { tsc: "tsc --noEmit" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, checks: ["tsc"], execFn: fn });
    expect(calls).toEqual(["npm run tsc --silent"]);
    expect(result.checks[0].name).toBe("tsc");
    expect(result.warnings).toEqual([]);
  });

  it("a command and a plain name in one -c list both run, in order, with exactly one implicit -x warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "vitest run" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["npm run build", "test"],
      execFn: fn,
    });
    expect(calls).toEqual(["npm run build", "npm run test --silent"]);
    expect(result.checks.map((c) => c.name)).toEqual(["npm_run_build", "test"]);
    expect(
      result.warnings.filter((w) => w.includes("implicit -x")),
    ).toHaveLength(1);
  });

  it("a command whose derived name equals an explicit -x key: the explicit -x keeps the name, the implicit one gets _2, both run", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["npm run build"],
      overrides: { npm_run_build: "echo explicit" },
      execFn: fn,
    });
    expect(calls).toEqual(["npm run build", "echo explicit"]);
    expect(result.checks).toHaveLength(2);
    expect(result.checks[0]).toMatchObject({
      name: "npm_run_build_2",
      command: "npm run build",
    });
    expect(result.checks[1]).toMatchObject({
      name: "npm_run_build",
      command: "echo explicit",
    });
    expect(
      result.warnings.some(
        (w) =>
          w.includes("implicit -x") && w.includes('check "npm_run_build_2"'),
      ),
    ).toBe(true);
  });

  it("a plain -c name equal to a command item's derived name keeps it; the implicit one gets _2", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { npm_run_build: "x" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["npm_run_build", "npm run build"],
      execFn: fn,
    });
    expect(calls).toEqual(["npm run npm_run_build --silent", "npm run build"]);
    expect(result.checks.map((c) => c.name)).toEqual([
      "npm_run_build",
      "npm_run_build_2",
    ]);
  });

  it("two different command items deriving the same name: the second gets the _2 suffix, both run", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["npm test", "npm/test"],
      execFn: fn,
    });
    expect(calls).toEqual(["npm test", "npm/test"]);
    expect(result.checks.map((c) => c.name)).toEqual([
      "npm_test",
      "npm_test_2",
    ]);
    expect(
      result.warnings.filter((w) => w.includes("implicit -x")),
    ).toHaveLength(2);
    expect(
      result.warnings.some(
        (w) => w.includes("implicit -x") && w.includes('check "npm_test_2"'),
      ),
    ).toBe(true);
  });

  it("two identical command items collapse to one check and one warning, the way a duplicated -c name does", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["npm test", "npm test"],
      execFn: fn,
    });
    expect(calls).toEqual(["npm test"]);
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0].name).toBe("npm_test");
    expect(
      result.warnings.filter((w) => w.includes("implicit -x")),
    ).toHaveLength(1);
  });
});

describe("verify: nothing_verified", () => {
  it("every requested check resolving to skipped is status error, reason nothing_verified, with a warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, execFn: fn });
    expect(calls).toEqual([]);
    expect(result.checks.every((c) => c.status === "skipped")).toBe(true);
    expect(result.status).toBe("error");
    expect(result.reason).toBe("nothing_verified");
    expect(result.warnings.some((w) => w.includes("nothing_verified"))).toBe(
      true,
    );
  });

  it("an empty resolved check list (checks: []) is status error, reason nothing_verified, never a silent pass", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, checks: [], execFn: fn });
    expect(calls).toEqual([]);
    expect(result.checks).toEqual([]);
    expect(result.status).toBe("error");
    expect(result.reason).toBe("nothing_verified");
    expect(result.warnings.some((w) => w.includes("nothing_verified"))).toBe(
      true,
    );
  });
});

describe("verify: unique per-run logs", () => {
  it("two runs sharing one logDir keep separate log files; the second run's logPath contains only its own output", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { echoer: "x" });
    const logDir = makeTmpDir();

    const firstResult = await verify({
      cwd,
      logDir,
      checks: ["echoer"],
      overrides: { echoer: "echo first-run-output" },
    });
    const secondResult = await verify({
      cwd,
      logDir,
      checks: ["echoer"],
      overrides: { echoer: "echo second-run-output" },
    });

    const firstLogPath = firstResult.checks[0].logPath as string;
    const secondLogPath = secondResult.checks[0].logPath as string;
    expect(firstLogPath).not.toBe(secondLogPath);

    const secondLogContents = fs.readFileSync(secondLogPath, "utf8");
    expect(secondLogContents).toContain("second-run-output");
    expect(secondLogContents).not.toContain("first-run-output");

    const firstLogContents = fs.readFileSync(firstLogPath, "utf8");
    expect(firstLogContents).toContain("first-run-output");
    expect(firstLogContents).not.toContain("second-run-output");
  }, 20000);
});

describe("verify: status ternary, error wins over fail", () => {
  it("one exit-1 (fail) check and one exit-127 (error) check: top-level status is error", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { failer: "x", errorer: "y" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run failer --silent": { exitCode: 1 },
      "npm run errorer --silent": { exitCode: 127 },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["failer", "errorer"],
      execFn: fn,
    });
    expect(result.checks[0].status).toBe("fail");
    expect(result.checks[1].status).toBe("error");
    expect(result.status).toBe("error");
  });
});

describe("verify: detector selection through verify()", () => {
  function makeStubDetector(name: string, matches: boolean): Detector {
    return {
      name,
      matches: () => matches,
      parse: (): DetectorParseResult => ({
        summary: { passed: 0, failed: 0, skipped: 0, errors: 0, warnings: 0 },
        failures: [],
        warnings: [],
      }),
    };
  }

  it("two always-matching candidates plus the default fallback: ambiguity warning names both candidates, checks[0].detector is the fallback", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({ "npm run test --silent": { exitCode: 0 } });
    const alpha = makeStubDetector("alpha", true);
    const beta = makeStubDetector("beta", true);
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [alpha, beta],
    });
    expect(result.checks[0].detector).toBe(genericDetector.name);
    expect(
      result.warnings.some(
        (w) =>
          w.includes("ambiguous") && w.includes("alpha") && w.includes("beta"),
      ),
    ).toBe(true);
  });

  it("one matching candidate: checks[0].detector is that candidate's name", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({ "npm run test --silent": { exitCode: 0 } });
    const alpha = makeStubDetector("alpha", true);
    const beta = makeStubDetector("beta", false);
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [alpha, beta],
    });
    expect(result.checks[0].detector).toBe("alpha");
  });
});

describe("verify: package.json unreadable warning", () => {
  it("warns when a requested check needs script resolution and package.json is missing", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const { fn } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
    });
    expect(
      result.warnings.some((w) => w.includes("package.json not readable")),
    ).toBe(true);
  });

  it("does not warn when every requested name is covered by an -x override, even with no package.json", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const { fn } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: [],
      overrides: { mycheck: "echo hi" },
      execFn: fn,
    });
    expect(
      result.warnings.some((w) => w.includes("package.json not readable")),
    ).toBe(false);
  });
});

describe("verify: summary.errors floor", () => {
  it("a stub detector returning nonempty failures with summary.errors 0 on a 127 exit still reports summary.errors 1", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { nope: "x" });
    const logDir = makeTmpDir();
    const oneFailureDetector: Detector = {
      name: "one-failure",
      matches: () => true,
      parse: (): DetectorParseResult => ({
        summary: { passed: 0, failed: 1, skipped: 0, errors: 0, warnings: 0 },
        failures: [{ message: "some parsed failure" }],
        warnings: [],
      }),
    };
    const { fn } = makeStubExec({ "npm run nope --silent": { exitCode: 127 } });
    const result = await verify({
      cwd,
      logDir,
      checks: ["nope"],
      execFn: fn,
      detectors: [oneFailureDetector],
    });
    expect(result.checks[0].status).toBe("error");
    expect(result.checks[0].failures).toHaveLength(1);
    expect(result.checks[0].failures[0].message).toBe("some parsed failure");
    expect(result.checks[0].summary.errors).toBe(1);
  });
});

describe("verify: exec rejection is a per-check error, not a thrown promise", () => {
  it("an execFn that rejects records that check as status error with a synthetic failure naming the error, and the run continues", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { broken: "x", test: "te" });
    const logDir = makeTmpDir();
    const failingExec: ExecLike = async (cmd) => {
      if (cmd === "npm run broken --silent") {
        throw new Error("simulated exec failure: ENOSPC");
      }
      return {
        exitCode: 0,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        logPath: path.join(logDir, "stub.log"),
        timedOut: false,
        aborted: false,
        logWriteFailed: false,
        outputMayBeIncomplete: false,
        stdioClosed: true,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    };
    const result = await verify({
      cwd,
      logDir,
      checks: ["broken", "test"],
      execFn: failingExec,
    });
    expect(result.checks[0].name).toBe("broken");
    expect(result.checks[0].status).toBe("error");
    expect(result.checks[0].failures).toHaveLength(1);
    expect(result.checks[0].failures[0].message).toContain(
      "simulated exec failure",
    );
    expect(result.checks[0].summary.errors).toBe(1);
    // The run continues past the failed check to the next one.
    expect(result.checks[1].name).toBe("test");
    expect(result.checks[1].status).toBe("pass");
    expect(result.status).toBe("error");
  });

  it("a --pass-regex configured for a check whose execFn rejects warns that the predicate was never consulted", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { broken: "x" });
    const logDir = makeTmpDir();
    const failingExec: ExecLike = async () => {
      throw new Error("simulated exec failure: ENOSPC");
    };
    const result = await verify({
      cwd,
      logDir,
      checks: ["broken"],
      execFn: failingExec,
      passRegexes: { broken: /ok/ },
    });
    expect(result.checks[0].status).toBe("error");
    expect(result.warnings).toContain(
      "broken: --pass-regex (ok) was given but the check failed to run (exec failed), so the predicate was never consulted",
    );
  });
});

describe("verify: detector warnings merge", () => {
  it("merges a detector's own parsed.warnings into the top-level warnings, prefixed with the check name", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const warningDetector: Detector = {
      name: "warns",
      matches: () => true,
      parse: (): DetectorParseResult => ({
        summary: { passed: 1, failed: 0, skipped: 0, errors: 0, warnings: 1 },
        failures: [],
        warnings: ["a deprecation notice"],
      }),
    };
    const { fn } = makeStubExec({ "npm run test --silent": { exitCode: 0 } });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [warningDetector],
    });
    expect(result.warnings).toContain("test: a deprecation notice");
  });
});

describe("verify: --pass-regex opt-in success predicate", () => {
  it("regex matched + exit 1 -> pass, with a warning naming the non-zero exit code (AC-003)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 1,
        stdoutTail: "OK (11 tests, 17 assertions)\n",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    expect(check.exitCode).toBe(1);
    expect(check.passRegex).toBe("^OK \\(");
    expect(
      result.warnings.some(
        (w) =>
          w.includes("test: --pass-regex (^OK \\() matched") &&
          w.includes("non-zero exit code (1)"),
      ),
    ).toBe(true);
    expect(result.status).toBe("pass");
  });

  it("regex absent + exit 0 -> fail, with a warning naming the pattern (AC-003)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: "something else entirely\n",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    const check = result.checks[0];
    expect(check.status).toBe("fail");
    expect(check.exitCode).toBe(0);
    expect(
      result.warnings.some((w) =>
        w.includes(
          "test: --pass-regex (^OK \\() did not match the check's output",
        ),
      ),
    ).toBe(true);
    expect(result.status).toBe("fail");
  });

  it("a predicate-decided pass with the detector's own parsed failures still reports pass, but warns the predicate may be too loose", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    // The real phpunit-fail.txt fixture: a genuine `FAILURES!` run
    // (`Tests: 2, Assertions: 2, Failures: 1.`). A predicate matching
    // its banner line ahead of the failure section is exactly the "too
    // loose" shape this warning exists for.
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 1,
        stdoutTail: readCaptured("phpunit-fail"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^PHPUnit 9\\.6") },
    });
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    expect(check.summary.failed).toBeGreaterThan(0);
    expect(check.failures.length).toBeGreaterThan(0);
    expect(result.warnings).toContainEqual(
      expect.stringMatching(
        /test: --pass-regex \(\^PHPUnit 9\\\.6\) matched, but the phpunit detector parsed 1 failure\(s\) of its own; the predicate may be too loose/,
      ),
    );
  });

  it("a check with no predicate keeps the plain exit-code verdict, unaffected by a predicate on a different check", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { build: "b", test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run build --silent": { exitCode: 1, stdoutTail: "boom" },
      "npm run test --silent": {
        exitCode: 1,
        stdoutTail: "OK (1 test, 1 assertion)",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["build", "test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    const build = result.checks.find((c) => c.name === "build")!;
    const test = result.checks.find((c) => c.name === "test")!;
    expect(build.status).toBe("fail");
    // `"passRegex" in build` (not `.toBeUndefined()`): pins the KEY's
    // absence, not merely an undefined value at a key that might still
    // be present (e.g. explicitly set to `undefined` by a future change),
    // matching how a real JSON-serialized envelope would drop the key.
    expect("passRegex" in build).toBe(false);
    expect(test.status).toBe("pass");
    expect(test.passRegex).toBe("^OK \\(");
  });

  it("exit 126/127 stays error even with a predicate configured, whatever the output", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 127,
        stdoutTail: "OK (1 test, 1 assertion)",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    expect(result.checks[0].status).toBe("error");
    expect("passRegex" in result.checks[0]).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.stringMatching(
        /test: --pass-regex \(\^OK \\\(\) was given but the check exited with code 127, so the predicate was never consulted/,
      ),
    );
  });

  it("a timed-out check stays error even with a predicate configured, whatever the output", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 1,
        timedOut: true,
        stdoutTail: "OK (1 test, 1 assertion)",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    expect(result.checks[0].status).toBe("error");
    expect("passRegex" in result.checks[0]).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.stringMatching(
        /test: --pass-regex \(\^OK \\\(\) was given but the check timed out, so the predicate was never consulted/,
      ),
    );
  });

  it("an aborted check stays error even with a predicate configured, whatever the output", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        aborted: true,
        stdoutTail: "OK (1 test, 1 assertion)",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    expect(result.checks[0].status).toBe("error");
    expect("passRegex" in result.checks[0]).toBe(false);
    expect(result.warnings).toContainEqual(
      expect.stringMatching(
        /test: --pass-regex \(\^OK \\\(\) was given but the check was aborted before it could finish, so the predicate was never consulted/,
      ),
    );
  });

  it("rejects a --pass-regex naming a check that is neither requested nor -x-overridden (no silent no-op)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const err = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      passRegexes: { lint: compilePassRegex("^OK \\(") },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VerifyUsageError);
    expect((err as VerifyUsageError).reason).toBe("usage_error");
    // The message names every source of a run list, the repo preset
    // included.
    expect((err as Error).message).toContain(
      "not requested (via -c/the repo preset/the default list)",
    );
    expect(calls).toEqual([]);
  });

  it("accepts a --pass-regex naming a check that only exists via -x override", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "irrelevant-command": {
        exitCode: 1,
        stdoutTail: "OK (1 test, 1 assertion)",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: [],
      overrides: { mycheck: "irrelevant-command" },
      execFn: fn,
      passRegexes: { mycheck: compilePassRegex("^OK \\(") },
    });
    expect(result.checks[0].status).toBe("pass");
  });

  it("a requested check with a predicate that resolves to skipped (no script, no -x) warns the predicate was never consulted", async () => {
    const cwd = makeTmpDir();
    // Only `build` has a script; `test` is requested and carries a
    // predicate, but has neither a package.json script nor an -x
    // override, so it resolves to skipped -- a multi-check run so the
    // overall result is not itself `nothing_verified` (which would mask
    // the per-check warning this test is actually about).
    writePackageJson(cwd, { build: "b" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run build --silent": { exitCode: 0 },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["build", "test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    const test = result.checks.find((c) => c.name === "test")!;
    expect(test.status).toBe("skipped");
    expect("passRegex" in test).toBe(false);
    expect(
      result.warnings.some(
        (w) =>
          w ===
          `test: --pass-regex (^OK \\() was given but the check resolved to skipped, so the predicate was never consulted`,
      ),
    ).toBe(true);
    expect(result.status).toBe("error");
  });
});

describe("verify: --pass-regex with a real detector, summary comes from the detector (AC-004)", () => {
  it("a passing predicate keeps the detector's own parsed summary; no synthetic failure entry is added", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 1,
        stdoutTail: readCaptured("phpunit-deprecation-notice"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    expect(check.summary.passed).toBe(1);
    expect(check.summary.failed).toBe(0);
    expect(check.failures).toEqual([]);
    expect(
      result.warnings.some((w) => w.includes("detector_matched_nothing")),
    ).toBe(false);
  });

  it("the same fixture without a predicate keeps today's (buggy) exit-code verdict: fail with a synthetic failure", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 1,
        stdoutTail: readCaptured("phpunit-deprecation-notice"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("fail");
    expect(check.failures).toHaveLength(1);
    expect(
      result.warnings.some((w) => w.includes("detector_matched_nothing")),
    ).toBe(true);
  });

  it("a predicate-decided fail with zero parsed failures gets exactly one synthetic entry labeled from the predicate, not the exit code", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      // Exit 0 (a green-looking exit) but the phpunit detector parses
      // zero failures out of this output either way (it does not match
      // any phpunit shape at all) -- the predicate is what decides
      // `fail` here, not the detector and not the exit code.
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: "totally unrelated output, no OK line here\n",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    const check = result.checks[0];
    expect(check.status).toBe("fail");
    expect(check.failures).toHaveLength(1);
    expect(check.failures[0].message).toMatch(
      /^--pass-regex \(\^OK \\\(\) did not match: /,
    );
    expect(check.failures[0].message).not.toMatch(/^exit code/);
    // The generic `detector_matched_nothing` wording is reworded on this
    // path: a reader should see the predicate named as the reason, not a
    // bare "the detector found nothing" that reads as if no predicate
    // were involved at all.
    expect(
      result.warnings.some((w) => w.includes("detector_matched_nothing")),
    ).toBe(false);
    expect(
      result.warnings.some((w) => w.includes("pass_regex_matched_nothing")),
    ).toBe(true);
  });
});

describe("verify: --pass-regex map lookup guards inherited Object.prototype names", () => {
  it("a check named 'constructor' with no predicate configured runs normally (does not crash on the inherited Object.prototype.constructor)", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      'printf "hi\\n"': {
        exitCode: 0,
        stdoutTail: "hi\n",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["constructor"],
      overrides: { constructor: 'printf "hi\\n"' },
      execFn: fn,
    });
    expect(result.checks[0].name).toBe("constructor");
    expect(result.checks[0].status).toBe("pass");
    expect(result.status).toBe("pass");
  });

  it("a check named 'constructor' still runs normally while a predicate is configured for another check", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      'printf "hi\\n"': {
        exitCode: 0,
        stdoutTail: "hi\n",
      },
      'printf "other\\n"': {
        exitCode: 0,
        stdoutTail: "other\n",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["constructor", "other"],
      overrides: {
        constructor: 'printf "hi\\n"',
        other: 'printf "other\\n"',
      },
      passRegexes: { other: /other/ },
      execFn: fn,
    });
    expect(result.checks[0].name).toBe("constructor");
    expect(result.checks[0].status).toBe("pass");
    expect(result.checks[1].name).toBe("other");
    expect(result.checks[1].status).toBe("pass");
    expect(result.status).toBe("pass");
  });
});

describe("verify: --pass-regex signal-band wording and truncated-tail caveats", () => {
  it("a match despite exit 137 (SIGKILL's 128+N band) gets the signal wording, not plain deprecation-notice wording", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 137,
        stdoutTail: "OK (1 test, 1 assertion)",
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    expect(result.checks[0].status).toBe("pass");
    expect(
      result.warnings.some(
        (w) =>
          w.includes("test: --pass-regex (^OK \\() matched") &&
          w.includes(
            "exited with 137, the code a shell reports for a process killed by signal 9",
          ) &&
          w.includes("the suite may have been cut short"),
      ),
    ).toBe(true);
    expect(
      result.warnings.some((w) => w.includes("deprecation-notice noise")),
    ).toBe(false);
  });

  it("a truncated tail on a --pass-regex miss appends the truncation caveat to the warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: "no match here",
        stdoutTruncated: true,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    expect(result.checks[0].status).toBe("fail");
    expect(
      result.warnings.some(
        (w) =>
          w.includes("test: --pass-regex (^OK \\() did not match") &&
          w.includes("captured stdout tail was truncated") &&
          w.includes(
            "the pattern may have matched output outside the captured tail",
          ),
      ),
    ).toBe(true);
  });

  it("a truncated tail on a --pass-regex PASS still runs the truncation adjustment (output_tail_truncated warning present)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 1,
        stdoutTail: "OK (1 test, 1 assertion)",
        stdoutTruncated: true,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      passRegexes: { test: compilePassRegex("^OK \\(") },
    });
    expect(result.checks[0].status).toBe("pass");
    expect(
      result.warnings.some((w) => w.includes("output_tail_truncated")),
    ).toBe(true);
  });

  it("a truncated tail on a check with NO predicate is unaffected on a pass (no output_tail_truncated warning)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: "all good",
        stdoutTruncated: true,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
    });
    expect(result.checks[0].status).toBe("pass");
    expect(
      result.warnings.some((w) => w.includes("output_tail_truncated")),
    ).toBe(false);
  });
});

describe("selectDetector", () => {
  const stubParse = (): DetectorParseResult => ({
    summary: { passed: 0, failed: 0, skipped: 0, errors: 0, warnings: 0 },
    failures: [],
    warnings: [],
  });

  function makeAlphaBeta(
    alphaMatches: boolean,
    betaMatches: boolean,
  ): Detector[] {
    const alpha: Detector = {
      name: "alpha",
      matches: () => alphaMatches,
      parse: stubParse,
    };
    const beta: Detector = {
      name: "beta",
      matches: () => betaMatches,
      parse: stubParse,
    };
    return [alpha, beta];
  }

  it("zero candidates: selects the fallback (generic) detector", () => {
    const detectors = makeAlphaBeta(false, false);
    const selection = selectDetector(detectors, genericDetector, {
      output: "anything",
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(selection.detector).toBe(genericDetector);
    expect(selection.ambiguousCandidates).toBeUndefined();
  });

  it("one candidate: selects that candidate, never the fallback", () => {
    const detectors = makeAlphaBeta(true, false);
    const selection = selectDetector(detectors, genericDetector, {
      output: "anything",
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(selection.detector.name).toBe("alpha");
    expect(selection.ambiguousCandidates).toBeUndefined();
  });

  it("two or more candidates, exactly one named by the command text: selects that one", () => {
    const detectors = makeAlphaBeta(true, true);
    const selection = selectDetector(detectors, genericDetector, {
      output: "anything",
      command: "npm run test --silent -- alpha",
      exitCode: 1,
    });
    expect(selection.detector.name).toBe("alpha");
    expect(selection.ambiguousCandidates).toBeUndefined();
  });

  it("two or more candidates, none (or more than one) named by the command text: falls back to generic with the candidate shapes listed", () => {
    const detectors = makeAlphaBeta(true, true);
    const selection = selectDetector(detectors, genericDetector, {
      output: "anything",
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(selection.detector).toBe(genericDetector);
    expect(selection.ambiguousCandidates).toEqual(["alpha", "beta"]);
  });

  it("a candidate named by the command text only as a substring of a longer word does not count as named (token boundary)", () => {
    const tsc: Detector = {
      name: "tsc",
      matches: () => true,
      parse: stubParse,
    };
    const other: Detector = {
      name: "other",
      matches: () => true,
      parse: stubParse,
    };
    const selection = selectDetector([tsc, other], genericDetector, {
      output: "anything",
      command: "npm run typecheck --silent -- --project tsconfig.json",
      exitCode: 1,
    });
    // "tsc" is only a substring of "tsconfig.json", not a whole token, so
    // it must not be treated as named by the command: ambiguous, fallback.
    expect(selection.detector).toBe(genericDetector);
    expect(selection.ambiguousCandidates).toEqual(["tsc", "other"]);
  });
});

describe("genericDetector", () => {
  it("reports passed: 1 on a zero exit and parses no failures either way", () => {
    const passResult = genericDetector.parse({
      output: "ok",
      command: "npm run test --silent",
      exitCode: 0,
    });
    expect(passResult.summary.passed).toBe(1);
    expect(passResult.failures).toEqual([]);

    const failResult = genericDetector.parse({
      output: "boom",
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(failResult.summary.passed).toBe(0);
    expect(failResult.failures).toEqual([]);
  });
});

describe("verify: integration against a real package.json fixture", () => {
  it("runs build/typecheck/lint/test through real exec, one failing", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {
      build: "echo build-ok",
      typecheck: "echo typecheck-ok",
      lint: "echo lint-ok",
      test: "echo test-failed 1>&2; exit 1",
    });
    const logDir = makeTmpDir();
    const result = await verify({ cwd, logDir });

    expect(result.checks.map((c) => c.name)).toEqual(DEFAULT_CHECKS);
    expect(result.checks.slice(0, 3).every((c) => c.status === "pass")).toBe(
      true,
    );
    const testCheck = result.checks[3];
    expect(testCheck.status).toBe("fail");
    expect(testCheck.exitCode).toBe(1);
    expect(testCheck.failures.length).toBeGreaterThan(0);
    expect(result.status).toBe("fail");
    for (const check of result.checks) {
      expect(check.logPath).toBeTruthy();
      expect(fs.existsSync(check.logPath as string)).toBe(true);
    }
  }, 20000);

  it("an unwritable log path omits that check's log from `logs` and warns naming the check and the write error", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    // exec.ts derives the log file path as
    // `<logDir>/verify/<runId>/<name>.log`; a fixed runId makes that path
    // predictable so pre-creating a directory at that exact path forces
    // the write stream `createWriteStream` opens there to fail (EISDIR)
    // without touching exec.ts itself or relying on filesystem permission
    // bits (which sandboxes and CI runners do not treat uniformly).
    const runId = "eisdir-test-run";
    const runSubdir = path.join(logDir, "verify", runId);
    fs.mkdirSync(runSubdir, { recursive: true });
    fs.mkdirSync(path.join(runSubdir, "test.log"));

    const result = await verify({ cwd, logDir, checks: ["test"], runId });

    expect(result.logs).toEqual([]);
    expect(
      result.warnings.some(
        (w) => w.startsWith("test: log write failed") && w.includes("EISDIR"),
      ),
    ).toBe(true);
  }, 20000);
});

describe("verify: output that may be incomplete", () => {
  it("warns, naming the check, when a check's command settled on the flush grace with a descendant still holding its pipes", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    writePackageJson(cwd, { test: "run-the-suite" });
    const { fn } = makeStubExec({
      "npm run test --silent": { outputMayBeIncomplete: true },
    });
    const result = await verify({ cwd, logDir, checks: ["test"], execFn: fn });
    expect(
      result.warnings.some(
        (w) => w.startsWith("test:") && w.includes("may be incomplete"),
      ),
    ).toBe(true);
  });

  it("says nothing when every check's output is complete", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    writePackageJson(cwd, { test: "run-the-suite" });
    const { fn } = makeStubExec();
    const result = await verify({ cwd, logDir, checks: ["test"], execFn: fn });
    expect(result.warnings.some((w) => w.includes("may be incomplete"))).toBe(
      false,
    );
  });
});

describe("verify: the optional signal", () => {
  it("hands the signal it was given to every exec call, so the caller can abort an in-flight check", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    writePackageJson(cwd, { build: "b", test: "t" });
    const controller = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const fn: ExecLike = async (_cmd, options) => {
      seen.push(options.signal);
      return {
        exitCode: 0,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        logPath: path.join(options.logDir, "stub.log"),
        timedOut: false,
        aborted: false,
        logWriteFailed: false,
        outputMayBeIncomplete: false,
        stdioClosed: true,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    };
    await verify({
      cwd,
      logDir,
      checks: ["build", "test"],
      execFn: fn,
      signal: controller.signal,
    });
    expect(seen).toEqual([controller.signal, controller.signal]);
  });

  it("passes no signal when the caller gave none, leaving exec's behaviour unchanged", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    writePackageJson(cwd, { test: "t" });
    const seen: (AbortSignal | undefined)[] = [];
    const fn: ExecLike = async (_cmd, options) => {
      seen.push(options.signal);
      return {
        exitCode: 0,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        logPath: path.join(options.logDir, "stub.log"),
        timedOut: false,
        aborted: false,
        logWriteFailed: false,
        outputMayBeIncomplete: false,
        stdioClosed: true,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    };
    await verify({ cwd, logDir, checks: ["test"], execFn: fn });
    expect(seen).toEqual([undefined]);
  });
});

describe("verify: an aborted run", () => {
  it("stops the run when a check is aborted: the queued checks are never spawned and the result names the abort", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    writePackageJson(cwd, {
      build: "b",
      typecheck: "tc",
      lint: "l",
      test: "t",
    });
    const controller = new AbortController();
    const calls: string[] = [];
    // The first check is the one the abort lands on: exec reports it as
    // aborted, exactly as exec.ts does for a signal that killed the
    // child's process group.
    const fn: ExecLike = async (cmd, options) => {
      calls.push(cmd);
      const aborted = calls.length === 1;
      if (aborted) controller.abort();
      return {
        exitCode: aborted ? null : 0,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        logPath: path.join(options.logDir, "stub.log"),
        timedOut: false,
        aborted,
        logWriteFailed: false,
        outputMayBeIncomplete: false,
        stdioClosed: true,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    };

    const result = await verify({
      cwd,
      logDir,
      checks: ["build", "typecheck", "lint", "test"],
      execFn: fn,
      signal: controller.signal,
    });

    // The two checks queued behind the aborted one were never spawned.
    expect(calls).toEqual(["npm run build --silent"]);
    expect(result.checks.map((c) => c.name)).toEqual(["build"]);
    expect(result.status).toBe("error");
    expect(result.reason).toBe("aborted");
    expect(result.checks[0].status).toBe("error");
    expect(result.checks[0].failures[0].message).toContain("aborted");
    // Never the failures invariant's synthetic entry, which would
    // present a run that was stopped as a check that ran and produced
    // nothing parseable.
    expect(
      result.checks[0].failures.some((f) => f.message.includes("exit code")),
    ).toBe(false);
    expect(
      result.warnings.some(
        (w) =>
          w.includes("typecheck") && w.includes("lint") && w.includes("test"),
      ),
    ).toBe(true);
  });

  it("stops the run for an aborted check even when no signal option was passed, since the abort reaches it through the exec result alone", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    writePackageJson(cwd, { build: "b", typecheck: "tc", test: "t" });
    const calls: string[] = [];
    // No `signal` option at all: a caller whose own exec seam reports an
    // aborted run (its provider holds the signal) still gets a run that
    // stops, rather than one that spawns every remaining check.
    const fn: ExecLike = async (cmd, options) => {
      calls.push(cmd);
      const aborted = calls.length === 1;
      return {
        exitCode: aborted ? null : 0,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        logPath: path.join(options.logDir, "stub.log"),
        timedOut: false,
        aborted,
        logWriteFailed: false,
        outputMayBeIncomplete: false,
        stdioClosed: true,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    };

    const result = await verify({
      cwd,
      logDir,
      checks: ["build", "typecheck", "test"],
      execFn: fn,
    });

    expect(calls).toEqual(["npm run build --silent"]);
    expect(result.reason).toBe("aborted");
    expect(
      result.warnings.some(
        (w) => w.includes("typecheck") && w.includes("test"),
      ),
    ).toBe(true);
  });

  it("starts no check at all when the signal has already fired before the run began", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    writePackageJson(cwd, { build: "b", test: "t" });
    const controller = new AbortController();
    controller.abort();
    const { fn, calls } = makeStubExec();

    const result = await verify({
      cwd,
      logDir,
      checks: ["build", "test"],
      execFn: fn,
      signal: controller.signal,
    });

    expect(calls).toEqual([]);
    expect(result.status).toBe("error");
    // `aborted`, not `nothing_verified`: the run was stopped, which is a
    // different thing to tell a caller than "every check was skipped".
    expect(result.reason).toBe("aborted");
    expect(result.reason).not.toBe("nothing_verified");
    expect(result.warnings.some((w) => w.includes("never started"))).toBe(true);
  });
});

describe("verify: --repeat", () => {
  /** Stub execFn for a repeated check: `makeStubExec` answers a command the
   * same way every time it is asked, which cannot describe a check whose
   * runs disagree. This one answers each command from its own list, in call
   * order, repeating its last entry once the list runs out (so a check that
   * must pass three times is written `[{ exitCode: 0 }]`). Every exec
   * option is recorded, so a test can pin the per-run log file name and the
   * per-run timeout rather than only the number of runs. */
  function makeSequencedStubExec(
    responses: Record<string, Partial<ExecResult>[]>,
  ): {
    fn: ExecLike;
    calls: string[];
    logFiles: (string | undefined)[];
    timeouts: (number | undefined)[];
  } {
    const calls: string[] = [];
    const perCommand = new Map<string, number>();
    const logFiles: (string | undefined)[] = [];
    const timeouts: (number | undefined)[] = [];
    const fn: ExecLike = async (cmd, options) => {
      calls.push(cmd);
      logFiles.push(options.logFileName);
      timeouts.push(options.timeoutMs);
      const sequence = responses[cmd] ?? [];
      const seen = perCommand.get(cmd) ?? 0;
      perCommand.set(cmd, seen + 1);
      const r = sequence[Math.min(seen, sequence.length - 1)] ?? {};
      return {
        exitCode: r.exitCode ?? 0,
        durationMs: r.durationMs ?? 1,
        stdoutTail: r.stdoutTail ?? "",
        stderrTail: r.stderrTail ?? "",
        logPath: path.join(options.logDir, options.logFileName ?? "stub.log"),
        timedOut: r.timedOut ?? false,
        aborted: r.aborted ?? false,
        logWriteFailed: false,
        outputMayBeIncomplete: r.outputMayBeIncomplete ?? false,
        stdioClosed: r.stdioClosed ?? true,
        stdoutTruncated: r.stdoutTruncated ?? false,
        stderrTruncated: r.stderrTruncated ?? false,
      };
    };
    return { fn, calls, logFiles, timeouts };
  }

  /** A detector that turns every non-empty output line into one failure, so
   * a test can hand a check a known failures list per run and watch how the
   * runs' lists merge. */
  const lineFailuresDetector: Detector = {
    name: "lines",
    matches: () => true,
    parse: ({ output }): DetectorParseResult => ({
      summary: { passed: 0, failed: 0, skipped: 0, errors: 0, warnings: 0 },
      failures: output
        .split("\n")
        .filter((line) => line !== "")
        .map((message) => ({ message })),
      warnings: [],
    }),
  };

  it.each([[0], [-1], [2.5], [101]])(
    "repeat %p is a usage error, before any command is built",
    async (repeat) => {
      const cwd = makeTmpDir();
      writePackageJson(cwd, { test: "te" });
      const logDir = makeTmpDir();
      const { fn, calls } = makeStubExec();
      await expect(
        verify({ cwd, logDir, checks: ["test"], execFn: fn, repeat }),
      ).rejects.toThrow(UsageError);
      expect(calls).toEqual([]);
    },
  );

  it.each([[0], [101]])(
    "repeat %p is refused as a VerifyUsageError with reason usage_error",
    async (repeat) => {
      const cwd = makeTmpDir();
      writePackageJson(cwd, { test: "te" });
      const logDir = makeTmpDir();
      const { fn, calls } = makeStubExec();
      const error = await verify({
        cwd,
        logDir,
        checks: ["test"],
        execFn: fn,
        repeat,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(VerifyUsageError);
      expect((error as VerifyUsageError).reason).toBe("usage_error");
      expect(calls).toEqual([]);
    },
  );

  it("repeat 1 (the default) reports no per-run field at all: the check row is exactly the shape a single run always had", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeSequencedStubExec({});
    const repeated = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 1,
    });
    const defaulted = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: makeStubExec().fn,
    });
    expect(calls).toEqual(["npm run test --silent"]);
    for (const result of [repeated, defaulted]) {
      expect(result.checks[0]).not.toHaveProperty("runs");
      expect(result.checks[0]).not.toHaveProperty("passed");
      expect(result.checks[0]).not.toHaveProperty("failed");
      expect(result.checks[0]).not.toHaveProperty("flaky");
      expect(result.checks[0]).not.toHaveProperty("runLogs");
    }
    // The log keeps today's name too: no `.1` suffix for a single run.
    expect(repeated.checks[0].logPath).toContain("/test.log");
  });

  it("every run passing is a pass, and the per-run fields say so", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeSequencedStubExec({
      "npm run test --silent": [{ exitCode: 0 }],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 3,
    });
    expect(calls).toHaveLength(3);
    expect(result.checks[0]).toMatchObject({
      status: "pass",
      runs: 3,
      passed: 3,
      failed: 0,
      flaky: false,
    });
    expect(result.status).toBe("pass");
  });

  it.each([
    {
      title: "the pattern not matching in every run",
      responses: [{ exitCode: 1, stdoutTail: "nothing" }],
      stem: "test: --pass-regex (^OK \\() did not match the check's output; see ",
      expected: 1,
    },
    {
      title: "a matched pattern over a non-zero exit code that differs per run",
      responses: [
        { exitCode: 1, stdoutTail: "OK (1 test)" },
        { exitCode: 2, stdoutTail: "OK (1 test)" },
      ],
      stem: "test: --pass-regex (^OK \\() matched",
      expected: 2,
    },
  ])(
    "warnings of the same check that differ only in the run's own log path appear once, naming the first run's log: $title",
    async ({ responses, stem, expected }) => {
      const cwd = makeTmpDir();
      writePackageJson(cwd, { test: "te" });
      const logDir = makeTmpDir();
      const { fn } = makeSequencedStubExec({
        "npm run test --silent": responses,
      });
      const result = await verify({
        cwd,
        logDir,
        checks: ["test"],
        execFn: fn,
        repeat: 3,
        passRegexes: { test: compilePassRegex("^OK \\(") },
      });
      const own = result.warnings.filter((w) => w.startsWith(stem));
      expect(own).toHaveLength(expected);
      const logs = result.fullChecks?.[0]?.runLogs ?? [];
      expect(logs.length).toBeGreaterThan(1);
      expect(own[0]).toContain(logs[0].logPath);
      for (const w of own)
        expect(w).not.toContain(logs[logs.length - 1].logPath);
    },
  );

  it("every run failing is a fail with flaky false (the runs agreed, which is not flakiness)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeSequencedStubExec({
      "npm run test --silent": [{ exitCode: 1 }],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 2,
    });
    expect(result.checks[0]).toMatchObject({
      status: "fail",
      runs: 2,
      passed: 0,
      failed: 2,
      flaky: false,
    });
    expect(result.status).toBe("fail");
  });

  it("a run that passed beside a run that failed is a fail with flaky true", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeSequencedStubExec({
      "npm run test --silent": [{ exitCode: 0 }, { exitCode: 1 }],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 2,
    });
    expect(result.checks[0]).toMatchObject({
      status: "fail",
      runs: 2,
      passed: 1,
      failed: 1,
      flaky: true,
    });
    expect(result.status).toBe("fail");
  });

  it("an errored run beside a failed run is an error (error beats fail), and flaky stays a statement about passes", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeSequencedStubExec({
      "npm run test --silent": [{ exitCode: 1 }, { exitCode: 127 }],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 2,
    });
    expect(result.checks[0]).toMatchObject({
      status: "error",
      runs: 2,
      passed: 0,
      failed: 2,
      // Nothing passed, so nothing disagreed: `flaky` is about a check
      // that sometimes works, not about a check that has two bad days.
      flaky: false,
    });
    expect(result.status).toBe("error");
  });

  it("an errored run beside a passed run is an error with flaky true", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeSequencedStubExec({
      "npm run test --silent": [
        { exitCode: 0 },
        { exitCode: null, timedOut: true, stdoutTail: "hang" },
      ],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 2,
    });
    expect(result.checks[0]).toMatchObject({
      status: "error",
      runs: 2,
      passed: 1,
      failed: 1,
      flaky: true,
    });
  });

  it("one flaky check beside a clean one: both rows are right, and the summary and exit code are the last run's", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { flaky: "f", clean: "c" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeSequencedStubExec({
      "npm run flaky --silent": [
        { exitCode: 0, durationMs: 1 },
        { exitCode: 1, durationMs: 2 },
        { exitCode: 0, durationMs: 4 },
      ],
      "npm run clean --silent": [{ exitCode: 0, durationMs: 8 }],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["flaky", "clean"],
      execFn: fn,
      repeat: 3,
    });
    expect(calls).toHaveLength(6);
    expect(result.checks[0]).toMatchObject({
      name: "flaky",
      status: "fail",
      runs: 3,
      passed: 2,
      failed: 1,
      flaky: true,
      // Last run's numbers, not any average of them: exit code 0 even
      // though the check as a whole is a non-pass, and the sum of 1+2+4.
      exitCode: 0,
      durationMs: 7,
    });
    expect(result.checks[1]).toMatchObject({
      name: "clean",
      status: "pass",
      runs: 3,
      passed: 3,
      failed: 0,
      flaky: false,
      durationMs: 24,
    });
    expect(result.status).toBe("fail");
  });

  it("--fail-fast stops the repeat loop at the first run that did not pass and never starts the next check", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te", other: "o" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeSequencedStubExec({
      "npm run test --silent": [
        { exitCode: 0 },
        { exitCode: 1 },
        { exitCode: 0 },
      ],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test", "other"],
      execFn: fn,
      repeat: 3,
      failFast: true,
    });
    // Run 1 passed, run 2 did not, run 3 was never executed, and the check
    // behind this one was never started.
    expect(calls).toEqual(["npm run test --silent", "npm run test --silent"]);
    expect(result.checks.map((c) => c.name)).toEqual(["test"]);
    expect(result.checks[0]).toMatchObject({
      status: "fail",
      runs: 2,
      passed: 1,
      failed: 1,
      flaky: true,
    });
  });

  it("--timeout applies to every run, not only the first", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn, timeouts } = makeSequencedStubExec({
      "npm run test --silent": [{ exitCode: 0 }],
    });
    await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 3,
      timeoutMs: 1500,
    });
    expect(timeouts).toEqual([1500, 1500, 1500]);
  });

  it("each run writes its own log file, and logs carries the first run's plus every failing run's", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn, logFiles } = makeSequencedStubExec({
      "npm run test --silent": [
        { exitCode: 0 },
        { exitCode: 1 },
        { exitCode: 0 },
        { exitCode: 1 },
      ],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 4,
    });
    // `<name>.<k>.log` from 1, so two runs can never append into one file.
    expect(logFiles).toEqual([
      "test.1.log",
      "test.2.log",
      "test.3.log",
      "test.4.log",
    ]);
    const logs = result.logs.map((l) => path.basename(l));
    expect(logs).toEqual(["test.1.log", "test.2.log", "test.4.log"]);
    // The check's own `logPath` is the last run's, matching its summary and
    // exit code.
    expect(path.basename(result.checks[0].logPath as string)).toBe(
      "test.4.log",
    );
    // And the full result lists every run's log with its exit code.
    expect(result.checks[0]).not.toHaveProperty("runLogs");
  });

  it("the full result of a capped repeated check lists every run's log and exit code", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeSequencedStubExec({
      "npm run test --silent": [
        { exitCode: 1, stdoutTail: "a\nb" },
        { exitCode: 1, stdoutTail: "b\nc" },
      ],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 2,
      maxFailures: 2,
      detectors: [lineFailuresDetector],
    });
    expect(result.truncatedByMaxFailures).toBe(true);
    const full = result.fullChecks?.[0];
    expect(full?.runLogs?.map((r) => r.exitCode)).toEqual([1, 1]);
    expect(
      full?.runLogs?.map((r) => path.basename(r.logPath as string)),
    ).toEqual(["test.1.log", "test.2.log"]);
  });

  it("an uncapped repeated run still carries fullChecks: repeat 2 is the smallest count that needs them", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    // Nothing is capped (three distinct failures across the runs, no
    // `maxFailures`), so `truncatedByMaxFailures` is false and the only
    // reason the uncapped rows exist at all is the repeat: `repeat 2` is the
    // boundary, the smallest count whose per-run record is needed.
    const { fn } = makeSequencedStubExec({
      "npm run test --silent": [
        { exitCode: 1, stdoutTail: "a\nb" },
        { exitCode: 1, stdoutTail: "b\nc" },
      ],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 2,
      detectors: [lineFailuresDetector],
    });
    expect(result.truncatedByMaxFailures).toBe(false);
    const full = result.fullChecks?.[0];
    expect(full?.runLogs).toHaveLength(2);
    expect(full?.runLogs?.map((r) => r.exitCode)).toEqual([1, 1]);
    expect(
      full?.runLogs?.map((r) => path.basename(r.logPath as string)),
    ).toEqual(["test.1.log", "test.2.log"]);
  });

  it("failures merge across the runs de-duplicated, in first-seen order", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeSequencedStubExec({
      "npm run test --silent": [
        { exitCode: 1, stdoutTail: "a\nb" },
        { exitCode: 1, stdoutTail: "b\nc" },
      ],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 2,
      detectors: [lineFailuresDetector],
    });
    expect(result.checks[0].failures.map((f) => f.message)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(result.truncatedByMaxFailures).toBe(false);
  });

  it("--max-failures caps the merged list once (not each run's), and fullChecks keeps the whole merge", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeSequencedStubExec({
      "npm run test --silent": [
        { exitCode: 1, stdoutTail: "a\nb" },
        { exitCode: 1, stdoutTail: "b\nc" },
      ],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 2,
      maxFailures: 2,
      detectors: [lineFailuresDetector],
    });
    // Two per run would have fitted under the cap twice over: what is capped
    // here is the three-entry union.
    expect(result.checks[0].failures.map((f) => f.message)).toEqual(["a", "b"]);
    expect(result.truncatedByMaxFailures).toBe(true);
    expect(result.fullChecks?.[0].failures.map((f) => f.message)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("an identical per-run warning is reported once", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeSequencedStubExec({
      "npm run test --silent": [{ exitCode: 1 }],
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 3,
    });
    expect(
      result.warnings.filter((w) => w === "test: detector_matched_nothing"),
    ).toHaveLength(1);
  });

  it("an abort between runs ends the repeat loop and the run, naming the checks behind it", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { build: "b", test: "t" });
    const logDir = makeTmpDir();
    const controller = new AbortController();
    const calls: string[] = [];
    // The abort lands while the first run is finishing (the run itself
    // completed, so it is a result worth keeping); no later run, and no
    // later check, is started.
    const fn: ExecLike = async (cmd, options) => {
      calls.push(cmd);
      if (calls.length === 1) controller.abort();
      return {
        exitCode: 0,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        logPath: path.join(options.logDir, options.logFileName ?? "stub.log"),
        timedOut: false,
        aborted: false,
        logWriteFailed: false,
        outputMayBeIncomplete: false,
        stdioClosed: true,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    };
    const result = await verify({
      cwd,
      logDir,
      checks: ["build", "test"],
      execFn: fn,
      repeat: 3,
      signal: controller.signal,
    });
    expect(calls).toEqual(["npm run build --silent"]);
    expect(result.checks.map((c) => c.name)).toEqual(["build"]);
    expect(result.checks[0]).toMatchObject({
      status: "pass",
      runs: 1,
      passed: 1,
      failed: 0,
      flaky: false,
    });
    expect(result.status).toBe("error");
    expect(result.reason).toBe("aborted");
    expect(
      result.warnings.some(
        (w) => w.includes("test") && w.includes("never started"),
      ),
    ).toBe(true);
  });

  it("an abort between runs of the last (or only) check is still reported as an aborted run", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "t" });
    const logDir = makeTmpDir();
    const controller = new AbortController();
    const calls: string[] = [];
    // The abort lands while the first run finishes, and this is the only
    // check: the between-runs break ends the repeat loop, and the caller's
    // own between-checks check has no next iteration to fire in, so the
    // abort reaches the result only if the stopped loop itself reports it.
    const fn: ExecLike = async (cmd, options) => {
      calls.push(cmd);
      if (calls.length === 1) controller.abort();
      return {
        exitCode: 0,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        logPath: path.join(options.logDir, options.logFileName ?? "stub.log"),
        timedOut: false,
        aborted: false,
        logWriteFailed: false,
        outputMayBeIncomplete: false,
        stdioClosed: true,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    };
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      repeat: 3,
      signal: controller.signal,
    });
    expect(calls).toEqual(["npm run test --silent"]);
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({ status: "pass", runs: 1 });
    expect(result.status).toBe("error");
    expect(result.reason).toBe("aborted");
    expect(result.warnings).toContain(
      "aborted: the run was stopped after the last check",
    );
  });
});

describe("vitestDetector: captured real output", () => {
  it("matches a mixed run, a green run, and the no-test-files case", () => {
    expect(
      vitestDetector.matches({
        output: readCaptured("vitest-fail"),
        command: "",
        exitCode: 1,
      }),
    ).toBe(true);
    expect(
      vitestDetector.matches({
        output: readCaptured("vitest-pass"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(true);
    expect(
      vitestDetector.matches({
        output: readCaptured("vitest-no-tests"),
        command: "",
        exitCode: 1,
      }),
    ).toBe(true);
  });

  it("does not match tsc or eslint captured output (shape disjointness)", () => {
    for (const name of [
      "tsc-errors",
      "tsc-clean",
      "eslint-errors",
      "eslint-warnings",
      "eslint-clean",
    ]) {
      expect(
        vitestDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode: name.includes("clean") ? 0 : 1,
        }),
      ).toBe(false);
    }
  });

  it("parses a mixed run: one failure with file, name, and the assertion message; summary 1 passed 1 failed", () => {
    const parsed = vitestDetector.parse({
      output: readCaptured("vitest-fail"),
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 1,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].file).toBe("sample.test.js");
    expect(parsed.failures[0].name).toContain("is wrong");
    expect(parsed.failures[0].message).toContain("AssertionError");
  });

  it("parses a green run: 0 failures, summary passed equals the total", () => {
    const parsed = vitestDetector.parse({
      output: readCaptured("vitest-pass"),
      command: "npm run test --silent",
      exitCode: 0,
    });
    expect(parsed.failures).toEqual([]);
    expect(parsed.summary.passed).toBe(2);
    expect(parsed.summary.failed).toBe(0);
  });

  it("parses the no-test-files case: no false passed:0/failed:0 claim of its own, no failures (the failures invariant, not this detector, supplies the synthetic entry)", () => {
    const parsed = vitestDetector.parse({
      output: readCaptured("vitest-no-tests"),
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toEqual([]);
    expect(parsed.summary).toEqual({
      passed: 0,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
  });
});

describe("tscDetector: captured real output", () => {
  it("matches multi-error tsc output, not the clean (empty) case", () => {
    expect(
      tscDetector.matches({
        output: readCaptured("tsc-errors"),
        command: "",
        exitCode: 2,
      }),
    ).toBe(true);
    expect(
      tscDetector.matches({
        output: readCaptured("tsc-clean"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(false);
  });

  it("does not match vitest or eslint captured output (shape disjointness)", () => {
    for (const name of [
      "vitest-fail",
      "vitest-pass",
      "vitest-no-tests",
      "eslint-errors",
      "eslint-warnings",
      "eslint-clean",
    ]) {
      expect(
        tscDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode: 1,
        }),
      ).toBe(false);
    }
  });

  it("parses every diagnostic line; summary.errors equals the count", () => {
    const parsed = tscDetector.parse({
      output: readCaptured("tsc-errors"),
      command: "npm run typecheck --silent",
      exitCode: 2,
    });
    expect(parsed.failures).toHaveLength(3);
    expect(parsed.summary.errors).toBe(3);
    expect(parsed.failures[0].file).toBe("a.ts");
    expect(parsed.failures[0].line).toBe(5);
    expect(parsed.failures[0].message).toContain("TS2322");
    expect(parsed.failures[2].line).toBe(11);
    expect(parsed.failures[2].message).toContain("TS2554");
  });
});

describe("eslintDetector: captured real output", () => {
  it("matches an errors run and a warnings-only run, not the clean (empty) case", () => {
    expect(
      eslintDetector.matches({
        output: readCaptured("eslint-errors"),
        command: "",
        exitCode: 1,
      }),
    ).toBe(true);
    expect(
      eslintDetector.matches({
        output: readCaptured("eslint-warnings"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(true);
    expect(
      eslintDetector.matches({
        output: readCaptured("eslint-clean"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(false);
  });

  it("does not match vitest or tsc captured output (shape disjointness)", () => {
    for (const name of [
      "vitest-fail",
      "vitest-pass",
      "vitest-no-tests",
      "tsc-errors",
      "tsc-clean",
    ]) {
      expect(
        eslintDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode: 1,
        }),
      ).toBe(false);
    }
  });

  it("error rows populate failures with the rule id appended to the message", () => {
    const parsed = eslintDetector.parse({
      output: readCaptured("eslint-errors"),
      command: "npm run lint --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(3);
    expect(parsed.summary.errors).toBe(3);
    expect(parsed.summary.warnings).toBe(0);
    expect(parsed.failures[0].file).toBe("/project/a.js");
    expect(parsed.failures[0].line).toBe(2);
    expect(parsed.failures[0].message).toContain("no-unused-vars");
  });

  it("warning rows count into summary.warnings and never populate failures on a zero-exit (pass) check", () => {
    const parsed = eslintDetector.parse({
      output: readCaptured("eslint-warnings"),
      command: "npm run lint --silent",
      exitCode: 0,
    });
    expect(parsed.failures).toEqual([]);
    expect(parsed.summary.warnings).toBe(1);
    expect(parsed.summary.errors).toBe(0);
  });

  it("a row with no rule column (a parsing error) is still a failure, and still counted", () => {
    const parsed = eslintDetector.parse({
      output: readCaptured("eslint-parsing-error"),
      command: "npm run lint --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.summary.errors).toBe(1);
    expect(parsed.failures[0].file).toBe("/project/bad.js");
    expect(parsed.failures[0].line).toBe(2);
    expect(parsed.failures[0].message).toBe(
      "Parsing error: Unexpected keyword 'return'",
    );
  });

  it("a scoped plugin rule id (`@typescript-eslint/no-unused-vars`) is captured whole, and the message's own inline regex-literal token just before it is never mistaken for the rule id", () => {
    const parsed = eslintDetector.parse({
      output: readCaptured("eslint-scoped-rule-id"),
      command: "npm run lint --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.summary.errors).toBe(1);
    expect(parsed.failures[0].file).toBe("/project/a.ts");
    expect(parsed.failures[0].message).toContain(
      "@typescript-eslint/no-unused-vars",
    );
    expect(parsed.failures[0].message).toContain("/^_/u");
  });

  it("a file header with a space in its path is recognized (structural match, not \\S*)", () => {
    const parsed = eslintDetector.parse({
      output: readCaptured("eslint-space-in-path"),
      command: "npm run lint --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(3);
    for (const failure of parsed.failures) {
      expect(failure.file).toBe("/project/my file.js");
    }
  });

  it("two files, only the second with a space in its path: every row attributed to its own file, no bleed from the first", () => {
    const parsed = eslintDetector.parse({
      output: readCaptured("eslint-two-files-second-has-space"),
      command: "npm run lint --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(6);
    const firstFileFailures = parsed.failures.filter(
      (f) => f.file === "/project/plain.js",
    );
    const secondFileFailures = parsed.failures.filter(
      (f) => f.file === "/project/with space.js",
    );
    expect(firstFileFailures).toHaveLength(3);
    expect(secondFileFailures).toHaveLength(3);
  });

  it("colorized (ANSI SGR) output parses identically to the plain capture", () => {
    expect(
      eslintDetector.matches({
        output: readCaptured("eslint-errors-colorized"),
        command: "",
        exitCode: 1,
      }),
    ).toBe(true);
    const parsed = eslintDetector.parse({
      output: readCaptured("eslint-errors-colorized"),
      command: "npm run lint --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(3);
    expect(parsed.summary.errors).toBe(3);
    expect(parsed.failures[0].file).toBe("/project/a.js");
    expect(parsed.failures[0].line).toBe(2);
    expect(parsed.failures[0].message).toContain("no-unused-vars");
  });
});

describe("vitestDetector: Tests-line shapes, segment-wise", () => {
  it("an all-failing run (`Tests  N failed (N)`, no `passed` segment): summary.failed is the count", () => {
    expect(
      vitestDetector.matches({
        output: readCaptured("vitest-all-failed"),
        command: "",
        exitCode: 1,
      }),
    ).toBe(true);
    const parsed = vitestDetector.parse({
      output: readCaptured("vitest-all-failed"),
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(parsed.summary).toEqual({
      passed: 0,
      failed: 2,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toHaveLength(2);
  });

  it("a four-segment run (`failed | passed | skipped | todo`): every count populated, skipped and todo folded into summary.skipped", () => {
    const parsed = vitestDetector.parse({
      output: readCaptured("vitest-mixed-shapes"),
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 1,
      skipped: 2,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toHaveLength(1);
  });

  it("an all-skipped run (`Tests  N skipped (N)`) still selects vitest, with summary.skipped populated and no failures", () => {
    expect(
      vitestDetector.matches({
        output: readCaptured("vitest-all-skipped"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(true);
    const parsed = vitestDetector.parse({
      output: readCaptured("vitest-all-skipped"),
      command: "npm run test --silent",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 0,
      failed: 0,
      skipped: 2,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toEqual([]);
  });

  it("through verify(): an all-skipped Tests line selects the vitest detector, not generic", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "run-vitest" });
    const logDir = makeTmpDir();
    const output = readCaptured("vitest-all-skipped");
    const { fn } = makeStubExec({
      "npm run test --silent": { exitCode: 0, stdoutTail: output },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: DEFAULT_DETECTORS,
    });
    expect(result.checks[0].detector).toBe("vitest");
  });

  it("a Tests line with no `failed` segment but parsed FAIL blocks falls back to failures.length (synthetic: this shape is not producible by a real vitest run, only exercised to cover the fallback)", () => {
    const output = [
      " FAIL  sample.test.js > sample > is wrong",
      "AssertionError: expected 2 to be 3",
      "",
      " Test Files  1 failed (1)",
      "      Tests  1 passed (1)",
    ].join("\n");
    const parsed = vitestDetector.parse({
      output,
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.summary.failed).toBe(1);
  });

  it("colorized (ANSI SGR) output does not break the Tests-line or FAIL-line regexes", () => {
    const colorized = [
      "\x1b[1m RUN \x1b[22m v4.1.11 /project",
      "",
      " \x1b[31mFAIL\x1b[39m  sample.test.js > sample > is wrong",
      "AssertionError: expected 2 to be 3",
      "",
      " Test Files  1 failed (1)",
      "      Tests  \x1b[31m1 failed\x1b[39m | \x1b[32m1 passed\x1b[39m (2)",
    ].join("\n");
    expect(
      vitestDetector.matches({ output: colorized, command: "", exitCode: 1 }),
    ).toBe(true);
    const parsed = vitestDetector.parse({
      output: colorized,
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(parsed.summary.failed).toBe(1);
    expect(parsed.summary.passed).toBe(1);
    expect(parsed.failures).toHaveLength(1);
  });
});

describe("vitestDetector: FAIL line structural path capture (not \\S+)", () => {
  it("a test path with a space is captured whole, up to the ` > ` suite separator (structural match, not \\S+)", () => {
    const output = readCaptured("vitest-fail-space-in-path");
    expect(vitestDetector.matches({ output, command: "", exitCode: 1 })).toBe(
      true,
    );
    const parsed = vitestDetector.parse({
      output,
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].file).toBe("my dir/sample test.test.js");
    expect(parsed.failures[0].name).toBe("sample > is wrong");
    expect(parsed.summary.failed).toBe(1);
  });

  it("a test name ending in a bracketed segment is captured whole, never truncated by the collection-error shape's bracket handling", () => {
    const output = readCaptured("vitest-fail-bracket-name");
    expect(vitestDetector.matches({ output, command: "", exitCode: 1 })).toBe(
      true,
    );
    const parsed = vitestDetector.parse({
      output,
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].file).toBe("sample.test.js");
    expect(parsed.failures[0].name).toBe("parses row [1,2,3]");
    expect(parsed.summary.failed).toBe(1);
  });
});

describe("vitestDetector: `expected fail` (an it.fails run)", () => {
  it("folds the `expected fail` segment into summary.passed, and still selects vitest (not generic)", () => {
    const output = readCaptured("vitest-expected-fail");
    expect(vitestDetector.matches({ output, command: "", exitCode: 0 })).toBe(
      true,
    );
    const parsed = vitestDetector.parse({
      output,
      command: "npm run test --silent",
      exitCode: 0,
    });
    // "Tests  1 passed | 1 expected fail (2)": both segments are passes
    // from a caller's point of view, so summary.passed is 2, not 1.
    expect(parsed.summary).toEqual({
      passed: 2,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toEqual([]);
  });

  it("through verify(): an it.fails run selects the vitest detector, not generic", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "run-vitest" });
    const logDir = makeTmpDir();
    const output = readCaptured("vitest-expected-fail");
    const { fn } = makeStubExec({
      "npm run test --silent": { exitCode: 0, stdoutTail: output },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: DEFAULT_DETECTORS,
    });
    expect(result.checks[0].detector).toBe("vitest");
  });

  it("an all-`expected fail` run (`Tests  1 expected fail (1)`, no `passed`/`failed` segment at all) still selects vitest and folds into summary.passed -- unlike the mixed fixture above, no other segment is present to select the detector on its own, so this discriminates the `expected fail` alternative in SUMMARY_LINE itself", () => {
    const output = readCaptured("vitest-all-expected-fail");
    expect(vitestDetector.matches({ output, command: "", exitCode: 0 })).toBe(
      true,
    );
    const parsed = vitestDetector.parse({
      output,
      command: "npm run test --silent",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toEqual([]);
  });
});

describe("vitestDetector: collection error (a file that fails to collect, e.g. a broken import)", () => {
  it("matches the `Tests  no tests` / ` FAIL  file [ file ]` shape (no suite, no name)", () => {
    const output = readCaptured("vitest-collection-error");
    expect(vitestDetector.matches({ output, command: "", exitCode: 1 })).toBe(
      true,
    );
    const parsed = vitestDetector.parse({
      output,
      command: "npm run test --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].file).toBe("broken.test.js");
    expect(parsed.failures[0].name).toBeUndefined();
    // "Tests  no tests" carries no segment at all; the detector reports
    // passed/failed/skipped at 0 here, same as the "no test files" case,
    // and relies on the parsed FAIL block (not the missing Tests line)
    // for the failure it did find.
    expect(parsed.summary.passed).toBe(0);
    expect(parsed.summary.skipped).toBe(0);
  });

  it("through verify(): a collection-error run still selects vitest, not generic, and the failures invariant does not override the one real parsed failure", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "run-vitest" });
    const logDir = makeTmpDir();
    const output = readCaptured("vitest-collection-error");
    const { fn } = makeStubExec({
      "npm run test --silent": { exitCode: 1, stdoutTail: output },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: DEFAULT_DETECTORS,
    });
    expect(result.checks[0].detector).toBe("vitest");
    expect(result.checks[0].failures).toHaveLength(1);
    expect(result.checks[0].failures[0].file).toBe("broken.test.js");
  });
});

describe("tscDetector: bare `tsc --noEmit` (no --pretty false)", () => {
  it("parses identically to the --pretty false capture: a bare invocation, run non-interactively (no TTY), emits the same non-pretty diagnostic shape", () => {
    const output = readCaptured("tsc-errors-bare");
    expect(tscDetector.matches({ output, command: "", exitCode: 2 })).toBe(
      true,
    );
    const parsed = tscDetector.parse({
      output,
      command: "npm run typecheck --silent",
      exitCode: 2,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.summary.errors).toBe(1);
    expect(parsed.failures[0].file).toBe("a.ts");
    expect(parsed.failures[0].line).toBe(5);
    expect(parsed.failures[0].message).toContain("TS2322");
  });
});

describe("tscDetector: a path with a space (structural file capture, not \\S+)", () => {
  it("captures the whole relative path up to the diagnostic's own `(line,col):` separator, space included", () => {
    const output = readCaptured("tsc-space-in-path");
    expect(tscDetector.matches({ output, command: "", exitCode: 2 })).toBe(
      true,
    );
    const parsed = tscDetector.parse({
      output,
      command: "npm run typecheck --silent",
      exitCode: 2,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].file).toBe("my dir/a.ts");
    expect(parsed.failures[0].line).toBe(5);
    expect(parsed.failures[0].message).toContain("TS2322");
  });
});

describe("eslintDetector: blank-line reset (synthetic)", () => {
  it("synthetic: a blank line resets currentFile, so an issue row that follows one with no recognized header in between gets file: undefined (not silently inherited from the previous file) -- this shape is not producible by the real stylish formatter (every issue row is always preceded by a header), only exercised to cover the reset", () => {
    const output = [
      "/project/a.js",
      "  1:1  error  message one  rule-a",
      "",
      "  2:2  error  message two  rule-b",
    ].join("\n");
    const parsed = eslintDetector.parse({
      output,
      command: "npm run lint --silent",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(2);
    expect(parsed.failures[0].file).toBe("/project/a.js");
    expect(parsed.failures[1].file).toBeUndefined();
  });
});

describe("phpunitDetector: precededByFrame reset (synthetic)", () => {
  // Neither shape below is producible by PHPUnit 9.6's real reporter,
  // which prints an uncaught exception's frames back to back and puts a
  // `Caused by` block after them (see phpunit-chained-exception.txt); they
  // are exercised only to cover each reset of the consecutive-frame gate on
  // its own, the same way the eslint synthetic above covers its reset.
  const header = [
    "PHPUnit 9.6.36 by Sebastian Bergmann and contributors.",
    "",
    "E                                                                   1 / 1 (100%)",
    "",
    "Time: [elided]",
    "",
    "There was 1 error:",
    "",
    "1) SyntheticTest::testFrames",
    "RuntimeException: boom",
    "",
    "src/A.php:4",
    "src/A.php:8",
  ];
  const footer = ["", "ERRORS!", "Tests: 1, Assertions: 0, Errors: 1."];
  const parse = (middle: string[]) =>
    phpunitDetector.parse({
      output: [...header, ...middle, ...footer].join("\n"),
      command: "vendor/bin/phpunit",
      exitCode: 2,
    });

  it("synthetic: a blank line after a consumed frame ends the consecutive run, so a later locator-shaped line stays in message (pins the reset in the blank-line branch)", () => {
    const parsed = parse(["", "src/B.php:9"]);
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].file).toBe("src/A.php");
    expect(parsed.failures[0].line).toBe(4);
    expect(parsed.failures[0].message).toBe(
      "RuntimeException: boom src/B.php:9",
    );
  });

  it("synthetic: an ordinary text line after a consumed frame ends the consecutive run, so a later locator-shaped line stays in message (pins the reset on the message path)", () => {
    const parsed = parse(["other text", "src/B.php:9"]);
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].file).toBe("src/A.php");
    expect(parsed.failures[0].line).toBe(4);
    expect(parsed.failures[0].message).toBe(
      "RuntimeException: boom other text src/B.php:9",
    );
  });
});

describe("verify: truncation is read from exec's own stdoutTruncated/stderrTruncated flags", () => {
  // Every stub tail here carries a trailing newline (the shape real
  // command output almost always has) precisely because that shape is
  // what hid the earlier bug: verify used to recompute truncation itself
  // by counting lines in the tail text, and a trailing newline made a
  // truncated tail always look one line short of its own bound. verify
  // now only ever reads exec's own flags, so what the tail text itself
  // looks like is no longer load-bearing for this decision; these flags
  // are set the same way exec.ts's TailKeeper.wasTruncated() would set
  // them for the stated shape, not left at a value convenient for the
  // test.
  it("stdoutTruncated: false and stderrTruncated: false: no truncation warning", async () => {
    const stdoutTail =
      Array.from({ length: 59 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const cwd = makeTmpDir();
    writePackageJson(cwd, { typecheck: "run-tsc" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run typecheck --silent": {
        exitCode: 2,
        stdoutTail,
        stdoutTruncated: false,
        stderrTruncated: false,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["typecheck"],
      execFn: fn,
    });
    expect(
      result.warnings.some(
        (w) => w.includes("typecheck") && w.includes("truncated"),
      ),
    ).toBe(false);
  });

  it("stdoutTruncated: true: warns naming the check as truncated", async () => {
    const stdoutTail =
      Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n") + "\n";
    const cwd = makeTmpDir();
    writePackageJson(cwd, { typecheck: "run-tsc" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run typecheck --silent": {
        exitCode: 2,
        stdoutTail,
        stdoutTruncated: true,
        stderrTruncated: false,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["typecheck"],
      execFn: fn,
    });
    expect(
      result.warnings.some(
        (w) => w.includes("typecheck") && w.includes("truncated"),
      ),
    ).toBe(true);
  });

  it("stderrTruncated: true alone (stdout untouched) still warns: either stream truncated is enough", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { typecheck: "run-tsc" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run typecheck --silent": {
        exitCode: 2,
        stdoutTail: "line 0\n",
        stderrTail:
          Array.from({ length: 60 }, (_, i) => `err ${i}`).join("\n") + "\n",
        stdoutTruncated: false,
        stderrTruncated: true,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["typecheck"],
      execFn: fn,
    });
    expect(
      result.warnings.some(
        (w) => w.includes("typecheck") && w.includes("truncated"),
      ),
    ).toBe(true);
  });
});

describe("verify: truncation detection end-to-end through the real execCommand (not a stub)", () => {
  it("a real command printing more than exec's line bound, with a trailing newline, is reported truncated by exec's own flags and by verify's warning", async () => {
    // 90 lines, comfortably past exec.ts's 60-line TAIL_LINES bound, with
    // the trailing newline `echo` always adds: the exact real-tool shape
    // the earlier line-counting heuristic in verify/index.ts could never
    // detect as truncated (see the describe block above). Run twice: once
    // directly through execCommand (the flags themselves), once through
    // verify() with the same command as a check (the warning that a
    // caller actually sees).
    const cmd =
      "i=1; while [ $i -le 90 ]; do echo line-$i; i=$((i+1)); done; exit 1";

    const execLogDir = makeTmpDir();
    const execResult = await execCommand(cmd, { logDir: execLogDir });
    expect(execResult.exitCode).toBe(1);
    expect(execResult.stdoutTruncated).toBe(true);
    expect(execResult.stderrTruncated).toBe(false);

    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const verifyLogDir = makeTmpDir();
    const result = await verify({
      cwd,
      logDir: verifyLogDir,
      checks: [],
      overrides: { test: cmd },
    });
    expect(result.checks[0].status).toBe("fail");
    expect(
      result.warnings.some(
        (w) => w.includes("test") && w.includes("truncated"),
      ),
    ).toBe(true);
  }, 20000);
});

describe("tscDetector: colorized (ANSI SGR) output", () => {
  it("parses identically to the plain capture (inline SGR sequences around `error` and the TS code)", () => {
    expect(
      tscDetector.matches({
        output: readCaptured("tsc-errors-colorized"),
        command: "",
        exitCode: 2,
      }),
    ).toBe(true);
    const parsed = tscDetector.parse({
      output: readCaptured("tsc-errors-colorized"),
      command: "npm run typecheck --silent",
      exitCode: 2,
    });
    expect(parsed.failures).toHaveLength(3);
    expect(parsed.summary.errors).toBe(3);
    expect(parsed.failures[0].file).toBe("a.ts");
    expect(parsed.failures[0].line).toBe(5);
    expect(parsed.failures[0].message).toContain("TS2322");
  });
});

describe("verify: tail-bound counts (truncated output tail)", () => {
  it("a >60-line captured tsc fixture, tail-truncated to 60 lines: warns that counts may be undercounted", async () => {
    const full = readCaptured("tsc-errors-many");
    const fullLines = full.split("\n").filter((l) => l.length > 0);
    expect(fullLines.length).toBeGreaterThan(60);
    // Mirrors exec.ts's own TailKeeper.tail(): keep only the last 60
    // lines, simulating what a real captured tail would have delivered.
    const truncatedTail = fullLines.slice(-60).join("\n");

    const cwd = makeTmpDir();
    writePackageJson(cwd, { typecheck: "run-tsc" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run typecheck --silent": {
        exitCode: 2,
        stdoutTail: truncatedTail,
        stdoutTruncated: true,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["typecheck"],
      execFn: fn,
      detectors: DEFAULT_DETECTORS,
    });
    const check = result.checks[0];
    expect(check.detector).toBe("tsc");
    expect(check.summary.errors).toBe(60);
    expect(
      result.warnings.some(
        (w) => w.includes("typecheck") && w.includes("truncated"),
      ),
    ).toBe(true);
  });

  it("a truncated eslint tail whose own totals line survives: the tool's own total wins over the tail-counted rows", async () => {
    // Pads the captured errors fixture with filler lines ahead of the
    // real content, past exec.ts's 60-line tail bound, so the earliest
    // issue rows are exactly what a real truncation would have cut,
    // while the summary line (the very end of the output) survives.
    const filler = Array.from({ length: 65 }, (_, i) => `// filler ${i}`);
    const real = readCaptured("eslint-errors").split("\n");
    const stdoutTail = [...filler, ...real].join("\n");
    expect(stdoutTail.split("\n").length).toBeGreaterThan(60);

    const cwd = makeTmpDir();
    writePackageJson(cwd, { lint: "run-eslint" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run lint --silent": {
        exitCode: 1,
        stdoutTail,
        stdoutTruncated: true,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["lint"],
      execFn: fn,
      detectors: DEFAULT_DETECTORS,
    });
    const check = result.checks[0];
    expect(check.detector).toBe("eslint");
    // The fixture's own "✖ 3 problems (3 errors, 0 warnings)" line is
    // still present (it is the last line): the tool's own total (3) is
    // used, not a possibly-wrong tail-counted number. A truncation
    // warning is still added, though, since the *failures list* (the
    // individual issue rows) can still be missing entries that fell
    // outside the tail even when the tool's own total is trustworthy.
    expect(check.summary.errors).toBe(3);
    expect(
      result.warnings.some(
        (w) => w.includes("lint") && w.includes("truncated"),
      ),
    ).toBe(true);
  });

  it("a truncated tsc tail that happens to contain an eslint-shaped totals line: the totals-line preference is gated on the eslint detector, so the coincidental line is ignored", async () => {
    // The totals-line preference must not fire just because some text in
    // the tail happens to match eslint's summary shape; it is gated on
    // the detector actually selected for this check being eslint.
    const full = readCaptured("tsc-errors-many");
    const fullLines = full.split("\n").filter((l) => l.length > 0);
    const truncatedTail = [
      ...fullLines.slice(-60),
      "✖ 3 problems (3 errors, 0 warnings)",
    ].join("\n");

    const cwd = makeTmpDir();
    writePackageJson(cwd, { typecheck: "run-tsc" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run typecheck --silent": {
        exitCode: 2,
        stdoutTail: truncatedTail,
        stdoutTruncated: true,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["typecheck"],
      execFn: fn,
      detectors: DEFAULT_DETECTORS,
    });
    const check = result.checks[0];
    expect(check.detector).toBe("tsc");
    // Still the real tsc diagnostic count (60), never overridden to the
    // coincidental eslint-shaped "3" in the tail.
    expect(check.summary.errors).toBe(60);
    expect(
      result.warnings.some(
        (w) => w.includes("typecheck") && w.includes("truncated"),
      ),
    ).toBe(true);
  });

  it('a custom, non-default detector also named "eslint" (a different object from the real eslintDetector) does not get the totals-line preference: gated on detector identity, not the name string', async () => {
    // A detector object that shares eslintDetector's `name` but is a
    // distinct object: were the totals-line preference gated on
    // `detector.name === "eslint"` instead of `detector === eslintDetector`,
    // this fake detector's own, already-correct summary would be
    // silently overwritten by a coincidentally eslint-shaped totals line
    // in the tail that belongs to a different tool entirely.
    const fakeEslintNamedDetector: Detector = {
      name: "eslint",
      matches: () => true,
      parse: () => ({
        summary: { passed: 0, failed: 0, skipped: 0, errors: 5, warnings: 0 },
        failures: Array.from({ length: 5 }, (_, i) => ({
          message: `fake failure ${i}`,
        })),
        warnings: [],
      }),
    };
    const cwd = makeTmpDir();
    writePackageJson(cwd, { typecheck: "run-fake" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run typecheck --silent": {
        exitCode: 1,
        stdoutTail: "✖ 1 problem (1 error, 0 warnings)",
        stdoutTruncated: true,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["typecheck"],
      execFn: fn,
      detectors: [fakeEslintNamedDetector],
    });
    const check = result.checks[0];
    expect(check.detector).toBe("eslint");
    // The fake detector's own count (5), never the coincidental
    // eslint-shaped totals line's "1".
    expect(check.summary.errors).toBe(5);
  });
});

describe("verify: detector shapes are disjoint under real DEFAULT_DETECTORS ordering", () => {
  it("a check whose output concatenates tsc and vitest shapes falls back to generic, naming both candidates", () => {
    const output = readCaptured("tsc-vitest-concat");
    const selection = selectDetector(DEFAULT_DETECTORS, genericDetector, {
      output,
      // A command name that is not a whole token of "tsc" or "vitest": the
      // tiebreaker must not fire, so the ambiguity is what is exercised
      // here, not the tiebreaker.
      command: "npm run ci --silent",
      exitCode: 1,
    });
    expect(selection.detector).toBe(genericDetector);
    expect(selection.ambiguousCandidates).toEqual(
      expect.arrayContaining(["tsc", "vitest"]),
    );
    expect(selection.ambiguousCandidates).not.toContain("eslint");
  });

  it("through verify(): the same concatenated output selects generic and warns listing tsc and vitest", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { ci: "run-both" });
    const logDir = makeTmpDir();
    const output = readCaptured("tsc-vitest-concat");
    const { fn } = makeStubExec({
      "npm run ci --silent": { exitCode: 1, stdoutTail: output },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["ci"],
      execFn: fn,
      detectors: DEFAULT_DETECTORS,
    });
    expect(result.checks[0].detector).toBe("generic");
    expect(
      result.warnings.some(
        (w) =>
          w.includes("ambiguous") && w.includes("tsc") && w.includes("vitest"),
      ),
    ).toBe(true);
  });
});

describe("verify: detector selection precedence, output shape first, real tools", () => {
  it("-c typecheck resolved to `npm run typecheck --silent` against the tsc fixture selects tsc", async () => {
    const cwd = path.join(FIXTURES_DIR, "tsc-project");
    const logDir = makeTmpDir();
    const result = await verify({
      cwd,
      logDir,
      checks: ["typecheck"],
      detectors: DEFAULT_DETECTORS,
    });
    expect(result.checks[0].command).toBe("npm run typecheck --silent");
    expect(result.checks[0].detector).toBe("tsc");
    expect(result.checks[0].status).toBe("fail");
    expect(result.checks[0].summary.errors).toBeGreaterThan(0);
  }, 20000);

  it("-c test resolved to `npm run test --silent` against the vitest fixture selects vitest", async () => {
    // A dedicated copy of the vitest fixture (not test/fixtures/vitest-
    // project, which cli.test.ts's live integration test also spawns
    // `vitest run` against): vitest writes a transform cache to
    // node_modules/.vite under its cwd, and two vitest processes racing
    // on the very same cache path (this test file and cli.test.ts run as
    // separate, concurrent vitest test files) intermittently made vitest
    // itself error, which made its output stop matching the vitest
    // detector's shape and fall through to generic. tsc and eslint carry
    // no such cache and are shared safely across the two fixtures they
    // both use.
    const cwd = path.join(FIXTURES_DIR, "vitest-project-select");
    const logDir = makeTmpDir();
    // try/finally, not an in-body cleanup at the end of the test: an
    // assertion failure above would otherwise skip the rmSync and leave
    // the transform cache node_modules/.vite behind under this fixture,
    // which ships no node_modules of its own (see test/fixtures/.gitignore).
    try {
      const result = await verify({
        cwd,
        logDir,
        checks: ["test"],
        detectors: DEFAULT_DETECTORS,
      });
      expect(result.checks[0].command).toBe("npm run test --silent");
      expect(result.checks[0].detector).toBe("vitest");
      expect(result.checks[0].status).toBe("fail");
      expect(result.checks[0].failures.length).toBeGreaterThan(0);
    } finally {
      fs.rmSync(path.join(cwd, "node_modules"), {
        recursive: true,
        force: true,
      });
    }
  }, 20000);
});

describe("phpunitDetector: captured real output", () => {
  it("matches a green run, a red run, and the no-tests-executed case", () => {
    expect(
      phpunitDetector.matches({
        output: readCaptured("phpunit-pass"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(true);
    expect(
      phpunitDetector.matches({
        output: readCaptured("phpunit-fail"),
        command: "",
        exitCode: 1,
      }),
    ).toBe(true);
    expect(
      phpunitDetector.matches({
        output: readCaptured("phpunit-no-tests-executed"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(true);
  });

  it("matches a run with both a real failure and a real skip (round-1 review fixture: caught mutant misread as no_tests_executed)", () => {
    expect(
      phpunitDetector.matches({
        output: readCaptured("phpunit-skip-and-fail"),
        command: "",
        exitCode: 1,
      }),
    ).toBe(true);
  });

  it("matches an all-skipped run with no FAILURES!/ERRORS! marker at all (round-1 review fixture)", () => {
    expect(
      phpunitDetector.matches({
        output: readCaptured("phpunit-all-skipped"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(true);
  });

  it("matches an ERRORS! run (errors and failures together; round-1 review fixture)", () => {
    expect(
      phpunitDetector.matches({
        output: readCaptured("phpunit-errors-and-failures"),
        command: "",
        exitCode: 2,
      }),
    ).toBe(true);
  });

  it("matches a WARNINGS! run (measured exit 0, not 2: a PHPUnit-level warning does not fail the run)", () => {
    expect(
      phpunitDetector.matches({
        output: readCaptured("phpunit-warnings"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(true);
  });

  it("matches the risky captures and an errors-plus-skipped run (round-3 redesign fixtures)", () => {
    for (const name of [
      "phpunit-risky-and-real",
      "phpunit-risky-only",
      "phpunit-errors-and-skipped",
    ]) {
      expect(
        phpunitDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode: name === "phpunit-errors-and-skipped" ? 2 : 0,
        }),
      ).toBe(true);
    }
  });

  it("matches a port-suffixed error message and a plural-header (2 failures, 2 risky) run", () => {
    for (const [name, exitCode] of [
      ["phpunit-error-message-with-port", 2],
      ["phpunit-two-failures-and-risky", 1],
    ] as const) {
      expect(
        phpunitDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode,
        }),
      ).toBe(true);
    }
  });

  it("matches a diff-with-blank-row, a nested-throw-frames, a message-reset, an indented-message-line, a raw-blank-check, and a chained-exception run", () => {
    for (const [name, exitCode] of [
      ["phpunit-diff-indented-locator", 1],
      ["phpunit-nested-throw-frames", 2],
      ["phpunit-message-reset", 2],
      ["phpunit-indented-message-line", 2],
      ["phpunit-raw-blank-check", 2],
      ["phpunit-chained-exception", 2],
    ] as const) {
      expect(
        phpunitDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode,
        }),
      ).toBe(true);
    }
  });

  it("does not match vitest, tsc, or eslint captured output (shape disjointness)", () => {
    for (const name of [
      "vitest-fail",
      "vitest-pass",
      "vitest-no-tests",
      "tsc-errors",
      "tsc-clean",
      "eslint-errors",
      "eslint-warnings",
      "eslint-clean",
    ]) {
      expect(
        phpunitDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode: name.includes("clean") ? 0 : 1,
        }),
      ).toBe(false);
    }
  });

  it("vitest, tsc, and eslint detectors do not match phpunit captured output (pin: PHP detectors never shadow the JS ones)", () => {
    for (const name of [
      "phpunit-pass",
      "phpunit-fail",
      "phpunit-no-tests-executed",
      "phpunit-deprecation-notice",
      "phpunit-skip-and-fail",
      "phpunit-all-skipped",
      "phpunit-errors-and-failures",
      "phpunit-warnings",
      "phpunit-risky-and-real",
      "phpunit-risky-only",
      "phpunit-errors-and-skipped",
      "phpunit-error-message-with-port",
      "phpunit-two-failures-and-risky",
      "phpunit-diff-indented-locator",
      "phpunit-nested-throw-frames",
      "phpunit-message-reset",
      "phpunit-indented-message-line",
      "phpunit-raw-blank-check",
      "phpunit-chained-exception",
    ]) {
      const output = readCaptured(name);
      expect(vitestDetector.matches({ output, command: "", exitCode: 0 })).toBe(
        false,
      );
      expect(tscDetector.matches({ output, command: "", exitCode: 0 })).toBe(
        false,
      );
      expect(eslintDetector.matches({ output, command: "", exitCode: 0 })).toBe(
        false,
      );
    }
  });

  it("selectDetector against DEFAULT_DETECTORS: a real vitest fixture still selects vitest, not phpunit (shape-first selection is not order-dependent)", () => {
    const selection = selectDetector(DEFAULT_DETECTORS, genericDetector, {
      output: readCaptured("vitest-pass"),
      command: "npm run test --silent",
      exitCode: 0,
    });
    expect(selection.detector.name).toBe("vitest");
    expect(selection.ambiguousCandidates).toBeUndefined();
  });

  it("selectDetector against DEFAULT_DETECTORS: a real phpunit fixture selects phpunit", () => {
    const selection = selectDetector(DEFAULT_DETECTORS, genericDetector, {
      output: readCaptured("phpunit-fail"),
      command: "vendor/bin/phpunit",
      exitCode: 1,
    });
    expect(selection.detector.name).toBe("phpunit");
  });

  it("parses a green run: 0 failures, summary passed equals the total", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-pass"),
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.failures).toEqual([]);
    expect(parsed.summary).toEqual({
      passed: 2,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
  });

  it("parses a red run: one failure with class::method name, message, and file:line", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-fail"),
      command: "vendor/bin/phpunit",
      exitCode: 1,
    });
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 1,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe("CalcFailTest::testAddWrong");
    expect(parsed.failures[0].file).toBe("tests/CalcFailTest.php");
    expect(parsed.failures[0].line).toBe(11);
    expect(parsed.failures[0].message).toContain(
      "Failed asserting that 4 is identical to 5.",
    );
  });

  it("parses the no-tests-executed case: no false passed/failed claim, no failures", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-no-tests-executed"),
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.failures).toEqual([]);
    expect(parsed.summary).toEqual({
      passed: 0,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
  });

  it("surfaces a PHP-level deprecation notice on an otherwise green run as a detector warning, not a failure", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-deprecation-notice"),
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.failures).toEqual([]);
    expect(parsed.summary.passed).toBe(1);
    expect(parsed.summary.failed).toBe(0);
    expect(
      parsed.warnings.some(
        (w) =>
          w.includes("phpunit_deprecation") && w.includes("dynamic property"),
      ),
    ).toBe(true);
  });

  it("parses a run with a real failure AND a real skip: failed/skipped both correctly counted, not zeroed out (round-1 review fixture)", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-skip-and-fail"),
      command: "vendor/bin/phpunit",
      exitCode: 1,
    });
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 1,
      skipped: 1,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe("SkipFailTest::testFail");
  });

  it("parses an all-skipped run: no false pass, skipped counted, no failures (round-1 review fixture)", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-all-skipped"),
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.failures).toEqual([]);
    expect(parsed.summary).toEqual({
      passed: 0,
      failed: 0,
      skipped: 2,
      errors: 0,
      warnings: 0,
    });
  });

  it("parses an ERRORS! run: errors and failures both counted (PHPUnit prints Errors: before Failures:), skipped folds in Incomplete too", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-errors-and-failures"),
      command: "vendor/bin/phpunit",
      exitCode: 2,
    });
    expect(parsed.summary.errors).toBe(1);
    expect(parsed.summary.failed).toBe(1);
    expect(parsed.summary.skipped).toBe(2); // 1 Skipped + 1 Incomplete
    expect(parsed.summary.passed).toBe(2); // 6 total - 1 skipped - 1 incomplete - 1 failed - 1 error
    expect(parsed.failures).toHaveLength(2);
    expect(parsed.failures.map((f) => f.name)).toEqual([
      "ErrFailTest::testError",
      "ErrFailTest::testFail",
    ]);
    // Exact, not `toContain`: the entry-body terminator rule is what
    // keeps the `--` divider PHPUnit prints between the error and the
    // failure section (and the `There was 1 failure:` header after it)
    // out of the first entry's message (round-2 review finding).
    expect(parsed.failures[0].message).toBe("RuntimeException: boom");
    expect(parsed.failures[0].file).toBe("tests/ErrFailTest.php");
    expect(parsed.failures[0].line).toBe(26);
    expect(parsed.failures[1].message).toBe(
      "Failed asserting that 4 is identical to 5.",
    );
    // The failures invariant this fixture exercises: every numbered
    // entry `parse()` extracted is accounted for by errors+failed
    // together (summary.failed alone undercounts here, since PHPUnit's
    // own `Failures:` count excludes its `Errors:` count).
    expect(
      parsed.summary.failed + parsed.summary.errors,
    ).toBeGreaterThanOrEqual(parsed.failures.length);
  });

  it("parses a WARNINGS! run: nothing executed, so no false passed count (round-2 review finding: this shape exits 0 and was read as a green passed: 1)", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-warnings"),
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 0,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 1,
    });
    expect(parsed.failures).toEqual([]);
  });

  it("parses a risky-plus-real run: the risky test COUNTS as executed (passed 2, skipped 0), and its numbered entry is not a failure", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-risky-and-real"),
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    // `Tests: 2, Assertions: 1, Risky: 1.`: both tests ran, neither
    // failed, so both land in `passed`. Reading Risky as not-executed
    // instead would report `passed: 1` here and, on the risky-only
    // capture below, "no tests executed".
    expect(parsed.summary).toEqual({
      passed: 2,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    // The capture's own `1) RiskyRealTest::testNoAssertions` entry sits
    // under `There was 1 risky test:`, not under an error/failure
    // section (round-2 review finding: it was landing in `failures`).
    expect(parsed.failures).toEqual([]);
  });

  it("parses a risky-only run: executed 1, still no failure and no skip", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-risky-only"),
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toEqual([]);
  });

  it("parses an errors-plus-skipped run with no failures at all: the error is counted as an error, not as a failure", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-errors-and-skipped"),
      command: "vendor/bin/phpunit",
      exitCode: 2,
    });
    // `Tests: 3, Assertions: 1, Errors: 1, Skipped: 1.`: 3 - 1 skipped
    // = 2 executed, less 1 error = 1 passed.
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 0,
      skipped: 1,
      errors: 1,
      warnings: 0,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe("ErrSkipTest::testError");
    expect(parsed.failures[0].message).toBe("RuntimeException: boom");
  });

  it("parses an error message ending in ':<digits>': the port suffix is never mistaken for the file:line locator", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-error-message-with-port"),
      command: "vendor/bin/phpunit",
      exitCode: 2,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe("PortTest::testUnreachable");
    // The message ends in `:8080`, structurally identical to a
    // `file:line` locator, but sits on the entry's own first line (never
    // preceded by a blank line), so it is read as the message, not the
    // locator.
    expect(parsed.failures[0].message).toBe(
      "RuntimeException: upstream unreachable at api.example.com:8080",
    );
    // The real locator, two lines below and preceded by a blank line,
    // is still captured correctly.
    expect(parsed.failures[0].file).toBe("tests/PortTest.php");
    expect(parsed.failures[0].line).toBe(14);
  });

  it("parses a plural-header run (2 failures, 2 risky tests): failed 2, passed 2, both risky entries excluded from failures", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-two-failures-and-risky"),
      command: "vendor/bin/phpunit",
      exitCode: 1,
    });
    // `Tests: 4, Assertions: 2, Failures: 2, Risky: 2.`: 4 total, 2
    // failed, the 2 risky tests ran and did not fail, so they land in
    // `passed`.
    expect(parsed.summary).toEqual({
      passed: 2,
      failed: 2,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toHaveLength(2);
    expect(parsed.failures.map((f) => f.name)).toEqual([
      "PluralTest::testFailOne",
      "PluralTest::testFailTwo",
    ]);
    // The plural `There were 2 risky tests:` header is recognized
    // (`DEFECT_SECTION_HEADER`'s `s?`), so neither
    // `PluralTest::testRiskyOne` nor `PluralTest::testRiskyTwo` lands in
    // `failures`, even though the `--` divider separates them from the
    // failure section above.
    expect(parsed.failures.some((f) => f.name?.includes("Risky"))).toBe(false);
  });

  it("parses a diff message with a blank context row and an indented locator-shaped row: the real locator is still found, not the diff row", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-diff-indented-locator"),
      command: "vendor/bin/phpunit",
      exitCode: 1,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe("DiffTest::testConfigDiff");
    // The diff's blank context row is a single space, not a zero-length
    // line; its indented ` port:12` row right below it is structurally
    // identical to a locator once trimmed, but `ENTRY_FILE_LINE`'s `\S`
    // anchor (not the blank check) is what actually keeps it from being
    // matched, since it is still indented on the raw line, so it is
    // folded into the message like any other diff row. This fixture
    // does not by itself discriminate a raw-length blank check from a
    // trim-based one, since the entry loop never reaches this row
    // looking for a locator either way (see
    // `phpunit-raw-blank-check.txt` / the "raw-line blank check" test
    // below for the fixture that does).
    expect(parsed.failures[0].message).toBe(
      "Failed asserting that two strings are identical. --- Expected +++ Actual @@ @@ 'first port:12 -second' +third'",
    );
    // The real locator, on its own unindented line two lines below and
    // preceded by a genuinely blank line, is still captured correctly.
    expect(parsed.failures[0].file).toBe("tests/DiffTest.php");
    expect(parsed.failures[0].line).toBe(11);
  });

  it("parses a multi-frame uncaught-exception trace: only the innermost (throw-site) frame becomes file/line, the rest are dropped from message", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-nested-throw-frames"),
      command: "vendor/bin/phpunit",
      exitCode: 2,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe("NestedThrowTest::testThrows");
    // Three consecutive `file:line` lines follow the message with no
    // blank line between them (the throw site, its caller, and the test
    // method); only the first becomes file/line.
    expect(parsed.failures[0].file).toBe("src/Thrower.php");
    expect(parsed.failures[0].line).toBe(5);
    // The other two frames are consumed, not folded into the message.
    expect(parsed.failures[0].message).toBe("RuntimeException: boom");
  });

  it("parses a message that itself embeds a blank line then a locator-shaped line: precededByBlank resets after the ordinary message line in between, so the real locator is still found", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-message-reset"),
      command: "vendor/bin/phpunit",
      exitCode: 2,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe(
      "MessageResetTest::testBlankThenColonDigitText",
    );
    // "abc:99" follows the message's own embedded blank line, but is
    // itself preceded by an ordinary ("Body line") message line, not
    // directly by the blank line, so it is not mistaken for the locator.
    expect(parsed.failures[0].message).toBe(
      "RuntimeException: Header Body line abc:99",
    );
    // The real locator, preceded by a genuine blank line further down,
    // is still captured correctly.
    expect(parsed.failures[0].file).toBe("tests/MessageResetTest.php");
    expect(parsed.failures[0].line).toBe(9);
  });

  it("parses a message with a genuinely blank line followed by an INDENTED locator-shaped line: the indented line is never matched, even preceded by a real blank line", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-indented-message-line"),
      command: "vendor/bin/phpunit",
      exitCode: 2,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe(
      "IndentedMessageTest::testIndentedLine",
    );
    // "  file:42" is preceded by a genuinely blank (zero-length) line,
    // not merely a diff-shaped single-space one, isolating the locator
    // regex's own raw-vs-trimmed behavior from the blank-line check: it
    // is still never read as the locator, because `ENTRY_FILE_LINE`
    // requires a non-whitespace first character on the RAW line.
    expect(parsed.failures[0].message).toBe(
      "RuntimeException: Header file:42 Trailer",
    );
    expect(parsed.failures[0].file).toBe("tests/IndentedMessageTest.php");
    expect(parsed.failures[0].line).toBe(9);
  });

  it("parses a message with a genuinely one-space line (not zero-length) followed by an UNINDENTED locator-shaped line: the raw-line blank check, not the anchor, keeps it out", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-raw-blank-check"),
      command: "vendor/bin/phpunit",
      exitCode: 2,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe(
      "RawBlankCheckTest::testSingleSpaceLineThenLocator",
    );
    // "abc:99" is unindented, so `ENTRY_FILE_LINE`'s `\S` anchor would
    // happily match it; only the entry loop's blank check testing the
    // RAW line's length (not its trimmed length) keeps the one-space
    // line above it from being misread as blank, so "abc:99" is never
    // mistaken for the locator and is folded into the message instead.
    expect(parsed.failures[0].message).toBe("RuntimeException: Header abc:99");
    // The real locator, preceded by a genuinely blank line further
    // down, is still captured correctly.
    expect(parsed.failures[0].file).toBe("tests/RawBlankCheckTest.php");
    expect(parsed.failures[0].line).toBe(9);
  });

  it("parses a chained exception's PHPUnit 9.6 'Caused by' block: only the first exception's frame becomes file/line, the block's own message and locator are folded into message (not consumed as a consecutive frame)", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-chained-exception"),
      command: "vendor/bin/phpunit",
      exitCode: 2,
    });
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe(
      "ChainedThrowTest::testChainedException",
    );
    expect(parsed.failures[0].file).toBe("tests/ChainedThrowTest.php");
    expect(parsed.failures[0].line).toBe(9);
    // The `Caused by` block's own message line and locator line are
    // both separated from the first exception's captured frame by a
    // blank line (and, for the message line, the `Caused by` line
    // itself), so neither is CONSECUTIVE with it: the extra-frame
    // branch does not consume them, and both are folded into `message`
    // as ordinary text instead of being silently dropped.
    expect(parsed.failures[0].message).toBe(
      "RuntimeException: outer Caused by LogicException: inner:42 tests/ChainedThrowTest.php:9",
    );
  });

  it("failures invariant: summary.failed + summary.errors is never less than the parsed failures list, across every red/error fixture", () => {
    for (const [name, exitCode] of [
      ["phpunit-fail", 1],
      ["phpunit-skip-and-fail", 1],
      ["phpunit-errors-and-failures", 2],
      ["phpunit-errors-and-skipped", 2],
      ["phpunit-error-message-with-port", 2],
      ["phpunit-two-failures-and-risky", 1],
      ["phpunit-diff-indented-locator", 1],
      ["phpunit-nested-throw-frames", 2],
      ["phpunit-message-reset", 2],
      ["phpunit-indented-message-line", 2],
      ["phpunit-raw-blank-check", 2],
      ["phpunit-chained-exception", 2],
    ] as const) {
      const parsed = phpunitDetector.parse({
        output: readCaptured(name),
        command: "vendor/bin/phpunit",
        exitCode,
      });
      expect(
        parsed.summary.failed + parsed.summary.errors,
      ).toBeGreaterThanOrEqual(parsed.failures.length);
    }
  });

  // --- The summary invariant, over EVERY captured phpunit fixture.
  // The expected side is derived here from the fixture's own text (the
  // stated total, and the named counts of the categories the detector's
  // table calls not-executed), independently of the detector's own
  // derivation, so this test pins the rule rather than restating the
  // implementation: a category moved across the executed/not-executed
  // line in `TALLY_CATEGORIES` breaks it.
  const PHPUNIT_FIXTURES = [
    "phpunit-pass",
    "phpunit-fail",
    "phpunit-no-tests-executed",
    "phpunit-deprecation-notice",
    "phpunit-skip-and-fail",
    "phpunit-all-skipped",
    "phpunit-errors-and-failures",
    "phpunit-warnings",
    "phpunit-risky-and-real",
    "phpunit-risky-only",
    "phpunit-errors-and-skipped",
    "phpunit-error-message-with-port",
    "phpunit-two-failures-and-risky",
    "phpunit-diff-indented-locator",
    "phpunit-nested-throw-frames",
    "phpunit-message-reset",
    "phpunit-indented-message-line",
    "phpunit-raw-blank-check",
    "phpunit-chained-exception",
  ] as const;

  /** The run's own stated total: the tally line's `Tests: N`, or a green
   * run's `OK (N tests`, or 0 when neither line is present. */
  function statedTotal(output: string): number {
    const tally = /^Tests: (\d+), Assertions: \d+/m.exec(output);
    if (tally) return Number(tally[1]);
    const ok = /^OK \((\d+) tests?, /m.exec(output);
    if (ok) return Number(ok[1]);
    return 0;
  }

  /** The stated count of every category the detector treats as NOT
   * executed: Skipped, Incomplete and Warnings. */
  function statedNotExecuted(output: string): number {
    let sum = 0;
    for (const name of ["Skipped", "Incomplete", "Warnings"]) {
      const match = new RegExp(`, ${name}: (\\d+)`).exec(output);
      if (match) sum += Number(match[1]);
    }
    return sum;
  }

  it("summary invariant across every captured phpunit fixture: the parts exactly account for the stated total, and passed + failed + errors equals the executed count", () => {
    for (const name of PHPUNIT_FIXTURES) {
      const output = readCaptured(name);
      const parsed = phpunitDetector.parse({
        output,
        command: "vendor/bin/phpunit",
        exitCode: 0,
      });
      const total = statedTotal(output);
      const { passed, failed, errors, skipped, warnings } = parsed.summary;
      // Compared as an object carrying the fixture name, so a failure
      // says WHICH capture broke the invariant. Equality, not `<=`: a
      // mutant that silently drops part of the budget (spends it out of
      // `remaining` without ever crediting a `summary` field) still
      // satisfies `<=` but not `===`.
      expect({
        name,
        accountsForStatedTotal:
          passed + failed + errors + skipped + warnings === total,
      }).toEqual({ name, accountsForStatedTotal: true });
      expect({ name, executed: passed + failed + errors }).toEqual({
        name,
        executed: total - statedNotExecuted(output),
      });
      expect(passed).toBeGreaterThanOrEqual(0);
    }
  });

  it("summary invariant holds for a self-contradictory tally too (hand-written, NOT a capture: no real PHPUnit run prints one)", () => {
    const parsed = phpunitDetector.parse({
      output: "FAILURES!\nTests: 2, Assertions: 0, Failures: 3, Skipped: 5.\n",
      command: "vendor/bin/phpunit",
      exitCode: 1,
    });
    const { passed, failed, errors, skipped, warnings } = parsed.summary;
    expect(passed + failed + errors + skipped + warnings).toBeLessThanOrEqual(
      2,
    );
    expect(passed).toBeGreaterThanOrEqual(0);
    expect(failed).toBeGreaterThanOrEqual(0);
    expect(skipped).toBeGreaterThanOrEqual(0);
  });
});

describe("phpunitDetector: PHPUnit 11 residuals (tracker 3a0c5242)", () => {
  it("matches the PHPUnit-error, two-word-deprecation-tally, and exit-mid-suite captures", () => {
    for (const [name, exitCode] of [
      ["phpunit-error-data-provider", 2],
      ["phpunit-two-word-deprecation-tally", 0],
      ["phpunit-exit-mid-suite", 0],
    ] as const) {
      expect(
        phpunitDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode,
        }),
      ).toBe(true);
    }
  });

  it("vitest, tsc, and eslint detectors do not match the three new PHPUnit-11 captures (disjointness)", () => {
    for (const name of [
      "phpunit-error-data-provider",
      "phpunit-two-word-deprecation-tally",
      "phpunit-exit-mid-suite",
    ]) {
      const output = readCaptured(name);
      expect(vitestDetector.matches({ output, command: "", exitCode: 0 })).toBe(
        false,
      );
      expect(tscDetector.matches({ output, command: "", exitCode: 0 })).toBe(
        false,
      );
      expect(eslintDetector.matches({ output, command: "", exitCode: 0 })).toBe(
        false,
      );
    }
  });

  it("the exit-mid-suite capture does not make phpunit shadow vitest/tsc/eslint captured output (the banner check is phpunit-only)", () => {
    for (const name of [
      "vitest-fail",
      "vitest-pass",
      "vitest-no-tests",
      "tsc-errors",
      "tsc-clean",
      "eslint-errors",
      "eslint-warnings",
      "eslint-clean",
    ]) {
      expect(
        phpunitDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode: name.includes("clean") ? 0 : 1,
        }),
      ).toBe(false);
    }
  });

  it("selectDetector against DEFAULT_DETECTORS: the exit-mid-suite capture selects phpunit, not generic", () => {
    const selection = selectDetector(DEFAULT_DETECTORS, genericDetector, {
      output: readCaptured("phpunit-exit-mid-suite"),
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(selection.detector.name).toBe("phpunit");
  });

  it("parses the PHPUnit-error capture: the invalid-data-provider entry becomes a failures entry, counted in summary.errors", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-error-data-provider"),
      command: "vendor/bin/phpunit",
      exitCode: 2,
    });
    expect(parsed.summary.errors).toBe(1);
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].name).toBe(
      "DataProviderThrowsTest::testSomething",
    );
    expect(parsed.failures[0].file).toBe("tests/DataProviderThrowsTest.php");
    expect(parsed.failures[0].line).toBe(20);
    expect(parsed.failures[0].message).toContain(
      "The data provider specified for DataProviderThrowsTest::testSomething is invalid",
    );
    // The failures invariant still holds for this PHPUnit-11-only
    // section kind, same as it does for an ordinary `error` section.
    expect(
      parsed.summary.failed + parsed.summary.errors,
    ).toBeGreaterThanOrEqual(parsed.failures.length);
  });

  it("parses the two-word-deprecation-tally capture: both genuinely-run tests still count as passed, the PHPUnit Deprecations token is not mistaken for a not-executed category", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-two-word-deprecation-tally"),
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 2,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toEqual([]);
  });

  it("the two-word-deprecation-tally capture is NOT read as zero tests executed (a real pass, not a hollow one)", () => {
    expect(zeroTests(readCaptured("phpunit-two-word-deprecation-tally"))).toBe(
      "not_zero",
    );
  });

  it("the exit-mid-suite capture parses to an all-zero summary with no failures (same graceful convention as No tests executed!)", () => {
    const parsed = phpunitDetector.parse({
      output: readCaptured("phpunit-exit-mid-suite"),
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 0,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toEqual([]);
  });

  it("the exit-mid-suite capture reads as AMBIGUOUS, never as zero: its own single progress dot is one test that ran and passed before the kill", () => {
    const output = readCaptured("phpunit-exit-mid-suite");
    // The capture's own bytes: PHPUnit's banner, its `Runtime:` line,
    // and exactly one `.` -- `testFirst` genuinely ran and passed
    // before `testExits` killed the PHP process (see
    // test/fixtures/README.md). A `"zero"` verdict here would be false
    // about this very fixture, not merely unproven, which is why the
    // reading answers this shape with "cannot be read" instead.
    expect(output).toMatch(/\n\.$/);
    expect(zeroTests(output)).toBe("ambiguous");
    const reason = phpunitZeroTestsVerdict(output).reason;
    expect(reason).toContain("neither a result summary");
    expect(reason).toContain("nor a progress counter");
    expect(reason).toContain("Memory: <m>` line");
  });

  it("the 9.6.36 exit-mid-suite capture reads ambiguous too (this reading is not version-specific)", () => {
    // Same three-test class, same `exit(0)` in its second test, run
    // under PHPUnit 9.6.36 instead of 11.5.56: banner, blank line, one
    // dot, exit 0 (9.6 prints no `Runtime:` line at all). The reading
    // turns on absent completion evidence, not on a major version, so
    // both captures land in the same arm.
    const output = readCaptured("phpunit-exit-mid-suite-9");
    expect(output).toContain("PHPUnit 9.6.36 by");
    expect(output).not.toContain("Runtime:");
    expect(zeroTests(output)).toBe("ambiguous");
  });

  it("verify: the exit-mid-suite capture (exit 0) stays status pass and gets zero_tests_ambiguous, NOT the no_tests_executed claim", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: readCaptured("phpunit-exit-mid-suite"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    expect(check.detector).toBe("phpunit");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      false,
    );
    const ambiguous = result.warnings.filter((w) =>
      w.includes("zero_tests_ambiguous:"),
    );
    expect(ambiguous).toHaveLength(1);
    expect(ambiguous[0]).toContain("test: zero_tests_ambiguous:");
    expect(ambiguous[0]).toContain("neither a result summary");
    expect(ambiguous[0]).toContain("mid-suite `exit()`/`die()`");
  });
});

/** One PHPUnit 11-shaped green tally tail with NO version banner in it,
 * standing in for a run long enough that `exec.ts`'s tail-keeping
 * truncation (last 60 lines / 6000 chars) dropped PHPUnit's very first
 * line while keeping its very last one. `lines` pads the progress block
 * so the same shape can be built at a realistic length. Every count
 * here is the shape the version question turns on: all 15 tests both ran
 * and raised a PHP-level warning, so PHPUnit 10+ reads this as 15
 * executed and passed while PHPUnit 9 reads the same token as 15
 * synthetic tests that never ran at all. */
function bannerlessGreenPhpunit11Tail(lines = 6): string {
  const progress = Array.from(
    { length: lines },
    (_, i) => `WWWWWWWWWWWWWWW${" ".repeat(20)}${(i + 1) * 15} / 225 (100%)`,
  );
  return [
    ...progress,
    "",
    "Time: 00:00.412, Memory: 10.00 MB",
    "",
    "OK, but there were issues!",
    "Tests: 15, Assertions: 15, Warnings: 15.",
    "",
  ].join("\n");
}

/** One synthetic PHPUnit banner over the plain-`Warnings` tally shape.
 * Synthetic on purpose and labelled as such: this suite has no captured
 * run for PHPUnit 10, nor for any prerelease banner, and the ONLY thing
 * these cases vary is the version string PHPUnit states about itself,
 * which is exactly what the reading turns on. The tally line itself is
 * `phpunit-warnings.txt`'s own captured one. */
function syntheticBanneredWarningsTally(version: string): string {
  return [
    `PHPUnit ${version} by Sebastian Bergmann and contributors.`,
    "",
    "W                                                                   1 / 1 (100%)",
    "",
    "Time: 00:00.031, Memory: 8.00 MB",
    "",
    "OK, but there were issues!",
    "Tests: 1, Assertions: 0, Warnings: 1.",
    "",
  ].join("\n");
}

const PHPUNIT_11_WARNINGS_MOVED_WARNING =
  "phpunit_warnings: PHPUnit 11 reads this run's `Warnings: 1` tally count as 1 test(s) that ran, so it is reported in summary.passed rather than in summary.warnings.";

describe("phpunitDetector: version-aware plain Warnings reading (PHPUnit 10 and up)", () => {
  it("real PHPUnit 11.5.56 capture: a single test that raises E_USER_WARNING is read as executed and passed, not as zero tests executed", () => {
    const output = readCaptured("phpunit-warning-test-executed");
    const parsed = phpunitDetector.parse({
      output,
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    // passed equals the stated Tests count (1) minus real non-executed
    // categories (none here: no Skipped, no Incomplete).
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toEqual([]);
    expect(zeroTests(output)).toBe("not_zero");
    // The count does not simply vanish along with `summary.warnings: 0`:
    // the version-aware reading folds it into `passed`, and the detector
    // says so, naming the count.
    expect(parsed.warnings).toEqual([PHPUNIT_11_WARNINGS_MOVED_WARNING]);
  });

  it("real PHPUnit 11.5.56 capture: three tests raising a warning, a deprecation, and a notice all still count as executed and passed", () => {
    const output = readCaptured(
      "phpunit-warnings-deprecations-notices-executed",
    );
    const parsed = phpunitDetector.parse({
      output,
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 3,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(parsed.failures).toEqual([]);
    expect(zeroTests(output)).toBe("not_zero");
    // One `Warnings: 1` token among the three tests: only that one is
    // version-dependent, so only that one is named (the plain
    // `Deprecations`/`Notices` tokens are spent nowhere on any version).
    expect(parsed.warnings).toEqual([PHPUNIT_11_WARNINGS_MOVED_WARNING]);
  });

  it("verify: the plain-Warnings-executed PHPUnit 11 capture stays status pass, gets NO no_tests_executed warning, and carries the moved count", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: readCaptured("phpunit-warning-test-executed"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    expect(check.detector).toBe("phpunit");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      false,
    );
    expect(
      result.warnings.some((w) => w.includes("zero_tests_ambiguous:")),
    ).toBe(false);
    expect(result.warnings).toContain(
      `test: ${PHPUNIT_11_WARNINGS_MOVED_WARNING}`,
    );
  });

  it("PHPUnit 9.6.36's own phpunit-warnings.txt capture is unaffected: a plain Warnings token still reads as not executed (fail-safe default kept byte-identical)", () => {
    const output = readCaptured("phpunit-warnings");
    const parsed = phpunitDetector.parse({
      output,
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 0,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 1,
    });
    expect(zeroTests(output)).toBe("zero");
    // Nothing to move here: under 9 the count IS `summary.warnings`, so
    // the detector adds no warning about it.
    expect(parsed.warnings).toEqual([]);
  });

  it("a SYNTHETIC PHPUnit 10.5.0 banner over the same plain-Warnings tally reads as executed too (the threshold is major 10, not 11)", () => {
    const output = syntheticBanneredWarningsTally("10.5.0");
    const parsed = phpunitDetector.parse({
      output,
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(zeroTests(output)).toBe("not_zero");
    expect(parsed.warnings).toEqual([
      "phpunit_warnings: PHPUnit 10 reads this run's `Warnings: 1` tally count as 1 test(s) that ran, so it is reported in summary.passed rather than in summary.warnings.",
    ]);
  });

  it("a SYNTHETIC prerelease banner (PHPUnit 11.0.0-RC1) is read at its own major, not as a banner-less output", () => {
    const output = syntheticBanneredWarningsTally("11.0.0-RC1");
    const parsed = phpunitDetector.parse({
      output,
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    // A prerelease tail the version pattern does not accept would leave
    // no readable major at all, which is the banner-less case below:
    // `passed: 0` and an `ambiguous` reading instead of these two.
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(zeroTests(output)).toBe("not_zero");
    expect(parsed.warnings).toEqual([PHPUNIT_11_WARNINGS_MOVED_WARNING]);
  });

  it("a SYNTHETIC prerelease banner with a dotted tail (PHPUnit 12.0.0-alpha.1) is read at its own major too", () => {
    const output = syntheticBanneredWarningsTally("12.0.0-alpha.1");
    const parsed = phpunitDetector.parse({
      output,
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
    expect(zeroTests(output)).toBe("not_zero");
    expect(parsed.warnings).toEqual([
      "phpunit_warnings: PHPUnit 12 reads this run's `Warnings: 1` tally count as 1 test(s) that ran, so it is reported in summary.passed rather than in summary.warnings.",
    ]);
  });

  it("no banner at all (front-truncated output): the zero-tests reading is ambiguous, while the summary keeps the fail-safe PHPUnit 9 reading", () => {
    // A tally-only fragment with no version banner line at all,
    // standing in for a front-truncated capture (`exec.ts` drops lines
    // off the front, so a long enough run can drop the banner near the
    // top while keeping the tally at the very end -- see
    // `PHPUNIT_BANNER`'s own docblock). There is no version to read, so
    // the SUMMARY keeps the fail-safe PHPUnit 9 reading (a number has to
    // be printed either way), but the zero-tests question, whose answer
    // flips entirely with the version here, is reported as unreadable
    // rather than answered.
    const output = "WARNINGS!\nTests: 1, Assertions: 0, Warnings: 1.\n";
    const parsed = phpunitDetector.parse({
      output,
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 0,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 1,
    });
    expect(zeroTests(output)).toBe("ambiguous");
    expect(phpunitZeroTestsVerdict(output).reason).toContain(
      "states no PHPUnit version banner",
    );
    expect(phpunitZeroTestsVerdict(output).reason).toContain("`Warnings: 1`");
  });

  it("no banner, but a tally whose two readings agree: the verdict is that agreed value, not ambiguous", () => {
    // 5 tests, one of which raised a warning: read as a 9 that is 4
    // executed, read as a 10+ it is 5, and both are nonzero -- the
    // count is unreadable, the zero-tests question is not. Pins that
    // `ambiguous` reports a genuinely undecidable verdict rather than
    // firing on every banner-less output that merely carries the token.
    const output = "WARNINGS!\nTests: 5, Assertions: 4, Warnings: 1.\n";
    expect(zeroTests(output)).toBe("not_zero");
    const parsed = phpunitDetector.parse({
      output,
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 4,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 1,
    });
    // No banner, so no version states that the count moved: the
    // fail-safe reading keeps it in `summary.warnings` and the detector
    // stays quiet.
    expect(parsed.warnings).toEqual([]);
  });

  it("no banner, and the two readings disagree about EXECUTED while agreeing about PASSED: still ambiguous, because the question is what ran, not what passed", () => {
    // SYNTHETIC (banner-less by construction, and PHPUnit would print
    // `FAILURES!` rather than `WARNINGS!` above this tally): one test,
    // counted BOTH as a warning and as a failure. Read as a PHPUnit 9,
    // the warning token takes the single test out of the budget, so
    // nothing executed and nothing passed; read as a 10+, the test ran
    // and its failure takes it, so one executed and still nothing
    // passed. The two readings therefore disagree about `executed` and
    // agree about `passed` -- a disagreement check written on `passed`
    // finds nothing ambiguous here and falls through to `"zero"`,
    // asserting that nothing ran about a run that, read as a 10+, ran
    // its one test and failed it.
    const output =
      "WARNINGS!\nTests: 1, Assertions: 0, Warnings: 1, Failures: 1.\n";
    expect(zeroTests(output)).toBe("ambiguous");
    const reason = phpunitZeroTestsVerdict(output).reason;
    expect(reason).toContain("`Warnings: 1`");
    expect(reason).toContain("leaving 0 executed");
    expect(reason).toContain("leaving 1");
    // The fail-safe summary printed beside the warning, and the reading
    // it carries, are named in the warning text itself (Summary.warnings
    // documents the same version dependence).
    expect(reason).toContain("carries the PHPUnit 9 reading");
    const parsed = phpunitDetector.parse({
      output,
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary).toEqual({
      passed: 0,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 1,
    });
  });
});

describe("verify: phpunit zero_tests_ambiguous warning (a banner-less green PHPUnit 11 run)", () => {
  it("a banner-less PHPUnit-11-shaped green tally gets the ambiguity warning and NO no_tests_executed claim", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const output = bannerlessGreenPhpunit11Tail();
    // Read as a PHPUnit 9 this run executed nothing; read as a PHPUnit
    // 10+ it ran and passed all 15. The output itself does not say
    // which, so claiming `no_tests_executed:` here would be a false
    // claim about a green run whose banner merely fell out of the kept
    // tail.
    expect(zeroTests(output)).toBe("ambiguous");
    const { fn } = makeStubExec({
      "npm run test --silent": { exitCode: 0, stdoutTail: output },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    // Still this detector's own output (the tally line selects it), so
    // the ambiguity is reported rather than silently falling to generic.
    expect(check.detector).toBe("phpunit");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      false,
    );
    const ambiguous = result.warnings.filter((w) =>
      w.includes("zero_tests_ambiguous:"),
    );
    expect(ambiguous).toHaveLength(1);
    expect(ambiguous[0]).toContain("test: zero_tests_ambiguous:");
    expect(ambiguous[0]).toContain("states no PHPUnit version banner");
    expect(ambiguous[0]).toContain("`Warnings: 15`");
    // The count the two readings disagree about is named on both sides,
    // so a reader can act on it without re-running anything.
    expect(ambiguous[0]).toContain("leaving 0 executed");
    expect(ambiguous[0]).toContain("leaving 15");
  });

  it("a genuinely zero-executed run whose version IS stated is error with the no_tests_executed claim and gets no ambiguity warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: readCaptured("phpunit-warnings"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    expect(result.checks[0].status).toBe("error");
    expect(result.checks[0].reason).toBe("no_tests_executed");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      true,
    );
    expect(
      result.warnings.some((w) => w.includes("zero_tests_ambiguous:")),
    ).toBe(false);
  });
});

describe("phpunitDetector: selection and banner-anchoring guards", () => {
  it("a non-phpunit detector selection with zero-test-looking output is still error: the rule reads the output, not the selected detector", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    // `phpunit-warnings.txt` genuinely reads as zero tests executed
    // (asserted below), but `phpunitDetector` is deliberately left out
    // of the detector pool here, so `selectDetector` falls to the
    // generic fallback instead (vitest's own detector does not match
    // this output either -- pinned elsewhere: "vitest, tsc, and eslint
    // detectors do not match phpunit captured output"). The zero-test
    // rule is not tied to the selected detector, so it still fires; the
    // phpunit-only `zero_tests_ambiguous:` warning (gated on the
    // `detector === phpunitDetector` selection) must not.
    const output = readCaptured("phpunit-warnings");
    expect(zeroTests(output)).toBe("zero");
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: output,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [vitestDetector],
    });
    const check = result.checks[0];
    // The zero-test rule reads the OUTPUT, not the selected detector: a
    // phpunit-shaped no-test run is `error` whichever detector parsed it.
    // The phpunit-only ambiguity warning is still gated on the phpunit
    // detector having been selected.
    expect(check.status).toBe("error");
    expect(check.reason).toBe("no_tests_executed");
    expect(check.detector).toBe("generic");
    expect(
      result.warnings.some((w) => w.includes("zero_tests_ambiguous:")),
    ).toBe(false);
  });

  it("the banner selects this detector only on its own whole line: indented, prefixed, or reduced to the credit line, it does not", () => {
    const banner = "PHPUnit 11.5.56 by Sebastian Bergmann and contributors.";
    const matches = (output: string): boolean =>
      phpunitDetector.matches({ output, command: "", exitCode: 0 });

    // Control: PHPUnit's own real banner, alone on its line, IS this
    // detector's output (it is the only shape an `exit()` mid-suite run
    // leaves behind).
    expect(matches(`${banner}\n`)).toBe(true);

    // The REAL banner text, indented by a log forwarder that pads every
    // line: the pattern is anchored at the line start itself (`^`), not
    // at the first non-space character (`^\s*`), so this is not read as
    // PHPUnit's own output.
    expect(
      matches(`some other tool's log\n  ${banner}\nmore log lines\n`),
    ).toBe(false);

    // The REAL banner text, prefixed by a CI line-tagger: anchored
    // (`/^PHPUnit`), not merely "contains PHPUnit ... contributors."
    // anywhere in the line.
    expect(matches(`[ci] ${banner}\n[ci] Runtime:       PHP 8.3.33\n`)).toBe(
      false,
    );

    // The credit line WITHOUT the version prefix, mid-sentence and
    // indented: a changelog or a release note quoting PHPUnit's credit
    // line is not a PHPUnit run, so the version prefix is load-bearing
    // and not decoration.
    expect(
      matches(
        "This changelog entry mentions PHPUnit's own credit line, by Sebastian Bergmann and contributors. in passing, but is not real phpunit output.\n",
      ),
    ).toBe(false);
    expect(
      matches(
        "some other tool's log\n  by Sebastian Bergmann and contributors.\nmore log lines\n",
      ),
    ).toBe(false);
    // The same credit line at the very start of its own UNINDENTED line,
    // which is what a pattern reduced to the credit line -- or one whose
    // version prefix merely became optional -- would happily match. The
    // two cases above cannot tell those apart, since neither of them
    // starts at a line boundary at all: measured, a mutant making the
    // version prefix optional survives the whole suite without this
    // one case.
    expect(matches("by Sebastian Bergmann and contributors.\n")).toBe(false);
  });

  it("phpunitDetector does not match the phpstan/phpcs captured output (pin: the three PHP detectors never shadow each other)", () => {
    for (const name of [
      "phpstan-clean",
      "phpstan-errors",
      "phpcs-clean",
      "phpcs-errors",
      "phpcs-two-files",
      "phpcs-warnings-only",
    ]) {
      expect(
        phpunitDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode: 1,
        }),
      ).toBe(false);
    }
  });
});

describe("phpunitDetector: exit-mid-suite front-truncation limit", () => {
  it("a banner-less exit-mid-suite tail (the banner itself truncated off the front) falls to the generic detector, with no no_tests_executed warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    // Stands in for a large suite whose `exit()` kill happens so far into
    // the run that even PHPUnit's own version banner (the very first
    // line it prints) has already been pushed out of exec.ts's kept tail
    // (60 lines / 6000 chars) by the time the process dies -- see
    // PHPUNIT_BANNER's own docblock on this limit. No banner, no marker,
    // no tally: none of this detector's `matches()` checks fire, so
    // selection falls to `generic` and the zero-tests reading is never
    // even consulted.
    const bannerlessTail = Array.from(
      { length: 5 },
      (_, i) => `.`.repeat(1) + ` progress line ${i}`,
    ).join("\n");
    expect(
      phpunitDetector.matches({
        output: bannerlessTail,
        command: "",
        exitCode: 0,
      }),
    ).toBe(false);
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: bannerlessTail,
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    expect(check.detector).toBe("generic");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      false,
    );
    expect(
      result.warnings.some((w) => w.includes("zero_tests_ambiguous:")),
    ).toBe(false);
  });
});

/** Every `phpunit-*` capture in `test/fixtures/captured/`, derived from
 * the directory itself rather than from a hand-kept list: a capture
 * added for a new shape joins the disjointness pins below by existing.
 * The hand-kept list this replaces named 19 captures and silently fell
 * behind every capture added after it. */
const CAPTURED_PHPUNIT_FIXTURES: readonly string[] = fs
  .readdirSync(CAPTURED_DIR)
  .filter((file) => file.startsWith("phpunit-") && file.endsWith(".txt"))
  .map((file) => file.slice(0, -".txt".length))
  .sort();

describe("phpunitDetector: every captured phpunit fixture is disjoint from the other detectors (list derived from the fixtures directory)", () => {
  it("the list is derived, not hand-kept: it covers more captures than the 19 the old array named, including the newest ones", () => {
    expect(CAPTURED_PHPUNIT_FIXTURES.length).toBeGreaterThan(19);
    expect(CAPTURED_PHPUNIT_FIXTURES).toContain("phpunit-no-results-green");
    expect(CAPTURED_PHPUNIT_FIXTURES).toContain("phpunit-no-results-red");
    expect(CAPTURED_PHPUNIT_FIXTURES).toContain(
      "phpunit-no-results-filter-miss",
    );
    expect(CAPTURED_PHPUNIT_FIXTURES).toContain("phpunit-list-tests");
    expect(CAPTURED_PHPUNIT_FIXTURES).toContain("phpunit-exit-mid-suite-9");
  });

  it("neither vitest, tsc, eslint, phpstan nor phpcs matches ANY captured phpunit output", () => {
    for (const name of CAPTURED_PHPUNIT_FIXTURES) {
      const input = { output: readCaptured(name), command: "", exitCode: 0 };
      for (const detector of [
        vitestDetector,
        tscDetector,
        eslintDetector,
        phpstanDetector,
        phpcsDetector,
      ]) {
        // Compared as a labelled string so a failure names the fixture
        // and the detector that shadowed it, not merely `true !== false`.
        expect(
          `${name} matched by ${detector.name}: ${detector.matches(input)}`,
        ).toBe(`${name} matched by ${detector.name}: false`);
      }
    }
  });

  it("selectDetector against DEFAULT_DETECTORS selects phpunit (never generic, never an ambiguous pair) for every captured phpunit output", () => {
    for (const name of CAPTURED_PHPUNIT_FIXTURES) {
      const selection = selectDetector(DEFAULT_DETECTORS, genericDetector, {
        output: readCaptured(name),
        command: "vendor/bin/phpunit",
        exitCode: 0,
      });
      expect(`${name}: ${selection.detector.name}`).toBe(`${name}: phpunit`);
      expect(selection.ambiguousCandidates).toBeUndefined();
    }
  });
});

/**
 * A line whose shape ANY reader would call a PHPUnit progress row on
 * sight -- something ending in the `N / M (P%)` counter, loosely -- but
 * matched with no requirement on what precedes it (`.*`, not
 * `PROGRESS_MARKER_CLASS`). Deliberately looser than
 * `PROGRESS_COUNTER_LINE` itself: this is the "does this look like a
 * row at all" question, so a fixture line it does not even match is not
 * this control's business.
 */
const LOOSE_COUNTER_LINE = /^.*\d+ \/ \d+ \(\s*\d+%\)\s*$/;

/**
 * Fixture-line pairs (keyed `"<fixture>:<exact line text>"`) where
 * `PROGRESS_COUNTER_LINE` deliberately does not match a
 * `LOOSE_COUNTER_LINE`-shaped line, each with a falsifiable reason a
 * reader can check against the fixture itself. Empty across every
 * capture measured here (`test/fixtures/captured/phpunit-*.txt`): no
 * real PHPUnit progress row measured so far needs the allowance, so an
 * entry landing here is a signal to look hard at whether the row shape
 * itself needs widening rather than a reason to allowlist and move on.
 */
const PROGRESS_COUNTER_LINE_ALLOWLIST: Record<string, string> = {};

/**
 * Every `LOOSE_COUNTER_LINE`-shaped line in `output` that
 * `PROGRESS_COUNTER_LINE` does not match and `allowlist` does not excuse
 * (keyed `"<fixtureName>:<line>"`), as a list of failure messages
 * (empty when the fixture is fully covered). Factored out of the
 * directory-driven test below so the synthetic allowlist-mechanism test
 * beneath it exercises the exact same check, not a second copy of it.
 *
 * Each line is passed through `stripAnsiSgr` before either check, the
 * same function `phpunitDetector.matches`/`.parse` and
 * `phpunitZeroTestsVerdict` apply to a `--colors=always` capture before
 * consulting `PROGRESS_COUNTER_LINE` themselves: this control proves the
 * pattern covers a REAL colorized progress row
 * (`phpunit-fail-colorized.txt`'s `.` + an escaped `F` ahead of the
 * counter) the same way it already covers every plain one, rather than
 * checking a pattern the production code never actually runs against
 * raw colorized bytes. A no-op for every uncoloured fixture (nothing to
 * strip), so this widens what the control proves without narrowing what
 * it already checked.
 */
function progressCounterLineGaps(
  fixtureName: string,
  output: string,
  allowlist: Readonly<Record<string, string>>,
): string[] {
  const gaps: string[] = [];
  for (const rawLine of output.split("\n")) {
    const line = stripAnsiSgr(rawLine);
    if (!LOOSE_COUNTER_LINE.test(line)) continue;
    if (PROGRESS_COUNTER_LINE.test(line)) continue;
    const key = `${fixtureName}:${line}`;
    if (Object.hasOwn(allowlist, key)) continue;
    gaps.push(
      `${fixtureName}: counter-shaped line not matched by PROGRESS_COUNTER_LINE and not allowlisted: ${JSON.stringify(line)}`,
    );
  }
  return gaps;
}

describe("phpunitDetector: PROGRESS_COUNTER_LINE positive control (every counter-shaped line across every captured phpunit fixture is covered)", () => {
  it("every LOOSE_COUNTER_LINE-shaped line in every captured phpunit fixture also matches PROGRESS_COUNTER_LINE, unless allowlisted", () => {
    // Directory-derived, reusing the same exhaustiveness-tested list the
    // disjointness pins above use, so a newly captured fixture is
    // covered automatically. With `D`/`N` dropped from the marker
    // alphabet, `phpunit-warnings-deprecations-notices-executed.txt`'s
    // `WDN ... 3 / 3 (100%)` row is LOOSE_COUNTER_LINE-shaped but not
    // PROGRESS_COUNTER_LINE-shaped, so this assertion fails: a capture
    // carrying a marker the alphabet does not know is caught here.
    const gaps: string[] = [];
    for (const name of CAPTURED_PHPUNIT_FIXTURES) {
      gaps.push(
        ...progressCounterLineGaps(
          name,
          readCaptured(name),
          PROGRESS_COUNTER_LINE_ALLOWLIST,
        ),
      );
    }
    expect(gaps).toEqual([]);
  });

  it("the allowlist mechanism itself is exercised: an un-allowlisted counter-shaped mismatch is reported, the same mismatch allowlisted is not (SYNTHETIC, proves progressCounterLineGaps cannot be silently neutralised)", () => {
    // A synthetic line shaped like a progress row (LOOSE_COUNTER_LINE
    // matches) but carrying a marker character PROGRESS_COUNTER_LINE's
    // class does not accept (a digit ahead of the counter, which no
    // real PHPUnit marker ever is): stands in for a future, genuinely
    // exceptional capture without waiting for one to exist.
    const output = "9WDN  3 / 3 (100%)";
    expect(LOOSE_COUNTER_LINE.test(output)).toBe(true);
    expect(PROGRESS_COUNTER_LINE.test(output)).toBe(false);
    expect(progressCounterLineGaps("synthetic-fixture", output, {})).toEqual([
      `synthetic-fixture: counter-shaped line not matched by PROGRESS_COUNTER_LINE and not allowlisted: ${JSON.stringify(output)}`,
    ]);
    expect(
      progressCounterLineGaps("synthetic-fixture", output, {
        "synthetic-fixture:9WDN  3 / 3 (100%)":
          "synthetic-only: a leading digit before the marker run is not a real PHPUnit shape, exercised here only to prove the allowlist itself is load-bearing",
      }),
    ).toEqual([]);
  });
});

describe("phpunitDetector: --colors=always output (real capture, escape-stripping residual)", () => {
  it("a colorized PASS run (OK line wrapped in one ESC...m pair): stripAnsiSgr reproduces its own --colors=never twin byte-for-byte, matches, and parses identically to it", () => {
    const colored = readCaptured("phpunit-pass-colorized");
    // The real `--colors=never` capture of the SAME throwaway project,
    // same session, same source files: a true twin, not merely another
    // green-run fixture (see test/fixtures/README.md).
    const twin = readCaptured("phpunit-pass-colorized-twin");
    expect(stripAnsiSgr(colored)).toBe(twin);
    expect(
      phpunitDetector.matches({ output: colored, command: "", exitCode: 0 }),
    ).toBe(true);
    const parsedColored = phpunitDetector.parse({
      output: colored,
      command: "",
      exitCode: 0,
    });
    const parsedTwin = phpunitDetector.parse({
      output: twin,
      command: "",
      exitCode: 0,
    });
    expect(parsedColored.summary).toEqual(parsedTwin.summary);
    expect(parsedColored.failures).toEqual(parsedTwin.failures);
    expect(phpunitZeroTestsVerdict(colored)).toEqual(
      phpunitZeroTestsVerdict(twin),
    );
  });

  it("a colorized FAIL run (FAILURES! marker, each tally segment, and the F progress marker each wrapped in their own ESC...m pair): stripAnsiSgr reproduces its own --colors=never twin byte-for-byte, matches, and parses identically to it", () => {
    const colored = readCaptured("phpunit-fail-colorized");
    const twin = readCaptured("phpunit-fail-colorized-twin");
    expect(stripAnsiSgr(colored)).toBe(twin);
    expect(
      phpunitDetector.matches({ output: colored, command: "", exitCode: 1 }),
    ).toBe(true);
    const parsedColored = phpunitDetector.parse({
      output: colored,
      command: "",
      exitCode: 1,
    });
    const parsedTwin = phpunitDetector.parse({
      output: twin,
      command: "",
      exitCode: 1,
    });
    expect(parsedColored.summary).toEqual(parsedTwin.summary);
    expect(parsedColored.failures).toEqual(parsedTwin.failures);
    expect(parsedColored.failures[0].name).toBe("CalcFailTest::testAddWrong");
    expect(phpunitZeroTestsVerdict(colored)).toEqual(
      phpunitZeroTestsVerdict(twin),
    );
  });

  it("a colorized MULTI-ROW run (70-case data provider, a mid-row non-`.` skip marker, exit 0): stripAnsiSgr reproduces its own --colors=never twin byte-for-byte, matches, and parses identically to it", () => {
    // `phpunit-multirow-colorized.txt`/`-twin.txt` (PHPUnit 9.6.36, real
    // capture): a 70-case `@dataProvider` run whose progress wraps onto
    // a second row (`65 / 70 ( 92%)` then `70 / 70 (100%)`) and whose
    // case 30 calls `markTestSkipped`, coloured `ESC[36;1mSESC[0m` mid
    // first row. Every other colorized capture here is a single-row,
    // two-test run, so without this pair the multi-row wrap was unpinned
    // (the closed-alphabet `PROGRESS_COUNTER_LINE` positive control below
    // exercises BOTH counter rows). Exit `0` either way (a skip is not a
    // failure).
    const colored = readCaptured("phpunit-multirow-colorized");
    const twin = readCaptured("phpunit-multirow-colorized-twin");
    expect(stripAnsiSgr(colored)).toBe(twin);
    // Structure first, so a re-capture wrapped at another width still
    // passes: more than one counter row, the last one complete.
    const counterRows = [
      ...twin.matchAll(new RegExp(PROGRESS_COUNTER_LINE.source, "gm")),
    ];
    expect(counterRows.length).toBeGreaterThan(1);
    expect(colored).toMatch(/70 \/ 70 \(100%\)/);
    expect(
      phpunitDetector.matches({ output: colored, command: "", exitCode: 0 }),
    ).toBe(true);
    const parsedColored = phpunitDetector.parse({
      output: colored,
      command: "",
      exitCode: 0,
    });
    const parsedTwin = phpunitDetector.parse({
      output: twin,
      command: "",
      exitCode: 0,
    });
    expect(parsedColored.summary).toEqual(parsedTwin.summary);
    expect(parsedColored.failures).toEqual(parsedTwin.failures);
    expect(parsedColored.summary).toEqual(
      expect.objectContaining({ passed: 69, skipped: 1, failed: 0 }),
    );
    expect(phpunitZeroTestsVerdict(colored)).toEqual(
      phpunitZeroTestsVerdict(twin),
    );
  });

  it("a BANNER-LESS colorized slice (the last four lines of phpunit-fail-colorized.txt: FAILURES! plus tally, no version banner) selects this detector only once stripAnsiSgr has run: the surviving mutant this pins", () => {
    // Measured: the `stripAnsiSgr` call at the top of
    // `phpunitDetector.matches` survives the suite above unaided,
    // because every captured colorized fixture also carries an
    // uncoloured version banner, which alone already selects this
    // detector (`PHPUNIT_BANNER`) regardless of whether the FAILURES!
    // marker/tally below it were ever stripped. Slicing the banner away
    // removes that second, unconditional signal, so this slice can only
    // select the detector by actually reading the coloured
    // `FAILURES!`/`Tests: ...` lines through `stripAnsiSgr` first.
    const full = readCaptured("phpunit-fail-colorized");
    const lines = full.split("\n");
    const sliceStart = lines.findIndex((line) =>
      line.includes("tests/CalcFailTest.php:15"),
    );
    expect(sliceStart).toBeGreaterThan(-1);
    const slice = lines.slice(sliceStart).join("\n");
    expect(slice).not.toContain("PHPUnit 9.6.36");
    expect(slice).toContain("FAILURES!");
    expect(slice).toContain("Tests: 2");
    expect(
      phpunitDetector.matches({ output: slice, command: "", exitCode: 1 }),
    ).toBe(true);
    // Without stripping, the anchored `^FAILURES!\s*$`/tally-head
    // patterns (`FAILURES_MARKER`/`TALLY_LINE` in
    // `src/verify/detectors/phpunit.ts`, mirrored here since they are
    // not exported) fail against the raw escaped bytes, and no banner
    // is left in this slice to fall back on: this is the mutant's own
    // outcome (`matches` mutated to skip `stripAnsiSgr`), reproduced
    // directly here rather than only through the probe run.
    expect(slice).toMatch(/\x1b\[[0-9;]*mFAILURES!\x1b\[[0-9;]*m/);
    expect(slice).not.toMatch(/^FAILURES!\s*$/m);
    expect(slice).not.toMatch(/^Tests: \d+, Assertions: \d+/m);
  });

  it("stripAnsiSgr is a no-op on already-plain output (every existing captured fixture is byte-identical before and after)", () => {
    for (const name of CAPTURED_PHPUNIT_FIXTURES) {
      if (name.endsWith("-colorized")) continue;
      const output = readCaptured(name);
      expect(stripAnsiSgr(output)).toBe(output);
    }
  });
});

describe("phpunitDetector: a suppressed result report is not a missing one (PHPUnit 10+ --no-results, tracker 3a0c5242)", () => {
  it("(i) a COMPLETED green `--no-results` run reads not_zero: its progress counter and post-run Time/Memory line are the completion evidence", () => {
    const output = readCaptured("phpunit-no-results-green");
    // Captured real (PHPUnit 11.5.56, exit 0, two tests that both ran
    // and passed): banner, `Runtime:`, `..  2 / 2 (100%)`, `Time:
    // 00:00.007, Memory: 8.00 MB`. No `OK (`, no marker, no tally --
    // `--no-results` suppresses the result report, not the run. Read as
    // a killed run (as this arm did before this change), `verify`
    // claims `no_tests_executed` about a green suite and `probe`
    // refuses every baseline of a project that runs PHPUnit this way.
    expect(output).toMatch(/^\.\.\s+2 \/ 2 \(100%\)$/m);
    expect(output).toContain("Time: 00:00.007, Memory: 8.00 MB");
    expect(output).not.toContain("OK (");
    expect(zeroTests(output)).toBe("not_zero");
  });

  it("(i) verify: the completed `--no-results` run stays pass with NO zero-tests warning of either kind", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: readCaptured("phpunit-no-results-green"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    expect(check.detector).toBe("phpunit");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      false,
    );
    expect(
      result.warnings.some((w) => w.includes("zero_tests_ambiguous:")),
    ).toBe(false);
    // The suppressed report leaves no tally to read, so the counts stay
    // at the same graceful all-zero convention `No tests executed!`
    // already uses: this fixture's own `2 / 2 (100%)` counter is
    // deliberately NOT turned into `passed: 2`, since the RED capture
    // below prints the very same counter (see `PROGRESS_COUNTER_LINE`).
    // It is instead reported as `attempted: 2`: tests PHPUnit reached,
    // never tests that passed.
    expect(check.summary).toEqual({
      passed: 0,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
      attempted: 2,
    });
  });

  it("(ii) `--no-results` plus a `--filter` that matches nothing reads ambiguous: banner and `Runtime:` alone, no completion evidence at all", () => {
    const output = readCaptured("phpunit-no-results-filter-miss");
    expect(output).toContain("Runtime:");
    expect(output).not.toMatch(/\d+ \/ \d+ \(/);
    expect(output).not.toContain("Time:");
    expect(zeroTests(output)).toBe("ambiguous");
    // Measured contrast: the SAME filter miss WITHOUT `--no-results`
    // prints PHPUnit's own `No tests executed!` line on both majors
    // (captured real as `phpunit-no-tests-executed.txt`), which is a
    // statement, not an absence, and reads `"zero"`.
    expect(zeroTests(readCaptured("phpunit-no-tests-executed"))).toBe("zero");
  });

  it("(ii) verify: `summary.attempted` is explicitly ABSENT (never present-but-undefined) for a phpunit output with no progress counter to read one from", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: readCaptured("phpunit-no-results-filter-miss"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.detector).toBe("phpunit");
    // `toHaveProperty`/`in` would pass for a key present with value
    // `undefined`; the field must be genuinely absent from the object
    // (see `Summary.attempted`'s own docblock: absent whenever no
    // counter is in the output either, not merely `undefined`).
    expect(Object.hasOwn(check.summary, "attempted")).toBe(false);
  });

  it("a suppressed-report run whose progress row carries PHPUnit 10/11's D/N (deprecation/notice) markers still reports `summary.attempted` (SYNTHETIC: composed from two real captures, since no `--no-results` run against a deprecation/notice-raising suite was captured and PHP/PHPUnit is not available locally to capture one)", async () => {
    // Composed, not invented: the banner/Runtime/Time frame is
    // `phpunit-no-results-green.txt` verbatim, with its own `..  2 / 2
    // (100%)` progress row swapped for
    // `phpunit-warnings-deprecations-notices-executed.txt`'s own real
    // `WDN ... 3 / 3 (100%)` row (a PHPUnit 11.5.56 capture, three
    // tests, one each raising a warning/deprecation/notice). Both
    // halves are real PHPUnit output; only their combination -- a
    // `--no-results` run against that particular suite -- was never
    // actually captured. Without `D`/`N` in the marker alphabet
    // `PROGRESS_COUNTER_LINE` does not match the `WDN` row, so
    // `progressCounterAttempted` returns `undefined` and this
    // suppressed-report run gets no `attempted` field, same as one with
    // no progress row in it at all.
    const green = readCaptured("phpunit-no-results-green");
    const wdnRow =
      "WDN                                                                 3 / 3 (100%)";
    const output = green.replace(/^\.\.\s+2 \/ 2 \(100%\)$/m, wdnRow);
    expect(output).not.toBe(green);
    expect(output).toContain(wdnRow);
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": { exitCode: 0, stdoutTail: output },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.detector).toBe("phpunit");
    expect(check.summary.attempted).toBe(3);
  });

  it("(iii) `--list-tests` reads ambiguous: documented over-caution, a listing never claimed to run anything", () => {
    const output = readCaptured("phpunit-list-tests");
    expect(output).toContain("Available tests:");
    expect(zeroTests(output)).toBe("ambiguous");
  });

  it("(iv) a RED `--no-results` run (exit 1) is status fail, so the pass-only zero-tests guard never fires", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const output = readCaptured("phpunit-no-results-red");
    // Captured real (PHPUnit 11.5.56, exit 1): the same counter and
    // Time/Memory shape as the green capture, with `.F` progress
    // characters -- which is exactly why the counter is read as
    // evidence of completion and never as a passed count.
    expect(output).toMatch(/^\.F\s+2 \/ 2 \(100%\)$/m);
    const { fn } = makeStubExec({
      "npm run test --silent": { exitCode: 1, stdoutTail: output },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("fail");
    expect(check.detector).toBe("phpunit");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      false,
    );
    expect(
      result.warnings.some((w) => w.includes("zero_tests_ambiguous:")),
    ).toBe(false);
    // Same `attempted: 2` as the green capture: the counter counts
    // tests PHPUnit reached, not tests that passed, so a RED run
    // reports the identical attempted count as its green twin.
    expect(check.summary.attempted).toBe(2);
  });

  it("(v) a colorized RED `--no-results` run reads the same `attempted` count as its `--colors=never` twin (real capture, PHPUnit 11.5.56): `summary.attempted` is the only reading a suppressed report leaves, and stripAnsiSgr is what keeps it readable under colour", () => {
    // `phpunit-no-results-red-colorized.txt`/`-twin.txt`: the same
    // `RedTwoTest` two-test class (one passing, one failing
    // `assertSame`) as `phpunit-no-results-red.txt` above, captured
    // with `--colors=always`/`--colors=never` in the same session (see
    // `test/fixtures/README.md`). Before this file's `stripAnsiSgr` fix,
    // the colorized capture's `.` + escaped `F` progress row failed
    // `PROGRESS_COUNTER_LINE` outright (the escape sequence sits ahead
    // of the counter), so `progressCounterAttempted` returned
    // `undefined` for the colorized capture while its twin still read
    // `attempted: 2` -- the exact regression the mutant below pins.
    const colored = readCaptured("phpunit-no-results-red-colorized");
    const twin = readCaptured("phpunit-no-results-red-colorized-twin");
    expect(stripAnsiSgr(colored)).toBe(twin);
    const parsedColored = phpunitDetector.parse({
      output: colored,
      command: "",
      exitCode: 1,
    });
    const parsedTwin = phpunitDetector.parse({
      output: twin,
      command: "",
      exitCode: 1,
    });
    expect(parsedColored.summary.attempted).toBe(2);
    expect(parsedColored.summary.attempted).toBe(parsedTwin.summary.attempted);
    // The one coloured shape whose zero-tests verdict turns on the counter
    // row alone: unstripped it would read differently from its twin.
    expect(phpunitZeroTestsVerdict(colored)).toEqual(
      phpunitZeroTestsVerdict(twin),
    );
  });

  it("(vii) `--no-results --no-progress` and `--no-output` print NOTHING at all, so the output is not phpunit's to read (generic selection, no phpunit claim)", async () => {
    // Measured (PHPUnit 11.5.56, exit 0, both flag combinations): zero
    // bytes on stdout and stderr. Constructed here as empty strings
    // rather than kept as zero-byte fixture files: a zero-byte file
    // pins nothing about which tool produced it, and an empty capture
    // carries no PHPUnit evidence whatsoever -- which is the point.
    for (const output of ["", "\n"]) {
      expect(
        phpunitDetector.matches({ output, command: "", exitCode: 0 }),
      ).toBe(false);
      const selection = selectDetector(DEFAULT_DETECTORS, genericDetector, {
        output,
        command: "vendor/bin/phpunit --no-results --no-progress",
        exitCode: 0,
      });
      expect(selection.detector.name).toBe("generic");
    }
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": { exitCode: 0, stdoutTail: "" },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    expect(result.checks[0].status).toBe("pass");
    expect(result.checks[0].detector).toBe("generic");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      false,
    );
    expect(
      result.warnings.some((w) => w.includes("zero_tests_ambiguous:")),
    ).toBe(false);
  });

  it("the post-run Time/Memory line alone is enough completion evidence (SYNTHETIC: banner plus Time, no counter)", () => {
    // SYNTHETIC, and labelled as such: no measured PHPUnit invocation
    // produces a Time/Memory line without a progress counter (both
    // print together at the end of a completed run, and
    // `--no-results --no-progress` prints neither because it prints
    // nothing at all). Its only job is to isolate the Time conjunct:
    // with that conjunct alone removed from the reading, this input
    // would be reported as an unreadable result.
    const output = [
      "PHPUnit 11.5.56 by Sebastian Bergmann and contributors.",
      "",
      "Runtime:       PHP 8.3.33",
      "",
      "Time: 00:00.007, Memory: 8.00 MB",
      "",
    ].join("\n");
    expect(output).not.toMatch(/\d+ \/ \d+ \(/);
    expect(zeroTests(output)).toBe("not_zero");
  });

  it("the progress counter alone is enough completion evidence, which is also this reading's second documented limit (SYNTHETIC: banner plus counter, no Time)", () => {
    // SYNTHETIC, and labelled as such: this is the shape a mid-suite
    // `exit()`/`die()` leaves once the suite is long enough to have
    // finished a whole progress ROW (PHPUnit prints the `N / M (P%)`
    // counter at the end of each row) before the kill. Reproducing it
    // for real needs a suite of more than 63 tests, so it is
    // constructed here instead, and the limit it pins is documented in
    // docs/non-js-test-runners.md: such a kill falls silent (`"not_zero"`)
    // rather than being reported as unreadable.
    const output = [
      "PHPUnit 11.5.56 by Sebastian Bergmann and contributors.",
      "",
      "Runtime:       PHP 8.3.33",
      "",
      `${".".repeat(63)}  63 / 200 ( 31%)`,
      "....",
    ].join("\n");
    expect(output).not.toContain("Time:");
    expect(zeroTests(output)).toBe("not_zero");
  });

  it("the banner conjunct is load-bearing: an output with no phpunit shape in it at all is never reported as an unreadable phpunit result", () => {
    // The unreadable-result reading is about PHPUnit's OWN output, and
    // the banner is the only thing that says the output is PHPUnit's at
    // all. Without that conjunct, ANY silent output -- a front-truncated
    // tail, another tool's log, an empty string -- would be reported as
    // a phpunit run whose result cannot be read.
    for (const output of [
      "some other tool said nothing useful\n",
      Array.from({ length: 5 }, (_, i) => `. progress line ${i}`).join("\n"),
      "",
    ]) {
      expect(zeroTests(output)).toBe("not_zero");
      expect(phpunitZeroTestsVerdict(output).reason).toContain(
        "no phpunit summary line",
      );
    }
  });
});

describe("phpunitDetector: unreadable-result tightening mutants, each pinned by its own isolated case", () => {
  it("the progress-counter anchor: a message line that merely ENDS in the N / M (P%) shape is not completion evidence (SYNTHETIC, closes a documented limit)", () => {
    // Banner present, no OK/marker/tally/`No tests executed!`, no
    // genuine progress row and no Time/Memory line -- structurally the
    // same unreadable shape as `phpunit-exit-mid-suite.txt` -- except
    // for one fatal-error line that happens to END in a counter-shaped
    // fraction. Before the row-start anchor, PROGRESS_COUNTER_LINE
    // matched this line too (it only required the digits/slash/percent
    // tail, anchored at `$` alone) and read the run as `"not_zero"`
    // instead of `"ambiguous"`, a false claim about a run PHPUnit never
    // actually finished reporting. The anchored pattern requires the
    // WHOLE line, from its start, to be nothing but progress-marker
    // characters ahead of the counter, which this message line is not.
    const output = [
      "PHPUnit 11.5.56 by Sebastian Bergmann and contributors.",
      "",
      "Runtime:       PHP 8.3.33",
      "",
      "Fatal error: Allowed memory size exhausted at 2 / 2 (100%)",
      "",
    ].join("\n");
    expect(output).toMatch(/\d+ \/ \d+ \(\s*\d+%\)\s*$/m);
    expect(zeroTests(output)).toBe("ambiguous");
  });

  it("the marker alphabet is closed: a word carrying a character outside it, ahead of the counter, is neither completion evidence nor an attempted source (SYNTHETIC)", () => {
    // A one-word line has no colon, digit or inner space to keep it out,
    // so only the closed marker alphabet does. With an open letter class
    // each of these lines reads a report-less output as "not_zero" and
    // the last one overrides the real row's attempted count.
    const banner = [
      "PHPUnit 11.5.56 by Sebastian Bergmann and contributors.",
      "",
      "Runtime:       PHP 8.3.33",
      "",
    ].join("\n");
    for (const line of [
      "Aborted 5 / 9 ( 55%)",
      "Error 3 / 3 (100%)",
      "Done. 12 / 12 (100%)",
      "PHP 1 / 1 (100%)",
      "progress 2 / 2 (100%)",
    ]) {
      expect(PROGRESS_COUNTER_LINE.test(line)).toBe(false);
      expect(zeroTests(`${banner}\n${line}\n`)).toBe("ambiguous");
    }
    const green = readCaptured("phpunit-no-results-green");
    const parsed = phpunitDetector.parse({
      output: `${green.replace(/\n*$/, "")}\nbatch 99 / 99 (100%)\n`,
      command: "vendor/bin/phpunit",
      exitCode: 0,
    });
    expect(parsed.summary.attempted).toBe(2);
    // The accepted residual, pinned so a change to it is a decision: a
    // word made only of marker letters is a real row by shape and
    // alphabet, so it matches. The pattern is not proof of origin.
    expect(PROGRESS_COUNTER_LINE.test("FEW 3 / 3 (100%)")).toBe(true);
  });

  it("the counter's padding is horizontal-only: a marker line and the counter line below it do not bleed together into one match across the line break (SYNTHETIC, pins the [ \\t]* fix)", () => {
    // A bare `\s*` padding matches a newline too, so under the `m` flag
    // a match starting on the marker line could swallow the line break
    // and read the marker line plus the counter line below it as ONE
    // combined row, even though the docblock, docs/non-js-test-runners.md
    // and CHANGELOG all describe this pattern as anchored to a single
    // whole line. A
    // boolean `.test()` alone cannot prove this either way here: the
    // counter line by itself, with zero leading marker characters, is
    // already a valid match on its own, so `.test()` on this input
    // returns `true` regardless of whether the padding is horizontal or
    // not. The actual matched TEXT is what tells the two apart, so this
    // pin checks that instead.
    const input = "....\n2 / 2 (100%)";
    const match = PROGRESS_COUNTER_LINE.exec(input);
    expect(match).not.toBeNull();
    // Confined to the counter's own line: never the marker line above it
    // pulled in across the `\n`.
    expect(match?.[0]).toBe("2 / 2 (100%)");
    expect(match?.[0]).not.toContain("\n");
    expect(match?.[1]).toBe("2");
  });

  it("the ERRORS! conjunct alone: present with no accompanying tally and no completion evidence, this run is NOT reported as an unreadable result", () => {
    // Isolates the `ERRORS_MARKER` check from `TALLY_LINE` (which a real
    // PHPUnit run always prints alongside a marker, see
    // `phpunitResultUnreadable`'s own docblock): a synthetic fixture
    // carrying `ERRORS!` alone is a deliberate completion signal a test
    // double can construct, not a sign PHPUnit was cut off. Falls
    // through to `deriveCounts`, which finds no tally either, so the
    // verdict is `"not_zero"` ("no phpunit summary line"), never
    // `"ambiguous"`. Mutating this one conjunct to `true` (so its
    // absence is no longer required) would misread this fixture as
    // ambiguous, since every other conjunct here is already satisfied.
    const output = [
      "PHPUnit 11.5.56 by Sebastian Bergmann and contributors.",
      "",
      "ERRORS!",
      "",
    ].join("\n");
    expect(output).toContain("ERRORS!");
    expect(output).not.toMatch(/Tests: \d+, Assertions: \d+/);
    expect(zeroTests(output)).toBe("not_zero");
  });

  it("the WARNINGS! conjunct alone: same isolation, present with no tally and no completion evidence stays NOT unreadable", () => {
    const output = [
      "PHPUnit 11.5.56 by Sebastian Bergmann and contributors.",
      "",
      "WARNINGS!",
      "",
    ].join("\n");
    expect(output).toContain("WARNINGS!");
    expect(output).not.toMatch(/Tests: \d+, Assertions: \d+/);
    expect(zeroTests(output)).toBe("not_zero");
  });

  it("the TALLY_LINE conjunct alone: a tally line with no marker and no completion evidence stays NOT unreadable", () => {
    // Defensive shape (a real PHPUnit run never prints a bare tally with
    // no marker ahead of it either), same isolation idiom as the two
    // marker-alone cases above: this time `deriveCounts` actually reads
    // a real (executed: 2) tally, so the verdict is the ordinary
    // `"not_zero"` an executed count produces, not the "no summary line"
    // reason the marker-alone cases hit.
    const output = [
      "PHPUnit 11.5.56 by Sebastian Bergmann and contributors.",
      "",
      "Tests: 2, Assertions: 2.",
      "",
    ].join("\n");
    expect(zeroTests(output)).toBe("not_zero");
    expect(phpunitZeroTestsVerdict(output).reason).not.toContain(
      "no phpunit summary line",
    );
  });

  it("TIME_MEMORY_LINE's `, Memory: ` half: a time-only line (no Memory:) is NOT completion evidence on its own (SYNTHETIC)", () => {
    // Contrast with the pre-existing "post-run Time/Memory line alone is
    // enough completion evidence" test just above, which carries BOTH
    // halves: PHPUnit never prints `Time:` without `Memory:` on the same
    // line in any real capture, but a test double that dropped the
    // second half must not be misread as the real shape either.
    const output = [
      "PHPUnit 11.5.56 by Sebastian Bergmann and contributors.",
      "",
      "Runtime:       PHP 8.3.33",
      "",
      "Time: 00:00.007",
      "",
    ].join("\n");
    expect(output).not.toContain("Memory:");
    expect(output).not.toMatch(/\d+ \/ \d+ \(/);
    expect(zeroTests(output)).toBe("ambiguous");
  });

  it("reverse disjointness: phpunitDetector.matches() is false for every captured fixture that is not one of phpunit's own", () => {
    // Directory-derived rather than a hand-typed list, so a new
    // non-phpunit fixture added later is checked automatically: every
    // captured `.txt` file NOT in `CAPTURED_PHPUNIT_FIXTURES` (the same
    // exhaustiveness-tested list the forward disjointness pins above
    // use, rather than a second, independently maintained `phpunit-`
    // prefix filter that could drift from it) must never be selected as
    // PHPUnit's own output, including the two other PHP tools captured
    // here (`phpcs-*`, `phpstan-*`), whose shapes share nothing with
    // `phpunitDetector`'s own OK/marker/tally/banner checks.
    const phpunitFixtureFiles = new Set(
      CAPTURED_PHPUNIT_FIXTURES.map((name) => `${name}.txt`),
    );
    const nonPhpunitFixtures = fs
      .readdirSync(CAPTURED_DIR)
      .filter(
        (name) => name.endsWith(".txt") && !phpunitFixtureFiles.has(name),
      );
    expect(nonPhpunitFixtures.length).toBeGreaterThan(0);
    for (const name of nonPhpunitFixtures) {
      const output = fs.readFileSync(path.join(CAPTURED_DIR, name), "utf8");
      expect(
        phpunitDetector.matches({ output, command: "", exitCode: 0 }),
      ).toBe(false);
    }
  });
});

describe("verify: a phpunit run that executed no test is error with a no_tests_executed warning", () => {
  it("a warnings-only phpunit run is status error with reason no_tests_executed and the warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: readCaptured("phpunit-warnings"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("error");
    expect(check.reason).toBe("no_tests_executed");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      true,
    );
  });

  it("an all-skipped phpunit run (exit 0) is also error with the warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: readCaptured("phpunit-all-skipped"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("error");
    expect(check.reason).toBe("no_tests_executed");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      true,
    );
  });

  it("an empty/filtered phpunit run (No tests executed!, exit 0) is also error with the warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: readCaptured("phpunit-no-tests-executed"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("error");
    expect(check.reason).toBe("no_tests_executed");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      true,
    );
  });

  it("a genuine green phpunit run (phpunit-pass.txt) does NOT get the warning", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 0,
        stdoutTail: readCaptured("phpunit-pass"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      false,
    );
  });

  it("a failing (non-zero exit) phpunit run never gets the pass-only downgrade or warning, even if its tally shows zero executed", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 1,
        stdoutTail: readCaptured("phpunit-warnings"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
    });
    const check = result.checks[0];
    expect(check.status).toBe("fail");
    expect(check.reason).toBeUndefined();
    // `phpunit-warnings.txt` (PHPUnit 9.6.36, plain `Warnings: 1`, not
    // executed under 9, its own banner stating that 9) genuinely reads
    // as zero executed tests, independent of exit code (asserted
    // below); only `status === "pass"` gates the warning, so a mutant
    // widening that condition to `true` would add the warning here even
    // though `status` is `fail`. A capture that executed a real test
    // would read `not_zero` and let the assertion below pass for the
    // wrong reason under that mutant.
    expect(zeroTests(readCaptured("phpunit-warnings"))).toBe("zero");
    expect(result.warnings.some((w) => w.includes("no_tests_executed:"))).toBe(
      false,
    );
  });

  it("the wording names the --pass-regex and the real exit code, never a claim of exit 0, when a predicate decided pass on a non-zero exit", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      "npm run test --silent": {
        exitCode: 7,
        stdoutTail: readCaptured("phpunit-warnings"),
      },
    });
    const result = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: [phpunitDetector],
      passRegexes: { test: compilePassRegex("Warnings: 1") },
    });
    const check = result.checks[0];
    // The predicate matched on exit 7, but its pass is not a proof: the
    // zero-test rule wins over `--pass-regex`.
    expect(check.status).toBe("error");
    expect(check.reason).toBe("no_tests_executed");
    expect(check.failures[0].message).toContain(
      "--pass-regex (Warnings: 1) decided pass on exit code 7 but the command ran no test (phpunit reported no executed test)",
    );
    expect(
      result.warnings.some((w) =>
        w.includes(
          "test: no_tests_executed: --pass-regex (Warnings: 1) decided pass on exit code 7 but the command ran no test (phpunit reported no executed test): phpunit's own tally line leaves zero executed tests once every not-executed category is taken out of its stated total",
        ),
      ),
    ).toBe(true);
    // The wording must not claim an exit code of 0, which is false here
    // (exit 7, matched only via --pass-regex).
    expect(result.warnings.some((w) => w.includes("exited 0"))).toBe(false);
  });
});

describe("phpstanDetector: captured real output", () => {
  it("matches a clean run and an errors run, not vitest/tsc/eslint/phpunit output", () => {
    expect(
      phpstanDetector.matches({
        output: readCaptured("phpstan-clean"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(true);
    expect(
      phpstanDetector.matches({
        output: readCaptured("phpstan-errors"),
        command: "",
        exitCode: 1,
      }),
    ).toBe(true);
    for (const name of [
      "vitest-pass",
      "tsc-errors",
      "eslint-errors",
      "phpunit-pass",
      "phpunit-fail",
      "phpcs-errors",
    ]) {
      expect(
        phpstanDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode: 1,
        }),
      ).toBe(false);
    }
  });

  it("parses a clean run as one pass, no failures", () => {
    const parsed = phpstanDetector.parse({
      output: readCaptured("phpstan-clean"),
      command: "vendor/bin/phpstan analyse",
      exitCode: 0,
    });
    expect(parsed.failures).toEqual([]);
    expect(parsed.summary).toEqual({
      passed: 1,
      failed: 0,
      skipped: 0,
      errors: 0,
      warnings: 0,
    });
  });

  it("parses an errors run: every table row, file from the table header, and the tool's own total", () => {
    const parsed = phpstanDetector.parse({
      output: readCaptured("phpstan-errors"),
      command: "vendor/bin/phpstan analyse",
      exitCode: 1,
    });
    expect(parsed.summary.errors).toBe(2);
    expect(parsed.failures).toHaveLength(2);
    expect(parsed.failures[0].file).toBe("Bad.php");
    expect(parsed.failures[0].line).toBe(7);
    expect(parsed.failures[0].message).toContain("should return int");
    expect(parsed.failures[1].line).toBe(12);
    expect(parsed.failures[1].message).toContain("Undefined variable");
  });

  it("selectDetector against DEFAULT_DETECTORS: a real phpstan fixture selects phpstan (pin: deleting phpstanDetector from the array must fail this, not tsc)", () => {
    const selection = selectDetector(DEFAULT_DETECTORS, genericDetector, {
      output: readCaptured("phpstan-errors"),
      command: "vendor/bin/phpstan analyse",
      exitCode: 1,
    });
    expect(selection.detector.name).toBe("phpstan");
  });
});

describe("phpcsDetector: captured real output", () => {
  it("matches an errors run, not the clean (empty) case, and not vitest/tsc/eslint/phpunit/phpstan output", () => {
    expect(
      phpcsDetector.matches({
        output: readCaptured("phpcs-errors"),
        command: "",
        exitCode: 2,
      }),
    ).toBe(true);
    expect(
      phpcsDetector.matches({
        output: readCaptured("phpcs-clean"),
        command: "",
        exitCode: 0,
      }),
    ).toBe(false);
    for (const name of [
      "vitest-pass",
      "tsc-errors",
      "eslint-errors",
      "phpunit-pass",
      "phpunit-fail",
      "phpstan-errors",
    ]) {
      expect(
        phpcsDetector.matches({
          output: readCaptured(name),
          command: "",
          exitCode: 1,
        }),
      ).toBe(false);
    }
  });

  it("parses an errors run: every ERROR row, file from the FILE header, and the tool's own total (exact count, not merely > 0)", () => {
    const parsed = phpcsDetector.parse({
      output: readCaptured("phpcs-errors"),
      command: "vendor/bin/phpcs --standard=PSR12",
      exitCode: 2,
    });
    expect(parsed.summary.errors).toBe(12);
    expect(parsed.failures).toHaveLength(12);
    expect(parsed.summary.warnings).toBe(0);
    expect(parsed.failures[0].file).toBe("phpcs-errors/Bad.php");
    expect(parsed.failures[0].line).toBe(1);
    expect(parsed.failures[0].message).toContain(
      "Header blocks must be separated",
    );
  });

  it("parses a warnings-only run: 0 errors, the tool's own warning total, no rows in failures (WARNING rows excluded)", () => {
    const parsed = phpcsDetector.parse({
      output: readCaptured("phpcs-warnings-only"),
      command: "vendor/bin/phpcs --standard=PSR12",
      exitCode: 1,
    });
    expect(parsed.summary.errors).toBe(0);
    expect(parsed.summary.warnings).toBe(2);
    expect(parsed.failures).toEqual([]);
  });

  it("matches and parses a warnings-only run (exit 1: PHPCS's own measured mapping is 0 clean, 1 warnings-only, 2 errors, 3 processing error)", () => {
    expect(
      phpcsDetector.matches({
        output: readCaptured("phpcs-warnings-only"),
        command: "",
        exitCode: 1,
      }),
    ).toBe(true);
  });

  it("parses a two-file run: sums every file's own FOUND block instead of reading only the first (round-1 review fixture: 8+8, not 8)", () => {
    const parsed = phpcsDetector.parse({
      output: readCaptured("phpcs-two-files"),
      command: "vendor/bin/phpcs --standard=PSR12",
      exitCode: 2,
    });
    expect(parsed.summary.errors).toBe(16);
    expect(parsed.failures).toHaveLength(16);
    // Both files' findings are present, not only the first block's.
    expect(
      parsed.failures.some((f) => f.file === "phpcs-two-files/FileA.php"),
    ).toBe(true);
    expect(
      parsed.failures.some((f) => f.file === "phpcs-two-files/FileB.php"),
    ).toBe(true);
  });

  it("selectDetector against DEFAULT_DETECTORS: a real phpcs fixture selects phpcs (pin: deleting phpcsDetector from the array must fail this)", () => {
    const selection = selectDetector(DEFAULT_DETECTORS, genericDetector, {
      output: readCaptured("phpcs-errors"),
      command: "vendor/bin/phpcs --standard=PSR12",
      exitCode: 2,
    });
    expect(selection.detector.name).toBe("phpcs");
  });
});

/** Writes a repo defaults file (`.agent-primitives.json`) into `dir`.
 * `value` is a string when the exact JSON text matters (a `__proto__` key,
 * which an object literal never produces as an own key) and an object
 * otherwise. */
function writeDefaultsFile(dir: string, value: unknown): void {
  fs.writeFileSync(
    path.join(dir, DEFAULTS_FILE_NAME),
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

describe("verify: repo preset (.agent-primitives.json verify.checks)", () => {
  it("with no -c, the preset list runs in the file's own order, every check resolved from its preset script (the built-in list does NOT run)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { compile: "b", "test:ci": "te" });
    writeDefaultsFile(cwd, {
      verify: { checks: { build: "compile", test: "test:ci" } },
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, execFn: fn });
    expect(result.checks.map((c) => c.name)).toEqual(["build", "test"]);
    expect(calls).toEqual([
      "npm run compile --silent",
      "npm run test:ci --silent",
    ]);
    expect(result.checks.map((c) => c.source)).toEqual(["preset", "preset"]);
  });

  it("with no -c and no preset at all, the built-in list still runs and reports source script/none", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { build: "b" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec();
    const result = await verify({ cwd, logDir, execFn: fn });
    expect(result.checks.map((c) => c.name)).toEqual(DEFAULT_CHECKS);
    expect(result.checks.map((c) => c.source)).toEqual([
      "script",
      "none",
      "none",
      "none",
    ]);
  });

  it("a defaults file that carries link but no verify key leaves the built-in list untouched", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {
      build: "b",
      typecheck: "t",
      lint: "l",
      test: "te",
    });
    writeDefaultsFile(cwd, { link: ["vendor"] });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, execFn: fn });
    expect(result.checks.map((c) => c.name)).toEqual(DEFAULT_CHECKS);
    expect(result.checks.map((c) => c.source)).toEqual([
      "script",
      "script",
      "script",
      "script",
    ]);
    expect(calls).toEqual([
      "npm run build --silent",
      "npm run typecheck --silent",
      "npm run lint --silent",
      "npm run test --silent",
    ]);
  });

  it("-c alone is unchanged: source script for a package.json script, exec for an -x command", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "vitest run" });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const byScript = await verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
    });
    expect(byScript.checks[0].source).toBe("script");
    const byExec = await verify({
      cwd,
      logDir,
      checks: ["extra"],
      overrides: { extra: "echo hi" },
      execFn: fn,
    });
    expect(byExec.checks[0].source).toBe("exec");
    expect(calls).toEqual(["npm run test --silent", "echo hi"]);
  });

  it("file + -c: the -c order selects from the union of the preset names and the built-ins (preset script, preset script, then the built-in's own script)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {
      compile: "b",
      "test:ci": "te",
      typecheck: "t",
    });
    writeDefaultsFile(cwd, {
      verify: { checks: { build: "compile", test: "test:ci" } },
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["test", "build", "typecheck"],
      execFn: fn,
    });
    expect(result.checks.map((c) => c.name)).toEqual([
      "test",
      "build",
      "typecheck",
    ]);
    expect(calls).toEqual([
      "npm run test:ci --silent",
      "npm run compile --silent",
      "npm run typecheck --silent",
    ]);
    expect(result.checks.map((c) => c.source)).toEqual([
      "preset",
      "preset",
      "script",
    ]);
  });

  it("file + -c + -x: the -x command wins over the preset for that check, the other listed preset entries still run", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { compile: "b", "test:ci": "te" });
    writeDefaultsFile(cwd, {
      verify: { checks: { build: "compile", test: "test:ci" } },
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["build", "test"],
      overrides: { test: "echo overridden" },
      execFn: fn,
    });
    expect(calls).toEqual(["npm run compile --silent", "echo overridden"]);
    expect(result.checks.map((c) => c.source)).toEqual(["preset", "exec"]);
  });

  it("--repeat keeps each check's own source on the merged row and on the full row", async () => {
    // `mergeRuns` builds the merged row from the last run's result, which is
    // what carries `source` through; a merge that rebuilt the row without it
    // (or stamped one value on every check) would report `none` or a single
    // origin for a preset script and a `-x` command alike. The hint comes
    // from the run list, not from a run, so three runs must not repeat it.
    const cwd = makeTmpDir();
    writePackageJson(cwd, { compile: "b", "test:ci": "te" });
    writeDefaultsFile(cwd, {
      verify: { checks: { build: "compile", test: "test:ci" } },
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["build", "test"],
      overrides: { test: "echo overridden" },
      execFn: fn,
      repeat: 3,
    });
    expect(calls).toEqual([
      "npm run compile --silent",
      "npm run compile --silent",
      "npm run compile --silent",
      "echo overridden",
      "echo overridden",
      "echo overridden",
    ]);
    expect(result.checks.map((c) => c.runs)).toEqual([3, 3]);
    expect(result.checks.map((c) => c.source)).toEqual(["preset", "exec"]);
    expect(result.fullChecks?.map((c) => c.source)).toEqual(["preset", "exec"]);
    expect(result.warnings.filter((w) => w.startsWith("hint:"))).toEqual([]);
  });

  it("file + -x with no -c: only the -x check runs, the preset list does not run beside it and no hint is given", async () => {
    // `order: ["test"]` would make the preset run list "test,build"; none
    // of it runs when an explicit check is given without -c.
    const cwd = makeTmpDir();
    writePackageJson(cwd, { compile: "b", t: "te" });
    writeDefaultsFile(cwd, {
      verify: { checks: { build: "compile", test: "t" }, order: ["test"] },
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      overrides: { lint: "echo L" },
      execFn: fn,
    });
    expect(result.warnings).toEqual([]);
    expect(result.checks.map((c) => c.name)).toEqual(["lint"]);
    expect(calls).toEqual(["echo L"]);
  });

  it("file + --argv with no -c: only the argv check runs", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { compile: "b", t: "te" });
    writeDefaultsFile(cwd, {
      verify: { checks: { build: "compile", test: "t" } },
    });
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir: makeTmpDir(),
      argvChecks: { a: ["echo", "x"] },
      execFn: fn,
    });
    expect(result.checks.map((c) => c.name)).toEqual(["a"]);
    expect(calls).toEqual(["echo x"]);
  });

  it("file + -c + -x: -c gives the order, the preset gives the script, -x still wins where it speaks", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { compile: "b", "test:ci": "te" });
    writeDefaultsFile(cwd, {
      verify: { checks: { build: "compile", test: "test:ci" } },
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["test", "build"],
      overrides: { build: "echo explicit" },
      execFn: fn,
    });
    expect(calls).toEqual(["npm run test:ci --silent", "echo explicit"]);
    expect(result.checks.map((c) => c.source)).toEqual(["preset", "exec"]);
  });

  it("an implicit -x from a command -c item reports source exec even when a preset exists", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { compile: "b" });
    writeDefaultsFile(cwd, { verify: { checks: { build: "compile" } } });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["build", "npm run lint"],
      execFn: fn,
    });
    expect(calls).toEqual(["npm run compile --silent", "npm run lint"]);
    expect(result.checks.map((c) => c.source)).toEqual(["preset", "exec"]);
  });

  it("a preset entry whose script package.json has no is no_script, and the warning names the preset entry", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "te" });
    writeDefaultsFile(cwd, {
      verify: { checks: { lint: "eslint:strict", test: "test" } },
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({
      cwd,
      logDir,
      checks: ["lint", "test"],
      execFn: fn,
    });
    expect(calls).toEqual(["npm run test --silent"]);
    expect(result.checks[0]).toMatchObject({
      name: "lint",
      source: "preset",
      status: "skipped",
      reason: "no_script",
    });
    expect(result.warnings).toContain(
      'lint: no_script: the repo preset maps this check to the npm script "eslint:strict", which package.json does not define, and no -x override was given',
    );
  });

  it("a preset entry in a directory with no package.json at all is no_script too, naming the preset entry", async () => {
    const cwd = makeTmpDir();
    writeDefaultsFile(cwd, { verify: { checks: { build: "compile" } } });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, execFn: fn });
    expect(calls).toEqual([]);
    expect(result.checks[0].source).toBe("preset");
    expect(result.reason).toBe("nothing_verified");
    expect(
      result.warnings.some((w) => w.includes('npm script "compile"')),
    ).toBe(true);
  });

  it("a preset entry never falls back to the script of the check's own name: its own script missing is no_script", async () => {
    const cwd = makeTmpDir();
    // `build` exists as a script, but the preset sends the check to
    // `compile`, which does not: the preset's claim on the name stands.
    writePackageJson(cwd, { build: "b" });
    writeDefaultsFile(cwd, { verify: { checks: { build: "compile" } } });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, execFn: fn });
    expect(calls).toEqual([]);
    expect(result.checks[0]).toMatchObject({
      name: "build",
      source: "preset",
      status: "skipped",
      reason: "no_script",
    });
    expect(
      result.warnings.some((w) => w.includes('npm script "compile"')),
    ).toBe(true);
  });

  it("order lists its names first and the remaining preset keys follow in the file's own order", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { a: "1", b: "2", c: "3", d: "4" });
    writeDefaultsFile(cwd, {
      verify: {
        checks: { a: "a", b: "b", c: "c", d: "d" },
        order: ["c", "a"],
      },
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, execFn: fn });
    expect(result.checks.map((c) => c.name)).toEqual(["c", "a", "b", "d"]);
    expect(calls).toEqual([
      "npm run c --silent",
      "npm run a --silent",
      "npm run b --silent",
      "npm run d --silent",
    ]);
  });

  it("an empty checks object is refused as empty_preset before anything runs", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { build: "b" });
    writeDefaultsFile(cwd, { verify: { checks: {} } });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const err = await verify({ cwd, logDir, execFn: fn }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(VerifyUsageError);
    expect((err as VerifyUsageError).reason).toBe("empty_preset");
    expect((err as Error).message).toContain('"verify.checks" is empty');
    expect(calls).toEqual([]);
  });

  const refusedPresets: [string, string, string][] = [
    [
      "a value carrying a shell metacharacter",
      '{"verify":{"checks":{"build":"npm run build; rm -rf /"}}}',
      'value for "build" must match',
    ],
    [
      "a value that starts with a dash",
      '{"verify":{"checks":{"build":"--workspaces"}}}',
      "must start with a letter or a digit",
    ],
    [
      "an integer-like key",
      '{"verify":{"checks":{"1":"build"}}}',
      'key "1" looks like an integer',
    ],
    [
      "a __proto__ key",
      '{"verify":{"checks":{"__proto__":"build"}}}',
      'key "__proto__" is refused',
    ],
    ["a non-object verify", '{"verify":"build"}', '"verify" must be an object'],
    [
      "a non-string value",
      '{"verify":{"checks":{"build":3}}}',
      'value for "build" must be a string',
    ],
    [
      "an order that is not an array",
      '{"verify":{"checks":{"build":"b"},"order":"build"}}',
      '"verify.order" must be an array',
    ],
    [
      "an order entry naming no preset check",
      '{"verify":{"checks":{"build":"b"},"order":["nope"]}}',
      'entry "nope" is not one of',
    ],
    [
      "an order entry listed twice",
      '{"verify":{"checks":{"build":"b"},"order":["build","build"]}}',
      'lists "build" more than once',
    ],
    [
      "a link invalid alongside a valid verify",
      '{"link":"vendor","verify":{"checks":{"build":"b"}}}',
      '"link" must be an array of strings',
    ],
  ];

  it.each(refusedPresets)(
    "refuses %s as defaults_file_invalid naming the key, before any check runs",
    async (_label, json, messagePart) => {
      const cwd = makeTmpDir();
      writePackageJson(cwd, { build: "b" });
      writeDefaultsFile(cwd, json);
      const logDir = makeTmpDir();
      const { fn, calls } = makeStubExec();
      const err = await verify({ cwd, logDir, execFn: fn }).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(VerifyUsageError);
      expect((err as VerifyUsageError).reason).toBe("defaults_file_invalid");
      expect((err as Error).message).toContain(messagePart);
      expect(calls).toEqual([]);
    },
  );

  it("refuses a defaults file over the size cap as defaults_file_not_readable (the loader's own cap, shared with probe)", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { build: "b" });
    writeDefaultsFile(cwd, {
      link: ["x".repeat(DEFAULTS_FILE_MAX_BYTES + 1)],
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const err = await verify({ cwd, logDir, execFn: fn }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(VerifyUsageError);
    expect((err as VerifyUsageError).reason).toBe("defaults_file_not_readable");
    expect((err as Error).message).toContain("cap");
    expect(calls).toEqual([]);
  });

  it("an invalid check name is a VerifyUsageError whose reason is usage_error", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, {});
    const logDir = makeTmpDir();
    const { fn } = makeStubExec();
    const err = await verify({
      cwd,
      logDir,
      checks: [],
      overrides: { "bad name": "echo hi" },
      execFn: fn,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VerifyUsageError);
    expect((err as VerifyUsageError).reason).toBe("usage_error");
  });

  it("a valid verify alongside a valid link reads both: the link list stays probe's and the preset still runs", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { compile: "b" });
    writeDefaultsFile(cwd, {
      link: ["vendor"],
      verify: { checks: { build: "compile" } },
    });
    const logDir = makeTmpDir();
    const { fn, calls } = makeStubExec();
    const result = await verify({ cwd, logDir, execFn: fn });
    expect(calls).toEqual(["npm run compile --silent"]);
    expect(result.status).toBe("pass");
  });

  it("an exec failure on a preset check still reports that check's source", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { compile: "b" });
    writeDefaultsFile(cwd, { verify: { checks: { build: "compile" } } });
    const logDir = makeTmpDir();
    const failingExec: ExecLike = async () => {
      throw new Error("simulated exec failure");
    };
    const result = await verify({ cwd, logDir, execFn: failingExec });
    expect(result.checks[0]).toMatchObject({
      name: "build",
      source: "preset",
      status: "error",
    });
  });

  it("an aborted run reports the aborted preset check with its source, and stops there", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { compile: "b", "test:ci": "te" });
    writeDefaultsFile(cwd, {
      verify: { checks: { build: "compile", test: "test:ci" } },
    });
    const logDir = makeTmpDir();
    const calls: string[] = [];
    const execFn: ExecLike = async (cmd, options) => {
      calls.push(cmd);
      const aborted = calls.length === 1;
      return {
        exitCode: aborted ? null : 0,
        durationMs: 1,
        stdoutTail: "",
        stderrTail: "",
        logPath: path.join(options.logDir, "stub.log"),
        timedOut: false,
        aborted,
        logWriteFailed: false,
        outputMayBeIncomplete: false,
        stdioClosed: true,
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    };
    const result = await verify({ cwd, logDir, execFn });
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({
      name: "build",
      source: "preset",
      status: "error",
    });
    expect(result.reason).toBe("aborted");
  });
});

describe("verify: a check that exited 0 but ran no test is error, never pass", () => {
  const COMMAND = "npm run test --silent";

  /** One `test` check whose command exits `exitCode` with `stdoutTail`,
   * optionally under a `--pass-regex`; returns the whole verify result. */
  async function runTestCheck(
    stdoutTail: string,
    options: { exitCode?: number; passRegex?: string } = {},
  ) {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "run-tests" });
    const logDir = makeTmpDir();
    const { fn } = makeStubExec({
      [COMMAND]: { exitCode: options.exitCode ?? 0, stdoutTail },
    });
    return verify({
      cwd,
      logDir,
      checks: ["test"],
      execFn: fn,
      detectors: DEFAULT_DETECTORS,
      ...(options.passRegex === undefined
        ? {}
        : { passRegexes: { test: compilePassRegex(options.passRegex) } }),
    });
  }

  const VITEST_SELECTOR_MISS =
    " Test Files  1 skipped (1)\n      Tests  7 skipped (7)\n";
  const VITEST_NO_TEST_FILES =
    "\n RUN  v4.1.12 /project\n\nNo test files found, exiting with code 0\n\ninclude: **/*.{test,spec}.?(c|m)[jt]s?(x)\n";

  /** The shared contract of a downgraded check: status error, the
   * machine-readable reason, a failure naming the cause, errors >= 1. */
  function expectNoTestsError(
    result: Awaited<ReturnType<typeof runTestCheck>>,
  ): void {
    const check = result.checks[0];
    expect(check.status).toBe("error");
    expect(check.reason).toBe("no_tests_executed");
    expect(check.summary.errors).toBeGreaterThanOrEqual(1);
    expect(check.failures.length).toBeGreaterThanOrEqual(1);
    expect(check.failures[0].message).toContain("exited 0 but ran no test");
    expect(result.status).toBe("error");
    expect(
      result.warnings.some((w) => w.startsWith("test: no_tests_executed:")),
    ).toBe(true);
  }

  // Truth table row 1.
  it("row 1: exit 0, vitest all skipped, no pass-regex -> error / no_tests_executed", async () => {
    expectNoTestsError(await runTestCheck(VITEST_SELECTOR_MISS));
  });

  it("row 1 (captured): the captured all-skipped vitest output is the same verdict", async () => {
    const result = await runTestCheck(readCaptured("vitest-all-skipped"));
    expectNoTestsError(result);
    expect(result.checks[0].detector).toBe("vitest");
  });

  // Row 2: vitest exits 0 for "No test files found" only under
  // `--passWithNoTests` (measured), so the row is applicable.
  it("row 2: exit 0, vitest 'No test files found, exiting with code 0' -> error", async () => {
    expectNoTestsError(await runTestCheck(VITEST_NO_TEST_FILES));
  });

  // Row 3.
  it("row 3: exit 0, vitest with 1 passed and 6 skipped -> pass, no reason", async () => {
    const result = await runTestCheck(
      " Test Files  1 passed (1)\n      Tests  1 passed | 6 skipped (7)\n",
    );
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    expect(check.reason).toBeUndefined();
    expect(result.status).toBe("pass");
  });

  // Row 4: one test per runner.
  for (const [label, output] of [
    ["node:test", "ℹ tests 0\nℹ pass 0\nℹ fail 0\n"],
    ["pytest (all skipped)", readCaptured("pytest-skipped-only")],
    ["go ([no tests to run])", readCaptured("go-test-no-tests-to-run")],
    ["phpunit (all skipped)", readCaptured("phpunit-all-skipped")],
  ] as const) {
    it(`row 4: exit 0, ${label} zero-test output -> error / no_tests_executed`, async () => {
      expectNoTestsError(await runTestCheck(output));
    });
  }

  // Row 5: the rule only ever downgrades a pass.
  it("row 5: exit 1, vitest all skipped -> fail, unchanged", async () => {
    const result = await runTestCheck(VITEST_SELECTOR_MISS, { exitCode: 1 });
    const check = result.checks[0];
    expect(check.status).toBe("fail");
    expect(check.reason).toBeUndefined();
    expect(check.failures[0].message).toContain("exit code 1");
    expect(result.warnings.some((w) => w.includes("no_tests_executed"))).toBe(
      false,
    );
  });

  // Row 6: precedence of the zero-test rule over --pass-regex.
  it("row 6: exit 0, vitest all skipped, a matching pass-regex -> error (the regex never turns a no-test run into pass)", async () => {
    const result = await runTestCheck(VITEST_SELECTOR_MISS, {
      passRegex: "skipped",
    });
    expectNoTestsError(result);
    expect(result.checks[0].passRegex).toBe("skipped");
  });

  it("row 6b: exit 1 with a matching pass-regex (a predicate-decided pass) and no test run -> error too, naming the exit code", async () => {
    const result = await runTestCheck(VITEST_SELECTOR_MISS, {
      exitCode: 1,
      passRegex: "skipped",
    });
    const check = result.checks[0];
    expect(check.status).toBe("error");
    expect(check.reason).toBe("no_tests_executed");
    expect(check.failures[0].message).toContain("ran no test");
    expect(check.failures[0].message).toContain("exit code 1");
  });

  it("row 6c: exit 0, vitest all skipped, a pass-regex that does NOT match -> fail (the predicate's own verdict, untouched)", async () => {
    const result = await runTestCheck(VITEST_SELECTOR_MISS, {
      passRegex: "everything is fine",
    });
    const check = result.checks[0];
    expect(check.status).toBe("fail");
    expect(check.reason).toBeUndefined();
  });

  // Row 7: output that is not a recognised test summary keeps today's pass.
  for (const [label, output] of [
    ["generic output", "all good, 0 issues\n"],
    ["empty output", ""],
    ["eslint warnings only", readCaptured("eslint-warnings")],
  ] as const) {
    it(`row 7: exit 0, ${label} with no test summary -> pass (unchanged)`, async () => {
      const result = await runTestCheck(output);
      expect(result.checks[0].status).toBe("pass");
      expect(result.checks[0].reason).toBeUndefined();
      expect(result.warnings.some((w) => w.includes("no_tests_executed"))).toBe(
        false,
      );
    });
  }

  // Row 8: phpunit's warning-only behaviour is replaced.
  it("row 8: exit 0, phpunit 'No tests executed!' -> error (was pass plus a warning)", async () => {
    const result = await runTestCheck(
      readCaptured("phpunit-no-tests-executed"),
    );
    expectNoTestsError(result);
    expect(result.checks[0].detector).toBe("phpunit");
  });

  it("row 8b: an ambiguous phpunit reading (exit()/die() mid-suite) stays a pass with the zero_tests_ambiguous warning, because nothing in the output states that no test ran", async () => {
    const result = await runTestCheck(readCaptured("phpunit-exit-mid-suite"));
    const check = result.checks[0];
    expect(check.status).toBe("pass");
    expect(check.reason).toBeUndefined();
    expect(
      result.warnings.some((w) => w.includes("zero_tests_ambiguous:")),
    ).toBe(true);
    expect(
      result.warnings.some((w) => w.includes("test: no_tests_executed:")),
    ).toBe(false);
  });

  it("the failure text names the cause and carries the output tail; the failures invariant holds", async () => {
    const check = (await runTestCheck(VITEST_SELECTOR_MISS)).checks[0];
    expect(check.failures).toHaveLength(1);
    expect(check.failures[0].name).toBe("test");
    expect(check.failures[0].message).toBe(
      "the command exited 0 but ran no test (vitest reported no executed test): Test Files  1 skipped (1)\n      Tests  7 skipped (7)",
    );
    expect(check.summary.errors).toBe(1);
  });

  it("a repeated check where one run ran no test reports error with the reason", async () => {
    const cwd = makeTmpDir();
    writePackageJson(cwd, { test: "run-tests" });
    const outputs = [
      " Test Files  1 passed (1)\n      Tests  2 passed (2)\n",
      VITEST_SELECTOR_MISS,
    ];
    let call = 0;
    const execFn: ExecLike = async (_cmd, options) => ({
      exitCode: 0,
      durationMs: 1,
      stdoutTail: outputs[call++] ?? "",
      stderrTail: "",
      logPath: path.join(options.logDir, "stub.log"),
      timedOut: false,
      aborted: false,
      logWriteFailed: false,
      outputMayBeIncomplete: false,
      stdioClosed: true,
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    const result = await verify({
      cwd,
      logDir: makeTmpDir(),
      checks: ["test"],
      repeat: 2,
      execFn,
      detectors: DEFAULT_DETECTORS,
    });
    const check = result.checks[0];
    expect(check.status).toBe("error");
    expect(check.reason).toBe("no_tests_executed");
    expect(check.passed).toBe(1);
    expect(check.failed).toBe(1);
  });

  // A check that prints more than one summary is judged on all of them:
  // only when none shows an executed test is it a no-test run.
  describe("several summaries in one check", () => {
    const SKIPPED = " Test Files  1 skipped (1)\n      Tests  7 skipped (7)\n";
    const PASSED = " Test Files  1 passed (1)\n      Tests  3 passed (3)\n";

    it("all-skipped summary first, then a summary with passed tests -> pass", async () => {
      const result = await runTestCheck(`${SKIPPED}\n${PASSED}`);
      expect(result.checks[0].status).toBe("pass");
      expect(result.checks[0].reason).toBeUndefined();
    });

    it("a summary with passed tests first, then an all-skipped one -> pass", async () => {
      const result = await runTestCheck(`${PASSED}\n${SKIPPED}`);
      expect(result.checks[0].status).toBe("pass");
      expect(result.checks[0].reason).toBeUndefined();
    });

    it("a console line that looks like an all-skipped summary before the real summary with passed tests -> pass", async () => {
      const result = await runTestCheck(
        `stdout | a.test.ts\n      Tests  2 skipped (2)\n\n${PASSED}`,
      );
      expect(result.checks[0].status).toBe("pass");
    });

    it("a summary with a failed segment counts as executed -> pass for the zero-test rule", async () => {
      const result = await runTestCheck(
        `${SKIPPED}\n Test Files  1 failed (1)\n      Tests  1 failed | 2 skipped (3)\n`,
      );
      expect(result.checks[0].reason).toBeUndefined();
    });

    it("a prefixed console line shaped like a passed summary does not count as a summary -> error", async () => {
      const result = await runTestCheck(
        `log: Tests  1 passed (1)\n\n${SKIPPED}`,
      );
      expect(result.checks[0].status).toBe("error");
      expect(result.checks[0].reason).toBe("no_tests_executed");
    });

    it("a zero-count passed segment does not count as executed -> error", async () => {
      const result = await runTestCheck(
        `${SKIPPED}\n      Tests  0 passed | 2 skipped (2)\n`,
      );
      expect(result.checks[0].status).toBe("error");
      expect(result.checks[0].reason).toBe("no_tests_executed");
    });

    it("control: two all-skipped summaries and nothing executed -> error", async () => {
      const result = await runTestCheck(`${SKIPPED}\n${SKIPPED}`);
      expect(result.checks[0].status).toBe("error");
      expect(result.checks[0].reason).toBe("no_tests_executed");
    });
  });

  // `FORCE_COLOR=1` and `--color=yes` wrap the summaries in SGR escapes.
  describe("coloured output", () => {
    it("node:test `tests 0` wrapped in SGR escapes -> error", async () => {
      const result = await runTestCheck(
        "\x1b[34mℹ tests 0\x1b[39m\n\x1b[34mℹ pass 0\x1b[39m\n\x1b[34mℹ fail 0\x1b[39m\n",
      );
      expectNoTestsError(result);
    });

    it("pytest `no tests ran` banner wrapped in SGR escapes -> error", async () => {
      const result = await runTestCheck(
        "collected 0 items\n\n\x1b[33m============================ \x1b[33mno tests ran\x1b[0m\x1b[33m in 0.00s\x1b[0m\x1b[33m =============================\x1b[0m\n",
      );
      expectNoTestsError(result);
    });

    it("pytest quiet `no tests ran` wrapped in SGR escapes -> error", async () => {
      const result = await runTestCheck(
        "\x1b[33m\x1b[33mno tests ran\x1b[0m\x1b[33m in 0.00s\x1b[0m\x1b[0m\n",
      );
      expectNoTestsError(result);
    });

    it("control: coloured node:test output with executed tests -> pass", async () => {
      const result = await runTestCheck(
        "\x1b[34mℹ tests 1\x1b[39m\n\x1b[34mℹ pass 1\x1b[39m\n",
      );
      expect(result.checks[0].status).toBe("pass");
    });

    it("the failure text still carries the tail as printed", async () => {
      const coloured = "\x1b[34mℹ tests 0\x1b[39m\n";
      const result = await runTestCheck(coloured);
      expect(result.checks[0].failures[0].message).toContain("node_test");
    });
  });

  // `truncated` is forwarded to the reader: its go branch rests on the
  // ABSENCE of a package line that ran, and a truncated tail may have
  // lost that very line.
  describe("a truncated tail", () => {
    const goHeaders = Array.from(
      { length: 61 },
      () => "ok  \texample.com/n\t0.01s [no tests to run]",
    ).join("\n");

    async function runGo(stdoutTruncated: boolean) {
      const cwd = makeTmpDir();
      writePackageJson(cwd, { test: "run-tests" });
      const { fn } = makeStubExec({
        [COMMAND]: { exitCode: 0, stdoutTail: goHeaders, stdoutTruncated },
      });
      return verify({
        cwd,
        logDir: makeTmpDir(),
        checks: ["test"],
        execFn: fn,
        detectors: DEFAULT_DETECTORS,
      });
    }

    it("go `[no tests to run]` lines in a truncated tail (the ran line scrolled out) -> pass, no reason", async () => {
      const result = await runGo(true);
      expect(result.checks[0].status).toBe("pass");
      expect(result.checks[0].reason).toBeUndefined();
    });

    it("control: the same lines in an untruncated tail -> error", async () => {
      expectNoTestsError(await runGo(false));
    });
  });

  // vitest's "no test files" statement is read only where it is
  // vitest's own: its real line, or a vitest banner.
  describe("the vitest no-test-files phrase", () => {
    it("a lint or build output that merely mentions the phrase -> pass", async () => {
      const result = await runTestCheck(
        "eslint: 0 problems. note: a CI script warns 'No test files found' when the glob is empty\n",
      );
      expect(result.checks[0].status).toBe("pass");
      expect(result.checks[0].reason).toBeUndefined();
    });

    it("vitest's real --passWithNoTests line -> error", async () => {
      expectNoTestsError(
        await runTestCheck(
          "\n RUN  v4.1.12 /project\n\nNo test files found, exiting with code 0\n",
        ),
      );
    });

    it("the phrase under a vitest banner without the exit-code suffix -> error", async () => {
      expectNoTestsError(
        await runTestCheck("\n RUN  v4.1.12 /project\n\nNo test files found\n"),
      );
    });

    it("the real line alone, without a banner (a trimmed tail) -> error", async () => {
      expectNoTestsError(
        await runTestCheck("No test files found, exiting with code 0\n"),
      );
    });
  });

  // The same readings apply to what the check wrote to stderr.
  describe("output on stderr", () => {
    async function runStderr(stderrTail: string) {
      const cwd = makeTmpDir();
      writePackageJson(cwd, { test: "run-tests" });
      const { fn } = makeStubExec({
        [COMMAND]: { exitCode: 0, stdoutTail: "", stderrTail },
      });
      return verify({
        cwd,
        logDir: makeTmpDir(),
        checks: ["test"],
        execFn: fn,
        detectors: DEFAULT_DETECTORS,
      });
    }

    it("coloured node:test `tests 0` on stderr -> error", async () => {
      expectNoTestsError(await runStderr("\x1b[34mℹ tests 0\x1b[39m\n"));
    });

    it("the no-test-files phrase mentioned on stderr by a non-vitest tool -> pass", async () => {
      const result = await runStderr("warn: No test files found in config\n");
      expect(result.checks[0].status).toBe("pass");
    });
  });
});

describe("verify: a check cut at the log limit", () => {
  /** 1024 bytes. */
  const LIMIT_MIB = 1 / 1024;
  /** Finite, so a missing cut costs a failed assertion, not the disk. */
  const FLOOD = "head -c 4096 /dev/zero";

  /** A command that floods from its `n`th run on, and counts its runs. */
  function floodFromRun(n: number): { command: string; runs: () => number } {
    const file = path.join(makeTmpDir(), "runs");
    const counter = JSON.stringify(file);
    return {
      command: `echo x >> ${counter}; if [ $(wc -l < ${counter}) -ge ${String(n)} ]; then ${FLOOD}; fi`,
      runs: () => fs.readFileSync(file, "utf8").split("\n").length - 1,
    };
  }

  it.each<{
    shape: string;
    command: string;
    passRegexes: Record<string, RegExp>;
  }>([
    { shape: "exits 0", command: FLOOD, passRegexes: {} },
    {
      shape: "a --pass-regex matches",
      command: `echo marker; ${FLOOD}`,
      passRegexes: { flood: /marker/ },
    },
  ])(
    "a check over the limit that $shape is error/log_cap, and the next check runs",
    async ({ command, passRegexes }) => {
      const result = await verify({
        cwd: makeTmpDir(),
        logDir: makeTmpDir(),
        checks: ["flood", "after"],
        overrides: { flood: command, after: "true" },
        passRegexes,
        maxLogMiB: LIMIT_MIB,
      });

      expect(result.status).toBe("error");
      expect(result.checks.map((c) => [c.status, c.reason])).toEqual([
        ["error", "log_cap"],
        ["pass", undefined],
      ]);
      const [cut] = result.checks;
      expect(cut.logPath && fs.existsSync(cut.logPath)).toBe(true);
      expect(cut.passRegex).toBeUndefined();
      expect(cut.failures.map((f) => f.message)).toEqual([
        "log_cap: flood passed the log limit of 0.0009765625 MiB (--max-log-mib) and was cut, so this check has no result",
      ]);
      expect(cut.summary.errors).toBe(1);
      expect(
        result.warnings.some((w) =>
          w.includes("predicate was never consulted"),
        ),
      ).toBe("flood" in passRegexes);
    },
  );

  it.each([1, 2])(
    "--repeat stops after the run that was cut, here run %i of 3",
    async (cutRun) => {
      const flood = floodFromRun(cutRun);
      const result = await verify({
        cwd: makeTmpDir(),
        logDir: makeTmpDir(),
        checks: ["flood"],
        overrides: { flood: flood.command },
        repeat: 3,
        maxLogMiB: LIMIT_MIB,
      });

      expect(flood.runs()).toBe(cutRun);
      expect(result.checks[0]).toMatchObject({
        status: "error",
        reason: "log_cap",
        runs: cutRun,
        passed: cutRun - 1,
        failed: 1,
      });
    },
  );

  /** `verify` over canned results, one per run of its one check, each
   * laid over a passing run. */
  async function verifyCanned(
    runs: Partial<ExecResult>[],
    options: { maxLogMiB?: number } = {},
  ) {
    const seen: (number | undefined)[] = [];
    const { fn } = makeStubExec();
    const result = await verify({
      cwd: makeTmpDir(),
      logDir: makeTmpDir(),
      checks: ["c"],
      overrides: { c: "c" },
      repeat: runs.length,
      ...options,
      execFn: async (cmd, execOptions) => {
        const base = await fn(cmd, execOptions);
        const canned = runs[seen.length];
        seen.push(execOptions.maxLogMiB);
        return { ...base, ...canned };
      },
    });
    return { check: result.checks[0], seen };
  }

  it("log_cap comes before a timeout, and aborted before log_cap", async () => {
    const timedOut = await verifyCanned([
      { logCapped: true, timedOut: true, exitCode: null },
    ]);
    expect(timedOut.check.reason).toBe("log_cap");

    const aborted = await verifyCanned([
      { logCapped: true, aborted: true, exitCode: null },
    ]);
    expect(aborted.check.reason).toBeUndefined();
    expect(aborted.check.failures[0].message).toMatch(/^aborted: /);
  });

  it("a repeated check reports log_cap over an earlier run's no_tests_executed", async () => {
    const { check } = await verifyCanned([
      { stdoutTail: "      Tests  2 skipped (2)\n" },
      { logCapped: true },
    ]);

    expect(check.runs).toBe(2);
    expect(check.reason).toBe("log_cap");
  });

  it.each([
    { maxLogMiB: undefined, passed: 1024 },
    { maxLogMiB: 7, passed: 7 },
  ])(
    "a check run is limited to $passed MiB when maxLogMiB is $maxLogMiB",
    async ({ maxLogMiB, passed }) => {
      const { seen } = await verifyCanned([{}], { maxLogMiB });

      expect(seen).toEqual([passed]);
    },
  );

  it.each([Number.NaN, 0, Number.POSITIVE_INFINITY])(
    "refuses maxLogMiB %s",
    async (maxLogMiB) => {
      await expect(verifyCanned([{}], { maxLogMiB })).rejects.toThrow(
        VerifyUsageError,
      );
    },
  );
});
