## Spec handover

A run can bind itself to one approved spec, or use a spec as an advisory
extra verification layer. This reference is the one definition site of the
`spec` marker in `00-goal.md` (three forms: `none`, bound, advisory), of the
spec interrupt and its `interrupt_reason` vocabulary, and of the reviewer's
spec duty. A run without the marker, or with `ref = none`, is an ordinary
run: nothing here changes it.

### The spec marker

`00-goal.md` carries the spec marker on its own line below the `outward`
marker and its description comment, shipped with its default value:
`<!-- spec: ref = none -->`. The bound form names the spec on the same
line: `<!-- spec: ref = <spec-dir>@<commit>, digest = sha256:<hex> -->`.
The two values are the ones the spec tool's export for this workflow
prints: `ref` is the spec reference, a spec directory and the commit the
spec is read at, and `digest` is the digest of the spec's normative layer
at that commit. One spec per run. A missing marker, or `ref = none`, means
no spec is bound and the run behaves exactly as an unbound one; more than
one `spec` line, or a line that is none of the `none` form, the bound form
and the advisory form below, blocks the run rather than being ignored.

A bound spec is fixed: no task of the run edits the spec's normative
files. When the orchestrator briefs the roles, it names `spec_ref` and the
digest in every briefing's `constraints`, briefs the task slicer with the
spec tool's export itself so the acceptance criteria and test-plan rows
arrive as data, and lists the spec's files in every task's
`forbidden_changes`. Only `run check` reads the marker, for its shape (and, for an advisory marker with `--spec-repo`, its freshness in git): the orchestrator and
the roles act on it, exactly as with the other record markers.

### The advisory marker

The third form, `<!-- spec: advisory = <spec-dir>@<commit> -->`, names a
spec directory and a commit, with 7 to 40 lower-case hex digits and no
digest. The spec tool's check runs on a checkout of the spec at that
commit; the commit is the provenance record. It uses a spec tool as an
extra verification layer: the spec is not the implementation contract and
need not be merged. A digest
suffix, upper-case hex, a commit of fewer than 7 digits, or `advisory = none`
is malformed, and an advisory line next to any other `spec` line is a
duplicate; both block the run. `orchestrator-workflow run check --spec-repo
<dir>` warns, never blocks, when the pinned commit is unknown, not an ancestor
of HEAD, holds no such spec directory at the pin, or is older than a later
commit that touched the spec directory, so a spec that moved after the pin
shows up before the briefings quote it. The spec directory is relative to the
top level of the spec repository's work tree, not to the workspace that holds
the run.

An advisory run has no spec interrupt, no digest duty, no `spec_ref` in
briefings and no `forbidden_changes` entry for the spec's files, and the
implementer's `interrupt_reason` stays `none`. Findings the spec tool
raises are recorded in `05-review-findings.md` at most as `medium`. The task
slicer's return is checked against the spec with the spec tool's
completeness gate (with spec-gate: `spec-gate export <draft-dir> --check
<file>`). That check requires every qualified acceptance-criterion id
`<spec-id>#AC-n` and every qualified test-plan id `<spec-id>#TP-n` to appear,
so the slicer briefing requires both forms; `export --format ow` refuses
a draft, so the orchestrator writes the slicer briefing by hand. The handoff lists the spec's open questions and
the state of the spec tool's ledger.

### The spec interrupt

An implementer in a spec-bound run implements the spec; it does not edit
the spec to fit what it thinks the spec should have said. When the spec
itself is the problem, the implementer stops: it returns `status: blocked`
with `interrupt_reason` set to exactly one of `contradicts-acceptance`
(the spec conflicts with its own acceptance criteria), `unsolvable` (the
spec as written cannot be implemented), or `too-many-open-questions`
(answering them is a spec decision, not an implementation decision). The
implementer output contract spells the field once, identically in both
copies:

```yaml
interrupt_reason: none | contradicts-acceptance | unsolvable | too-many-open-questions
```

The field is `none` on every other return, and an unbound run always
returns `none`.

