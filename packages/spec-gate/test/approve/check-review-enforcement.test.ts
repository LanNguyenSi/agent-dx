/**
 * `review_enforcement` of `.spec-gate/config.yaml` and condition 6: one case
 * per level (absent, `require`, `report`) and host answer (`enforced`,
 * `not-enforced`, `unknown`), before and after the merge.
 *
 * - Absent and `require` are today's check: anything but `enforced` fails.
 * - `report` lets one answer through, `unknown`: the condition holds, says
 *   that the enforcement could not be verified, and the report carries the
 *   gap `review-enforcement-unverified`.
 * - `not-enforced` and a host that fails to answer fail under every level.
 * - The level is read at the tip of the default branch, never at the head.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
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

const LEVELS = ["absent", "require", "report"] as const;
type Level = (typeof LEVELS)[number];

/** The settings of the default branch with the level written as `level` says. */
const configOf = (level: Level): string =>
  level === "absent" ? CONFIG : `${CONFIG}review_enforcement: ${level}\n`;

const UNVERIFIED = "could not be verified";
const MAY_MERGE = "a merge without a review may be possible";

/** The report says the enforcement was not verified: condition 6 holds and the gap names it. */
function expectUnverified(report: ApproveReport, paths: string[]): void {
  expect(cond(report, 6)).toMatchObject({ ok: true, code: "ok" });
  const message = cond(report, 6).message;
  expect(message).toContain(UNVERIFIED);
  expect(message).toContain(MAY_MERGE);
  expect(message).toContain("review_enforcement");
  for (const path of paths) expect(message).toContain(path);
  const gaps = report.gaps.filter(
    (gap) => gap.code === REVIEW_ENFORCEMENT_UNVERIFIED_GAP,
  );
  expect(gaps).toHaveLength(1);
  expect(gaps[0]!.message).toContain("condition 6");
  expect(gaps[0]!.message).toContain(MAY_MERGE);
  for (const path of paths) expect(gaps[0]!.message).toContain(path);
}

/** The report carries no word of an unverified enforcement. */
function expectNoGap(report: ApproveReport): void {
  expect(report.gaps.map((gap) => gap.code)).not.toContain(
    REVIEW_ENFORCEMENT_UNVERIFIED_GAP,
  );
  expect(cond(report, 6).message).not.toContain(MAY_MERGE);
}

/** Condition 6 fails as it does without the key. */
function expectNotEnforced(report: ApproveReport): void {
  expect(cond(report, 6)).toMatchObject({
    ok: false,
    code: "approval-not-enforced",
  });
  expect(failing(report)).toEqual([6]);
  expect(report.approved).toBe(false);
  expect(report.approve_reported).toBe(true);
  expectNoGap(report);
}

