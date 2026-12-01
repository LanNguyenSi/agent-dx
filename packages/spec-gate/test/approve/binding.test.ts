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
import { MERGE_PUSH_KINDS } from "../../src/approve/landing.js";
import { REF_UPDATE_KINDS, type RefUpdateKind } from "../../src/host/index.js";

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
    kind: RefUpdateKind = "push",
  ): RecordedUpdate => ({ before, after, instant: at(time), kind });
  /**
   * Created at A, then three moves, the newest update first. The newest one
   * is the update of the merge, so every time below it has an update that
   * is newer.
   */
  const RECORD = [
    update(C, D, "10:40:00", "pr_merge"),
    update(B, C, "10:20:00"),
    update(A, B, "09:00:00"),
  ];
  const known = (commit: string): TargetAt => ({ known: true, commit });
  const not = (why: TargetUnknown): TargetAt => ({ known: false, why });
  /**
   * `targetAt` for a record whose newest update is the one of the merge:
   * the merge commit is the `after` of that update, and `D` for a record
   * without an entry. The cases about a record that does not hold the update
   * of the merge, and about a time after it, stand in blocks of their own
   * below.
   */
  const pointedAt = (
    record: readonly RecordedUpdate[],
    instant: number,
  ): TargetAt => targetAt(record, instant, record[0]?.after ?? D);

  it.each([
    ["between two updates: the after of the older one", "10:25:00", known(C)],
    [
      // The list does not show that it was written past the time.
      "after the newest update, the one of the merge: no update is newer",
      "10:45:00",
      not("no-newer-update"),
    ],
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
    const record = [
      update(C, D, "11:00:00", "pr_merge"),
      update(B, C, "10:20:00.500"),
      update(A, B, "09:00:00"),
    ];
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
      update(C, D, "11:00:00", "pr_merge"),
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
      update(C, D, "10:40:00", "pr_merge"),
      update(B, C, "10:20:00"),
      update(A, B, "09:00:00"),
    ];
    const cut = whole.slice(0, 2);
    expect(pointedAt(whole, at("10:10:00"))).toEqual(known(B));
    expect(pointedAt(cut, at("10:10:00"))).toEqual(not("not-covered"));
    expect(pointedAt(whole, at("10:25:00"))).toEqual(known(C));
    for (const time of ["10:25:00", "10:45:00", "10:20:05"]) {
      expect(pointedAt(cut, at(time)), time).toEqual(
        pointedAt(whole, at(time)),
      );
    }
  });

  it("a gap at the time: the update after it does not start where the update before it ended", () => {
    const record = [
      update(X, D, "10:40:00", "pr_merge"),
      update(B, C, "10:20:00"),
      update(A, B, "09:00:00"),
    ];
    expect(pointedAt(record, at("10:25:00"))).toEqual(not("gap"));
    // The record is whole around another time, and the gap lies between
    // that time and the update of the merge: not known there either.
    expect(pointedAt(record, at("09:30:00"))).toEqual(not("gap"));
    // After the newest update no update follows, and that is named first.
    expect(pointedAt(record, at("10:45:00"))).toEqual(not("no-newer-update"));
  });

  it("a gap below the update before the time does not matter: no entry below the oldest of the three is compared", () => {
    const record = [
      update(C, D, "10:40:00", "pr_merge"),
      update(B, C, "10:20:00"),
      update(A, X, "09:00:00"),
    ];
    expect(pointedAt(record, at("10:25:00"))).toEqual(known(C));
    expect(pointedAt(record, at("09:30:00"))).toEqual(not("gap"));
  });

  it("two updates of one second: the newer one, which the host lists first, names the commit", () => {
    const record = [
      update(C, D, "11:00:00", "pr_merge"),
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
      "no-newer-update",
      "gap",
    ]);
  });

  /**
   * The record names a commit for a time only when it holds the update of
   * the merge: an entry of a merge kind whose `after` is the merge commit.
   * A list the host has not written to its end lacks its newest entries and
   * shows nothing of it, so without that update it is not the record of any
   * time.
   *
   * The branch here: created at A, moved to B at 09:00 and to C at 10:20,
   * merged at 10:40 (C to M, the merge commit), moved on to D at 11:00.
   */
  describe("the record must hold the update of the merge", () => {
    const M = "f".repeat(40);
    const WHOLE = [
      update(M, D, "11:00:00"),
      update(C, M, "10:40:00", "pr_merge"),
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
        targetAt(
          [update(C, M, "10:40:00", "pr_merge"), ...record],
          at("10:10:00"),
          M,
        ),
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
      // An update precedes the time and one follows it, whole between them:
      // only the missing update of the merge stands between this list and
      // an answer. With the commit the merge update ends at as the merge
      // commit, the same list answers.
      const record = [
        update(C, D, "11:40:00"),
        update(M, C, "10:50:00", "pr_merge"),
        update(A, B, "09:00:00"),
      ];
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
        update(X, M, "10:40:00", "pr_merge"),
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

    it("the update of the merge on record, the time after it, no later update on record: not known, where the list alone names the merge commit", () => {
      // The list names the merge commit, and a list cut after the update of
      // the merge names it as well, whatever the branch did before the
      // time: not known, until an update newer than the time is on record.
      const unpassed = not("no-newer-update");
      expect(targetAt(WHOLE.slice(1), at("10:50:00"), M)).toEqual(unpassed);
      // Later than every update the whole record holds, too.
      expect(targetAt(WHOLE, at("11:05:00"), M)).toEqual(unpassed);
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
      // The cut that keeps the update of the merge and loses the one after
      // it: a time after the merge, which the whole record answers, is not
      // known in it.
      expect(targetAt(WHOLE, at("10:50:00"), M)).toEqual(known(M));
      expect(targetAt(WHOLE.slice(1), at("10:50:00"), M).known).toBe(false);
    });
  });

  /**
   * One case per row of the table in docs/approve.md ("The record must
   * reach the merge and the review"), in its order. E is the update of the
   * merge, R the time of the review, D the answer.
   *
   * The branch: created at A, moved to B at 09:00 and to C at 10:20, merged
   * at 10:40 (C to M), moved on to D at 11:00 and to N at 11:20.
   */
  describe("the truth table of the record", () => {
    const M = "f".repeat(40);
    const N = "9".repeat(40);
    /** The position of each update of `record`, for a row that changes one. */
    const LATEST = 0;
    const LATER = 1;
    const E = 2;
    const MOVED = 3;
    const record = (kind: RefUpdateKind = "pr_merge"): RecordedUpdate[] => [
      update(D, N, "11:20:00"),
      update(M, D, "11:00:00"),
      update(C, M, "10:40:00", kind),
      update(B, C, "10:20:00"),
      update(A, B, "09:00:00"),
    ];
    /** `record()` with the update at `index` starting at a commit no update ended at. */
    const brokenAbove = (index: number): RecordedUpdate[] =>
      record().map((entry, i) =>
        i === index ? { ...entry, before: X } : entry,
      );
    const UNRECORDED = not("merge-not-recorded");
    const GAP = not("gap");
    /** Before E, between two updates; before E, below both; after E; after E and the update that follows it. */
    const BEFORE_E = "10:25:00";
    const LONG_BEFORE_E = "09:30:00";
    const AFTER_E = "10:50:00";
    const LONG_AFTER_E = "11:10:00";

    it.each(MERGE_PUSH_KINDS.map((kind) => [kind] as const))(
      "E of kind %s, R before E, E at least after R, the chain whole: the after of the update before R",
      (kind) => {
        expect(targetAt(record(kind), at(BEFORE_E), M)).toEqual(known(C));
        expect(targetAt(record(kind), at(LONG_BEFORE_E), M)).toEqual(known(B));
        // E is the newest update of the list: no update newer than the
        // merge is needed.
        expect(targetAt(record(kind).slice(E), at(BEFORE_E), M)).toEqual(
          known(C),
        );
      },
    );

    it("the kinds of an update of the merge are pr_merge and merge_queue_merge, and no other", () => {
      expect([...MERGE_PUSH_KINDS]).toEqual(["pr_merge", "merge_queue_merge"]);
    });

    /** Every kind a host can record that is not a merge of its own. */
    const OTHER_KINDS = REF_UPDATE_KINDS.filter(
      (kind) => !MERGE_PUSH_KINDS.includes(kind),
    );

    it("every kind but the two of a merge is tried below", () => {
      expect(OTHER_KINDS).toEqual([
        "push",
        "force_push",
        "branch_creation",
        "branch_deletion",
      ]);
    });

    it.each(OTHER_KINDS.map((kind) => [kind] as const))(
      "a %s whose after is the merge commit, and no E: not known, no update of the merge, wherever R lies",
      (kind) => {
        for (const time of [
          BEFORE_E,
          LONG_BEFORE_E,
          AFTER_E,
          LONG_AFTER_E,
          "11:30:00",
        ]) {
          expect(targetAt(record(kind), at(time), M), time).toEqual(UNRECORDED);
        }
        // As the only update of the list that names the merge commit, and
        // as the newest one: a list cut after it.
        expect(targetAt(record(kind).slice(E), at(BEFORE_E), M)).toEqual(
          UNRECORDED,
        );
        expect(targetAt(record(kind).slice(E), at(AFTER_E), M)).toEqual(
          UNRECORDED,
        );
        // Beside the update of the merge it changes nothing: E is on record.
        const both = [
          update(D, M, "11:40:00", kind),
          update(N, D, "11:30:00"),
          ...record(),
        ];
        expect(targetAt(both, at(BEFORE_E), M)).toEqual(known(C));
        expect(targetAt(both, at(AFTER_E), M)).toEqual(known(M));
      },
    );

    it("no update whose after is the merge commit: not known, no update of the merge", () => {
      // A list cut before the merge, and a pull request without a merge commit.
      expect(targetAt(record().slice(MOVED), at(BEFORE_E), M)).toEqual(
        UNRECORDED,
      );
      expect(targetAt(record(), at(BEFORE_E), null)).toEqual(UNRECORDED);
      expect(targetAt(record(), at(AFTER_E), null)).toEqual(UNRECORDED);
      // An update of a merge kind that ends at another commit is not E.
      expect(targetAt(record(), at(BEFORE_E), X)).toEqual(UNRECORDED);
    });

    it("E, R after E, one update after R, the chain whole: the after of the update before R, the merge commit or a later commit the record holds", () => {
      expect(targetAt(record(), at(AFTER_E), M)).toEqual(known(M));
      expect(targetAt(record(), at(LONG_AFTER_E), M)).toEqual(known(D));
      // One update after R is enough: the list cut above it.
      expect(targetAt(record().slice(LATER), at(AFTER_E), M)).toEqual(known(M));
    });

    it("E, R after E, no update after R: not known, no update newer than the review", () => {
      const unpassed = not("no-newer-update");
      // A list cut after E, which the whole record answers with M.
      expect(targetAt(record().slice(E), at(AFTER_E), M)).toEqual(unpassed);
      // A list cut after the update that follows E.
      expect(targetAt(record().slice(LATER), at(LONG_AFTER_E), M)).toEqual(
        unpassed,
      );
      // R after every update the whole record holds.
      expect(targetAt(record(), at("11:30:00"), M)).toEqual(unpassed);
      // An update one second after R is newer than it.
      expect(targetAt(record(), at("11:19:59"), M)).toEqual(known(D));
    });

    it("an update that follows R in the list and whose time is no time is no update newer than the review", () => {
      const untimed: RecordedUpdate = {
        before: M,
        after: D,
        instant: NaN,
        kind: "push",
      };
      const list = [untimed, ...record().slice(E)];
      expect(targetAt(list, at(AFTER_E), M)).toEqual(not("no-newer-update"));
      // With a time after R the same list answers.
      expect(
        targetAt(
          [update(M, D, "11:00:00"), ...record().slice(E)],
          at(AFTER_E),
          M,
        ),
      ).toEqual(known(M));
    });

    it("E, R in the second of an update or in the 10 seconds after it, E included: not known, an update in the margin", () => {
      for (const time of [
        "10:40:00",
        "10:40:10",
        "10:20:05",
        "11:00:00",
        "11:00:10",
        "11:20:10",
      ]) {
        expect(targetAt(record(), at(time), M), time).toEqual(
          not("within-margin"),
        );
      }
      expect(targetAt(record(), at("10:40:11"), M)).toEqual(known(M));
    });

    it("E, R older than every update: not known, no update older than the review", () => {
      expect(targetAt(record(), at("08:00:00"), M)).toEqual(not("not-covered"));
      expect(targetAt(record().slice(0, MOVED), at(BEFORE_E), M)).toEqual(
        not("not-covered"),
      );
    });

    it("E, R before E, the chain broken at R: not known, a gap", () => {
      // The update after R is E itself.
      expect(targetAt(brokenAbove(E), at(BEFORE_E), M)).toEqual(GAP);
      // The update after R is an update older than E.
      expect(targetAt(brokenAbove(MOVED), at(LONG_BEFORE_E), M)).toEqual(GAP);
    });

    it("E, R before E, the chain broken between the update after R and E: not known, a gap", () => {
      // E starts at a commit no update ended at: a merge entry with a wrong
      // before, away from the review, whose two neighbours are whole.
      expect(targetAt(record(), at(LONG_BEFORE_E), M)).toEqual(known(B));
      expect(targetAt(brokenAbove(E), at(LONG_BEFORE_E), M)).toEqual(GAP);
    });

    it("E, R after E, the chain broken at R: not known, a gap", () => {
      // The update before R is E itself.
      expect(targetAt(brokenAbove(LATER), at(AFTER_E), M)).toEqual(GAP);
      // The update before R is an update newer than E.
      expect(targetAt(brokenAbove(LATEST), at(LONG_AFTER_E), M)).toEqual(GAP);
    });

    it("E, R after E, the chain broken between E and the update before R: not known, a gap", () => {
      expect(targetAt(record(), at(LONG_AFTER_E), M)).toEqual(known(D));
      expect(targetAt(brokenAbove(LATER), at(LONG_AFTER_E), M)).toEqual(GAP);
    });

    it("E, the chain broken only above the newest or below the oldest of the three: as without the break", () => {
      // R before E: E is the newest of the three, the update before R the oldest.
      for (const above of [LATEST, LATER]) {
        expect(
          targetAt(brokenAbove(above), at(BEFORE_E), M),
          `${above}`,
        ).toEqual(known(C));
      }
      expect(targetAt(brokenAbove(MOVED), at(BEFORE_E), M)).toEqual(known(C));
      // R after E: the update after R is the newest, E the oldest.
      expect(targetAt(brokenAbove(LATEST), at(AFTER_E), M)).toEqual(known(M));
      for (const below of [E, MOVED]) {
        expect(
          targetAt(brokenAbove(below), at(AFTER_E), M),
          `${below}`,
        ).toEqual(known(M));
        expect(
          targetAt(brokenAbove(below), at(LONG_AFTER_E), M),
          `${below}`,
        ).toEqual(known(D));
      }
    });

    it("E of a rebase merge of N commits, one pr_merge whose after is the last replayed commit: as E in the rows above", () => {
      // Three commits replayed on C: the host records one update from C to
      // the last of them, and the two before it are the after of no update.
      const [first, second, last] = ["1", "2", "3"].map((n) => n.repeat(40));
      const rebased = [
        update(last!, D, "11:00:00"),
        update(C, last!, "10:40:00", "pr_merge"),
        update(B, C, "10:20:00"),
        update(A, B, "09:00:00"),
      ];
      expect(targetAt(rebased, at(BEFORE_E), last!)).toEqual(known(C));
      expect(targetAt(rebased, at(AFTER_E), last!)).toEqual(known(last!));
      expect(targetAt(rebased.slice(1), at(AFTER_E), last!)).toEqual(
        not("no-newer-update"),
      );
      // A commit the replay made before the last is no merge commit of the
      // record: the host names the last one.
      for (const inner of [first!, second!]) {
        expect(targetAt(rebased, at(BEFORE_E), inner)).toEqual(UNRECORDED);
      }
    });

    it("the update of a merge-queue group whose after is the merge commit of another member: not known, no update of the merge", () => {
      // Two pull requests merged as one group: the branch moves from C over
      // the merge commit of the first to the merge commit of the second.
      const [one, two] = ["1", "2"].map((n) => n.repeat(40));
      const group = [
        update(two!, D, "11:00:00"),
        update(C, two!, "10:40:00", "merge_queue_merge"),
        update(B, C, "10:20:00"),
        update(A, B, "09:00:00"),
      ];
      for (const time of [BEFORE_E, AFTER_E]) {
        expect(targetAt(group, at(time), one!), time).toEqual(UNRECORDED);
      }
      // The last member has the update for its own.
      expect(targetAt(group, at(BEFORE_E), two!)).toEqual(known(C));
      expect(targetAt(group, at(AFTER_E), two!)).toEqual(known(two!));
    });

    /**
     * Not a row of the table: the order of the reasons, and a record with
     * more than one update of the merge.
     */
    it("when several reasons hold, the first is named: the margin, no older update, no update of the merge, no newer update, a gap", () => {
      // No update of the merge and no update newer than the time.
      expect(targetAt(record("push"), at("11:30:00"), M)).toEqual(UNRECORDED);
      // No update newer than the time and a gap below it.
      expect(targetAt(brokenAbove(E).slice(E), at(AFTER_E), M)).toEqual(
        not("no-newer-update"),
      );
      // No update older than the time and no update of the merge.
      expect(targetAt(record("push"), at("08:00:00"), M)).toEqual(
        not("not-covered"),
      );
      // An update in the margin and everything else.
      expect(targetAt(brokenAbove(E).slice(E), at("10:40:05"), X)).toEqual(
        not("within-margin"),
      );
    });

    it("several updates of the merge: the chain is compared from the newest of them down to the oldest", () => {
      // The branch was moved back to C after the merge and the host merged
      // to M once more: two updates of a merge kind end at M.
      const twice = (): RecordedUpdate[] => [
        update(M, D, "12:00:00"),
        update(C, M, "11:40:00", "merge_queue_merge"),
        update(N, C, "11:20:00", "force_push"),
        update(M, N, "11:00:00"),
        update(C, M, "10:40:00", "pr_merge"),
        update(B, C, "10:20:00"),
        update(A, B, "09:00:00"),
      ];
      const broken = (index: number): RecordedUpdate[] =>
        twice().map((entry, i) =>
          i === index ? { ...entry, before: X } : entry,
        );
      // R below both, between them and above both, the chain whole.
      expect(targetAt(twice(), at("10:25:00"), M)).toEqual(known(C));
      expect(targetAt(twice(), at("11:10:00"), M)).toEqual(known(N));
      expect(targetAt(twice(), at("11:50:00"), M)).toEqual(known(M));
      // R below both: a break between the two is in the span, up to the
      // newest update of the merge, and a break above it is not.
      expect(targetAt(broken(2), at("10:25:00"), M)).toEqual(GAP);
      expect(targetAt(broken(1), at("10:25:00"), M)).toEqual(GAP);
      expect(targetAt(broken(0), at("10:25:00"), M)).toEqual(known(C));
      // R above both: a break between the two is in the span, down to the
      // oldest update of the merge, and a break below it is not.
      expect(targetAt(broken(2), at("11:50:00"), M)).toEqual(GAP);
      expect(targetAt(broken(3), at("11:50:00"), M)).toEqual(GAP);
      expect(targetAt(broken(4), at("11:50:00"), M)).toEqual(known(M));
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
