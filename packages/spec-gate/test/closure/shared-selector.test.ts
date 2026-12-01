/**
 * A selector bound to several rows (a test file) cannot show which test
 * was red: a `red-first` row on such a selector is `unproven` with reason
 * `shared-selector`, never `red-then-green`. Rows judged otherwise keep
 * their verdict.
 */
import process from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runBounded } from "../canonical/helpers.js";
import { REMOTE_MAIN } from "../lint/git-helpers.js";
import {
  PLAN,
  SELECTORS,
  reportIn,
  rowOf,
  scenario,
  writeEvidence,
  type EnvelopeFields,
  type Scenario,
} from "./helpers.js";

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

function redFirstRow(id: string): string {
  return (
    `- id: ${id}\n  covers: [AC-1]\n  kind: red-first\n` +
    `  claim: "claim of ${id}"\n  expected: "HTTP 401"\n  oracle: "AC-1"\n` +
    `  red_reason: "fails today"\n`
  );
}

function staysGreenRow(id: string): string {
  return (
    `- id: ${id}\n  covers: [AC-1]\n  kind: stays-green\n` +
    `  claim: "claim of ${id}"\n  probe_hint: "break it"\n`
  );
}

// The static row of the shared plan: TP-3 (its envelopes carry the
// typecheck digest and no selector).
const STATIC_ROW = PLAN.slice(
  PLAN.indexOf("- id: TP-3"),
  PLAN.indexOf("- id: TP-4"),
);

/** TP-1 and TP-2 red-first, TP-3 static, TP-4 stays-green. */
const TWO_RED =
  redFirstRow("TP-1") +
  redFirstRow("TP-2") +
  STATIC_ROW +
  staysGreenRow("TP-4");

function binding(id: string, selector: string, status = "new"): string {
  return `${id}:\n  status: ${status}\n  selector: ${selector}\n`;
}

const SHARED = "auth spec file";

/** A counted fail at `a`, then a counted pass at `b`, on `selector`. */
function redThenGreen(s: Scenario, selector: string): EnvelopeFields[] {
  return [
    { commit: s.a, result: "fail", selector },
    { commit: s.b, selector },
  ];
}

// The base no-unused-vars rule reads the names in a signature as variables.
// eslint-disable-next-line no-unused-vars
type Evidence = (s: Scenario) => Record<string, EnvelopeFields[]>;

async function run(bindings: string, evidence: Evidence, plan = TWO_RED) {
  const s = await scenario({ plan, bindings });
  for (const [tp, envelopes] of Object.entries(evidence(s))) {
    writeEvidence(s.repo, tp, envelopes);
  }
  return { s, report: await reportIn(s) };
}

const verdictOf = (
  report: Awaited<ReturnType<typeof reportIn>>,
  id: string,
) => {
  const row = rowOf(report, id);
  return { state: row.state, reason: row.reason };
};

