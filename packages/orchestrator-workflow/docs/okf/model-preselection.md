---
type: module
title: Model preselection and routing
description: How legacy role models and harness-specific role/tier selections flow through the CLI and manifests into agent definitions.
tags: [models, routing, cli, manifest, per-role, harness-adapters]
timestamp: 2026-12-31T12:21:37Z
sources:
  - packages/orchestrator-workflow/src/models.ts
  - packages/orchestrator-workflow/src/routing.ts
  - packages/orchestrator-workflow/src/routing-state.ts
  - packages/orchestrator-workflow/src/codex-fallback.ts
  - packages/orchestrator-workflow/src/codex.ts
  - packages/orchestrator-workflow/src/cli.ts
  - packages/orchestrator-workflow/src/cli-inputs.ts
  - packages/orchestrator-workflow/src/init.ts
  - packages/orchestrator-workflow/src/opencode.ts
  - packages/orchestrator-workflow/src/assets.ts
  - packages/orchestrator-workflow/src/detect.ts
  - packages/orchestrator-workflow/src/operator-manifest.ts
  - packages/orchestrator-workflow/README.md
  - packages/orchestrator-workflow/docs/model-routing-reference.md
  - packages/orchestrator-workflow/INSTALL-AGENT.md
  - packages/orchestrator-workflow/assets/skill/references/delegation-and-tiers.md
  - packages/orchestrator-workflow/assets/skill/references/run-state-and-harness.md
  - packages/orchestrator-workflow/test/docs-consistency.test.ts
  - packages/orchestrator-workflow/test/init.test.ts
  - packages/orchestrator-workflow/test/routing.test.ts
  - packages/orchestrator-workflow/test/codex.test.ts
---

## What gets preselected

Five roles get a per-role model since 0.21.0 (four before it): `explorer`,
`task-slicer`, `implementer`, `reviewer`, `advisor`
(`Role` type and `ROLES`,
`packages/orchestrator-workflow/src/models.ts:1-4#"export const ROLES: Role[] = ["`). The orchestrator
itself is deliberately excluded from this map; it always runs on the
session's main model (`src/models.ts:294-296#"not configured here."`, policy restated below). Since
0.15.0 every role in `ROLES` still gets a preselected model regardless of
`--profile` (models are resolved before roles are filtered down to what the
profile installs); see [install-fence-mechanics.md](install-fence-mechanics.md)
for how `--profile` scopes which roles get an actual subagent file: since
0.21.0 `advisor` is scoped out of `minimal` the same way `explorer` and
`task-slicer` already were, via the same `MINIMAL_PROFILE_ROLES` set
(`src/models.ts:38#"const MINIMAL_PROFILE_ROLES: ReadonlySet<Role> = new"`) simply not naming it, no new profile logic needed.

Defaults (`src/models.ts:298-303#"as Record<Role, string>;"`, derived from the class of each role's default tier in `ROLE_TIER_DEFS`, documented in
`packages/orchestrator-workflow/docs/model-routing-reference.md:24#"a second opinion at escalation, only useful when at least as strong"`):

| Role | Default | Rationale (docs/model-routing-reference.md) |
|---|---|---|
| explorer | `sonnet` | broad reading, and a mistake is cheap to notice |
| task-slicer | `opus` | decomposition judgment, and a bad cut surfaces late and costs whole rounds |
| implementer | `sonnet` | a narrow pre-sliced task with tests, and the tests catch mistakes |
| reviewer | `opus` | skeptical judgment, and the last check before acceptance |
| advisor | `fable` | a second opinion at escalation, only useful when at least as strong as the model the orchestrator session runs on |

`ModelAlias` is `"sonnet" | "opus" | "haiku" | "fable"` (`src/models.ts:68-70#"export const MODEL_ALIASES: ModelAlias[] = ["`); a
role's value may also be a full model id or, for opencode, a fully-qualified
`provider/model-id` string (see below). Since 0.19.0, each role's
preselected model coexists with an independent, opt-in axis: effort-tier
subagent *variants* (`--tiers`/`--no-tiers`), covered in its own section
below, since they extend the frontmatter surface (an
`effort:`/`variant:`/`reasoningEffort:` line) rather than changing how the
base per-role model itself is chosen. Since 0.22.0, the base (unsuffixed)
file itself also carries a pinned effort line, unconditionally rather than
opt-in; see "Pinned default effort (0.22.0)" in the "Effort tiers" section
below.

## Flow: `--models` → manifest → subagent frontmatter

1. **CLI input.** `orchestrator-workflow init` accepts `--models
   "role=model,role=model"`, parsed by `parseModelsSpec` on top of a base
   map (`src/models.ts:119-147#"return result;"`). Unknown roles and malformed pairs throw;
   each value is validated by `assertValidModelId`: empty, trim, `:"'#\n\\`, plus every
   whitespace/control char (`MODEL_ID_FORBIDDEN_CHARS`, shared with `assertModelId`
   in `routing.ts`); the value lands in frontmatter as a plain YAML scalar
   (`src/models.ts:100-114#"or a plain id like anthropic/claude-opus-4-8"`).
