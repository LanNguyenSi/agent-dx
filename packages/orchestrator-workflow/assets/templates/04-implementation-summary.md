# Implementation Summary

## Status

not_started | in_progress | done | partial | blocked

## Completed Tasks

- <!-- T-001 -->

## Changed Files

| File | Reason |
|---|---|
| <!-- path --> | <!-- reason --> |

## Test Evidence

### Executed

- <!-- command/result -->

### Added or Updated

- <!-- test file -->

### Not Executed

<!-- Explain why, if applicable. -->

### Mutation Probes

One row per probe. The full definition (file, anchor, before, after, how the
mutant was verified applied, expectation, restoration) stays out of the row:
Definition names the path of the saved implementer return or the runner's
result file, a resolved immutable plan-and-result reference (the Persisted
probe plans section of the skill's `references/evidence-and-probes.md` says
what it carries and when it counts), or a fenced block under the table (any run
mode). Before filling the row, save the return or result file under the run's
`evidence/`, unless the run already keeps it as a file. A definition not
reachable there counts as not recorded; an older row that holds its definition
inline still counts as recorded.

| Round | Mutant and File | Result | Killing Test File | Definition |
|---|---|---|---|---|
| <!-- round --> | <!-- mutant_and_file --> | <!-- result --> | <!-- killing_test_file --> | <!-- definition --> |

### Class Closure

One row per fix round (any round after the task's first) that fixed a review
finding: the defect class it closed, the search command run to enumerate other
sites of that class (blank when `Closure Kind` is not `enumerated`), the sites
the search found (blank when `Closure Kind` is not `enumerated`), and the
closure kind (`enumerated | source`) the implementer reported in
`class_closure`; `not_applicable` never appears in this table, since a row
exists only for a round that fixed a finding, never for the task's first round.
An unclosed site of the row's class is named in Risks / Notes with the reason.

| Round | Class | Enumeration Command | Sites | Closure Kind |
|---|---|---|---|---|
| <!-- round --> | <!-- class --> | <!-- enumeration_command --> | <!-- sites --> | <!-- closure_kind --> |

## Runbooks Consulted

<!-- Run mode `single` only, where the orchestrator is also the implementer:
one entry per runbook the run's selection row in `03-decisions.md` lists, with
the fields of the implementer's `runbooks_consulted` return: its path, the
checklist steps followed, and each deviation with the step and the reason.
Other run modes leave this section as is; each implementer's return carries
the record there. -->

- <!-- runbook path; steps followed; deviations (step: reason), or none -->

## Risks / Notes

- <!-- note -->

## Integration

<!-- Batch runs only (run mode `batch`); leave as is otherwise. Per merged
slice: branch or worktree, merge order, conflicts and how they were resolved,
and the check outcomes on the integrated tree. -->
