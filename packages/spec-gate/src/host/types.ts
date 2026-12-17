/**
 * The host adapter: the facts the approval check needs from the place a
 * pull request lives (a code host), as typed values.
 *
 * Every value an adapter returns comes from the host's own event or API:
 * who opened the pull request, which commit a review was submitted on, what
 * the host enforces. Nothing may be taken from text a pull request author
 * writes (title, body, comments, commit messages, labels, branch names
 * other than the target ref the host reports), because that text is the
 * input of the party the check is about.
 *
 * The approval check treats an adapter as a source that can fail: a method
 * that throws, rejects or returns a value outside these types makes the
 * condition that needed it fail (`host-failed`). An adapter therefore never
 * guesses: what it cannot determine it reports as `unknown` where the type
 * has that value, and throws where it has none.
 */

import {
  DEFAULT_SPECS_ROOT,
  reviewPathOfRoot,
  specsRootProblem,
} from "../formats/specs-root.js";

/** The states of a submitted review that the approval check knows. */
export const REVIEW_STATES = [
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

/** What the host does about reviews for a path. */
export const ENFORCEMENT_STATES = [
  "enforced",
  "not-enforced",
  "unknown",
] as const;
export type Enforcement = (typeof ENFORCEMENT_STATES)[number];

/** Whether the host itself vouches for a CI run at a ref. */
export const CI_RUN_STATES = ["verified", "unverified", "unknown"] as const;
export type CiRunStatus = (typeof CI_RUN_STATES)[number];

/**
 * What the host answers about one CI run: `status` is its vouching, and
 * `conclusion` is how the whole run ended as the host names it (`success`,
 * `failure`, `cancelled`, ...), `null` when the host names none or the run
 * has not completed. The conclusion is the run's, not one job's.
 */
export interface CiRunAnswer {
  status: CiRunStatus;
  conclusion: string | null;
}

/**
 * The kinds of update a host records for a branch. The approval check reads
 * the kind to tell the update that merged a pull request (`pr_merge`,
 * `merge_queue_merge`) from any other update that names the same commit, both
 * where it measures what landed and where it orders a review; it is typed so
 * that an update of a kind the adapter does not know is never handed on as one
 * it knows.
 */
export const REF_UPDATE_KINDS = [
  "push",
  "force_push",
  "branch_creation",
  "branch_deletion",
  "pr_merge",
  "merge_queue_merge",
] as const;
export type RefUpdateKind = (typeof REF_UPDATE_KINDS)[number];

/**
 * A path whose review enforcement the approval check asks for: a directory
 * of the repository with a trailing `/`.
 */
export type ReviewPath = `${string}/`;

/** The settings directory, whose review is asked about whatever the spec root is. */
export const SETTINGS_REVIEW_PATH: ReviewPath = ".spec-gate/";

/**
 * The paths condition 6 asks the host about for a repository whose config
 * names no `specs_root`: the default spec root and `.spec-gate/`, in that
 * order.
 */
export const REVIEW_PATHS: readonly ReviewPath[] = [
  reviewPathOfRoot(DEFAULT_SPECS_ROOT) as ReviewPath,
  SETTINGS_REVIEW_PATH,
];

/**
 * The paths condition 6 asks the host about: the spec root of the
 * repository (`specs/` unless `specs_root` says otherwise) and
 * `.spec-gate/`, in that order. `root` is a valid spec root.
 */
export function reviewPathsOf(root: string): ReviewPath[] {
  return [reviewPathOfRoot(root) as ReviewPath, SETTINGS_REVIEW_PATH];
}

/**
 * The review paths of an adapter option `specsRoot`: those of the default
 * root when it is absent, those of the root it names when that is a valid
 * spec root. Anything else is a configuration that went wrong and is
 * refused, as the other options of the adapter are.
 */
export function reviewPathsOfOption(specsRoot: unknown): readonly ReviewPath[] {
  if (specsRoot === undefined) return REVIEW_PATHS;
  if (specsRootProblem(specsRoot) !== null) {
    throw new Error("github: specsRoot must be a valid spec root path");
  }
  return reviewPathsOf(specsRoot as string);
}

/** The pull request under check. */
export interface HostPullRequest {
  /** The number the host gave it. */
  number: number;
  /** The login of the account that opened it. */
  author: string;
  /** The full id of its head commit. */
  head: string;
  /** The full id of its base commit, as the host reports it. */
  base: string;
  /** The full name of the branch it targets on the host: `refs/heads/<branch>`. */
  targetRef: string;
  /**
   * Whether the host reports it as merged. `true` only when the host says so
   * itself; a closed pull request and one whose state the host does not give
   * are not merged.
   */
  merged: boolean;
  /**
   * The full id of the commit the merge put on the target branch: the merge
   * commit, the one commit of a squash merge or the last commit of a rebase
   * merge. `null` when the pull request is not merged: the trial merge a
   * host computes for an open pull request is never reported here.
   */
  mergeCommit: string | null;
}

/**
 * One submitted review. A review that was never submitted (a pending draft)
 * is not a review and is left out by the adapter.
 */
export interface HostReview {
  /** The login of the reviewer. */
  login: string;
  /** Its state now: a dismissed approval is `DISMISSED`, not `APPROVED`. */
  state: ReviewState;
  /** The full id of the commit the review was submitted on. */
  commit: string;
  /** When it was submitted: an ISO 8601 date-time with `Z` or a numeric offset. */
  submittedAt: string;
}

/**
 * The last commit on the default branch that changed a file under
 * `.spec-gate/`, and who approved the change that brought it in. `null` is
 * "unknown": the host cannot tell, or no such commit exists.
 */
export interface HostConfigCommit {
  /** The full id of that commit, or `null`. */
  commit: string | null;
  /** The login of the approver of that change, or `null`. */
  approver: string | null;
}

/**
 * One update of the target branch, from the host's own record of the
 * updates of that branch: the branch pointed to `before`, and from `at` on
 * to `after`.
 */
export interface HostRefUpdate {
  /**
   * The full id of the commit the branch pointed to before the update. The
   * all-zero id, as git writes a ref that does not exist, when the update
   * created the branch.
   */
  before: string;
  /**
   * The full id of the commit the branch pointed to after the update. The
   * all-zero id when the update deleted the branch.
   */
  after: string;
  /** When the host recorded it: an ISO 8601 date-time with `Z` or a numeric offset. */
  at: string;
  /** What the host says the update was. */
  kind: RefUpdateKind;
}

/**
 * One change of the branch a pull request targets (a retarget), from the
 * host's own record of what happened to that pull request.
 */
export interface HostTargetChange {
  /** When the host recorded it: an ISO 8601 date-time with `Z` or a numeric offset. */
  at: string;
}

export interface HostAdapter {
  /** The pull request the check is about. */
  pullRequest(): Promise<HostPullRequest>;
  /** Every submitted review of the pull request, all pages. */
  reviews(): Promise<HostReview[]>;
  /**
   * Whether a change under `path` cannot be merged into the default branch
   * without an approving review. `enforced` means the host refuses the merge
   * (a branch protection or ruleset that requires the review for that path);
   * a code-owners file that nothing enforces is `not-enforced`.
   */
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  reviewEnforcement(path: ReviewPath): Promise<Enforcement>;
  /** The last change under `.spec-gate/` on the default branch. */
  lastConfigCommit(): Promise<HostConfigCommit>;
  /**
   * Whether the host vouches that `run`, a run of its own CI named by the
   * id or the address the host gave it, ran at `commit` (a full commit id).
   * `verified` only for a run that exists in this repository, has completed
   * and ran at that commit; it says nothing about what the run did. The
   * approval check does not call it; the evidence checks do. `conclusion`
   * is how the whole run ended, so the caller can judge whether it fits
   * the result an envelope claims; it is `null` unless the status is
   * `verified`.
   */
  // eslint-disable-next-line no-unused-vars
  ciRunStatus(commit: string, run: string): Promise<CiRunAnswer>;
  /**
   * The updates of the branch the pull request targets, from the host's own
   * record of them (who moved the branch from which commit to which, and
   * when), never from a commit date or from text of a pull request.
   *
   * The guarantee: the newest update first, and from the first entry on
   * every update the host recorded, none left out and none out of order, so
   * that the `before` of an entry is the `after` of the entry that follows
   * it. The list may end before the host's record does: a host keeps the
   * record for a limited time, and an adapter may stop reading at its old
   * end (a cap on the pages it reads, a page it cannot ask for). So the
   * last entry is never read as the beginning of the branch, nor as the
   * oldest update the host has, and a time older than the last entry has
   * no known place in the list. An adapter whose request fails, or that
   * reads an entry it cannot type, throws; it never returns a list with a
   * hole in it or one that lacks its newest entries. What an adapter cannot
   * see is a list its host has not written to its end, which is in order
   * and whole as far as it goes. The approval check does not take that on
   * trust: it reads the record only when it holds the update of the merge
   * (an entry of kind `pr_merge` or `merge_queue_merge` whose `after` is the
   * `mergeCommit` of the pull request) and an update newer than the review,
   * joined to them in one unbroken chain. The approval check asks for it
   * after the merge only, and reads the order of a review and a move of the
   * branch from it.
   */
  targetRefUpdates(): Promise<HostRefUpdate[]>;
  /**
   * Every change of the branch the pull request targets, from the host's
   * own record of the pull request (the event the host itself wrote when
   * the target was changed, by an account or by the host), never from text
   * of the pull request and never from the target the host reports now.
   *
   * The guarantee: every change the host recorded, all pages, none left
   * out, in any order. An empty list says that the host keeps such a
   * record and that it holds no change. An adapter that cannot say so
   * throws: a host that keeps no such record, a request that fails, a list
   * that is longer than the adapter reads, an entry it cannot type, a
   * record that does not reach the merge of the pull request. It never
   * returns a shortened list, and never an empty one in place of an answer
   * it does not have: a list that lacks one change makes an approval count
   * that was given before it. The approval check asks for it in the merged
   * mode only (also for a pull request that is not merged, for which an
   * adapter whose host marks the merge throws), and does not count an
   * approval that a change follows. So
   * the record it gets must be one the host has written up to the merge:
   * an adapter whose host marks the merge in that record throws when the
   * mark is missing.
   */
  targetChanges(): Promise<HostTargetChange[]>;
}
