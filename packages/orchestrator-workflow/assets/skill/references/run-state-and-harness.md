## Intent

The main agent plans, decides acceptance and hands off in every run mode; who
implements follows the mode, see [Run mode](#run-mode). The goal is to improve
quality, reduce context-window pressure, and keep the operator informed through
structured handoffs.

The trivial-change rule is in `SKILL.md` and the
[detailed workflow](evidence-and-probes.md). Slicing and, in run modes
`delegated` and `batch`, implementer subagents are for non-trivial work:
multiple files, real logic, or anything that benefits from decomposition or a
fresh context. When tier variants are installed, per-task tier discretion applies
to every subagent spawn, Discover and Slice included, not only to the Delegate
implementation and Delegate review steps of the [detailed workflow](evidence-and-probes.md) that name it.

## Roles

The operator's and the orchestrator's part is in `SKILL.md`. The task and limits
of every other role are in its installed role definition and, for a role this
install lacks, in [contracts](contracts.md) and the
[detailed workflow](evidence-and-probes.md). In addition:

- The **operator** provides constraints, and approves or redirects when needed.
- The **orchestrator** must not become a passive transcript collector.
- The **advisor** is read-only and never writes code; when and how it is used:
  [delegation and tiers](delegation-and-tiers.md).

Only the roles this install's profile carries exist as named subagents (see
`profile` in `.ai/workflow/manifest.json`); run any missing role inline with
the same contract. The reviewer is never a missing role: a review runs inline
only under the inline review exception in the Harness notes.
Extended role prompts live in
the [agentic-coding-playbook skills](https://github.com/LanNguyenSi/agent-dx/tree/master/packages/agentic-coding-playbook/skills).

## Run state

All state for one unit of work lives in a run directory:

```text
.ai/runs/YYYY-MM-DD-<slug>/
  00-goal.md
  01-plan.md
  02-tasks.md
  03-decisions.md
  04-implementation-summary.md
  05-review-findings.md
  06-handoff.md
  evidence/
```

Create it at the start of a run by copying `.ai/workflow/templates/` (or with `orchestrator-workflow run new`, see "Creating and binding a run" below) and fill
the files as the run progresses. The newest run directory is the active one
unless a `.ai/run` pointer names one (see below);
older directories are the auditable history. Do not edit past runs.

`evidence/` is an optional subdirectory, not one of the seven templated
files: nothing copies or requires it. The orchestrator, the implementer, and
the reviewer write into it (test logs, probe verdicts, reproduction output,
reviewer-reproduced evidence) when a briefing or an acceptance criterion
asks for a saved artifact instead of just a report field; the reviewer's
write-boundary rule names it as the one write-allowed location outside the
reviewed tree, besides the writer's own scratchpad. The explorer and the
advisor are read-only roles and never write into it, or anywhere else.

The run directory may live in the workspace's own `.ai/runs/` or in one
repository's `.ai/runs/`. Either way, bind every repository or worktree the
run touches to it with a pointer file, `<worktree-root>/.ai/run`:

- Content: the absolute real path (no symbolic link, no `.` or `..`) of a
  directory holding `00-goal.md`, on the first non-empty line; nothing else is read.
- Write it before the first implementation commit; `run close` removes it at
  the end of a run, and `run new` refuses a pointer to a run still on disk
  unless `--force`, since a pointer left behind keeps binding that worktree to the old run.
- Before writing it, make sure it is ignored (the repository's `.gitignore`
  or `.git/info/exclude`); never commit it, it carries a machine-local
  absolute path. `orchestrator-workflow run new` and `run bind` write it and `run close` removes it, with the checks in "Creating and binding a run" below.

When a task runs in its own linked worktree, create it with
`agent-primitives worktree create --setup '<install command>'` and `--smoke
<command>` for a repository whose tests need an install or a build first, and
never pass `--pre 'npm ci'` inside a probe's linked worktree: the copy links
the dependency directories to the source tree, so an install there rewrites
the real `node_modules`.

The pointer is how the run-completeness reader finds the run for a change.
Without it the reader falls back to that repository's own `.ai/runs/` and
takes the run there that sorts newest by directory name, which is only
right when the run lives in that repository and sorts last; a broken
pointer is rejected outright. The exact accept and reject rules are the
consuming gate's (grounding-mcp) to document, not the kit's.

`orchestrator-workflow doctor` scans every registered target it can read
(not one reported as missing, no-manifest or unverifiable) and its
linked worktrees for a pointer the strict reader refuses (not absolute,
not normalized, no existing directory, a symbolic link on the way, no
regular `00-goal.md`) and prints a `pointer:` warning for each
(`pointerWarnings` in `--json`); it never changes the status or the exit
code.

When creating the run directory, replace the `TODO` in `00-goal.md`'s
`<!-- solution-acceptance: run-base = TODO -->` marker with the base commit
this run branches from — the pre-change repo HEAD (`git rev-parse HEAD`),
recorded before the first implementation commit of the run. Unlike the
acceptance markers (end of the Workflow section of the
[detailed workflow](evidence-and-probes.md)), run-base is a change-binding signal for
run-completeness readers, not an acceptance verdict, and it fails open:
left as `TODO` it does not block anything, the reader just falls back to a
tolerant day-granular date heuristic. The recorded base must resolve in the
repo, be an ancestor of HEAD, and must not lie behind the fork point of the
change (the merge-base with the remote default branch); see the consuming
gate's documentation (grounding-mcp) for the full consumer semantics. When a
run touches more than one repository, record one keyed marker per
repository on its own line beside the unkeyed one, exact form
`<!-- solution-acceptance: run-base[<repo-basename>] = <sha> -->`, where
`<repo-basename>` is the worktree directory's basename; in a linked worktree
the main repository's basename is accepted too, and the value is that
repository's pre-change HEAD. The template ships that line as a placeholder
example, which readers ignore until the placeholder key is replaced. Write
the marker exactly in that form, on its own line: a deviating line is
either rejected (it blocks the run) or not recognised at all (the binding
for that repository is silently missing).

A run that changes no repository (analysis, measurement, verification, or work
in a workspace root that is not a git work tree) records
`<!-- solution-acceptance: run-base = none -->` instead; `run new --no-repo`
writes it, with no keyed line and no pointer. grounding-mcp's completeness
reader reads the whole file, so beside `none` no keyed line stands and no
further `solution-acceptance: run-base = <value>` text, not in a code fence,
comment or inline code either: the reader can take one as a binding. `run check`
reports both, and `run bind` refuses a run that has either. A `none` run without
that finding never counts as the acceptance record of a repository change:
`none` is no commit, so the reader blocks a change it finds this run for, also
when the run merely sorts newest in that repository's own `.ai/runs/` and no
pointer names another one. When such a run comes to change a repository after
all, `run bind` comes before the first change of that repository and records its
HEAD in place of `none`. A verdict recorded before the bind does not cover that
change: reset the acceptance markers in `05-review-findings.md` and
`06-handoff.md` to `TODO` and have the change reviewed.

### Outward marker

`00-goal.md` also carries an `outward` marker on its own line below the run
mode marker and its description comment: `<!-- outward: classes = none -->`.
It deliberately does not use the `solution-acceptance:` prefix, to keep an
authorization grant out of the acceptance-verdict reader's namespace
altogether rather than relying on that reader's documented
ignore-unknown-key behaviour to stay silent about it. The shape matches the
kit's other plain-record marker,
`<!-- review-round-escalation: choice = n/a -->`.

This subsection is the one definition site of the marker's value grammar.
The value is `none` or a comma-separated subset of the two grantable classes
AGENTS.md's Outward-facing actions rule defines, `push-branch` and `open-pr`
(for example `classes = push-branch, open-pr`). Any other token is ignored
(treated as not granted) and reported to the operator, while a grantable
token next to it keeps its grant. A missing marker, more than one `outward`
line, or a malformed line (wrong key, wrong field name, or a value that is
neither `none` nor a comma-separated token list) means `none`: no class is
granted. No marker value ever grants any other outward action; those always
need per-action operator confirmation.

The conditions under which a class counts as granted, and who may add one,
are in AGENTS.md's Outward-facing actions rule and in
[trust and outward](trust-and-outward.md); this subsection defines only the
marker's shape.

## Context budget rules

- Prefer file summaries over full file dumps.
- Prefer diffs over complete rewritten files when reviewing.
- Prefer task-local context over repository-wide context.
- Persist decisions and state in run files.
- Do not include private reasoning transcripts in handoffs.
- Pass only relevant files, constraints, and acceptance criteria to subagents.
- Subagents return structured summaries, never long reasoning transcripts; the
  orchestrator summarizes subagent outputs before adding them to its own
  context.

## Harness notes

- **Claude Code**: spawn the installed `.claude/agents/` subagents for
  whichever roles this install's profile carries (explorer, task-slicer,
  implementer, reviewer, advisor under `full`; implementer and reviewer only
  under `minimal`) via the native subagent mechanism; run any missing role
  inline with the same contract. The reviewer is never a missing role here
  either: a review runs inline only under the exception stated in the OpenAI
  Codex note below, which holds for every harness. The `.ai/run` pointer rule
  from Run state applies unchanged.
