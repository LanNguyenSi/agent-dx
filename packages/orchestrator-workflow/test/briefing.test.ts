import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stringify as stringifyYaml } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  BRIEFING_ROLES,
  BriefingRulesError,
  CONTEXT_FIELDS,
  DEFAULT_RULES_PATH,
  EXPECTED_OUTPUT_FORMAT,
  INPUT_CONTRACT_FIELDS,
  NARROW_LINE_FORMS,
  NEVER_DROPPABLE_DUTIES,
  ROLE_RESTRICTED_FIELDS,
  STRUCTURAL_ONLY_NOTE,
  declaresNarrowRound,
  loadBriefingRules,
  parseBriefingRules,
  validateBriefing,
} from "../src/briefing.js";
import type { BriefingRole, BriefingRule } from "../src/briefing.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

type Doc = Record<string, unknown>;

const NARROW_CONSTRAINTS = [
  "round: narrow; findings: F1, F2",
  "time budget: 25 minutes",
  "mandatory probes: one per fixed finding",
  "replay scope: replay a probe only when the delta touches its files",
  "may leave out: full test suite (run by: CI)",
];

/** A briefing that passes every check for the given role. */
function briefing(role: BriefingRole, overrides: Doc = {}): Doc {
  const doc: Doc = {
    role,
    task_id: "T-001",
    goal: "Do the thing",
    acceptance_criteria: ["It works"],
    context: { relevant_files: ["src/a.ts"], relevant_docs: [] },
    constraints: ["stay in scope"],
    allowed_changes: ["src/a.ts"],
    forbidden_changes: ["everything else"],
    expected_output: { format: "structured" },
  };
  if (role === "implementer" || role === "reviewer") doc.runbooks = [];
  return { ...doc, ...overrides };
}

function check(doc: Doc, rules: BriefingRule[] = []) {
  return validateBriefing(stringifyYaml(doc), rules);
}

function without(doc: Doc, key: string): Doc {
  const copy = { ...doc };
  delete copy[key];
  return copy;
}

function narrowBriefing(
  constraints: string[] = NARROW_CONSTRAINTS,
  role: BriefingRole = "implementer",
): Doc {
  return briefing(role, { constraints });
}

function withoutLine(prefix: string): string[] {
  return NARROW_CONSTRAINTS.filter((line) => !line.startsWith(prefix));
}

const paths = (result: { diagnostics: { path: string }[] }) =>
  result.diagnostics.map((diagnostic) => diagnostic.path);

