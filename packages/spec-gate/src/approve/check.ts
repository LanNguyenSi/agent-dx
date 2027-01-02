/**
 * `checkApproval`: is this spec approved?
 *
 * The tree knows `draft` and `proposed` only; "approved" is derived here,
 * from facts a host adapter supplies and from git reads at fixed commits.
 * What a pull request changes is measured from one base, the one merge base
 * of the head and the tip of the default branch (`measureOf`); a base commit
 * the caller gives is only compared with the base the host reports.
 * It holds only when all eight conditions hold and the settings of the
 * default branch do not switch the approval off (see `CONDITIONS` and
 * `docs/approve.md`). The check never fetches, never writes and never reads
 * text a pull request author controls: the settings come from git at the
 * commit the default ref names (the tip of the default branch, with or
 * without a base commit given), the digests from git at the head and at the
 * commit of a review, and who reviewed what comes from the host.
 *
 * With `merged: true` the check runs after the merge instead (the merged
 * mode): the pull request must be merged, the spec is judged at the tip of
 * the default branch, the approval is looked for on the head commit the
 * host reports, and what the pull request changed is measured over the
 * ranges `landingOf` derives from its merge commit, never from a base
 * commit. The host's record of the updates of the target branch says how
 * many of those steps the merge pushed where it can, and the rule of git
 * alone measures them where it cannot. An approval counts there only when
 * the pull request, as the host showed it when the review was submitted,
 * already brought the spec (`orderProblem`); that is read from the same
 * record and from the host's record of the changes of the target of the
 * pull request, and an order that is not known is never a pass.
 *
 * A condition that could not be evaluated does not hold. A host method that
 * throws or returns something else than its type is `host-failed`, a git
 * read that fails is `git-failed`; neither is ever a pass.
 */
import fs from "node:fs";
import path from "node:path";
import { SPEC_FILE, TESTPLAN_FILE } from "../canonical/index.js";
import {
  BINDINGS_LOG_FILE,
  COLDREAD_FILE,
  differingBindings,
  parseBindings,
  parseBindingsLog,
  parseColdRead,
  parseTestPlan,
  replayBindings,
  sha256Tag,
  validateConfig,
  DEFAULT_SPECS_ROOT,
  isSpecLayoutPath,
  type BindEntry,
  type Bindings,
  type BindingsLog,
  type ColdRead,
  type SpecGateConfig,
} from "../formats/index.js";
import {
  reviewPathsOf,
  type HostPullRequest,
  type ReviewPath,
} from "../host/index.js";
import { loadConfigAtReference } from "../lint/git/config.js";
import {
  LintGitError,
  isAncestor,
  isCommit,
  resolveHead,
  resolveRef,
} from "../lint/git/index.js";
import { resolveGitInputs, type GitRequest } from "../lint/git/resolve.js";
import {
  bindEntryProblems,
  kindMapOf,
  kindsAt,
  kinAtDiffBase,
  mergedAnchor,
  proposeCommitShape,
  proposeUnreachable,
} from "../lint/rules/bindings-log.js";
import { checkSpecChangesConfig } from "../lint/rules/refs.js";
import { checkBindingsLogAt, lintSpecDir } from "../lint/run.js";
import type { GitInputs, Loaded, RuleContext } from "../lint/types.js";
import {
  PROBE_ARTEFACT_CODE,
  PROBE_ARTEFACT_FILE,
  probeArtefactAtCommit,
} from "../probe-artefact.js";
import { checkRepository, type RepoCheckFinding } from "../repo/index.js";
import {
  decodeUtf8,
  isRepoPath,
  regularBlobBytes,
  repoPathOf,
  specPathIn,
} from "../state/git.js";
import {
  REVIEW_ORDER_MARGIN_SECONDS,
  arrives,
  orderToReview,
  standingOf,
  targetAt,
  type TargetUnknown,
} from "./binding.js";
import {
  readHostFacts,
  type Fact,
  type HostFacts,
  type TimedReview,
} from "./facts.js";
import {
  MAX_MERGED_COMMITS,
  landingOf,
  type Landing,
  type LandingResult,
  type TargetRefUpdates,
} from "./landing.js";
import {
  isShallow,
  mergeBases,
  specCommandsAt,
  specDigestAt,
  specDirMatchesCommit,
  specStateAt,
} from "./git.js";
import { accountKey, allowlisted, sameAccount } from "./logins.js";
import { standingApprovals, type StandingApproval } from "./reviews.js";
import {
  APPROVAL_DISABLED_GAP,
  APPROVE_FORMAT,
  COLDREAD_NOT_INDEPENDENT_GAP,
  COLDREAD_NOT_RESOLVED_GAP,
  COMMANDS_GAP,
  CONDITIONS,
  OK_CODE,
  REVIEW_ENFORCEMENT_UNVERIFIED_GAP,
  type ApproveMode,
  type ApproveReport,
  type ApproveRequest,
  type ApproveResult,
  type ApproverProblem,
  type ConditionNumber,
  type ConditionResult,
  type FailureCode,
  type Gap,
  type ReportedApproval,
} from "./types.js";

/** The file whose bindings the head commit is measured against its own log by. */
const BINDINGS_FILE = "bindings.yaml";
/** How many TP IDs the message of a head that is not its log's replay names. */
const DIFFERING_SHOWN = 5;

type Failure = { ok: false; code: FailureCode; message: string };
type Outcome = { ok: true; message: string } | Failure;

const holds = (message: string): Outcome => ({ ok: true, message });
const fails = (code: FailureCode, message: string): Failure => ({
  ok: false,
  code,
  message,
});

const HOST_FAILED = (what: string): Failure =>
  fails(
    "host-failed",
    `the host adapter did not report ${what}; a fact the host did not give is never assumed`,
  );

/** Everything the conditions read, resolved once. */
interface Subject {
  request: ApproveRequest;
  /** The spec directory, absolute. */
  dir: string;
  /** The spec directory in the repository, `<root>/<name>`. */
  specPath: string;
  /**
   * The spec root the spec directory lies under: `specs_root` of the settings
   * at `defaultCommit`, `specs` when the file is absent or does not parse.
   */
  specsRoot: string;
  /**
   * The git inputs as the caller gave them, `base` included. Conditions read
   * `repo` and `head` from it, and condition 2 compares `reference` with the
   * base the host reports. No condition measures a change from its
   * `reference` or its `diffBase`: that is what `spans` is for.
   */
  git: GitInputs;
  /** `merged` for the check after the merge. */
  mode: ApproveMode;
  /**
   * Why the history of the repository cannot be relied on (it is shallow,
   * or git could not say), or `null`. Every condition that reads ancestry
   * fails with it.
   */
  history: Failure | null;
  /** After the merge: where the pull request landed, when that could be derived. */
  landing: Landing | null;
  /** The commit `defaultRef` names. */
  defaultCommit: string;
  /**
   * The commit whose spec is judged: the head in the open mode, the commit
   * `defaultRef` names in the merged mode.
   */
  at: string;
  /**
   * What the pull request changes, as ranges to measure, or why there is
   * none. In the open mode it is one range, from the measuring base to the
   * head, and conditions 4, 7 and 8 use it. In the merged mode they are the
   * ranges of the merge, and conditions 2, 7 and 8 use them.
   */
  spans: Spans;
  facts: HostFacts;
  /** The settings at `defaultCommit`; the format defaults when the file is absent. */
  config: SpecGateConfig | null;
  /** The approvals that stand, or the host failure. */
  standing: Fact<StandingApproval[]>;
  /**
   * The commit an approval must stand on: the head of the checkout in the
   * open mode, the head commit the host reports for the pull request in the
   * merged mode (`null` when the host did not report the pull request).
   */
  approvedHead: string | null;
  /** The approvals that stand on `approvedHead`. */
  atHead: StandingApproval[];
  /**
   * After the merge: every approval of `atHead` with the reason it does not
   * count, `null` for one that counts (see `orderProblem`). Empty in the
   * open mode, which asks no such question.
   */
  order: OrderVerdict[];
  /**
   * The approvals conditions 1, 2 and 3 count: `atHead` in the open mode,
   * the approvals of `order` without a problem in the merged mode.
   */
  counted: StandingApproval[];
  /**
   * What the final lint of condition 4 judged about the cold read; condition
   * 4 sets it when the lint has run, `not-judged` otherwise.
   */
  coldreadJudged: { value: ColdreadJudgment };
  /** The paths condition 6 asks the host about: the spec root and `.spec-gate/`. */
  reviewPaths: readonly ReviewPath[];
  /**
   * The review paths condition 6 let through although the host could not
   * read their enforcement (`review_enforcement: report`). Condition 6 sets
   * it; empty when the condition fails or every path is enforced.
   */
  reviewUnverified: { paths: ReviewPath[] };
}

/**
 * `passed`: the full profile ran the `coldread` rule and nothing was found
 * against `review/coldread.md`. `failed`: the lint found something against
 * it. `not-judged`: the lint did not run, the profile has no cold read, or
 * the lint skipped the `coldread` rule (an input it needs did not parse).
 */
type ColdreadJudgment = "passed" | "failed" | "not-judged";