- **opencode**: invoke the installed `.opencode/agents/` subagents the same
  way (`mode: subagent`); the same profile scoping applies. The `.ai/run`
  pointer rule from Run state applies unchanged.
- **OpenAI Codex**: dispatch according to the native capabilities actually
  exposed. When a named-agent selector is available, select the installed
  `.codex/agents/<role>.toml` definition. When spawning accepts explicit model
  and reasoning effort but has no named selector, read that TOML and pass its
  model, effort, `developer_instructions`, and the narrow task contract to a
  fresh task-local spawn; do not assume a full-history spawn can override the
  model. When native spawning is unavailable, run every role except the
  reviewer inline and sequentially with the same contract. Without native
  spawning, the reviewer role runs inline, under the same contract, only with
  the operator's agreement for that review, recorded as a waiver in
  `03-decisions.md` and so listed under Accepted Waivers in `06-handoff.md`;
  without that agreement the review is held and the orchestrator asks the
  operator. A spawn that fails because its model is not offered is a different
  case: the Unavailable model section of [review and recovery](review-and-recovery.md)
  governs it and allows no inline run. The roles' exact routing remains pinned in
  the installed definitions in every case. Explorer and advisor request a
  read-only sandbox; if an explicit spawn cannot accept a sandbox override,
  they inherit the caller's sandbox and their prompt is the remaining edit
  guard. Reviewer inherits the caller's sandbox so temporary/build checks
  remain possible, but its prompt still prohibits source edits. Only
  the orchestrator spawns agents, and every route produces the same run files.
  The `.ai/run` pointer rule from Run state applies unchanged.
