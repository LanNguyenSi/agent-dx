/**
 * The check after the merge: an approval submitted before the last change
 * of the branch the pull request targets does not count.
 *
 * The claim. After the merge an approval counts for conditions 1, 2 and 3
 * only when the host's own record of the changes of the target of the pull
 * request proves that no change happened at or after the review. With C the
 * seconds of every change on record and R the second of the review, every c
 * in C must be less than R - 10 (`REVIEW_ORDER_MARGIN_SECONDS`). Only then
 * is the record of the target branch the record of the branch the reviewer
 * was shown the pull request against, and the rule of
 * `check-merged-order.test.ts` decides.
 *
 * | the record of the changes of the target | the approval                              |
 * |-----------------------------------------|-------------------------------------------|
 * | read, no change                         | the rule of the target branch decides     |
 * | read, every change before R - 10        | the rule of the target branch decides     |
 * | read, a change in R - 10 to R           | `review-order-unknown`                    |
 * | read, a change after R                  | `approved-before-retarget`                |
 * | not read                                | `review-order-unknown`                    |
 *
 * Not read: the host throws or rejects, has no such method, answers with
 * something that is no list, or with a list of which one entry is no change
 * with a time (`facts.test.ts` has every such answer; here one of each kind
 * goes through the whole check). The bounds of the margin are those of
 * `orderToReview` (`binding.test.ts`). The open mode asks no such question.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { checkApproval } from "../../src/approve/index.js";
import { REVIEW_ORDER_MARGIN_SECONDS } from "../../src/approve/binding.js";
import type { HostAdapter, HostRefUpdate } from "../../src/host/index.js";
import { git } from "../canonical/helpers.js";
import { SPEC_REL } from "../lint/git-helpers.js";
import {
  NO_COMMIT,
  build,
  check,
  checkLanded,
  codes,
  cond,
  failing,
  hostFor,
  keepLanded,
  land,
  landedPull,
  moved,
  requestFor,
  retargeted,
  review,
  sneaky,
  sneakyRecord,
  type HostSays,
  type Landed,
} from "./helpers.js";

const ALL_OK = Array(8).fill("ok") as string[];

/**
 * A pull request whose approver was shown no change of the spec while the
 * default branch held it as proposed (`sneaky`): its record says the
 * default branch moved to the draft at 10:20 and the merge was at 10:40. A
 * review at 10:25 counts by the rule of the target branch, one at 10:00
 * does not.
 */
let MOVED_UNDER: Landed & { held: string; drafted: string; pre: string };

/**
 * A stacked pull request. The branch below it brings the proposed spec
 * (`below`); the pull request adds one commit on top, a typo fix. Against
 * the branch below it shows `README.md` alone. Then its target is changed
 * to the default branch, against which it shows the spec too, and it is
 * squashed there. `pre` is the commit the default branch pointed to before
 * the merge.
 */
let STACKED: Landed & { below: string; pre: string };

beforeAll(async () => {
  const m = await sneaky("squash", "fast-forward");
  MOVED_UNDER = {
    ...keepLanded(m),
    held: m.held,
    drafted: m.drafted,
    pre: m.pre,
  };
  const s = await build();
  const below = s.head;
  await s.repo.commit({ "README.md": "two\n" }, "typo");
  const landed = await land(s, "squash");
  const pre = await landed.repo.sh("rev-parse", `${landed.merge}~1`);
  STACKED = { ...keepLanded(landed), below, pre };
}, 180_000);

/** The record of the default branch for `STACKED`: created at the settings commit, moved on at 10:30, merged at 10:40. */
const stackedRecord = (): HostRefUpdate[] => [
  moved(STACKED.pre, STACKED.merge, "10:40", "pr_merge"),
  moved(STACKED.c1, STACKED.pre, "10:30"),
  moved(NO_COMMIT, STACKED.c1, "09:00", "branch_creation"),
];

