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

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  BRIEFING_ROLES,
  BriefingRulesError,
  CONTEXT_FIELDS,
  DEFAULT_RULES_PATH,
  EXPECTED_OUTPUT_FORMAT,
  NARROW_LINE_FORMS,
  NEVER_DROPPABLE_DUTIES,
  ROLE_RESTRICTED_FIELDS,
  STRUCTURAL_ONLY_NOTE,
  declaresNarrowRound,
  escapeControlChars,
  escapeJsonOutput,
  foldText,
  loadBriefingRules,
  normaliseConstraints,
  normaliseLine,
  parseBriefingRules,
  renderBriefingResult,
  renderInputProblem,
  validateBriefing,
} from "../src/briefing.js";
import type {
  BriefingResult,
  BriefingRole,
  BriefingRule,
} from "../src/briefing.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));

type Doc = Record<string, unknown>;

const NARROW_CONSTRAINTS = [
  "round: narrow; findings: F1, F2",
  "time budget: 25 minutes",
  "mandatory probes: one per fixed finding",
  "replay scope: replay a probe only when the delta touches its files",
  "may leave out: full test suite (run by: CI)",
  "shape change: the Diagnostic type in src/briefing.ts",
  "still run: test/briefing.test.ts, test/cli.test.ts",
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

/** Characters no output may carry raw. */
const UNSAFE_ANYWHERE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u2065\p{Cf}]/u;

/** The same for output of several lines: a line feed ends a line. */
const UNSAFE_IN_OUTPUT =
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u2065\p{Cf}]/u;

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

