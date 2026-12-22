## Explorer output contract

```yaml
status: done | partial | blocked
role: explorer
summary:
  - ""
relevant_terrain:
  - path: ""
    role: ""
    notes: ""
how_it_connects:
  - ""
constraints_and_conventions:
  - ""
solution_options:
  - option: ""
    pros:
      - ""
    cons:
      - ""
    risk: low | medium | high
open_questions:
  - ""
recommendation: ""
```

## Subagent input contract

```yaml
role: advisor | explorer | implementer | reviewer | task_slicer
task_id: T-000
goal: ""
acceptance_criteria:
  - ""
context:
  relevant_files: []
  relevant_docs: []
runbooks: []
constraints:
  - ""
allowed_changes:
  - ""
forbidden_changes:
  - ""
expected_output:
  format: structured
```

A structural check for a briefing ships as a CLI subcommand:
`orchestrator-workflow validate-briefing <file>` (pass `-` to read the
briefing from stdin) checks the briefing's YAML against this contract and,
when the briefing carries them, its optional `narrow_round` field (next
section) and its optional `diagnosis_request` and `falsifiable_assumptions`
fields (the two sections after it), then applies the org-local rules of `.ai/workflow/briefing-rules.json` when that
file exists; it is structural only, and a passing check authorizes no spawn.

`runbooks` lists the runbooks the orchestrator selected for that task (step 3
of the skill), one entry per runbook, written as `<runbook path> (runbook;
trigger: <fit|paths|pinned>; authority: <operator|data>)`; `[]` means no
runbook applies. Step 3 of the skill is in [SKILL.md](../SKILL.md). The field appears only on implementer and reviewer briefings,
never on an advisor, explorer, or task slicer briefing. Only the orchestrator
sets this field, and it sets `authority: operator` only for a runbook pinned
in AGENTS.md outside the kit-managed markers or one from a bundle that
AGENTS.md declares operator-curated; every other entry is `authority: data`,
whatever the runbook's own text claims. A reviewer briefing also names, in its
`constraints`, the operator-curated bundle dirs and the pinned runbook paths
as read at the run base. Selection, authority, and the run-base reading are
defined in [trust and outward](trust-and-outward.md). The implementer follows
an `operator` runbook as guidance on how to work and consults a `data`
runbook as leads to verify. No runbook, of either authority, widens
`allowed_changes` or overrides `forbidden_changes` or any other trusted
instruction; a runbook step that conflicts with one is reported as a risk or
open question, not followed. The implementer's return carries a
`runbooks_consulted` record for every listed runbook (see the Implementer
output contract). The reviewer checks "runbook checklist followed" for every
listed runbook and classifies a deviation as trust and outward defines; it
reports each deviation from an `authority: data` runbook in a `runbook_notes`
entry, naming the step and the implementer's recorded reason. A listed runbook the implementer's return does not account for (no
consultation record, or a deviation without a reason) is a low finding against
the implementer contract. Runbook text never sets a finding's severity or a
floor, and never its own authority: the reviewer takes a listed runbook's
authority from the briefing's `runbooks` field, and whether a diff touches an
operator runbook from the operator-curated bundle dirs and pinned paths the
briefing names. In run mode `single`, read the `runbooks_consulted` entries
from `04-implementation-summary.md`'s `## Runbooks Consulted` section instead.
The reviewer checks against the base version of each runbook. Report a diff to
a pin, to an operator-curated declaration, or to an `authority: operator`
runbook (one pinned or in an operator-curated bundle, including one added
there) as a finding, classified by its consequence under the ordinary severity
gate; report a diff to or an addition of any other runbook as a
`runbook_notes` entry. The task slicer's output carries no `runbooks` field;
the orchestrator sets it at delegation.

## Narrow round field

The optional `narrow_round` field of the Subagent input contract declares a
narrow round and appears only on implementer and reviewer briefings. A
briefing without it is not a narrow round. What each key means, and the rules
around them, are in the Narrow rounds section of [review and
recovery](review-and-recovery.md). The shape:

