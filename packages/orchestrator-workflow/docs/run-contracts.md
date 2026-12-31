# Run contracts: acceptance criteria and decision authority

Reference for the acceptance-criteria contract and the
`03-decisions.md` decision-authority record that the installed run templates
carry. See the [package README](../README.md) for the rest of the run-state
layout.

## Acceptance criteria

There is one acceptance contract. Each task carries `acceptance_criteria` as a
plain list of strings: in the task slicer's output, in `02-tasks.md`, and in the
delegation input the orchestrator sends an implementer or reviewer. The
orchestrator copies them from the task unchanged. Implementers report check
results in `tests.executed` and `summary`, each with a recorded verify envelope
or the exact command plus its exit code; reviewers check those claims against
the envelope or command output. Review findings and orchestrator acceptance
stay separate from the implementer's evidence.

The earlier frozen `acceptance-baseline/v1` contract (a baseline identity with
structured criterion records and per-criterion evidence references) is no longer
supported. Version 0.45.x was the last release that supports it; see the
changelog for how to handle a run that recorded it.

## Decision authority

`03-decisions.md` records decisions with an ID, trigger/evidence, decision,
accountable authority/source, consequences, and an optional superseded
decision. It documents real approval evidence; it does not grant authority.
A reviewer recommendation does not equal orchestrator acceptance, and only
the operator may authorize a critical waiver.

## Spec handover

A run whose `00-goal.md` carries a bound `spec` marker (the shipped default
`<!-- spec: ref = none -->` binds nothing; the advisory form
`<!-- spec: advisory = <spec-dir>@<commit> -->` binds nothing either and the
spec check is no gate; the bound form names a spec directory
and the commit the spec is read at, with the digest of the spec's normative
layer there) uses the two contracts above unchanged in shape and gains spec
touch points. Its `acceptance_criteria` and its test-plan rows arrive as data
from the spec tool's export, which the orchestrator briefs the task slicer
with, so the acceptance-criteria contract above applies to them unchanged. The
implementer's output contract carries one extra field,
`interrupt_reason`, which is `none` on every other return and one of
`contradicts-acceptance`, `unsolvable`, or `too-many-open-questions` together
with `status: blocked`; the orchestrator records the interrupt as a row in
`03-decisions.md` and hands the reason to the operator. The reviewer's spec
findings (a final-lint error at the head, a digest other than the marker's, a
spec check that could not run) use the existing finding fields, each a high
finding that blocks acceptance and is waivable only with the recorded rationale
the review gate requires for a high. This section restates only how a spec-bound
run lands in the contracts above: the installed skill reference
[`spec-handover.md`](../assets/skill/references/spec-handover.md) stays the
single definition site of the `spec` marker, the `interrupt_reason` vocabulary,
and the reviewer's spec duty, and closing the bound spec stays the spec tool's.

## Closing check

`orchestrator-workflow run check [<run-dir>] --close` does everything `run check`
does and also reads `05-review-findings.md` and `06-handoff.md`, so the
orchestrator learns before the handoff whether the run is closed completely. It
reports, each as a finding (exit 1): a `final-status` marker (handoff) or an
`acceptance-recommendation` marker (review) that is missing, `TODO`, malformed
or not accepting (`accepted`, `accepted_with_notes`; `accept`,
`accept_with_notes`; case ignored); each findings-table row with severity
`high` or `critical` whose Decision is not `accepted` or `defer`; a findings
section with content but no table; and the shipped placeholder row when no row
with a concrete severity (`low`, `medium`, `high`, `critical`) exists. Every
table whose header row has a Severity and a Decision cell counts, wherever it
stands in the file. These are the verdict rules of the completeness reader in
grounding-mcp (`readOwRunCompleteness` and `scanFindings`); the kit has no
dependency on it. Without `--close` nothing changes. Deviations from that
reader, each the stricter or the simpler reading:

- No prose fallback: the reader accepts the value line under `## Final Status`
  or `## Acceptance Recommendation` when a file has no marker; `--close` reports
  a missing marker whatever the prose says.
- No review-method axis: the reader also compares the `review-method` and
  `method-applied` records of each review round; `--close` does not read
  them. It always prints a `note:` line saying so (code
  `review-method-not-read`, also in the JSON `notes`), whatever the review file
  contains, so an ok does not cover that axis; the note changes neither the
  findings nor the exit code.
- No run-base binding and no active-run resolution: `run check` checks the
  markers of `00-goal.md`, and the run directory is the one named to the
  command. A run with `run-base = none` (it binds no repository) closes like
  any other; that it accepts no repository change is for the completeness
  reader to enforce, which holds only while no other run-base value stands
  beside `none` (`run check` reports one as a finding).
- A review or handoff file over the 8 MiB read limit is not read: its marker is
  reported as not read (`acceptance-recommendation-not-read`,
  `final-status-not-read`), next to the `file-too-large` finding `run check`
  gives with or without `--close`.
- Findings carry a line number where the file has one to name.