2. **Base resolution + interactive fallback.** The CLI builds the base map
   as `DEFAULT_MODELS` overlaid with the *previous* manifest's models (if
   any), then applies `--models` on top; when running interactively with no
   `--models`, it prompts per role instead, defaulting each prompt to the
   already-resolved value (`src/cli-inputs.ts:366#"...DEFAULT_MODELS,"`, prompt UI at
   `src/cli-inputs.ts:124-145#"return models;"`). Since agent-dx task T-003, this whole
   resolution step (harnesses, profile, models, tiers, and the opencode
   catalog resolution) lives in a single reusable function,
   `resolveInitInputs` (`src/cli-inputs.ts`), which `init`'s CLI action
   calls; a later `apply --target` command can call the same function
   without duplicating the logic. Since 0.15.0 the interactive prompt only asks about
   the roles `rolesForProfile(profile)` selects (`src/cli-inputs.ts:108#"for (const role of roles) {"`
   iterates a `roles` parameter instead of the full `ROLES` list), so a
   `minimal` install is not asked for `explorer`/`task-slicer` models (and,
   since 0.21.0, not for `advisor` either: the same `rolesForProfile`
   scoping picked up the new role automatically, no `cli-inputs.ts` change
   required). Since
   0.19.0 the CLI also resolves `tiers` right after models, on the same
   override-vs-persist rule, now via a `--tiers`/`--no-tiers` negatable pair
   with no interactive prompt at all (`src/cli-inputs.ts:392#"const tiers = opts.tiers ?? previous?.tiers ?? false;"`; see "Effort
   tiers" below).
3. **Manifest.** `runInit` writes the resolved map to
   `.ai/workflow/manifest.json` under `models` (`src/init.ts:1382-1444#"{ force: true, atomic: true },"`,
   `desired` object at `:1382-1396#"...(pin !== undefined ? { pin } : {}),"`), alongside `kit`, `version`, `harnesses`,
   `profile`, `tiers` (since 0.19.0), and per-file hashes. On the next run,
   `readInstalledManifest` reads it back and re-validates every value with
   `assertValidModelId`; an invalid stored id is silently dropped (falling
   back to `DEFAULT_MODELS` for that role) rather than crashing
   (`src/init.ts:545-651#"? { pin: candidate.pin.trim() }"`, specifically `src/init.ts:568-572#"// Invalid model ids are dropped; the role falls back to defaults."`).
4. **Per-harness frontmatter.** For each selected harness, `runInit` calls a
   `compose*Agent` function per role that turns the resolved model string
   into that harness's frontmatter shape (`src/init.ts:678-739#"permission:"`,
   invocations at `src/init.ts:1249-1253#"options.models[role],"` for Claude Code and `init.ts:1334-1336#"composeOpencodeAgent(role, modelValue, defaultEffortLine),"` for
   opencode). Since 0.15.0 those invocations iterate `rolesForProfile(profile)`
   rather than the unconditional `ROLES` list, so a role's preselected model
   is only ever composed into a subagent file when the profile actually
   installs that role, see
   [install-fence-mechanics.md](install-fence-mechanics.md). Since 0.19.0 a
   second, sibling pair of `compose*AgentVariant` functions
   (`src/init.ts:767-782#"disallowedTools: Edit, Write, NotebookEdit"` Claude Code, `src/init.ts:840-859#"permission:"` opencode) composes the
   tier-variant files from the same `readAgentAsset` body; see "Effort
   tiers" below for what differs in their frontmatter.

## Per-harness frontmatter behavior

- **Claude Code.** `composeClaudeAgent` always emits a `model:` line;
  `claudeModelValue` is the identity function, so aliases and full ids pass
  through unchanged (`src/models.ts:305-306#"return (MODEL_ALIASES as string[]).includes(value);"`, `src/init.ts:694-705#"disallowedTools: Edit, Write, NotebookEdit"`). Since
  0.22.0 it also always emits a pinned `effort:` line right after `model:`
  (`tierDef(role, DEFAULT_TIER[role]).effort`, `src/init.ts:698-701#"selection?.effort ?? tierDef(role, DEFAULT_TIER[role]).effort"`; medium for
  explorer/task-slicer/implementer, high for reviewer/advisor), covered in
  its own "Pinned default effort (0.22.0)" section below. The read-only
  roles (`explorer`, `reviewer`, and since 0.21.0 `advisor`, per
  `READ_ONLY_ROLES` at
  `src/models.ts:18#"export const READ_ONLY_ROLES: ReadonlySet<Role> = new"`) additionally get
  `disallowedTools: Edit, Write, NotebookEdit` right after `effort:`
  (`src/init.ts:704-705#"disallowedTools: Edit, Write, NotebookEdit"`). Test coverage:
  `test/init.test.ts:116#"expect(slicer).toMatch(/^model: opus$/m);"` (the task-slicer carries `model: opus`) and
  `test/init.test.ts:117-122#"{{MODEL}}"` (`model: opus` present, and the
  `{{MODEL}}` placeholder is not left unsubstituted) and
  `test/init.test.ts:488-532#"expect(claudeSlicer).toContain("` (per-role alias mix installs correctly for Claude while
  opencode differs, see below).
- **opencode.** opencode needs a fully-qualified `provider/model-id`.
  `opencodeModelValue` (the pure fallback used when the CLI has not already
  resolved a catalog) passes through any value containing `/` and returns
  `undefined` otherwise (`src/models.ts:87-88#"return model.includes("`). The real CLI path is
  richer: when the `opencode` harness is selected, `resolveInitInputs`
  (`cli-inputs.ts`) shells out to
  `opencode models`, parses the catalog (`loadOpencodeCatalog`,
  `src/opencode.ts:374-405#"const models = parseOpencodeCatalog(stdout);"`), auto-detects the provider offering Claude
  models (`detectProvider`, `src/opencode.ts:49-73#"return { provider: undefined, ambiguous: false };"`; exactly one candidate
  provider resolves automatically, more than one triggers an "ambiguous,
  pass `--opencode-provider`" warning, none triggers a "no provider found"
  warning), and resolves each alias to the highest-versioned canonical match
  (`resolveAlias`, `src/opencode.ts:125-158#"return best;"`, non-canonical variants like
  `-fast`/`-thinking`/`-mini`/`-latest` deprioritized). `composeOpencodeAgent`
  emits `model:` only when a resolved value exists; otherwise the line is
  omitted entirely so the subagent inherits the session/default model
  (`src/init.ts:719-739#"permission:"`, comment at `:730-731#"// Omitting it lets the subagent inherit the session/default model."`). Since 0.22.0 it also takes
  an `effortLine` parameter, computed once by the caller via
  `opencodeEffortLine(DEFAULT_TIER[role], modelValue)` (`src/init.ts:1328-1332#"modelValue,"`)
  and emitted right after `model:` when the model was resolved; see "Pinned
  default effort (0.22.0)" below for the dispatch rule. Nested-path providers
  such as `openrouter/anthropic/claude-...` are never alias-auto-resolved and
  must be passed as fully-qualified `--models` entries (`packages/orchestrator-workflow/docs/model-routing-reference.md:378#"reviewer=openrouter/anthropic/claude-opus-4.8"`,
  confirmed by `test/init.test.ts:503-526#"expect(slicer).not.toContain("`, `openrouter/some-model` passes
  through unchanged). Confirmed end-to-end when the `opencode` binary is
  absent: every role's file omits `model:` (`test/init.test.ts:2367-2375#"${role}.md must not contain model:"`,
  the loop is `for (const role of ROLES)` so it already covers `advisor` for
  free, no test edit needed for the 0.21.0 role addition; an omitted `model:`
  also means `opencodeEffortLine` short-circuits to no effort line, so this
  case is unaffected by the 0.22.0 pin), and for a catalog that offers no Claude model the disambiguation hint goes to
  stderr, never stdout (`test/init.test.ts:2391-2397#"expect(result.stdout).not.toContain("`). A failed lookup (no catalog at all) is told apart from that: one warning names the cause and the roles left without a model, and the opencode maps stay as they were recorded, so a later run looks up again (`cli-inputs.ts:424#"if (lookupFailed) {"`).
