/**
 * The binding rule as a pure function: which ranges bring a spec to the
 * state judged at the tip, over every pair of states, and how a commit's
 * spec is given its state.
 */
import { describe, expect, it } from "vitest";
import {
  SPEC_STANDINGS,
  arrives,
  standingOf,
  type SpecStanding,
} from "../../src/approve/index.js";
import {
  REVIEW_ORDERS,
  REVIEW_ORDER_MARGIN_SECONDS,
  TARGET_UNKNOWN,
  orderToReview,
  targetAt,
  type RecordedUpdate,
  type TargetAt,
  type TargetUnknown,
} from "../../src/approve/binding.js";

const TIP = "sha256:" + "a".repeat(64);
const OTHER = "sha256:" + "b".repeat(64);

describe("arrives", () => {
  /** Every start and end, with whether the state judged at the tip arrives. */
  const ROWS: [SpecStanding, SpecStanding, boolean][] = [
    ["absent", "absent", false],
    ["absent", "not-proposed", false],
    ["absent", "proposed-other", false],
    ["absent", "proposed-tip", true],
    ["not-proposed", "absent", false],
    ["not-proposed", "not-proposed", false],
    ["not-proposed", "proposed-other", false],
    ["not-proposed", "proposed-tip", true],
    ["proposed-other", "absent", false],
    ["proposed-other", "not-proposed", false],
    ["proposed-other", "proposed-other", false],
    ["proposed-other", "proposed-tip", true],
    ["proposed-tip", "absent", false],
    ["proposed-tip", "not-proposed", false],
    ["proposed-tip", "proposed-other", false],
    ["proposed-tip", "proposed-tip", false],
  ];

  it("the table holds every pair of states once", () => {
    expect(SPEC_STANDINGS).toEqual([
      "absent",
      "not-proposed",
      "proposed-other",
      "proposed-tip",
    ]);
    const pairs = ROWS.map(([start, end]) => `${start} ${end}`);
    expect(new Set(pairs).size).toBe(16);
    for (const start of SPEC_STANDINGS) {
      for (const end of SPEC_STANDINGS) {
        expect(pairs).toContain(`${start} ${end}`);
      }
    }
    // Three of the sixteen arrive: every other start, into the tip's state.
    expect(ROWS.filter(([, , yes]) => yes)).toHaveLength(3);
  });

  it.each(ROWS)("from %s to %s: %s", (start, end, expected) => {
    expect(arrives(start, end)).toBe(expected);
  });
});

describe("standingOf", () => {
  it.each<
    [
      string,
      { status: string } | null,
      string | null,
      string | null,
      SpecStanding,
    ]
  >([
    ["no spec that parses", null, null, TIP, "absent"],
    ["no spec that parses, though a digest is given", null, TIP, TIP, "absent"],
    ["a draft", { status: "draft" }, TIP, TIP, "not-proposed"],
    [
      "a draft without a digest",
      { status: "draft" },
      null,
      TIP,
      "not-proposed",
    ],
    [
      "a status the format does not know",
      { status: "approved" },
      TIP,
      TIP,
      "not-proposed",
    ],
    [
      "proposed with the digest at the tip",
      { status: "proposed" },
      TIP,
      TIP,
      "proposed-tip",
    ],
    [
      "proposed with another digest",
      { status: "proposed" },
      OTHER,
      TIP,
      "proposed-other",
    ],
    [
      "proposed without a digest",
      { status: "proposed" },
      null,
      TIP,
      "proposed-other",
    ],
    [
      "proposed, and the tip has no digest",
      { status: "proposed" },
      TIP,
      null,
      "proposed-other",
    ],
    [
      "proposed, and neither has a digest: nothing equals a missing digest",
      { status: "proposed" },
      null,
      null,
      "proposed-other",
    ],
  ])("%s", (_what, state, digest, tipDigest, expected) => {
    expect(standingOf(state, digest, tipDigest)).toBe(expected);
  });
});

