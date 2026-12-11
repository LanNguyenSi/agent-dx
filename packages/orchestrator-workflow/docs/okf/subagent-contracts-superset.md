---
type: invariant
title: Subagent Contracts and the Slicer-Superset Invariant
description: The five subagent I/O contracts, where they are duplicated, the task-slicer-superset invariant, and the misfire rule that keeps subagent output honest.
tags: [subagent-contracts, slicer-superset, misfire-rule, io-contract-duplication, read-only-roles]
timestamp: 2026-12-10T20:14:49Z
sources:
  - packages/orchestrator-workflow/assets/agents/explorer.md
  - packages/orchestrator-workflow/assets/agents/task-slicer.md
  - packages/orchestrator-workflow/assets/agents/implementer.md
  - packages/orchestrator-workflow/assets/agents/reviewer.md
  - packages/orchestrator-workflow/assets/agents/advisor.md
  - packages/orchestrator-workflow/assets/templates/00-goal.md
  - packages/orchestrator-workflow/assets/templates/02-tasks.md
  - packages/orchestrator-workflow/assets/templates/04-implementation-summary.md
  - packages/orchestrator-workflow/src/models.ts
  - packages/orchestrator-workflow/test/docs-consistency.test.ts
  - packages/orchestrator-workflow/test/acceptance-contract.test.ts
  - packages/orchestrator-workflow/test/charter.test.ts
  - packages/orchestrator-workflow/test/decision-authority.test.ts
  - packages/orchestrator-workflow/test/template-markers.test.ts
  - packages/orchestrator-workflow/CHANGELOG.md
  - packages/orchestrator-workflow/assets/skill/references/contracts.md
  - packages/orchestrator-workflow/assets/skill/references/delegation-and-tiers.md
  - packages/orchestrator-workflow/assets/skill/references/trust-and-outward.md
  - packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md
  - packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md
  - packages/orchestrator-workflow/assets/skill/references/verification-set-rules.md
  - packages/orchestrator-workflow/assets/skill/references/github-actions-replay.md
  - packages/orchestrator-workflow/assets/skill/references/run-state-and-harness.md
  - packages/orchestrator-workflow/README.md
  - packages/orchestrator-workflow/docs/verification-sets.md
---

All `path:line` pointers below are repo-root-relative from the agent-dx root.

## Five roles, two postures

The canonical role list is code, not just prose: `ROLES` at
`packages/orchestrator-workflow/src/models.ts:4#"export const ROLES: Role[] = ["` (`Role` type at `packages/orchestrator-workflow/src/models.ts:1#"export type Role ="`)
= `explorer, task-slicer, implementer, reviewer, advisor` (five since
0.21.0, four before it), narratively mirrored at
`packages/orchestrator-workflow/assets/skill/references/run-state-and-harness.md:65#"the [agentic-coding-playbook"` (`## Roles`).
The advisor role is qualitatively different from the other four: it is
escalation-only, spawned only at defined triggers rather than at a fixed
point in every run, and installed only under the `full` profile, never
`minimal` (see [install-fence-mechanics.md](install-fence-mechanics.md) for
the profile-scoping mechanics: `MINIMAL_PROFILE_ROLES`, `src/models.ts:38#"const MINIMAL_PROFILE_ROLES: ReadonlySet<Role> = new"`,
simply does not name it, the same way it never named explorer/task-slicer).

Read-only vs. writable is also a code-level set:
`READ_ONLY_ROLES = new Set(["explorer", "reviewer", "advisor"])` at
`packages/orchestrator-workflow/src/models.ts:18#"export const READ_ONLY_ROLES: ReadonlySet<Role> = new"` (advisor added
0.21.0, for the same reason as explorer/reviewer: it reads and recommends
but never edits, per the comment at `packages/orchestrator-workflow/src/models.ts:12-16#"* it reads and recommends but never edits."`). There is no matching
`WRITABLE_ROLES` constant; the writable set is derived as the complement,
exactly as `packages/orchestrator-workflow/test/docs-consistency.test.ts:289#"const writableRoles = ROLES.filter((role) =>"`
computes it: `ROLES.filter((role) => !READ_ONLY_ROLES.has(role))` →
`task-slicer, implementer`. That posture is tool-level only for
Edit/Write/NotebookEdit; Bash mutation is guarded by prompt instruction alone,
which `docs/harnesses.md` (moved from README.md) states honestly
("guarded by instruction only", "nothing technically prevents it") rather
than claiming full closure; since 0.21.0 that phrase names
`explorer, reviewer, and advisor` instead of just the first two. No test
pins that paragraph. The reviewer's own read-only rule is a safety-core rule,
pinned as sentences at the reviewer prompt only
(`packages/orchestrator-workflow/test/docs-consistency.test.ts:346#"safety core: the reviewer's read-only rule is pinned at reviewer.md"`).
Enforcement mechanics for that posture are out of this doc's lane; see
[install-fence-mechanics.md](install-fence-mechanics.md).

Where the harness supports subagent definitions, `SKILL.md` tells the
orchestrator to spawn the installed prompts under
`packages/orchestrator-workflow/assets/agents/{explorer,task-slicer,implementer,reviewer,advisor}.md`
instead of improvising role text
(`packages/orchestrator-workflow/assets/skill/references/run-state-and-harness.md:65#"the [agentic-coding-playbook"`). Per-role
default models (`DEFAULT_MODELS`,
`packages/orchestrator-workflow/src/models.ts:298-303#"as Record<Role, string>;"`) are out of this doc's
lane; see [model-preselection.md](model-preselection.md).

## Repository-bound verification sets

An implementer or reviewer briefing names a repository-bound
`verification_set` only when the repository has a resolved one; the field is optional, a
briefing names a set exactly when `verification_set.reference` is non-empty, and only a
briefing that names it carries the role-side rules, copied from the
`verification-set-rules.md` skill reference (the implementer and reviewer
prompts keep one sentence about sets, and the reviewer flags a briefing that
names a set without its rules and does not run that set; the bundle check bullet stays in both prompts
because it applies to every briefing; `packages/orchestrator-workflow/assets/skill/references/verification-set-rules.md:3#"These rules apply only to a briefing that names"`). The set identifies the checked-in set and its immutable resolved
identity; the role runs every named result in the complete set, including the
required bundle check for each configured knowledge bundle (`knowledge` in `.ai/workflow/manifest.json`; default `docs/okf/`). A missing named check
is a misfire, not a pass; skipped, waived, or inconclusive results remain
non-passing evidence. The worked `.ai/workflow/verify.json` example in `docs/verification-sets.md`
defines ordered extras around a truthful preflight JSON acquisition: that JSON
reports results, never discovered shell commands. Beyond the verification set, the implementer runs the bundle check over the whole configured bundle at the head of its delta and the identifier drift check over base..head when each is available (`packages/orchestrator-workflow/assets/agents/implementer.md:141#"Before handback, run the bundle check over each whole configured bundle"`), and every check result it claims carries a recorded verify envelope under the run directory's `evidence/` directory or the exact command plus its exit code (`packages/orchestrator-workflow/assets/agents/implementer.md:236#"every check result you claim here or in"`); the reviewer verifies those claims against the cited envelope or command plus exit code rather than the prose (`packages/orchestrator-workflow/assets/agents/reviewer.md:100#"Claimed checks: verify every check the implementer claims"`).

Naming a set by reference plus its frozen digest and repository identity, as
delegated in the briefing, is the orchestrator's approval of every argv
resolved from that frozen snapshot; a digest mismatch withdraws the approval
and is reported as a misfire
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:74#"is the orchestrator's"`).
The `verification_set` shape in the subagent input contract and both
task-slicer output copies now carries `digest`, `repository_identity`, and
`snapshot` sub-fields alongside `reference` for this reason, `snapshot`
naming the run-local path of the frozen snapshot record
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:77#"names the run-local path of the frozen snapshot"`).
That approval reaches only
the frozen snapshot: before acquisition or execution, verification-set-rules.md
and contracts.md state, in identical wording, that the role compares the frozen
snapshot's effective config and scripts and preflight executable
identity/definition at the tree the set executes in, deferring repository identity
to the path rule rather than the role's checkout; any mismatch withdraws the
approval like a digest mismatch and is reported as a misfire, and a change the
task's own diff makes to one of those components is outside the approval
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:86#"executes in; repository identity follows the path rule, not the role's checkout; any"`).
The compared values are the ones recorded in that snapshot; evidence-and-
probes.md's Verification sets section defines what counts as a script for
the comparison
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:89#"The compared values are the ones recorded in the frozen snapshot at"`). For that comparison the repository identity is the repository and its path, compared with the top level of the worktree the diff comes from rather than the checkout the role runs in, so a set frozen against another checkout withdraws the approval while a revision difference alone does not (`packages/orchestrator-workflow/assets/skill/references/contracts.md:94#"Repository identity includes the repository path (the worktree top level)"`); when the diff comes from a linked worktree, literal paths in the set are re-resolved under that worktree before freezing (`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:446#"When the diff for a repository comes from a linked worktree"`).

