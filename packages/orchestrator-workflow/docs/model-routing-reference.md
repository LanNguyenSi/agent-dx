# Model routing reference

The default per-role model table, the full `--routing` JSON shape, the Codex
default routing table, opencode model resolution, and the effort-tiers
mechanics behind the [package README](../README.md)'s "Model preselection"
section.

## Default model routing

`--models` is the backward-compatible, per-role input for Claude Code and
opencode. It does not configure Codex. `--models role=x` sets the model of that
role's default tier only (the unsuffixed agent file); the other tiers keep the
model of their class in the table under [Effort tiers](#effort-tiers). When
`--models` does not name a role, its default-tier model is the alias behind the
model class of the role's default tier in that table, and a `models` value
already recorded in an existing manifest wins over it for that install:

| Role | Default | Why |
|---|---|---|
| explorer | `sonnet` | broad reading, and a mistake is cheap to notice |
| task-slicer | `opus` | decomposition judgment, and a bad cut surfaces late and costs whole rounds |
| implementer | `sonnet` | a narrow pre-sliced task with tests, and the tests catch mistakes |
| reviewer | `opus` | skeptical judgment, and the last check before acceptance |
| advisor | `fable` | a second opinion at escalation, only useful when at least as strong as the model the orchestrator session runs on |

**Existing installs keep their routing.** A re-install preserves every
recorded routing leaf, so changed defaults reach only a fresh install, a leaf
you change, or a leaf that was never recorded. The rule is: a recorded leaf is
kept, and a leaf that was never recorded takes the current default. Its
visible consequences:

- A harness whose tier leaves were never recorded follows the current table.
  Adding opencode to an install, or turning `--tiers` on for an opencode
  install that never resolved its variants, gives the opencode variants the
  current table while the Claude Code variants of the same install keep the
  leaves recorded for them. The default-tier model of that role still comes
  from the recorded `models` value.
- Codex leaves are recorded by every version that knows routing, also on an
  install that does not use Codex. Codex added to such an install keeps the
  recorded Codex defaults. A manifest that records no routing is read with
  the Codex leaves of the old table too (see below), so Codex added to it
  takes those, not the current ones.
- A partial recorded routing map is filled with the current default for every
  leaf it lacks.

A manifest recorded before routing existed, one that contains only `models`,
is read as the routing derived with the tier-uniform table it was installed
under (every role: `low` is `haiku`, `medium` and `high` are `sonnet`, `xhigh`
is `opus`, with the effort equal to the tier name) and is then preserved like
any recorded routing; the next write records it. This holds for every
harness: the Codex leaves take the old aliases with the effort equal to the
tier name as well, mapped to the bundled model ids, whichever harnesses are
selected. It holds for the repository manifest and for the operator manifest
alike, so `doctor` and `apply --sync` compare and project that routing
instead of the current table. A new target applied from operator defaults
that record no routing therefore gets the old tier-uniform table, not the
current per-role defaults. To adopt the
current defaults for a role on an existing install, patch its leaves with
`--routing`, for example:

```json
{
  "claude": {
    "task-slicer": {
      "medium": { "model": "opus", "effort": "medium" },
      "high": { "model": "opus", "effort": "high" }
    },
    "advisor": { "high": { "model": "fable", "effort": "high" } }
  }
}
```

The orchestrator itself runs on the session's main model. For Codex, start the
orchestrator on `gpt-6-astra` at `high` effort; use `xhigh` for demanding work.
The installer does not mutate global or fleet Codex configuration to enforce
that recommendation.

## Choosing a different leaf

The defaults above are the starting point. When a leaf needs to move:

- Adjust effort before the model. Beyond `high`, prefer the stronger model at
  lower effort, as the shipped `xhigh` implementer and reviewer do.
- Go down a class only for work whose mistakes are cheap to notice. Small
  models are not the place for code edits without a test, slicing, review or
  advice.
- Go up a class for long unattended runs, large migrations, or when the next
  effort step no longer helps.
- Compare by the cost of the finished task including fix rounds, not by the
  price per token. When unsure, keep the default.
- Change one leaf at a time and keep the prior routing as the rollback input.

The vendor guidance behind these rules: for Claude models,
[which Claude model to build with](https://claude.dev/blog/which-claude-model-should-you-build-with/);
for Codex, [models](https://learn.chatgpt.com/docs/models) and
[subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents). The
install agent applies the same rules from
[INSTALL-AGENT.md](../INSTALL-AGENT.md), which carries them without depending
on this page.

## Routing JSON shape

Routing is a harness-specific map from role and tier to a complete
`{model, effort}` selection. Pass a JSON file with `--routing`; the CLI deep
merges only the leaves you provide and records the resulting effective map in
`.ai/workflow/manifest.json`. The role's default-tier key configures its
unsuffixed file; another allowed key configures the corresponding
`<role>-<tier>` variant when `--tiers` is enabled. For example:

```json
{
  "codex": {
    "implementer": {
      "medium": { "model": "gpt-6.1-sol", "effort": "medium" },
      "xhigh": { "model": "gpt-6-astra", "effort": "xhigh" }
    }
  }
}
```

The file is validated before anything is written. Valid harness keys are
`claude`, `codex`, and `opencode`, and role keys are the five role names. A
leaf must name a tier its role supports (see [Effort tiers](#effort-tiers))
and contain exactly `model` and `effort`, with `effort` one of `low`, `medium`,
`high`, or `xhigh`. A model is a plain id without whitespace. opencode leaves
need a `provider/model` id, and Codex leaves cannot use a Claude alias
(`sonnet`, `opus`, `haiku`, `fable`). A Codex leaf names a concrete Codex model
id: the internal class names `small`, `balanced` and `strong` are inputs of
`--codex-models`, which maps them to ids, and a `--routing` leaf that names one
is rejected like any other invalid leaf, with the error naming that leaf. Any
other key is rejected, and the error names the valid values.

An omitted `--routing` preserves the exact persisted map on a re-install.
Changing one leaf leaves the others intact, which makes a previous manifest a
usable rollback record. Model updates are deliberate per role and tier: the
installer never interprets a newer model as automatically better and never
rewrites a preserved choice merely because another model exists.

## Codex defaults

Codex uses native `.codex/agents/*.toml` custom agents. The file shape
follows the
[official Codex subagent configuration](https://learn.chatgpt.com/docs/agent-configuration/subagents).
The defaults follow the vendor's model guidance
([models](https://learn.chatgpt.com/docs/models),
[subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)):
the balanced model for most work, the small model for narrow, well-defined
tasks at `high` effort, and the strong model for the most demanding work. The
effort is not always the tier name. The shipped routing is:

| Role | Tier | Model | Effort |
|---|---|---|---|
| explorer | low | `gpt-6-luna` | high |
| explorer | medium (default) | `gpt-6.1-sol` | medium |
| explorer | high | `gpt-6.1-sol` | high |
| task-slicer | low | `gpt-6.1-sol` | low |
| task-slicer | medium (default) | `gpt-6.1-sol` | medium |
| task-slicer | high | `gpt-6.1-sol` | high |
| implementer | low | `gpt-6-luna` | high |
| implementer | medium (default) | `gpt-6.1-sol` | medium |
| implementer | high | `gpt-6.1-sol` | high |
| implementer | xhigh | `gpt-6-astra` | high |
| reviewer | medium | `gpt-6.1-sol` | medium |
| reviewer | high (default) | `gpt-6-astra` | high |
| reviewer | xhigh | `gpt-6-astra` | xhigh |
| advisor | high (default) | `gpt-6-astra` | high |
| advisor | xhigh | `gpt-6-astra` | xhigh |

When you have a deterministic Codex model catalog, pass it with
`--codex-catalog <json-file>`. The CLI validates the selected Codex model and
effort pairs before writing. The catalog is a JSON array of models, or an
object with a `models` array. Each model has a unique `slug` and may list
`supported_reasoning_levels` as objects with an `effort` field. Only the
selections for installed roles and tiers are checked: a selected model that is
not in the catalog, or an effort it does not list, stops the install before any
kit file is written; a model without `supported_reasoning_levels` only produces
a warning. For a missing model the error lists the substitutes that
`--codex-fallback degrade` would use (see
[When the catalog lacks a selected model](#when-the-catalog-lacks-a-selected-model)).
The bundled `assets/codex-models.json` alias map is not a catalog.
Without a supplied catalog the CLI performs no online entitlement check;
offline or account-specific availability remains unknown.
Use the harness's native capability commands, such as `codex debug models`, to
refresh a catalog before installation when appropriate. A bundled-capability
view describes what the binary knows and does not prove account entitlement.

The bundled `assets/codex-models.json` maps the internal aliases `small`,
`balanced`, and `strong` to the shipped concrete IDs. These aliases are
installer inputs only: native agent files and manifests always record the
resolved concrete ID, and `--routing` accepts the concrete IDs only, never a
class name. To migrate only selected classes, pass a sparse JSON
file through `--codex-models <json-file>`, for example
`{"balanced":"gpt-example"}`. It creates complete routing leaves with each
matching leaf's default effort from the table above; it does not alter omitted aliases or a plain
reinstall. An explicit `--routing` leaf is applied afterward and has highest
precedence, including when a custom effort must be retained.

An alias value is a model id or an array of model ids, in
`assets/codex-models.json` and in `--codex-models` alike, for example
`{"strong":["gpt-first","gpt-second"]}`. The first entry is the intended model
of the class and is the only one the routing uses; a single id is a list of
one. The later entries are candidates: models the installer may substitute for
the intended one, and only in the case the next section describes. A list must
not be empty or name a model twice; a file that does is rejected by `init`,
`apply`, and `setup` before anything is resolved or written. Several lists may
name the same model: an alias map that gives one model id to two or three
aliases is valid, with and without a catalog, also when a supplied list names
a model that the bundled list of another alias keeps. `--codex-models`
replaces the bundled list of each alias it names as a whole.

### When the catalog lacks a selected model

An account may not offer a model the routing names. In Codex the model in the
agent file wins over a value passed at spawn, so the file itself has to name a
model the account offers. `--codex-fallback <stop|degrade>` decides what an
install with `--codex-catalog` does about an installed Codex leaf whose model
the catalog lacks. `init`, `apply`, and `setup` accept it. Without a catalog
the option has no effect: nothing is checked.

- `stop` (the default) ends the install before any file is written. The error
  prints the substitution table: one line per affected leaf with role, tier,
  intended model and effort, and the model and effort `degrade` would use, or
  `no substitute` with the reason.
- `degrade` applies that table. It still ends the install before any file is
  written when one affected leaf has no substitute.

The substitute of a leaf is chosen by a fixed rule, in this order:

1. The first later candidate in the list of the leaf's own alias class that
   the catalog offers and that counts as that class. Candidates listed before
   the leaf's model are not considered.
2. Otherwise the first candidate, in list order, that the catalog offers in
   the list of the next lower class and that counts as that class: `strong`,
   then `balanced`, then `small`.
3. Otherwise the leaf has no substitute. The installer never drops the model
   line to let the leaf inherit the session model.

The class of a model is the lowest alias class whose candidate list names it,
with `small` below `balanced` below `strong`. This one rule gives the class of
a leaf, through its intended model, and the class of every candidate. A model
named by several lists belongs to the lowest of them, as intended model and
as substitute: an entry of a higher list that a lower list names too is
skipped in the higher list and is taken only from the lower one, as a
`lower-class` substitute. Later entries of a higher list are not reached by a
leaf whose intended model also sits in a lower list, because that leaf counts
as the lower class. The row of a leaf that ends without a substitute names
each offered entry that was skipped this way and the class it counts as.

A leaf whose model is in no candidate list is never substituted: an
explicitly chosen model outside the lists is not replaced, and the install
stops and names the leaf. The source of a leaf does not matter: a leaf set
through `--routing` that names a listed model is treated like any leaf of
that class.

Floors: a reviewer or advisor leaf is never substituted with a model of a
class below `balanced`; the walk down the classes stops there. A model that
the `small` list names counts as `small` wherever else it is listed, so it
never becomes the substitute of such a leaf. When only `small` models are
available for such a leaf, it has no substitute. An operator who wants a
lower-listed model on a reviewer or advisor leaf sets that leaf with
`--routing`.

Operator note: a strong leaf already falls back to the `balanced` list by
rule 2. Repeating the balanced model in the `strong` list is allowed and
changes nothing: the model still counts as `balanced`.

Effort of a substituted leaf: a leaf that dropped to a lower class runs at
`high` at least. The result is then clamped to the levels the catalog lists
for the chosen model: the level itself when listed, otherwise the next lower
listed level, otherwise the lowest listed one. A model without
`supported_reasoning_levels` keeps the effort and produces the warning above.
A lower-class candidate that lists no level of `high` or above is not used.

The record. `routing` in `.ai/workflow/manifest.json` stays the intended
routing; a substitution never changes it. The substituted leaves are recorded
under `routingResolution`, and the agent files are rendered from the `used`
values:

```json
{
  "routingResolution": {
    "codex": {
      "reviewer": {
        "high": {
          "intended": { "model": "gpt-6-astra", "effort": "high" },
          "used": { "model": "gpt-6.1-sol", "effort": "high" },
          "reason": "lower-class"
        }
      }
    }
  }
}
```

`reason` is `class-candidate` (rule 1) or `lower-class` (rule 2). The key holds
only substituted leaves and is absent when there is none, so an install that
never substitutes keeps the manifest it had. A malformed `routingResolution`
is a read error, like a malformed `routing`. Every substitution is printed
with role, tier, intended and used model.

Re-install. The intended routing is sticky as described above.

- Without a catalog the record is kept and the files do not change; each kept
  substitute is printed.
- With a catalog every installed Codex leaf is resolved again from its
  intended selection. A leaf whose intended model the catalog offers returns
  to it, its record is removed, and a note says so. A leaf whose model is
  still missing needs `--codex-fallback degrade` again; otherwise the install
  stops with the table. Candidate lists are not stored in the manifest: a
  re-install that should choose among the same substitutes passes the same
  `--codex-models` file again, otherwise the bundled lists apply.
- A record is dropped, with a note, when the intended selection of its leaf
  changed, its model or only its effort.
- The record of a leaf that is not installed in a run (its tier variants are
  off) is not resolved. With a catalog it is dropped, with a note, when the
  catalog offers the intended model at the intended effort, and otherwise
  carried with one note per carried record. When Codex is not among the
  harnesses of a run, or there is no catalog, the record is carried unchanged.
- A kit version older than this behavior ignores the record and discards it on
  a re-install; that install renders the intended models again for the leaves
  it installs.
- A tier-variant file that a run with tiers off left on disk is untracked and
  keeps its content, also after its record was dropped. A later run with tiers
  on reports it under conflicts and keeps that content until the file is
  removed or `--force` is given; only then does the leaf render its intended
  model.

`doctor` and `apply --sync` compare and project the intended routing, so a
substitution alone is not a divergence; drift detection and `uninstall` use
the file hashes of what was rendered. The operator manifest holds the intended
routing and never a `routingResolution`: `setup --codex-fallback degrade`
saves defaults whose models the catalog lacks, prints the substitute an
install run with the same `--codex-models` file and a catalog would use, and
leaves the substitution to each `init` or `apply` that passes a catalog and
`degrade`. That install chooses from the candidate lists it is given: an
`apply` without the file uses the bundled lists and may find a different
substitute or none, so the table to agree on is the one that `init` or `apply`
prints.

## opencode model resolution

opencode requires fully-qualified `provider/model-id`
strings (e.g. `github-copilot/claude-sonnet-4.6`). At install time the CLI
runs `opencode models` to fetch the live catalog and auto-detects which
provider to use (the one that offers Claude models). The lookup runs the
`opencode` found on `PATH` from the home directory, never from the target
repository; on Windows it never uses the current directory or a relative
`PATH` entry and starts only `.exe` or `.com` files. Because the repository's
opencode configuration is not loaded for the lookup, providers defined only in
the repository's `opencode.json` are missing from the catalog; pass fully
qualified `--models` entries (`provider/model-id`). When exactly one such
provider exists the aliases are resolved to the highest-version matching id in
the catalog. When multiple providers offer Claude models the CLI warns and asks
you to pass `--opencode-provider <id>` to disambiguate, or to supply
fully-qualified ids per role via `--models`. The alias `fable` resolves
against ids that start with `claude-fable`, like the other aliases against
their own family token. When the catalog has no model for a default-tier alias (the
role's default, or an alias given through `--models`), the `model:` line is
omitted, the subagent inherits the session model, and the installer prints a
warning; no other model replaces the alias. A tier variant is keyed to a model
class instead: when the catalog has no model for its class, the variant uses
the next lower class that does have one (`fable` falls back to `opus`, then
`sonnet`, then `haiku`) and the installer prints a note naming the role, the
tier and the class used. A fall-back across more than one class is printed as
a warning instead of a note. Reviewer and advisor variants never use a class
below `medium`: when only a lower class resolves, the variant is not rendered
and the installer prints a warning naming the role and the tier. Messages are
printed for the leaves that this run assigns, not for recorded ones. A model already
recorded for a leaf is kept and not re-resolved. If no class at or below
resolves, or no resolution is possible at all (catalog empty, `opencode`
binary absent, ambiguous provider), the `model:` frontmatter line is omitted
entirely and the subagent inherits the session/default model, a safe,
portable fallback. Fully-qualified ids in
`--models` always pass through unchanged regardless of the catalog.
Nested-path providers like `openrouter` (whose ids look like
`openrouter/anthropic/claude-...`) are not auto-resolved from aliases and must
be supplied as a fully-qualified `--models` entry, e.g.
`reviewer=openrouter/anthropic/claude-opus-4.8`.

### When the lookup fails

The lookup fails when `opencode models` gives no catalog. The install still
succeeds, and one warning on stderr names the cause and the roles left without
a model:

| Cause in the warning | Meaning |
| --- | --- |
| `program not found` | no `opencode` on `PATH` (on Windows, no `opencode.exe` or `opencode.com`) |
| `exit code N` | it ended with a non-zero status; the first non-empty line of its error output follows, without terminal colors and cut after 200 characters |
| `ended by signal` | a signal ended it; the error line follows in the same way |
| `no answer within the time limit` | it ran longer than the limit of 10 seconds |
| `too much output` | standard output and error output together passed 8 MiB |
| `no usable line` | it ended with status 0 and printed no `provider/model-id` line |
| `it could not be started` | anything else, for example a file that may not be executed or a home directory that does not exist |

`OW_OPENCODE_TIMEOUT_MS` changes the time limit. It takes a positive whole
number of milliseconds; any other value, the empty string included, gives a
warning and the default of 10000. A program that ignores the stop signal
(`SIGTERM`) is still waited for after the limit. A program that ended with
status 0 but left a process holding an output stream is waited for up to the
limit, and the catalog it printed is then used.

A failed lookup records nothing new. The `opencodeModels` and
`opencodeClassModels` maps of the manifest stay as they were, so the next
`init`, `apply` or `setup` without flags asks again for every role and tier
that has no model and no earlier record. Models recorded before are kept, also
when the run passed `--opencode-provider` or an alias through `--models`, and
an alias is not applied to a role recorded as inheriting either; the warning
says so, and the flag has to be passed again. Fully-qualified `--models` and
`--routing` values apply as usual.

A successful lookup that finds no model for a role is something else: the
install records that the role inherits the session model, and later runs do
not ask again.

To check afterwards whether models were resolved, look for the `model:` line
in the installed files (`.opencode/agents/*.md`; a file without it inherits
the session model, and an unresolved tier variant has no file) and at
`.ai/workflow/manifest.json`: `routing.opencode` holds the models, and an
`opencodeModels` or `opencodeClassModels` map records that what it names no
model for, and `routing.opencode` does not either, inherits on purpose. To
resolve such a record again, run with `--opencode-provider <id>`; a record in
the operator defaults counts for `apply` too and is resolved with `setup
--opencode-provider <id>`. An earlier version wrote that record after a failed
lookup too.

## Effort tiers

`--tiers` renders an additional per-role subagent definition for each
non-default effort tier, alongside the one default (unsuffixed) agent file
`--profile` already installs. Each tier variant is a standalone subagent
definition, not a modification of the default file. Claude Code and opencode
use `<role>.md` / `<role>-<tier>.md`; Codex uses `<role>.toml` /
`<role>-<tier>.toml`.

**Every default file carries its own pinned effort, independent of
`--tiers`.** The harness composers add the role's own default routing
selection to the unsuffixed file. In the legacy Claude/opencode path this is
the effort of the role's default tier in the table below: `effort: medium` for explorer,
task-slicer, and implementer; `effort: high` for reviewer and advisor
(opencode: a `variant: high` line when the resolved model is Claude-family,
following the same dispatch rule tier variants use, `reasoningEffort:
medium`/`reasoningEffort: high` for a non-Claude-family provider-qualified
model, nothing for Ollama, a provider-less id, or an unresolved model). This
pin does not depend on `tiers`, so a plain install (no `--tiers`) already
carries it; the flag only controls whether the additional `<role>-<tier>.md`
variant files are also rendered. The motivation: a default spawn used to
silently inherit the orchestrator session's own effort, so a `high`-effort
orchestrator session made every default subagent spawn at `high` too,
regardless of the role's own intended weight; the pin makes each role's
effort deterministic and independent of the caller's session. A `--tiers`-off
install (the default) has no variant files and therefore no in-install
escalation path off a default's pinned effort; run `init --tiers` afterward
if a task ever needs one.

Default off, like every optional pack in this kit: a fresh install renders
no variant files unless asked. `--tiers` turns the feature on for that run,
`--no-tiers` turns it off; a plain re-run with neither flag keeps whatever
the previous install had, the same override-vs-persist rule already used
for `--profile` and `--models`. There is no interactive prompt for it:
`tiers` is opt-in/off via the flags only. Neither Codex nor the other harnesses
get `max` or `ultra` variants from this kit.

```bash
npx orchestrator-workflow@0.70.0 init --tiers --yes
```

Turning tiers back off with `--no-tiers` after having them on follows the
same pattern as a `full` to `minimal` profile downgrade: `init` prints a note
naming the now-untracked `<role>-<tier>.md` variant files and how to remove
them, rather than deleting them or leaving the leftover unexplained.

**Which tiers each role gets.** A role never gets a variant file for its own
default tier: that would collide with, and duplicate, the default file.

| Role | Tiers available | Default tier (no variant file) |
|---|---|---|
| explorer | low, medium, high | medium |
| task-slicer | low, medium, high | medium |
| implementer | low, medium, high, xhigh | medium |
| reviewer | medium, high, xhigh | high |
| advisor | high, xhigh | high |

With `--profile full` and every tier rendered, that is 5 default files plus
10 variant files: 15 files total per harness.

**Tier to model class to effort.** Each role and tier resolves to a model
class and an effort value. The effort is not always the tier name: the
implementer and reviewer `xhigh` variants run a stronger model at `high`.

| Role | Tier | Model class | Model alias | Effort requested |
|---|---|---|---|---|
| explorer | low | small | `haiku` | `low` |
| explorer | medium | medium | `sonnet` | `medium` |
| explorer | high | medium | `sonnet` | `high` |
| task-slicer | low | medium | `sonnet` | `low` |
| task-slicer | medium | large | `opus` | `medium` |
| task-slicer | high | large | `opus` | `high` |
| implementer | low | medium | `sonnet` | `low` |
| implementer | medium | medium | `sonnet` | `medium` |
| implementer | high | medium | `sonnet` | `high` |
| implementer | xhigh | xlarge | `fable` | `high` |
| reviewer | medium | medium | `sonnet` | `medium` |
| reviewer | high | large | `opus` | `high` |
| reviewer | xhigh | xlarge | `fable` | `high` |
| advisor | high | xlarge | `fable` | `high` |
| advisor | xhigh | xlarge | `fable` | `xhigh` |

The model classes, from the weakest to the strongest, back these aliases on
Claude Code:

| Model class | Model alias |
|---|---|
| small | `haiku` |
| medium | `sonnet` |
| large | `opus` |
| xlarge | `fable` |

Claude Code variants carry both a `model:` line (the class's alias) and an
`effort:` line in frontmatter. Read-only roles (explorer, reviewer,
advisor) keep `disallowedTools: Edit, Write, NotebookEdit` on their variants
too.

**opencode variants key off the resolved model's family, not its provider
prefix**, since opencode's effort surface is not uniform across model
families:

- **Claude-family models** (any resolved id whose provider is
  `anthropic/`, or whose segment after the provider prefix contains
  `claude-`, which covers `anthropic/claude-...` as well as a Claude model
  fronted by a different provider, e.g. `github-copilot/claude-sonnet-4.6`
  or the nested `openrouter/anthropic/claude-opus-4.8`): only the `high` and
  `xhigh` efforts get an effort field, as `variant: high` and `variant: max`
  respectively; `low` and `medium` collapse to no effort field at all,
  since opencode's `variant:` option does not distinguish an effort below
  `high`. This collapse is deliberate and documented, not a bug: a
  `low`/`medium` variant on a Claude-family model still gets its class's
  `model:` line, just no `variant:` line.
- **Ollama, or an id with no provider prefix**: no effort field at all.
  There is no known effort passthrough for Ollama, and an id with no `/`
  resolves to no provider to key the decision on.
- **Every other non-Claude-family model**: a plain `reasoningEffort: <effort>`
  line, `xhigh` included (opencode's built-in OpenAI-style variants
  document an `xhigh` reasoning effort).

The variant's `model:` line is resolved the same way the base per-role model
is (an `opencode models` catalog lookup against the auto-detected or
`--opencode-provider`-specified provider), just keyed by the tier's model
class instead of by role. When a successful lookup cannot resolve a model for
a class, the CLI warns once on stderr and **no variant file is rendered for
that class at all**, not a file with a missing `model:` line: a variant
with no resolved model would carry neither a `model:` nor an effort line, an
indistinguishable no-op duplicate of the base file with no ledger entry to
compare it against, so `init` skips writing it entirely (a
[failed lookup](#when-the-lookup-fails) names those variants in its one warning
instead). This guard and its
warning are opencode-scoped only; Claude Code variants resolve `model:` from
a plain alias (`haiku`/`sonnet`/`opus`/`fable`) and need no live catalog lookup, so
they are unaffected.

Codex variants carry `model` and `model_reasoning_effort` from their exact
routing leaf. The canonical role prompt becomes `developer_instructions`.
Runtime dispatch follows the client's actual capabilities: select the named
installed agent when supported; otherwise, if spawning supports explicit model
and effort, read the installed TOML and pass its selection, developer
instructions, and narrow task contract into a fresh task-local spawn. A
full-history spawn may not permit a model override. If that explicit spawn
cannot accept a sandbox override, explorer and advisor inherit the caller's
sandbox and their prompt is the edit guard. When native spawning is
unavailable, run the same contract inline and sequentially for every role except
the reviewer: an inline review, under the same contract, needs the operator's
agreement for that review, recorded as a waiver, and is held without it (the
installed skill reference `run-state-and-harness.md`, Harness notes). The orchestrator
alone spawns agents. In particular, it must not choose `implementer-low` when
the task requires a test, typecheck, lint, build, or named mutation probe.

**Warning: `CLAUDE_CODE_EFFORT_LEVEL` overrides every agent's frontmatter
`effort:`, tier variants included.** Claude Code's `effort:` frontmatter
field does work: it reaches the model request as `output_config.effort`.
But when the harness environment sets `CLAUDE_CODE_EFFORT_LEVEL`, that
environment variable wins over the frontmatter `effort:` on every installed
agent, tier variants and default files alike, not just the one this feature
adds. Check for it before relying on a specific tier variant's requested
effort actually taking effect. `doctor` warns (an `env:` line, `envWarnings`
in JSON) when the variable is set to a non-empty value in its own environment
and at least one inspected target records the `claude` harness. It sees only
the shell `doctor` runs in, so no warning does not show that a Claude Code
session runs without the variable. Separately, `doctor` names a tier file that
a target's manifest no longer lists, or any other file at a kit path, as
`untracked` (kit path not in the manifest); see
[Operator-level install](operator-install.md).

The pin is also emitted unconditionally regardless of which model the role
resolves to via `--models`, including a model with no effort support at all
(e.g. `--models reviewer=haiku` still renders `model: haiku` followed by
`effort: high`). On Haiku 4.5, which does not support the `effort`
parameter, the harness ignores the pinned value rather than rejecting it
(anchored by a measurement, see CHANGELOG 0.23.0).
