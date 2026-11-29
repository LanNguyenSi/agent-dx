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
    expect(targetAt(RECORD, at(time))).toEqual(expected);
  });

  it("an empty record covers no time", () => {
    expect(targetAt([], at("10:00:00"))).toEqual(not("not-covered"));
  });

  it("a time that is no time is before every record", () => {
    expect(targetAt(RECORD, -Infinity)).toEqual(not("not-covered"));
  });

  it("an update recorded with a fraction lies in its second: a review earlier in that second has no order with it, and the margin counts whole seconds", () => {
    const record = [update(B, C, "10:20:00.500"), update(A, B, "09:00:00")];
    expect(targetAt(record, at("10:20:00.100"))).toEqual(not("within-margin"));
    expect(targetAt(record, at("10:20:00.900"))).toEqual(not("within-margin"));
    expect(targetAt(record, at("10:20:10.100"))).toEqual(not("within-margin"));
    // 10.6 seconds later, and in the eleventh second after the update's.
    expect(targetAt(record, at("10:20:11.100"))).toEqual(known(C));
    expect(targetAt(record, at("10:19:59.900"))).toEqual(known(B));
  });

  it("the margin is 10 seconds", () => {
    expect(REVIEW_ORDER_MARGIN_SECONDS).toBe(10);
  });

  it("the margin wins over a record that does not reach back: one update, in the margin of the time", () => {
    for (const time of ["10:00:00", "10:00:10"]) {
      expect(targetAt([update(A, B, "10:00:00")], at(time))).toEqual(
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
    expect(targetAt(record, at("10:20:10"))).toEqual(not("within-margin"));
    // The older update is in the margin, the newer one is not yet there.
    expect(targetAt(record, at("10:20:04"))).toEqual(not("within-margin"));
    expect(targetAt(record, at("10:20:16"))).toEqual(known(C));
  });

  it("a record cut at its old end: a time older than every entry has no known place, a time the entries reach has the same answer as in the whole record", () => {
    const whole = [
      update(C, D, "10:40:00"),
      update(B, C, "10:20:00"),
      update(A, B, "09:00:00"),
    ];
    const cut = whole.slice(0, 2);
    expect(targetAt(whole, at("10:10:00"))).toEqual(known(B));
    expect(targetAt(cut, at("10:10:00"))).toEqual(not("not-covered"));
    for (const time of ["10:25:00", "10:45:00", "10:20:05"]) {
      expect(targetAt(cut, at(time)), time).toEqual(targetAt(whole, at(time)));
    }
  });

  it("a gap at the time: the update after it does not start where the update before it ended", () => {
    const record = [
      update(X, D, "10:40:00"),
      update(B, C, "10:20:00"),
      update(A, B, "09:00:00"),
    ];
    expect(targetAt(record, at("10:25:00"))).toEqual(not("gap"));
    // The record is whole around another time, and says where the branch
    // pointed then; after the newest update there is nothing to compare.
    expect(targetAt(record, at("09:30:00"))).toEqual(known(B));
    expect(targetAt(record, at("10:45:00"))).toEqual(known(D));
  });

  it("a gap below the time does not matter: only the update that follows the time is compared", () => {
    const record = [
      update(C, D, "10:40:00"),
      update(B, C, "10:20:00"),
      update(A, X, "09:00:00"),
    ];
    expect(targetAt(record, at("10:25:00"))).toEqual(known(C));
    expect(targetAt(record, at("09:30:00"))).toEqual(not("gap"));
  });

  it("two updates of one second: the newer one, which the host lists first, names the commit", () => {
    const record = [
      update(B, C, "09:00:00"),
      update(A, B, "09:00:00"),
      update(X, A, "08:00:00"),
    ];
    expect(targetAt(record, at("10:00:00"))).toEqual(known(C));
    expect(targetAt(record, at("08:30:00"))).toEqual(known(A));
  });

  it("names every reason a record does not say where the branch pointed", () => {
    expect([...TARGET_UNKNOWN]).toEqual([
      "within-margin",
      "not-covered",
      "gap",
    ]);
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
