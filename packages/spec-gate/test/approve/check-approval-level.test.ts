/**
 * `approval` of `.spec-gate/config.yaml`: one case per level (absent,
 * `required`, `none`), before and after the merge.
 *
 * - Absent and `required` are today's check.
 * - `none` never reports an approval: the eight conditions are evaluated as
 *   they always are, `approved` is false whatever they say, and the report
 *   carries the gap `approval-disabled`.
 * - The level is read at the tip of the default branch, never at the head.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  APPROVAL_DISABLED_GAP,
  REVIEW_ENFORCEMENT_UNVERIFIED_GAP,
  type ApproveReport,
} from "../../src/approve/index.js";
import { REMOTE_MAIN } from "../lint/git-helpers.js";
import {
  CONFIG,
  build,
  check,
  checkLanded,
  codes,
  cond,
  failing,
  keep,
  keepLanded,
  land,
  review,
  type Landed,
  type Scenario,
} from "./helpers.js";

const ALL_OK = Array(8).fill("ok") as string[];

const LEVELS = ["absent", "required", "none"] as const;
type Level = (typeof LEVELS)[number];

/** The settings of the default branch with the level written as `level` says. */
const configOf = (level: Level): string =>
  level === "absent" ? CONFIG : `${CONFIG}approval: ${level}\n`;

const gapCodes = (report: ApproveReport): string[] =>
  report.gaps.map((gap) => gap.code);

/**
 * The report says the approval is switched off, and approves nothing.
 * `approveReported` is what `approve_reported` must be: the level does not
 * change it.
 */
function expectDisabled(report: ApproveReport, approveReported = false): void {
  expect(report.approved).toBe(false);
  expect(report.approve_reported).toBe(approveReported);
  const gaps = report.gaps.filter((gap) => gap.code === APPROVAL_DISABLED_GAP);
  expect(gaps).toHaveLength(1);
  expect(gaps[0]!.message).toContain("approval is none");
  expect(gaps[0]!.message).toContain("never reports an approval");
}

describe("approval, open pull request", { timeout: 120_000 }, () => {
  const OPEN = {} as Record<Level, Scenario>;

  beforeAll(async () => {
    for (const level of LEVELS) {
      OPEN[level] = keep(await build({ config: configOf(level) }));
    }
  }, 180_000);

  it.each(["absent", "required"] as const)(
    "%s, every condition holds: approved, no gap",
    async (level) => {
      const report = await check(OPEN[level]);
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(report.gaps).toEqual([]);
    },
  );

  it("none, every condition holds: not approved, and the gap says why", async () => {
    const report = await check(OPEN.none);
    // The conditions are evaluated as they always are.
    expect(codes(report)).toEqual(ALL_OK);
    expect(failing(report)).toEqual([]);
    expectDisabled(report);
    expect(gapCodes(report)).toEqual([APPROVAL_DISABLED_GAP]);
  });

  it.each(["absent", "required"] as const)(
    "%s, a condition fails: not approved, and no word of a switched-off approval",
    async (level) => {
      const report = await check(OPEN[level], { reviews: [] });
      expect(report.approved).toBe(false);
      expect(gapCodes(report)).not.toContain(APPROVAL_DISABLED_GAP);
    },
  );

  it("none, a condition fails: the condition says so, and the gap stands beside it", async () => {
    const report = await check(OPEN.none, { reviews: [] });
    expect(cond(report, 1).ok).toBe(false);
    expectDisabled(report);
  });

  it("none, the host does not enforce the review: condition 6 fails as always, an approve is reported, nothing is approved", async () => {
    const report = await check(OPEN.none, { enforcement: "not-enforced" });
    expect(cond(report, 6).code).toBe("approval-not-enforced");
    // What approve_reported means is not changed by the level.
    expectDisabled(report, true);
  });

  it("none is deterministic: the same report twice", async () => {
    const one = JSON.stringify(await check(OPEN.none));
    const two = JSON.stringify(await check(OPEN.none));
    expect(two).toBe(one);
  });
});

describe("approval beside review_enforcement", { timeout: 120_000 }, () => {
  const both = (reviewEnforcement: string, approval: string): string =>
    `${CONFIG}review_enforcement: ${reviewEnforcement}\napproval: ${approval}\n`;

  it("report and required, the enforcement unknown: approved, with the gap of condition 6 only", async () => {
    const s = keep(await build({ config: both("report", "required") }));
    const report = await check(s, { enforcement: "unknown" });
    expect(report.approved).toBe(true);
    expect(gapCodes(report)).toEqual([REVIEW_ENFORCEMENT_UNVERIFIED_GAP]);
  });

  it("report and none, the enforcement unknown: every condition holds, not approved, both gaps in their order", async () => {
    const s = keep(await build({ config: both("report", "none") }));
    const report = await check(s, { enforcement: "unknown" });
    expect(codes(report)).toEqual(ALL_OK);
    expectDisabled(report);
    expect(gapCodes(report)).toEqual([
      REVIEW_ENFORCEMENT_UNVERIFIED_GAP,
      APPROVAL_DISABLED_GAP,
    ]);
  });

  it("require and none, the enforcement unknown: condition 6 fails, not approved, the gap of the level only", async () => {
    const s = keep(await build({ config: both("require", "none") }));
    const report = await check(s, { enforcement: "unknown" });
    expect(failing(report)).toEqual([6]);
    expect(report.approved).toBe(false);
    expect(gapCodes(report)).toEqual([APPROVAL_DISABLED_GAP]);
  });

  it("require and required, the enforcement unknown: condition 6 fails, no gap", async () => {
    const s = keep(await build({ config: both("require", "required") }));
    const report = await check(s, { enforcement: "unknown" });
    expect(failing(report)).toEqual([6]);
    expect(report.approved).toBe(false);
    expect(report.gaps).toEqual([]);
  });
});