- **Codex.** Codex receives native `.codex/agents/<role>.toml` definitions
  selected by `--profile`, plus non-default `<role>-<tier>.toml` variants when
  `--tiers` is enabled. Each file carries `model`,
  `model_reasoning_effort`, and the canonical role body as
  `developer_instructions`; explorer and advisor request a read-only sandbox,
  while reviewer inherits the caller's sandbox so it can run temporary/build
  checks and relies on its prompt to prohibit source edits. Runtime dispatch
  is capability-aware: use a native named selector when exposed; otherwise
read the installed TOML and pass its model, effort, instructions, and task
contract to an explicit task-local spawn; fall back to inline sequential
execution only when spawning is unavailable, and for the reviewer only with the operator's agreement for that review, recorded as a waiver (the review is held without it). A spawn surface without a sandbox
override leaves explorer/advisor under the caller's sandbox, with their prompt
as the edit guard. Only the orchestrator delegates.

## Harness-specific routing

`routing` is a sparse `harness -> role -> tier -> {model, effort}` map. Every
selection leaf is complete, while omitted leaves survive a deep merge.
`--codex-models <json-file>` supplies sparse internal aliases before the
explicit final `--routing <json-file>` patch for `init`, `setup`, or `apply`;
the explicit leaf wins for custom effort. Omitted aliases preserve leaves;
`--models` remains for Claude Code and opencode only; generated TOML and manifests contain resolved IDs.

At the library boundary, `InitOptions.routingMode` defaults to `patch`, so a
sparse `runInit` input preserves unrelated prior leaves. The CLI resolves its
authoritative state first and calls `runInit` with `replace`, preserving
`apply --sync` semantics. The shared routing-state helper also materializes
active legacy Claude selections and provider-qualified resolved opencode model
ids into persisted routing. Supported bare opencode ids cannot inhabit the
strict explicit-routing schema, so manifests preserve them in the optional
legacy `opencodeModels` and `opencodeClassModels` fallback maps instead.
A present map, including an empty map, records session inheritance for missing
slots unless an explicit routing leaf supplies that selection. An absent map
means legacy resolution is unknown; updates and doctor retain this distinction
(`routing-state.ts:104-122#"result[field] = bare;"`,
`routing-state.ts:128-134#"delete result.opencode?.[role]?.[tier];"`). A manifest that records no `routing` (installed before routing existed) is materialized once, when `readInstalledManifest` reads it (and `readOperatorManifest` for the operator defaults), by `materializePreRoutingRouting` with the tier-uniform table it was installed under (`PRE_ROLE_TIER_DEFS`) and, whichever harnesses the manifest lists, the Codex aliases and efforts of that time (`PRE_ROUTING_CODEX_ALIASES`), so a re-install keeps that routing and `doctor`/`apply --sync` compare it instead of adopting the per-role defaults for its non-default tiers.

Codex begins with a complete deterministic default map: Luna at low for
explorer and implementer, run at high effort; balanced Sol at task-slicer low, explorer,
task-slicer, and implementer medium/high, plus reviewer medium; Astra at implementer xhigh (at high effort), reviewer
high/xhigh, and advisor high/xhigh. Effort matches the routing tier except on those three leaves. The
orchestrator itself stays on
the session model;
`packages/orchestrator-workflow/docs/model-routing-reference.md:73-74#"for demanding work."`
recommends Astra/high normally and xhigh for demanding sessions without
changing global configuration.

The effective routing is persisted in the repo manifest. Reinstalls preserve
its exact leaves, operator setup stores routing with its other defaults,
`apply --sync` deliberately selects the operator routing baseline, and an
explicit routing file remains the highest-precedence deep patch. Newer model
ids do not replace persisted choices automatically; the prior manifest is the
rollback input.

`--codex-catalog <json-file>` provides offline-only validation before any
kit-owned write. The catalog is an array, or an object with a `models` array,
whose records use `slug` and optional `supported_reasoning_levels` effort
entries. A missing model or unsupported effort is an error, except that `--codex-fallback degrade` substitutes a missing model by the candidate rule of `planCodexFallback` in `src/codex-fallback.ts` and records it under `routingResolution` while `routing` keeps the intended leaf (see `docs/model-routing-reference.md`, "When the catalog lacks a selected model"); absent reasoning
metadata yields a warning. No supplied catalog means entitlement remains
unchecked. A bundled capability view does not establish account entitlement.

## Effort tiers (`--tiers` / `--no-tiers`)

Since 0.19.0, `init` also accepts `--tiers`: for each role, it renders one
additional subagent file per effort tier the role has that is not that
role's own default tier, alongside the base `<role>.md` file described
above. Off by default; there is no interactive prompt for it at all
(`src/cli-inputs.ts:392#"const tiers = opts.tiers ?? previous?.tiers ?? false;"`; the code comment there states explicitly why: tiers
is opt-in/off via the flags only). A fix-round-1 correction on the initial
0.19.0 release (review finding M2) added commander's negatable-option
counterpart, `--no-tiers`, so a re-run can explicitly turn a previously
installed `tiers: true` back off; before the fix `--tiers` was one-way and
the only route back to `tiers: false` was hand-editing the manifest.