- **Model listing**: where a harness can list the models an account offers
  (Codex: its model listing command), compare the installed definitions with
  that listing at the start of a run, before the first spawn; a missing model
  is handled by the Unavailable model section of
  [review and recovery](review-and-recovery.md) before work starts.


## Run mode

Every run declares one mode in `00-goal.md`, on its own line below the
run-base markers: `<!-- solution-acceptance: mode = delegated -->`. The value
is one of `single`, `delegated`, or `batch`. A missing or unrecognised value
means `delegated`. The marker is a record for the orchestrator, the reviewer,
and the operator; only `run check` reads it. It is unrelated to the `mode` key in
opencode agent frontmatter, to the install `profile`, and to a briefing's
`review_method`.

- `single`: one coherent workstream that the orchestrator implements itself,
  with its own verification checks and mutation probes. The orchestrator takes
  over the implementer's obligations and evidence fields for that work. The conditional rules a briefing would carry for that work, the [test rules](test-rules.md) T0 to T5 for its slicing and implementation, and the implementer part of the [GitHub Actions replay rules](github-actions-replay.md) for a diff that touches the paths step 6 of [evidence and probes](evidence-and-probes.md) names, apply to the orchestrator directly; the reviewer part still travels in the reviewer briefing.
- `delegated`: the orchestrator plans and slices, then assigns one implementer
  per slice, sequentially. This is the default and the flow the rest of this
  skill describes.
