// New behavior, no existing test fails for its regression: the corpus
// pre-pass / cross-file-rule mismatch warning has no harness elsewhere that
// carries both checkFiles rows and CLI subprocess rows, so this one table
// per entry lives here (docs/configuration.md, "Enabling the corpus
// pre-pass").
import { describe, it, expect, beforeEach, afterEach, beforeAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkFiles } from "../src/engine.js";
import { mergeConfig } from "../src/config.js";
import { allPacks, packsByFilter } from "../src/packs/registry.js";
import { ensureBuilt } from "./built-cli.js";
import type { CheckSummary, ResolvedConfig } from "../src/types.js";

// The one warning of each mismatch direction, matched by the words that
// name what is missing.
const PREPASS_WITHOUT_RULES = "no cross-file rule runs";
const RULES_WITHOUT_PREPASS = "corpus pre-pass is off";
const corpusWarnings = (summary: CheckSummary, needle: string): string[] =>
  (summary.warnings ?? []).filter((w) => w.includes(needle));

// The three facts the pre-pass-without-rules warning can name; a row says
// exactly which ones its warning must name and, by exclusion, which it
// must NOT name (a pack that is on is never told to be enabled, a filter
// is blamed on the filter because a config `packs:` entry cannot override
// it, rules that are on are never told to be enabled).
const FRAGMENTS = {
  packConfig: 'packs: { "code-slop": true }',
  packFilter: "does not name the code-slop pack",
  rules: "neither cross-file rule is enabled",
} as const;
type Frag = keyof typeof FRAGMENTS;
const ALL_FRAGS: readonly Frag[] = ["packConfig", "packFilter", "rules"];

const UNUSED = "code-slop/unused-export";
const CALLSITE = "code-slop/single-callsite-helper";
const RULES_YAML = `rules:\n  ${UNUSED}:\n    enabled: true\n  ${CALLSITE}:\n    enabled: true\n`;

// One fixture file: `helperA` is exported and called once, both inside the
// file, so with a corpus it is a violation of BOTH cross-file rules, and
// without one it is a violation of neither (each rule `return []`s).
const A_TS = "export function helperA() { return 1; }\nhelperA();\n";

type PrePass = false | "corpusEnabled" | "config";
// `filter`: packFilter names code-slop. `otherFilter`: packFilter names
// another pack, so code-slop is excluded by the filter. `emptyFilter`:
// packFilter is the empty array -- it names no pack, so it selects
// nothing, exactly what the pack loop has always done; the warning must
// agree (one shared predicate).
type PackSwitch = "off" | "config" | "filter" | "otherFilter" | "emptyFilter";
type RuleSwitch = "none" | "unused" | "callsite" | "both";

interface Row {
  name: string;
  prePass: PrePass;
  pack: PackSwitch;
  rules: RuleSwitch;
  warn: 0 | 1; // which warning is expected, and expected exactly once
  rulesRun: boolean; // at least one cross-file rule actually reports
  names?: readonly Frag[]; // warn=1 + pre-pass on: fragments it must name
}