describe("validateBriefing: the input contract, per role", () => {
  it.each(BRIEFING_ROLES)("accepts a complete %s briefing", (role) => {
    const result = check(briefing(role));
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.role).toBe(role);
    expect(result.narrow).toBe(false);
    expect(result.unreadable).toBe(false);
  });

  const commonRequired = [
    "role",
    "task_id",
    "goal",
    "acceptance_criteria",
    "context",
    "constraints",
    "allowed_changes",
    "forbidden_changes",
    "expected_output",
  ];

  describe.each(BRIEFING_ROLES)("%s", (role) => {
    const required =
      role === "implementer" || role === "reviewer"
        ? [...commonRequired, "runbooks"]
        : commonRequired;

    it.each(required)("reports a missing %s", (field) => {
      const result = check(without(briefing(role), field));
      expect(result.valid).toBe(false);
      expect(paths(result)).toContain(field);
      const diagnostic = result.diagnostics.find((d) => d.path === field);
      expect(diagnostic?.got).toBe("missing");
    });

    it.each([
      ["task_id", 7],
      ["goal", ["not", "a", "string"]],
      ["acceptance_criteria", "one criterion"],
      ["context", ["x"]],
      ["constraints", { a: 1 }],
      ["allowed_changes", "src"],
      ["forbidden_changes", 3],
      ["expected_output", "structured"],
    ])("reports a wrongly typed %s", (field, value) => {
      const result = check(briefing(role, { [field]: value }));
      expect(result.valid).toBe(false);
      expect(paths(result)).toContain(field);
    });
  });

  it("reports an unknown or missing role and does not judge the role-bound fields", () => {
    const unknown = check(briefing("explorer", { role: "planner" }));
    expect(unknown.valid).toBe(false);
    expect(unknown.role).toBeUndefined();
    expect(unknown.diagnostics.find((d) => d.path === "role")).toEqual({
      path: "role",
      expected: BRIEFING_ROLES.join(" | "),
      got: '"planner"',
    });
    const withRunbooks = check(
      briefing("implementer", { role: "planner", runbooks: ["x"] }),
    );
    expect(paths(withRunbooks)).toEqual(["role"]);
    const missing = check(without(briefing("explorer"), "role"));
    expect(missing.diagnostics[0]).toMatchObject({
      path: "role",
      got: "missing",
    });
  });

  it("reports a blank string, which is the template's unfilled placeholder", () => {
    const result = check(
      briefing("implementer", {
        goal: "  ",
        constraints: [""],
        context: { relevant_files: [3], relevant_docs: [] },
      }),
    );
    expect(paths(result).sort()).toEqual(
      ["constraints[0]", "context.relevant_files[0]", "goal"].sort(),
    );
  });

  it("reports a context mapping without relevant_files or relevant_docs", () => {
    const result = check(briefing("explorer", { context: {} }));
    expect(paths(result)).toEqual([
      "context.relevant_files",
      "context.relevant_docs",
    ]);
    expect(CONTEXT_FIELDS).toEqual(["relevant_files", "relevant_docs"]);
  });

  it("reports an expected_output format other than structured", () => {
    for (const expected_output of [{ format: "prose" }, {}]) {
      const result = check(briefing("explorer", { expected_output }));
      expect(result.diagnostics).toEqual([
        {
          path: "expected_output.format",
          expected: EXPECTED_OUTPUT_FORMAT,
          got: expected_output.format === undefined ? "missing" : '"prose"',
        },
      ]);
    }
  });

  it.each(["implementer", "reviewer"] as const)(
    "needs at least one acceptance criterion on a %s briefing",
    (role) => {
      const result = check(briefing(role, { acceptance_criteria: [] }));
      expect(result.diagnostics).toMatchObject([
        { path: "acceptance_criteria", got: "array(length=0)" },
      ]);
    },
  );

  it.each(["advisor", "explorer", "task_slicer"] as const)(
    "accepts an empty acceptance_criteria list on a %s briefing",
    (role) => {
      expect(check(briefing(role, { acceptance_criteria: [] })).valid).toBe(
        true,
      );
    },
  );

  it("reports an unknown top-level field by name", () => {
    const result = check(briefing("implementer", { suggested_tests: ["x"] }));
    expect(result.diagnostics).toEqual([
      {
        path: "suggested_tests",
        expected: "a field of the Subagent input contract",
        got: "unknown top-level field",
      },
    ]);
  });
});

