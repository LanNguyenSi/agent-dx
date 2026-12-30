import { execFileSync, spawn } from "node:child_process";
import { constants as bufferConstants } from "node:buffer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, afterEach } from "vitest";
import { CommanderError } from "commander";
import {
  boundText,
  classifyStdoutError,
  looksLikeFullSuiteTestCommand,
  mapTopLevelError,
  renderUsageErrorSummaryLine,
  writeAndExitTo,
  parseExecOverride,
  parsePassRegexOverride,
  withOptionHint,
  writeFullVerifyResult,
  type ResolvedGlobal,
  type StdoutSink,
} from "../src/cli.js";
import { UsageError } from "../src/envelope.js";
import { resolveDeepestExisting } from "../src/probe/containment.js";
import { trimToLastCompleteHunk } from "../src/probe/mutant.js";
import type { VerifyResult, CheckResult } from "../src/verify/index.js";
import {
  assertArgvWithinLimit,
  buildSpawnEnv,
  CLI_PATH,
  type CliRun,
  collectCli,
  FIXED_BINARIES,
  FIXED_BIN_DIR,
  FIXED_TMPDIR,
  MAX_ARGV_ELEMENT_BYTES,
  resolveBinary,
  spawnCli,
  spawnCliRaw,
} from "./helpers/spawn-cli.js";
import { signalExitCode, PLAN_EXCLUSIVE_OPTIONS } from "../src/cli.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-primitives-cli-test-"),
  );
  tmpDirs.push(dir);
  return dir;
}

/** Names that are certain not to resolve to anything on any PATH, used to
 * inflate a doctor result to a chosen size without depending on what the
 * host has installed. Deliberately short: doctor's per-tool JSON overhead
 * (`{"name":...,"required":false,"found":false}`) dwarfs the name itself,
 * so a long, large-`count` list stays well under the fixture argv limit
 * (Linux's `MAX_ARG_STRLEN`, see spawn-cli.ts) while still producing an
 * envelope far past the 64 KiB pipe buffer. */
