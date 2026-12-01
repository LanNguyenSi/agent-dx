/**
 * The binding of a merged pull request to a spec, as a pure rule over the
 * states a spec can have at a commit.
 *
 * After the merge the approval check judges the spec at the tip of the
 * default branch. The state it judges there is "proposed, with the digest
 * at the tip". A pull request is the one that brought the spec only when
 * that state arrives twice:
 *
 * - over the reviewed commits: the spec is in that state at the head commit
 *   that was approved, and is not at the merge base of that head with the
 *   first parent of the merge commit;
 * - on the default branch: some measured first-parent step goes from another
 *   state to that state.
 *
 * Both are one question about the two ends of a range, `arrives`. A range
 * whose end is in another state never counts, whatever its start is: a
 * spec that is a draft, or is not there, at both ends was not brought, and
 * neither was one that arrives at a text the tip does not hold.
 *
 * The states at commits do not say when an approval was given. `targetAt`
 * below reads that from the host's record of the target branch.
 */
import type { RefUpdateKind } from "../host/index.js";
import { MERGE_PUSH_KINDS } from "./landing.js";

/** The states a spec can have at a commit, seen from the tip that is judged. */
export const SPEC_STANDINGS = [
  /** No `spec.md` that parses: the spec is not there, or cannot be read. */
  "absent",
  /** A `spec.md` that parses with a status other than `proposed`. */
  "not-proposed",
  /** `proposed`, with another digest than the tip has, or with none. */
  "proposed-other",
  /** `proposed`, with the digest the tip has. */
  "proposed-tip",
] as const;
export type SpecStanding = (typeof SPEC_STANDINGS)[number];

/**
 * The standing of a spec at a commit: `state` is its frontmatter state
 * there (`null` when `spec.md` is missing or does not parse), `digest` its
 * digest there (`null` when none exists), `tipDigest` the digest judged at
 * the tip (`null` when the tip has none: then nothing is `proposed-tip`).
 */
export function standingOf(
  state: { status: string } | null,
  digest: string | null,
  tipDigest: string | null,
): SpecStanding {
  if (state === null) return "absent";
  if (state.status !== "proposed") return "not-proposed";
  return tipDigest !== null && digest === tipDigest
    ? "proposed-tip"
    : "proposed-other";
}

/**
 * Whether the state judged at the tip arrives over a range: the spec is
 * `proposed-tip` at its end and is not at its start.
 */
export function arrives(start: SpecStanding, end: SpecStanding): boolean {
  return end === "proposed-tip" && start !== "proposed-tip";
}

/**
 * Where the target branch pointed when a review was submitted, read from
 * the host's record of the updates of that branch.
 *
 * The states of a spec at commits do not say what a reviewer was shown. A
 * pull request shows its change against the target branch as that branch
 * stood then: an approval given while the target branch already held the
 * spec in the state judged at the tip is an approval of a pull request that
 * did not bring it, even when a later move of the target branch makes the
 * same commits bring it. The approval check therefore asks, per approval,
 * for the commit the target branch pointed to at the time of the review,
 * and that commit is known only when the record says so without a doubt.
 */

/** One recorded update of the target branch: what the rule reads of it. */
export interface RecordedUpdate {
  /** The commit the branch pointed to before the update. */
  before: string;
  /** The commit the branch pointed to after it. */
  after: string;
  /** When the host recorded it, in milliseconds since the epoch. */
  instant: number;
  /** What the host says the update was: a merge of its own, or another move. */
  kind: RefUpdateKind;
}

/** Why a record does not say where the branch pointed at a time. */
export const TARGET_UNKNOWN = [
  /** An update lies in the margin up to the time asked for: which came first is not told. */
  "within-margin",
  /** No update is older than the time asked for: the record does not reach back to it. */
  "not-covered",
  /** No update of a merge put the merge commit on the branch: the record does not reach the merge. */
  "merge-not-recorded",
  /** No update is newer than the time asked for: the record does not reach past it. */
  "no-newer-update",
  /** An update the answer is read from does not start where the update before it ended. */
  "gap",
] as const;
export type TargetUnknown = (typeof TARGET_UNKNOWN)[number];

export type TargetAt =
  { known: true; commit: string } | { known: false; why: TargetUnknown };

/** The second an instant lies in: a host gives its times to the second. */
const secondOf = (instant: number): number => Math.floor(instant / 1000);

/**
 * How many seconds before a review an update may lie and still have no
 * order with it.
 *
 * The time of a review and the time of an update come from two records of
 * the host, and the two do not agree to the second: for one and the same
 * merge the update of the branch was observed a second before the merge
 * time the host reports. An update stamped shortly before a review may
 * therefore have taken effect after it, and read as "before the review" it
 * would make an approval count that was given before the move. The margin
 * is well above that difference, so that a skew between the two records is
 * not read as an order.
 *
 * It reaches back only. An update stamped after the review, by however
 * little, is read as after it, and that side has no allowance: an update
 * that took effect before the review and carries a later stamp is read as
 * a later move, and the review is judged against the commit before it. A
 * margin on that side would leave every approval given in the seconds
 * before a move of the branch without an order, the merge of the pull
 * request included.
 */
export const REVIEW_ORDER_MARGIN_SECONDS = 10;

