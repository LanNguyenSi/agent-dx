import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkFiles, checkPath, checkText } from "../src/engine.js";
import { loadConfig, mergeConfig } from "../src/config.js";
import { MATCH_TIMEOUT_MS } from "../src/util/bounded-match.js";
import { allPacks } from "../src/packs/registry.js";
import { renderSummary, runSlopCheck } from "../src/mcp-check.js";
import type { CheckOptions } from "../src/engine.js";
import type { ResolvedConfig } from "../src/types.js";
import { ensureBuilt } from "./built-cli.js";

const here = path.dirname(fileURLToPath(import.meta.url));

// A user-config regex or glob that backtracks without bound must not stall a
// scan: every run of one goes through the match time bound
// (`src/util/bounded-match.ts`), the pattern is reported once with its field,
// and the rest of the scan carries on without it.

// One over-bound pattern costs the bound for the batch it sits in and once
// more for the run that finds it alone; ten times the bound leaves room for a
// loaded machine without letting a pattern that is paid for twice through.
const RUN_BOUND_MS = MATCH_TIMEOUT_MS * 10;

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

function timed<T>(run: () => T): { value: T; ms: number } {
  const t0 = performance.now();
  const value = run();
  return { value, ms: performance.now() - t0 };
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
    const { value, ms } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(ms).toBeLessThan(RUN_BOUND_MS);
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(`placement.markers pattern "${shape}"`);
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
    const { value, ms } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(ms).toBeLessThan(RUN_BOUND_MS);
    expect(value.warnings).toBeUndefined();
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
    const { value, ms } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(boundReports(value.warnings)).toHaveLength(1);
    // Twelve files each paying the bound again would take well over this.
    expect(ms).toBeLessThan(RUN_BOUND_MS);
  });

  it("reports two different over-bound patterns, one report each", () => {
    const root = scratchDir();
    write(root, "AGENTS.md", `${HEAVY}\n`);
    const config = loadFrom(
      root,
      `placement:\n  markers:\n${yamlList([SHAPES[0], SHAPES[2]])}\n`,
    );
    const { value, ms } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(2);
    expect(reports.some((r) => r.includes(`"${SHAPES[0]}"`))).toBe(true);
    expect(reports.some((r) => r.includes(`"${SHAPES[2]}"`))).toBe(true);
    expect(ms).toBeLessThan(RUN_BOUND_MS * 2);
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
      const { value, ms } = timed(() =>
        checkPath(root, options(root, config, ["placement-slop"])),
      );
      expect(ms).toBeLessThan(RUN_BOUND_MS);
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
      const { value, ms } = timed(() =>
        checkPath(root, options(root, config, ["review-slop"])),
      );
      expect(ms).toBeLessThan(RUN_BOUND_MS);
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
    const { value, ms } = timed(() =>
      checkPath(root, options(root, config, ["review-slop"])),
    );
    expect(ms).toBeLessThan(RUN_BOUND_MS);
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(`ignorePaths pattern "${eightWildcards}"`);
    expect(value.filesScanned).toBe(3);
    expect(value.violations.map((v) => path.basename(v.path))).toEqual([
      "other.md",
    ]);
  });

  it("treatAsProse: reported once", () => {
    const root = fixture();
    const config = loadFrom(
      root,
      `treatAsProse:\n${yamlList([eightWildcards])}\n`,
    );
    const { value, ms } = timed(() =>
      checkPath(root, options(root, config, ["review-slop"])),
    );
    expect(ms).toBeLessThan(RUN_BOUND_MS);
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
    const { value, ms } = timed(() =>
      checkPath(root, options(root, config, ["placement-slop"])),
    );
    expect(ms).toBeLessThan(RUN_BOUND_MS);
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
    const { value, ms } = timed(() =>
      checkPath(root, options(root, config, ["review-slop"])),
    );
    expect(ms).toBeLessThan(RUN_BOUND_MS);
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
    const { value, ms } = timed(() =>
      checkPath(
        root,
        options(root, config, ["code-slop"], { corpusEnabled: true }),
      ),
    );
    expect(ms).toBeLessThan(RUN_BOUND_MS);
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
    expect(second.ms).toBeLessThan(MATCH_TIMEOUT_MS);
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
    const { value, ms } = timed(() => {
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
    expect(ms).toBeLessThan(RUN_BOUND_MS);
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

describe("the slop_check tool", () => {
  const configYaml = `packs:\n  placement-slop: true\nplacement:\n  markers:\n${yamlList([SHAPES[2]])}\n`;

  it("reports the pattern in the result of a path scan", () => {
    const root = scratchDir();
    write(root, "AGENTS.md", `${HEAVY}\n`);
    write(root, "slop.config.yml", configYaml);
    const { value, ms } = timed(() =>
      runSlopCheck(
        { path: ".", configPath: "slop.config.yml", packs: ["placement-slop"] },
        { root },
      ),
    );
    expect(ms).toBeLessThan(RUN_BOUND_MS);
    const reports = boundReports(value.warnings);
    expect(reports).toHaveLength(1);
    expect(renderSummary(value)).toContain(
      `placement.markers pattern "${SHAPES[2]}"`,
    );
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

describe("the built CLI", () => {
  function runCli(args: string[], cwd: string) {
    ensureBuilt();
    const cli = path.resolve(here, "..", "dist", "cli.js");
    return spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: "utf8",
      timeout: RUN_BOUND_MS * 4,
    });
  }

  it("prints the report once for a run over several paths, and exits 0", () => {
    const root = scratchDir();
    write(root, "one/AGENTS.md", `${HEAVY}\n`);
    write(root, "two/AGENTS.md", `${HEAVY}\n`);
    write(
      root,
      "slop.config.yml",
      `packs:\n  placement-slop: true\nplacement:\n  markers:\n${yamlList([SHAPES[2]])}\n`,
    );
    const t0 = performance.now();
    const res = runCli(
      ["check", "one", "two", "--config", "slop.config.yml"],
      root,
    );
    const ms = performance.now() - t0;
    expect(res.status).toBe(0);
    expect(ms).toBeLessThan(RUN_BOUND_MS * 2);
    const lines = res.stdout
      .split("\n")
      .filter((l) => l.includes("match bound"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("slop-detector: warning: placement.markers");
  });

  it("fails a single document read from stdin with exit 2", () => {
    const root = scratchDir();
    write(
      root,
      "slop.config.yml",
      `packs:\n  placement-slop: true\nplacement:\n  markers:\n${yamlList([SHAPES[2]])}\n`,
    );
    ensureBuilt();
    const cli = path.resolve(here, "..", "dist", "cli.js");
    const res = spawnSync(
      process.execPath,
      [
        cli,
        "check",
        "--stdin-path",
        "AGENTS.md",
        "--config",
        "slop.config.yml",
      ],
      {
        cwd: root,
        input: `${HEAVY}\n`,
        encoding: "utf8",
        timeout: RUN_BOUND_MS * 4,
      },
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("placement.markers pattern");
  });
});