describe("validateBriefing: runbooks", () => {
  describe.each(["advisor", "explorer", "task_slicer"] as const)(
    "on a %s briefing",
    (role) => {
      it.each(ROLE_RESTRICTED_FIELDS)("reports %s", (field) => {
        const result = check(briefing(role, { [field]: [] }));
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
    "accepts runbooks entries on a %s briefing",
    (role) => {
      const doc = briefing(role, {
        runbooks: [
          "docs/rb.md (runbook; trigger: pinned; authority: operator)",
        ],
      });
      expect(check(doc).diagnostics).toEqual([]);
    },
  );

  it("reports a non-string runbooks entry", () => {
    const result = check(briefing("implementer", { runbooks: [{ a: 1 }] }));
    expect(paths(result)).toEqual(["runbooks[0]"]);
  });
});

describe("validateBriefing: the removed verification_set field", () => {
  const REMOVED_WARNING =
    "verification_set was removed from the Subagent input contract; this empty one is ignored, delete it";
  const fullSet = {
    reference: "set-1",
    digest: "abc",
    repository_identity: "repo",
    snapshot: ".ai/runs/x/snapshot.json",
  };
  const emptySkeleton = {
    reference: "",
    digest: "",
    repository_identity: "",
    snapshot: "",
  };

  it.each([
    ["absent", "implementer", undefined, "absent"],
    ["null", "implementer", null, "empty"],
    ["an empty mapping", "reviewer", {}, "empty"],
    [
      "the empty skeleton of the last release",
      "implementer",
      emptySkeleton,
      "empty",
    ],
    [
      "a whitespace-only reference",
      "implementer",
      { reference: "   " },
      "empty",
    ],
    ["a null reference", "implementer", { reference: null }, "empty"],
    ["an empty string", "implementer", "", "empty"],
    [
      "blank members, one of them unknown",
      "reviewer",
      { reference: " ", digest: null, extra: "  " },
      "empty",
    ],
    ["null on a role without runbooks", "advisor", null, "empty"],
    [
      "no reference but another member",
      "reviewer",
      { digest: "abc" },
      "removed",
    ],
    [
      "a blank reference beside a filled member",
      "implementer",
      { reference: "", digest: "abc" },
      "removed",
    ],
    [
      "an unknown member with content",
      "implementer",
      { checks: ["npm test"] },
      "removed",
    ],
    ["a number as the reference", "implementer", { reference: 5 }, "removed"],
    ["a list as the reference", "reviewer", { reference: ["x"] }, "removed"],
    [
      "a boolean as the reference",
      "implementer",
      { reference: true },
      "removed",
    ],
    ["the full set", "implementer", fullSet, "removed"],
    ["a reference alone", "reviewer", { reference: "set-1" }, "removed"],
    ["a string", "implementer", "set-1", "removed"],
    ["a list", "implementer", ["set-1"], "removed"],
    [
      "the full set on a role without runbooks",
      "task_slicer",
      fullSet,
      "removed",
    ],
  ] as const)("%s on a %s briefing: %s", (_name, role, value, outcome) => {
    const doc = briefing(role);
    if (value !== undefined) doc.verification_set = value;
    const result = check(doc);
    if (outcome === "removed") {
      expect(result.valid).toBe(false);
      // One finding, so the field is not also read as an unknown field.
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0].path).toBe("verification_set");
      expect(result.diagnostics[0].expected).toContain("was removed");
      expect(result.diagnostics[0].expected).toContain("acceptance_criteria");
      expect(result.diagnostics[0].expected).toContain("constraints");
      expect(result.warnings).toEqual([]);
      return;
    }
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual(
      outcome === "empty" ? [REMOVED_WARNING] : [],
    );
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

  it("derives its seven lines from the exported forms, in the section's order", () => {
    expect(NARROW_LINE_FORMS.map((form) => form.prefix)).toEqual([
      "round: narrow",
      "time budget:",
      "mandatory probes:",
      "replay scope:",
      "may leave out:",
      "shape change:",
      "still run:",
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

  const STILL_RUN_FINDING = (path: string, got: string) => ({
    path,
    expected:
      'a line starting with "still run:" that names the test files of every caller of the changed shape, or the full suite, because "shape change:" is present and "may leave out:" names the full suite',
    got,
  });
  const CORE = NARROW_CONSTRAINTS.slice(0, 4);
  const SHAPE = "shape change: the Diagnostic type in src/briefing.ts";
  const STILL = "still run: test/briefing.test.ts";

  it.each([
    [
      "shape change and a full-suite leave-out, no still run line",
      [...CORE, "may leave out: the full test suite (run by: CI)", SHAPE],
      [STILL_RUN_FINDING("constraints", "missing")],
    ],
    [
      "shape change and a full-suite leave-out, an empty still run line",
      [...CORE, "may leave out: the full test suite", SHAPE, "still run:"],
      [STILL_RUN_FINDING("constraints[6]", "empty")],
    ],
    [
      "the suite named on a continuation line of the leave-out entry",
      [...CORE, "may leave out:\n  - the full suite (run by: CI)", SHAPE],
      [STILL_RUN_FINDING("constraints", "missing")],
    ],
    [
      "shape change and a leave-out that says only suite",
      [...CORE, "may leave out: the slow suite", SHAPE],
      [STILL_RUN_FINDING("constraints", "missing")],
    ],
    [
      "shape change, a full-suite leave-out and a still run line",
      [...CORE, "may leave out: the full test suite", SHAPE, STILL],
      [],
    ],
    [
      "shape change and a leave-out that names a real-environment check only",
      [
        ...CORE,
        "may leave out: the staging database check (run by: CI)",
        SHAPE,
      ],
      [],
    ],
    [
      "a full-suite leave-out and no shape change line",
      [...CORE, "may leave out: the full test suite (run by: CI)"],
      [],
    ],
    [
      "a still run line and no shape change line",
      [...CORE, "may leave out: the full test suite (run by: CI)", STILL],
      [],
    ],
    [
      "an empty shape change line is its own finding, not the shape rule",
      [...CORE, "may leave out: the full test suite", "shape change:"],
      [
        {
          path: "constraints[5]",
          expected:
            'a line starting with "shape change:" that states its content',
          got: "empty",
        },
      ],
    ],
    [
      "an empty still run line without a shape change is its own finding",
      [...CORE, "may leave out: the full test suite", "still run:"],
      [
        {
          path: "constraints[5]",
          expected: 'a line starting with "still run:" that states its content',
          got: "empty",
        },
      ],
    ],
  ])("shape change rule: %s", (_name, lines, diagnostics) => {
    const result = check(narrowBriefing(lines));
    expect(result.diagnostics).toEqual(diagnostics);
    expect(result.valid).toBe(diagnostics.length === 0);
    expect(result.warnings).toEqual([]);
  });

  it.each([
    "Still run the linter before you commit",
    "Shape change of the API is out of scope",
    "still run tests locally",
    "shape changes are announced elsewhere",
  ])(
    "reads the sentence %j as a plain constraint, in a narrow and in any other briefing",
    (sentence) => {
      const narrow = check(narrowBriefing([...NARROW_CONSTRAINTS, sentence]));
      expect(narrow.diagnostics).toEqual([]);
      expect(narrow.warnings).toEqual([]);
      const plain = check(briefing("implementer", { constraints: [sentence] }));
      expect(plain.diagnostics).toEqual([]);
      expect(plain.warnings).toEqual([]);
    },
  );

  it.each([
    ["still run\uff1a test/a.test.ts", "still run"],
    ["shape change = the Diagnostic type", "shape change"],
  ])("still reports the look-alike %j that has a separator", (entry, label) => {
    const plain = check(briefing("implementer", { constraints: [entry] }));
    expect(plain.valid).toBe(false);
    expect(plain.diagnostics).toMatchObject([
      {
        path: "constraints[0]",
        expected: expect.stringContaining(`"${label}:"`),
      },
    ]);
  });

  it.each([
    ["the plural test suites", "the package test suites (run by: CI)"],
    ["npm test", "npm test (run by: CI)"],
    ["npm run test", "npm run test"],
    ["npm run test with arguments", "`npm run test -- --runInBand`"],
    ["npm test with a flag after a space", "npm test --silent"],
    ["a script name continued after a space", "npm run test unit"],
    ["the words full tests", "full tests"],
    ["the words test suite", "test suite"],
    ["prose with two spaces before test-run", "full  test-run"],
    ["prose with a dash between spaces", "full - test-run"],
    ["the script wrapped in underscores", "__npm test__"],
    ["the script wrapped in single underscores", "_npm test_"],
    ["the script joined by dashes", "npm-run-test"],
    ["the script joined by underscores", "npm_run_test"],
    ["the short script joined by a dash", "npm-test"],
    ["the short script joined by an underscore", "npm_test"],
    ["an underscore before the script name", "npm run_test"],
    ["unicode dashes between the words", "npm\u2010run\u2010test"],
    ["an en dash between the words", "npm\u2013test"],
    ["a written-out line break inside the command", "npm\\ntest"],
    [
      "a test-unit script and the bare script in one line",
      "npm run test-unit and npm test",
    ],
    [
      "the bare script and a test-unit script in one line",
      "npm test and npm run test:unit",
    ],
    ["the prose full test-run", "full test-run"],
    ["the prose the full test-run", "the full test-run"],
    ["the prose complete test-run", "complete test-run"],
    ["the prose whole test_run", "whole test_run"],
    ["the prose entire test-pass", "entire test-pass"],
    ["the prose full-test-run", "full-test-run"],
    ["the prose complete test:all", "complete test:all"],
    [
      "prose next to a masked script name",
      "full test-run and npm run test-unit",
    ],
    [
      "a masked script name after prose",
      "npm run test-unit and the whole test_run",
    ],
    ["a script name continued by the word suite", "npm run test-suite"],
    ["a script name with full before test", "npm run full-test-run"],
  ])("recognises %s as the full suite in a leave-out", (_name, leaveOut) => {
    const result = check(
      narrowBriefing([...CORE, `may leave out: ${leaveOut}`, SHAPE]),
    );
    expect(result.diagnostics).toEqual([
      STILL_RUN_FINDING("constraints", "missing"),
    ]);
  });

  it.each([
    "unit tests of the parser (run by: CI)",
    "npm run test:unit (run by: CI)",
    "npm run test-unit",
    "`npm run test_unit`",
    "`npm run test:unit`",
    "npm run test\u2010unit",
    "npm run test-full",
    "`npm test-unit`",
    "pnpm run test-unit",
    "npm run test\u2212unit",
    "npm run test\u2013unit",
    "npm run test\u2014unit",
    "npm run test-1",
    "npm-run-test-unit",
    "NPM RUN TEST-UNIT",
  ])("does not read %j as the full suite", (leaveOut) => {
    const result = check(
      narrowBriefing([...CORE, `may leave out: ${leaveOut}`, SHAPE]),
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("does not apply the shape change rule to a briefing that is not a narrow round", () => {
    const result = check(
      briefing("implementer", {
        constraints: [
          "stay in scope",
          "may leave out: the full test suite",
          SHAPE,
        ],
      }),
    );
    expect(result.narrow).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        path: "constraints[1]",
        expected:
          'no "may leave out:" line unless a "round: narrow" line is present',
        got: "present on a briefing that is not a narrow round",
      },
    ]);
  });

  it("reports a missing replay scope line as a warning that names its consequence, not as a finding", () => {
    const result = check(narrowBriefing(withoutLine("replay scope:")));
    expect(result.diagnostics).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([
      'narrow briefing has no "replay scope:" line: the implementer replays every earlier probe',
    ]);
  });

  it("reports an empty replay scope line as a finding, unlike a missing one", () => {
    const lines = NARROW_CONSTRAINTS.map((line) =>
      line.startsWith("replay scope:") ? "replay scope:   " : line,
    );
    const result = check(narrowBriefing(lines));
    expect(result.valid).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(result.diagnostics).toEqual([
      {
        path: "constraints[3]",
        expected:
          'a line starting with "replay scope:" that states its content',
        got: "empty",
      },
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
      ["time budget: 20 minutes", "replay scope: all"],
      ["mandatory probes: one per changed branch", "may leave out:"],
    ]) {
      const result = check(briefing("implementer", { constraints }));
      expect(result.valid).toBe(true);
      expect(result.diagnostics).toEqual([]);
      expect(result.warnings).toEqual([]);
      expect(result.narrow).toBe(false);
    }
    // Another round kind is no finding either; it gets a warning, so a
    // mistyped kind is not silent.
    for (const constraints of [
      ["round: redesign"],
      ["round: full", "replay scope: all"],
    ]) {
      const result = check(briefing("implementer", { constraints }));
      expect(result.valid).toBe(true);
      expect(result.diagnostics).toEqual([]);
      expect(result.narrow).toBe(false);
      expect(result.warnings).toHaveLength(1);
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
    expect(declaresNarrowRound(["round\uff1a narrow F1"])).toBe(false);
    expect(declaresNarrowRound([{ round: "narrow" }, 7, null])).toBe(false);
    expect(declaresNarrowRound(["stay in scope\n- `round: narrow` F1"])).toBe(
      true,
    );
  });

  describe("a leave-out line that names a never-droppable duty", () => {
    const samples: Record<string, string[]> = {
      "the mutation probe per fixed finding": [
        "the mutation probe per finding",
      ],
      "`class_closure`": ["class_closure", "class.closure"],
      "the tests the round touched": [
        "the tests the round touched",
        "the test files the round touched",
      ],
      "the bundle check": ["the bundle check", "the bundle validator"],
      "the hygiene checks this kit requires before a commit and before handback":
        ["hygiene checks"],
      "the reviewer's `review_method` duties": ["review_method duties"],
      "the reviewer's probe replay in run mode `single`": [
        "the probe replay in run mode single",
      ],
    };

    it.each(
      NEVER_DROPPABLE_DUTIES.flatMap((entry) => {
        const forms = samples[entry.duty];
        expect(forms, `no sample for ${entry.duty}`).toBeDefined();
        return forms.map((sample) => [entry.duty, sample] as const);
      }),
    )("reports %s written as %j", (duty, sample) => {
      const lines = NARROW_CONSTRAINTS.map((line) =>
        line.startsWith("may leave out:")
          ? `may leave out: the full suite, ${sample}`
          : line,
      );
      const result = check(narrowBriefing(lines));
      expect(result.valid).toBe(false);
      expect(result.diagnostics).toEqual([
        {
          path: `constraints[${lines.findIndex((l) => l.startsWith("may leave out:"))}]`,
          expected: `a leave-out list that does not name ${duty}, which is never droppable`,
          got: "names it",
        },
      ]);
    });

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

  it("does not read a fence inside an indented block scalar as the briefing", () => {
    const raw = stringifyYaml(
      briefing("explorer", {
        goal: "quote:\n```yaml\nrole: planner\n```\ndone",
      }),
    );
    expect(raw).toContain("\n  ```yaml\n");
    const result = validateBriefing(raw);
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([]);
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

  const REFERENCES = {
    test: readFileSync(
      join(PACKAGE_DIR, "assets/skill/references/test-rules.md"),
      "utf8",
    ),
    replay: readFileSync(
      join(PACKAGE_DIR, "assets/skill/references/github-actions-replay.md"),
      "utf8",
    ),
  };
  const AFTER_WARNING =
    "prose found after the closing ```yaml fence; only the fenced block was validated";

  it.each([
    ["test rules alone", [REFERENCES.test]],
    ["github actions replay rules alone", [REFERENCES.replay]],
    ["both, one order", [REFERENCES.test, REFERENCES.replay]],
    ["both, another order", [REFERENCES.replay, REFERENCES.test]],
    [
      "test rules heading with trailing spaces",
      [REFERENCES.test.replace(/^(.*)\n/, "$1   \n")],
    ],
    [
      "test rules then an extra section",
      [REFERENCES.test, "## Something\n\nextra consumer text\n"],
    ],
  ])("accepts the appended kit references silently: %s", (_name, sections) => {
    const yaml = stringifyYaml(briefing("explorer"));
    const result = validateBriefing(
      `\`\`\`yaml\n${yaml}\`\`\`\n\n${sections.join("\n")}`,
    );
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it.each([
    ["plain prose", "thanks\n", [AFTER_WARNING]],
    [
      "prose and then a recognised heading",
      `thanks\n\n${REFERENCES.test}`,
      [AFTER_WARNING],
    ],
    [
      "an indented recognised heading",
      REFERENCES.test.replace(/^/, "    "),
      [AFTER_WARNING],
    ],
    ["an unrecognised heading", "## Something\n\ntext\n", [AFTER_WARNING]],
    [
      "the heading of the removed verification set rules",
      "## Verification set rules\n\ntext\n",
      [AFTER_WARNING],
    ],
  ])("still warns for trailing text: %s", (_name, trailing, warnings) => {
    const yaml = stringifyYaml(briefing("explorer"));
    const result = validateBriefing(`\`\`\`yaml\n${yaml}\`\`\`\n${trailing}`);
    expect(result.valid).toBe(true);
    expect(result.warnings).toEqual(warnings);
  });

  it("keeps the before-warning when a reference follows prose before the fence", () => {
    const yaml = stringifyYaml(briefing("explorer"));
    const result = validateBriefing(
      `Briefing:\n\`\`\`yaml\n${yaml}\`\`\`\n\n${REFERENCES.test}`,
    );
    expect(result.warnings).toEqual([
      "prose found before the opening ```yaml fence; only the fenced block was validated",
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

// Each case spawns a node process that loads tsx; under load that exceeds
// the default 5 s.
describe(
  "CLI: orchestrator-workflow validate-briefing",
  { timeout: 30_000 },
  () => {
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

    function run(
      args: string[],
      options: { input?: string; cwd?: string } = {},
    ) {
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

    it.each(["text", "json"])(
      "prints a YAML library warning escaped, never raw (%s)",
      (format) => {
        const tagged = valid.replace(
          "- stay in scope",
          '- !x "stay in scope" # \u001b[2K\u001b[1A\u202e',
        );
        expect(tagged).not.toBe(valid);
        const result = run([
          "--format",
          format,
          write(`tagged-${format}.yaml`, tagged),
        ]);
        expect(result.status).toBe(0);
        expect(result.stderr).not.toMatch(UNSAFE_IN_OUTPUT);
        expect(result.stdout).not.toMatch(UNSAFE_IN_OUTPUT);
        if (format === "text") {
          expect(result.stderr).toMatch(/^warning: YAML: Unresolved tag: !x/);
          expect(result.stderr).toContain("\\u001b[2K\\u001b[1A\\u202e");
        } else {
          expect(result.stderr).toBe("");
          expect(JSON.parse(result.stdout).warnings).toEqual([
            expect.stringMatching(/^YAML: Unresolved tag: !x/),
          ]);
        }
      },
    );

    it.each(["text", "json"])(
      "prints nothing raw for a mapping key that is a collection (%s)",
      (format) => {
        const keyed = `${valid}? [a\u202e\u009b, b]\n: c\n`;
        const result = run([
          "--format",
          format,
          write(`keyed-${format}.yaml`, keyed),
        ]);
        expect(result.status).toBe(1);
        expect(result.stderr).toBe("");
        expect(result.stdout).not.toMatch(UNSAFE_IN_OUTPUT);
        expect(result.stdout).toContain("\\u202e\\u009b");
      },
    );

    it("exits 1 for a briefing with findings, naming the field", () => {
      const result = run([write("invalid.yaml", invalid)]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(
        "Structurally invalid briefing (1 issue):",
      );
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
      expect(JSON.parse(ok.stdout)).toMatchObject({
        valid: true,
        narrow: false,
      });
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

    it.each([
      ["an unknown option", ["--no\u001b[31mpe"], "--no\\u001b[31mpe"],
      [
        "an unknown option with a line break and a bidirectional mark",
        ["--x\u202e\nerror: forged"],
        "--x\\u202e\\nerror: forged",
      ],
    ])(
      "masks control characters in the usage error for %s",
      (_name, args, masked) => {
        const result = run(args);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain(masked);
        expect(result.stderr).not.toMatch(UNSAFE_IN_OUTPUT);
        expect(result.stderr.endsWith("\n")).toBe(true);
      },
    );

    it("masks a forged suggestion line that carries a control character", () => {
      const result = run(["--x\n(Did you mean \u001b[31mEVIL", "-"]);
      expect(result.status).toBe(2);
      expect(result.stderr).not.toMatch(UNSAFE_IN_OUTPUT);
      expect(result.stderr).toContain("--x\\n(Did you mean \\u001b[31mEVIL");
      expect(
        result.stderr.split("\n").filter((l) => l.startsWith("(Did")),
      ).toEqual([]);
    });

    it("keeps the suggestion line of the option parser on its own line", () => {
      const result = run(["--formt"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("--formt'\n(Did you mean --format?)\n");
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

    it("--format json on a narrow briefing without a replay scope reports narrow and the warning text", () => {
      const lines = NARROW_CONSTRAINTS.filter(
        (line) => !line.startsWith("replay scope:"),
      );
      const result = run(["-", "--format", "json"], {
        input: stringifyYaml(narrowBriefing(lines)),
      });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        valid: true,
        narrow: true,
        warnings: [
          'narrow briefing has no "replay scope:" line: the implementer replays every earlier probe',
        ],
      });
    });

    it("escapes control characters in text output, so a key cannot forge a verdict line", () => {
      const key = "x\n  Structurally valid briefing.\u001b[2J";
      const result = run(["-"], {
        input: stringifyYaml({ ...briefing("explorer"), [key]: 1 }),
      });
      expect(result.status).toBe(1);
      const lines = result.stdout.split("\n");
      expect(lines).not.toContain("Structurally valid briefing.");
      expect(lines.map((line) => line.trim())).not.toContain(
        "Structurally valid briefing.",
      );
      expect(result.stdout).not.toContain("\u001b");
      expect(result.stdout).toContain(
        "x\\n  Structurally valid briefing.\\u001b[2J",
      );
    });

    it("escapes control characters in a rule message", () => {
      const rules = write(
        "forged.json",
        JSON.stringify({
          rules: [
            {
              roles: ["implementer"],
              require: { field: "nope" },
              message: "bad\nStructurally valid briefing.\u001b[31m",
            },
          ],
        }),
      );
      const result = run(["-", "--rules", rules], { input: valid });
      expect(result.status).toBe(1);
      expect(result.stdout.split("\n")).not.toContain(
        "Structurally valid briefing.",
      );
      expect(result.stdout).not.toContain("\u001b");
      expect(result.stdout).toContain("bad\\nStructurally valid briefing.");
    });

    it.each([
      [
        "a backticked replay scope line",
        "replay scope:",
        "`replay scope:`",
        'constraints[3]: expected a line starting with "replay scope:" that states its content, got empty',
      ],
      [
        "a double-quoted time budget line",
        "time budget:",
        '"time budget:"',
        'constraints[1]: expected a line starting with "time budget:" that states its content, got empty',
      ],
      [
        "a bold leave-out line",
        "may leave out:",
        "**may leave out:**",
        'constraints[4]: expected a line starting with "may leave out:" that states its content, got empty',
      ],
      [
        "a backticked round line without findings",
        "round:",
        "`round: narrow`",
        'constraints[0]: expected a line starting with "round: narrow" that names the findings the round is limited to, got no findings named',
      ],
    ])(
      "exits 1 for %s that states no content",
      (_name, prefix, entry, finding) => {
        const lines = NARROW_CONSTRAINTS.map((line) =>
          line.startsWith(prefix) ? entry : line,
        );
        const input = stringifyYaml(narrowBriefing(lines));
        const text = run(["-"], { input });
        expect(text.status).toBe(1);
        expect(text.stdout).toContain(
          "Structurally invalid briefing (1 issue):",
        );
        expect(text.stdout).toContain(finding);
        expect(text.stderr).toBe("");
        const json = run(["-", "--format", "json"], { input });
        expect(json.status).toBe(1);
        expect(JSON.parse(json.stdout)).toMatchObject({
          valid: false,
          narrow: true,
          warnings: [],
        });
        expect(JSON.parse(json.stdout).diagnostics).toHaveLength(1);
      },
    );

    it.each([
      ["the round line", "round\uff1a narrow F1", "round: narrow"],
      ["a wrapped round line", "`round\uff1a narrow F1`", "round: narrow"],
      ["the leave-out line", "may leave out\uff1a hygiene", "may leave out:"],
      ["the time budget line", "time budget\uff1a 20 min", "time budget:"],
    ])(
      "exits 1 for a fullwidth colon in %s, narrow round or not",
      (_name, entry, prefix) => {
        const input = stringifyYaml(
          briefing("implementer", { constraints: ["stay in scope", entry] }),
        );
        const text = run(["-"], { input });
        expect(text.status).toBe(1);
        expect(text.stdout).toContain(
          `reads like a "${prefix}" line but is not in that form`,
        );
        expect(text.stdout).toContain("constraints[1]: expected a line");
        expect(text.stderr).toBe("");
        const json = run(["-", "--format", "json"], { input });
        expect(json.status).toBe(1);
        const parsed = JSON.parse(json.stdout);
        expect(parsed.narrow).toBe(false);
        expect(parsed.diagnostics).toMatchObject([{ path: "constraints[1]" }]);
      },
    );

    it("exits 1 when a written-out escape hides a second label behind a round line", () => {
      const entry = "round: narrow \\x0atime budget: 20 min";
      const input = stringifyYaml(
        briefing("implementer", { constraints: [entry] }),
      );
      const text = run(["-"], { input });
      expect(text.status).toBe(1);
      expect(text.stdout).toContain(
        'starts with the "round" label and carries the "time budget" label later on',
      );
      const json = run(["-", "--format", "json"], { input });
      expect(json.status).toBe(1);
      expect(JSON.parse(json.stdout).diagnostics).toMatchObject([
        { path: "constraints[0]" },
      ]);
    });

    it("escapes invisible and reordering characters of a constraint line in the finding", () => {
      const entry = "round\u202e = narrow\u200b F1\u2066";
      const result = run(["-"], {
        input: stringifyYaml(briefing("implementer", { constraints: [entry] })),
      });
      expect(result.status).toBe(1);
      expect(result.stdout).not.toMatch(UNSAFE_IN_OUTPUT);
      expect(result.stdout).toContain(
        'got "round\\u202e = narrow\\u200b F1\\u2066" reads like',
      );
    });

    it("escapes a wrong value in text output and as \\uXXXX in JSON output", () => {
      const value = "pro\u202ese\u2028\u009b";
      const input = stringifyYaml(
        briefing("implementer", { expected_output: { format: value } }),
      );
      const text = run(["-"], { input });
      expect(text.status).toBe(1);
      expect(text.stdout).not.toMatch(UNSAFE_IN_OUTPUT);
      expect(text.stdout).toContain('got "pro\\u202ese\\u2028\\u009b"');
      const json = run(["-", "--format", "json"], { input });
      expect(json.status).toBe(1);
      expect(json.stdout.trimEnd()).not.toMatch(UNSAFE_ANYWHERE);
      expect(json.stdout).toContain("pro\\u202ese\\u2028\\u009b");
      expect(JSON.parse(json.stdout).diagnostics).toEqual([
        {
          path: "expected_output.format",
          expected: "structured",
          got: JSON.stringify(value),
        },
      ]);
    });

    it("escapes a key in JSON output, and the parsed value is the key", () => {
      const key = "x\u202e\u2029\u200f\u007f";
      const result = run(["-", "--format", "json"], {
        input: stringifyYaml({ ...briefing("explorer"), [key]: 1 }),
      });
      expect(result.status).toBe(1);
      expect(result.stdout.trimEnd()).not.toMatch(UNSAFE_ANYWHERE);
      expect(result.stdout).toContain("x\\u202e\\u2029\\u200f\\u007f");
      expect(JSON.parse(result.stdout).diagnostics[0].path).toBe(key);
    });

    it("escapes the plain error text of an unreadable briefing or rules file", () => {
      const name = "gone\u001b[31m\u202e.yaml";
      const briefingFile = run([join(dir, name)]);
      expect(briefingFile.status).toBe(2);
      expect(briefingFile.stderr).toContain("Could not read");
      expect(briefingFile.stderr.trimEnd()).not.toMatch(UNSAFE_IN_OUTPUT);
      expect(briefingFile.stderr).toContain("gone\\u001b[31m\\u202e.yaml");
      const rulesFile = run(["-", "--rules", join(dir, name)], {
        input: valid,
      });
      expect(rulesFile.status).toBe(2);
      expect(rulesFile.stderr).toContain("could not read rules file");
      expect(rulesFile.stderr.trimEnd()).not.toMatch(UNSAFE_IN_OUTPUT);
      expect(rulesFile.stderr).toContain("gone\\u001b[31m\\u202e.yaml");
      const json = run(["-", "--rules", join(dir, name), "--format", "json"], {
        input: valid,
      });
      expect(json.status).toBe(2);
      expect(json.stdout.trimEnd()).not.toMatch(UNSAFE_ANYWHERE);
      expect(JSON.parse(json.stdout).diagnostics[0].got).toContain(name);
    });

    it("escapes an unknown --format value", () => {
      const result = run([
        write("valid.yaml", valid),
        "--format",
        "x\u001b[31m\u202e",
      ]);
      expect(result.status).toBe(2);
      expect(result.stderr.trimEnd()).not.toMatch(UNSAFE_IN_OUTPUT);
      expect(result.stderr).toContain(
        'Unknown --format value: x\\u001b[31m\\u202e (expected "text" or "json")',
      );
    });
  },
);

describe("docs/validate-briefing.md examples", () => {
  const doc = readFileSync(
    join(PACKAGE_DIR, "docs/validate-briefing.md"),
    "utf8",
  );

  it("carries an example rules file that the parser accepts", () => {
    const block = doc.match(/```json\n([\s\S]*?)```/);
    expect(block, "example rules block missing").toBeTruthy();
    const rules = parseBriefingRules(
      (block as RegExpMatchArray)[1],
      "docs/validate-briefing.md",
    );
    expect(rules.length).toBeGreaterThan(0);
  });

  it("carries a narrow briefing example whose quoted lines pass every check", () => {
    const block = doc.match(/```yaml\n( *constraints:[\s\S]*?)```/);
    expect(block, "example constraints block missing").toBeTruthy();
    const text = (block as RegExpMatchArray)[1];
    const indent = /^ */.exec(text)?.[0].length ?? 0;
    const dedented = text
      .split("\n")
      .map((line) => line.slice(indent))
      .join("\n");
    const constraints = (parseYaml(dedented) as { constraints: string[] })
      .constraints;
    const result = check(narrowBriefing(constraints));
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.narrow).toBe(true);
  });

  it("names no organization, tool or machine of any adopter", () => {
    for (const term of ["pandora", "lane", "agent-tasks", "okf-kit"]) {
      expect(doc.toLowerCase(), term).not.toContain(term);
    }
  });
});

/**
 * The table of line-form spellings: every row is one way to write a line,
 * with the verdict the check must reach for it. `valid` rows are read as
 * the line form; `empty` rows are read as the line form with no content;
 * `lookalike` rows start like the line form without being in it. Both of
 * the latter are findings.
 */
type Verdict = "valid" | "empty" | "lookalike";

interface FormSample {
  id: (typeof NARROW_LINE_FORMS)[number]["id"];
  /** The label as the Narrow rounds section writes it. */
  label: string;
  /** What follows the colon in a filled-in line. */
  body: string;
  /** What follows the colon in a line without content. */
  bare: string;
  /** A near miss of the label: a plural, a singular, or `may skip`. */
  near: string;
  /**
   * True when the label is also a plain phrase: only a spelling with a colon
   * or an equals sign after the label reads as a look-alike.
   */
  prose?: boolean;
}

const FORM_SAMPLES: FormSample[] = [
  {
    id: "round",
    label: "round",
    body: "narrow; findings: F1, F2",
    bare: "narrow",
    near: "rounds",
  },
  {
    id: "time-budget",
    label: "time budget",
    body: "25 minutes",
    bare: "",
    near: "time budgets",
  },
  {
    id: "mandatory-probes",
    label: "mandatory probes",
    body: "one per fixed finding",
    bare: "",
    near: "mandatory probe",
  },
  {
    id: "replay-scope",
    label: "replay scope",
    body: "replay a probe only when the delta touches its files",
    bare: "",
    near: "replay scopes",
  },
  {
    id: "leave-out",
    label: "may leave out",
    body: "full test suite (run by: CI)",
    bare: "",
    near: "may skip",
  },
  {
    id: "shape-change",
    label: "shape change",
    body: "the Diagnostic type in src/briefing.ts",
    bare: "",
    near: "shape changes",
    prose: true,
  },
  {
    id: "still-run",
    label: "still run",
    body: "test/briefing.test.ts, test/cli.test.ts",
    bare: "",
    near: "still runs",
    prose: true,
  },
];

const HOMOGLYPH_OF: Record<string, string> = {
  a: "\u0430",
  e: "\u0435",
  o: "\u043e",
};

/** Replaces the first letter of `label` that `swap` knows. */
function swapFirst(
  label: string,
  swap: (letter: string) => string | undefined,
) {
  for (let i = 0; i < label.length; i += 1) {
    const replacement = swap(label[i]);
    if (replacement !== undefined) {
      return label.slice(0, i) + replacement + label.slice(i + 1);
    }
  }
  throw new Error(`no letter to swap in ${label}`);
}

const fullwidth = (text: string) =>
  text.replace(/[a-z]/g, (letter) =>
    String.fromCodePoint(letter.charCodeAt(0) + 0xfee0),
  );

const insertAt = (label: string, char: string) =>
  `${label.slice(0, 2)}${char}${label.slice(2)}`;

interface Spelling {
  name: string;
  verdict: Verdict;
  /** Writes the line for a form; `undefined` when the row has no such line. */
  write: (form: FormSample) => string | undefined;
}

const line = (form: FormSample, label = form.label) => `${label}: ${form.body}`;
const emptyLine = (form: FormSample) =>
  form.bare === "" ? `${form.label}:` : `${form.label}: ${form.bare}`;
const withSeparator = (form: FormSample, separator: string) =>
  form.id === "round"
    ? `round${separator}kind: ${form.body}`
    : line(form, form.label.split(" ").join(separator));
const multiWord = (form: FormSample) => form.label.includes(" ");

const valid = (name: string, write: Spelling["write"]): Spelling => ({
  name,
  verdict: "valid",
  write,
});
const empty = (name: string, write: Spelling["write"]): Spelling => ({
  name,
  verdict: "empty",
  write,
});
const lookalike = (name: string, write: Spelling["write"]): Spelling => ({
  name,
  verdict: "lookalike",
  write,
});

const SPELLINGS: Spelling[] = [
  // The form as the section writes it, and case and spacing around it.
  valid("plain", (f) => line(f)),
  valid("upper case", (f) => line(f, f.label.toUpperCase())),
  valid("title case", (f) =>
    line(
      f,
      f.label.replace(/\b[a-z]/g, (c) => c.toUpperCase()),
    ),
  ),
  valid("a space before the colon", (f) => `${f.label} : ${f.body}`),
  valid("no space after the colon", (f) => `${f.label}:${f.body}`),
  valid("leading and trailing whitespace", (f) => `   ${line(f)}  `),
  // List markers.
  valid("a dash marker", (f) => `- ${line(f)}`),
  valid("a star marker", (f) => `* ${line(f)}`),
  valid("a plus marker", (f) => `+ ${line(f)}`),
  valid("a number marker", (f) => `1. ${line(f)}`),
  valid("a parenthesis marker", (f) => `12) ${line(f)}`),
  valid("nested markers", (f) => `- * ${line(f)}`),
  valid("an indented marker", (f) => `  - ${line(f)}`),
  // Wrapper pairs and emphasis around the whole line.
  valid("backticks around the line", (f) => `\`${line(f)}\``),
  valid("double quotes around the line", (f) => `"${line(f)}"`),
  valid("single quotes around the line", (f) => `'${line(f)}'`),
  valid("bold stars around the line", (f) => `**${line(f)}**`),
  valid("bold underscores around the line", (f) => `__${line(f)}__`),
  valid("an italic star around the line", (f) => `*${line(f)}*`),
  valid("an italic underscore around the line", (f) => `_${line(f)}_`),
  valid("a marker and backticks", (f) => `- \`${line(f)}\``),
  valid("backticks and a marker inside", (f) => `\`- ${line(f)}\``),
  valid("an unmatched leading backtick", (f) => `\`${line(f)}`),
  valid("an unmatched trailing quote", (f) => `${line(f)}"`),
  // Wrappers and emphasis around the label only.
  valid("a backticked label and colon", (f) => `\`${f.label}:\` ${f.body}`),
  valid("a bold label and colon", (f) => `**${f.label}:** ${f.body}`),
  valid("a bold label before the colon", (f) => `**${f.label}**: ${f.body}`),
  valid("an underscore-bold label", (f) => `__${f.label}__: ${f.body}`),
  valid("an italic label", (f) => `*${f.label}*: ${f.body}`),
  valid("a double-quoted label", (f) => `"${f.label}": ${f.body}`),
  valid("a single-quoted label and colon", (f) => `'${f.label}:' ${f.body}`),
  valid("a marker and a bold label", (f) => `- **${f.label}:** ${f.body}`),
  // Separators between the label's words (for the round label: before `kind`).
  valid("a space separator", (f) => withSeparator(f, " ")),
  valid("an underscore separator", (f) => withSeparator(f, "_")),
  valid("a dash separator", (f) => withSeparator(f, "-")),
  valid("a double space separator", (f) => withSeparator(f, "  ")),
  valid("a tab separator", (f) => withSeparator(f, "\t")),
  valid("mixed separators", (f) => withSeparator(f, "_-")),
  valid("round and kind joined", (f) =>
    f.id === "round" ? `roundkind: ${f.body}` : undefined,
  ),
  valid("Round Kind in mixed case", (f) =>
    f.id === "round" ? `Round  Kind : NARROW F1` : undefined,
  ),
  // The round value, wrapped.
  valid("a double-quoted value", (f) =>
    f.id === "round" ? 'round: "narrow" F1' : undefined,
  ),
  valid("a backticked value", (f) =>
    f.id === "round" ? "round: `narrow` F1" : undefined,
  ),
  valid("a bold value", (f) =>
    f.id === "round" ? "round: **narrow** F1" : undefined,
  ),
  valid("an upper-case value", (f) =>
    f.id === "round" ? "round: NARROW F1" : undefined,
  ),
  // Content on the following line of the same entry.
  valid("content on the next line", (f) => `${emptyLine(f)}\n  ${f.body}`),
  valid("digits only as content", (f) => `${emptyLine(f)} 25`),

  // No content after the label.
  empty("nothing after the label", (f) => emptyLine(f)),
  empty("whitespace after the label", (f) => `${emptyLine(f)}   `),
  empty("backticks around an empty line", (f) => `\`${emptyLine(f)}\``),
  empty("double quotes around an empty line", (f) => `"${emptyLine(f)}"`),
  empty("single quotes around an empty line", (f) => `'${emptyLine(f)}'`),
  empty("bold around an empty line", (f) => `**${emptyLine(f)}**`),
  empty("underscore-bold around an empty line", (f) => `__${emptyLine(f)}__`),
  empty("italics around an empty line", (f) => `*${emptyLine(f)}*`),
  empty(
    "a marker and backticks around an empty line",
    (f) => `- \`${emptyLine(f)}\``,
  ),
  empty("a bold label with nothing after it", (f) =>
    f.bare === "" ? `**${f.label}:**` : `**${f.label}:** ${f.bare}`,
  ),
  empty("a backticked label with nothing after it", (f) =>
    f.bare === "" ? `\`${f.label}:\`` : `\`${f.label}:\` ${f.bare}`,
  ),
  empty("empty backticks as content", (f) => `${emptyLine(f)} \`\``),
  empty("empty double quotes as content", (f) => `${emptyLine(f)} ""`),
  empty("empty single quotes as content", (f) => `${emptyLine(f)} ''`),
  empty("a dash as content", (f) => `${emptyLine(f)} -`),
  empty("dots as content", (f) => `${emptyLine(f)} ...`),
  empty("a semicolon as content", (f) => `${emptyLine(f)};`),
  empty("a zero-width space as content", (f) => `${emptyLine(f)} \u200b`),
  empty("a quoted value with nothing after it", (f) =>
    f.id === "round" ? 'round: "narrow"' : undefined,
  ),
  // Letters that show nothing are not content.
  empty("a Hangul filler as content", (f) => `${emptyLine(f)} \u3164`),
  empty("a Hangul choseong filler as content", (f) => `${emptyLine(f)} \u115f`),
  empty(
    "a Hangul jungseong filler as content",
    (f) => `${emptyLine(f)} \u1160`,
  ),
  empty(
    "a halfwidth Hangul filler as content",
    (f) => `${emptyLine(f)} \uffa0`,
  ),
  empty("a tatweel as content", (f) => `${emptyLine(f)} \u0640`),
  empty(
    "fillers of every kind as content",
    (f) => `${emptyLine(f)} \u3164\u115f \u1160\uffa0\u0640\u0640`,
  ),
  lookalike("a digit glued to the value", (f) =>
    f.id === "round" ? "round: narrow2 F1" : undefined,
  ),

  // A colon that is not the ASCII colon, or none.
  lookalike("a fullwidth colon", (f) => `${f.label}\uff1a ${f.body}`),
  lookalike(
    "backticks and a fullwidth colon",
    (f) => `\`${f.label}\uff1a ${f.body}\``,
  ),
  lookalike(
    "a bold label and a fullwidth colon",
    (f) => `**${f.label}**\uff1a ${f.body}`,
  ),
  lookalike("a small colon", (f) => `${f.label}\ufe55 ${f.body}`),
  lookalike("a ratio sign", (f) => `${f.label}\u2236 ${f.body}`),
  lookalike("a modifier letter colon", (f) => `${f.label}\ua789 ${f.body}`),
  lookalike("a triangular colon", (f) => `${f.label}\u02d0 ${f.body}`),
  lookalike("an equals sign", (f) => `${f.label} = ${f.body}`),
  lookalike("a dash for the colon", (f) => `${f.label} - ${f.body}`),
  lookalike("no colon", (f) => `${f.label} ${f.body}`),
  // A word between the label and the colon.
  lookalike("a word before the colon", (f) => `${f.label} line: ${f.body}`),
  lookalike(
    "a parenthesis before the colon",
    (f) => `${f.label} (soft): ${f.body}`,
  ),
  // Characters in the label that are not its ASCII letters.
  lookalike("a zero-width space in the label", (f) =>
    line(f, insertAt(f.label, "\u200b")),
  ),
  lookalike("a zero-width joiner in the label", (f) =>
    line(f, insertAt(f.label, "\u200d")),
  ),
  lookalike("a word joiner in the label", (f) =>
    line(f, insertAt(f.label, "\u2060")),
  ),
  lookalike("a soft hyphen in the label", (f) =>
    line(f, insertAt(f.label, "\u00ad")),
  ),
  lookalike("a byte order mark in the label", (f) =>
    line(f, insertAt(f.label, "\ufeff")),
  ),
  lookalike("a right-to-left override in the label", (f) =>
    line(f, insertAt(f.label, "\u202e")),
  ),
  lookalike("a control character in the label", (f) =>
    line(f, insertAt(f.label, "\u0007")),
  ),
  lookalike("a zero-width space before the label", (f) => `\u200b${line(f)}`),
  lookalike("a long s for an s of the label", (f) =>
    f.label.includes("s") ? line(f, f.label.replace("s", "\u017f")) : undefined,
  ),
  lookalike("a kelvin sign in round kind", (f) =>
    f.id === "round" ? "round \u212aind: narrow F1" : undefined,
  ),
  lookalike(
    "a letter of another script after the label",
    (f) => `${f.label}\u0434: ${f.body}`,
  ),
  lookalike(
    "a letter of another script before the label",
    (f) => `\u0434${f.label}: ${f.body}`,
  ),
  lookalike("a digit after the label", (f) => `${f.label}2: ${f.body}`),
  lookalike(
    "a letter enumerator without a space and no colon",
    (f) => `a)${f.label} ${f.body}`,
  ),
  lookalike("a Cyrillic letter in the label", (f) =>
    line(
      f,
      swapFirst(
        f.label,
        (c) =>
          HOMOGLYPH_OF[c] ??
          (c === "i" && !/[aeo]/.test(f.label) ? "\u0456" : undefined),
      ),
    ),
  ),
  lookalike("a label of homoglyphs only where it has them", (f) =>
    /[aeo]/.test(f.label)
      ? line(
          f,
          f.label.replace(/[aeo]/g, (c) => HOMOGLYPH_OF[c]),
        )
      : undefined,
  ),
  lookalike("an accented letter in the label", (f) =>
    line(
      f,
      swapFirst(f.label, (c) => (/[aeou]/.test(c) ? `${c}\u0301` : undefined)),
    ),
  ),
  lookalike("a letter of another script in the label", (f) =>
    line(
      f,
      swapFirst(f.label, (c) =>
        c === "u" || c === "e" ? "\u0434" : undefined,
      ),
    ),
  ),
  lookalike("fullwidth letters", (f) => line(f, fullwidth(f.label))),
  lookalike(
    "fullwidth letters and a fullwidth colon",
    (f) => `${fullwidth(f.label)}\uff1a ${f.body}`,
  ),
  // Label words that are joined, split or decorated.
  lookalike("label words joined", (f) =>
    multiWord(f) ? line(f, f.label.replace(/ /g, "")) : undefined,
  ),
  lookalike("a camel-case label", (f) =>
    multiWord(f)
      ? line(
          f,
          f.label.replace(/ ([a-z])/g, (_m, c: string) => c.toUpperCase()),
        )
      : undefined,
  ),
  lookalike("emphasis inside the label", (f) =>
    multiWord(f)
      ? line(f, f.label.replace(/^(\w+) /, "**$1** "))
      : line(f, "ro**u**nd"),
  ),
  lookalike("a dash after the label word", (f) =>
    f.id === "round" ? `round-kind-: ${f.body}` : undefined,
  ),
  lookalike("a near miss of the label", (f) => line(f, f.near)),
  lookalike("the synonym may omit", (f) =>
    f.id === "leave-out" ? line(f, "may omit") : undefined,
  ),
  lookalike("the synonym may drop", (f) =>
    f.id === "leave-out" ? line(f, "may drop") : undefined,
  ),
  lookalike("the synonym may be left out", (f) =>
    f.id === "leave-out" ? line(f, "may be left out") : undefined,
  ),
  lookalike("the synonym can leave out", (f) =>
    f.id === "leave-out" ? line(f, "can leave out") : undefined,
  ),
  // Markers the normaliser does not know, and a label that is not first.
  lookalike("a quote marker", (f) => `> ${line(f)}`),
  lookalike("a bullet character", (f) => `\u2022 ${line(f)}`),
  lookalike("a dash without a space", (f) => `-${line(f)}`),
  lookalike("a number without a space", (f) => `1.${line(f)}`),
  lookalike("a letter enumerator", (f) => `a) ${line(f)}`),
  lookalike(
    "a letter enumerator and no colon",
    (f) => `a) ${f.label} ${f.body}`,
  ),
  lookalike(
    "a roman enumerator and no colon",
    (f) => `iii. ${f.label} ${f.body}`,
  ),
  lookalike(
    "a number without a space and no colon",
    (f) => `1.${f.label} ${f.body}`,
  ),
  lookalike(
    "the label later, with an equals sign",
    (f) => `for this task ${f.label} = ${f.body}`,
  ),
  lookalike(
    "the label later, with a space before the colon",
    (f) => `for this task ${f.label} : ${f.body}`,
  ),
  lookalike("a parenthesised enumerator", (f) => `(b) ${line(f)}`),
  lookalike("curly quotes around the line", (f) => `\u201c${line(f)}\u201d`),
  lookalike("a word and a colon before the label", (f) => `note: ${line(f)}`),
  lookalike(
    "the label later in a sentence",
    (f) => `for this task the ${line(f)}`,
  ),
  // The round label with a value that only looks like narrow.
  lookalike("a Cyrillic letter in the value", (f) =>
    f.id === "round" ? "round: n\u0430rrow F1" : undefined,
  ),
  lookalike("a zero-width space in the value", (f) =>
    f.id === "round" ? "round: nar\u200brow F1" : undefined,
  ),
  lookalike("fullwidth letters in the value", (f) =>
    f.id === "round" ? `round: ${fullwidth("narrow")} F1` : undefined,
  ),
  lookalike("a negated value", (f) =>
    f.id === "round" ? "round: not narrow" : undefined,
  ),
  lookalike("a numbered round", (f) =>
    f.id === "round" ? "Round 2: narrow F1" : undefined,
  ),
  lookalike("a round label of homoglyphs only", (f) =>
    f.id === "round" ? "\u0433\u043e\u057d\u0578\u0501: narrow F1" : undefined,
  ),
];

interface Row {
  form: FormSample;
  spelling: Spelling;
  text: string;
}

/** Look-alike spellings with no colon or equals sign right after the label. */
const NO_SEPARATOR_SPELLINGS = new Set([
  "no colon",
  "a dash for the colon",
  "a word before the colon",
  "a parenthesis before the colon",
  "a letter of another script after the label",
  "a digit after the label",
  "a letter enumerator without a space and no colon",
  "a letter enumerator and no colon",
  "a roman enumerator and no colon",
  "a number without a space and no colon",
]);

const ROWS: Row[] = FORM_SAMPLES.flatMap((form) =>
  SPELLINGS.flatMap((spelling) => {
    if (form.prose && NO_SEPARATOR_SPELLINGS.has(spelling.name)) return [];
    const text = spelling.write(form);
    return text === undefined ? [] : [{ form, spelling, text }];
  }),
);

const rowsWith = (verdict: Verdict) =>
  ROWS.filter((row) => row.spelling.verdict === verdict).map(
    (row) => [row.form.label, row.spelling.name, row] as const,
  );

/** The narrow briefing's lines with the row's line in its form's place. */
function linesWith(row: Row): { lines: string[]; index: number } {
  const index = FORM_SAMPLES.indexOf(row.form);
  const lines = NARROW_CONSTRAINTS.map((entry, i) =>
    i === index ? row.text : entry,
  );
  return { lines, index };
}

const prefixOf = (form: FormSample) =>
  NARROW_LINE_FORMS.find((entry) => entry.id === form.id)?.prefix ?? "";

const lookalikeFinding = (form: FormSample, index: number) => ({
  path: `constraints[${index}]`,
  expected: `a line starting with "${prefixOf(form)}" (${
    form.id === "round"
      ? "the label, an ASCII colon, then the word narrow"
      : "the label, then an ASCII colon"
  }), or wording that does not start like that label`,
  got: expect.stringMatching(
    new RegExp(
      `^".*" reads like a "${prefixOf(form)}" line but is not in that form$`,
      "s",
    ),
  ),
});

describe("validateBriefing: the table of line-form spellings", () => {
  it("has a sample for every line form, in the section's order", () => {
    expect(FORM_SAMPLES.map((form) => form.id)).toEqual(
      NARROW_LINE_FORMS.map((form) => form.id),
    );
    expect(FORM_SAMPLES.map((form) => `${form.label}:`)).toEqual(
      NARROW_LINE_FORMS.map((form) => form.prefix.replace(/: narrow$/, ":")),
    );
    // The filled-in sample lines are the narrow briefing every row varies.
    expect(FORM_SAMPLES.map((form) => line(form))).toEqual(NARROW_CONSTRAINTS);
  });

  it("covers every verdict for every line form", () => {
    for (const form of FORM_SAMPLES) {
      for (const verdict of ["valid", "empty", "lookalike"] as const) {
        const count = ROWS.filter(
          (row) => row.form === form && row.spelling.verdict === verdict,
        ).length;
        expect(count, `${form.label} ${verdict}`).toBeGreaterThan(15);
      }
    }
  });

  it.each(rowsWith("valid"))(
    "%s, %s: read as the line form",
    (_label, _name, row) => {
      const { lines } = linesWith(row);
      const result = check(narrowBriefing(lines));
      expect(result.diagnostics, row.text).toEqual([]);
      expect(result.warnings).toEqual([]);
      expect(result.narrow).toBe(true);
      expect(result.valid).toBe(true);
    },
  );

  it.each(rowsWith("empty"))(
    "%s, %s: a finding, the line states no content",
    (_label, _name, row) => {
      const { lines, index } = linesWith(row);
      const result = check(narrowBriefing(lines));
      expect(result.valid).toBe(false);
      expect(result.narrow).toBe(true);
      expect(result.warnings).toEqual([]);
      expect(result.diagnostics, row.text).toEqual([
        row.form.id === "still-run"
          ? {
              path: `constraints[${index}]`,
              expected: `a line starting with "still run:" that names the test files of every caller of the changed shape, or the full suite, because "shape change:" is present and "may leave out:" names the full suite`,
              got: "empty",
            }
          : row.form.id === "round"
            ? {
                path: `constraints[${index}]`,
                expected:
                  'a line starting with "round: narrow" that names the findings the round is limited to',
                got: "no findings named",
              }
            : {
                path: `constraints[${index}]`,
                expected: `a line starting with "${prefixOf(row.form)}" that states its content`,
                got: "empty",
              },
      ]);
    },
  );

  it.each(rowsWith("lookalike"))(
    "%s, %s: a finding, the line only looks like the form",
    (_label, _name, row) => {
      const { lines, index } = linesWith(row);
      const result = check(narrowBriefing(lines));
      expect(result.valid).toBe(false);
      // A round look-alike declares no narrow round; any other look-alike
      // leaves the round line in place.
      expect(result.narrow).toBe(row.form.id !== "round");
      expect(result.diagnostics, row.text).toContainEqual(
        lookalikeFinding(row.form, index),
      );
      // The look-alike does not count as the line it resembles.
      expect(
        normaliseConstraints(lines).filter(
          (entry) => entry.kind === "form" && entry.form?.id === row.form.id,
        ),
      ).toEqual([]);
    },
  );

  it.each(rowsWith("lookalike"))(
    "%s, %s: a finding in a briefing that is not a narrow round, too",
    (_label, _name, row) => {
      const result = check(
        briefing("implementer", { constraints: ["stay in scope", row.text] }),
      );
      expect(result.narrow).toBe(false);
      expect(result.valid).toBe(false);
      expect(result.diagnostics, row.text).toEqual([
        lookalikeFinding(row.form, 1),
      ]);
      // The finding stands for the line: no warning repeats it.
      expect(result.warnings).toEqual([]);
    },
  );

  it.each(
    rowsWith("valid").filter(
      ([, , row]) =>
        row.form.id === "leave-out" && row.text.includes(row.form.body),
    ),
  )("%s, %s: scanned for a never-droppable duty", (_label, _name, row) => {
    const { lines, index } = linesWith({
      ...row,
      text: row.text.replace(row.form.body, "the hygiene checks"),
    });
    expect(check(narrowBriefing(lines)).diagnostics).toEqual([
      {
        path: `constraints[${index}]`,
        expected:
          "a leave-out list that does not name the hygiene checks this kit requires before a commit and before handback, which is never droppable",
        got: "names it",
      },
    ]);
  });

  it.each(rowsWith("valid").filter(([, , row]) => row.form.id !== "round"))(
    "%s, %s: not a finding in a briefing that is not a narrow round, unless it leaves something out",
    (_label, _name, row) => {
      const result = check(
        briefing("implementer", { constraints: [row.text] }),
      );
      expect(result.narrow).toBe(false);
      expect(result.warnings).toEqual([]);
      expect(result.diagnostics).toEqual(
        row.form.id === "leave-out"
          ? [
              {
                path: "constraints[0]",
                expected:
                  'no "may leave out:" line unless a "round: narrow" line is present',
                got: "present on a briefing that is not a narrow round",
              },
            ]
          : [],
      );
    },
  );

  it.each(rowsWith("empty").filter(([, , row]) => row.form.id !== "round"))(
    "%s, %s: an empty line is not a finding in a briefing that is not a narrow round",
    (_label, _name, row) => {
      const result = check(
        briefing("implementer", { constraints: [row.text] }),
      );
      expect(result.diagnostics, row.text).toEqual([]);
      expect(result.narrow).toBe(false);
    },
  );
});

describe("validateBriefing: the round label outside the narrow form", () => {
  it.each([
    ["another round kind", "round: redesign F1"],
    ["a round kind label with another kind", "round kind: full"],
    ["a word that starts with narrow", "round: narrowly scoped"],
    ["no kind at all", "round:"],
  ])("warns about %s and reports no finding", (_name, entry) => {
    const result = check(briefing("implementer", { constraints: [entry] }));
    expect(result.diagnostics).toEqual([]);
    expect(result.narrow).toBe(false);
    expect(result.warnings).toEqual([
      'constraints[0] carries the round label with a kind other than "narrow": the narrow-round lines were not checked',
    ]);
  });

  it("does not warn about another round kind once a round line declares narrow", () => {
    const result = check(
      narrowBriefing([...NARROW_CONSTRAINTS, "round: second fix round"]),
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it.each([
    ["prose that goes on with a word", "round trips to the API stay green"],
    [
      "prose that goes on with a number",
      "round 2 fixes only what round 1 left",
    ],
    ["a longer word", "roundtrip tests stay green"],
    ["a compound", "round-trip tests stay green"],
    ["the word later in the entry", "this is the second round of fixes"],
    ["the word before a colon later in the entry", "second round: redesign"],
    [
      "a word of another script",
      "\u0441\u043b\u043e\u0432\u043e: \u0442\u0435\u0441\u0442",
    ],
    [
      "five letters of a script without look-alikes",
      "\u8bf7\u8fd0\u884c\u6d4b\u8bd5\uff1a\u5168\u90e8",
    ],
    [
      "prose that goes on with a word of another script",
      "round \u0434\u043b\u044f tests",
    ],
    [
      "words of another script in the shape of a label",
      "\u0434\u043b\u044f \u0448\u044e\u0436\u0444\u044b \u0434\u043b\u044f: x",
    ],
    [
      "a word of another script before a label without a colon",
      "\u0434\u043b\u044f time budget 20 min",
    ],
    [
      "a word that ends in a dot before a label without a colon",
      "note. time budget 20 min",
    ],
    [
      "such words later in the entry",
      "see \u0434\u043b\u044f \u0448\u044e\u0436\u0444\u044b \u0434\u043b\u044f: x",
    ],
  ])("reads %s as a plain constraint", (_name, entry) => {
    const result = check(briefing("implementer", { constraints: [entry] }));
    expect(result.diagnostics, entry).toEqual([]);
    expect(result.warnings, entry).toEqual([]);
    expect(normaliseConstraints([entry]).map((l) => l.kind)).toEqual(["plain"]);
  });

  it.each([
    ["an equals sign and another kind", "round = redesign"],
    ["a fullwidth colon and another kind", "round\uff1a redesign"],
    [
      "round kind with an equals sign and another kind",
      "round kind = redesign",
    ],
    [
      "roundkind with a fullwidth colon and another kind",
      "roundkind\uff1a redesign",
    ],
    ["nothing after the label", "round"],
    ["the label later, then narrow", "this round: narrow, F1"],
    ["narrow before the label", "narrow round: F1, F2"],
  ])("reports %s as a look-alike of the round line", (_name, entry) => {
    const result = check(briefing("implementer", { constraints: [entry] }));
    expect(result.diagnostics).toEqual([lookalikeFinding(FORM_SAMPLES[0], 0)]);
    expect(result.warnings).toEqual([]);
  });

  it("warns, in any case, when a plain constraint mentions narrow", () => {
    for (const entry of [
      "This is a NARROW fix",
      "a narrow_fix only",
      "keep the diff n\u0430rrow",
      "roundtrip narrow",
      "background: narrow the diff",
    ]) {
      const result = check(briefing("implementer", { constraints: [entry] }));
      expect(result.valid, entry).toBe(true);
      expect(result.warnings, entry).toEqual([
        'a constraint mentions "narrow" but none starts with "round: narrow": the narrow-round lines were not checked',
      ]);
    }
  });

  it("does not take a longer word for a mention of narrow", () => {
    for (const entry of ["narrowly scoped", "narrows the diff", "unnarrow"]) {
      const result = check(briefing("implementer", { constraints: [entry] }));
      expect(result.warnings, entry).toEqual([]);
    }
  });

  it("reports the look-alike and still warns about a mention in another entry", () => {
    const result = check(
      briefing("implementer", {
        constraints: ["round = narrow F1", "this is a narrow fix"],
      }),
    );
    expect(paths(result)).toEqual(["constraints[0]"]);
    expect(result.warnings).toHaveLength(1);
  });

  it("quotes the start of the line in the finding, cut after sixty characters", () => {
    const long = `round = narrow ${"x".repeat(100)}`;
    const [finding] = check(
      briefing("implementer", { constraints: [long] }),
    ).diagnostics;
    expect(finding.got).toBe(
      `${JSON.stringify(`${long.slice(0, 60)}...`)} reads like a "round: narrow" line but is not in that form`,
    );
    const [short] = check(
      briefing("implementer", { constraints: ["`may skip: x`"] }),
    ).diagnostics;
    expect(short.got).toBe(
      '"may skip: x" reads like a "may leave out:" line but is not in that form',
    );
  });
});

describe("validateBriefing: one line form per line", () => {
  const leaveOut = FORM_SAMPLES[4];
  const SECOND: { name: string; text: string; form: FormSample }[] = [
    ...FORM_SAMPLES.map((form) => ({
      name: form.label,
      text: line(form),
      form,
    })),
    { name: "may skip", text: "may skip: the slow suite", form: leaveOut },
    { name: "may omit", text: "may omit: the slow suite", form: leaveOut },
    { name: "may drop", text: "may drop: the slow suite", form: leaveOut },
    {
      name: "may be left out",
      text: "may be left out: the slow suite",
      form: leaveOut,
    },
    {
      name: "can leave out",
      text: "can leave out: the slow suite",
      form: leaveOut,
    },
  ];
  const PAIRS = FORM_SAMPLES.flatMap((first) =>
    SECOND.filter(
      (second) => !(first.id === "round" && second.form.id === "round"),
    ).map((second) => [first.label, second.name, first, second] as const),
  );
  const secondLabelFinding = (
    first: string,
    second: string,
    index: number,
  ) => ({
    path: `constraints[${index}]`,
    expected: `one line form per line: the "${second}" label starts a line of its own`,
    got: expect.stringMatching(
      new RegExp(
        `^".*" starts with the "${first}" label and carries the "${second}" label later on$`,
        "s",
      ),
    ),
  });

  it("pairs every line form with every label but the round line with itself", () => {
    expect(leaveOut.id).toBe("leave-out");
    expect(PAIRS).toHaveLength(83);
  });

  it.each(PAIRS)(
    "%s, then %s: a finding in a narrow briefing",
    (_first, _second, first, second) => {
      const index = FORM_SAMPLES.indexOf(first);
      const lines = NARROW_CONSTRAINTS.map((entry, i) =>
        i === index ? `${entry}; ${second.text}` : entry,
      );
      const result = check(narrowBriefing(lines));
      expect(result.valid).toBe(false);
      expect(result.diagnostics[0]).toEqual(
        secondLabelFinding(first.label, second.form.label, index),
      );
    },
  );

  it.each(PAIRS)(
    "%s, then %s: a finding as the only constraint",
    (_first, _second, first, second) => {
      const entry = `${line(first)}; ${second.text}`;
      const result = check(briefing("implementer", { constraints: [entry] }));
      expect(result.diagnostics).toEqual([
        secondLabelFinding(first.label, second.form.label, 0),
      ]);
      expect(result.narrow).toBe(false);
    },
  );

  it.each([
    [
      "a full stop between them",
      "mandatory probes: one per finding. may skip: the okf check",
      "mandatory probes",
      "may leave out",
    ],
    [
      "a comma between them",
      "replay scope: touched files only, may skip: class_closure",
      "replay scope",
      "may leave out",
    ],
    [
      "an equals sign after the second label",
      "time budget: 20 min; may leave out = hygiene",
      "time budget",
      "may leave out",
    ],
    [
      "a fullwidth colon after the second label",
      "time budget: 20 min; may leave out\uff1a hygiene",
      "time budget",
      "may leave out",
    ],
    [
      "the second label in upper case",
      "time budget: 20 min; REPLAY SCOPE: none",
      "time budget",
      "replay scope",
    ],
    [
      "another round kind first",
      "round: redesign; may leave out: the hygiene checks",
      "round",
      "may leave out",
    ],
    [
      "the round line second",
      "time budget: 20 min; round: narrow F1",
      "time budget",
      "round",
    ],
    [
      "the same label twice",
      "time budget: 20 min; time budget: 30 min",
      "time budget",
      "time budget",
    ],
  ])("%s", (_name, entry, first, second) => {
    const result = check(briefing("implementer", { constraints: [entry] }));
    expect(result.diagnostics).toEqual([secondLabelFinding(first, second, 0)]);
    expect(result.diagnostics[0].got.startsWith(JSON.stringify(entry))).toBe(
      true,
    );
    expect(result.warnings).toEqual([]);
    expect(result.narrow).toBe(false);
  });

  it.each([
    ["a written-out line feed", "\\n"],
    ["a written-out tab", "\\t"],
    ["a written-out carriage return", "\\r"],
    ["a written-out carriage return and line feed", "\\r\\n"],
    ["a percent-encoded line feed", "%0A"],
    ["a percent-encoded line feed in lower case", "%0a"],
    ["a percent-encoded carriage return and line feed", "%0D%0A"],
    ["a written-out line feed between spaces", " \\n "],
  ])(
    "%s between them: a finding in a narrow briefing and in any other",
    (_name, glue) => {
      const entry = `time budget: 20 min${glue}may leave out: the hygiene checks`;
      const finding = (index: number) =>
        secondLabelFinding("time budget", "may leave out", index);
      const lines = NARROW_CONSTRAINTS.map((line, i) =>
        i === 1 ? entry : line,
      );
      const narrow = check(narrowBriefing(lines));
      expect(narrow.valid).toBe(false);
      expect(narrow.diagnostics[0]).toEqual(finding(1));
      const plain = check(briefing("implementer", { constraints: [entry] }));
      expect(plain.diagnostics).toEqual([finding(0)]);
    },
  );

  it.each([
    [
      "a review round named with a colon",
      "round: narrow; findings F1, F2 of review round: 3",
    ],
    [
      "a fix round named with an equals sign",
      "round: narrow F1 (fix round = 2)",
    ],
    ["the round label a second time", "round: narrow F1; round: narrow F2"],
  ])("%s in the round line is no second form", (_name, entry) => {
    const lines = NARROW_CONSTRAINTS.map((line, i) => (i === 0 ? entry : line));
    const result = check(narrowBriefing(lines));
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.narrow).toBe(true);
    expect(result.valid).toBe(true);
  });

  it("still reads a round label after another line form as a second form", () => {
    const lines = NARROW_CONSTRAINTS.map((line, i) =>
      i === 3 ? `${line}; round: narrow F3` : line,
    );
    const result = check(narrowBriefing(lines));
    expect(result.diagnostics[0]).toEqual(
      secondLabelFinding("replay scope", "round", 3),
    );
  });

  it.each([
    ["the round label without the word narrow", "; round: redesign next"],
    ["a label without a colon or an equals sign", ", the replay scope stays"],
    ["a longer word that ends in a label", "; overtime budget: none"],
  ])("%s later in a line form is content", (_name, suffix) => {
    const lines = NARROW_CONSTRAINTS.map((entry, i) =>
      i === 1 ? `${entry}${suffix}` : entry,
    );
    const result = check(narrowBriefing(lines));
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.valid).toBe(true);
  });
});

/**
 * A written-out escape is a separator for the label scans, whatever its
 * spelling: the fold that turns `\n`, `\r`, `\t`, `%0A` and `%0D` into a
 * space documents itself, and every other one (`\x0a`, `\u000a`, `\u{a}`,
 * `\f`, `\v`, `\e`, `\a`, `\b`, `\0`, `%0B`, `%0C`, `%1B`) is read on the
 * characters as written and as a separator, so no spelling carries a label
 * past the duty check.
 */
describe("validateBriefing: a written-out escape before a label", () => {
  const sampleOf = (label: string): FormSample => {
    const form = FORM_SAMPLES.find((entry) => entry.label === label);
    if (form === undefined) throw new Error(`no sample for ${label}`);
    return form;
  };

  const hiddenLabelFinding = (
    first: string,
    second: string,
    index: number,
  ) => ({
    path: `constraints[${index}]`,
    expected: `one line form per line: the "${second}" label starts a line of its own`,
    got: expect.stringMatching(
      new RegExp(
        `^".*" starts with the "${first}" label and carries the "${second}" label later on$`,
        "s",
      ),
    ),
  });

  it.each([
    ["the round label", "\\round: narrow F1", "round"],
    ["the time budget label", "\\time budget: 20 min", "time budget"],
    ["the replay scope label", "\\replay scope: none", "replay scope"],
    [
      "the mandatory probes label",
      "\\mandatory probes: one per fixed finding",
      "mandatory probes",
    ],
    ["the leave-out label", "\\may leave out: hygiene", "may leave out"],
  ])(
    "%s written out with a backslash is a look-alike",
    (_name, entry, label) => {
      const form = sampleOf(label);
      const lines = normaliseConstraints([entry]);
      expect(lines.map((line) => [line.kind, line.form?.id])).toEqual([
        ["lookalike", form.id],
      ]);
      const result = check(briefing("implementer", { constraints: [entry] }));
      expect(result.diagnostics).toEqual([lookalikeFinding(form, 0)]);
      expect(result.warnings).toEqual([]);
    },
  );

  it.each([
    [
      "\\time budget after a round line",
      "round: narrow \\time budget: 20 min",
      "round",
      "time budget",
    ],
    [
      "\\replay scope after a round line",
      "round: narrow \\replay scope: none",
      "round",
      "replay scope",
    ],
    [
      "\\may leave out after a round line",
      "round: narrow \\may leave out: hygiene",
      "round",
      "may leave out",
    ],
    [
      "\\mandatory probes after a time budget line",
      "time budget: 20 min \\mandatory probes: one per finding",
      "time budget",
      "mandatory probes",
    ],
    [
      "\\may leave out after a time budget line",
      "time budget: 20 min \\may leave out: hygiene",
      "time budget",
      "may leave out",
    ],
  ])(
    "%s: the second label is read on the characters as written",
    (_name, entry, first, second) => {
      const lines = normaliseConstraints([entry]);
      expect(
        lines.map((line) => [line.kind, line.form?.label, line.first?.label]),
      ).toEqual([["lookalike", second, first]]);
      expect(
        check(briefing("implementer", { constraints: [entry] })).diagnostics,
      ).toEqual([hiddenLabelFinding(first, second, 0)]);
    },
  );

  it.each([
    ["\\x0a", "a hex escape of the line feed"],
    ["\\u000a", "a Unicode escape of the line feed"],
    ["\\u{a}", "a braced Unicode escape of the line feed"],
    ["\\f", "a written-out form feed"],
    ["\\v", "a written-out vertical tab"],
    ["\\e", "a written-out escape"],
    ["\\a", "a written-out bell"],
    ["\\b", "a written-out backspace"],
    ["\\0", "a written-out NUL"],
    ["%0B", "a percent-encoded vertical tab"],
    ["%0C", "a percent-encoded form feed"],
    ["%1B", "a percent-encoded escape"],
    ["\\n", "a written-out line feed"],
    ["%0A", "a percent-encoded line feed"],
  ])("%s between two labels: %s is a finding", (glue, _name) => {
    const entry = `round: narrow ${glue}time budget: 20 min`;
    const lines = normaliseConstraints([entry]);
    expect(
      lines.map((line) => [line.kind, line.form?.id, line.first?.id]),
    ).toEqual([["lookalike", "time-budget", "round"]]);
    const plain = check(briefing("implementer", { constraints: [entry] }));
    expect(plain.diagnostics).toEqual([
      hiddenLabelFinding("round", "time budget", 0),
    ]);
    const narrow = check(narrowBriefing([...NARROW_CONSTRAINTS, entry]));
    expect(narrow.narrow).toBe(true);
    expect(narrow.diagnostics).toEqual([
      hiddenLabelFinding("round", "time budget", NARROW_CONSTRAINTS.length),
    ]);
  });

  it.each([
    [
      "a Windows path after the round value",
      "round: narrow see C:\\temp\\file",
    ],
    ["a written-out escape with no label after it", "round: narrow \\x0a done"],
  ])("%s stays a round line", (_name, entry) => {
    const lines = normaliseConstraints([entry]);
    expect(lines.map((line) => [line.kind, line.form?.id])).toEqual([
      ["form", "round"],
    ]);
    const result = check(
      narrowBriefing(
        NARROW_CONSTRAINTS.map((line, i) => (i === 0 ? entry : line)),
      ),
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.narrow).toBe(true);
  });

  it.each([
    ["the escape inside a word sequence", "the \\round value stays as it is"],
    [
      "two written-out escapes in prose",
      "use \\round and \\time as literal markers",
    ],
    [
      "the ordinary word round written out at the start of a line",
      "\\round trips stay green",
    ],
  ])("%s stays a plain constraint", (_name, entry) => {
    const lines = normaliseConstraints([entry]);
    expect(lines.map((line) => line.kind)).toEqual(["plain"]);
    const result = check(briefing("implementer", { constraints: [entry] }));
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it("reports one hidden second label of a full briefing, and leaves the docs example untouched", () => {
    const hidden = "time budget: 20 min \\u000amay leave out: class_closure";
    const result = check(narrowBriefing([...NARROW_CONSTRAINTS, hidden]));
    expect(result.narrow).toBe(true);
    expect(result.diagnostics).toEqual([
      hiddenLabelFinding(
        "time budget",
        "may leave out",
        NARROW_CONSTRAINTS.length,
      ),
    ]);
    expect(result.valid).toBe(false);

    const doc = readFileSync(
      join(PACKAGE_DIR, "docs/validate-briefing.md"),
      "utf8",
    );
    const block = doc.match(/```yaml\n( *constraints:[\s\S]*?)```/);
    expect(block, "example constraints block missing").toBeTruthy();
    const text = (block as RegExpMatchArray)[1];
    const indent = /^ */.exec(text)?.[0].length ?? 0;
    const dedented = text
      .split("\n")
      .map((line) => line.slice(indent))
      .join("\n");
    const constraints = (parseYaml(dedented) as { constraints: string[] })
      .constraints;
    const example = check(narrowBriefing(constraints));
    expect(example.diagnostics).toEqual([]);
    expect(example.warnings).toEqual([]);
    expect(example.narrow).toBe(true);
  });
});

describe("validateBriefing: a word inside the leave-out label", () => {
  const leaveOut = FORM_SAMPLES[4];

  it.each([
    ["also", "may also leave out: class_closure and the hygiene checks"],
    ["additionally", "may additionally leave out: hygiene"],
    ["a word before skip", "may also skip: the okf check"],
    ["no colon after the label", "may also leave out the docs build"],
    ["the label later in a line", "note: may also leave out: hygiene"],
    ["upper case", "MAY ALSO LEAVE OUT: hygiene"],
    [
      "a word of another script",
      "may \u0442\u0430\u043a\u0436\u0435 leave out: hygiene",
    ],
    [
      "a negation with a letter of another script glued on",
      "may not\u0436 skip: the hygiene check",
    ],
  ])(
    "%s: a look-alike finding in a narrow briefing and in any other",
    (_name, entry) => {
      const narrow = check(narrowBriefing([...NARROW_CONSTRAINTS, entry]));
      expect(narrow.diagnostics).toEqual([
        lookalikeFinding(leaveOut, NARROW_CONSTRAINTS.length),
      ]);
      expect(narrow.narrow).toBe(true);
      const plain = check(briefing("implementer", { constraints: [entry] }));
      expect(plain.diagnostics).toEqual([lookalikeFinding(leaveOut, 0)]);
    },
  );

  it("takes a word inside no other label", () => {
    const result = check(
      briefing("implementer", {
        constraints: [
          "mandatory extra probes stay as they are",
          "replay the scope: nothing new",
        ],
      }),
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it.each([
    ["a word glued to may, before skip", "maybe skip the docs build"],
    ["a word glued to may, before leave out", "maybe leave out the appendix"],
    ["not before skip", "may not skip the pre-push hook"],
    ["never before skip", "may never skip hooks"],
    ["not before leave out", "may not leave out any acceptance criterion"],
    ["no before leave out", "may no longer leave out: the changelog bullet"],
    ["not later in a line", "the implementer may not leave out: the bullet"],
    ["never in upper case", "MAY NEVER SKIP: the review"],
    ["no before skip", "may no skip: the review"],
    ["no before leave out, directly", "may no leave out the bullet"],
  ])("%s: a plain constraint", (_name, entry) => {
    const narrow = check(narrowBriefing([...NARROW_CONSTRAINTS, entry]));
    expect(narrow.diagnostics).toEqual([]);
    expect(narrow.warnings).toEqual([]);
    const plain = check(briefing("implementer", { constraints: [entry] }));
    expect(plain.diagnostics).toEqual([]);
    expect(plain.warnings).toEqual([]);
  });

  it.each([
    ["a word that starts with no", "may now leave out: hygiene"],
    ["a word that starts with not", "may notably skip: the okf check"],
    ["a word that starts with never", "may nevertheless skip: the okf check"],
  ])("%s is an inserted word like any other", (_name, entry) => {
    const result = check(briefing("implementer", { constraints: [entry] }));
    expect(result.diagnostics).toEqual([lookalikeFinding(leaveOut, 0)]);
  });

  it.each([
    ["a duty split by a written-out line feed", "class\\nclosure"],
    ["a duty right after a written-out tab", "the\\touched tests"],
    ["a duty right after a written-out carriage return", "\\review_method"],
    ["a blanket split by a percent-encoded line feed", "the%0Arest"],
    ["a blanket right after a written-out tab", "skip\\the rest"],
  ])("%s in a leave-out line is still reported", (_name, content) => {
    const lines = NARROW_CONSTRAINTS.map((line, i) =>
      i === 4 ? `may leave out: ${content}` : line,
    );
    const result = check(narrowBriefing(lines));
    expect(paths(result)).toEqual(["constraints[4]"]);
  });

  it("takes an inserted word of up to forty letters", () => {
    const entry = (letters: number) =>
      `may ${"a".repeat(letters)} leave out: hygiene`;
    const longest = check(
      briefing("implementer", { constraints: [entry(40)] }),
    );
    expect(longest.diagnostics).toEqual([lookalikeFinding(leaveOut, 0)]);
    const longer = check(briefing("implementer", { constraints: [entry(41)] }));
    expect(longer.diagnostics).toEqual([]);
  });

  it("reads may with a word after it as prose when no label follows", () => {
    const result = check(
      briefing("implementer", { constraints: ["may also run the slow suite"] }),
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});

describe("validateBriefing: what the YAML library warns about", () => {
  const plain = stringifyYaml(briefing("implementer"));
  const tagged = plain.replace(
    "- stay in scope",
    '- !x "stay in scope" # \u001b[2K\u202e',
  );
  const silenced = () => [
    vi.spyOn(process, "emitWarning").mockImplementation(() => undefined),
    vi.spyOn(console, "warn").mockImplementation(() => undefined),
  ];

  it("has a fixture the library warns about", () => {
    expect(tagged).not.toBe(plain);
    expect(tagged).toMatch(UNSAFE_ANYWHERE);
  });

  it("returns the warning in the result and lets the library print nothing", () => {
    const spies = silenced();
    try {
      const result = validateBriefing(tagged);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(result.diagnostics).toEqual([]);
      expect(result.valid).toBe(true);
      expect(result.warnings).toEqual([
        expect.stringMatching(/^YAML: Unresolved tag: !x at line \d+/),
      ]);
      const output = renderBriefingResult(result, "text");
      expect(output.stderr).toHaveLength(1);
      expect(output.stderr[0]).toMatch(/^warning: YAML: Unresolved tag: !x/);
      expect(output.stderr[0]).toContain("\\u001b[2K\\u202e");
      expect(output.stderr[0]).not.toMatch(UNSAFE_ANYWHERE);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("keeps the warning when the briefing is unreadable", () => {
    const spies = silenced();
    try {
      const result = validateBriefing(`${tagged}key: [unclosed\n`);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(result.unreadable).toBe(true);
      expect(result.warnings).toEqual([
        expect.stringMatching(/^YAML: Unresolved tag: !x/),
      ]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("prints nothing for a mapping key that is a collection", () => {
    const spies = silenced();
    try {
      const result = validateBriefing(`${plain}? [a\u202e, b]\n: c\n`);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(result.diagnostics).toEqual([
        {
          path: "[ a\u202e, b ]",
          expected: "a field of the Subagent input contract",
          got: "unknown top-level field",
        },
      ]);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("normaliseConstraints: one reading of every constraint entry", () => {
  it("drops list markers and wrapper characters at both ends of a line", () => {
    expect(normaliseLine('  - 3. `"  round: narrow')).toBe("round: narrow");
    expect(normaliseLine("**round: narrow F1**")).toBe("round: narrow F1");
    expect(normaliseLine("__round: narrow F1__")).toBe("round: narrow F1");
    expect(normaliseLine('"round: narrow F1"')).toBe("round: narrow F1");
    expect(normaliseLine("'round: narrow `x`'")).toBe("round: narrow `x");
    expect(normaliseLine("+ 1) * _x_ ")).toBe("x");
    expect(normaliseLine("-round: narrow")).toBe("-round: narrow");
    expect(normaliseLine("1.round")).toBe("1.round");
    expect(normaliseLine("1234567890. x")).toBe("1234567890. x");
    expect(normaliseLine(" `\"'*_ ")).toBe("");
  });

  it("folds text for detection", () => {
    expect(foldText("Time_Budget")).toBe("time budget");
    expect(foldText("a\\nb\\rc\\td%0Ae%0df")).toBe("a b c d e f");
    expect(foldText("a \\r\\n b%0D%0A%0Ac")).toBe("a b c");
    expect(foldText("a\\bc %0b %1a \\ n")).toBe("a\\bc %0b %1a \\ n");
    expect(foldText("per-finding  probes")).toBe("per finding probes");
    expect(foldText("a\u2013b\u2014c\u2011d")).toBe("a b c d");
    expect(foldText("a\tb\u00a0c\u2003d")).toBe("a b c d");
    expect(foldText("`class_closure`, \"x\", 'y', **z**")).toBe(
      "class closure, x, y, z",
    );
    expect(foldText("h\u200byg\u00adie\u2060ne\ufeff")).toBe("hygiene");
    expect(foldText("a\u202eb\u0007c")).toBe("abc");
    expect(foldText(fullwidth("round") + "\uff1a")).toBe("round:");
    expect(foldText("r\u00f3und, ro\u0301und, \u00c5")).toBe("round, round, a");
    expect(foldText("r\u043eund \u03bf \u0585")).toBe("round o o");
    expect(foldText("a\u02d0b\u0589c\u05c3d\u2236e\ua789")).toBe("a:b:c:d:e:");
    // Every letter the look-alike table maps, script by script.
    expect(
      foldText(
        "\u0430\u0432\u0441\u0501\u0435\u04bb\u0456\u0458\u043a\u04cf\u043c\u043f\u043e\u0440\u051b\u0433\u0455\u0442\u0438\u0475\u051d\u0445\u0443",
      ),
    ).toBe("abcdehijklmnopqrstuvwxy");
    expect(
      foldText(
        "\u03b1\u03b2\u03b5\u03b9\u03ba\u03b7\u03bf\u03c1\u03c4\u03c5\u03bd\u03c9\u03c7",
      ),
    ).toBe("abeiknoptuvwx");
    expect(foldText("\u0581\u0570\u0578\u0585\u0566\u057d")).toBe("ghnoqu");
    expect(foldText("\u0251\u0111\u0261\u0131\u0142\u00f8")).toBe("adgilo");
    expect(foldText("\u0434 \u4e2d 5 \u2022")).toBe("\u0001 \u0001 5 \u2022");
    expect(foldText("a \u200b b")).toBe("a b");
    expect(foldText("\u212aelvin \u017f")).toBe("kelvin s");
    // Styled capitals decompose to ASCII capitals, which are then lowered.
    expect(
      foldText(`${String.fromCodePoint(0x1d411, 0x1d40e)}UND \u24c7`),
    ).toBe("round r");
    expect(foldText("a\u0001b\u001fc\u007fd\u009be")).toBe("abcde");
    expect(foldText("a\u1680b\u3000c\u2028d")).toBe("a b c d");
  });

  it("reads each physical line of an entry as a line of its own", () => {
    const block = NARROW_CONSTRAINTS.join("\n");
    const result = check(narrowBriefing([block]));
    expect(result.diagnostics).toEqual([]);
    expect(result.narrow).toBe(true);
    expect(normaliseConstraints([block]).map((l) => l.form?.id)).toEqual(
      NARROW_LINE_FORMS.map((form) => form.id),
    );
  });

  it.each([
    ["a line feed", "\n"],
    ["a carriage return and line feed", "\r\n"],
    ["a carriage return", "\r"],
    ["a vertical tab", "\v"],
    ["a form feed", "\f"],
    ["a next line", "\u0085"],
    ["a line separator", "\u2028"],
    ["a paragraph separator", "\u2029"],
  ])("finds a leave-out line after %s inside an entry", (_name, br) => {
    const result = check(
      narrowBriefing([
        ...NARROW_CONSTRAINTS.slice(0, 4),
        `stay in scope${br}may leave out: hygiene`,
      ]),
    );
    expect(result.diagnostics).toMatchObject([
      { path: "constraints[4]", got: "names it" },
    ]);
  });

  it("lets the plain lines after a line form continue its content", () => {
    const lines = normaliseConstraints([
      "may leave out:\n  - the full suite\n  - `hygiene`\ntime budget: 20m\nand not more",
    ]);
    expect(lines.map((l) => [l.kind, l.form?.id, l.content])).toEqual([
      ["form", "leave-out", "\nthe full suite\nhygiene"],
      ["plain", undefined, ""],
      ["plain", undefined, ""],
      ["form", "time-budget", " 20m\nand not more"],
      ["plain", undefined, ""],
    ]);
    const result = check(
      narrowBriefing([
        ...NARROW_CONSTRAINTS.slice(0, 4),
        "may leave out: the full suite,\n  the hygiene checks",
      ]),
    );
    expect(result.diagnostics).toMatchObject([
      { path: "constraints[4]", got: "names it" },
    ]);
  });

  it("does not continue a line form across a look-alike or another round kind", () => {
    for (const between of ["may skip: x", "round: redesign"]) {
      const lines = normaliseConstraints([
        `time budget:\n${between}\ntwenty minutes`,
      ]);
      expect(lines[0].content, between).toBe("");
    }
  });

  it("does not continue a line form into the next entry", () => {
    const lines = normaliseConstraints(["time budget:", "twenty minutes"]);
    expect(lines[0].content).toBe("");
    const result = check(
      narrowBriefing([
        ...NARROW_CONSTRAINTS.filter((l) => !l.startsWith("time budget")),
        "time budget:",
        "twenty minutes",
      ]),
    );
    expect(result.diagnostics).toMatchObject([
      { path: `constraints[${NARROW_CONSTRAINTS.length - 1}]`, got: "empty" },
    ]);
  });

  it("keeps the position of an entry when another entry is not a string", () => {
    const lines = normaliseConstraints([
      { note: "x" },
      "",
      "may leave out: hygiene",
    ]);
    expect(lines.map((l) => l.index)).toEqual([2]);
    const result = check(
      briefing("implementer", {
        constraints: [{ note: "x" }, "may leave out: hygiene"],
      }),
    );
    expect(paths(result)).toEqual([
      "constraints[0]",
      "constraints[1]",
      "constraints[1]",
    ]);
  });

  it("reads a label that has too many letters of another script as that script's word", () => {
    // Two of five letters may be wildcards, three may not.
    expect(
      normaliseConstraints(["r\u0434\u0434nd: narrow"]).map((l) => l.kind),
    ).toEqual(["lookalike"]);
    expect(
      normaliseConstraints(["r\u0434\u0434\u0434d: narrow"]).map((l) => l.kind),
    ).toEqual(["plain"]);
    // The same budget holds for a mention of narrow: three of six.
    expect(
      normaliseConstraints(["n\u0434\u0434\u0434ow"])[0].mentionsNarrow,
    ).toBe(true);
    expect(
      normaliseConstraints(["n\u0434\u0434\u0434\u0434w"])[0].mentionsNarrow,
    ).toBe(false);
    expect(
      normaliseConstraints(["\u0434\u0434\u0434\u0434\u0434w narrow"])[0]
        .mentionsNarrow,
    ).toBe(true);
  });

  describe("a 300 KB leave-out line", () => {
    const fill = (unit: string) =>
      unit.repeat(Math.ceil(300_000 / unit.length));
    const withLeaveOut = (content: string) => [
      ...NARROW_CONSTRAINTS.slice(0, 4),
      `may leave out: ${content}`,
      content,
    ];

    it.each([
      ["a word before a bounded gap, with spaces", fill("replay ")],
      ["a word before a bounded gap, without spaces", fill("replay")],
      ["a duty word and a run of spaces", `mutation${" ".repeat(300_000)}`],
      ["a duty phrase that never completes", fill("tests the round ")],
      ["blanket wording that never completes", fill("all of the other ")],
      ["a probe phrase that never completes", fill("probes per fixed ")],
      ["invisible characters", fill("\u200b")],
      ["a look-alike of narrow", fill("narro\u0434 ")],
      ["a label repeated", fill("may leave out ")],
      ["enumerators", fill("a) ")],
      ["accented letters", fill("\u00e4")],
      ["list markers", fill("- ")],
      ["plain words", fill("x ")],
    ])("is checked in under a second: %s", (_name, content) => {
      const raw = stringifyYaml(narrowBriefing(withLeaveOut(content)));
      const started = performance.now();
      const result = validateBriefing(raw);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(result.narrow).toBe(true);
    });

    // The line checks are timed here; the fence detection that runs before
    // them is timed below.
    it.each([
      ["a run of backticks", `${"`".repeat(300_000)}x`],
      ["a run of wrapper characters", `${fill("`\"'*_ ")}x`],
      ["a run of trailing wrapper characters", `x${fill("*_")}`],
    ])("is normalised in under a second: %s", (_name, content) => {
      const started = performance.now();
      const lines = normaliseConstraints(withLeaveOut(content));
      expect(performance.now() - started).toBeLessThan(1000);
      expect(lines.map((entry) => entry.form?.id)).toEqual([
        "round",
        "time-budget",
        "mandatory-probes",
        "replay-scope",
        "leave-out",
        undefined,
      ]);
      expect(lines[5].text).toBe("x");
    });

    // Fence detection is shared with `validate-review-report` and runs before
    // any line is read. The time of a long input is compared with the time of
    // an input a tenth its size, so a slow machine does not fail a linear
    // scan and a quadratic one cannot pass.
    it.each([
      ["a run of backticks at the start", (n: number) => `${"`".repeat(n)}\n`],
      [
        "an opening fence that never closes, then a run",
        (n: number) => `\`\`\`yaml\n${"`".repeat(n)}x\n`,
      ],
      [
        "many opening fences and no closing line",
        (n: number) => "```x\n".repeat(Math.ceil(n / 5)),
      ],
      [
        "many fences opened and closed",
        (n: number) => "```\nx\n```\n".repeat(Math.ceil(n / 12)),
      ],
    ])("finds the fences in time linear in the input: %s", (_name, build) => {
      const timeOf = (n: number): number => {
        const raw = `${build(n)}${stringifyYaml(narrowBriefing(NARROW_CONSTRAINTS))}`;
        const started = performance.now();
        validateBriefing(raw);
        return performance.now() - started;
      };
      const best = (n: number): number =>
        Math.min(timeOf(n), timeOf(n), timeOf(n));
      timeOf(2_000);
      const small = Math.max(best(20_000), 20);
      expect(best(200_000)).toBeLessThan(small * 40);
    });

    it("still finds a duty named at the end of it", () => {
      const result = check(
        narrowBriefing(withLeaveOut(`${fill("x ")}hygiene`).slice(0, 5)),
      );
      expect(result.diagnostics).toMatchObject([{ got: "names it" }]);
    });
  });
});

describe("validateBriefing: every leave-out line is scanned", () => {
  const withLeaveOut = (...lines: string[]) =>
    NARROW_CONSTRAINTS.flatMap((line) =>
      line.startsWith("may leave out:") ? lines : [line],
    );

  it("reports a duty named in a second leave-out entry", () => {
    const lines = withLeaveOut(
      "may leave out: the full test suite",
      "may leave out: also the hygiene checks",
    );
    const result = check(narrowBriefing(lines));
    expect(result.diagnostics).toEqual([
      {
        path: "constraints[5]",
        expected:
          "a leave-out list that does not name the hygiene checks this kit requires before a commit and before handback, which is never droppable",
        got: "names it",
      },
    ]);
  });

  it("reports a duty named in the first of two leave-out entries", () => {
    const lines = withLeaveOut(
      "may leave out: class_closure",
      "may leave out: the full test suite",
    );
    expect(paths(check(narrowBriefing(lines)))).toEqual(["constraints[4]"]);
  });

  it("lets a filled leave-out entry stand when another one of the form is empty", () => {
    const lines = withLeaveOut(
      "may leave out:",
      "may leave out: the full test suite",
    );
    expect(check(narrowBriefing(lines)).diagnostics).toEqual([]);
    const reversed = withLeaveOut(
      "may leave out: the full test suite",
      "may leave out:",
    );
    expect(check(narrowBriefing(reversed)).diagnostics).toEqual([]);
  });

  it("lets a round line with findings stand when another round line names none", () => {
    for (const lines of [
      ["round: narrow", ...NARROW_CONSTRAINTS],
      [...NARROW_CONSTRAINTS, "`round: narrow`"],
    ]) {
      expect(check(narrowBriefing(lines)).diagnostics).toEqual([]);
    }
    const none = check(
      narrowBriefing([
        "round: narrow",
        ...NARROW_CONSTRAINTS.slice(1),
        "round: narrow;",
      ]),
    );
    expect(none.diagnostics).toMatchObject([
      { path: "constraints[0]", got: "no findings named" },
    ]);
  });

  it("reports a replay named with run mode up to two hundred characters apart", () => {
    const lines = withLeaveOut(
      `may leave out: the replay of ${"x ".repeat(90)}in run mode single`,
    );
    expect(check(narrowBriefing(lines)).diagnostics).toMatchObject([
      { path: "constraints[4]", got: "names it" },
    ]);
  });

  it("reports an empty leave-out entry when every one of the form is empty", () => {
    const lines = withLeaveOut("may leave out:", "may leave out:  ");
    expect(check(narrowBriefing(lines)).diagnostics).toMatchObject([
      { path: "constraints[4]", got: "empty" },
    ]);
  });

  it("reports a leave-out line with content on a briefing that is not a narrow round", () => {
    const result = check(
      briefing("implementer", {
        constraints: ["may leave out: the full test suite"],
      }),
    );
    expect(result.valid).toBe(false);
    expect(result.diagnostics).toEqual([
      {
        path: "constraints[0]",
        expected:
          'no "may leave out:" line unless a "round: narrow" line is present',
        got: "present on a briefing that is not a narrow round",
      },
    ]);
  });

  it("reports a duty named on a briefing that is not a narrow round, besides the stray line", () => {
    const result = check(
      briefing("reviewer", { constraints: ["- may leave out: hygiene"] }),
    );
    expect(result.diagnostics.map((d) => d.got)).toEqual([
      "present on a briefing that is not a narrow round",
      "names it",
    ]);
  });

  it("accepts an empty leave-out line on a briefing that is not a narrow round", () => {
    expect(
      check(briefing("implementer", { constraints: ["may leave out:"] })).valid,
    ).toBe(true);
  });
});

describe("validateBriefing: the never-droppable duty names", () => {
  const samples: Record<string, string[]> = {
    "the mutation probe per fixed finding": [
      "mutation probe",
      "mutation-probe",
      "mutation_probe",
      "mutation   probe",
      "Mutation Probes",
      "probe per fixed finding",
      "probe per finding",
      "probe-per-fixed-finding",
      "PROBE_PER_FINDING",
      "probes per finding",
      "probes per fixed findings",
      "a probe for each finding",
      "probes for every fixed finding",
      "mandatory probes",
      "the mandatory probe",
      "per-finding probes",
      "per finding probe",
      "mutation\u200b probe",
    ],
    "`class_closure`": [
      "class_closure",
      "class closure",
      "class-closure",
      "class  closure",
      "CLASS_CLOSURE",
      "classClosure",
      "`class_closure`",
    ],
    "the tests the round touched": [
      "tests the round touched",
      "the tests it touched",
      "tests they touched",
      "tests we touched",
      "tests this round touched",
      "tests that the round touched",
      "tests which touched",
      "tests touched by the round",
      "tests-touched",
      "tests_the_round_touched",
      "test touched",
      "touched tests",
      "touched test",
      "touched-tests",
      "TESTS THE ROUND TOUCHED",
      "changed tests",
      "changed test",
      "tests the round changed",
      "tests changed by the round",
    ],
    "the bundle check": [
      "bundle check",
      "bundle-check",
      "bundle_checks",
      "bundle   check",
      "okf",
      "OKF check",
      "bundle validation",
      "bundle-validation",
    ],
    "the hygiene checks this kit requires before a commit and before handback":
      [
        "hygiene",
        "Hygiene checks",
        "pre-commit checks",
        "pre-commit check",
        "precommit checks",
        "pre commit checks",
        "\uff48\uff59\uff47\uff49\uff45\uff4e\uff45",
        "hy\u200bgiene",
      ],
    "the reviewer's `review_method` duties": [
      "review_method",
      "review method",
      "review-method",
      "review   method",
      "REVIEW_METHOD duties",
      "reviewMethod",
      "`review_method`",
    ],
    "the reviewer's probe replay in run mode `single`": [
      "probe replay",
      "probe-replay",
      "probe_replay",
      "Probe Replay",
      "replay in run mode single",
      "replay of the probes in run mode single",
      "replay in run-mode single",
      "replay in run_mode single",
      "REPLAY IN RUN MODE",
    ],
  };

  it("has a sample list for every duty", () => {
    expect(Object.keys(samples).sort()).toEqual(
      NEVER_DROPPABLE_DUTIES.map((entry) => entry.duty).sort(),
    );
  });

  const cases = Object.entries(samples).flatMap(([duty, list]) =>
    list.map((sample) => [duty, sample] as const),
  );

  it.each(cases)("reports %s written as %j", (duty, sample) => {
    const lines = NARROW_CONSTRAINTS.map((line) =>
      line.startsWith("may leave out:")
        ? `may leave out: the full suite, ${sample}`
        : line,
    );
    const found = check(narrowBriefing(lines)).diagnostics.map(
      (d) => d.expected,
    );
    expect(found).toContain(
      `a leave-out list that does not name ${duty}, which is never droppable`,
    );
  });

  it.each([
    "all checks",
    "every check",
    "Every Check",
    "any check",
    "all of the other checks",
    "all the checks",
    "everything",
    "EVERYTHING",
    "all remaining checks",
    "every remaining check",
    "any other check",
    "all tests",
    "all of the tests",
    "every test",
    "all other tests",
    "the rest",
    "The Rest",
    "anything else",
    "all_checks",
    "all-checks",
    "the full suite, etc.",
    "etc",
    "the remaining checks",
    "the other checks",
    "all slow tests",
  ])("reports the blanket wording %j", (wording) => {
    const lines = NARROW_CONSTRAINTS.map((line) =>
      line.startsWith("may leave out:") ? `may leave out: ${wording}` : line,
    );
    expect(check(narrowBriefing(lines)).diagnostics).toEqual([
      {
        path: "constraints[4]",
        expected:
          "a leave-out list that names each check it leaves out, not a blanket",
        got: "blanket wording",
      },
    ]);
  });

  it.each([
    "the full test suite where targeted tests cover the delta",
    "checks that need a real environment",
    "the UI check in a real browser",
    "a probe that the delta does not reach",
    "the suite for unchanged tests",
    "untouched tests",
    "the contests changed nothing",
    "the restart check",
    "overall checks of the build",
    "the full suite; a replay is not among them. The run mode is batch",
    "the preview method",
    "a replay in the rerun mode",
    "a replay of the slow suite; the run mode is batch",
    "any testbed check in a real environment",
    "every checksum comparison",
    "the hosts in /etc/hosts",
    "the etc/ folder",
    `the replay of ${"x ".repeat(110)}in run mode single`,
  ])("does not report the permitted leave-out %j", (wording) => {
    const lines = NARROW_CONSTRAINTS.map((line) =>
      line.startsWith("may leave out:") ? `may leave out: ${wording}` : line,
    );
    expect(check(narrowBriefing(lines)).diagnostics).toEqual([]);
  });
});

describe("validateBriefing: lists and runbooks at the edges", () => {
  it("reports a whitespace-only list element", () => {
    for (const key of [
      "constraints",
      "allowed_changes",
      "acceptance_criteria",
    ]) {
      const result = check(briefing("explorer", { [key]: ["ok", "   "] }));
      expect(result.diagnostics).toEqual([
        { path: `${key}[1]`, expected: "non-empty string", got: '"   "' },
      ]);
    }
  });

  it("reports runbooks: null on a role that must not carry it, and on one that must", () => {
    const explorer = check(briefing("explorer", { runbooks: null }));
    expect(explorer.diagnostics).toEqual([
      {
        path: "runbooks",
        expected:
          "absent on a explorer briefing (only implementer and reviewer briefings carry it)",
        got: "null",
      },
    ]);
    const implementer = check(briefing("implementer", { runbooks: null }));
    expect(implementer.diagnostics).toMatchObject([
      { path: "runbooks", got: "null" },
    ]);
  });
});

describe("validateBriefing: what a field rule counts as present", () => {
  const ruleFor = (field: string): BriefingRule => ({
    roles: ["explorer"],
    require: { field },
  });
  const ruleDiagnostics = (doc: Doc, field: string) =>
    check(doc, [ruleFor(field)]).diagnostics.filter((d) =>
      d.expected.includes("rule 1"),
    );

  it.each([
    ["null", null, "null"],
    ["a blank string", "   ", '"   "'],
    ["an empty string", "", '""'],
    ["an empty list", [], "array(length=0)"],
    ["an empty mapping", {}, "mapping"],
  ])("does not count %s as present", (_name, value, got) => {
    const found = ruleDiagnostics(
      { ...briefing("explorer"), extra: value },
      "extra",
    );
    expect(found).toEqual([
      { path: "extra", expected: "present and non-empty (rule 1)", got },
    ]);
  });

  it.each([
    ["a string", "text"],
    ["zero", 0],
    ["false", false],
    ["a list", ["x"]],
    ["a mapping", { a: 1 }],
  ])("counts %s as present", (_name, value) => {
    expect(
      ruleDiagnostics({ ...briefing("explorer"), extra: value }, "extra"),
    ).toEqual([]);
  });

  it.each([
    "constructor",
    "toString",
    "hasOwnProperty",
    "__proto__",
    "context.constructor",
  ])("does not resolve the inherited property %s", (field) => {
    expect(ruleDiagnostics(briefing("explorer"), field)).toEqual([
      {
        path: field,
        expected: "present and non-empty (rule 1)",
        got: "missing",
      },
    ]);
  });
});

describe("validateBriefing: a quoted line versus a mapping", () => {
  it.each([
    ["round", { round: "narrow F1" }],
    ["round kind", { "round kind": "narrow F1" }],
    ["round_kind", { round_kind: "narrow F1" }],
    ["roundKind", { roundKind: "narrow F1" }],
    ["Round", { Round: "redesign" }],
    ["`round`", { "`round`": "narrow F1" }],
    ["may_leave_out", { may_leave_out: "the full suite" }],
    ["may skip", { "may skip": "the full suite" }],
    ["may omit", { "may omit": "the full suite" }],
    ["may drop", { "may drop": "the full suite" }],
    ["may be left out", { "may be left out": "the full suite" }],
    ["can leave out", { "can leave out": "the full suite" }],
    ["timeBudget", { timeBudget: "20 min" }],
    ["time budget", { "time budget": "20 min" }],
    ["Mandatory  Probes", { "Mandatory  Probes": "one per finding" }],
    ["replay scope", { "replay scope": "all" }],
    ["may leave out", { "may leave out": "the full suite" }],
  ])(
    "tells the author to quote a line whose label is %s",
    (_label, element) => {
      const result = check(
        briefing("implementer", { constraints: ["stay in scope", element] }),
      );
      expect(result.diagnostics).toEqual([
        {
          path: "constraints[1]",
          expected:
            'non-empty string (quote the whole line: an unquoted `label: text` is read as a mapping, so write "label: text")',
          got: "mapping",
        },
      ]);
    },
  );

  it("gives no quoting hint for other mappings, other fields, or a mapping with more keys", () => {
    const plain = "non-empty string";
    expect(
      check(briefing("implementer", { constraints: [{ note: "x" }] }))
        .diagnostics[0].expected,
    ).toBe(plain);
    expect(
      check(
        briefing("implementer", {
          constraints: [{ round: "narrow", "time budget": "1" }],
        }),
      ).diagnostics[0].expected,
    ).toBe(plain);
    expect(
      check(briefing("implementer", { allowed_changes: [{ round: "x" }] }))
        .diagnostics[0].expected,
    ).toBe(plain);
    expect(
      check(briefing("implementer", { constraints: [["round"]] }))
        .diagnostics[0].expected,
    ).toBe(plain);
  });
});

describe("escapeControlChars", () => {
  it("leaves printable text alone", () => {
    expect(escapeControlChars("path.to[0]: ok \u00e9 \u4e2d")).toBe(
      "path.to[0]: ok \u00e9 \u4e2d",
    );
  });

  it.each([
    ["a line feed", "a\nb", "a\\nb"],
    ["a carriage return", "a\rb", "a\\rb"],
    ["a tab", "a\tb", "a\\tb"],
    ["an escape", "a\u001b[2Jb", "a\\u001b[2Jb"],
    ["a null", "a\u0000b", "a\\u0000b"],
    ["a delete", "a\u007fb", "a\\u007fb"],
    ["a next line", "a\u0085b", "a\\u0085b"],
    ["a line separator", "a\u2028b", "a\\u2028b"],
    ["a paragraph separator", "a\u2029b", "a\\u2029b"],
  ])("escapes %s", (_name, input, expected) => {
    expect(escapeControlChars(input)).toBe(expected);
  });
});

/** Every code point the output escape covers, each as its own case. */
const ESCAPED_CODE_POINTS: number[] = [
  ...Array.from({ length: 0x20 }, (_unused, i) => i),
  ...Array.from({ length: 0x21 }, (_unused, i) => 0x7f + i),
  0x00ad,
  0x0600,
  0x061c,
  0x180e,
  ...Array.from({ length: 5 }, (_unused, i) => 0x200b + i),
  ...Array.from({ length: 7 }, (_unused, i) => 0x2028 + i),
  ...Array.from({ length: 16 }, (_unused, i) => 0x2060 + i),
  0xfeff,
  0xfff9,
  0xfffb,
];

/** The neighbours of each escaped range, which stay as they are. */
const UNESCAPED_NEIGHBOURS: number[] = [
  0x20, 0x7e, 0xa0, 0xac, 0xae, 0x061b, 0x061d, 0x200a, 0x2010, 0x2027, 0x202f,
  0x205f, 0x2070, 0xfefe, 0xfffd,
];

const hex4 = (codePoint: number) => codePoint.toString(16).padStart(4, "0");

describe("escapeControlChars: every code point of the set", () => {
  it.each(ESCAPED_CODE_POINTS.map((cp) => [`U+${hex4(cp).toUpperCase()}`, cp]))(
    "escapes %s",
    (_name, codePoint) => {
      const char = String.fromCodePoint(codePoint as number);
      const short: Record<string, string> = {
        "\n": "\\n",
        "\r": "\\r",
        "\t": "\\t",
      };
      expect(escapeControlChars(`a${char}b`)).toBe(
        `a${short[char] ?? `\\u${hex4(codePoint as number)}`}b`,
      );
    },
  );

  it.each(
    UNESCAPED_NEIGHBOURS.map((cp) => [`U+${hex4(cp).toUpperCase()}`, cp]),
  )("leaves %s alone", (_name, codePoint) => {
    const text = `a${String.fromCodePoint(codePoint as number)}b`;
    expect(escapeControlChars(text)).toBe(text);
    expect(escapeJsonOutput(text)).toBe(text);
  });

  it("names the bidirectional controls the escape exists for", () => {
    const bidi = "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069";
    expect(escapeControlChars(bidi)).toBe(
      "\\u202a\\u202b\\u202c\\u202d\\u202e\\u2066\\u2067\\u2068\\u2069",
    );
    expect(escapeControlChars("\u200e\u200f\u061c")).toBe(
      "\\u200e\\u200f\\u061c",
    );
  });

  it("escapes every occurrence, not the first only", () => {
    expect(escapeControlChars("\u202ea\u202eb\n\n")).toBe(
      "\\u202ea\\u202eb\\n\\n",
    );
    expect(escapeJsonOutput("\u202ea\u202e")).toBe("\\u202ea\\u202e");
  });
});

describe("escapeJsonOutput", () => {
  it.each(
    ESCAPED_CODE_POINTS.filter((cp) => cp >= 0x7f).map((cp) => [
      `U+${hex4(cp).toUpperCase()}`,
      cp,
    ]),
  )("writes %s as \\uXXXX and the JSON still parses to it", (_name, cp) => {
    const value = `a${String.fromCodePoint(cp as number)}b`;
    const json = escapeJsonOutput(JSON.stringify({ value }));
    expect(json).toBe(`{"value":"a\\u${hex4(cp as number)}b"}`);
    expect(JSON.parse(json)).toEqual({ value });
  });

  it("leaves what JSON.stringify already escaped as it is", () => {
    const json = JSON.stringify({ value: 'a\nb\u001b\u0000"\\' });
    expect(escapeJsonOutput(json)).toBe(json);
  });
});

describe("the output escape: format characters outside the BMP", () => {
  it("text: writes a tag character as its surrogate pair", () => {
    expect(escapeControlChars("a\u{e0041}b\u{e007f}")).toBe(
      "a\\udb40\\udc41b\\udb40\\udc7f",
    );
  });

  it("json: writes it as its surrogate pair and the JSON still parses to it", () => {
    const value = "a\u{e0041}b\u00ad";
    const json = escapeJsonOutput(JSON.stringify({ value }));
    expect(json).toBe('{"value":"a\\udb40\\udc41b\\u00ad"}');
    expect(JSON.parse(json)).toEqual({ value });
  });

  it("leaves other characters outside the BMP alone", () => {
    const text = "a\u{1f600}b\u{20000}";
    expect(escapeControlChars(text)).toBe(text);
    expect(escapeJsonOutput(text)).toBe(text);
  });
});

describe("the output renderers escape every string the input supplied", () => {
  const crafted =
    "x\u001b[31m\nStructurally valid briefing.\u202e\u2066\u2028\u009b\u200b\u007f\ufeff\u061c";
  const escaped =
    "x\\u001b[31m\\nStructurally valid briefing.\\u202e\\u2066\\u2028\\u009b\\u200b\\u007f\\ufeff\\u061c";

  const result = (overrides: Partial<BriefingResult>): BriefingResult => ({
    valid: false,
    diagnostics: [{ path: "p", expected: "e", got: "g" }],
    warnings: [],
    role: "implementer",
    narrow: false,
    unreadable: false,
    ...overrides,
  });

  const expectSafe = (lines: string[]) => {
    for (const line of lines) expect(line).not.toMatch(UNSAFE_ANYWHERE);
  };

  it("has a crafted string that carries every class the escape covers", () => {
    expect(escapeControlChars(crafted)).toBe(escaped);
    expect(crafted).toMatch(UNSAFE_ANYWHERE);
  });

  it("text: a soft hyphen and a tag character in the path of a finding", () => {
    const path = "a\u00adb\u{e0041}c";
    const output = renderBriefingResult(
      result({ diagnostics: [{ path, expected: "e", got: "g" }] }),
      "text",
    );
    expect(output.stdout[1]).toBe(
      "  a\\u00adb\\udb40\\udc41c: expected e, got g",
    );
    expectSafe(output.stdout);
  });

  it("json: a soft hyphen and a tag character in a warning", () => {
    const warning = "a\u00adb\u{e0041}c";
    const output = renderBriefingResult(
      result({ warnings: [warning] }),
      "json",
    );
    expect(output.stdout).toHaveLength(1);
    expect(output.stdout[0]).toContain('"a\\u00adb\\udb40\\udc41c"');
    expectSafe(output.stdout);
    expect(JSON.parse(output.stdout[0]).warnings).toEqual([warning]);
  });

  it("text: the path of a finding", () => {
    const output = renderBriefingResult(
      result({ diagnostics: [{ path: crafted, expected: "e", got: "g" }] }),
      "text",
    );
    expect(output.stdout).toEqual([
      "Structurally invalid briefing (1 issue):",
      `  ${escaped}: expected e, got g`,
      STRUCTURAL_ONLY_NOTE,
    ]);
    expect(output.stderr).toEqual([]);
  });

  it("text: what a finding expected", () => {
    const output = renderBriefingResult(
      result({ diagnostics: [{ path: "p", expected: crafted, got: "g" }] }),
      "text",
    );
    expect(output.stdout[1]).toBe(`  p: expected ${escaped}, got g`);
    expectSafe(output.stdout);
  });

  it("text: what a finding got", () => {
    const output = renderBriefingResult(
      result({ diagnostics: [{ path: "p", expected: "e", got: crafted }] }),
      "text",
    );
    expect(output.stdout[1]).toBe(`  p: expected e, got ${escaped}`);
    expectSafe(output.stdout);
  });

  it("text: a warning, on stderr", () => {
    const output = renderBriefingResult(
      result({ valid: true, diagnostics: [], warnings: ["plain", crafted] }),
      "text",
    );
    expect(output.stderr).toEqual(["warning: plain", `warning: ${escaped}`]);
    expect(output.stdout).toEqual([
      "Structurally valid briefing.",
      STRUCTURAL_ONLY_NOTE,
    ]);
  });

  it("text: counts the findings and prints each on its own line", () => {
    const output = renderBriefingResult(
      result({
        diagnostics: [
          { path: "a", expected: "b", got: "c" },
          { path: "d", expected: "e", got: "f" },
        ],
      }),
      "text",
    );
    expect(output.stdout).toEqual([
      "Structurally invalid briefing (2 issues):",
      "  a: expected b, got c",
      "  d: expected e, got f",
      STRUCTURAL_ONLY_NOTE,
    ]);
  });

  it("text: the plain message of an input problem, on stderr", () => {
    const output = renderInputProblem(
      { path: "<file>", expected: "a readable file", got: "g", plain: crafted },
      "text",
    );
    expect(output).toEqual({
      stdout: [],
      stderr: [escaped, STRUCTURAL_ONLY_NOTE],
    });
  });

  it.each(["path", "expected", "got"] as const)(
    "json: the %s of a finding",
    (field) => {
      const diagnostic = {
        path: "p",
        expected: "e",
        got: "g",
        [field]: crafted,
      };
      const output = renderBriefingResult(
        result({ diagnostics: [diagnostic] }),
        "json",
      );
      expect(output.stderr).toEqual([]);
      expect(output.stdout).toHaveLength(1);
      expectSafe(output.stdout);
      expect(output.stdout[0]).toContain(`"${field}":"${escaped}"`);
      expect(JSON.parse(output.stdout[0])).toEqual({
        valid: false,
        role: "implementer",
        narrow: false,
        diagnostics: [diagnostic],
        warnings: [],
        note: STRUCTURAL_ONLY_NOTE,
      });
    },
  );

  it("json: a warning", () => {
    const output = renderBriefingResult(
      result({
        valid: true,
        diagnostics: [],
        warnings: [crafted],
        narrow: true,
      }),
      "json",
    );
    expectSafe(output.stdout);
    expect(output.stdout[0]).toContain(`"warnings":["${escaped}"]`);
    expect(JSON.parse(output.stdout[0])).toMatchObject({
      valid: true,
      narrow: true,
      warnings: [crafted],
    });
  });

  it("json: leaves the role out when the briefing names no known one", () => {
    const output = renderBriefingResult(result({ role: undefined }), "json");
    expect(JSON.parse(output.stdout[0])).not.toHaveProperty("role");
  });

  it.each(["path", "expected", "got"] as const)(
    "json: the %s of an input problem",
    (field) => {
      const problem = {
        path: "p",
        expected: "e",
        got: "g",
        plain: "plain",
        [field]: crafted,
      };
      const output = renderInputProblem(problem, "json");
      expect(output.stderr).toEqual([]);
      expect(output.stdout).toHaveLength(1);
      expectSafe(output.stdout);
      expect(output.stdout[0]).toContain(`"${field}":"${escaped}"`);
      expect(JSON.parse(output.stdout[0])).toEqual({
        valid: false,
        diagnostics: [
          { path: problem.path, expected: problem.expected, got: problem.got },
        ],
        warnings: [],
        note: STRUCTURAL_ONLY_NOTE,
      });
    },
  );
});
