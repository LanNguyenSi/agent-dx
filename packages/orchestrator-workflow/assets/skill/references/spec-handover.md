## Spec handover

A run can bind itself to one approved spec. This reference is the one
definition site of the `spec` marker in `00-goal.md`, of the spec interrupt
and its `interrupt_reason` vocabulary, and of the reviewer's spec duty. A
run without the marker, or with `ref = none`, is an ordinary run: nothing
here changes it.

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
one `spec` line, or a line that is neither `none` nor the bound form,
blocks the run rather than being ignored.

A bound spec is fixed: no task of the run edits the spec's normative
files. When the orchestrator briefs the roles, it names `spec_ref` and the
digest in every briefing's `constraints`, briefs the task slicer with the
spec tool's export itself so the acceptance criteria and test-plan rows
arrive as data, and lists the spec's files in every task's
`forbidden_changes`. No kit code reads the marker: the orchestrator and
the roles act on it, exactly as with the other record markers.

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

The field is `none` on every other return, and an unbound run never sets
it.

On an interrupt the orchestrator stops the run's remaining spec-bound
tasks, records the reason as a row in `03-decisions.md`, and hands the
reason to the operator in the handoff, whose final status is `blocked`.
The next step is a new spec run, which the operator starts with the spec
tool once it has read the reason; the superseded spec run keeps its marker
and its files as the history of what was tried. The kit never starts a
spec run itself.

### The reviewer's spec duty

In a spec-bound run the reviewer checks the spec state at the head of the
delta instead of trusting the implementer's account of it. It runs the
spec tool's final lint and its digest at the head, against the marker's
`ref`; the final lint must report no error, and the digest it prints must
equal the marker's digest. A lint error, or a digest other than the
marker's, is a finding. For each red-first test-plan row the spec carries,
the reviewer also checks that the red run fails for the reason the row
states, beyond what the row's `fail_match` alone would prove: a test that
is red for the wrong reason is not evidence. A check that could not run
(for example the spec tool is not installed where the review runs) is a
high finding named "spec check not run": it blocks acceptance the way any
high does, and the orchestrator may waive it only with the recorded
rationale the review gate requires for a high. It is never read as a pass.

The commands belong to the spec tool and travel as data; with the spec-gate
tool they are for example `spec-gate lint <spec-dir> --final --repo .
--default-ref <ref>` and `spec-gate digest <spec-dir> --repo .`. The duty
itself is tool-agnostic: a clean final lint at the head and a digest equal
to the marker's, from whichever spec tool exported the marker's values. No
reviewer output field is added: every outcome lands as a finding.

### Closure

Closing the bound spec stays the spec tool's: its final approval check at
the head is that tool's own output, and the host copies that output into
the handoff as recorded evidence. The kit adds no fourth touch point: the
marker binds the spec, the interrupt reports a wrong spec, the reviewer
duty proves the head, and closure travels as evidence beside the rest.