- `batch`: a task slicer plus parallel implementers, each in its own
  worktree; the orchestrator checks the integration of their results.

Choose by the shape of the work, not by its size alone. `single` fits when
the change is one connected line of reasoning, its parts cannot be verified
apart from each other, and the orchestrator already holds the knowledge the
work needs. `delegated` fits when the work splits into slices that can each
be specified, implemented, and verified on their own, or when a slice gains
from an implementer that starts without the orchestrator's assumptions.
`batch` fits when several such slices have no dependency on each other and
touch disjoint files, so that running them at the same time is real
parallelism. When two modes fit, prefer the one with fewer moving parts. The
trivial-change rule that Intent points to is independent of the mode.

Run files per mode: `single` requires `00-goal.md`, `03-decisions.md`,
`04-implementation-summary.md`, `05-review-findings.md`, and `06-handoff.md`;
`01-plan.md` and `02-tasks.md` are optional. `delegated` and `batch` require
all seven run files; `batch` additionally fills the Integration section of
`04-implementation-summary.md`.

Runbook selection happens in every mode, as
[trust and outward](trust-and-outward.md) defines. In `single` the
orchestrator is also the implementer, so it records the `runbooks_consulted`
entries (path, steps followed, each deviation with a reason) in
`04-implementation-summary.md`'s `## Runbooks Consulted` section.

A mode switch is a recorded decision: add a D-ID row to `03-decisions.md`
and update the marker; never start a new run for it. The reviewer is
mandatory in all three modes: the mode decides who implements, never whether
an independent review happens.

### Creating and binding a run

Three commands write what the sections above describe; none of them writes
an outward-grant record, edits an ignore file, or commits anything. Exit 0:
done; 1: refused (the message names the reason); 2: usage error.

- `orchestrator-workflow run new <slug> [--mode single|delegated|batch]
  [--outward <classes>] [--repo <path>]... [--no-repo] [--runs-dir <dir>] [--force]`
  creates `<runs-dir>/<YYYY-MM-DD>-<slug>/` (default runs directory:
  `.ai/runs` in the current directory) from the templates installed at
  `.ai/workflow/templates/` in the current directory; without them it
  refuses and names `init` and `apply`. In `00-goal.md` it replaces the
  `run-base = TODO` line with the HEAD of the first repository, the keyed
  placeholder line with one `run-base[<basename>]` line per repository (the
  basename of its work-tree root), and sets the mode marker (default
  `delegated`) and the outward marker (default `none`; `--outward` takes
  only `push-branch` and `open-pr`, anything else is a usage error). Each
  repository's HEAD comes from `git rev-parse HEAD`; a path outside a git
  work tree or an unborn HEAD is refused, never written as `TODO`. The
  result must read back as those markers and pass `run check` without a
  finding or a warning. Without `--repo` the repository of the current
  directory is bound; outside a git work tree that is refused with both ways
  out, `--repo <path>` and `--no-repo`, and never answered with an unbound run.
  With `--no-repo`, inside or outside a git work tree, no repository is bound:
  `run-base = none`, the keyed placeholder line removed, and no pointer written
  or replaced (a `run check` without a directory still follows a pointer that
  is already there, so name the new run). `--no-repo` with `--repo`, with an
  `--outward` class other than `none` or with `--mode batch` is a usage error
  that creates nothing. With an outward class, stdout says that the class
  counts as granted only once `03-decisions.md` records the operator's
  instruction (see [trust and outward](trust-and-outward.md)).
