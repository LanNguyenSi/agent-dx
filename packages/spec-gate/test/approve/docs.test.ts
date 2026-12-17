import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  APPROVAL_DISABLED_GAP,
  APPROVE_FORMAT,
  APPROVER_PROBLEMS,
  COMMANDS_GAP,
  CONDITIONS,
  FAILURE_CODES,
  COLDREAD_NOT_INDEPENDENT_GAP,
  COLDREAD_NOT_RESOLVED_GAP,
  REVIEW_ENFORCEMENT_UNVERIFIED_GAP,
  MAX_LISTED_FINDINGS,
  MAX_MERGED_COMMITS,
  MERGED_SUMMARIES,
  MERGE_SHAPES,
  SPEC_STANDINGS,
  TOKEN_VARIABLE,
} from "../../src/approve/index.js";
import {
  REVIEW_ORDER_MARGIN_SECONDS,
  TARGET_UNKNOWN,
} from "../../src/approve/binding.js";
import {
  CI_RUN_STATES,
  ENFORCEMENT_STATES,
  REVIEW_PATHS,
  REVIEW_STATES,
} from "../../src/host/index.js";

const at = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const doc = fs.readFileSync(at("../../docs/approve.md"), "utf8");

/** The section of the doc for one condition: from its heading to the next one. */
function section(condition: number): string {
  const from = doc.indexOf(`\n### ${condition}. `);
  expect(from, `section ${condition}`).toBeGreaterThan(-1);
  const to = doc.indexOf("\n## ", from + 1);
  const next = doc.indexOf("\n### ", from + 1);
  const end = next > -1 && next < to ? next : to;
  return doc.slice(from, end);
}