describe("validateBriefing: runbooks and verification_set", () => {
  const withVerificationSet = (set: unknown) =>
    briefing("implementer", { verification_set: set });
  const fullSet = {
    reference: "set-1",
    digest: "abc",
    repository_identity: "repo",
    snapshot: ".ai/runs/x/snapshot.json",
  };

  describe.each(["advisor", "explorer", "task_slicer"] as const)(
    "on a %s briefing",
    (role) => {
      it.each(ROLE_RESTRICTED_FIELDS)("reports %s", (field) => {
        const value = field === "runbooks" ? [] : fullSet;
        const result = check(briefing(role, { [field]: value }));
        expect(result.valid).toBe(false);
        expect(result.diagnostics).toHaveLength(1);
        expect(result.diagnostics[0].path).toBe(field);
        expect(result.diagnostics[0].expected).toContain(
          "only implementer and reviewer briefings carry it",
        );
      });
    },
  );

  it.each(["implementer", "reviewer"] as const)(
    "accepts runbooks entries and an optional verification_set on a %s briefing",
    (role) => {
      const doc = briefing(role, {
        runbooks: [
          "docs/rb.md (runbook; trigger: pinned; authority: operator)",
        ],
        verification_set: fullSet,
      });
      expect(check(doc).diagnostics).toEqual([]);
    },
  );

  it("reports a non-string runbooks entry", () => {
    const result = check(briefing("implementer", { runbooks: [{ a: 1 }] }));
    expect(paths(result)).toEqual(["runbooks[0]"]);
  });

  it("accepts an empty verification_set mapping and one with an empty reference", () => {
    expect(check(withVerificationSet({})).valid).toBe(true);
    expect(
      check(
        withVerificationSet({
          reference: "",
          digest: "",
          repository_identity: "",
          snapshot: "",
        }),
      ).valid,
    ).toBe(true);
  });

  it("reports a verification_set that is not a mapping or has a non-string member", () => {
    expect(paths(check(withVerificationSet("set-1")))).toEqual([
      "verification_set",
    ]);
    expect(
      paths(check(withVerificationSet({ ...fullSet, digest: 5 }))),
    ).toEqual(["verification_set.digest"]);
  });

  it("requires digest, repository identity and snapshot once the reference names a set", () => {
    const result = check(withVerificationSet({ reference: "set-1" }));
    expect(paths(result)).toEqual([
      "verification_set.digest",
      "verification_set.repository_identity",
      "verification_set.snapshot",
    ]);
    const blank = check(withVerificationSet({ ...fullSet, snapshot: " " }));
    expect(paths(blank)).toEqual(["verification_set.snapshot"]);
  });
});