- `orchestrator-workflow run bind <repo-or-worktree> [--run <dir>] [--force]`
  adds `run-base[<basename>]` with that repository's HEAD after the run-base
  lines of an existing run (default: the run the pointer in the current
  directory names) and writes its pointer. A key the run already has is
  refused. On a run with `run-base = none` that HEAD also replaces `none` as
  the unkeyed run-base, and the output says so; such a run with other run-base
  text beside `none` is refused. Both hold for every value of the only unkeyed
  marker that grounding-mcp's completeness reader takes as `none`: the first
  word of the value is `none` in any case, whatever is neither letter nor digit
  being skipped before it and ending it (`NONE`, `none (a remark)`, `none` in
  backticks). The line is replaced, the remark with it, only when it is one HTML
  comment, opened and closed on it, that names `run-base` once (white space
  around it aside). `run bind` also refuses, naming the lines, when the file
  would keep a line by which that reader takes the run as `none`: a `none`
  marker line of any other shape, a further unkeyed `none` marker, one in a code
  fence or comment too, a marker line that names `run-base = none` in its
  remark, or a keyed marker with the value `none`, whatever its key. A refusal
  changes neither `00-goal.md` nor the pointer. Bind before the first change of
  the repository: a verdict recorded earlier does not cover that change, so
  reset it and have the change reviewed.
- `orchestrator-workflow run close [<run-dir>] [--repo <path>]...` removes
  every pointer whose first non-empty line names the run (default: the run
  the pointer in the current directory names), in the `--repo` directories,
  the current directory, and, while `00-goal.md` can still be read, the
  directories its keyed markers name beside the current directory or in
  the workspace that holds the run (`<root>/<key>` and
  `<root>/<dir>/<key>`). It compares the pointer text only, so it works
  after the run directory is deleted, reports each removed pointer, and
  exits 0 when none matched.

Both writers check every repository (including that `.ai` can be written) before `run new` creates anything, and
`run new` removes the run directory, the runs directories it created and the pointers it wrote, and puts back the ones it replaced, when a later step fails. A pointer
is written only when `git check-ignore --no-index` says `.ai/run` is ignored
(otherwise the message names the line to add), never through a symbolic link
at `.ai` or `.ai/run`, only when the real path of `.ai` lies in the work
tree, as a temporary file of mode `0600` renamed over `.ai/run` (a crash between the write and the rename can leave a `.ai/.run.*.tmp` file behind), holding the real path of the run
directory. An existing pointer that names a run that is gone (no directory,
or no `00-goal.md` in it) is replaced; one that names a live run (its directory still holds `00-goal.md`) is refused
unless `--force` is given.

### Checking a run

`orchestrator-workflow run check [<run-dir>] [--format text|json] [--spec-repo <dir>] [--close]` reads one
run directory and reports; it never writes and never authorizes anything. With
no `<run-dir>` it follows the `.ai/run` pointer in the current directory, read
strictly: the first non-empty line must be an absolute path that is its own
real path (no symbolic link on the way, no `.` or `..` segment) and name a
directory holding a regular `00-goal.md`, otherwise the pointer is unreadable
input. With `--close` it also reads `05-review-findings.md` and `06-handoff.md`
and reports what keeps the run from being closed completely, which is the check
the handoff step of [evidence and probes](evidence-and-probes.md) runs before
it hands off. Exit 0: no finding (warnings
allowed); 1: at least one finding; 2: usage error or unreadable input (no
pointer, no such directory, an unreadable file). It checks the run files the
mode requires (above) and the markers of `00-goal.md` against one grammar,
the strictest the readers share:

| Marker line (whole line, single spaces) | Count | Finding when |
|---|---|---|
| `<!-- solution-acceptance: run-base = TODO -->`, `... = none -->` or `... = <40 lower-case hex> -->` | exactly one | missing, repeated, any other value; `TODO` is a warning, not a finding; `none` (the run binds no repository) is neither; beside `none`, every other `solution-acceptance: run-base = <value>` text anywhere in the file |
| `<!-- solution-acceptance: run-base[<repo>] = <40 lower-case hex> -->` | one per repository, none allowed | repeated key, value not 40 lower-case hex (`TODO` included), any other shape; a key of the form `<...>` is the template's placeholder and is ignored; beside `run-base = none` every other line of this shape, quoted in a code fence or HTML comment too |
| `<!-- solution-acceptance: mode = single\|delegated\|batch -->` | exactly one | missing, repeated, any other value |
| `<!-- outward: classes = none -->` or `... = push-branch, open-pr -->` (a comma-separated subset) | exactly one | missing, repeated, an empty entry, an unknown class, `none` next to another entry |
| `<!-- spec: ref = none -->`, `... = <spec-dir>@<7 to 40 lower-case hex>, digest = sha256:<64 lower-case hex> -->` or `<!-- spec: advisory = <spec-dir>@<7 to 40 lower-case hex> -->` | at most one | repeated, any other value (an advisory line with a digest, with `none`, or with fewer than 7 hex digits included) |

With `--spec-repo <dir>` the check also reads git, read only, for an advisory
`spec` marker. The directory must lie inside a git work tree (resolved like
`run new --repo`, otherwise exit 2) and the marker's spec directory is taken
relative to that work tree's top level (not to the workspace that holds the run) and as a literal path, never a
pathspec. Each of these is a warning, never a finding, and the exit code
rules do not change:

| Warning code | When |
|---|---|
| `spec-advisory-dir-unsafe` | the spec directory is absolute or has a `..` segment; no git command runs |
| `spec-advisory-commit-unknown` | the pinned commit does not resolve to exactly one commit in the repository |
| `spec-advisory-not-ancestor` | the pinned commit is not an ancestor of HEAD |
| `spec-advisory-dir-missing` | the pinned commit is a known ancestor, but it holds no directory at the spec path (a file, a symlink, a submodule or nothing); the warning names the directory, the pinned commit and the work-tree top level it was resolved against |
| `spec-advisory-stale` | the spec directory exists at the pinned commit and a commit after it up to HEAD touched or deleted it; the warning names the abbreviated hash of the newest such commit |
| `spec-advisory-unchecked` | the pinned commit is a known ancestor, but the `git ls-tree` call for the existence check or the `git log` call for the staleness check failed (non-zero exit, spawn error or timeout), so existence or staleness is unknown |

Without `--spec-repo` no git command runs: an advisory marker adds a `note:`
line (a `notes` array in the JSON report) that it was not checked, and
`--spec-repo` on a run without an advisory marker adds a note that it was
unused (not when the spec marker is malformed or repeated, which is already a
finding). Notes are not warnings and do not change the `ok (N warnings)` line;
a run with neither case has no `notes` key in its JSON report.

A line counts as a marker only outside fenced code blocks and outside HTML
comments that started on an earlier line. Where the consumers above fall back (a
missing or unrecognised mode means `delegated`, an unknown outward token is
ignored, a malformed outward line means `none`), the check reports a finding; a
line starting `<!-- outward` at a word boundary (`outward-note` too) is an
outward marker; apart from `TODO` and `none`, the unkeyed run-base takes only
40 lower-case hex, where grounding-mcp's `solution-verdict.ts` accepts 7 to 40
of either case (grounding-mcp takes a value whose first word is `none` as a
run without a repository and blocks it). The check is looser in two places: it
skips keyed run-base markers inside fences and HTML comments, which a reader
that scans the whole file for them would count (beside `run-base = none` it
reports them, and every further unkeyed run-base value too), and it reports
nothing for a near-miss run-base line (a list bullet, another letter case,
extra dashes) that grounding-mcp's completeness reader blocks as malformed.
Passing it does not make a class granted; the grant conditions stay in
[trust and outward](trust-and-outward.md).