const subject = (m: Landed, login = "alice"): string =>
  `the approval of the commit ${m.head} by ${login} does not count`;

/** The message of a condition for which the one approval, by alice, has no known place. */
const unknown = (m: Landed, why: string): string =>
  `no approving review of the head commit counts: ${subject(m)}: the commit the target branch pointed to when it was submitted is not known (${why}). An approval whose place in the order of the target branch is unknown is never taken for one of a pull request that showed the spec`;

/** The reason of an approval submitted before the change of the target the host records at `at`. */
const before = (m: Landed, at: string, login = "alice"): string =>
  `${subject(m, login)}: the host records a change of the branch the pull request targets at ${at}, after the review was submitted. The review was of the pull request as it was shown against the target it had then, and a later change of the target does not make the approval one of what the pull request brought to the branch it was merged into`;

/** The message of a condition for which the one approval, by alice, was submitted before that change. */
const retarget = (m: Landed, at: string): string =>
  `no approving review of the head commit counts: ${before(m, at)}`;

const CHANGES_NOT_REPORTED =
  "the host adapter did not report the changes of the target of the pull request";
const UPDATES_NOT_REPORTED =
  "the host adapter did not report the updates of the target branch";
const CHANGE_WITHIN_MARGIN = `a change of the target of the pull request lies in the second of the review or in the ${REVIEW_ORDER_MARGIN_SECONDS} seconds before it, and which of the two came first is not told`;

/**
 * Runs the check for `MOVED_UNDER` with one approval by alice, submitted at
 * 10:25:00 unless `submittedAt` says otherwise, and `changes` as what the
 * host says about the changes of the target.
 */
async function movedUnder(
  changes: unknown,
  submittedAt = "2024-05-01T10:25:00Z",
  says: HostSays = {},
) {
  return checkLanded(MOVED_UNDER, {
    reviews: [
      { ...review("alice", "APPROVED", MOVED_UNDER.head), submittedAt },
    ],
    targetRefUpdates: sneakyRecord(MOVED_UNDER),
    targetChanges: changes,
    ...says,
  });
}

type Verdict =
  | { counts: true }
  | { code: "review-order-unknown"; why: string }
  | { code: "approved-before-retarget"; at: string };

/** Checks `report` of `m` against the verdict on its one approval, by alice. */
function expectVerdict(
  m: Landed,
  report: Awaited<ReturnType<typeof movedUnder>>,
  verdict: Verdict,
): void {
  if ("counts" in verdict) {
    expect(codes(report)).toEqual(ALL_OK);
    expect(report.approved).toBe(true);
    return;
  }
  const message =
    verdict.code === "review-order-unknown"
      ? unknown(m, verdict.why)
      : retarget(m, verdict.at);
  for (const condition of [1, 2, 3] as const) {
    expect(cond(report, condition)).toEqual({
      condition,
      name: cond(report, condition).name,
      ok: false,
      code: verdict.code,
      message,
    });
  }
  expect(failing(report)).toEqual([1, 2, 3]);
  expect(report.approved).toBe(false);
  expect(report.approve_reported).toBe(false);
  // The report still lists the approval: the account is an approver.
  expect(report.approvals).toEqual([
    { login: "alice", commit: m.head, at_head: true, problem: null },
  ]);
}