/** One approval of the head commit, and why it does not count after the merge. */
interface OrderVerdict {
  approval: StandingApproval;
  problem: Failure | null;
}

/** The ranges the conditions measure, each as the git inputs of a rule, or why there is none. */
type Spans =
  { ok: true; ranges: GitInputs[] } | { ok: false; outcome: Failure };

function refuse(message: string): ApproveResult {
  return { kind: "refused", message: `approve-check: ${message}` };
}

/** The settings a repository without a config file has. */
function defaultConfig(): SpecGateConfig {
  const parsed = validateConfig({});
  if (!parsed.ok) throw new Error("the default config does not validate");
  return parsed.value;
}

function configOf(loaded: Loaded<SpecGateConfig>): SpecGateConfig | null {
  if (loaded.state === "failed") return null;
  return loaded.state === "ok" ? loaded.value : defaultConfig();
}

/**
 * Whether the branch a pull request targets (`refs/heads/<branch>` on the
 * host) is the branch `defaultRef` holds in the checkout: that same name, or
 * the remote-tracking ref of that branch under a remote whose name has no
 * `/`.
 */
export function targetsDefault(targetRef: string, defaultRef: string): boolean {
  const heads = "refs/heads/";
  if (!targetRef.startsWith(heads)) return false;
  if (defaultRef === targetRef) return true;
  const tracking = /^refs\/remotes\/[^/]+\/(.+)$/s.exec(defaultRef);
  return tracking !== null && tracking[1] === targetRef.slice(heads.length);
}

/** Why `login` does not count as an approver, or `null` when it does. */
function approverProblem(
  login: string,
  config: SpecGateConfig,
  pullRequest: HostPullRequest,
): ApproverProblem | null {
  if (config.agent_identities.some((agent) => sameAccount(agent, login))) {
    return "is-agent";
  }
  if (sameAccount(login, pullRequest.author)) return "is-author";
  if (!allowlisted(login, config.approvers)) return "not-allowlisted";
  return null;
}

function problemOf(s: Subject, login: string): ApproverProblem | null {
  if (s.config === null || !s.facts.pullRequest.ok) return "not-evaluated";
  return approverProblem(login, s.config, s.facts.pullRequest.value);
}

const count = (n: number, one: string, many: string): string =>
  `${n} ${n === 1 ? one : many}`;

const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** The commit that is judged, in the words of a message. */
const whereOf = (s: Subject): string =>
  s.mode === "merged" ? "the tip of the default branch" : "the head commit";

/**
 * The failure of a condition for which no approval of the head commit
 * counts: the code of the first approval in the order of the report, and
 * the reason of every one.
 */
function noneCounts(s: Subject): Failure {
  const problems = s.order.flatMap((verdict) =>
    verdict.problem === null ? [] : [verdict.problem],
  );
  return fails(
    problems[0]!.code,
    `no approving review of the head commit counts: ${problems.map((problem) => problem.message).join("; ")}`,
  );
}

/** The approvals of the head commit that do not count beside one that does, for a message. */
function leftOut(s: Subject): string {
  const out = s.order.filter((verdict) => verdict.problem !== null);
  if (out.length === 0) return "";
  return `; ${count(out.length, "more does", "more do")} not count: ${out.map((verdict) => `${verdict.approval.login} (${verdict.problem!.code})`).join(", ")}`;
}

/**
 * 1: an approving review stands on the head. After the merge it must be
 * one that counts (see `orderProblem`).
 */
function approvalAtHead(s: Subject): Outcome {
  if (!s.facts.pullRequest.ok) return HOST_FAILED("the pull request");
  if (!s.standing.ok) return HOST_FAILED("the reviews");
  if (s.mode === "merged") {
    // After the merge the checkout is at the tip of the default branch, not
    // at the head of the pull request: the approval is looked for on the
    // head commit the host reports, and only for a merged pull request.
    if (!s.spans.ok && s.spans.outcome.code === "not-merged") {
      return s.spans.outcome;
    }
  } else if (s.facts.pullRequest.value.head !== s.git.head) {
    return fails(
      "head-mismatch",
      "the checkout is not at the head commit of the pull request; check out that commit, not a merge of it",
    );
  }
  if (s.standing.value.length === 0) {
    return fails("no-approval", "no approving review stands");
  }
  if (s.atHead.length === 0) {
    return fails(
      "approval-stale",
      `${count(s.standing.value.length, "approving review stands", "approving reviews stand")}, none on the head commit; a review of an older commit does not count`,
    );
  }
  if (s.counted.length === 0) return noneCounts(s);
  return holds(
    `${count(s.counted.length, "approving review stands", "approving reviews stand")} on the head commit${leftOut(s)}`,
  );
}

/** 2: an approver of the head is allowed, by settings the pull request cannot write. */
function approverAllowed(s: Subject): Outcome {
  if (s.history !== null) return s.history;
  if (!s.facts.pullRequest.ok) return HOST_FAILED("the pull request");
  if (!s.standing.ok) return HOST_FAILED("the reviews");
  const config = s.config;
  if (config === null) {
    return fails(
      "config-invalid",
      ".spec-gate/config.yaml at the tip of the default branch cannot be read or does not parse",
    );
  }
  const pullRequest = s.facts.pullRequest.value;
  if (!targetsDefault(pullRequest.targetRef, s.request.defaultRef)) {
    return fails(
      "target-not-default",
      "the pull request does not target the branch the default ref holds; a spec is approved for the default branch only",
    );
  }
  if (s.request.base !== undefined) {
    if (pullRequest.base !== s.git.reference) {
      return fails(
        "base-mismatch",
        "the base commit the host reports is not the base commit the check was given",
      );
    }
  } else if (
    !isCommit(s.git.repo, pullRequest.base) ||
    !isAncestor(s.git.repo, pullRequest.base, s.defaultCommit)
  ) {
    return fails(
      "base-not-on-default",
      "the base commit the host reports is not on the default ref of the checkout; the default branch may need to be fetched by the job",
    );
  }
  if (s.mode === "merged") {
    // After the merge the tip of the default branch holds the pull request,
    // so the settings read there are trusted only when no range of the
    // merge wrote under `.spec-gate/`. That takes the place of
    // `head-in-reference`.
    if (!s.spans.ok) return s.spans.outcome;
    const changed = configChanges(s.spans.ranges);
    if (changed === null) return CONFIG_NOT_READ;
    if (changed.length > 0) {
      return fails(
        "config-in-merge",
        `${count(changed.length, "path", "paths")} under .spec-gate/ changed over a range of the merge: the settings at the tip of the default branch may be the pull request's own, and who may approve is not taken from them`,
      );
    }
  } else if (isAncestor(s.git.repo, s.git.head, s.defaultCommit)) {
    // The settings are trusted because the pull request did not write the
    // commit they are read at, the tip of the default branch. A head that
    // commit already contains (a merged pull request, a branch without a
    // commit of its own) breaks that: its changes to the settings would be
    // read as the settings. A base commit given does not change this.
    return fails(
      "head-in-reference",
      "the head commit is the tip of the default branch or an ancestor of it: the settings read there may be the pull request's own, and a merged pull request is not judged by this check",
    );
  }
  if (s.atHead.length === 0) {
    return fails(
      "no-approval",
      "no approving review stands on the head commit, so there is no approver to check",
    );
  }
  // After the merge an approver is an account whose approval counts: an
  // allowed account whose approval does not count and another account
  // whose approval counts are not one allowed approval between them.
  if (s.counted.length === 0) return noneCounts(s);
  const verdicts = s.counted.map((approval) => ({
    login: approval.login,
    problem: approverProblem(approval.login, config, pullRequest),
  }));
  const allowed = verdicts.filter((v) => v.problem === null);
  if (allowed.length === 0) {
    return fails(
      "approver-not-qualified",
      `no approver of the head commit counts: ${verdicts.map((v) => `${v.login} (${v.problem})`).join(", ")}`,
    );
  }
  return holds(
    `${allowed.map((v) => v.login).join(", ")} approved the head commit, is in approvers, is not the author and is not an agent identity`,
  );
}

/**
 * 3: the digest at the commit that is judged (the head, or after the merge
 * the tip of the default branch) is the digest that was approved.
 */