describe("targetAt", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const C = "c".repeat(40);
  const D = "d".repeat(40);
  const X = "e".repeat(40);
  const at = (time: string): number => Date.parse(`2024-05-01T${time}Z`);
  const update = (
    before: string,
    after: string,
    time: string,
  ): RecordedUpdate => ({ before, after, instant: at(time) });
  /** Created at A, then three moves: the newest update first. */
  const RECORD = [
    update(C, D, "10:40:00"),
    update(B, C, "10:20:00"),
    update(A, B, "09:00:00"),
  ];
  const known = (commit: string): TargetAt => ({ known: true, commit });
  const not = (why: TargetUnknown): TargetAt => ({ known: false, why });
  /**
   * `targetAt` for a record whose newest update is the one of the merge:
   * the merge commit is the `after` of that update, and `D` for a record
   * without an entry. The cases about a record that does not hold the update
   * of the merge stand in a block of their own below.
   */
  const pointedAt = (
    record: readonly RecordedUpdate[],
    instant: number,
  ): TargetAt => targetAt(record, instant, record[0]?.after ?? D);

  it.each([
    ["between two updates: the after of the older one", "10:25:00", known(C)],
    ["after the newest update: its after", "10:45:00", known(D)],
    ["between the two oldest updates", "09:30:00", known(B)],
    ["one second before an update", "10:19:59", known(B)],
    [
      "the last millisecond of the second before an update",
      "10:19:59.999",
      known(B),
    ],
    ["in the second of an update", "10:20:00", not("within-margin")],
    [
      "in the second of an update, later by a fraction",
      "10:20:00.999",
      not("within-margin"),
    ],
    ["one second after an update", "10:20:01", not("within-margin")],
    ["nine seconds after an update", "10:20:09", not("within-margin")],
    [
      "ten seconds after an update: the far bound of the margin",
      "10:20:10",
      not("within-margin"),
    ],
    [
      "the last millisecond of the tenth second after an update",
      "10:20:10.999",
      not("within-margin"),
    ],
    ["eleven seconds after an update: past the margin", "10:20:11", known(C)],
    [
      "ten seconds before an update: the margin reaches back only",
      "10:19:50",
      known(B),
    ],
    ["in the second of the oldest update", "09:00:00", not("within-margin")],
    ["in the margin after the oldest update", "09:00:10", not("within-margin")],
    ["past the margin after the oldest update", "09:00:11", known(B)],
    ["in the second of the newest update", "10:40:00.5", not("within-margin")],
    ["in the margin after the newest update", "10:40:10", not("within-margin")],
    ["before the oldest update", "08:59:59", not("not-covered")],
    ["long before the record", "00:00:00", not("not-covered")],
  ] as const)("%s", (_what, time, expected) => {
    expect(pointedAt(RECORD, at(time))).toEqual(expected);
  });

  it("an empty record covers no time", () => {
    expect(pointedAt([], at("10:00:00"))).toEqual(not("not-covered"));
  });

  it("a time that is no time is before every record", () => {
    expect(pointedAt(RECORD, -Infinity)).toEqual(not("not-covered"));
  });

  it("an update recorded with a fraction lies in its second: a review earlier in that second has no order with it, and the margin counts whole seconds", () => {
    const record = [update(B, C, "10:20:00.500"), update(A, B, "09:00:00")];
    expect(pointedAt(record, at("10:20:00.100"))).toEqual(not("within-margin"));
    expect(pointedAt(record, at("10:20:00.900"))).toEqual(not("within-margin"));
    expect(pointedAt(record, at("10:20:10.100"))).toEqual(not("within-margin"));
    // 10.6 seconds later, and in the eleventh second after the update's.
    expect(pointedAt(record, at("10:20:11.100"))).toEqual(known(C));
    expect(pointedAt(record, at("10:19:59.900"))).toEqual(known(B));
  });

  it("the margin is 10 seconds", () => {
    expect(REVIEW_ORDER_MARGIN_SECONDS).toBe(10);
  });

  it("the margin wins over a record that does not reach back: one update, in the margin of the time", () => {
    for (const time of ["10:00:00", "10:00:10"]) {
      expect(pointedAt([update(A, B, "10:00:00")], at(time))).toEqual(
        not("within-margin"),
      );
    }
  });

  it("an update in the margin makes the order unknown even when the record is whole around it", () => {
    // Two updates five seconds apart, the review five seconds after the
    // newer one: the older one alone would name B, the newer one C.
    const record = [
      update(B, C, "10:20:05"),
      update(A, B, "10:20:00"),
      update(X, A, "09:00:00"),
    ];
    expect(pointedAt(record, at("10:20:10"))).toEqual(not("within-margin"));
    // The older update is in the margin, the newer one is not yet there.
    expect(pointedAt(record, at("10:20:04"))).toEqual(not("within-margin"));
    expect(pointedAt(record, at("10:20:16"))).toEqual(known(C));
  });

  it("a record cut at its old end: a time older than every entry has no known place, a time the entries reach has the same answer as in the whole record", () => {
    const whole = [
      update(C, D, "10:40:00"),
      update(B, C, "10:20:00"),
      update(A, B, "09:00:00"),
    ];
    const cut = whole.slice(0, 2);
    expect(pointedAt(whole, at("10:10:00"))).toEqual(known(B));
    expect(pointedAt(cut, at("10:10:00"))).toEqual(not("not-covered"));
    for (const time of ["10:25:00", "10:45:00", "10:20:05"]) {
      expect(pointedAt(cut, at(time)), time).toEqual(
        pointedAt(whole, at(time)),
      );
    }
  });

  it("a gap at the time: the update after it does not start where the update before it ended", () => {
    const record = [
      update(X, D, "10:40:00"),
      update(B, C, "10:20:00"),
      update(A, B, "09:00:00"),
    ];
    expect(pointedAt(record, at("10:25:00"))).toEqual(not("gap"));
    // The record is whole around another time, and says where the branch
    // pointed then; after the newest update there is nothing to compare.
    expect(pointedAt(record, at("09:30:00"))).toEqual(known(B));
    expect(pointedAt(record, at("10:45:00"))).toEqual(known(D));
  });

  it("a gap below the time does not matter: only the update that follows the time is compared", () => {
    const record = [
      update(C, D, "10:40:00"),
      update(B, C, "10:20:00"),
      update(A, X, "09:00:00"),
    ];
    expect(pointedAt(record, at("10:25:00"))).toEqual(known(C));
    expect(pointedAt(record, at("09:30:00"))).toEqual(not("gap"));
  });

  it("two updates of one second: the newer one, which the host lists first, names the commit", () => {
    const record = [
      update(B, C, "09:00:00"),
      update(A, B, "09:00:00"),
      update(X, A, "08:00:00"),
    ];
    expect(pointedAt(record, at("10:00:00"))).toEqual(known(C));
    expect(pointedAt(record, at("08:30:00"))).toEqual(known(A));
  });

  it("names every reason a record does not say where the branch pointed", () => {
    expect([...TARGET_UNKNOWN]).toEqual([
      "within-margin",
      "not-covered",
      "merge-not-recorded",
      "gap",
    ]);
  });

  /**
   * The record names a commit for a time only when it holds the update of
   * the merge: an entry whose `after` is the merge commit. A list the host
   * has not written to its end lacks its newest entries and shows nothing
   * of it, so without that update it is not the record of any time.
   *
   * The branch here: created at A, moved to B at 09:00 and to C at 10:20,
   * merged at 10:40 (C to M, the merge commit), moved on to D at 11:00.
   */
  describe("the record must hold the update of the merge", () => {
    const M = "f".repeat(40);
    const WHOLE = [
      update(M, D, "11:00:00"),
      update(C, M, "10:40:00"),
      update(B, C, "10:20:00"),
      update(A, B, "09:00:00"),
    ];
    const UNRECORDED = not("merge-not-recorded");

    it("no update of the merge, and no update newer than the time (cut at its newest end before the time): not known, where the list alone names the commit before an update it lacks", () => {
      // The whole record says C for 10:25; the list that ends at 09:00 would say B.
      expect(targetAt(WHOLE, at("10:25:00"), M)).toEqual(known(C));
      expect(targetAt(WHOLE.slice(3), at("10:25:00"), M)).toEqual(UNRECORDED);
    });

    it("no update of the merge, an update newer than the time that starts where the one before it ended (cut between the time and the merge): not known", () => {
      expect(targetAt(WHOLE.slice(2), at("10:10:00"), M)).toEqual(UNRECORDED);
    });

    it("no update of the merge and a gap at the time: not known, and the missing update of the merge is the reason", () => {
      const record = [update(X, C, "10:20:00"), update(A, B, "09:00:00")];
      expect(targetAt(record, at("10:10:00"), M)).toEqual(UNRECORDED);
      // The same list with the update of the merge on top has the gap alone.
      expect(
        targetAt([update(C, M, "10:40:00"), ...record], at("10:10:00"), M),
      ).toEqual(not("gap"));
    });

    it("no update of the merge and no update older than the time: not known, and the record that does not reach back is the reason", () => {
      expect(targetAt(WHOLE.slice(2, 3), at("10:10:00"), M)).toEqual(
        not("not-covered"),
      );
      expect(targetAt([], at("10:10:00"), M)).toEqual(not("not-covered"));
    });

    it("no update of the merge and an update in the margin of the time: not known, and the margin is the reason", () => {
      expect(targetAt(WHOLE.slice(2), at("10:20:05"), M)).toEqual(
        not("within-margin"),
      );
    });

    it("an update that only starts at the merge commit is not the update of the merge", () => {
      // Nothing follows the time and an update precedes it: only the
      // missing update of the merge stands between this list and an answer.
      const record = [update(M, C, "10:50:00"), update(A, B, "09:00:00")];
      expect(targetAt(record, at("11:30:00"), M)).toEqual(UNRECORDED);
      expect(targetAt(record, at("11:30:00"), C)).toEqual(known(C));
    });

    it("a pull request without a merge commit has no update of the merge, whatever the record holds", () => {
      expect(targetAt(WHOLE, at("10:25:00"), null)).toEqual(UNRECORDED);
    });

    it("the merge commit is compared whole: another commit than the record names is not found in it", () => {
      expect(targetAt(WHOLE, at("10:25:00"), X)).toEqual(UNRECORDED);
      expect(targetAt(WHOLE, at("10:25:00"), M.slice(0, 12))).toEqual(
        UNRECORDED,
      );
    });

    it("the update of the merge on record, the time before it, the update after the time starts where the one before it ended: the after of the newest update older than the time", () => {
      expect(targetAt(WHOLE, at("10:25:00"), M)).toEqual(known(C));
      expect(targetAt(WHOLE, at("09:30:00"), M)).toEqual(known(B));
      // The update of the merge is the newest entry: the same answers.
      expect(targetAt(WHOLE.slice(1), at("10:25:00"), M)).toEqual(known(C));
      expect(targetAt(WHOLE.slice(1), at("09:30:00"), M)).toEqual(known(B));
    });

    it("the update of the merge on record, the time before it, a gap at the time: not known", () => {
      const record = [
        update(M, D, "11:00:00"),
        update(X, M, "10:40:00"),
        update(B, C, "10:20:00"),
        update(A, B, "09:00:00"),
      ];
      expect(targetAt(record, at("10:25:00"), M)).toEqual(not("gap"));
    });

    it("the update of the merge on record, the time in its second or in the margin after it: not known", () => {
      for (const time of ["10:40:00", "10:40:10"]) {
        expect(targetAt(WHOLE, at(time), M), time).toEqual(
          not("within-margin"),
        );
      }
    });

    it("the update of the merge on record, the time older than every update: not known", () => {
      expect(targetAt(WHOLE, at("08:00:00"), M)).toEqual(not("not-covered"));
      expect(targetAt(WHOLE.slice(1, 2), at("10:25:00"), M)).toEqual(
        not("not-covered"),
      );
    });

    it("the update of the merge on record, the time after it, no later update on record: the merge commit", () => {
      expect(targetAt(WHOLE.slice(1), at("10:50:00"), M)).toEqual(known(M));
      // Later than every update the whole record holds, too.
      expect(targetAt(WHOLE, at("11:05:00"), M)).toEqual(known(D));
    });

    it("the update of the merge on record, the time after it, a later update that starts where it ended: the after of the newest update older than the time", () => {
      expect(targetAt(WHOLE, at("10:50:00"), M)).toEqual(known(M));
    });

    it("the update of the merge on record, the time after it, a gap at the time: not known", () => {
      const record = [update(X, D, "11:00:00"), ...WHOLE.slice(1)];
      expect(targetAt(record, at("10:50:00"), M)).toEqual(not("gap"));
    });

    it("every cut at the newest end: one that loses the update of the merge is not known at any time, one that keeps it answers as the whole record for every time before the merge", () => {
      const times = [
        "09:30:00",
        "10:10:00",
        "10:25:00",
        "10:50:00",
        "11:05:00",
      ];
      const beforeMerge = times.slice(0, 3);
      for (let lost = 1; lost <= WHOLE.length; lost += 1) {
        const cut = WHOLE.slice(lost);
        const keeps = cut.some((entry) => entry.after === M);
        expect(keeps, `${lost} lost`).toBe(lost === 1);
        for (const time of keeps ? beforeMerge : times) {
          const got = targetAt(cut, at(time), M);
          if (keeps) {
            expect(got, `${lost} lost, ${time}`).toEqual(
              targetAt(WHOLE, at(time), M),
            );
          } else {
            expect(got.known, `${lost} lost, ${time}`).toBe(false);
          }
        }
      }
    });
  });
});

