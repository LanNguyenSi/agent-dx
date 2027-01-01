---
type: module
title: Install fence mechanics
description: How orchestrator-workflow's installer writes, fences, updates, and removes its surface in a target repo.
tags: [installer, marker-fence, manifest, agents-md, harness-adapters, uninstall]
timestamp: 2027-01-01T08:56:19Z
sources:
  - packages/orchestrator-workflow/src/init.ts
  - packages/orchestrator-workflow/src/codex.ts
  - packages/orchestrator-workflow/src/routing.ts
  - packages/orchestrator-workflow/src/routing-state.ts
  - packages/orchestrator-workflow/src/uninstall.ts
  - packages/orchestrator-workflow/src/writers.ts
  - packages/orchestrator-workflow/src/target-fs.ts
  - packages/orchestrator-workflow/src/assets.ts
  - packages/orchestrator-workflow/src/models.ts
  - packages/orchestrator-workflow/src/detect.ts
  - packages/orchestrator-workflow/src/cli.ts
  - packages/orchestrator-workflow/src/cli-inputs.ts
  - packages/orchestrator-workflow/src/doctor.ts
  - packages/orchestrator-workflow/assets/agents-md-section.md
  - packages/orchestrator-workflow/test/init.test.ts
  - packages/orchestrator-workflow/test/uninstall.test.ts
  - packages/orchestrator-workflow/test/symlink-refusal.test.ts
  - packages/orchestrator-workflow/test/opencode.test.ts
  - packages/orchestrator-workflow/test/codex.test.ts
  - packages/orchestrator-workflow/test/routing.test.ts
  - packages/orchestrator-workflow/test/doctor.test.ts
  - packages/orchestrator-workflow/test/skill-references.test.ts
  - packages/orchestrator-workflow/INSTALL-AGENT.md
  - packages/orchestrator-workflow/README.md
  - packages/orchestrator-workflow/docs/harnesses.md
---

# Install fence mechanics