function digestUnchanged(s: Subject, headDigest: string | null): Outcome {
  if (!s.standing.ok) return HOST_FAILED("the reviews");
  // The reviews considered are the approvals of the head commit that count.
  // Only when no approval stands on the head at all are the approvals of
  // other commits compared instead, for the reader of a failing report.
  if (s.atHead.length > 0 && s.counted.length === 0) return noneCounts(s);
  const subjects = s.counted.length > 0 ? s.counted : s.standing.value;
  if (subjects.length === 0) {
    return fails(
      "no-approval",
      "no approving review stands, so there is no approved digest to compare",
    );
  }
  if (headDigest === null) {
    return fails(
      "digest-unavailable",
      `no digest exists for the spec at ${whereOf(s)}`,
    );
  }
  const commits = [...new Set(subjects.map((approval) => approval.commit))]
    .filter((commit) => commit !== s.at)
    .sort();
  for (const commit of commits) {
    if (!isCommit(s.git.repo, commit)) {
      return fails(
        "review-commit-unavailable",
        `the commit ${commit} of an approving review is not in the repository; the check never fetches`,
      );
    }
    const digest = specDigestAt(s.git.repo, commit, s.specPath);
    if (digest === null) {
      return fails(
        "review-digest-unavailable",
        `no digest exists for the spec at the commit ${commit} of an approving review`,
      );
    }
    if (
      s.mode === "merged" &&
      specStateAt(s.git.repo, commit, s.specPath)?.status !== "proposed"
    ) {
      // The status is no part of the digest. Before the merge condition 4
      // reads it at the head, which is where a counted approval stands;
      // after the merge it reads it at the tip, so the reviewed commit is
      // asked here: an approval of a draft approves no spec.
      return fails(
        "review-not-proposed",
        `the spec is not proposed at the commit ${commit} of an approving review; an approval of a draft does not count, whatever status the default branch gave the spec later`,
      );
    }
    if (digest !== headDigest) {
      // After the merge both sides are named: the reader has no checkout of
      // the reviewed commit to compute the second one from.
      return s.mode === "merged"
        ? fails(
            "digest-mismatch-after-merge",
            `the digest ${headDigest} at the tip of the default branch ${s.at} differs from the digest ${digest} at the commit ${commit} of an approving review: what is on the default branch is not what was approved`,
          )
        : fails(
            "digest-mismatch",
            `the digest at the head differs from the digest at the commit ${commit} of an approving review`,
          );
    }
  }
  if (s.landing !== null) {
    const unbound = bindingProblem(s, s.landing, headDigest);
    if (unbound !== null) return unbound;
  }
  return holds(
    s.mode === "merged"
      ? "the digest at the tip of the default branch equals the digest at the commit of every approving review considered, the spec is proposed at each of them, and the pull request brought the spec to that state"
      : "the digest at the head equals the digest at the commit of every approving review considered",
  );
}

/**
 * Why the merged pull request is not the one that brought this spec, or
 * `null` when it is.
 *
 * The state judged at the tip is "proposed, with the digest at the tip"
 * (`tipDigest`). The pull request brought the spec when that state arrives
 * twice (see `arrives` in `binding.ts`):
 *
 * - over the reviewed commits: from the one merge base of the approved head
 *   with the first parent of the merge commit to that head. For a merge
 *   commit with one parent the landing already holds that base; for a merge
 *   commit with two it is read here and used here alone, so the ranges of
 *   conditions 2, 7 and 8 stay what they are. No merge base and several
 *   fail closed;
 * - on the default branch: over some measured first-parent step, each asked
 *   on its own.
 *
 * What this does not say: that the approver was shown the change. The
 * states at these commits are the same for an approval given before the
 * default branch moved under the pull request; `orderProblem` asks for that
 * order, per approval, before an approval is counted at all.
 */
function bindingProblem(
  s: Subject,
  landing: Landing,
  tipDigest: string,
): Failure | null {
  const repo = s.git.repo;
  const standingAt = (commit: string) =>
    standingOf(
      specStateAt(repo, commit, s.specPath),
      specDigestAt(repo, commit, s.specPath),
      tipDigest,
    );
  const steps = landing.ranges.slice(0, landing.commits);
  if (
    !steps.some((step) => arrives(standingAt(step.from), standingAt(step.to)))
  ) {
    return fails(
      "spec-not-in-merge",
      "no measured step of the default branch brought this spec to the state judged at the tip (proposed, with the digest at the tip): the pull request is not the one that brought it, and its approval is not an approval of this spec",
    );
  }
  let base = landing.reviewedBase;
  if (base === null) {
    const bases = mergeBases(repo, landing.head, landing.firstParent);
    if (bases.length === 0) {
      return fails(
        "git-failed",
        "the head commit of the pull request and the first parent of its merge commit share no history; what the reviewed commits brought is not known",
      );
    }
    if (bases.length > 1) {
      return fails(
        "ambiguous-merge-base",
        `the head commit of the pull request and the first parent of its merge commit have ${bases.length} merge bases; what the reviewed commits brought is not read from one of several`,
      );
    }
    base = bases[0]!;
  }
  if (!arrives(standingAt(base), standingAt(landing.head))) {
    return fails(
      "spec-not-in-merge",
      "the reviewed commits did not bring this spec to the state judged at the tip: at the approved head it is not proposed with the digest at the tip, or at the merge base of that head with the default branch it already was. The approval is not an approval of this spec",
    );
  }
  return null;
}

/** What a record that does not name the target of a review lacks, for a message. */
const TARGET_UNKNOWN_WHY: Record<TargetUnknown, string> = {
  "within-margin": `an update of the target branch lies in the second of the review or in the ${REVIEW_ORDER_MARGIN_SECONDS} seconds before it, and which of the two came first is not told`,
  "not-covered":
    "the host's record of the target branch holds no update older than the review, so it does not reach back to it",
  "merge-not-recorded":
    "the host's record of the target branch holds no update by which the host merged the pull request (an update of kind pr_merge or merge_queue_merge whose after is its merge commit), so it does not reach the merge, and what it lacks could be a move of the branch before the review",
  "no-newer-update":
    "the host's record of the target branch holds no update newer than the review, so it does not show that it reaches past the review, and what it lacks could be a move of the branch before it; a review submitted after the merge has an order only once the target branch has a later update",
  gap: "the host's record of the target branch has a gap between the updates the order is read from (the updates around the review and the update of the merge): an update does not start where the update before it ended",
};

/** What leaves the target of the pull request at the time of a review unknown, for a message. */
const CHANGES_NOT_REPORTED =
  "the host adapter did not report the changes of the target of the pull request";
const CHANGE_WITHIN_MARGIN = `a change of the target of the pull request lies in the second of the review or in the ${REVIEW_ORDER_MARGIN_SECONDS} seconds before it, and which of the two came first is not told`;

/**
 * When the review that makes `approval` stand was submitted: the latest
 * approving review of that account. An approval stands as the account's
 * latest decisive review, so no later approval of another commit exists; an
 * earlier approval does not say when the standing one was given, and a
 * comment is no approval. Without such a review the time is before every
 * record.
 */
function approvedAt(
  reviews: readonly TimedReview[],
  approval: StandingApproval,
): number {
  const account = accountKey(approval.login);
  return reviews
    .filter(
      (review) =>
        review.state === "APPROVED" && accountKey(review.login) === account,
    )
    .reduce((latest, review) => Math.max(latest, review.at), -Infinity);
}

/**
 * Why an approval of the head commit does not count after the merge, or
 * `null` when it counts.
 *
 * The claim: after the merge an approval counts for conditions 1, 2 and 3
 * only when, at the moment it was submitted, the pull request as the host
 * then showed it already brought the spec. With D the commit the target
 * branch pointed to at the time of the review, by the host's own record of
 * the updates of that branch (`targetAt` in `binding.ts`), the spec must
 * not be in the state judged at the tip (`proposed-tip`) at the one merge
 * base of the approved head and D: a pull request shows its change from
 * that merge base.
 *
 * | D known | merge bases of the head and D | the spec there    | the approval                         |
 * |---------|-------------------------------|-------------------|--------------------------------------|
 * | yes     | one                           | not `proposed-tip` | counts                               |
 * | yes     | one                           | `proposed-tip`     | `approved-before-base-move`          |
 * | yes     | none, several                 |                   | `git-failed`, `ambiguous-merge-base` |
 * | no      |                               |                   | `review-order-unknown`               |
 *
 * D is not known when the host did not report the record, when the record
 * does not say it (no update older than the review, an update in the second
 * of the review or in the margin before it, no update of a merge kind whose
 * `after` is the merge commit the host reports for the pull request, no
 * update newer than the review, a gap between the updates around the review
 * and the update of the merge), and when the commit it names is not in the
 * repository or not in the history of the default ref, as after a forced
 * move of the branch. Two more cases leave nothing to read a merge base
 * from and keep their own codes: a history that cannot be relied on, and an
 * approved commit that is not in the repository. None of these is ever a
 * pass.
 *
 * D is read from the record of the branch the host reports as the target
 * now, so the table holds only when that was the target at the review. The
 * second claim, asked first: an approval counts only when the host's own
 * record of the changes of the target of the pull request proves that no
 * change happened at or after the review. With R the second of the review
 * and C the seconds of every change on record (`orderToReview` in
 * `binding.ts`, the margin of `targetAt`):
 *
 * | the changes on record               | the approval                    |
 * |-------------------------------------|---------------------------------|
 * | none, or every one before R - 10    | the table above decides         |
 * | one in R - 10 to R                  | `review-order-unknown`          |
 * | one after R                         | `approved-before-retarget`      |
 * | not reported, or one entry untyped  | `review-order-unknown`          |
 *
 * A change after the review wins over one in the margin: it is the one
 * that is known. The record of the target branch is asked for first, so a
 * host that reports neither gives `review-order-unknown`.
 */