describe("validateBriefing: a narrow round's constraint lines", () => {
  it("accepts a briefing that carries all five lines", () => {
    const result = check(narrowBriefing());
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.narrow).toBe(true);
  });

  it("recognises the lines on a reviewer briefing and by any case, spacing and list marker", () => {
    const result = check(
      narrowBriefing(
        [
          "- ROUND : Narrow findings F1",
          "Time   Budget: 20 min",
          "mandatory probes:one per finding",
          "replay scope: all",
          "MAY LEAVE OUT: the full suite",
        ],
        "reviewer",
      ),
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("derives its five lines from the exported forms, in the section's order", () => {
    expect(NARROW_LINE_FORMS.map((form) => form.prefix)).toEqual([
      "round: narrow",
      "time budget:",
      "mandatory probes:",
      "replay scope:",
      "may leave out:",
    ]);
  });

  it.each([
    ["time budget:", "time budget:"],
    ["mandatory probes:", "mandatory probes:"],
    ["may leave out:", "may leave out:"],
  ])("reports a missing %s line as a finding", (prefix) => {
    const result = check(narrowBriefing(withoutLine(prefix)));
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        path: "constraints",
        expected: `a line starting with "${prefix}" that states its content`,
        got: "missing",
      },
    ]);
    expect(result.warnings).toEqual([]);
  });

  it("reports a missing replay scope line as a warning that names its consequence, not as a finding", () => {
    const result = check(narrowBriefing(withoutLine("replay scope:")));
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([
      'narrow briefing has no "replay scope:" line: the implementer replays every earlier probe',
    ]);
  });

  it("treats an empty replay scope line like a missing one", () => {
    const lines = NARROW_CONSTRAINTS.map((line) =>
      line.startsWith("replay scope:") ? "replay scope:   " : line,
    );
    const result = check(narrowBriefing(lines));
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([
      'narrow briefing has an empty "replay scope:" line: the implementer replays every earlier probe',
    ]);
  });

  it.each(["time budget:", "mandatory probes:", "may leave out:"])(
    "reports an empty %s line",
    (prefix) => {
      const lines = NARROW_CONSTRAINTS.map((line) =>
        line.startsWith(prefix) ? prefix : line,
      );
      const result = check(narrowBriefing(lines));
      expect(result.diagnostics).toMatchObject([
        { path: `constraints[${lines.indexOf(prefix)}]`, got: "empty" },
      ]);
    },
  );

  it("reports a round line that names no findings", () => {
    const lines = ["round: narrow;", ...NARROW_CONSTRAINTS.slice(1)];
    const result = check(narrowBriefing(lines));
    expect(result.diagnostics).toEqual([
      {
        path: "constraints[0]",
        expected:
          'a line starting with "round: narrow" that names the findings the round is limited to',
        got: "no findings named",
      },
    ]);
  });

  it("does not ask a briefing that is not narrow for any of the lines", () => {
    for (const constraints of [
      [],
      ["stay in scope"],
      ["round: redesign"],
      ["round: full", "replay scope: all"],
    ]) {
      const result = check(briefing("implementer", { constraints }));
      expect(result.valid).toBe(true);
      expect(result.warnings).toEqual([]);
      expect(result.narrow).toBe(false);
    }
  });

  it("warns when a constraint mentions narrow without the round line, so the skip is not silent", () => {
    const result = check(
      briefing("implementer", { constraints: ["this is a narrow fix round"] }),
    );
    expect(result.valid).toBe(true);
    expect(result.narrow).toBe(false);
    expect(result.warnings).toEqual([
      'a constraint mentions "narrow" but none starts with "round: narrow": the narrow-round lines were not checked',
    ]);
  });

  it("detects the narrow round only from a constraint that starts with the round prefix", () => {
    expect(declaresNarrowRound(["round: narrow findings F1"])).toBe(true);
    expect(declaresNarrowRound(["the round: narrow"])).toBe(false);
    expect(declaresNarrowRound(["round: narrowly scoped"])).toBe(false);
  });

  describe("a leave-out line that names a never-droppable duty", () => {
    const samples: Record<string, string> = {
      "the mutation probe per fixed finding": "the mutation probe per finding",
      "`class_closure`": "class_closure",
      "the tests the round touched": "the tests the round touched",
      "the bundle check": "the bundle check",
      "the hygiene checks this kit requires before a commit and before handback":
        "hygiene checks",
      "the reviewer's `review_method` duties": "review_method duties",
      "the reviewer's probe replay in run mode `single`":
        "the probe replay in run mode single",
    };

    it.each(NEVER_DROPPABLE_DUTIES.map((entry) => entry.duty))(
      "reports %s",
      (duty) => {
        const sample = samples[duty];
        expect(sample, `no sample for ${duty}`).toBeDefined();
        const lines = NARROW_CONSTRAINTS.map((line) =>
          line.startsWith("may leave out:")
            ? `may leave out: the full suite, ${sample}`
            : line,
        );
        const result = check(narrowBriefing(lines));
        expect(result.valid).toBe(false);
        expect(result.diagnostics).toEqual([
          {
            path: `constraints[${lines.length - 1}]`,
            expected: `a leave-out list that does not name ${duty}, which is never droppable`,
            got: "names it",
          },
        ]);
      },
    );

    it("does not report the permitted leave-outs", () => {
      const lines = NARROW_CONSTRAINTS.map((line) =>
        line.startsWith("may leave out:")
          ? "may leave out: the full test suite where targeted tests cover the delta (run by: the orchestrator), checks that need a real environment (run by: CI)"
          : line,
      );
      expect(check(narrowBriefing(lines)).diagnostics).toEqual([]);
    });

    it("does not read the duty names in any other line", () => {
      const lines = NARROW_CONSTRAINTS.map((line) =>
        line.startsWith("mandatory probes:")
          ? "mandatory probes: one mutation probe per fixed finding, class_closure, hygiene"
          : line,
      );
      expect(check(narrowBriefing(lines)).diagnostics).toEqual([]);
    });
  });
});

describe("validateBriefing: the input text", () => {
  it.each([
    ["an empty input", ""],
    ["unparsable YAML", "role: [unclosed\n"],
    ["a YAML list", "- a\n- b\n"],
    ["a scalar", "just text\n"],
  ])("marks %s unreadable", (_name, raw) => {
    const result = validateBriefing(raw);
    expect(result.valid).toBe(false);
    expect(result.unreadable).toBe(true);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0].path).toBe("<root>");
  });

  it("does not mark a mapping with findings unreadable", () => {
    const result = validateBriefing("role: explorer\n");
    expect(result.valid).toBe(false);
    expect(result.unreadable).toBe(false);
  });

  it("reads a fenced block and warns about prose around it", () => {
    const yaml = stringifyYaml(briefing("explorer"));
    const result = validateBriefing(
      `Briefing for T-001:\n\`\`\`yaml\n${yaml}\`\`\`\nthanks\n`,
    );
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([
      "prose found before the opening ```yaml fence; only the fenced block was validated",
      "prose found after the closing ```yaml fence; only the fenced block was validated",
    ]);
  });
});

