/**
 * Where a merged pull request landed: the ranges of commits the merged mode
 * of the approval check measures, derived from git and from two facts of
 * the host, the head commit of the pull request and its merge commit.
 * Nothing else goes in: no base commit a caller or the host names, and no
 * text of the pull request. The host's record of the updates of the target
 * branch may say how many commits one update of that branch pushed, which is
 * a fact of the branch and not of the pull request; where it does not say it,
 * the shapes below are all git gives.
 *
 * What the merge put on the default branch is the change from the first
 * parent of the merge commit to the merge commit: the first parent is what
 * the branch held before. Whether that range is the whole pull request
 * depends on how it was merged, and git shows two shapes that can be told:
 *
 * - `merge-commit`: the merge commit has two parents, the second is the head
 *   commit of the pull request, and that head was not on the default branch
 *   before. The range from the first parent to the merge commit holds
 *   everything the pull request brought in.
 * - `single-commit`: the merge commit has one parent and the head commit of
 *   the pull request is not in its history, as after a squash merge and
 *   after a rebase merge. A squash merge puts the whole pull request into
 *   that one commit. A rebase merge replays its commits one by one and the
 *   host names the last; the others are the commits before it on the
 *   first-parent chain. Git does not say which of the two happened, and no
 *   comparison of trees does: a replay can undo a change of the default
 *   branch in one commit that an earlier commit repeated, so that neither
 *   the last commit nor the reviewed commits as a whole show it. A replay
 *   never makes more commits than the reviewed range holds, so every one of
 *   the last `commits` steps of the first-parent chain is measured on its
 *   own, `commits` being the number of commits between the reviewed base
 *   and the head. After a squash merge the steps before the last are
 *   commits of the default branch itself, and what they change is counted
 *   as well: the check cannot tell them from replayed commits. The range
 *   from the reviewed base (the one merge base of the head commit with the
 *   first parent) to the head commit is measured too.
 *
 * Those steps are the whole rule only while the host's own record of the
 * target branch does not say what the merge pushed (`pushedSteps`; the record
 * is the one `readHostFacts` reads once for the merged mode). The update that
 * says it is the one of kind `pr_merge` or `merge_queue_merge`
 * (`MERGE_PUSH_KINDS`) whose `after` is the merge commit; a push that names
 * the merge commit later (a branch moved back below it and pushed forward
 * again) says nothing, and an entry of another kind is ignored. When the
 * record says it, the steps measured are exactly the first-parent commits
 * between the commit the branch pointed to before that update and the merge
 * commit, which are fewer than `commits` whenever the merge did not push one
 * commit per reviewed commit: after a squash of a pull request of `commits`
 * commits the merge push holds one commit, and the commits below it on the
 * chain are commits the default branch made itself. Nothing else is asked of
 * the record: not the time of the entry, and no test of what the update
 * changed. Where the record does not say it, nothing: no record at all, no
 * update of one of those two kinds whose `after` is the merge commit, several
 * of them, or one whose `before` is not a commit of the first-parent chain
 * below the merge commit within `commits` steps. There the steps of the rule
 * above stay the rule: never fewer than `commits` without a record that says
 * so.
 *
 * Every other shape is `merge-shape-unknown`, and nothing is measured: a
 * head commit that is itself on the default branch without such a merge
 * commit (a fast-forward, a push of the branch), a merge commit with no
 * parent or more than two, and a merge commit whose second parent is not
 * the head. There the first-parent range would leave out commits of the
 * pull request that lie before it.
 */
import type { HostPullRequest, RefUpdateKind } from "../host/index.js";
import { isAncestor, isCommit } from "../lint/git/index.js";
import type { Fact, TimedRefUpdate } from "./facts.js";
import {
  commitParents,
  commitsBetween,
  firstParentChain,
  mergeBases,
} from "./git.js";
import type { FailureCode, MergeShape } from "./types.js";

/** A range of the merge: what differs between the trees of two commits. */
export interface MergeRange {
  from: string;
  to: string;
}

