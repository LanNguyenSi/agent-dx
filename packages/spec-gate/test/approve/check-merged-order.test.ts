/**
 * The check after the merge: an approval counts only when the pull request,
 * as the host showed it when the review was submitted, already brought the
 * spec.
 *
 * The claim. After the merge an approval of the head commit counts for
 * conditions 1, 2 and 3 only when this holds: with D the commit the target
 * branch pointed to at the time of the review, by the host's own record of
 * the updates of that branch, the spec is not in the state judged at the tip
 * (`proposed-tip`) at the one merge base of the approved head and D.
 *
 * | D known | merge bases of the head and D | the spec there     | the approval                         |
 * |---------|-------------------------------|--------------------|--------------------------------------|
 * | yes     | one                           | not `proposed-tip` | counts, the other conditions decide  |
 * | yes     | one                           | `proposed-tip`     | `approved-before-base-move`          |
 * | yes     | none, several                 |                    | `git-failed`, `ambiguous-merge-base` |
 * | no      |                               |                    | `review-order-unknown`               |
 *
 * D is not known when the host fails or answers out of type, when no update
 * on record is older than the review, when an update lies in the second of
 * the review or in the margin before it, when the record does not hold the
 * update of the merge (an entry of kind `pr_merge` or `merge_queue_merge`
 * whose `after` is the merge commit the host reports for the pull request),
 * when no update on record is newer than the review, when the record has a
 * gap between the updates around the review and the update of the merge,
 * and when the commit it names is not in the repository or not in the
 * history of the default ref. The open mode asks no such question.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { specDigestAt } from "../../src/approve/index.js";
import { LintGitError } from "../../src/lint/git/index.js";
import type { HostRefUpdate } from "../../src/host/index.js";
import { git } from "../canonical/helpers.js";
import { REMOTE_MAIN, SPEC_REL } from "../lint/git-helpers.js";
import {
  NO_COMMIT,
  build,
  check,
  checkLanded,
  codes,
  cond,
  editSpec,
  failing,
  hostFor,
  keepLanded,
  land,
  landedPull,
  moved,
  propose,
  requestFor,
  review,
  setStatus,
  sneaky,
  sneakyRecord,
  type HostSays,
  type Landed,
  type MergeHow,
} from "./helpers.js";
import { checkApproval } from "../../src/approve/index.js";

const seam = vi.hoisted(() => ({
  /** Called instead of `mergeBases`; a value other than `undefined` is returned in its place. */
  // eslint-disable-next-line no-unused-vars
  mergeBases: undefined as ((a: string, b: string) => unknown) | undefined,
}));

vi.mock("../../src/approve/git.js", async (original) => {
  const actual = await original<typeof import("../../src/approve/git.js")>();
  return {
    ...actual,
    mergeBases: (repo: string, a: string, b: string) => {
      const instead = seam.mergeBases?.(a, b);
      return instead === undefined
        ? actual.mergeBases(repo, a, b)
        : (instead as string[]);
    },
  };
});

beforeEach(() => {
  seam.mergeBases = undefined;
});

const ALL_OK = Array(8).fill("ok") as string[];

/** A merged pull request of `sneaky`, with the commits its record names. */
type Sneaky = Landed & { held: string; drafted: string; pre: string };

async function keptSneaky(
  how: MergeHow,
  mid: "merge-commit" | "fast-forward",
): Promise<Sneaky> {
  const m = await sneaky(how, mid);
  return {
    ...keepLanded(m),
    held: m.held,
    drafted: m.drafted,
    pre: m.pre,
  };
}

/**
 * The pull request whose approver was shown no change of the spec, squashed
 * after the first commit reached the default branch by fast-forward. Its
 * record: created at `held` at 09:00, moved to the draft at 10:20, merged at
 * 10:40. A review at 10:00 saw `README.md` alone; one at 10:25 saw the
 * status go from draft to proposed.
 */
let MOVED_UNDER: Sneaky;
/** The standard pull request, the first that proposes the spec, merged each way. */
let FIRST: Record<MergeHow, Landed & { pre: string }>;

beforeAll(async () => {
  MOVED_UNDER = await keptSneaky("squash", "fast-forward");
  const each = async (how: MergeHow, before: string) => {
    const m = await land(await build(), how);
    const pre = await m.repo.sh("rev-parse", `${m.merge}${before}`);
    return { ...keepLanded(m), pre };
  };
  FIRST = {
    "merge-commit": await each("merge-commit", "^1"),
    squash: await each("squash", "~1"),
    // Two replayed commits: the default branch stood two steps below.
    rebase: await each("rebase", "~2"),
  };
}, 180_000);

/** The record of a pull request of `FIRST`: created at the settings commit, moved on at 10:30, merged at 10:40. */
const recordOf = (m: Landed & { pre: string }): HostRefUpdate[] => [
  moved(m.pre, m.merge, "10:40", "pr_merge"),
  moved(m.c1, m.pre, "10:30"),
  moved(NO_COMMIT, m.c1, "09:00", "branch_creation"),
];

/** The message of a condition for which the one approval, by alice, does not count. */
const unknown = (m: Landed, why: string): string =>
  `no approving review of the head commit counts: the approval of the commit ${m.head} by alice does not count: the commit the target branch pointed to when it was submitted is not known (${why}). An approval whose place in the order of the target branch is unknown is never taken for one of a pull request that showed the spec`;

const MERGE_NOT_RECORDED =
  "the host's record of the target branch holds no update by which the host merged the pull request (an update of kind pr_merge or merge_queue_merge whose after is its merge commit), so it does not reach the merge, and what it lacks could be a move of the branch before the review";
const NO_NEWER_UPDATE =
  "the host's record of the target branch holds no update newer than the review, so it does not show that it reaches past the review, and what it lacks could be a move of the branch before it; a review submitted after the merge has an order only once the target branch has a later update";

/**
 * The record of `MOVED_UNDER` with a detour between a review at 10:25 and
 * the merge: at 10:30 the branch is forced back to `held`, at 10:35 it is
 * pushed to the draft again, and the merge at 10:40 starts there. A review
 * at 10:25 saw the draft, as in `sneakyRecord`, and two updates lie between
 * it and the update of the merge.
 */