describe("parseBriefingRules and loadBriefingRules", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "briefing-rules-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const rule = {
    roles: ["implementer"],
    require: { field: "context.relevant_docs" },
  };

  it("parses a rule with each optional key", () => {
    expect(
      parseBriefingRules(
        JSON.stringify({
          rules: [
            { ...rule, round: "narrow", message: "why" },
            { roles: ["reviewer"], require: { pattern: "^x" } },
          ],
        }),
        "r.json",
      ),
    ).toEqual([
      { ...rule, round: "narrow", message: "why" },
      { roles: ["reviewer"], require: { pattern: "^x" } },
    ]);
  });

  it("accepts an empty rules array", () => {
    expect(parseBriefingRules('{"rules": []}', "r.json")).toEqual([]);
  });

  it.each([
    ["invalid JSON", "{nope", "not valid JSON"],
    ["a top-level array", "[]", 'must be a JSON object with a "rules" array'],
    ["no rules key", "{}", 'must be a JSON object with a "rules" array'],
    [
      "a stray top-level key",
      '{"rules": [], "extra": 1}',
      'unknown top-level key "extra"',
    ],
    ["a non-mapping rule", '{"rules": [3]}', "rules[0] must be a mapping"],
    [
      "an unknown rule key",
      JSON.stringify({ rules: [{ ...rule, requre: 1 }] }),
      'unknown key "requre"',
    ],
    [
      "no roles",
      JSON.stringify({ rules: [{ require: rule.require }] }),
      "roles must be a non-empty array",
    ],
    [
      "an empty roles array",
      JSON.stringify({ rules: [{ ...rule, roles: [] }] }),
      "roles must be a non-empty array",
    ],
    [
      "an unknown role",
      JSON.stringify({ rules: [{ ...rule, roles: ["planner"] }] }),
      "roles must be a non-empty array",
    ],
    [
      "an unknown round kind",
      JSON.stringify({ rules: [{ ...rule, round: "full" }] }),
      'round must be "narrow" or "not-narrow"',
    ],
    [
      "a non-string message",
      JSON.stringify({ rules: [{ ...rule, message: 4 }] }),
      "message must be a string",
    ],
    [
      "a non-mapping require",
      JSON.stringify({ rules: [{ ...rule, require: "x" }] }),
      "require must be a mapping",
    ],
    [
      "both field and pattern",
      JSON.stringify({
        rules: [{ ...rule, require: { field: "a", pattern: "b" } }],
      }),
      'exactly one key, "field" or "pattern"',
    ],
    [
      "neither field nor pattern",
      JSON.stringify({ rules: [{ ...rule, require: {} }] }),
      'exactly one key, "field" or "pattern"',
    ],
    [
      "an empty field",
      JSON.stringify({ rules: [{ ...rule, require: { field: " " } }] }),
      "require.field must be a non-empty string",
    ],
    [
      "an empty pattern",
      JSON.stringify({ rules: [{ ...rule, require: { pattern: "" } }] }),
      "require.pattern must be a non-empty string",
    ],
    [
      "an invalid pattern",
      JSON.stringify({ rules: [{ ...rule, require: { pattern: "(" } }] }),
      "not a valid regular expression",
    ],
  ])("rejects %s", (_name, text, message) => {
    expect(() => parseBriefingRules(text, "r.json")).toThrow(
      BriefingRulesError,
    );
    expect(() => parseBriefingRules(text, "r.json")).toThrow(message);
  });

  it("applies no rule when the default file is absent", () => {
    expect(loadBriefingRules(undefined, dir)).toEqual([]);
  });

  it("reads the default path under the given working directory when it exists", () => {
    const cwd = join(dir, "with-default");
    mkdirSync(join(cwd, ".ai/workflow"), { recursive: true });
    writeFileSync(
      join(cwd, DEFAULT_RULES_PATH),
      JSON.stringify({ rules: [rule] }),
    );
    expect(loadBriefingRules(undefined, cwd)).toEqual([rule]);
  });

  it("fails when the default file exists but is malformed", () => {
    const cwd = join(dir, "bad-default");
    mkdirSync(join(cwd, ".ai/workflow"), { recursive: true });
    writeFileSync(join(cwd, DEFAULT_RULES_PATH), "{nope");
    expect(() => loadBriefingRules(undefined, cwd)).toThrow(BriefingRulesError);
  });

  it("fails when the default path is not a readable file", () => {
    const cwd = join(dir, "dir-default");
    mkdirSync(join(cwd, DEFAULT_RULES_PATH), { recursive: true });
    expect(() => loadBriefingRules(undefined, cwd)).toThrow(
      "could not read rules file",
    );
  });

  it("fails when a given path does not exist, whatever the default holds", () => {
    expect(() => loadBriefingRules("nope.json", dir)).toThrow(
      "could not read rules file",
    );
  });

  it("reads a given path, relative to the working directory or absolute, ahead of the default", () => {
    const cwd = join(dir, "given");
    mkdirSync(join(cwd, ".ai/workflow"), { recursive: true });
    writeFileSync(
      join(cwd, DEFAULT_RULES_PATH),
      JSON.stringify({ rules: [rule] }),
    );
    writeFileSync(join(cwd, "own.json"), '{"rules": []}');
    expect(loadBriefingRules("own.json", cwd)).toEqual([]);
    expect(loadBriefingRules(join(cwd, "own.json"), dir)).toEqual([]);
  });
});