describe("closure: shared selector", { timeout: 60_000 }, () => {
  it("two red-first rows on one selector are unproven: shared-selector", async () => {
    const { report } = await run(
      binding("TP-1", SHARED) + binding("TP-2", SHARED),
      (s) => ({
        "TP-1": redThenGreen(s, SHARED),
        "TP-2": redThenGreen(s, SHARED),
      }),
    );
    const unproven = { state: "unproven", reason: "shared-selector" };
    expect(verdictOf(report, "TP-1")).toEqual(unproven);
    expect(verdictOf(report, "TP-2")).toEqual(unproven);
    // The evidence itself is still counted: only the verdict changes.
    expect(rowOf(report, "TP-1").counted).toBe(2);
    expect(rowOf(report, "TP-2").counted).toBe(2);
    expect(report.ok).toBe(false);
    expect(report.counts.unproven).toBeGreaterThanOrEqual(2);
  });

  it("exits 1 through the CLI for such a report", async () => {
    const { s } = await run(
      binding("TP-1", SHARED) + binding("TP-2", SHARED),
      (s2) => ({
        "TP-1": redThenGreen(s2, SHARED),
        "TP-2": redThenGreen(s2, SHARED),
        "TP-3": [{ commit: s2.b }],
        "TP-4": [
          { commit: s2.spec, selector: "other" },
          { commit: s2.b, selector: "other" },
        ],
      }),
    );
    // TP-4 has no binding, so it stays unproven too; the point is TP-1
    // and TP-2: the exit is 1 and the line names the reason.
    const res = await runBounded(
      process.execPath,
      [
        cliPath,
        "closure",
        s.repo.spec,
        "--repo",
        s.repo.dir,
        "--default-ref",
        REMOTE_MAIN,
        "--start",
        s.spec,
      ],
      { timeoutMs: 30_000 },
    );
    expect(res.timedOut).toBe(false);
    expect(res.code).toBe(1);
    const report = JSON.parse(res.stdout) as {
      ok: boolean;
      rows: { id: string; state: string; reason: string }[];
    };
    expect(report.ok).toBe(false);
    expect(
      report.rows
        .filter((r) => r.id === "TP-1" || r.id === "TP-2")
        .map((r) => r.reason),
    ).toEqual(["shared-selector", "shared-selector"]);
  });

  it("distinct selectors per row stay red-then-green", async () => {
    const { report } = await run(
      binding("TP-1", "auth token rejected") +
        binding("TP-2", "auth session expired"),
      (s) => ({
        "TP-1": redThenGreen(s, "auth token rejected"),
        "TP-2": redThenGreen(s, "auth session expired"),
      }),
    );
    const proven = { state: "proven", reason: "red-then-green" };
    expect(verdictOf(report, "TP-1")).toEqual(proven);
    expect(verdictOf(report, "TP-2")).toEqual(proven);
  });

  it("only the rows on the shared selector are downgraded", async () => {
    const { report } = await run(
      binding("TP-1", SHARED) +
        binding("TP-2", "auth session expired") +
        binding("TP-4", SHARED, "existing"),
      (s) => ({
        "TP-1": redThenGreen(s, SHARED),
        "TP-2": redThenGreen(s, "auth session expired"),
      }),
    );
    expect(verdictOf(report, "TP-1")).toEqual({
      state: "unproven",
      reason: "shared-selector",
    });
    expect(verdictOf(report, "TP-2")).toEqual({
      state: "proven",
      reason: "red-then-green",
    });
  });

  it("a red-first row sharing with a stays-green row is downgraded, the stays-green row is judged as before", async () => {
    const { report } = await run(
      binding("TP-1", SHARED) +
        binding("TP-2", "auth session expired") +
        binding("TP-4", SHARED, "existing"),
      (s) => ({
        "TP-1": redThenGreen(s, SHARED),
        "TP-4": [
          { commit: s.spec, selector: SHARED },
          { commit: s.b, selector: SHARED },
        ],
      }),
    );
    expect(verdictOf(report, "TP-1")).toEqual({
      state: "unproven",
      reason: "shared-selector",
    });
    expect(verdictOf(report, "TP-4")).toEqual({
      state: "proven",
      reason: "pass-at-start-and-latest-pass",
    });
  });

  it("two stays-green rows sharing a selector keep their verdict", async () => {
    const plan = staysGreenRow("TP-1") + staysGreenRow("TP-2") + STATIC_ROW;
    const { report } = await run(
      binding("TP-1", SHARED, "existing") + binding("TP-2", SHARED, "existing"),
      (s) => ({
        "TP-1": [
          { commit: s.spec, selector: SHARED },
          { commit: s.b, selector: SHARED },
        ],
        "TP-2": [{ commit: s.spec, selector: SHARED }],
      }),
      plan,
    );
    const proven = { state: "proven", reason: "pass-at-start-and-latest-pass" };
    expect(verdictOf(report, "TP-1")).toEqual(proven);
    expect(verdictOf(report, "TP-2")).toEqual(proven);
  });

  it("a shared selector does not turn a failed verdict into anything else", async () => {
    const { report } = await run(
      binding("TP-1", SHARED) + binding("TP-2", SHARED),
      (s) => ({
        // fail with no pass after it: failed/no-green-after-red
        "TP-1": [{ commit: s.a, result: "fail", selector: SHARED }],
        // green without red: unproven/no-red
        "TP-2": [
          { commit: s.a, selector: SHARED },
          { commit: s.b, selector: SHARED },
        ],
      }),
    );
    expect(verdictOf(report, "TP-1")).toEqual({
      state: "failed",
      reason: "no-green-after-red",
    });
    expect(verdictOf(report, "TP-2")).toEqual({
      state: "unproven",
      reason: "no-red",
    });
  });

  it("a shared selector does not touch a red-first row without evidence", async () => {
    const { report } = await run(
      binding("TP-1", SHARED) + binding("TP-2", SHARED),
      () => ({}),
    );
    expect(verdictOf(report, "TP-1")).toEqual({
      state: "unproven",
      reason: "no-evidence-file",
    });
  });

  it.each([
    ["inner whitespace", "auth spec", "auth  spec"],
    ["trailing whitespace", "auth spec", "auth spec "],
  ])(
    "selectors that differ only in %s do not share (exact string equality)",
    async (_name, first, second) => {
      // Quoted: a plain YAML scalar would lose the trailing space.
      const quoted = (id: string, selector: string) =>
        `${id}:\n  status: new\n  selector: ${JSON.stringify(selector)}\n`;
      const { report } = await run(
        quoted("TP-1", first) + quoted("TP-2", second),
        (s) => ({
          "TP-1": redThenGreen(s, first),
          "TP-2": redThenGreen(s, second),
        }),
      );
      expect(verdictOf(report, "TP-1").reason).toBe("red-then-green");
      expect(verdictOf(report, "TP-2").reason).toBe("red-then-green");
    },
  );

  it.each([
    [
      "measurement",
      "TP-4",
      PLAN.slice(PLAN.indexOf("- id: TP-4"), PLAN.indexOf("- id: TP-5")),
    ],
    [
      "runtime",
      "TP-6",
      PLAN.slice(PLAN.indexOf("- id: TP-6"), PLAN.indexOf("- id: TP-7")),
    ],
  ])(
    "a %s row bound to the same selector downgrades the red-first row",
    async (_kind, id, row) => {
      const plan = redFirstRow("TP-1") + redFirstRow("TP-2") + STATIC_ROW + row;
      const { report } = await run(
        binding("TP-1", SHARED) +
          binding("TP-2", "auth session expired") +
          binding(id, SHARED),
        (s) => ({
          "TP-1": redThenGreen(s, SHARED),
          "TP-2": redThenGreen(s, "auth session expired"),
        }),
        plan,
      );
      expect(verdictOf(report, "TP-1")).toEqual({
        state: "unproven",
        reason: "shared-selector",
      });
      expect(verdictOf(report, "TP-2")).toEqual({
        state: "proven",
        reason: "red-then-green",
      });
    },
  );

  it("a binding for an id that is not a test-plan row does not make a selector shared", async () => {
    const { report } = await run(
      binding("TP-1", SHARED) + binding("TP-9", SHARED),
      (s) => ({ "TP-1": redThenGreen(s, SHARED) }),
    );
    expect(verdictOf(report, "TP-1")).toEqual({
      state: "proven",
      reason: "red-then-green",
    });
  });

  it("static rows never share: a static row whose binding carries the selector does not count", async () => {
    const { report } = await run(
      binding("TP-1", SHARED) + binding("TP-3", SHARED),
      (s) => ({ "TP-1": redThenGreen(s, SHARED) }),
    );
    expect(verdictOf(report, "TP-1")).toEqual({
      state: "proven",
      reason: "red-then-green",
    });
  });

  it("the default scenario selectors are distinct, so its red-first row stays proven", async () => {
    expect(SELECTORS["TP-1"]).not.toBe(SELECTORS["TP-2"]);
    const s = await scenario();
    writeEvidence(s.repo, "TP-1", [
      { commit: s.a, result: "fail" },
      { commit: s.b },
    ]);
    expect(verdictOf(await reportIn(s), "TP-1")).toEqual({
      state: "proven",
      reason: "red-then-green",
    });
  });
});