describe(
  "the truth table of a change of the target",
  { timeout: 60_000 },
  () => {
    /** One row per line of the table, and per bound of a line. The review is at 10:25:00. */
    const TABLE: {
      what: string;
      changes: unknown;
      /** The time of the review, when it is not 10:25:00. */
      submittedAt?: string;
      verdict: Verdict;
    }[] = [
      {
        what: "read, no change: the rule of the target branch decides, and the approval counts",
        changes: [],
        verdict: { counts: true },
      },
      {
        what: "read, one change long before the review: the rule of the target branch decides",
        changes: [retargeted("09:30")],
        verdict: { counts: true },
      },
      {
        what: "read, every change before the margin, the newest 11 seconds before the review: the rule of the target branch decides",
        changes: [
          retargeted("08:00"),
          retargeted("09:30"),
          retargeted("10:24:49"),
        ],
        verdict: { counts: true },
      },
      {
        what: "read, a change 10 seconds before the review, the far bound of the margin: no order",
        changes: [retargeted("10:24:50")],
        verdict: { code: "review-order-unknown", why: CHANGE_WITHIN_MARGIN },
      },
      {
        what: "read, a change in the second of the review: no order",
        changes: [retargeted("10:25:00")],
        verdict: { code: "review-order-unknown", why: CHANGE_WITHIN_MARGIN },
      },
      {
        what: "read, a change in the second of the review, written with a fraction and an offset: no order",
        changes: [{ at: "2024-05-01T12:25:00.900+02:00" }],
        verdict: { code: "review-order-unknown", why: CHANGE_WITHIN_MARGIN },
      },
      {
        what: "read, a change in the second of a review that is later in that second by a fraction: no order",
        submittedAt: "2024-05-01T10:25:00.999Z",
        changes: [retargeted("10:25:00")],
        verdict: { code: "review-order-unknown", why: CHANGE_WITHIN_MARGIN },
      },
      {
        what: "read, a change in the margin beside changes long before the review: one is enough",
        changes: [
          retargeted("09:30"),
          retargeted("10:24:55"),
          retargeted("08:00"),
        ],
        verdict: { code: "review-order-unknown", why: CHANGE_WITHIN_MARGIN },
      },
      {
        what: "read, a change one second after the review: the approval came first",
        changes: [retargeted("10:25:01")],
        verdict: {
          code: "approved-before-retarget",
          at: "2024-05-01T10:25:01Z",
        },
      },
      {
        what: "read, a change in the second after a review that is late in its own second: the approval came first",
        submittedAt: "2024-05-01T10:25:00.999Z",
        changes: [retargeted("10:25:01")],
        verdict: {
          code: "approved-before-retarget",
          at: "2024-05-01T10:25:01Z",
        },
      },
      {
        what: "read, a change long after the review: the approval came first",
        changes: [retargeted("10:39")],
        verdict: {
          code: "approved-before-retarget",
          at: "2024-05-01T10:39:00Z",
        },
      },
      {
        what: "read, a change after the review beside changes long before it: one is enough",
        changes: [
          retargeted("09:30"),
          retargeted("10:30"),
          retargeted("08:00"),
        ],
        verdict: {
          code: "approved-before-retarget",
          at: "2024-05-01T10:30:00Z",
        },
      },
      {
        what: "read, a change the host records after the merge: after the review all the same",
        changes: [retargeted("10:45")],
        verdict: {
          code: "approved-before-retarget",
          at: "2024-05-01T10:45:00Z",
        },
      },
      {
        what: "not read, the host throws",
        changes: () => {
          throw new Error("token=SECRET https://host.example/api");
        },
        verdict: { code: "review-order-unknown", why: CHANGES_NOT_REPORTED },
      },
      {
        what: "not read, the host answers null",
        changes: null,
        verdict: { code: "review-order-unknown", why: CHANGES_NOT_REPORTED },
      },
      {
        what: "not read, one entry is no change: a time alone, after changes long before the review",
        changes: [retargeted("09:30"), "2024-05-01T09:31:00Z"],
        verdict: { code: "review-order-unknown", why: CHANGES_NOT_REPORTED },
      },
      {
        what: "not read, one entry has no time",
        changes: [retargeted("09:30"), { event: "base_ref_changed" }],
        verdict: { code: "review-order-unknown", why: CHANGES_NOT_REPORTED },
      },
    ];

    it.each(TABLE.map((row) => [row.what, row] as const))(
      "%s",
      async (_what, row) => {
        const report = await movedUnder(row.changes, row.submittedAt);
        expectVerdict(MOVED_UNDER, report, row.verdict);
        expect(JSON.stringify(report)).not.toContain("SECRET");
      },
    );

    it("not read, the host has no such method: review-order-unknown, never approved", async () => {
      const good = hostFor(MOVED_UNDER, {
        pullRequest: landedPull(MOVED_UNDER),
        reviews: [review("alice", "APPROVED", MOVED_UNDER.head, 25)],
        targetRefUpdates: sneakyRecord(MOVED_UNDER),
      });
      const host = {
        ...good,
        targetChanges: undefined,
      } as unknown as HostAdapter;
      const result = await checkApproval(
        requestFor(MOVED_UNDER, host, { merged: true }),
      );
      if (result.kind !== "report") throw new Error(result.message);
      expectVerdict(MOVED_UNDER, result.report, {
        code: "review-order-unknown",
        why: CHANGES_NOT_REPORTED,
      });
    });

    it("the rule of the target branch decides, and can decide against the approval: no change of the target makes an approval count", async () => {
      // At 10:00 the default branch still held the proposed spec.
      const report = await movedUnder(
        [retargeted("09:30")],
        "2024-05-01T10:00:00Z",
      );
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition).code).toBe("approved-before-base-move");
      }
      expect(report.approved).toBe(false);
    });
  },
);

