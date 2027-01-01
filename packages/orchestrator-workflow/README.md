# orchestrator-workflow

When a coding agent works on a real task in one long chat, the plan, the
decisions and the proof that something works live only in that conversation.
The same agent writes the change and judges it, a review gets skipped when time
is short, and a week later nobody can say why the change looks the way it
does. `orchestrator-workflow` gives a repository a fixed way to run agent work
instead: one main agent (the orchestrator) plans and decides, narrow helper
agents (subagents) each do one job, such as implementing one task or reviewing
it, and every unit of work leaves a directory of plain files behind. It is for
teams that already use a coding agent such as Claude Code, OpenAI Codex or
opencode and want the work to be reviewable.

It installs that way of working into any repository: one `.ai/` directory for
run state, one marker-fenced policy section in `AGENTS.md`, and per-role
subagent definitions with preselected models for the harnesses you actually use
(Claude Code, OpenAI Codex, opencode). Start with
[Architecture: why this shape](docs/architecture.md) for the loop diagram and
the reasoning.

The primary agent acts as the orchestrator: it owns goal, plan, task
validation, acceptance, and the operator handoff. Review is never skipped:
non-trivial review goes to a narrow reviewer subagent, and by default so does
implementation (see [Run modes](#run-modes)); subagents return structured YAML
evidence, not transcripts. See [Run contracts](docs/run-contracts.md) for the
acceptance-criteria contract and the decision-authority record every run
keeps.

## Key features

- Orchestrator-led workflow: one agent plans and decides; narrow subagents implement and review.
- Per-harness subagent definitions with preselected, pinned per-role models and effort (Claude Code, Codex, opencode).
- An auditable `.ai/runs/` directory per unit of work.
- Agent-led or manual CLI install, both idempotent and conflict-safe on re-run.
- Operator-level install for projecting routing and profile defaults onto many repositories.
- `validate-review-report` and `validate-briefing` CLIs to structurally check reviewer YAML returns and subagent briefings.

## Install

Requires Node.js >= 22.

### Recommended: agent-led installation

Give a coding agent this line:

```text
Follow the install instructions at https://raw.githubusercontent.com/LanNguyenSi/agent-dx/master/packages/orchestrator-workflow/INSTALL-AGENT.md
```

The agent inspects installed harnesses, reusable preferences, authorization,
and available model capabilities. It presents the exact CLI invocation and
routing diff, asks only about unresolved material decisions, applies the
authorized change, and verifies the supported dispatch path. Existing routing
is preserved unless you explicitly change it, and a newer model is never an
automatic upgrade. [INSTALL-AGENT.md](INSTALL-AGENT.md) makes the write surface
and fallback behavior auditable. The link tracks `master`; pin it to a commit
SHA for a stable audit.

The compact skill entrypoint and its routed references form one installed
bundle; see [Install reference](docs/install-reference.md) for what the
reinstall conflict check does.

### Manual and advanced CLI installation

```bash
npx orchestrator-workflow@0.70.0 init
```

Run it at the root of the target repository: **without a directory argument,
files are created in the current working directory.** The CLI prints the
resolved target (`Installing into ...`) before it writes anything and warns
when the target is not a git repository root; pass `init <dir>` to install
into a different directory. The installer is interactive by default: it
locates existing harness configs (`.claude/`, `CLAUDE.md`, `.opencode/`,
`opencode.json`, `opencode.jsonc`, `.agents/`, `.codex/`) and preselects what
it found. For a guided install, use the agent-led path above: the agent
inspects the repository and available harness capabilities, prepares the exact
CLI invocation and routing diff, and asks only about choices or authority it
cannot infer safely.

Non-interactive:

```bash
npx orchestrator-workflow@0.70.0 init --yes
npx orchestrator-workflow@0.70.0 init --harness claude,codex,opencode --models "implementer=sonnet,reviewer=opus" --yes
npx orchestrator-workflow@0.70.0 init --harness codex --routing ./routing.json --codex-catalog ./codex-catalog.json --tiers --yes
npx orchestrator-workflow@0.70.0 init --profile minimal --yes
```

A run is interactive only when `--yes` is absent and both stdin and stdout
are terminals; otherwise it runs non-interactively. Without `--harness`, a
non-interactive run installs the detected harnesses plus any recorded by a
previous install, and Claude Code when there are none (a previous
templates-only install stays templates-only, see below). An interactive run
asks for each choice no flag sets: the harnesses (preselecting the same set,
or Claude Code), the profile, and, when Claude Code or opencode is selected
and `--models` is not given, a model for each installed role.

**Templates-only mode.** `--harness none` (the literal word `none`, on its
own) installs only `.ai/workflow/**` and `.ai/runs/.gitkeep`: no
`AGENTS.md`, no `CLAUDE.md`, no harness-specific directory, and a manifest
recording `harnesses: []`. `none` combined with a real harness name
(`--harness none,claude`) is rejected as ambiguous rather than silently
picking one.

```bash
npx orchestrator-workflow@0.70.0 init --harness none --yes
```

See [Install reference](docs/install-reference.md) for the exact re-run
rules (a plain non-interactive re-run stays templates-only; an interactive
one still prompts).

## What gets installed

```text
.ai/
  workflow/
    templates/        00-goal.md ... 06-handoff.md (canonical run templates)
    manifest.json     kit version, harnesses, profile, legacy models, exact routing
  runs/               one directory per unit of work, newest = active
AGENTS.md             marker-fenced "Agentic Coding Workflow" charter (at most 800 words; detail lives in the skill references)
```

The orchestrator writes a `.ai/run` pointer file in every worktree a run
touches (a machine-local absolute path, not written by the installer); add
it to the repository's `.gitignore`.

`manifest.json` may also carry a `knowledge` list of `{ path, repoRoot }`
entries for a repo whose bundle is not at the default location; when
`knowledge` in `.ai/workflow/manifest.json` is absent or an empty list, the
default `docs/okf/` applies. See
[Install reference](docs/install-reference.md) for the field's exact path
rules and validation behavior.

Per selected harness, the installer writes the compact `SKILL.md` entrypoint,
its `references/` files, and one subagent definition per role
(`.claude/agents/`, `.codex/agents/`, or `.opencode/agents/`). Each harness's
read-only posture (explorer, reviewer, and advisor) is tool-level where the
harness supports it. Codex's reviewer inherits the caller's sandbox instead
(its prompt prohibits source edits, so temporary/build checks stay
possible), and wherever a sandbox is writable, shell-level mutation is
guarded by instruction only, not enforced. See [Harnesses](docs/harnesses.md)
for the exact per-harness file list and the honest read-only-posture
writeup, including the reviewer's own narrower write boundary.

## Role profile

`--profile` selects which subagent roles get installed for Claude Code, Codex,
and opencode:

| Profile | Roles installed | When to use it |
|---|---|---|
| `full` (default) | explorer, task-slicer, implementer, reviewer, advisor | the full workflow: read-only discovery, task slicing, implementation, review, and escalation to an advisor when needed |
| `minimal` | implementer, reviewer | a small or well-understood repo where discovery, slicing, and escalation add ceremony without payoff |

The reviewer is never omitted from either profile: the Standing Rule "always
review" applies regardless of profile, so `minimal` is the write+check pair,
not "just implementer". There is no per-role checklist; the two profiles are
the only supported shapes.

**Advisor (escalation).** The fifth `full`-profile role, `advisor`, is
read-only and consulted only at defined escalation triggers (architectural
uncertainty, a review deadlock, a high-risk decision, and similar); it
recommends, never decides. `minimal` never installs it, the same as explorer
and task-slicer. See [Role profile reference](docs/role-profile-reference.md)
for the full trigger list.

```bash
npx orchestrator-workflow@0.70.0 init --profile minimal --yes
```

Interactively (no `--yes`), the installer asks one additional question —
which profile to install — defaulting to `full`. `--profile` rejects any
value other than `minimal` or `full` with a clear error instead of silently
falling back to a default.

**Re-runs and profile changes.** A plain re-run keeps the recorded profile;
`--profile` explicitly overrides it, and a `full` to `minimal` downgrade
leaves the now-untracked role files on disk with a printed note. See
[Role profile reference](docs/role-profile-reference.md) for the exact
override and uninstall-cleanliness rules.

## Model preselection

Routing is a harness-specific map from role and tier to a complete
`{model, effort}` selection, set with `--routing <json-file>` and deep-merged
into `.ai/workflow/manifest.json`; `--models` is the backward-compatible,
per-role input for Claude Code and opencode only (never Codex); `--codex-models <json-file>` is a sparse Codex-only alias map whose supplied aliases update their role/tier leaves below any explicit `--routing` leaf, each alias a model id or an ordered array whose later entries are substitutes; `--codex-catalog <json-file>` validates the installed Codex leaves against a supplied model listing before writing, and `--codex-fallback <stop|degrade>` decides what happens when that listing lacks a selected model: `stop` (default) ends the install and prints the substitution table, `degrade` applies it and records each substitute under `routingResolution` while `routing` keeps the intended selection (see [When the catalog lacks a selected model](docs/model-routing-reference.md#when-the-catalog-lacks-a-selected-model)). Every
installed agent file carries its own pinned effort regardless of `--tiers`;
`--tiers` additionally renders one `<role>-<tier>.md`/`.toml` variant file
per non-default tier. See [Model routing reference](docs/model-routing-reference.md)
for the default-model table, the `--routing` JSON shape, the Codex default
routing table, opencode model resolution, and the full effort-tiers
mechanics (including the `CLAUDE_CODE_EFFORT_LEVEL` environment override).
To move a single leaf off the defaults, see
[Choosing a different leaf](docs/model-routing-reference.md#choosing-a-different-leaf).

### Effort tiers

The per-role default effort (`medium` for explorer, task-slicer, and
implementer; `high` for reviewer and advisor) is pinned in each agent file
on Claude Code and Codex; on opencode it depends on the resolved model. The
effort of a tier variant is not always its tier name (the implementer and
reviewer `xhigh` variants run a stronger model at `high`). The default models
are `sonnet` for explorer and implementer, `opus` for task-slicer and
reviewer, and `fable` for advisor; a `models` value recorded in an existing
manifest, and every recorded routing leaf, wins on a re-install.
See [Model routing reference: Effort tiers](docs/model-routing-reference.md#effort-tiers)
for the full role/tier table, the per-harness frontmatter shape, and the
tier variants `--tiers` renders.

## Run modes

Every run records a mode in `00-goal.md`: `single`, `delegated`, or `batch`.
`delegated` is the default and the flow this README describes. In `single`
the orchestrator implements one coherent workstream itself; `batch` runs
implementers in parallel worktrees. The reviewer is mandatory in all three modes.
The definitions, the rule for choosing a mode, and the run files each mode
requires are stated once, in the Run mode section of the installed skill
reference
[`run-state-and-harness.md`](assets/skill/references/run-state-and-harness.md).

## Spec handover

A run can bind itself to one approved spec with the `spec` marker in
`00-goal.md`: the shipped default line `<!-- spec: ref = none -->` binds
nothing, and the bound form
`<!-- spec: ref = <spec-dir>@<commit>, digest = sha256:<hex> -->` names the
spec directory, the commit the spec is read at, and the digest of the spec's
normative layer at that commit. A third form,
`<!-- spec: advisory = <spec-dir>@<commit> -->`, uses a spec as an extra
verification layer without binding it. One spec per run, and no task of the run edits
the bound spec's normative files. When the spec itself is the problem the
implementer stops and returns `status: blocked` with `interrupt_reason` set to
one of `contradicts-acceptance`, `unsolvable`, or `too-many-open-questions`
(the field is `none` on every other return); the orchestrator stops the run's
remaining spec-bound tasks, records the reason as a row in `03-decisions.md`,
and hands it to the operator. The reviewer checks the spec state at the head of
the delta instead of trusting the implementer's account: it runs the spec
tool's final lint and its digest at the head, and a final-lint error, a digest
other than the marker's, or a spec check that could not run is a high finding
that blocks acceptance. Closing the bound spec stays the spec tool's: the
orchestrator runs that tool's closing check at the head and records its
output in `06-handoff.md` as recorded evidence. The marker grammar, the
`interrupt_reason` vocabulary, and the reviewer's spec duty are defined once,
in the installed skill reference
[`spec-handover.md`](assets/skill/references/spec-handover.md).

## Operator-level install

An operator who maintains many repositories can set defaults once with
`setup` and project them onto each target with `apply --target <repo>`,
instead of re-answering the same `init` prompts per repo; `doctor` reports
each registered target's status and `adopt` brings an already-installed
repository under management without changing it. A `codex:` warning tells
you when a codex target's root instruction file exceeds Codex's
`project_doc_max_bytes` instruction budget, as described in
[Operator-level install](docs/operator-install.md). `init`/`uninstall` remain
fully supported and unchanged for a single-repository install. See
[Operator-level install](docs/operator-install.md) for the full command
reference (every flag, the `--sync` precedence inversion, the kit-version
pin, and the registry/locking model).

## Ownership and re-runs

`init` is idempotent: a second run changes nothing. `AGENTS.md`/`CLAUDE.md`
belong to you (the installer only touches its own fenced section or import
line); templates, skills, and subagent definitions are kit-owned and
conflict-checked by file hash; `.ai/workflow/manifest.json` is the kit's
state file. A manifest that exists but cannot be used (it cannot be read, is
no regular file, is no JSON object, or carries another `kit` value or none) stops
`init` and `apply` with exit 1 before anything is written, `--force`
included; restore it from git, or move it aside and run again, which loses
the recorded pin, routing and file list. `apply` installs through the same path and is subject to the
same rules, refreshing this target's entry in the operator manifest on
every run that the [kit-version pin](docs/operator-install.md) does not
skip (a target pinned to a different version is skipped before its entry
is touched). See [Install reference](docs/install-reference.md) for the
exact per-file ownership rules.

The installer never reads, writes, or removes through a symbolic link in the
target repository. Before a run changes anything, `init`, `apply`, and
`uninstall` check every path they would touch, and each directory above it,
without following links; a link anywhere on one of those paths, a dangling
one included (a symlinked `AGENTS.md`, `CLAUDE.md`, `.ai/`, `.claude/`,
`.codex/`, `.agents/`, or `.opencode/`, or a linked kit file), stops the
whole run with a message naming the link and a non-zero exit code, and
nothing is written. To proceed, replace the link with a regular file or
directory. That includes a `CLAUDE.md` that links to `AGENTS.md`. The target
directory itself may be a symlink, and links the installer has no business
with are left alone. `doctor` follows no link to a file it reads in a target
either. Apart from the operator manifest in your home and the package's own
files, no command reads more than 8 MiB from one file or from stdin: a larger
input is an error that names the file and the limit (see
[Install reference](docs/install-reference.md#read-limit)).
`validate-briefing` and `validate-review-report` bound their input lower, at
256 KiB (262144 bytes), and put the bound on the read, before any parsing of
it, so an oversized or deeply nested input ends in bounded time.

## Uninstall

```bash
npx orchestrator-workflow@0.70.0 uninstall
```

Removes exactly what `init` created, driven by the manifest's file hashes:
unedited kit files are deleted, locally edited ones are kept and reported
(`--force` removes those too). The AGENTS.md section and the CLAUDE.md
import line are taken out; either file is deleted only when nothing but
init's own boilerplate remains. Kit directories are pruned only when empty,
and run history under `.ai/runs/` is always kept. `uninstall` exits 1 and
removes nothing when the manifest cannot be used, or when it records no
installed files (a hand install): delete those files by hand, as
[INSTALL-AGENT.md](INSTALL-AGENT.md) lists them. Interactive runs ask for
confirmation; non-interactive runs require `--yes`. A symlink on any file it would remove or edit stops it before anything is removed; a linked kit
directory is left out of pruning with a note (see
[Ownership and re-runs](#ownership-and-re-runs)).

## Reviewer-report validation

```bash
orchestrator-workflow validate-review-report path/to/return.yaml
```

Checks a reviewer return's YAML against the reviewer output contract's
required fields and enums, structurally only (it never judges semantic
adequacy or waives a finding). See
[`validate-review-report` CLI reference](docs/validate-review-report.md) for
every flag, exit code, and fence-detection edge case.

## Briefing validation

```bash
orchestrator-workflow validate-briefing path/to/briefing.yaml
```

Checks a subagent briefing's YAML against the Subagent input contract (its
optional `narrow_round`, `diagnosis_request` and `falsifiable_assumptions`
fields included) and the org-local rules of an optional rules
file, structurally only (it never judges whether the briefing is adequate for
its task or authorizes a spawn). See
[`validate-briefing` CLI reference](docs/validate-briefing.md) for the checks,
the rules file, and the exit codes.

## Run check

```bash
orchestrator-workflow run new <slug> [--mode single|delegated|batch] [--outward <classes>] [--repo <path>]... [--no-repo] [--runs-dir <dir>] [--force]
orchestrator-workflow run bind <repo-or-worktree> [--run <dir>] [--force]
orchestrator-workflow run close [<run-dir>] [--repo <path>]...
orchestrator-workflow run check [<run-dir>] [--format text|json] [--spec-repo <dir>] [--close]
```

`run new` creates `.ai/runs/<YYYY-MM-DD>-<slug>/` from the installed
templates (refused when their directory is, or lies behind, a symbolic link), records each repository's HEAD as the `run-base` markers, sets the
`mode` and `outward` markers, and writes the `.ai/run` pointer in each
repository; `run bind` adds one more repository to a run; `run close` removes
the pointers that name a run, also after its directory is deleted. A pointer
is written only where git ignores `.ai/run`, never through a symbolic link,
and a pointer to another live run is replaced only with `--force`. An
`--outward` class counts as granted only with the operator-instruction record
in `03-decisions.md`; `run new` prints that reminder and writes no such
record. `run new --no-repo` is for work that changes no repository (analysis,
measurement, verification, a workspace root that is not a git work tree): it
records `run-base = none`, no keyed marker and no pointer, and takes no
`--repo`, `--outward` class or `--mode batch`; `run bind` on such a run records
the repository's HEAD in place of `none`, also when the marker says `none` in
another form grounding-mcp takes as `none` (such as `NONE` or
`none (a remark)`), if its line is one comment that names `run-base` once.
`run bind` refuses, naming the lines, any other line by which grounding-mcp
would still take the run as `none`. Bind before the first change of that
repository. With no keyed line or further run-base value beside `none` (`run
check` reports either), such a run is never the acceptance record of a
repository change. Exit codes: 0 done, 1 refused, 2 usage error. Details: the
skill's `references/run-state-and-harness.md`, section "Creating and binding a
run".

Reads one run directory and reports, without writing: the run files its mode
requires and the grammar of the `run-base`, `mode`, `outward` and `spec`
markers in `00-goal.md`. With no `<run-dir>` it follows the `.ai/run` pointer
in the current directory, which must hold the absolute real path of a run
directory with a `00-goal.md`. A `run-base` still at `TODO` is a warning,
`none` is accepted unless a keyed `run-base[<repo>]` line or a further unkeyed
`solution-acceptance: run-base = <value>` text stands beside it, and
every other deviation is a finding, a run file over 8 MiB included. Exit codes: 0 no finding, 1 finding, 2 usage
error or unreadable input, a `00-goal.md` over 8 MiB included. With `--spec-repo <dir>` (a directory inside the
git work tree that holds the spec) an advisory `spec` marker is also checked
against git, read only: a pinned commit that is unknown, not an ancestor of
HEAD, a spec directory that the pinned commit does not hold, or a spec
directory followed by a commit that touched it is a warning, never a finding
(the directory is relative to the top level of that work tree, not to the
workspace that holds the run). Without `--spec-repo` no git command runs and an advisory
marker only gets a `note:` line that it was not checked. With `--close` it also
reads `05-review-findings.md` and `06-handoff.md` and reports, as findings, what
keeps the run from being closed completely: a `final-status` or
`acceptance-recommendation` marker that is missing, `TODO`, malformed or not
accepting, a high or critical findings-table row whose Decision is not
`accepted` or `defer`, a findings section without a table, and the untouched
placeholder row; the rules are those of the grounding-mcp completeness reader,
with the deviations listed in [Run contracts](docs/run-contracts.md#closing-check).
`--close` always prints a `note:` line that it does not read the review-method
and method-applied records.
Without `--close` the output and exit codes are unchanged. The grammar is in the skill's
`references/run-state-and-harness.md`, section "Checking a run". The check
never grants an outward class.

## Documentation

- [Architecture: why this shape](docs/architecture.md): the orchestrator/subagent loop diagram and rationale.
- [Run contracts](docs/run-contracts.md): the acceptance-criteria contract and `03-decisions.md`'s decision-authority rules.
- [Install reference](docs/install-reference.md): the agent-led install's conflict check, templates-only re-run rules, and the `knowledge` manifest field.
- [Harnesses](docs/harnesses.md): the per-harness installed-file list and the honest read-only-posture writeup.
- [Role profile reference](docs/role-profile-reference.md): the advisor's escalation triggers and profile/tier re-run behavior.
- [Model routing reference](docs/model-routing-reference.md): the default-model table, the `--routing` JSON shape, the Codex default routing table, opencode model resolution, and the effort-tiers mechanics.
- [Operator-level install](docs/operator-install.md): the full `setup`/`apply`/`doctor`/`adopt` command reference.
- [`validate-review-report` CLI reference](docs/validate-review-report.md): every flag, exit code, and fence-detection edge case.
- [`validate-briefing` CLI reference](docs/validate-briefing.md): the contract and narrow-round checks, the rules file, and the exit codes.
- [Curated knowledge bundle](https://github.com/LanNguyenSi/agent-dx/tree/master/packages/orchestrator-workflow/docs/okf): the OKF-format reference docs for this package's own contracts and mechanics, at `docs/okf/`, the default location a repository falls back to when `knowledge` in `.ai/workflow/manifest.json` is unset.
- [agentic-coding-playbook](https://github.com/LanNguyenSi/agent-dx/tree/master/packages/agentic-coding-playbook): the extended role prompts and organizational guidance this kit's skill references.

## Development

This package lives in the [agent-dx](https://github.com/LanNguyenSi/agent-dx)
monorepo, alongside the sibling agentic-coding-playbook package (see
Documentation above). `npm test` (vitest) and `npm run typecheck` run from
`packages/orchestrator-workflow`; see the repository root's
`CONTRIBUTING.md` for the full contributor workflow, including the
"Releasing okf-kit" order (`test/docs-consistency.test.ts` pins the
`okf-kit@<version>` this repo's CI installs against the sibling
`packages/okf-kit` package's version).

The package's main entry also exports a programmatic API: `runInit` and
`runUninstall`, harness detection and parsing, the role, profile, tier, and
model constants, the routing helpers, and the Codex agent-file composer. The
CLI calls the same functions.

## License

MIT.
