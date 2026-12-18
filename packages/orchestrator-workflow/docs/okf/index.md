# Knowledge bundle index

Curated OKF knowledge bundle for the `orchestrator-workflow` package (the
pilot bundle of the agent-dx monorepo; granularity is per-package by the
2026-07-16 decision). These docs capture cross-file semantics and invariants
that no single source file states on its own: how the run-state markers,
subagent contracts, review gate, installer fence, and model preselection
interlock. For feature-level reference, see the package `README.md`,
`INSTALL-AGENT.md`, and the reference docs under `docs/*.md` two levels up
(architecture, harnesses, `install-reference`, model routing, operator
install, role profile, run contracts, and the
`validate-review-report` and `validate-briefing` CLI references); these docs
deliberately do not duplicate them.

## Modules

- [Run-state lifecycle and machine-readable markers](run-state-lifecycle-and-markers.md),
  the `.ai/runs/` directory model and the three `solution-acceptance:`
  markers (run-base fails open, acceptance-recommendation and final-status
  fail closed) plus the findings-table header that backs them; since
  0.26.0 also the per-worktree `.ai/run` pointer and the keyed
  `run-base[<repo-basename>]` marker line for multi-repo runs, plus the note that
  there is one acceptance contract and no contract-selection marker.
- [Install fence mechanics](install-fence-mechanics.md), the marker-fence,
  hash-ledger, and manifest.json contract that makes `init`/`uninstall`
  idempotent, reversible, and safe against local edits and path traversal.
- [Model preselection and routing](model-preselection.md), how legacy
  `--models` choices and harness-specific `--routing` model/effort leaves are
  validated, persisted, and composed into Claude/opencode Markdown or Codex
  TOML definitions; it also covers profile/tier filtering, capability-aware
  Codex dispatch, offline catalog validation, and reinstall preservation.
- [Operator install and target registry](operator-install-and-registry.md),
  the operator-level home, its manifest schema and read states, the single
  locked read-modify-write API and its lock semantics, the target registry,
  and the `setup`/`apply`/`doctor`/`adopt` commands built on top of it,
  including the pin rule and how uninstall leaves the registry untouched.

## Invariants

- [Subagent contracts and the slicer-superset invariant](subagent-contracts-superset.md),
  the five role contracts (since 0.21.0's escalation-only advisor role;
  four before it), their read-only/writable split, where each I/O
  contract is duplicated and by which tests, the
  task-slicer-output-is-a-lossless-superset invariant, and the 0.11.0
  subagent misfire rule; its single acceptance contract is a list of
  criterion strings propagated 1:1 from slicer output to delegation.
- [Review gate and waiver semantics](review-gate-and-waivers.md), the
  review-never-skipped invariant: severity ladder, critical/high waiver
  rules, the Decision-column legend, and the three synced surfaces (policy,
  skill, templates) that enforce it.

## Maintenance

Each doc's `timestamp` means "last verified against sources", not "created
on". When a change touches a path listed in a doc's `sources:`, re-verify
the doc and re-stamp it (the package's own Hand off step 9 hook describes
exactly this loop), and add a line to [log.md](log.md). The warn-only
`okf-staleness` CI workflow surfaces drift on every PR without blocking.