describe("which reason an approval gets", { timeout: 60_000 }, () => {
  it("several changes after the review: the message names the newest one, wherever it stands in the list of the host", async () => {
    for (const changes of [
      [retargeted("10:26"), retargeted("10:38"), retargeted("10:31")],
      [retargeted("10:38"), retargeted("10:31"), retargeted("10:26")],
      [retargeted("10:31"), retargeted("10:26"), retargeted("10:38")],
    ]) {
      expectVerdict(MOVED_UNDER, await movedUnder(changes), {
        code: "approved-before-retarget",
        at: "2024-05-01T10:38:00Z",
      });
    }
  });

  it("a change after the review and a change in the margin before it: approved-before-retarget, the change that is known to be later", async () => {
    for (const changes of [
      [retargeted("10:24:55"), retargeted("10:30")],
      [retargeted("10:30"), retargeted("10:24:55")],
    ]) {
      expectVerdict(MOVED_UNDER, await movedUnder(changes), {
        code: "approved-before-retarget",
        at: "2024-05-01T10:30:00Z",
      });
    }
  });

  it("a change after a review the target branch would refuse as well: approved-before-retarget, the changes of the target are asked first", async () => {
    // At 10:00 the default branch held the proposed spec: read against it,
    // the approval is approved-before-base-move.
    const report = await movedUnder(
      [retargeted("10:10")],
      "2024-05-01T10:00:00Z",
    );
    expectVerdict(MOVED_UNDER, report, {
      code: "approved-before-retarget",
      at: "2024-05-01T10:10:00Z",
    });
  });

  it("a change in the margin of a review the target branch would refuse: review-order-unknown, which branch was the target is asked first", async () => {
    const report = await movedUnder(
      [retargeted("09:59:55")],
      "2024-05-01T10:00:00Z",
    );
    expectVerdict(MOVED_UNDER, report, {
      code: "review-order-unknown",
      why: CHANGE_WITHIN_MARGIN,
    });
  });

  it("neither record is reported: review-order-unknown, naming the record of the target branch", async () => {
    const boom = () => {
      throw new Error("token=SECRET");
    };
    const report = await movedUnder(boom, undefined, {
      targetRefUpdates: boom,
    });
    expectVerdict(MOVED_UNDER, report, {
      code: "review-order-unknown",
      why: UPDATES_NOT_REPORTED,
    });
  });

  it("the record of the target branch is not reported and a change follows the review: review-order-unknown, never a pass", async () => {
    const report = await movedUnder([retargeted("10:30")], undefined, {
      targetRefUpdates: null,
    });
    expectVerdict(MOVED_UNDER, report, {
      code: "review-order-unknown",
      why: UPDATES_NOT_REPORTED,
    });
  });

  it("the record of the target branch says nothing about the review and a change follows it: approved-before-retarget", async () => {
    // A record that begins after the review: alone it is review-order-unknown.
    const report = await movedUnder([retargeted("10:30")], undefined, {
      targetRefUpdates: sneakyRecord(MOVED_UNDER).slice(0, 1),
    });
    expectVerdict(MOVED_UNDER, report, {
      code: "approved-before-retarget",
      at: "2024-05-01T10:30:00Z",
    });
  });
});

