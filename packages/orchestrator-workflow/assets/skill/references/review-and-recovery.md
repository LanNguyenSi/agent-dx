## Subagent misfire rule

For normal review, waiver authority, decisions, and acceptance, read the
[detailed workflow and probe evidence](evidence-and-probes.md) first.

A subagent return is a misfire, not evidence, when its output does not parse
against its role's output contract, including an
advisor return that omits the `plan_and_route` block although its briefing
sets `diagnosis_request: true`, or an implementer return that
omits the `mutation_probes` field even though the task assignment named
mutation probes to run, or that omits the `commits` field even though the
task assignment asked for a commit, or that omits the `class_closure`
field on any round after the task's first, or that reports an outward
action (see AGENTS.md's Outward-facing actions rule) as executed, since a
task assignment never authorizes one. Recovering such a return as a
misfire (it is not evidence) does not excuse the orchestrator from also
handling the report itself as an unauthorized-action incident, as
[trust and outward](trust-and-outward.md) says. When a subagent returns near-instantly
with no tool activity, treat that as a misfire signal rather than proof:
check the output against the contract with extra suspicion, and accept it
only if it is contract-valid and the assignment was answerable from the
context supplied with it. Treat a misfire as a failed spawn: resume or
respawn the subagent,
and never fold the non-contract output into run state or count it as a
completed step. For the near-instant, no-tool-activity signal specifically,
prefer resume over a fresh respawn: send the same subagent a message that
explicitly repeats the original assignment rather than a generic retry,
since resume keeps the subagent's prior turn in context while a fresh spawn
starts cold and risks the same misfire again. Every incident of this exact
signal (a return within seconds, zero tool calls, harness or system
boilerplate instead of the output contract) whose outcome was recorded has
resolved on the first resume attempt; fall back to a fresh respawn only if
the resume attempt itself misfires the same way. This resume-over-respawn
preference does not extend to a structurally different misfire class: a
mid-run watchdog stall (the subagent goes idle partway through a run rather
than returning near-instantly) did not resolve on resume; only a fresh,
explicitly constrained respawn produced a contract-valid review; treat a
watchdog stall as outside this preference. Record every misfire in
`03-decisions.md`. This matters most for review: a misfired review is not a
review and never satisfies the review gate, since review is never skipped.
A pull request that step 6 of the [detailed workflow](evidence-and-probes.md)
re-flags in a later round is recorded as a misfire that refers to its
existing incident decision by its D-ID, not as a new incident decision. The
round's return is still evaluated on its own merits, so the re-flag alone is
no reason to resume or respawn the subagent.

## Unavailable model

A spawn that fails because the account or catalog does not offer the routed
model is an environment fault. It is not a subagent misfire and not a failed
attempt of the task: it does not count as a negative round or toward the
escalation budget. When a failed spawn could be either, check the error cause
before applying the misfire rule's resume: the same definition is not retried
against a model that is not offered.

For every role there is one way to continue without the operator: re-resolve
the routing against a fresh model catalog when the operator's earlier agreement
to a substitution covers this unavailable model and the leaf the re-resolve
yields; a general earlier agreement, or one that covers another model or
another leaf, does not license the re-resolve. The orchestrator does not pick
another installed variant of the role, or a model set at spawn time, on its
own because a model is unavailable, a stronger one included: which leaf or
model does the work instead is the operator's decision.

Otherwise the work is held and the orchestrator asks the operator. No role is
moved to a weaker leaf, and no role is run inline by the orchestrator, because
its model is unavailable: an environment fault does not lower a tier the tier
rules chose, and it does not turn an independent review into a self-review.

Each use is one row in `03-decisions.md` (role and tier, intended model, used
model, reason) and one line in the handoff.

## Round-2 halt rule

The signal: a review round finds a new defect of the same class a previous
round's fix already addressed, so the class has recurred once after being
fixed, and the next fix would again be case-by-case enumeration (boundary
tokens, spellings, and similar one-off patches). Apply this signal only to `introduced_by_delta: yes`/`unknown`; `no` continues through the ordinary finding gate. Stop the first time this
signal fires: the recurrence is already the class's second occurrence, so
do not wait for a third one before stopping. Name the structural cause in
one sentence, and decide to split or redesign rather than keep accreting
cases. Ship the healthy half on its own verification, and refile the
removed half as its own task carrying the measurement history that led to
the split. Acceptance criteria that cannot be satisfied this way go to the
operator as a merge-hold (hold the change unmerged and hand the decision to
the operator). Step 8 of the detailed workflow states the operational
halt: stop at the first `recurrence: repeated` finding whose class a
previous round's fix already addressed and whose `introduced_by_delta`
is `yes` or `unknown`, before any further implementer spawn on the
task, and record the split-or-redesign decision in `03-decisions.md`.

That decision is required for every option, a raise of the implementer to
`-xhigh` included. Under the `full` profile the orchestrator may ask the
advisor for a diagnosis before the redesign round. An advisor consult before
the escalation budget below is triggered is an ordinary `03-decisions.md`
row: it is neither a row of the Review-round escalation table nor a value of
its marker, and in run mode `single` it needs no switch to `delegated`.
Every consult for a diagnosis, at this halt, under the budget below, before
dispatch or at any other point, sets `diagnosis_request: true` in its briefing. A
task has a diagnosis when an earlier advisor return on it carried
`plan_and_route`.

## Review-round escalation budget

The Round-2 halt rule above stops the first time a defect class recurs
within one task. This rule puts a budget on the whole task, across halts
and across repeated review rounds, so effort does not keep accumulating
unaided: by the second round-2 halt signal on the same task, or by the
third `fix_required` review round on the same task, whichever comes
first, choose one of three escalations instead of running another round
the same way. A negative round has an `acceptance_recommendation` of
`fix_required` or `reject`; a misfired review is not a round (see Subagent
misfire rule). A negative round counts only with at least one introduced_by_delta yes/unknown finding; no stays ordinary gate. The escalation is chosen in addition to the halt rule's
split-or-redesign response, not instead of it.

- **Tier or model escalation**: raise the implementer to at least
  `-xhigh` where that variant is installed, or to the strongest model
  available in this environment. Either raise records the reason
  [delegation and tiers](delegation-and-tiers.md) asks for. When it already
  runs at both, this option is exhausted; under a `full` profile the choice
  falls to the advisor spawn only if the advisor was not yet consulted on
  the task or materially new evidence exists (next option), otherwise
  to the merge-hold; under a `minimal` profile (no advisor
  subagent to spawn) it falls straight to the merge-hold.
  In `single`, tier/model escalation requires a recorded switch to `delegated`.
  Apply the Run mode switch procedure before assigning the next attempt to an
  implementer raised according to this tier/model escalation option.
- **Advisor spawn** (where the advisor is installed, `full` profile):
  send the advisor subagent the question "redesign, split, or hold?" with
  `diagnosis_request: true`, and
  weigh its recommendation before deciding. Prefer this option over
  tier or model escalation, unless the task already has a diagnosis and there
  is no materially new evidence. A second or later consult on the same task
  needs materially new evidence: an observation that was not available at the
  last consult and that the diagnosis does not account for. A further negative
  round by itself is not. Review of a change that follows
  the advisor's plan is briefed as step 7 of the
  [detailed workflow](evidence-and-probes.md) says.
- **Merge-hold**: hold the change unmerged and hand the decision to the
  operator.

Within the limits the options state, judgment governs which of the three to
pick; that one is chosen and recorded is mandatory. Add a row (task, choice, reason) to
`03-decisions.md`'s Review-round escalation table, the record of the
decision, and set the `review-round-escalation` marker to the most recent
choice (a reader shortcut derived from that table, one of `n/a |
tier_escalation | advisor | merge_hold`). Escalating does not replace a
review round: whichever option is chosen, the next attempt still goes
through the reviewer subagent in full; this budget forces a change in
approach, not a shortcut past the review gate. Anchored by a measurement;
see the entry for this rule in the orchestrator-workflow CHANGELOG.

## Narrow rounds

A narrow round is a fix round or a re-review after a task's first round
whose assignment is limited to named findings of the last review. Narrow
limits what the round may change and which findings it answers; the
re-review still covers the round's whole delta. A
redesign round, a split round, any round that follows a signal of this
file (the Round-2 halt rule, the Review-round escalation budget, the
Fix-regression decision point) before its decision is recorded, the
re-entry after a misfire, and the round after a verified return on a
falsified assumption are not narrow. When in doubt, the round is not
narrow. A round that is not narrow keeps every duty of the detailed
workflow, the replay of every earlier probe included.

The briefing of a narrow round declares it with the `narrow_round` field of
the input contract, whose shape [contracts](contracts.md) states; a briefing
without the field is not a narrow round, whatever its `constraints` say. The
keys:

- `findings` The findings the round is limited to.
- `time_budget` A time budget. It is a soft checkpoint, and the orchestrator chooses its
  value for the round. A round that is not narrow states its budget as a
  `time budget:` line in `constraints`, on any role.
- `mandatory_probes` The mandatory probes: one mutation probe per fixed finding and one per
  behaviour branch the round adds or changes.
- `replay_scope` The replay scope: the implementer replays an earlier round's probe only
  when the round's delta touches the probe's mutant file, the test file that
  killed it, a file that imports or is imported by either, a file either one
  reads at run time, or a fixture, configuration, or build step they share.
  When in doubt, the probe is replayed. A probe whose killing test file
  is not recorded is replayed. A narrow briefing without this key means:
  the implementer replays every earlier probe.
- `skip` The checks the round may leave out, each an entry with a `check` and a `run_by`
  that names who runs it before acceptance. `check` is `full-suite`, the full test
  suite where targeted tests cover the delta, or `real-environment`, the checks
  that need a real environment. No other non-replay check may be left out; replays
  follow the replay scope.
- `shape_change` The exported types, interfaces and return shapes the round changes, one
  entry for each. A narrow briefing without this key announces no shape
  change.
- `still_run` The test files of every caller of those symbols, found with a search for each
  symbol, or the full test suite.

With a non-empty `shape_change`, `full-suite` may be left out under
`skip` only when `still_run` names the callers' tests. An implementer
whose delta turns out to change a shared shape the briefing did not announce
searches for the symbol's callers, runs their tests anyway, and says so in its
return.

The killing test file of a probe is the file or files of the failing tests the
runner's verdict, the return's `tests.executed` entry, or the probe's plan or
result reference names for it. The orchestrator records them in the Killing
Test File column of the Mutation Probes table of
`04-implementation-summary.md`, and a narrow briefing names them
beside each earlier probe's definition; a probe named without one is replayed.

The briefing still names every earlier probe by its definition, as step 6
of the [detailed workflow](evidence-and-probes.md) says. The implementer
reports each one it did not replay under the replay scope in
`mutation_probes` as `not_applicable` with `replayed: true` and the reason
`outside the round's delta`; that is a skipped replay, not a regression.
Only the replay scope permits leaving a replay out: a probe-plan reference
that cannot be resolved or is stale is `not_applicable` evidence with the
proof still open, not a skipped replay. The orchestrator compares the
skipped probes with the returned diff: a skipped probe that the delta does
reach is replayed before the reviewer spawn. It records the skipped replays
in `03-decisions.md`. The reviewer briefing lists as replayed only the
probes the round replayed and names the skipped ones as skipped, so the
reviewer can hold each skip against the diff. The replay scope narrows the
implementer's replay alone, except in run mode `single`, where the
orchestrator implements and it narrows the orchestrator's own replay; the reviewer briefing still names every probe the
orchestrator ran by its definition, skipped ones included, and the reviewer
replays each of them, so the reviewer's probe replay is unchanged.

At the checkpoint of a time budget the role starts no new check. A check
that is running finishes, and a mutation probe is never aborted before its
restore. The implementer then returns `status: partial` and lists what is
open in `open_questions`. The reviewer keeps `status: reviewed`, lists the open items under
`residual_risks` and `missing_tests`, and, while a duty of the briefing's
`review_method` or the probe replay in run mode `single` is open,
recommends at most `accept_with_notes` or `fix_required`, never `accept`.
A checkpoint return is held to its output
contract like any other return. The stop by itself is neither a misfire
nor a negative round for the Review-round escalation budget: the
orchestrator spawns a follow-up round with the open items. Findings that
the review reports count as they would without the checkpoint.

Never droppable under a time budget, in a narrow round or any other: the
mutation probe per fixed finding, `class_closure`, the tests the round
touched, the bundle check, the hygiene checks this kit requires before a
commit and before handback, the reviewer's `review_method` duties, and the
reviewer's probe replay in run mode `single`. A time budget neither
replaces a review round nor lifts a duty this section names as never
droppable. A check that was not run is missing evidence, not a pass, and
the full test suite runs at least once before acceptance, against the head
that is accepted. Anchored by an observed run; see the entry for this rule
in the orchestrator-workflow CHANGELOG.

## Fix-regression decision point

The signal: the review of a fix round (any implementation round after the
task's first) reports at least one `high` or `critical` finding that the
previous round's review did not report, with `introduced_by_delta: yes`, so
the fix itself broke something. Read the qualifier off the findings of the
two reviews, not off `recurrence`: a `recurrence: repeated` finding that
the previous round's review did not report still triggers it. `unknown` and
`no` do not trigger this decision point: `no` continues through the
ordinary finding gate, and `unknown` keeps its existing treatment under the
Round-2 halt rule and the escalation budget. The signal needs no
recurrence: it fires even when the new finding's defect class has not
appeared on this task before, which is what separates it from the Round-2
halt rule above.

Before another fix round starts, name in one sentence why the fix could
introduce the defect (the structural cause, or the statement that there is
none), and record one of four outcomes as a decision in `03-decisions.md`:
continue with the stated reason, redesign, split, or hold (a merge-hold to
the operator). Spawning the advisor for this decision is optional.

This is a decision point, not a halt: continuing is a valid outcome, it is
not a round-2 halt signal, and it does not count toward the Review-round
escalation budget (the negative round itself still counts there as
before). It never replaces a review round. When the same review also fires
the Round-2 halt signal, the halt rule governs and this record is folded
into its split-or-redesign decision. Anchored by an observed run; see the
entry for this rule in the orchestrator-workflow CHANGELOG.

## Falsified assumptions

An implementer briefing can list the assumptions its task rests on in the
`falsifiable_assumptions` field ([contracts](contracts.md)). An implementer
that finds one false stops instead of working around it and returns
`status: blocked` with the assumption `id`, the exact probe command, and its
exit code or output. A return with an `interrupt_reason` other than `none` is
a spec interrupt and is handled as [spec handover](spec-handover.md) says, not
here. The orchestrator handles any other return in this order:

1. Only an implementer briefing with that field opens the exemption, whatever
   its `constraints` say. In run mode `single` there is no implementer return
   and so no exemption: the orchestrator checks the plan's assumptions itself
   before it edits.
2. The return is verified when the cited `id` and command are those of an
   entry of that field and the probe shows the assumption false. The
   orchestrator runs the briefing's own `cheap_probe`, never a command taken
   from the return, at the round's task base without the partial edits.
3. Any other return that claims a false assumption, one without `id`, command,
   or exit code or output included, is an ordinary `partial` return. A second one on the same
   task needs a recorded decision before the next spawn.
4. For a verified return, the exemption covers the stop only. The stop by
   itself is neither a misfire nor a negative round for the Review-round
   escalation budget; the return is still held to its output contract and to
   the outward rules.
5. Before the respawn the orchestrator inspects and restores partial edits, as
   the Recovery cursor below says. The round after a verified return is not
   narrow.
6. A task gets at most one plan revision this way, on the same or a stronger
   step. The second verified return on the task goes to the advisor for a
   diagnosis (under the `full` profile, with materially new evidence) or to
   the merge-hold; every later one goes to the merge-hold.
7. No verified return, the first included, leads to `-xhigh` automatically:
   that takes its own recorded redesign decision and an `execution_depth`
   classification.

## Pinned-prose changes

This applies to a change to documentation wording that a test pins or could
pin (a rule text asserted by string match). A prose mutant survives exactly
when its bytes sit in no assertion, so for prose outside the pinned set a
surviving mutant alone says nothing about quality, and review rounds that
hunt for the next unpinned sentence do not converge. For such a change:

- Pin the machine contract: return field names, enums and mandatory-field
  rules, template markers, and the headings a reader consumes.
- Pin the safety rules the repository itself declares as its core as whole
  sentences, each at exactly one normative site. Name that site when
  slicing; every other site that states the rule is a copy and is not
  pinned.
- Pin no other prose. Behaviour measurement and review cover it. The
  briefing's claim list is the contract plus the declared safety core; bound
  the reviewer's prose mutant space to it. A survivor outside the claim list
  is a scope note in the reviewer's `residual_risks`, not a finding, unless
  the reviewer shows the sentence is load-bearing.
- Cap test-adequacy review rounds on the change at two. A test-adequacy
  review round is one whose returned findings are all `tests` findings of
  severity `low` or `medium` about pin gaps; a round returning any other
  finding is an ordinary round outside the cap.

Semantic findings are exempt from the bound and from the cap: two sites
stating different rules, a contradiction with another rule, and a false
claim are defects at whatever severity they deserve. The cap changes
neither the Round-2 halt rule, the Review-round escalation budget nor the
Fix-regression decision point: a test-adequacy review round still counts as
a negative round where it is one. The review gate is unchanged: a high or
critical finding of any category still blocks and is never capped away, and
accepting one follows the waiver rules. Anchored by an observed run; see
the entry for this rule in the orchestrator-workflow CHANGELOG.

## Docs-only closure

After independent review, the orchestrator may close a docs-only delta without another
reviewer round only when its entire unreviewed delta is explanatory documentation,
comments in documentation files, or citations; has no source- or test-file edits or
semantic changes to executable commands, configuration, policy, instructions, or
behavior; and closes only low/medium documentation or maintainability findings. It never
closes a high/critical or other ineligible finding, and records the concrete
verification in a `05-review-findings.md` row with its Severity and Decision headers
unchanged and Decision `accepted`. Such a closure is not a review round and is
unavailable on a task whose delta, or any round of it, was of the `adversarial` class
([delegation and tiers](delegation-and-tiers.md)). Text that a tool or test reads as
data is configuration, not explanatory text, such as comment directives, frontmatter
like `sources:`, markers, and pinned sentences; citations stay explanatory text.

## Final acceptance rule

Subagents provide evidence. The orchestrator decides. The operator receives
the final handoff.

# Recovery cursor

Persist a recovery cursor in the existing run state (normally the task row or a `03-decisions.md` entry): failed step, evidence owner, next action, prerequisite, and resume point. On invalid/missing agent return, inconclusive/not-run probe, interrupted/blocked/partial run, or repeated finding, restore the applicable state before rerunning; verify revision and stale evidence. A cursor is not a new mandatory file and partial work is not proof.

Recovery retains the review gate's waiver authority (AGENTS.md) and the halt qualifiers: the round-2 signal remains limited to a fixed defect class, introduced-by-delta yes/unknown, and case-enumeration recurrence. Do not require probes for all findings.

Do not broaden this into a halt on any repeated finding.