describe(
  "approval is read at the tip of the default branch",
  { timeout: 120_000 },
  () => {
    it("a head that writes none while the tip says nothing: judged by the tip, and condition 7 fails", async () => {
      const s = await build();
      const head = await s.repo.commit(
        { ".spec-gate/config.yaml": configOf("none") },
        "the pull request switches the approval off",
      );
      const report = await check(
        { ...s, head },
        { reviews: [review("alice", "APPROVED", head)] },
      );
      expect(cond(report, 7)).toMatchObject({
        ok: false,
        code: "spec-changes-config",
      });
      // The final lint of condition 4 reports the same change.
      expect(failing(report)).toEqual([4, 7]);
      expect(report.approved).toBe(false);
      expect(gapCodes(report)).not.toContain(APPROVAL_DISABLED_GAP);
    });

    it("a head that writes required while the tip says none: still none, and condition 7 fails", async () => {
      const s = await build({ config: configOf("none") });
      const head = await s.repo.commit(
        { ".spec-gate/config.yaml": configOf("required") },
        "the pull request switches the approval on",
      );
      const report = await check(
        { ...s, head },
        { reviews: [review("alice", "APPROVED", head)] },
      );
      expect(failing(report)).toEqual([4, 7]);
      expectDisabled(report);
    });

    it("a head that drops the key while the tip says none: still none", async () => {
      const s = await build({ config: configOf("none") });
      const head = await s.repo.commit(
        { ".spec-gate/config.yaml": CONFIG },
        "the pull request drops the key",
      );
      const report = await check(
        { ...s, head },
        { reviews: [review("alice", "APPROVED", head)] },
      );
      expect(cond(report, 7).code).toBe("spec-changes-config");
      expectDisabled(report);
    });
  },
);

describe(
  "approval with a value the settings do not know",
  { timeout: 120_000 },
  () => {
    /**
     * The standard pull request, and a default branch that moved on to
     * settings ending in `line` after the spec was proposed: `propose` runs
     * the lint, which refuses settings that do not parse.
     */
    async function settingsBecome(line: string): Promise<Scenario> {
      const s = await build();
      await s.repo.checkout("main");
      const tip = await s.repo.commit(
        { ".spec-gate/config.yaml": `${CONFIG}${line}` },
        "the settings change",
      );
      await s.repo.setRef(REMOTE_MAIN, tip);
      await s.repo.checkout("pr");
      return keep({ ...s, tip });
    }

    it.each([
      ["an unknown word", "approval: sometimes\n"],
      ["another case", "approval: None\n"],
      ["a value of the other key", "approval: report\n"],
      ["a boolean", "approval: false\n"],
      ["no value", "approval:\n"],
      ["a list", "approval: [none]\n"],
    ])(
      "%s: the settings are invalid, nothing is approved, and the value is read as no level",
      async (_what, line) => {
        const report = await check(await settingsBecome(line));
        expect(cond(report, 2).code).toBe("config-invalid");
        expect(cond(report, 5).code).toBe("config-invalid");
        expect(report.approved).toBe(false);
        expect(gapCodes(report)).not.toContain(APPROVAL_DISABLED_GAP);
      },
    );

    it("the default branch moves on to none after the proposal: judged by the tip", async () => {
      const report = await check(await settingsBecome("approval: none\n"));
      expectDisabled(report);
    });
  },
);

describe("approval, after the merge", { timeout: 120_000 }, () => {
  const MERGED = {} as Record<Level, Landed>;

  beforeAll(async () => {
    for (const level of LEVELS) {
      MERGED[level] = keepLanded(
        await land(await build({ config: configOf(level) }), "squash"),
      );
    }
  }, 240_000);

  it.each(["absent", "required"] as const)(
    "%s, every condition holds: approved, no gap",
    async (level) => {
      const report = await checkLanded(MERGED[level]);
      expect(report.mode).toBe("merged");
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(report.gaps).toEqual([]);
    },
  );

  it("none, every condition holds: not approved, and the gap says why", async () => {
    const report = await checkLanded(MERGED.none);
    expect(report.mode).toBe("merged");
    expect(codes(report)).toEqual(ALL_OK);
    expectDisabled(report);
    expect(gapCodes(report)).toEqual([APPROVAL_DISABLED_GAP]);
  });

  it("none, a condition fails: the gap stands beside it", async () => {
    const report = await checkLanded(MERGED.none, {
      enforcement: "not-enforced",
    });
    expect(cond(report, 6).code).toBe("approval-not-enforced");
    expectDisabled(report, true);
  });
});

describe(
  "approval, after the merge of a pull request that wrote the key",
  { timeout: 240_000 },
  () => {
    it("the tip said none and the head wrote required: the tip now says required, and conditions 2 and 7 keep the spec unapproved", async () => {
      const s = await build({ config: configOf("none") });
      const head = await s.repo.commit(
        { ".spec-gate/config.yaml": configOf("required") },
        "the pull request switches the approval on",
      );
      const merged = keepLanded(await land({ ...s, head }, "squash"));
      const report = await checkLanded(merged, {
        reviews: [review("alice", "APPROVED", head)],
      });
      expect(report.mode).toBe("merged");
      expect(report.approved).toBe(false);
      expect(failing(report)).toEqual([2, 7]);
      expect(cond(report, 2).code).toBe("config-in-merge");
      expect(cond(report, 7).code).toBe("spec-changes-config");
      // The gap follows the level the merge put on the tip.
      expect(gapCodes(report)).not.toContain(APPROVAL_DISABLED_GAP);
    });
  },
);