The spec interrupt takes precedence over a falsified assumption of the
briefing: when the assumption turns out false in a way that contradicts the
bound spec or makes its acceptance unsolvable, the implementer returns the
interrupt with the reason that fits. The assumption return of
[review and recovery](review-and-recovery.md) applies only with
`interrupt_reason: none`.

On an interrupt the orchestrator stops the run's remaining spec-bound
tasks, records the reason as a row in `03-decisions.md`, and hands the
reason to the operator in the handoff, whose final status is `blocked`.
The next step is a new spec run, which the operator starts with the spec
tool once it has read the reason; the interrupted run keeps its
`00-goal.md` marker and its run files as the history of what was tried,
and it is the spec tool, not the kit, that marks the old spec superseded
in the new spec run. The kit never starts a spec run itself.

### The reviewer's spec duty

In a spec-bound run the reviewer checks the spec state at the head of the
delta instead of trusting the implementer's account of it. It runs the
spec tool's final lint and its digest at the head: the final lint must
report no error, and the digest it prints must equal the marker's digest.
A final-lint error at the head, or a digest other than the marker's, is
a high finding that blocks acceptance, waivable only with the recorded
rationale the review gate requires for a high. For each red-first
test-plan row the spec carries, the reviewer also checks that the red
run fails for the reason the row states, beyond what the row's
`fail_match` alone would prove: a test that is red for the wrong reason
is not evidence. A check that could not run (for example the spec tool
is not installed where the review runs) is a high finding named
"spec check not run": it blocks acceptance the way any high does, and
the orchestrator may waive it only with the recorded rationale the review
gate requires for a high. It is never read as a pass.

The commands belong to the spec tool and travel as data; with the spec-gate
tool they are for example `spec-gate lint <spec-dir> --final --repo .
--default-ref <target-branch-ref>` and `spec-gate digest <spec-dir>
--repo .`. The `<target-branch-ref>` placeholder is the full git ref name
of the target branch (for example `refs/remotes/origin/main`), not the
marker's `ref`, which is `<spec-dir>@<commit>` and names which spec
directory and commit to check. The duty itself is tool-agnostic: a clean
final lint at the head and a digest equal to the marker's, from whichever
spec tool exported the marker's values. No reviewer output field is
added: every outcome lands as a finding.

### Closure

Closing the bound spec stays the spec tool's: the orchestrator runs that
tool's closing check at the head and records its output in
`06-handoff.md` as recorded evidence. The closing check says
for each test-plan row whether the recorded evidence proves it; with the
spec-gate tool it is `spec-gate closure`. Two other checks of the spec tool
answer other questions: its approval check (`spec-gate approve-check`) says
whether the spec is approved, and its drift check (`spec-gate drift`) lists
the paths the spec's non-goals and bindings name that changed since the
spec's base commit. The kit's own `run check --close` is about the run files,
not about the spec. The kit adds no fourth touch point
beside the three this file defines: the marker binds the spec, the
interrupt reports a wrong spec, and the reviewer's spec duty proves the head;
closure travels as evidence beside the rest. That holds for the bound form;
the advisory form adds handoff evidence only.

### Red-first evidence across the merge

Red-first evidence is made before the implementation, not with it: the tests
a `red-first` test-plan row needs are committed on their own, in a commit
that changes no production file, before the commit that turns them green, and
the red run is recorded at that commit. The head of the delta decides what the
closing check may count, so the merge of the work must keep those commits
reachable from the default branch: a merge commit and a rebase do, a squash
does not, and the closing check lists the red envelope as ignored
`not-on-head`, which leaves the row unproven. How the counting works,
including the reason codes behind that symptom, is the spec tool's and is
stated once in its closure docs (with the spec-gate tool, the `docs/closure.md`
beside it); nothing here repeats them, and which role writes that test-only
commit is not decided here.

### Test file of a red-first row

A red-first row that needs a selector of its own is a valid reason for a new
test file under T3 of the [test rules](test-rules.md).