const ROWS: Row[] = [
  // AC4: all switches off draws no warning of either kind.
  {
    name: "all off",
    prePass: false,
    pack: "off",
    rules: "none",
    warn: 0,
    rulesRun: false,
  },
  // AC2: pre-pass on (each of its forms) with no cross-file rule running,
  // because the pack is off AND both rules are off: names both switches.
  {
    name: "pre-pass via corpusEnabled, pack and rules off",
    prePass: "corpusEnabled",
    pack: "off",
    rules: "none",
    warn: 1,
    rulesRun: false,
    names: ["packConfig", "rules"],
  },
  {
    name: "pre-pass via config corpus:true, pack and rules off",
    prePass: "config",
    pack: "off",
    rules: "none",
    warn: 1,
    rulesRun: false,
    names: ["packConfig", "rules"],
  },
  // AC2: pack on, rules off: names only the rules, never the pack.
  {
    name: "pre-pass on, pack on by config, both rules off",
    prePass: "corpusEnabled",
    pack: "config",
    rules: "none",
    warn: 1,
    rulesRun: false,
    names: ["rules"],
  },
  {
    name: "pre-pass on, pack on by packFilter, both rules off",
    prePass: "corpusEnabled",
    pack: "filter",
    rules: "none",
    warn: 1,
    rulesRun: false,
    names: ["rules"],
  },
  // AC2: pack off, rules on: names only the pack, never the rules.
  {
    name: "pre-pass on, pack off, both rules on",
    prePass: "corpusEnabled",
    pack: "off",
    rules: "both",
    warn: 1,
    rulesRun: false,
    names: ["packConfig"],
  },
  // AC2: pack excluded BY THE FILTER: naming the config `packs:` entry
  // would be wrong advice, the filter is the reason.
  {
    name: "pre-pass on, packFilter names another pack, rules on",
    prePass: "corpusEnabled",
    pack: "otherFilter",
    rules: "both",
    warn: 1,
    rulesRun: false,
    names: ["packFilter"],
  },
  // The empty packFilter selects nothing in the loop, so no rule runs
  // even though config would enable pack and rules: the warning says so,
  // blaming the filter (the shared predicate, not a disagreeing one).
  {
    name: "pre-pass on, empty packFilter, config would enable pack and rules",
    prePass: "corpusEnabled",
    pack: "emptyFilter",
    rules: "both",
    warn: 1,
    rulesRun: false,
    names: ["packFilter"],
  },
  // AC4: pre-pass and at least one rule both on draws no warning, and the
  // rule really ran (violation present), so the warning did not mask it.
  {
    name: "pre-pass on, pack on by config, unused-export on",
    prePass: "corpusEnabled",
    pack: "config",
    rules: "unused",
    warn: 0,
    rulesRun: true,
  },
  {
    name: "pre-pass on, pack on by packFilter, single-callsite-helper on",
    prePass: "corpusEnabled",
    pack: "filter",
    rules: "callsite",
    warn: 0,
    rulesRun: true,
  },
  {
    name: "pre-pass on by config, pack on, both rules on",
    prePass: "config",
    pack: "config",
    rules: "both",
    warn: 0,
    rulesRun: true,
  },
  // AC4: a rule switch inside a pack that is off is not "running": no
  // pre-pass, pack off, rules on draws nothing.
  {
    name: "no pre-pass, pack off, both rules on",
    prePass: false,
    pack: "off",
    rules: "both",
    warn: 0,
    rulesRun: false,
  },
  // The mirror row: the empty filter runs no rule, so with the pre-pass off
  // there is no running rule to warn about either: the warning and the
  // loop agree in both directions.
  {
    name: "no pre-pass, empty packFilter, config would enable pack and rules",
    prePass: false,
    pack: "emptyFilter",
    rules: "both",
    warn: 0,
    rulesRun: false,
  },
  // AC4: no pre-pass and no rule running draws nothing.
  {
    name: "no pre-pass, pack on by config, both rules off",
    prePass: false,
    pack: "config",
    rules: "none",
    warn: 0,
    rulesRun: false,
  },
  // AC3: a cross-file rule runs while the pre-pass is off, through either
  // pack switch, one rule or both: exactly one warning either way.
  {
    name: "no pre-pass, pack on by config, unused-export on",
    prePass: false,
    pack: "config",
    rules: "unused",
    warn: 1,
    rulesRun: false,
  },
  {
    name: "no pre-pass, pack on by packFilter, single-callsite-helper on",
    prePass: false,
    pack: "filter",
    rules: "callsite",
    warn: 1,
    rulesRun: false,
  },
  {
    name: "no pre-pass, pack on, both rules on: one warning, not two",
    prePass: false,
    pack: "config",
    rules: "both",
    warn: 1,
    rulesRun: false,
  },
];

function rulesOverride(
  rules: RuleSwitch,
): Record<string, { enabled: boolean }> {
  if (rules === "none") return {};
  const ids =
    rules === "both"
      ? [UNUSED, CALLSITE]
      : rules === "unused"
        ? [UNUSED]
        : [CALLSITE];
  return Object.fromEntries(ids.map((id) => [id, { enabled: true }]));
}