describe(
  "the stacked pull request that was approved against the branch below it",
  { timeout: 60_000 },
  () => {
    /** What the host says: the approvals, the record of the default branch, the changes of the target. */
    const says = (
      changes: unknown,
      reviews = [review("alice", "APPROVED", STACKED.head, 0)],
    ): HostSays => ({
      reviews,
      targetRefUpdates: stackedRecord(),
      targetChanges: changes,
    });

    it("the fixture: against the branch below it the pull request shows one file, against the default branch the spec too", async () => {
      expect(
        await git(STACKED.dir, [
          "diff",
          "--name-only",
          `${STACKED.below}...${STACKED.head}`,
        ]),
      ).toBe("README.md");
      const shown = await git(STACKED.dir, [
        "diff",
        "--name-only",
        `${STACKED.c1}...${STACKED.head}`,
      ]);
      expect(shown.split("\n")).toContain(`${SPEC_REL}/spec.md`);
      expect(shown.split("\n")).toContain("README.md");
    });

    it("approved at 10:00, the target changed at 10:15, merged at 10:40: the record of the default branch alone shows an approved pull request that brings the spec; the change of the target shows the approval came first, not approved", async () => {
      // What the record of the default branch says without the change: at
      // 10:00 it pointed to the settings commit, which holds no spec.
      const blind = await checkLanded(STACKED, says([]));
      expect(codes(blind)).toEqual(ALL_OK);
      expect(blind.approved).toBe(true);
      const report = await checkLanded(STACKED, says([retargeted("10:15")]));
      expectVerdict(STACKED, report, {
        code: "approved-before-retarget",
        at: "2024-05-01T10:15:00Z",
      });
    });

    it("the same pull request, approved after the target changed: the reviewer was shown it against the default branch, approved", async () => {
      const report = await checkLanded(
        STACKED,
        says(
          [retargeted("10:15")],
          [review("alice", "APPROVED", STACKED.head, 25)],
        ),
      );
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
    });

    it("a target that changed long before the review: approved", async () => {
      const report = await checkLanded(STACKED, says([retargeted("09:30")]));
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
    });

    it("the time is the one of the account's latest approval: approved again after the change of the target, the approval counts", async () => {
      const report = await checkLanded(
        STACKED,
        says(
          [retargeted("10:15")],
          [
            review("alice", "APPROVED", STACKED.head, 0),
            review("alice", "APPROVED", STACKED.head, 25),
          ],
        ),
      );
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
    });

    it("a comment after the change does not move the approval: its time is not the time of the approval", async () => {
      const report = await checkLanded(
        STACKED,
        says(
          [retargeted("10:15")],
          [
            review("alice", "APPROVED", STACKED.head, 0),
            review("alice", "COMMENTED", STACKED.head, 25),
          ],
        ),
      );
      expect(cond(report, 1).code).toBe("approved-before-retarget");
      expect(report.approved).toBe(false);
    });

    it("the rule is asked per approval: one approver before the change and another after it, approved by the one that was shown the spec, and the other is named", async () => {
      const report = await checkLanded(
        STACKED,
        says(
          [retargeted("10:15")],
          [
            review("alice", "APPROVED", STACKED.head, 0),
            review("bob", "APPROVED", STACKED.head, 25),
          ],
        ),
      );
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(cond(report, 1).message).toBe(
        "1 approving review stands on the head commit; 1 more does not count: alice (approved-before-retarget)",
      );
      expect(cond(report, 2).message).toBe(
        "bob approved the head commit, is in approvers, is not the author and is not an agent identity",
      );
    });

    it("an allowed approver before the change and another account after it are not one allowed approval", async () => {
      const report = await checkLanded(
        STACKED,
        says(
          [retargeted("10:15")],
          [
            review("alice", "APPROVED", STACKED.head, 0),
            review("carol", "APPROVED", STACKED.head, 25),
          ],
        ),
      );
      expect(cond(report, 2)).toMatchObject({
        ok: false,
        code: "approver-not-qualified",
        message:
          "no approver of the head commit counts: carol (not-allowlisted)",
      });
      expect(failing(report)).toEqual([2]);
      expect(report.approved).toBe(false);
    });

    it("no approval counts, each for the change that follows it: the message gives both reasons", async () => {
      const report = await checkLanded(
        STACKED,
        says(
          [retargeted("10:15"), retargeted("10:35")],
          [
            review("bob", "APPROVED", STACKED.head, 25),
            review("alice", "APPROVED", STACKED.head, 0),
          ],
        ),
      );
      expect(report.approvals.map((a) => a.login)).toEqual(["alice", "bob"]);
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition).code).toBe("approved-before-retarget");
      }
      expect(cond(report, 1).message).toBe(
        `no approving review of the head commit counts: ${before(STACKED, "2024-05-01T10:35:00Z", "alice")}; ${before(STACKED, "2024-05-01T10:35:00Z", "bob")}`,
      );
      expect(report.approved).toBe(false);
    });

    it("the host cannot say whether the target changed: review-order-unknown, never approved", async () => {
      const report = await checkLanded(
        STACKED,
        says(() => {
          throw new Error("token=SECRET https://host.example/api");
        }),
      );
      expectVerdict(STACKED, report, {
        code: "review-order-unknown",
        why: CHANGES_NOT_REPORTED,
      });
      expect(JSON.stringify(report)).not.toContain("SECRET");
    });
  },
);