/** Where a time from a record of the host stands to the time of a review. */
export const REVIEW_ORDERS = ["before", "within-margin", "after"] as const;
export type ReviewOrder = (typeof REVIEW_ORDERS)[number];

/**
 * Where `instant`, a time from a record of the host, stands to a review
 * submitted at `review`. Both are compared to the second.
 *
 * - `before`: its second lies more than `REVIEW_ORDER_MARGIN_SECONDS`
 *   seconds before the second of the review;
 * - `within-margin`: it is the second of the review or one of the
 *   `REVIEW_ORDER_MARGIN_SECONDS` seconds before it. The two have no order;
 * - `after`: everything else, which is a later second by however little,
 *   and a time or a review that is no number.
 *
 * One rule for every record of the host that is put in an order with a
 * review: the updates of the target branch (`targetAt`) and the changes of
 * the target of a pull request. Only `before` ever lets an approval count,
 * so that is the one answer that is given on proof alone.
 */
export function orderToReview(instant: number, review: number): ReviewOrder {
  const at = secondOf(instant);
  const second = secondOf(review);
  if (at < second - REVIEW_ORDER_MARGIN_SECONDS) return "before";
  return at <= second ? "within-margin" : "after";
}

/**
 * Whether `update` is an update of the merge that put `merge` on the branch:
 * an update the host itself made to merge a pull request or a merge-queue
 * group (`MERGE_PUSH_KINDS`) whose `after` is that commit. A push, a forced
 * push and the creation of a branch can name the merge commit as well, at
 * any time an account chooses, and none of them is the merge. Without a
 * merge commit (`null`) no update is one.
 */
const isMergeOf = (update: RecordedUpdate, merge: string | null): boolean =>
  update.after === merge && MERGE_PUSH_KINDS.includes(update.kind);

/**
 * The commit the target branch pointed to at `instant`, by `updates`, the
 * record of its updates with the newest first (`readHostFacts` gives no
 * list in another order), for the pull request whose merge put the commit
 * `merge` on that branch (`null` when the host names no merge commit).
 *
 * The assurance: the record names a commit only when it holds three updates
 * as one chain. The update before `instant`, the newest one that is older
 * than it by more than the margin, whose `after` is the answer; an update
 * after `instant`; and the update of the merge (`isMergeOf`). A host writes
 * the newest update last, and a list it has not written to its end lacks
 * its newest entries with nothing to show for it: what it holds is in
 * order, with none left out in between. Read as the record, such a list
 * names the commit before an update it lacks. The three updates close that:
 * a list cut before the merge lacks the update of the merge, a list cut
 * after the merge and before `instant` holds no update after `instant`,
 * and a list cut after `instant` lacks nothing the answer is read from. For
 * a time before the merge the update of the merge is an update after it; a
 * time after the merge has an answer only once the branch has a later
 * update on record.
 *
 * So the commit is known only when all of this holds:
 *
 * - no update lies in the margin: its second is neither the second of
 *   `instant` nor one of the `REVIEW_ORDER_MARGIN_SECONDS` seconds before
 *   it. The times of a review and of an update are compared to the second,
 *   and an update that close before the instant has no order with it;
 * - an update older than `instant` exists: a record that begins later says
 *   nothing about the time before it, and the oldest entry of a record is
 *   never taken for the beginning of the branch. A record that was cut at
 *   its old end is read the same way;
 * - the record holds an update of the merge. An update of another kind that
 *   names `merge`, and one that only starts at it, is not one, and without
 *   a merge commit there is none;
 * - the entry above the update before `instant` is an update whose second
 *   is after the second of `instant`. That is given on proof alone: a time
 *   that is no number is not after it;
 * - every update from the newest to the oldest of the update after
 *   `instant`, the update before it and every update of the merge starts
 *   where the update before it ended: otherwise the branch moved in between
 *   without an entry. An update missing anywhere in that span leaves two
 *   entries whose ends do not meet. The entries above the newest and below
 *   the oldest of them are not compared: what is missing there is newer
 *   than every update the answer is read from, or older than all of them.
 *
 * When several of these fail, the reason is the first of: an update in the
 * margin, no update older than `instant`, no update of the merge, no update
 * newer than `instant`, a gap.
 */
export function targetAt(
  updates: readonly RecordedUpdate[],
  instant: number,
  merge: string | null,
): TargetAt {
  const second = secondOf(instant);
  if (
    updates.some(
      (update) => orderToReview(update.instant, instant) === "within-margin",
    )
  ) {
    return { known: false, why: "within-margin" };
  }
  const index = updates.findIndex(
    (update) => secondOf(update.instant) < second,
  );
  if (index < 0) return { known: false, why: "not-covered" };
  const merges = updates.flatMap((update, at) =>
    isMergeOf(update, merge) ? [at] : [],
  );
  if (merges.length === 0) return { known: false, why: "merge-not-recorded" };
  const later = updates[index - 1];
  if (later === undefined || !(secondOf(later.instant) > second)) {
    return { known: false, why: "no-newer-update" };
  }
  const newest = Math.min(index - 1, merges[0]!);
  const oldest = Math.max(index, merges[merges.length - 1]!);
  for (let at = newest; at < oldest; at += 1) {
    if (updates[at]!.before !== updates[at + 1]!.after) {
      return { known: false, why: "gap" };
    }
  }
  return { known: true, commit: updates[index]!.after };
}