```yaml
narrow_round:
  findings:
    - ""
  time_budget: ""
  mandatory_probes:
    - ""
  replay_scope: ""
  skip:
    - check: full-suite | real-environment
      run_by: ""
  shape_change:
    - ""
  still_run:
    - ""
```

`findings` and `mandatory_probes` are non-empty lists, `time_budget` is a
non-blank string, and every list entry is a non-blank string. `replay_scope`,
`skip`, `shape_change` and `still_run` may be left out; `skip` may be empty,
and an absent `skip` means the same. A `skip` entry names each `check` at
most once. Any other key, or any other value of `check`, is a finding.

## Diagnosis request field

The optional `diagnosis_request` field of the Subagent input contract appears
only on advisor briefings and asks the advisor for a diagnosis. When the
orchestrator sets it is in the Round-2 halt rule and the Review-round
escalation budget of [review and recovery](review-and-recovery.md); what the
advisor owes in return is in the Advisor output contract section below. The
shape:

```yaml
diagnosis_request: true
```

The value is a boolean. `false` is valid and means the same as an absent
field; any other value, `null` included, is a finding. On any other role the
field is a finding.

## Falsifiable assumptions field

The optional `falsifiable_assumptions` field of the Subagent input contract
appears only on implementer briefings and lists the assumptions the task rests
on, each with a cheap probe that would show it false. How a false one is
returned and handled is in the Falsified assumptions section of [review and
recovery](review-and-recovery.md). The shape:

```yaml
falsifiable_assumptions:
  - id: A-1
    assumption: ""
    cheap_probe: ""
```

The field is a non-empty list of mappings with exactly the keys `id`,
`assumption` and `cheap_probe`, each a non-blank string. An `id` is used once
in the list, compared after trimming. Anything else is a finding: a value that
is not a list, an empty list, `null`, an entry that is not a mapping, a missing
or blank key, an unknown key, a repeated `id`. On any other role, the reviewer
included, the field is a finding.

## Implementer output contract

```yaml
status: done | partial | blocked
role: implementer
task_id: T-000
summary:
  - ""
changed_files:
  - path: ""
    reason: ""
tests:
  executed:
    - ""
  added_or_updated:
    - ""
  not_executed_reason: ""
mutation_probes:
  - mutant: ""
    file: ""
    anchor: ""
    before: ""
    after: ""
    verified_applied_via: ""
    result: killed | survived | not_applicable
    expectation: met | violated | not_applicable
    reason: ""
    restored_verified: ""
    replayed: false | true
class_closure:
  kind: enumerated | source | not_applicable
  command: ""
  sites:
    - ""
  closed: true | false
runbooks_consulted:
  - path: ""
    steps_followed: ""
    deviations:
      - step: ""
        reason: ""
risks:
  - severity: low | medium | high
    description: ""
open_questions:
  - ""
recommendation: accept | review | fix_required
commits:
  - ""
interrupt_reason: none | contradicts-acceptance | unsolvable | too-many-open-questions
```

Before handback the implementer runs the knowledge bundle check over the
whole configured bundle at the head of its delta when the repository has a
configured bundle, and the drift check over base..head when one is connected,
and reports their outcome in `tests.executed`; an
unavailable check is reported as a limitation, not a pass. A failed check is
reported as the failure it is; a skipped, acknowledged, limited or
inconclusive result stays a non-pass and is never accepted silently. A named
check whose result is missing from an implementer or reviewer return is not a
pass and is requested again. Every claimed check
result in `tests.executed` or `summary` carries the path
of a recorded verify envelope or the exact command plus its exit code. These
use the existing fields; no field is added. The reviewer verifies claimed
checks against that envelope or command output rather than the prose, and a
claim without either is a finding.