describe("the host is asked for the changes of the target after the merge only", () => {
  it(
    "after the merge: once, after the record of the target branch",
    { timeout: 60_000 },
    async () => {
      const host = hostFor(STACKED, {
        pullRequest: landedPull(STACKED),
        targetRefUpdates: stackedRecord(),
      });
      const result = await checkApproval(
        requestFor(STACKED, host, { merged: true }),
      );
      expect(result).toMatchObject({
        kind: "report",
        report: { mode: "merged", approved: true },
      });
      expect(host.calls).toEqual([
        "pullRequest",
        "reviews",
        "reviewEnforcement specs/",
        "reviewEnforcement .spec-gate/",
        "lastConfigCommit",
        "targetRefUpdates",
        "targetChanges",
      ]);
    },
  );

  it(
    "the open mode is unchanged: the changes are not asked for, and what they would say changes nothing",
    { timeout: 60_000 },
    async () => {
      const s = await build();
      const host = hostFor(s, {
        targetChanges: () => {
          throw new Error("the open mode does not ask for the changes");
        },
      });
      const result = await checkApproval(requestFor(s, host));
      expect(result).toMatchObject({
        kind: "report",
        report: { mode: "open", approved: true },
      });
      expect(host.calls).toEqual([
        "pullRequest",
        "reviews",
        "reviewEnforcement specs/",
        "reviewEnforcement .spec-gate/",
        "lastConfigCommit",
      ]);
      // Changes under which no approval would count after the merge: one
      // after the review, one in its second, and an entry that is no change.
      for (const changes of [
        [retargeted("10:30")],
        [retargeted("10:00")],
        [null],
        null,
      ]) {
        const report = await check(s, { targetChanges: changes });
        expect(codes(report)).toEqual(ALL_OK);
        expect(report.approved).toBe(true);
      }
    },
  );
});
