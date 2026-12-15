## Subagent misfire rule

For normal review, waiver authority, decisions, and acceptance, read the
[detailed workflow and probe evidence](evidence-and-probes.md) first.

A subagent return is a misfire, not evidence, when its output does not parse
against its role's output contract, including an implementer return that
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
  available in this environment. When it already runs at both, this
  option is exhausted; under a `full` profile the choice falls to the
  advisor spawn or the merge-hold, under a `minimal` profile (no advisor
  subagent to spawn) it falls straight to the merge-hold.
  In `single`, tier/model escalation requires a recorded switch to `delegated`.
  Apply the Run mode switch procedure before assigning the next attempt to an
  implementer raised according to this tier/model escalation option.
- **Advisor spawn** (where the advisor is installed, `full` profile):
  send the advisor subagent the question "redesign, split, or hold?" and
  weigh its recommendation before deciding.
- **Merge-hold**: hold the change unmerged and hand the decision to the
  operator.

Judgment governs which of the three to pick; only that one is chosen and
recorded is mandatory. Add a row (task, choice, reason) to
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
Fix-regression decision point) before its decision is recorded, and the
re-entry after a misfire are not narrow. When in doubt, the round is not
narrow. A round that is not narrow keeps every duty of the detailed
workflow, the replay of every earlier probe included.

The briefing of a narrow round carries these lines in its `constraints`
field; the input contract gains no field for them:

- `round: narrow` The round kind, `narrow`, and the findings the round is limited to.
- `time budget:` A time budget. It is a soft checkpoint, and the orchestrator chooses its
  value for the round.
- `mandatory probes:` The mandatory probes: one mutation probe per fixed finding and one per
  behaviour branch the round adds or changes.
- `replay scope:` The replay scope: the implementer replays an earlier round's probe only
  when the round's delta touches the probe's mutant file, the test file that
  killed it, a file that imports or is imported by either, a file either one
  reads at run time, or a fixture, configuration, or build step they share.
  When in doubt, the probe is replayed. A probe whose killing test file
  is not recorded is replayed. A narrow briefing without this line means:
  the implementer replays every earlier probe.
- `may leave out:` The checks the round may leave out, and for each one who runs it before
  acceptance: the full test suite where targeted tests cover the delta, and
  checks that need a real environment. No other non-replay check may be left
  out; replays follow the replay scope.
- `shape change:` The exported types, interfaces and return shapes the round changes, one
  entry for each. A narrow briefing without this line announces no shape
  change.
- `still run:` The test files of every caller of those symbols, found with a search for each
  symbol, or the full test suite.

With a `shape change:` line, the full test suite may be left out under
`may leave out:` only when `still run:` names the callers' tests. An implementer
whose delta turns out to change a shared shape the briefing did not announce
searches for the symbol's callers, runs their tests anyway, and says so in its
return.

The killing test file of a probe is the file or files of the failing tests the
runner's verdict, the return's `tests.executed` entry, or the probe's plan or
result reference names for it. The orchestrator records the artifact naming
them as the probe's result reference in the Optional Probe Plan and Result
Index of `04-implementation-summary.md`, and a narrow briefing names them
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

After independent review, the orchestrator may close a docs-only delta
without another reviewer round only when its entire unreviewed delta is
explanatory documentation, comments, or citations; has no source- or
test-file edits or semantic changes to executable commands, configuration,
policy, instructions, or behavior; and closes only low/medium documentation
or maintainability findings. It never closes a high/critical or other
ineligible finding, and records the concrete verification in a
`05-review-findings.md` row with its Severity and Decision headers unchanged
and Decision `accepted`. What counts as explanatory text for this option is
limited by the definition of configuration under the second option below,
which governs both options.