describe(
  "review_enforcement and condition 6, open pull request",
  { timeout: 120_000 },
  () => {
    const OPEN = {} as Record<Level, Scenario>;

    beforeAll(async () => {
      for (const level of LEVELS) {
        OPEN[level] = keep(await build({ config: configOf(level) }));
      }
    }, 180_000);

    it.each(LEVELS)(
      "%s, the host says enforced: approved, no gap",
      async (level) => {
        const report = await check(OPEN[level]);
        expect(codes(report)).toEqual(ALL_OK);
        expect(report.approved).toBe(true);
        expect(report.approve_reported).toBe(false);
        expect(report.gaps).toEqual([]);
        expect(cond(report, 6).message).toBe(
          "the host enforces a review for specs/ and .spec-gate/",
        );
      },
    );

    it.each(LEVELS)(
      "%s, the host says not-enforced: approval-not-enforced",
      async (level) => {
        expectNotEnforced(
          await check(OPEN[level], { enforcement: "not-enforced" }),
        );
      },
    );

    it.each(["absent", "require"] as const)(
      "%s, the host says unknown: approval-not-enforced, as before",
      async (level) => {
        const report = await check(OPEN[level], { enforcement: "unknown" });
        expectNotEnforced(report);
        expect(cond(report, 6).message).toContain(
          "unknown counts as not enforced",
        );
      },
    );

    it("report, the host says unknown: condition 6 holds, the spec is approved and the gap says what was not verified", async () => {
      const report = await check(OPEN.report, { enforcement: "unknown" });
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(report.approve_reported).toBe(false);
      expectUnverified(report, ["specs/", ".spec-gate/"]);
      expect(report.gaps).toHaveLength(1);
    });

    it.each([
      ["specs/", { "specs/": "unknown", ".spec-gate/": "enforced" }],
      [".spec-gate/", { "specs/": "enforced", ".spec-gate/": "unknown" }],
    ])(
      "report, only %s unknown and the other enforced: holds, and only that path is named",
      async (path, enforcement) => {
        const report = await check(OPEN.report, { enforcement });
        expect(report.approved).toBe(true);
        expectUnverified(report, [path]);
        const other = path === "specs/" ? ".spec-gate/" : "specs/";
        expect(report.gaps[0]!.message).not.toContain(other);
        // The message of the condition names the unverified path only.
        expect(cond(report, 6).message).not.toContain(other);
      },
    );

    it.each([
      [
        "specs/ unknown, .spec-gate/ not-enforced",
        { "specs/": "unknown", ".spec-gate/": "not-enforced" },
      ],
      [
        "specs/ not-enforced, .spec-gate/ unknown",
        { "specs/": "not-enforced", ".spec-gate/": "unknown" },
      ],
      [
        "specs/ not-enforced, .spec-gate/ enforced",
        { "specs/": "not-enforced", ".spec-gate/": "enforced" },
      ],
      [
        "specs/ enforced, .spec-gate/ not-enforced",
        { "specs/": "enforced", ".spec-gate/": "not-enforced" },
      ],
    ])(
      "report, %s: one path the host read as not enforced fails the condition",
      async (_what, enforcement) => {
        const report = await check(OPEN.report, { enforcement });
        expectNotEnforced(report);
        // Under report an unknown path is not what fails the condition.
        const message = cond(report, 6).message;
        expect(message).not.toContain("unknown counts as not enforced");
        expect(message).toContain(
          "review_enforcement is report, so a path the host could not read does not fail the condition by itself: the path with no required review does",
        );
      },
    );

    it.each(["absent", "require"] as const)(
      "%s, one path unknown and one not-enforced: the message says that unknown counts as not enforced",
      async (level) => {
        const report = await check(OPEN[level], {
          enforcement: { "specs/": "unknown", ".spec-gate/": "not-enforced" },
        });
        expectNotEnforced(report);
        const message = cond(report, 6).message;
        expect(message).toContain("unknown counts as not enforced");
        expect(message).not.toContain("review_enforcement is report");
      },
    );

    const boom = () => {
      throw new Error("the host did not answer");
    };

    it.each([
      ["throws for specs/", { "specs/": boom, ".spec-gate/": "unknown" }],
      ["throws for .spec-gate/", { "specs/": "unknown", ".spec-gate/": boom }],
      ["returns another word", () => "UNKNOWN"],
    ])(
      "report, reviewEnforcement %s: host-failed, never the reported level",
      async (_what, enforcement) => {
        const report = await check(OPEN.report, { enforcement });
        expect(cond(report, 6)).toMatchObject({
          ok: false,
          code: "host-failed",
        });
        expect(report.approved).toBe(false);
        expect(report.approve_reported).toBe(false);
        expectNoGap(report);
      },
    );

    it("report, the last change under .spec-gate/ fails to answer: host-failed although the enforcement is unknown", async () => {
      const report = await check(OPEN.report, {
        enforcement: "unknown",
        configCommit: boom,
      });
      expect(cond(report, 6)).toMatchObject({ ok: false, code: "host-failed" });
      expect(report.approved).toBe(false);
      expectNoGap(report);
    });

    it("report, unknown and no approval on the head: the level approves nothing by itself", async () => {
      const report = await check(OPEN.report, {
        enforcement: "unknown",
        reviews: [review("alice", "APPROVED", OPEN.report.draft)],
      });
      expect(cond(report, 6).ok).toBe(true);
      expect(cond(report, 1).ok).toBe(false);
      expect(report.approved).toBe(false);
      expect(report.approve_reported).toBe(false);
      // The gap is about condition 6 and stands whatever the others say.
      expectUnverified(report, ["specs/", ".spec-gate/"]);
    });

    it("report, unknown, the approver is the author: condition 2 fails as before", async () => {
      const report = await check(OPEN.report, {
        enforcement: "unknown",
        reviews: [review("dev", "APPROVED", OPEN.report.head)],
      });
      expect(cond(report, 2).ok).toBe(false);
      expect(report.approved).toBe(false);
    });

    it("report, unknown, the approver is an agent identity: condition 2 fails as before", async () => {
      const report = await check(OPEN.report, {
        enforcement: "unknown",
        reviews: [review("spec-bot", "APPROVED", OPEN.report.head)],
      });
      expect(cond(report, 2).ok).toBe(false);
      expect(report.approved).toBe(false);
    });
  },
);