const detour = (m: Sneaky): HostRefUpdate[] => [
  moved(m.drafted, m.merge, "10:40", "pr_merge"),
  moved(m.held, m.drafted, "10:35"),
  moved(m.drafted, m.held, "10:30", "force_push"),
  moved(m.held, m.drafted, "10:20"),
  moved(NO_COMMIT, m.held, "09:00", "branch_creation"),
];

/** Runs the check for `MOVED_UNDER` with one approval by alice at `minute` past 10. */
async function reviewedAt(minute: number, says: HostSays = {}) {
  return checkLanded(MOVED_UNDER, {
    reviews: [review("alice", "APPROVED", MOVED_UNDER.head, minute)],
    targetRefUpdates: sneakyRecord(MOVED_UNDER),
    ...says,
  });
}

describe(
  "the truth table of an approval after the merge",
  { timeout: 60_000 },
  () => {
    it("D known, one merge base, the spec is a draft there: the approval counts, and the pull request is approved", async () => {
      // The review was given after the default branch moved to the draft:
      // the pull request then showed the status go from draft to proposed.
      const report = await reviewedAt(25);
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(cond(report, 1).message).toBe(
        "1 approving review stands on the head commit",
      );
    });

    it("D known, one merge base, the spec is proposed-tip there: approved-before-base-move for conditions 1, 2 and 3", async () => {
      // The same pull request, the same commits, the same approver: only
      // the time of the review differs.
      const report = await reviewedAt(0);
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "approved-before-base-move",
        });
      }
      expect(cond(report, 3).message).toContain(
        `when it was submitted the target branch pointed to ${MOVED_UNDER.held}, and at the merge base ${MOVED_UNDER.held} of the two the spec already was in the state judged at the tip (proposed-tip: proposed, with the digest at the tip)`,
      );
      expect(cond(report, 3).message).toContain(
        `the approval of the commit ${MOVED_UNDER.head} by alice does not count`,
      );
      expect(failing(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
      expect(report.approve_reported).toBe(false);
      // The report still lists the approval: the account is an approver.
      expect(report.approvals).toEqual([
        {
          login: "alice",
          commit: MOVED_UNDER.head,
          at_head: true,
          problem: null,
        },
      ]);
    });

    /**
     * The first pull request, squashed, approved at 10:00: the target branch
     * then pointed to the settings commit, which is not the first parent of
     * the merge. So the merge base of the head and D is read by one call
     * that no other part of the check makes.
     */
    const first = () =>
      checkLanded(FIRST.squash, {
        reviews: [review("alice", "APPROVED", FIRST.squash.head, 0)],
        targetRefUpdates: recordOf(FIRST.squash),
      });
    const asked = (a: string, b: string): boolean =>
      a === FIRST.squash.head && b === FIRST.squash.c1;

    it("D known, no merge base of the head and D: git-failed, never a pass", async () => {
      expect((await first()).approved).toBe(true);
      seam.mergeBases = (a, b) => (asked(a, b) ? [] : undefined);
      const report = await first();
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "git-failed",
          message: `no approving review of the head commit counts: the approval of the commit ${FIRST.squash.head} by alice does not count: it shares no history with the commit ${FIRST.squash.c1} the target branch pointed to when it was submitted; what the pull request showed then is not known`,
        });
      }
      expect(failing(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
    });

    it("D known, several merge bases of the head and D: ambiguous-merge-base, none is picked", async () => {
      // The first of the two is the one merge base there really is: picked,
      // the approval would count.
      seam.mergeBases = (a, b) =>
        asked(a, b) ? [FIRST.squash.c1, FIRST.squash.pre] : undefined;
      const report = await first();
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "ambiguous-merge-base",
          message: `no approving review of the head commit counts: the approval of the commit ${FIRST.squash.head} by alice does not count: it has 2 merge bases with the commit ${FIRST.squash.c1} the target branch pointed to when it was submitted; what the pull request showed then is not read from one of several`,
        });
      }
      expect(failing(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
    });

    it("a read of the merge bases of the head and D that fails: git-failed for the approval, never a pass", async () => {
      seam.mergeBases = (a, b) => {
        if (!asked(a, b)) return undefined;
        throw new LintGitError(
          "git-failed",
          "git could not find the merge bases",
        );
      };
      const report = await first();
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "git-failed",
          message: `no approving review of the head commit counts: the approval of the commit ${FIRST.squash.head} by alice does not count: the repository could not be read (git-failed), and whether the pull request showed the spec when it was submitted is not verified`,
        });
      }
      expect(failing(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
    });

    it("an error that is no git error is not swallowed", async () => {
      seam.mergeBases = (a, b) => {
        if (!asked(a, b)) return undefined;
        throw new TypeError("a defect, not a git failure");
      };
      await expect(first()).rejects.toThrow("a defect, not a git failure");
    });

    const F = "f".repeat(40);
    const NOT_REPORTED =
      "the host adapter did not report the updates of the target branch";
    const NOT_COVERED =
      "the host's record of the target branch holds no update older than the review, so it does not reach back to it";
    const WITHIN_MARGIN =
      "an update of the target branch lies in the second of the review or in the 10 seconds before it, and which of the two came first is not told";
    const GAP =
      "the host's record of the target branch has a gap between the updates the order is read from (the updates around the review and the update of the merge): an update does not start where the update before it ended";

    /**
     * D unknown. Every row keeps the review at 10:25, where the full record
     * makes the approval count: what a row takes away is the only reason it
     * does not.
     */
    const UNKNOWN: {
      what: string;
      // eslint-disable-next-line no-unused-vars
      record: (m: Sneaky) => unknown;
      // eslint-disable-next-line no-unused-vars
      why: (m: Sneaky) => string;
      /** The time of the review, when it is not 10:25:00. */
      submittedAt?: string;
    }[] = [
      {
        what: "the host throws",
        record: () => () => {
          throw new Error("token=SECRET https://host.example/api");
        },
        why: () => NOT_REPORTED,
      },
      {
        what: "the host answers with something that is no list",
        record: (m) => ({ 0: sneakyRecord(m)[0], length: 1 }),
        why: () => NOT_REPORTED,
      },
      {
        what: "the host answers null",
        record: () => null,
        why: () => NOT_REPORTED,
      },
      {
        what: "an entry of the record has a short commit id",
        record: (m) => [
          ...sneakyRecord(m).slice(0, -1),
          moved(NO_COMMIT, m.held.slice(0, 12), "09:00"),
        ],
        why: () => NOT_REPORTED,
      },
      {
        what: "the record is not in order, the newest first",
        record: (m) => [...sneakyRecord(m)].reverse(),
        why: () => NOT_REPORTED,
      },
      {
        what: "the record is empty",
        record: () => [],
        why: () => NOT_COVERED,
      },
      {
        what: "the record begins after the review, as one the host no longer keeps in full",
        record: (m) => sneakyRecord(m).slice(0, 1),
        why: () => NOT_COVERED,
      },
      {
        what: "an update lies in the margin before the review, at its far bound",
        submittedAt: "2024-05-01T10:20:10Z",
        record: (m) => sneakyRecord(m),
        why: () => WITHIN_MARGIN,
      },
      {
        what: "an update carries the second of the review",
        record: (m) => [
          moved(m.pre, m.merge, "10:40", "pr_merge"),
          moved(m.held, m.drafted, "10:25"),
          moved(NO_COMMIT, m.held, "09:00", "branch_creation"),
        ],
        why: () => WITHIN_MARGIN,
      },
      {
        what: "an update carries the second of the review, which is written with a fraction and an offset",
        submittedAt: "2024-05-01T12:20:00.900+02:00",
        record: (m) => sneakyRecord(m),
        why: () => WITHIN_MARGIN,
      },
      {
        what: "the update after the review does not start where the update before it ended",
        record: (m) => [
          moved(m.held, m.merge, "10:40", "pr_merge"),
          moved(m.held, m.drafted, "10:20"),
          moved(NO_COMMIT, m.held, "09:00", "branch_creation"),
        ],
        why: () => GAP,
      },
      {
        what: "the update of the merge does not start where the update before it ended, away from the review: the two updates around the review are whole",
        record: (m) => [
          moved(m.held, m.merge, "10:40", "pr_merge"),
          ...detour(m).slice(1),
        ],
        why: () => GAP,
      },
      {
        what: "an update between the review and the update of the merge does not start where the update before it ended",
        record: (m) => [
          detour(m)[0]!,
          moved(m.c1, m.drafted, "10:35"),
          ...detour(m).slice(2),
        ],
        why: () => GAP,
      },
      ...(["push", "force_push", "branch_creation"] as const).map((kind) => ({
        what: `the only update whose after is the merge commit is a ${kind}, which is not the update of the merge`,
        record: (m: Sneaky) => [
          moved(m.pre, m.merge, "10:40", kind),
          ...sneakyRecord(m).slice(1),
        ],
        why: () => MERGE_NOT_RECORDED,
      })),
      {
        what: "the record does not hold the update of the merge: a list that ends between the review and the merge, whole as far as it goes",
        record: (m) => sneakyRecord(m).slice(1),
        why: () => MERGE_NOT_RECORDED,
      },
      {
        what: "the record does not hold the update of the merge and the update after the review does not start where the one before it ended: the missing update of the merge is the reason",
        record: (m) => [
          moved(m.held, m.c1, "10:30"),
          ...sneakyRecord(m).slice(1),
        ],
        why: () => MERGE_NOT_RECORDED,
      },
      {
        what: "an update of the record starts at the merge commit and none ends there",
        record: (m) => [
          moved(m.merge, m.pre, "10:40", "force_push"),
          ...sneakyRecord(m).slice(1),
        ],
        why: () => MERGE_NOT_RECORDED,
      },
      {
        what: "the update of the merge names the merge commit of another pull request",
        record: (m) => [
          moved(m.pre, m.c1, "10:40", "pr_merge"),
          ...sneakyRecord(m).slice(1),
        ],
        why: () => MERGE_NOT_RECORDED,
      },
      {
        what: "the record names a commit the repository does not have",
        record: (m) => [
          moved(F, m.merge, "10:40", "pr_merge"),
          moved(m.held, F, "10:20"),
          moved(NO_COMMIT, m.held, "09:00", "branch_creation"),
        ],
        why: () =>
          `the commit ${F} the host's record names is not in the repository`,
      },
      {
        what: "the target branch did not exist at the review: the record names the id of no commit",
        record: (m) => [
          moved(m.pre, m.merge, "10:40", "pr_merge"),
          moved(NO_COMMIT, m.pre, "10:30", "branch_creation"),
          moved(m.held, NO_COMMIT, "10:20", "branch_deletion"),
          moved(NO_COMMIT, m.held, "09:00", "branch_creation"),
        ],
        why: () =>
          `the commit ${NO_COMMIT} the host's record names is not in the repository`,
      },
      {
        what: "a forced move: the record names a commit that is not in the history of the default ref",
        // The draft commit of the first pull request is in the repository,
        // and its squash left it out of the history of the default branch.
        // Its merge base with the head is the settings commit, which holds
        // no spec: read from there, the approval would count.
        record: (m) => [
          moved(m.pre, m.merge, "10:40", "pr_merge"),
          moved(m.draft, m.pre, "10:30", "force_push"),
          moved(m.held, m.draft, "10:20", "force_push"),
          moved(NO_COMMIT, m.held, "09:00", "branch_creation"),
        ],
        why: (m) =>
          `the commit ${m.draft} the host's record names is not in the history of the default ref, as after a forced move of the branch`,
      },
    ];

    it.each(UNKNOWN.map((row) => [row.what, row] as const))(
      "D unknown, %s: review-order-unknown for conditions 1, 2 and 3, never approved",
      async (_what, row) => {
        const one = review("alice", "APPROVED", MOVED_UNDER.head, 25);
        const report = await checkLanded(MOVED_UNDER, {
          reviews: [
            row.submittedAt === undefined
              ? one
              : { ...one, submittedAt: row.submittedAt },
          ],
          targetRefUpdates: row.record(MOVED_UNDER),
        });
        for (const condition of [1, 2, 3] as const) {
          expect(cond(report, condition)).toEqual({
            condition,
            name: cond(report, condition).name,
            ok: false,
            code: "review-order-unknown",
            message: unknown(MOVED_UNDER, row.why(MOVED_UNDER)),
          });
        }
        expect(failing(report)).toEqual([1, 2, 3]);
        expect(report.approved).toBe(false);
        expect(JSON.stringify(report)).not.toContain("SECRET");
      },
    );

    it("the record with a detour between the review and the merge, whole: the approval counts, so its rows above differ in the one update they change", async () => {
      const report = await reviewedAt(25, {
        targetRefUpdates: detour(MOVED_UNDER),
      });
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
    });

    it("the force-push fixture names a commit the repository has: only its place in the history makes it unknown", async () => {
      expect(
        await git(MOVED_UNDER.dir, ["cat-file", "-t", MOVED_UNDER.draft]),
      ).toBe("commit");
      await expect(
        git(MOVED_UNDER.dir, [
          "merge-base",
          "--is-ancestor",
          MOVED_UNDER.draft,
          MOVED_UNDER.landed,
        ]),
      ).rejects.toThrow();
      // And the spec is not there at its merge base with the head.
      expect(
        await git(MOVED_UNDER.dir, [
          "merge-base",
          "--all",
          MOVED_UNDER.head,
          MOVED_UNDER.draft,
        ]),
      ).toBe(MOVED_UNDER.c1);
      expect(
        specDigestAt(MOVED_UNDER.dir, MOVED_UNDER.c1, SPEC_REL),
      ).toBeNull();
    });
  },
);