## Where each contract lives, and what keeps the copies equal

Every role's output contract is written twice: once in `SKILL.md`'s own
fenced yaml block (the orchestrator's reference copy), once in the role's
installed prompt, in its "Return exactly this structure" block (field notes follow).
There is one acceptance contract: `acceptance_criteria` is a list of strings
in the input and in each slicer task, and the implementer's return carries no
baseline or evidence-reference field. Contract sites: for the original
mutation-probe requirement, see Mutation probes requirement (0.16.0) below.

The reviewer’s recommendation remains input to, rather than a substitute for,
orchestrator acceptance. Its prompt states that neither that recommendation
nor the orchestrator can authorize a critical waiver; only an operator can
(`packages/orchestrator-workflow/assets/agents/reviewer.md:115#"A reviewer recommendation is not orchestrator acceptance"`). The generated
Claude Code, Codex, and opencode reviewer variants all derive from this same
asset body; `decision-authority.test.ts` pins that sentence in the reviewer
prompt, and `rendered-variants.test.ts` checks that every installed reviewer
tier carries the asset body. The rule preserves the existing requirement that every change
receives review judgment, including the orchestrator's self-review of a
trivial change.

- Explorer: `packages/orchestrator-workflow/assets/skill/references/contracts.md:1#"## Explorer output contract"`
  (`## Explorer output contract`) vs.
  `packages/orchestrator-workflow/assets/agents/explorer.md:54-76#"recommendation:"`.
- Implementer: `packages/orchestrator-workflow/assets/skill/references/contracts.md:133#"## Implementer output contract"`
  vs. `packages/orchestrator-workflow/assets/agents/implementer.md:185#"role: implementer"`.
  Both copies gained a `mutation_probes` field in 0.16.0; see
  [Mutation probes requirement](#mutation-probes-requirement-0160) below.
  Both copies also gained a `commits` field; see
  [Commits field](#commits-field) below.
- Reviewer: `packages/orchestrator-workflow/assets/skill/references/contracts.md:235#"## Reviewer output contract"`
  vs. `packages/orchestrator-workflow/assets/agents/reviewer.md:224#"role: reviewer"`. Both
  copies gained a `reproduction` field in 0.14.0; see
  [Reproduction requirement](#reproduction-requirement-0140) below. Both
  also gained a per-finding `recurrence` field; see
  [Recurrence field](#recurrence-field) below.
- Task-slicer:
  `packages/orchestrator-workflow/assets/skill/references/contracts.md:337#"## Task slicer output contract"`
  (`## Task slicer output contract`) vs.
  `packages/orchestrator-workflow/assets/agents/task-slicer.md:85#"role: task_slicer"`.
- Advisor (since 0.21.0):
  `packages/orchestrator-workflow/assets/skill/references/contracts.md:439#"would_change_recommendation_if:"`
  (`## Advisor output contract`) vs.
  `packages/orchestrator-workflow/assets/agents/advisor.md:58-76#"open_questions:"`. Direct
  read confirms the two blocks are field-identical (since review round 1,
  `escalation_necessary: warranted | unwarranted`, corrected from a bare
  `yes | no` YAML-1.1-boolean-synonym enum, M4); like the explorer pair,
  this pair has a dedicated automated byte-for-byte drift guard, added in
  review round 1 (M2); see below.
- Subagent input contract (the shape the orchestrator sends when delegating,
  not a role's own output) lives only in
  `packages/orchestrator-workflow/assets/skill/references/contracts.md:28#"## Subagent input contract"`; there is no
  installed-prompt counterpart because it is what the orchestrator constructs,
  not what a subagent returns. Its `role:` enum
  (`role: advisor | explorer | implementer | reviewer | task_slicer`) is the
  one place the advisor's role name itself was added to this contract, since
  the orchestrator input contract does not need an advisor-specific field:
  every field it lists (`goal`, `context`, `constraints`,
  `acceptance_criteria`, `allowed_changes`, `forbidden_changes`,
  `expected_output`) applies to an advisor spawn the same way it applies to
  the other four roles.

Direct read on this branch confirms all five output-contract pairs are
field-identical prose. All five pairs carry a dedicated automated
drift guard that extracts the yaml block from both raw files and asserts
equality: the task-slicer/subagent-input relationship has the
equality-and-superset test suite documented below; the reviewer pair has a
byte-for-byte `reproduction` field equality test
(`packages/orchestrator-workflow/test/docs-consistency.test.ts:765#"the reproduction field is byte-for-byte identical"`); the
implementer pair a byte-for-byte `mutation_probes` field equality test
(`packages/orchestrator-workflow/test/docs-consistency.test.ts:798#"both implementer output contracts carry an identical mutation_probes field"`),
reinforced by an exact-sub-field-name pin at the producing prompt only
(`test/docs-consistency.test.ts:827#"expect(implementerMd).toContain(field);"`) that catches a mutant the plain
equality test cannot: renaming a sub-field identically in both copies still
passes the equality check (it only proves the two copies match each other),
but fails the exact-name pin; and the advisor pair a block equality test
(`test/docs-consistency.test.ts:1386#"expect(skillBlock).toBe(advisorBlock);"`),
next to a pin that `SKILL.md` carries the Advisor output contract block with
the `escalation_necessary: warranted | unwarranted` enum; and the explorer
pair a block equality test between `explorer.md` and `contracts.md`
(`test/docs-consistency.test.ts:1412#"expect(explorerBlock).toBe(contractsBlock);"`),
next to an exact top-level field list, a nested field list for
`relevant_terrain` and `solution_options`, and the `status` and `risk` enums
in the same `describe` block. The sentences that describe the advisor's escalation policy in
`delegation-and-tiers.md` carry no sentence pin.

## The core invariant: slicer output is a lossless superset of the subagent input contract

The subagent input and each task-slicer output carry the same
`acceptance_criteria` list of plain strings, and a task's copied criteria are
the delegated contract rather than a detached checklist. The implementer
receives them 1:1. The earlier `acceptance-baseline/v1` contract (a nested
baseline identity, structured criterion records, and an implementer
`criterion_evidence` index) is retired; 0.45.x was the last release that
supports it, and `test/acceptance-contract.test.ts` pins that no prompt,
reference or template carries its field names again. Both implementer output
blocks carry the plain return fields, and a claimed check result in
`tests.executed` or `summary` cites a recorded verify envelope or the exact
command plus its exit code.

Every field the subagent input contract requires must have a same-named
counterpart in the task-slicer's per-task output, so the orchestrator copies
task fields 1:1 into the implementer contract at delegation time instead of
inventing values. This was not always true:
`packages/orchestrator-workflow/CHANGELOG.md:#[0.10.0]` (0.10.0) records that the
slicer contract previously omitted `constraints`, `allowed_changes`,
`forbidden_changes` even though the implementer input contract already
required them, forcing the orchestrator to fabricate that content when
delegating.

Current per-task slicer shape
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:337#"## Task slicer output contract"`): `id, title,
goal, acceptance_criteria, relevant_files, relevant_docs,
constraints, suggested_tests, allowed_changes, forbidden_changes, dependencies,
verification_set, risk`, in that order. The subagent input contract
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:28#"## Subagent input contract"`) requires
`role, task_id, goal, acceptance_criteria,
context.relevant_files, context.relevant_docs, verification_set, constraints, allowed_changes,
forbidden_changes, expected_output.format`, plus the top-level `runbooks` list (the runbooks the orchestrator selected for that task, on implementer and reviewer briefings only), which the orchestrator sets at delegation and the slicer does not carry. The matching return fields are the implementer's `runbooks_consulted` record (path, steps followed, each deviation with a reason, between `class_closure` and `risks`) and the reviewer's `runbook_notes` list (after `withdrawn`); a deviation from an `authority: operator` runbook is a finding by its consequence, one from an `authority: data` runbook is a note unless it is independently a defect, and a listed runbook the implementer's return does not account for is a low finding. A diff that adds a runbook to a configured bundle, or changes the frontmatter or checklist of a runbook in one, does not take effect in the run, and neither does a diff to a pin or an operator-curated declaration: the reviewer reports it as a finding by its consequence when it touches a pin, a curated declaration, or an operator runbook, and as a `runbook_notes` entry otherwise. A reviewer briefing also names the operator-curated bundle dirs and the pinned runbook paths read at the run base in its `constraints` (`packages/orchestrator-workflow/assets/skill/references/contracts.md:104-105#"the operator-curated bundle dirs and the pinned runbook paths"`), which is how the reviewer tells whether a diff touches an operator runbook; the orchestrator records each note in `05-review-findings.md` (Residual Risks) and `06-handoff.md` (Known Risks), and in run mode `single` the consultation record lives in `04-implementation-summary.md`'s `## Runbooks Consulted` section. `validate-review-report` requires `runbook_notes` and says an empty list is fine (`array (may be empty)`), so a return from an older reviewer prompt fails validation until the agent files are re-installed. The slicer also supplies planning
fields such as title, suggested tests, dependencies and risk. Under the copy
rule at `packages/orchestrator-workflow/assets/skill/references/contracts.md:378#"subagent input contract when delegating implementation, rather than inventing"`, the
orchestrator copies goal, acceptance criteria, relevant files/docs and all
scope constraints 1:1 into the input, and the criteria stay the original
strings. This invariant is scoped to the task-slicer and
implementer contracts specifically; the advisor's escalation-only output
contract (added 0.21.0) is not part of this superset relationship, since an
advisor spawn is never assembled from a task-slicer's per-task output the
way an implementer spawn is.

The Slice tasks guidance requires the brief to enumerate every file and doc
site that references an identifier, config value, build context, or documented
command the task will change, including a brief annotation for a referenced
site outside the edit set. It uses the existing `relevant_files` and
`relevant_docs` lists rather than adding a duplicate schema field
(`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:53#"task will not edit."`;
`packages/orchestrator-workflow/assets/agents/task-slicer.md:46#"will not edit."`).
That guidance carries no sentence pin.

The check derives the *required* field set from
the live subagent-input yaml block itself rather than hardcoding it
(`test/docs-consistency.test.ts:671#"^ {4}${field}:"`): it regex-extracts top-level fields
across the whole input, including scope fields after `context`, plus only
immediate `context.*` children; it subtracts the explicit envelope (`role,
task_id, context, expected_output`) and the orchestrator-set fields (the `orchestratorSetFields` constant, which holds `runbooks`), and asserts every remaining name
appears in the slicer output block, so a field added to the subagent input
contract later cannot silently go undocumented in the slicer output; the test
fails instead. Supporting checks in the same suite: both slicer-output copies
(`SKILL.md` and `task-slicer.md`) carry the same fields in the same order
(`test/docs-consistency.test.ts:685#"expect(slicerFields).toEqual(skillFields);"`); the original field order
(`id, title, goal, relevant_files, ... dependencies, risk`) survives around
the newer fields (`test/docs-consistency.test.ts:712#"cursor = idx;"`); `02-tasks.md`'s
sections retain the existing scope fields and an `Acceptance Criteria`
checklist (`test/docs-consistency.test.ts:738#"cursor = idx;"`); and `task-slicer.md` frames
`allowed_changes`/`forbidden_changes` as scope boundaries for the
implementer, not implementation instructions (prompt text at
`packages/orchestrator-workflow/assets/agents/task-slicer.md:29#"and must not touch — not implementation instructions."`;
no sentence pin).

The focused acceptance-contract tests identify the input, slicer and producer
fences by name and nesting, independently assert the mandatory fields of each
(deleted-field variants exercise the structural assertions), and compare the
mirrored blocks. A scan of every shipped Markdown asset asserts the retired
contract's vocabulary is absent. Installer tests seed old run files, invoke
`runInit` and compare the seeded bytes unchanged, separately from the
prompt-applicability checks. Generated role blocks are inspected in every
supported harness/tier; Codex bodies are decoded from TOML before assertions.

## Subagent misfire rule (0.11.0, evidence relocated 0.24.0)

`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:20#"context supplied with it. Treat a misfire as a failed spawn: resume or"` (`## Subagent
misfire rule`): a subagent return is a misfire, not evidence, when it fails
to parse against its role's output contract. Two detection signals:

1. Contract-parse failure: the output does not parse against the role's
   contract (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:7#"against its role's output contract, including an"`). Since a same-day R2 fix-round on 0.16.0
   this signal names an explicit example: an implementer return that omits
   the `mutation_probes` field even though the task assignment named
   mutation probes to run, or that omits the `commits` field even though the
   task assignment asked for a commit (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:10#"task assignment asked for a commit, or that omits"`);
   see [Commits field](#commits-field) below for the field itself.
2. Near-instant return with no tool activity (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:17#"with no tool activity, treat that as a misfire signal rather than"`). This is a
   signal, not proof: a legitimately tool-free return (e.g. a slicer
   answering entirely from context already supplied) is not automatically a
   misfire. It is accepted only if it is contract-valid *and* the assignment
   was answerable from the context supplied with it (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:20#"with it. Treat a misfire as a failed spawn: resume or"`).

Response: treat a misfire as a failed spawn: resume or respawn the
subagent; never fold the non-contract output into run state or count it as a
completed step (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:23#"completed step. For the near-instant, no-tool-activity"`). Since 0.18.0, for the near-instant,
no-tool-activity signal specifically, the rule states a concrete preference
rather than leaving the resume-or-respawn choice open: prefer resume over a
fresh respawn, sending the same subagent a message that explicitly repeats
the original assignment rather than a generic retry, since resume keeps the
subagent's prior turn in context while a fresh spawn starts cold
(`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:26#"since resume keeps the subagent's prior turn in context"`); fall back to a fresh respawn only if the resume
attempt itself misfires the same way (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:31#"the resume attempt itself misfires the same way. This"`). Every incident of
this exact signal whose outcome was recorded has resolved on the first
resume attempt (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:30#"resolved on the first resume attempt; fall back to a"`); a same-day review-fix round (0.18.0)
bound this claim to the recorded count after finding the original wording
asserted a universal resolve rate the record did not support (see
Motivation below). The preference is scoped away from a second,
structurally different misfire class measured separately: a mid-run
watchdog stall did not resolve on resume and needed a fresh, explicitly
constrained respawn instead (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:36#"watchdog stall as outside this preference. Record every"`). Record every misfire in
`03-decisions.md` (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:37#"This matters most for review: a misfired review is not a"`). Review-gate consequence, stated
explicitly: a misfired review is not a review and never satisfies the review
gate, since review is never skipped (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:38#"review and never satisfies the review gate, since"`). Review-gate
severities and waiver mechanics themselves are out of this doc's lane; see
[review-gate-and-waivers.md](review-gate-and-waivers.md).

0.24.0 (placement rule) removed two point-in-time observations from this
rule's prose without changing its mechanics or its detection signals,
response, or exceptions: the incident tally (`(four so far)`) behind the
"has resolved on the first resume attempt" claim, and the whole
reviewer/model-correlation passage that used to follow it ("So far this
signal has only been observed for the reviewer role ...", including the
0.21.0 clause naming the advisor's shared default model and the pointer to
the per-role model preferences). Both were evidence, not rule text, so they
moved to `packages/orchestrator-workflow/CHANGELOG.md`'s `[0.24.0]` entry
(Evidence note) as the durable record: which roles the signal has been
observed for, the recorded incident count, and the separate watchdog-stall
incident's outcome. The watchdog-stall exception itself was reworded the
same way, dropping "in the one measured incident of that class, it stalled
a second time" down to just the outcome (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:35#"explicitly constrained respawn produced a"`), since the
incident count is now evidence rather than rule text too. `packages/orchestrator-workflow/assets/skill/references/run-state-and-harness.md:134#"gate's documentation (grounding-mcp) for the full"`
(the run-state paragraph, out of this section but touched by the same
placement pass) similarly drops a pinned `grounding-mcp 0.6.0` version
number in favor of "the consuming gate's documentation (grounding-mcp)".

Motivation, `packages/orchestrator-workflow/CHANGELOG.md:#[0.11.0]` (0.11.0): a
live incident where a reviewer subagent spawn returned in 5 seconds with 0
tool uses, handing back harness hook-boilerplate instead of the reviewer
output contract; a resume of the same spawn produced a correct full review.
Before 0.11.0 the kit said nothing about malformed returns, leaving room to
silently accept a non-review as a passed review gate. 0.18.0's
resume-over-respawn extension has its own motivation
(`packages/orchestrator-workflow/CHANGELOG.md:#[0.18.0]#"Concrete resume-over-respawn workaround"`, agent-tasks task
a932b12a): two further sessions (2026-07-19, 2026-07-20) reproduced the
identical signal; the 2026-07-19 session's resume outcome was never
recorded, which is exactly the gap this fix-round's claim-binding closes.
0.24.0's own CHANGELOG entry carries the incident tally and the
reviewer/model correlation as a standing evidence note now that neither
lives in kit prose.

No test pins this rule's sentences (the section heading, the two detection
signals, the response, the resume-over-respawn preference and its scope, the
`03-decisions.md` record, and the review-gate consequence). They are
reference prose covered by the behaviour eval set and by review; the contract
fields whose omission the first signal names stay pinned at the implementer
prompt (see [Mutation probes requirement](#mutation-probes-requirement-0160)
and [Commits field](#commits-field) below).

## Reproduction requirement (0.14.0)

`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:272-273#"only claims that could vary run to run trigger it."` (detailed workflow,
immediately after the placeholder-row rule): when acceptance rests on
empirical or probabilistic evidence (flake rates, benchmarks, "n runs
green", performance/timing numbers), the reviewer must independently
reproduce it (its own runs or measurements, not a re-read of the
implementer's log) and record method, sample size, and result against the
implementer's claim. The trigger is deliberately narrow: a single
deterministic check (one test run, `tsc`, lint) does not qualify. The GitHub
Actions run-step shell replay, whose rules reach a briefing only for a diff that touches workflow or action files (see CHANGELOG's
`[0.30.0]` entry for the replay itself), is a second, explicitly non-probabilistic trigger for the
same field: `sample_size: not_applicable` is allowed when the replay itself has
no meaningful sample size
(`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:275#"second, explicitly non-probabilistic trigger for the same field, with"`;
`packages/orchestrator-workflow/assets/agents/reviewer.md:271#"non-probabilistic trigger for the same field: report it here too"`). The
installed `packages/orchestrator-workflow/assets/agents/reviewer.md:171#"lint) do not trigger this."`
prompt keeps the trigger in its `reproduction` field note and the replay rules in the `github-actions-replay.md` skill reference. Both output
contracts gained a matching `reproduction` field
(`method, sample_size, result, matches_implementer_claim`,
`packages/orchestrator-workflow/assets/skill/references/contracts.md:264#"matches_implementer_claim: matched | mismatched |"` and `reviewer.md:238#"residual_risks:"`); `matches_implementer_claim`
accepts `not_applicable` for reviews where the narrow trigger never fires, so
a reviewer is not forced to fabricate a reproduction record for a
deterministic-only change.

Motivation, `packages/orchestrator-workflow/CHANGELOG.md:#[0.14.0]` (0.14.0): the
agent-dx run `2026-07-18-harness-subprocess-test-deflake` accepted an
implementer's "8/8 green" flake-rate claim on a `maxWorkers` cap fix, then
the reviewer independently reran the suite and found 2/6 red on an
independent 6-run sample (flake rate ~1/3, matching the pre-fix baseline):
nothing in the prior contract had required that rerun, so the first pass
would have accepted the implementer's number as reported. This clause is a
docs/prompt-only change: no runtime code in this package depends on the new
field.

## Mutation probes requirement (0.16.0)

Shipped in 0.16.0 and hardened the same day in an R2 fix-round after review
caught two gaps (see Motivation below).
`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:75#"for real, observe the named test fail, restore, re-verify). Hold the"` (detailed workflow step 6, added
in the R2 pass): when a task's acceptance rests on a test that must fail
without the change, the orchestrator names the mutation probes to run in the
task assignment; the implementer reports each one in the output contract's
`mutation_probes` field (apply the mutant for real, observe the named test
fail, restore, re-verify). Step 6 also carries a short
orchestrator-checkable reference to the installed implementer prompt's
claim-only-what-was-measured rule (`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:77#"not backed by a check it actually ran as"`): treat a verification
claim in the implementer's report as unverified unless it is backed by a
check the implementer actually ran. Before this R2 pass step 6 said nothing
about naming probes at all: the field's only trigger lived in the misfire
rule's prose, mirroring the gap the 0.14.0 reproduction trigger closed for
step 7 in the log entry above, but left open here until this pass.

Both output-contract copies carry the field (`mutant, verified_applied_via,
result, restored_verified`, `packages/orchestrator-workflow/assets/skill/references/contracts.md:160#"restored_verified:"` and `implementer.md:208#"restored_verified:"`)
at 0.16.0 (later grown to eleven sub-fields; see Mutation probe definition
fields and expectation split below).
The installed prompt's matching `mutation_probes` field note
(`implementer.md:260#"When the assignment names no mutation probes, return"`) states the not-applicable signal added in the
R2 pass: when the assignment named no probes, the implementer returns
`mutation_probes: []` rather than omitting the field, so "none asked for" is
distinguishable from "asked for and not reported": before this pass an
implementer never given probes and one that silently dropped them returned
the identical placeholder block. An output missing the field when probes
*were* named is a misfire (see Subagent misfire rule above), worded
identically in both copies since the R2 pass as "treated as a misfire, not
evidence" (the installed prompt alone previously said "incomplete").

The contract, not the prose around it, is pinned in `docs-consistency.test.ts`.
The omission-is-a-misfire sentence is pinned at the installed implementer
prompt only
(`packages/orchestrator-workflow/test/docs-consistency.test.ts:794#"an output missing that field when probes were named is treated as a misfire, not evidence"`),
next to a byte-for-byte cross-copy equality check on the field block
(`packages/orchestrator-workflow/test/docs-consistency.test.ts:798#"both implementer output contracts carry an identical mutation_probes field"`),
the `mutation_probes: []` clause
(`test/docs-consistency.test.ts:819#"the implementer prompt carries the not-applicable mutation_probes"`),
the rule that `reason` is required when `result` is `not_applicable` and that a killed item carries the build-detection reason unchanged
(`test/docs-consistency.test.ts:862#"is required when result is not_applicable, and on a killed item"`), and an exact-string pin of the
field block at the implementer prompt only
(`test/docs-consistency.test.ts:827#"expect(implementerMd).toContain(field);"`), that catches a rename applied identically to both copies -- a mutant
the cross-copy equality check cannot catch on its own, since it only
proves the two copies match each other, not that either still uses the
pinned sub-field names. Step 6's naming sentence, the
claim-only-what-was-measured rule, and the misfire-rule sentence in `SKILL.md`
carry no sentence pin.

Motivation, `packages/orchestrator-workflow/CHANGELOG.md:#[0.16.0]` (0.16.0 plus
its same-day R2 follow-up, agent-tasks task 16637a96): a 16-round dogfood
where two implementer rounds dropped briefed-as-mandatory mutation probes
from their return entirely; review of the resulting change then found the
shipped contract had no trigger the kit itself ever produced and no
not-applicable signal, both closed in the R2 pass documented here.

## Fix-round mutation probe replay

Added after 0.29.0, tightened in review round 2: on any round after the
task's first (the trigger names the condition directly, not an ordinal,
since "the first fix round" and "the first review round" read
differently), the orchestrator's briefing also names every mutation probe
named in an earlier round of this task, sourced from the run's
`04-implementation-summary.md` (on the task's first round there are none
to name), and the implementer replays each one, not only the round's new
probes, before the next reviewer spawn
(`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:96#"spawn. Record meaningful decisions in"`,
step 6). The installed prompt carries the same rule as its own bullet
(`packages/orchestrator-workflow/assets/agents/implementer.md:54#"On any round after the task's first, the assignment names every mutation"`).
A replayed probe whose mutant now survives or can no longer be applied was,
at this point, the regression signal: both copies said so and required it
resolved before the next reviewer spawn, not merely reported. Tightened by
task 06330af2 (see Mutation probe definition fields and expectation split
below): once a routine negative-control probe could legitimately report
`result: survived`, `result` alone stopped being sufficient -- today both
copies instead key the regression signal off `expectation`
(`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:91#"A replayed probe whose"`
and
`packages/orchestrator-workflow/assets/agents/implementer.md:58#"replayed probe whose"`).

Both output-contract copies gained a fifth `mutation_probes` sub-field,
`replayed: false | true` (new probe: `false`; a prior round's probe
replayed this round: `true`), added identically
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:161#"replayed: false | true"`
and
`packages/orchestrator-workflow/assets/agents/implementer.md:209#"replayed: false | true"`),
the same byte-for-byte-block rigor already applied to the `mutation_probes`
and `commits` fields above. Step 7 no longer grants the reviewer a
skip permission directly (the reviewer never reads SKILL.md, so that
permission had no delivery path); instead the orchestrator's reviewer
briefing names the replayed probes the implementer reports as killed. At
this point that meant naming them together with their `mutant` and
`verified_applied_via` values; task 06330af2 (see Mutation probe
definition fields and expectation split below) tightened this to their
mutant definition (`file`, `anchor`, `before`, `after`) and
`verified_applied_via` value, not merely their id, since an id alone
cannot be skipped by this rule. Either way the reviewer may then skip
re-running the ones so named, without changing the reviewer output
contract itself
(`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:292#"implementer reports as killed together with their mutant definition"`);
`assets/agents/reviewer.md` itself is untouched by this change.

The replay rule's sentences (step 6's instruction, the regression-signal
consequence, the implementer prompt's matching rules, and the step 7
reviewer-briefing sentence) carry no sentence pin. The contract does: the
`replayed` sub-field belongs to the exact-string field block pinned at the
implementer prompt and to the byte-for-byte cross-copy equality check on the
`mutation_probes` block
(`test/docs-consistency.test.ts:826#"replayed: false | true"`); a negative pin
scoped to `reviewer.md`'s output-contract yaml block checks that it gains no
`replayed` field, sliced from the output-contract heading rather than the
first yaml fence in the file so an earlier decoy fence cannot be mistaken for
it
(`test/docs-consistency.test.ts:3418#"outputContractBlock).not.toContain"`); and a further pin
locks the eleven `mutation_probes` sub-fields to their fixed order in both
copies (grown from five at this rule's own introduction to ten, then to
eleven, under task 06330af2, see Mutation probe definition fields and
expectation split below)
(`test/docs-consistency.test.ts:3421#"both copies' mutation_probes block has exactly the eleven sub-fields in a fixed order"`).

Narrow rounds scope the replay to the delta. A fix round limited to named
findings of the last review still gets every earlier probe named by its
definition, but its implementer replays a probe only when the round's delta
touches the mutant file, the test file that killed it, a file importing or
imported by either, a file either one reads at run time, or a fixture,
configuration, or build step they share, and always in doubt or when the
killing test file is not recorded
(`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:155#"is not recorded is replayed."`).
No contract field holds the killing test file: it is the file or files of
the failing tests that the runner's verdict, the return's `tests.executed`
entry, or the probe's plan or result reference names, the orchestrator
records the artifact naming them as the probe's result reference in the
Optional Probe Plan and Result Index of `04-implementation-summary.md` (the
Mutation Probes table has no cell for it and gains none), and the narrow
briefing names them beside each earlier probe's definition
(`review-and-recovery.md:162#"The killing test file of a probe is the file or files of the failing tests the"`).
A probe left out this way is reported as `not_applicable` with `replayed:
true` and the reason `outside the round's delta`, which is a skipped replay
and not a regression; the orchestrator compares the skipped probes with the
returned diff, records them in `03-decisions.md`, and names them as skipped
in the reviewer briefing
(`review-and-recovery.md:173#"that is a skipped replay, not a regression."`).
The output contract gained no field for this: a skipped replay reuses
`result: not_applicable`, `reason`, and `replayed`. Step 6 and step 7 point
to that section instead of restating it
(`evidence-and-probes.md:91#"A narrow round is briefed as the Narrow rounds section of"`),
and the installed prompt carries the scope at the end of its replay bullet
(`packages/orchestrator-workflow/assets/agents/implementer.md:61#"replay only the earlier probes their"`),
where, as in the section, a narrow assignment without a replay-scope line
means a replay of every earlier probe
(`implementer.md:64#"A narrow assignment without a replay-scope line means: replay every"`).
A round that is not narrow keeps the full replay, and the reviewer's replay
in run mode `single` is unchanged. A time budget in a briefing's
`constraints` is a checkpoint, at which the implementer returns `status:
partial`
(`implementer.md:66#"set a time budget, it is a checkpoint"`);
the gate side of it is in
[review-gate-and-waivers.md](review-gate-and-waivers.md#narrow-rounds-and-the-time-budget-checkpoint).

Motivation: `lava-ice-logs/2026-09-05/ow-kit-effort-analysis.md` section
7(ii) found fix-round regressions from a prior round's own fix that a
mechanical replay of every earlier round's mutation probes, run before
the next reviewer spawn, would have caught without spending a reviewer
round on it; see `packages/orchestrator-workflow/CHANGELOG.md`'s
`[0.30.0]` entry for the pointer.

## Recurrence field

The reviewer output contract gained a per-finding `recurrence: new |
repeated` field, added to both copies identically
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:253#"recurrence: new | repeated"` and
`packages/orchestrator-workflow/assets/agents/reviewer.md:233#"recurrence: new | repeated"`, same field, same
line-relative position inside the findings item in both). It classifies
each finding against earlier review rounds on the same task: `new` for a
defect class not previously found there, `repeated` for one that already
appeared; on a task's first round every finding is `new` by definition
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:317#"Review-round escalation budget's trigger."`). The
installed `reviewer.md:259#"whenever the defect class matches an earlier round's finding"`
prompt instructs the classification directly (`new` on a first round,
`repeated` on a later one when the defect class matches); the round number
reaches it from the orchestrator's briefing (a step 7 addition,
`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:289#"Review-round escalation budget's trigger (see below) without re-deriving it"`).
This field feeds the review-round escalation budget's trigger; full
treatment of that budget (the second-halt-or-third-round trigger, the
three named escalations, the `03-decisions.md` marker) is out of this
doc's lane; see
[review-gate-and-waivers.md](review-gate-and-waivers.md#review-round-escalation-budget).
No dedicated byte-for-byte drift guard existed for the findings block
before this change (unlike the `reproduction` and `mutation_probes`
fields above); one now does, extracting the `findings:` block from both
raw files the same way.

## Mutation probe definition fields and expectation split

Task 06330af2 grew both `mutation_probes` output-contract copies from the
five sub-fields they carried at the fix-round replay rule's own
introduction (`mutant, verified_applied_via, result, restored_verified,
replayed`, see above) to ten, then, in this same task's review round 3,
to eleven. `file` and `anchor` (a line number or a unique surrounding
string) locate the mutant; `before` and `after` are the exact text
swapped there
(`packages/orchestrator-workflow/assets/agents/implementer.md:246#"are the exact text swapped there"`), so a later
round can mechanically reapply the same edit instead of only reading a
prose description.
`expectation: met | violated | not_applicable` records whether a measured
`result` (`killed` or `survived`) matched what the probe was expected to
do; it is `not_applicable` otherwise, for example when the mutant could
not be applied and no `result` was measured at all
(`implementer.md:253#"needs a measured"`).
A routine negative-control probe reports `result: survived, expectation:
met`, which is not a regression.

Review round 3 added the eleventh sub-field, `reason`: free text,
required when `result` is `not_applicable`; on a `killed` item it carries the
probe runner's build-detection reason pasted unchanged when the runner printed
one, and in every other case it is empty
(`implementer.md:255#"text, required when"`).
Before this round the two `not_applicable` verdicts were distinguished
only by prose parenthetical, with no field a misfire check could look
for. `reason` carries one of two canonical strings, both named in the
prompt's fix-round replay bullet, that distinguish a
non-regression from a regression: `no definition recorded` (a
prior-round probe recorded with only an id, no definition to reapply,
not itself a regression) and `target text no longer present` (a replayed
probe whose mutant can no longer be applied, the regression signal)
(`implementer.md:57-59#"be applied (reason:"`).

By-definition replay and reviewer-skip rules (the rules themselves live
in [Fix-round mutation probe replay](#fix-round-mutation-probe-replay)
above; this is only the field-shape half of that story): the fix-round
replay rule names a prior round's probe to replay by its mutant
definition (`file`, `anchor`, `before`, `after`), not merely by its id,
since an id alone cannot be reapplied. Step 7's reviewer-briefing skip
permission was tightened the same way in this task: it names the
replayed-and-killed probes by their mutant definition and
`verified_applied_via` value rather than only their id, since an id
alone cannot be skipped by this rule either
(`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:291#"the orchestrator's reviewer briefing names the replayed probes the"`). Run mode `single` inverts this permission: the orchestrator is then the author of the probes, so the same step defines once what a named probe is (its full definition or a resolved immutable plan-and-result reference, never an id alone), requires the reviewer to replay every named orchestrator probe, and to report, in the existing `reproduction` field, whether each replayed verdict matches the recorded one, a mismatch also setting `matches_implementer_claim: mismatched` (packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:298#"the reviewer's permission to skip re-running does not apply"). The reviewer prompt carries the duty in its own words, because a reviewer runs without the skill, applies it under any `review_method` (its `normal` row lists the replay among the obligations no method suspends), and keeps it inert unless the briefing names the mode (packages/orchestrator-workflow/assets/agents/reviewer.md:206#"When the briefing names run mode"); `contracts.md` only points to the step and adds no output field (packages/orchestrator-workflow/assets/skill/references/contracts.md:327#"no output field is added for it"). No test pins the duty's wording; the reviewer's rule that a mutant is applied only through the probe runner belongs to its read-only rule, which is pinned at the reviewer prompt only, and `rendered-variants.test.ts` checks every rendered reviewer variant against the asset body.

The pins that hold them: an exact sub-field-name pin at the implementer
prompt, independent of the byte-for-byte cross-copy equality check
(`packages/orchestrator-workflow/test/docs-consistency.test.ts:827#"expect(implementerMd).toContain(field);"`),
a dedicated pin on the `reason` requiredness rule
(`test/docs-consistency.test.ts:862#"is required when result is not_applicable, and on a killed item"`),
a fixed-order pin locking all eleven sub-fields to their exact order in
both copies
(`test/docs-consistency.test.ts:3421#"both copies' mutation_probes block has exactly the eleven sub-fields in a fixed order"`),
and a template agreement pin that derives the
`04-implementation-summary.md` Mutation Probes table's columns and the
`mutation_probes` contract's sub-field list programmatically and asserts
they agree, so the new `reason` column and sub-field cannot drift apart
(`packages/orchestrator-workflow/test/template-markers.test.ts:419#"the template's Mutation Probes columns and the mutation_probes contract's sub-field list agree"`).

## Class closure field

A fix round used to close only the reported instance of a defect class,
not the class itself, so the next review round routinely found the same
class recurring at a different site (see CHANGELOG's entry for this rule
for the batch counts). On any round after a task's first, the installed
implementer prompt requires enumerating the defect's class before
returning: search for the pattern the finding's fix addresses and list
every hit, or state a source-level closure and say why in `summary`
(`packages/orchestrator-workflow/assets/agents/implementer.md:73#"On any round after the task's first that fixes a review finding"`).
The result is reported in the implementer output contract's
`class_closure` field, added to both copies identically
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:162#"class_closure:"`
and `packages/orchestrator-workflow/assets/agents/implementer.md:210#"class_closure:"`,
byte-identical block, sitting after `mutation_probes` and before `risks`
in both, the same rigor already applied to `mutation_probes` and
`commits` above): `kind: enumerated | source | not_applicable`
(`not_applicable` only on the task's first round, when there is no review
finding yet to fix), the search `command` that produced the hit list
(empty when `kind` is not `enumerated`), the `sites` list of every hit
found (empty when `kind` is not `enumerated`), and `closed: true | false`,
`true` when every found site is fixed this round, `false` when one is
not, with the unclosed site named in `risks`
(`packages/orchestrator-workflow/assets/agents/implementer.md:272#"when every site found is fixed this round"`).
The round also runs one mutation probe per review finding it fixed, in
addition to any probe the assignment names
(`implementer.md:76#"Run one mutation probe per"`).

An output missing the field on any round after the task's first is a
misfire (see
[Subagent misfire rule](#subagent-misfire-rule-0110-evidence-relocated-0240)
above), named in the misfire rule the same way it already names
`mutation_probes` and `commits`
(`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:10#"asked for a commit, or that omits the"`).

The reviewer prompt carries an independent, matching obligation for round
N+1: run its own class-enumeration search rather than trust the
implementer's report, and compare its own hits against the implementer's
`class_closure`; a site the implementer's report omits is itself a
finding, classified under the ordinary severity gate by the underlying
defect's own severity rather than a fixed floor
(`packages/orchestrator-workflow/assets/agents/reviewer.md:94#"an omitted site is a finding, classified"`).
In run mode `single`, where there is no separate implementer report, the
reviewer compares its search against the Class Closure row of
`04-implementation-summary.md` instead
(`reviewer.md:93#"the Class Closure row"`).
Class match, not site match, decides `recurrence: repeated`: the reviewer
sets it whenever a finding's defect class matches an earlier round's
finding, even at a site the earlier round never touched
(`reviewer.md:259-260#"new site."`).

Step 8 of the detailed workflow halts at the first `recurrence: repeated`
finding whose class a previous round's fix already addressed and whose
`introduced_by_delta` is `yes` or `unknown`, before any further implementer
spawn, and names split or redesign in `03-decisions.md`
(`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:344#"Halt at the first"`);
the Round-2 halt rule's own cross-reference to step 8 states the identical
scope
(`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:84#"Step 8 of the detailed workflow states the operational"`),
no test pins either site's wording.
Full treatment of the Round-2 halt rule and the escalation budget it
feeds is out of this doc's lane; see
[review-gate-and-waivers.md](review-gate-and-waivers.md#review-round-escalation-budget).

`assets/templates/04-implementation-summary.md` gains a Class Closure
row per fix round: the defect class, the enumeration command and the
sites (both blank when `Closure Kind` is not `enumerated`), and the
closure kind, `enumerated | source` -- `not_applicable` never appears in
this table, since a row exists only for a round that fixed a finding,
never for the task's first round
(`packages/orchestrator-workflow/assets/templates/04-implementation-summary.md:64#"never appears"`).

The pins that hold them: an exact sub-field-name pin at the implementer
prompt, independent of the byte-for-byte cross-copy equality check, and the
first-round restriction on `kind: not_applicable`
(`packages/orchestrator-workflow/test/docs-consistency.test.ts:950#"the implementer prompt pins the class_closure field block by its exact sub-field names"`),
the rule that a fix-round return without the field is a misfire, a
fixed-order pin locking all four sub-fields to their exact order in
both copies
(`test/docs-consistency.test.ts:965#"both copies' class_closure block has exactly the four sub-fields in a fixed order"`),
and a template-agreement style check on the 04 template's own Class
Closure section prose
(`packages/orchestrator-workflow/test/template-markers.test.ts:505#"states the closure-kind enum (no not_applicable, since a row exists only for a fix round)"`).

Motivation: two observed batches where a fix round closed only the
reported instance and the class recurred at a new site in a later review
round; the counts live in the CHANGELOG entry for this rule, not here
(`packages/orchestrator-workflow/CHANGELOG.md:#[0.39.0]`).

## Commits field

The implementer output contract gained a `commits` field, added to both
copies identically (`packages/orchestrator-workflow/assets/skill/references/contracts.md:180#"commits:"`
and `packages/orchestrator-workflow/assets/agents/implementer.md:185#"role: implementer"`,
byte-identical block, the same rigor already applied to `mutation_probes`
above). It lists the full sha of every commit the implementer produced on
the task branch, in order, pasted from `git log --reverse --format=%H <base>..HEAD`
rather than typed (the installed prompt's `commits` field note,
`implementer.md:279#"every commit's full sha in order, pasted from"`).
When the task produced no commit, the implementer returns `commits: []`
rather than omitting the field, so "did not commit" is distinguishable from
"forgot to report" (`implementer.md:282#"produced no commit, return"`);
the field is otherwise mandatory on every return, matching `mutation_probes`
and every other contract field. An output missing the field when the task
assignment asked for a commit is a misfire (see
[Subagent misfire rule](#subagent-misfire-rule-0110-evidence-relocated-0240)
above), worded identically in both copies as "treated as a misfire, not
evidence" (`packages/orchestrator-workflow/assets/skill/references/review-and-recovery.md:10#"task assignment asked for a commit, or that omits"`
and `implementer.md:281#"the task assignment asked for a commit is treated as a misfire, not"`).

The contract is pinned in `docs-consistency.test.ts`: the rule that an
output missing the field when the task assignment asked for a commit is a
misfire, at the installed implementer prompt only
(`packages/orchestrator-workflow/test/docs-consistency.test.ts:887#"an output missing that field when the task assignment asked for a commit is treated as a misfire, not evidence"`),
a byte-for-byte cross-copy equality check on the field block
(`packages/orchestrator-workflow/test/docs-consistency.test.ts:891#"both implementer output contracts carry an identical commits field"`),
and the not-applicable `commits: []` clause, pinned in the installed prompt
alone: the contract-reduction refactor
(`packages/orchestrator-workflow/CHANGELOG.md:#[0.35.0]`) routed the skill copy's duplicate prose to that prompt (and its evidence and probe half to the evidence-and-probes reference, workflow step 6)
instead of repeating the clause there
(`packages/orchestrator-workflow/test/docs-consistency.test.ts:905#"the implementer prompt carries the not-applicable commits"`).
The "full sha" / "in order" semantics, the report-derivation sentences, and
the misfire-rule sentence in `SKILL.md` carry no sentence pin.

Motivation, `packages/orchestrator-workflow/CHANGELOG.md:#[0.27.0]`
(agent-tasks task 2355f144): the implementer output contract had no field
for the commit sha produced; briefs asked for it in prose and implementers
omitted it (twice in one session), forcing the orchestrator to re-derive it
from git. Unlike a prose ask, a contract field is checked by the misfire
rule.

The installed prompt also gained a rule bullet (placed beside the
commit-reporting rules at the time; those now sit as the `commits` field note
under the output structure): before committing, run `slop-detector`'s `review-slop` pack
over every changed file and the commit message and fix every block-level
finding first
(`packages/orchestrator-workflow/assets/agents/implementer.md:117#"Before committing, when slop-detector is available"`);
a return that skipped the check on a diff with block-level findings is a
misfire, not evidence, worded the same way as the `commits` field note.
Reworded to name a `check` invocation that takes one-or-more paths
(`<changed file> [<changed file> ...]`) rather than a single
`<changed files>` placeholder the CLI silently only scanned the first of,
to lead with the PATH-installed form rather than a repository-vendored
path, and to state that only exit `0` or `1` is a result while exit `2`
is a usage error rather than a clean check. The two argv shapes the bullet
prescribes are a published interface of the `slop-detector` package, whose CLI
source and CLI test run exactly those shapes end to end, so
`test/docs-consistency.test.ts:1460#"the implementer prompt prescribes the two slop-detector argv shapes the slop-detector package runs"`
pins them in the prompt, and the prose around them is not pinned.

The prompt also carries a commit hygiene rule bullet directly after the
slop-detector one
(`packages/orchestrator-workflow/assets/agents/implementer.md:135-136#"commit and over the committed range before returning"`):
the implementer runs `agent-primitives hygiene --base <base>`, with `--staged`
before every commit and over the committed range before returning, naming each
extend-only file with `--extend-only`, and without the tool reads `git status
--porcelain` and `git diff --stat <base>` at the same points and removes any
backup file. A finding blocks the commit or the return unless an intended drop
is named in `risks`. The list of backup suffixes the tool refuses and the
platform `sed -i` detail live in the `agent-primitives` package, not in the
prompt, which names the tool directly (as it does `agent-primitives probe` and
`agent-primitives guard`); no test pins that wording. The rule sits in the one
`implementer.md`, from which every tier variant is rendered, so no variant
carries a separate copy.

## Review-method axis: method_applied and withdrawn

Added after 0.31.0 (pandora task 226c532c): a briefing-time
`review_method: normal | rigorous | adversarial` parameter, orthogonal to
the effort tier, and two matching reviewer output-contract fields,
`method_applied` and `withdrawn`, added to both copies identically
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:265#"method_applied: normal | rigorous | adversarial"`
and
`packages/orchestrator-workflow/assets/agents/reviewer.md:245#"method_applied: normal | rigorous | adversarial"`,
same field, same line-relative position right after
`matches_implementer_claim`, the same byte-for-byte-block rigor already
applied to `reproduction` and the findings block above). The three
methods are obligation sets, not personas, defined in a table installed
only in `reviewer.md` (SKILL.md carries the selection rule in prose, not
a duplicate table): `normal` reads the diff and spec and runs the
declared tests once, suspending none of the obligations the Check list
and the Rules below it state:
the empirical-reproduction rule, the GitHub Actions replay rules when the briefing carries them, and the probe replay of a run mode `single` briefing
apply under every method
(`packages/orchestrator-workflow/assets/agents/reviewer.md:21#"It suspends nothing below:"`);
`rigorous` is the default when a briefing names none
(`packages/orchestrator-workflow/assets/agents/reviewer.md:16#"; an unnamed method is"`)
and adds an independent extract, a base-attribution control, and the
pre-existing mandatory `reproduction`/`matches_implementer_claim`
requirement; `adversarial` adds one discriminating probe or negative
control per acceptance criterion, an active search of the neighbouring
scenario space, an attempt to break the claimed invariant, and a list of
failed break attempts. the delegation and tiers reference states the selection rule by risk
class (`adversarial` for security judgment, sandbox or isolation code,
installers and install/deploy scripts, hand-edited lockfiles, cross-major
overrides, a change to the repository's declared safety core, or anything the
operator flags high-risk; `rigorous` for all other code and instruction
changes; `normal` for docs-only deltas) and forbids pairing `adversarial` with
the `-medium` reviewer tier as a budget mismatch that names probes
without the effort to run them
(`packages/orchestrator-workflow/assets/skill/references/delegation-and-tiers.md:97#"a budget mismatch"`);
tiers themselves are unchanged by this axis.

`rigorous` and `adversarial` carry a withdrawal rule: a finding that does
not reproduce on a second attempt with a corrected harness is withdrawn
in the same round, not carried into the next one, and reported under
`withdrawn` with the reason, so the method cannot buy false positives
(`packages/orchestrator-workflow/assets/agents/reviewer.md:25#"Withdrawal rule ("`).
Emit `withdrawn: []` when nothing was withdrawn, the same
not-omitted-vs-empty distinction already applied to `mutation_probes`
and `commits` above
(`packages/orchestrator-workflow/assets/agents/reviewer.md:277#"withdrawn. Report the method you actually applied"`
and
`packages/orchestrator-workflow/assets/skill/references/contracts.md:327#"when nothing was withdrawn."`).

The grounding-mcp completeness reader enforces the per-round pairing in
`assets/templates/05-review-findings.md`: a declared `review-method` must
have an equal-or-stronger matching `method-applied` value. The explicit
marker is preferred; the immediately following `Method:` line is a
constrained fallback only when it names one declaration per line, rather
than sharing a summary across multiple declarations. A value on that
fallback line is followed solely by end-of-sentence punctuation or by one
balanced, non-nested parenthetical aside; another clause or a nested aside
is malformed. The orchestrator writes every returned `method_applied` into
the matching marker and resupplies an omission or mismatch before
acceptance, as required by detailed workflow reference; reader enforcement does not
authorize inference from findings or from a findings-table decision; the
check is per round and does not infer a return from a finding's free prose.
A missing return remains a blocker until the reviewer resupplies it.

`packages/orchestrator-workflow/test/docs-consistency.test.ts:1108#"method_applied: normal | rigorous | adversarial"`
pins the field and its three-method enum at the reviewer prompt, the
`withdrawn` sub-fields are pinned the same way, and a byte-for-byte
cross-copy equality check covers the combined block
(`test/docs-consistency.test.ts:1117#"the method_applied/withdrawn block is byte-for-byte identical between SKILL.md and reviewer.md"`). The
unnamed-method default in `reviewer.md` carries no sentence pin. The class
list and the rules under it, including the
never-`adversarial`-on-`-medium` constraint, are pinned as whole sentences at
their one site in the delegation and tiers reference
(`test/docs-consistency.test.ts:10119#"safety core: the review method and tier class list stays pinned"`),
and `test/charter.test.ts` pins that the class mapping appears at that site only
(`test/charter.test.ts:215#"the review method and tier class mapping is normative once"`).

Motivation and the anchoring dogfood evidence live in
`CHANGELOG.md:#[0.32.0]#"A review-method axis, orthogonal to the effort tier"`,
not here.

## Probe verdict fields: legend, copy rule, cross-check

The implementer prompt is the normative site for what `result` and
`expectation` mean and where their values come from
(`packages/orchestrator-workflow/assets/agents/implementer.md:247#"probe's test command reacted to the mutant"`):
"`result: killed` means the probe's test command reacted to the mutant
under the runner's pass predicate, or the one the assignment declares;
`survived` means it did not. `expectation: met` means the measured result
matches the expected result the assignment or probe plan declares, and
`violated` means it does not; both fields are `not_applicable` when no
result was measured."
Its probe bullet has the implementer run named probes through the runner and,
with `agent-primitives probe`, pass `--report mutation-probes` and copy each
printed item into `mutation_probes` unchanged, never replacing the runner's
`result` or `expectation` with its own reading of the output
(`packages/orchestrator-workflow/assets/agents/implementer.md:48#"each printed item into"`).
Without a machine verdict the field note asks it to say so in
`tests.executed`, quote the baseline and mutant outcomes, and label `result`
and `expectation` as manual
(`packages/orchestrator-workflow/assets/agents/implementer.md:266#"and mutant outcomes, and label"`).
The note before it asks for the evidence the orchestrator's step 6 compares
against: each probe's runner result file path or verdict line in
`tests.executed` and, for a manual derivation, the declared pass predicate and
expected result
(`packages/orchestrator-workflow/assets/agents/implementer.md:262#"give each probe's runner result file path (or its"`).
The longer derivation conditions (baseline passed, application verified, same
command and predicate) are no longer restated in the prompt.
`contracts.md` carries the full verdict-copy and derivation claims for the orchestrator
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:205#"reacted to the mutant under the runner's pass predicate"`).
The orchestrator's transfer rules are in step 6
(`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:101#"row, compare each copied field with the quoted verdict and each derived"`):
"Before transferring a probe row, compare each copied field with the
quoted verdict and each derived field with its stated declaration and
evidence. An explicit absence of a machine-readable verdict requires the
manual comparison, not resupply of a nonexistent verdict."
"On a mismatch or missing required evidence, obtain corrected evidence
from the implementer or rerun the probe in isolation, record the action in
`03-decisions.md`, and keep the row blocked from transfer until the
comparison succeeds; if the evidence cannot be obtained, record the
unresolved proof rather than repeatedly requesting an unavailable verdict.
Never invent a verdict, override a supplied field, or fill an unsupported
derivation."
"Apply the same evidence reporting and comparison to probes you run
yourself before recording their rows in `04-implementation-summary.md`."
"A quoted probe verdict is not a named result of the verification set, so
the set's missing-or-extra rule does not apply to it."
The reviewer prompt applies the same rules to its own measurements
(`packages/orchestrator-workflow/assets/agents/reviewer.md:275#"how you derived the result) and carry the same values"`):
"For probes you run, quote the runner's verdict (or say there is none and
how you derived the result) and carry the same values into any finding."
The single-mode replay rule carries the corresponding measured fields
(`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:317#"the probe, the replayed verdict or"`):
"It reports per probe, in `reproduction`, the probe, the replayed verdict
or explicit verdict absence with manual derivation evidence, and whether
the measured `result` and `expectation` match the recorded fields; a
mismatch is a finding of at least `high` and sets
`matches_implementer_claim: mismatched`."
The contract shape, the enums and the eleven sub-fields are unchanged; the
implementer prompt names `agent-primitives probe --report mutation-probes` as
the source of paste-ready items. `reason` keeps its meaning (required only for
`not_applicable`). The legend and the copy, derivation, comparison, and
replay rules carry no sentence pin; `rendered-variants.test.ts` checks that
each implementer tier and the Codex developer instructions carry the asset
body.

## Knowledge bundle docs in `relevant_docs`

Knowledge bundle docs travel in the existing `relevant_docs` list, with no
new field: every doc of a configured bundle whose `sources` intersect the
task's `allowed_changes` is listed there with the bundle doc marker
`<doc path> (knowledge bundle; sources: <intersecting sources>)` and also
added to `allowed_changes`, and the contract shape stays unchanged
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:381-419#"shape is unchanged."`;
`packages/orchestrator-workflow/assets/agents/task-slicer.md:47-55#"frontmatter; contracts.md defines the marker and the intersection."`;
`packages/orchestrator-workflow/assets/skill/references/evidence-and-probes.md:54-58#"source change, or in a later commit of the same task."`).
Each doc's `sources` resolve against its bundle's configured `repoRoot`; a
bundle tool is queried with concrete paths, so directory and glob entries of
`allowed_changes` are first expanded to the tracked files they cover, and a
source that is itself a directory matches every path beneath it
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:388-398#"frontmatter instead, match directory and glob entries against each source"`).
Three entry forms get their own rule: an entry whose expansion is empty (a
directory the task will create) is passed to the tool itself alongside its
expansion, or matched against the `sources` frontmatter; a brace glob is
expanded into its alternatives first, since a pathspec does not expand it and
a bundle tool takes it literally; and for a workspace bundle each path is
rebased onto the bundle's `repoRoot`, with the expansion run inside that
repository, because a workspace-relative path matches nothing there, and an
entry outside that repository is not queried against that bundle
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:399-413#"queried against that bundle."`;
`packages/orchestrator-workflow/assets/agents/task-slicer.md:61-71#"queried against that bundle."`).
A doc that `forbidden_changes` cover stays out of `allowed_changes` and
becomes an open question for the orchestrator, and a workspace bundle's
re-stamp commit is one in the bundle's repository within the same task
(`packages/orchestrator-workflow/assets/skill/references/contracts.md:414-418#"in the bundle's repository within the same task. This reuses"`;
`packages/orchestrator-workflow/assets/agents/task-slicer.md:51-61#"path beneath it."`).
The implementer reads marked docs first as leads to verify and re-stamps a
doc whose source it changes in a commit of the same task at or after the last
source commit
(`packages/orchestrator-workflow/assets/agents/implementer.md:14-18#"commit (in the bundle's own repository when it lives elsewhere)."`);
the reviewer verifies that re-stamp and spot-checks one claim per touched
bundle doc
(`packages/orchestrator-workflow/assets/agents/reviewer.md:46-50#"re-stamp or a contradicted claim is a finding."`).
No validator in the package keys on `relevant_docs` entries, so the marker is
a prose convention the roles share; the only check is that the literal
`(knowledge bundle; sources:` appears in `contracts.md`, the task slicer,
implementer and reviewer prompts and the `02-tasks.md` template
(`test/bundle-docs-in-task.test.ts:48#"every site that names the bundle doc marker carries the identical literal"`),
and the prose around it is not pinned. The hand-off bundle check stays as a
safety net for sources the task list missed.

## Cross-links

- Run-state markers (run-base, acceptance markers) these subagent outputs
  feed: [run-state-lifecycle-and-markers.md](run-state-lifecycle-and-markers.md).
- Review-gate severities, waivers, Accepted Waivers handoff section:
  [review-gate-and-waivers.md](review-gate-and-waivers.md).
- Tool-level read-only enforcement and the Bash residual:
  [install-fence-mechanics.md](install-fence-mechanics.md).
- Per-role default models and `--models` overrides:
  [model-preselection.md](model-preselection.md).
- Bundle index: [index.md](index.md). Bundle change log: [log.md](log.md).