**Tier data (`src/models.ts:150-211#"large:"`).** `Tier` is
`"low" | "medium" | "high" | "xhigh"` (`src/models.ts:155#"export type Tier ="`). `ROLE_TIERS` (`src/models.ts:162-167#"advisor: ["`) is
which tiers each role gets a variant for: explorer and task-slicer
`low, medium, high`; implementer all four; reviewer `medium, high, xhigh`;
since 0.21.0, advisor `high, xhigh` (the smallest tier list of any role:
its default already sits at `high`, one step below the reviewer's default
`--tiers` ceiling, so it only ever gets one variant, `-xhigh`).
`DEFAULT_TIER` (`src/models.ts:175-180#"advisor:"`) is the tier each role's plain file already
corresponds to (`medium` for explorer/task-slicer/implementer, `high` for
reviewer and, since 0.21.0, advisor), the tier a variant is never rendered
for since that would both collide with and duplicate the default file
(`init.ts:1259-1262#"composeClaudeAgentVariant("` Claude Code,
`init.ts:1341-1343#"const modelClass = def.modelClass;"` opencode, both a `continue` guarded by
`tier === DEFAULT_TIER[role]`, role-generic code unchanged by the role
addition). `ROLE_TIER_DEFS` (`src/models.ts:220-242#"advisor: {"`) maps each role and tier to a
`ModelClass` (`"small" | "medium" | "large" | "xlarge"`, `src/models.ts:188#"export type ModelClass ="`) and its requested
`effort` value (not always the tier's name: the implementer and reviewer `xhigh` variants run at `high`). `CLASS_MODELS` (`src/models.ts:208-212#"xlarge:"`) maps each
class to a `ModelAlias`: `small`->`haiku`, `medium`->`sonnet`,
`large`->`opus`, `xlarge`->`fable`. `Tier`, `ModelClass`, and all four maps are re-exported
from `src/index.ts` since fix-round-1 (review finding L2), the same
public-surface treatment `Profile`/`PROFILES` already had; the two
previously-unused `TIERS`/`isTier` exports that finding also flagged were
dropped outright rather than forced into a real call site, since the
`tiers` field they would degrade is a plain `boolean`, not a `Tier` value:
`isTier` had nothing to validate.

**Composition.** `composeClaudeAgentVariant` (`init.ts:767-782#"disallowedTools: Edit, Write, NotebookEdit"`) is the
tier-variant sibling of `composeClaudeAgent`: same frontmatter shape plus
`model: <CLASS_MODELS[modelClass]>` and `effort: <tier>` (in that order,
right after `description:`), and the same `disallowedTools:` line for
`READ_ONLY_ROLES`. `composeOpencodeAgentVariant` (`init.ts:840-859#"permission:"`) is the
opencode sibling; its effort line is decided by `opencodeEffortLine`
(`init.ts:817-830#"reasoningEffort: ${effort}"`, renamed from `opencodeVariantEffortLine` in 0.22.0 since
the function is no longer variant-only, see "Pinned default effort
(0.22.0)" below), which dispatches on model *family*, not provider id,
a fix-round-1 correction (review finding M4): the original 0.19.0 release
keyed the check on the literal provider string `"anthropic"`, so a Claude
model fronted by a different provider (`github-copilot/claude-sonnet-4.6`,
or the nested `openrouter/anthropic/claude-sonnet-4.6`) silently fell
through to the `reasoningEffort:` branch instead of the `variant:` one.
`isClaudeFamilyModel` (`init.ts:797-801#"return remainder.includes("`) now treats a resolved model id as
Claude-family when the segment after the first `/` contains `claude-`, or
the id starts with `anthropic/` outright, regardless of which provider
fronts it. Claude-family models get `variant: high` for the `high` tier and
`variant: max` for `xhigh`; `low`/`medium` on a Claude-family model get no
effort line at all (Anthropic's opencode `variant:` option does not
distinguish an effort below `high`, a documented collapse, not a bug: the
variant still gets its class's `model:` line). A non-Claude-family model
behind the `ollama` provider prefix, a *resolved* id with no provider
prefix at all (no `/`, so `provider` comes out `undefined` the same as the
Ollama branch checks against, review round 3, R3-L2/R3-L4, previously
missing from this sentence), and any tier whose class model could not be
resolved to a fully-qualified id at all (`modelValue` is `undefined`), all
get no effort line. Every other non-Claude-family, non-Ollama,
provider-qualified model gets a plain `reasoningEffort: <tier>` line,
`xhigh` included (D8: not mapped down to `high`, not dropped, it is part of
opencode's documented built-in OpenAI-style variant range). Both variant
composers share `tierDescriptionSuffix` (`init.ts:754-758#"${asset.description} (Effort tier: ${tier}.)"`), which appends
`" (Effort tier: <tier>.)"` to the role's own description. Since fix-round-2
(review finding R2-L1), `composeOpencodeAgentVariant` takes the decided
effort line as an explicit fourth parameter instead of recomputing it via a
second internal call to `opencodeEffortLine`: the caller (`runInit`'s
opencode tier loop) computes `effortLine` exactly once, right after the
resolved-model skip check that decides whether to write the variant at all
(that check depends only on `variantModelValue`, see "Unresolved-class
guard" below, not on `effortLine`), and hands the single computed value to
the composer instead of letting it recompute the same value a second time
(review round 3, R3-L2: an earlier draft of this paragraph and the
composer's own JSDoc wrongly attributed the fourth-parameter change to the
composer "needing" `effortLine` to decide whether to skip the write; it
does not decide that at all, the caller's skip check runs first and does
not consult `effortLine`, so the real motivation is a single source of
truth for the value, not a skip decision).

**Unresolved-class guard (fix-round-1, review finding M1; hardened
fix-round-2, review finding R2-M3).** Before the fix-round-1 fix, a tier's
class model that failed to resolve (an empty opencode catalog, or
`--models` supplying already fully-qualified role ids that never trigger
class resolution at all) silently rendered a no-op opencode variant file
carrying neither `model:` nor an effort line, distinguishable from the base
file only by diffing the two, and with no warning anywhere. Two changes
close this. First, `resolveInitInputs`'s tier-class resolution loop
(`cli-inputs.ts:528#"// and need no live catalog lookup, so they are unaffected)."`) now returns one warning
line per unresolved class (`small`/`medium`/
`large`/`xlarge`; after a successful lookup only, a failed one gives a single combined warning) in its `warnings` array (agent-dx task T-003 moved this loop out
of `init`'s CLI action into `resolveInitInputs` so a later `apply --target`
command can reuse it; `init` still writes each returned warning to stderr),
mirroring `resolveOpencodeModels`'s own per-role warning style (a default-tier alias with no model is omitted with a `Warning:` and never replaced; a tier-variant class with no model of its own falls back to the next lower class that resolved, with a `Note:` line naming role, tier and class used, a `Warning:` when it drops more than one class, and no variant for a reviewer or advisor below the `medium` class)
(`opencode.ts:199-268#"return { resolved, warnings };"`) rather than staying silent. Second, `runInit`'s
opencode tier loop (`init.ts:1344-1372#"effortLine,"`) now checks whether the variant's
class model resolved at all (`variantModelValue !== undefined`,
`init.ts:1347-1359#"// rules in opencodeEffortLine above."`) and skips the write, and the manifest ledger entry,
entirely when it did not, so an unresolved class produces zero tier-variant
files for opencode instead of nine indistinguishable empty ones.

Fix-round-2 corrected two things about the first half of this guard, the
warning text itself. The fix-round-1 wording read `Warning: Tier model
class "<class>" (alias "<alias>"): <reason>; model: will be omitted for
its effort-tier variants.`, which was already false the moment fix-round-1
shipped: fix-round-1's own second half (the skip in `runInit` above) means
the variant file is never written at all, not written with just its
`model:` line missing, so "model: will be omitted" understated the real
effect. The wording also never named which harness it applied to, reading
as if it could affect Claude Code variants too, when Claude Code's
`model:` line resolves from a plain alias (`haiku`/`sonnet`/`opus`/`fable`) and
needs no live catalog lookup at all. The corrected wording
(`cli-inputs.ts:528#"// and need no live catalog lookup, so they are unaffected)."`) is `Warning: Tier model class "<class>" (alias
"<alias>") could not be resolved to an opencode model id (<reason>); no
opencode effort-tier variant files will be rendered for this class (Claude
Code variants are unaffected).`, stating both the real rendering effect and
the real harness scope; `test/init.test.ts:2410-2431#"expect(agents.sort()).toEqual(["` asserts the full
wording verbatim (a review-round-2 strengthening of the fix-round-1 tests,
which had only asserted the model class name appeared somewhere in
stderr). `docs/model-routing-reference.md`'s opencode-effort prose (moved
out of README.md) and the CHANGELOG 0.19.0 entry carried the same two stale
claims (the pre-M4 provider-keyed framing and this pre-fix-round-1 "model:
will be omitted" phrasing); both were corrected in the same fix-round-2
pass. No test pins that prose any more: the tier and model-class tables of
the same section are guarded against `models.ts` (see "Docs-consistency
pins" below), the sentences around them are covered by review.

**Rendering (`init.ts:1299-1372#"effortLine,"`).** For each harness and each role
`rolesForProfile(profile)` selects, `runInit` writes the base file exactly
as it always has (now including its own pinned default effort, see "Pinned
default effort (0.22.0)" below), then, only `if (tiers)`, loops
`ROLE_TIERS[role]` skipping the role's `DEFAULT_TIER` and writes
`<role>-<tier>.md` (`:1262#"composeClaudeAgentVariant("` Claude Code, `:1366-1371#"variantModelValue,"` opencode, the
opencode loop now carrying the unresolved-class skip described above). The
base file's own composition call takes no `tiers`-flag input at all, so a
tiers-off install renders byte-identical output to a tiers-on install (not,
since 0.22.0, to pre-0.19.0: the base file's own content changed with the
0.22.0 pin, see below): a structural, not just tested, guarantee against a
silent model downgrade (the reviewer's `opus` default in particular),
pinned with a content assertion (not just a file-set check) on the
legacy-manifest path since fix-round-1 (review finding L1,
`test/init.test.ts:1657-1673#"effort: medium"`, five-line frontmatter including the 0.22.0
`effort: medium` line) plus, since 0.22.0, a dedicated two-target diff test
(`test/init.test.ts:1678-1712#"tiers: false,"`) that installs into two separate targets,
one with `tiers: true` and one with `tiers: false`, and asserts every
role's default file is byte-for-byte identical between them on both
harnesses. With `--profile full` and tiers on, that is 5 base files plus 10
variants since 0.21.0 (was 4 base files plus 9 variants: 13 total, before
advisor added its own base file plus one `xhigh` variant): 15 total per
harness (`test/init.test.ts:1749-1794#"advisor's only variant is xhigh"` pins the count and, as a dedicated
anti-downgrade check, that `reviewer.md` still carries `model: opus` and, since 0.21.0, `advisor.md`
carries `model: fable` (`opus` before the per-role default routing), each with `effort: high` rather than no `effort:`
line since 0.22.0). opencode's variant `model:` values come from a new,
separate resolution pass keyed by `ModelClass` instead of `Role`
(`InitOptions.opencodeClassModels`, `init.ts:90-99#"opencodeClassModels?: Partial<Record<ModelClass, string | undefined>>;"`; resolved in `resolveInitInputs` at
`cli-inputs.ts:528#"// and need no live catalog lookup, so they are unaffected)."`, mirroring the existing per-role opencode resolution just above
it at `cli-inputs.ts:529-530#"Warning: Tier model class"`). The Claude-family-`variant:` and Ollama-no-effort-field
provider-branch outcomes are pinned at `test/init.test.ts:1953-1997#"expect(implementerLow).not.toMatch(" and test/init.test.ts:2008-2026#"model: ollama/llama3"`; a
resolved class id with no provider prefix at all (no `/`) reaches the same
no-effort-field outcome as Ollama but via `opencodeEffortLine`'s
`provider === undefined` branch rather than its `provider === "ollama"`
one, a case review round 3 (R3-L2/R3-L4) found missing from both this
doc's own prose and README's, pinned separately at `test/init.test.ts:2031-2054#"model: local-model"`; the plain
`reasoningEffort:` outcome for every other non-Claude-family, non-Ollama,
provider-qualified model is pinned at `test/init.test.ts:2059-2077#"reasoningEffort: high"`. The fix-round-1
family-dispatch correction adds two more cases pinning that the `variant:`
rule follows the model regardless of provider: `github-copilot/claude-sonnet-4.6`
(`test/init.test.ts:2081-2100#"model: github-copilot/claude-sonnet-4.6"`) and the nested `openrouter/anthropic/claude-sonnet-4.6`
(`test/init.test.ts:2106-2132#"expect(reviewerXhigh).not.toContain("`) both still resolve to `variant:`, not `reasoningEffort:`. The
unresolved-class guard is pinned at `test/init.test.ts:2135-2171#"Object.keys(manifest.files).some((path) => path.includes("` (an omitted
`opencodeClassModels` renders zero variant files and leaves no ledger
entry), and a standalone invariant test (`test/init.test.ts:2175-2177#"expect(ROLE_TIERS[role], role).toContain(DEFAULT_TIER[role]);"`) asserts
`DEFAULT_TIER[role]` is always a member of `ROLE_TIERS[role]` for every
role: nothing in the type system enforces that relationship, so a
hand-edited `models.ts` could otherwise define a default tier the role's
own tier list does not carry.

**Pinned default effort (0.22.0, agent-dx task T-001).** Before 0.22.0, the
unsuffixed default agent file carried a `model:` line but no `effort:` line
at all, so a default subagent spawn silently inherited whatever effort the
orchestrator's own session happened to run at (a `high`-effort orchestrator
session made every default spawn run at `high` too, regardless of the
role's own intended weight). 0.22.0 closes that gap by having
`composeClaudeAgent` (`init.ts:694-705#"disallowedTools: Edit, Write, NotebookEdit"`) and `composeOpencodeAgent`
(`init.ts:719-739#"permission:"`) add the role's own
`` `effort: ${tierDef(role, DEFAULT_TIER[role]).effort}` `` (Claude Code,
`init.ts:698-701#"selection?.effort ?? tierDef(role, DEFAULT_TIER[role]).effort"`) or the equivalent opencode effort line (via
`opencodeEffortLine(DEFAULT_TIER[role], modelValue)`, computed once per role
at the call site described above under "Per-harness frontmatter behavior",
and passed in as a parameter at the call right after,
`init.ts:1334-1336#"composeOpencodeAgent(role, modelValue, defaultEffortLine),"`, the same
way `composeOpencodeAgentVariant` already took its own effort line since
fix-round-2) unconditionally, for every install regardless of `--tiers`.
Since `tierDef(role, DEFAULT_TIER[role]).effort` is `"medium"` for
explorer/task-slicer/implementer and `"high"` for reviewer/advisor, this
renders as `effort: medium`/`effort: high` for Claude Code, and for
opencode follows the exact same family-based dispatch tier variants already
used (see "Composition" above): a Claude-family model gets `variant: high`
for reviewer/advisor's default file and no effort field at all for the
three medium-default roles' default files (opencode's `variant:` option
still does not distinguish an effort below `high`), a non-Claude-family
provider-qualified model gets `reasoningEffort: medium`/`reasoningEffort:
high`, and Ollama, a provider-less id, or an unresolved model gets no
effort field either way, identical to the tiers-off era's own output on
that specific axis. `opencodeVariantEffortLine` was renamed to
`opencodeEffortLine` in the same commit since the function is no longer
variant-exclusive; its own dispatch logic is unchanged. Test coverage:
`test/init.test.ts:1824-1830#"// no-effort-pin era output byte for byte on this axis."` (opencode default files: reviewer/advisor get
`variant: high` on an anthropic-resolved model, the three medium-default
roles get no effort field at all, matching the pre-0.22.0 byte shape on
that axis) plus the legacy-frontmatter and two-target byte-identity tests
cited above. `docs/model-routing-reference.md`'s "Effort tiers" section
(moved from README.md) gained a new "Every
default file carries its own pinned effort, independent of `--tiers`"
paragraph stating the same rule (`packages/orchestrator-workflow/docs/model-routing-reference.md:448#"effort deterministic and independent of the caller's session."`), and the CHANGELOG
0.22.0 entry leads with this behavior change since it is user-visible and
session-effort-dependent, not just an additive feature. the skill's
`references/delegation-and-tiers.md` states it once, in a dedicated bullet
of its Effort tiers list (deliberately sitting outside the "When tier
variants are installed..." tiers-gated bullet, so it cannot be misread as
`--tiers`-only); the delegation step in `evidence-and-probes.md` points
there. The effort claim is covered by review and the
behaviour eval set, not by a sentence pin (see "Docs-consistency pins"
below for what is still guarded against `models.ts`).

**Manifest and re-install.** The chosen value is recorded in a new `tiers`
boolean on `.ai/workflow/manifest.json` (`Manifest.tiers`, `init.ts:182-183#"tiers: boolean;"`).
A manifest written before tiers existed (no `tiers` key) degrades to
`false` (`init.ts:596-600#"const tiers = typeof candidate.tiers ==="`), the same per-field-degradation style already
used for a missing `profile` field just above it (`init.ts:588-594#": DEFAULT_PROFILE;"`): a legacy
manifest never rendered variant files, so `false` is the only value
consistent with what is actually on disk. `resolveInitInputs` (`cli-inputs.ts`) resolves the flag with
the same override-vs-persist rule as `--profile`/`--models`, but with no
interactive branch: `opts.tiers ?? previous?.tiers ?? false` (`cli-inputs.ts:392#"const tiers = opts.tiers ?? previous?.tiers ?? false;"`).
This is the fix-round-1 form (review finding M2); the original 0.19.0
release read `opts.tiers ? true : (previous?.tiers ?? false)`, which had no
way to express an explicit "turn it off" short of hand-editing the
manifest, since commander only ever set `opts.tiers` to `true` or left it
`undefined`: there was no negated flag to produce `false`. commander's
negatable-option pairing (`--tiers` / `--no-tiers` declared under the same
`"tiers"` option name, `cli.ts:244-246#"explicitly turn effort-tier subagent variants off, overriding a previously installed --tiers value"`) resolves `opts.tiers` to `true`
when `--tiers` is passed, `false` when `--no-tiers` is passed, and
`undefined` when neither is passed; verified end-to-end against the
installed commander version rather than assuming the pairing behavior:
`test/init.test.ts:2267#"no previous manifest to persist"` (`--no-tiers`
on a fresh install with no previous manifest to persist) and
`test/init.test.ts:2279-2296#"now untracked after tiers were turned off"`
(the true->false transition on a re-run). An
explicit `--tiers` or `--no-tiers` always turns it on or off; a plain
re-run (neither flag) keeps whatever the previous install had; a fresh
install with no prior manifest defaults to off. A `tiers: true -> false`
transition now leaves the same kind of leftover-file note a
`full -> minimal` profile downgrade does (`init.ts:1050-1060#"now untracked after tiers were turned off"`, review finding
M2; before the fix this transition was silent, see
[install-fence-mechanics.md](install-fence-mechanics.md)), and a
`full -> minimal` downgrade that also had `tiers: true` now notes the
dropped roles' tier-variant files too, not just their base files
(`init.ts:1025-1034#"variantPath}: now untracked after the full"`, review finding M3;
`test/init.test.ts:1054-1091#"The variant files themselves are untouched, only untracked, same as"` pins the note count, since 0.21.0 asserting 8
notes rather than 6 for the base-plus-tiers case: advisor became a third
dropped role, contributing 1 base-file note plus 1 non-default-tier note of
its own, purely from `ROLES` growing by one in `src/models.ts`, no code
change of its own). Since fix-round-2 (review
finding R2-M2), both of these note code paths only ever push a note for a
path that is actually a key of `previous.files`, and both iterate
`previous.harnesses` rather than the current run's `options.harnesses`, so
a role or harness that never actually had a file written for it (an
unresolved opencode tier class, or a harness just added this run) is never
misreported as a leftover, and a real leftover under a harness this run
happens to drop is still reported; see
[install-fence-mechanics.md](install-fence-mechanics.md)'s "What `init`
writes" section for the full mechanics, and
`test/init.test.ts:1112-1176#"The .opencode harness was only just added this run and was never"`'s dedicated `describe` for both cases exercised
directly. That block's own mutation probe covered only the *tiers-off* note
loop's ledger gate; review round 3 (R3-L1) added a sibling
`test/init.test.ts:1200-1234#"note) => !note.includes("` `describe` proving the ledger gate inside the
*full -> minimal profile-downgrade* loop's own tier-variant sub-loop
(`init.ts` ~453) the same way, after a mutant that always pushed that note
(`if (true)` in place of the `previous.files` check) survived the full
suite untested. Variant files themselves still flow through the same
`installKitFile` hash ledger as every other kit-owned file (`init.ts:1138-1158#"installFile(fs, report, path, content, { force });"`,
unchanged by this feature), so idempotence, conflict detection, and
`uninstall` (see [install-fence-mechanics.md](install-fence-mechanics.md))
all cover them automatically with no tier-specific removal code.

`docs/model-routing-reference.md` documents `--tiers`/`--no-tiers`, the
role/tier table, the tier -> model class/effort table, and the opencode
effort behavior in its own "Effort tiers" section (linked from a short
README subsection of the same name), including a warning that
`CLAUDE_CODE_EFFORT_LEVEL`
(a harness environment variable, wire-verified 2026-08-19 to override
frontmatter `effort:` on every installed agent when set) beats the
frontmatter `effort:` this feature adds, plus (since fix-round-1) the
tiers-on-to-off leftover-note behavior mirroring the profile-downgrade one.
The opencode-effort prose itself was rewritten in fix-round-2 (review
finding R2-M1): it still described the pre-fix-round-1 provider-keyed
dispatch and the pre-fix-round-1 "model: will be omitted" unresolved-class
behavior, both already false once fix-round-1 landed but never corrected in
README at the time; it now uses family terms ("Claude-family models",
matching `isClaudeFamilyModel`) and states the real unresolved-class effect
(no variant file rendered at all). The CHANGELOG 0.19.0 entry carried the
same two stale claims and was corrected the same way in the same pass.
`INSTALL-AGENT.md` documents both flags in its init question and command
example and states plainly that the manual fallback path never renders
tier-variant files.

## Re-install behavior

A re-run with no `--models` reuses the previously chosen models rather than
resetting to shipped defaults: `models = { ...DEFAULT_MODELS,
...(previous?.models ?? {}) }` in `src/cli-inputs.ts:362#"if (interactive) profile = await promptProfile(profile);"`. The same
override-vs-persist rule now also covers `--profile` (`src/cli-inputs.ts:358#"if (opts.profile) {"`)
and, since 0.19.0, `--tiers`/`--no-tiers` (`src/cli-inputs.ts:392#"const tiers = opts.tiers ?? previous?.tiers ?? false;"`, see
"Effort tiers" above): a plain re-run keeps the previously installed value
for each, an explicit flag overrides it. Test:
`test/init.test.ts:1317-1336#"model: haiku"` runs `init --models implementer=haiku`, then a
plain `init` re-run, and asserts the manifest and the installed
`.claude/agents/implementer.md` both still carry `haiku`. A hand-edited or
damaged (but still readable) manifest degrades gracefully per-field: a non-object `harnesses`
falls back to `[]` filtered against known harnesses, each model id is
re-validated, with invalid entries dropped back to that role's default, a
missing `profile` field degrades to `"full"` rather than `"minimal"`, and
(since 0.19.0) a missing `tiers` field degrades to `false`
(`src/init.ts:545-651#"? { pin: candidate.pin.trim() }"`; end-to-end proof at `test/init.test.ts:285-326#"expect(manifest.models.implementer).toBe("`,
where a malformed `reviewer: 'opus: "x"'` is dropped to `opus` while a valid
sibling `implementer: "haiku"` survives; the `profile`-fallback proof is
`test/init.test.ts:751-780#"should exist under the full-profile fallback"`, see
[install-fence-mechanics.md](install-fence-mechanics.md) for why that test
starts from a target with no prior `full` install; the `tiers`-fallback
proof is `test/init.test.ts:1619-1664#"explorer.md has no frontmatter block"`, see "Effort tiers" above).

The recommended agent-led install path inspects detected harnesses, existing
repo and operator manifests, native capabilities, and authorization before it
prepares a concrete diff. It preserves known choices and asks only about an
unresolved material preference, conflict, or authority boundary. The CLI is
the deterministic backend: the agent supplies an additive routing file and an
optional offline Codex catalog, then verifies the dispatch path the installed
client actually supports. Prior routing is retained for rollback and model
changes are never inferred merely from the existence of a newer id.

The registry-unavailable manual scaffold remains intentionally narrower. It
can place the run templates, fenced policy, skill, and legacy Claude/opencode
agent files, but it does not duplicate the installer's tier composition or
Codex TOML serializer. A manual Codex install therefore uses the installed
skill with inline sequential role contracts until the CLI can generate and
validate native definitions; the reviewer is the exception and runs inline only with the operator's agreement for that review, recorded as a waiver.

## Orchestrator-runs-on-session-model policy

The skill's `references/delegation-and-tiers.md` carries a `### Models`
subsection (`assets/skill/references/delegation-and-tiers.md:162#"implementer, reviewer, advisor) are recorded in"`):
the orchestrator stays on the session model while exact role/tier routing is
recorded in the repo manifest and agent definitions. Its further bullet makes
upgrades deliberate and retains prior routing as rollback input. The three
capability-aware Codex dispatch paths live once, in the Codex entry of the
Harness notes in `references/run-state-and-harness.md`; the AGENTS.md charter
carries none of this.

## Docs-consistency pins (model-specific)

`test/docs-consistency.test.ts` guards enumeration sites so a role
added to `ROLES` (`src/models.ts:1-4#"export const ROLES: Role[] = ["`) cannot silently go undocumented in
model-facing docs, each targeting the specific list rather than the whole
file; the guard proved itself for real at 0.21.0: every site below failed
red on the advisor addition until each listed doc was updated to name the
fifth role, the same "did I update every place a role is enumerated" check
the "Solution-neutral notes" section below describes.

- `docs/model-routing-reference.md`'s model-preselection table (moved from README.md) has one row per role
  (`test/docs-consistency.test.ts:94#"expect(modelRoutingDoc).toMatch(new RegExp("`, matches `^\| <role> \|`).
- `INSTALL-AGENT.md`'s `--models` example names every role
  (`test/docs-consistency.test.ts:107#"INSTALL-AGENT.md --models example names every role"`, checks for `<role>=<model>` per role).
- `INSTALL-AGENT.md`'s manifest example JSON has one `models` key per role
  (`test/docs-consistency.test.ts:122#"expect(Object.keys(manifest.models).sort()).toEqual(sortedRoles);"`, parses the fenced JSON block and compares sorted keys).
- `delegation-and-tiers.md`'s "Per-role and per-tier model/effort selections (...)" parenthetical
  lists every role (`test/docs-consistency.test.ts:133#"expect(listed.sort()).toEqual(sortedRoles);"`).

A fifth, adjacent test guards the read-only-role brace lists
(`agents/{explorer,task-slicer,implementer,reviewer,advisor}.md`) in
`INSTALL-AGENT.md` (`test/docs-consistency.test.ts:103#"expect(listed.sort()).toEqual(sortedRoles);"`); it is role-enumeration generally, not
model-specific, but shares the same drift-prevention purpose.

Since 0.19.0, a standalone `describe` (`test/docs-consistency.test.ts:1187#"defaultTier: defaultTierCell.trim(),"`) guards a tier-specific
enumeration site: `docs/model-routing-reference.md`'s "Effort tiers"
role/tier table (moved from README.md) against `ROLE_TIERS` and
`DEFAULT_TIER` directly, per role and column
(tiers-available list order, default-tier value, and a row-count check with
no extras or omissions), so a tier added to or removed from either
`models.ts` map without a matching table edit fails loudly the same way a
role addition already does for the four sites above: since 0.21.0 this
also covers the advisor row (`ROLE_TIERS.advisor = ["high", "xhigh"]`,
`DEFAULT_TIER.advisor = "high"`), the test iterating `ROLES` so the new
per-role assertions came for free from the `models.ts` addition alone, no
test edit required. Since fix-round-1
(review finding L4), a second, sibling `describe` (`test/docs-consistency.test.ts:1256#"const expectedRoleTierRows = ROLES.flatMap("`) guards
`docs/model-routing-reference.md`'s other tier-shaped table (moved from
README.md), Role -> Tier -> model class -> model alias -> requested effort, against
`ROLE_TIER_DEFS`/`CLASS_MODELS` directly, the same
way; before this fix nothing guarded that second table, so it could drift
from its source maps silently (this table is keyed by role and tier,
so a new role or tier row is caught there too). The opencode-effort prose of the same section and the pinned-default-effort
and tier-selection sentences in `delegation-and-tiers.md` (and, before they
moved there, in `agents-md-section.md` and `evidence-and-probes.md` step 6) used to carry derivation-based sentence pins against these maps. Those
pins were removed together with the other non-core prose pins; the two tables
above remain the only effort-tier claims guarded directly against
`ROLE_TIERS`, `DEFAULT_TIER`, `ROLE_TIER_DEFS`, and `CLASS_MODELS`.

## Solution-neutral notes for future edits

Any change to `ROLES`, `DEFAULT_MODELS`, the harness list, or (since 0.19.0)
`ROLE_TIERS`/`DEFAULT_TIER`/`ROLE_TIER_DEFS`/`CLASS_MODELS` should expect
`test/docs-consistency.test.ts` to fail loudly in the corresponding doc
before a fix is complete; treat that suite as the authoritative check for
"did I update every place a role/model/tier is enumerated," not just the
docs quoted above.

See [subagent-contracts-superset.md](subagent-contracts-superset.md) for the
role I/O contracts these models are attached to, and
[install-fence-mechanics.md](install-fence-mechanics.md) for how the
composed frontmatter files are written, conflict-detected, and removed on
uninstall. [index.md](index.md) has the bundle overview.