describe("corpus pre-pass / cross-file rule mismatch warning (checkFiles)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "slop-corpus-warn-"));
    writeFileSync(join(dir, "a.ts"), A_TS);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(ROWS)("$name", (row) => {
    const config: ResolvedConfig = mergeConfig({
      ...(row.prePass === "config" ? { corpus: true } : {}),
      // The empty-filter rows keep the pack enabled in the config on
      // purpose: it is what makes the predicate's reading of an empty
      // filter observable -- a predicate that fell back to the config
      // there would run the rules the loop must skip.
      ...(row.pack === "config" || row.pack === "emptyFilter"
        ? { packs: { "code-slop": true } }
        : {}),
      rules: rulesOverride(row.rules),
    });
    const packFilter =
      row.pack === "filter"
        ? ["code-slop"]
        : row.pack === "otherFilter"
          ? ["prose-slop"]
          : row.pack === "emptyFilter"
            ? []
            : undefined;
    const summary = checkFiles([join(dir, "a.ts")], {
      packs: packFilter ? packsByFilter(packFilter) : allPacks,
      config,
      ...(row.prePass === "corpusEnabled" ? { corpusEnabled: true } : {}),
      ...(packFilter ? { packFilter } : {}),
      scanRoot: dir,
    });
    const missingRules = corpusWarnings(summary, PREPASS_WITHOUT_RULES);
    const missingPrePass = corpusWarnings(summary, RULES_WITHOUT_PREPASS);
    // AC2: exactly one warning naming exactly the missing switch(es).
    // AC3: exactly one warning naming the missing pre-pass and its switches.
    expect(missingRules.length + missingPrePass.length).toBe(row.warn);
    if (row.warn === 1 && !row.rulesRun) {
      const [warning] =
        missingRules.length === 1 ? missingRules : missingPrePass;
      if (row.prePass === false) {
        // AC3: a rule runs but no corpus was built.
        expect(missingPrePass).toHaveLength(1);
        expect(warning).toContain("SLOP_CORPUS=1");
        expect(warning).toContain("corpus: true");
        expect(warning).toContain("corpusEnabled");
      } else {
        // AC2: the pre-pass is on but nothing reads the index: the text
        // is built from the facts, so every fragment the row does not
        // name must be absent.
        expect(missingRules).toHaveLength(1);
        const named = new Set<Frag>(row.names ?? []);
        for (const frag of ALL_FRAGS) {
          if (named.has(frag)) expect(warning).toContain(FRAGMENTS[frag]);
          else expect(warning).not.toContain(FRAGMENTS[frag]);
        }
        // The rules are named (both ids, with their switch) exactly when
        // the `rules` fragment is named; a pack that is missing because
        // of the filter is never blamed on the config.
        if (named.has("rules")) {
          expect(warning).toContain(UNUSED);
          expect(warning).toContain(CALLSITE);
        } else {
          expect(warning).not.toContain("unused-export");
        }
      }
    }
    if (row.rulesRun) {
      // The rule loop actually ran the enabled rule: it reports with a
      // corpus, which is also why no AC3 warning belongs on those rows.
      const ruleIds = new Set(summary.violations.map((v) => v.ruleId));
      expect(ruleIds.has(UNUSED) || ruleIds.has(CALLSITE)).toBeTruthy();
    } else {
      // No row above ever runs a cross-file rule, so none may report:
      // the empty-packFilter rows in particular prove the warning
      // agrees with the scan, not with a second predicate.
      expect(summary.violations.map((v) => v.ruleId)).toEqual([]);
    }
  });
});

// The same table's env-var and CLI forms through the built CLI: SLOP_CORPUS=1
// is a switch only the CLI row can set, the exit code must stay 0 (a warning
// does not fail the run), and a multi-target run must carry the warning once.
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