A second closing option covers a medium finding in the category the reviewer
reported (`docs` or `tests`). After independent review, the orchestrator may
close such a finding without another reviewer round only when the task's
entire unreviewed delta consists of fixes of these two classes. The first
class changes only explanatory text: documentation, comments, citations, or
explanatory prose in an instruction file that changes no instruction
semantics. Text that a tool consumes as data or configuration counts as
configuration, not explanatory text: comment directives (lint, type-check,
coverage, formatter, or test-environment directives, shebangs, build tags),
document frontmatter such as a bundle's `sources:` list, and any part of a
documentation or instruction file that a test or tool reads as data (markers,
pinned sentences). Citations, anchored ones included, stay explanatory text.
The second class adds tests or tightens existing ones, with no assertion
removed or loosened and no test deleted or skipped.
This test class closes a fix only when the fix changes existing test files
exclusively and every line it adds, changes, or removes is part of an
assertion added inside an existing test case or part of a new test case added
to an existing test file, where a new test case is the call or declaration
that defines it and its body.
An added assertion leaves every existing assertion in place: none is removed,
rewritten, or loosened, and rewriting an existing test's expected value counts
as loosening.
One fix may add several new test cases and add assertions next to them; a
new `describe` block whose body holds nothing but new test cases counts as
part of those new test cases, and so do blank lines that separate a new test
case from its neighbours.
Anything else keeps the reviewer round: a new file of any kind (a test file,
helper, fixture, snapshot, or golden file); a helper, fixture, snapshot,
golden file, or allowlist or exemption entry that the fix adds or changes
anywhere but inside a new test case; an import; a module mock (`vi.mock` or
`jest.mock`) wherever it is written, since the runner hoists it to module
level; any other line outside a test case, such as a hook (`beforeEach`,
`beforeAll`, a Go `TestMain`, a pytest `setup_module` or autouse fixture), or
module-level or init-time code (a pytest module-level patch, a Go `func
init()`, a package-level initializer); and a configuration change.
Adding `.only` or a condition that narrows a test counts as loosening without
exception. A fix that changes code, configuration, or instruction semantics
keeps the reviewer round, whatever the finding's category. A finding the
reviewer marked `recurrence: repeated` with `introduced_by_delta` `yes` or
`unknown`, and any fix on a task whose Review-round escalation budget has
fired, is not eligible for this option: those rules govern and the next
attempt goes through the reviewer subagent.
High and critical findings stay blocking: neither closing option closes one,
and accepting one follows the waiver rules. Record the closure in the
`05-review-findings.md` row with its Severity and Decision headers unchanged
and Decision `accepted`: the finding, the fix commit, the test run as the
package's full test command (plus the type-check when a test or source file
was touched) with its exit code, a killed mutation probe for each added
assertion and each new test case, and the bundle check result where the
repository has a knowledge bundle. Such a closure is not a review round: it
counts toward none of the cap in Pinned-prose changes, the Round-2 halt rule,
the Review-round escalation budget, or the Fix-regression decision point.
Anchored by an observed run; see the entry for this rule in the
orchestrator-workflow CHANGELOG.

On a task of the `adversarial` class, the classes listed in the `adversarial`
row of [delegation and tiers](delegation-and-tiers.md), the first option (the
docs-only closure above) is not available, and the second option closes a
finding only when the fix changes test files exclusively: its
explanatory-text class is not available there and its test class is. A task is
of the `adversarial` class when its delta falls in a class that row lists or
when any round of the task was given the `adversarial` class (the task's class
follows Fix and delta rounds in
[delegation and tiers](delegation-and-tiers.md)), so a docs-only fix on such a
task does not qualify. A fix that touches anything other than test files
(documentation, wording, instructions, configuration, or non-test code) on
such a task goes through a reviewer round. On such a task the test class is
the same as under the second option: a fix closes only when every line it adds,
changes, or removes is part of an added assertion in an existing test case or
of a new test case in an existing test file, so a new or changed helper,
fixture, snapshot, or golden file, an import, a module mock wherever it is
written, or any other line outside a test case keeps the reviewer round there
too.

## Final acceptance rule

Subagents provide evidence. The orchestrator decides. The operator receives
the final handoff.

# Recovery cursor

Persist a recovery cursor in the existing run state (normally the task row or a `03-decisions.md` entry): failed step, evidence owner, next action, prerequisite, and resume point. On invalid/missing agent return, inconclusive/not-run probe, interrupted/blocked/partial run, or repeated finding, restore the applicable state before rerunning; verify revision and stale evidence. A cursor is not a new mandatory file and partial work is not proof.

Recovery retains the review gate's waiver authority (AGENTS.md) and the halt qualifiers: the round-2 signal remains limited to a fixed defect class, introduced-by-delta yes/unknown, and case-enumeration recurrence. Do not require probes for all findings.

Do not broaden this into a halt on any repeated finding.