export interface Landing {
  /** The merge commit the host reports. */
  merge: string;
  /** Its first parent: what the default branch held before it. */
  firstParent: string;
  /** The head commit of the pull request, as the host reports it. */
  head: string;
  shape: MergeShape;
  /** `single-commit` only: the one merge base of the head commit and `firstParent`. */
  reviewedBase: string | null;
  /**
   * How many steps of the first-parent chain are measured: 1 for
   * `merge-commit`, for `single-commit` the steps the host's record says the
   * merge pushed, or the number of commits from `reviewedBase` to the head
   * when the record does not say it.
   */
  commits: number;
  /**
   * True when `commits` are the steps of the host's record of the update that
   * pushed `merge` (`pushedSteps`), false when they are the steps of the rule
   * of git alone, which is what it is for `merge-commit`.
   */
  stepsFromRecord: boolean;
  /**
   * What is measured: the `commits` first-parent steps below `merge`, the
   * last step first, and for `single-commit` also `reviewedBase` to the
   * head commit.
   */
  ranges: MergeRange[];
}

/**
 * The most commits a pull request merged into one commit or replayed may
 * hold. A longer one is not measured and not approved.
 */
export const MAX_MERGED_COMMITS = 50;

/**
 * The kinds of update of the target branch that can be the update that pushed
 * the merge commit onto it: `pr_merge` for a merge of a pull request,
 * `merge_queue_merge` for the merge of a merge-queue group. A later re-push of
 * the same commit is never of one of them: when the branch is moved back below
 * the merge commit and pushed forward again, the host records that re-push as
 * `push` or `force_push`, and its `before` would give fewer steps than the
 * merge pushed. So only an entry of one of these two kinds can say what the
 * merge pushed, and a re-push naming the merge commit says nothing.
 */
export const MERGE_PUSH_KINDS: readonly RefUpdateKind[] = [
  "pr_merge",
  "merge_queue_merge",
] as const;

/** The codes of a landing that could not be derived. */
export type LandingCode = Extract<
  FailureCode,
  | "not-merged"
  | "merge-not-on-default"
  | "head-unavailable"
  | "merge-shape-unknown"
  | "ambiguous-merge-base"
  | "git-failed"
>;

export type LandingResult =
  | { ok: true; landing: Landing }
  | { ok: false; code: LandingCode; message: string };

/**
 * The host's record of the updates of the target branch, as `readHostFacts`
 * validated it, or `null` when the check has none: the open mode gives `null`.
 * A host that reports no such record, a method that throws, and an entry that
 * is not an update all give `{ ok: false }`. None of them says anything about
 * a merge.
 */
export type TargetRefUpdates = Fact<TimedRefUpdate[]> | null;

const no = (code: LandingCode, message: string): LandingResult => ({
  ok: false,
  code,
  message,
});

const NOT_TOLD =
  "where the pull request begins on the default branch cannot be told from git, so nothing is measured";

/**
 * How many first-parent steps below `merge` the update that pushed it holds,
 * by `record`, the host's record of the updates of the target branch, or
 * `null` when the record does not say it. `chain` is the first-parent chain of
 * `merge`, `merge` first, read as deep as the rule of git alone measures, so
 * that a `before` deeper than the pull request has commits is no step of
 * `chain` and says nothing.
 *
 * The entry that says it is the one of a kind of `MERGE_PUSH_KINDS` whose
 * `after` is the merge commit, and there must be exactly one of them: two
 * updates of those kinds that name that commit do not say which of them pushed
 * it. An update of another kind that names it is ignored: a later re-push of
 * the merge commit is of kind `push` or `force_push`, and it neither counts as
 * the push nor makes two. The `before` of that entry must be one of the
 * commits of `chain` below the merge commit: the steps between them are the
 * commits the merge pushed. A `before` that is only in the history of a second
 * parent is not a step of the chain, and a record that is missing or unusable
 * says nothing: both leave `null`, which is the rule of git alone and never
 * fewer steps.
 */
function pushedSteps(
  merge: string,
  chain: readonly string[],
  record: TargetRefUpdates,
): number | null {
  if (record === null || !record.ok) return null;
  const pushed = record.value.filter(
    (update) =>
      update.after === merge && MERGE_PUSH_KINDS.includes(update.kind),
  );
  if (pushed.length !== 1) return null;
  const at = chain.indexOf(pushed[0]!.before);
  if (at < 1) return null;
  return at;
}

/**
 * Derives the landing of `pullRequest` on the branch whose tip is
 * `defaultCommit`. A git read that fails is a `LintGitError`; the caller
 * turns it into `git-failed`. `targetRefUpdates` is the host's record of the
 * updates of the target branch, which may say how many steps of the
 * first-parent chain the merge pushed (see `pushedSteps`); without it, and
 * with a record that does not say it, a `single-commit` landing measures the
 * `commits` steps of the rule of git alone.
 */
