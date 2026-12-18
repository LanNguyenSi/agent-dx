// The parse bounds (`util/bounded-parse.ts`): a file a third-party parser
// would not finish in time, or a workflow file over the workflow parse limit,
// fails the run with a report naming the file, through every public entry.
//
// In a file of its own because every trip of the time bound costs its two to
// four seconds of processor time, which would slow each of the suites these
// tests could otherwise join.

import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as hostParse } from "@typescript-eslint/parser";
import { checkFiles, checkPath, checkText } from "../src/engine.js";
import { mergeConfig } from "../src/config.js";
import { allPacks } from "../src/packs/registry.js";
import {
  renderSummary,
  runSlopCheck,
  summaryToToolResult,
} from "../src/mcp-check.js";
import { runParseBounded } from "../src/util/bounded-parse.js";
import type { CheckOptions } from "../src/engine.js";
import type { CheckSummary } from "../src/types.js";
import { ensureBuilt } from "./built-cli.js";

const here = path.dirname(fileURLToPath(import.meta.url));

// A trip waits for its bound, and on a busy machine for up to two more
// attempts with more wall time (21 times the bound at most).
const TRIP_TIMEOUT_MS = 300_000;

// The parse time bound: 2000 ms, and 1 ms for every 250 characters.
const SLOW_TS_BOUND_MS = 2561;
const SLOW_YAML_BOUND_MS = 4400;

// The TypeScript parser needs time that grows with the square of the number
// of `export ` in a row (about 5 s for 64 KB of it), so this text is far
// over its bound. The first line makes the parser rule out an arrow
// function at the offset where LATER_TS has one, which an interrupted parser
// instance would carry into the next file.
const SLOW_TS = `const f = a ? (b) : c => d;\n${"export ".repeat(20000)}`;
// The banner is the finding; the arrow function with a return type is what a
// parser instance left over from SLOW_TS can no longer read.
const LATER_TS = "const fffff = (b): c => d;\n// ====================\n";
// Nesting the TypeScript parser cannot follow: it runs out of stack part-way
// and throws, with the same arrow function ruled out as in SLOW_TS.
const DEEP_TS = `const f = a ? (b) : c => d;\nconst x = ${"(".repeat(20000)}1${")".repeat(20000)};\n`;
// yaml needs time that grows with the square of the number of `* ` (about
// 1.7 s for 128 KB of it), so these 600000 characters are far over their
// bound. The size is under the workflow parse limit.
const SLOW_YAML = "* ".repeat(300000);
// One byte over the workflow parse limit of 1 MiB, and trivial to parse.
const BIG_YAML = `# ${"x".repeat(1024 * 1024 - 11)}\non: push\n`;
const UNSAFE_YAML = [
  "on: push",
  "jobs:",
  "  j:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo ${{ github.event.issue.title }}",
  "",
].join("\n");