describe("corpus pre-pass / cross-file rule mismatch warning (CLI)", () => {
  const builtEntry = join(packageRoot, "dist", "cli.js");
  let dir: string;

  beforeAll(() => {
    ensureBuilt();
  }, 180_000);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "slop-corpus-warn-cli-"));
    writeFileSync(join(dir, "a.ts"), A_TS);
    writeFileSync(join(dir, "b.ts"), "export const z = 2;\n");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(
    args: string[],
    env: Record<string, string> = {},
  ): { summary: CheckSummary; status: number | null } {
    const r = spawnSync(
      process.execPath,
      [builtEntry, "check", ...args, "-f", "json"],
      {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, ...env },
      },
    );
    return { summary: JSON.parse(r.stdout) as CheckSummary, status: r.status };
  }

  function config(text: string): string {
    const p = join(dir, "slop.config.yml");
    writeFileSync(p, text);
    return p;
  }

  it("SLOP_CORPUS=1 with the pack and the rules off: one warning naming both missing switches, exit 0", () => {
    const { summary, status } = run(["a.ts"], { SLOP_CORPUS: "1" });
    const [warning] = corpusWarnings(summary, PREPASS_WITHOUT_RULES);
    expect(corpusWarnings(summary, PREPASS_WITHOUT_RULES)).toHaveLength(1);
    expect(corpusWarnings(summary, RULES_WITHOUT_PREPASS)).toHaveLength(0);
    expect(warning).toContain(FRAGMENTS.packConfig);
    expect(warning).toContain(FRAGMENTS.rules);
    expect(warning).not.toContain(FRAGMENTS.packFilter);
    expect(status).toBe(0);
  });

  it("--pack of another pack with SLOP_CORPUS=1 and the rules on: the warning blames the filter, not the config, exit 0", () => {
    const cfg = config(RULES_YAML);
    const { summary, status } = run(
      ["a.ts", "--pack", "review-slop", "--config", cfg],
      { SLOP_CORPUS: "1" },
    );
    const [warning] = corpusWarnings(summary, PREPASS_WITHOUT_RULES);
    expect(corpusWarnings(summary, PREPASS_WITHOUT_RULES)).toHaveLength(1);
    expect(warning).toContain(FRAGMENTS.packFilter);
    // The advice must be right: setting `packs:` in the config cannot
    // override an exclusive filter, so the warning must not suggest it.
    expect(warning).not.toContain(FRAGMENTS.packConfig);
    expect(warning).not.toContain(FRAGMENTS.rules);
    expect(status).toBe(0);
  });

  it("corpus:true config with the pack on and both rules off: one warning naming only the rules, exit 0", () => {
    const cfg = config("corpus: true\npacks:\n  code-slop: true\n");
    const { summary, status } = run(["a.ts", "--config", cfg]);
    const [warning] = corpusWarnings(summary, PREPASS_WITHOUT_RULES);
    expect(corpusWarnings(summary, PREPASS_WITHOUT_RULES)).toHaveLength(1);
    expect(warning).toContain(FRAGMENTS.rules);
    expect(warning).not.toContain(FRAGMENTS.packConfig);
    expect(status).toBe(0);
  });

  it("rules on with the pre-pass off: one warning, the silent clean verdict is named, exit 0", () => {
    const cfg = config(`packs:\n  code-slop: true\n${RULES_YAML}`);
    const { summary, status } = run(["a.ts", "--config", cfg]);
    expect(corpusWarnings(summary, RULES_WITHOUT_PREPASS)).toHaveLength(1);
    // The rule ran and reported nothing without a corpus: the warning is
    // the only signal this is not a clean codebase.
    expect(summary.violations).toEqual([]);
    expect(status).toBe(0);
  });

  it("SLOP_CORPUS=1 with --pack code-slop and the rules on: no mismatch warning", () => {
    const cfg = config(RULES_YAML);
    const { summary, status } = run(
      ["a.ts", "--pack", "code-slop", "--config", cfg],
      { SLOP_CORPUS: "1" },
    );
    expect(corpusWarnings(summary, PREPASS_WITHOUT_RULES)).toHaveLength(0);
    expect(corpusWarnings(summary, RULES_WITHOUT_PREPASS)).toHaveLength(0);
    expect(status).toBe(0);
  });

  it("all switches off: no mismatch warning", () => {
    const { summary } = run(["a.ts"]);
    expect(corpusWarnings(summary, PREPASS_WITHOUT_RULES)).toHaveLength(0);
    expect(corpusWarnings(summary, RULES_WITHOUT_PREPASS)).toHaveLength(0);
  });

  it("two positional targets with the mismatch: the warning is carried once, not per target", () => {
    const cfg = config("corpus: true\n");
    const { summary, status } = run(["a.ts", "b.ts", "--config", cfg]);
    expect(corpusWarnings(summary, PREPASS_WITHOUT_RULES)).toHaveLength(1);
    expect(summary.filesScanned).toBe(2);
    expect(status).toBe(0);
  });
});