export function landingOf(
  repo: string,
  pullRequest: Pick<HostPullRequest, "head" | "merged" | "mergeCommit">,
  defaultCommit: string,
  maxCommits: number = MAX_MERGED_COMMITS,
  targetRefUpdates: TargetRefUpdates = null,
): LandingResult {
  if (pullRequest.merged !== true) {
    return no(
      "not-merged",
      "the host does not report the pull request as merged; the check after the merge judges a merged pull request only",
    );
  }
  const merge = pullRequest.mergeCommit;
  if (merge === null) {
    return no(
      "merge-not-on-default",
      "the host reports no merge commit for the merged pull request; there is no commit to look for on the default branch",
    );
  }
  if (!isCommit(repo, merge) || !isAncestor(repo, merge, defaultCommit)) {
    return no(
      "merge-not-on-default",
      `the merge commit ${merge} the host reports is not the commit the default ref names or an ancestor of it; the default branch may need to be fetched by the job`,
    );
  }
  const head = pullRequest.head;
  const parents = commitParents(repo, merge);
  if (parents.length === 2 && parents[1] === head) {
    const firstParent = parents[0]!;
    if (isAncestor(repo, head, firstParent)) {
      // The head was on the branch before this commit: what it brought in
      // came in earlier, and the range of this commit would not show it.
      return no(
        "merge-shape-unknown",
        `the head commit of the pull request was on the default branch before its merge commit; ${NOT_TOLD}`,
      );
    }
    return {
      ok: true,
      landing: {
        merge,
        firstParent,
        head,
        shape: "merge-commit",
        reviewedBase: null,
        commits: 1,
        stepsFromRecord: false,
        ranges: [{ from: firstParent, to: merge }],
      },
    };
  }
  if (parents.length !== 1) {
    return no(
      "merge-shape-unknown",
      `the merge commit has ${parents.length} parents and is not a merge of the head commit of the pull request into the default branch; ${NOT_TOLD}`,
    );
  }
  const firstParent = parents[0]!;
  if (!isCommit(repo, head)) {
    return no(
      "head-unavailable",
      "the head commit of the pull request is not in the repository; the check never fetches, so the job has to bring that commit in before it runs",
    );
  }
  if (isAncestor(repo, head, merge)) {
    return no(
      "merge-shape-unknown",
      `the head commit of the pull request is on the default branch without a merge commit of its own (a fast-forward, or a push of the branch); ${NOT_TOLD}`,
    );
  }
  const bases = mergeBases(repo, head, firstParent);
  if (bases.length === 0) {
    return no(
      "git-failed",
      "the head commit of the pull request and the default branch share no history; there is no commit to measure the reviewed change from",
    );
  }
  if (bases.length > 1) {
    return no(
      "ambiguous-merge-base",
      `the head commit of the pull request and the first parent of its merge commit have ${bases.length} merge bases; the reviewed change is not measured from one of several`,
    );
  }
  const reviewedBase = bases[0]!;
  // A replay puts at most one commit on the branch per reviewed commit.
  const commits = commitsBetween(repo, reviewedBase, head, maxCommits + 1);
  if (commits > maxCommits) {
    return no(
      "merge-shape-unknown",
      `the pull request holds more than ${maxCommits} commits; a squash or rebase merge of that many is not measured`,
    );
  }
  // As deep as the rule of git alone measures: a `before` deeper than the pull
  // request has commits is no step of this chain, which is how its depth is
  // refused.
  const chain = firstParentChain(repo, merge, commits + 1);
  const pushed = pushedSteps(merge, chain, targetRefUpdates);
  const measured = pushed === null ? commits : pushed;
  if (chain.length < measured + 1) {
    return no(
      "merge-shape-unknown",
      `the first-parent history of the merge commit holds fewer than the ${measured} commits of the pull request; ${NOT_TOLD}`,
    );
  }
  const steps: MergeRange[] = [];
  for (let i = 0; i < measured; i += 1) {
    steps.push({ from: chain[i + 1]!, to: chain[i]! });
  }
  return {
    ok: true,
    landing: {
      merge,
      firstParent,
      head,
      shape: "single-commit",
      reviewedBase,
      commits: measured,
      stepsFromRecord: pushed !== null,
      ranges: [...steps, { from: reviewedBase, to: head }],
    },
  };
}