const scratchDirs: string[] = [];
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function scratchDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slop-parse-bounds-"));
  scratchDirs.push(dir);
  return dir;
}
function write(root: string, rel: string, text: string): string {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const PACKS = ["comment-slop", "workflow-slop"];
const rulesOf = (pack: string): string[] =>
  allPacks
    .flatMap((p) => p.rules)
    .filter((r) => r.pack === pack)
    .map((r) => r.id);
/** A `rules` block that leaves `only` as the one enabled rule of `pack`. */
const onlyRule = (pack: string, only?: string) =>
  Object.fromEntries(rulesOf(pack).map((id) => [id, { enabled: id === only }]));
function options(extra: Partial<CheckOptions> = {}): CheckOptions {
  return {
    packs: allPacks,
    config: mergeConfig({}),
    packFilter: PACKS,
    ...extra,
  };
}

const timeReport = (
  file: string,
  parser: string,
  boundMs: number,
  chars: number,
): string =>
  `not parsed: ${file}: the ${parser} parser did not finish within the ${boundMs} ms parse bound for its ${chars} characters: no rule that needs it parsed looked at it, so this run is not clean (see docs/configuration.md, "Parse bounds")`;
const failureReport = (file: string, parser: string, why: string): string =>
  `not parsed: ${file}: the ${parser} parser failed (${why}): no rule that needs it parsed looked at it, so this run is not clean (see docs/configuration.md, "Parse bounds")`;
const sizeReport = (file: string, bytes: number): string =>
  `not parsed: ${file}: ${bytes} bytes is over the 1048576-byte (1 MiB) parse limit for a workflow file: no rule that needs it parsed looked at it, so this run is not clean (see docs/configuration.md, "Parse bounds")`;

interface Refused {
  rel: string;
  text: string;
  report: (file: string) => string;
}
const REFUSED: Record<string, Refused> = {
  "a TypeScript file over the time bound": {
    rel: "src/a-slow.ts",
    text: SLOW_TS,
    report: (file) =>
      timeReport(file, "TypeScript", SLOW_TS_BOUND_MS, SLOW_TS.length),
  },
  "a TypeScript file whose parse overflows the stack": {
    rel: "src/a-deep.ts",
    text: DEEP_TS,
    report: (file) =>
      failureReport(
        file,
        "TypeScript",
        "RangeError: Maximum call stack size exceeded",
      ),
  },
  "a workflow file over the size limit": {
    rel: ".github/workflows/a-big.yml",
    text: BIG_YAML,
    report: (file) => sizeReport(file, Buffer.byteLength(BIG_YAML)),
  },
  "a workflow file over the time bound": {
    rel: ".github/workflows/a-slow.yml",
    text: SLOW_YAML,
    report: (file) =>
      timeReport(file, "YAML", SLOW_YAML_BOUND_MS, SLOW_YAML.length),
  },
};

describe("a refused parse fails a file scan and names the file", () => {
  // The scan goes on: the two ordinary files, read after the refused one,
  // keep their findings, and the run is marked as failed.
  it.each([
    ["checkPath", "a TypeScript file over the time bound"],
    ["checkPath", "a TypeScript file whose parse overflows the stack"],
    ["checkPath", "a workflow file over the size limit"],
    ["checkFiles", "a workflow file over the size limit"],
    ["checkFiles", "a workflow file over the time bound"],
  ] as const)(
    "%s: %s",
    (entry, name) => {
      const refused = REFUSED[name];
      const root = scratchDir();
      const file = write(root, refused.rel, refused.text);
      const later = write(root, "src/later.ts", LATER_TS);
      const unsafe = write(root, ".github/workflows/unsafe.yml", UNSAFE_YAML);
      const summary: CheckSummary =
        entry === "checkPath"
          ? checkPath(root, options())
          : checkFiles([file, later, unsafe], options());
      const report = refused.report(file);
      expect(summary.overBound).toEqual([report]);
      expect(summary.unparsed).toEqual([report]);
      expect(summary.warnings).toContain(report);
      expect(
        summary.violations.map((v) => [v.path, v.ruleId, v.line]).sort(),
      ).toEqual([
        [unsafe, "workflow-slop/run-expression", 6],
        [later, "comment-slop/ascii-banner", 2],
      ]);
      expect(summary.filesScanned).toBe(3);
    },
    TRIP_TIMEOUT_MS,
  );

  it("reports nothing of the kind for a run in which every parse finishes", () => {
    const root = scratchDir();
    write(root, "src/later.ts", LATER_TS);
    write(root, ".github/workflows/unsafe.yml", UNSAFE_YAML);
    // Exactly at the workflow parse limit: parsed, and clean.
    write(root, ".github/workflows/at-limit.yml", BIG_YAML.replace("xx", "x"));
    const summary = checkPath(root, options());
    expect(summary.overBound).toBeUndefined();
    expect(summary.unparsed).toBeUndefined();
    expect(summary.violations).toHaveLength(2);
    expect(summary.filesScanned).toBe(3);
  });

  // The corpus pass parses every code file before the rules run. A file it
  // could not parse may hold the one reference to an export, so the
  // cross-file rules say nothing, as they do for a file left out for size.
  it.each([
    ["with the importing file over the time bound", SLOW_TS, 0, 1],
    [
      "with the importing file parsed",
      "import { used } from './lib.js';\nused();\n",
      1,
      0,
    ],
  ])(
    "checkFiles with the corpus pass, %s",
    (_name, importer, unusedExports, reports) => {
      const root = scratchDir();
      const lib = write(
        root,
        "src/lib.ts",
        "export const used = () => 1;\nexport const unused = () => 2;\n",
      );
      const main = write(root, "src/main.ts", importer);
      write(root, "package.json", '{ "name": "x" }\n');
      const summary = checkFiles([lib, main], {
        packs: allPacks,
        // The cross-file rule alone: it does not parse the file in front of
        // it, so the corpus pass is the only reader of the refused file.
        config: mergeConfig({
          rules: onlyRule("code-slop", "code-slop/unused-export"),
        }),
        packFilter: ["code-slop"],
        corpusEnabled: true,
        scanRoot: root,
      });
      expect(
        summary.violations.filter(
          (v) => v.ruleId === "code-slop/unused-export",
        ),
      ).toHaveLength(unusedExports);
      expect(summary.overBound ?? []).toEqual(
        reports === 1
          ? [timeReport(main, "TypeScript", SLOW_TS_BOUND_MS, SLOW_TS.length)]
          : [],
      );
    },
    TRIP_TIMEOUT_MS,
  );

  // `workflow.allowExpressions` entries that matched nothing draw a warning.
  // An entry may match only in the workflow file that was not parsed, so the
  // warning is left out then, as it is for a workflow file that was not read.
  it.each([
    ["with a workflow file over the size limit", BIG_YAML, 1, 0],
    ["with every workflow file parsed", "on: push\n", 0, 1],
  ])("checkFiles %s", (_name, other, reports, unmatchedWarnings) => {
    const root = scratchDir();
    const unsafe = write(root, ".github/workflows/unsafe.yml", UNSAFE_YAML);
    const second = write(root, ".github/workflows/other.yml", other);
    const summary = checkFiles([unsafe, second], {
      packs: allPacks,
      // Every rule of the pack off: the `allowExpressions` check is then
      // the only reader of the files, and has to report the refusal itself.
      config: mergeConfig({
        workflow: { allowExpressions: ["inputs.never"] },
        rules: onlyRule("workflow-slop"),
      }),
      packFilter: ["workflow-slop"],
    });
    expect(summary.overBound ?? []).toHaveLength(reports);
    expect(
      (summary.warnings ?? []).filter((w) =>
        w.startsWith('workflow.allowExpressions entry "inputs.never"'),
      ),
    ).toHaveLength(unmatchedWarnings);
  });
});

describe("a refused parse fails a single document", () => {
  it.each([
    ["a TypeScript file over the time bound", "src/a-slow.ts"],
    ["a TypeScript file whose parse overflows the stack", "src/a-deep.ts"],
    ["a workflow file over the size limit", ".github/workflows/a-big.yml"],
  ] as const)(
    "checkText: %s",
    (name, filePath) => {
      const refused = REFUSED[name];
      expect(() => checkText(refused.text, filePath, options())).toThrow(
        refused.report(filePath),
      );
    },
    TRIP_TIMEOUT_MS,
  );

  // Every rule of the pack parses the file for itself, so each has to pass
  // the refusal on: one that swallowed it would score the file clean whenever
  // the others are switched off. The audit rules read `audit.yml` only.
  it.each(rulesOf("workflow-slop"))(
    "checkText: a workflow file over the size limit, with %s as the only rule",
    (ruleId) => {
      const filePath = ".github/workflows/audit.yml";
      expect(() =>
        checkText(BIG_YAML, filePath, {
          packs: allPacks,
          config: mergeConfig({ rules: onlyRule("workflow-slop", ruleId) }),
          packFilter: ["workflow-slop"],
        }),
      ).toThrow(sizeReport(filePath, Buffer.byteLength(BIG_YAML)));
    },
  );

  it("checkText: a file whose parse finishes is scanned as before", () => {
    expect(
      checkText(LATER_TS, "src/later.ts", options()).map((v) => v.ruleId),
    ).toEqual(["comment-slop/ascii-banner"]);
  });
});

describe("a refused parse and the slop_check tool", () => {
  it("is an error result that names the file and counts it as not parsed", () => {
    const root = scratchDir();
    write(root, ".github/workflows/a-big.yml", BIG_YAML);
    const summary = runSlopCheck(
      { path: ".", packs: ["workflow-slop"] },
      { root },
    );
    const result = summaryToToolResult(summary);
    expect(result.isError).toBe(true);
    expect(renderSummary(summary)).toContain(
      "slop-detector: failed, not clean (1 file(s) scanned, 1 file(s) not parsed)",
    );
    expect(result.content[0].text).toContain("a-big.yml: 1048577 bytes");
  });
});

describe("a refused TypeScript parse leaves no parser state behind", () => {
  // An interrupted parse leaves the parser instance with state of the file
  // it was reading. The instance belongs to this package alone and is not
  // used again, so neither the parser the rest of the process imports nor
  // the next file of the scan reads differently afterwards. The process's
  // own instance is asked first: a complete parse in between would clear
  // part of what an interruption leaves behind.
  it(
    "leaves the process's own parser instance, and reads the next file, as before",
    () => {
      expect(() => checkText(SLOW_TS, "src/a-slow.ts", options())).toThrow(
        "not parsed: src/a-slow.ts",
      );
      expect(
        hostParse(LATER_TS, { ecmaVersion: "latest", sourceType: "module" })
          .body,
      ).toHaveLength(1);
      expect(
        checkText(LATER_TS, "src/later.ts", options()).map((v) => v.ruleId),
      ).toEqual(["comment-slop/ascii-banner"]);
    },
    TRIP_TIMEOUT_MS,
  );

  // Loading the package's own parser sets the module cache aside and puts it
  // back, so a module the process has loaded is the same object afterwards.
  it("puts the process's module cache entries back after loading its parser", () => {
    const hostRequire = createRequire(import.meta.url);
    const before = hostRequire("typescript") as unknown;
    // A failed parse discards the parser, so the next scan loads one.
    expect(() => checkText(DEEP_TS, "src/a-deep.ts", options())).toThrow(
      "not parsed: src/a-deep.ts",
    );
    expect(
      checkText(LATER_TS, "src/later.ts", options()).map((v) => v.ruleId),
    ).toEqual(["comment-slop/ascii-banner"]);
    expect(hostRequire("typescript")).toBe(before);
  });

  // In a process that has not loaded TypeScript itself, nothing the parser
  // load brought in stays in the module cache: a later `require` of
  // TypeScript by the process gets a module of its own, not the package's.
  it("leaves no module of its parser in the module cache of the process", () => {
    ensureBuilt();
    const script = `
      import { createRequire } from "node:module";
      const require = createRequire(import.meta.url);
      const dist = process.argv[1];
      const { checkText } = await import(dist + "/engine.js");
      const { allPacks } = await import(dist + "/packs/registry.js");
      const { mergeConfig } = await import(dist + "/config.js");
      const before = new Set(Object.keys(require.cache));
      const found = checkText(${JSON.stringify(LATER_TS)}, "src/later.ts", {
        packs: allPacks,
        config: mergeConfig({}),
        packFilter: ["comment-slop"],
      });
      const added = Object.keys(require.cache).filter((id) => !before.has(id));
      const ts = require("typescript");
      const parsed = ts.createSourceFile("a.ts", "const a = 1;", ts.ScriptTarget.Latest);
      console.log(JSON.stringify({
        findings: found.map((v) => v.ruleId),
        added,
        hostStatements: parsed.statements.length,
      }));
    `;
    const packageRoot = path.resolve(here, "..");
    const run = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        script,
        pathToFileURL(path.join(packageRoot, "dist")).href,
      ],
      { cwd: packageRoot, encoding: "utf8", timeout: 120_000 },
    );
    expect(run.stderr).toBe("");
    expect(JSON.parse(run.stdout)).toEqual({
      findings: ["comment-slop/ascii-banner"],
      added: [],
      hostStatements: 1,
    });
  }, 150_000);
});