`runInit` (src/init.ts:865#"export function runInit(options: InitOptions): Report {") is the single entry point for both a fresh install and a re-run; there is no separate "update" mode, idempotency and upgrade are properties of how each individual write is decided.

## What `init` writes

The diagram shows how the `init` command resolves its inputs and the order in
which `runInit` then checks and writes; each harness step runs only when that
harness is selected.

```mermaid
flowchart TD
  subgraph inputs["init command: resolve inputs"]
    CLI["init command"] --> DET["detectHarnesses"]
    DET --> PREV["readInstalledManifest"]
    PREV --> RES["resolveInitInputs"]
    RES -->|interactive| PROMPT["harness, profile,<br/>model prompts"]
    RES -->|"opencode needs resolution"| OC["loadOpencodeCatalog"]
  end
  subgraph writes["runInit: checks and writes, in order"]
    CAT["Codex catalog check,<br/>before any write"] --> TPL[".ai/workflow/templates<br/>and .ai/runs/.gitkeep"]
    TPL --> AG["AGENTS.md fenced section,<br/>when any harness is selected"]
    AG --> CL["claude: skill bundle,<br/>.claude/agents, CLAUDE.md import"]
    CL --> CX["codex: skill bundle,<br/>.codex/agents"]
    CX --> OA["opencode: skill bundle,<br/>.opencode/agents"]
    OA --> MF[".ai/workflow/manifest.json,<br/>last, only when changed"]
  end
  RES -->|"resolved options"| CAT
```

- `.ai/workflow/templates/00-goal.md` through `06-handoff.md`, one per name from `listTemplateNames()` (init.ts:1165#"readAsset(join("), plus an empty `.ai/runs/.gitkeep` (init.ts:1168#".gitkeep"). See [run-state-lifecycle-and-markers.md](run-state-lifecycle-and-markers.md) for how these templates become run directories.
- The marker-fenced `## Agentic Coding Workflow` section in `AGENTS.md`, installed whenever at least one harness is selected, regardless of which one (init.ts:1170-1177#"if (options.harnesses.length > 0) {"): Codex and opencode read `AGENTS.md` natively, Claude Code gets it via an import, so the section is written for any of the three. The section is a short charter, bounded at 800 words by `test/charter.test.ts`; the detail behind each rule sits in the skill references that install beside `SKILL.md`. Since agent-tasks 613316c9 (`--harness none`, templates-only mode), an empty `options.harnesses` skips this write entirely: only `.ai/workflow/**` and `.ai/runs/.gitkeep` (the bullet above) are installed, and AGENTS.md is left untouched, never created from scratch either. See "`--harness none` (templates-only mode)" below.
- Per selected harness (`options.harnesses`), and per role `rolesForProfile(profile)` selects for that harness (0.15.0: `full` installs `{explorer,task-slicer,implementer,reviewer}`, `minimal` installs only `{implementer,reviewer}`; since 0.21.0 `full` also installs `advisor` (`{explorer,task-slicer,implementer,reviewer,advisor}`), the fifth role added purely by extending `ROLES`/`MINIMAL_PROFILE_ROLES` in `src/models.ts`, `rolesForProfile` itself unchanged, `minimal` still filters against the same two-role `MINIMAL_PROFILE_ROLES` set, so advisor is dropped from `minimal` for free, the same way explorer/task-slicer already are; see [model-preselection.md](model-preselection.md) and the manifest's `profile` field below):
  - **claude**: the skill bundle `.claude/skills/orchestrator-workflow/SKILL.md` plus one `references/<name>.md` per packaged reference (init.ts:1247#"installSkillBundle(skillDir);", see "Skill bundle" below), and `.claude/agents/{role}.md` for each installed role (init.ts:1249-1253#"options.models[role],"), plus the `CLAUDE.md` import (init.ts:1271#"ensureClaudeImport(fs, report, join(targetDir,").
  - **codex**: the skill bundle `.agents/skills/orchestrator-workflow/SKILL.md` plus its `references/*.md` (init.ts:1277#"installSkillBundle(skillDir);"), and `.codex/agents/{role}.toml` for each installed role. The TOML contains the exact routed model/effort and canonical role instructions. Explorer/advisor request a read-only sandbox; reviewer inherits the caller's sandbox and prohibits source edits through its prompt.
  - **opencode**: the skill bundle `.opencode/skills/orchestrator-workflow/SKILL.md` plus its `references/*.md` (init.ts:1321#"installSkillBundle(skillDir);"), and `.opencode/agents/{role}.md` for each installed role (init.ts:1325-1336#"composeOpencodeAgent(role, modelValue, defaultEffortLine),").
- `.ai/workflow/manifest.json`, written last, only when the computed desired state differs from what is recorded (init.ts:1382-1442#"${JSON.stringify(manifest, null, 2)}\n").

Since 0.22.0, every **claude** and **opencode** default (unsuffixed) file
above carries a pinned default effort baked in unconditionally
(`composeClaudeAgent`/`composeOpencodeAgent`, not gated on `options.tiers`
at all); see [model-preselection.md](model-preselection.md)'s "Pinned
default effort (0.22.0)" subsection for the full rule. Separately, since
0.19.0, when `options.tiers` is on, the **claude** and **opencode**
bullets above each additionally write one `.{claude,opencode}/agents/<role>-<tier>.md`
per non-default tier the role has, right after that role's base file
(init.ts:1260-1262#"composeClaudeAgentVariant("` claude, init.ts:1344-1372#"effortLine," opencode); see
[model-preselection.md](model-preselection.md)'s "Effort tiers" section for
the full composition and family-dependent frontmatter rules. Codex follows
the same role/profile and non-default-tier selection, writing `.toml` files;
its unsuffixed file always uses the role's default-tier routing leaf.

The opencode side of that rendering carries one extra guard since
fix-round-1 (review finding M1), hardened again in fix-round-2 (review
finding R2-L1): before writing an opencode variant, `init.ts:1347-1356#"// (e.g. a low/medium tier on a Claude-family model, or any"` checks
whether the variant's class model resolved at all (`variantModelValue !==
undefined`) and skips the `installKitFile` call (and the manifest ledger
entry) entirely when it did not resolve, rather than writing a file that
carries neither a `model:` nor an effort line, a no-op duplicate of the
base file's own (possibly also unresolved) `model:` state, previously
written silently with no warning anywhere. Fix-round-2 simplified this
check and its comment: the original fix-round-1 form computed the effort
line first and gated on `variantModelValue === undefined && effortLine ===
undefined`, but `opencodeEffortLine` (renamed from `opencodeVariantEffortLine`
in 0.22.0 since the function now also serves the default file, `init.ts:806-824#"variant: max"`)
always returns `undefined` when its own `modelValue` argument is `undefined` (it
short-circuits on that first), so the second clause never added any
filtering the first did not already provide, an equivalence the reviewer
proved rather than assumed. `init.ts:1362-1372#"effortLine,"` now computes the effort line only
*after* the resolved-model check passes, and passes it into
`composeOpencodeAgentVariant` (`init.ts:840-856#"frontmatter.push(effortLine);"`) as a fourth parameter
instead of that function recomputing it internally, not because the
composer needs `effortLine` to decide whether to write the file (it does
not decide that at all; the skip check above depends only on
`variantModelValue`, per the same equivalence proof), but so there is a
single computed value for it instead of two independent call sites
computing it (review round 3, R3-L2: an earlier draft of this sentence and
the composer's own JSDoc both wrongly gave the skip-decision reason instead
of this one). The fixed comment also states explicitly what is NOT skipped
by this check: a *resolved* model with no effort line (a low/medium tier on
a Claude-family model, or any Ollama model, or a resolved id with no
provider prefix, R3-L4) still renders normally with just its `model:` line. The matching CLI-input-resolution half of that fix (`cli-inputs.ts:528#"// and need no live catalog lookup, so they are unaffected)."`)
warns once per unresolved model class on stderr instead of staying silent (after a successful lookup; a failed one gives one combined warning);
fix-round-2 (review finding R2-M3) also corrected the warning's own wording,
which had claimed "model: will be omitted" when the real, fix-round-1
effect was always "no variant file is rendered for this class at all", and
made the opencode-only scope explicit (Claude Code variants need no live
catalog lookup and are unaffected); see
[model-preselection.md](model-preselection.md)'s "Unresolved-class guard"
paragraph for both halves together.

A `tiers: true` -> `tiers: false` re-run **no longer** prints no note: that
was the pre-fix-round-1 behavior (review finding M2), which this bundle's
own re-verification pass originally flagged as a documentation-only finding
against T-002's release. Fix-round-1 closed the gap in `src/`, not just in
docs: `--tiers` gained a commander-negatable counterpart, `--no-tiers`
(`cli.ts:244-246#"explicitly turn effort-tier subagent variants off, overriding a previously installed --tiers value"`), so a re-run can now explicitly ask for the transition
instead of only ever being able to turn tiers on. `runInit` now detects the
transition the same way it detects a `full` -> `minimal` profile downgrade,
via a dedicated block (`init.ts:1050-1060#"now untracked after tiers were turned off"`, guarded by
`previous && previous.tiers && !tiers`) that, for every role the *current*
profile still installs, pushes one `report.notes` entry per non-default
tier's `<role>-<tier>.md` path that is actually present in
`previous.files`, naming it and how to remove it. The profile-downgrade
note loop itself also gained a fix-round-1 extension (review finding M3): a
dropped role's variant files get notes too, not just its base file
(`init.ts:1025-1034#"variantPath}: now untracked after the full"`, the sub-loop inside the existing per-dropped-role
loop); before the fix, dropping a role while tiers were on silently
orphaned that role's variant files with no note at all, since the original
downgrade-note loop only knew about `<role>.md`.

Fix-round-2 (review finding R2-M2) changed how *both* of these note
loops decide whether a given path is actually a leftover: neither the
`previous.tiers` boolean gate on the profile-downgrade sub-loop
(fix-round-1's form) nor an unconditional loop over `ROLE_TIERS[role]`/
`options.harnesses` (both note loops' original form) is sufficient, since
neither one checks whether the previous install actually *wrote* that
specific file. Both loops now push a note for a candidate path only when
that exact relative path is a key of `previous.files` (`init.ts:983#"const previousHarnessDirs = (previous?.harnesses ?? [])"`
computes `previousHarnessDirs` from `previous.harnesses`, not
`options.harnesses`, as the shared harness-set input to both loops), so
`ROLE_TIERS[role]` is now used only to enumerate the *candidate* tier
suffixes to probe against the ledger, never as the source of truth for
whether a note is due. This closes two review-round-2 defects the
fix-round-1 form had: (a) a phantom note for a variant file that was never
written at all, e.g. an opencode install with tiers on whose class models
never resolved (the M1 guard above skipped every variant write, so
`previous.files` never gained those keys, but the old `previous.tiers`
gate alone could not tell the difference between "tiers was on and wrote
files" and "tiers was on but wrote nothing"); and (b) a missing note for a
real leftover whose harness was dropped from `options.harnesses` this run
even though that harness's files are still sitting on disk, since the old
loops iterated `options.harnesses` (what this run selects) instead of
`previous.harnesses` (what the previous install actually wrote to). The two
note loops still never overlap: the profile-downgrade loop iterates roles
the profile *drops*, the tiers-transition loop iterates roles the *current*
profile still installs, so a simultaneous profile downgrade and tiers-off
carries at most one note per affected file, from whichever loop actually
owns that role. Turning tiers back off is therefore no longer a case that
requires running `orchestrator-workflow uninstall` first to avoid a silent,
unexplained leftover: the note itself now says so, whenever the ledger
confirms the file is a real leftover, though uninstall remains available
for a fully clean removal, same as the profile-downgrade case.

`INSTALL-AGENT.md` documents the same automated write surface. Its
registry-unavailable manual fallback stays narrower: it does not reproduce
tier variants or Codex TOML generation, so manual Codex use falls back to the
installed skill's inline sequential contracts until the CLI is available; the reviewer is the exception and runs inline only with the operator's agreement for that review, recorded as a waiver.

## `--harness none` (templates-only mode)

Since agent-tasks 613316c9: `--harness none` (the literal string `none`,
alone) resolves to an empty `harnesses` array (`parseHarnessOption`,
detect.ts:55-77#"return parseHarnessList(list);"), rather than going through
the ordinary comma-separated harness-name validation. Combined with any
other harness (`none,claude` or `claude,none`, either order) is a usage
error instead of an implicit precedence rule, the same "ambiguous intent
throws" style already used elsewhere in this CLI (`--pin`/`--unpin`
together, operator-install-and-registry.md): `parseHarnessOption` rejects
any list where `none` is present alongside another entry
(detect.ts:69-72#"cannot be combined with other harnesses; got").

With `harnesses: []`, `runInit` writes only the two bullets already covered
above under "What `init` writes" that do not live inside a per-harness
branch: the seven run templates and `.ai/runs/.gitkeep`, plus the manifest
itself (`harnesses: []`, sorted same as any other value, init.ts:1385#"harnesses: [...options.harnesses].sort(),"). Every per-harness branch
(`options.harnesses.includes("claude"/"codex"/"opencode")`) and the
AGENTS.md marker-section write are gated on `options.harnesses.length > 0`
(init.ts:1170-1177#"if (options.harnesses.length > 0) {", covered above), so
none of them run: no `AGENTS.md`, no `CLAUDE.md`, no `.claude`/`.agents`/`.opencode`
directory.

A plain non-interactive re-run (no `--harness` flag) after a real recorded
`harnesses: []` install stays templates-only rather than falling back to
filesystem detection and silently installing a harness (e.g. `claude`)
nobody asked for: `resolveInitInputs` guards this on two flags together, a
`previousIsRecordedManifest` flag, true only for `init`'s own call
(`previous` there is `readInstalledManifest(targetDir)` itself, pinned by
`init`'s own params builder, cli-init.ts:24-39#"previousIsRecordedManifest: true,"), and
`previous.harnessesRecordedEmpty` (cli-inputs.ts:298#"previous.harnessesRecordedEmpty"),
set from whether the raw manifest JSON's `harnesses` field was itself an
array AND that raw array had zero elements
(`init.ts:554-559#"rawHarnessesIsArray && rawHarnesses.length === 0;"`):
a missing/malformed field also sanitizes to `harnesses.length === 0`, and so
does an array whose every entry fails the known-harness filter (e.g.
`["cursor"]`, all-unknown names) -- both must fall through to detection
instead, the same as any other damaged manifest (agent-tasks 613316c9
round-3 fix, review finding F1: the round-2 version of this signal,
`harnessesRecorded`, was captured from `Array.isArray` alone, BEFORE the
known-harness filter ran, so an all-unknown-names raw array set it `true`
and stuck a live install to templates-only; pinned by a dedicated CLI-level
`describe` block, init.test.ts:2720-2753#"installed for: claude"). The
dropped-harness note loop three sections up ("What `init` writes") got the
same round-3 fix for the same reason: it is now keyed off every known
harness's own file-ledger prefix rather than off `previous.harnesses`,
so a harness whose name was lost the same way still gets its files noted
as dropped (init.test.ts:2768-2805#"now untracked after --harness dropped codex"
for the damaged-manifest case; init.test.ts:2811-2848#"to none (claude is still selected)."
for a partial harness drop that leaves AGENTS.md/CLAUDE.md alone). An interactive re-run is
different: it still prompts (`promptHarnesses`,
called with nothing pre-checked from the old recording, including on its own
"nothing detected either" fallback since the round-3 fix to review finding
F2, `cli-inputs.ts:340#"stickyAnnotateDetected ?? detected,"`),
rather than
skipping straight to templates-only without asking (round-2 fix, review
finding F4). `init`'s own sticky-branch pre-check originally diverged from
`apply`'s here (F4 pinned it to real on-disk detection via `detected`,
since `init`'s call site omitted `stickyPreChecked`); D-002 (agent-dx
7669907c) reverses that so `init` and `apply` share one semantics: the
weak-signal argument below (a stray harness config left on disk, e.g. a
`.claude/` directory that was never a recorded install, is not the recorded
intent) applies to `init` identically, and F4's own concern (ask instead of
silently falling back to templates-only) is preserved because the prompt
still appears and still annotates detection; only the pre-check now follows
recorded intent instead of on-disk detection. Both call sites' resolution
now lives in one place, `resolveInitInputs` itself (`stickyPreChecked ??
[]`, `stickyAnnotateDetected ?? detected`, see the citation above), so
`init`'s own call site needs no explicit wiring of its own; the checkbox validation that used to require at least one
selection is relaxed to allow an empty one, now that `[]` is a supported
state. Since agent-tasks 8602a952, `apply` sets `previousIsRecordedManifest`
too, from whether the target actually has its own repo manifest rather than
from whether its synthetic `previous` is defined (it always is:
`Boolean(repoManifest)`, cli.ts:1039#"Boolean(repoManifest),"),
and its synthetic "operator defaults as floor" `previous` object
(`buildApplyPrevious`, see
[operator-install-and-registry.md](operator-install-and-registry.md)) now
carries that repo manifest's own `harnessesRecordedEmpty` straight through
(cli.ts:771#"harnessesRecordedEmpty: repoManifest?.harnessesRecordedEmpty,"),
so the same stickiness gate now fires for `apply` too: a target `apply`-installed
as templates-only (a real recorded `harnesses: []`) stays that way on a
flagless, non-interactive `apply` re-run, even when the operator manifest's
default harnesses name one and the target has harness files on disk from
something else. `apply`'s own pre-existing `resolveApplyHarnesses` fallback
chain (target's recorded harnesses, else the operator defaults, else
detection) still runs first and its result is still used as `detected` for
any target whose manifest is missing or malformed rather than deliberately
empty (that case still falls through to the fallback chain, same as
`init`'s), and for the normal (non-templates-only) branch's interactive
pre-check. The templates-only branch's own interactive prompt does NOT
reuse that result: `resolveApplyHarnesses`'s chain is never empty (it falls
through the operator default and `["claude"]`), so pre-checking it here
would re-widen a deliberate `--harness none` install on a bare Enter, the
same residual F2 closed for `detected` alone. Round 1 (agent-tasks fe834823)
closed that gap by pre-checking a fresh `detectHarnesses(targetDir)`
instead, but that still let a stray harness config left on disk (e.g. a
`.claude/` directory that was never a recorded install) re-widen a
deliberate `--harness none` install on a bare Enter -- a weak signal next
to the target's own recorded `harnesses: []`. Round 2 (agent-tasks
fe834823) closes that residual gap too: `apply`'s CLI action passes a
hardcoded `[]` as `resolveInitInputs`'s separate `stickyPreChecked` field
(`cli-apply.ts:44#"stickyPreChecked: [],"`), so the templates-only branch's
prompt starts with nothing pre-checked at all, regardless of what
`resolveApplyHarnesses` or on-disk detection report; `resolveInitInputs`
itself now defaults this same field to `[]` (D-002, agent-dx 7669907c), so
`init`'s own call site needs no equivalent wiring at all -- `apply`'s CLI
action still passes it explicitly, as defence in depth against a future
edit to the CLI action's own call site (see
`ResolveInitInputsParams.stickyPreChecked`'s doc comment). That wiring is
pinned inside a dedicated, unit-tested `buildApplyInitInputs` (rather than
inlined at the CLI action's own call site) since round 3 (agent-tasks
fe834823), which also restores the checkbox's " (detected)" label the
round-2 fix had silently dropped along with the pre-check: a separate
`stickyAnnotateDetected` field
(`cli-apply.ts:45#"stickyAnnotateDetected: detectHarnesses(targetDir),"`)
feeds `promptHarnesses`'s label only, never the pre-check itself.
Adding a harness back to a templates-only `init` or `apply` install just
takes an explicit `--harness <list>` on that run, the same override-vs-persist
rule `--profile`/`--models`/`--tiers` already use; the templates and
`.gitkeep` already on disk are left untouched (not rewritten) since their
recorded hashes in the manifest's `files` ledger are unaffected by which
harnesses get added.

The closing summary line prints `templates only` in place of `installed
for: ` when `harnesses` is empty, for both `init` and `apply`
(`installedForClause`, cli.ts:106-109#"templates only"): `installed
for: ` followed by nothing reads as broken output.

## The AGENTS.md fence contract

Markers: `<!-- orchestrator-workflow:begin -->` / `<!-- orchestrator-workflow:end -->` (writers.ts:56-57#"<!-- orchestrator-workflow:end -->"). `upsertMarkerSection` (writers.ts:68-112#"fs.writeText(path, replaced);") is the single fence writer:

- No `AGENTS.md`: created as `# Agent instructions` plus the section (writers.ts:60#"export const AGENTS_MD_HEADING =", 72-76).
- File exists, no markers found: the section is appended after existing content, trimmed (writers.ts:88-90#"${base}\n\n${block}\n").
- Exactly one well-ordered begin/end pair: everything between the markers is replaced with the current shipped content; everything before `begin` and after `end` is untouched (writers.ts:103-112#"fs.writeText(path, replaced);"). This is a full replace, not a merge: init.test.ts:170-184#"restored).not.toContain(" shows a user-mangled heading inside the fence is silently restored on the next `init` run, while content outside the fence survives. The advisor escalation rules, which the fenced content carried in earlier versions, now ship in the skill's `delegation-and-tiers.md` reference (see [subagent-contracts-superset.md](subagent-contracts-superset.md)); the merge mechanics this section documents are unaffected, since the fence is still replaced as one opaque block regardless of what changed inside it.
- Zero-or-more-than-one pair, or an end before its begin: reported as `conflicted`, file left alone (writers.ts:94-100#"report.conflicted.push(path);"). A marker only counts when it is the entire trimmed line (writers.ts:84-86#"if (line.trim() === SECTION_END) endLines.push(index);"), so prose merely mentioning the marker string inline never shifts or breaks the fence (init.test.ts:207-213#"The fence starts at <!-- orchestrator-workflow:begin --> below.").

Net contract: content between the markers is kit-owned and overwritten on every install/upgrade; content outside is user-owned and touched only by one whole-line append when the fence doesn't exist yet.

## CLAUDE.md / AGENTS.md relationship

Claude Code reads `CLAUDE.md`, not `AGENTS.md` (writers.ts:122-124#"* imports AGENTS.md so the policy section is loaded there too."). `ensureClaudeImport` (writers.ts:126-152#"${base}\n\n${CLAUDE_IMPORT_LINE}\n"), called only for the `claude` harness (init.ts:1271#"ensureClaudeImport(fs, report, join(targetDir,"):

- No `CLAUDE.md`: created verbatim as `CLAUDE_MD_BOILERPLATE`, a heading plus "Project agent instructions live in AGENTS.md." plus the `@AGENTS.md` import line (writers.ts:120#"# CLAUDE.md\n\nProject agent instructions live in AGENTS.md.\n\n${CLAUDE_IMPORT_LINE}\n").
- `CLAUDE.md` exists: if any line's whitespace-split tokens already include the literal `@AGENTS.md` (writers.ts:137-141#".some((line) => line.split(/\s+/).includes(CLAUDE_IMPORT_LINE));"), nothing is written, an inline mention like `"Rules: see @AGENTS.md first."` already counts (init.test.ts:257-261#"expect(claudeMd).toBe("). Otherwise a blank line plus `@AGENTS.md` is appended once (writers.ts:146-152#"${base}\n\n${CLAUDE_IMPORT_LINE}\n"); a second `init` run does not duplicate it (init.test.ts:244-254#"expect(importCount).toBe(1);").

Codex and opencode need no such import, both read `AGENTS.md` natively (packages/orchestrator-workflow/docs/harnesses.md:16#"natively. Subagents get").

## manifest.json: shape and consumers

`Manifest` records `kit`, `version`, sorted `harnesses`, legacy per-role
`models`, `profile`, `tiers`, `files`, and `installedAt`. Its optional
`routing` is the effective sparse harness/role/tier selection map; it preserves
exact explicit leaves across reinstall and supplies Codex's model/effort
definitions, except for a Codex leaf listed in the optional `routingResolution`, which is rendered from that record's `used` selection while `routing` keeps the intended one. Optional `opencodeModels` and `opencodeClassModels` compatibility
maps preserve supported bare legacy opencode ids that cannot inhabit strict
routing (`init.ts:175-185#"routing?: HarnessRouting;"`,
`routing-state.ts:42-44#"opencodeClassModels?: Partial<Record<ModelClass, string | undefined>>;"`). A malformed stored routing map is a hard read error rather than a
silent fallback to shipped model choices. The optional `pin` remains distinct
from the actually installed `version`: a string sets it, `null` clears it, and
an omitted value carries the previous pin forward.

Installer and operator commands consume the manifest, and Codex dispatch may
read an installed role TOML derived from it when the client supports explicit
model/effort spawning but no named-agent selector. `doctor.ts` compares
effective repo and operator routing as part of divergence, alongside files,
version, pin, profile, tiers, and legacy models. Per-file unreadability remains
folded into drift rather than aborting the whole target check.

- `readInstalledManifest` (init.ts:545-651#"? { pin: candidate.pin.trim() }") is the sole parser (a stored kit-version pin is trimmed on read, an empty one dropped, and its content is otherwise left to the consuming command to validate) and returns `undefined` only when there is no manifest. One that exists but cannot be used (it cannot be read, is no regular file, is not JSON or no JSON object, or has a missing or other `kit`) throws `ManifestUnreadableError` (init.ts:485-534#"return candidate;"), so no command takes such a target for a fresh one. Inside a readable manifest every field degrades independently rather than failing whole: non-array/invalid `harnesses` entries dropped (init.ts:559-561#"(HARNESSES as string[]).includes(value as string),"; since round 3/F1, the raw array's own length -- before this filter runs -- is what `harnessesRecordedEmpty` is computed from, see above); invalid model ids dropped per role (init.ts:563-572#"// Invalid model ids are dropped; the role falls back to defaults.", init.test.ts:288-329#"expect(manifest.models.implementer).toBe(" spawns the CLI against a hand-corrupted manifest and asserts it survives); a missing `profile` field (a pre-0.15.0 manifest, which always installed every role) degrades to `"full"` rather than `"minimal"` (init.ts:588-594#": DEFAULT_PROFILE;", init.test.ts:754-783#"should exist under the full-profile fallback" pins this fallback end-to-end against a hand-written manifest so a later re-run cannot silently narrow the installed roles); since 0.19.0, a missing `tiers` field (a pre-0.19.0 manifest, which never rendered variant files) degrades to `false` the same way (init.ts:596-600#"const tiers = typeof candidate.tiers ===", init.test.ts:1622-1667#"explorer.md has no frontmatter block"); `files` keys are filtered through `isContainedRelativePath` (init.ts:583#"&& isContainedRelativePath(key)) {") inside that same pass, so a key with an absolute path, a `..` escape or a control character is dropped silently; a stored `pin` that is an empty or whitespace-only string degrades to no recorded pin the same per-field way; a `knowledge` list (init.ts:622#"const knowledge = parseKnowledgeBundles(candidate);") keeps only the entries `checkKnowledgeEntry` accepts, in their normalised spelling, and drops the rest (init.ts:419#"result.push(checked.bundle);"), while a missing or non-array value yields no `knowledge` field; `doctor` reports each dropped entry, and the read also records each problem (index and reason) in the never-written `knowledgeProblems` field (init.ts:623#"const knowledgeProblems = knowledgeEntryProblems(candidate.knowledge);"), which a re-install that carries the field forward and rewrites the manifest prints as a report note (init.ts:1430#"dropped from the rewritten manifest"). A `path` or `repoRoot` containing a backslash is one of the rejected spellings (init.ts:308#"contains a backslash"), since POSIX normalisation would not see a `..\` escape. So is any value starting with a Windows drive letter that is not already rejected as absolute (init.ts:273#"is a Windows drive path"), since Windows resolves the drive-relative `C:x` or `C:..` against that drive's current directory, outside the worktree. The absolute, drive-letter and `..` checks run on both the value as written and its normalised, stored form (init.ts:313-315#"knowledgePathContainmentProblem(normalized);"), so a prefix that normalisation strips (`./C:x`, `docs/../C:/x`) cannot store a drive or absolute path, and every stored value is accepted again on read. `runInit` replaces the field only from its own `knowledge` option and otherwise carries `previous.knowledge` forward unchanged (init.ts:934#": previous?.knowledge;").
- `init.ts` uses it as the upgrade baseline (`previous`, init.ts:889#"readInstalledManifest(targetDir)").
- `cli.ts:312#", tiers: ${previous.tiers})"` prints "Found existing install" (now including the profile and, since fix-round-1, the `tiers` value too); this print stays in `cli.ts` itself, while the seeding of `harnesses`/`profile`/`models`/`tiers` from that same `previous` manifest was extracted into `resolveInitInputs` (`cli-inputs.ts`, agent-dx task T-003) so a later `apply --target` command can reuse it without duplicating the logic: `cli-inputs.ts:309-348#"fallback.length > 0"` seeds default `harnesses`, `cli-inputs.ts:358#"if (opts.profile) {"` seeds `profile`, `cli-inputs.ts:366#"...DEFAULT_MODELS,"` seeds `models`, and (since 0.19.0) `cli-inputs.ts:392#"const tiers = opts.tiers ?? previous?.tiers ?? false;"` seeds `tiers`, since fix-round-1 via `opts.tiers ?? previous?.tiers ?? false`, the same override-vs-persist rule for all four, still no interactive branch for `tiers` unlike the other three, which is why an `implementer=haiku` choice made once survives an unflagged second `init` (init.test.ts:1320-1339#"model: haiku"). A `full` -> `minimal` downgrade (`previous.profile === "full" && profile !== previous.profile`, init.ts:1014-1016#"${relativePath}: now untracked after the full -> ${profile} profile downgrade; run", the block grew since fix-round-1 to also note dropped roles' tier-variant files) additionally pushes a note onto `report.notes` naming the now-untracked `task-slicer.md`/`explorer.md` files and how to remove them (init.test.ts:975-1006#"expect(existsSync(join(target, claudeExplorer))).toBe(true);" covers the note; init.test.ts:1009-1028#"expect(again.notes).toEqual([]);" covers its absence on a repeated no-op re-run; init.test.ts:1031-1046#"task-slicer.md/explorer.md are no longer in the manifest's file" covers that a later `uninstall` still completes without error; init.test.ts:1057-1094#"The variant files themselves are untouched, only untracked, same as" covers the fix-round-1 tier-variant-file extension specifically, pinning the note count). Since 0.21.0, `droppedRoles` (`rolesForProfile(previous.profile).filter((role) => !rolesForProfile(profile).includes(role))`, init.ts:1004-1005#"!rolesForProfile(profile).includes(role),") is computed generically from the two profiles' resolved role sets rather than a hardcoded pair, so a `full` -> `minimal` downgrade with the advisor role installed now also names `advisor.md` (and, with tiers on, `advisor-xhigh.md`) with no code change of its own required: the note counts in `init.test.ts:1057-1080#"expect(report.notes.length).toBe(8);"` moved from 6 to 8 for the base-plus-tiers case (explorer/task-slicer contribute 1+2 notes each, advisor contributes 1+1 since its only non-default tier is `xhigh`) purely from `ROLES` growing by one in `src/models.ts`. Since fix-round-1, `tiers` now has an analogous downgrade-note code path of its own (init.ts:1050-1060#"now untracked after tiers were turned off"); before the fix it had none. Since fix-round-2 (review finding R2-M2), both of these note code paths, and the tier-variant sub-loop inside the profile-downgrade one (init.ts:1025-1034#"variantPath}: now untracked after the full", review finding M3's original addition), are ledger-driven rather than enumeration-driven: see "What `init` writes" above for the full mechanics and why the prior `ROLE_TIERS`/`options.harnesses`-driven form produced both phantom and missing notes.

## Re-install / upgrade semantics

`installKitFile` (init.ts:1138-1158#"installFile(fs, report, path, content, { force });") drives every kit-owned file (templates, skills, per-role agent files, and, since 0.19.0, per-role-per-tier variant files, since the tier-rendering loops call the exact same closure); the skill bundle reaches it only after the bundle-wide pre-check described under "Skill bundle" below:

- Path doesn't exist: write, record hash.
- Path exists and its current sha256 matches the hash recorded in the previous manifest ("unedited"): overwritten with the newly shipped content even without `--force` (init.ts:1146-1151#"installedFiles[relativePath] = sha256(content);"), this is how a kit version bump propagates (init.test.ts:265-285#"expect(readFileSync(templatePath,").
- Path exists and differs from shipped, with either a hash mismatch or no recorded hash: kept as-is and reported `conflicted` unless `--force`; the previous hash record is preserved rather than dropped (init.ts:1152-1154#"installedFiles[relativePath] = recorded;"), so a later upgrade still recognizes the file as edited (init.test.ts:332-347#"createHash(").
- A plain second run with no drift is a byte-for-byte no-op across every file, including the manifest, which is only rewritten when the computed `desired` object differs from `previous` (init.ts:1382-1442#"${JSON.stringify(manifest, null, 2)}\n", init.test.ts:139-152#"expect(report.updated).toEqual([]);"); since 0.19.0 this no-op also covers a `tiers: true` re-run, `test/init.test.ts:2184-2195#"expect([...after.keys()].sort()).toEqual([...before.keys()].sort());"` pins a second `tiers: true` run changing no file.
- Skill bundle: `SKILL.md` and every packaged reference (`listSkillReferenceNames`, the safe, flat, regular `.md` files of `assets/skill/references/`, assets.ts:42#"export function listSkillReferenceNames(): string[] {") install as one unit (init.ts:1191#"const installSkillBundle = (skillDir: string): boolean => {"). Before any bundle file is written, every bundle path is checked: a file conflicts when it exists, differs from the shipped content, and has no matching recorded hash, unless `--force` is set (init.ts:1199#"const conflicts = files.filter(({ relativePath, content }) => {"). Any conflict reports each conflicting path, writes no bundle file at all (so an unedited bundle file the per-file rule above would update is not updated either), and keeps the previous hash record of every bundle path, so a later run still recognises the old bundle as replaceable (init.ts:1213#"// Keep the prior coherent bundle ledger intact"). With no conflict, each bundle file goes through `installKitFile`. Before each harness's bundle install, a previously tracked `references/` path that is no longer shipped gets a note and stays on disk, untracked (init.ts:1238#"no longer shipped"). Covered by `test/skill-references.test.ts:185#"keeps an old core active when an unrecorded required reference conflicts"`, `test/skill-references.test.ts:239#"blocks a core update when a tracked reference was locally changed"`, and `test/skill-references.test.ts:264#"notes a previously tracked reference that is no longer shipped"`.
- 0.15.0: a `full` -> `minimal` downgrade is the one case where a plain re-run is *not* silent, see the manifest.json section above for the leftover-files note it prints. Since fix-round-1, `tiers: true` -> `tiers: false` is the same kind of not-silent case, via its own dedicated note block rather than by accreting onto the profile-downgrade one; before the fix it was a structurally identical leftover-files case that printed nothing at all (review finding M2, see "What `init` writes" above).

## Uninstall: exact removal surface

`runUninstall` (uninstall.ts:138-256#"return report;"):

1. For each `manifest.files` entry: re-check `isContainedRelativePath` (init.ts:254-259#"&& !normalized.startsWith("; it also rejects a path holding a control character, C0, DEL or C1) defensively, a second time, right before the unlink (uninstall.ts:184-193#"continue;"); unlink when the on-disk sha256 matches the recorded hash or `--force`, otherwise keep and note "locally edited... re-run with --force" (uninstall.ts:206-214#"${path}: locally edited since install; re-run with --force to remove."). Path traversal is tested directly: an out-of-target or absolute manifest entry is never unlinked, even with a matching hash (test/uninstall.test.ts:149-161#"rmSync(victim, { force: true });") or with `--force` (test/uninstall.test.ts:164-172#"rmSync(victim, { force: true });", test/uninstall.test.ts:175-187#"rmSync(victim, { force: true });", unit table at 189-228).
2. `removeAgentsSection` (uninstall.ts:44-84#"${path} (workflow section)") removes exactly the fenced block via the same begin/end line-scan as install; if what remains is empty or exactly `AGENTS_MD_HEADING`, the file itself is deleted, otherwise the remainder is written back. A broken/duplicated fence is left in place and reported, mirroring install's conflict behavior (uninstall.ts:59-66#"${path}: marker fence is broken or duplicated; section left in place.").
3. `removeClaudeImport` (uninstall.ts:86-109#"${path} (@AGENTS.md import line)") deletes `CLAUDE.md` only if it is byte-identical to `CLAUDE_MD_BOILERPLATE`, otherwise strips only the `@AGENTS.md` line; an inline mention survives untouched (test/uninstall.test.ts:233-240#"expect(readFileSync(join(target, ").
4. `manifest.json` is deleted by every uninstall that runs (uninstall.ts:220-223#"report.removed.push(manifestPath);"). Two refusals come before the first removal: a manifest that exists but cannot be used (the read above), and one whose file list is empty after reading (uninstall.ts:154-154#"if (Object.keys(manifest.files).length === 0) {"), which leaves the manifest, the `AGENTS.md` section and the `CLAUDE.md` import in place for a removal by hand.
5. `PRUNE_CANDIDATES` (uninstall.ts:115-138#"export function runUninstall(options: {"), deepest-first, including each harness's skill `references/` directory, each removed only via `TargetFs.removeDir`, an `rmdir` that throws (swallowed) on a non-empty directory (uninstall.ts:227-238#"// Otherwise not empty or not present; either way it stays."), so any directory holding surviving user content is left standing. `runUninstall` itself needs no profile- or tiers-specific logic: it only ever iterates `manifest.files`, so a `full` -> `minimal` downgrade's now-untracked `task-slicer.md`/`explorer.md`/`advisor.md` (since 0.21.0) are simply absent from that loop and are left on disk without comment (init.test.ts:1031-1046#"task-slicer.md/explorer.md are no longer in the manifest's file" confirms uninstall still completes without error in that case). Since 0.19.0, an install with `tiers: true` writes every `<role>-<tier>.md` path into `manifest.files` the same as any other kit-owned file (no separate ledger), so uninstalling a tiers-on install removes them the same way as the base agent files with no dedicated code (`test/init.test.ts:2204-2215#"expect(existsSync(explorerLowPath)).toBe(false);"` covers a fresh `tiers: true` install followed by `uninstall`, asserting a rendered variant file is gone afterward).
6. `.ai/runs/` is never touched by the removal loop and is explicitly noted as kept when present (uninstall.ts:249-252#"${runsDir}: run history kept; remove manually if no longer needed."); run history outlives uninstall by design.

## Tests

- test/init.test.ts: fresh-install shape, idempotence, six AGENTS.md-merge cases (preserve, restore-on-mangle, broken-fence conflict, inline-mention immunity, duplicated-fence conflict, empty-file append), CLAUDE.md import (append-once, inline-recognition), three hash-ledger upgrade cases, read-only-role posture on both harnesses; the Bash-guard string tripwire is pinned for the installed reviewer only (the reviewer's read-only rule is a safety-core rule pinned as sentences at the reviewer prompt, init.test.ts:388-427#"expect(implementer).not.toContain(GUARD);"), while the explorer and advisor prompt sentences carry no sentence pin and keep only their tool-level restrictions, harness/model-mapping matrix, profile selection (minimal vs. full agent-file sets, manifest `profile` field, CLI re-run persist-vs-override semantics, the pre-0.15.0-manifest full-not-minimal fallback, the full -> minimal downgrade note and its uninstall interaction), kit-file conflicts with/without `--force`, input validation, harness detection, CLI smoke for both the default and opencode-catalog-empty paths. Since 0.19.0, a dedicated `describe("tier variants (\`--tiers\`)")` block (init.test.ts:1621-2200#"expect(report.updated).toEqual([]);") covers: the pre-0.19.0-manifest `tiers`-not-`false` degradation fallback, now with a content assertion on the default-file frontmatter shape since fix-round-1 review finding L1 (init.test.ts:1622-1675#"model: sonnet", five lines including the 0.22.0 `effort: medium` pin, not four); since 0.22.0, a dedicated two-target diff test asserting every role's default file is byte-for-byte identical whether `tiers` is `true` or `false` (init.test.ts:1681-1748#"rmSync(targetTiersOn, { recursive: true, force: true });"); the exact file count (13 before 0.21.0, 15 since, advisor adds its own default file plus one `xhigh` variant, its only non-default tier) plus per-file model/effort assertions for `--profile full`, including a 0.21.0 anti-downgrade check that `advisor.md` is `fable` (`opus` before the per-role default routing), now with `effort: high` since 0.22.0 (was no `effort:` line before it), mirroring the pre-existing `reviewer.md` check (init.test.ts:1752-1803#"expect(advisorXhigh).toContain("); the collision-free file set, since 0.21.0 also asserting `advisor-high.md` (advisor's own `DEFAULT_TIER`) is never rendered (init.test.ts:1810-1824#"expect(agents.size).toBe(15);"); since 0.22.0, a dedicated opencode default-file test asserting reviewer/advisor get `variant: high` on an anthropic-resolved model while the three medium-default roles get no effort field, matching the pre-0.22.0 byte shape on that one axis (init.test.ts:1827-1867#"model: anthropic/claude-sonnet-4-6"); the anthropic- and ollama-resolved-class tier-variant outcomes (Claude family gets `variant:`, Ollama gets no effort field, init.test.ts:1956-2000#"expect(implementerLow).not.toMatch("); a resolved class id with no provider prefix at all (no `/`) gets a `model:` line but likewise no effort field, the same no-op-field outcome as Ollama but reached via `opencodeEffortLine`'s (renamed from `opencodeVariantEffortLine` in 0.22.0) `provider === undefined` branch rather than its `provider === "ollama"` one (review round 3, R3-L4, init.test.ts:2034-2057#"model: local-model", added after this bundle's own re-verification found the README's "Every other non-Claude-family model" bullet had silently implied this case did not exist); the non-Claude-family `reasoningEffort:` outcome (init.test.ts:2062-2080#"reasoningEffort: high"), extended since fix-round-1 (review finding M4) with two family-over-provider-id cases, `github-copilot/claude-*` and the nested `openrouter/anthropic/claude-*` (init.test.ts:2084-2103#"model: github-copilot/claude-sonnet-4.6"), and the unresolved-class-model no-file guard from review finding M1 (init.test.ts:2138-2174#"Object.keys(manifest.files).some((path) => path.includes("); a standalone tier-data invariant test, `DEFAULT_TIER[role]` is always a member of `ROLE_TIERS[role]` (init.test.ts:2178-2180#"expect(ROLE_TIERS[role], role).toContain(DEFAULT_TIER[role]);"); idempotence (init.test.ts:2184-2200#"expect(report.updated).toEqual([]);"); uninstall coverage (init.test.ts:2204-2215#"expect(existsSync(explorerLowPath)).toBe(false);"); the manifest `tiers: true` record (init.test.ts:2218-2223#"expect(manifest.tiers).toBe(true);"); and a nested `describe("CLI --tiers override-vs-persist")` (init.test.ts:2226-2314#"expect(second.stdout).toMatch(/installed for: claude.*tiers: true/);") covering the pre-existing persist-vs-override case plus, since fix-round-1, the `--no-tiers` default-off flagless-init case (review finding M5, the mutation tripwire for a hardcoded `const tiers = true` CLI resolution, since 0.21.0 asserting the 5-file default set), `--no-tiers` on a fresh install, the true -> false transition with its leftover note, and the tiers status appearing in both the "Found existing install" line and the closing summary (sub-citations not individually re-derived in this pass, out of the 0.22.0 diff's own scope: none of this nested describe's own content changed). Fix-round-1 also added two CLI-level tests in the opencode smoke `describe` (they run against a catalog that offers no Claude model; init.test.ts:2413-2432#"5 default files since 0.21.0 (advisor added, full-profile-only)") covering the unresolved-model-class stderr warning, and init.test.ts:2443-2463#"5 default files since 0.21.0 (advisor added, full-profile-only)" covering the fully-qualified-`--models`-does-not-bypass-class-resolution case (review finding M1); fix-round-2 (review finding R2-M3) strengthened both to assert the corrected warning's full wording (the real "no variant file rendered" effect and the opencode-only scope) instead of just the model-class name. Fix-round-2 also added a standalone `describe("leftover notes are ledger-driven, not enumeration-driven (review round 2, R2-M2)")` block (init.test.ts:1115-1179#"The .opencode harness was only just added this run and was never", right after the profile-downgrade describe and before the kit-owned-file-conflicts one) with two `runInit`-level tests: an opencode install with every tier-class model unresolved (so the M1 guard writes zero variant files) followed by a tiers-off re-run asserts exactly 0 leftover notes, where the pre-fix `ROLE_TIERS`-driven loop would have produced 9 phantom notes (a historical figure from the four-role era this test's mutation probe measured; not re-measured against the current five-role `ROLES` since the pre-fix code path no longer exists to run); and a claude install with tiers on followed by a re-run that switches to `--harness opencode --no-tiers` asserts the real `.claude` variant leftovers are named for explorer, task-slicer, implementer, and reviewer, and that none mention `.opencode` (the test's own assertions never enumerated advisor's variant path or a total count, so this doc does not claim whether an `advisor-xhigh.md` note is now also present since 0.21.0; not re-verified here, out of this pass's scope), the harness-dropped case the pre-fix `options.harnesses`-driven loop missed entirely (it would have produced 0 notes since `.claude` was no longer in `options.harnesses`). Review round 3 (R3-L1) added a sibling `describe("profile-downgrade variant-file notes are ledger-driven too (review round 3, R3-L1)")` block (init.test.ts:1203-1237#"note) => !note.includes("), right after the R2-M2 block above: the R2-M2 mutation probe only ever exercised the *tiers-off* note loop's `previous.files`-gate, leaving the sibling gate inside the *full -> minimal profile-downgrade* loop's own tier-variant sub-loop (init.ts ~418) untested: a mutant that always pushes the note there (`if (true)`) survived the full suite even though the two loops share the same ledger-driven shape. The test combines an opencode install whose tier-class models never resolved (so, again, zero variant files were ever written) with a full -> minimal downgrade that still has tiers on, and asserts exactly the dropped roles' base-file notes with no phantom `-low.md`/`-high.md` variant notes; since 0.21.0 this is three dropped roles' worth of notes (explorer, task-slicer, advisor) rather than two, the test's own title and assertions updated to match (`test/init.test.ts:1204-1237#"note) => !note.includes("`) with no change to the ledger-driven mechanics itself, purely a consequence of `ROLES` growing by one. Since agent-tasks 613316c9 (`--harness none`, templates-only mode), a dedicated `describe("templates-only mode (harnesses: [])")` block (init.test.ts:1343#"templates-only mode (harnesses: [])") covers: the exact write surface and manifest shape of a fresh `harnesses: []` install (`init.test.ts:1344-1387#"harness selected."`); idempotence on a flagless re-run; adding a harness back with `--harness claude` on top of an existing templates-only install, without touching the already-installed templates (`init.test.ts:1413-1471#"expect(manifest.files[path]).toBe(hash);"`); the F3 leftover-note case (dropping to `harnesses: []` over a live claude install, covered above); `--harness none` end to end via the CLI; `none,claude` as a usage error; and the plain-re-run stickiness rule itself (round-2 fix, review finding F1) staying templates-only even with a harness now detectable on disk. The round-3 fix's own regression coverage (the all-unknown-names manifest shape, the file-ledger-driven dropped-harness note loop, and `promptHarnesses`'s `fallbackToClaude` opt-out) lives in two further blocks appended at the very end of the file instead, deliberately, so inserting them does not shift any of this bundle's other line-numbered citations into `test/init.test.ts` (`test/init.test.ts:2720-2753#"installed for: claude"`, `test/init.test.ts:2768-2805#"now untracked after --harness dropped codex"`, `test/init.test.ts:2811-2848#"to none (claude is still selected)."`).
- test/uninstall.test.ts: full init-uninstall roundtrip leaves an empty directory; user AGENTS.md/CLAUDE.md content and run history survive; edited-file retention with/without `--force`; three path-traversal-safety cases; `isContainedRelativePath` unit table; CLAUDE.md inline-import survival; damaged-fence and no-install-found error paths; CLI confirmation gating.
- test/skill-references.test.ts: the safe, flat, regular `.md` filter on packaged reference names; install and hash tracking of every reference for every supported harness, including the T0 to T6 rule labels of the test-rules reference; ledger-driven updates of unedited references; the bundle-wide conflict pre-check (an unrecorded or locally edited reference blocks the whole bundle, `SKILL.md` included); the retired-reference note; pruning of the `references/` and skill directories on uninstall and protection of edited references on update and uninstall; no references in templates-only mode.
- opencode alias/model resolution (`parseOpencodeCatalog`, `detectProvider`, `resolveAlias`, `resolveOpencodeModels`) is exercised in test/opencode.test.ts; out of scope here, see [model-preselection.md](model-preselection.md) for the resolution rules and the per-role defaults recorded in `manifest.models`.

See [index.md](index.md) for the rest of this bundle.

## Symlinks in the target repository

A repository can ship a symbolic link (git preserves them), for example `AGENTS.md` pointing at a file in the operator's home directory, and a plain `writeFileSync` or `existsSync` follows it: the fenced section would be appended to the outside file, and a dangling link would make the installer create a file at the link's target. No read, write or removal of an installed file by the installer commands therefore goes through `node:fs` directly: `init`/`apply` (both via `runInit`), `uninstall` and the manifest read all go through `TargetFs` (src/target-fs.ts), and the three writers (`installFile`, `upsertMarkerSection`, `ensureClaudeImport`) take it as their first argument. The operator manifest under the operator home is written by `operator-manifest.ts` and lives outside any target repository; it is not part of this guard. `doctor` only reads, and the file reads it makes in a target go through `TargetFs` too.

- `TargetFs.assertSafe` (src/target-fs.ts:109-137#"throw new SymlinkRefusedError(current, absolute, linkTarget);") walks from the target root down to the path with `lstat`, one component at a time, and throws `SymlinkRefusedError` (src/target-fs.ts:35-57#"this.requestedPath = requestedPath;") for the first component that is a symlink: the leaf, a dangling link, or any directory above the leaf such as `.claude/` or `.ai/`. A component that does not exist, is not a directory, or cannot be searched ends the walk without error, since nothing can be followed through it. A path outside the root is a plain error. The root itself and anything above it are not examined: they are the operator's choice (a symlinked checkout), and `lstat` of a path below the root resolves them on the way.
- `exists`, `kind`, `kindIfPresent`, `readBytes`, `readText`, `writeText`, `writeTextAtomic` (the manifest write), `removeFile` and `removeDir` each call `assertSafe` first, so a decision to read, write or delete is never taken from a file reached through a link. `readText` (through `readBytes`) and `writeText` also open with `O_NOFOLLOW` where the platform has it (src/target-fs.ts:185-189#"return readBytesBounded(path, { noFollow: true });", src/target-fs.ts:197-203#"constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NOFOLLOW,"), so a link planted between the walk and the open fails with `ELOOP` instead of being followed; that second layer is only reachable through a race and is pinned by a test that bypasses the walk. The read itself is `readBytesBounded` in src/read-bounded.ts, which also serves the reads outside `TargetFs` (operator-named inputs, run files); the exceptions are the `.ai/run` pointer reader in src/run-pointer.ts with its own 64 KiB bound and link refusal, the operator manifest and the package's own assets. It opens with `O_NONBLOCK`, checks on the open descriptor that the entry is a regular file (`NotRegularFileError`), and stops one byte past its bound with `FileTooLargeError`, counting the bytes read and not trusting the size from `stat`; the bound is 8 MiB unless the caller lowers it, and the only callers that do are the inputs of `validate-briefing` and `validate-review-report` at 256 KiB. Pipes and stdin are accepted only for an input the operator names on the command line; that open waits for the writer. `run new` checks its templates directory with `assertSafe` before it lists and copies it.
- `runInit` is a whole-run refusal: it runs `runInitPass` twice, first on a `TargetFs` in dry-run mode (init.ts:878#"runInitPass(options, fs.withDryRun(true));"), where every method does its check and `writeText` writes nothing, then for real. The dry pass takes the same branches as the real one (each path is checked whether it would be created, skipped or reported as a conflict), so a link anywhere on the write surface stops the run before the first template, `AGENTS.md`, adapter file or manifest is written. A refusal therefore never leaves a half installed target.
- `readInstalledManifest` (init.ts:545-651#"? { pin: candidate.pin.trim() }") goes through `TargetFs.kindIfPresent` and `readText` on the manifest path, so a link on `.ai/workflow/manifest.json` or above it throws `SymlinkRefusedError` out of every caller (`init`, `apply`, `uninstall`, `adopt`) instead of degrading to "no record". `adopt` maps it to its usage-error shape with the code `symlinked-repo-manifest`; the other commands print the message and exit `1`. An unusable manifest (one over the read limit included, reason `too-large`) takes the same route with `ManifestUnreadableError`, which `adopt` maps to `foreign-manifest`, `unreadable-repo-manifest` or `unverifiable-repo-manifest` and `doctor` reports as `unverifiable`.
- `runUninstall` checks every contained `manifest.files` path, `AGENTS.md` and `CLAUDE.md` before the first removal, and reads the latter two there, so one over the read limit stops the run before anything is gone; a kit file over the limit counts as edited (uninstall.ts:172-176#"fs.assertSafe(join(targetDir, relativePath));"); the manifest path itself was checked by the read above. Directory pruning is the one place a link is skipped instead of refused: the kit never creates a link, so a linked prune candidate is left alone with a note, and the `.ai/runs/` note tolerates a linked directory.
- The error message names the link (and what it points to, when readable), says what the installer was handling, and tells the operator to replace the link with a regular file or directory. There is no override flag. A `CLAUDE.md` that links to `AGENTS.md`, a common layout, is refused like any other link: following it would append the import line to `AGENTS.md` itself.
- Not covered: hard links (git does not preserve them) and a link created by another process between the dry pass and the real pass (`O_NOFOLLOW` covers the leaf only). Detection of existing harness directories (`detectHarnesses`), the directory checks of `doctor` on a target and its knowledge paths and the `.git` existence checks still follow links to answer "is this there"; none of them reads a file. The re-reads of `.ai/workflow/manifest.json` for the malformed-pin check of `apply` (`cli.ts`) and the raw `knowledge` list of `doctor` go through `TargetFs`.

Tests: test/symlink-refusal.test.ts: `TargetFs` unit cases per method (file link, dangling link, linked parent, dry-run, `O_NOFOLLOW` with the walk bypassed), `runInit` and `runUninstall` against links at every part of the write surface (file, dangling, directory, nested directory, manifest, a link at the last harness to prove the refusal precedes the first write, a symlinked target root that still works, unrelated links that are ignored), and CLI-level cases for `init`, `apply`, `uninstall` and `adopt`.