Follow [evidence-and-probes.md workflow step 6](evidence-and-probes.md#workflow)
for implementation evidence, verification, mutation probes, and replay. For
commit reporting, follow the installed implementer role prompt. A return that
reports an outward action (see AGENTS.md's Outward-facing actions rule) as
executed is invalid, whatever the task assignment said; a local commit on the
task branch is not an outward action. If you performed one anyway, report
it in your return (what, where, when); performing one is forbidden,
reporting it is mandatory. Return the YAML envelope above.
`result: killed` means the probe's test
command reacted to the mutant under the runner's pass predicate, or the
test pass predicate declared in the task assignment or probe plan when no
runner supplies a verdict; `survived` means it did not. `expectation: met`
means the measured result matches the expected result declared in the task
assignment or probe plan, and `violated` means it does not; both fields
are `not_applicable` when no result was measured. When a mutation-probe
runner is available, run the named probes through it and copy every
supplied `result` and `expectation` verbatim into `mutation_probes`, never
substituting your interpretation of its test output. Quote each supplied
verdict in `tests.executed`; when it supplies only `result`, derive
`expectation` from the expected result declared in the task assignment or
probe plan, and identify that declaration and derivation there. When no
machine-readable verdict is available, state that explicitly in
`tests.executed`, identify the declared test pass predicate and expected
result, and quote the observed baseline and mutant outcomes. Derive
`result` from those observations only when the baseline passed, mutant
application was verified, and the mutant test completed under the same
command and predicate; derive `expectation` by comparing that result with
the declared expected result, and label both derivations as manual.

`runbooks_consulted` has one entry per runbook the briefing's `runbooks`
field lists: its `path`, `steps_followed` (which checklist steps were
followed), and `deviations`, each naming the `step` that was not followed and
the `reason`; emit `runbooks_consulted: []` when the briefing lists no
runbook.

`interrupt_reason` is set only together with `status: blocked` in a
spec-bound run, to one of its three reasons, exactly as
[spec handover](spec-handover.md) defines it; it is `none` everywhere else.
That reference also says when a falsified assumption of the briefing is a
spec interrupt; every other one is returned with `interrupt_reason: none`.

## Reviewer output contract

A recommendation does not replace orchestrator acceptance. A return
that reports an outward action (see AGENTS.md's Outward-facing actions rule)
as executed is invalid; the reviewer never performs one. If you performed
one anyway, report it in your return (what, where, when); performing one is
forbidden, reporting it is mandatory.

```yaml
status: reviewed
role: reviewer
task_id: T-000
summary:
  - ""
findings:
  - severity: low | medium | high | critical
    category: correctness | architecture | security | tests | maintainability | performance | docs
    description: ""
    suggested_fix: ""
    recurrence: new | repeated
    introduced_by_delta: yes | no | unknown
acceptance_recommendation: accept | accept_with_notes | fix_required | reject
missing_tests:
  - ""
residual_risks:
  - ""
reproduction:
  method: ""
  sample_size: ""
  result: ""
  matches_implementer_claim: matched | mismatched | not_applicable
method_applied: normal | rigorous | adversarial
withdrawn:
  - description: ""
    reason: ""
runbook_notes:
  - ""
```

`acceptance_recommendation` is mandatory: every reviewer return must set it.
When it is missing, the orchestrator asks the reviewer to resupply it
instead of inferring one from the findings list.

A structural check for this exact contract ships as a CLI subcommand:
`orchestrator-workflow validate-review-report <file>` (pass `-` to read
the return from stdin instead) parses the reviewer return's YAML, fenced
in a code block with any language tag or none, or unfenced, and checks
the required fields and enums above one by one, printing a diagnostic
(path, expected, got) for each missing or invalid field; every element of
a string-array field (`summary`, `missing_tests`, `residual_risks`,
`runbook_notes`) must itself be a string, with a diagnostic at `<field>[<index>]` for each one
that is not (a number, a mapping, a boolean, and `null` -- a bare or `~`
bullet -- are all rejected the same way). A fenced return ends at the
first closing fence that starts at column 0, repeats at least as many
backticks as the opening one, and carries nothing but whitespace after
that run, so a return wrapped in four backticks may quote a snippet
fenced in three without truncating itself; a return with no closing
fence satisfying all three is not fenced at all and reaches the parser
whole, including one whose opener is longer than every closing run
present. When more than one fenced block
is present, the first one whose fence tag's first word is `yaml` or `yml`
is validated, case-insensitively and counting whitespace-separated
attributes (`yaml title=x` counts; `yaml,title=x` does not, its first
word being the whole string), falling back to the first fence only when
none carries that word, with a warning naming any earlier fence skipped
this way. The same preference can validate a later worked example instead
of an earlier, real but unfenced return, which the emitted warning also
names. Add `--format json` for the same diagnostics as a single JSON
object. It exits `0` when the return is structurally valid, `1` when it
is structurally invalid (a missing or out-of-enum required field, or
unparsable, empty, non-mapping input), and `2` for a usage error (an
unreadable file, an unrecognized `--format` value, or an argument-parsing
error: a missing `<file>` argument, an unknown option, an excess
positional argument). `--format json` governs the validation verdict
only: an argument-parsing error or an unrecognized `--format` value still
prints plain text to stderr, except an unreadable file, which still emits
the JSON envelope on stdout. The check is structural only: it never
judges semantic adequacy, cannot waive a finding, and passing it is never
orchestrator acceptance. For a valid return with a `recurrence: repeated`
finding whose `introduced_by_delta` is `yes` or `unknown`, the output also
carries one notice (the `notice` field under `--format json`) naming those
findings by position: the Round-2 halt rule may apply, so decide split or
redesign in `03-decisions.md` before the next implementer spawn. It is a
hint, neither a finding nor an authorization: whether an earlier fix already
addressed the class stays the orchestrator's judgment.

`recurrence` classifies each finding against earlier rounds on the same
task: `new` for a defect class not previously found here, `repeated` for
one that already appeared in an earlier round. On a task's first review
round every finding is `new` by definition. This is what feeds the
Review-round escalation budget's trigger
(in [review and recovery](review-and-recovery.md)).
`introduced_by_delta` records whether a finding is attributable to the reviewed delta: `no` requires a named base build and replay in `reproduction`, is transferred parenthetically in the `Description` field of `05-review-findings.md` without renaming `Severity`/`Decision`, and follows the ordinary gate; only `yes`/`unknown` participate in bounded-round rules.

`method_applied` echoes the `review_method` named in the briefing (see step
7 of the [detailed workflow](evidence-and-probes.md)); grounding-mcp parses the matching `method-applied[<round>]` marker.
The orchestrator records every returned value before acceptance, writes it
in the matching marker, and resupplies a mismatch or omission rather than
accepting it. `withdrawn`
lists each finding the reviewer proposed and then retracted under the
withdrawal rule (`rigorous` and `adversarial` only), with its reason;
emit `withdrawn: []` when nothing was withdrawn. In run mode `single`, `reproduction` also carries the result of the reviewer's duty to replay every named orchestrator probe; step 7 of the [detailed workflow](evidence-and-probes.md) states the rule, and no output field is added for it.

`runbook_notes` lists each deviation from an `authority: data` runbook, naming the
step and the implementer's recorded reason, and each diff to or addition of a
data runbook that does not take effect in the run; emit `runbook_notes: []`
when there is none. A note is not a finding; the runbooks paragraph of the
Subagent input contract states when a deviation is one. The orchestrator
records each note in `05-review-findings.md` (Residual Risks, never the
Findings table) and lists it in `06-handoff.md` (Known Risks).

## Task slicer output contract

```yaml
status: done | partial | blocked
role: task_slicer
summary:
  - ""
tasks:
  - id: T-001
    title: ""
    goal: ""
    acceptance_criteria:
      - ""
    relevant_files:
      - ""
    relevant_docs:
      - ""
    constraints:
      - ""
    suggested_tests:
      - ""
    allowed_changes:
      - ""
    forbidden_changes:
      - ""
    dependencies:
      - ""
    risk: low | medium | high
recommended_order:
  - T-001
open_questions:
  - ""
```

The orchestrator copies each task's goal, acceptance_criteria, relevant_files,
relevant_docs, constraints, allowed_changes, and forbidden_changes 1:1 into the
subagent input contract when delegating implementation, rather than inventing
new field values. The acceptance criteria stay the original strings.

Knowledge bundle docs in `relevant_docs`: for each configured knowledge bundle
(`knowledge` in `.ai/workflow/manifest.json`; default `docs/okf/`), every
bundle doc whose `sources` intersect the task's `allowed_changes` is listed in
`relevant_docs` with the bundle doc marker, written as `<doc path> (knowledge
bundle; sources: <intersecting sources>)`. The marker is the one annotation
that identifies a bundle doc entry; the task slicer writes it, and the
implementer and reviewer recognize bundle docs by it. Resolve each doc's
`sources` against its bundle's configured `repoRoot` and compare them with the
`allowed_changes` in that repository. A source intersects when
it names a path the task may change, a directory containing one, or a path
inside a directory the task may change; a source that is itself a directory
matches every path beneath it. Compute the
intersection with a bundle tool when one is available (for example `okf-kit
docs-for <bundle dir> <path>... --repo-root <repo root>`), or read each bundle
doc's `sources` frontmatter. A bundle tool is queried with concrete paths, so
first expand each directory or glob entry of `allowed_changes` to the tracked
files it covers (for example `git ls-files -- <entry>`); when reading the
frontmatter instead, match directory and glob entries against each source
directly. An entry whose expansion is empty (for example a directory the task
will create) is still queried: pass the entry itself alongside the expanded
paths, since a path that does not exist yet still matches a directory source
that contains it, or match the entry against the `sources` frontmatter
directly. A brace glob such as `src/{a,b}.ts` is not expanded by a pathspec
and is taken literally by a bundle tool, so expand it into its alternatives
first (for example by the shell) or match it against the `sources` frontmatter
directly. Query a bundle tool with paths relative to the bundle's `repoRoot`:
for a workspace bundle whose `repoRoot` is a repository inside the workspace,
strip that repository's workspace prefix from each `allowed_changes` entry and
run the expansion inside that repository (for example `git -C <repo root>
ls-files -- <entry>`), because an expansion prints paths relative to its
working directory and a workspace-relative path is read as a path beneath the
`repoRoot` and matches nothing; an entry outside that repository is not
queried against that bundle. Each such doc is also listed in `allowed_changes`,
so the implementer can re-stamp it. When `forbidden_changes` cover such a doc,
the slicer leaves it out of `allowed_changes` and records an open question for
the orchestrator instead. For a bundle whose docs live in a different
repository than its sources (a workspace bundle), the re-stamp commit is one
in the bundle's repository within the same task. This reuses `relevant_docs`;
the contract shape is unchanged.

## Advisor output contract

```yaml
status: done | partial | blocked
role: advisor
escalation_necessary: warranted | unwarranted
summary:
  - ""
options:
  - option: ""
    pros:
      - ""
    cons:
      - ""
    risk: low | medium | high
recommendation: ""
recommendation_reasoning: ""
confidence: low | medium | high
would_change_recommendation_if:
  - ""
open_questions:
  - ""
```

The advisor first checks whether the escalation was actually necessary
(`escalation_necessary`, `warranted` or `unwarranted`); when the answer follows trivially from the context
it was given, it says so plainly instead of manufacturing options to fill
out the shape. The advisor recommends; it does not decide, and a critical
risk still goes to the operator.

The optional `plan_and_route` block is a further top-level field of the same
return. With `diagnosis_request: true` in the briefing it is mandatory, and a
return without it is a misfire; without the request it is omitted.

```yaml
plan_and_route:
  consult_phase: pre_dispatch | post_failure
  failure_class: spec | design | execution_depth
  suggested_strength: same | stronger_model | strongest
  invariant: ""
  enforcement_site: ""
  out_of_scope:
    - ""
  falsifiable_assumptions:
    - id: A-1
      assumption: ""
      cheap_probe: ""
```

What the advisor puts into each field is in `advisor.md`. The orchestrator
acts on the block as follows:

- `failure_class: spec` means the question goes to the operator, as a
  merge-hold or a split, whatever `suggested_strength` says.
- It maps `suggested_strength` onto the installed leaves, as [delegation and
  tiers](delegation-and-tiers.md) says; the advisor names no leaf.
- The `falsifiable_assumptions` entries have the shape of the briefing field
  of that name, so it copies the ones it adopts into the implementer briefing.