function orderProblem(
  repo: string,
  specPath: string,
  facts: HostFacts,
  history: Failure | null,
  defaultCommit: string,
  tipDigest: string | null,
  approval: StandingApproval,
): Failure | null {
  const subject = `the approval of the commit ${approval.commit} by ${approval.login} does not count`;
  if (history !== null) return history;
  if (!isCommit(repo, approval.commit)) {
    return fails(
      "review-commit-unavailable",
      `the commit ${approval.commit} of an approving review is not in the repository; the check never fetches`,
    );
  }
  const unknown = (why: string): Failure =>
    fails(
      "review-order-unknown",
      `${subject}: the commit the target branch pointed to when it was submitted is not known (${why}). An approval whose place in the order of the target branch is unknown is never taken for one of a pull request that showed the spec`,
    );
  const updates = facts.targetRefUpdates;
  if (updates === null || !updates.ok || !facts.reviews.ok) {
    return unknown(
      "the host adapter did not report the updates of the target branch",
    );
  }
  // The record read below is the one of the branch the host reports as the
  // target now. That is the branch the reviewer was shown the pull request
  // against only when the target did not change at or after the review.
  const changes = facts.targetChanges;
  if (changes === null || !changes.ok) return unknown(CHANGES_NOT_REPORTED);
  const submitted = approvedAt(facts.reviews.value, approval);
  const later = changes.value.filter(
    (change) => orderToReview(change.instant, submitted) === "after",
  );
  if (later.length > 0) {
    const newest = later.reduce((a, b) => (b.instant > a.instant ? b : a));
    return fails(
      "approved-before-retarget",
      `${subject}: the host records a change of the branch the pull request targets at ${newest.at}, after the review was submitted. The review was of the pull request as it was shown against the target it had then, and a later change of the target does not make the approval one of what the pull request brought to the branch it was merged into`,
    );
  }
  if (
    changes.value.some(
      (change) => orderToReview(change.instant, submitted) === "within-margin",
    )
  ) {
    return unknown(CHANGE_WITHIN_MARGIN);
  }
  // The record is read only when it reaches the merge of this pull request
  // and the review: the merge commit is the one the host's own pull record
  // names, and a review submitted after the merge needs a later update.
  const merge = facts.pullRequest.ok
    ? facts.pullRequest.value.mergeCommit
    : null;
  const target = targetAt(updates.value, submitted, merge);
  if (!target.known) return unknown(TARGET_UNKNOWN_WHY[target.why]);
  const pointed = target.commit;
  if (!isCommit(repo, pointed)) {
    return unknown(
      `the commit ${pointed} the host's record names is not in the repository`,
    );
  }
  if (!isAncestor(repo, pointed, defaultCommit)) {
    return unknown(
      `the commit ${pointed} the host's record names is not in the history of the default ref, as after a forced move of the branch`,
    );
  }
  const bases = mergeBases(repo, approval.commit, pointed);
  if (bases.length === 0) {
    return fails(
      "git-failed",
      `${subject}: it shares no history with the commit ${pointed} the target branch pointed to when it was submitted; what the pull request showed then is not known`,
    );
  }
  if (bases.length > 1) {
    return fails(
      "ambiguous-merge-base",
      `${subject}: it has ${bases.length} merge bases with the commit ${pointed} the target branch pointed to when it was submitted; what the pull request showed then is not read from one of several`,
    );
  }
  const base = bases[0]!;
  const standing = standingOf(
    specStateAt(repo, base, specPath),
    specDigestAt(repo, base, specPath),
    tipDigest,
  );
  if (standing !== "proposed-tip") return null;
  return fails(
    "approved-before-base-move",
    `${subject}: when it was submitted the target branch pointed to ${pointed}, and at the merge base ${base} of the two the spec already was in the state judged at the tip (${standing}: proposed, with the digest at the tip). The pull request as the host then showed it did not bring this spec, and a later move of the target branch does not make the approval one of this spec`,
  );
}

/**
 * The verdict on every approval of the head commit after the merge. A git
 * read that fails is `git-failed` for that approval, never a pass.
 */
function orderOf(
  approvals: readonly StandingApproval[],
  // The base no-unused-vars rule reads the names in a signature as variables.
  // eslint-disable-next-line no-unused-vars
  judge: (approval: StandingApproval) => Failure | null,
): OrderVerdict[] {
  return approvals.map((approval) => {
    try {
      return { approval, problem: judge(approval) };
    } catch (err) {
      if (!(err instanceof LintGitError)) throw err;
      return {
        approval,
        problem: fails(
          "git-failed",
          `the approval of the commit ${approval.commit} by ${approval.login} does not count: the repository could not be read (${err.code}), and whether the pull request showed the spec when it was submitted is not verified`,
        ),
      };
    }
  });
}

/**
 * Why the head's own `bindings.log`, or `bindings.yaml` at the head commit
 * measured against it, does not hold, or `null` when it does.
 *
 * The runs of the `bindings-log` rule measure the tip from the head and from
 * the steps below the merge: they never ask the head's log for what the rule
 * asks of a log in the open mode, and never compare the head's bindings with
 * it. After a squash or rebase merge the propose commit is no ancestor of the
 * tip, so no run reads the log's anchor at all. The head is therefore held to
 * the open mode's checks here, in this order, each a finding with its own
 * reason. The anchor of its log is one of two:
 *
 * - the propose commit the propose entry names, when it is a commit of the
 *   repository and an ancestor of the head commit (`proposeUnreachable` of
 *   the rule). At that commit `spec.md` is a draft and no `bindings.log`
 *   exists (`proposeCommitShape` of the rule), so a log cannot re-anchor the
 *   bindings at a later commit; `bindings.yaml` read from git there is a
 *   regular UTF-8 file that parses and hashes to the propose entry; all bind
 *   entries are replayed over it;
 * - otherwise (a log merged by an earlier squash or rebase merge, whose
 *   propose commit is in no history the head has), the merged state of the
 *   default branch before the pull request (the commit the pull request
 *   branched from: `reviewedBase` after a squash or rebase merge, the one
 *   merge base of the head and the first parent after a merge commit; none
 *   or several fail), as the rule reads it (`mergedAnchor`): the log it holds for the spec has the same propose
 *   entry, and `bindings.yaml` there parses and holds the last bound value of
 *   every TP ID that log binds; the bind entries after that log are replayed
 *   over that file. A head with no such merged state has no anchor.
 *
 * Then `bindings.yaml` and `testplan.yaml` at the head commit are regular
 * UTF-8 files that parse; every bind entry replayed names a TP ID the running
 * set has and keeps to the kind of its row at the anchor (`testplan.yaml`
 * read at the propose commit, or at the commit the pull request branched
 * from) and at the head: it is allowed only if both kinds allow it, so a kind
 * loosened after propose, or a head plan that differs from the anchor's,
 * hides nothing (`bindEntryProblems` of the rule, one function for both); and the replay
 * equals `bindings.yaml` at the head commit as parsed bindings, over the whole
 * set of TP IDs (a missing, an extra and a changed one all differ).
 *
 * A file that is absent, is not a regular file, is not UTF-8 or does not
 * parse is a finding: nothing unreadable passes. A git read that fails
 * throws, and the condition is `git-failed`.
 */
