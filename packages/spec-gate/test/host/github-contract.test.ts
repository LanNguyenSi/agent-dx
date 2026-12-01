/**
 * The approval check, unchanged, run on the GitHub adapter against the stub:
 * the facts the adapter reads are the facts the conditions need.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkApproval, type ApproveReport } from "../../src/approve/index.js";
import {
  build,
  codes,
  cond,
  failing as failingConditions,
  keep,
  keepLanded,
  requestFor,
  sneaky,
  type Landed,
  type Scenario,
} from "../approve/helpers.js";
import {
  activityJson,
  eventJson,
  EVENTS_PATH,
  expectClean,
  hostAt,
  P,
  PROTECTION_PATH,
  PULL_PATH,
  pullJson,
  pullRequestRule,
  REPOSITORY,
  reviewJson,
  REVIEWS_PATH,
  RULES_PATH,
  sha,
  Stub,
} from "./stub.js";

let stub: Stub;
/** The standard repository: a proposed spec at the head, the settings on the default branch. */
let S: Scenario;

beforeAll(async () => {
  // The stub answers nothing but what a test sets: the events of the pull request too.
  stub = await Stub.start();
  S = keep(await build());
}, 60_000);
afterAll(async () => {
  await stub.close();
});

/**
 * A host on which everything holds: pull request 7 by `dev` from the head
 * to `main`, an approval by `alice` on the head, a ruleset that requires
 * one approval, and the settings merged by pull request 3 with an approval
 * by `bob`.
 */
beforeEach(() => {
  stub.reset();
  stub.on(PULL_PATH, {
    json: pullJson({
      head: { ref: "pr", sha: S.head, repo: { full_name: "dev/widgets" } },
      base: { ref: "main", sha: S.c1, repo: { full_name: REPOSITORY } },
    }),
  });
  stub.on(REVIEWS_PATH, { json: [reviewJson("alice", "APPROVED", S.head, 1)] });
  stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
  stub.on(`${P}/commits`, { json: [{ sha: S.c1 }] });
  stub.on(`${P}/commits/${S.c1}/pulls`, {
    json: [
      {
        number: 3,
        merged_at: "2024-05-01T11:00:00Z",
        merge_commit_sha: S.c1,
        head: { ref: "settings", sha: sha("d") },
        base: { ref: "main", repo: { full_name: REPOSITORY } },
      },
    ],
  });
  stub.on(`${P}/pulls/3/reviews`, {
    json: [reviewJson("bob", "APPROVED", sha("d"), 1)],
  });
});

async function check(): Promise<ApproveReport> {
  const result = await checkApproval(requestFor(S, hostAt(stub)));
  if (result.kind !== "report") {
    throw new Error(`the check refused: ${result.message}`);
  }
  expectClean(result.report);
  return result.report;
}

