# Review Findings

## Review Summary

<!-- Short summary. -->

<!-- review-method[<round>] = normal|rigorous|adversarial -->
<!-- method-applied[<round>] = normal|rigorous|adversarial -->
Method: normal | rigorous | adversarial (the `review_method` named in this
round's briefing and the `method_applied` the reviewer returned). Write one
declaration per line. A filled `Method:` value may be followed only by
end-of-sentence punctuation or one balanced, non-nested parenthetical aside.
## Findings
<!-- The Severity and Decision column headers below are load-bearing: the orchestrator-workflow completeness reader locates this table by its header row and verifies unresolved findings from those two columns. Do not rename or drop them. -->
<!-- Decision legend: a high/critical finding counts as RESOLVED (the completeness gate passes) only when its Decision is `accepted` (finding addressed or consciously accepted) or `defer` (recorded as a tracked follow-up). Every other value (`fix`, `reject`, blank, `open`, `TODO`) leaves the finding unresolved and ARMS the gate until you change the Decision to `accepted`/`defer` or drop the finding. This mirrors grounding-mcp's RESOLVED_DECISIONS = {accepted, defer}; keep the two in sync. -->
| Severity | Category | Description | Suggested Fix | Decision |
|---|---|---|---|---|
| low/medium/high/critical | correctness/architecture/security/tests/maintainability/performance/docs | <!-- finding --> | <!-- fix --> | accepted/defer |
<!-- This legacy five-cell table and placeholder row are the shipped template, not a finding: the orchestrator-workflow completeness reader matches the row byte-for-byte and fails the completeness gate closed when it survives untouched with no concrete finding row, the same way a `TODO` marker does. During findings transfer (step 7), replace this row with each reviewer finding and record its attribution parenthetically in the Description field as `(introduced_by_delta: yes|no|unknown)`. For a genuine zero-findings review, delete this row instead — a header row with no data rows is a valid, complete table; leaving this row next to real finding rows is also fine. This mirrors grounding-mcp's placeholder-row detection; keep the two in sync. -->
<!-- A `no` classification requires the named base build and replay recorded in the reviewer's `reproduction`; it follows the ordinary finding gate, while only `yes`/`unknown` feed bounded-round halt and escalation guidance. The load-bearing Severity and Decision headers remain unchanged. -->

## Missing Tests

- <!-- missing test -->

## Residual Risks

- <!-- risk; also each `runbook_notes` entry the reviewer returned, which is a note, not a finding, so it never goes in the Findings table -->

## Acceptance Recommendation

accept | accept_with_notes | fix_required | reject

<!-- solution-acceptance: acceptance-recommendation = TODO -->

<!-- Reproduction note: when a finding rests on empirical or probabilistic evidence (flake rates, benchmarks, "n runs green", performance/timing numbers), record the reviewer's independent reproduction (method, sample size, result vs. the implementer's claim) in the reviewer output contract's `reproduction` field (the skill's `references/evidence-and-probes.md`, workflow step 7). Deterministic checks (a single test run, tsc, lint) do not require it. -->

<!-- Recurrence note: each finding in the reviewer output contract also carries a `recurrence` field (new or repeated), letting the orchestrator read the Review-round escalation budget's trigger (the skill's `references/review-and-recovery.md`, Review-round escalation budget) off the reviewer's own return instead of reconstructing it by hand. A repeated finding here is what feeds that budget's round count. -->
