## Workflow

This is the detailed workflow for planning, implementation, review, acceptance,
and handoff. For run setup read [run state and harness](run-state-and-harness.md);
for misfires, recovery, halts, and escalation read
[review and recovery](review-and-recovery.md).

For a non-trivial change, run the full flow below. For a trivial change, do
the work directly, review it, and still leave a short handoff; skip the run
directory and the subagents.

1. **Understand the goal.** Create the run directory and fill `00-goal.md`,
   including the run-base marker (see Run state): operator request, goal,
   non-goals, constraints, assumptions, open questions. Write the `.ai/run`
   pointer (see Run state) in every worktree the run touches. `orchestrator-workflow run new` and `run bind` do both.
   If the task can proceed on reasonable assumptions, proceed without blocking.
2. **Discover (optional, read-only).** When the goal, the solution, or the
   terrain is unclear, send the explorer subagent before planning. Have it
   check for a curated knowledge bundle (each one configured via `knowledge`
   in `.ai/workflow/manifest.json`; default `docs/okf/`, typically a
   directory with an index) before mapping terrain by hand, treating any claims found
   there as leads to verify, not as ground truth, and prefer a connected
   semantic code-search tool over raw grep for orientation questions; when a
   structural code-search tool is available, prefer it over text grep for
   symbol lookups (callers, definitions). Fold its findings into a "Terrain"
   section of `01-plan.md`. Skip this step when the change is well
   understood. If the explorer surfaces a question only the operator can
   answer, ask the operator instead of guessing. Under a `minimal` profile
   there is no explorer subagent to send; run this step inline with the same
   contract instead.
3. **Plan.** Fill `01-plan.md`: approach, affected areas, risks, test strategy,
   rollback considerations where relevant. Also select the runbooks that
   apply and record the selection, as the runbook selection section of
   [trust and outward](trust-and-outward.md) defines.
4. **Slice tasks.** (Steps 3 to 6 are written for the default run mode; Run mode section of run-state and harness says what changes in the other two modes.) For non-trivial changes, fill `02-tasks.md`. Delegate to
   the task-slicer subagent when the change is large enough to benefit. Each
   task carries: id, title, goal, acceptance criteria,
   relevant files, relevant docs, constraints, suggested tests, allowed changes, forbidden
   changes, dependencies, risk. A high-risk task whose acceptance criteria
   allow recording the divergence instead of changing behavior, so its
   outcome is undetermined at slice time (for example, phrased along the
   lines of "... or record the divergence as a deliberate, documented
   boundary"), is planned as its own PR (its own independently shippable
   unit) by default, not bundled with a lower-risk sibling task whose
   shipping should not wait on it. Under a `minimal` profile there is no
   task-slicer subagent to delegate to; slice the tasks inline yourself with
   the same contract. Copy the [test rules](test-rules.md), unedited and with
   their heading, into the slicer briefing, and in the inline case apply them
   yourself.
   A task with an open design boundary (state ownership, a concurrency
   contract, a class-wide invariant) names it in `open_questions` and carries
   a stop condition in `constraints`. When you slice inline, record the
   boundary in `03-decisions.md` and the stop condition in the task's
   constraints.
   For every identifier, config value, build context, or documented command
   the task will change, enumerate every file and doc site that references it
   in `relevant_files` or `relevant_docs`, with an annotation for a site the
   task will not edit.
   Every configured knowledge bundle doc whose `sources` intersect the task's
   `allowed_changes` goes into `relevant_docs` with the bundle doc marker and
   into `allowed_changes`, as contracts.md defines, so the task that changes a
   source re-verifies and re-stamps its doc itself, in the same commit as the
   source change, or in a later commit of the same task.
5. **Validate tasks.** Check the slices are independently understandable, small
   enough, testable, ordered correctly, and aligned with the goal. Fix the
   slicing before any implementation starts.
