/**
 * What `spec-gate init` proposes for `review_enforcement` in
 * `.spec-gate/config.yaml`, from what the host says about the review
 * enforcement of one branch.
 *
 * It is a proposal and nothing else: `init` writes no settings file. A
 * person does, in a pull request of its own. There is no proposal for
 * `approval`: switching the approval off is a decision no reading of a host
 * stands for, so no state maps to it.
 */
import type { ReviewEnforcementLevel } from "../formats/index.js";
import type { Enforcement } from "../host/index.js";

export interface InitProposal {
  /** The branch the host was asked about, as it was given. */
  branch: string;
  /** What the host says about the review enforcement of that branch. */
  enforcement: Enforcement;
  /** The value proposed for `review_enforcement`. */
  review_enforcement: ReviewEnforcementLevel;
  /** Why this value, in one text. */
  reason: string;
}

/**
 * The level per state. Only a host that cannot be read proposes `report`:
 * a host that reads as not enforcing fails condition 6 of the approval
 * check under both levels, so the level would change nothing there.
 */
const LEVELS: Record<Enforcement, ReviewEnforcementLevel> = {
  enforced: "require",
  "not-enforced": "require",
  unknown: "report",
};

const REASONS: Record<Enforcement, string> = {
  enforced:
    "the host enforces a review on this branch (a ruleset or the branch protection requires an approving review), so condition 6 of approve-check can hold under require, the default",
  "not-enforced":
    "the host could read the rules of this branch and none requires an approving review: a review rule is needed, a ruleset or a branch protection that requires one. Until then condition 6 of approve-check fails, under report as under require, so report would change nothing",
  unknown:
    "the host could not read whether a review is enforced on this branch: the token may not read the rulesets and the branch protection, or the branch has no ruleset and no classic protection at all, which reads the same way. Under require condition 6 of approve-check fails. Under report it holds, also for a branch that nothing protects, and every report names the gap review-enforcement-unverified: an approval then no longer says that the host refuses a merge without a review. A ruleset that requires an approving review is readable with any token that can read the repository and keeps require working",
};

/** The proposal for `branch`, whose review enforcement the host reads as `enforcement`. */
export function proposalFor(
  branch: string,
  enforcement: Enforcement,
): InitProposal {
  return {
    branch,
    enforcement,
    review_enforcement: LEVELS[enforcement],
    reason: REASONS[enforcement],
  };
}