describe("docs/approve.md", () => {
  it("has one table row and one section per condition", () => {
    for (const c of CONDITIONS) {
      expect(doc).toContain(`| ${c.condition} | \`${c.name}\` |`);
      expect(section(c.condition)).toContain("Codes:");
    }
    expect(CONDITIONS.map((c) => c.condition)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
  });

  it("says that conditions 4, 7 and 8 measure from one base, which is never the base commit", () => {
    const from = doc.indexOf("\n### The measuring base\n");
    expect(from).toBeGreaterThan(-1);
    const measuring = doc.slice(from, doc.indexOf("\n### 1. ", from));
    for (const phrase of [
      "the one merge base of `HEAD` and the default commit",
      "`git merge-base --all`",
      "It is not taken from `base`",
      "The lint is given `repo` and `defaultRef`",
      "- more than one merge base: `ambiguous-merge-base`",
      "The check does not pick and does not run the lint",
      "- no merge base, or a read that fails: `git-failed`",
    ]) {
      expect(measuring, phrase).toContain(phrase);
    }
    for (const condition of [4, 7, 8]) {
      expect(section(condition)).toContain('"The measuring base"');
    }
    expect(section(4)).toContain("never\n  with `--base`");
    expect(section(8)).toContain("whether `base` is given\nor not");
    // What the earlier texts said, and no text may say again.
    for (const gone of [
      "handed to the final lint unchanged",
      "merge-base(HEAD, reference commit)",
      "with the git inputs as given",
      "the reference commit of the final lint",
      "keeps the base it was",
    ]) {
      expect(doc, gone).not.toContain(gone);
    }
    expect(doc).toContain(
      "The final lint is given\n`repo` and `defaultRef` only, never `base`",
    );
    expect(doc).toContain(
      "| `reference` | the base commit that is compared with the base the host reports",
    );
  });

  it("gives the number of findings a message of condition 8 lists", () => {
    expect(section(8)).toContain(
      `for the first ${MAX_LISTED_FINDINGS} in the order of the repository check`,
    );
  });

  it("names every failure code in the section of each condition that uses it, and only there", () => {
    for (const [code, conditions] of Object.entries(FAILURE_CODES)) {
      for (const c of CONDITIONS) {
        const codes = section(c.condition).split("Codes:")[1]!;
        expect(
          codes.includes(`\`${code}\``),
          `${code} in the codes of condition ${c.condition}`,
        ).toBe((conditions as readonly number[]).includes(c.condition));
      }
    }
  });

  it("names the format, the approver problems, the gaps and the host vocabulary", () => {
    expect(doc).toContain(APPROVE_FORMAT);
    for (const word of [
      ...APPROVER_PROBLEMS,
      COLDREAD_NOT_INDEPENDENT_GAP,
      COLDREAD_NOT_RESOLVED_GAP,
      ...REVIEW_STATES,
      ...ENFORCEMENT_STATES,
      ...CI_RUN_STATES,
      ...REVIEW_PATHS,
      "approve_reported",
      "last_config_commit",
      "pull_request",
      "commands",
      "steps_from_record",
      COMMANDS_GAP,
    ]) {
      expect(doc, word).toContain(`\`${word}\``);
    }
  });

  it("describes review_enforcement: both levels, the gap, where it is read and what it never changes", () => {
    expect(doc).toContain(`\`${REVIEW_ENFORCEMENT_UNVERIFIED_GAP}\``);
    const six = section(6).replace(/\s+/g, " ");
    for (const phrase of [
      "`review_enforcement`",
      "| `require` (the default, also when the key is absent) | holds | `approval-not-enforced` | `approval-not-enforced` | `host-failed` |",
      "| `report` | holds | `approval-not-enforced` | holds, with the gap `review-enforcement-unverified` | `host-failed` |",
      "a merge without a review may be possible",
      "fails under `report` as under `require`, also beside an `unknown` path",
      "The key is read at the tip of the default branch only",
      "condition 7 fails (`spec-changes-config`)",
      "condition 6 is then judged as `require`",
      "no value of it lets the author or an agent identity count as an approver",
    ]) {
      expect(six, phrase).toContain(phrase);
    }
    const report = doc
      .slice(doc.indexOf("\n## Report\n"), doc.indexOf("\n### Commands\n"))
      .replace(/\s+/g, " ");
    expect(report).toContain(
      "(`cold-read-not-independent`, `cold-read-not-resolved`, `commands-not-resolved`, `review-enforcement-unverified`)",
    );
    const gaps = doc
      .slice(doc.indexOf("\n## Known gaps\n"))
      .replace(/\s+/g, " ");
    expect(gaps).toContain(
      "- `review-enforcement-unverified` (in `gaps` when the settings of the default branch say `review_enforcement: report`",
    );
    const permissions = doc
      .slice(
        doc.indexOf("\n### Token and permissions\n"),
        doc.indexOf("\n## Known gaps\n"),
      )
      .replace(/\s+/g, " ");
    expect(permissions).toContain(
      "`review_enforcement: report` in `.spec-gate/config.yaml` on the default branch lets condition 6 hold for a path that reads as `unknown`",
    );
    expect(permissions).toContain("it gives the token no permission");
  });

  it("describes approval: both levels, the gap, the exit code, where it is read and what the other verbs print", () => {
    expect(doc).toContain(`\`${APPROVAL_DISABLED_GAP}\``);
    const from = doc.indexOf("\n### Approval switched off\n");
    expect(from).toBeGreaterThan(doc.indexOf("\n## Result\n"));
    const level = doc
      .slice(from, doc.indexOf("\n## Conditions\n"))
      .replace(/\s+/g, " ");
    for (const phrase of [
      "takes `approval: required | none`",
      "`required` is the default, also when the key is absent",
      "The eight conditions are evaluated and listed exactly as with `required`",
      "`approved` is `false` whatever they say",
      "`gaps` ends with `approval-disabled`",
      "the CLI verb exits 1",
      "`approve_reported` keeps its meaning",
      "The key can only take an approval away",
      "The key is read at the tip of the default branch only, in both modes",
      "fails condition 7 (`spec-changes-config`)",
      "a value that does not parse is not read as a level",
      "say `not approved (approval: none)` in their output",
    ]) {
      expect(level, phrase).toContain(phrase);
    }
    const report = doc
      .slice(doc.indexOf("\n## Report\n"), doc.indexOf("\n### Commands\n"))
      .replace(/\s+/g, " ");
    expect(report).toContain(
      "| `approved` | true only when every condition holds and the settings of the default branch do not say `approval: none`",
    );
    expect(report).toContain(
      "in that order; after them `approval-disabled` when the settings of the default branch say `approval: none`",
    );
    expect(doc).toContain(
      "`gaps` does (`approval-disabled`) when the approval is switched off |",
    );
    const gaps = doc
      .slice(doc.indexOf("\n## Known gaps\n"))
      .replace(/\s+/g, " ");
    expect(gaps).toContain(
      "- `approval-disabled` (in `gaps` when the settings of the default branch say `approval: none`)",
    );
  });

  it("states the boundary and the gaps", () => {
    for (const phrase of [
      "It cannot say that a person approved",
      "Admin bypass and every other bypass actor",
      "who may bypass a ruleset or a\n  branch protection is not read",
      "Squash merges",
      "The cold read proves freshness, not a reading",
      "never from text of the\n  pull request",
    ]) {
      expect(doc).toContain(phrase);
    }
  });
});

describe('docs/approve.md, "After the merge"', () => {
  const from = doc.indexOf("\n## After the merge\n");
  const after = doc.slice(from, doc.indexOf("\n## Report\n", from));
  // Line breaks of the prose are not part of what it says.
  const said = after.replace(/\s+/g, " ");
  const gaps = doc.slice(doc.indexOf("\n## Known gaps\n")).replace(/\s+/g, " ");

  it("stands between the conditions and the report, and has a row per condition with the summary of the source", () => {
    expect(from).toBeGreaterThan(doc.indexOf("\n### 8. "));
    expect(after.length).toBeGreaterThan(1000);
    for (const c of CONDITIONS) {
      expect(after).toContain(
        `| ${c.condition} | ${MERGED_SUMMARIES[c.condition]} |`,
      );
    }
    expect(Object.keys(MERGED_SUMMARIES)).toHaveLength(CONDITIONS.length);
    // Conditions 5 and 6 ask the same in both modes.
    for (const c of CONDITIONS.filter((c) => [5, 6].includes(c.condition))) {
      expect(MERGED_SUMMARIES[c.condition]).toBe(c.summary);
    }
  });

  it("names every code and every shape of the check after the merge", () => {
    for (const word of [
      "not-merged",
      "merge-not-on-default",
      "head-unavailable",
      "merge-shape-unknown",
      "ambiguous-merge-base",
      "config-in-merge",
      "spec-not-in-merge",
      "review-not-proposed",
      "shallow-repository",
      "digest-mismatch-after-merge",
      "checkout-not-default-tip",
      "bindings-after-merge",
      "review-commit-unavailable",
      "worktree-not-head",
      "approved-before-base-move",
      "approved-before-retarget",
      "review-order-unknown",
      ...MERGE_SHAPES,
    ]) {
      expect(after, word).toContain(`\`${word}\``);
      if (!(MERGE_SHAPES as readonly string[]).includes(word)) {
        expect(Object.keys(FAILURE_CODES), word).toContain(word);
      }
    }
  });

  it("says where the spec is judged, what the ranges are and that none starts at a base commit", () => {
    for (const phrase of [
      "The tip of the default branch is the commit `defaultRef` names when the check runs",
      "The approval must stand on the head commit the host reports for the pull request",
      "the message names both digests and both commits",
      "`HEAD` must be the commit `defaultRef` names",
      "each of these commits as the diff base: the head commit the host reports, where the approving reviews stand, and the start of every measured first-parent step",
      "A commit of the steps that holds no log for the spec is not asked: it has no log to extend",
      "The head commit must hold a `bindings.log` at the path of the spec that parses, so that it has a propose entry",
      "the message names the commit it was measured from (the head commit, the first parent, or a step below it) and the codes of the rule, never the content of a file",
      "an approver taken off the list on the default branch after the merge does not count",
      "The first range runs from the first parent of the merge commit to the merge commit",
      "each of the last N first-parent steps below the merge commit, N being the number of commits between the reviewed base and the head commit",
      "The reviewed base is the one merge base of the head commit with the first parent of the merge commit",
      "Git does not say which of the two happened, and no comparison of the trees at both ends does",
      "So every step is measured on its own",
      "A replay makes at most one commit per commit of the pull request",
      "a squash that follows a commit of the default branch that changed `.spec-gate/` or removed a proposed spec, within N - 1 commits, is not approved",
      "The host's record of the updates of that branch, which the merged mode asks for once",
      "The update that says it is the one of kind `pr_merge` or `merge_queue_merge` whose `after` is the merge commit, and there must be exactly one such entry",
      "its `before` must be one of the first-parent steps below the merge commit and no deeper than the N steps of the pull request",
      "The steps measured are then exactly the commits between that `before` and the merge commit",
      "Nothing else is asked of the record: not the time of the entry, and no test of what the update changed",
      "A push that names the merge commit later (a branch moved back below it and pushed forward again) says nothing",
      "it neither counts as the merge push nor makes two",
      "no update of one of the two kinds whose `after` is the merge commit (a later push that names it is none), several such updates naming it",
      "`steps_from_record` says whether they are the ones the record named",
      "Where the record does not say it, the steps of the rule of git alone stay the steps",
      "one that is no step of the first-parent chain below it (a commit the branch only reached through a second parent)",
      "Fewer steps than N are never measured without a record that says so",
      "The record of the target branch lifts that exception where it names the push of the merge",
      "a pull request of more than 50 commits is not measured",
      "No merge is computed to say what the landed tree should be",
      "the spec is `proposed` with the digest judged at the tip at the approved head commit, and is not so at the one merge base of that head with the first parent of the merge commit",
      "some measured first-parent step of the default branch goes from another state to that state",
      "The state judged at the tip arrives over a range when the spec is `proposed-tip` at its end and is not at its start: three of the sixteen pairs",
      "A range whose end is in another state never counts, whatever its start is",
      "For `merge-commit` the merge base of the head with the first parent is read for this condition alone",
      "no merge base is `git-failed` and several are `ambiguous-merge-base`, for condition 3 only",
      "The second part asks each measured step on its own, not the two ends of all steps",
      "a merge commit the host names where the spec is at neither end of a measured step, or is `proposed-tip` at both",
      "The claim does not say that the approver was shown the change",
      "Condition 3 asks that the spec is `proposed` at the commit of every approving review considered (`review-not-proposed`, which names the commit)",
      "A rebase merge can reach commits of the default branch as well",
      "N counts every commit of the pull request, its merge commits included",
      "a later pull request that only edits another file",
      "This takes the place of `head-in-reference`",
      "the default branch was moved to it by fast-forward, or the branch was pushed there",
      "No range starts at `base`, and none at the base commit the host reports",
      "The measuring base of the open mode, the merge base of `HEAD` and the default commit, is not used after the merge",
      "The final lint of condition 4 is given `repo` and `defaultRef`",
      "compare the tip with itself",
    ]) {
      expect(said, phrase).toContain(phrase);
    }
  });

  it("names the four states of a spec at a commit, in the section about the pull request that brought the spec", () => {
    const from = after.indexOf(
      "\n### The pull request that brought the spec\n",
    );
    expect(from).toBeGreaterThan(
      after.indexOf("\n### The ranges of the merge\n"),
    );
    const binding = after.slice(from, after.indexOf("\n### ", from + 1));
    for (const standing of SPEC_STANDINGS) {
      expect(binding, standing).toContain(`| \`${standing}\` |`);
    }
    expect(binding).toContain("`arrives` in\n`src/approve/binding.ts`");
  });

  it("says when an approval counts after the merge: the claim, its table and every way the commit of the target branch is not known", () => {
    const from = after.indexOf("\n### When the approval was given\n");
    expect(from).toBeGreaterThan(
      after.indexOf("\n### The pull request that brought the spec\n"),
    );
    const section = after.slice(from, after.indexOf("\n### ", from + 1));
    for (const row of [
      "| D known | Merge bases of the head and D | The spec there | The approval |",
      "| yes | one | not `proposed-tip` | counts; the other conditions decide |",
      "| yes | one | `proposed-tip` | does not count: `approved-before-base-move` |",
      "| yes | none, or several | | does not count: `git-failed`, `ambiguous-merge-base` |",
      "| no | | | does not count: `review-order-unknown` |",
    ]) {
      expect(section, row).toContain(row);
    }
    const flat = section.replace(/\s+/g, " ");
    for (const phrase of [
      "after the merge an approval of the head commit counts for conditions 1, 2 and 3 only when, at the moment it was submitted, the pull request as the host then showed it already brought the spec",
      "by the host's own record of the updates of that branch (`targetRefUpdates` of the adapter)",
      "D is the `after` of the newest update on record that is older than the review (`targetAt` in `src/approve/binding.ts`)",
      "The time of the review is the time of the account's latest approving review",
      "everything else is `review-order-unknown`, never a pass",
      "A method that throws or one entry that cannot be read leaves no record",
      "an adapter may stop reading at its old end, so the oldest entry it gives is never taken for the beginning of the branch",
      `no update lies in the margin before the review: in the second of the review or in the ${REVIEW_ORDER_MARGIN_SECONDS} seconds before it (\`REVIEW_ORDER_MARGIN_SECONDS\`)`,
      'the margin keeps such a difference from being read as "the branch moved before the review"',
      "The margin covers an update stamped before the review only: an update stamped after the review, by however little, is read as after it",
      `An update ${REVIEW_ORDER_MARGIN_SECONDS + 1} seconds before the review is before it`,
      "the update that follows the review in time starts where the update before it ended, and so does every update between those two and the update of the merge",
      "the record holds the update of the merge: an entry of kind `pr_merge` or `merge_queue_merge` whose `after` is the merge commit the host reports for the pull request (`mergeCommit`)",
      "A list without it does not reach the merge and names no commit for any review",
      "an update newer than the review is on record. For a review submitted before the merge the update of the merge is one. A review submitted after the merge has no order until the target branch has a later update",
      "The record must reach the merge and the review. A host writes the newest update last, and a list it has not written to its end lacks its newest updates with nothing in it to show that",
      "Read as the record, such a list names the commit before an update it lacks",
      "E, the update of the merge: the update the host itself made to merge the pull request or its merge-queue group, an entry of kind `pr_merge` or `merge_queue_merge` whose `after` is the merge commit the host reports for the pull request",
      "the update before R: the newest update that is older than R by more than the margin. D is its `after`",
      "the update after R: the oldest update that is newer than R",
      "The assurance: after the merge the record names a commit for a review only when it holds E, an update before R and an update after R, and every update from the newest of the three down to the oldest starts where the update before it ended",
      "A record that lacks one of the three, or that breaks between them, is `review-order-unknown` whatever else it holds",
      "So a list that lacks its newest updates never names another commit for a review than the whole record does: cut before the merge it lacks E, cut after the merge and before the review it holds no update after R, and cut after the review it lacks nothing the answer is read from",
      "A review submitted after the merge counts only when the record reaches past the review: until the target branch has a later update the approval has no order, and from then on it is judged like any other",
      "Only the host's own update of the merge is E",
      "a `push` or a `force_push` that puts the branch back on the merge commit, a `branch_creation` at it",
      "It is not the merge and does not show that the list holds the merge, so it never stands in for E",
      "An update that only starts at the merge commit is not E either",
      "Where the record holds no E, no approval has a known order",
      "A rebase merge of N commits is one update whose `after` is the last replayed commit, the merge commit the host reports, and that update is E",
      "from the newest of E and the update after R down to the oldest of E and the update before R, and when several updates are E, from the newest of them and down to the oldest of them",
      "A break above the newest of these updates or below the oldest is not read",
      "Comparing the whole list would add no proof",
      '"Not known" is `review-order-unknown`',
      "When several reasons hold, the message names the first of: an update in the margin, no update older than the review, no update of the merge, no update newer than the review, a gap",
      "E shows that the record was written up to the merge, and the update after R that it was written past the review",
      "That no updates are missing between them whose ends meet is the host's word",
      "the commit the record names is in the repository and is the commit `defaultRef` names or an ancestor of it",
      "a shallow repository (`shallow-repository`, or `git-failed` when git cannot say) and an approved commit that is not in the repository (`review-commit-unavailable`)",
      "the condition carries the code of the first approval in the order of `approvals`, and its message gives the reason of every one",
      "An allowed account whose approval does not count and another account whose approval counts are not one allowed approval between them",
      "The open mode asks no such question and does not ask the host for the record, nor for the changes of the target",
      "D is read from the record of the branch the host reports as the target now",
      "That is the branch the reviewer was shown the pull request against only when the target of the pull request did not change at or after the review",
      "the check asks the host for every change of the target of the pull request (`targetChanges` of the adapter) and puts each one in an order with the review, by the rule and the margin that hold for an update (`orderToReview` in `src/approve/binding.ts`)",
      "An approval counts only when the record proves that no change of the target happened at or after the review; everything else is never a pass",
      "an answer that is no list of changes with a time each leaves no record",
      "A change after the review wins over one in the margin, and the message names the time of the newest change after the review, the commit of the review and the reviewer",
      "The record of the target branch is asked for first: when the adapter reports neither, the code is `review-order-unknown`",
      "It also refuses the stacked pull request that was approved against the branch below it and merged into the default branch after its target was changed",
    ]) {
      expect(flat, phrase).toContain(phrase);
    }
    for (const row of [
      "| The changes of the target on record | The approval |",
      "| none | the table above decides |",
      `| every one more than ${REVIEW_ORDER_MARGIN_SECONDS} seconds before the review | the table above decides |`,
      `| one in the second of the review or in the ${REVIEW_ORDER_MARGIN_SECONDS} seconds before it | does not count: \`review-order-unknown\` |`,
      "| one after the review | does not count: `approved-before-retarget` |",
      "| not reported, or one entry cannot be read | does not count: `review-order-unknown` |",
    ]) {
      expect(section, row).toContain(row);
    }
    // The truth table of the record, with E the update of the merge and R
    // the review: one row per case of "the truth table of the record" in
    // binding.test.ts, in the same order.
    const table = [
      "| The record holds | R | An update after R | The chain from the newest to the oldest of E, the update after R and the update before R | D |",
      "|---|---|---|---|---|",
      "| E of kind `pr_merge` | before E | E at least | whole | the `after` of the update before R |",
      "| E of kind `merge_queue_merge` | before E | E at least | whole | the `after` of the update before R |",
      "| a `push` whose `after` is the merge commit, and no E | | | | not known: no update of the merge |",
      "| a `force_push` whose `after` is the merge commit, and no E | | | | not known: no update of the merge |",
      "| a `branch_creation` whose `after` is the merge commit, and no E | | | | not known: no update of the merge |",
      "| no update whose `after` is the merge commit | | | | not known: no update of the merge |",
      "| E | after E | one | whole | the `after` of the update before R: the merge commit, or a later commit the record holds |",
      "| E | after E | none | | not known: no update newer than the review |",
      `| E | in the second of an update or in the ${REVIEW_ORDER_MARGIN_SECONDS} seconds after it, E included | | | not known: an update in the margin |`,
      "| E | older than every update | | | not known: no update older than the review |",
      "| E | before E | E at least | broken at R | not known: a gap |",
      "| E | before E | E at least | broken between the update after R and E | not known: a gap |",
      "| E | after E | one | broken at R | not known: a gap |",
      "| E | after E | one | broken between E and the update before R | not known: a gap |",
      "| E | before or after E | as in the rows above | broken only above the newest or below the oldest of the three | as without the break |",
      "| E of a rebase merge of N commits: one `pr_merge` whose `after` is the last replayed commit | before or after E | as in the rows above | whole | as in the rows above |",
      "| the update of a merge-queue group whose `after` is the merge commit of another member | | | | not known: no update of the merge |",
    ];
    // The rows stand together, in this order, and the table has no other.
    expect(section).toContain(`\n\n${table.join("\n")}\n\n`);
    // The reasons of the pure rule, each with its sentence above, in the
    // order in which the message names one when several hold.
    expect([...TARGET_UNKNOWN]).toEqual([
      "within-margin",
      "not-covered",
      "merge-not-recorded",
      "no-newer-update",
      "gap",
    ]);
    const whole = doc.replace(/\s+/g, " ");
    for (const phrase of [
      "It needs three more facts of the host",
      "A fourth says whether that branch was the target then: the host's record of the changes of the target of the pull request (`targetChanges`)",
      "return every change of the branch the pull request targets (`targetChanges`) from the host's own record of the pull request",
      "It never returns a shortened list, and never an empty one in place of an answer it does not have",
      "it reads an entry it cannot type, or the record does not reach the merge of the pull request",
      "a list without it fails closed (`review-order-unknown`)",
      "That GitHub lists this event was measured for pull requests merged by squash only",
      "A review that was started before the target was changed and submitted more than 10 seconds after the change counts, although the reviewer may have read the pull request against the earlier target",
      "The token must be able to read the record of the target branch and the events of the pull request",
      "After the merge conditions 1 and 3 are `shallow-repository` as well",
      "without the host's record of the target branch an approval is `review-order-unknown`",
      "`HostAdapter` (`src/host/types.ts`) has seven methods",
      "The check asks for the record after the merge only",
      "The token must be able to read the record of the target branch",
      "What an adapter cannot see is a list its host has not written to its end. The check does not take that on trust: it reads the record for a review only when it holds the update of the merge, an entry of kind `pr_merge` or `merge_queue_merge` whose `after` is `mergeCommit`, and an update newer than the review",
    ]) {
      expect(whole, phrase).toContain(phrase);
    }
  });

  it("says that a shallow repository is refused in both modes, and why", () => {
    const flat = doc.replace(/\s+/g, " ");
    for (const phrase of [
      "A shallow repository is refused before anything is measured, in both modes: conditions 2, 4, 7 and 8 are `shallow-repository`",
      "`git-failed` when git cannot say whether it is shallow",
      "A shallow repository is refused: conditions 2, 4, 7 and 8 are `shallow-repository` and the exit code is 1",
      "When `HEAD` and the default ref share no history the checkout can see (a clone of depth 1, for one), the check refuses before that test",
      "exit 2, no report and no word about a shallow repository",
    ]) {
      expect(flat, phrase).toContain(phrase);
    }
    expect(MAX_MERGED_COMMITS).toBe(50);
  });

  it("says what a job after the merge must do: the tip checked out, no shallow history, the head brought in", () => {
    const job = after
      .slice(after.indexOf("\n### In a job after the merge\n"))
      .replace(/\s+/g, " ");
    for (const phrase of [
      "never for a number taken from text",
      "Check out the commit `--default-ref` names, with the complete history of the default branch",
      "A shallow repository is refused (`shallow-repository`, exit 1)",
      "at a shallow boundary a commit shows no parents",
      "Bring the head commit of the pull request into the repository before the check",
      "The check never fetches",
      "`--base` is optional and nothing is measured from it",
      "An open pull request with `--merged` exits 1 (`not-merged`)",
      "An approval submitted after the merge counts only once the target branch has an update newer than that review",
      "A run before that update exits 1 (`review-order-unknown`); run the check again after it",
    ]) {
      expect(job, phrase).toContain(phrase);
    }
  });

  it("names the boundaries of the check after the merge under the known gaps", () => {
    for (const phrase of [
      "the check after the merge compares the digest at the tip of the default branch with the digest at the commit of the approving review",
      "reports `merge-shape-unknown` and never approves",
      "Bindings after the merge: condition 4 measures the log at the tip from the approved head and from the start of every measured first-parent step, not from a commit of the default branch after the merge commit",
      "The head's own log is held to what the open mode holds it to and to no more: a bind entry written by hand with a valid hash chain, a TP ID the anchor has and a status its row's kind allows is the same as one `spec-gate bind` wrote, as it is in the open mode",
      "Which pull request, in the open mode: an approval of a commit counts for every spec in the tree of that commit",
      "The check after the merge asks that the pull request brought the spec to the state judged at the tip (`spec-not-in-merge`); the open mode does not",
      "When an approval was given, in the open mode: the check after the merge asks, per approval, where the target branch pointed when the review was submitted",
      "The open mode does not: there an approval of the head commit counts whatever the pull request showed when it was given",
      `The order of a review and an update is the host's word: the two times come from two records of the host, and the check allows for a difference between them in one direction only, an update stamped up to ${REVIEW_ORDER_MARGIN_SECONDS} seconds before a review`,
      "The margin reaches back only. An update the host stamps after a review is read as after it, with no allowance",
      "the approval can count although the pull request no longer showed the spec",
      "No margin is taken on that side",
      "approving again helps after a squash or rebase merge only",
      "After a merge by a merge commit a review submitted after the merge does not count (see below), and the pull request stays not approved",
      `An update the host records ${REVIEW_ORDER_MARGIN_SECONDS + 1} seconds or more before a review is read as before it`,
      `an approval submitted within ${REVIEW_ORDER_MARGIN_SECONDS} seconds after an update of the target branch does not count`,
      "The time of a review is the time it was submitted, not the time the reviewer loaded the diff",
      "A review that was started before the target branch moved and submitted after it counts",
      "The record of the target branch is finite",
      "the adapter reads its newest 30 pages of 100 updates; a review older than the entries that were read does not count",
      "if it does not, the list ends there, and a review older than that page does not count",
      "A host that keeps no record of the updates of a branch has an adapter that can only throw",
      "approving again helps after a squash or rebase merge only, and there only once the target branch has an update newer than the new review",
      "A review submitted after the merge waits for the next update of the target branch",
      "The record names a commit for it only when it holds an update newer than the review, which shows that the list was written past the review",
      "Until the target branch moves again such an approval does not count (`review-order-unknown`), however long that takes, and the check must be run again after that update",
      "On a branch that gets no further update it never counts",
      "The chain of the record shows a missing update only where two ends do not meet",
      "Updates that are missing together and whose ends meet, as when the branch moved away and came back to the same commit, leave a chain that is whole, and nothing in the list shows them",
      "Above the newest and below the oldest of the updates the answer is read from, no entry is compared",
      "The kind of an update is the host's word",
      "A host that records the merge of a pull request under another kind has no update of the merge on record, and no approval counts there after the merge (`review-order-unknown`)",
      "A review submitted after the merge is judged by the same rule, with the commit the target branch pointed to then, once the record holds an update newer than the review; until then it is `review-order-unknown`",
      "A merge without an update of its own: where a host moves the target branch over the merge commits of several pull requests in one update",
      "For the others the record holds no update of the merge, and no approval counts after the merge (`review-order-unknown`)",
      "The list of reviews is the host's word, in both modes",
      "the pull request carries no count of its reviews, and no entry of the list names the one that follows it",
      "A list the host has not written to its end leaves an approval standing that a later request for changes took away",
      "The check relies on the host to answer with the reviews as they are when it is asked",
      "The same holds for the reviews of the pull request that brought the last change under `.spec-gate/`",
      "The pull requests of a commit are the host's word as well",
      "a list that lacks one is read as a list of one, and the approver is taken from the pull request it holds",
      "A review submitted after the merge is judged by the same rule",
      "A target that was changed, in the open mode: the check after the merge does not count an approval that was submitted before the last change of the target of the pull request (`approved-before-retarget`",
      "The open mode does not ask for the changes: there an approval counts although the pull request was shown against another branch when it was given",
      "The changes of the target are the host's word",
      "A change the host no longer lists, or one it records under another kind of event than the two the adapter reads, is not seen, and an approval before it counts by the rule of the target branch",
      "The record says that the target changed and when, not from which branch to which",
      `a change stamped up to ${REVIEW_ORDER_MARGIN_SECONDS} seconds before a review has no order with it, and one stamped ${REVIEW_ORDER_MARGIN_SECONDS + 1} seconds or more before it is read as before it`,
      `An approval submitted within ${REVIEW_ORDER_MARGIN_SECONDS} seconds after a change of the target does not count either`,
      "A host that keeps no record of the changes of a target has an adapter that can only throw",
      "The same holds for a pull request with more events than the adapter reads (30 pages of 100) and for a token that may not read them",
      "Whether a host takes an approval away when the target of a pull request changes is a setting of the host, and the check does not rely on it",
      "A squash merge is measured like a rebase merge wherever the host's record of the target branch does not name the push of the merge",
      "The record lifts both where it says what the merge pushed",
      "It says nothing where the record does not reach back to the push",
      "where several updates of those kinds name that commit, where a later re-push of the merge commit is all the record holds",
      "there the check measures the N steps and leaves a pull request unapproved that the measure of the record would have cleared",
      "Where the record of the target branch names the push of the merge, the measured steps are the commits that push holds",
      "The start of the steps can be the host's word as well",
      "A second pull request with the same commits",
      "The merge commit and the head are the host's word",
      "Named later by fewer commits than the pull request has, the steps can leave out the first commits of a rebase merge",
      "A squash merge is measured like a rebase merge",
      "The same holds for a rebase merge of a pull request that holds merge commits or commits the replay drops",
    ]) {
      expect(gaps, phrase).toContain(phrase);
    }
    // What the earlier text said about a later check.
    expect(doc).not.toContain("is a separate, later check");
    // The head's bindings are measured against the head's own log: no gap.
    expect(doc).not.toContain(
      "Nor is `bindings.yaml` at the approved head compared",
    );
    expect(gaps).not.toContain("compared with the head's own log");
    const flat = doc.replace(/\s+/g, " ");
    for (const phrase of [
      "the bindings at the approved head are the replay of its own log, the bindings at the tip are the ones",
      "The head's own log is held to what the open mode holds a log to, and `bindings.yaml` at the head commit is measured against it, not only the tip",
      "the commit the propose entry names is in the repository and is an ancestor of the head commit, `spec.md` at that commit must be a draft with no `bindings.log`",
      "the default branch before the pull request (the commit the pull request branched from: the one merge base of the head commit and the first parent of the merge commit, which after a squash or rebase merge is the reviewed base; none or several fail the condition) must hold a `bindings.log` for the spec with the same propose entry",
      "every bind entry after the anchor must name a TP ID the running set has and keep to the kind of its row at the anchor and at the head",
      "an entry is allowed only if both kinds allow it",
      "must equal `bindings.yaml` at the head commit as parsed bindings, over every TP ID",
      "The checks of the commit, of the merged anchor and of the bind entries are the functions the `bindings-log` rule runs",
      "or whose log was rewritten to name another commit as its anchor, is not approved, whether or not a later commit of the default branch puts the bindings back",
    ]) {
      expect(flat, phrase).toContain(phrase);
    }
  });

  it("describes the merge facts of the adapter and the fields of the report", () => {
    const flat = doc.replace(/\s+/g, " ");
    for (const phrase of [
      "report `merged: true` only when the host itself says the pull request was merged",
      "a trial merge the host computed for an open pull request is never reported",
      "`mergeCommit` is `merge_commit_sha` for a merged pull request",
      "| `mode` | `open`, or `merged` for the check after the merge |",
      "| `merge` | after the merge, the merge as it was measured",
      "| `merged` | `true` for the check after the merge",
    ]) {
      expect(flat, phrase).toContain(phrase);
    }
  });
});

describe('docs/approve.md, "Commands" and "CLI"', () => {
  /** The section under a heading of any level, up to the next heading of that level or above. */
  function under(heading: string): string {
    const from = doc.indexOf(`\n${heading}\n`);
    expect(from, heading).toBeGreaterThan(-1);
    const level = heading.split(" ")[0]!.length;
    const rest = doc.slice(from + 1 + heading.length);
    const next = rest.search(new RegExp(`\\n#{1,${level}} `));
    return next < 0 ? rest : rest.slice(0, next);
  }

  it("describes the commands field, its gap and every reason the tests produce", () => {
    const commands = under("### Commands");
    for (const word of [
      COMMANDS_GAP,
      "commands_ref",
      "check_command_ref",
      "{selector}",
      // The reasons `test/approve/check-commands.test.ts` produces.
      "spec-unreadable",
      "testplan-unreadable",
      "commands-ref-unresolvable",
      "commands-file-missing",
      "commands-file-invalid",
      "command-ref-unknown",
      "git-failed",
    ]) {
      expect(commands, word).toContain(`\`${word}\``);
    }
    expect(commands).toContain("never read at\nthe tip of the default branch");
    expect(commands).toContain("not a condition");
    expect(doc).toContain("| `commands` |");
  });

  it("names every option the command registers, and the command has none for the token", () => {
    const source = fs.readFileSync(at("../../src/cli.ts"), "utf8");
    const from = source.indexOf('.command("approve-check")');
    expect(from).toBeGreaterThan(-1);
    const block = source.slice(from, source.indexOf("\ntry {", from));
    const flags = [...block.matchAll(/ption\(\s*"(--[a-z-]+) </g)].map(
      (m) => m[1]!,
    );
    expect(flags).toEqual([
      "--repo",
      "--default-ref",
      "--base",
      "--github-repo",
      "--pr",
      "--api-url",
    ]);
    // The options that take no value: the one for the check after the merge.
    const switches = [...block.matchAll(/ption\(\s*"(--[a-z-]+)",/g)].map(
      (m) => m[1]!,
    );
    expect(switches).toEqual(["--merged"]);
    const cli = under("## CLI");
    const readme = fs.readFileSync(at("../../README.md"), "utf8");
    for (const flag of flags) {
      expect(cli, flag).toContain(`\`${flag}\``);
      expect(readme, flag).toContain(`${flag} <`);
    }
    expect(cli).toContain("[--api-url <url>] [--merged]");
    expect(cli).toContain("| `--merged` | `merged: true`");
    expect(readme).toContain("`spec-gate approve-check --merged`");
    expect(fs.readFileSync(at("../../CHANGELOG.md"), "utf8")).toContain(
      "`spec-gate approve-check --merged`",
    );
    expect(readme).toContain("spec-gate approve-check <spec-dir>");
    expect(fs.readFileSync(at("../../CHANGELOG.md"), "utf8")).toContain(
      "spec-gate approve-check <spec-dir>",
    );
  });

  it("states the exit codes and where the token comes from", () => {
    const cli = under("## CLI");
    for (const phrase of [
      "| 0 | a report whose `approved` is `true` |",
      "| 1 | a report whose `approved` is not `true`",
      "| 2 | no report:",
      "Only exit 0 means approved",
      "- `--version` and `-V` anywhere on the command line",
      "a job must also require the JSON line with `approved: true` on stdout",
      "`--help` and `-h` among the arguments of the\nverb are no help request",
      "Arguments before the verb name are\nhandled by the program",
      "the exit code is 1 with an\nempty stdout",
      `environment variable \`${TOKEN_VARIABLE}\``,
      "There is no option for it",
      "Check out the head commit of the pull request, not a merge of it",
      "The check\n  never fetches",
    ]) {
      expect(cli, phrase).toContain(phrase);
    }
  });
});

describe("the approval sources", () => {
  const list = (rel: string): string[] =>
    fs
      .readdirSync(at(rel))
      .filter((name) => name.endsWith(".ts"))
      .map((name) => path.join(at(rel), name));
  const approve = list("../../src/approve");
  const host = list("../../src/host");
  const sources = [...approve, ...host];
  const named = (file: string) => path.basename(file);
  const read = (file: string) => fs.readFileSync(file, "utf8");
  /** The module of `src/approve/` behind the CLI verb: the one that makes an adapter. */
  const VERB = "verb.ts";
  /** The module of `src/host/` that talks to a host. */
  const ADAPTER = "github.ts";

  it("start no process and load nothing but their own modules and node's fs, path and crypto", () => {
    expect(sources.length).toBeGreaterThan(5);
    for (const file of sources) {
      const text = read(file);
      const imports = [...text.matchAll(/from "([^"]+)"/g)].map((m) => m[1]!);
      for (const spec of imports) {
        expect(spec, `${named(file)} imports ${spec}`).toMatch(
          /^(\.{1,2}\/|node:(fs|path|crypto)$)/,
        );
      }
      expect(text, named(file)).not.toMatch(
        /\b(fetch|require|XMLHttpRequest|WebSocket)\s*\(/,
      );
      expect(text, named(file)).not.toMatch(/\bimport\s*\(/);
    }
  });

  it("the library opens no connection: no module but the verb makes an adapter, and none but the adapter names fetch", () => {
    const library = approve.filter((file) => named(file) !== VERB);
    expect(library.map(named)).toContain("check.ts");
    expect(library.length).toBe(approve.length - 1);
    for (const file of library) {
      const text = read(file);
      // `checkApproval` and what it calls ask the adapter they are handed.
      expect(text, named(file)).not.toMatch(/createGitHubHost|github\.js/);
      expect(text, named(file)).not.toMatch(/\bfetch\b|globalThis/);
    }
    for (const file of host.filter((f) => named(f) !== ADAPTER)) {
      expect(read(file), named(file)).not.toMatch(/\bfetch\b|globalThis/);
    }
    // The adapter is where a connection is opened, through the one fetch it
    // was given or the global one; `test/host/github-source.test.ts` pins
    // that place.
    expect(host.map(named)).toContain(ADAPTER);
  });

  it("the verb opens a connection only through the adapter it makes, and reads the token from the environment it is handed", () => {
    const text = read(approve.find((file) => named(file) === VERB)!);
    expect(text).toMatch(/createHost: createGitHubHost,/);
    expect(text).not.toMatch(/\bfetch\b|globalThis|node:/);
    // No environment of its own: the caller hands one in, and the shared host
    // construction reads the timeout from it while the token of every caller
    // is read in the one place that names the variable.
    expect(text).not.toMatch(/\bprocess\b/);
    expect([...text.matchAll(/\benv\[[^\]]*\]/g)].map((m) => m[0])).toEqual([]);
    const shared = fs.readFileSync(at("../../src/cli-host.ts"), "utf8");
    expect([...shared.matchAll(/\benv\[[^\]]*\]/g)].map((m) => m[0])).toEqual([
      "env[GITHUB_TIMEOUT_ENV]",
    ]);
    const tokenSource = fs.readFileSync(
      at("../../src/token-variable.ts"),
      "utf8",
    );
    expect(
      [...tokenSource.matchAll(/\benv\[[^\]]*\]/g)].map((m) => m[0]),
    ).toEqual(["env[TOKEN_VARIABLE]"]);
    expect(shared).toContain("token-variable.js");
    // The shared construction opens no connection and touches no environment
    // of its own: the caller hands the environment in and the adapter is the
    // only place a connection is opened.
    expect(shared).not.toMatch(/\bfetch\b|globalThis|node:/);
    expect(shared).not.toMatch(/\bprocess\b/);
    expect(tokenSource).not.toMatch(/\bfetch\b|globalThis|node:/);
    expect(TOKEN_VARIABLE).toBe("GITHUB_TOKEN");
    // The token goes to the adapter and to the search of the outputs, and
    // into no text.
    expect(text).not.toMatch(/\$\{token\}/);
  });

  it("the only git arguments they write are reads: a tree, merge bases, parents, first parents, a count of commits and whether the repository is shallow", () => {
    // The merge bases and the shallow check are the lint's reads, which
    // src/approve/git.ts re-exports: their section of the lint's git module
    // is counted first, then the approval sources.
    const lintGit = read(at("../../src/lint/git/index.ts"));
    const from = lintGit.indexOf("export function mergeBases(");
    const to = lintGit.indexOf("export function changedPaths(");
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const texts = [
      lintGit.slice(from, to),
      ...sources.map((file) => fs.readFileSync(file, "utf8")),
    ];
    const calls = texts.flatMap((text) =>
      [...text.matchAll(/runGit\(\s*\w+,\s*\[([^\]]*)\]/g)].map((m) =>
        m[1]!.replace(/\s+/g, " ").trim(),
      ),
    );
    expect(calls).toHaveLength(6);
    expect(calls[0]).toMatch(
      /^"merge-base", "--all", "--end-of-options", a, b,?$/,
    );
    expect(calls[1]).toBe('"rev-parse", "--is-shallow-repository"');
    expect(calls[2]).toMatch(
      /^"rev-list", "--parents", "--max-count=1", "--end-of-options", commit,?$/,
    );
    expect(calls[3]).toBe(
      '"rev-list", "--first-parent", `--max-count=${count}`, "--end-of-options", commit,',
    );
    expect(calls[4]).toBe(
      '"rev-list", "--count", `--max-count=${cap}`, "--end-of-options", `${from}..${to}`,',
    );
    expect(calls[5]).toMatch(
      /^"ls-tree", "-r", "-z", "--full-tree", "--end-of-options", commit, "--", prefix,?$/,
    );
    // No call merges, writes a tree or starts a merge driver.
    for (const call of calls) expect(call).not.toMatch(/merge-tree|write/);
    // Every runGit call of these sources is one of the six above: none is
    // written in a form the pattern does not see.
    const written = texts.reduce(
      (n, text) => n + (text.match(/\brunGit\(/g) ?? []).length,
      0,
    );
    expect(written).toBe(6);
  });
});