describe(
  "a record cut at its newest end names no commit for a review",
  { timeout: 60_000 },
  () => {
    /**
     * The record of `MOVED_UNDER` with one more update below: the branch was
     * created at the settings commit at 08:00 and took the proposed spec at
     * 09:00 (`held`). A review at 10:00 saw the default branch hold the spec.
     */
    const whole = (m: Sneaky): HostRefUpdate[] => [
      moved(m.pre, m.merge, "10:40", "pr_merge"),
      moved(m.held, m.drafted, "10:20"),
      moved(m.c1, m.held, "09:00", "pr_merge"),
      moved(NO_COMMIT, m.c1, "08:00", "branch_creation"),
    ];
    const at10 = (record: HostRefUpdate[]) =>
      reviewedAt(0, { targetRefUpdates: record });

    it("the whole record refuses the approval: approved-before-base-move", async () => {
      const report = await at10(whole(MOVED_UNDER));
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition).code).toBe("approved-before-base-move");
      }
      expect(cond(report, 1).message).toContain(
        `when it was submitted the target branch pointed to ${MOVED_UNDER.held}`,
      );
      expect(report.approved).toBe(false);
    });

    it("the list that lacks the update that brought the spec and every update after it names the commit before, where the spec was not: review-order-unknown, never approved", async () => {
      const cut = whole(MOVED_UNDER).slice(3);
      expect(cut).toEqual([
        moved(NO_COMMIT, MOVED_UNDER.c1, "08:00", "branch_creation"),
      ]);
      // Read as the record, the list says the branch pointed to the settings
      // commit, which holds no spec: the approval would count.
      expect(
        specDigestAt(MOVED_UNDER.dir, MOVED_UNDER.c1, SPEC_REL),
      ).toBeNull();
      expect(
        await git(MOVED_UNDER.dir, [
          "merge-base",
          "--all",
          MOVED_UNDER.head,
          MOVED_UNDER.c1,
        ]),
      ).toBe(MOVED_UNDER.c1);
      const report = await at10(cut);
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "review-order-unknown",
        });
      }
      expect(cond(report, 1).message).toBe(
        unknown(MOVED_UNDER, MERGE_NOT_RECORDED),
      );
      expect(failing(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
    });

    it("every cut at the newest end that loses the update of the merge is review-order-unknown, whenever the review was submitted", async () => {
      for (const lost of [1, 2, 3]) {
        for (const minute of [0, 25]) {
          const report = await reviewedAt(minute, {
            targetRefUpdates: whole(MOVED_UNDER).slice(lost),
          });
          expect(cond(report, 1).code, `${lost} lost, minute ${minute}`).toBe(
            "review-order-unknown",
          );
          expect(report.approved, `${lost} lost, minute ${minute}`).toBe(false);
        }
      }
    });

    it("the same lists with the update of the merge on top are read: the approval of 10:25 counts, the one of 10:00 does not", async () => {
      const late = await reviewedAt(25, {
        targetRefUpdates: whole(MOVED_UNDER),
      });
      expect(codes(late)).toEqual(ALL_OK);
      expect(late.approved).toBe(true);
      const early = await at10(whole(MOVED_UNDER));
      expect(early.approved).toBe(false);
    });
  },
);

