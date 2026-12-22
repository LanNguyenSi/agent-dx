import { describe, it, expect, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkFiles, checkPath, checkText } from "../src/engine.js";
import { loadConfig, mergeConfig } from "../src/config.js";
import { MATCH_TIMEOUT_MS } from "../src/util/bounded-match.js";
import { allPacks } from "../src/packs/registry.js";
import {
  renderSummary,
  runSlopCheck,
  summaryToToolResult,
} from "../src/mcp-check.js";
import type { CheckOptions } from "../src/engine.js";
import type { ResolvedConfig } from "../src/types.js";
import { ensureBuilt } from "./built-cli.js";

const here = path.dirname(fileURLToPath(import.meta.url));

// A user-config regex or glob that backtracks without bound must not stall a
// scan: every run of one goes through the match time bound
// (`src/util/bounded-match.ts`), the pattern is reported once with its field,
// and the rest of the scan carries on without it.

// One over-bound pattern costs the bound for the batch it sits in and once
// more for the run that finds it alone. The assertions count processor time,
// which waiting for a processor does not add to; ten times the bound leaves
// room for the further attempts of a starved call and for a slow core, without
// letting a pattern that is waited for in every file through.
const RUN_CPU_MS = MATCH_TIMEOUT_MS * 10;

// On a busy machine a call may take up to 21 times its bound in wall time, so
// a test, and a spawned run, count as stalled only well after that.
const STALL_MS = 60_000;
vi.setConfig({ testTimeout: STALL_MS });

const SHAPES = ["(a|a)*x", "((a|)(a|))+x", "a+a+x", "((a+){2}){2}x"];

// None of the shapes can match: there is no `x`, so each one backtracks
// through the whole run of `a`.
const HEAVY = `${"a".repeat(50_000)}b`;

const scratchDirs: string[] = [];
function scratchDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slop-bound-"));
  scratchDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function write(root: string, rel: string, text: string): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
}

/** Loads a config through `loadConfig`, so a pattern that does not load fails here. */
function loadFrom(root: string, yaml: string): ResolvedConfig {
  const file = path.join(root, "slop.config.yml");
  fs.writeFileSync(file, yaml);
  return loadConfig(file);
}

function yamlList(items: string[]): string {
  return items.map((i) => `    - ${JSON.stringify(i)}`).join("\n");
}

function options(
  root: string,
  config: ResolvedConfig,
  packFilter: string[],
  extra: Partial<CheckOptions> = {},
): CheckOptions {
  return {
    packs: allPacks,
    config,
    packFilter,
    scanRoot: root,
    configAnchor: root,
    ...extra,
  };
}

function timed<T>(run: () => T): { value: T; cpuMs: number } {
  const before = process.cpuUsage();
  const value = run();
  const used = process.cpuUsage(before);
  return { value, cpuMs: (used.user + used.system) / 1000 };
}

function boundReports(warnings: string[] | undefined): string[] {
  return (warnings ?? []).filter((w) => w.includes("match bound"));
}