function headBindingsProblem(
  s: Subject,
  landing: Landing,
  log: BindingsLog,
): Failure | null {
  const repo = s.git.repo;
  const commit = log.propose.commit;
  const bindingsPath = repoPathOf(s.specPath, BINDINGS_FILE);
  const notReplay = (why: string): Failure =>
    fails(
      "bindings-after-merge",
      `the bindings at the head commit of the pull request are not the replay of its own ${BINDINGS_LOG_FILE}: ${why}`,
    );
  let anchor: Bindings;
  let binds: readonly BindEntry[];
  let at: string;
  let anchorKinds: ReturnType<typeof kindsAt>;
  const unreachable = proposeUnreachable(repo, commit, landing.head);
  if (unreachable === null) {
    const shape = proposeCommitShape(repo, commit, s.specPath);
    if (shape.length > 0) {
      const codes = shape.map((f) => f.code);
      return notReplay(
        [
          codes.includes("propose-not-draft")
            ? "spec.md at the propose commit is not a draft"
            : null,
          codes.includes("propose-log-present")
            ? `${BINDINGS_LOG_FILE} already exists at the propose commit`
            : null,
        ]
          .filter((why) => why !== null)
          .join("; "),
      );
    }
    const anchorBytes = regularBlobBytes(repo, commit, bindingsPath);
    if (anchorBytes === null) {
      return notReplay(
        `${BINDINGS_FILE} at the propose commit is missing or is not a regular file`,
      );
    }
    if (sha256Tag(anchorBytes) !== log.propose.bindings) {
      return notReplay(
        `the hash of ${BINDINGS_FILE} at the propose commit is not the one the propose entry records`,
      );
    }
    const anchorText = decodeUtf8(anchorBytes);
    const parsed = anchorText === null ? null : parseBindings(anchorText);
    if (parsed === null || !parsed.ok) {
      return notReplay(`${BINDINGS_FILE} at the propose commit does not parse`);
    }
    anchor = parsed.value;
    binds = log.binds;
    at = "at the propose commit";
    anchorKinds = kindsAt(
      repo,
      commit,
      s.specPath,
      "propose",
      "at the propose commit",
    );
  } else {
    let before = landing.reviewedBase;
    if (before === null) {
      // A merge commit: the commit the pull request branched from, as for
      // the other shapes, not the first parent, which holds what the default
      // branch gained since.
      const bases = mergeBases(repo, landing.head, landing.firstParent);
      if (bases.length !== 1) {
        return notReplay(
          `the commit the propose entry names is not an ancestor of the head commit, and the head commit and the first parent of its merge commit have ${bases.length === 0 ? "no merge base" : `${bases.length} merge bases`}, so there is no one commit the pull request branched from to anchor the log at`,
        );
      }
      before = bases[0]!;
    }
    const merged = mergedAnchor(
      {
        repo,
        reference: s.defaultCommit,
        diffBase: before,
        head: landing.head,
      },
      s.specPath,
      log,
      regularBlobBytes(repo, before, repoPathOf(s.specPath, BINDINGS_LOG_FILE)),
    );
    const why =
      unreachable.code === "propose-not-a-commit"
        ? "the propose entry names a commit that is not in the repository"
        : "the commit the propose entry names is not an ancestor of the head commit";
    if (merged === null) {
      return notReplay(
        `${why}, and the default branch before the pull request holds no ${BINDINGS_LOG_FILE} for this spec with the same propose entry to anchor it`,
      );
    }
    if ("mismatch" in merged) {
      return notReplay(
        `${why}, and ${BINDINGS_FILE} on the default branch before the pull request does not match its ${BINDINGS_LOG_FILE} for ${merged.mismatch.join(", ")}`,
      );
    }
    anchor = merged.bindings;
    binds = merged.binds;
    at = "on the default branch before the pull request";
    anchorKinds = kindsAt(
      repo,
      before,
      s.specPath,
      "anchor",
      "on the default branch before the pull request",
    );
  }
  if (!anchorKinds.ok) {
    return notReplay(anchorKinds.finding.message);
  }
  const headBytes = regularBlobBytes(repo, landing.head, bindingsPath);
  if (headBytes === null) {
    return notReplay(
      `${BINDINGS_FILE} at the head commit is missing or is not a regular file`,
    );
  }
  const headText = decodeUtf8(headBytes);
  const head = headText === null ? null : parseBindings(headText);
  if (head === null || !head.ok) {
    return notReplay(`${BINDINGS_FILE} at the head commit does not parse`);
  }
  const planBytes = regularBlobBytes(
    repo,
    landing.head,
    repoPathOf(s.specPath, TESTPLAN_FILE),
  );
  const planText = planBytes === null ? null : decodeUtf8(planBytes);
  const plan = planText === null ? null : parseTestPlan(planText);
  if (plan === null || !plan.ok) {
    return notReplay(
      `${TESTPLAN_FILE} at the head commit is missing, is not a regular file or does not parse, so the kinds of the bind entries are not known`,
    );
  }
  const problems = bindEntryProblems(
    anchor,
    binds,
    [
      { kinds: anchorKinds.kinds, where: at },
      { kinds: kindMapOf(plan.value), where: "at the head commit" },
    ],
    at,
  );
  if (problems.length > 0) {
    const first = problems[0]!;
    const more =
      problems.length > 1 ? ` (and ${problems.length - 1} more)` : "";
    return notReplay(`${first.message}${more}`);
  }
  const differing = differingBindings(
    replayBindings(anchor, binds),
    head.value,
  );
  if (differing.length === 0) return null;
  const shown = differing.slice(0, DIFFERING_SHOWN).join(", ");
  const more =
    differing.length > DIFFERING_SHOWN
      ? ` and ${differing.length - DIFFERING_SHOWN} more`
      : "";
  return notReplay(
    `the binding of ${shown}${more} at the head commit is not the one the replay of the log over its anchor gives; a binding changes with spec-gate bind only`,
  );
}

/**
 * Why the bindings at the tip of the default branch are not the ones the
 * merged pull request was approved with, or `null` when they are.
 *
 * The final lint at the tip compares the tip with itself, so its
 * `bindings-log` rule sees no log that was merged before. The rule is run
 * once more, alone, with the tip as `HEAD`, from the head commit and from
 * the start of every measured first-parent step:
 *
 * - the head commit the host reports, where the approving reviews stand:
 *   it must hold a `bindings.log` at the spec's path that parses (so it
 *   has a propose entry; a head without one was never a proposed spec the
 *   lint passes, and a log written on the default branch later would
 *   anchor at whatever commit it names). The bindings at the head must be
 *   the replay of that log over its propose commit (`headBindingsProblem`),
 *   so that a head whose bindings were changed by hand, and put back by a
 *   later commit of the default branch, is not approved. Its log must be
 *   extended by the log at the tip, and the bindings at the
 *   tip must be the replay of the entries after it (a squash that carried
 *   other bindings, an entry dropped or rewritten after the review, a later
 *   commit that changed `bindings.yaml` without an entry);
 * - the start of every measured first-parent step of the default branch,
 *   the first parent of the merge commit first: every log such a commit
 *   holds for this spec must be extended as well (a pull request that put
 *   a merged spec back to draft and proposed it again). After a rebase
 *   merge the first parent is a replayed commit, and what the default
 *   branch held before is the start of the last step; after a merge commit
 *   there is one step, from the first parent. A commit that holds no
 *   `bindings.log` for a spec of this id has no log to extend and is not
 *   asked: run from there, the rule would look for the propose commit in
 *   the history of the tip, where a squash or rebase merge does not put
 *   it. A spec it holds as proposed without a log that the merge removed or
 *   moved is condition 8's finding.
 *
 * All of these commits are in the repository: the landing was derived from
 * them.
 * The spec directory of the work tree is the one the tip holds (checked
 * before this runs), so the rule reads the tip's files. A git read that
 * fails throws, and the condition is `git-failed`.
 */
function bindingsProblem(
  s: Subject,
  landing: Landing,
  id: string,
): Failure | null {
  const repo = s.git.repo;
  const headLog = regularBlobBytes(
    repo,
    landing.head,
    repoPathOf(s.specPath, BINDINGS_LOG_FILE),
  );
  const headText = headLog === null ? null : decodeUtf8(headLog);
  const parsedLog = headText === null ? null : parseBindingsLog(headText);
  if (parsedLog === null || !parsedLog.ok) {
    return fails(
      "bindings-after-merge",
      `the head commit of the pull request holds no ${BINDINGS_LOG_FILE} for this spec that parses; the bindings at ${whereOf(s)} have no approved log to be measured from`,
    );
  }
  const own = headBindingsProblem(s, landing, parsedLog.value);
  if (own !== null) return own;
  const bases = [
    {
      name: "the head commit of the pull request",
      commit: landing.head,
      always: true,
    },
    ...landing.ranges.slice(0, landing.commits).map((step, i) => ({
      name:
        i === 0
          ? "the first parent of the merge commit"
          : `the commit ${i + 1} first-parent steps below the merge commit`,
      commit: step.from,
      always: false,
    })),
  ];
  const problems: string[] = [];
  for (const base of bases) {
    if (
      !base.always &&
      !kinAtDiffBase(repo, base.commit, id, s.specsRoot).some(
        (kin) => kin.log !== null,
      )
    ) {
      continue;
    }
    const run = checkBindingsLogAt(s.dir, {
      repo,
      reference: s.defaultCommit,
      diffBase: base.commit,
      head: s.at,
    });
    if (!run.ran) {
      return fails(
        "bindings-after-merge",
        `the bindings log at ${whereOf(s)} is not checked from ${base.name}: the input ${run.input} of the spec directory did not load`,
      );
    }
    if (run.findings.length > 0) {
      const found = [...new Set(run.findings.map((f) => f.code))].sort();
      problems.push(`from ${base.name}: ${found.join(", ")}`);
    }
  }
  if (problems.length === 0) return null;
  return fails(
    "bindings-after-merge",
    `the bindings log at ${whereOf(s)} does not hold measured ${problems.join("; ")}. The log at the tip must extend every log these commits hold for this spec, and the bindings at the tip must be the replay of the entries after it: the bindings on the default branch are not the ones that were approved`,
  );
}

/**
 * 4: `proposed` at the commit that is judged, and the final lint there is
 * clean. In the open mode the lint measures from the measuring base, never
 * from a base commit given. In the merged mode the checkout must be at the
 * tip of the default branch, the lint compares that tip with itself, and
 * the `bindings-log` rule is run once more from the head commit and the
 * start of every measured first-parent step (`bindingsProblem`).
 */