describe(
  "the time of a review and the record of the target branch",
  { timeout: 60_000 },
  () => {
    it("of two updates before the review the newer one names the commit, and of the updates after it none does", async () => {
      // 09:00 created at the proposed spec, 10:20 moved to the draft, 10:40
      // merged. At 10:25 the branch pointed to the draft: taken from the
      // oldest update the approval would not count, taken from the newest
      // one it would be read against the merged spec.
      const report = await reviewedAt(25);
      expect(report.approved).toBe(true);
      // One minute before the move it pointed to the proposed spec.
      expect(cond(await reviewedAt(19), 1).code).toBe(
        "approved-before-base-move",
      );
    });

    it("the margin before a review: an update in the second of the review or up to 10 seconds before it has no order with it, an update 11 seconds before it is before it", async () => {
      // The move to the draft is recorded at 10:20:00.
      const at = async (time: string) => {
        const report = await reviewedAt(0, {
          reviews: [
            {
              ...review("alice", "APPROVED", MOVED_UNDER.head),
              submittedAt: `2024-05-01T${time}Z`,
            },
          ],
        });
        return [cond(report, 1).code, report.approved];
      };
      // A second before the move: the branch still held the proposed spec.
      expect(await at("10:19:59")).toEqual([
        "approved-before-base-move",
        false,
      ]);
      // The second of the move, and every second of the margin after it: a
      // skew between the host's two records is not read as an order.
      expect(await at("10:20:00")).toEqual(["review-order-unknown", false]);
      expect(await at("10:20:01")).toEqual(["review-order-unknown", false]);
      expect(await at("10:20:10")).toEqual(["review-order-unknown", false]);
      expect(await at("10:20:10.999")).toEqual(["review-order-unknown", false]);
      // One second past the margin the move is before the review.
      expect(await at("10:20:11")).toEqual(["ok", true]);
    });

    it("the margin reaches back from the review only, and holds for every update: one in the margin of a review that another update precedes is unknown too", async () => {
      // 10:39:50 is 10 seconds before the merge at 10:40:00 and long after
      // the move at 10:20: the update after the review is not in its margin.
      const before = await reviewedAt(0, {
        reviews: [
          {
            ...review("alice", "APPROVED", MOVED_UNDER.head),
            submittedAt: "2024-05-01T10:39:50Z",
          },
        ],
      });
      expect(codes(before)).toEqual(ALL_OK);
      expect(before.approved).toBe(true);
      // The merge itself in the margin of the review: unknown, although the
      // move at 10:20 is long before it.
      const after = await reviewedAt(0, {
        reviews: [
          {
            ...review("alice", "APPROVED", MOVED_UNDER.head),
            submittedAt: "2024-05-01T10:40:10Z",
          },
        ],
      });
      expect(cond(after, 1).code).toBe("review-order-unknown");
      expect(after.approved).toBe(false);
    });

    it("the time is the one of the account's latest approval: approved again after the move, the approval counts", async () => {
      const report = await reviewedAt(0, {
        reviews: [
          review("alice", "APPROVED", MOVED_UNDER.head, 0),
          review("alice", "APPROVED", MOVED_UNDER.head, 25),
        ],
      });
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
    });

    it("a comment after the move does not move the approval: its time is not the time of the approval", async () => {
      const report = await reviewedAt(0, {
        reviews: [
          review("alice", "APPROVED", MOVED_UNDER.head, 0),
          review("alice", "COMMENTED", MOVED_UNDER.head, 25),
        ],
      });
      expect(cond(report, 1).code).toBe("approved-before-base-move");
      expect(report.approved).toBe(false);
    });

    it("the time of another account's review is not the time of this approval: an allowed approver before the move and another account after it are not one allowed approval", async () => {
      const report = await reviewedAt(0, {
        reviews: [
          review("alice", "APPROVED", MOVED_UNDER.head, 0),
          review("carol", "APPROVED", MOVED_UNDER.head, 25),
        ],
      });
      // carol's approval counts, and carol is no approver.
      expect(cond(report, 1)).toMatchObject({
        ok: true,
        message:
          "1 approving review stands on the head commit; 1 more does not count: alice (approved-before-base-move)",
      });
      expect(cond(report, 2)).toMatchObject({
        ok: false,
        code: "approver-not-qualified",
        message:
          "no approver of the head commit counts: carol (not-allowlisted)",
      });
      expect(cond(report, 3)).toMatchObject({ ok: true, code: "ok" });
      expect(failing(report)).toEqual([2]);
      expect(report.approved).toBe(false);
    });

    it("one approver before the move and another approver after it: approved by the one that saw the spec, and the other is named", async () => {
      const report = await reviewedAt(0, {
        reviews: [
          review("alice", "APPROVED", MOVED_UNDER.head, 0),
          review("bob", "APPROVED", MOVED_UNDER.head, 25),
        ],
      });
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(cond(report, 1).message).toBe(
        "1 approving review stands on the head commit; 1 more does not count: alice (approved-before-base-move)",
      );
      expect(cond(report, 2).message).toBe(
        "bob approved the head commit, is in approvers, is not the author and is not an agent identity",
      );
    });

    it.each([
      // The move is recorded at 10:20:00: a review in that second has no
      // place in the order.
      [0, 20, "approved-before-base-move", "review-order-unknown"],
      [20, 0, "review-order-unknown", "approved-before-base-move"],
    ] as const)(
      "no approval counts, for two reasons (alice at minute %i, bob at minute %i): the code is the one of the first approval in the order of the report, %s, and the message gives both",
      async (alice, bob, first, second) => {
        const report = await reviewedAt(0, {
          reviews: [
            // The order of the host's list is not the order of the report.
            review("bob", "APPROVED", MOVED_UNDER.head, bob),
            review("alice", "APPROVED", MOVED_UNDER.head, alice),
          ],
        });
        expect(report.approvals.map((a) => a.login)).toEqual(["alice", "bob"]);
        for (const condition of [1, 2, 3] as const) {
          expect(cond(report, condition).code).toBe(first);
        }
        const message = cond(report, 1).message;
        const reasons = message
          .slice("no approving review of the head commit counts: ".length)
          .split("; the approval of the commit");
        expect(reasons).toHaveLength(2);
        expect(reasons[0]).toContain("by alice does not count");
        expect(reasons[1]).toContain("by bob does not count");
        const mark = {
          "approved-before-base-move": "already was in the state judged",
          "review-order-unknown": "is not known",
        };
        expect(reasons[0]).toContain(mark[first]);
        expect(reasons[1]).toContain(mark[second]);
        expect(report.approved).toBe(false);
      },
    );
  },
);