describe("orderToReview", () => {
  const at = (time: string): number => Date.parse(`2024-05-01T${time}Z`);
  /** The review of every row but the ones that name another. */
  const REVIEW = at("10:25:00");

  it("has three answers", () => {
    expect([...REVIEW_ORDERS]).toEqual(["before", "within-margin", "after"]);
  });

  it.each([
    ["long before the review", "09:00:00", "before"],
    ["11 seconds before the review: past the margin", "10:24:49", "before"],
    [
      "the last millisecond of the eleventh second before the review",
      "10:24:49.999",
      "before",
    ],
    [
      "10 seconds before the review: the far bound of the margin",
      "10:24:50",
      "within-margin",
    ],
    ["one second before the review", "10:24:59", "within-margin"],
    ["in the second of the review", "10:25:00", "within-margin"],
    [
      "in the second of the review, later by a fraction",
      "10:25:00.999",
      "within-margin",
    ],
    ["one second after the review", "10:25:01", "after"],
    ["long after the review", "11:00:00", "after"],
  ] as const)("%s: %s", (_what, time, expected) => {
    expect(orderToReview(at(time), REVIEW)).toBe(expected);
  });

  it("both times are compared to the second: a review late in its second has the same margin as one at its start", () => {
    const late = at("10:25:00.999");
    expect(orderToReview(at("10:24:49.999"), late)).toBe("before");
    expect(orderToReview(at("10:24:50"), late)).toBe("within-margin");
    expect(orderToReview(at("10:25:00"), late)).toBe("within-margin");
    expect(orderToReview(at("10:25:01"), late)).toBe("after");
  });

  it("the margin is the one of the target branch", () => {
    const edge = REVIEW - REVIEW_ORDER_MARGIN_SECONDS * 1000;
    expect(orderToReview(edge, REVIEW)).toBe("within-margin");
    expect(orderToReview(edge - 1000, REVIEW)).toBe("before");
  });

  it("before is the one answer that is given on proof alone: a time or a review that is no number is never before", () => {
    for (const [instant, review] of [
      [NaN, REVIEW],
      [REVIEW, NaN],
      [NaN, NaN],
      [REVIEW, -Infinity],
      [Infinity, REVIEW],
      [-Infinity, -Infinity],
    ] as const) {
      expect(orderToReview(instant, review), `${instant} ${review}`).not.toBe(
        "before",
      );
    }
    // A review that is no time has no margin either: every time is after it.
    expect(orderToReview(REVIEW, -Infinity)).toBe("after");
    expect(orderToReview(REVIEW, NaN)).toBe("after");
    expect(orderToReview(NaN, REVIEW)).toBe("after");
  });
});