6. **Delegate implementation.** Send each implementer subagent one narrow task
   contract (format below). Name the runbooks selected for the task in its
   `runbooks` field, as contracts.md defines. Name the checks the implementer
   runs in the briefing (`acceptance_criteria` for what must pass,
   `constraints` for the exact command), and treat any repository command as
   the Repository commands section below says. Pick the implementer tier as
   [delegation and tiers](delegation-and-tiers.md) says, including its
   `implementer-low` exclusion. Copy the [test
   rules](test-rules.md), unedited and with their heading, into every
   implementer briefing after its YAML block; in run mode `single` the
   orchestrator applies them itself when it implements. When a
   task's acceptance rests on a test that must fail without the change, name
   the mutation probes to run in the task assignment; the implementer reports
   each one in the output contract's `mutation_probes` field (apply the mutant
   for real, observe the named test fail, restore, re-verify). Hold the
   implementer's report to the claim-only-what-was-measured rule too: treat any
   verification claim there that is not backed by a check it actually ran as
   unverified. The installed `implementer.md` prompt has the implementer cite
   a coverage gate's threshold and pass/fail counts, not a run-specific
   coverage percentage, since branch
   coverage can vary between runs of
   the same commit. On any round after the task's first, the briefing also names
   every mutation probe named in an earlier round of this task (on the
   task's first round there are none), drawn from the run's
   `04-implementation-summary.md`, naming each by its mutant definition
   (file, anchor, before, after), read where the row's Definition column
   says, not merely by its id; a probe whose definition the template counts
   as not recorded cannot be replayed and is
   `not_applicable` (reason: `no definition recorded`), not a regression.
   The implementer replays each one, not only the round's new probes,
   before the next reviewer spawn, and reports each in `mutation_probes`
   with the evidence fields plus `replayed: true`. A narrow round is briefed as the Narrow rounds section of [review and recovery](review-and-recovery.md) says: its implementer replays only the earlier probes that section's replay scope reaches and reports the others as skipped. A replayed probe whose
   `expectation` is now `violated`, or which can no longer be applied
   (reason: `target text no longer present`), is the regression signal;
   `result` alone is not: reported as such (`result` `survived` or
   `not_applicable` with the reason) and resolved before the next reviewer
   spawn. Record meaningful decisions in
   `03-decisions.md` and consolidate evidence in
   `04-implementation-summary.md`, recording each probe the implementer
   reports as a row in `04-implementation-summary.md`'s Mutation Probes
   subsection: the round it was named in, the mutant and its file, the result,
   the killing test file, and where the full definition is. The text above
   that table says what the Definition column may name and what to save before
   filling a row. Before transferring a probe
   row, compare each copied field with the quoted verdict and each derived
   field with its stated declaration and evidence. An explicit absence of
   a machine-readable verdict requires the manual comparison, not resupply
   of a nonexistent verdict. On a mismatch or missing required evidence,
   obtain corrected evidence from the implementer or rerun the probe in
   isolation, record the action in `03-decisions.md`, and keep the row
   blocked from transfer until the comparison succeeds; if the evidence
   cannot be obtained, record the unresolved proof rather than repeatedly
   requesting an unavailable verdict. Never invent a verdict, override a
   supplied field, or fill an unsupported derivation. Apply the same
   evidence reporting and comparison to probes you run yourself before
   recording their rows in `04-implementation-summary.md`. When the diff will touch
   `.github/workflows/**` or an `action.yml` or `action.yaml` at any depth (an
   implementer briefing judges this from the task's allowed changes, a reviewer
   briefing from the actual diff), copy [GitHub Actions replay
   rules](github-actions-replay.md), unedited and with its heading, into the
   briefing after its YAML block; leave it out of every briefing for a diff
   that touches none of those paths. The rules replay any added or changed
   GitHub Actions `run:` step locally, and they travel inside the briefing so
   the role is never sent to look them up. In run mode `single`, where no implementer briefing exists, the orchestrator applies the implementer part of those rules itself to such a diff before it records the change as tested.
   Repros, hang probes, fuzz loops, and ad-hoc runs against adversarial or
   circular fixtures, including the orchestrator's own runs, follow the
   installed `implementer.md` prompt's bounded-run rule: own process
   group, hard timeout, memory cap, group kill on either limit, and a
   leftover-process check afterwards.
   The implementer briefing of a change that follows an advisor's plan states
   the plan's invariant in `constraints`.
   A `blocked` return that cites a falsified assumption also gets the handling
   of the Falsified assumptions section of [review and
   recovery](review-and-recovery.md).
   After each implementer return, mechanically cross-check its self-report
   against AGENTS.md's Outward-facing actions rule. Any command in this
   cross-check may be replaced by the host's equivalent.

   Bases (never the run-base, whose range also holds earlier tasks and
   upstream work merged after it):

   - `commits` comparison: the round's task base, which this round's assignment
     names as the implementer's `<base>` (first round: the sha the task branch
     started from; later round: the previous round's reviewed head).
   - Ref check: the task's first-round base, so a ref at an earlier round's
     commit stays covered.
   - When handing a round over, record its task base and the remote default
     branch's sha at that moment (`git rev-parse <remote>/<default-branch>`
     right after `git fetch <remote>`).

   Checks:

   - Compare `git rev-list --reverse <task-base>..<task-branch>` with the
     returned `commits` field.
   - List the remote's refs (`git ls-remote <remote>`). Flag every branch or
     tag whose sha (peeled for an annotated tag) lies in
     `<first-round-base>..<task-branch>` and is not reachable from the
     default-branch sha recorded at this round's handover (e.g. the shas `git
     rev-list <task-branch> ^<first-round-base> ^<recorded-default-sha>` lists),
     unless the orchestrator moved that ref to that sha itself (its own push, or
     a host-side merge it performed). The recorded sha decides, not the current
     default branch: task commits pushed to the default branch are still
     flagged, upstream work the task branch took in up to that sha is not, and
     a ref at a commit that reached the default branch after the handover is
     flagged like one at the task's own commits. Without a recorded sha, judge
     reachability from the first-round base, which errs toward a flag.
   - Compare an existing task-branch ref with the sha the orchestrator last
     pushed there; its existence alone is not a misfire.
   - Confirm no pull request exists on the task branch that the orchestrator
     did not open itself (`gh pr list --head <branch>`).

   | Finding | Classification |
   | --- | --- |
   | `commits` mismatch, or a return reporting an outward action as executed | Misfire: do not fold it into run state as evidence; recover it under the subagent misfire rule. |
   | Flagged ref | A signal to investigate, not a misfire by itself: first establish who moved it (e.g. host push or audit events, or ask the operator). When that cannot be established, treat the ref as a misfire and report it to the operator. When a subagent of the run moved it, the end of this step applies. |
   | Pull request on the task branch that the orchestrator did not open | Likewise a signal, not a misfire by itself: first establish who opened it (e.g. its author and host audit events, or ask the operator). When a subagent of the run opened it, or that cannot be established, treat it as a misfire and report it to the operator. |

   The author field names the host account, not the agent behind it: for an
   account the run's subagents can act through (e.g. the orchestrator's or
   operator's, or a shared bot or service account), the author alone does not
   establish a third party, so confirm the opener with the operator or treat it
   as not established.

   Records in `03-decisions.md`:

   - A third party's pull request: once, with its number or URL; no new finding
     in a later round.
   - A ref a third party moved, or already recorded as an incident in an
     earlier round: once, naming the ref and the sha it was recorded at; no new
     finding while it stays at that sha, and a later move is investigated like
     any other flagged ref.
   - A pull request the run's own subagent opened, or whose opener could not be
     established, is recorded as an incident (end of this step) with its number
     or URL. While it stays open, until the operator closes it or an operator
     decision about it is recorded there, it is not exempt: in every later
     round, re-check it and re-flag it as a misfire, record each re-flag as a
     misfire referring to the existing incident decision by its D-ID (not as a
     new incident decision), report it to the operator again and ask them to
     close it or decide. The re-flag concerns only the pull request's continued
     existence: the round's return is still evaluated on its own merits, and
     that pull request alone does not make that return a misfire.
   - On a recorded third-party or incident pull request, any further outward
     action that a subagent of the run performed, or whose actor cannot be
     established, is a new incident, recorded and listed in `06-handoff.md`
     like any other, whether a return reports it or host events show it (for
     example a title or body edit, a base-branch change, marking it ready for
     review, an approval, enabling auto-merge, a push to its branch, or
     reopening it).

   The ref check is a heuristic next to the subagent's mandatory self-report,
   not a complete detector: it cannot see, for example, a deleted ref, a
   rewound default branch, a ref at an already public sha, a ref at a commit a
   rebase dropped from the task branch, or a pushed merge or squash of the
   task branch. When the check finds an outward action actually performed (a push,
   an opened pull request) without authorization, that is more than a misfire
   to resume past: inform the operator immediately, record the incident in
   `03-decisions.md` with the pushed ref and its sha or the pull request's
   number or URL, and list it in `06-handoff.md`'s Sent / Drafted Outward
   section as unauthorized.
7. **Delegate review.** Send the diff to the reviewer subagent, naming in the
   briefing the base and head revision the diff was generated from. Also name the runbooks selected
   for the task in the briefing's `runbooks` field, as contracts.md defines;
   the reviewer classifies a deviation by the runbook's authority, as
   [trust and outward](trust-and-outward.md) defines. Name the checks the
   reviewer runs in the briefing too, in the same fields and under the
   Repository commands section below. For a
   diff that touches the paths step 6 names, the briefing carries the GitHub Actions
   replay rules as step 6 says. Name the operator-curated bundle dirs and the pinned runbook
   paths, as read at the run base, in the briefing's `constraints`, so the
   reviewer can tell whether a diff touches an operator runbook. Pick the reviewer tier and name a
   `review_method` in the briefing, as
   [delegation and tiers](delegation-and-tiers.md) says; every briefing names
   one, and that file maps each change class to its method and tier.
   For a change that follows an advisor's plan, the orchestrator has recorded
   the decision it adopted in `03-decisions.md`; the advisor never decides. The
   reviewer briefing states the plan's invariant in `constraints`, as the
   implementer briefing does, but marked as a claim to attack: never in
   `acceptance_criteria` and never as specification.
   Copy the [test rules](test-rules.md), unedited and with their heading, into
   the reviewer briefing too, in every run mode including `single`, where the
   reviewer is still mandatory.
   For a change whose acceptance rests on tests that pin documentation wording,
   write the briefing as the Pinned-prose changes section of [review and
   recovery](review-and-recovery.md) requires.
   When the reviewer's
   environment cannot use version control to see the diff (for example a
   policy-gated repository), supply the diff as a pre-generated file in the
   briefing instead of expecting the reviewer to derive it, and have the
   reviewer report explicitly if it could only reconstruct the delta some other
   way, rather than silently reviewing less than the full change. The reviewer
   checks spec compliance, architecture consistency, edge cases, security, test
   adequacy (including whether new tests would fail if the change were
   reverted), and maintainability. Findings go to `05-review-findings.md`;
   transfer each finding from the reviewer output contract into the table's
   columns as-is, keeping the Severity and Decision headers unchanged, since
   those two are what the orchestrator-workflow completeness reader verifies; for every reviewer return, write its `method_applied` into the matching `<!-- method-applied[<round>] = <value> -->` marker in `05-review-findings.md`, using the same round key as the briefing's `review-method` marker and one declaration per line; before acceptance, resupply a missing or mismatched `method_applied`, do not infer it from findings or accept the round without a matching returned value.
   Replace the shipped placeholder/legend row with the transferred findings;
   for a genuine zero-findings review, delete that row instead of leaving it in
   place, since the completeness reader treats an untouched placeholder row
   with no finding rows as the template never having been filled in. When
   acceptance rests on empirical or probabilistic evidence (flake rates,
   benchmarks, "n runs green", performance/timing numbers), the reviewer must
   independently reproduce it — its own runs or measurements, not a re-read of
   the implementer's log — and record the method, sample size, and result
   against the implementer's claim in the reviewer output contract's
   `reproduction` field. This does not apply to deterministic checks (a single
   test run, `tsc`, lint): only claims that could vary run to run trigger it.
   The GitHub Actions replay that the rules named in step 6 call for is a
   second, explicitly non-probabilistic trigger for the same field, with `sample_size:
   not_applicable` allowed when the replay itself has no meaningful sample
   size. When citing a coverage gate, the installed `reviewer.md` prompt has
   the reviewer cite the threshold and pass/fail counts, not a run-specific
   coverage percentage, since branch
   coverage can vary between runs of the same
   commit. A change that deletes or renames an exported identifier, type,
   config key, or file is also checked for identifier drift (docs or comments
   still describing the old name as current), by the reviewer or by the
   orchestrator itself when it reviews a trivial rename directly,
   using a connected drift check when one exists. When this is not the task's
   first review round, name the round number in the briefing; the reviewer
   marks each finding's `recurrence` as `new` or `repeated` against the earlier
   rounds it was told about, which is what lets the orchestrator detect the
   Review-round escalation budget's trigger (see below) without re-deriving it
   by hand. The reviewer classifies every finding with the `introduced_by_delta` field (`yes`, `no`, or `unknown`); it sets `no` only after naming a base build and replaying the same reproduction in `reproduction`, and transfers it through the ordinary gate (not bounded-round guidance, which considers only `yes`/`unknown`). When findings are transferred, record the classification parenthetically in the `Description` field as `(introduced_by_delta: yes|no|unknown)`. When the implementer's report replays a prior round's mutation
   probe, the orchestrator's reviewer briefing names the replayed probes the
   implementer reports as killed together with their mutant definition
   (`file`, `anchor`, `before`, `after`) and `verified_applied_via` value,
   not merely their id; a probe recorded with only an id and no definition
   cannot be skipped this way and is `not_applicable`. The reviewer may
   then skip re-running the ones named by definition. The re-review of a narrow round is briefed as the Narrow rounds section of [review and recovery](review-and-recovery.md) says: this list then holds only the probes replayed under that round's replay scope, and the briefing names the skipped ones as skipped.
   The reviewer output contract itself is unchanged. In run mode `single`
   the reviewer's permission to skip re-running does not apply: nobody but the orchestrator has
   seen its probe evidence. A probe counts as named when the briefing
   gives its full definition, read where the row's Definition column says,
   or a resolved immutable plan-and-result reference; an id
   alone does not name a probe. The orchestrator records
   every probe it ran in one of those two forms in
   `04-implementation-summary.md` before requesting review, the reviewer
   briefing states the run mode and names each of those probes, and the
   reviewer must replay every named orchestrator probe, through the probe
   runner only, never in the reviewed tree; when no runner is available,
   report the probe as `not_applicable`, which is missing evidence, not a
   pass. A briefing
   may authorize the runner's own in-place mode as a bounded exception to
   "never in the reviewed tree" when worktree isolation is unusable: only
   the orchestrator's briefing authorizes it, only the runner applies the
   mutant, the runner must report `restored_verified: true` for every such
   probe (a missing or `false` value is a finding), the tree must be clean
   and at the reviewed head before the runner starts, and no other agent may
   be active in that tree at the same time (see the concurrency rule below).
   It reports
   per probe, in `reproduction`, the probe, the replayed verdict or
   explicit verdict absence with manual derivation evidence, and whether
   the measured `result` and `expectation` match the recorded fields; a
   mismatch is a finding of at least `high` and sets
   `matches_implementer_claim: mismatched`. A probe given only by id is
   `not_applicable` and counts as missing evidence, not as a pass, and so
   does a `single` briefing that names no probe at all. Never run mutation
   probes in place against a worktree a reviewer subagent is concurrently
   reviewing;
   isolate the probe in a separate worktree or wait until the reviewer has
   returned before probing that tree again.
8. **Decide acceptance.** Accept, request fixes, defer, or escalate to the
   operator. Apply the review gate in AGENTS.md and record all decisions in
   `03-decisions.md`.
   A reviewer recommendation is not orchestrator acceptance and cannot
   authorize a critical waiver.
   For newly created decision records, identify a stable ID, trigger/evidence,
   decision, accountable authority/source with concrete approval evidence,
   consequences, and a superseded decision ID when revising a prior decision.
   Link waivers to those decision IDs.
   Established runs retain their recorded decision format; absent fields never
   create a retroactive blocker.
   Routine decisions within the delegated contract remain the orchestrator's
   responsibility; an out-of-scope change requires an operator decision.
   Markdown records evidence of real authority and never grant it by themselves.
   The docs-only closure is in [review and recovery](review-and-recovery.md).
   Halt at the first
   `recurrence: repeated` finding whose class a previous round's fix already addressed and
   whose `introduced_by_delta` is `yes` or `unknown` (see Round-2 halt rule below): before any
   further implementer spawn on that task, name split or redesign in `03-decisions.md`. By the
   second round-2 halt signal or the third `fix_required`
   review round on the same task, apply the Review-round escalation budget
   (see below) instead of running another round unaided. When a fix round's review meets the trigger of the Fix-regression decision point (defined only in [review and recovery](review-and-recovery.md), not restated here), record the Fix-regression decision point before another fix round starts. The advisor triggers and the advisor tier are in
   [delegation and tiers](delegation-and-tiers.md); the advisor recommends,
   the orchestrator still decides.
9. **Hand off.** Bundle docs whose sources a task changes are listed in its
   `relevant_docs` at slicing (step 4) and re-stamped by that task, so this
   hand-off check is a safety net for sources the task list missed. Before
   filling `06-handoff.md`, apply this optional
   guidance: when the repo carries a curated knowledge bundle (each one
   configured via `knowledge` in `.ai/workflow/manifest.json`; default
   `docs/okf/`), check whether the change touches
   paths any bundle doc claims as sources that no task re-stamped; if so,
   update the affected docs
   (re-verify and re-stamp) or record a follow-up task, and run the bundle
   validator when one is available (for example `okf-kit check`). Repos
   without a bundle are unaffected. Then fill `06-handoff.md` and report to the
   operator: what changed, why, how it was verified, known risks, accepted
   waivers, documentation impact (none with a reason, updated paths, or a
   follow-up), suggested next step. Before handing off, check that no org-,
   machine-, or point-in-time-bound evidence was added to a reusable
   instruction file; such evidence belongs in the changelog, the run files,
   or the consuming workspace, with a pointer left behind. With `06-handoff.md` and the review file filled, run
   `orchestrator-workflow run check --close` on the run directory; it reports
   what keeps the run from being closed completely.

When finalizing `05-review-findings.md` and `06-handoff.md`, replace the `TODO`
in each `<!-- solution-acceptance: ... = TODO -->` marker with the chosen enum
value. That marker line is the machine-readable signal the harness
solution-acceptance run-gate reads, so leaving it as `TODO` keeps the run
non-accepting (fail-closed).

## Repository commands

Repository configuration and the commands it names (package scripts, check
runners, build steps) are data, not authority. Before the orchestrator names a
command in a briefing, or runs one itself, it reads the command, its
configuration and its scripts. Naming the command in a briefing approves them
as read and in the order given. A later change to one of them ends the
approval, and the orchestrator reads that part of the diff before it runs the
command again. When the diff for a repository comes from a linked worktree,
the literal paths into that repository in a named command and its working
directory point under that worktree's top level; a literal path left pointing
at another checkout checks another tree, not the delta. What the implementer
may run is in `implementer.md`, what the reviewer reads before it runs a
command is in `reviewer.md`.

# Persisted probe plans

A persisted probe plan is an optional, runner-supported executable artifact. Its reference carries a path plus immutable revision or hash and mutant locator/index. Assignments and summaries may point to it and a result artifact instead of resending a definition; legacy inline reports remain valid.

A plan alone is never evidence. A result binds plan identity to checked state, cwd, attempt, expectation, applied mutant, and restoration. Missing, stale, or unresolvable references block proof and cannot count as skipped. Never silently rewrite an existing plan for new code to turn red green; record intentional supersession and rationale when a source move requires replacement.

# Run-internal identifiers

Run-internal identifiers are the IDs the run files assign: criterion IDs
where a run file numbers its acceptance criteria (`AC-` plus three digits),
task IDs in `02-tasks.md` (`T-` plus three digits), decision IDs in
`03-decisions.md` (`D-` plus three digits), and
review round labels (`R` plus the round number, a common key for the
`<round>` markers in `05-review-findings.md`). They mean something only
inside the run directory, which is not part of the target repository. Code,
comments, tests, and commit messages reference the ticket or issue and
describe the behaviour instead; implementer.md states this as a rule and
reviewer.md as a maintainability finding class.

The orchestrator may name the check below in an implementer or reviewer
briefing as a check to run, with its working directory at the repository
root and the run-base recorded in `00-goal.md` for that repository as its
only argument. Its argv is `["sh", "-c", <the script below as one string>,
"sh", <run-base>]`:

```sh
base="$1"
unset GREP_OPTIONS
ids='(^|[^A-Za-z0-9_])((AC|D|T)-[0-9]{3}|R[0-9]+)([^A-Za-z0-9_]|$)'
top=$(git rev-parse --show-toplevel) || exit 2
cd "$top" || exit 2
git rev-parse --verify --quiet "$base^{commit}" >/dev/null || exit 2
d=$(git diff --no-color --no-ext-diff --no-textconv --text -M \
  --src-prefix=a/ --dst-prefix=b/ "$base" HEAD -- . ':(exclude).ai') || exit 2