function absentNames(count: number): string {
  return Array.from({ length: count }, (_, i) => `nb${i}`).join(",");
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A 61-character original line and a 61-character mutated one, so 15
 * hunks of them is far past `-m 6000`: the envelope's own generic
 * reduction MUST cut `mutant.diff.text` further than this module's own
 * bound already did, which is exactly the shape that pins the CLI's own
 * `reconcileEnvelopeDiffTruncation` call rather than the function in
 * isolation (a unit test on the exported function cannot tell whether
 * `cli.ts` actually calls it). Shared by the single-probe and `--plan`
 * wiring regression tests below. */
function buildWideLine(n: number): string {
  return `line ${String(n).padStart(4, "0")} ${"x".repeat(51)}`;
}
function buildMutatedLine(n: number): string {
  const label = `M${String(n).padStart(3, "0")}`;
  return `  ${label} ${"y".repeat(54)}`;
}
/** A unified diff of 15 single-line hunks against a `lineCount`-line
 * file, mutating every fifth line starting at line 0 (0-indexed). */
function buildWidePatch(file: string, lineCount: number): string {
  const lines = Array.from({ length: lineCount }, (_, i) => buildWideLine(i));
  const mutationIndices = Array.from({ length: 15 }, (_, i) => i * 5);
  const hunks = mutationIndices.map((idx, i) => {
    if (idx === 0) {
      return [
        "@@ -1,2 +1,2 @@",
        `-${lines[0]}`,
        `+${buildMutatedLine(i)}`,
        ` ${lines[1]}`,
      ].join("\n");
    }
    return [
      `@@ -${String(idx)},3 +${String(idx)},3 @@`,
      ` ${lines[idx - 1]}`,
      `-${lines[idx]}`,
      `+${buildMutatedLine(i)}`,
      ` ${lines[idx + 1]}`,
    ].join("\n");
  });
  return (
    [
      `diff --git a/${file} b/${file}`,
      "index 0000000..0000000 100644",
      `--- a/${file}`,
      `+++ b/${file}`,
      ...hunks,
    ].join("\n") + "\n"
  );
}

/** `envelope.ts`'s own generic string-cap suffix, the same pattern
 * `reconcileEnvelopeDiffTruncation` looks for on `diff.text`. */
const ENVELOPE_OMISSION_MARKER_RE = /\.\.\.\(\d+ more characters? omitted\)$/;

/** Asserts a descriptor states the diff's own delivered clause, UNLESS
 * the envelope's own generic string cap cut the descriptor string
 * itself down before it ever reached that clause -- a legitimate,
 * separately-tested outcome of the string cap alone, not a sign the
 * wiring this test targets ever stopped running. */
function expectDescriptorStatesClauseUnlessCut(
  descriptor: unknown,
  clause: string,
): void {
  expect(typeof descriptor).toBe("string");
  if (typeof descriptor !== "string") return;
  if (ENVELOPE_OMISSION_MARKER_RE.test(descriptor)) return;
  expect(descriptor).toContain(clause);
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("cli test environment", () => {
  it("hands every spawned CLI a PATH of exactly the four fixed binaries, not the host's", () => {
    const env = buildSpawnEnv();
    expect(env.PATH?.split(path.delimiter)).toEqual([FIXED_BIN_DIR]);
    expect(fs.readdirSync(FIXED_BIN_DIR).sort()).toEqual([...FIXED_BINARIES]);
    // Nothing from this process's own environment leaks into the child:
    // an AGENT_PRIMITIVES_* variable in a developer's shell would
    // otherwise silently redirect the log directory under test.
    expect(
      Object.keys(env).filter((key) => key.startsWith("AGENT_PRIMITIVES_")),
    ).toEqual([]);
  });
});

describe("cli", () => {
  it("verify text exposes the complete result artifact", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "-f",
      "text",
      "verify",
      "-c",
      "",
      "-x",
      'fixture=node -e "process.exit(0)"',
    ]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("status: pass");
    expect(run.stdout).toContain("[pass] fixture");
    const artifact = fs
      .readdirSync(logDir)
      .find((name) => name.startsWith("result-full-"));
    expect(artifact).toBeDefined();
    const artifactPath = path.join(logDir, artifact!);
    expect(run.stdout).toContain(artifactPath);
    expect(JSON.parse(fs.readFileSync(artifactPath, "utf8")).status).toBe(
      "pass",
    );
    expect(run.stdout.length).toBeLessThanOrEqual(8000);
  });

  it("verify text reports persistence failure without duplicating existing warnings", async () => {
    const cwd = makeTmpDir();
    const file = path.join(cwd, "file");
    fs.writeFileSync(file, "not a directory");
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      path.join(file, "logs"),
      "-f",
      "text",
      "verify",
      "-c",
      "missing",
    ]);
    expect(run.code).toBe(2);
    expect(run.stdout).toContain("status: error");
    expect(run.stdout).toContain("[skipped] missing");
    expect(run.stdout).toContain("full result not written");
    expect(run.stdout).toContain("ENOTDIR");
    expect(run.stdout).not.toContain("result-full-");
    expect(run.stdout.match(/missing: no_script:/g)).toHaveLength(1);
    expect(run.stdout.match(/full result not written/g)).toHaveLength(1);
    expect(run.stdout.length).toBeLessThanOrEqual(8000);
  });

  it("warns on deterministic result persistence failure and preserves verify exit semantics", async () => {
    const cwd = makeTmpDir();
    const file = path.join(cwd, "file");
    fs.writeFileSync(file, "not a directory");
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      path.join(file, "logs"),
      "verify",
      "-c",
      "",
    ]);
    expect(run.code).toBe(2);
    const envelope = JSON.parse(run.stdout);
    expect(envelope.status).toBe("error");
    expect(envelope.reason).toBe("nothing_verified");
    expect(envelope.truncated).toBe(false);
    expect(envelope.logs).toEqual([]);
    expect(envelope.warnings).toContainEqual(
      expect.stringContaining("full result not written"),
    );
  });

  it("persists complete under-budget results for verify, probe and probe --plan across distinct invocations", async () => {
    const repo = makeTmpDir();
    const logs = makeTmpDir();
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo });
    git(["init", "-q"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "test"]);
    fs.writeFileSync(path.join(repo, "fixture.js"), "module.exports = true;\n");
    git(["add", "."]);
    git(["commit", "-qm", "fixture"]);
    const test = "node -e \"process.exit(require('./fixture.js') ? 0 : 1)\"";
    const plan = path.join(repo, "plan.json");
    fs.writeFileSync(
      plan,
      JSON.stringify({
        test,
        mutants: [
          { file: "fixture.js", line: 1, replace: "module.exports = false;" },
        ],
      }),
    );
    const invocations = [
      ["verify", "-c", "", "-x", 'fixture=node -e "process.exit(0)"'],
      [
        "probe",
        "--file",
        "fixture.js",
        "-n",
        "1",
        "-r",
        "module.exports = false;",
        "-t",
        test,
      ],
      ["probe", "--plan", plan],
    ];
    const artifacts: string[] = [];
    for (const args of invocations) {
      const run = await spawnCli([
        "-C",
        repo,
        "-l",
        logs,
        "-m",
        "100000",
        ...args,
      ]);
      expect(run.code).toBe(0);
      const envelope = JSON.parse(run.stdout);
      expect(envelope.truncated).toBe(false);
      const artifact = envelope.logs.find((entry: string) =>
        path.basename(entry).startsWith("result-full-"),
      );
      expect(artifact).toBeDefined();
      artifacts.push(artifact);
      const saved = JSON.parse(fs.readFileSync(artifact, "utf8"));
      expect(saved.status).toBe(envelope.status);
      expect(saved.command).toBe(envelope.command);
      expect(saved.warnings).toEqual(envelope.warnings);
      if (args[0] === "verify") expect(saved.checks).toEqual(envelope.checks);
      else if (args.includes("--plan"))
        expect(saved.plan).toEqual(envelope.plan);
      else expect(saved.mutation_probe).toEqual(envelope.mutation_probe);
    }
    expect(new Set(artifacts).size).toBe(3);
    for (const artifact of artifacts)
      expect(fs.existsSync(artifact)).toBe(true);
  });

  it("probe --plan with more than 7 mutants: a roomy budget lists every mutant, a tight one names the complete result in fullResult", async () => {
    const count = 27;
    const repo = makeTmpDir();
    const logs = makeTmpDir();
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo });
    git(["init", "-q"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "test"]);
    const lines = Array.from({ length: count }, (_, i) => `var v${i} = ${i};`);
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [...lines, "module.exports = true;", ""].join("\n"),
    );
    git(["add", "."]);
    git(["commit", "-qm", "fixture"]);
    const plan = path.join(repo, "plan.json");
    fs.writeFileSync(
      plan,
      JSON.stringify({
        test: "node -e \"process.exit(require('./fixture.js') ? 0 : 1)\"",
        mutants: lines.map((_, i) => ({
          file: "fixture.js",
          line: i + 1,
          replace: `var v${i} = -1;`,
        })),
      }),
    );

    const roomy = await spawnCli([
      "-C",
      repo,
      "-l",
      logs,
      "-m",
      "1000000",
      "probe",
      "--plan",
      plan,
    ]);
    const roomyEnvelope = JSON.parse(roomy.stdout);
    expect(roomyEnvelope.truncated).toBe(false);
    expect(roomyEnvelope.plan.results).toHaveLength(count);

    const tight = await spawnCli([
      "-C",
      repo,
      "-l",
      logs,
      "probe",
      "--plan",
      plan,
    ]);
    const tightEnvelope = JSON.parse(tight.stdout);
    expect(tightEnvelope.truncated).toBe(true);
    expect(tightEnvelope.plan.summary.total).toBe(count);
    expect(path.isAbsolute(tightEnvelope.fullResult)).toBe(true);
    expect(tightEnvelope.logs).toContain(tightEnvelope.fullResult);
    const saved = JSON.parse(fs.readFileSync(tightEnvelope.fullResult, "utf8"));
    expect(saved.plan.results).toHaveLength(count);

    // --summary under the same tight budget: the marker for the omitted
    // mutant lines names the full result the run saved.
    const summary = await spawnCli([
      "-C",
      repo,
      "-l",
      logs,
      "-m",
      "600",
      "probe",
      "--plan",
      plan,
      "--summary",
    ]);
    const named = /raise -m or read the full result: (\S+)/.exec(
      summary.stdout,
    );
    expect(named, summary.stdout).not.toBeNull();
    // A file in the directory the `logs:` line names is named by its file
    // name; any other is named in full.
    const namedPath = named?.[1] ?? "";
    const logsLine = /^logs: (.+)$/m.exec(summary.stdout);
    const savedPath = path.isAbsolute(namedPath)
      ? namedPath
      : path.join(logsLine?.[1] ?? "", namedPath);
    expect(path.isAbsolute(savedPath)).toBe(true);
    expect(path.basename(savedPath)).toMatch(/^result-full-.*\.json$/);
    expect(
      JSON.parse(fs.readFileSync(savedPath, "utf8")).plan.results,
    ).toHaveLength(count);
  }, 120000);

  it("prints parseable JSON with status: usage_error on stdout and exits 2 for a mistyped flag", async () => {
    const run = await spawnCli(["doctor", "--no-such-flag"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.tool).toBe("agent-primitives");
  });

  it("exits 0 for --help", async () => {
    const run = await spawnCli(["--help"]);
    expect(run.code).toBe(0);
  });

  it("exits 0 for doctor --help", async () => {
    const run = await spawnCli(["doctor", "--help"]);
    expect(run.code).toBe(0);
  });

  it("exits 2 with usage_error for an invalid --format value", async () => {
    const run = await spawnCli(["doctor", "-f", "yaml"]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
  });

  it.each([
    ["--staged", ["--staged"]],
    ["--head", ["--head", "HEAD"]],
  ])(
    "hygiene --worktree with %s is a usage_error naming both flags, exit 2",
    async (other, extra) => {
      const dir = makeTmpDir();
      const run = await spawnCli([
        "-C",
        dir,
        "hygiene",
        "--base",
        "HEAD",
        "--worktree",
        ...extra,
      ]);
      expect(run.code).toBe(2);
      const parsed = JSON.parse(run.stdout);
      expect(parsed.status).toBe("usage_error");
      expect(parsed.message).toContain("--worktree");
      expect(parsed.message).toContain(other);
    },
  );

  it("reports a missing required tool as status: missing with exit 1", async () => {
    const run = await spawnCli([
      "doctor",
      "-r",
      "node,definitely-not-a-binary-xyz",
      "-o",
      "",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("missing");
    const tool = parsed.tools.find(
      (t: { name: string }) => t.name === "definitely-not-a-binary-xyz",
    );
    expect(tool.found).toBe(false);
  });

  it("exits 0 with status ok when every required binary is on the fixed PATH", async () => {
    const run = await spawnCli(["doctor", "-r", "node,npm,git,sh", "-o", ""]);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout).status).toBe("ok");
  });

  /** The `python-bytecode-cache` check's detail for a run over `dir`,
   * whose `--target` list is whatever `targetArgs` spells. The spawned
   * CLI's PATH is the fixed four binaries only (no `python3`), so every
   * target here takes the co-located fallback: what these three cases
   * turn on is WHICH targets reached the check at all, which is the
   * `--target` option's own accumulation, not the resolution. */
  async function pycacheDetailFor(
    dir: string,
    targetArgs: string[],
  ): Promise<string> {
    const run = await spawnCli([
      "-C",
      dir,
      "doctor",
      "-r",
      "",
      "-o",
      "",
      ...targetArgs,
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "python-bytecode-cache",
    );
    expect(check).toBeDefined();
    return String((check as { detail: string }).detail);
  }

  /** Two `.py` files, so a dropped `--target` occurrence shows up as a
   * missing name in the check's own detail. */
  function twoPyTargets(): string {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, "first.py"), "");
    fs.writeFileSync(path.join(dir, "second.py"), "");
    return dir;
  }

  it("doctor --target is repeatable: two occurrences both reach the check, the earlier one is not dropped", async () => {
    const dir = twoPyTargets();
    const detail = await pycacheDetailFor(dir, [
      "--target",
      "first.py",
      "--target",
      "second.py",
    ]);
    expect(detail).toContain("first.py");
    expect(detail).toContain("second.py");
  });

  it("doctor --target stays comma-separated: one occurrence naming both reaches the check as both", async () => {
    const dir = twoPyTargets();
    const detail = await pycacheDetailFor(dir, [
      "--target",
      "first.py,second.py",
    ]);
    expect(detail).toContain("first.py");
    expect(detail).toContain("second.py");
  });

  it("doctor --target mixes the two spellings: a repeated flag whose own value is a comma list keeps every name", async () => {
    const dir = twoPyTargets();
    fs.writeFileSync(path.join(dir, "third.py"), "");
    const detail = await pycacheDetailFor(dir, [
      "--target",
      "first.py",
      "--target",
      "second.py,third.py",
    ]);
    expect(detail).toContain("first.py");
    expect(detail).toContain("second.py");
    expect(detail).toContain("third.py");
  });

  it("probe is no longer a stub: missing required flags is a normal commander usage_error", async () => {
    const run = await spawnCli(["probe"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).not.toBe("not_implemented");
  });

  it("rejects a -r entry shaped like a path traversal as usage_error (never resolved as a real binary)", async () => {
    const run = await spawnCli(["doctor", "-r", "../../x"]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
  });

  it("rejects -C at a nonexistent directory as usage_error, exit 2", async () => {
    const run = await spawnCli([
      "-C",
      "/definitely/does/not/exist/xyz",
      "doctor",
    ]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
  });

  it("rejects -C pointing at a file (not a directory) as usage_error, exit 2", async () => {
    const dir = makeTmpDir();
    const filePath = path.join(dir, "a-file");
    fs.writeFileSync(filePath, "x");
    const run = await spawnCli(["-C", filePath, "doctor"]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
  });

  it("reports doctor's real status under a tight -m for a binary whose --version prints nothing", async () => {
    // A found binary with no version output used to leave `version:
    // undefined` as an own property of the result; measuring that property
    // while reducing the envelope threw, and the command reported
    // `command: unknown`, `status: error` instead of its real verdict. -m
    // 500 is small enough that the reduction actually runs.
    const dir = makeTmpDir();
    const stubPath = path.join(dir, "quiet-tool");
    fs.writeFileSync(stubPath, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(stubPath, 0o755);
    const run = await spawnCli(
      ["-m", "500", "doctor", "-r", "quiet-tool,node", "-o", ""],
      { env: { PATH: `${dir}${path.delimiter}${FIXED_BIN_DIR}` } },
    );
    const parsed = JSON.parse(run.stdout);
    expect(parsed.command).toBe("doctor");
    expect(parsed.status).not.toBe("error");
    expect(parsed.status).toBe("ok");
    expect(run.code).toBe(0);
  });

  it("keeps a 2,000-tool doctor result under the default -m with an honest array marker", async () => {
    const run = await spawnCli(["doctor", "-r", absentNames(2000), "-o", ""]);
    expect(run.code).toBe(1);
    const body = run.stdout.trim();
    expect(body.length).toBeLessThanOrEqual(8000);
    const parsed = JSON.parse(body);
    expect(parsed.command).toBe("doctor");
    expect(parsed.status).toBe("missing");
    expect(parsed.truncated).toBe(true);
    const tools = parsed.tools as unknown[];
    const marker = tools[tools.length - 1];
    expect(typeof marker).toBe("string");
    const omitted = Number(
      /^\.\.\.\((\d+) more items? omitted\)$/.exec(marker as string)?.[1],
    );
    // Honest: what is reported missing plus what is reported kept has to
    // account for every tool that was actually checked.
    expect(omitted + (tools.length - 1)).toBe(2000);
    expect(tools.length - 1).toBeGreaterThan(0);
  });

  it("writes the full result under the helper's fixed TMPDIR, not the host's, when a run truncates", async () => {
    const run = await spawnCli(["doctor", "-r", absentNames(2000), "-o", ""]);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.truncated).toBe(true);
    const logs = parsed.logs as string[];
    expect(logs.length).toBeGreaterThan(0);
    // The child resolves its default log directory from TMPDIR; if the
    // helper's TMPDIR did not reach it, this path lands in the host's temp
    // directory instead.
    expect(logs[0].startsWith(FIXED_TMPDIR)).toBe(true);
    expect(path.basename(logs[0])).toMatch(/^result-full-.+\.json$/);
  });

  it("prints a bounded pretty-JSON fallback for -f text on a command with no dedicated text renderer", async () => {
    const run = await spawnCli(["-f", "text", "probe"]);
    expect(run.code).toBe(2);
    // Pretty-printed (multi-line, 2-space indented), unlike the single-line
    // compact JSON the default `-f json` path emits.
    expect(run.stdout).toContain('"status": "usage_error"');
    expect(run.stdout.split("\n").length).toBeGreaterThan(1);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
  });

  it("bounds -f text output to -m exactly and names the full length in the marker", async () => {
    const run = await spawnCli(["-f", "text", "-m", "80", "doctor"]);
    expect(run.stdout.length).toBeLessThanOrEqual(80);
    expect(run.stdout).toContain("truncated");
    expect(run.stdout).toMatch(/truncated, \d+ characters total/);
  });

  it("never emits more than -m characters of text even below the truncation marker's own length", async () => {
    const run = await spawnCli([
      "-f",
      "text",
      "-m",
      "5",
      "doctor",
      "-r",
      "node",
      "-o",
      "",
    ]);
    expect(run.stdout.length).toBeLessThanOrEqual(5);
  });

  it("-f text -m 80 still prints the real tool name (renders from the untouched doctor result, never a reduced/mutated envelope)", async () => {
    const run = await spawnCli([
      "-f",
      "text",
      "-m",
      "80",
      "doctor",
      "-r",
      "node",
      "-o",
      "",
    ]);
    expect(run.stdout).toContain("node");
  });

  it("refuses an oversized argv element instead of risking spawn E2BIG on CI", () => {
    const oversized = "x".repeat(MAX_ARGV_ELEMENT_BYTES + 1);
    expect(() => spawnCli(["doctor", "-r", oversized])).toThrow(
      /MAX_ARG_STRLEN/,
    );
  });

  it("delivers an envelope larger than the pipe buffer intact through a piped stdout", async () => {
    // Regression test for the write-then-exit race: process.exit()
    // immediately after stdout.write() can truncate output larger than the
    // pipe buffer (64 KiB on most platforms) before the reader has drained
    // it. A long -o list of never-found names pushes the envelope well
    // past that; -m 900000 keeps the envelope module from truncating it
    // back down first. The helper attaches its readers before returning
    // and resolves on the child's own `close`, so this asserts the CLI's
    // output, not a timing window.
    const run = await spawnCli([
      "doctor",
      "-m",
      "900000",
      "-r",
      "node",
      "-o",
      absentNames(5000),
    ]);
    expect(run.code).toBe(0);
    expect(run.stdout.length).toBeGreaterThan(64 * 1024);
    expect(() => JSON.parse(run.stdout)).not.toThrow();
    expect(JSON.parse(run.stdout).tool).toBe("agent-primitives");
  });

  it("exits with its own success code and empty stderr on a real EPIPE (reader closes early through | head -c 100)", async () => {
    // The reader has to close the pipe while the CLI still has output
    // queued, so the payload must exceed the pipe buffer: below it the
    // whole envelope lands in the buffer, the write completes, and no
    // EPIPE is ever raised. The CLI's own exit code is recorded inside the
    // pipeline's left-hand side (`$?` into a file) rather than read off
    // the pipeline, whose exit code is `head`'s and is 0 no matter what
    // the CLI did. `head -c` and `{ ...; } | ...` are plain POSIX, not a
    // dash-vs-bash difference; the CLI itself still runs on the fixed
    // PATH, and `head` is the one host binary this suite reaches for
    // outside those four, by absolute path.
    const shPath = resolveBinary("sh");
    const headPath = resolveBinary("head");
    if (!shPath || !headPath) {
      throw new Error("this test needs a POSIX sh and head on the host");
    }
    const dir = makeTmpDir();
    const statusFile = path.join(dir, "cli-exit");
    const script =
      `{ ${shQuote(process.execPath)} ${shQuote(CLI_PATH)} doctor -m 900000 ` +
      `-r node -o ${shQuote(absentNames(5000))}; echo $? > ${shQuote(statusFile)}; } ` +
      `| ${shQuote(headPath)} -c 100`;
    // This spawn goes straight to node:child_process, not through
    // spawnCli/spawnCliRaw, so it does not get that helper's automatic
    // argv guard; assert it here explicitly.
    assertArgvWithinLimit(["-c", script]);
    const shell = spawn(shPath, ["-c", script], {
      env: buildSpawnEnv(),
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    shell.stderr.setEncoding("utf8");
    shell.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    await new Promise<void>((resolve, reject) => {
      shell.on("error", reject);
      shell.on("close", () => resolve());
    });
    expect(stderr).toBe("");
    expect(fs.readFileSync(statusFile, "utf8").trim()).toBe("0");
  });
});

/** The raw ESC, BEL and C1 CSI of a value that reached the terminal. */
const RAW_CONTROL = /[\u001b\u0007\u009b]/;

describe("-f text shows control characters in values as visible escapes (CLI)", () => {
  const ESC = "\u001b]0;pwn\u0007";
  const VISIBLE = "\\x1b]0;pwn\\x07";

  function gitRepo(): string {
    const repo = makeTmpDir();
    const git = (args: string[]) => execFileSync("git", args, { cwd: repo });
    git(["init", "-q"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "test"]);
    git(["config", "core.autocrlf", "false"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    git(["add", "-A"]);
    git(["-c", "commit.gpgsign=false", "commit", "-q", "-m", "base"]);
    return repo;
  }
  function commitAll(repo: string): void {
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "next"],
      { cwd: repo },
    );
  }

  const rows: Array<{
    name: string;
    setup: () => {
      cwd?: string;
      args: string[];
      env?: NodeJS.ProcessEnv;
    };
    /** Text that must appear on stdout. */
    visible: string[];
    /** Text that must appear on stderr. */
    visibleStderr?: string[];
    /** Text that must not appear on stdout. */
    absent?: string[];
    /** Whether stdout must parse as one JSON document. */
    json?: boolean;
  }> = [
    {
      name: "doctor: a tool name from the arguments",
      setup: () => ({ args: ["doctor", "--required", `nb${ESC}x`] }),
      visible: [`[MISSING] nb${VISIBLE}x`],
    },
    {
      name: "hygiene: a changed path",
      setup: () => {
        const repo = gitRepo();
        fs.writeFileSync(path.join(repo, `a${ESC}.bak`), "x\n");
        commitAll(repo);
        return { cwd: repo, args: ["hygiene", "--base", "HEAD~1"] };
      },
      visible: [`backup_file: a${VISIBLE}.bak: `],
    },
    {
      name: "drift: a quoted source line",
      setup: () => {
        const repo = gitRepo();
        fs.writeFileSync(
          path.join(repo, "README.md"),
          `OldThing ${ESC} \u009b31m\n`,
        );
        fs.writeFileSync(
          path.join(repo, "old.ts"),
          "export const OldThing = 1;\n",
        );
        commitAll(repo);
        fs.writeFileSync(
          path.join(repo, "old.ts"),
          "export const NewThing = 1;\n",
        );
        commitAll(repo);
        return {
          cwd: repo,
          args: ["drift", "--base", "HEAD~1", "--head", "HEAD"],
        };
      },
      visible: [`OldThing ${VISIBLE} \\u009b31m`],
    },
    {
      // `drift --summary` collapses the TAB to a space; `-f text` agrees.
      name: "drift: a TAB in a quoted source line prints as a space, as in --summary",
      setup: () => {
        const repo = gitRepo();
        fs.writeFileSync(path.join(repo, "README.md"), "OldThing\tx\ty\n");
        fs.writeFileSync(
          path.join(repo, "old.ts"),
          "export const OldThing = 1;\n",
        );
        commitAll(repo);
        fs.writeFileSync(
          path.join(repo, "old.ts"),
          "export const NewThing = 1;\n",
        );
        commitAll(repo);
        return {
          cwd: repo,
          args: ["drift", "--base", "HEAD~1", "--head", "HEAD"],
        };
      },
      visible: ["OldThing x y"],
      absent: ["\\x09"],
    },
    {
      name: "verify: a failing line of a runner",
      setup: () => {
        const repo = makeTmpDir();
        fs.writeFileSync(
          path.join(repo, "package.json"),
          JSON.stringify({ name: "fixture", version: "0.0.0" }),
        );
        return {
          cwd: repo,
          args: [
            "verify",
            "-c",
            "bad",
            "-x",
            "bad=node -e \"console.log('FAIL ' + String.fromCharCode(27) + ']0;pwn' + String.fromCharCode(7));process.exit(1)\"",
          ],
        };
      },
      visible: [VISIBLE],
    },
    {
      // The runner output is several lines; the view prints them as the
      // base layout did (continuation lines unindented), with the ESC the
      // only change.
      name: "verify: a multi-line runner output keeps its line breaks, an ESC in it is escaped",
      setup: () => {
        const repo = makeTmpDir();
        fs.writeFileSync(
          path.join(repo, "package.json"),
          JSON.stringify({ name: "fixture", version: "0.0.0" }),
        );
        return {
          cwd: repo,
          args: [
            "verify",
            "-c",
            "bad",
            "-x",
            "bad=node -e \"console.log('FAIL one');console.log('two ' + String.fromCharCode(27) + ' three');process.exit(1)\"",
          ],
        };
      },
      visible: ["exit code 1: FAIL one\ntwo \\x1b three\n"],
    },
    {
      name: "doctor: a tool version line",
      setup: () => {
        const bin = makeTmpDir();
        const stub = path.join(bin, "stubtool");
        fs.writeFileSync(
          stub,
          "#!/bin/sh\nprintf 'stub 1.0\\033]0;pwn\\007\\n'\n",
        );
        fs.chmodSync(stub, 0o755);
        return {
          args: ["doctor", "--required", "stubtool"],
          env: { PATH: `${FIXED_BIN_DIR}${path.delimiter}${bin}` },
        };
      },
      visible: [`(stub 1.0${VISIBLE})`],
    },
    {
      name: "worktree create: a readiness reason",
      setup: () => {
        const repo = gitRepo();
        return {
          cwd: repo,
          args: [
            "worktree",
            "create",
            "--branch",
            "feat",
            "--base",
            "HEAD",
            "--no-fetch",
            "--path",
            path.join(makeTmpDir(), "wt"),
            "--smoke",
            "exit 0",
            "--pass-regex",
            `nomatch${ESC}`,
          ],
        };
      },
      visible: [
        `smoke: not_ready (--pass-regex (nomatch${VISIBLE}) did not match the smoke output)`,
      ],
    },
    {
      name: "probe --report: the omission notice names a log path",
      setup: () => {
        const logs = path.join(makeTmpDir(), `logs${ESC}`);
        fs.mkdirSync(logs);
        return {
          cwd: gitRepo(),
          args: [
            "-m",
            "5",
            "-l",
            logs,
            "probe",
            "--report",
            "mutation-probes",
            "--file",
            "a.txt",
            "-n",
            "1",
            "-r",
            "b",
            "-t",
            'node -e "process.exit(1)"',
          ],
        };
      },
      visible: [],
      visibleStderr: [`/logs${VISIBLE}/result-full-`],
    },
    {
      name: "worktree list: a worktree path",
      setup: () => {
        const repo = gitRepo();
        const wt = path.join(makeTmpDir(), `w${ESC}`);
        execFileSync("git", ["worktree", "add", "-q", "-b", "feat", wt], {
          cwd: repo,
        });
        return { cwd: repo, args: ["worktree", "list"] };
      },
      visible: [`/w${VISIBLE}  feat  `],
    },
    {
      name: "worktree remove: the refusal message",
      setup: () => ({
        cwd: gitRepo(),
        args: ["worktree", "remove", `/nonexistent/nope${ESC}`],
      }),
      visible: [
        `worktree remove refused (not_a_worktree): /nonexistent/nope${VISIBLE} `,
      ],
    },
    {
      name: "worktree sweep: the refusal message",
      setup: () => ({
        cwd: gitRepo(),
        args: ["worktree", "sweep", "--root", `/nonexistent/nope${ESC}`],
      }),
      visible: [`/nonexistent/nope${VISIBLE} `],
    },
    {
      name: "patch: a file path in the edit report",
      setup: () => ({
        cwd: gitRepo(),
        args: ["patch", "--file", `a${ESC}.txt`, "--old", "x", "--new", "y"],
      }),
      visible: [`edits[0] a${VISIBLE}.txt: `],
    },
    {
      name: "init: a target path",
      setup: () => {
        const target = path.join(makeTmpDir(), `t${ESC}`);
        return { args: ["init", "-t", target] };
      },
      visible: [`/t${VISIBLE}/`],
    },
    {
      name: "snapshot: the checkout path in the pretty envelope (DEL and bidi)",
      setup: () => {
        const dir = path.join(makeTmpDir(), "r\u007f\u202e");
        fs.mkdirSync(dir);
        execFileSync("git", ["init", "-q"], { cwd: dir });
        return { cwd: dir, args: ["snapshot"] };
      },
      visible: ["/r\\u007f\\u202e"],
      json: true,
    },
    {
      name: "a command without a text renderer prints its envelope, DEL, C1 and bidi controls escaped",
      setup: () => ({
        args: ["-C", `/nonexistent\u007f\u009b\u202e`, "doctor"],
      }),
      visible: ['"cwd": "/nonexistent\\u007f\\u009b\\u202e"'],
      json: true,
    },
  ];

  it.each(rows)(
    "$name",
    async ({ setup, visible, visibleStderr, absent, json }) => {
      const { cwd, args, env } = setup();
      const run = await spawnCli(
        [...(cwd === undefined ? [] : ["-C", cwd]), "-f", "text", ...args],
        { env },
      );
      for (const out of [run.stdout, run.stderr]) {
        expect(out).not.toMatch(RAW_CONTROL);
        expect(out).not.toMatch(/[\u007f\u202e]/);
      }
      for (const text of visible) expect(run.stdout).toContain(text);
      for (const text of absent ?? []) expect(run.stdout).not.toContain(text);
      for (const text of visibleStderr ?? []) {
        expect(run.stderr).toContain(text);
      }
      // The pretty-envelope fallback is a JSON document: its escapes must
      // be JSON escapes (`\u007f`, never `\x7f`).
      if (json === true) expect(() => JSON.parse(run.stdout)).not.toThrow();
    },
  );
});

describe("-f text -m with escaped values (CLI)", () => {
  it("the bound holds for every cut position and never ends inside a visible escape", async () => {
    for (let max = 100; max <= 107; max++) {
      const run = await spawnCli([
        "-f",
        "text",
        "-m",
        String(max),
        "doctor",
        "--required",
        `nb${"\u001b".repeat(60)}`,
      ]);
      expect(run.stdout.length, `-m ${max}`).toBeLessThanOrEqual(max);
      expect(run.stdout).not.toMatch(/\u001b/);
      const head = run.stdout.slice(0, run.stdout.indexOf("\n... [truncated"));
      expect(head, `-m ${max}`).toMatch(/\[MISSING\] nb(?:\\x1b)+$/);
    }
  });
});

describe("boundText", () => {
  it("leaves text at or below maxChars untouched", () => {
    expect(boundText("hello", 5)).toBe("hello");
    expect(boundText("hello", 50)).toBe("hello");
  });

  it("cuts to exactly maxChars and states the full length in the marker", () => {
    const text = "y".repeat(500);
    const out = boundText(text, 120);
    expect(out.length).toBe(120);
    expect(out).toContain("truncated, 500 characters total");
  });

  it("with escaped text it never cuts inside a visible escape", () => {
    const text = "y".repeat(40) + "\\x1b".repeat(40);
    const marker = boundText("z".repeat(500), 100).slice(-60);
    expect(marker).toContain("truncated");
    for (let maxChars = 100; maxChars <= 110; maxChars++) {
      const out = boundText(text, maxChars, true);
      expect(out.length).toBeLessThanOrEqual(maxChars);
      const head = out.slice(0, out.indexOf("\n... [truncated"));
      expect(head).toMatch(/^y{40}(?:\\x1b)*$/);
    }
  });

  it("slices the marker itself rather than exceeding a maxChars below the marker's length", () => {
    const text = "y".repeat(500);
    for (const maxChars of [1, 5, 17, 30]) {
      const out = boundText(text, maxChars);
      expect(out.length).toBeLessThanOrEqual(maxChars);
    }
  });
});

describe("cli verify", () => {
  // Override-only cases select an empty check list so their outcome does not
  // depend on the fixture lacking default package scripts.
  // The wrapper is the shape of `sh -c '...; true'` and `npm test`: the
  // shell ends on the SIGTERM of the timeout, so the check settles at
  // once, and the worker, which ignores SIGTERM, is only reached by the
  // SIGKILL that follows the grace. The second row redirects the worker's
  // stdio, so nothing of it holds a pipe that would keep the CLI alive on
  // its own: only the CLI's wait for the SIGKILL does.
  it.each([
    { stdio: "inheriting the check's stdio", redirect: "" },
    {
      stdio: "with its stdio redirected away",
      redirect: " >/dev/null 2>&1 </dev/null",
    },
  ])(
    "--timeout reports a wrapped check as timed out and, once the CLI has exited, a SIGTERM-ignoring worker $stdio is gone",
    async ({ redirect }) => {
      const cwd = makeTmpDir();
      const logDir = makeTmpDir();
      const dir = makeTmpDir();
      const heartbeat = path.join(dir, "heartbeat.txt");
      const workerPath = path.join(dir, "worker.js");
      // Run to the end it would write for 15 seconds.
      fs.writeFileSync(
        workerPath,
        [
          "const fs = require('node:fs');",
          "process.on('SIGTERM', () => {});",
          "let n = 0;",
          "const tick = () => {",
          "  n += 1;",
          `  fs.writeFileSync(${JSON.stringify(heartbeat)}, String(n));`,
          "};",
          "tick();",
          "const id = setInterval(tick, 100);",
          "setTimeout(() => { clearInterval(id); process.exit(0); }, 15000);",
          "",
        ].join("\n"),
      );
      const argv = [
        "sh",
        "-c",
        `${JSON.stringify(process.execPath)} ${JSON.stringify(workerPath)}${redirect}; true`,
      ];
      const run = await spawnCli([
        "-C",
        cwd,
        "-l",
        logDir,
        "verify",
        "-c",
        "",
        "--argv",
        `wrapped=${JSON.stringify(argv)}`,
        "--timeout",
        "2",
      ]);
      // `spawnCli` resolves on the CLI's own close: the process is gone,
      // and it said so on the way out rather than exiting silently.
      expect(run.code).toBe(2);
      const parsed = JSON.parse(run.stdout);
      const check = parsed.checks.find(
        (c: { name: string }) => c.name === "wrapped",
      );
      expect(check.status).toBe("error");
      expect(check.failures[0].message).toContain("timedOut");
      // The worker really ran, so a stopped heartbeat means it was killed.
      expect(fs.existsSync(heartbeat)).toBe(true);
      const countAtExit = fs.readFileSync(heartbeat, "utf8");
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(fs.readFileSync(heartbeat, "utf8")).toBe(countAtExit);
    },
    30000,
  );

  it("-x mycheck='exit 1' is a fail with one synthetic failure, status fail, exit 1", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "-x",
      "mycheck=exit 1",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("fail");
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "mycheck",
    );
    expect(check.status).toBe("fail");
    expect(check.failures).toHaveLength(1);
  });

  it("-x mycheck='exit 0' is a pass, exit 0", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "-x",
      "mycheck=exit 0",
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("pass");
  });

  it("--pass-regex mycheck=<pattern> overrides the exit-code verdict: a match on exit 1 is a pass, exit 0", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "-x",
      "mycheck=printf 'OK (11 tests, 17 assertions)\\n'; exit 1",
      "--pass-regex",
      "mycheck=^OK \\(",
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("pass");
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "mycheck",
    );
    expect(check.status).toBe("pass");
    expect(check.exitCode).toBe(1);
    expect(check.passRegex).toBe("^OK \\(");
    expect(
      parsed.warnings.some(
        (w: string) =>
          w.includes("mycheck: --pass-regex") &&
          w.includes("non-zero exit code (1)"),
      ),
    ).toBe(true);
  });

  it("--pass-regex mycheck=<pattern> absent on exit 0 is a fail, naming the pattern in a warning", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "-x",
      "mycheck=printf 'something else entirely\\n'",
      "--pass-regex",
      "mycheck=^OK \\(",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("fail");
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "mycheck",
    );
    expect(check.status).toBe("fail");
    expect(check.exitCode).toBe(0);
    expect(
      parsed.warnings.some(
        (w: string) =>
          w.includes("mycheck: --pass-regex") &&
          w.includes("did not match the check's output"),
      ),
    ).toBe(true);
  });

  it("--pass-regex naming a check that is not requested/-x-overridden is a usage_error, exit 2", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "test",
      "--pass-regex",
      "lint=^OK \\(",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    // verify's own refusal: the envelope names the command (a plain
    // `UsageError` here would have reached the top-level mapper as
    // `command: "unknown"`).
    expect(parsed.command).toBe("verify");
    expect(parsed.reason).toBe("usage_error");
  });

  it("--pass-regex with an unparseable pattern is a usage_error naming the check and the pattern", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "--pass-regex",
      "test=(",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).toMatch(/test/);
  });

  it("-x nope=nonexistent-binary-xyz is a check error, status error, exit 2", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "-x",
      "nope=nonexistent-binary-xyz",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("error");
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "nope",
    );
    expect(check.status).toBe("error");
  });

  it("a FAILING check printing a multi-megabyte single line stays within --max-chars and is marked truncated", async () => {
    // A passing check carries no output in the envelope at all, so a
    // multi-megabyte line on a passing check never touches the reduction
    // logic (the earlier version of this test was inert for exactly that
    // reason). Failing forces the synthetic failure entry's message to
    // carry the (still large) output tail, which does exercise it.
    const cwd = makeTmpDir();
    const scriptPath = path.join(cwd, "big.js");
    fs.writeFileSync(
      scriptPath,
      "process.stdout.write('y'.repeat(5 * 1000 * 1000));" +
        "process.stderr.write('z'.repeat(5 * 1000 * 1000));" +
        "process.exitCode = 1;\n",
    );
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "-m",
      "8000",
      "verify",
      "-c",
      "",
      "-x",
      `big=node ${scriptPath}`,
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(JSON.stringify(parsed).length).toBeLessThanOrEqual(8000);
    expect(parsed.status).toBe("fail");
    expect(parsed.truncated).toBe(true);
  }, 20000);

  it("a -c command item with shell metacharacters is now accepted as an implicit -x: it runs, and the warning names the canonical form", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    // The old behavior was usage_error with the command never run; a
    // passing check whose exitCode comes from the item itself proves the
    // item is now executed as an implicit -x check.
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      `node -e "process.exit(0)" && exit 0`,
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("pass");
    expect(parsed.checks).toHaveLength(1);
    expect(parsed.checks[0].status).toBe("pass");
    expect(parsed.checks[0].exitCode).toBe(0);
    expect(
      parsed.warnings.some(
        (w: string) =>
          w.includes("implicit -x") &&
          w.includes(`-c ${parsed.checks[0].name} -x '`),
      ),
    ).toBe(true);
  });

  it("-c <plain name> alone keeps today's behavior: runs npm run <name>, exit 0, no implicit -x warning", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: { test: "exit 0" },
      }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "test",
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("pass");
    expect(parsed.checks).toHaveLength(1);
    expect(parsed.checks[0].name).toBe("test");
    expect(parsed.checks[0].command).toBe("npm run test --silent");
    expect(parsed.warnings.some((w: string) => w.includes("implicit -x"))).toBe(
      false,
    );
  });

  it('-c "exit 1" runs as an implicit -x: check exit_1 fails exactly as -x exit_1=exit 1 does, exit 1, one canonical-form warning', async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "exit 1",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("fail");
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "exit_1",
    );
    expect(check.status).toBe("fail");
    expect(check.exitCode).toBe(1);
    expect(check.failures).toHaveLength(1);
    expect(
      parsed.warnings.filter((w: string) => w.includes("implicit -x")),
    ).toHaveLength(1);
    expect(
      parsed.warnings.some(
        (w: string) =>
          w.includes("implicit -x") &&
          w.includes(`-c exit_1 -x 'exit_1=exit 1'`),
      ),
    ).toBe(true);
  });

  it('-c "exit 0,test" runs the implicit -x check and the plain name in order, exit 0, one warning', async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: { test: "exit 0" },
      }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "exit 0,test",
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("pass");
    expect(parsed.checks.map((c: { name: string }) => c.name)).toEqual([
      "exit_0",
      "test",
    ]);
    expect(
      parsed.warnings.filter((w: string) => w.includes("implicit -x")),
    ).toHaveLength(1);
  });

  it('-c "exit 1" with an explicit -x exit_1: the explicit -x keeps the name, the implicit one gets exit_1_2, both run', async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "exit 1",
      "-x",
      "exit_1=exit 0",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("fail");
    const byName = Object.fromEntries(
      parsed.checks.map((c: { name: string; status: string }) => [
        c.name,
        c.status,
      ]),
    );
    expect(byName).toEqual({ exit_1: "pass", exit_1_2: "fail" });
    expect(
      parsed.warnings.some(
        (w: string) =>
          w.includes("implicit -x") && w.includes('check "exit_1_2"'),
      ),
    ).toBe(true);
  });

  it('-c "exit 1,exit;1": two commands deriving exit_1, the second runs as exit_1_2, exit 1', async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "exit 1,exit;1",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("fail");
    expect(parsed.checks.map((c: { name: string }) => c.name)).toEqual([
      "exit_1",
      "exit_1_2",
    ]);
    expect(
      parsed.warnings.some(
        (w: string) =>
          w.includes("implicit -x") && w.includes(`-c exit_1_2 -x '`),
      ),
    ).toBe(true);
  });

  it('-c "build,,test": empty items are dropped before verify sees them (parseList), same as "build,test"', async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: { build: "exit 0", test: "exit 0" },
      }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "build,,test",
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("pass");
    expect(parsed.checks.map((c: { name: string }) => c.name)).toEqual([
      "build",
      "test",
    ]);
    expect(parsed.warnings).toEqual([]);
  });

  it('-c "," alone is an empty check list: status error, reason nothing_verified, exit 2', async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli(["-C", cwd, "-l", logDir, "verify", "-c", ","]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("error");
    expect(parsed.reason).toBe("nothing_verified");
    expect(parsed.checks).toEqual([]);
  });

  it("-c tsc (a name-shaped value that reads like a command) stays a check name: npm run tsc, exit 0, no warning", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: { tsc: "exit 0" },
      }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "tsc",
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("pass");
    expect(parsed.checks[0].name).toBe("tsc");
    expect(parsed.checks[0].command).toBe("npm run tsc --silent");
    expect(parsed.warnings).toEqual([]);
  });

  it("-x with an invalid key is still a usage_error, exit 2 (unchanged by the implicit -x behavior)", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "-x",
      "bad name=exit 0",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).toContain("invalid check name");
  });

  it("--fail-fast on a package missing `build` runs typecheck, lint, and test, then reports the missing check", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: { typecheck: "exit 0", lint: "exit 0", test: "exit 0" },
      }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "--fail-fast",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("error");
    const names = parsed.checks.map((c: { name: string }) => c.name);
    expect(names).toEqual(["build", "typecheck", "lint", "test"]);
    expect(
      parsed.checks.find((c: { name: string }) => c.name === "build").reason,
    ).toBe("no_script");
    for (const name of ["typecheck", "lint", "test"]) {
      expect(
        parsed.checks.find((c: { name: string }) => c.name === name).status,
      ).toBe("pass");
    }
  });

  it("a package.json with none of the requested scripts is status error, reason nothing_verified, exit 2", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({ name: "fixture", version: "0.0.0", scripts: {} }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli(["-C", cwd, "-l", logDir, "verify"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("error");
    expect(parsed.reason).toBe("nothing_verified");
  });

  it("--timeout above the millisecond ceiling (2147483647ms) is a usage_error, exit 2", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "--timeout",
      "3000000",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
  });

  it("--max-failures 0 is a usage_error, exit 2", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "--max-failures",
      "0",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    // This refusal is the OPTION PARSER's (`--max-failures` is validated
    // while the options are parsed), and commander parses a subcommand's
    // options after dispatching to it, so it names `verify`; an error
    // before any dispatch stays `unknown` (see the usage-error command
    // resolution block). verify()'s own `maxFailures` refusal is only
    // reachable from the library API and is pinned there.
    expect(parsed.command).toBe("verify");
  });

  it("--timeout 1 -x a busy-looping check times out: check status error, one synthetic failure naming timedOut, summary.errors 1, exit 2", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    // `sleep` is not on the fixed four-binary PATH spawnCli hands the
    // child (git, node, npm, sh), so the work being timed out has to come
    // from the shell itself. A `while true; do :; done` loop is a shell
    // builtin: dash runs it in the `sh` process with no fork, so the
    // fixture behaves the same whether or not the shell exec-replaces
    // itself for a trailing simple command (macOS's sh does, dash forks).
    // exec.ts signals the command's whole process group, so a forked
    // grandchild would be reached too (see exec.test.ts's stdio-holding
    // descendant case); the builtin keeps this fixture independent of
    // that and of what the host has installed.
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "--timeout",
      "1",
      "-x",
      "slow=while true; do :; done",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("error");
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "slow",
    );
    expect(check.status).toBe("error");
    expect(check.failures).toHaveLength(1);
    expect(check.failures[0].message).toContain("timedOut");
    expect(check.summary.errors).toBe(1);
  }, 15000);

  it("--max-failures 1 is accepted (a positive integer) and plumbs through to a real run", async () => {
    // The only detector shipped in v0 (generic) never parses more than
    // the failures invariant's single synthetic entry per check, so
    // `--max-failures 1` can never itself be the thing that trips
    // truncatedByMaxFailures through the real CLI (that cap is exercised
    // directly against `verify()` with a stub multi-failure detector, see
    // verify.test.ts). This asserts the flag is accepted and wired
    // through to a real run without changing its outcome; the
    // envelope-level `truncated`/full-result-in-`logs` behavior for a
    // large payload is covered by the "FAILING check printing a
    // multi-megabyte single line" case above.
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "--max-failures",
      "1",
      "-x",
      "one=exit 1",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("fail");
    const check = parsed.checks.find((c: { name: string }) => c.name === "one");
    expect(check.failures).toHaveLength(1);
  });

  it("-c '' resolves to an empty check list: status error, reason nothing_verified, exit 2", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli(["-C", cwd, "-l", logDir, "verify", "-c", ""]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("error");
    expect(parsed.reason).toBe("nothing_verified");
    expect(parsed.checks).toEqual([]);
  });

  it("-c ',,,' resolves to an empty check list: status error, reason nothing_verified, exit 2", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      ",,,",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("error");
    expect(parsed.reason).toBe("nothing_verified");
    expect(parsed.checks).toEqual([]);
  });

  it("one exit-1 check and one exit-127 check: status error (error wins over fail), exit 2", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-x",
      "f=exit 1",
      "-x",
      "e=exit 127",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("error");
  });

  it("checks[].logPath all nest under one verify/<id>/ parent whose <id> is the same run id embedded in the default log dir", async () => {
    const cwd = makeTmpDir();
    // No -l: the default log dir is <tmpdir>/agent-primitives-<uid>/<runId>, and
    // verify() nests its own logs under <logDir>/verify/<runId> using
    // that same run id, so the id appears twice in each check's logPath.
    const run = await spawnCli([
      "-C",
      cwd,
      "verify",
      "-x",
      "a=exit 0",
      "-x",
      "b=exit 0",
      "-c",
      "a,b",
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    const logPaths = parsed.checks.map((c: { logPath: string }) => c.logPath);
    expect(logPaths).toHaveLength(2);
    const parents = logPaths.map((p: string) => path.dirname(p));
    expect(parents[0]).toBe(parents[1]);
    expect(path.basename(path.dirname(parents[0]))).toBe("verify");
    const idFromVerifyNesting = path.basename(parents[0]);
    const idFromDefaultLogDir = path.basename(
      path.dirname(path.dirname(parents[0])),
    );
    expect(idFromVerifyNesting).toBe(idFromDefaultLogDir);
  });

  it("--repeat 3 on a check that fails only on its second run is a flaky fail, exit 1", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    // A counter written as marker files under this run's own log directory
    // (only shell builtins: a spawned CLI sees just git/node/npm/sh on
    // PATH): run 1 and run 3 pass, run 2 fails. The markers live under
    // logDir, which exec.ts has already created by the time the first run's
    // command starts.
    const marker = path.join(logDir, "run");
    const command =
      `if [ -f ${marker}.1 ]; then ` +
      `if [ -f ${marker}.2 ]; then exit 0; fi; ` +
      `: > ${marker}.2; exit 1; fi; ` +
      `: > ${marker}.1; exit 0`;
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "--repeat",
      "3",
      "-x",
      `mycheck=${command}`,
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("fail");
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "mycheck",
    );
    expect(check.status).toBe("fail");
    expect(check.flaky).toBe(true);
    expect(check.runs).toBe(3);
    expect(check.passed).toBe(2);
    expect(check.failed).toBe(1);
    // One log file per run; the envelope's protected `logs` carries the
    // first run's plus the failing run's, not the third run's.
    const logs = parsed.logs as string[];
    expect(logs.some((l: string) => l.endsWith("/mycheck.1.log"))).toBe(true);
    expect(logs.some((l: string) => l.endsWith("/mycheck.2.log"))).toBe(true);
    expect(logs.some((l: string) => l.endsWith("/mycheck.3.log"))).toBe(false);
  });

  it("--repeat 3 with nothing capped still persists every run's log and exit code in the full-result file", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    // `exit 1` fails identically every run: the generic detector adds its
    // single synthetic entry per check, the union de-duplicates to one
    // failure, so nothing is capped and `truncatedByMaxFailures` stays
    // false: exactly the common case where the per-run detail must still
    // reach a persisted file.
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "--repeat",
      "3",
      "-x",
      "mycheck=exit 1",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("fail");
    expect(parsed.truncated).not.toBe(true);
    const fullResultPath = (parsed.logs as string[]).find((l) =>
      path.basename(l).startsWith("verify-full-"),
    );
    expect(fullResultPath).toBeDefined();
    const written = JSON.parse(
      fs.readFileSync(fullResultPath as string, "utf8"),
    ) as {
      checks: {
        name: string;
        runLogs?: { logPath?: string; exitCode: number | null }[];
      }[];
    };
    const persisted = written.checks.find((c) => c.name === "mycheck");
    expect(persisted?.runLogs).toHaveLength(3);
    expect(persisted?.runLogs?.map((r) => r.exitCode)).toEqual([1, 1, 1]);
    expect(
      persisted?.runLogs?.map((r) => path.basename(r.logPath as string)),
    ).toEqual(["mycheck.1.log", "mycheck.2.log", "mycheck.3.log"]);
    // The compact envelope row keeps carrying the merge, not the per-run
    // list.
    const row = parsed.checks.find(
      (c: { name: string }) => c.name === "mycheck",
    );
    expect(row).not.toHaveProperty("runLogs");
  });

  it("--repeat 2 (the smallest repeat above the default) with nothing capped still writes the full-result file", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    // The n = 2 boundary: `--repeat 2` is the smallest count that asks for a
    // per-run record, and nothing is capped here (`exit 1` gives the generic
    // detector one synthetic failure per run, the union de-duplicates to
    // one), so the only reason a full-result file appears is the repeat.
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "--repeat",
      "2",
      "-x",
      "mycheck=exit 1",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("fail");
    expect(parsed.truncated).toBe(false);
    const fullResultPath = (parsed.logs as string[]).find((l) =>
      path.basename(l).startsWith("verify-full-"),
    );
    expect(fullResultPath).toBeDefined();
    const written = JSON.parse(
      fs.readFileSync(fullResultPath as string, "utf8"),
    ) as {
      checks: {
        name: string;
        runLogs?: { logPath?: string; exitCode: number | null }[];
      }[];
    };
    const persisted = written.checks.find((c) => c.name === "mycheck");
    expect(persisted?.runLogs).toHaveLength(2);
    expect(persisted?.runLogs?.map((r) => r.exitCode)).toEqual([1, 1]);
    expect(
      persisted?.runLogs?.map((r) => path.basename(r.logPath as string)),
    ).toEqual(["mycheck.1.log", "mycheck.2.log"]);
  });

  it("--repeat 3 with a cap cut: the full-result file carries the uncapped union and the run logs, and the envelope is marked truncated", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    // tsc-shaped lines: the tsc detector reports one failure per line, so
    // --max-failures 2 really caps the merged union of five.
    const noisy = `node -e "for (let i=0;i<5;i++) console.log('src/a.ts('+(i+1)+',1): error TS2322: bad '+i); process.exit(1)"`;
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "--repeat",
      "3",
      "--max-failures",
      "2",
      "-x",
      `mycheck=${noisy}`,
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.truncated).toBe(true);
    const fullResultPath = (parsed.logs as string[]).find((l) =>
      path.basename(l).startsWith("verify-full-"),
    );
    expect(fullResultPath).toBeDefined();
    const written = JSON.parse(
      fs.readFileSync(fullResultPath as string, "utf8"),
    ) as {
      checks: {
        name: string;
        failures: unknown[];
        runLogs?: { exitCode: number | null }[];
      }[];
    };
    const persisted = written.checks.find((c) => c.name === "mycheck");
    // Uncapped union of five, plus every run's exit code.
    expect(persisted?.failures).toHaveLength(5);
    expect(persisted?.runLogs?.map((r) => r.exitCode)).toEqual([1, 1, 1]);
  });

  it("without --repeat and nothing capped, no verify-full file is written", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "-x",
      "mycheck=exit 1",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(
      (parsed.logs as string[]).some((l) =>
        path.basename(l).startsWith("verify-full-"),
      ),
    ).toBe(false);
  });

  it.each([
    ["0", "zero"],
    ["101", "above the bound"],
    ["2.5", "not an integer"],
    ["abc", "not a number"],
    ["1e1", "an exponent spelling of 10"],
    ["0x3", "a hexadecimal spelling of 3"],
    [" 3", "a leading space"],
    ["3 ", "a trailing space"],
    ["+3", "an explicit plus sign"],
  ])("--repeat %s (%s) is a usage_error, exit 2", async (value) => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "--repeat",
      value,
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    // The option parser's own message, not `verify()`'s refusal of the same
    // number: it is the parser that stops an out-of-range repeat here, before
    // any check is resolved.
    expect(parsed.message).toContain(
      `--repeat must be an integer between 1 and 100 (got "${value}")`,
    );
  });

  it("--repeat 03 is accepted: leading zeros are digits, and the count is the number they spell", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    // The accepted control beside the rejected spellings above: the digits
    // gate says decimal digits, not "no leading zero", so `03` is 3 runs.
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "--repeat",
      "03",
      "-x",
      "mycheck=exit 1",
    ]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("fail");
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "mycheck",
    );
    expect(check.runs).toBe(3);
  });

  it("--repeat 1 is accepted and reports no per-run field: the default's shape, stated explicitly", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "--repeat",
      "1",
      "-x",
      "mycheck=exit 0",
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("pass");
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "mycheck",
    );
    expect(check).not.toHaveProperty("runs");
    expect(check).not.toHaveProperty("passed");
    expect(check).not.toHaveProperty("failed");
    expect(check).not.toHaveProperty("flaky");
    expect(check.logPath.endsWith("/mycheck.log")).toBe(true);
  });

  it("--repeat given twice is a usage_error, exit 2, naming both values", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "--repeat",
      "2",
      "--repeat",
      "3",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).toContain("given once");
    expect(parsed.message).toContain('"2"');
    expect(parsed.message).toContain('"3"');
  });

  it("an unwritable log directory parent still yields an envelope with per-check errors, not a crash", async () => {
    const cwd = makeTmpDir();
    const parentDir = makeTmpDir();
    const logDir = path.join(parentDir, "logs");
    fs.chmodSync(parentDir, 0o500);
    try {
      const run = await spawnCli([
        "-C",
        cwd,
        "-l",
        logDir,
        "verify",
        "-x",
        "mycheck=exit 0",
      ]);
      const parsed = JSON.parse(run.stdout);
      expect(Array.isArray(parsed.checks)).toBe(true);
      const check = parsed.checks.find(
        (c: { name: string }) => c.name === "mycheck",
      );
      expect(check.status).toBe("error");
      expect(check.failures.length).toBeGreaterThan(0);
    } finally {
      fs.chmodSync(parentDir, 0o700);
    }
  });

  it("a repo preset with no -c runs its own list (not the built-in one), every check source preset, exit 0", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: {
          compile: 'node -e "process.exit(0)"',
          "test:ci": 'node -e "process.exit(0)"',
        },
      }),
    );
    fs.writeFileSync(
      path.join(cwd, ".agent-primitives.json"),
      JSON.stringify({
        verify: { checks: { build: "compile", test: "test:ci" } },
      }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli(["-C", cwd, "-l", logDir, "verify"]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("pass");
    expect(parsed.checks.map((c: { name: string }) => c.name)).toEqual([
      "build",
      "test",
    ]);
    expect(
      parsed.checks.map(
        (c: { command: string; source: string }) => `${c.source} ${c.command}`,
      ),
    ).toEqual([
      "preset npm run compile --silent",
      "preset npm run test:ci --silent",
    ]);
  });

  it("a repo preset plus -c selects in -c order, and -x still wins over the preset", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: {
          compile: 'node -e "process.exit(0)"',
          "test:ci": 'node -e "process.exit(0)"',
        },
      }),
    );
    fs.writeFileSync(
      path.join(cwd, ".agent-primitives.json"),
      JSON.stringify({
        verify: { checks: { build: "compile", test: "test:ci" } },
      }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "test,build",
      "-x",
      'build=node -e "process.exit(0)"',
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(
      parsed.checks.map(
        (c: { name: string; source: string }) => `${c.name} ${c.source}`,
      ),
    ).toEqual(["test preset", "build exec"]);
  });

  it("a preset whose checks object is empty is usage_error with reason empty_preset, command verify, exit 2, nothing run", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: { build: 'node -e "process.exit(0)"' },
      }),
    );
    fs.writeFileSync(
      path.join(cwd, ".agent-primitives.json"),
      JSON.stringify({ verify: { checks: {} } }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli(["-C", cwd, "-l", logDir, "verify"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.command).toBe("verify");
    expect(parsed.reason).toBe("empty_preset");
    expect(parsed.message).toContain('"verify.checks" is empty');
  });

  it("a preset value that is not a plain script name is usage_error defaults_file_invalid naming the key, exit 2", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: { build: 'node -e "process.exit(0)"' },
      }),
    );
    fs.writeFileSync(
      path.join(cwd, ".agent-primitives.json"),
      JSON.stringify({ verify: { checks: { build: "npm ci --workspaces" } } }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli(["-C", cwd, "-l", logDir, "verify"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.command).toBe("verify");
    expect(parsed.reason).toBe("defaults_file_invalid");
    expect(parsed.message).toContain('value for "build" must match');
  });

  it("an unknown key inside the verify section is usage_error defaults_file_invalid naming verify.<key>, command verify, exit 2, nothing run", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: { build: 'node -e "process.exit(0)"' },
      }),
    );
    // `oder` is a typo for `order`: silently dropping it would run the
    // preset in the file's key order and report success, so it is a usage
    // error naming the full path.
    fs.writeFileSync(
      path.join(cwd, ".agent-primitives.json"),
      JSON.stringify({
        verify: { checks: { build: "build" }, oder: ["build"] },
      }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli(["-C", cwd, "-l", logDir, "verify"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.command).toBe("verify");
    expect(parsed.reason).toBe("defaults_file_invalid");
    expect(parsed.message).toContain(
      'unknown key "verify.oder" (only "checks" and "order" are known)',
    );
    // Nothing ran: a usage error from the preset carries no per-check
    // result at all, so no check was resolved or spawned.
    expect(parsed.checks).toBeUndefined();
  });

  it("the view-exclusivity check runs before the preset is read: an invalid preset file with --summary and --print reports the exclusivity error, not the preset error", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: { build: 'node -e "process.exit(0)"' },
      }),
    );
    fs.writeFileSync(
      path.join(cwd, ".agent-primitives.json"),
      JSON.stringify({
        verify: { checks: { build: "build" }, oder: ["build"] },
      }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "--summary",
      "--print",
      "status",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("usage_error");
    expect(parsed.message).toBe(
      "verify: --summary and --print are mutually exclusive",
    );
    expect(parsed.message).not.toContain("verify.oder");
    expect(parsed.checks).toBeUndefined();
  });

  it("the preset is read at the git root while package.json stays at -C: a root file with a package in sub/ runs sub's scripts", async () => {
    const root = makeTmpDir();
    fs.mkdirSync(path.join(root, ".git"));
    const sub = path.join(root, "sub");
    fs.mkdirSync(sub);
    fs.writeFileSync(
      path.join(root, ".agent-primitives.json"),
      JSON.stringify({ verify: { checks: { build: "compile" } } }),
    );
    fs.writeFileSync(
      path.join(sub, "package.json"),
      JSON.stringify({
        name: "sub",
        version: "0.0.0",
        scripts: { compile: 'node -e "process.exit(0)"', build: "false" },
      }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli(["-C", sub, "-l", logDir, "verify"]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("pass");
    // The root file's preset applied (only `build` runs, `compile` is the
    // script it names) even though the run was pointed at sub/, whose own
    // package.json also has a `build` script the preset overrides.
    expect(parsed.checks).toHaveLength(1);
    expect(parsed.checks[0]).toMatchObject({
      name: "build",
      source: "preset",
      command: "npm run compile --silent",
    });
  });

  it("the text renderer shows each check's source", async () => {
    const cwd = makeTmpDir();
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({
        name: "fixture",
        version: "0.0.0",
        scripts: { compile: 'node -e "process.exit(0)"' },
      }),
    );
    fs.writeFileSync(
      path.join(cwd, ".agent-primitives.json"),
      JSON.stringify({ verify: { checks: { build: "compile" } } }),
    );
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "-f",
      "text",
      "verify",
    ]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("[pass] build [preset] (npm run compile");
  });

  it("an invalid -x check name stays a usage_error and now names command verify (not the top-level unknown)", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-c",
      "",
      "-x",
      "bad name=exit 0",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.command).toBe("verify");
    expect(parsed.reason).toBe("usage_error");
    expect(parsed.message).toContain("invalid check name");
  });
});