/**
 * The merge base of the approved head and D is not D. The default branch
 * moves by a commit of its own that changes the spec the way the first
 * commit of the pull request does, before the review; the first commit of
 * the pull request reaches it after the review. At the review the pull
 * request showed `README.md` alone, from the merge base, which still held
 * the proposed spec; at D the spec was a draft, or another text.
 */
async function ownMove(kind: "draft" | "edit") {
  const first = await land(await build(), "squash");
  const held = first.landed;
  const file = path.join(first.dir, SPEC_REL, "spec.md");
  const original = fs.readFileSync(file, "utf8");
  // `editSpec` rewrites the cold read with the spec; both go back together.
  const coldFile = path.join(first.dir, SPEC_REL, "review", "coldread.md");
  const originalCold = fs.readFileSync(coldFile, "utf8");
  const change = () =>
    kind === "draft" ? setStatus(first.dir, "draft") : editSpec(first.dir);
  await first.repo.checkout("sneaky", held);
  change();
  const one = await first.repo.commit({}, "first commit of the pull request");
  fs.writeFileSync(file, original);
  fs.writeFileSync(coldFile, originalCold);
  const head = await first.repo.commit({ "README.md": "two\n" }, "typo");
  await first.repo.checkout("main");
  change();
  const own = await first.repo.commit(
    { "own.txt": "o\n" },
    "the default branch changes the spec itself",
  );
  // After the review the first commit of the pull request reaches main.
  await first.repo.sh("merge", "-q", "--no-ff", "-m", "merge one", one);
  const reached = await first.repo.head();
  await first.repo.sh("merge", "-q", "--no-ff", "-m", "merge sneaky", "sneaky");
  const merge = await first.repo.head();
  await first.repo.setRef(REMOTE_MAIN, merge);
  const m = { ...first, head, tip: held, merge, landed: merge };
  const record = [
    moved(reached, merge, "10:40", "pr_merge"),
    moved(own, reached, "10:20"),
    moved(held, own, "10:10"),
    moved(first.c1, held, "09:10"),
    moved(NO_COMMIT, first.c1, "09:00", "branch_creation"),
  ];
  const reviewed = (minute: number) =>
    checkLanded(m, {
      reviews: [review("alice", "APPROVED", head, minute)],
      targetRefUpdates: record,
    });
  return { dir: first.dir, head, held, own, reached, reviewed };
}