describe("the parse bound counts processor time", () => {
  // The interruption counts wall time. A parse that ran out of wall time
  // without having used its bound in processor time was waiting for a
  // processor, and is started again with more wall time; one that used the
  // processor time is refused. The clock is injected because a busy machine
  // cannot be arranged in a test.
  const spin = (ms: number) => () => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // busy
    }
    return "done";
  };
  it.each([
    // [name, wall ms each attempt spins, processor ms the clock reports per
    // attempt, finished, attempts]. The bound is 100 ms, of which a refused
    // parse must have used 80.
    ["finishes in time", [0], [5], true, 1],
    ["ran out of time having used its share", [2000], [85], false, 1],
    // The second attempt gets 400 ms of wall time, and needs more than the
    // first had.
    [
      "ran out of time while starved, then finishes",
      [2000, 150],
      [10, 5],
      true,
      2,
    ],
    // Having had 40 ms of processor time in 100 ms of wall time, the second
    // attempt gets the 313 ms in which it would get the bound and a quarter.
    [
      "ran out of time at 40 % of a processor, then finishes",
      [2000, 180],
      [40, 5],
      true,
      2,
    ],
    ["starved on every attempt", [8000, 8000, 8000], [1, 1, 1], false, 3],
    [
      "used just under its share, then used it",
      [2000, 2000],
      [75, 85],
      false,
      2,
    ],
  ])(
    "a parse that %s",
    (_name, spins, cpuPerAttempt, finished, attempts) => {
      const boundMs = 100;
      let begun = 0;
      let interrupted = 0;
      let clock = 0;
      let reads = 0;
      const outcome = runParseBounded(boundMs, () => spin(spins[begun++]), {
        interrupted: () => interrupted++,
        // Read twice per attempt: before it, and after an interruption.
        cpuMs: () => {
          const attempt = Math.floor(reads / 2);
          if (reads++ % 2 === 1) clock += cpuPerAttempt[attempt];
          return clock;
        },
      });
      expect(outcome.finished).toBe(finished);
      expect(begun).toBe(attempts);
      expect(interrupted).toBe(finished ? attempts - 1 : attempts);
    },
    60_000,
  );

  it("rethrows what the parse throws", () => {
    expect(() =>
      runParseBounded(50, () => () => {
        throw new RangeError("from the parser");
      }),
    ).toThrow(RangeError);
  });
});