// One live integration test per tool: the real binary, from this
// package's own node_modules, run through the built CLI against a
// minimal fixture project. `-C` is the fixture's absolute path and the
// `-x` override's command is an absolute path into this package's own
// node_modules (not a bare `vitest`/`tsc`/`eslint` name): spawnCli's PATH
// is fixed to exactly git/node/npm/sh (see test/helpers/spawn-cli.ts), so
// only "node <absolute .js/.mjs entry point>" is reachable there, never a
// PATH lookup for the tool's own binary name. The fixture directories are
// committed under test/fixtures/ and nest inside this package (see
// test/fixtures/README.md), so resolving them from the worktree root via
// __dirname is safe here: this is the one place a CLI test's cwd is
// inside the real package tree rather than a throwaway mkdtemp, and the
// tools it runs come from this package's own installed node_modules, not
// from anything a repository could plant on PATH.
describe("cli verify: live integration against real tools from node_modules", () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const PKG_ROOT = path.join(__dirname, "..");
  const FIXTURES_DIR = path.join(__dirname, "fixtures");
  const NODE_MODULES = path.join(PKG_ROOT, "node_modules");

  it("vitest fixture: detector vitest, at least one failure with file and name populated", async () => {
    const cwd = path.join(FIXTURES_DIR, "vitest-project");
    const logDir = makeTmpDir();
    const vitestEntry = path.join(NODE_MODULES, "vitest", "vitest.mjs");
    // try/finally, not an in-body cleanup at the end of the test: an
    // assertion failure above would otherwise skip the rmSync and leave
    // the transform cache node_modules/.vite behind under this fixture,
    // which ships no node_modules of its own (see test/fixtures/.gitignore).
    try {
      const run = await spawnCli([
        "-C",
        cwd,
        "-l",
        logDir,
        "verify",
        "-x",
        `test=node ${vitestEntry} run`,
      ]);
      const parsed = JSON.parse(run.stdout);
      const check = parsed.checks.find(
        (c: { name: string }) => c.name === "test",
      );
      expect(check.detector).toBe("vitest");
      expect(check.summary.failed).toBeGreaterThanOrEqual(1);
      expect(check.failures[0].file).toBeTruthy();
      expect(check.failures[0].name).toBeTruthy();
    } finally {
      fs.rmSync(path.join(cwd, "node_modules"), {
        recursive: true,
        force: true,
      });
    }
  }, 20000);

  it("tsc fixture: detector tsc, at least one failure with file populated", async () => {
    const cwd = path.join(FIXTURES_DIR, "tsc-project");
    const logDir = makeTmpDir();
    const tscEntry = path.join(NODE_MODULES, "typescript", "bin", "tsc");
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-x",
      `typecheck=node ${tscEntry} --noEmit --pretty false`,
    ]);
    const parsed = JSON.parse(run.stdout);
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "typecheck",
    );
    expect(check.detector).toBe("tsc");
    expect(check.summary.errors).toBeGreaterThanOrEqual(1);
    expect(check.failures[0].file).toBeTruthy();
  }, 20000);

  it("eslint fixture: detector eslint, at least one failure with file populated", async () => {
    const cwd = path.join(FIXTURES_DIR, "eslint-project");
    const logDir = makeTmpDir();
    const eslintEntry = path.join(NODE_MODULES, "eslint", "bin", "eslint.js");
    const run = await spawnCli([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-x",
      `lint=node ${eslintEntry} .`,
    ]);
    const parsed = JSON.parse(run.stdout);
    const check = parsed.checks.find(
      (c: { name: string }) => c.name === "lint",
    );
    expect(check.detector).toBe("eslint");
    expect(check.summary.errors).toBeGreaterThanOrEqual(1);
    expect(check.failures[0].file).toBeTruthy();
  }, 20000);
});

describe("parseExecOverride", () => {
  it("splits name=command at the first `=` only, preserving an `=` inside the command", () => {
    const result = parseExecOverride("e=FOO=bar cmd", {});
    expect(result).toEqual({ e: "FOO=bar cmd" });
  });

  it("accumulates repeated -x flags into one object, keyed by name", () => {
    const first = parseExecOverride("a=echo 1", {});
    const second = parseExecOverride("b=echo 2", first);
    expect(second).toEqual({ a: "echo 1", b: "echo 2" });
  });

  it("rejects a value with an empty name (leading `=`)", () => {
    expect(() => parseExecOverride("=x", {})).toThrow();
  });

  it("rejects a value with no `=` at all", () => {
    expect(() => parseExecOverride("noequals", {})).toThrow();
  });
});

describe("parsePassRegexOverride", () => {
  it("splits name=regex at the first `=` only, preserving an `=` inside the pattern", () => {
    const result = parsePassRegexOverride("e=^OK\\(a=b\\)", {});
    expect(Object.keys(result)).toEqual(["e"]);
    expect(result.e.source).toBe("^OK\\(a=b\\)");
  });

  it("accumulates repeated --pass-regex flags into one object, keyed by name", () => {
    const first = parsePassRegexOverride("a=^A$", {});
    const second = parsePassRegexOverride("b=^B$", first);
    expect(Object.keys(second)).toEqual(["a", "b"]);
    expect(second.a.source).toBe("^A$");
    expect(second.b.source).toBe("^B$");
  });

  it("rejects a value with an empty name (leading `=`)", () => {
    expect(() => parsePassRegexOverride("=x", {})).toThrow();
  });

  it("rejects a value with no `=` at all", () => {
    expect(() => parsePassRegexOverride("noequals", {})).toThrow();
  });

  it("rejects an empty pattern (e.g. a stray trailing `=`), which would otherwise match any output", () => {
    expect(() => parsePassRegexOverride("unit=", {})).toThrow(
      /--pass-regex: empty pattern for check "unit" would match any output/,
    );
  });

  it("rejects an unparseable pattern, naming both the check and the pattern", () => {
    expect(() => parsePassRegexOverride("mycheck=(", {})).toThrow(
      /--pass-regex must be a valid regular expression for check "mycheck".*got "\("/,
    );
  });

  it("always compiles with the `m` flag, like the shared compilePassRegex", () => {
    const result = parsePassRegexOverride("a=^OK", {});
    expect(result.a.flags).toBe("m");
  });

  it("a repeated --pass-regex for the same check name replaces the earlier one, last-wins", () => {
    const first = parsePassRegexOverride("a=^FIRST$", {});
    const second = parsePassRegexOverride("a=^SECOND$", first);
    expect(Object.keys(second)).toEqual(["a"]);
    expect(second.a.source).toBe("^SECOND$");
  });
});

describe("classifyStdoutError", () => {
  it("maps EPIPE to the pending success exit code, with no stderr line", () => {
    const result = classifyStdoutError(
      { name: "Error", message: "EPIPE", code: "EPIPE" },
      0,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderrLine).toBeUndefined();
  });

  it("maps a non-EPIPE stdout error to exit 2 with one stderr line naming the code", () => {
    const result = classifyStdoutError(
      { name: "Error", message: "permission denied", code: "EACCES" },
      0,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderrLine).toContain("EACCES");
    expect(
      result.stderrLine?.split("\n").filter((l) => l.length > 0).length,
    ).toBe(1);
  });
});

describe("writeAndExitTo", () => {
  function fakeSink(err?: NodeJS.ErrnoException): {
    sink: StdoutSink;
    written: string[];
  } {
    const written: string[] = [];
    return {
      written,
      sink: {
        write(data, callback) {
          written.push(data);
          callback(err ?? null);
          return true;
        },
      },
    };
  }

  it("exits 2 and names the code on stderr when the write callback reports a non-EPIPE failure", () => {
    const err: NodeJS.ErrnoException = Object.assign(
      new Error("permission denied"),
      { code: "EACCES" },
    );
    const { sink, written } = fakeSink(err);
    const exits: number[] = [];
    const stderr: string[] = [];
    writeAndExitTo(
      "payload",
      0,
      sink,
      (code) => exits.push(code),
      (line) => stderr.push(line),
    );
    expect(written).toEqual(["payload"]);
    expect(exits).toEqual([2]);
    expect(stderr.join("")).toContain("EACCES");
  });

  it("keeps the command's own exit code and says nothing on stderr when the write callback reports EPIPE", () => {
    const err: NodeJS.ErrnoException = Object.assign(new Error("EPIPE"), {
      code: "EPIPE",
    });
    const { sink } = fakeSink(err);
    const exits: number[] = [];
    const stderr: string[] = [];
    writeAndExitTo(
      "payload",
      1,
      sink,
      (code) => exits.push(code),
      (line) => stderr.push(line),
    );
    expect(exits).toEqual([1]);
    expect(stderr).toEqual([]);
  });

  it("exits with the command's own code when the write succeeds", () => {
    const { sink } = fakeSink();
    const exits: number[] = [];
    writeAndExitTo(
      "payload",
      1,
      sink,
      (code) => exits.push(code),
      () => {},
    );
    expect(exits).toEqual([1]);
  });
});

describe("mapTopLevelError", () => {
  const global: ResolvedGlobal = {
    format: "json",
    cwd: "/tmp",
    maxChars: 8000,
    logDir: "",
  };

  it("maps a plain Error to status: error, exit 2", () => {
    const { envelope, exitCode } = mapTopLevelError(
      new Error("boom"),
      global,
      Date.now(),
    );
    expect(envelope.status).toBe("error");
    expect(exitCode).toBe(2);
    expect((envelope as { message?: string }).message).toBe("boom");
    expect(envelope.command).toBe("unknown");
  });

  it("maps a UsageError to status: usage_error, exit 2", () => {
    const { envelope, exitCode } = mapTopLevelError(
      new UsageError("bad flag"),
      global,
      Date.now(),
    );
    expect(envelope.status).toBe("usage_error");
    expect(exitCode).toBe(2);
    expect((envelope as { message?: string }).message).toBe("bad flag");
    expect(envelope.command).toBe("unknown");
  });

  it("maps a CommanderError to status: usage_error, exit 2", () => {
    const err = new CommanderError(
      1,
      "commander.unknownOption",
      "unknown option",
    );
    const { envelope, exitCode } = mapTopLevelError(err, global, Date.now());
    expect(envelope.status).toBe("usage_error");
    expect(exitCode).toBe(2);
    expect((envelope as { message?: string }).message).toBe("unknown option");
    expect(envelope.command).toBe("unknown");
  });

  it("reports a resolved command beside every error class, without inventing one", () => {
    const cases: unknown[] = [
      new CommanderError(1, "commander.missingMandatoryOptionValue", "no --x"),
      new UsageError("bad flag"),
      new Error("boom"),
    ];
    for (const err of cases) {
      const { envelope } = mapTopLevelError(
        err,
        global,
        Date.now(),
        false,
        "hygiene",
      );
      expect(envelope.command).toBe("hygiene");
    }
    // The default stays `unknown` (an omitted command is never guessed).
    const { envelope } = mapTopLevelError(
      new UsageError("x"),
      global,
      0,
      false,
    );
    expect(envelope.command).toBe("unknown");
  });
});

