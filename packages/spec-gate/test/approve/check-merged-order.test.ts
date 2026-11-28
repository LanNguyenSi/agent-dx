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
 * on record is older than the review, when an update carries the second of
 * the review, when the record has a gap at the review, and when the commit
 * it names is not in the repository or not in the history of the default
 * ref. The open mode asks no such question.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  failing,
  hostFor,
  keepLanded,
  land,
  landedPull,
  moved,
  propose,
  requestFor,
  review,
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
let A1: Sneaky;
/** The standard pull request, the first that proposes the spec, merged each way. */
let FIRST: Record<MergeHow, Landed & { pre: string }>;

beforeAll(async () => {
  A1 = await keptSneaky("squash", "fast-forward");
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

/** Runs the check for `A1` with one approval by alice at `minute` past 10. */
async function a1(minute: number, says: HostSays = {}) {
  return checkLanded(A1, {
    reviews: [review("alice", "APPROVED", A1.head, minute)],
    targetRefUpdates: sneakyRecord(A1),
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
      const report = await a1(25);
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
      expect(cond(report, 1).message).toBe(
        "1 approving review stands on the head commit",
      );
    });

    it("D known, one merge base, the spec is proposed-tip there: approved-before-base-move for conditions 1, 2 and 3", async () => {
      // The same pull request, the same commits, the same approver: only
      // the time of the review differs.
      const report = await a1(0);
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "approved-before-base-move",
        });
      }
      expect(cond(report, 3).message).toContain(
        `when it was submitted the target branch pointed to ${A1.held}, and at the merge base ${A1.held} of the two the spec already was in the state judged at the tip (proposed-tip: proposed, with the digest at the tip)`,
      );
      expect(cond(report, 3).message).toContain(
        `the approval of the commit ${A1.head} by alice does not count`,
      );
      expect(failing(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
      expect(report.approve_reported).toBe(false);
      // The report still lists the approval: the account is an approver.
      expect(report.approvals).toEqual([
        { login: "alice", commit: A1.head, at_head: true, problem: null },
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
    const SAME_SECOND =
      "an update of the target branch carries the second of the review, and which of the two came first is not told";
    const GAP =
      "the host's record of the target branch has a gap at the review: the update after it does not start where the update before it ended";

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
        what: "an update carries the second of the review",
        record: (m) => [
          moved(m.pre, m.merge, "10:40", "pr_merge"),
          moved(m.held, m.drafted, "10:25"),
          moved(NO_COMMIT, m.held, "09:00", "branch_creation"),
        ],
        why: () => SAME_SECOND,
      },
      {
        what: "an update carries the second of the review, which is written with a fraction and an offset",
        submittedAt: "2024-05-01T12:20:00.900+02:00",
        record: (m) => sneakyRecord(m),
        why: () => SAME_SECOND,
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
          moved(NO_COMMIT, m.merge, "10:40", "branch_creation"),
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
          moved(m.draft, m.merge, "10:40", "force_push"),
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
        const one = review("alice", "APPROVED", A1.head, 25);
        const report = await checkLanded(A1, {
          reviews: [
            row.submittedAt === undefined
              ? one
              : { ...one, submittedAt: row.submittedAt },
          ],
          targetRefUpdates: row.record(A1),
        });
        for (const condition of [1, 2, 3] as const) {
          expect(cond(report, condition)).toEqual({
            condition,
            name: cond(report, condition).name,
            ok: false,
            code: "review-order-unknown",
            message: unknown(A1, row.why(A1)),
          });
        }
        expect(failing(report)).toEqual([1, 2, 3]);
        expect(report.approved).toBe(false);
        expect(JSON.stringify(report)).not.toContain("SECRET");
      },
    );

    it("the force-push fixture names a commit the repository has: only its place in the history makes it unknown", async () => {
      expect(await git(A1.dir, ["cat-file", "-t", A1.draft])).toBe("commit");
      await expect(
        git(A1.dir, ["merge-base", "--is-ancestor", A1.draft, A1.landed]),
      ).rejects.toThrow();
      // And the spec is not there at its merge base with the head.
      expect(
        await git(A1.dir, ["merge-base", "--all", A1.head, A1.draft]),
      ).toBe(A1.c1);
      expect(specDigestAt(A1.dir, A1.c1, SPEC_REL)).toBeNull();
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
      const report = await a1(25);
      expect(report.approved).toBe(true);
      // One minute before the move it pointed to the proposed spec.
      expect(cond(await a1(19), 1).code).toBe("approved-before-base-move");
    });

    it("a review one second after an update is after it, one second before it is before it", async () => {
      const at = (time: string) =>
        a1(0, {
          reviews: [
            {
              ...review("alice", "APPROVED", A1.head),
              submittedAt: `2024-05-01T${time}Z`,
            },
          ],
        });
      expect((await at("10:20:01")).approved).toBe(true);
      expect(cond(await at("10:19:59"), 1).code).toBe(
        "approved-before-base-move",
      );
      expect(cond(await at("10:20:00"), 1).code).toBe("review-order-unknown");
    });

    it("the time is the one of the account's latest approval: approved again after the move, the approval counts", async () => {
      const report = await a1(0, {
        reviews: [
          review("alice", "APPROVED", A1.head, 0),
          review("alice", "APPROVED", A1.head, 25),
        ],
      });
      expect(codes(report)).toEqual(ALL_OK);
      expect(report.approved).toBe(true);
    });

    it("a comment after the move does not move the approval: its time is not the time of the approval", async () => {
      const report = await a1(0, {
        reviews: [
          review("alice", "APPROVED", A1.head, 0),
          review("alice", "COMMENTED", A1.head, 25),
        ],
      });
      expect(cond(report, 1).code).toBe("approved-before-base-move");
      expect(report.approved).toBe(false);
    });

    it("the time of another account's review is not the time of this approval: an allowed approver before the move and another account after it are not one allowed approval", async () => {
      const report = await a1(0, {
        reviews: [
          review("alice", "APPROVED", A1.head, 0),
          review("carol", "APPROVED", A1.head, 25),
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
      const report = await a1(0, {
        reviews: [
          review("alice", "APPROVED", A1.head, 0),
          review("bob", "APPROVED", A1.head, 25),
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
        const report = await a1(0, {
          reviews: [
            // The order of the host's list is not the order of the report.
            review("bob", "APPROVED", A1.head, bob),
            review("alice", "APPROVED", A1.head, alice),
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
    // The target branch then points to the merge commit, or beyond it.
    const late = (m: Landed & { pre: string }) =>
      checkLanded(m, {
        reviews: [review("alice", "APPROVED", m.head, 45)],
        targetRefUpdates: recordOf(m),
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