describe("placement.markers over the time bound", () => {
  it.each(SHAPES)("%s is reported once and the scan goes on", (shape) => {
    const root = scratchDir();
    write(root, "heavy/AGENTS.md", `${HEAVY}\n`);
    write(root, "other/AGENTS.md", "mentions ZZMARK once\n");
    const config = loadFrom(
      root,
      `placement:\n  markers:\n${yamlList([shape, "ZZMARK"])}\n`,
    );
    const { value, cpuMs } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(`placement.markers pattern "${shape}"`);
    // The run is marked failed: the same reports, listed once more.
    expect(value.overBound).toEqual(reports);
    // The other marker still fires, in the file scanned after the heavy one.
    expect(
      value.violations.filter((v) => v.ruleId === "placement-slop/org-marker"),
    ).toHaveLength(1);
    expect(value.violations[0].path).toContain("other");
  });

  it("is quiet for a pattern that finishes", () => {
    const root = scratchDir();
    write(root, "AGENTS.md", `${"ab".repeat(5000)}\n`);
    const config = loadFrom(
      root,
      `placement:\n  markers:\n${yamlList(["^(a|b)+c"])}\n`,
    );
    const { value, cpuMs } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    expect(value.warnings).toBeUndefined();
    expect(value.overBound).toBeUndefined();
    expect(value.violations).toEqual([]);
  });

  it("reports a pattern met on many lines and in many files once, and waits for it once", () => {
    const root = scratchDir();
    for (let i = 0; i < 12; i++) {
      write(root, `d${i}/AGENTS.md`, `${HEAVY}\nplain\n${HEAVY}\n${HEAVY}\n`);
    }
    const config = loadFrom(
      root,
      `placement:\n  markers:\n${yamlList([SHAPES[2]])}\n`,
    );
    const { value, cpuMs } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(boundReports(value.warnings)).toHaveLength(1);
    // Twelve files each paying the bound again would take well over this.
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
  });

  it("reports two different over-bound patterns, one report each", () => {
    const root = scratchDir();
    write(root, "AGENTS.md", `${HEAVY}\n`);
    const config = loadFrom(
      root,
      `placement:\n  markers:\n${yamlList([SHAPES[0], SHAPES[2]])}\n`,
    );
    const { value, cpuMs } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(2);
    expect(reports.some((r) => r.includes(`"${SHAPES[0]}"`))).toBe(true);
    expect(reports.some((r) => r.includes(`"${SHAPES[2]}"`))).toBe(true);
    expect(cpuMs).toBeLessThan(RUN_CPU_MS * 2);
  });

  it("reports one pattern listed twice once", () => {
    const root = scratchDir();
    write(root, "AGENTS.md", `${HEAVY}\n`);
    const config = loadFrom(
      root,
      `placement:\n  markers:\n${yamlList([SHAPES[2], SHAPES[2]])}\n`,
    );
    const { value } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(boundReports(value.warnings)).toHaveLength(1);
  });
});

describe("placement.allow over the time bound", () => {
  it.each(SHAPES)(
    "%s is reported once, the finding it would excuse stays",
    (shape) => {
      const root = scratchDir();
      // The home path is a candidate for `home-path`, which is what asks the
      // allow patterns whether to excuse it.
      write(root, "AGENTS.md", `see ~/notes\n${HEAVY}\n`);
      write(root, "second/AGENTS.md", `see ~/more\n${HEAVY}\n`);
      const config = loadFrom(
        root,
        `placement:\n  allow:\n${yamlList([shape])}\n`,
      );
      const { value, cpuMs } = timed(() =>
        checkPath(root, options(root, config, ["placement-slop"])),
      );
      expect(cpuMs).toBeLessThan(RUN_CPU_MS);
      const reports = boundReports(value.warnings);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain(`placement.allow pattern "${shape}"`);
      expect(
        value.violations.filter((v) => v.ruleId === "placement-slop/home-path"),
      ).toHaveLength(2);
    },
  );
});

describe("review.allow over the time bound", () => {
  it.each(SHAPES)(
    "%s is reported once for a prose file and a source comment",
    (shape) => {
      const root = scratchDir();
      write(root, "NOTES.md", `F1 was fixed\n${HEAVY}\n`);
      write(
        root,
        "src/a.ts",
        `// F2 in a comment ${HEAVY}\nexport const a = 1;\n`,
      );
      write(root, "src/b.test.ts", `it("F3 title ${HEAVY}", () => {});\n`);
      const config = loadFrom(
        root,
        `review:\n  allow:\n${yamlList([shape])}\n`,
      );
      const { value, cpuMs } = timed(() =>
        checkPath(root, options(root, config, ["review-slop"])),
      );
      expect(cpuMs).toBeLessThan(RUN_CPU_MS);
      const reports = boundReports(value.warnings);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toContain(`review.allow pattern "${shape}"`);
      // The three findings are still reported: the pattern excuses nothing.
      expect(
        value.violations
          .filter((v) => v.ruleId === "review-slop/finding-id")
          .map((v) => path.basename(v.path))
          .sort(),
      ).toEqual(["NOTES.md", "a.ts", "b.test.ts"]);
    },
  );

  it("is quiet for a pattern that finishes, and still excuses what it names", () => {
    const root = scratchDir();
    write(root, "NOTES.md", "F1 was fixed (see ticket)\n");
    const config = loadFrom(
      root,
      `review:\n  allow:\n${yamlList(["F1 was fixed"])}\n`,
    );
    const { value } = timed(() =>
      checkPath(root, options(root, config, ["review-slop"])),
    );
    expect(value.warnings).toBeUndefined();
    expect(value.violations).toEqual([]);
  });
});