describe("checkApproval on the GitHub adapter", { timeout: 60_000 }, () => {
  it("approved: every condition holds on the facts the adapter reads", async () => {
    const report = await check();
    expect(codes(report)).toEqual(Array(8).fill("ok"));
    expect(report.approved).toBe(true);
    expect(report.approve_reported).toBe(false);
    expect(report.pull_request).toEqual({
      number: 7,
      author: "dev",
      head: S.head,
      base: S.c1,
      target_ref: "refs/heads/main",
    });
    expect(report.approvals).toEqual([
      { login: "alice", commit: S.head, at_head: true, problem: null },
    ]);
    expect(report.last_config_commit).toEqual({
      commit: S.c1,
      approver: "bob",
    });
    // One read of the pull request and of the enforcement serves the whole check.
    expect(stub.hitsOf(PULL_PATH)).toHaveLength(1);
    expect(stub.hitsOf(RULES_PATH)).toHaveLength(1);
    expect(stub.hits.every((hit) => hit.method === "GET")).toBe(true);
    // The record of the target branch is not asked for before the merge,
    // and neither are the events of the pull request.
    expect(stub.hitsOf(`${P}/activity`)).toEqual([]);
    expect(stub.hitsOf(EVENTS_PATH)).toEqual([]);
  });

  it("not approved: a request for changes on a later page takes the approval away", async () => {
    const page = (n: number) => `${REVIEWS_PATH}?per_page=100&page=${n}`;
    stub.on(page(1), {
      json: [reviewJson("alice", "APPROVED", S.head, 1)],
      headers: { link: `<${stub.url}${page(2)}>; rel="next"` },
    });
    stub.on(page(2), {
      json: [reviewJson("alice", "CHANGES_REQUESTED", S.head, 2)],
    });
    const report = await check();
    expect(report.approved).toBe(false);
    expect(report.approve_reported).toBe(false);
    expect(cond(report, 1)).toMatchObject({ ok: false, code: "no-approval" });
    expect(report.approvals).toEqual([]);
  });

  it("not approved: the text of the pull request says approved, no review does", async () => {
    stub.on(REVIEWS_PATH, { json: [] });
    const report = await check();
    expect(report.approved).toBe(false);
    expect(cond(report, 1)).toMatchObject({ ok: false, code: "no-approval" });
  });

  it("not approved: nothing proves that the host enforces the review", async () => {
    stub.on(RULES_PATH, { json: [] });
    stub.on(PROTECTION_PATH, {
      status: 403,
      json: { message: "Resource not accessible by integration" },
    });
    const report = await check();
    expect(report.approved).toBe(false);
    expect(report.approve_reported).toBe(true);
    expect(failingConditions(report)).toEqual([6]);
    expect(cond(report, 6)).toMatchObject({
      ok: false,
      code: "approval-not-enforced",
    });
    expect(cond(report, 6).message).toContain("specs/: unknown");
    expect(cond(report, 6).message).toContain(".spec-gate/: unknown");
  });

  it("not approved: a host that fails gives host-failed, and nothing it said reaches the report", async () => {
    stub.on(REVIEWS_PATH, {
      status: 500,
      json: { message: "boom at the host" },
    });
    const report = await check();
    expect(report.approved).toBe(false);
    expect(cond(report, 1)).toMatchObject({ ok: false, code: "host-failed" });
    expect(JSON.stringify(report)).not.toContain("boom");
  });

  it("the stub closes the connection after each answer, so a client never reuses one the server closed on its idle timer", async () => {
    const response = await fetch(`${stub.url}${PULL_PATH}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("connection")).toBe("close");
    await response.text();
  });
});

describe(
  "checkApproval after the merge on the GitHub adapter",
  { timeout: 120_000 },
  () => {
    const ACTIVITY = `${P}/activity`;
    /**
     * A pull request whose approver was shown no change of the spec when
     * the default branch still held it as proposed, squashed after the
     * back-to-draft commit reached the default branch (`sneaky`).
     */
    let M: Landed & { held: string; drafted: string; pre: string };

    beforeAll(async () => {
      const m = await sneaky("squash", "fast-forward");
      M = { ...keepLanded(m), held: m.held, drafted: m.drafted, pre: m.pre };
    }, 60_000);

    /**
     * The host for the merged pull request: an approval by `alice` on its
     * head at `minute` past 10, and the record of `main`: created at the
     * proposed spec at 09:00, moved to the draft at 10:20, merged at 10:40.
     * The events of the pull request hold no change of its target: it was
     * labeled at 09:50, and merged and closed at 10:40.
     */
    function serve(minute: number): void {
      stub.reset();
      stub.on(PULL_PATH, {
        json: pullJson({
          state: "closed",
          merged: true,
          merged_at: "2024-05-01T10:40:01Z",
          merge_commit_sha: M.merge,
          head: {
            ref: "sneaky",
            sha: M.head,
            repo: { full_name: "dev/widgets" },
          },
          base: { ref: "main", sha: M.held, repo: { full_name: REPOSITORY } },
        }),
      });
      stub.on(REVIEWS_PATH, {
        json: [reviewJson("alice", "APPROVED", M.head, minute)],
      });
      stub.on(RULES_PATH, { json: [pullRequestRule(1)] });
      stub.on(`${P}/commits`, { json: [{ sha: M.c1 }] });
      stub.on(`${P}/commits/${M.c1}/pulls`, {
        json: [
          {
            number: 3,
            merged_at: "2024-05-01T08:00:00Z",
            merge_commit_sha: M.c1,
            head: { ref: "settings", sha: sha("d") },
            base: { ref: "main", repo: { full_name: REPOSITORY } },
          },
        ],
      });
      stub.on(`${P}/pulls/3/reviews`, {
        json: [
          reviewJson("bob", "APPROVED", sha("d"), 1, {
            submitted_at: "2024-05-01T07:00:00Z",
          }),
        ],
      });
      stub.on(ACTIVITY, {
        json: [
          activityJson(M.pre, M.merge, "10:40:00", "pr_merge"),
          activityJson(M.held, M.drafted, "10:20:00"),
          activityJson(sha("0"), M.held, "09:00:00", "branch_creation"),
        ],
      });
      stub.on(EVENTS_PATH, {
        json: [
          eventJson("labeled", "09:50:00"),
          eventJson("merged", "10:40:01"),
          eventJson("closed", "10:40:01"),
        ],
      });
    }

    async function checkMerged(): Promise<ApproveReport> {
      const result = await checkApproval(
        requestFor(M, hostAt(stub), { merged: true }),
      );
      if (result.kind !== "report") {
        throw new Error(`the check refused: ${result.message}`);
      }
      expectClean(result.report);
      return result.report;
    }

    it("approved: the review was submitted after the default branch moved to the draft, by the record the adapter reads", async () => {
      serve(25);
      const report = await checkMerged();
      expect(codes(report)).toEqual(Array(8).fill("ok"));
      expect(report.approved).toBe(true);
      // The record is asked for once, for the branch the pull request
      // targets, after every other fact.
      expect(stub.hitsOf(ACTIVITY).map((hit) => hit.url)).toEqual([
        `${ACTIVITY}?ref=refs%2Fheads%2Fmain&per_page=100`,
      ]);
      // Then the events of the pull request, once, every page of them.
      expect(stub.hitsOf(EVENTS_PATH).map((hit) => hit.url)).toEqual([
        `${EVENTS_PATH}?per_page=100&page=1`,
      ]);
      expect(stub.hits.at(-2)!.path).toBe(ACTIVITY);
      expect(stub.hits.at(-1)!.path).toBe(EVENTS_PATH);
      expect(stub.hits.every((hit) => hit.method === "GET")).toBe(true);
    });

    it("approved: the target was changed before the review, by the events the adapter reads", async () => {
      serve(25);
      stub.on(EVENTS_PATH, {
        json: [
          eventJson("base_ref_changed", "09:55:00"),
          eventJson("merged", "10:40:01"),
        ],
      });
      const report = await checkMerged();
      expect(codes(report)).toEqual(Array(8).fill("ok"));
      expect(report.approved).toBe(true);
    });

    it.each(["base_ref_changed", "automatic_base_change_succeeded"])(
      "not approved: the same merge and the same review, and the events hold a %s after the review",
      async (kind) => {
        serve(25);
        stub.on(EVENTS_PATH, {
          json: [
            eventJson("labeled", "09:50:00"),
            eventJson(kind, "10:30:00"),
            eventJson("merged", "10:40:01"),
          ],
        });
        const report = await checkMerged();
        for (const condition of [1, 2, 3] as const) {
          expect(cond(report, condition)).toMatchObject({
            ok: false,
            code: "approved-before-retarget",
          });
        }
        expect(cond(report, 1).message).toContain(
          `the approval of the commit ${M.head} by alice does not count: the host records a change of the branch the pull request targets at 2024-05-01T10:30:00Z, after the review was submitted`,
        );
        expect(failingConditions(report)).toEqual([1, 2, 3]);
        expect(report.approved).toBe(false);
      },
    );

    it("not approved: a change of the target on the second page of the events", async () => {
      serve(25);
      const page = (n: number) => `${EVENTS_PATH}?per_page=100&page=${n}`;
      stub.on(page(1), {
        json: [eventJson("labeled", "09:50:00")],
        headers: { link: `<${stub.url}${page(2)}>; rel="next"` },
      });
      stub.on(page(2), {
        json: [
          eventJson("base_ref_changed", "10:30:00"),
          eventJson("merged", "10:40:01"),
        ],
      });
      const report = await checkMerged();
      expect(cond(report, 1).code).toBe("approved-before-retarget");
      expect(report.approved).toBe(false);
    });

    it.each([
      ["no event at all", []],
      [
        "no event of the merge",
        [eventJson("labeled", "09:50:00"), eventJson("closed", "10:40:01")],
      ],
      [
        "an event whose kind only reads like the merge",
        [eventJson("labeled", "09:50:00"), eventJson("MERGED", "10:40:01")],
      ],
    ])(
      "not approved: the same merge and the same review, and the events hold %s: a list that does not reach the merge is no record",
      async (_what, json) => {
        serve(25);
        stub.on(EVENTS_PATH, { json });
        const report = await checkMerged();
        for (const condition of [1, 2, 3] as const) {
          expect(cond(report, condition)).toMatchObject({
            ok: false,
            code: "review-order-unknown",
          });
        }
        expect(cond(report, 1).message).toContain(
          "the host adapter did not report the changes of the target of the pull request",
        );
        expect(failingConditions(report)).toEqual([1, 2, 3]);
        expect(report.approved).toBe(false);
        // The list was asked for and answered: the refusal is the adapter's.
        expect(stub.hitsOf(EVENTS_PATH)).toHaveLength(1);
      },
    );

    it("the stub serves no events that a test did not set: without a route the adapter gets an error, not an empty list", async () => {
      stub.reset();
      await expect(hostAt(stub).targetChanges()).rejects.toThrow(
        `github: GET ${EVENTS_PATH} answered 599`,
      );
    });

    it("not approved: a token that may not read the events, and nothing the host said reaches the report", async () => {
      serve(25);
      stub.on(EVENTS_PATH, {
        status: 403,
        json: { message: "Resource not accessible by integration: boom" },
      });
      const report = await checkMerged();
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "review-order-unknown",
        });
      }
      expect(cond(report, 1).message).toContain(
        "the host adapter did not report the changes of the target of the pull request",
      );
      expect(failingConditions(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
      expect(JSON.stringify(report)).not.toContain("boom");
    });

    it("not approved: events the adapter cannot type, here one without a time", async () => {
      serve(25);
      stub.on(EVENTS_PATH, {
        json: [
          eventJson("labeled", "09:50:00"),
          eventJson("merged", "", { created_at: null }),
        ],
      });
      const report = await checkMerged();
      expect(cond(report, 1).code).toBe("review-order-unknown");
      expect(report.approved).toBe(false);
    });

    it("not approved: the same merge, the review submitted while the default branch still held the proposed spec", async () => {
      serve(0);
      const report = await checkMerged();
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "approved-before-base-move",
        });
      }
      expect(cond(report, 1).message).toContain(
        `when it was submitted the target branch pointed to ${M.held}`,
      );
      expect(failingConditions(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
    });

    /**
     * A record cut at its newest end: the host answers with a list that
     * lacks its newest updates and is in order and whole as far as it goes.
     * Nothing in such a list shows what it lacks, so the adapter hands it on
     * as it came, and the check does not read a list without the update of
     * the merge.
     */
    const MERGE_NOT_RECORDED =
      "the host's record of the target branch holds no update by which the host merged the pull request (an update of kind pr_merge or merge_queue_merge whose after is its merge commit), so it does not reach the merge";

    async function expectOrderUnknown(): Promise<void> {
      const report = await checkMerged();
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "review-order-unknown",
        });
      }
      expect(cond(report, 1).message).toContain(MERGE_NOT_RECORDED);
      expect(failingConditions(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
      // The list was asked for once and answered: the refusal is the check's.
      expect(stub.hitsOf(ACTIVITY)).toHaveLength(1);
    }

    it("not approved: the record ends between the review and the merge, so the update of the merge is missing", async () => {
      // The review of 10:25 counts by the whole record (see the first case).
      serve(25);
      const cut = [
        activityJson(M.held, M.drafted, "10:20:00"),
        activityJson(sha("0"), M.held, "09:00:00", "branch_creation"),
      ];
      stub.on(ACTIVITY, { json: cut });
      // The adapter does not judge the newest end: it gives what the host gave.
      expect(
        (await hostAt(stub).targetRefUpdates()).map((update) => update.after),
      ).toEqual([M.drafted, M.held]);
      stub.hits.length = 0;
      await expectOrderUnknown();
    });

    it("not approved: the record ends before the review, so the update that brought the spec and every update after the review are missing", async () => {
      // The branch was created at the settings commit at 08:00 and took the
      // proposed spec at 09:00. By the whole record the review of 10:00 was
      // given while the default branch held the spec.
      serve(0);
      const whole = [
        activityJson(M.pre, M.merge, "10:40:00", "pr_merge"),
        activityJson(M.held, M.drafted, "10:20:00"),
        activityJson(M.c1, M.held, "09:00:00", "pr_merge"),
        activityJson(sha("0"), M.c1, "08:00:00", "branch_creation"),
      ];
      stub.on(ACTIVITY, { json: whole });
      const refused = await checkMerged();
      expect(cond(refused, 1).code).toBe("approved-before-base-move");
      expect(refused.approved).toBe(false);
      // The list that ends at 08:00 names the settings commit for the
      // review, where the spec was not: read as the record it would make
      // the approval count.
      stub.hits.length = 0;
      stub.on(ACTIVITY, { json: whole.slice(3) });
      await expectOrderUnknown();
    });

    it("not approved: a token that may not read the record, and nothing the host said reaches the report", async () => {
      serve(25);
      stub.on(ACTIVITY, {
        status: 403,
        json: { message: "Resource not accessible by integration: boom" },
      });
      const report = await checkMerged();
      for (const condition of [1, 2, 3] as const) {
        expect(cond(report, condition)).toMatchObject({
          ok: false,
          code: "review-order-unknown",
        });
      }
      expect(failingConditions(report)).toEqual([1, 2, 3]);
      expect(report.approved).toBe(false);
      expect(JSON.stringify(report)).not.toContain("boom");
    });

    it("not approved: a record the adapter cannot type, here an activity of another branch", async () => {
      serve(25);
      stub.on(ACTIVITY, {
        json: [
          activityJson(M.pre, M.merge, "10:40:00", "pr_merge"),
          activityJson(M.held, M.drafted, "10:20:00", "push", {
            ref: "refs/heads/other",
          }),
          activityJson(sha("0"), M.held, "09:00:00", "branch_creation"),
        ],
      });
      const report = await checkMerged();
      expect(cond(report, 1).code).toBe("review-order-unknown");
      expect(report.approved).toBe(false);
    });
  },
);