function proposedAndClean(
  s: Subject,
  state: { id: string; status: string } | null,
): Outcome {
  if (state === null) {
    return fails(
      "spec-unreadable",
      `${SPEC_FILE} at ${whereOf(s)} is missing, is not a regular file or does not parse`,
    );
  }
  if (state.status !== "proposed") {
    return fails(
      "status-not-proposed",
      `the status at ${whereOf(s)} is ${state.status}; only a proposed spec is approved`,
    );
  }
  let probed: boolean;
  try {
    probed = probeArtefactAtCommit(s.git.repo, s.at, s.specPath);
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return fails(
      "git-failed",
      `whether ${whereOf(s)} holds ${PROBE_ARTEFACT_FILE} could not be read`,
    );
  }
  if (probed) {
    return fails(
      PROBE_ARTEFACT_CODE,
      `${PROBE_ARTEFACT_FILE} exists in the spec directory at ${whereOf(s)}: the spec was tried against a probe command set and is not approved on it`,
    );
  }
  if (s.mode === "merged" && s.git.head !== s.defaultCommit) {
    // The lint takes its git view from `HEAD` and its files from the work
    // tree; both must be the tip that is judged.
    return fails(
      "checkout-not-default-tip",
      "the checkout is not at the commit the default ref names; after the merge the check judges the tip of the default branch and the lint reads the checkout",
    );
  }
  if (!specDirMatchesCommit(s.git.repo, s.at, s.specPath, s.dir)) {
    return fails(
      "worktree-not-head",
      `the spec directory of the work tree is not, byte for byte, the one ${whereOf(s)} holds; the lint would judge other files`,
    );
  }
  if (s.history !== null) return s.history;
  // In the open mode the lint measures from the measuring base. After the
  // merge the lint measures nothing from the pull request, but the bindings
  // are measured from the head commit and the start of every measured
  // first-parent step of the landing, so it must be known.
  if (!s.spans.ok) return s.spans.outcome;
  if (s.mode === "merged") {
    if (s.landing === null) {
      return fails(
        "git-failed",
        "where the pull request landed is not known; the bindings after the merge are not verified",
      );
    }
    const unbound = bindingsProblem(s, s.landing, state.id);
    if (unbound !== null) return unbound;
  }
  // The lint is given the default ref and never the base commit. It then
  // resolves its reference to the default commit and its diff base to the
  // merge base of the head with it, which is the measuring base: there is
  // exactly one, or the line above returned.
  const request: GitRequest = {
    repo: s.request.repo,
    defaultRef: s.request.defaultRef,
  };
  const lint = lintSpecDir(s.dir, { final: true, git: request });
  if (!lint.ok) {
    return fails("lint-failed", "the final lint could not run");
  }
  s.coldreadJudged.value =
    lint.report.profile !== "full"
      ? "not-judged"
      : lint.report.errors.some((f) => f.file === COLDREAD_FILE)
        ? "failed"
        : lint.report.skipped.some((r) => r.rule === "coldread")
          ? "not-judged"
          : "passed";
  if (!lint.report.ok || lint.report.counts.errors > 0) {
    const rules = [...new Set(lint.report.errors.map((f) => f.rule))].sort();
    return fails(
      "lint-errors",
      `the final lint reports ${count(lint.report.counts.errors, "error", "errors")}: ${rules.join(", ")}`,
    );
  }
  if (resolveHead(s.git.repo) !== s.git.head) {
    return fails("head-moved", "HEAD moved while the check ran");
  }
  // The lint resolved the default ref on its own. A ref that moved since the
  // check resolved it measured another base than the rest of the check used.
  // A ref that moved and came back to the same commit is not seen.
  try {
    if (resolveRef(s.git.repo, s.request.defaultRef) !== s.defaultCommit) {
      return fails(
        "default-ref-moved",
        "the default ref moved while the check ran",
      );
    }
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return fails("git-failed", "the default ref could not be read again");
  }
  return holds(
    `the status at ${whereOf(s)} is proposed and the final lint has no error`,
  );
}

/** 5: agent identities are configured and are not approvers. */
function agentIdentitiesSeparate(s: Subject): Outcome {
  if (s.config === null) {
    return fails(
      "config-invalid",
      ".spec-gate/config.yaml at the tip of the default branch cannot be read or does not parse",
    );
  }
  const { agent_identities: agents, approvers } = s.config;
  if (agents.length === 0) {
    return fails(
      "approval-not-verifiable",
      "agent_identities is empty at the tip of the default branch: nothing tells an agent's approve from a person's",
    );
  }
  const both = agents.filter((agent) =>
    approvers.some((approver) => sameAccount(agent, approver)),
  );
  if (both.length > 0) {
    return fails(
      "approval-not-verifiable",
      `an agent identity is also an approver at the tip of the default branch: ${[...both].sort().join(", ")}`,
    );
  }
  return holds(
    "agent_identities is not empty and shares no account with approvers",
  );
}

/**
 * 6: the host enforces the review for both paths. With `review_enforcement:
 * report` in the settings of the default branch, a path whose enforcement
 * the host could not read (`unknown`) does not fail the condition: it holds,
 * says so, and the report carries a gap. A path the host read as
 * `not-enforced` fails under both levels, and so does a host that did not
 * answer. Settings that do not parse are judged as `require`.
 */
function reviewEnforced(s: Subject): Outcome {
  for (const reviewPath of s.reviewPaths) {
    if (!s.facts.enforcement[reviewPath]?.ok) {
      return HOST_FAILED(`the review enforcement for ${reviewPath}`);
    }
  }
  if (!s.facts.configCommit.ok) {
    return HOST_FAILED("the last change under .spec-gate/");
  }
  const states = s.reviewPaths.map((reviewPath) => {
    const fact = s.facts.enforcement[reviewPath];
    return { path: reviewPath, state: fact?.ok ? fact.value : "unknown" };
  });
  const open = states.filter((entry) => entry.state !== "enforced");
  // Compared as plain text: only the one word lets an unknown through.
  const level: string =
    s.config === null ? "require" : s.config.review_enforcement;
  if (
    open.length > 0 &&
    level === "report" &&
    open.every((entry) => entry.state === "unknown")
  ) {
    s.reviewUnverified.paths = open.map((entry) => entry.path);
    return holds(
      `the review enforcement could not be verified for ${open.map((entry) => entry.path).join(" and ")}: the host could not read whether a review is enforced there, and review_enforcement is report, so this is reported and does not fail; a merge without a review may be possible (see "Token and permissions" in docs/approve.md)`,
    );
  }
  if (open.length > 0) {
    return fails(
      "approval-not-enforced",
      `a review is not enforced for every path (${states.map((entry) => `${entry.path}: ${entry.state}`).join(", ")}); ${states
        .filter((entry) => entry.state !== "enforced")
        .map((entry) =>
          entry.state === "unknown"
            ? `${entry.path} the host could not read whether a review is enforced (a workflow token cannot read classic branch protection, and a branch without classic protection answers the same way; a ruleset that requires a review is readable with a token that can read the repository; see "Token and permissions" in docs/approve.md)`
            : `${entry.path} the host reports no required review`,
        )
        .join("; ")}; ${
        level === "report"
          ? "review_enforcement is report, so a path the host could not read does not fail the condition by itself: the path with no required review does"
          : "unknown counts as not enforced"
      }`,
    );
  }
  return holds(`the host enforces a review for ${s.reviewPaths.join(" and ")}`);
}

/**
 * The measuring base: what conditions 4, 7 and 8 measure the pull request
 * from. It is derived once, and those conditions use nothing else.
 */
type Measure =
  | {
      ok: true;
      /** The head against the default commit, the diff base their one merge base. */
      git: GitInputs;
    }
  | { ok: false; outcome: Failure };

/**
 * Derives the measuring base: the one merge base of the head and the commit
 * the default ref names.
 *
 * A base commit given by the caller is not it. A base says where the pull
 * request started, and a host can report one that is older than a default
 * commit the head has merged since. Measured from that older commit, a file
 * the pull request puts back to its old content shows no change, a spec the
 * default branch gained in between is not in the tree a walk starts from,
 * and a log merged in between is not there to be compared with. Measured
 * from the default branch, all three show.
 *
 * With more than one merge base there is no commit to measure from: git
 * would pick one, the check cannot rely on which, and from one whose tree
 * lacks a spec the deletion of that spec does not show while a merge still
 * makes it. That is `ambiguous-merge-base`, and nothing is measured. No
 * merge base and a failed read are `git-failed`.
 */
function measureOf(git: GitInputs, defaultCommit: string): Measure {
  let bases: string[];
  try {
    bases = mergeBases(git.repo, git.head, defaultCommit);
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return {
      ok: false,
      outcome: fails(
        "git-failed",
        `the repository could not be read (${err.code}); the merge base of the head with the default branch is not known and nothing is measured from a guess`,
      ),
    };
  }
  if (bases.length === 0) {
    return {
      ok: false,
      outcome: fails(
        "git-failed",
        "the head and the tip of the default branch share no history; there is no commit to measure the pull request from",
      ),
    };
  }
  if (bases.length > 1) {
    return {
      ok: false,
      outcome: fails(
        "ambiguous-merge-base",
        `the head and the tip of the default branch have ${bases.length} merge bases; the pull request is not measured from one of several. Merge the tip of the default branch into the pull request branch, or rebase onto it, so that one remains`,
      ),
    };
  }
  return {
    ok: true,
    git: {
      repo: git.repo,
      reference: defaultCommit,
      diffBase: bases[0]!,
      head: git.head,
    },
  };
}

/**
 * Why the history of `repo` cannot be relied on, or `null` when it can. In a
 * shallow repository a commit at the boundary shows no parents and a merge
 * base can be older than the true one, from which a file put back to its
 * older text shows no change: nothing is measured there.
 */
function historyProblem(repo: string): Failure | null {
  let shallow: boolean;
  try {
    shallow = isShallow(repo);
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return fails(
      "git-failed",
      `the repository could not be read (${err.code}); whether its history is complete is not known`,
    );
  }
  return shallow
    ? fails(
        "shallow-repository",
        "the repository is shallow: its history ends at a boundary, where a commit shows no parents and a merge base can be older than the true one. Nothing is measured in it; the job must check out the full history",
      )
    : null;
}

