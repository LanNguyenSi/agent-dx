// The parse bounds (`util/bounded-parse.ts`): a file a third-party parser
// would not finish in time, or a workflow file over the workflow parse limit,
// fails the run with a report naming the file, through every public entry.
// The same holds for the two other YAML reads of a scan (the config file and
// `pnpm-workspace.yaml`), and for a workflow file on which the YAML parser
// throws.
//
// In a file of its own because every trip of the time bound costs its two to
// four seconds of processor time, which would slow each of the suites these
// tests could otherwise join.

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as hostParse } from "@typescript-eslint/parser";
import YAML from "yaml";
import { checkFiles, checkPath, checkText } from "../src/engine.js";
import { loadConfig, mergeConfig } from "../src/config.js";
import { __resetCaches } from "../src/packs/code-slop.js";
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
// The same run of `* ` as a config value. The config is a mapping, and the
// quadratic read is the one of its value.
const SLOW_CONFIG = `x: ${SLOW_YAML}`;
const SLOW_CONFIG_BOUND_MS = 4401;
// Nesting the YAML parser cannot follow: it runs out of stack and records
// that as an error of its own with the code `RESOURCE_EXHAUSTION`. The depth
// is some hundred times the one where this happens.
const DEEP_YAML = `${"[".repeat(100000)}${"]".repeat(100000)}`;
// A merge source that is not a mapping: a plain `Error` of the YAML package,
// raised while the parsed document is turned into a value.
const BAD_MERGE_YAML = "%YAML 1.1\n---\nx:\n  <<: 3\n";
// Forty anchors, each wrapping the one before in 300 more levels of nesting:
// the parser reads every line at its own 300 levels, but the walk of the
// document with its aliases resolved is some 12000 levels deep, which no
// walk survives on Node's default stack size. With a stack about 1.4 times
// that size the limit of 200000 visited nodes ends the walk first, and the
// file is not refused. The size is a few KB.
const ALIAS_CHAIN_YAML = [
  "on: push",
  "x-chain:",
  "  - &a0 [x]",
  ...Array.from(
    { length: 39 },
    (_, i) => `  - &a${i + 1} ${"[".repeat(300)}*a${i}${"]".repeat(300)}`,
  ),
  "jobs:",
  "  j:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo hi",
  "",
].join("\n");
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
// The config file is not scanned, so its refusal closes with its own advice.
const configReport = (file: string, boundMs: number, chars: number): string =>
  `not parsed: ${file}: the YAML parser did not finish within the ${boundMs} ms parse bound for its ${chars} characters: the config was not loaded, so nothing was scanned (see docs/configuration.md, "Parse bounds")`;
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

describe("a config file whose YAML parse does not finish", () => {
  const configFile = (root: string): string =>
    write(root, "slop.config.yml", SLOW_CONFIG);

  it(
    "is refused by loadConfig, which names the file, the parser and the bound, and ends near the bound",
    () => {
      const file = configFile(scratchDir());
      const started = process.cpuUsage();
      expect(() => loadConfig(file)).toThrow(
        configReport(file, SLOW_CONFIG_BOUND_MS, SLOW_CONFIG.length),
      );
      const used = process.cpuUsage(started);
      // Processor time, as a busy machine stretches wall time far more. On one
      // machine a starved refusal used up to 12 s of it and a parse run to its
      // end 40 s, so a machine twice as fast would need a lower limit.
      expect((used.user + used.system) / 1000).toBeLessThan(20_000);
    },
    TRIP_TIMEOUT_MS,
  );

  it(
    "is an error of the slop_check tool",
    () => {
      const root = scratchDir();
      configFile(root);
      expect(() =>
        runSlopCheck(
          { text: "ok", filename: "a.md", configPath: "slop.config.yml" },
          { root },
        ),
      ).toThrow(
        new RegExp(
          `the YAML parser did not finish within the ${SLOW_CONFIG_BOUND_MS} ms parse bound for its ${SLOW_CONFIG.length} characters: the config was not loaded`,
        ),
      );
    },
    TRIP_TIMEOUT_MS,
  );
});

