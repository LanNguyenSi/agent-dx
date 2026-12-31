# Installing via a coding agent

Give your agent this single line:

```text
Follow the install instructions at https://raw.githubusercontent.com/LanNguyenSi/agent-dx/master/packages/orchestrator-workflow/INSTALL-AGENT.md
```

The agent fetches this file and executes the numbered instructions in the
"Instructions for the agent" section at the bottom. The two sections in
between explain, for you, what those instructions make the agent do and
which files it may touch, so you can audit the prompt before delegating.

The audit applies to the revision you read: the link above tracks `master`,
which is mutable. For a stable audit, pin the URL to a commit SHA instead
(replace `master` with the SHA).

## What the linked instructions do

1. **Inspect the repository and installed state**: detect harness configs,
   read an existing workflow manifest, and inspect native model capabilities
   where the harness provides them. Existing choices and authorization are
   evidence; the agent does not make you answer them again.
2. **Prepare a concrete configuration diff**: selected harnesses, profile,
   tier variants, and the complete per-harness role/tier routing that will be
   persisted. Existing routing leaves remain exact unless you asked to change
   them. The agent records the prior routing in its handoff as the rollback
   input and never treats "latest" or "newer" as a reason to change models.
3. **Ask only when needed**, for a material preference, missing authority, or
   a conflict that changes the result. Then run the non-interactive CLI with
   `--routing <json-file>` for the reviewed deep patch and, when available,
   `--codex-catalog <json-file>` for deterministic Codex capability checking.
   If the installer reports conflicts with locally edited files, inspect the
   concrete files and reuse any overwrite authority already granted for that
   scope. Ask before a `--force` re-run only when authority or conflict scope
   remains unresolved. The compact skill core and its required `references/`
   files are one coherent bundle: the installer checks every destination for
   conflicts before it activates a new core, and keeps the current bundle
   unless an authorized `--force` replaces the affected files. **The operator
   path**: when an operator has already run `orchestrator-workflow setup`
   on this machine (an operator manifest exists at
   `<operator home>/manifest.json`, where the operator home is
   `~/.orchestrator-workflow/` unless `ORCHESTRATOR_WORKFLOW_HOME` names a
   different directory), the agent runs
   `orchestrator-workflow apply --target <repo>` instead of `init`, which
   sources its defaults from that operator install and registers the
   repository under it. A repository that already has the kit installed
   and only needs bringing under that management, with nothing in it
   changed, is registered with `orchestrator-workflow adopt <repo>`
   instead of either command.
4. **Manual fallback only when npx or the registry is unavailable**: create
   the same files by hand from this repository's `assets/` directory,
   following the byte-precise rules in step 4 below. This manual path
   covers `init` only; there is no manual equivalent for `apply` or
   `adopt`, both of which require the installed CLI.
5. **Verify and report back**: describe the applied routing, prior routing
   rollback input, installed profile and variants, and the supported dispatch
   path (named selection, explicit model/effort spawn from the installed TOML,
   or inline/sequential fallback for every role except the reviewer). Include
   checks run, unknown capability or entitlement gaps, and conflicts left in
   place. The workflow never opens a GUI or changes fleet or global harness
   configuration.

### Write surface

The install creates or touches only these paths:

- `.ai/workflow/templates/00-goal.md` through `06-handoff.md`,
  `.ai/workflow/manifest.json`, `.ai/runs/.gitkeep` (new files). The
  orchestrator later writes a per-worktree `.ai/run` pointer at run time (a
  machine-local absolute path, not written by the installer); add it to the
  repository's `.gitignore`. This repository's own `.ai/workflow/manifest.json`
  can additionally carry an optional `pin` (a kit version recorded by
  `apply --pin`/`--unpin`/`--force-pin`, absent when no pin was ever set)
  and an optional, hand-edited `knowledge` list (see "The `knowledge`
  manifest field" in `docs/install-reference.md`).
- **Operator path only** (`apply`/`adopt`, not `init`): the operator's own
  home's manifest, `<operator home>/manifest.json`, where the operator home
  is `~/.orchestrator-workflow/` unless `ORCHESTRATOR_WORKFLOW_HOME` names a
  different directory, gains or updates its record of this repository,
  guarded by a transient `.manifest.lock` directory held only for the
  duration of that write. Neither path lives inside the target repository.
- `AGENTS.md`: the marker-fenced workflow charter (at most 800 words) is
  appended (file created when missing); content outside the
  `<!-- orchestrator-workflow:begin -->` / `<!-- orchestrator-workflow:end -->`
  markers is never modified
- `CLAUDE.md`: one `@AGENTS.md` import line appended when missing; the file
  is created with a short heading when absent (Claude Code harness only)
- `.claude/skills/orchestrator-workflow/SKILL.md` and one
  `.claude/skills/orchestrator-workflow/references/<name>.md` per file in
  `assets/skill/references/`, plus
  `.claude/agents/{explorer,task-slicer,implementer,reviewer,advisor}.md` (Claude Code)
- `.agents/skills/orchestrator-workflow/SKILL.md` and the same
  `references/*.md` files, plus
  `.codex/agents/{explorer,task-slicer,implementer,reviewer,advisor}.toml` (Codex)
- `.opencode/skills/orchestrator-workflow/SKILL.md` and the same
  `references/*.md` files, plus
  `.opencode/agents/{explorer,task-slicer,implementer,reviewer,advisor}.md` (opencode)

The per-role agent files above are the `full` profile (the default); the
`minimal` profile writes only the `implementer` and `reviewer` files for all
three harnesses and skips `task-slicer`, `explorer`, and `advisor` entirely.
When `--tiers` is on, each installed role
additionally gets one subagent file per non-default effort tier, named
`<role>-<tier>.md` for Claude Code/opencode or `<role>-<tier>.toml` for Codex
(never a file for the role's own default tier, which would collide with the
plain role file); see the package README's
"Effort tiers" section for the full role/tier table and the per-harness
frontmatter shape. `--tiers` is off by default and has no interactive
prompt equivalent in the manual fallback below (nor does its negation,
`--no-tiers`): the automated installer is the only path that renders
tier-variant files; a manual scaffold (step 4) does not cover them.
The manifest records the complete effective routing map, including exact
Codex model and effort selections. Nothing else in the repository is modified.
A symbolic link on any of these paths, or in a directory above one, is never
followed: the run stops before changing anything and names the link; replace
it with a regular file or directory and run again. Locally edited files are
reported as conflicts and left alone, never overwritten silently; the
exceptions are the kit-owned surfaces: `.ai/workflow/manifest.json` (the
kit's state file, rewritten whenever the applied state changes) and the
fenced AGENTS.md section itself, which is restored on re-run. A manifest
that exists but cannot be used (it cannot be read, is no regular file, is no
JSON object, or carries another `kit` value or none) is never overwritten: `init` and
`apply` end with exit 1 before changing anything, `--force` included; restore
it from git, or move it aside and run again, which loses the recorded pin,
routing and file list. An install by the installer is reversible:
`npx orchestrator-workflow@0.70.0 uninstall` removes exactly
this write surface again, keeping run history under `.ai/runs/` and any
locally edited files. A hand install (step 4 below) cannot be removed that
way; step 4 lists what to delete. Network access is limited to the npm registry (for
`npx`) and, in the manual fallback, this repository on github.com /
raw.githubusercontent.com. Native harness capability inspection is read-only;
the workflow does not open a GUI or mutate global or fleet configuration.

## Instructions for the agent

You are a coding agent that was pointed at this file. Execute the following
steps in the repository you were asked to install into.

1. Inspect the target before proposing changes:
   - Detect `.claude/` or `CLAUDE.md` (Claude Code), `.opencode/`,
     `opencode.json` or `opencode.jsonc` (opencode), and `.agents/` or
     `.codex/` (Codex).
   - Read `.ai/workflow/manifest.json` when present. Treat its harnesses,
     profile, tiers, legacy models, and exact routing as the reinstall
     baseline. Preserve them unless the operator already requested a change.
   - Inspect native model capabilities when the installed harness exposes a
     read-only command. For Codex, a refreshed `codex debug models` catalog
     can be supplied to the installer with `--codex-catalog`; a bundled-only
     view does not prove account entitlement. Do not invent a minimum harness
     version. If the catalog or entitlement is unavailable offline, report
     that gap instead of claiming validation.
   - Check for an operator manifest as described under "Operator path" below.
     Existing authorization and preferences remain valid. Do not open a GUI
     or change global or fleet configuration.

2. Prepare a concrete, reviewable configuration diff. Infer the harness set
   from installed state and detected configs; infer the existing profile,
   tiers, and routing from the manifests. Use `full` for a fresh install
   unless the repository clearly calls for `minimal`. Build a routing JSON
   deep patch only for leaves that need to change. Its shape is
   `harness -> role -> tier -> {model, effort}`; the role's default-tier key
   configures the unsuffixed file. Preserve every omitted leaf. Keep the prior
   routing in the handoff as the rollback input. Never upgrade a model merely
   because a newer one exists, and ask the operator only when a material
   preference, authority boundary, or conflict remains unresolved. Choose
   models by "Choosing models" below: on a fresh install ask its two
   questions, keep the shipped defaults unless they give a reason to move a
   leaf, and note the reason for every leaf you move.

3. Run the non-interactive installer with the reviewed configuration:

   ```bash
   npx orchestrator-workflow@0.70.0 init --yes \
     --harness <claude,codex,opencode> \
     --profile <minimal|full> \
     [--models "explorer=<model>,task-slicer=<model>,implementer=<model>,reviewer=<model>,advisor=<model>"] [--codex-models <codex-model-aliases.json>] \
     [--routing <routing.json>] \
     [--codex-catalog <codex-catalog.json>] [--codex-fallback <stop|degrade>] \
     [--tiers | --no-tiers]
   ```

   Omit `--profile` to keep `full` (or, on a re-run, whatever profile was
   installed previously). `--models` is a backward-compatible input for
   Claude Code and opencode only; never use it to configure Codex. `--routing`
   is the highest-precedence deep patch. Add `--tiers` only when the operator asked for tier
   variants; add `--no-tiers` only when the operator explicitly wants them
   turned off on a re-run that previously had them on; omit both to keep
   tiers off on a fresh install, or whatever value was previously installed
   on a re-run. If the command reports conflicts, inspect the concrete files,
   reuse prior overwrite authority for the same scope, and ask before
   `--force` only when authority or scope remains unresolved.
   The conflict check covers the compact core and the complete required
   `references/` set before replacing either, so a non-forced re-run preserves
   the current coherent bundle. The workflow charter in `AGENTS.md` points into those references, so resolve a conflicted skill bundle (or re-run with `--force`) in the same refresh that updates the charter; a held-back bundle does not install the references the new charter points to.

   **Operator path**: before running `init`, check whether an operator
   manifest already exists on this machine, at
   `<operator home>/manifest.json` (the operator home is
   `~/.orchestrator-workflow/` unless `ORCHESTRATOR_WORKFLOW_HOME` names a
   different directory). If it does, run
   `orchestrator-workflow apply --target <repo>` with the same flags in
   place of `init --yes` instead: it sources its defaults from the operator
   install and the target's own prior settings, and registers the
   repository. If the repository already has the kit installed and the
   operator only wants it brought under that management without any file
   changes, run `orchestrator-workflow adopt <repo>` instead and skip the
   rest of this step.

4. Only if npx or the registry is unavailable, scaffold manually from
   https://github.com/LanNguyenSi/agent-dx/tree/master/packages/orchestrator-workflow/assets.
   This manual path does not cover `--tiers`: it never renders
   tier variant files, regardless of what the operator asked
   for in step 2; tell the operator tier variants require the automated
   installer (step 3). It also cannot safely reproduce native Codex TOML from
   the Markdown assets without duplicating the installer's serializer. For a
   Codex manual fallback, install the shared skill only and state the
   inline/sequential role fallback that applies until the automated CLI can
   generate `.codex/agents/*.toml`: every role except the reviewer runs inline
   and sequentially, and a review runs inline only with the operator's
   agreement for that review, recorded as a waiver; without it the review is
   held (the installed skill reference `run-state-and-harness.md`, Harness
   notes).

   Before writing any skill core manually, check its destination and every
   required `references/*.md` destination for local conflicts. If any conflict
   exists, preserve the current core/reference bundle; write replacements only
   with the same explicit overwrite authority required by the automated path.

   - `.ai/workflow/templates/00-goal.md` through `06-handoff.md` from
     `assets/templates/`, unchanged.
   - `.ai/runs/.gitkeep`, empty. The orchestrator later writes a
     per-worktree `.ai/run` pointer at run time (a machine-local absolute
     path, not written by the installer); add the line `/.ai/run` to the
     repository's `.gitignore`.
   - Append the content of `assets/agents-md-section.md` to `AGENTS.md`
     (create the file when missing; the installer starts a fresh file with a
     `# Agent instructions` heading). Never change anything outside the
     `<!-- orchestrator-workflow:begin -->` / `<!-- orchestrator-workflow:end -->`
     markers.
   - Claude Code: `.claude/skills/orchestrator-workflow/SKILL.md` from
     `assets/skill/SKILL.md`, plus every regular Markdown file in
     `assets/skill/references/` at the matching `references/` path. For each role in the chosen profile (all five
     for `full`; only `implementer` and `reviewer` for `minimal`),
     `.claude/agents/<role>.md` from
     `assets/agents/<role>.md` with `model: <operator's choice>` added as a
     new line directly after the `description:` line, then
     `effort: <medium|high>` on the next line (`medium` for explorer,
     task-slicer, and implementer; `high` for reviewer and advisor; this
     pinned default effort is unconditional, not tied to whether the
     operator asked for `--tiers`; see the package README's "Effort tiers"
     section), that placement matching the installer's output byte for
     byte. For the explorer, reviewer, and advisor roles additionally,
     `disallowedTools: Edit, Write, NotebookEdit` goes on a new line
     directly after the `effort:` line. Ensure `CLAUDE.md` exists and
     contains a line `@AGENTS.md`.
   - Codex: `.agents/skills/orchestrator-workflow/SKILL.md` and the same
     `references/*.md` files.
     Do not hand-author `.codex/agents/*.toml`; report the native-agent
     limitation above and use the inline/sequential role fallback. The
     reviewer is never part of that fallback: a review runs inline only under
     the exception in the Harness notes of the installed
     `run-state-and-harness.md`.
   - opencode: `.opencode/skills/orchestrator-workflow/SKILL.md` from
     `assets/skill/SKILL.md`, plus matching `references/*.md`, unchanged.
     For each role in the chosen profile (same set as Claude Code above),
     `.opencode/agents/<role>.md` from `assets/agents/<role>.md`, with the
     frontmatter rewritten to this order: `description:` (unchanged), then
     `mode: subagent`; the `name:` line is dropped. Only emit a
     `model: <provider/model-id>` line when you have a fully-qualified id
     (i.e. the value contains a `/`, such as
     `github-copilot/claude-sonnet-4.6`). For a bare alias (`sonnet`, `opus`,
     `haiku`, `fable`) or any bare id without a provider prefix, **omit the `model:`
     line entirely** — the subagent then inherits the session/default model,
     which is the safe portable fallback. The installed CLI resolves aliases
     to fully-qualified ids by running `opencode models` at install time; in a
     manual install you may not have a live catalog, so omitting `model:` is
     correct. When you do have a fully-qualified `model:` value, add the same
     pinned-default-effort line (see the package README's "Effort tiers"
     section for the exact dispatch rule), keyed by
     the role's own default tier instead of a suffix tier (`medium` for
     explorer/task-slicer/implementer, `high` for reviewer/advisor): a
     resolved Claude-family model gets `variant: high` for reviewer/advisor
     and no effort line at all for the three medium-default roles, a
     non-Claude-family provider-qualified model gets `reasoningEffort:
     medium` or `reasoningEffort: high`, and Ollama or a provider-less id
     gets no effort line either way; when `model:` is omitted (the common
     manual-fallback case above), omit the effort line too, the same
     no-live-catalog fallback. For the explorer, reviewer, and advisor roles
     additionally, `permission:` goes on a new line directly after
     `mode: subagent` (or after `model:`/the effort line when present),
     followed by `  edit: deny` (two-space indent) on the next line.
     Example read-only role frontmatter (explorer, reviewer, or advisor) when
     no model is resolved:
     ```yaml
     ---
     description: "..."
     mode: subagent
     permission:
       edit: deny
     ---
     ```
   - `.ai/workflow/manifest.json`, exactly this shape (harnesses MUST be an
     array, `profile` is `"minimal"` or `"full"`, legacy models keyed by role,
     version = the kit version you installed, read from this kit's own
     `packages/orchestrator-workflow/package.json` `version` field):

     ```json
     {
       "kit": "orchestrator-workflow",
       "version": "<kit version you installed>",
       "harnesses": ["claude", "opencode"],
       "profile": "full",
       "tiers": false,
       "models": {
         "explorer": "sonnet",
         "task-slicer": "opus",
         "implementer": "sonnet",
         "reviewer": "opus",
         "advisor": "fable"
       },
       "files": {},
       "installedAt": "<ISO 8601 timestamp of this install>"
     }
     ```

     Under `minimal`, `models` only needs the `implementer` and `reviewer`
     keys (the roles actually installed); the missing keys fall back to the
     kit's defaults if the profile is later switched back to `full`. `tiers`
     is always `false` from this manual path, since it never renders
     tier-variant files (see step 4's opening note above).

     A manual install may leave the `files` hash map empty; a later `init`
     run then treats existing kit files conservatively and reports conflicts
     rather than overwriting them.

     `uninstall` cannot remove a hand install: with an empty `files` map it
     ends with exit 1 before removing anything. Delete by hand what the steps
     above created:
     - `.ai/workflow/manifest.json` and `.ai/workflow/templates/00-goal.md`
       through `06-handoff.md`
     - `.ai/runs/.gitkeep` (the run folders next to it are your history)
     - in `AGENTS.md`, the block from `<!-- orchestrator-workflow:begin -->`
       to `<!-- orchestrator-workflow:end -->`
     - in `CLAUDE.md`, the `@AGENTS.md` line, if the hand install added it
     - in `.gitignore`, the `/.ai/run` line, if the hand install added it
     - the `orchestrator-workflow/` directory under `.claude/skills/`,
       `.agents/skills/` and `.opencode/skills/`
     - `.claude/agents/<role>.md` and `.opencode/agents/<role>.md` for the
       roles of the installed profile

     After a later `init` over a hand install, `uninstall` removes only the
     kit files that run recorded (those matching the kit byte for byte, or
     overwritten with `--force`); delete the remaining ones from this list.

5. Verify the expected files and manifest entries, then report back: which
   harnesses and roles were installed; the exact model and effort per routed
   role/tier, as a table; the reason for every leaf that differs from the
   shipped default and, for Codex, every substituted model together with the
   model it replaces; whether variants were rendered; the prior routing to use
   for a rollback; the commands actually run; any offline capability or
   entitlement gap; and conflicts left in place.

`--codex-models` accepts a sparse object keyed by the internal Codex aliases
`small`, `balanced`, and `strong`. It deliberately replaces both model and
tier-standard effort on matching leaves, so use `--routing` to preserve or
select a custom effort; omitted aliases preserve existing selections. A value
is a model id or an ordered array of ids: the first is the model the routing
uses, the later ones are substitutes for `--codex-fallback degrade`.

### Choosing models

What each role's work demands:

- explorer: broad reading; a mistake is cheap to notice.
- task-slicer: decomposition judgment; a bad cut surfaces late and costs whole
  rounds.
- implementer: a narrow, pre-sliced task with tests; the tests catch mistakes.
- reviewer: skeptical judgment; the last check before acceptance.
- advisor: a second opinion at escalation; only useful when at least as strong
  as the model the orchestrator session runs on.

The shipped defaults. Claude Code and opencode: each cell is model class,
Claude alias and effort; `*` marks the role's default tier (the unsuffixed
file), `-` a tier the role does not have. opencode resolves the alias to the
matching model of its provider when a provider is detected; when none is, or
the provider does not offer a class, the opencode model resolution section of
`docs/model-routing-reference.md` says what is written instead (a lower class,
never below the medium class for reviewer and advisor variants, or no model
line).

| Claude Code and opencode | low | medium | high | xhigh |
|---|---|---|---|---|
| explorer | small `haiku` low | medium `sonnet` medium * | medium `sonnet` high | - |
| task-slicer | medium `sonnet` low | large `opus` medium * | large `opus` high | - |
| implementer | medium `sonnet` low | medium `sonnet` medium * | medium `sonnet` high | xlarge `fable` high |
| reviewer | - | medium `sonnet` medium | large `opus` high * | xlarge `fable` high |
| advisor | - | - | xlarge `fable` high * | xlarge `fable` xhigh |

Codex: each cell is alias class, bundled model id and effort, marked the same
way.

| Codex | low | medium | high | xhigh |
|---|---|---|---|---|
| explorer | small `gpt-6-luna` high | balanced `gpt-6.1-sol` medium * | balanced `gpt-6.1-sol` high | - |
| task-slicer | balanced `gpt-6.1-sol` low | balanced `gpt-6.1-sol` medium * | balanced `gpt-6.1-sol` high | - |
| implementer | small `gpt-6-luna` high | balanced `gpt-6.1-sol` medium * | balanced `gpt-6.1-sol` high | strong `gpt-6-astra` high |
| reviewer | - | balanced `gpt-6.1-sol` medium | strong `gpt-6-astra` high * | strong `gpt-6-astra` xhigh |
| advisor | - | - | strong `gpt-6-astra` high * | strong `gpt-6-astra` xhigh |

When to move a leaf:

- Adjust effort before the model. Beyond `high`, prefer the stronger model at
  lower effort, as the shipped `xhigh` implementer and reviewer do.
- Go down a class only for work whose mistakes are cheap to notice. Small
  models are not the place for code edits without a test, slicing, review or
  advice.
- Go up for long unattended runs, large migrations, or when the next effort
  step no longer helps.
- Compare by the cost of the finished task including fix rounds, not by the
  price per token. When unsure, keep the default.

Codex specifics: there is no class above `strong`. The small class runs at
effort `high` for narrow tasks. The routing stays pinned in the installed
agent file: the leaf in the file is what runs, and a value passed at spawn
does not replace it. An account may not offer a bundled model. When the
install includes Codex, refresh the listing (`codex debug models`) and pass it
with `--codex-catalog`; when the listing cannot be fetched, follow step 1 and
report the gap instead of claiming validation. The installer stops before it
writes anything when a selected model is missing from the supplied catalog, so
settle the substitution first. Run the installer once with the default
(`--codex-fallback stop`): its error is the substitution table, one line per
affected leaf with the intended model and effort and the model and effort the
installer would use instead, or `no substitute` with the reason. The table to
agree on with the operator is the one printed by the `init` or `apply` run
that will install: the candidate lists are not stored, so the table of
another run, or the line `setup` prints, holds only when the install is given
the same `--codex-models` file. Show that table to the operator and ask. Pass
`--codex-fallback degrade` only after the operator agreed; it applies exactly
that table. When the operator wants other models, or a leaf has no
substitute, pass the agreed models through `--codex-models` (a model id per
alias class, or an ordered array whose later entries are the substitutes to
try first) or a `--routing` patch instead. Several aliases may name the same
model, for an account with fewer models than classes. A model named by
several lists counts as the lowest of those classes, as intended model and as
substitute, so a model that the small list names never becomes the substitute
of a reviewer or advisor leaf; to run such a leaf on it, set the leaf with
`--routing`. A list that names a model twice is rejected before anything is
written. Only a leaf whose model is in no
candidate list is never substituted; a `--routing` leaf that names a listed
model is treated like any leaf of that class.
Do not move a reviewer or advisor leaf below the balanced class unless the
operator says so; `degrade` never does. Record the intended routing next to
the applied one in the handoff, so the install can return to it. With
`degrade` the manifest does this as well: `routing` keeps the intended
routing, `routingResolution` lists each substituted leaf with its intended and
used selection, and a later install with a catalog that offers the intended
model again returns to it by itself. A re-install without a catalog keeps the
substitutes.

This subsection applies to the automated installer (step 3). The manual
fallback in step 4 renders neither tier variants nor Codex agent files, so
there is no leaf to choose there beyond the default model per role.

Before an install that has no recorded routing to preserve (a fresh `init`, or
an `apply` to a target without one) ask the operator these two questions, and
only these unless a conflict remains. Ask the first only when the advisor is
installed (the `full` profile):

1. Which model does the orchestrator session run on? That decides whether the
   default advisor leaf is strong enough. If the advisor would be weaker than
   the orchestrator, propose the stronger leaf or say that the advisor adds
   little.
2. Does cost or quality have priority for implementation work? That decides
   whether you propose any deviation at all. Without a stated priority, keep
   the defaults.

Change one leaf at a time, keep the prior routing as the rollback input, never
move a model merely because a newer one exists, and let an existing install
keep its recorded routing. Background:
https://claude.dev/blog/which-claude-model-should-you-build-with/ (this file
does not depend on it).