describe(
  "review_enforcement is read at the tip of the default branch",
  { timeout: 120_000 },
  () => {
    it("a head that writes report while the tip says nothing is judged by require, and condition 7 fails", async () => {
      const s = await build();
      const head = await s.repo.commit(
        { ".spec-gate/config.yaml": configOf("report") },
        "the pull request lowers its own level",
      );
      const report = await check(
        { ...s, head },
        {
          enforcement: "unknown",
          reviews: [review("alice", "APPROVED", head)],
        },
      );
      expect(cond(report, 6)).toMatchObject({
        ok: false,
        code: "approval-not-enforced",
      });
      expect(cond(report, 7)).toMatchObject({
        ok: false,
        code: "spec-changes-config",
      });
      expect(report.approved).toBe(false);
      expectNoGap(report);
    });

    it("a head that writes report while the tip says require is judged by require", async () => {
      const s = await build({ config: configOf("require") });
      const head = await s.repo.commit(
        { ".spec-gate/config.yaml": configOf("report") },
        "the pull request lowers its own level",
      );
      const report = await check(
        { ...s, head },
        {
          enforcement: "unknown",
          reviews: [review("alice", "APPROVED", head)],
        },
      );
      // The final lint of condition 4 reports the same change.
      expect(failing(report)).toEqual([4, 6, 7]);
      expect(cond(report, 6).code).toBe("approval-not-enforced");
      expectNoGap(report);
    });

    it("a head that writes require while the tip says report is judged by report, and condition 7 still fails", async () => {
      const s = await build({ config: configOf("report") });
      const head = await s.repo.commit(
        { ".spec-gate/config.yaml": configOf("require") },
        "the pull request raises the level",
      );
      const report = await check(
        { ...s, head },
        {
          enforcement: "unknown",
          reviews: [review("alice", "APPROVED", head)],
        },
      );
      // The final lint of condition 4 reports the same change.
      expect(failing(report)).toEqual([4, 7]);
      expect(cond(report, 7).code).toBe("spec-changes-config");
      expect(report.approved).toBe(false);
      expectUnverified(report, ["specs/", ".spec-gate/"]);
    });
  },
);