describe("a large legal YAML text whose parse is slow", () => {
  afterEach(() => vi.restoreAllMocks());

  // The bound grows with the size of the text, so a legal file of some
  // 500,000 characters that the parser needs 2.5 s of processor time for is
  // still read (its bound is 4000 ms; the fixed part alone is 2000 ms). The
  // package of the parser is made to spin for that long, as a real parse of a
  // large file would. No limit on the wall time of the test: a loaded runner
  // can only make the read slower, and the bound counts processor time.
  it(
    "is read by loadConfig",
    () => {
      const text = `packs: {}\n# ${"x".repeat(500_000)}\n`;
      const file = write(scratchDir(), "slop.config.yml", text);
      const real = YAML.parse.bind(YAML);
      vi.spyOn(YAML, "parse").mockImplementation(
        (...args: Parameters<typeof YAML.parse>) => {
          const until = performance.now() + 2500;
          while (performance.now() < until) {
            // spin: a parse of a large file
          }
          return real(...args);
        },
      );
      expect(loadConfig(file).packs).toBeDefined();
    },
    TRIP_TIMEOUT_MS,
  );
});

describe("a YAML read of the config file or of pnpm-workspace.yaml on which the parser throws", () => {
  // A syntax error and an alias the parser cannot resolve are its verdict on
  // the text (config.test.ts and code-slop.test.ts); any other throw, such as
  // a stack overflow, says nothing about the text. The package of the parser
  // is made to throw at its outer boundary.
  beforeEach(() => {
    __resetCaches();
    vi.spyOn(YAML, "parse").mockImplementation(() => {
      throw new RangeError("from the parser");
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("a config is an error that names the file and the parser", () => {
    const file = write(scratchDir(), "slop.config.yml", "packs: {}\n");
    expect(() => loadConfig(file)).toThrow(
      `not parsed: ${file}: the YAML parser failed (RangeError: from the parser): the config was not loaded, so nothing was scanned (see docs/configuration.md, "Parse bounds")`,
    );
  });

  it("a manifest fails the run like a refused file", () => {
    const root = scratchDir();
    write(root, "package.json", '{ "name": "root", "private": true }\n');
    const manifest = write(root, "pnpm-workspace.yaml", "packages: []\n");
    const file = write(root, "index.ts", 'import "ghost";\n');
    const summary = checkFiles([file], {
      packs: allPacks,
      config: mergeConfig({
        rules: onlyRule("code-slop", "code-slop/phantom-import"),
      }),
      packFilter: ["code-slop"],
    });
    const report = failureReport(
      manifest,
      "YAML",
      "RangeError: from the parser",
    );
    expect(summary.overBound).toEqual([report]);
    expect(summary.unparsed).toEqual([report]);
    expect(summary.violations).toEqual([]);
  });
});

describe("a YAML text the parser cannot read to the end", () => {
  // The parser's own verdicts on a text (a syntax error, an alias it cannot
  // resolve) leave a manifest declaring nothing and a config an error of the
  // parser (code-slop.test.ts, config.test.ts). These two are not verdicts: a
  // text too deep to read, and a merge source that is not a mapping. Neither
  // may read as an empty text.
  const escaped = (text: string): string =>
    text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const CASES: Array<[string, string, string, string]> = [
    [
      "a text too deep for the parser",
      `packages: ${DEEP_YAML}\n`,
      `x: ${DEEP_YAML}\n`,
      "YAMLParseError: Maximum call stack size exceeded",
    ],
    [
      "a merge source that is not a mapping",
      `${BAD_MERGE_YAML}packages: [a]\n`,
      BAD_MERGE_YAML,
      "Error: Merge sources must be maps or map aliases",
    ],
  ];

  beforeEach(() => __resetCaches());

  it.each(CASES)(
    "a config with %s is an error that says it was not loaded",
    (_name, _manifest, config, why) => {
      const file = write(scratchDir(), "slop.config.yml", config);
      expect(() => loadConfig(file)).toThrow(
        new RegExp(
          `^not parsed: ${escaped(file)}: the YAML parser failed \\(${escaped(why)}.*the config was not loaded, so nothing was scanned`,
        ),
      );
    },
  );

  it.each(CASES)(
    "a pnpm-workspace.yaml with %s fails the run, and phantom-import reports nothing on it",
    (_name, manifest, _config, why) => {
      const root = scratchDir();
      write(root, "package.json", '{ "name": "root", "private": true }\n');
      const file = write(root, "pnpm-workspace.yaml", manifest);
      const source = write(root, "index.ts", 'import "ghost";\n');
      const summary = checkFiles([source], {
        packs: allPacks,
        config: mergeConfig({
          rules: onlyRule("code-slop", "code-slop/phantom-import"),
        }),
        packFilter: ["code-slop"],
      });
      expect(summary.overBound).toHaveLength(1);
      expect(summary.overBound?.[0]).toMatch(
        new RegExp(
          `^not parsed: ${escaped(file)}: the YAML parser failed \\(${escaped(why)}`,
        ),
      );
      expect(summary.unparsed).toEqual(summary.overBound);
      expect(summary.violations).toEqual([]);
    },
  );

  // Every text a manifest can be refused for, and every way it then stops
  // being refused: the next run of the same process reads what is there now.
  it.each([
    [
      "fixed",
      (manifest: string) =>
        fs.writeFileSync(manifest, 'packages:\n  - "packages/*"\n'),
      [],
    ],
    [
      "deleted",
      (manifest: string) => fs.rmSync(manifest),
      ["code-slop/phantom-import"],
    ],
  ] as const)(
    "a manifest that is refused and then %s is read as it is now",
    (_how, change, expected) => {
      const root = scratchDir();
      write(root, "package.json", '{ "name": "root", "private": true }\n');
      for (const name of ["a", "b"]) {
        write(root, `packages/${name}/package.json`, `{ "name": "${name}" }\n`);
      }
      const source = write(root, "packages/a/index.ts", 'import "b";\n');
      const manifest = write(
        root,
        "pnpm-workspace.yaml",
        `packages: ${DEEP_YAML}\n`,
      );
      const run = () =>
        checkFiles([source], {
          packs: allPacks,
          config: mergeConfig({
            rules: onlyRule("code-slop", "code-slop/phantom-import"),
          }),
          packFilter: ["code-slop"],
        });

      expect(run().overBound).toHaveLength(1);
      // The same text is refused again, as it was.
      expect(run().overBound).toHaveLength(1);
      // Fixed, `b` is a workspace sibling and so no phantom import; deleted,
      // there is no workspace and `b` is an undeclared one.
      change(manifest);
      const summary = run();
      expect(summary.overBound).toBeUndefined();
      expect(summary.violations.map((v) => v.ruleId)).toEqual(expected);
    },
  );
});

describe("a pnpm-workspace.yaml whose YAML parse does not finish", () => {
  // `phantom-import` reads the manifest at the workspace root for a file of
  // either package, so two directories ask for the one refused manifest.
  function workspace(manifest: string): { root: string; files: string[] } {
    const root = scratchDir();
    write(root, "package.json", '{ "name": "root", "private": true }\n');
    write(root, "pnpm-workspace.yaml", manifest);
    const files = ["a", "b"].map((name) => {
      write(root, `packages/${name}/package.json`, `{ "name": "${name}" }\n`);
      return write(root, `packages/${name}/index.ts`, 'import "ghost";\n');
    });
    return { root, files };
  }
  const phantomOptions = (): CheckOptions => ({
    packs: allPacks,
    config: mergeConfig({
      rules: onlyRule("code-slop", "code-slop/phantom-import"),
    }),
    packFilter: ["code-slop"],
  });

  beforeEach(() => __resetCaches());
  afterEach(() => vi.restoreAllMocks());

  it("a manifest the parser reads gives the finding of an undeclared import", () => {
    const { files } = workspace('packages:\n  - "packages/*"\n');
    const summary = checkFiles(files, phantomOptions());
    expect(summary.overBound).toBeUndefined();
    expect(summary.violations.map((v) => v.ruleId)).toEqual([
      "code-slop/phantom-import",
      "code-slop/phantom-import",
    ]);
  });

  it(
    "fails the run like a refused file, once per process, and in every run that meets it",
    () => {
      const { root, files } = workspace(SLOW_YAML);
      const manifest = path.join(root, "pnpm-workspace.yaml");
      const real = YAML.parse.bind(YAML);
      const parse = vi
        .spyOn(YAML, "parse")
        .mockImplementation((...args: Parameters<typeof YAML.parse>) =>
          real(...args),
        );
      const report = timeReport(
        manifest,
        "YAML",
        SLOW_YAML_BOUND_MS,
        SLOW_YAML.length,
      );
      const reads = () =>
        parse.mock.calls.filter(([text]) => text === SLOW_YAML).length;
      const readsAfterRun: number[] = [];
      for (const scanned of [files.slice(0, 1), files, files]) {
        const summary = checkFiles(scanned, phantomOptions());
        readsAfterRun.push(reads());
        expect(summary.overBound).toEqual([report]);
        expect(summary.unparsed).toEqual([report]);
        expect(summary.warnings).toEqual([report]);
        // No finding rests on the names of the manifest nobody read.
        expect(summary.violations).toEqual([]);
        expect(summary.filesScanned).toBe(scanned.length);
      }
      // The first lookup waits for the bound; on a busy machine that is more
      // than one call of the parser (see `runParseBounded`). No later lookup,
      // in another directory or another run, parses the refused text again.
      const [first] = readsAfterRun;
      expect(first).toBeGreaterThan(0);
      expect(readsAfterRun).toEqual([first, first, first]);
    },
    TRIP_TIMEOUT_MS,
  );
});

describe("a workflow file on which the YAML parser throws", () => {
  // A syntax error is recorded on `doc.errors`, not thrown, so nothing the
  // parser throws is a verdict on the text. The package of the parser is
  // made to throw at its outer boundary for the marked file only.
  const MARK = "# parser-throws-here";
  const THROWN = "RangeError: from the parser";
  const THROWING_YAML = `${MARK}\n${UNSAFE_YAML}`;

  let parseDocument: MockInstance<typeof YAML.parseDocument>;
  beforeEach(() => {
    const real = YAML.parseDocument.bind(YAML);
    parseDocument = vi
      .spyOn(YAML, "parseDocument")
      .mockImplementation((...args: Parameters<typeof YAML.parseDocument>) => {
        if (String(args[0]).includes(MARK))
          throw new RangeError("from the parser");
        return real(...args);
      });
  });
  afterEach(() => vi.restoreAllMocks());

  // One row per rule of the pack: each reads the file for itself, and each
  // has to refuse it when it is the only one switched on. The audit rules
  // read `audit.yml` only.
  it.each(rulesOf("workflow-slop"))(
    "checkText: with %s as the only rule",
    (ruleId) => {
      const filePath = ".github/workflows/audit.yml";
      expect(() =>
        checkText(THROWING_YAML, filePath, {
          packs: allPacks,
          config: mergeConfig({ rules: onlyRule("workflow-slop", ruleId) }),
          packFilter: ["workflow-slop"],
        }),
      ).toThrow(failureReport(filePath, "YAML", THROWN));
    },
  );

  it("checkFiles: the file is refused, the other files are scanned", () => {
    const root = scratchDir();
    const thrower = write(root, ".github/workflows/a.yml", THROWING_YAML);
    const unsafe = write(root, ".github/workflows/b.yml", UNSAFE_YAML);
    const summary = checkFiles([thrower, unsafe], options());
    const report = failureReport(thrower, "YAML", THROWN);
    expect(summary.overBound).toEqual([report]);
    expect(summary.unparsed).toEqual([report]);
    expect(summary.warnings).toContain(report);
    expect(summary.violations.map((v) => [v.path, v.ruleId])).toEqual([
      [unsafe, "workflow-slop/run-expression"],
    ]);
    // Every rule of the pack reads the file, and the parser is asked once.
    expect(
      parseDocument.mock.calls.filter(([text]) => text === THROWING_YAML),
    ).toHaveLength(1);
  });

  // The `workflow.allowExpressions` check reads every workflow file itself.
  it("checkFiles: the check of allowExpressions entries refuses the file too", () => {
    const root = scratchDir();
    const thrower = write(root, ".github/workflows/a.yml", THROWING_YAML);
    const summary = checkFiles([thrower], {
      packs: allPacks,
      config: mergeConfig({
        workflow: { allowExpressions: ["inputs.never"] },
        rules: onlyRule("workflow-slop"),
      }),
      packFilter: ["workflow-slop"],
    });
    expect(summary.overBound).toEqual([failureReport(thrower, "YAML", THROWN)]);
  });
});

describe("a workflow file whose parsed document no walk can survive", () => {
  // The parser reads every line at its own depth, but the document with its
  // aliases resolved is far deeper than a walk of it can follow. The throw
  // comes from the rules of the pack, not from the parser.
  const REFUSED =
    /^not parsed: .*audit\.yml: reading the YAML document failed after it was parsed \(RangeError: Maximum call stack size exceeded\)/;

  it("checkFiles: the file is refused by the pack, and the other file is scanned with its finding", () => {
    const root = scratchDir();
    const chain = write(root, ".github/workflows/audit.yml", ALIAS_CHAIN_YAML);
    const unsafe = write(root, ".github/workflows/b.yml", UNSAFE_YAML);
    const summary = checkFiles([chain, unsafe], options());
    expect(summary.overBound).toHaveLength(1);
    expect(summary.overBound?.[0]).toMatch(REFUSED);
    expect(summary.unparsed).toEqual(summary.overBound);
    expect(
      summary.violations.map((v) => [path.basename(v.path), v.ruleId]),
    ).toEqual([["b.yml", "workflow-slop/run-expression"]]);
  });

  it("checkFiles: the check of allowExpressions entries refuses the file too", () => {
    const root = scratchDir();
    const chain = write(root, ".github/workflows/audit.yml", ALIAS_CHAIN_YAML);
    const summary = checkFiles([chain], {
      packs: allPacks,
      config: mergeConfig({
        workflow: { allowExpressions: ["inputs.never"] },
        rules: onlyRule("workflow-slop"),
      }),
      packFilter: ["workflow-slop"],
    });
    expect(summary.overBound).toHaveLength(1);
    expect(summary.overBound?.[0]).toMatch(REFUSED);
  });

  it("a nesting too deep for the parser itself is refused, also where unparseable-workflow is off", () => {
    const root = scratchDir();
    const deep = write(
      root,
      ".github/workflows/deep.yml",
      `${UNSAFE_YAML}x-deep: ${DEEP_YAML}\n`,
    );
    const summary = checkFiles([deep], {
      packs: allPacks,
      config: mergeConfig({
        rules: { "workflow-slop/unparseable-workflow": { enabled: false } },
      }),
      packFilter: ["workflow-slop"],
    });
    expect(summary.overBound).toHaveLength(1);
    expect(summary.overBound?.[0]).toMatch(
      /^not parsed: .*deep\.yml: the YAML parser failed \(/,
    );
    expect(summary.unparsed).toEqual(summary.overBound);
  });

  it("checkText: the audit rule that walks the document throws the refusal", () => {
    expect(() =>
      checkText(ALIAS_CHAIN_YAML, ".github/workflows/audit.yml", {
        packs: allPacks,
        config: mergeConfig({
          rules: onlyRule("workflow-slop", "workflow-slop/audit-gate-missing"),
        }),
        packFilter: ["workflow-slop"],
      }),
    ).toThrow(REFUSED);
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
      nodeArgs: string[] = [],
    ): Promise<{ status: number | null; stdout: string; stderr: string }> {
      ensureBuilt();
      const cli = path.resolve(here, "..", "dist", "cli.js");
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [...nodeArgs, cli, ...args], {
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

    it("exits 2 for a config whose YAML parse does not finish, and names the config", async () => {
      const root = scratchDir();
      write(root, "slop.config.yml", SLOW_CONFIG);
      write(root, "a.md", "ok\n");
      const run = await runCli(
        ["check", "a.md", "--config", "slop.config.yml"],
        root,
      );
      expect(run.status).toBe(2);
      expect(run.stderr).toContain(
        configReport(
          path.join(fs.realpathSync(root), "slop.config.yml"),
          SLOW_CONFIG_BOUND_MS,
          SLOW_CONFIG.length,
        ),
      );
      expect(run.stdout).not.toContain("slop-detector: clean");
    });

    it("exits 2 for a pnpm-workspace.yaml whose YAML parse does not finish, and names it", async () => {
      const root = scratchDir();
      write(root, "package.json", '{ "name": "root", "private": true }\n');
      write(root, "pnpm-workspace.yaml", SLOW_YAML);
      write(root, "packages/a/package.json", '{ "name": "a" }\n');
      write(root, "packages/a/index.ts", 'import "ghost";\n');
      const run = await runCli(["check", ".", "--pack", "code-slop"], root);
      expect(run.status).toBe(2);
      expect(run.stderr).toContain(
        timeReport(
          "pnpm-workspace.yaml",
          "YAML",
          SLOW_YAML_BOUND_MS,
          SLOW_YAML.length,
        ).replace(
          "pnpm-workspace.yaml",
          path.join(fs.realpathSync(root), "pnpm-workspace.yaml"),
        ),
      );
      expect(run.stdout).toContain("slop-detector: failed, not clean (");
    });

    // The YAML package is made to throw in the CLI's own process, by a module
    // loaded before it, for a file marked in its text.
    it("exits 2 for a workflow file on which the YAML parser throws, and scans the others", async () => {
      const root = scratchDir();
      const preload = write(
        scratchDir(),
        "preload.cjs",
        `const YAML = require(${JSON.stringify(createRequire(import.meta.url).resolve("yaml"))});
const real = YAML.parseDocument;
YAML.parseDocument = (text, options) => {
  if (String(text).includes("# parser-throws-here")) throw new RangeError("from the parser");
  return real(text, options);
};
`,
      );
      write(
        root,
        ".github/workflows/a.yml",
        `# parser-throws-here\n${UNSAFE_YAML}`,
      );
      write(root, ".github/workflows/b.yml", UNSAFE_YAML);
      const run = await runCli(
        ["check", ".", "--pack", "workflow-slop"],
        root,
        ["--require", preload],
      );
      expect(run.status).toBe(2);
      expect(run.stderr).toContain(
        failureReport(
          ".github/workflows/a.yml",
          "YAML",
          "RangeError: from the parser",
        ),
      );
      expect(run.stdout).toContain("workflow-slop/run-expression");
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