describe("globs over the time bound", () => {
  const eightWildcards = "*a*a*a*a*a*a*a*b";
  const longName = `${"a".repeat(60)}.md`;

  function fixture(): string {
    const root = scratchDir();
    write(root, longName, "plain text\n");
    write(root, "other.md", "F1 was fixed\n");
    return root;
  }

  it("ignorePaths: reported once, the walk goes on", () => {
    const root = fixture();
    const config = loadFrom(
      root,
      `ignorePaths:\n${yamlList([eightWildcards])}\n`,
    );
    const { value, cpuMs } = timed(() =>
      checkPath(root, options(root, config, ["review-slop"])),
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(`ignorePaths pattern "${eightWildcards}"`);
    expect(value.filesScanned).toBe(3);
    expect(value.violations.map((v) => path.basename(v.path))).toEqual([
      "other.md",
    ]);
  });

  it("ignorePaths: a dir/** glob is reported once, under the text the config has", () => {
    const root = scratchDir();
    const dirGlob = "*a*a*a*a*a*a*b/**";
    write(root, `${"a".repeat(70)}/inner.md`, "plain text\n");
    write(root, "other.md", "F1 was fixed\n");
    const config = loadFrom(root, `ignorePaths:\n${yamlList([dirGlob])}\n`);
    const { value, cpuMs } = timed(() =>
      checkPath(root, options(root, config, ["review-slop"])),
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(`ignorePaths pattern "${dirGlob}"`);
    expect(value.overBound).toEqual(reports);
  });

  it("an empty directory argument is never matched against the ignore globs, so an over-bound glob leaves it a clean no-files run", () => {
    // The directory's OWN name is the long one: the walk never matches a
    // directory against itself, so a config glob that only goes over the match
    // bound when matched against that name is never run here. The run does not
    // fail: the empty directory argument gets one `no-files` entry, no
    // overBound. (Had the target been an ordinary name the glob would not have
    // gone over the bound and the run would stay clean whatever the code did,
    // so the long directory name is what makes this prove anything.)
    const root = scratchDir();
    const dirGlob = "*a*a*a*a*a*a*b/**";
    const longDir = path.join(root, "a".repeat(70));
    fs.mkdirSync(longDir, { recursive: true });
    const config = loadFrom(root, `ignorePaths:\n${yamlList([dirGlob])}\n`);
    const { value, cpuMs } = timed(() =>
      checkPath(longDir, options(root, config, ["review-slop"])),
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    expect(value.overBound).toBeUndefined();
    expect(boundReports(value.warnings)).toHaveLength(0);
    expect(value.filesScanned).toBe(0);
    expect(value.notScanned).toEqual([{ path: longDir, reason: "no-files" }]);
  });

  it("treatAsProse: reported once", () => {
    const root = fixture();
    const config = loadFrom(
      root,
      `treatAsProse:\n${yamlList([eightWildcards])}\n`,
    );
    const { value, cpuMs } = timed(() =>
      checkPath(root, options(root, config, ["review-slop"])),
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(`treatAsProse pattern "${eightWildcards}"`);
  });

  it("treatAsCode: reported once", () => {
    const root = fixture();
    const config = loadFrom(
      root,
      `treatAsCode:\n${yamlList([eightWildcards])}\n`,
    );
    const { value } = timed(() =>
      checkPath(root, options(root, config, ["review-slop"])),
    );
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(`treatAsCode pattern "${eightWildcards}"`);
  });

  it("placement.instructionGlobs: reported once", () => {
    const root = fixture();
    const config = loadFrom(
      root,
      `placement:\n  instructionGlobs:\n${yamlList([eightWildcards])}\n`,
    );
    const { value, cpuMs } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(
      `placement.instructionGlobs pattern "${eightWildcards}"`,
    );
  });

  it("review.allowPaths: reported once, the file is not excused", () => {
    const root = scratchDir();
    write(root, longName, "F1 was fixed\n");
    const config = loadFrom(
      root,
      `review:\n  allowPaths:\n${yamlList([eightWildcards])}\n`,
    );
    const { value, cpuMs } = timed(() =>
      checkPath(root, options(root, config, ["review-slop"])),
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(
      `review.allowPaths pattern "${eightWildcards}"`,
    );
    expect(value.violations).toHaveLength(1);
  });

  it("entrypointGlobs: reported once", () => {
    const root = scratchDir();
    write(root, `${"a".repeat(60)}.ts`, "export const x = 1;\n");
    const config = loadFrom(
      root,
      `entrypointGlobs:\n${yamlList([eightWildcards])}\n`,
    );
    const { value, cpuMs } = timed(() =>
      checkPath(
        root,
        options(root, config, ["code-slop"], { corpusEnabled: true }),
      ),
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    expect(boundReports(value.warnings)).toHaveLength(1);
    expect(boundReports(value.warnings)[0]).toContain(
      `entrypointGlobs pattern "${eightWildcards}"`,
    );
  });

  it("a glob within the bound reports nothing", () => {
    const root = fixture();
    const config = loadFrom(
      root,
      `ignorePaths:\n${yamlList(["**/other.md"])}\n`,
    );
    const { value } = timed(() =>
      checkPath(root, options(root, config, ["review-slop"])),
    );
    expect(value.warnings).toBeUndefined();
    expect(value.filesScanned).toBe(2);
  });
});

describe("one config, several runs", () => {
  it("reports a pattern on the first run only and does not wait for it again", () => {
    const root = scratchDir();
    write(root, "AGENTS.md", `${HEAVY}\n`);
    const config = loadFrom(
      root,
      `placement:\n  markers:\n${yamlList([SHAPES[2]])}\n`,
    );
    const first = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(boundReports(first.value.warnings)).toHaveLength(1);
    const second = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(second.value.warnings).toBeUndefined();
    // A second wait would show as most of a bound of processor time.
    expect(second.cpuMs).toBeLessThan(MATCH_TIMEOUT_MS / 2);
  });

  it("a fresh config object reports again", () => {
    const root = scratchDir();
    write(root, "AGENTS.md", `${HEAVY}\n`);
    const yaml = `placement:\n  markers:\n${yamlList([SHAPES[2]])}\n`;
    for (let run = 0; run < 2; run++) {
      const config = loadFrom(root, yaml);
      const { value } = timed(() =>
        checkPath(root, options(root, config, ["placement-slop"])),
      );
      expect(boundReports(value.warnings)).toHaveLength(1);
    }
  });

  it("checkFiles reports like checkPath", () => {
    const root = scratchDir();
    const file = write(root, "AGENTS.md", `${HEAVY}\n`);
    const config = loadFrom(
      root,
      `placement:\n  markers:\n${yamlList([SHAPES[2]])}\n`,
    );
    const { value } = timed(() =>
      checkFiles([file], options(root, config, ["placement-slop"])),
    );
    expect(boundReports(value.warnings)).toHaveLength(1);
  });
});

describe("checkText over the time bound", () => {
  it("fails with the field and the pattern, once, inside the bound", () => {
    const config = mergeConfig({ placement: { markers: [SHAPES[2]] } });
    const { value, cpuMs } = timed(() => {
      try {
        checkText(`${HEAVY}\n`, "x/AGENTS.md", {
          packs: allPacks,
          config,
          packFilter: ["placement-slop"],
        });
        return null;
      } catch (err) {
        return (err as Error).message;
      }
    });
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    expect(value).not.toBeNull();
    expect(value).toContain(`placement.markers pattern "${SHAPES[2]}"`);
    expect(value!.match(/match bound/g)).toHaveLength(1);
  });

  it("does not throw for a pattern that finishes", () => {
    const config = mergeConfig({ placement: { markers: ["^(a|b)+c"] } });
    expect(
      checkText(`${"ab".repeat(5000)}\n`, "x/AGENTS.md", {
        packs: allPacks,
        config,
        packFilter: ["placement-slop"],
      }),
    ).toEqual([]);
  });
});

describe("placement.markers: a marker that goes over the bound after an early match", () => {
  // Marker "zz" reaches the per-file cap with every match excused, so its
  // matches are scanned again with more room. Marker 2 has an early match and
  // then meets a line that pushes it over the bound: the early match is still
  // reported, whether or not the other marker reached the cap.
  const config = (root: string) =>
    loadFrom(
      root,
      `placement:\n  markers:\n${yamlList(["zz", "\\w+@corp\\.com"])}\n  allow:\n${yamlList(["zz ok"])}\n`,
    );
  const fixture = (root: string, excusedLines: number) =>
    write(
      root,
      "AGENTS.md",
      [
        ...Array.from({ length: excusedLines }, () => "zz ok"),
        "contact bob@corp.com",
        "a".repeat(300_000),
      ].join("\n"),
    );
  const orgMarkers = (root: string) => {
    const value = checkPath(
      root,
      options(root, config(root), ["placement-slop"]),
    );
    expect(boundReports(value.warnings)).toHaveLength(1);
    expect(value.overBound).toHaveLength(1);
    return value.violations
      .filter((v) => v.ruleId === "placement-slop/org-marker")
      .map((v) => `${v.line}:${v.column} ${v.matched}`);
  };

  it("reports the early match when the other marker reached the cap", () => {
    const root = scratchDir();
    fixture(root, 60);
    expect(orgMarkers(root)).toEqual(["61:9 bob@corp.com"]);
  });

  it("reports the early match when the other marker did not reach the cap", () => {
    const root = scratchDir();
    fixture(root, 40);
    expect(orgMarkers(root)).toEqual(["41:9 bob@corp.com"]);
  });
});

describe("placement.markers: a capped marker whose wider scan goes over the bound", () => {
  // The marker reaches the per-file cap before the long line. Its wider scan
  // reads on into that line in the same chunk and goes over the bound, so it
  // comes back empty: the first scan's matches are still reported.
  it("keeps the matches of the first scan", () => {
    const root = scratchDir();
    write(
      root,
      "AGENTS.md",
      [
        ...Array.from({ length: 51 }, (_, i) => `contact bob${i + 1}@corp.com`),
        "zz allowed",
        "a".repeat(255_000),
      ].join("\n"),
    );
    const value = checkPath(
      root,
      options(
        root,
        loadFrom(
          root,
          `placement:\n  markers:\n${yamlList(["\\w+@corp\\.com"])}\n  allow:\n${yamlList(["zz"])}\n`,
        ),
        ["placement-slop"],
      ),
    );
    expect(value.overBound).toHaveLength(1);
    const lines = value.violations
      .filter((v) => v.ruleId === "placement-slop/org-marker")
      .map((v) => v.line);
    expect(lines).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  });
});

describe("the slop_check tool", () => {
  const configYaml = `packs:\n  placement-slop: true\nplacement:\n  markers:\n${yamlList([SHAPES[2]])}\n`;

  it("reports the pattern in the result of a path scan", () => {
    const root = scratchDir();
    write(root, "AGENTS.md", `${HEAVY}\n`);
    write(root, "slop.config.yml", configYaml);
    const { value, cpuMs } = timed(() =>
      runSlopCheck(
        { path: ".", configPath: "slop.config.yml", packs: ["placement-slop"] },
        { root },
      ),
    );
    expect(cpuMs).toBeLessThan(RUN_CPU_MS);
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(renderSummary(value)).toContain(
      `placement.markers pattern "${SHAPES[2]}"`,
    );
    // The scan ran to the end and the text has everything, but the tool
    // result is an error: the run failed.
    const result = summaryToToolResult(value);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      `placement.markers pattern "${SHAPES[2]}"`,
    );
    // No violations, but not "clean" either.
    expect(value.violations).toEqual([]);
    expect(result.content[0].text).not.toContain("slop-detector: clean");
    expect(result.content[0].text).toContain("failed, not clean");
  });

  it("is an error result for a path scan when the content, not the config, pushes a pattern over the bound", () => {
    const root = scratchDir();
    write(root, "a/AGENTS.md", `${"a".repeat(300_000)}\n`);
    write(root, "b/AGENTS.md", "contact bob@corp.com\n");
    write(
      root,
      "slop.config.yml",
      `packs:\n  placement-slop: true\nplacement:\n  markers:\n${yamlList(["\\w+@corp\\.com"])}\n`,
    );
    const { value } = timed(() =>
      runSlopCheck(
        { path: ".", configPath: "slop.config.yml", packs: ["placement-slop"] },
        { root },
      ),
    );
    expect(boundReports(value.warnings)).toHaveLength(1);
    expect(summaryToToolResult(value).isError).toBe(true);
  });

  it("is not an error result when every pattern finishes", () => {
    const root = scratchDir();
    write(root, "AGENTS.md", "plain text\n");
    write(root, "slop.config.yml", configYaml);
    const value = runSlopCheck(
      { path: ".", configPath: "slop.config.yml", packs: ["placement-slop"] },
      { root },
    );
    expect(value.overBound).toBeUndefined();
    const result = summaryToToolResult(value);
    expect(result).not.toHaveProperty("isError");
    expect(result.content[0].text).toContain("clean");
  });

  it("fails a text scan with the same message", () => {
    const root = scratchDir();
    write(root, "slop.config.yml", configYaml);
    expect(() =>
      runSlopCheck(
        {
          text: `${HEAVY}\n`,
          filename: "AGENTS.md",
          configPath: "slop.config.yml",
          packs: ["placement-slop"],
        },
        { root },
      ),
    ).toThrow(`placement.markers pattern "${SHAPES[2]}"`);
  });
});

// The kill timer of a spawned run is STALL_MS; the test timeout sits above it,
// so a stalled run is killed by its timer before the test fails.
describe("the built CLI", { timeout: STALL_MS * 2 }, () => {
  // The scan runs in its own process group, killed as a whole when the
  // timer passes or when a test ends with the run still going, so a run that
  // stalls cannot outlive the test.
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
    input?: string,
    nodeArgs: string[] = [],
  ): Promise<{ status: number | null; stdout: string; stderr: string }> {
    ensureBuilt();
    const cli = path.resolve(here, "..", "dist", "cli.js");
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [...nodeArgs, cli, ...args], {
        cwd,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (child.pid !== undefined) live.add(child.pid);
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => (stdout += d));
      child.stderr.on("data", (d: string) => (stderr += d));
      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // already gone
        }
        reject(new Error(`slop-detector did not finish: ${args.join(" ")}`));
      }, STALL_MS);
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (status) => {
        clearTimeout(timer);
        if (child.pid !== undefined) live.delete(child.pid);
        resolve({ status, stdout, stderr });
      });
      child.stdin.end(input ?? "");
    });
  }

  const marker = (shape: string) =>
    `packs:\n  placement-slop: true\nplacement:\n  markers:\n${yamlList([shape])}\n`;

  it("prints the report once for a run over several paths, and exits 2", async () => {
    const root = scratchDir();
    write(root, "one/AGENTS.md", `${HEAVY}\n`);
    write(root, "two/AGENTS.md", `${HEAVY}\n`);
    write(root, "slop.config.yml", marker(SHAPES[2]));
    const res = await runCli(
      ["check", "one", "two", "--config", "slop.config.yml"],
      root,
    );
    expect(res.status).toBe(2);
    const lines = res.stdout
      .split("\n")
      .filter((l) => l.includes("match bound"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("slop-detector: warning: placement.markers");
    // One stderr line names the pattern, for a caller that reads only stderr.
    const errLines = res.stderr.split("\n").filter((l) => l.length > 0);
    expect(errLines).toHaveLength(1);
    expect(errLines[0]).toContain(`placement.markers pattern "${SHAPES[2]}"`);
    // No violations, but the run is not reported as clean.
    expect(res.stdout).not.toContain("slop-detector: clean");
    expect(res.stdout).toContain("failed, not clean");
  });

  // The processor clock of this run stands still, as on a machine that gives
  // the scan no processor: the runaway pattern is still given up on.
  it("exits 2 for a runaway pattern when the processor clock shows no time", async () => {
    const root = scratchDir();
    write(root, "AGENTS.md", `${HEAVY}\n`);
    write(root, "slop.config.yml", marker(SHAPES[2]));
    const stopClock =
      "process.cpuUsage = () => ({ user: 0, system: 0 }); if (process.threadCpuUsage) process.threadCpuUsage = process.cpuUsage;";
    const t0 = performance.now();
    const res = await runCli(
      ["check", ".", "--config", "slop.config.yml"],
      root,
      undefined,
      ["--import", `data:text/javascript,${encodeURIComponent(stopClock)}`],
    );
    // Three attempts, of 1, 4 and 16 times the bound.
    expect(performance.now() - t0).toBeGreaterThan(MATCH_TIMEOUT_MS * 20);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain(
      `placement.markers pattern "${SHAPES[2]}" did not finish within the ${MATCH_TIMEOUT_MS} ms match bound`,
    );
    expect(res.stdout).not.toContain("slop-detector: clean");
  });

  it("exits 2 in JSON mode too, with the full report on stdout", async () => {
    const root = scratchDir();
    write(root, "AGENTS.md", `${HEAVY}\n`);
    write(root, "slop.config.yml", marker(SHAPES[2]));
    const res = await runCli(
      ["check", ".", "--config", "slop.config.yml", "-f", "json"],
      root,
    );
    expect(res.status).toBe(2);
    const summary = JSON.parse(res.stdout) as {
      overBound?: string[];
      warnings?: string[];
    };
    expect(summary.overBound).toHaveLength(1);
    expect(summary.warnings).toEqual(summary.overBound);
  });

  describe("a legitimate marker pushed over the bound by scanned content", () => {
    const content = (root: string) => {
      write(root, "a/AGENTS.md", `${"a".repeat(300_000)}\n`);
      write(root, "b/AGENTS.md", "contact bob@corp.com\n");
      write(root, "slop.config.yml", marker("\\w+@corp\\.com"));
    };

    it("exits 2 with the warning when the long file is scanned first", async () => {
      const root = scratchDir();
      content(root);
      const res = await runCli(
        ["check", "a", "b", "--config", "slop.config.yml"],
        root,
      );
      expect(res.status).toBe(2);
      expect(res.stdout).toContain("placement.markers pattern");
      expect(res.stderr).toContain("placement.markers pattern");
    });

    it("exits 2 and still reports the finding of a file scanned before the long one", async () => {
      const root = scratchDir();
      content(root);
      const res = await runCli(
        ["check", "b", "a", "--config", "slop.config.yml"],
        root,
      );
      expect(res.status).toBe(2);
      expect(res.stdout).toContain("placement-slop/org-marker");
      expect(res.stdout).toContain("placement.markers pattern");
    });

    it("is an ordinary exit 1 for the short file alone", async () => {
      const root = scratchDir();
      content(root);
      const res = await runCli(
        ["check", "b", "--config", "slop.config.yml"],
        root,
      );
      expect(res.status).toBe(1);
      expect(res.stdout).not.toContain("match bound");
    });
  });

  it("exits 2 for review.allow over the bound, with the finding it would have excused still reported", async () => {
    const root = scratchDir();
    write(root, "NOTES.md", `F1 was fixed\n${HEAVY}\n`);
    write(
      root,
      "slop.config.yml",
      `packs:\n  review-slop: true\nreview:\n  allow:\n${yamlList([SHAPES[2]])}\n`,
    );
    const res = await runCli(
      ["check", ".", "--config", "slop.config.yml"],
      root,
    );
    expect(res.status).toBe(2);
    expect(res.stdout).toContain("review-slop/finding-id");
    expect(res.stdout).toContain(`review.allow pattern "${SHAPES[2]}"`);
  });

  it("exits 0 when every pattern finishes", async () => {
    const root = scratchDir();
    write(root, "AGENTS.md", "plain text\n");
    write(root, "slop.config.yml", marker(SHAPES[2]));
    const res = await runCli(
      ["check", ".", "--config", "slop.config.yml"],
      root,
    );
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
  });

  it("fails a single document read from stdin with exit 2", async () => {
    const root = scratchDir();
    write(root, "slop.config.yml", marker(SHAPES[2]));
    const res = await runCli(
      ["check", "--stdin-path", "AGENTS.md", "--config", "slop.config.yml"],
      root,
      `${HEAVY}\n`,
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("placement.markers pattern");
  });
});