describe(
  "review_enforcement with a value the settings do not know",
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
      ["an unknown word", "review_enforcement: never\n"],
      ["another case", "review_enforcement: Report\n"],
      ["a boolean", "review_enforcement: true\n"],
      ["no value", "review_enforcement:\n"],
      ["a list", "review_enforcement: [report]\n"],
    ])(
      "%s: the settings are invalid, and an unknown enforcement is not let through",
      async (_what, line) => {
        const s = await settingsBecome(line);
        const report = await check(s, { enforcement: "unknown" });
        expect(cond(report, 2).code).toBe("config-invalid");
        expect(cond(report, 5).code).toBe("config-invalid");
        expect(cond(report, 6)).toMatchObject({
          ok: false,
          code: "approval-not-enforced",
        });
        expect(report.approved).toBe(false);
        expectNoGap(report);
      },
    );

    it("an invalid key beside report: the level of a file that does not parse is not used", async () => {
      const s = await settingsBecome(
        "review_enforcement: report\nquestions: 7\n",
      );
      const report = await check(s, { enforcement: "unknown" });
      expect(cond(report, 2).code).toBe("config-invalid");
      expect(cond(report, 6).code).toBe("approval-not-enforced");
      expectNoGap(report);
    });
  },
);

describe(
  "review_enforcement and condition 6, after the merge",
  { timeout: 120_000 },
  () => {
    const MERGED = {} as Record<Level, Landed>;

    beforeAll(async () => {
      for (const level of LEVELS) {
        MERGED[level] = keepLanded(
          await land(await build({ config: configOf(level) }), "squash"),
        );
      }
    }, 240_000);

    it.each(LEVELS)(
      "%s, the host says enforced: approved, no gap",
      async (level) => {
        const report = await checkLanded(MERGED[level]);
        expect(report.mode).toBe("merged");
        expect(codes(report)).toEqual(ALL_OK);
        expect(report.approved).toBe(true);
        expect(report.gaps).toEqual([]);
      },
    );

    it.each(LEVELS)(
      "%s, the host says not-enforced: approval-not-enforced",
      async (level) => {
        expectNotEnforced(
          await checkLanded(MERGED[level], { enforcement: "not-enforced" }),
        );
      },
    );

    it.each(["absent", "require"] as const)(
      "%s, the host says unknown: approval-not-enforced, as before",
      async (level) => {
        expectNotEnforced(
          await checkLanded(MERGED[level], { enforcement: "unknown" }),
        );
      },
    );

    it("report, the host says unknown: condition 6 holds, approved, with the gap", async () => {
      const report = await checkLanded(MERGED.report, {
        enforcement: "unknown",
      });
      expect(report.mode).toBe("merged");
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(report.approve_reported).toBe(false);
      expectUnverified(report, ["specs/", ".spec-gate/"]);
      expect(report.gaps).toHaveLength(1);
    });

    it("report, one path unknown and one not-enforced: fails", async () => {
      expectNotEnforced(
        await checkLanded(MERGED.report, {
          enforcement: { "specs/": "unknown", ".spec-gate/": "not-enforced" },
        }),
      );
    });

    it("report, the host fails to answer: host-failed", async () => {
      const report = await checkLanded(MERGED.report, {
        enforcement: () => {
          throw new Error("the host did not answer");
        },
      });
      expect(cond(report, 6)).toMatchObject({ ok: false, code: "host-failed" });
      expect(report.approved).toBe(false);
      expectNoGap(report);
    });
  },
);

describe(
  "review_enforcement, after the merge of a pull request that wrote the key",
  { timeout: 240_000 },
  () => {
    it("the head wrote report and the host says unknown: the tip now holds that level, and conditions 2 and 7 keep the spec unapproved", async () => {
      const s = await build();
      const head = await s.repo.commit(
        { ".spec-gate/config.yaml": configOf("report") },
        "the pull request lowers the level",
      );
      const merged = keepLanded(await land({ ...s, head }, "squash"));
      const report = await checkLanded(merged, {
        enforcement: "unknown",
        reviews: [review("alice", "APPROVED", head)],
      });
      expect(report.mode).toBe("merged");
      expect(report.approved).toBe(false);
      expect(failing(report)).toEqual([2, 7]);
      expect(cond(report, 2).code).toBe("config-in-merge");
      expect(cond(report, 7).code).toBe("spec-changes-config");
      // Condition 6 and the gap follow the level the merge put on the tip.
      expectUnverified(report, ["specs/", ".spec-gate/"]);
    });
  },
);