/** The one range of the open mode: from the measuring base to the head. */
function openSpans(measure: Measure): Spans {
  return measure.ok ? { ok: true, ranges: [measure.git] } : measure;
}

/**
 * The ranges of the merged mode, and the landing they come from: where the
 * merged pull request `pull` landed on the branch whose tip is
 * `defaultCommit` (see `landingOf`). They are derived from git and from the
 * head and the merge commit the host reports, and from nothing else: no
 * base commit of the caller or of the host is a start of a range. The host's
 * record of the updates of the target branch may say how many of the
 * first-parent steps that merge pushed (`pushedSteps`); where it does not,
 * the rule of git alone measures the steps.
 *
 * A pull request the host did not report is `host-failed`, a git read that
 * fails is `git-failed`, and a landing that cannot be derived keeps its own
 * code. None of them leaves a range to measure.
 */
function landedOf(
  repo: string,
  pull: HostPullRequest | null,
  defaultCommit: string,
  targetRefUpdates: TargetRefUpdates,
): { spans: Spans; landing: Landing | null } {
  const none = (outcome: Failure) => ({
    spans: { ok: false, outcome } as const,
    landing: null,
  });
  if (pull === null) return none(HOST_FAILED("the pull request"));
  let result: LandingResult;
  try {
    result = landingOf(
      repo,
      pull,
      defaultCommit,
      MAX_MERGED_COMMITS,
      targetRefUpdates,
    );
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return none(
      fails(
        "git-failed",
        `the repository could not be read (${err.code}); where the pull request landed is not known and nothing is measured from a guess`,
      ),
    );
  }
  if (!result.ok) return none(fails(result.code, result.message));
  const landing = result.landing;
  return {
    spans: {
      ok: true,
      ranges: landing.ranges.map((range) => ({
        repo,
        reference: defaultCommit,
        diffBase: range.from,
        head: range.to,
      })),
    },
    landing,
  };
}

const CONFIG_NOT_READ = fails(
  "git-failed",
  "the repository could not be read; the change under .spec-gate/ is not verified",
);

/**
 * The paths under `.spec-gate/` that differ over `ranges`, by the rule of
 * the lint, each as the rule prints it; a path that differs over several
 * ranges is listed once. `null` when a range could not be read.
 */
function configChanges(ranges: readonly GitInputs[]): string[] | null {
  const absent = { state: "absent" } as const;
  const changed: string[] = [];
  for (const git of ranges) {
    const ctx: RuleContext = {
      inputs: {
        spec: absent,
        testplan: absent,
        bindings: absent,
        questions: absent,
        triage: absent,
        meta: absent,
      },
      status: null,
      profile: "full",
      mode: "final",
      git,
    };
    const findings = checkSpecChangesConfig(ctx);
    if (findings.some((finding) => finding.code !== "spec-changes-config")) {
      return null;
    }
    const before = [...changed];
    for (const finding of findings) {
      if (!before.includes(finding.file)) changed.push(finding.file);
    }
  }
  return changed;
}

/**
 * 7: the pull request changes nothing under `.spec-gate/`, judged by the
 * rule of the lint: from the measuring base in the open mode, over every
 * range of the merge in the merged mode.
 */
function configUntouched(s: Subject): Outcome {
  if (!s.spans.ok) return s.spans.outcome;
  const changed = configChanges(s.spans.ranges);
  if (changed === null) return CONFIG_NOT_READ;
  if (changed.length > 0) {
    return fails(
      "spec-changes-config",
      s.mode === "merged"
        ? `${count(changed.length, "path", "paths")} under .spec-gate/ changed over a range of the merge; a change there is a pull request of its own`
        : `the pull request changes ${count(changed.length, "path", "paths")} under .spec-gate/; a change there is a pull request of its own`,
    );
  }
  return holds(
    s.mode === "merged"
      ? "no file under .spec-gate/ differs over a range of the merge"
      : "no file under .spec-gate/ differs between the merge base with the default branch and the head",
  );
}

/** The most findings of the repository check a message of condition 8 lists. */
export const MAX_LISTED_FINDINGS = 20;

/**
 * 8: the repository check has no finding, judged as `repo-check` judges it.
 *
 * It runs from the measuring base to the head, both trees read from git.
 * The work tree is not asked, so a spec the head deletes stays deleted
 * whatever the checkout holds, and the walk covers the whole tree, not only
 * the spec root. In the merged mode it runs over every range of the merge, and a
 * finding of several ranges is listed once.
 */
function repoCheckClean(s: Subject): Outcome {
  if (!s.spans.ok) return s.spans.outcome;
  const findings: RepoCheckFinding[] = [];
  for (const git of s.spans.ranges) {
    const found = checkRepository(git).findings;
    if (found.some((finding) => finding.code === "tree-too-large")) {
      return fails(
        "tree-too-large",
        "the tree of the diff base or of the head is over a cap of the repository check; a tree that was not read in full is never passed",
      );
    }
    const before = [...findings];
    for (const finding of found) {
      if (
        !before.some(
          (other) => other.code === finding.code && other.path === finding.path,
        )
      ) {
        findings.push(finding);
      }
    }
  }
  // One range arrives sorted; several are put into the same order.
  if (s.spans.ranges.length > 1) {
    findings.sort(
      (a, b) => compareText(a.path, b.path) || compareText(a.code, b.code),
    );
  }
  if (findings.length > 0) {
    // The findings arrive sorted by path, then code. A path is text of the
    // tree, so it is quoted: where one ends is never a guess.
    const listed = findings
      .slice(0, MAX_LISTED_FINDINGS)
      .map((finding) => `${finding.code} ${JSON.stringify(finding.path)}`);
    const more = findings.length - listed.length;
    return fails(
      "repo-check-findings",
      `the repository check reports ${count(findings.length, "finding", "findings")}: ${listed.join(", ")}${more > 0 ? ` (and ${more} more)` : ""}`,
    );
  }
  return holds(
    s.mode === "merged"
      ? "no protected spec disappears, changes its id, goes back to draft or loses its log over a range of the merge"
      : "no protected spec of the merge base with the default branch disappears, changes its id, goes back to draft or loses its log at the head",
  );
}

/** A git read that fails inside a condition fails that condition. */
function evaluate(check: () => Outcome): Outcome {
  try {
    return check();
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
    return fails(
      "git-failed",
      `the repository could not be read (${err.code}); the condition is not verified`,
    );
  }
}

function result(condition: ConditionNumber, outcome: Outcome): ConditionResult {
  const def = CONDITIONS.find((c) => c.condition === condition)!;
  return {
    condition,
    name: def.name,
    ok: outcome.ok,
    code: outcome.ok ? OK_CODE : outcome.code,
    message: outcome.message,
  };
}

/**
 * The gap for the cold read at the commit that is judged, read from git at
 * the exact path `review/coldread.md`, never from the work tree.
 * `cold-read-not-independent`: it says `independent: false`, because the
 * reader had the author's context or its blind read took in a file closed to
 * it (also when the final lint found it stale: a gap never changes
 * `approved`).
 * `cold-read-not-resolved`: it cannot be read or parsed there (absent at the
 * exact path, a git read fails, not UTF-8, does not parse) although the
 * final lint of the full profile found nothing against the cold read; the
 * lint reads the work tree through the file system, which on a volume that
 * folds case can find a file git holds under another name. No gap when the
 * lint found something against the cold read (condition 4 fails on it) or
 * did not judge it.
 */
function coldreadGap(
  repo: string,
  at: string,
  specPath: string,
  judged: ColdreadJudgment,
): Gap | null {
  let cold: ColdRead | null = null;
  try {
    const bytes = regularBlobBytes(
      repo,
      at,
      repoPathOf(specPath, COLDREAD_FILE),
    );
    const text = bytes === null ? null : decodeUtf8(bytes);
    const parsed = text === null ? null : parseColdRead(text);
    if (parsed !== null && parsed.ok) cold = parsed.value;
  } catch (err) {
    if (!(err instanceof LintGitError)) throw err;
  }
  if (cold === null) {
    if (judged !== "passed") return null;
    return {
      code: COLDREAD_NOT_RESOLVED_GAP,
      message: `${COLDREAD_FILE} could not be read or parsed from git at the exact path at the commit that is judged, although the final lint found nothing against it; its independence is not known`,
    };
  }
  if (cold.independent) return null;
  return {
    code: COLDREAD_NOT_INDEPENDENT_GAP,
    message: `${COLDREAD_FILE} says independent: false: the cold reader worked with the author's context or its blind read took in a file closed to it; the approval checks that the cold read is of the current digest, not who read`,
  };
}

function reportedApprovals(s: Subject): ReportedApproval[] {
  if (!s.standing.ok) return [];
  return s.standing.value.map((approval) => ({
    login: approval.login,
    commit: approval.commit,
    at_head: approval.commit === s.approvedHead,
    problem: problemOf(s, approval.login),
  }));
}

/**
 * Checks the approval of the spec in `specDir`. Returns a report whenever
 * the inputs can be used, approved or not; a `refused` result means the
 * check could not start (no directory, git inputs that do not resolve, a
 * spec directory outside `<root>/<name>`) and is never an approval.
 */