describe("usage-error command resolution (CLI)", () => {
  function gitRepo(): string {
    const dir = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@example.com"], {
      cwd: dir,
    });
    execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "a.txt"), "x\n");
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: dir });
    return dir;
  }

  it("a UsageError thrown by a subcommand action names that subcommand", async () => {
    const run = await spawnCli([
      "-C",
      gitRepo(),
      "hygiene",
      "--base",
      "HEAD",
      "--intended-deletion",
      "p=0",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.command).toBe("hygiene");
  });

  it("a missing required option names the subcommand whose parsing failed", async () => {
    const run = await spawnCli(["-C", gitRepo(), "drift", "--head", "HEAD"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.command).toBe("drift");
    expect(parsed.message).toContain("required option '--base");
  });

  it("an unknown subcommand and a bad global option stay command: unknown", async () => {
    for (const args of [
      ["nosuch"],
      ["--bogus", "drift"],
      ["--max-chars", "x", "hygiene", "--base", "HEAD"],
    ]) {
      const run = await spawnCli(args);
      expect(run.code).toBe(2);
      const parsed = JSON.parse(run.stdout);
      expect(parsed.status).toBe("usage_error");
      expect(parsed.command).toBe("unknown");
    }
  });

  it("an invalid option value or an unknown option inside a known subcommand names that subcommand", async () => {
    const cases: Array<[string[], string, string]> = [
      [
        ["verify", "-c", "true", "--max-failures", "abc"],
        "verify",
        "--max-failures",
      ],
      [["verify", "-c", "true", "--bogus"], "verify", "unknown option"],
      // An empty -c parses; the failing token is the invalid 0 value.
      [["verify", "-c", "", "--max-failures", "0"], "verify", "0"],
      [
        ["hygiene", "--base", "HEAD", "--max-delete-percent", "x"],
        "hygiene",
        "max-delete-percent",
      ],
    ];
    for (const [args, name, needle] of cases) {
      const run = await spawnCli(["-C", gitRepo(), ...args]);
      expect(run.code).toBe(2);
      const parsed = JSON.parse(run.stdout);
      expect(parsed.status).toBe("usage_error");
      expect(parsed.command).toBe(name);
      expect(parsed.message).toContain(needle);
    }
  });

  it("the one-line usage view names the subcommand for an invalid value, whatever side of the failing token --summary sits on", async () => {
    const verify = await spawnCli([
      "-C",
      gitRepo(),
      "verify",
      "-c",
      "true",
      "--max-failures",
      "abc",
      "--summary",
    ]);
    expect(verify.code).toBe(2);
    expect(() => JSON.parse(verify.stdout)).toThrow();
    expect(verify.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(verify.stdout).toContain("command=verify");
    const hygiene = await spawnCli([
      "-C",
      gitRepo(),
      "hygiene",
      "--base",
      "HEAD",
      "--summary",
      "--max-delete-percent",
      "x",
    ]);
    expect(hygiene.code).toBe(2);
    expect(() => JSON.parse(hygiene.stdout)).toThrow();
    expect(hygiene.stdout.trimEnd().split("\n")).toHaveLength(1);
    expect(hygiene.stdout).toContain("command=hygiene");
  });

  it("a --summary token that is not in flag position keeps the JSON envelope: another option's value, or an operand after --", async () => {
    const cases: Array<[string, string[]]> = [
      [
        "value of the preceding value-taking option",
        ["hygiene", "--base", "--summary", "--max-delete-percent", "x"],
      ],
      [
        "operand after the bare -- separator",
        [
          "hygiene",
          "--base",
          "HEAD",
          "--max-delete-percent",
          "x",
          "--",
          "--summary",
        ],
      ],
    ];
    for (const [label, args] of cases) {
      const run = await spawnCli(["-C", gitRepo(), ...args]);
      expect(run.code, label).toBe(2);
      const parsed = JSON.parse(run.stdout);
      expect(parsed.status, label).toBe("usage_error");
      expect(parsed.command, label).toBe("hygiene");
    }
  });

  it("a competing --print token keeps the JSON envelope even when its own value failed to parse (the view is decided from raw argv)", async () => {
    const space = await spawnCli([
      "-C",
      gitRepo(),
      "hygiene",
      "--base",
      "HEAD",
      "--summary",
      "--print",
      "x",
    ]);
    expect(space.code).toBe(2);
    const parsed = JSON.parse(space.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.command).toBe("hygiene");
    expect(parsed.message).toContain("unknown field");
    const eq = await spawnCli([
      "-C",
      gitRepo(),
      "hygiene",
      "--base",
      "HEAD",
      "--summary",
      "--print=status",
    ]);
    expect(eq.code).toBe(2);
    expect(JSON.parse(eq.stdout).message).toContain("mutually exclusive");
  });

  it("--summary on a subcommand that supports it prints the one-line totals form for a usage error, exit 2", async () => {
    const repo = gitRepo();
    const json = await spawnCli([
      "-C",
      repo,
      "hygiene",
      "--base",
      "HEAD",
      "--intended-deletion",
      "p=0",
    ]);
    const parsed = JSON.parse(json.stdout);
    const view = await spawnCli([
      "-C",
      repo,
      "hygiene",
      "--base",
      "HEAD",
      "--intended-deletion",
      "p=0",
      "--summary",
    ]);
    expect(view.code).toBe(2);
    expect(view.stdout).toBe(
      `totals: status=usage_error command=hygiene reason=usage_error message=${parsed.message}\n`,
    );
    expect(() => JSON.parse(view.stdout)).toThrow();
  });

  it("a parse-level usage error with --summary prints the one-line form too", async () => {
    const run = await spawnCli([
      "-C",
      gitRepo(),
      "hygiene",
      "--head",
      "HEAD",
      "--summary",
    ]);
    expect(run.code).toBe(2);
    const lines = run.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      "totals: status=usage_error command=hygiene reason=usage_error message=error: required option '--base <rev>' not specified",
    );
  });

  it("--summary competing with another view flag keeps the JSON envelope", async () => {
    const run = await spawnCli([
      "-C",
      gitRepo(),
      "hygiene",
      "--base",
      "HEAD",
      "--summary",
      "--print",
      "status",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).toContain("mutually exclusive");
  });

  it("patch has no --summary: the flag is a usage error and the JSON envelope stays", async () => {
    const run = await spawnCli(["patch", "--summary"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).toContain("unknown option '--summary'");
  });
});

describe("renderUsageErrorSummaryLine", () => {
  it("prints the single `totals:` line with the fields named in order", () => {
    expect(
      renderUsageErrorSummaryLine("hygiene", "usage_error", "bad flag"),
    ).toBe(
      "totals: status=usage_error command=hygiene reason=usage_error message=bad flag\n",
    );
  });

  it("shows control characters of the message, command and reason as visible escapes", () => {
    expect(
      renderUsageErrorSummaryLine(
        "dr\u001bift",
        "re\u0007ason",
        "bad \u001b]0;pwn\u0007 flag\u009b",
      ),
    ).toBe(
      "totals: status=usage_error command=dr\\x1bift reason=re\\x07ason message=bad \\x1b]0;pwn\\x07 flag\\u009b\n",
    );
  });

  it("collapses newlines (and other whitespace runs) out of the message", () => {
    const line = renderUsageErrorSummaryLine(
      "drift",
      "format_conflict",
      "first line\n  second line\tstill one\n",
    );
    expect(line).toBe(
      "totals: status=usage_error command=drift reason=format_conflict message=first line second line still one\n",
    );
    expect(line.split("\n")).toHaveLength(2); // text plus its own newline
  });
});

describe("withOptionHint", () => {
  it("appends the -f text alias hint to an unknown-option message naming --text", () => {
    expect(withOptionHint("error: unknown option '--text'")).toBe(
      "error: unknown option '--text' (use -f text)",
    );
  });

  it("leaves an unknown-option message with no known alias unchanged", () => {
    const message = "error: unknown option '--bogus'";
    expect(withOptionHint(message)).toBe(message);
  });

  it("adds the --file hint to an invalid -f value that looks like a path (contains /)", () => {
    const message =
      'error: option \'-f, --format <format>\' argument \'src/foo.js\' is invalid. format must be "json" or "text" (got "src/foo.js")';
    expect(withOptionHint(message)).toBe(
      `${message} (probe's file option is --file; -f is the global --format)`,
    );
  });

  it("adds the --file hint to an invalid -f value that looks like a path (ends in a file extension, no slash)", () => {
    const message =
      'error: option \'-f, --format <format>\' argument \'mutant.patch\' is invalid. format must be "json" or "text" (got "mutant.patch")';
    expect(withOptionHint(message)).toBe(
      `${message} (probe's file option is --file; -f is the global --format)`,
    );
  });

  it("does not add the --file hint to an invalid -f value that is not path-like", () => {
    const message =
      'error: option \'-f, --format <format>\' argument \'xml\' is invalid. format must be "json" or "text" (got "xml")';
    expect(withOptionHint(message)).toBe(message);
  });

  it("leaves an unrelated message unchanged", () => {
    const message = "cwd does not exist: /nope";
    expect(withOptionHint(message)).toBe(message);
  });
});

describe("writeFullVerifyResult", () => {
  function makeResult(overrides: Partial<VerifyResult> = {}): VerifyResult {
    const fullFailures = Array.from({ length: 30 }, (_, i) => ({
      message: `f${i}`,
    }));
    const fullChecks: CheckResult[] = [
      {
        name: "test",
        source: "script",
        status: "fail",
        exitCode: 1,
        durationMs: 1,
        timedOut: false,
        summary: { passed: 0, failed: 30, skipped: 0, errors: 0, warnings: 0 },
        failures: fullFailures,
      },
    ];
    return {
      status: "fail",
      checks: [{ ...fullChecks[0], failures: fullFailures.slice(0, 20) }],
      totalDurationMs: 1,
      warnings: [],
      logs: [],
      truncatedByMaxFailures: true,
      fullChecks,
      ...overrides,
    };
  }

  it("writes the uncapped checks to verify-full-<runId>.json, pushes its path onto logs, and sets envelopePatch.truncated", () => {
    const logDir = makeTmpDir();
    const result = makeResult();
    const logs: string[] = [];
    const warnings: string[] = [];
    const envelopePatch: { truncated?: true } = {};

    writeFullVerifyResult(
      result,
      envelopePatch,
      logs,
      warnings,
      logDir,
      "run-a",
    );

    expect(envelopePatch.truncated).toBe(true);
    expect(logs).toHaveLength(1);
    const fullResultPath = logs[0];
    expect(fullResultPath).toContain("verify-full-run-a.json");
    expect(fs.existsSync(fullResultPath)).toBe(true);
    const written = JSON.parse(fs.readFileSync(fullResultPath, "utf8")) as {
      checks: CheckResult[];
    };
    expect(written.checks[0].failures).toHaveLength(30);
    expect(warnings).toEqual([]);
  });

  it("is a no-op when nothing was truncated", () => {
    const logDir = makeTmpDir();
    const result = makeResult({ truncatedByMaxFailures: false });
    const logs: string[] = [];
    const warnings: string[] = [];
    const envelopePatch: { truncated?: true } = {};

    writeFullVerifyResult(
      result,
      envelopePatch,
      logs,
      warnings,
      logDir,
      "run-a",
    );

    expect(envelopePatch.truncated).toBeUndefined();
    expect(logs).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("two calls with different run ids produce different paths, each holding its own checks", () => {
    const logDir = makeTmpDir();
    const resultA = makeResult();
    const resultB = makeResult({
      fullChecks: [
        {
          name: "lint",
          source: "script",
          status: "fail",
          exitCode: 1,
          durationMs: 1,
          timedOut: false,
          summary: {
            passed: 0,
            failed: 5,
            skipped: 0,
            errors: 0,
            warnings: 0,
          },
          failures: Array.from({ length: 5 }, (_, i) => ({
            message: `lint-f${i}`,
          })),
        },
      ],
    });
    const logsA: string[] = [];
    const logsB: string[] = [];
    const warningsA: string[] = [];
    const warningsB: string[] = [];
    const patchA: { truncated?: true } = {};
    const patchB: { truncated?: true } = {};

    writeFullVerifyResult(resultA, patchA, logsA, warningsA, logDir, "run-a");
    writeFullVerifyResult(resultB, patchB, logsB, warningsB, logDir, "run-b");

    expect(logsA[0]).not.toBe(logsB[0]);
    const writtenA = JSON.parse(fs.readFileSync(logsA[0], "utf8")) as {
      checks: CheckResult[];
    };
    const writtenB = JSON.parse(fs.readFileSync(logsB[0], "utf8")) as {
      checks: CheckResult[];
    };
    expect(writtenA.checks[0].name).toBe("test");
    expect(writtenB.checks[0].name).toBe("lint");
    expect(writtenB.checks[0].failures).toHaveLength(5);
  });

  it("an unwritable log directory never swallows the write failure: truncated is still set and a warning names the directory and error", () => {
    const parentDir = makeTmpDir();
    const logDir = path.join(parentDir, "unwritable");
    fs.mkdirSync(logDir);
    fs.chmodSync(logDir, 0o500);
    try {
      const result = makeResult();
      const logs: string[] = [];
      const warnings: string[] = [];
      const envelopePatch: { truncated?: true } = {};

      writeFullVerifyResult(
        result,
        envelopePatch,
        logs,
        warnings,
        path.join(logDir, "nested"),
        "run-a",
      );

      expect(envelopePatch.truncated).toBe(true);
      expect(logs).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(path.join(logDir, "nested"));
    } finally {
      fs.chmodSync(logDir, 0o700);
    }
  });
});

describe("cli: probe", () => {
  function git(cwd: string, args: string[]): void {
    execFileSync("git", args, { cwd });
  }

  function initRepo(): string {
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    return repo;
  }

  function commitAll(repo: string): void {
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "x"]);
  }

  it("--link naming a directory that does not exist is usage_error/link_source_not_found, exit 2, on the CLI (GitHub issue #242, AC-001's own exit code)", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "fixture.js"), "module.exports = {};\n");
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "1",
      "-r",
      "x",
      "-t",
      "true",
      "--link",
      "does/not/exist",
    ]);

    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("link_source_not_found");
  });

  it("refuses a missing --link source under -i inplace too: the check runs before any isolation decision, not only for -i worktree's default", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "fixture.js"), "module.exports = {};\n");
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "1",
      "-r",
      "x",
      "-t",
      "true",
      "-i",
      "inplace",
      "--link",
      "does/not/exist",
    ]);

    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("link_source_not_found");
    // Nothing about -i inplace's own mutation ever started: the
    // fixture is untouched.
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(
      "module.exports = {};\n",
    );
  });

  it("defaults to -i worktree: killed, isolation.mode worktree, syncedTrackedFiles 0, node_modules listed in linked, and the working tree untouched (the acceptance-criterion CLI shape)", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const assert = require('node:assert');",
        "const { isPositive } = require('./fixture.js');",
        "assert.strictEqual(isPositive(5), true);",
        "assert.strictEqual(isPositive(-5), false);",
        "",
      ].join("\n"),
    );
    fs.mkdirSync(path.join(repo, "node_modules"));
    fs.writeFileSync(
      path.join(repo, "node_modules", "marker.txt"),
      "present\n",
    );
    fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
    commitAll(repo);
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    // No -i: worktree is now the default.
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      "node fixture.test.js",
    ]);

    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.command).toBe("probe");
    expect(parsed.status).toBe("killed");
    expect(parsed.isolation.mode).toBe("worktree");
    expect(parsed.isolation.syncedTrackedFiles).toBe(0);
    expect(parsed.isolation.linked).toContain(path.join(repo, "node_modules"));
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("reports killed, exit 0, for a fixture whose test catches the mutant (the acceptance-criterion CLI shape)", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const assert = require('node:assert');",
        "const { isPositive } = require('./fixture.js');",
        "assert.strictEqual(isPositive(5), true);",
        "assert.strictEqual(isPositive(-5), false);",
        "",
      ].join("\n"),
    );
    commitAll(repo);
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const run = await spawnCli([
      "-C",
      repo,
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
    ]);

    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("killed");
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("reports survived, exit 1, for a fixture whose test does not catch the mutant", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "function unused(n) {",
        "  return n * 2;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const assert = require('node:assert');",
        "const { isPositive } = require('./fixture.js');",
        "assert.strictEqual(isPositive(5), true);",
        "assert.strictEqual(isPositive(-5), false);",
        "",
      ].join("\n"),
    );
    commitAll(repo);
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "5",
      "-r",
      "  return n * 3;",
      "-t",
      "node fixture.test.js",
      "-i",
      "inplace",
    ]);

    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("survived");
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("a failing baseline reports status: baseline_failed with a mutation_probe object (result: not_run, a reason) and baseline.exitCode, exit 2", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      "exit 1",
      "-i",
      "inplace",
    ]);

    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("baseline_failed");
    expect(parsed.reason).toBe("baseline_failed");
    expect(parsed.baseline.exitCode).toBe(1);
    expect(parsed.mutation_probe.result).toBe("not_run");
    expect(typeof parsed.mutation_probe.reason).toBe("string");
    expect(typeof parsed.mutation_probe.result).toBe("string");
  });

  it("a --pre that fails during the (still unmutated) baseline reports a mutation_probe object (result: not_run, reason: pre_failed), exit 2", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      "node -e 1",
      "--pre",
      "exit 1",
      "-i",
      "inplace",
    ]);

    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("inconclusive");
    expect(parsed.reason).toBe("pre_failed");
    expect(typeof parsed.mutation_probe.result).toBe("string");
    expect(parsed.mutation_probe.result).toBe("not_run");
    expect(parsed.mutation_probe.reason).toBe("pre_failed");
  });

  it("a baseline that rewrites the target reports a mutation_probe object (result: not_run, reason: target_changed_during_baseline), exit 2", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      "node -e \"require('fs').writeFileSync('fixture.js', 'REWRITTEN')\"",
      "-i",
      "inplace",
    ]);

    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("inconclusive");
    expect(parsed.reason).toBe("target_changed_during_baseline");
    expect(typeof parsed.mutation_probe.result).toBe("string");
    expect(parsed.mutation_probe.result).toBe("not_run");
    expect(parsed.mutation_probe.reason).toBe("target_changed_during_baseline");
  });

  it("a --file that does not exist is usage_error/file_not_found under command probe, with the path in a warning", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "placeholder.js"), "x\n");
    commitAll(repo);
    const missing = path.join(repo, "does-not-exist.js");
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "does-not-exist.js",
      "-n",
      "1",
      "-r",
      "y",
      "-t",
      "node -e 1",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.command).toBe("probe");
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("file_not_found");
    expect((parsed.warnings as string[]).some((w) => w.includes(missing))).toBe(
      true,
    );
  });

  it("-t/--test is required without --plan: exit 2, usage_error, message naming the flag", async () => {
    // `-t` is optional at the option-parser level so `--plan` can supply
    // it instead; the action checks it. Without the check a probe with
    // no test command would run its baseline against `undefined`.
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      "const a = 1;\nconst b = 2;\n",
    );
    commitAll(repo);
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "const b = 3;",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    // Thrown out of the action rather than by the option parser, so the
    // top-level mapper builds this envelope and the message is in
    // `message` (`command` is "unknown" there, as for every UsageError
    // raised past option parsing).
    expect(parsed.message).toContain("-t/--test is required");
    expect(parsed.message).toContain("--plan");
  });

  it("--env NAME=VALUE reaches the baseline and the mutant run; without it the same command fails the baseline", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    commitAll(repo);
    const testCommand =
      "node -e \"process.exit(process.env.PROBE_MARKER === '1' ? 0 : 1)\"";

    const withEnv = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      testCommand,
      "-i",
      "inplace",
      "--env",
      "PROBE_MARKER=1",
    ]);
    const parsedWithEnv = JSON.parse(withEnv.stdout);
    // The command never reads the mutated file, only PROBE_MARKER, so a
    // real verdict (not baseline_failed) is what proves the baseline saw
    // the override; "survived" is the correct verdict for a mutant this
    // command cannot react to.
    expect(parsedWithEnv.status).toBe("survived");
    expect(parsedWithEnv.test.env).toEqual({ PROBE_MARKER: "1" });
    // The run-level echo mirrors what was requested, independent of
    // which phase actually ran: present here too, not only under
    // `test.env`.
    expect(parsedWithEnv.env).toEqual({ PROBE_MARKER: "1" });

    const withoutEnv = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      testCommand,
      "-i",
      "inplace",
    ]);
    const parsedWithoutEnv = JSON.parse(withoutEnv.stdout);
    expect(parsedWithoutEnv.status).toBe("baseline_failed");
  });

  it("--env with no '=' or an empty name is a usage error", async () => {
    const noEquals = await spawnCli(["probe", "--env", "FOO", "-t", "true"]);
    expect(noEquals.code).toBe(2);
    expect(JSON.parse(noEquals.stdout).status).toBe("usage_error");

    const emptyName = await spawnCli([
      "probe",
      "--env",
      "=value",
      "-t",
      "true",
    ]);
    expect(emptyName.code).toBe(2);
    expect(JSON.parse(emptyName.stdout).status).toBe("usage_error");
  });

  it("--require-baseline-evidence with an unparseable regex is a usage error, exit 2 (task 273b3851)", async () => {
    const run = await spawnCli([
      "probe",
      "--require-baseline-evidence",
      "(",
      "-t",
      "true",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
  });

  it("--env combined with --plan is applied to the baseline and every mutant, the same as the single form (agent-dx follow-up: --env used to be refused outright alongside --plan)", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    commitAll(repo);
    const testCommand =
      "node -e \"process.exit(process.env.PROBE_MARKER === '1' ? 0 : 1)\"";
    const planPath = path.join(repo, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        test: testCommand,
        isolation: "inplace",
        mutants: [{ file: "fixture.js", line: 2, replace: "  return false;" }],
      }),
    );

    // Without --env the baseline itself never sees PROBE_MARKER, so it
    // fails before any mutant is applied -- proving the flag is what
    // makes the difference below, not a fixture accident.
    const withoutEnv = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      planPath,
    ]);
    const parsedWithoutEnv = JSON.parse(withoutEnv.stdout);
    expect(parsedWithoutEnv.status).toBe("inconclusive");
    expect(parsedWithoutEnv.reason).toBe("baseline_failed");

    const withEnv = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      planPath,
      "--env",
      "PROBE_MARKER=1",
      // A credential-shaped name, the same as the single form's own
      // redaction test above, but exercised through `--plan`: this run
      // targets `probePlan`'s own `redactEnvOverrides(opts.env)` call
      // (a plan-only code path the single form's test above never
      // reaches), proving the plan's top-level `env` echo and each
      // mutant's `test.env` redact it too, not only echo whatever was
      // asked for verbatim.
      "--env",
      "API_TOKEN=s3cr3t",
    ]);
    const parsedWithEnv = JSON.parse(withEnv.stdout);
    // The command never reads the mutated file, only PROBE_MARKER, so a
    // real verdict (not baseline_failed) proves the baseline saw the
    // override; "survived" is the correct verdict for a mutant this
    // command cannot react to (default --expect fail, so this is also a
    // finding, exit 1).
    expect(parsedWithEnv.status).toBe("survived");
    expect(parsedWithEnv.plan.results[0].status).toBe("survived");
    expect(parsedWithEnv.plan.results[0].test.env).toEqual({
      PROBE_MARKER: "1",
      API_TOKEN: "<redacted>",
    });
    // The run-level echo mirrors what was requested, the same as the
    // single form's own top-level `env` -- a sibling of `plan`, not
    // inside it.
    expect(parsedWithEnv.env).toEqual({
      PROBE_MARKER: "1",
      API_TOKEN: "<redacted>",
    });
    const savedPath = parsedWithEnv.logs.find((entry: string) =>
      path.basename(entry).startsWith("result-full-"),
    );
    expect(savedPath).toBeDefined();
    const saved = JSON.parse(fs.readFileSync(savedPath, "utf8"));
    expect(saved.env).toEqual(parsedWithEnv.env);
    expect(saved.plan.results[0].test.env).toEqual(
      parsedWithEnv.plan.results[0].test.env,
    );
    expect(fs.readFileSync(savedPath, "utf8")).not.toContain("s3cr3t");

    // The raw secret never appears anywhere in the serialized envelope
    // (not just in the two fields checked by name above): a redaction
    // that missed a third echo, or that redacted the run-level `env` but
    // not `test.env` (or vice versa), would still leave this assertion
    // green if it only checked field equality against a value that
    // happened not to be the raw secret.
    expect(withEnv.stdout).not.toContain("s3cr3t");
  });

  it("--require-baseline-evidence combined with --plan is allowed and threaded through to the plan's own shared baseline", async () => {
    // Round-2 review finding: the flag used to be refused outright
    // alongside --plan (PLAN_EXCLUSIVE_OPTIONS in cli.ts), even though a
    // plan runs every mutant against ONE shared baseline -- there is no
    // second source for this value to conflict with. Proven end to end
    // here, through the built CLI, not just the library: a plan whose
    // baseline output does NOT match the given pattern refuses at the
    // plan's own top level (`inconclusive`/`baseline_evidence_not_matched`),
    // never a `usage_error` -- which is exactly what a caller would see
    // again if the flag were still in PLAN_EXCLUSIVE_OPTIONS.
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      "module.exports = { flag: true };\n",
    );
    commitAll(repo);
    const planPath = path.join(repo, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        test: "node -e \"console.log('ready')\"",
        isolation: "inplace",
        mutants: [
          {
            file: "fixture.js",
            line: 1,
            replace: "module.exports = { flag: false };",
          },
        ],
      }),
    );
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      planPath,
      "--require-baseline-evidence",
      "this text never appears",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("inconclusive");
    expect(parsed.reason).toBe("baseline_evidence_not_matched");
  });

  // Fake phpunit-style runner, shared by every --pass-regex test below
  // (GitHub issue #225): a green suite that still exits 1 over
  // deprecation notices.
  const RUNNER_JS = [
    "function summary() {",
    '  return "OK (3 tests, 5 assertions)";',
    "}",
    "console.log(summary());",
    "process.exit(1);",
    "",
  ].join("\n");

  it("--pass-regex with an unparseable regex is a usage error, exit 2", async () => {
    const run = await spawnCli(["probe", "--pass-regex", "(", "-t", "true"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
  });

  it("--pass-regex: the fake phpunit-style runner reports baseline_failed without the flag, and killed with it", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "runner.js"), RUNNER_JS);
    commitAll(repo);

    const without = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "runner.js",
      "-n",
      "2",
      "-r",
      '  return "FAILURES!";',
      "-t",
      "node runner.js",
      "-i",
      "inplace",
    ]);
    expect(JSON.parse(without.stdout).status).toBe("baseline_failed");

    const withRegex = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "runner.js",
      "-n",
      "2",
      "-r",
      '  return "FAILURES!";',
      "-t",
      "node runner.js",
      "-i",
      "inplace",
      "--pass-regex",
      "^OK \\(",
    ]);
    const parsedWithRegex = JSON.parse(withRegex.stdout);
    expect(parsedWithRegex.status).toBe("killed");
    expect(parsedWithRegex.baseline.exitCode).toBe(1);
  });

  it("--pass-regex is compiled with the m flag: a header line ahead of the summary still lets ^OK \\( match per-line, not only at the whole buffer's start", async () => {
    const repo = initRepo();
    // Same fake phpunit-style runner, with a version banner printed
    // BEFORE the green summary -- real phpunit's own shape. Without the
    // `m` flag, `^` anchors to the whole combined buffer's first
    // character (the banner line), and `^OK \(` can never match this
    // baseline at all.
    const HEADER_RUNNER_JS = [
      'console.log("PHPUnit 9.6.13 by Sebastian Bergmann and contributors.");',
      ...RUNNER_JS.split("\n"),
    ].join("\n");
    fs.writeFileSync(path.join(repo, "runner.js"), HEADER_RUNNER_JS);
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "runner.js",
      "-n",
      "3",
      "-r",
      '  return "FAILURES!";',
      "-t",
      "node runner.js",
      "-i",
      "inplace",
      "--pass-regex",
      "^OK \\(",
    ]);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.baseline.exitCode).toBe(1);
    expect(parsed.status).toBe("killed");
    expect(parsed.reason).toBeUndefined();
  });

  it("--pass-regex is allowed alongside --plan; plan.passWhen.regex is the plan-file equivalent, and a command-line --pass-regex wins when both are given", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "runner.js"), RUNNER_JS);
    commitAll(repo);
    const planPath = path.join(repo, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        test: "node runner.js",
        isolation: "inplace",
        passWhen: { regex: "^OK \\(" },
        mutants: [
          { file: "runner.js", line: 2, replace: '  return "FAILURES!";' },
        ],
      }),
    );

    const viaPlanField = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      planPath,
    ]);
    expect(JSON.parse(viaPlanField.stdout).status).toBe("killed");

    // A command-line --pass-regex that would NOT match wins over the
    // plan's own matching passWhen.regex: the baseline then genuinely
    // fails (exit 1, no match), proving the CLI value is the one used.
    const overridden = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      planPath,
      "--pass-regex",
      "this text never appears",
    ]);
    const parsedOverridden = JSON.parse(overridden.stdout);
    expect(parsedOverridden.status).toBe("inconclusive");
    expect(parsedOverridden.reason).toBe("baseline_failed");
  });

  it("probe --help documents --pass-regex", async () => {
    const run = await spawnCli(["probe", "--help"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("--pass-regex <regex>");
  });

  it("--env overrides are still visible on a baseline_failed run, at the run level, even though there is no test field", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "fixture.js"), "x\n");
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "1",
      "-r",
      "y",
      "-t",
      "exit 1",
      "-i",
      "inplace",
      "--env",
      "PROBE_MARKER=1",
    ]);

    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("baseline_failed");
    expect(parsed.test).toBeUndefined();
    expect(parsed.env).toEqual({ PROBE_MARKER: "1" });
  });

  it("--env values whose name looks like a credential are redacted, both at the run level and under test.env; other names are echoed verbatim", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      "node -e 1",
      "-i",
      "inplace",
      "--env",
      "GITHUB_TOKEN=super-secret",
      "--env",
      "NPM_TOKEN=npm-secret",
      "--env",
      "AWS_SECRET_ACCESS_KEY=aws-secret",
      "--env",
      "API_KEY=abc",
      "--env",
      "DATABASE_PASSWORD=hunter2",
      "--env",
      "MY_CREDENTIALS=xyz",
      // Plural forms of the same words: still their own `_`-delimited
      // segment, so still redacted.
      "--env",
      "MY_SECRETS=xyz",
      "--env",
      "API_KEYS=abc",
      "--env",
      "AUTH_TOKENS=super-secret",
      "--env",
      "PASSWORDS=hunter2",
      "--env",
      "PROBE_MARKER=1",
      // Negative space for the new word-boundary-anchored pattern: each
      // contains one of the redacted words as a substring, but not as
      // its own `_`-delimited segment, so neither is redacted.
      "--env",
      "TOKENIZER_MODEL=gpt-tokenizer",
      "--env",
      "KEYBOARD=qwerty",
    ]);

    const parsed = JSON.parse(run.stdout);
    const expectedRedacted = {
      GITHUB_TOKEN: "<redacted>",
      NPM_TOKEN: "<redacted>",
      AWS_SECRET_ACCESS_KEY: "<redacted>",
      API_KEY: "<redacted>",
      DATABASE_PASSWORD: "<redacted>",
      MY_CREDENTIALS: "<redacted>",
      MY_SECRETS: "<redacted>",
      API_KEYS: "<redacted>",
      AUTH_TOKENS: "<redacted>",
      PASSWORDS: "<redacted>",
      PROBE_MARKER: "1",
      TOKENIZER_MODEL: "gpt-tokenizer",
      KEYBOARD: "qwerty",
    };
    expect(parsed.env).toEqual(expectedRedacted);
    expect(parsed.test.env).toEqual(expectedRedacted);
    const savedPath = parsed.logs.find((entry: string) =>
      path.basename(entry).startsWith("result-full-"),
    );
    expect(savedPath).toBeDefined();
    const saved = JSON.parse(fs.readFileSync(savedPath, "utf8"));
    expect(saved.env).toEqual(expectedRedacted);
    expect(saved.test.env).toEqual(expectedRedacted);
    for (const secret of [
      "super-secret",
      "npm-secret",
      "aws-secret",
      "hunter2",
    ]) {
      expect(fs.readFileSync(savedPath, "utf8")).not.toContain(secret);
      expect(run.stdout).not.toContain(secret);
    }
  });

  it("exactly one mutant form is required: none given is usage_error, exit 2", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "fixture.js"), "x\n");
    commitAll(repo);
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "1",
      "-t",
      "node -e 1",
    ]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
  });

  it("-p's dry-run exec log paths (the git apply dry run and its --numstat check) are folded into the envelope's logs", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      ["function isPositive(n) {", "  return n > 0;", "}", ""].join("\n"),
    );
    commitAll(repo);
    const patchPath = path.join(repo, "mutant.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        " function isPositive(n) {",
        "-  return n > 0;",
        "+  return false;",
        " }",
      ].join("\n") + "\n",
    );

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "1",
      "-p",
      patchPath,
      "-t",
      "node -e 1",
    ]);

    const parsed = JSON.parse(run.stdout);
    const logs: string[] = parsed.logs;
    // At least the dry-run apply and its --numstat check, both under the
    // run's log dir, neither of them the baseline/test's own logPath.
    expect(logs.length).toBeGreaterThanOrEqual(2);
    for (const logPath of logs) {
      expect(fs.existsSync(logPath)).toBe(true);
    }
  });

  it.each([
    // A file/pattern forwarded through npm's own "--" separator is a
    // targeted command, not full-suite, whichever shape names it.
    ["npm test -- test/x.test.ts", false],
    ["npm test -- --coverage test/x.test.ts", false],
    // Nothing but flags after the separator: still full-suite. This is
    // what makes stripping the leading "--" observable at all, rather
    // than redundant with "every token starts with -": a bare "--"
    // itself starts with "-", so a matcher that forgot to strip it
    // before checking would still call this full-suite by accident (the
    // separator masquerading as a flag) -- this case only agrees with
    // that accident when every token after it is a real flag too.
    ["npm test -- --coverage", true],
    ["npm test", true],
    ["npm test --coverage", true],
    ["npm run test", true],
    ["npm run test:ci", true],
    ["npm run test:ci -- test/x.test.ts", false],
    ["npm run test:ci -- --coverage", true],
    ["yarn test", true],
    ["yarn test -- test/x.test.ts", false],
    ["yarn test -- --coverage", true],
    ["pnpm test", true],
    ["pnpm test -- test/x.test.ts", false],
    ["pnpm test -- --coverage", true],
    ["npx vitest run --coverage", true],
    ["npx vitest run test/x.test.ts", false],
    // A forwarded "--" ahead of vitest's own flags is flags-shaped too,
    // the same rule as every npm/yarn/pnpm case above: still full-suite.
    ["npx vitest run -- --coverage", true],
    ["vitest run", true],
    ["vitest run -t some-pattern", true],
    ["npm run testing", false],
    ["node run-tests.js", false],
  ] as const)("looksLikeFullSuiteTestCommand(%j) is %j", (cmd, expected) => {
    expect(looksLikeFullSuiteTestCommand(cmd)).toBe(expected);
  });

  it("a full-suite-shaped command (npm test) with no --timeout prints one stderr line naming --timeout before the baseline starts, in a view mode", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({
        name: "full-suite-fixture",
        version: "1.0.0",
        scripts: { test: 'node -e "process.exit(0)"' },
      }),
    );
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      "npm test",
      "-i",
      "inplace",
      "--summary",
    ]);

    expect(run.stderr).toContain("looks like a full test suite");
    expect(run.stderr).toContain("--timeout");
  });

  it("a full-suite-shaped command with --timeout given prints no hint", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({
        name: "full-suite-fixture",
        version: "1.0.0",
        scripts: { test: 'node -e "process.exit(0)"' },
      }),
    );
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      "npm test",
      "-i",
      "inplace",
      "--timeout",
      "30",
    ]);

    expect(run.stderr).not.toContain("looks like a full test suite");
  });

  it("a targeted command (vitest run test/x.test.ts) prints no full-suite hint", async () => {
    const run = await spawnCli([
      "probe",
      "-t",
      "npx vitest run test/x.test.ts",
    ]);
    expect(run.stderr).not.toContain("looks like a full test suite");
  });

  /** A repo whose `npm test` is full-suite-shaped and passes, with a
   * three-line fixture; `-n 2` is `  return n > 0;`. */
  function fullSuiteRepo(): string {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({
        name: "full-suite-fixture",
        version: "1.0.0",
        scripts: { test: 'node -e "process.exit(0)"' },
      }),
    );
    commitAll(repo);
    return repo;
  }

  const FULL_SUITE_PROBE = [
    "probe",
    "--file",
    "fixture.js",
    "-n",
    "2",
    "-r",
    "  return false;",
    "-t",
    "npm test",
    "-i",
    "inplace",
  ];
  /** A refusal that needs no baseline: the `-M` text is not on line 2. */
  const FULL_SUITE_REFUSAL = [
    "probe",
    "--file",
    "fixture.js",
    "-n",
    "2",
    "-M",
    "zzz-not-there",
    "-w",
    "x",
    "-t",
    "npm test",
    "-i",
    "inplace",
  ];

  it("JSON mode: the full-suite hint is a warning in the envelope and nothing goes to stderr, so stdout plus stderr parses as one JSON document", async () => {
    const repo = fullSuiteRepo();
    const run = await spawnCli(["-C", repo, ...FULL_SUITE_PROBE]);
    expect(run.stderr).toBe("");
    // What `2>&1 | <json parser>` reads.
    const parsed = JSON.parse(run.stdout + run.stderr);
    const hint = parsed.warnings.at(-1) as string;
    expect(hint).toContain("looks like a full test suite");
    expect(hint).toContain("--timeout");
    // Exactly once.
    expect(
      parsed.warnings.filter((w: string) => w.includes("full test suite")),
    ).toHaveLength(1);
  });

  it("JSON mode with --timeout: no hint in the envelope warnings", async () => {
    const repo = fullSuiteRepo();
    const run = await spawnCli([
      "-C",
      repo,
      ...FULL_SUITE_PROBE,
      "--timeout",
      "30",
    ]);
    expect(run.stderr).toBe("");
    expect(
      (JSON.parse(run.stdout).warnings as string[]).filter((w) =>
        w.includes("full test suite"),
      ),
    ).toEqual([]);
  });

  it("JSON mode: the hint is appended after the probe's own warnings, so a refusal message stays warnings[0]", async () => {
    const repo = fullSuiteRepo();
    const run = await spawnCli(["-C", repo, ...FULL_SUITE_REFUSAL]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout + run.stderr);
    expect(parsed.reason).toBe("mutant_not_applicable");
    expect(parsed.warnings).toHaveLength(2);
    expect(parsed.warnings[0]).toBe("substring not found on line 2");
    expect(parsed.warnings[1]).toContain("looks like a full test suite");
  });

  it("-f text keeps the hint on stderr and out of the rendering", async () => {
    const repo = fullSuiteRepo();
    const run = await spawnCli([
      "-C",
      repo,
      "-f",
      "text",
      ...FULL_SUITE_REFUSAL,
    ]);
    expect(run.stderr).toContain("looks like a full test suite");
    expect(run.stdout).not.toContain("looks like a full test suite");
  });

  it("the stderr hint shows control characters of the test command as visible escapes, the JSON warning untouched", async () => {
    const repo = fullSuiteRepo();
    const hostile = "vitest run --reporter=\u001b]0;pwn\u0007";
    const args = FULL_SUITE_REFUSAL.map((a) =>
      a === "npm test" ? hostile : a,
    );
    const text = await spawnCli(["-C", repo, "-f", "text", ...args]);
    expect(text.stderr).not.toMatch(/[\u001b\u0007]/);
    expect(text.stderr).toContain('"vitest run --reporter=\\x1b]0;pwn\\x07"');
    const json = await spawnCli(["-C", repo, ...args]);
    expect(JSON.parse(json.stdout).warnings[1]).toContain(hostile);
  });

  it("--print keeps the hint on stderr and out of the printed warnings", async () => {
    const repo = fullSuiteRepo();
    const run = await spawnCli([
      "-C",
      repo,
      ...FULL_SUITE_REFUSAL,
      "--print",
      "warnings",
    ]);
    expect(run.stderr).toContain("looks like a full test suite");
    expect(JSON.parse(run.stdout)).toEqual({
      warnings: ["substring not found on line 2"],
    });
  });

  it("--report keeps the hint on stderr and out of the report", async () => {
    const repo = fullSuiteRepo();
    const run = await spawnCli([
      "-C",
      repo,
      ...FULL_SUITE_REFUSAL,
      "--report",
      "mutation-probes",
    ]);
    expect(run.stderr).toContain("looks like a full test suite");
    expect(Array.isArray(JSON.parse(run.stdout))).toBe(true);
    expect(run.stdout).not.toContain("looks like a full test suite");
  });

  it("--summary keeps the hint on stderr, and its note is the refusal message, not the hint", async () => {
    const repo = fullSuiteRepo();
    const run = await spawnCli([
      "-C",
      repo,
      ...FULL_SUITE_REFUSAL,
      "--summary",
    ]);
    expect(run.stderr).toContain("looks like a full test suite");
    expect(run.stdout).toContain("note: substring not found on line 2");
    expect(run.stdout).not.toContain("looks like a full test suite");
  });

  it("--plan prints no full-suite hint, on stderr or in the envelope", async () => {
    const repo = fullSuiteRepo();
    fs.writeFileSync(
      path.join(repo, "plan.json"),
      JSON.stringify({
        test: "npm test",
        mutants: [
          { file: "fixture.js", line: 2, match: "zzz-not-there", with: "x" },
        ],
      }),
    );
    commitAll(repo);
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      "plan.json",
      "-i",
      "inplace",
    ]);
    expect(run.stderr).toBe("");
    expect(run.stdout).not.toContain("looks like a full test suite");
  });

  it("a refused -M reports the line it looked at as line_content, on the single probe and the plan item, without changing reason or exit code", async () => {
    const repo = fullSuiteRepo();
    const single = await spawnCli(["-C", repo, ...FULL_SUITE_REFUSAL]);
    expect(single.code).toBe(2);
    const parsedSingle = JSON.parse(single.stdout);
    expect(parsedSingle.status).toBe("inconclusive");
    expect(parsedSingle.reason).toBe("mutant_not_applicable");
    expect(parsedSingle.line_content).toBe("return n > 0;");

    fs.writeFileSync(
      path.join(repo, "plan.json"),
      JSON.stringify({
        test: "npm test",
        mutants: [
          { file: "fixture.js", line: 2, match: "zzz-not-there", with: "x" },
          { file: "fixture.js", line: 2, match: "n > 0", with: "n < 0" },
        ],
      }),
    );
    const plan = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      "plan.json",
      "-i",
      "inplace",
    ]);
    const parsedPlan = JSON.parse(plan.stdout);
    const [refused, applied] = parsedPlan.plan.results;
    expect(refused.reason).toBe("mutant_not_applicable");
    expect(refused.line_content).toBe("return n > 0;");
    // An applied mutant carries no line_content.
    expect(applied.line_content).toBeUndefined();
  });

  it("line_content is printable with --print, absent for an out-of-range line and absent when the -M substring is found", async () => {
    const repo = fullSuiteRepo();
    const refused = await spawnCli([
      "-C",
      repo,
      ...FULL_SUITE_REFUSAL,
      "--print",
      "line_content,reason",
    ]);
    expect(JSON.parse(refused.stdout)).toEqual({
      line_content: "return n > 0;",
      reason: "mutant_not_applicable",
    });
    const outOfRange = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "99",
      "-M",
      "n",
      "-w",
      "m",
      "-t",
      "node -e 0",
      "-i",
      "inplace",
    ]);
    const parsed = JSON.parse(outOfRange.stdout);
    expect(parsed.reason).toBe("mutant_not_applicable");
    expect(parsed.line_content).toBeUndefined();
    // The substring is on the line: the mutant applies and nothing is refused.
    const found = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-M",
      "n > 0",
      "-w",
      "n < 0",
      "-t",
      "node -e 0",
      "-i",
      "inplace",
    ]);
    const foundParsed = JSON.parse(found.stdout);
    expect(foundParsed.reason).not.toBe("mutant_not_applicable");
    expect(foundParsed.mutant.line).toBe(2);
    expect(foundParsed.line_content).toBeUndefined();
  });

  it("prints the full-suite hint before the baseline run starts, not after (view mode)", async () => {
    // Observable ordering, not just presence: the test command writes a
    // marker file the instant it runs, so "before the baseline starts"
    // is asserted against a real event this run produced rather than
    // inferred from stderr appearing at all. Streamed (not collected
    // after close), so the hint's own arrival is observed live -- the
    // assertion below checks, at the exact moment the hint chunk
    // reaches this handler, whether the marker file exists yet. A
    // cross-process wall-clock comparison (hint-seen `Date.now()` here
    // vs. a timestamp the child wrote to the marker) would carry the
    // scheduling and clock-resolution noise of two separate processes;
    // this is a same-process, single-tick fact instead: the marker
    // either exists at that instant or it does not.
    const repo = initRepo();
    const markerPath = path.join(makeTmpDir(), "baseline-started.marker");
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    // A script FILE, not a `-e "..."` string embedded in the shell
    // command itself: `JSON.stringify(markerPath)` already quotes the
    // path with double quotes, which would collide with (and truncate)
    // an outer `node -e "..."` wrapper once npm hands the whole script
    // to `sh -c`. Writing it to a file sidesteps that nesting entirely.
    fs.writeFileSync(
      path.join(repo, "write-marker.js"),
      `require("fs").writeFileSync(${JSON.stringify(
        markerPath,
      )}, String(Date.now()));\n`,
    );
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({
        name: "full-suite-fixture",
        version: "1.0.0",
        scripts: { test: "node write-marker.js" },
      }),
    );
    commitAll(repo);

    const child = spawnCliRaw([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      "npm test",
      "-i",
      "inplace",
      "--summary",
    ]);
    child.stderr.setEncoding("utf8");
    let hintSeen = false;
    let markerExistedWhenHintArrived: boolean | undefined;
    child.stderr.on("data", (chunk: string) => {
      if (!hintSeen && chunk.includes("looks like a full test suite")) {
        hintSeen = true;
        markerExistedWhenHintArrived = fs.existsSync(markerPath);
      }
    });
    await collectCli(child);

    expect(hintSeen).toBe(true);
    expect(markerExistedWhenHintArrived).toBe(false);
    expect(fs.existsSync(markerPath)).toBe(true);
  });

  it("exactly one mutant form is required: two given (-r and -p) is usage_error, exit 2", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "fixture.js"), "x\n");
    commitAll(repo);
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "1",
      "-r",
      "y",
      "-p",
      "/dev/null",
      "-t",
      "node -e 1",
    ]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
  });

  it("-r without --file/-n is still a usage error, exit 2: -r has nothing to derive them from", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "fixture.js"), "x\n");
    commitAll(repo);
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "-r",
      "y",
      "-t",
      "node -e 1",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).toContain("--file is required");
  });

  it("-M/-w without --file/-n is still a usage error, exit 2", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "fixture.js"), "x\n");
    commitAll(repo);
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "-M",
      "x",
      "-w",
      "y",
      "-t",
      "node -e 1",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).toContain("--file is required");
  });

  it("-r with --file but no -n is still a usage error naming -n/--line, exit 2", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "fixture.js"), "x\n");
    commitAll(repo);
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-r",
      "y",
      "-t",
      "node -e 1",
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).toContain("-n/--line is required");
  });

  it("-p alone (no --file, no -n) derives both from the patch and runs the probe end to end through the built CLI", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const assert = require('node:assert');",
        "const { isPositive } = require('./fixture.js');",
        "assert.strictEqual(isPositive(5), true);",
        "",
      ].join("\n"),
    );
    commitAll(repo);
    const before = fs.readFileSync(path.join(repo, "fixture.js"), "utf8");
    const patchPath = path.join(repo, "mutant.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        " function isPositive(n) {",
        "-  return n > 0;",
        "+  return false;",
        " }",
      ].join("\n") + "\n",
    );

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "-p",
      patchPath,
      "-t",
      "node fixture.test.js",
    ]);

    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("killed");
    expect(parsed.mutant.form).toBe("patch");
    expect(parsed.mutant.line).toBe(2);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  });

  it("a three-hunk -p patch reports every hunk in `mutant.diff`, in both -f json and -f text (never just the first changed line)", async () => {
    const repo = initRepo();
    const lines = Array.from(
      { length: 10 },
      (_, i) => `function fn${String(i)}() { return ${String(i)}; }`,
    );
    fs.writeFileSync(path.join(repo, "fixture.js"), lines.join("\n") + "\n");
    fs.writeFileSync(path.join(repo, "fixture.test.js"), "x\n");
    commitAll(repo);
    const patchPath = path.join(repo, "three-hunk.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        " function fn0() { return 0; }",
        "-function fn1() { return 1; }",
        "+function fn1() { return 100; }",
        " function fn2() { return 2; }",
        "@@ -5,3 +5,3 @@",
        " function fn4() { return 4; }",
        "-function fn5() { return 5; }",
        "+function fn5() { return 500; }",
        " function fn6() { return 6; }",
        "@@ -9,2 +9,2 @@",
        " function fn8() { return 8; }",
        "-function fn9() { return 9; }",
        "+function fn9() { return 900; }",
      ].join("\n") + "\n",
    );

    const runJson = await spawnCli([
      "-C",
      repo,
      "probe",
      "-p",
      patchPath,
      "-t",
      "true",
      "-i",
      "inplace",
    ]);
    expect(runJson.code).toBe(1);
    const parsedJson = JSON.parse(runJson.stdout);
    expect(parsedJson.mutant.line).toBe(2);
    expect(parsedJson.mutant.before).toBe("function fn1() { return 1; }");
    expect(parsedJson.mutant.diff.hunkCount).toBe(3);
    expect(parsedJson.mutant.diff.changedLineCount).toBe(6);
    expect(parsedJson.mutant.diff.truncated).toBe(false);
    expect(parsedJson.mutant.diff.text).toContain(
      "function fn1() { return 1; }",
    );
    expect(parsedJson.mutant.diff.text).toContain(
      "function fn5() { return 500; }",
    );
    expect(parsedJson.mutant.diff.text).toContain(
      "function fn9() { return 900; }",
    );
    expect(parsedJson.mutation_probe.mutant).toContain(
      "first of 6 changed lines across 3 hunks",
    );
    // `verified_applied_via` is a short descriptor pointing at
    // `mutant.diff`, not a second copy of the excerpt: the diff's own
    // content lives exactly once, in `mutant.diff.text` (asserted
    // above).
    expect(parsedJson.mutation_probe.verified_applied_via).toContain("3 hunks");
    expect(parsedJson.mutation_probe.verified_applied_via).toContain(
      "see mutant.diff",
    );
    expect(parsedJson.mutation_probe.verified_applied_via).not.toContain(
      "function fn5() { return 500; }",
    );

    // `-f text` has no dedicated probe renderer, so it is the same
    // envelope pretty-printed (see the "bounded pretty-JSON fallback"
    // test above): the multi-hunk diff has to survive that round trip
    // too, not just the compact `-f json` one.
    const runText = await spawnCli([
      "-C",
      repo,
      "-f",
      "text",
      "probe",
      "-p",
      patchPath,
      "-t",
      "true",
      "-i",
      "inplace",
    ]);
    expect(runText.code).toBe(1);
    expect(runText.stdout).toContain('"hunkCount": 3');
    expect(runText.stdout).toContain("function fn5() { return 500; }");
    expect(runText.stdout).toContain("function fn9() { return 900; }");
    expect(JSON.parse(runText.stdout).mutant.diff.hunkCount).toBe(3);
  });

  it("wiring regression (single probe): deleting the CLI's own reconcileEnvelopeDiffTruncation call regresses a tight `-m` to a mid-hunk/mid-line cut reported as truncated: false", async () => {
    const repo = initRepo();
    const lineCount = 80;
    fs.writeFileSync(
      path.join(repo, "wide.txt"),
      Array.from({ length: lineCount }, (_, i) => buildWideLine(i)).join("\n") +
        "\n",
    );
    commitAll(repo);
    const patchPath = path.join(repo, "wide.patch");
    fs.writeFileSync(patchPath, buildWidePatch("wide.txt", lineCount));

    const run = await spawnCli([
      "-C",
      repo,
      "-m",
      "6000",
      "probe",
      "--file",
      "wide.txt",
      "-p",
      patchPath,
      "-t",
      "true",
      "--expect",
      "pass",
    ]);

    expect(run.code).toBe(0);
    // No byte ceiling here (see the removed round-6 bound-regression
    // tests, dropped for exactly this reason): the contract this test
    // pins is that the per-mutant correction ran at all -- `truncated`,
    // the hunk-boundary/mid-hunk shape, and the descriptor clause below
    // -- not a byte count that would sit inside the envelope's own
    // run-to-run noise (a timing digit, a temp-dir name).
    const parsed = JSON.parse(run.stdout);
    // `-t 'true'` always leaves the test passing, so the actual outcome
    // is `survived` regardless of `--expect`; `--expect pass` reads that
    // as the mutant behaving as expected (`mutation_probe.expectation:
    // "met"`), which is what keeps the exit code (asserted above) at 0.
    expect(parsed.status).toBe("survived");
    expect(parsed.mutation_probe.expectation).toBe("met");
    // The envelope's own top-level flag: something in the result really
    // was cut, not only the per-mutant `diff.truncated` checked below.
    expect(parsed.truncated).toBe(true);
    const diff = parsed.mutant.diff;
    expect(diff.hunkCount).toBe(15);
    // The envelope's own reduction had to cut this further than this
    // module's own bound (the whole 15-hunk excerpt is far past 6000
    // characters on its own): `truncated` must be true, by construction
    // against the DELIVERED result, never a stale pre-envelope `false`.
    expect(diff.truncated).toBe(true);
    // Never the envelope's own omission-marker suffix landing inside the
    // excerpt itself (that would mean the correction never ran at all).
    expect(diff.text).not.toMatch(ENVELOPE_OMISSION_MARKER_RE);
    // Ends at a hunk boundary (every kept hunk provably whole), or is
    // explicitly marked as cut inside one -- never a silent partial hunk.
    // The descriptors state whichever clause applies, unless the
    // envelope's own string cap cut the descriptor itself down first.
    const clause =
      diff.hunkTruncated === true
        ? "see mutant.diff (cut mid-hunk)"
        : "see mutant.diff (truncated)";
    if (diff.hunkTruncated !== true) {
      expect(trimToLastCompleteHunk(diff.text)).toBe(diff.text);
    }
    expectDescriptorStatesClauseUnlessCut(parsed.mutation_probe.mutant, clause);
    expectDescriptorStatesClauseUnlessCut(
      parsed.mutation_probe.verified_applied_via,
      clause,
    );
  }, 30000);

  // The CLI's own exit-code branch (`expectation === "met" ? 0 : 1`) only
  // differs from the pre-existing `status`-driven exit code
  // (`statusExitCode`) in one shape: a `killed` verdict under `--expect
  // pass`, where `status` alone (`killed` -> the ok class -> exit `0`)
  // would say the opposite of what `expectation: "violated"` demands
  // (exit `1`). Every other combination (`killed`+`fail`, `survived`+
  // `fail`, `survived`+`pass`) already has `statusExitCode` agreeing
  // with the `expectation`-driven exit code, so only this pair actually
  // discriminates the branch -- these two tests exist specifically to
  // cover it, run through the built CLI (`agent-primitives probe`
  // mutation probe P3 targets this exact ternary).
  it("--expect pass against a mutant the test catches: status killed, expectation violated, exit 1 (not statusExitCode's 0)", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const assert = require('node:assert');",
        "const { isPositive } = require('./fixture.js');",
        "assert.strictEqual(isPositive(5), true);",
        "assert.strictEqual(isPositive(-5), false);",
        "",
      ].join("\n"),
    );
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "-i",
      "inplace",
      "--file",
      "fixture.js",
      "-n",
      "2",
      "-r",
      "  return false;",
      "-t",
      "node fixture.test.js",
      "--expect",
      "pass",
    ]);

    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("killed");
    expect(parsed.mutation_probe.expectation).toBe("violated");
    expect(run.code).toBe(1);
  });

  it("--expect pass against a mutant the test does not catch: status survived, expectation met, exit 0", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const assert = require('node:assert');",
        "const { isPositive } = require('./fixture.js');",
        "assert.strictEqual(isPositive(5), true);",
        "assert.strictEqual(isPositive(-5), false);",
        "",
      ].join("\n"),
    );
    commitAll(repo);

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "-i",
      "inplace",
      "--file",
      "fixture.js",
      "-n",
      "4",
      "-r",
      "module.exports = { isPositive, extra: 1 };",
      "-t",
      "node fixture.test.js",
      "--expect",
      "pass",
    ]);

    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("survived");
    expect(parsed.mutation_probe.expectation).toBe("met");
    expect(run.code).toBe(0);
  });

  it("plan: the only violation comes from an --expect pass mutant that got killed -- plan status survived, exit 1", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const assert = require('node:assert');",
        "const { isPositive } = require('./fixture.js');",
        "assert.strictEqual(isPositive(5), true);",
        "assert.strictEqual(isPositive(-5), false);",
        "",
      ].join("\n"),
    );
    commitAll(repo);
    const planPath = path.join(repo, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        test: "node fixture.test.js",
        isolation: "inplace",
        mutants: [
          // Killed under the default expect ("fail"): met.
          { file: "fixture.js", line: 2, replace: "  return false;" },
          // Killed under expect "pass": violated -- this is the plan's
          // only violation, and the raw `status` counts alone
          // (`killed: 2, survived: 0`) do not show it.
          {
            file: "fixture.js",
            line: 2,
            replace: "  return n < 0;",
            expect: "pass",
          },
        ],
      }),
    );

    const run = await spawnCli(["-C", repo, "probe", "--plan", planPath]);

    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("survived");
    expect(parsed.plan.summary.violated).toBe(1);
    expect(parsed.plan.summary.met).toBe(1);
    expect(run.code).toBe(1);
  });

  it("plan: every mutant's expectation is met (mixed --expect) -- plan status killed, exit 0", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const assert = require('node:assert');",
        "const { isPositive } = require('./fixture.js');",
        "assert.strictEqual(isPositive(5), true);",
        "assert.strictEqual(isPositive(-5), false);",
        "",
      ].join("\n"),
    );
    commitAll(repo);
    const planPath = path.join(repo, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        test: "node fixture.test.js",
        isolation: "inplace",
        mutants: [
          // Killed under the default expect ("fail"): met.
          { file: "fixture.js", line: 2, replace: "  return false;" },
          // Survives, declared expect "pass": met.
          {
            file: "fixture.js",
            line: 4,
            replace: "module.exports = { isPositive, extra: 1 };",
            expect: "pass",
          },
        ],
      }),
    );

    const run = await spawnCli(["-C", repo, "probe", "--plan", planPath]);

    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("killed");
    expect(parsed.plan.summary).toMatchObject({ met: 2, violated: 0 });
    expect(run.code).toBe(0);
  });

  it("a -p patch touching two paths, no --file: usage_error/patch_file_ambiguous, exit 2, through the built CLI", async () => {
    const repo = initRepo();
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      ["function isPositive(n) {", "  return n > 0;", "}", ""].join("\n"),
    );
    fs.writeFileSync(path.join(repo, "fixture.test.js"), "x\n");
    commitAll(repo);
    const patchPath = path.join(repo, "ambiguous.patch");
    fs.writeFileSync(
      patchPath,
      [
        "diff --git a/fixture.js b/fixture.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.js",
        "+++ b/fixture.js",
        "@@ -1,3 +1,3 @@",
        " function isPositive(n) {",
        "-  return n > 0;",
        "+  return false;",
        " }",
        "diff --git a/fixture.test.js b/fixture.test.js",
        "index 0000000..0000000 100644",
        "--- a/fixture.test.js",
        "+++ b/fixture.test.js",
        "@@ -1 +1 @@",
        "-x",
        "+y",
      ].join("\n") + "\n",
    );

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "-p",
      patchPath,
      "-t",
      "node -e 1",
    ]);

    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("patch_file_ambiguous");
  });

  it("probe --help's first paragraph states the --file/-f split and that global options may precede the subcommand", async () => {
    const run = await spawnCli(["probe", "--help"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(
      "--file is long-only: the global -f is --format",
    );
    expect(run.stdout).toContain("may precede the subcommand");
  });

  it("probe --help's --plan entry names exactly PLAN_EXCLUSIVE_OPTIONS's flags: a flag added there without updating the sentence is caught here", async () => {
    // Pins cli.ts's `--plan` help sentence to PLAN_EXCLUSIVE_OPTIONS
    // itself (not a hand-typed copy of its flags), so a flag appended
    // to the array without the sentence being regenerated is a missing
    // short flag in the wrapped --help entry reassembled below.
    const run = await spawnCli(["probe", "--help"]);
    expect(run.code).toBe(0);
    const lines = run.stdout.split("\n");
    const startIndex = lines.findIndex((line) =>
      line.trim().startsWith("--plan <path>"),
    );
    expect(startIndex).toBeGreaterThanOrEqual(0);
    const optionLine = /^ {2}-/;
    const block: string[] = [];
    for (let i = startIndex; i < lines.length; i++) {
      if (
        i > startIndex &&
        (optionLine.test(lines[i]) || lines[i].trim() === "")
      ) {
        break;
      }
      block.push(lines[i].trim());
    }
    const entry = block.join(" ");
    const marker = "mutually exclusive with ";
    const markerIndex = entry.indexOf(marker);
    expect(markerIndex).toBeGreaterThanOrEqual(0);
    const flagList = entry
      .slice(markerIndex + marker.length)
      .split(/,| and /)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    expect(flagList).toEqual(
      PLAN_EXCLUSIVE_OPTIONS.map(({ flag }) => flag.split("/")[0]),
    );
  });

  it("docs/probe.md's --plan exclusivity sentence names exactly PLAN_EXCLUSIVE_OPTIONS's flags: a third hand-mirrored copy pinned against drift", async () => {
    // docs/probe.md (moved from README.md when the package README was
    // restructured) carries its own prose mirror of the same flag list
    // (independent of both cli.ts's array and its generated --help
    // sentence, pinned above). This test reads that sentence back out
    // of the committed doc and asserts its flags match
    // PLAN_EXCLUSIVE_OPTIONS exactly, so a flag added to the array
    // without updating the doc sentence is caught here too.
    const readmePath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "docs",
      "probe.md",
    );
    const readme = fs.readFileSync(readmePath, "utf8");
    const marker = "`--plan` is mutually exclusive with ";
    const markerIndex = readme.indexOf(marker);
    expect(markerIndex).toBeGreaterThanOrEqual(0);
    const afterMarker = readme.slice(markerIndex + marker.length);
    const sentenceEnd = afterMarker.indexOf(": ");
    expect(sentenceEnd).toBeGreaterThan(0);
    const flagList = afterMarker
      .slice(0, sentenceEnd)
      .split(/,| and /)
      .map((s) => s.replace(/`/g, "").trim())
      .filter((s) => s.length > 0);
    expect(flagList).toEqual(
      PLAN_EXCLUSIVE_OPTIONS.map(({ flag }) => flag.split("/")[0]),
    );
  });

  it("run-shaping options (--link, --timeout) are accepted beside --plan, not refused as a usage error: negative control for PLAN_EXCLUSIVE_OPTIONS", async () => {
    // PLAN_EXCLUSIVE_OPTIONS deliberately excludes the run-shaping
    // options (-i, --expect, --timeout, --link, --allow-outside): they
    // override the plan's own value instead of being refused (see the
    // docblock above PLAN_EXCLUSIVE_OPTIONS and requirePlanExclusive).
    // This asserts that stays true: appending one of them to the array
    // would make this fail with a usage_error it should never produce.
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "fixture.js"), "x\n");
    commitAll(repo);
    const planPath = path.join(repo, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        test: 'node -e "process.exit(0)"',
        isolation: "inplace",
        mutants: [{ file: "fixture.js", line: 1, replace: "y" }],
      }),
    );
    const linkDir = path.join(repo, "extra-link-dir");
    fs.mkdirSync(linkDir);
    const linkRun = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      planPath,
      "--link",
      linkDir,
    ]);
    expect(JSON.parse(linkRun.stdout).status).not.toBe("usage_error");
    expect(linkRun.stdout).not.toContain(
      "probe: --plan cannot be combined with",
    );

    const timeoutRun = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      planPath,
      "--timeout",
      "30",
    ]);
    expect(JSON.parse(timeoutRun.stdout).status).not.toBe("usage_error");
    expect(timeoutRun.stdout).not.toContain(
      "probe: --plan cannot be combined with",
    );
  });

  it("--json is accepted (a no-op alias for -f json) even after the subcommand", async () => {
    const repo = initRepo();
    fs.writeFileSync(path.join(repo, "fixture.js"), "x\n");
    commitAll(repo);
    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--file",
      "fixture.js",
      "-n",
      "1",
      "-r",
      "y",
      "-t",
      "node -e 1",
      "--json",
    ]);
    expect(run.code).not.toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).not.toBe("usage_error");
  });

  it("--json together with -f text is usage_error/format_conflict, exit 2", async () => {
    const run = await spawnCli(["-f", "text", "--json", "doctor"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("format_conflict");
  });

  it("-f json --json is accepted (the two agree)", async () => {
    // -r "" -o "": nothing to check, so doctor's own verdict (which
    // depends on what happens to be on the test sandbox's fixed PATH) is
    // not what this test is about -- only that --json plus -f json never
    // usage_errors.
    const run = await spawnCli([
      "-f",
      "json",
      "--json",
      "doctor",
      "-r",
      "",
      "-o",
      "",
    ]);
    expect(run.code).toBe(0);
  });

  it("an unknown --text option's message suggests -f text", async () => {
    const run = await spawnCli(["--text", "doctor"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).toContain("unknown option '--text'");
    expect(parsed.message).toContain("use -f text");
  });

  it("-f with a path-like invalid value adds the --file hint", async () => {
    const run = await spawnCli(["-f", "src/foo.js", "doctor"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).toContain("probe's file option is --file");
    expect(parsed.message).toContain("-f is the global --format");
  });

  it("-f with a non-path-like invalid value does not add the --file hint", async () => {
    const run = await spawnCli(["-f", "xml", "doctor"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.message).not.toContain("probe's file option is --file");
  });
});

/**
 * Spawns the CLI and, if it has not exited within `boundMs`, kills it and
 * says so on the result. Local to these tests rather than part of the
 * shared helper, which deliberately takes no timing arguments: this is a
 * watchdog, not a timing assumption. It exists for the one case where a
 * regression would block the CLI forever instead of failing (a read of a
 * FIFO sitting at the target path), so that the test fails inside its own
 * budget rather than stalling the suite.
 */
async function spawnCliBounded(
  args: string[],
  boundMs: number,
): Promise<CliRun & { timedOut: boolean }> {
  const child = spawnCliRaw(args);
  const done = collectCli(child);
  let timedOut = false;
  const watchdog = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, boundMs);
  try {
    const run = await done;
    return { ...run, timedOut };
  } finally {
    clearTimeout(watchdog);
  }
}

/** Whether this host can create a FIFO. Node has no `mkfifo` binding, so
 * the test that needs one shells out; where the binary is absent the test
 * is skipped rather than silently weakened. */
const HAS_MKFIFO = (() => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "agent-primitives-mkfifo-probe-"),
  );
  try {
    execFileSync("mkfifo", [path.join(dir, "fifo")], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

describe("cli: probe -p targeting a FIFO", () => {
  it.skipIf(!HAS_MKFIFO)(
    "usage_error/patch_not_readable, and does not block on it, for a FIFO passed as -p/--patch (needs mkfifo; skipped where the host has none)",
    async () => {
      // Mirrors the `init` FIFO regression above and for the same
      // reason: opening a writer-less FIFO for reading blocks forever,
      // and (unlike an async operation) that block cannot be preempted
      // by an in-process vitest timeout -- `fs.readFileSync` is
      // synchronous, so it freezes the whole runner's event loop along
      // with it, not just the one test (measured directly against this
      // scenario: a same-process test with its own `it(..., timeout)`
      // never got the chance to time out, and only an external kill of
      // the whole process stopped it). Spawning the real CLI and
      // bounding it from outside the process is what turns a
      // regression here into a failed assertion instead of a stalled
      // suite.
      const dir = makeTmpDir();
      const patchPath = path.join(dir, "patch.fifo");
      execFileSync("mkfifo", [patchPath]);

      const run = await spawnCliBounded(
        ["probe", "-p", patchPath, "-t", "node -e 1"],
        5000,
      );
      expect(run.timedOut).toBe(false);
      expect(run.code).toBe(2);
      const parsed = JSON.parse(run.stdout);
      expect(parsed.command).toBe("probe");
      expect(parsed.status).toBe("usage_error");
      expect(parsed.reason).toBe("patch_not_readable");
      expect(
        (parsed.warnings as string[]).some((w) =>
          w.includes("not a regular file"),
        ),
      ).toBe(true);
    },
    20000,
  );
});

describe("cli: init", () => {
  it("reports a named init read reason for a sparse target above V8's string limit", async () => {
    const dir = makeTmpDir();
    const filePath = path.join(
      dir,
      ".claude",
      "skills",
      "agent-primitives",
      "SKILL.md",
    );
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.closeSync(fs.openSync(filePath, "w"));
    fs.truncateSync(filePath, bufferConstants.MAX_STRING_LENGTH + 1);

    const run = await spawnCliBounded(["init", "-t", dir], 5000);
    expect(run.timedOut).toBe(false);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("target_not_readable");
    expect(parsed.command).toBe("init");
  });

  it("the four-step smoke sequence: written, then unchanged, then conflicted, then --force written", async () => {
    const dir = makeTmpDir();

    const first = await spawnCli(["init", "-t", dir]);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout).status).toBe("written");

    const second = await spawnCli(["init", "-t", dir]);
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout).status).toBe("unchanged");

    const skillPath = path.join(
      dir,
      ".claude",
      "skills",
      "agent-primitives",
      "SKILL.md",
    );
    fs.writeFileSync(skillPath, "corrupted\n");

    const third = await spawnCli(["init", "-t", dir]);
    expect(third.code).toBe(1);
    expect(JSON.parse(third.stdout).status).toBe("conflicted");
    expect(fs.readFileSync(skillPath, "utf8")).toBe("corrupted\n");

    const fourth = await spawnCli(["init", "-t", dir, "--force"]);
    expect(fourth.code).toBe(0);
    expect(JSON.parse(fourth.stdout).status).toBe("written");
    expect(fs.readFileSync(skillPath, "utf8")).not.toBe("corrupted\n");
  });

  it("never writes under .claude/agents", async () => {
    const dir = makeTmpDir();
    const run = await spawnCli(["init", "-t", dir, "-H", "all"]);
    expect(run.code).toBe(0);
    expect(fs.existsSync(path.join(dir, ".claude", "agents"))).toBe(false);
  });

  it("writes every harness under -H all", async () => {
    const dir = makeTmpDir();
    const run = await spawnCli(["init", "-t", dir, "-H", "all"]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.targets).toHaveLength(3);
    expect(
      fs.existsSync(
        path.join(dir, ".agents", "skills", "agent-primitives", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(dir, ".opencode", "skills", "agent-primitives", "SKILL.md"),
      ),
    ).toBe(true);
  });

  it("rejects an unknown -H value as usage_error, exit 2", async () => {
    const dir = makeTmpDir();
    const run = await spawnCli(["init", "-t", dir, "-H", "not-a-harness"]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
  });

  it("rejects a target that resolves outside -t via a pre-existing symlink, exit 2", async () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, ".claude", "skills"));
    const run = await spawnCli(["init", "-t", dir]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
    expect(
      fs.existsSync(path.join(outside, "agent-primitives", "SKILL.md")),
    ).toBe(false);
  });

  it("rejects a dangling symlink at the target file path, exit 2, nothing written outside -t", async () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();
    const filePath = path.join(
      dir,
      ".claude",
      "skills",
      "agent-primitives",
      "SKILL.md",
    );
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.symlinkSync(path.join(outside, "escaped.md"), filePath);

    const run = await spawnCli(["init", "-t", dir]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
    expect(fs.existsSync(path.join(outside, "escaped.md"))).toBe(false);
  });

  it("rejects the same dangling symlink with --force, exit 2, nothing written outside -t", async () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();
    const filePath = path.join(
      dir,
      ".claude",
      "skills",
      "agent-primitives",
      "SKILL.md",
    );
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.symlinkSync(path.join(outside, "escaped.md"), filePath);

    const run = await spawnCli(["init", "-t", dir, "--force"]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
    expect(fs.existsSync(path.join(outside, "escaped.md"))).toBe(false);
  });

  it("-H all: nothing is written for any harness when one harness's target is a dangling symlink, exit 2", async () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();
    const codexFilePath = path.join(
      dir,
      ".agents",
      "skills",
      "agent-primitives",
      "SKILL.md",
    );
    fs.mkdirSync(path.dirname(codexFilePath), { recursive: true });
    fs.symlinkSync(path.join(outside, "escaped.md"), codexFilePath);

    const run = await spawnCli(["init", "-t", dir, "-H", "all"]);
    expect(run.code).toBe(2);
    expect(JSON.parse(run.stdout).status).toBe("usage_error");
    expect(
      fs.existsSync(path.join(dir, ".claude", "skills", "agent-primitives")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(dir, ".opencode", "skills", "agent-primitives")),
    ).toBe(false);
    expect(fs.existsSync(path.join(outside, "escaped.md"))).toBe(false);
  });

  it('reports reason "target_not_a_directory" (ENOTDIR) when -t itself is a file', async () => {
    const parent = makeTmpDir();
    const targetDir = path.join(parent, "not-a-directory");
    fs.writeFileSync(targetDir, "x");

    const run = await spawnCli(["init", "-t", targetDir]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("target_not_a_directory");
  });

  it('reports reason "target_path_is_a_directory" (EISDIR) when a directory sits at the target file path', async () => {
    const dir = makeTmpDir();
    const filePath = path.join(
      dir,
      ".claude",
      "skills",
      "agent-primitives",
      "SKILL.md",
    );
    fs.mkdirSync(filePath, { recursive: true });

    const run = await spawnCli(["init", "-t", dir]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("target_path_is_a_directory");
  });

  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  it.skipIf(isRoot)(
    'reports reason "target_not_writable" (EACCES) for an unwritable existing target with --force',
    async () => {
      const dir = makeTmpDir();
      const filePath = path.join(
        dir,
        ".claude",
        "skills",
        "agent-primitives",
        "SKILL.md",
      );
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, "different content\n");
      fs.chmodSync(filePath, 0o400);

      let run: Awaited<ReturnType<typeof spawnCli>>;
      try {
        run = await spawnCli(["init", "-t", dir, "--force"]);
      } finally {
        fs.chmodSync(filePath, 0o600);
      }
      expect(run.code).toBe(2);
      const parsed = JSON.parse(run.stdout);
      expect(parsed.status).toBe("usage_error");
      expect(parsed.reason).toBe("target_not_writable");
    },
  );

  it("-H all: a directory at the codex target refuses the run before any harness is written, exit 2", async () => {
    const dir = makeTmpDir();
    const codexFilePath = path.join(
      dir,
      ".agents",
      "skills",
      "agent-primitives",
      "SKILL.md",
    );
    fs.mkdirSync(codexFilePath, { recursive: true });

    const run = await spawnCli(["init", "-t", dir, "-H", "all"]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("target_path_is_a_directory");
    expect(parsed.command).toBe("init");
    expect(
      fs.existsSync(path.join(dir, ".claude", "skills", "agent-primitives")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(dir, ".opencode", "skills", "agent-primitives")),
    ).toBe(false);
  });

  it.skipIf(isRoot)(
    "-H all: a read-only existing file at the codex target with --force refuses the run before any harness is written, exit 2",
    async () => {
      const dir = makeTmpDir();
      const codexFilePath = path.join(
        dir,
        ".agents",
        "skills",
        "agent-primitives",
        "SKILL.md",
      );
      fs.mkdirSync(path.dirname(codexFilePath), { recursive: true });
      fs.writeFileSync(codexFilePath, "different content\n");
      fs.chmodSync(codexFilePath, 0o400);

      let run: Awaited<ReturnType<typeof spawnCli>>;
      try {
        run = await spawnCli(["init", "-t", dir, "-H", "all", "--force"]);
      } finally {
        fs.chmodSync(codexFilePath, 0o600);
      }
      expect(run.code).toBe(2);
      const parsed = JSON.parse(run.stdout);
      expect(parsed.status).toBe("usage_error");
      expect(parsed.reason).toBe("target_not_writable");
      expect(parsed.command).toBe("init");
      expect(
        fs.existsSync(path.join(dir, ".claude", "skills", "agent-primitives")),
      ).toBe(false);
      expect(
        fs.existsSync(
          path.join(dir, ".opencode", "skills", "agent-primitives"),
        ),
      ).toBe(false);
    },
  );

  it('reports reason "target_is_a_symlink" and command "init" for a symlink at the target file path', async () => {
    const dir = makeTmpDir();
    const filePath = path.join(
      dir,
      ".claude",
      "skills",
      "agent-primitives",
      "SKILL.md",
    );
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.symlinkSync(path.join(dir, "elsewhere.md"), filePath);

    const run = await spawnCli(["init", "-t", dir]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("target_is_a_symlink");
    expect(parsed.command).toBe("init");
  });

  it('reports reason "target_escapes_directory" and command "init" for a target resolving outside -t', async () => {
    const dir = makeTmpDir();
    const outside = makeTmpDir();
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, ".claude", "skills"));

    const run = await spawnCli(["init", "-t", dir]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("target_escapes_directory");
    expect(parsed.command).toBe("init");
  });

  it.skipIf(isRoot)(
    "--force over a strictly longer existing target overwrites it byte-identically to the packaged skill (O_TRUNC)",
    async () => {
      const dir = makeTmpDir();
      const filePath = path.join(
        dir,
        ".claude",
        "skills",
        "agent-primitives",
        "SKILL.md",
      );
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const packaged = fs.readFileSync(
        path.join(
          path.dirname(fileURLToPath(import.meta.url)),
          "..",
          "assets",
          "skill",
          "SKILL.md",
        ),
        "utf8",
      );
      const longerExisting = packaged + "x".repeat(packaged.length + 1000);
      fs.writeFileSync(filePath, longerExisting);

      const run = await spawnCli(["init", "-t", dir, "--force"]);
      expect(run.code).toBe(0);
      const written = fs.readFileSync(filePath, "utf8");
      expect(written.length).toBe(packaged.length);
      expect(written).toBe(packaged);
    },
  );

  it.skipIf(isRoot)(
    "--force over a read-only target already holding the packaged skill reports unchanged, exit 0",
    async () => {
      const dir = makeTmpDir();
      const first = await spawnCli(["init", "-t", dir]);
      expect(first.code).toBe(0);
      const filePath = path.join(
        dir,
        ".claude",
        "skills",
        "agent-primitives",
        "SKILL.md",
      );
      fs.chmodSync(filePath, 0o400);

      let run: Awaited<ReturnType<typeof spawnCli>>;
      try {
        run = await spawnCli(["init", "-t", dir, "--force"]);
      } finally {
        fs.chmodSync(filePath, 0o600);
      }
      expect(run.code).toBe(0);
      expect(JSON.parse(run.stdout).status).toBe("unchanged");
    },
  );

  it.skipIf(!HAS_MKFIFO)(
    'refuses a FIFO at the target file path with reason "target_not_a_regular_file", exit 2, and does not block on it (needs mkfifo; skipped where the host has none)',
    async () => {
      const dir = makeTmpDir();
      const filePath = path.join(
        dir,
        ".claude",
        "skills",
        "agent-primitives",
        "SKILL.md",
      );
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      execFileSync("mkfifo", [filePath]);

      // Opening a writer-less FIFO for reading blocks forever, so a
      // regression that reads the entry instead of refusing it by type
      // never returns; the watchdog turns that into a failed assertion
      // here rather than a stalled suite.
      const run = await spawnCliBounded(["init", "-t", dir], 5000);
      expect(run.timedOut).toBe(false);
      expect(run.code).toBe(2);
      const parsed = JSON.parse(run.stdout);
      expect(parsed.status).toBe("usage_error");
      expect(parsed.reason).toBe("target_not_a_regular_file");
      expect(parsed.command).toBe("init");
    },
    20000,
  );

  it.skipIf(isRoot)(
    "-H all: a write-phase failure reports the harnesses already installed in the usage_error envelope's targets",
    async () => {
      const dir = makeTmpDir();
      // `.opencode` exists but cannot be written into, so opencode's own
      // directory creation fails during the write phase, after claude and
      // codex have already landed. Pre-validation cannot see this one: the
      // target path itself is still absent and contained.
      const opencodeDir = path.join(dir, ".opencode");
      fs.mkdirSync(opencodeDir);
      fs.chmodSync(opencodeDir, 0o500);

      let run: Awaited<ReturnType<typeof spawnCli>>;
      try {
        run = await spawnCli(["init", "-t", dir, "-H", "all"]);
      } finally {
        fs.chmodSync(opencodeDir, 0o700);
      }
      expect(run.code).toBe(2);
      const parsed = JSON.parse(run.stdout);
      expect(parsed.status).toBe("usage_error");
      expect(parsed.reason).toBe("target_not_writable");
      expect(parsed.targets.map((t: { harness: string }) => t.harness)).toEqual(
        ["claude", "codex"],
      );
      expect(parsed.targets.map((t: { status: string }) => t.status)).toEqual([
        "written",
        "written",
      ]);
      expect(
        fs.existsSync(
          path.join(dir, ".claude", "skills", "agent-primitives", "SKILL.md"),
        ),
      ).toBe(true);
    },
  );

  it("-H all: reports each target's own status and the worst of them when one harness conflicts and a later one is written", async () => {
    const dir = makeTmpDir();
    const first = await spawnCli(["init", "-t", dir]);
    expect(first.code).toBe(0);
    const claudePath = path.join(
      dir,
      ".claude",
      "skills",
      "agent-primitives",
      "SKILL.md",
    );
    fs.writeFileSync(claudePath, "corrupted\n");

    const run = await spawnCli(["init", "-t", dir, "-H", "all"]);
    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("conflicted");
    expect(
      Object.fromEntries(
        parsed.targets.map((t: { harness: string; status: string }) => [
          t.harness,
          t.status,
        ]),
      ),
    ).toEqual({
      claude: "conflicted",
      codex: "written",
      opencode: "written",
    });
    expect(fs.readFileSync(claudePath, "utf8")).toBe("corrupted\n");
    expect(
      fs.existsSync(
        path.join(dir, ".opencode", "skills", "agent-primitives", "SKILL.md"),
      ),
    ).toBe(true);
  });
});

describe("cli signal handling", () => {
  it("maps a signal to its conventional exit code", () => {
    expect(signalExitCode("SIGINT")).toBe(130);
    expect(signalExitCode("SIGTERM")).toBe(143);
  });

  it("SIGINT during a verify check kills the check's own worker instead of orphaning it, and exits 130", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const heartbeat = path.join(cwd, "heartbeat.txt");
    const workerPath = path.join(cwd, "worker.js");
    const spawnerPath = path.join(cwd, "spawner.js");

    // The worker is a grandchild of the CLI: it inherits the check
    // command's stdout and stderr, so a signal that reaches only the
    // CLI leaves it running (and holding those pipes). Its heartbeat
    // file says whether it is still alive: a killed worker stops
    // incrementing, an orphaned one does not.
    fs.writeFileSync(
      workerPath,
      [
        "const fs = require('node:fs');",
        "let n = 0;",
        "const tick = () => {",
        "  n += 1;",
        `  fs.writeFileSync(${JSON.stringify(heartbeat)}, String(n));`,
        "};",
        "tick();",
        "const id = setInterval(tick, 100);",
        "setTimeout(() => { clearInterval(id); process.exit(0); }, 15000);",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      spawnerPath,
      [
        "const { spawn } = require('node:child_process');",
        `spawn(process.execPath, [${JSON.stringify(workerPath)}], {`,
        "  stdio: 'inherit',",
        "});",
        "setTimeout(() => { process.exit(0); }, 15000);",
        "",
      ].join("\n"),
    );

    const child = spawnCliRaw([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-x",
      `hb=node ${shQuote(spawnerPath)}`,
    ]);
    const run = collectCli(child);

    // Readiness: the check's worker is really running, not merely
    // scheduled.
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(heartbeat)) {
      if (Date.now() > deadline) {
        throw new Error("heartbeat.txt never appeared before the deadline");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));

    child.kill("SIGINT");
    const result = await run;

    // The worker is gone, not merely parentless: its heartbeat stops.
    // Asserted first, so a regression is reported as the orphaned
    // process it is rather than as an unexpected exit code.
    const countAtExit = fs.readFileSync(heartbeat, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(fs.readFileSync(heartbeat, "utf8")).toBe(countAtExit);

    expect(result.code).toBe(130);
  }, 40000);
});

describe("cli signal handling: a check that traps the signal", () => {
  it("SIGINT kills a verify check that traps SIGTERM and SIGINT, instead of leaving it running past the exit", async () => {
    const cwd = makeTmpDir();
    const logDir = makeTmpDir();
    const heartbeat = path.join(cwd, "heartbeat.txt");
    const trapPath = path.join(cwd, "trap.js");

    // The check command installs no-op handlers for both signals, so
    // only SIGKILL can end it. A signal path that sends SIGTERM and then
    // exits leaves it running: the escalation to SIGKILL is scheduled in
    // the process that is going away. Its heartbeat file is the proof
    // either way.
    fs.writeFileSync(
      trapPath,
      [
        "const fs = require('node:fs');",
        "process.on('SIGTERM', () => {});",
        "process.on('SIGINT', () => {});",
        "let n = 0;",
        "const tick = () => {",
        "  n += 1;",
        `  fs.writeFileSync(${JSON.stringify(heartbeat)}, String(n));`,
        "};",
        "tick();",
        "const id = setInterval(tick, 100);",
        "setTimeout(() => { clearInterval(id); process.exit(0); }, 15000);",
        "",
      ].join("\n"),
    );

    const child = spawnCliRaw([
      "-C",
      cwd,
      "-l",
      logDir,
      "verify",
      "-x",
      `hb=node ${shQuote(trapPath)}`,
    ]);
    const run = collectCli(child);

    const deadline = Date.now() + 20000;
    while (!fs.existsSync(heartbeat)) {
      if (Date.now() > deadline) {
        throw new Error("heartbeat.txt never appeared before the deadline");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));

    child.kill("SIGINT");
    const result = await run;

    const countAtExit = fs.readFileSync(heartbeat, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(fs.readFileSync(heartbeat, "utf8")).toBe(countAtExit);

    expect(result.code).toBe(130);
  }, 40000);
});

describe("cli: probe --plan", () => {
  function git(cwd: string, args: string[]): void {
    execFileSync("git", args, { cwd });
  }

  /** A repository with two functions and a test that catches a mutant of
   * either, plus a `runs.txt` the test appends to on every invocation:
   * the count is what proves how many times the command ran (one
   * baseline plus one run per mutant), and the absence of a fourth entry
   * is what proves a mutant was never reached. */
  function initPlanRepo(): { repo: string; before: string } {
    const repo = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    const fixture = [
      "function isPositive(n) {",
      "  return n > 0;",
      "}",
      "function isNegative(n) {",
      "  return n < 0;",
      "}",
      "module.exports = { isPositive, isNegative };",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(repo, "fixture.js"), fixture);
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const fs = require('node:fs');",
        "const content = fs.readFileSync('fixture.js', 'utf8');",
        "fs.appendFileSync('runs.txt', 'run\\n');",
        "if (content.includes('SLOW_MARKER')) {",
        "  const { spawn } = require('node:child_process');",
        "  spawn(process.execPath, ['heartbeat-worker.js'], {",
        "    stdio: 'inherit',",
        "  });",
        "  setTimeout(() => { process.exit(0); }, 15000);",
        "  return;",
        "}",
        "const { isPositive, isNegative } = require('./fixture.js');",
        "if (isPositive(5) !== true) process.exit(1);",
        "if (isPositive(-5) !== false) process.exit(1);",
        "if (isNegative(-5) !== true) process.exit(1);",
        "if (isNegative(5) !== false) process.exit(1);",
        "",
      ].join("\n"),
    );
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
        "setTimeout(() => { clearInterval(id); process.exit(0); }, 15000);",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    return { repo, before: fixture };
  }

  function writePlan(repo: string, plan: unknown): string {
    const planPath = path.join(repo, "plan.json");
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
    return planPath;
  }

  function runsIn(repo: string): number {
    const runsFile = path.join(repo, "runs.txt");
    if (!fs.existsSync(runsFile)) return 0;
    return fs.readFileSync(runsFile, "utf8").split("\n").filter(Boolean).length;
  }

  it("runs every mutant against one baseline, exits 0 when all are killed, and carries plan.baseline/results/summary", async () => {
    const { repo, before } = initPlanRepo();
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      isolation: "inplace",
      mutants: [
        { file: "fixture.js", line: 2, replace: "  return false;" },
        { file: "fixture.js", line: 5, replace: "  return true;" },
      ],
    });

    const run = await spawnCli(["-C", repo, "probe", "--plan", planPath]);

    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.command).toBe("probe");
    expect(parsed.status).toBe("killed");
    expect(parsed.plan.baseline.exitCode).toBe(0);
    expect(parsed.plan.summary).toEqual({
      total: 2,
      killed: 2,
      survived: 0,
      inconclusive: 0,
      not_run: 0,
      build_failed: 0,
      build_detection_ambiguous: 0,
      build_detection_skipped: 0,
      met: 2,
      violated: 0,
    });
    expect(parsed.plan.results).toHaveLength(2);
    for (const entry of parsed.plan.results) {
      expect(entry.mutation_probe.result).toBe("killed");
      expect(entry.mutation_probe.restored_verified).toBe(true);
      expect(typeof entry.mutation_probe.mutant).toBe("string");
      expect(typeof entry.mutation_probe.verified_applied_via).toBe("string");
      expect(entry.test.command).toBe("node fixture.test.js");
      // Each mutant's own log paths stay on its own result, not on the
      // envelope's top-level `logs`: before per-mutant log paths were
      // kept out of the protected top-level `logs`, the top level grew
      // by one entry per mutant and raised the reduction floor; the top
      // level now only carries the baseline and the plan's own setup
      // logs, so it does not grow per mutant.
      expect(typeof entry.test.logPath).toBe("string");
      expect(Array.isArray(entry.logs)).toBe(true);
    }
    // One baseline, then one run per mutant.
    expect(runsIn(repo)).toBe(3);
    // Top-level logs retain the baseline and complete result artifact;
    // per-mutant logs stay on plan.results[i].
    expect(parsed.logs).toEqual([
      parsed.plan.baseline.logPath,
      expect.stringMatching(/result-full-.+\.json$/),
    ]);
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
  }, 30000);

  it("exits 1 when a mutant survives, with the survivor named in plan.results", async () => {
    const { repo } = initPlanRepo();
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      isolation: "inplace",
      mutants: [
        { file: "fixture.js", line: 2, replace: "  return false;" },
        {
          file: "fixture.js",
          line: 7,
          replace: "module.exports = { isPositive, isNegative, extra: 1 };",
        },
      ],
    });

    const run = await spawnCli(["-C", repo, "probe", "--plan", planPath]);

    expect(run.code).toBe(1);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("survived");
    expect(parsed.plan.results[0].status).toBe("killed");
    expect(parsed.plan.results[1].status).toBe("survived");
  }, 30000);

  it("refuses --plan beside a single-mutant option as usage_error, naming the conflict, exit 2", async () => {
    const { repo } = initPlanRepo();
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      mutants: [{ file: "fixture.js", line: 2, replace: "  return false;" }],
    });

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      planPath,
      "-t",
      "node fixture.test.js",
      "--file",
      "fixture.js",
    ]);

    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(JSON.stringify(parsed)).toContain("--file");
    expect(JSON.stringify(parsed)).toContain("-t/--test");
    expect(runsIn(repo)).toBe(0);
  });

  it("reports an unusable plan file as usage_error/plan_not_readable and an empty one as plan_empty, exit 2, before anything runs", async () => {
    const { repo } = initPlanRepo();

    const missing = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      path.join(repo, "no-such-plan.json"),
    ]);
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.stdout).status).toBe("usage_error");
    expect(JSON.parse(missing.stdout).reason).toBe("plan_not_readable");

    const emptyPath = writePlan(repo, {
      test: "node fixture.test.js",
      mutants: [],
    });
    const empty = await spawnCli(["-C", repo, "probe", "--plan", emptyPath]);
    expect(empty.code).toBe(2);
    expect(JSON.parse(empty.stdout).reason).toBe("plan_empty");
    expect(runsIn(repo)).toBe(0);
  });

  it("lets -i on the command line override the plan's own isolation", async () => {
    const { repo } = initPlanRepo();
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      isolation: "inplace",
      mutants: [{ file: "fixture.js", line: 2, replace: "  return false;" }],
    });

    const asPlanned = await spawnCli(["-C", repo, "probe", "--plan", planPath]);
    expect(JSON.parse(asPlanned.stdout).isolation.mode).toBe("inplace");

    const overridden = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      planPath,
      "-i",
      "worktree",
    ]);
    expect(overridden.code).toBe(0);
    expect(JSON.parse(overridden.stdout).isolation.mode).toBe("worktree");
  }, 30000);

  it("--plan's own link and --link merge and deduplicate: both show up in isolation.linked, reached through a symlinked ancestor (os.tmpdir() itself, on macOS) -- pins the fix for the realpath-vs-display-path root mismatch that used to drop both silently", async () => {
    const { repo } = initPlanRepo();
    fs.mkdirSync(path.join(repo, "plan-link-dir"));
    fs.mkdirSync(path.join(repo, "cli-link-dir"));
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      link: ["plan-link-dir"],
      mutants: [{ file: "fixture.js", line: 2, replace: "  return false;" }],
    });

    const run = await spawnCli([
      "-C",
      repo,
      "probe",
      "--plan",
      planPath,
      "--link",
      "cli-link-dir",
    ]);

    expect(run.code).toBe(0);
    const envelope = JSON.parse(run.stdout);
    // Both entries reach `linked` already realpath'd (`index.ts`'s
    // `links[].abs`), which differs from `repo` itself exactly when
    // `repo` sits under a symlinked ancestor -- the case this test
    // exercises.
    expect(envelope.isolation.linked).toEqual(
      expect.arrayContaining([
        resolveDeepestExisting(path.join(repo, "plan-link-dir")),
        resolveDeepestExisting(path.join(repo, "cli-link-dir")),
      ]),
    );
  }, 30000);

  it("repo defaults file (.agent-primitives.json) contributes on the --plan path too, alongside the plan's own link: both show up in isolation.linked (regression: this path was untested and `values: defaultsFile.links` could silently become `values: []` with the full suite still green)", async () => {
    const { repo } = initPlanRepo();
    fs.mkdirSync(path.join(repo, "plan-link-dir"));
    fs.mkdirSync(path.join(repo, "defaults-link-dir"));
    fs.writeFileSync(
      path.join(repo, ".agent-primitives.json"),
      JSON.stringify({ link: ["defaults-link-dir"] }),
    );
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      link: ["plan-link-dir"],
      mutants: [{ file: "fixture.js", line: 2, replace: "  return false;" }],
    });

    const run = await spawnCli(["-C", repo, "probe", "--plan", planPath]);

    expect(run.code).toBe(0);
    const envelope = JSON.parse(run.stdout);
    expect(envelope.isolation.linked).toEqual(
      expect.arrayContaining([
        resolveDeepestExisting(path.join(repo, "plan-link-dir")),
        resolveDeepestExisting(path.join(repo, "defaults-link-dir")),
      ]),
    );
  }, 30000);

  it("repo defaults file: an unknown key refuses the --plan run with defaults_file_invalid, naming the path and the key, fail-closed", async () => {
    const { repo } = initPlanRepo();
    fs.writeFileSync(
      path.join(repo, ".agent-primitives.json"),
      JSON.stringify({ link: ["vendor"], typoKey: true }),
    );
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      mutants: [{ file: "fixture.js", line: 2, replace: "  return false;" }],
    });

    const run = await spawnCli(["-C", repo, "probe", "--plan", planPath]);

    const envelope = JSON.parse(run.stdout);
    expect(envelope.status).toBe("usage_error");
    expect(envelope.reason).toBe("defaults_file_invalid");
    expect(
      envelope.warnings.some(
        (w: string) =>
          w.includes(path.join(repo, ".agent-primitives.json")) &&
          w.includes("typoKey"),
      ),
    ).toBe(true);
  }, 30000);

  it("repo defaults file: an unknown key INSIDE the verify section refuses the --plan run too (one loader, whole-file validation), naming verify.<key>, fail-closed", async () => {
    const { repo } = initPlanRepo();
    fs.writeFileSync(
      path.join(repo, ".agent-primitives.json"),
      JSON.stringify({
        link: ["vendor"],
        verify: { checks: { build: "build" }, oder: ["build"] },
      }),
    );
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      mutants: [{ file: "fixture.js", line: 2, replace: "  return false;" }],
    });

    const run = await spawnCli(["-C", repo, "probe", "--plan", planPath]);

    const envelope = JSON.parse(run.stdout);
    expect(envelope.status).toBe("usage_error");
    expect(envelope.reason).toBe("defaults_file_invalid");
    expect(
      envelope.warnings.some(
        (w: string) =>
          w.includes(path.join(repo, ".agent-primitives.json")) &&
          w.includes('unknown key "verify.oder"'),
      ),
    ).toBe(true);
  }, 30000);

  /** A repository whose fixture carries `count` one-line functions and a
   * test that catches a mutant of any of them: enough mutants for one
   * plan envelope to exceed the default `-m`. */
  function initWidePlanRepo(
    count: number,
    root?: string,
  ): { repo: string; planPath: string } {
    // `root` lets a test that measures the envelope against a tight
    // bound place the repository under a short, fixed path, since the
    // repository path appears in the envelope (`cwd`, every mutant's
    // `file`) and would otherwise vary with the ambient `TMPDIR`.
    let repo: string;
    if (root === undefined) {
      repo = makeTmpDir();
    } else {
      repo = fs.mkdtempSync(path.join(root, "ap-cli-test-repo-"));
      tmpDirs.push(repo);
    }
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    const fns = Array.from(
      { length: count },
      (_v, i) => `function f${String(i)}(n) { return n + ${String(i)}; }`,
    );
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        ...fns,
        `module.exports = { ${fns.map((_f, i) => `f${String(i)}`).join(", ")} };`,
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const m = require('./fixture.js');",
        `for (let i = 0; i < ${String(count)}; i++) {`,
        "  if (m['f' + i](1) !== 1 + i) process.exit(1);",
        "}",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      isolation: "inplace",
      mutants: Array.from({ length: count }, (_v, i) => ({
        file: "fixture.js",
        line: i + 1,
        replace: `function f${String(i)}(n) { return 999; }`,
      })),
    });
    return { repo, planPath };
  }

  it("a plan past a handful of mutants is reduced to the default -m: truncated, summary still complete, and the full result named in logs", async () => {
    const count = 12;
    const { repo, planPath } = initWidePlanRepo(count);

    const run = await spawnCli(["-C", repo, "probe", "--plan", planPath]);

    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("killed");
    // The envelope does not fit the default bound and says so...
    expect(parsed.truncated).toBe(true);
    expect(run.stdout.trimEnd().length).toBeLessThanOrEqual(8000);
    // ...and what it cut is `plan.results`: fewer entries than mutants,
    // the rest behind an honest marker.
    expect(parsed.plan.results.length).toBeLessThan(count);
    // The counts are never cut, so they still cover every mutant,
    // including the entries no longer shown.
    expect(parsed.plan.summary).toEqual({
      total: count,
      killed: count,
      survived: 0,
      inconclusive: 0,
      not_run: 0,
      build_failed: 0,
      build_detection_ambiguous: 0,
      build_detection_skipped: 0,
      met: count,
      violated: 0,
    });
    // The full result is on disk and named in `logs`, carrying every
    // mutant's four contract fields.
    const fullPath = (parsed.logs as string[]).find((log) =>
      /result-full-.*\.json$/.test(log),
    );
    expect(fullPath).toBeDefined();
    const full = JSON.parse(fs.readFileSync(fullPath as string, "utf8"));
    expect(full.plan.results).toHaveLength(count);
    for (const entry of full.plan.results) {
      expect(typeof entry.mutation_probe.mutant).toBe("string");
      expect(typeof entry.mutation_probe.verified_applied_via).toBe("string");
      expect(entry.mutation_probe.result).toBe("killed");
      expect(entry.mutation_probe.restored_verified).toBe(true);
    }
  }, 120000);

  it("a 55-mutant plan at the default -m still carries a complete plan.summary within the bound (per-mutant log paths do not inflate the protected top-level logs)", async () => {
    // Before per-mutant log paths were kept out of the protected
    // top-level `logs`, flattening them in there at 55 mutants (default
    // log dir) grew the reduction floor past what the reduction could
    // recover from, and the whole `plan` field (summary included) was
    // dropped, missing the 8000-char bound by 186 chars. Measured false
    // then; this test pins the fix.
    const count = 55;
    const { repo, planPath } = initWidePlanRepo(count);

    const run = await spawnCli(["-C", repo, "probe", "--plan", planPath]);

    expect(run.code).toBe(0);
    expect(run.stdout.trimEnd().length).toBeLessThanOrEqual(8000);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("killed");
    expect(parsed.truncated).toBe(true);
    // The counts survive the reduction at 55 mutants, where they did not
    // before the fix.
    expect(parsed.plan.summary).toEqual({
      total: count,
      killed: count,
      survived: 0,
      inconclusive: 0,
      not_run: 0,
      build_failed: 0,
      build_detection_ambiguous: 0,
      build_detection_skipped: 0,
      met: count,
      violated: 0,
    });
    expect(parsed.plan.results.length).toBeLessThan(count);
    const fullPath = (parsed.logs as string[]).find((log) =>
      /result-full-.*\.json$/.test(log),
    );
    expect(fullPath).toBeDefined();
    const full = JSON.parse(fs.readFileSync(fullPath as string, "utf8"));
    expect(full.plan.results).toHaveLength(count);
  }, 180000);

  it("a 40-mutant plan under a tight -m still carries a complete plan.summary (the bound where keepWhole decides the outcome)", async () => {
    // At the package default `-m 8000`, this host's per-mutant entry
    // size converges the reduction search on a scale whose `maxKeys`
    // (shared with `maxArray`) stays well above 5, the summary object's
    // own key count -- so a 12- or even 55-mutant plan (see the test
    // above) never actually needs `keepWhole` to keep `plan.summary`
    // whole: it would survive the reduction regardless, so a test at
    // that bound cannot tell whether `keepWhole` works: passing with
    // and without it proves nothing. A much tighter bound forces the
    // same reduction machinery down to a scale where `maxKeys` (and so a
    // plain object's own key budget) drops below 5, which is where
    // `keepWhole` actually earns its keep. Measured directly (not
    // through this test) with `keepWhole` disabled at this same `-m`:
    // `plan.summary` differs from the full count and `plan.results` is
    // reduced to a handful of entries INSTEAD of the summary, rather
    // than beside it.
    //
    // Without an explicit `--log-dir`, the default log dir is
    // `<os.tmpdir()>/agent-primitives-<uid>/<run-id>`, and that path's length
    // eats into the same 900-char bound the reduction has to fit within
    // -- long enough on some hosts (a longer ambient `TMPDIR`) to drop
    // the bound below what `plan.summary` needs and fail this test for a
    // reason that has nothing to do with `keepWhole`. A short, fixed
    // `--log-dir` AND a short, fixed repository path (both built from
    // `/tmp` directly rather than `os.tmpdir()`, so they stay short even
    // when `TMPDIR` itself is long: the repository path appears in the
    // envelope's `cwd` and in every mutant's `file`) remove that
    // dependency, which is what lets the `stdout.length` bound be
    // asserted here as well.
    const count = 40;
    const { repo, planPath } = initWidePlanRepo(count, "/tmp");
    const maxChars = 900;
    const logDir = fs.mkdtempSync(path.join("/tmp", "ap-cli-test-"));
    tmpDirs.push(logDir);

    const run = await spawnCli([
      "-C",
      repo,
      "-m",
      String(maxChars),
      "-l",
      logDir,
      "probe",
      "--plan",
      planPath,
    ]);

    expect(run.code).toBe(0);
    expect(run.stdout.trimEnd().length).toBeLessThanOrEqual(maxChars);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("killed");
    expect(parsed.truncated).toBe(true);
    expect(parsed.plan.summary).toEqual({
      total: count,
      killed: count,
      survived: 0,
      inconclusive: 0,
      not_run: 0,
      build_failed: 0,
      build_detection_ambiguous: 0,
      build_detection_skipped: 0,
      met: count,
      violated: 0,
    });
  }, 60000);

  it("wiring regression (--plan): deleting the CLI's own reconcileEnvelopeDiffTruncation call regresses a 3-mutant plan at the DEFAULT budget to a mid-hunk/mid-line cut reported as truncated: false, even with a long -l log directory competing for the same budget", async () => {
    const lineCount = 80;
    const repo = fs.mkdtempSync(path.join("/tmp", "ap-cli-test-repo-"));
    tmpDirs.push(repo);
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    fs.writeFileSync(
      path.join(repo, "wide.txt"),
      Array.from({ length: lineCount }, (_, i) => buildWideLine(i)).join("\n") +
        "\n",
    );
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    const patchPath = path.join(repo, "wide.patch");
    fs.writeFileSync(patchPath, buildWidePatch("wide.txt", lineCount));
    const planPath = writePlan(repo, {
      test: "true",
      mutants: [
        { file: "wide.txt", patch: patchPath, expect: "pass" },
        { file: "wide.txt", patch: patchPath, expect: "pass" },
        { file: "wide.txt", patch: patchPath, expect: "pass" },
      ],
    });
    // A long `-l` directory (roughly 120 characters), so its own path
    // (repeated per mutant on `plan.results[i].test.logPath`/`.logs`)
    // competes for the same budget the excerpt does -- the shape that
    // measurably forced the correction to cut the plan's own default
    // budget in the reviewed sweep.
    const logDir = path.join(
      "/tmp",
      "ap-cli-test-logdir-wiring-plan-" + "x".repeat(80),
    );
    tmpDirs.push(logDir);

    const run = await spawnCli([
      "-C",
      repo,
      "-l",
      logDir,
      "probe",
      "--plan",
      planPath,
    ]);

    expect(run.code).toBe(0);
    // No byte ceiling here (see the removed round-6 bound-regression
    // tests, dropped for exactly this reason): the contract this test
    // pins is that the per-mutant correction ran at all -- `truncated`,
    // the hunk-boundary/mid-hunk shape, and the descriptor clause below
    // -- not a byte count that would sit inside the envelope's own
    // run-to-run noise (a timing digit, a temp-dir name).
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("killed");
    // The envelope's own top-level flag: something in the result really
    // was cut, not only the per-mutant `diff.truncated` checked below.
    expect(parsed.truncated).toBe(true);
    expect(parsed.plan.results.length).toBeGreaterThan(0);
    const entry = parsed.plan.results[0];
    const diff = entry.mutant.diff;
    expect(diff.hunkCount).toBe(15);
    expect(diff.truncated).toBe(true);
    expect(diff.text).not.toMatch(ENVELOPE_OMISSION_MARKER_RE);
    const clause =
      diff.hunkTruncated === true
        ? "see mutant.diff (cut mid-hunk)"
        : "see mutant.diff (truncated)";
    if (diff.hunkTruncated !== true) {
      expect(trimToLastCompleteHunk(diff.text)).toBe(diff.text);
    }
    expectDescriptorStatesClauseUnlessCut(entry.mutation_probe.mutant, clause);
    expectDescriptorStatesClauseUnlessCut(
      entry.mutation_probe.verified_applied_via,
      clause,
    );
  }, 60000);

  // The CLI's own pass of `global.maxChars` as the third
  // `reconcileEnvelopeDiffTruncation` argument (at both call sites) is
  // pinned in-process by `test/cli-maxchars-wiring.test.ts`, on the
  // argument itself rather than on the envelope's final byte count: the
  // few bytes the argument is worth at a given `-m` sit inside the
  // envelope's run-to-run noise (a timing digit, a temp-dir name), so a
  // spawned-CLI test calibrated to that margin passed locally and failed
  // on CI by one character. What the argument DOES with the budget is
  // pinned by the `enforceEnvelopeBudget` tests in `mutant.test.ts`.

  it("on SIGINT during mutant 2 of 3: restores the in-flight mutant, never applies the third, exits 130 with no output", async () => {
    const { repo, before } = initPlanRepo();
    const lockDir = makeTmpDir();
    const heartbeat = path.join(repo, "heartbeat.txt");
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      isolation: "inplace",
      mutants: [
        { file: "fixture.js", line: 2, replace: "  return false;" },
        {
          file: "fixture.js",
          line: 5,
          replace: "  return true; // SLOW_MARKER",
        },
        { file: "fixture.js", line: 7, replace: "module.exports = {};" },
      ],
    });

    const child = spawnCliRaw(["-C", repo, "probe", "--plan", planPath], {
      env: { AGENT_PRIMITIVES_LOCK_DIR: lockDir },
    });
    const run = collectCli(child);

    // Readiness: the heartbeat file only appears once the SECOND
    // mutant's test run is actually running, so the signal below lands
    // mid-plan rather than at a guessed moment.
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(heartbeat)) {
      if (Date.now() > deadline) {
        throw new Error("heartbeat.txt never appeared before the deadline");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));

    child.kill("SIGINT");
    const result = await run;

    expect(result.code).toBe(130);
    expect(result.stdout).toBe("");
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
    expect(runsIn(repo)).toBe(3);
    expect(fs.readdirSync(lockDir)).toEqual([]);
  }, 40000);

  it("on SIGTERM during mutant 2 of 3: restores the in-flight mutant, never applies the third, exits 143 with no output", async () => {
    const { repo, before } = initPlanRepo();
    const lockDir = makeTmpDir();
    const heartbeat = path.join(repo, "heartbeat.txt");
    const planPath = writePlan(repo, {
      test: "node fixture.test.js",
      isolation: "inplace",
      mutants: [
        { file: "fixture.js", line: 2, replace: "  return false;" },
        {
          file: "fixture.js",
          line: 5,
          replace: "  return true; // SLOW_MARKER",
        },
        { file: "fixture.js", line: 7, replace: "module.exports = {};" },
      ],
    });

    const child = spawnCliRaw(["-C", repo, "probe", "--plan", planPath], {
      env: { AGENT_PRIMITIVES_LOCK_DIR: lockDir },
    });
    const run = collectCli(child);

    // Readiness: the heartbeat file only appears once the SECOND
    // mutant's test run is actually running, so the signal below lands
    // mid-plan rather than at a guessed moment.
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(heartbeat)) {
      if (Date.now() > deadline) {
        throw new Error("heartbeat.txt never appeared before the deadline");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));

    child.kill("SIGTERM");
    const result = await run;

    expect(result.code).toBe(143);
    // No envelope at all: the handler ends the process before anything
    // could print a verdict it is about to make moot.
    expect(result.stdout).toBe("");
    // The in-flight (second) mutant was restored...
    expect(fs.readFileSync(path.join(repo, "fixture.js"), "utf8")).toBe(before);
    // ...the third mutant never ran (baseline + two mutant runs only)...
    expect(runsIn(repo)).toBe(3);
    // ...and neither a lock nor a marker was left behind.
    expect(fs.readdirSync(lockDir)).toEqual([]);
  }, 40000);

  it("on SIGTERM during a baseline that rewrites both targets of a 2-file plan, both are left exactly as the baseline wrote them", async () => {
    // The shared setup arms the signal handler's restore slot once per
    // target as it opens each one (`openTarget`), so by the time the
    // baseline runs the slot is still armed to whichever target was
    // opened LAST. Left armed through a plan's baseline, a signal there
    // used to restore only that last target and leave the others as the
    // baseline wrote them -- an asymmetry across targets. A plan clears
    // the slot before its baseline runs, so a signal there restores
    // nothing and every target is left exactly as the baseline wrote
    // it, the same as the non-signal `target_changed_during_baseline`
    // path already does.
    const repo = makeTmpDir();
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    execFileSync("git", ["config", "user.name", "test"], { cwd: repo });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
    const beforeA = "module.exports = { a: 1 };\n";
    const beforeB = "module.exports = { b: 2 };\n";
    fs.writeFileSync(path.join(repo, "fileA.js"), beforeA);
    fs.writeFileSync(path.join(repo, "fileB.js"), beforeB);
    // The shared baseline command: rewrites BOTH targets (a
    // formatter/codegen stand-in), then a heartbeat worker signals
    // readiness and keeps the process alive long enough for the signal
    // below to land mid-run, well after both targets were rewritten.
    fs.writeFileSync(
      path.join(repo, "baseline-worker.js"),
      [
        "const fs = require('node:fs');",
        "fs.appendFileSync('fileA.js', '// baseline-touched\\n');",
        "fs.appendFileSync('fileB.js', '// baseline-touched\\n');",
        "const { spawn } = require('node:child_process');",
        "spawn(process.execPath, ['heartbeat-worker.js'], { stdio: 'inherit' });",
        "setTimeout(() => { process.exit(0); }, 15000);",
        "",
      ].join("\n"),
    );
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
        "setTimeout(() => { clearInterval(id); process.exit(0); }, 15000);",
        "",
      ].join("\n"),
    );
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"],
      { cwd: repo },
    );
    const planPath = writePlan(repo, {
      test: "node baseline-worker.js",
      isolation: "inplace",
      mutants: [
        { file: "fileA.js", line: 1, replace: "// mutantA" },
        { file: "fileB.js", line: 1, replace: "// mutantB" },
      ],
    });
    const lockDir = makeTmpDir();
    const heartbeat = path.join(repo, "heartbeat.txt");

    const child = spawnCliRaw(["-C", repo, "probe", "--plan", planPath], {
      env: { AGENT_PRIMITIVES_LOCK_DIR: lockDir },
    });
    const run = collectCli(child);

    const deadline = Date.now() + 20000;
    while (!fs.existsSync(heartbeat)) {
      if (Date.now() > deadline) {
        throw new Error("heartbeat.txt never appeared before the deadline");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));

    child.kill("SIGTERM");
    const result = await run;

    expect(result.code).toBe(143);
    expect(result.stdout).toBe("");
    const afterA = fs.readFileSync(path.join(repo, "fileA.js"), "utf8");
    const afterB = fs.readFileSync(path.join(repo, "fileB.js"), "utf8");
    // Both targets are left exactly as the baseline wrote them -- NEITHER
    // reverted to its pre-baseline content, whichever of the two the
    // shared setup happened to open (and arm the restore slot to) last.
    expect(afterA).toBe(beforeA + "// baseline-touched\n");
    expect(afterB).toBe(beforeB + "// baseline-touched\n");
    // Nothing was mutated (the baseline never even finished), so no
    // in-flight marker was ever written; the lock is released too.
    expect(fs.readdirSync(lockDir)).toEqual([]);
  }, 40000);
});

describe("cli: probe --plan with a test command per mutant", () => {
  function git(cwd: string, args: string[]): void {
    execFileSync("git", args, { cwd });
  }

  /** One function and a test that exits non-zero for a mutant of it,
   * printing nothing: an envelope with no run-dependent output. */
  function initRepo(): { repo: string; logs: string } {
    const repo = makeTmpDir();
    const logs = makeTmpDir();
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    git(repo, ["config", "user.name", "test"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    fs.writeFileSync(
      path.join(repo, "fixture.js"),
      [
        "function isPositive(n) {",
        "  return n > 0;",
        "}",
        "module.exports = { isPositive };",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repo, "fixture.test.js"),
      [
        "const { isPositive } = require('./fixture.js');",
        "if (isPositive(5) !== true) process.exit(1);",
        "if (isPositive(0) !== false) process.exit(1);",
        "",
      ].join("\n"),
    );
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
    return { repo, logs };
  }

  function writePlan(logs: string, plan: unknown): string {
    const planPath = path.join(logs, "plan.json");
    fs.writeFileSync(planPath, JSON.stringify(plan));
    return planPath;
  }

  /** Replaces what differs between two runs of the same plan: the
   * temporary paths, the log and result-full file names, the durations
   * and the package version. */
  function normalized(
    envelope: unknown,
    repo: string,
    logs: string,
  ): Record<string, unknown> {
    let text = JSON.stringify(envelope);
    for (const [dir, token] of [
      [repo, "<repo>"],
      [logs, "<logs>"],
    ]) {
      text = text
        .split(fs.realpathSync(dir))
        .join(token)
        .split(dir)
        .join(token);
    }
    text = text
      .replace(/exec-\d+-\w+\.log/g, "exec-<id>.log")
      .replace(/result-full-[0-9a-f-]+\.json/g, "result-full-<id>.json");
    const walk = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(walk);
      if (value === null || typeof value !== "object") return value;
      return Object.fromEntries(
        Object.entries(value).map(([key, inner]) => [
          key,
          key === "durationMs"
            ? 0
            : key === "version"
              ? "<version>"
              : walk(inner),
        ]),
      );
    };
    return walk(JSON.parse(text)) as Record<string, unknown>;
  }

  const ONE_COMMAND_PLAN = {
    test: "node fixture.test.js",
    isolation: "inplace",
    mutants: [
      { file: "fixture.js", line: 2, replace: "  return false;" },
      {
        file: "fixture.js",
        line: 4,
        replace: "module.exports = { isPositive, extra: 1 };",
      },
    ],
  };

  /** The envelope this package printed for `ONE_COMMAND_PLAN` before a
   * plan could name more than one test command, captured from that
   * release's own build and normalized the same way as below. */
  const ONE_COMMAND_ENVELOPE_BEFORE = {
    tool: "agent-primitives",
    version: "<version>",
    command: "probe",
    status: "survived",
    durationMs: 0,
    cwd: "<repo>",
    truncated: false,
    logs: ["<logs>/exec-<id>.log", "<logs>/result-full-<id>.json"],
    warnings: [],
    expectation: "violated",
    plan: {
      baseline: {
        exitCode: 0,
        durationMs: 0,
        logPath: "<logs>/exec-<id>.log",
        timedOut: false,
      },
      results: [
        {
          index: 0,
          file: "<repo>/fixture.js",
          expect: "fail",
          status: "killed",
          warnings: [],
          mutant: {
            file: "<repo>/fixture.js",
            line: 2,
            before: "  return n > 0;",
            after: "  return false;",
            form: "replace",
          },
          mutation_probe: {
            mutant: "<repo>/fixture.js:2:   return n > 0; ->   return false;",
            verified_applied_via:
              "<repo>/fixture.js:2\n-   return n > 0;\n+   return false;",
            result: "killed",
            restored_verified: true,
            expectation: "met",
          },
          test: {
            command: "node fixture.test.js",
            exitCode: 1,
            durationMs: 0,
            timedOut: false,
            stdoutTail: "",
            stderrTail: "",
            logPath: "<logs>/exec-<id>.log",
          },
          logs: [],
        },
        {
          index: 1,
          file: "<repo>/fixture.js",
          expect: "fail",
          status: "survived",
          warnings: [],
          mutant: {
            file: "<repo>/fixture.js",
            line: 4,
            before: "module.exports = { isPositive };",
            after: "module.exports = { isPositive, extra: 1 };",
            form: "replace",
          },
          mutation_probe: {
            mutant:
              "<repo>/fixture.js:4: module.exports = { isPositive }; -> module.exports = { isPositive, extra: 1 };",
            verified_applied_via:
              "<repo>/fixture.js:4\n- module.exports = { isPositive };\n+ module.exports = { isPositive, extra: 1 };",
            result: "survived",
            restored_verified: true,
            expectation: "violated",
          },
          test: {
            command: "node fixture.test.js",
            exitCode: 0,
            durationMs: 0,
            timedOut: false,
            stdoutTail: "",
            stderrTail: "",
            logPath: "<logs>/exec-<id>.log",
          },
          logs: [],
        },
      ],
      summary: {
        total: 2,
        killed: 1,
        survived: 1,
        inconclusive: 0,
        not_run: 0,
        build_failed: 0,
        build_detection_ambiguous: 0,
        build_detection_skipped: 0,
        met: 1,
        violated: 1,
      },
    },
    isolation: {
      mode: "inplace",
      path: null,
      linked: [],
      linkedNamedBy: [],
      syncedTrackedFiles: 0,
      syncedUntrackedFiles: 0,
    },
  };

  it("a plan naming one command prints the envelope it printed before, plus plan.baselines and each result's test_command and baseline_index", async () => {
    const { repo, logs } = initRepo();
    const run = await spawnCli([
      "-C",
      repo,
      "-l",
      logs,
      "probe",
      "--plan",
      writePlan(logs, ONE_COMMAND_PLAN),
    ]);
    expect(run.code).toBe(1);
    const raw = JSON.parse(run.stdout);
    const after = normalized(raw, repo, logs);
    const plan = after.plan as Record<string, unknown>;

    // The fields a plan naming one command has always carried, unchanged:
    expect(after.logs).toEqual(ONE_COMMAND_ENVELOPE_BEFORE.logs);
    expect(raw.logs[0]).toBe(raw.plan.baseline.logPath);
    expect(plan.baseline).toEqual(ONE_COMMAND_ENVELOPE_BEFORE.plan.baseline);
    expect(plan.summary).toEqual(ONE_COMMAND_ENVELOPE_BEFORE.plan.summary);
    // ...every other field too, the additions aside:
    const { baselines, ...planWithoutBaselines } = plan;
    expect({
      ...after,
      plan: {
        ...planWithoutBaselines,
        results: (plan.results as Record<string, unknown>[]).map(
          ({
            test_command: _command,
            baseline_index: _index,
            line_content: _lineContent,
            ...rest
          }) => rest,
        ),
      },
    }).toEqual(ONE_COMMAND_ENVELOPE_BEFORE);
    // ...and the additions themselves: one baseline, the same one.
    expect(baselines).toEqual([
      {
        index: 0,
        command: "node fixture.test.js",
        status: "passed",
        ...ONE_COMMAND_ENVELOPE_BEFORE.plan.baseline,
        entries: [0, 1],
      },
    ]);
    expect(raw.plan.baselines[0].logPath).toBe(raw.plan.baseline.logPath);
    expect(
      (plan.results as Record<string, unknown>[]).map((r) => [
        r.test_command,
        r.baseline_index,
      ]),
    ).toEqual([
      ["node fixture.test.js", 0],
      ["node fixture.test.js", 0],
    ]);
  }, 30000);

  it("a plan with a long command per mutant that does not fit -m leaves test_command out of the results first, and the saved full result keeps it", async () => {
    const { repo, logs } = initRepo();
    const commands = [1, 2, 3].map(
      (n) => `node fixture.test.js # ${String(n).repeat(1200)}`,
    );
    const run = await spawnCli([
      "-C",
      repo,
      "-l",
      logs,
      "probe",
      "--plan",
      writePlan(logs, {
        isolation: "inplace",
        mutants: commands.map((test) => ({
          file: "fixture.js",
          line: 2,
          replace: "  return false;",
          test,
        })),
      }),
    ]);
    expect(run.code).toBe(0);
    expect(run.stdout.trimEnd().length).toBeLessThanOrEqual(8000);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.truncated).toBe(true);
    expect(parsed.warnings).toEqual([
      expect.stringContaining("plan.results[].test_command left out"),
    ]);
    // Every result is still there with its group; only the repeated
    // command went, and the table of commands still names each one.
    expect(parsed.plan.results).toHaveLength(3);
    for (const [i, result] of parsed.plan.results.entries()) {
      expect(result).not.toHaveProperty("test_command");
      expect(result.baseline_index).toBe(i);
      expect(result.status).toBe("killed");
    }
    expect(
      parsed.plan.baselines.map((b: { command: string }) =>
        b.command.slice(0, 30),
      ),
    ).toEqual(commands.map((c) => c.slice(0, 30)));
    // The complete result is what the envelope's `logs` names.
    const fullPath = parsed.logs.find((l: string) =>
      /result-full-.+\.json$/.test(l),
    );
    const full = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    expect(
      full.plan.results.map((r: { test_command: string }) => r.test_command),
    ).toEqual(commands);
    expect(full.warnings).toEqual([]);
  }, 30000);

  it.each([
    // The note costs more than the drop saves: the plain reduction is what
    // is printed, with its verdicts and without a note.
    {
      n: 20,
      command: "short",
      max: 8000,
      minRows: 7,
      minVerdicts: 7,
      note: false,
    },
    {
      n: 3,
      command: "long",
      max: 1200,
      minRows: 2,
      minVerdicts: 0,
      note: false,
    },
    // The drop keeps something more: the note is there.
    {
      n: 6,
      command: "long",
      max: 8000,
      minRows: 6,
      minVerdicts: 6,
      note: true,
    },
  ])(
    "$n mutants with a $command command each at -m $max: at least $minRows results ($minVerdicts with a verdict), within -m, and the note is $note",
    async ({ n, command, max, minRows, minVerdicts, note }) => {
      // A short log directory: the numbers below are what the plain
      // reduction keeps in this fixture (a long one leaves fewer rows).
      const { repo } = initRepo();
      const logs = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "ap-"));
      tmpDirs.push(logs);
      const run = await spawnCli([
        "-C",
        repo,
        "-l",
        logs,
        "-m",
        String(max),
        "probe",
        "--plan",
        writePlan(logs, {
          isolation: "inplace",
          mutants: Array.from({ length: n }, (_v, i) => ({
            file: "fixture.js",
            line: 2,
            replace: `  return false; // ${String(i)}`,
            test:
              command === "short"
                ? `node fixture.test.js --case ${String(i)}`
                : `node fixture.test.js # ${String(i % 10).repeat(1200)} ${String(i)}`,
          })),
        }),
      ]);
      expect(run.stdout.trimEnd().length).toBeLessThanOrEqual(max);
      const parsed = JSON.parse(run.stdout);
      const results = ((parsed.plan.results ?? []) as unknown[]).filter(
        (r): r is { mutation_probe?: { result?: string } } =>
          typeof r === "object",
      );
      expect(results.length).toBeGreaterThanOrEqual(minRows);
      expect(
        results.filter((r) => r.mutation_probe?.result !== undefined).length,
      ).toBeGreaterThanOrEqual(minVerdicts);
      expect(parsed.plan.summary.total).toBe(n);
      expect(parsed.expectation).toBe("met");
      expect(
        (parsed.warnings as string[]).some((w) =>
          w.includes("test_command left out"),
        ),
      ).toBe(note);
    },
    120000,
  );

  it("--print reads the unreduced result, so the note about a field the reduction left out is not printed", async () => {
    const { repo, logs } = initRepo();
    const planPath = writePlan(logs, {
      isolation: "inplace",
      mutants: [1, 2, 3, 4, 5, 6].map((n) => ({
        file: "fixture.js",
        line: 2,
        replace: `  return false; // ${String(n)}`,
        test: `node fixture.test.js # ${String(n).repeat(1200)}`,
      })),
    });
    const args = ["-C", repo, "-l", logs, "probe", "--plan", planPath];
    const reduced = JSON.parse((await spawnCli(args)).stdout);
    expect(reduced.warnings).toEqual([
      expect.stringContaining("test_command left out"),
    ]);
    const printed = JSON.parse(
      (await spawnCli([...args, "--print", "warnings,plan.summary"])).stdout,
    );
    expect(printed.warnings).toEqual([]);
    expect(printed["plan.summary"]).toBeDefined();
  }, 60000);

  it("--summary of 3 killed mutants at a -m where they fit only with the directory line prints all three and no mutant-line marker", async () => {
    const { repo, logs } = initRepo();
    // The extra length keeps the full paths above -m also where the temp
    // directory is short.
    const longLogs = path.join(logs, "l".repeat(40));
    const summary = await spawnCli([
      "-C",
      repo,
      "-l",
      longLogs,
      "-m",
      "740",
      "probe",
      "--plan",
      writePlan(logs, {
        isolation: "inplace",
        test: "node fixture.test.js",
        mutants: [0, 1, 2].map((i) => ({
          file: "fixture.js",
          line: 2,
          replace: `  return false; // ${String(i)}`,
        })),
      }),
      "--summary",
    ]);
    expect(summary.stdout.length).toBeLessThanOrEqual(740);
    expect(summary.stdout.match(/^#\d/gm)).toHaveLength(3);
    expect(summary.stdout).toContain("\nlogs: ");
    expect(summary.stdout).not.toContain("more mutant line");
    expect(summary.stdout).not.toContain("read the full result");
  }, 60000);

  it("a plan naming two commands lists both baseline logs, in group order, before the result-full entry", async () => {
    const { repo, logs } = initRepo();
    const second = "node fixture.test.js && true";
    const run = await spawnCli([
      "-C",
      repo,
      "-l",
      logs,
      "probe",
      "--plan",
      writePlan(logs, {
        isolation: "inplace",
        mutants: [
          {
            file: "fixture.js",
            line: 2,
            replace: "  return false;",
            test: "node fixture.test.js",
          },
          {
            file: "fixture.js",
            line: 2,
            replace: "  return n >= 0;",
            test: second,
          },
        ],
      }),
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("killed");
    expect(
      parsed.plan.baselines.map((b: { command: string; status: string }) => [
        b.command,
        b.status,
      ]),
    ).toEqual([
      ["node fixture.test.js", "passed"],
      [second, "passed"],
    ]);
    expect(parsed.plan.baseline.logPath).toBe(parsed.plan.baselines[0].logPath);
    expect(parsed.logs).toEqual([
      parsed.plan.baselines[0].logPath,
      parsed.plan.baselines[1].logPath,
      expect.stringMatching(/result-full-.+\.json$/),
    ]);
    expect(
      parsed.plan.results.map((r: { test_command: string }) => r.test_command),
    ).toEqual(["node fixture.test.js", second]);
    expect(parsed.plan.results[1].test.command).toBe(second);
  }, 30000);

  it("a plan file with no test command for one of its mutants is usage_error/plan_invalid naming plan.test, before anything runs", async () => {
    const { repo, logs } = initRepo();
    const run = await spawnCli([
      "-C",
      repo,
      "-l",
      logs,
      "probe",
      "--plan",
      writePlan(logs, {
        mutants: [
          {
            file: "fixture.js",
            line: 2,
            replace: "  return false;",
            test: "node fixture.test.js",
          },
          { file: "fixture.js", line: 2, replace: "  return n >= 0;" },
        ],
      }),
    ]);
    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.status).toBe("usage_error");
    expect(parsed.reason).toBe("plan_invalid");
    expect(parsed.warnings.join("\n")).toContain(
      'plan.test must be a non-empty string unless every mutant has its own "test" (plan.mutants[1] has none)',
    );
    expect(parsed.plan).toBeUndefined();
  }, 30000);
});

describe("cli probe and verify: --max-log-mib", () => {
  /** 1024 bytes, spelled as the option takes it. */
  const LIMIT = String(1 / 1024);
  /** Run with `node -e` (the spawned CLI's PATH has few binaries). Finite,
   * so a missing cut costs a failed assertion, not the disk. */
  const FLOOD = "process.stdout.write('x'.repeat(4096))";

  function fixtureRepo(): string {
    const repo = makeTmpDir();
    const git = (args: string[]): void => {
      execFileSync("git", args, { cwd: repo });
    };
    git(["init", "-q"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    git(["add", "-A"]);
    git([
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "x",
    ]);
    return repo;
  }

  /** Floods only while the mutant is in the file, and exits 0. */
  const TEST = `node -e "if (require('fs').readFileSync('a.txt', 'utf8').startsWith('two')) ${FLOOD}"`;

  it.each([
    {
      form: "a single probe",
      argv: (): string[] => [
        "--file",
        "a.txt",
        "-n",
        "1",
        "-r",
        "two",
        "-t",
        TEST,
      ],
      reason: "log_cap",
    },
    {
      form: "a --plan",
      argv: (): string[] => {
        const plan = path.join(makeTmpDir(), "plan.json");
        fs.writeFileSync(
          plan,
          JSON.stringify({
            test: TEST,
            mutants: [{ file: "a.txt", line: 1, replace: "two" }],
          }),
        );
        return ["--plan", plan];
      },
      reason: "mutant_inconclusive",
    },
  ])(
    "$form ends a run over the limit, exit 2",
    async ({ argv, reason }) => {
      const run = await spawnCli([
        "-C",
        fixtureRepo(),
        "-l",
        makeTmpDir(),
        "probe",
        ...argv(),
        "-i",
        "inplace",
        "--max-log-mib",
        LIMIT,
      ]);

      expect(run.code).toBe(2);
      const parsed = JSON.parse(run.stdout);
      expect(parsed.reason).toBe(reason);
      expect(run.stdout).toContain("passed the log limit of 0.0009765625 MiB");
    },
    30_000,
  );

  /** Exits 1, without output, only while the mutant is in the file. */
  const KILLS = `node -e "process.exit(require('fs').readFileSync('a.txt', 'utf8').startsWith('two') ? 1 : 0)"`;

  /** A `--pre` that floods from its third run on: with one mutant, the
   * final rebuild. */
  function floodOnThirdRun(): string {
    const counter = JSON.stringify(path.join(makeTmpDir(), "runs"));
    return `echo x >> ${counter}; n=0; while read l; do n=$((n+1)); done < ${counter}; if [ $n -ge 3 ]; then node -e "${FLOOD}"; fi`;
  }

  it.each([
    {
      run: "only the final rebuild is cut",
      plan: (): object => ({ test: KILLS, pre: floodOnThirdRun() }),
      code: 2,
      results: ["killed"],
      named: true,
    },
    {
      run: "the baseline is cut",
      plan: (): object => ({ test: `node -e "${FLOOD}"` }),
      code: 2,
      results: ["not_applicable"],
      named: false,
    },
    {
      run: "nothing is cut",
      plan: (): object => ({ test: KILLS }),
      code: 0,
      results: ["killed"],
      named: false,
    },
  ])(
    "--plan --report mutation-probes where $run: cut rebuild named on stderr is $named",
    async ({ plan, code, results, named }) => {
      const planPath = path.join(makeTmpDir(), "plan.json");
      fs.writeFileSync(
        planPath,
        JSON.stringify({
          ...plan(),
          mutants: [{ file: "a.txt", line: 1, replace: "two" }],
        }),
      );

      const run = await spawnCli([
        "-C",
        fixtureRepo(),
        "-l",
        makeTmpDir(),
        "probe",
        "--plan",
        planPath,
        "-i",
        "inplace",
        "--max-log-mib",
        LIMIT,
        "--report",
        "mutation-probes",
      ]);

      expect(run.code).toBe(code);
      const items = JSON.parse(run.stdout) as { result: string }[];
      expect(items.map((item) => item.result)).toEqual(results);
      expect(
        run.stderr.includes("the final --pre rebuild was cut (log_cap)"),
      ).toBe(named);
    },
    30_000,
  );

  it("verify ends a check over the limit, exit 2", async () => {
    const run = await spawnCli([
      "-C",
      makeTmpDir(),
      "-l",
      makeTmpDir(),
      "verify",
      "-c",
      "",
      "-x",
      `flood=node -e "${FLOOD}"`,
      "--max-log-mib",
      LIMIT,
    ]);

    expect(run.code).toBe(2);
    const parsed = JSON.parse(run.stdout);
    expect(parsed.checks[0]).toMatchObject({
      status: "error",
      reason: "log_cap",
    });
  });

  it.each(["probe", "verify"])(
    "%s documents the option with its default of 1024 and refuses a bad value",
    async (command) => {
      const help = await spawnCli([command, "--help"]);
      expect(help.stdout).toContain("--max-log-mib <n>");
      expect(help.stdout.replace(/\s+/g, " ")).toContain("(default: 1024)");

      for (const value of ["0", "-1", "abc", "Infinity"]) {
        const run = await spawnCli([command, "--max-log-mib", value]);
        expect(run.code, value).toBe(2);
        expect(JSON.parse(run.stdout).message, value).toContain(
          "--max-log-mib must be a positive number of mebibytes",
        );
      }
    },
    30_000,
  );
});