describe("validateBriefing: local rules", () => {
  const fieldRule = (
    roles: BriefingRole[],
    round?: "narrow" | "not-narrow",
  ): BriefingRule => ({
    roles,
    ...(round === undefined ? {} : { round }),
    require: { field: "context.relevant_docs" },
    message: "name the docs",
  });
  const patternRule = (
    roles: BriefingRole[],
    round?: "narrow" | "not-narrow",
  ): BriefingRule => ({
    roles,
    ...(round === undefined ? {} : { round }),
    require: { pattern: "^verification commands:" },
  });

  it("holds a briefing to a field rule for its role and not to another role's rule", () => {
    const implementer = briefing("implementer");
    const failing = check(implementer, [fieldRule(["implementer"])]);
    expect(failing.diagnostics).toEqual([
      {
        path: "context.relevant_docs",
        expected: "present and non-empty (rule 1: name the docs)",
        got: "array(length=0)",
      },
    ]);
    expect(check(implementer, [fieldRule(["reviewer"])]).valid).toBe(true);
    expect(
      check(implementer, [fieldRule(["reviewer", "implementer"])]).valid,
    ).toBe(false);
  });

  it("is satisfied by a present, non-empty field", () => {
    const doc = briefing("implementer", {
      context: { relevant_files: [], relevant_docs: ["docs/a.md"] },
    });
    expect(check(doc, [fieldRule(["implementer"])]).valid).toBe(true);
  });

  it("reports a field rule whose path is absent", () => {
    const result = check(briefing("explorer"), [
      { roles: ["explorer"], require: { field: "context.nope.deeper" } },
    ]);
    expect(result.diagnostics).toEqual([
      {
        path: "context.nope.deeper",
        expected: "present and non-empty (rule 1)",
        got: "missing",
      },
    ]);
  });

  it("holds a briefing to a pattern rule on its constraints", () => {
    const rules = [patternRule(["implementer"])];
    const failing = check(briefing("implementer"), rules);
    expect(failing.diagnostics).toEqual([
      {
        path: "constraints",
        expected: "an entry matching /^verification commands:/ (rule 1)",
        got: "no match",
      },
    ]);
    const passing = check(
      briefing("implementer", {
        constraints: ["stay", "verification commands: npm test"],
      }),
      rules,
    );
    expect(passing.valid).toBe(true);
    expect(check(briefing("reviewer"), rules).valid).toBe(true);
  });

  describe.each([
    ["narrow", true],
    ["not-narrow", false],
  ] as const)("a rule for round kind %s", (round, appliesToNarrow) => {
    it("applies to a narrow briefing exactly when its round kind says so", () => {
      const result = check(narrowBriefing(), [
        patternRule(["implementer"], round),
      ]);
      expect(result.valid).toBe(!appliesToNarrow);
    });

    it("applies to a briefing that is not narrow exactly when its round kind says so", () => {
      const result = check(briefing("implementer"), [
        patternRule(["implementer"], round),
      ]);
      expect(result.valid).toBe(appliesToNarrow);
    });
  });

  it("applies a rule with no round kind to a narrow and to a non-narrow briefing", () => {
    const rules = [patternRule(["implementer"])];
    expect(check(narrowBriefing(), rules).valid).toBe(false);
    expect(check(briefing("implementer"), rules).valid).toBe(false);
  });

  it("numbers each rule in the report and collects every unmet one", () => {
    const result = check(briefing("implementer"), [
      patternRule(["implementer"]),
      fieldRule(["implementer"]),
    ]);
    expect(result.diagnostics.map((d) => d.expected)).toEqual([
      "an entry matching /^verification commands:/ (rule 1)",
      "present and non-empty (rule 2: name the docs)",
    ]);
  });

  it("applies no rule when the role is unknown", () => {
    const result = check(briefing("implementer", { role: "planner" }), [
      patternRule([...BRIEFING_ROLES]),
    ]);
    expect(paths(result)).toEqual(["role"]);
  });
});