Log entries record commands, verdicts and deltas (for example "green with
the four new tests"), not suite totals: a total describes exactly one tree
and goes stale on the next rebase or added test; the log records how
that class recurred on one change. Prefer string-anchored
citations over bare line ranges for the same reason: only anchored
citations are covered by the in-repo docs-consistency guard.

`CHANGELOG.md` is cited by heading, never by line number:
`CHANGELOG.md:#[0.32.0]` or `CHANGELOG.md:#[0.31.0]`, with a
`#"..."` content anchor added when the cited text is a specific line.
Cite a populated version heading rather than `[Unreleased]` in an
example: the section right after a release is empty by construction,
so an example citation into it trips okf-kit's `heading-section-empty`
warning until the next bullet lands.
A bare `CHANGELOG.md:N` citation shifts under every entry added above
it (agent-dx task b50fd903: 38 added lines forced two re-points and
four re-stamps in one round); the heading form resolves against the
section instead of a line offset and survives that churn (agent-dx
task 25dfbf57, resolved by okf-kit 0.10.0). This rule applies to
`CHANGELOG.md` citations only. The active log.md may not carry a line
number at all (see the log rule below); the older entries that do sit in the
archive.

A citation-sibling-drift guard (also in `test/docs-consistency.test.ts`)
checks a class the anchor guard above cannot: a citation that resolves and
anchors correctly on its own but names the wrong sibling among near-identical
citations. It flags (a) the same `file:range#anchor` cited twice in one
paragraph, (b) a string anchor's text also occurring, uncited, WITHIN
`SIBLING_GUARD_WINDOW` (20) lines of the same target while the paragraph
cites a sibling range of that file, and (c) a string anchor's text also
occurring, uncited, MORE than `SIBLING_GUARD_WINDOW` lines away, with no
sibling-citation precondition (task agent-dx 5801bc29): a lone citation to a
call site whose anchor text also matches that identifier's own definition
site, far outside any window a nearby sibling citation would expose, is
exactly the class rule (b) cannot see. `SIBLING_GUARD_WINDOW` is the shared
boundary both rules read: rule (b) looks inside it, rule (c) looks outside
it, so no target line can ever trigger both at once. That partition governs
which rule a duplicate falls into once a citation is a candidate for one of
them; it is not full joint coverage: a sibling-free citation (rule (b)'s own
precondition unmet) whose anchor also occurs, unclaimed, WITHIN the window
is reported by neither rule (fix-round-2, agent-dx 5801bc29, review finding
L2) -- a known, accepted gap, pinned by a negative-control fixture in the
guard's own test. Any of the three can be
allowlisted in the guard's own test. An allowlist entry is accepted only on
an independent review classification of the hit, never on the reading of
whoever wrote or re-pointed the citation, and it records both the geometry
it was cleared against (the uncited line, or the doc line the repeat sits
on) and a one-sentence claim a reviewer can falsify by reading exactly those
lines, naming what the citing sentence describes and why the cited line, not
the uncited sibling, is its evidence; a test re-checks that recorded
geometry against the current files, so an exemption whose situation changed
fails instead of quietly covering a different one, and a second, separate
check (fix-round-2, review finding M2) rejects a claim carrying the one
known content-free template ("... repeats the byte-identical statement at a
wholly separate site the citing sentence never names") outright, since real
geometry alone is not the same as a checkable reason. The classification
itself belongs in the log, with
the round that produced it (the classifications made before the split sit in
the archive below). Rule (c)'s own allowlist entries additionally
paraphrase rather than quote a target line's exact text whenever that
target is `test/docs-consistency.test.ts` itself: quoting it verbatim would
add another occurrence of that text to the very file the guard reads,
possibly tripping the guard against an unrelated citation into the same
file (see the archive's agent-dx 5801bc29 entry for the case this caught). Since
fix-round-2, this is also mechanically enforced, not just a written
convention: the guard blanks the allowlist array's own line span (located
by its own markers, not a hand-maintained line number) out of any scan of a
target file that contains it, so text inside the array does not manufacture
a target-file occurrence (a test pins the one-declaration precondition).

[log.md](log.md) itself is excluded from `ANCHOR_OKF_DOCS` and from both
guards above, and its bundle-specific path-less continuation citation form
is invisible to okf-kit's own grammar too, so a citation-shaped historical
value written into a log entry would otherwise be checked by nothing. The
log therefore carries no line-number citation at all, and a third guard
(also in `test/docs-consistency.test.ts`) fails one: a backticked path with
a line or a range, with or without an anchor, and the path-less
continuation form. A historical value belongs in plain prose ("moved to
lines N through M") instead. The guard reports the log line it found and
cannot pass on a missing or empty log. The entries written before that rule,
the ones that cite files by line number, sit unchanged in
`docs/okf-archive/log.md`, outside this bundle: no okf-kit rule and no
guard reads it, its line numbers are historical, and nobody re-points them
(`okf-kit repoint --include-log` stays available for a bundle that keeps
citations in its log, but this bundle no longer does). A pull request that
adds a line to `CHANGELOG.md` therefore touches neither the log nor the
archive.

This bundle's live, backtick-wrapped, anchored path-less continuation
form (`` `:N-M#"anchor"` ``, used in [model-preselection.md](model-preselection.md))
is recognised by no okf-kit rule: `citations-resolve`'s `CONT_COLON_RE`
needs its closing backtick immediately after the digit range, and
`SHORT_FORM_COLON_RE` excludes a match right after a backtick, so okf-kit
sees these citations as nothing at all. It is guarded only by this
package's own citation-sibling-drift guard above (task agent-dx
27c4f709, decided bundle-local; see okf-kit's README "Citation resolution
(citations-resolve)" section for the same statement and the who-pays).
Port trigger, restated from task agent-dx b50fd903's "Citation-sibling-drift
guard, okf-kit-porting decision" CHANGELOG entry: a second fleet bundle
observed carrying real sibling-citation drift in a review pass (not merely
plausible in the abstract) reopens the port decision.