describe(
  "the spec is read at the merge base of the head and D, not at D",
  { timeout: 120_000 },
  () => {
    it.each([
      ["is a draft", "draft"],
      ["has another text", "edit"],
    ] as const)(
      "D is a commit of the default branch's own where the spec %s, the merge base still holds the proposed spec: approved-before-base-move, naming D and the merge base",
      async (_what, kind) => {
        const s = await ownMove(kind);
        // The fixture: the merge base is not D, and the two differ in the
        // spec; the pull request showed one file from the merge base.
        expect(await git(s.dir, ["merge-base", "--all", s.head, s.own])).toBe(
          s.held,
        );
        expect(s.held).not.toBe(s.own);
        expect(specDigestAt(s.dir, s.held, SPEC_REL)).toBe(
          specDigestAt(s.dir, s.head, SPEC_REL),
        );
        if (kind === "edit") {
          expect(specDigestAt(s.dir, s.own, SPEC_REL)).not.toBe(
            specDigestAt(s.dir, s.held, SPEC_REL),
          );
        }
        expect(
          await git(s.dir, ["diff", "--name-only", `${s.own}...${s.head}`]),
        ).toBe("README.md");
        // Reviewed at 10:15, when the default branch pointed to its own commit.
        const report = await s.reviewed(15);
        for (const condition of [1, 2, 3] as const) {
          expect(cond(report, condition)).toMatchObject({
            ok: false,
            code: "approved-before-base-move",
          });
        }
        expect(cond(report, 1).message).toBe(
          `no approving review of the head commit counts: the approval of the commit ${s.head} by alice does not count: when it was submitted the target branch pointed to ${s.own}, and at the merge base ${s.held} of the two the spec already was in the state judged at the tip (proposed-tip: proposed, with the digest at the tip). The pull request as the host then showed it did not bring this spec, and a later move of the target branch does not make the approval one of this spec`,
        );
        expect(failing(report)).toEqual([1, 2, 3]);
        expect(report.approved).toBe(false);
      },
    );
  },
);

describe(
  "the margin reaches back only: an update stamped after the review is read as after it",
  { timeout: 120_000 },
  () => {
    /**
     * A boundary, not a guarantee (docs/approve.md, "Known gaps"). The
     * default branch holds a draft. The pull request proposes the spec in
     * its first commit, drafts it again in the second and restores the
     * proposed text beside another change in the third. The first commit
     * alone reaches the default branch at 10:20, the second at 10:30, the
     * merge is at 10:40. From 10:20 to 10:30 the pull request shows
     * `README.md` alone.
     */
    it("a review stamped before the update that took the spec out of what the pull request showed counts; stamped after it, it does not", async () => {
      const first = await land(await build(), "squash");
      const held = first.landed;
      const file = path.join(first.dir, SPEC_REL, "spec.md");
      const original = fs.readFileSync(file, "utf8");
      setStatus(first.dir, "draft");
      const drafted = await first.repo.commit(
        { "own.txt": "o\n" },
        "the default branch drafts the spec",
      );
      await first.repo.checkout("back", drafted);
      fs.writeFileSync(file, original);
      const one = await first.repo.commit({}, "propose");
      setStatus(first.dir, "draft");
      const two = await first.repo.commit({}, "back to draft");
      fs.writeFileSync(file, original);
      const head = await first.repo.commit({ "README.md": "two\n" }, "typo");
      await first.repo.checkout("main");
      await first.repo.sh("merge", "-q", "--ff-only", one);
      await first.repo.sh("merge", "-q", "--ff-only", two);
      await first.repo.sh("merge", "-q", "--no-ff", "-m", "merge", "back");
      const merge = await first.repo.head();
      await first.repo.setRef(REMOTE_MAIN, merge);
      const m = { ...first, head, tip: held, merge, landed: merge };
      const record = [
        moved(two, merge, "10:40", "pr_merge"),
        moved(one, two, "10:30"),
        moved(drafted, one, "10:20"),
        moved(held, drafted, "10:10"),
        moved(first.c1, held, "09:10"),
        moved(NO_COMMIT, first.c1, "09:00", "branch_creation"),
      ];
      expect(
        await git(first.dir, ["diff", "--name-only", `${one}...${head}`]),
      ).toBe("README.md");
      const at = async (time: string) => {
        const report = await checkLanded(m, {
          reviews: [
            {
              ...review("alice", "APPROVED", head),
              submittedAt: `2024-05-01T${time}Z`,
            },
          ],
          targetRefUpdates: record,
        });
        return [cond(report, 1).code, report.approved];
      };
      // Stamped after the update of 10:20, past the margin: the pull
      // request showed no spec, and the approval does not count.
      expect(await at("10:25:00")).toEqual([
        "approved-before-base-move",
        false,
      ]);
      expect(await at("10:20:11")).toEqual([
        "approved-before-base-move",
        false,
      ]);
      // In the margin after it: no order.
      expect(await at("10:20:05")).toEqual(["review-order-unknown", false]);
      // Stamped one second before it: the update is read as after the
      // review, with no allowance, and the approval counts. Had the update
      // taken effect before the review, this would be the known gap.
      expect(await at("10:19:59")).toEqual(["ok", true]);
    });
  },
);