export async function checkApproval(
  request: ApproveRequest,
): Promise<ApproveResult> {
  if (typeof request.defaultRef !== "string" || request.defaultRef === "") {
    return refuse(
      "needs the default ref: the full name of the ref that holds the default branch",
    );
  }
  if (request.merged !== undefined && typeof request.merged !== "boolean") {
    // A value that only reads as true or false does not pick a mode.
    return refuse("merged must be true or false");
  }
  if (
    request.defaultCommit !== undefined &&
    typeof request.defaultCommit !== "string"
  ) {
    return refuse("defaultCommit must be the full id of a commit");
  }
  const mode: ApproveMode = request.merged === true ? "merged" : "open";
  const dir = path.resolve(request.specDir);
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch {
    return refuse("the spec directory is not a directory");
  }
  if (!dirStat.isDirectory()) {
    return refuse("the spec directory is not a directory, or is a link");
  }
  // The check derives its own measuring base and history check below. A
  // default commit the caller resolved is judged like one resolved here.
  const resolved = resolveGitInputs(
    dir,
    {
      repo: request.repo,
      defaultRef: request.defaultRef,
      ...(request.base !== undefined ? { base: request.base } : {}),
    },
    {
      callerMeasures: true,
      ...(request.defaultCommit !== undefined
        ? { defaultCommit: request.defaultCommit }
        : {}),
    },
  );
  if (!resolved.ok) return refuse(resolved.message);
  const git = resolved.git!;
  // The default ref is resolved once, by the call above or by the caller that
  // handed `defaultCommit`, and the whole check works from that commit: the
  // ancestry checks, the diff base, the settings and the report all belong to
  // it. The one read of the ref in the check is the comparison after the
  // final lint, which holds for a handed commit as for a resolved one.
  const defaultCommit = resolved.defaultCommit!;
  const specPath = specPathIn(git.repo, dir);
  // Who may approve and where the specs live is what the default branch
  // says now, with or without a base commit: an approver revoked there after
  // the pull request base, an account made an agent identity there, or a
  // spec root moved there must not count. The base is only compared with the
  // base the host reports. The head of the pull request is never asked.
  const config = configOf(
    loadConfigAtReference(
      { ...git, reference: defaultCommit },
      { add: () => {} },
    ),
  );
  // Settings that cannot be read are refused by conditions 1, 3 and 5; the
  // layout is then judged under the default root.
  const specsRoot = config === null ? DEFAULT_SPECS_ROOT : config.specs_root;
  if (specPath === null || !isSpecLayoutPath(specPath, specsRoot)) {
    return refuse(
      `the spec directory must be ${specsRoot}/<name>, one level below the spec root ${specsRoot}/ of the repository`,
    );
  }
  if (!isRepoPath(repoPathOf(specPath, SPEC_FILE))) {
    return refuse(
      "the path of the spec directory holds a character the git reads do not accept",
    );
  }

  const reviewPaths = reviewPathsOf(specsRoot);
  const facts = await readHostFacts(request.host, mode, reviewPaths);
  const pull = facts.pullRequest.ok ? facts.pullRequest.value : null;
  const history = historyProblem(git.repo);
  // In a history that cannot be relied on nothing is derived and nothing
  // is measured.
  const landed =
    mode === "merged" && history === null
      ? landedOf(git.repo, pull, defaultCommit, facts.targetRefUpdates)
      : null;
  const spans: Spans =
    history !== null
      ? { ok: false, outcome: history }
      : landed === null
        ? openSpans(measureOf(git, defaultCommit))
        : landed.spans;
  const standing: Fact<StandingApproval[]> = facts.reviews.ok
    ? { ok: true, value: standingApprovals(facts.reviews.value) }
    : { ok: false };
  // After the merge the checkout is not at the head of the pull request:
  // the approval must stand on the head commit the host reports.
  const approvedHead = mode === "merged" ? (pull?.head ?? null) : git.head;
  const atHead = standing.ok
    ? standing.value.filter((approval) => approval.commit === approvedHead)
    : [];
  // After the merge the spec is judged where it landed, at the commit the
  // default ref names, wherever the checkout is.
  const at = mode === "merged" ? defaultCommit : git.head;
  const state = specStateAt(git.repo, at, specPath);
  const headDigest = specDigestAt(git.repo, at, specPath);
  // After the merge an approval of the head commit counts only when the
  // pull request showed the spec when it was given. The open mode asks no
  // such question: every approval on the head counts there.
  const order: OrderVerdict[] =
    mode === "merged"
      ? orderOf(atHead, (approval) =>
          orderProblem(
            git.repo,
            specPath,
            facts,
            history,
            defaultCommit,
            headDigest,
            approval,
          ),
        )
      : [];
  const counted =
    mode === "merged"
      ? order.flatMap((verdict) =>
          verdict.problem === null ? [verdict.approval] : [],
        )
      : atHead;
  const subject: Subject = {
    request,
    dir,
    specPath,
    specsRoot,
    git,
    mode,
    history,
    landing: landed?.landing ?? null,
    defaultCommit,
    at,
    spans,
    facts,
    config,
    standing,
    approvedHead,
    atHead,
    order,
    counted,
    coldreadJudged: { value: "not-judged" },
    reviewPaths,
    reviewUnverified: { paths: [] },
  };

  const conditions: ConditionResult[] = [
    result(
      1,
      evaluate(() => approvalAtHead(subject)),
    ),
    result(
      2,
      evaluate(() => approverAllowed(subject)),
    ),
    result(
      3,
      evaluate(() => digestUnchanged(subject, headDigest)),
    ),
    result(
      4,
      evaluate(() => proposedAndClean(subject, state)),
    ),
    result(
      5,
      evaluate(() => agentIdentitiesSeparate(subject)),
    ),
    result(
      6,
      evaluate(() => reviewEnforced(subject)),
    ),
    result(
      7,
      evaluate(() => configUntouched(subject)),
    ),
    result(
      8,
      evaluate(() => repoCheckClean(subject)),
    ),
  ];
  // What a runner may start for this spec. It is shown to the reader and is
  // no condition: the digest of condition 3 already binds the same argv
  // lists for every command a row names.
  const commands = specCommandsAt(git.repo, at, specPath);
  const gaps: Gap[] = [];
  const coldread = coldreadGap(
    git.repo,
    at,
    specPath,
    subject.coldreadJudged.value,
  );
  if (coldread !== null) gaps.push(coldread);
  if (!commands.ok) {
    gaps.push({
      code: COMMANDS_GAP,
      message: `the commands of the spec could not be read from git at its commands_ref (${commands.problem}); the report lists none`,
    });
  }
  if (subject.reviewUnverified.paths.length > 0) {
    gaps.push({
      code: REVIEW_ENFORCEMENT_UNVERIFIED_GAP,
      message: `condition 6 holds although the host could not read whether a review is enforced for ${subject.reviewUnverified.paths.join(" and ")}: review_enforcement is report in the settings of the default branch; a merge without a review may be possible, and this check did not verify that it is not`,
    });
  }

  // `approval: none` in the settings of the default branch switches the
  // approval off: the conditions above were evaluated and are listed as
  // always, and no report of this repository says `approved`. Settings
  // that do not parse switch nothing off; conditions 2 and 5 fail on them.
  const approvalLevel: string = config === null ? "required" : config.approval;
  const approvalDisabled = approvalLevel === "none";
  if (approvalDisabled) {
    gaps.push({
      code: APPROVAL_DISABLED_GAP,
      message:
        "approval is none in the settings of the default branch: this check never reports an approval for this repository, whatever the conditions say",
    });
  }

  const code = (n: ConditionNumber) => conditions[n - 1]!.code;
  const pullRequest = pull;
  const landing = landed?.landing ?? null;
  const configCommit = facts.configCommit.ok
    ? facts.configCommit.value
    : { commit: null, approver: null };
  const report: ApproveReport = {
    format: APPROVE_FORMAT,
    mode,
    spec: state?.id ?? null,
    path: specPath,
    approved: !approvalDisabled && conditions.every((c) => c.ok),
    approve_reported:
      conditions[0]!.ok &&
      (code(5) === "approval-not-verifiable" ||
        code(6) === "approval-not-enforced"),
    head: git.head,
    reference: git.reference,
    default_commit: defaultCommit,
    digest: headDigest,
    pull_request:
      pullRequest === null
        ? null
        : {
            number: pullRequest.number,
            author: pullRequest.author,
            head: pullRequest.head,
            base: pullRequest.base,
            target_ref: pullRequest.targetRef,
          },
    merge:
      landing === null
        ? null
        : {
            commit: landing.merge,
            first_parent: landing.firstParent,
            shape: landing.shape,
            reviewed_base: landing.reviewedBase,
            commits: landing.commits,
            steps_from_record: landing.stepsFromRecord,
            ranges: landing.ranges.map((range) => ({
              from: range.from,
              to: range.to,
            })),
          },
    conditions,
    approvals: reportedApprovals(subject),
    last_config_commit: {
      commit: configCommit.commit,
      approver: configCommit.approver,
    },
    commands: commands.ok ? commands.commands : null,
    gaps,
  };
  return { kind: "report", report };
}