describe(
  "the built CLI and a refused parse",
  { timeout: TRIP_TIMEOUT_MS },
  () => {
    // The scan runs in its own process group, killed as a whole when a test
    // ends with the run still going, so a run that stalls cannot outlive it.
    const live = new Set<number>();
    afterEach(() => {
      for (const pid of live) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      live.clear();
    });

    function runCli(
      args: string[],
      cwd: string,
    ): Promise<{ status: number | null; stdout: string; stderr: string }> {
      ensureBuilt();
      const cli = path.resolve(here, "..", "dist", "cli.js");
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cli, ...args], {
          cwd,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        if (child.pid !== undefined) live.add(child.pid);
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (d: string) => (stdout += d));
        child.stderr.on("data", (d: string) => (stderr += d));
        child.on("error", reject);
        child.on("close", (status) => {
          if (child.pid !== undefined) live.delete(child.pid);
          resolve({ status, stdout, stderr });
        });
      });
    }

    it("exits 2, names both files on stderr and prints the failed line", async () => {
      const root = scratchDir();
      write(root, "src/a-slow.ts", SLOW_TS);
      write(root, ".github/workflows/a-big.yml", BIG_YAML);
      const run = await runCli(
        ["check", ".", "--pack", "comment-slop", "--pack", "workflow-slop"],
        root,
      );
      expect(run.status).toBe(2);
      expect(run.stderr).toContain(
        timeReport(
          "src/a-slow.ts",
          "TypeScript",
          SLOW_TS_BOUND_MS,
          SLOW_TS.length,
        ),
      );
      expect(run.stderr).toContain(
        sizeReport(".github/workflows/a-big.yml", Buffer.byteLength(BIG_YAML)),
      );
      expect(run.stdout).toContain(
        "slop-detector: failed, not clean (2 files scanned, 2 file(s) not parsed)\n",
      );
      expect(run.stdout).not.toContain("slop-detector: clean");
    });

    it("carries the reports in the JSON output of a run over two paths", async () => {
      const root = scratchDir();
      write(root, "a/.github/workflows/a-big.yml", BIG_YAML);
      write(root, "b/.github/workflows/a-big.yml", BIG_YAML);
      const run = await runCli(
        ["check", "a", "b", "--pack", "workflow-slop", "--format", "json"],
        root,
      );
      expect(run.status).toBe(2);
      const summary = JSON.parse(run.stdout) as CheckSummary;
      const bytes = Buffer.byteLength(BIG_YAML);
      const reports = [
        sizeReport("a/.github/workflows/a-big.yml", bytes),
        sizeReport("b/.github/workflows/a-big.yml", bytes),
      ];
      expect(summary.overBound).toEqual(reports);
      expect(summary.unparsed).toEqual(reports);
    });
  },
);