describe(
  "the pull request that moved under its approval, each way it lands",
  { timeout: 120_000 },
  () => {
    it.each(["merge-commit", "fast-forward"] as const)(
      "merged by rebase, the draft by %s: git shows a propose-only pull request, the record shows the approval came first, not approved",
      async (mid) => {
        const m = await sneaky("rebase", mid);
        // The replayed commit is a new one, on top of a commit the default
        // branch gained after the draft.
        expect(m.merge).not.toBe(m.head);
        expect(m.pre).not.toBe(m.drafted);
        const says = (minute: number): HostSays => ({
          reviews: [review("alice", "APPROVED", m.head, minute)],
          targetRefUpdates: sneakyRecord(m),
        });
        const before = await checkLanded(m, says(0));
        expect(before.merge).toMatchObject({
          shape: "single-commit",
          commits: 1,
        });
        for (const condition of [1, 2, 3] as const) {
          expect(cond(before, condition).code).toBe(
            "approved-before-base-move",
          );
        }
        expect(failing(before)).toEqual([1, 2, 3]);
        expect(before.approved).toBe(false);
        // The same merge, approved after the draft reached the default
        // branch: a pull request that proposes a draft.
        const after = await checkLanded(m, says(35));
        expect(codes(after)).toEqual(ALL_OK);
        expect(after.approved).toBe(true);
      },
    );

    it.each([
      ["merge-commit", "merge-commit"],
      ["merge-commit", "fast-forward"],
      ["squash", "merge-commit"],
      ["squash", "fast-forward"],
    ] as const)(
      "merged by %s, the draft by %s, approved after the default branch moved to the draft: the pull request showed the spec, approved",
      async (how, mid) => {
        const m = await sneaky(how, mid);
        const report = await checkLanded(m, {
          reviews: [review("alice", "APPROVED", m.head, 25)],
          targetRefUpdates: sneakyRecord(m),
        });
        expect(codes(report)).toEqual(ALL_OK);
        expect(report.approved).toBe(true);
      },
    );
  },
);

describe(
  "what stays approved, with the record a host keeps",
  { timeout: 120_000 },
  () => {
    it.each(["merge-commit", "squash", "rebase"] as const)(
      "the first pull request that proposes the spec, merged by %s: approved before and after the default branch moved on",
      async (how) => {
        const m = FIRST[how];
        for (const minute of [0, 35]) {
          const report = await checkLanded(m, {
            reviews: [review("alice", "APPROVED", m.head, minute)],
            targetRefUpdates: recordOf(m),
          });
          expect(codes(report), `minute ${minute}`).toEqual(ALL_OK);
          expect(report.approved).toBe(true);
        }
      },
    );

    it.each(["squash", "merge-commit"] as const)(
      "a draft the default branch already held, proposed by a pull request that changes nothing else, merged by %s: approved, whenever the review was given after the draft was there",
      async (how) => {
        const s = await build({ propose: false });
        await s.repo.checkout("main");
        await s.repo.commit({ "elsewhere.txt": "e\n" }, "elsewhere");
        await s.repo.sh(
          "merge",
          "-q",
          "--no-ff",
          "-m",
          "merge the draft",
          "pr",
        );
        const withDraft = await s.repo.head();
        await s.repo.setRef(REMOTE_MAIN, withDraft);
        await s.repo.checkout("pr2", withDraft);
        const head = await propose(s.repo);
        expect(specDigestAt(s.dir, head, SPEC_REL)).toBe(
          specDigestAt(s.dir, withDraft, SPEC_REL),
        );
        await s.repo.checkout("main");
        const moves = await s.repo.commit({ "moved.txt": "m\n" }, "main moves");
        let merge: string;
        if (how === "squash") {
          await s.repo.sh("merge", "-q", "--squash", "pr2");
          merge = await s.repo.commit({}, "squash pr2");
        } else {
          await s.repo.sh("merge", "-q", "--no-ff", "-m", "merge pr2", "pr2");
          merge = await s.repo.head();
        }
        await s.repo.setRef(REMOTE_MAIN, merge);
        const m = { ...s, head, tip: withDraft, merge, landed: merge };
        const record = [
          moved(moves, merge, "10:40", "pr_merge"),
          moved(withDraft, moves, "10:30"),
          moved(s.c1, withDraft, "09:30", "pr_merge"),
          moved(NO_COMMIT, s.c1, "09:00", "branch_creation"),
        ];
        for (const minute of [0, 35]) {
          const report = await checkLanded(m, {
            reviews: [review("alice", "APPROVED", head, minute)],
            targetRefUpdates: record,
          });
          expect(codes(report), `minute ${minute}`).toEqual(ALL_OK);
          expect(report.approved).toBe(true);
        }
      },
    );
  },
);