describe("CLI: orchestrator-workflow validate-briefing", () => {
  let dir: string;
  const tsxLoader = pathToFileURL(
    createRequire(import.meta.url).resolve("tsx/esm"),
  ).href;
  const cli = join(PACKAGE_DIR, "src/cli.ts");

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "briefing-cli-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(args: string[], options: { input?: string; cwd?: string } = {}) {
    return spawnSync(
      process.execPath,
      ["--import", tsxLoader, cli, "validate-briefing", ...args],
      {
        cwd: options.cwd ?? dir,
        encoding: "utf8",
        timeout: 30_000,
        input: options.input,
      },
    );
  }

  function write(name: string, content: string): string {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  }

  const valid = stringifyYaml(briefing("implementer"));
  const invalid = stringifyYaml(without(briefing("implementer"), "goal"));

  it("exits 0 for a valid briefing and prints the verdict and the note to stdout", () => {
    const result = run([write("valid.yaml", valid)]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Structurally valid briefing.");
    expect(result.stdout).toContain(STRUCTURAL_ONLY_NOTE);
    expect(result.stderr).toBe("");
  });

  it("exits 1 for a briefing with findings, naming the field", () => {
    const result = run([write("invalid.yaml", invalid)]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Structurally invalid briefing (1 issue):");
    expect(result.stdout).toContain("goal: expected non-empty string");
    expect(result.stdout).toContain(STRUCTURAL_ONLY_NOTE);
  });

  it("reads stdin when given -", () => {
    expect(run(["-"], { input: valid }).status).toBe(0);
    expect(run(["-"], { input: invalid }).status).toBe(1);
  });

  it("prints warnings on stderr and still exits 0", () => {
    const lines = NARROW_CONSTRAINTS.filter(
      (line) => !line.startsWith("replay scope:"),
    );
    const result = run([
      write("warn.yaml", stringifyYaml(narrowBriefing(lines))),
    ]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(
      'warning: narrow briefing has no "replay scope:" line: the implementer replays every earlier probe',
    );
  });

  it("--format json prints one object with the verdict, role, narrow flag, diagnostics and warnings", () => {
    const result = run([write("invalid.yaml", invalid), "--format", "json"]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      valid: false,
      role: "implementer",
      narrow: false,
      diagnostics: [
        { path: "goal", expected: "non-empty string", got: "missing" },
      ],
      warnings: [],
      note: STRUCTURAL_ONLY_NOTE,
    });
    const noRole = run(["-", "--format", "json"], {
      input: stringifyYaml(briefing("explorer", { role: "planner" })),
    });
    expect(noRole.status).toBe(1);
    expect(JSON.parse(noRole.stdout)).not.toHaveProperty("role");
    const ok = run(["-", "--format", "json"], { input: valid });
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ valid: true, narrow: false });
  });

  it("exits 2 for an unreadable briefing file, with the envelope under --format json", () => {
    const text = run([join(dir, "missing.yaml")]);
    expect(text.status).toBe(2);
    expect(text.stderr).toContain("Could not read");
    const json = run([join(dir, "missing.yaml"), "--format", "json"]);
    expect(json.status).toBe(2);
    expect(JSON.parse(json.stdout)).toMatchObject({
      valid: false,
      diagnostics: [{ path: "<file>", expected: "a readable file" }],
    });
  });

  it("exits 2 for an empty, unparsable or non-mapping briefing", () => {
    for (const input of ["", "role: [unclosed\n", "- a\n"]) {
      const result = run(["-"], { input });
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("<root>");
    }
    const json = run(["-", "--format", "json"], { input: "- a\n" });
    expect(json.status).toBe(2);
    expect(JSON.parse(json.stdout).valid).toBe(false);
  });

  it("exits 2 for usage errors", () => {
    const file = write("valid.yaml", valid);
    expect(run([]).status).toBe(2);
    expect(run([file, "extra"]).status).toBe(2);
    expect(run([file, "--nope"]).status).toBe(2);
    const badFormat = run([file, "--format", "yaml"]);
    expect(badFormat.status).toBe(2);
    expect(badFormat.stderr).toContain("Unknown --format value");
    expect(badFormat.stdout).toBe("");
  });

  it("reads no rules when the default path is absent", () => {
    const empty = mkdtempSync(join(dir, "empty-"));
    expect(run(["-"], { input: valid, cwd: empty }).status).toBe(0);
  });

  it("reads the default rules path under the working directory", () => {
    const cwd = mkdtempSync(join(dir, "default-"));
    mkdirSync(join(cwd, ".ai/workflow"), { recursive: true });
    writeFileSync(
      join(cwd, DEFAULT_RULES_PATH),
      JSON.stringify({
        rules: [
          {
            roles: ["implementer"],
            require: { pattern: "^verification commands:" },
          },
        ],
      }),
    );
    const result = run(["-"], { input: valid, cwd });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("an entry matching");
  });

  it("--rules overrides the default path, and a rule it carries can fail the briefing", () => {
    const rules = write(
      "rules.json",
      JSON.stringify({
        rules: [{ roles: ["implementer"], require: { field: "nope" } }],
      }),
    );
    const result = run(["-", "--rules", rules], { input: valid });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("nope: expected present and non-empty");
    const none = write("none.json", '{"rules": []}');
    expect(run(["-", "--rules", none], { input: valid }).status).toBe(0);
  });

  it("exits 2 when --rules names a missing file or invalid JSON, with the envelope under --format json", () => {
    const missing = run(["-", "--rules", join(dir, "absent.json")], {
      input: valid,
    });
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("could not read rules file");
    const bad = write("bad.json", "{nope");
    const text = run(["-", "--rules", bad], { input: valid });
    expect(text.status).toBe(2);
    expect(text.stderr).toContain("not valid JSON");
    const json = run(["-", "--rules", bad, "--format", "json"], {
      input: valid,
    });
    expect(json.status).toBe(2);
    expect(JSON.parse(json.stdout).diagnostics[0].path).toBe("<rules>");
  });
});

describe("docs/validate-briefing.md", () => {
  it("carries an example rules file that the parser accepts and that names no organization", () => {
    const doc = readFileSync(
      join(PACKAGE_DIR, "docs/validate-briefing.md"),
      "utf8",
    );
    const block = doc.match(/```json\n([\s\S]*?)```/);
    expect(block, "example rules block missing").toBeTruthy();
    const rules = parseBriefingRules(
      (block as RegExpMatchArray)[1],
      "docs/validate-briefing.md",
    );
    expect(rules.length).toBeGreaterThan(0);
    expect(INPUT_CONTRACT_FIELDS).toContain("context");
  });
});