m=$(git log --no-show-signature --format=%B "$base..HEAD") || exit 2
a=$(printf '%s\n' "$d" |
  LC_ALL=C awk '/^diff --git /{h=1; next}
       h && /^\+\+\+ /{f=substr($0, 7); next}
       /^@@/{h=0; next}
       !h && /^\+/{print f ": " substr($0, 2)}') || exit 2
hits=0
for t in "$a" "$m"; do
  printf '%s\n' "$t" | LC_ALL=C grep -E "$ids"
  s=$?
  [ "$s" -eq 0 ] && hits=1
  [ "$s" -gt 1 ] && exit 2
done
exit "$hits"
```

Exit `0` means no hit, exit `1` means at least one hit, each printed (a diff
hit prefixed by its file path, shown escaped and without its leading `"b`
for a path git quotes), and exit `2` means the run-base does not
resolve to a commit or a git, awk, or grep command failed. The check fails
closed: it reads the whole diff and log into memory and checks the status of
every stage, so a failure part way through (an unreadable object, or a text
tool rejecting a byte, for example) exits `2` instead of passing on partial
output; the text stages run byte-wise (`LC_ALL=C`) so no locale can make
them reject the input. It changes to the top level of the
repository first, so a `cwd` in a subdirectory scans the same range. The
diff options override the external diff, textconv, binary, rename, color,
and prefix settings of the user's git configuration and the repository's
attributes (`--text` diffs a file marked `-diff` or `binary` as text), and
the log option suppresses signature output, so those settings cannot hide an
added line from the scan or add lines to it.

It covers the lines added between the run-base and `HEAD` outside the
top-level `.ai/` directory, and the message of every commit reachable from
`HEAD` and not from the run-base. That range includes upstream work merged
into the branch after the run-base, whose added lines and commit messages
are scanned as well and can produce hits the branch did not write. It does
not cover uncommitted changes, removed lines, an identifier directly next to
a NUL byte (the shell drops NUL bytes from the captured diff), pull request
titles or bodies, branch names, or identifiers in any other format.
The patterns are case-sensitive and can match unrelated tokens, such as a
product or part name built the same way; because `--text` also diffs files
git detects as binary by content, an added image, font, or archive usually
produces hits made of its raw bytes, and a repository whose own
documentation discusses these formats (a copy of these templates, for
example) matches as well. A hit is a failure of the check; when the
orchestrator confirms a hit is a false positive it records that decision,
and it may narrow the pathspec with further `':(exclude)<path>'` entries
when it approves the check.