describe(
  "a review submitted after the merge is judged by the same rule",
  { timeout: 60_000 },
  () => {
    /** A commit the branch moved on to after the merge; it is never read. */
    const NEXT = "9".repeat(40);
    // The target branch then points to the merge commit, or beyond it, and
    // the record says so only when it holds an update newer than the review:
    // here the branch moved on at 10:50, five minutes after the review.
    const late = (m: Landed & { pre: string }) =>
      checkLanded(m, {
        reviews: [review("alice", "APPROVED", m.head, 45)],
        targetRefUpdates: [moved(m.merge, NEXT, "10:50"), ...recordOf(m)],
      });

    it("after a merge commit the head lies in the history of that commit: the merge base is the head, and the approval does not count", async () => {
      const m = FIRST["merge-commit"];
      const report = await late(m);
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition).code).toBe("approved-before-base-move");
      }
      expect(cond(report, 1).message).toContain(
        `when it was submitted the target branch pointed to ${m.merge}, and at the merge base ${m.head} of the two`,
      );
      expect(report.approved).toBe(false);
    });

    it.each(["squash", "rebase"] as const)(
      "after a %s merge the head is not in that history: the approval counts like one given before the merge",
      async (how) => {
        const report = await late(FIRST[how]);
        expect(codes(report)).toEqual(ALL_OK);
        expect(report.approved).toBe(true);
      },
    );
  },
);

describe(
  "a review submitted after the merge counts only when the record reaches past it",
  { timeout: 60_000 },
  () => {
    const at45 = (m: Landed, record: HostRefUpdate[]) =>
      checkLanded(m, {
        reviews: [review("alice", "APPROVED", m.head, 45)],
        targetRefUpdates: record,
      });
    const refused = (
      report: Awaited<ReturnType<typeof at45>>,
      m: Landed,
      why: string,
    ) => {
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "review-order-unknown",
          message: unknown(m, why),
        });
      }
      expect(failing(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
    };

    it.each(["merge-commit", "squash", "rebase"] as const)(
      "after a %s merge, the update of the merge is the newest on record: review-order-unknown, until the target branch has a later update",
      async (how) => {
        const m = FIRST[how];
        refused(await at45(m, recordOf(m)), m, NO_NEWER_UPDATE);
      },
    );

    /**
     * The branch was forced to the head of the pull request two minutes
     * after the squash and put back ten minutes after it: at 10:45 it held
     * the reviewed commits themselves, and a pull request shows no change
     * against a branch that holds its head.
     */
    const moved45 = (m: Landed & { pre: string }): HostRefUpdate[] => [
      moved(m.head, m.merge, "10:50", "force_push"),
      moved(m.merge, m.head, "10:42", "force_push"),
      ...recordOf(m),
    ];

    it("a list cut after the update of the merge, and a review after a move the list lacks: the list alone names the merge commit, and the approval is review-order-unknown", async () => {
      const m = FIRST.squash;
      // The whole record: the branch pointed to the head at the review.
      const whole = await at45(m, moved45(m));
      refused(
        whole,
        m,
        `the commit ${m.head} the host's record names is not in the history of the default ref, as after a forced move of the branch`,
      );
      // Cut after the update of the merge, the list names the merge commit,
      // against which the approval would count.
      expect(moved45(m).slice(2)).toEqual(recordOf(m));
      refused(await at45(m, moved45(m).slice(2)), m, NO_NEWER_UPDATE);
      // Cut after the move of 10:42, the list names the commit the whole
      // record names, and it still holds no update newer than the review.
      refused(await at45(m, moved45(m).slice(1)), m, NO_NEWER_UPDATE);
    });

    it("a later update that only names the merge commit again does not stand in for an update newer than the review: a review after it has none", async () => {
      const m = FIRST.squash;
      // The re-push of 10:50 is the newest update, and the review follows it.
      const report = await checkLanded(m, {
        reviews: [review("alice", "APPROVED", m.head, 55)],
        targetRefUpdates: moved45(m),
      });
      refused(report, m, NO_NEWER_UPDATE);
    });

    it("an update between the update of the merge and the update before the review that does not start where the one before it ended: review-order-unknown, although the two updates around the review are whole", async () => {
      const m = FIRST.squash;
      const NEXT = "9".repeat(40);
      // 10:42 forced below the merge commit, 10:50 pushed forward to it
      // again, 10:58 moved on. A review at 10:55 saw the merge commit.
      const record = (from: string): HostRefUpdate[] => [
        moved(m.merge, NEXT, "10:58"),
        moved(m.pre, m.merge, "10:50"),
        moved(from, m.pre, "10:42", "force_push"),
        ...recordOf(m),
      ];
      const at55 = (from: string) =>
        checkLanded(m, {
          reviews: [review("alice", "APPROVED", m.head, 55)],
          targetRefUpdates: record(from),
        });
      const whole = await at55(m.merge);
      expect(codes(whole)).toEqual(ALL_OK);
      expect(whole.approved).toBe(true);
      // The forced move starts at another commit than the merge ended at.
      refused(
        await at55(m.c1),
        m,
        "the host's record of the target branch has a gap between the updates the order is read from (the updates around the review and the update of the merge): an update does not start where the update before it ended",
      );
    });
  },
);

describe("the host is asked for the record after the merge only", () => {
  it(
    "after the merge: once, after every other fact",
    { timeout: 60_000 },
    async () => {
      const m = FIRST.squash;
      const host = hostFor(m, { pullRequest: landedPull(m) });
      const result = await checkApproval(requestFor(m, host, { merged: true }));
      expect(result.kind).toBe("report");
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
    "the open mode is unchanged: the record is not asked for, and what it would say changes nothing",
    { timeout: 60_000 },
    async () => {
      const s = await build();
      const host = hostFor(s, {
        targetRefUpdates: () => {
          throw new Error("the open mode does not ask for the record");
        },
      });
      const result = await checkApproval(requestFor(s, host));
      expect(result).toMatchObject({
        kind: "report",
        report: { mode: "open", approved: true },
      });
      expect(host.calls).not.toContain("targetRefUpdates");
      // A record under which no approval would count after the merge: every
      // update in the second of the review.
      const report = await check(s, {
        targetRefUpdates: [moved(NO_COMMIT, s.c1, "10:00")],
      });
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
    },
  );
});
