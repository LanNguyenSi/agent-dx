---
type: module
title: Operator install and target registry
description: The operator-level home, manifest schema, locked write API, target registry, and the setup/apply/doctor/adopt commands built on top of it.
tags: [operator, manifest, registry, lock, doctor, adopt, pin, cli]
timestamp: 2026-12-31T13:16:46Z
sources:
  - packages/orchestrator-workflow/src/operator-manifest.ts
  - packages/orchestrator-workflow/src/routing.ts
  - packages/orchestrator-workflow/src/routing-state.ts
  - packages/orchestrator-workflow/src/doctor.ts
  - packages/orchestrator-workflow/src/cli.ts
  - packages/orchestrator-workflow/src/init.ts
  - packages/orchestrator-workflow/src/cli-inputs.ts
  - packages/orchestrator-workflow/src/uninstall.ts
  - packages/orchestrator-workflow/test/operator-manifest.test.ts
  - packages/orchestrator-workflow/test/adopt.test.ts
  - packages/orchestrator-workflow/test/routing.test.ts
---

# Operator install and target registry

Distinct from a repo's own `.ai/workflow/manifest.json` (see
[install fence mechanics](install-fence-mechanics.md)), one operator can hold a
single operator-level home that records its own install defaults plus a
registry of every repository it has applied the kit to. Four commands sit on
top of it: `setup` writes the defaults, `apply` projects them onto one target
and registers it, `doctor` reports every registered target's status, and
`adopt` registers an already-installed target verbatim. Every write to the
operator manifest, from any of the four, funnels through one locked
read-modify-write entry point.

## Operator home: resolution order

`resolveOperatorHome` resolves, in order: an explicit argument, then the
`ORCHESTRATOR_WORKFLOW_HOME` environment variable
(operator-manifest.ts:38-39#"export const OPERATOR_HOME_ENV ="), then
`~/.orchestrator-workflow/`
(operator-manifest.ts:129-138#"return join(homedir(), OPERATOR_HOME_DIRNAME);").
Both the explicit argument and the env var are made absolute via `node:path`'s
`resolve`, relative to `process.cwd()`. The manifest itself lives at
`<home>/manifest.json`
(operator-manifest.ts:38-40#"export const OPERATOR_MANIFEST_FILENAME =").

## The operator manifest: schema and read states

`OperatorManifest` (`schemaVersion: 1`) carries `kit`, `schemaVersion`,
`defaults`, `targets`, `createdAt`, `updatedAt`
(operator-manifest.ts:112-118#"updatedAt: string;"). `defaults`
(`OperatorManifestDefaults`) carries `harnesses`, `profile`, `tiers`, legacy
`models`, optional sparse `routing`, and optional `opencodeModels` and
`opencodeClassModels` compatibility maps for supported bare legacy opencode
ids (`operator-manifest.ts:96-102#"routing?: HarnessRouting;"`). `models` is a
`Partial<Record<Role, string>>`, not a full record, so a
hand-written or legacy operator manifest can carry only some roles and let the
rest fall back to the shipped defaults at the call site)
(operator-manifest.ts:94-102#"routing?: HarnessRouting;"). Routing is parsed
strictly: an invalid map makes the operator manifest unreadable because
silently dropping it could change native Codex agents; defaults that record no `routing` are materialized once on read from their legacy inputs with the tier-uniform table they were written under. Each
entry of `targets` (`OperatorTarget`) stores exactly `path`,
`lastAppliedVersion`, `lastAppliedAt`
(operator-manifest.ts:106-109#"lastAppliedAt: string;").

`readOperatorManifest` degrades every field independently rather than failing
whole, the same posture `readInstalledManifest` takes for a repo manifest: an
invalid harness, model id, profile, or tiers value is dropped or replaced with
its shipped default instead of throwing. Only the envelope is a hard
requirement: a `kit` that is not `"orchestrator-workflow"`
(operator-manifest.ts:166-179#"if (candidate.kit !==") or a `schemaVersion`
that is not `1` (operator-manifest.ts:166-180#"if (candidate.schemaVersion !==")
makes the whole read return `undefined` (not a manifest this kit recognizes),
rather than guessing.

A read lands in exactly one of three states, `OperatorManifestState`: `absent`
(no file at all, the fresh-operator case), `unreadable` (a file exists but did
not parse or validate, e.g. corrupt JSON or a foreign envelope), or `ok` (with
`manifest` set)
(operator-manifest.ts:700-703#"manifest: OperatorManifest };",
operator-manifest.ts:705-709#"return manifest ? { kind:"). This distinction
matters operationally: `absent` says "run `setup`", `unreadable` says "back it
up and repair it, or remove it and run `setup` again"; re-running `setup`
blindly over an unreadable file would silently wipe whatever registry data
survives next to the damaged envelope.

## The locked write API

The manifest is never written directly outside of one function,
`updateOperatorManifest`
(operator-manifest.ts:743#"export function updateOperatorManifest("): every
write from `setup`, `apply`, `doctor --prune`, and `adopt` goes through it, so
no command can bypass the lock and race another's read-modify-write. It runs
the whole re-read, `mutate`, and write inside one locked critical section: the
manifest handed to `mutate` is re-read *inside* the lock, not whatever the
caller read earlier (which can already be stale by the time the lock is
granted). Returning `undefined` from `mutate` means "write nothing" and yields
`written: false`
(operator-manifest.ts:742-762#"return { state, written: false };"); returning
a manifest writes it inside the lock via the internal, unlocked writer
(operator-manifest.ts:743-789#"writeOperatorManifestUnlocked(home, toWrite);").

The lock itself, `withOperatorManifestLock`
(operator-manifest.ts:580-587#"const pollMs = options.pollMs ?? DEFAULT_LOCK_POLL_MS;"),
is a same-machine, advisory mutex built on `mkdirSync(<home>/.manifest.lock)`
(operator-manifest.ts:381#"const OPERATOR_MANIFEST_LOCK_DIRNAME ="): directory
creation is atomic on every filesystem Node targets, so a second concurrent
`mkdirSync` for the same path fails with `EEXIST` rather than silently
succeeding. Right after acquiring the lock directory, a fresh random token is
written with mode `0600` to `<lockPath>/owner`
(operator-manifest.ts:600#"writePrivateFileExclusive(ownerPath, ownToken);"),
created exclusively: an owner file another holder planted first makes this call wait as for a held lock, any other write failure removes the lock directory unless its owner file holds another token;
the lock is
released in `finally` only when that owner file still holds this call's own
token (operator-manifest.ts:672#"if (currentOwner === ownToken) {"), so a
call whose lock was reclaimed out from under it (see below) never tears down
the new owner's critical section.

A caller that finds the lock held retries with a short synchronous sleep until
either it acquires the lock or the default 40-second timeout elapses, in which
case it throws `OperatorManifestLockTimeoutError` without ever calling `fn`
(operator-manifest.ts:661#"throw new OperatorManifestLockTimeoutError(lockPath);",
operator-manifest.ts:389#"export const DEFAULT_LOCK_TIMEOUT_MS = 40_000;").
On every failed attempt, a lock directory older than the default 30-second
staleness window (checked via its mtime) is treated as abandoned, most likely
left behind by a process that crashed between acquiring and releasing it, and
reclaim is attempted by renaming it aside
(operator-manifest.ts:393#"export const DEFAULT_LOCK_STALE_MS = 30_000;",
operator-manifest.ts:616#"const staleRenamePath ="). The staleness check and
the rename are two separate syscalls, so age is re-checked a second time on
the renamed copy before it is actually destroyed
(operator-manifest.ts:496#"export function shouldDestroyReclaimedLock(",
operator-manifest.ts:496-500#"return postAgeMs !== undefined && postAgeMs > staleMs;");
a lock that turns out fresh on that second check is handed back to its real
owner instead of destroyed. The 40-second timeout is deliberately kept above
the 30-second staleness window, and pinned as such by a dedicated test
(test/operator-manifest.test.ts:975-982#"expect(DEFAULT_LOCK_TIMEOUT_MS).toBeGreaterThan(DEFAULT_LOCK_STALE_MS);"):
a waiter that starts anywhere from 0ms up to the staleness window after a
killed holder left its lock behind must still be alive, polling, when that
lock crosses the staleness threshold, rather than timing out first.

## The target registry

Registering a target is `upsertOperatorTarget`
(operator-manifest.ts:849#"export function upsertOperatorTarget("): it
dedupes by realpath, not raw string equality
(operator-manifest.ts:848-857#"(target) => safeRealpath(target.path) === resolvedPath,"),
via a realpath helper that never throws
(operator-manifest.ts:825#"export function safeRealpath(candidate: string): string {"),
so the same directory reached via a symlink or a differently-cased path
updates the existing entry in place instead of appending a duplicate. Both
`apply` and `adopt` call it inside their own `updateOperatorManifest`
mutation; a brand-new operator manifest otherwise starts with an empty
`targets` array
(operator-manifest.ts:142-153#"updatedAt: timestamp,"). Nothing removes a
well-formed registry entry except `doctor --prune` (below); a row that
fails `readOperatorManifest`'s own per-entry shape check is silently
dropped on read instead, before any command ever sees it, since every
write path rewrites the manifest from that same validated read
(operator-manifest.ts:239-248#"typeof t.lastAppliedAt ==="). An `uninstall` on the
target repository never touches the registry either way (see "Uninstall"
below).

## `setup`: operator-level defaults

`setup` writes or refreshes only `<home>/manifest.json`'s `defaults`; it
touches no repository (cli.ts:373-375#"touches no repository",
cli.ts:531-538#"defaultsEqual(current.defaults, newDefaults)",
the action's only write call, targeting the operator manifest rather than
any repository). A plain re-run that resolves to the same
`harnesses`/`profile`/`tiers`/`models`/`routing`
values as already stored is a no-op write, decided by an
order/completeness-insensitive comparison, `defaultsEqual`
(cli.ts:183-196#"return normalize(a) === normalize(b);"); the newly-resolved
values are otherwise assembled into `defaults` verbatim
(cli.ts:503#"const newDefaults: OperatorManifestDefaults = {") and passed
through `updateOperatorManifest`.

## `apply`: project the operator's install onto one target

`apply --target <repo>` installs the kit into `<repo>` and registers it
(cli.ts:783-785#"registers the target in the operator manifest",
cli.ts:1125#"const upserted = upsertOperatorTarget("). Its
harnesses/profile/tiers/models/routing precedence is layered:

1. An explicit CLI flag always wins, the same override-vs-persist rule
   `resolveInitInputs` already applies to a plain `init` re-run: for
   example `--tiers`/`--no-tiers` always overrides whatever `previous`
   (the synthetic manifest built below) carries
   (cli-inputs.ts:392#"const tiers = opts.tiers ?? previous?.tiers ?? false;").
2. Absent an explicit `--harness`, harnesses fall back to the target's own
   recorded harnesses, else the operator defaults, else detection, else `claude`
   (cli.ts:793-795#"else the operator defaults, else detected",
   cli.ts:706-718#"return detected.length > 0 ? detected :").
3. Absent an explicit flag, `profile`/`tiers`/`models`/`routing` fall back to the
   target's own recorded manifest, UNLESS `--sync` is passed, in which case
   the operator defaults override the target's recording instead
   (cli.ts:824-826#"override the target's own recorded values",
   cli.ts:738-756#": (repoManifest?.tiers ?? operatorDefaults.tiers);").
   `--sync` only affects profile/tiers/models/routing; harnesses are never widened by
   the operator defaults once the target has its own recorded set.
4. An explicit `--routing <json-file>` is parsed before target writes and is
   applied as the final deep patch, so omitted leaves retain the resolved
   baseline. `--codex-catalog <json-file>` validates the selected installed
   Codex leaves offline before kit-owned writes.

Doctor compares normalized effective routing. When a legacy opencode leaf has
neither a recorded concrete model nor an explicit session-inheritance choice,
it returns `routingComparisonGaps` and the
human report says `Routing comparison incomplete`. Such a gap does not alone
set `divergent` or `unverifiable`; it prevents an unresolved alias from
producing a false mismatch.

### Pin gate and `--pin`/`--unpin`/`--force-pin`

A repo manifest can carry a kit-version pin. A plain `apply` is skipped with
no changes when the repo's recorded pin differs from the running operator
install's version (cli.ts:967-973#"Repository is pinned at"), unless the
operator explicitly overrides the gate: `--force-pin` advances an *existing*
pin to the current kit version, with no effect on a target that has no pin
recorded at all (cli.ts:828-830#"has no effect on a target with no pin recorded",
cli.ts:1057-1062#"? PACKAGE_VERSION"); `--pin <version>` sets or replaces the
pin regardless of any existing one
(cli.ts:832-834#"regardless of any existing pin"); `--unpin` clears it
(cli.ts:836-838#"clear the target's recorded kit-version pin",
cli.ts:1057-1058#"? null"). `--pin` and `--unpin` are mutually exclusive at the
CLI layer, a usage error rather than an implicit precedence rule
(cli.ts:880#"if (opts.pin !== undefined && opts.unpin) {"). `runInit` itself
resolves the final stored pin the same way for both `init` and `apply`: a
`string` sets it, `null` clears it, `undefined` (the default, no flag passed)
carries the previous manifest's pin forward unchanged
(init.ts:959-966#"normalizedPin === null ? undefined : (normalizedPin ?? previous?.pin);").

Registration happens even when local edits left some files `conflicted` (the
apply itself still ran). The pin gate returns before the install is ever
attempted: it sits above `runInit`'s own call site
(cli.ts:967-973#"Repository is pinned at", cli.ts:1065#"const report = runInitExitOnCatalogFailure({"),
so nothing runs when it fires. The same is true of every other early return:
`--pin` and `--unpin` together (cli.ts:880-881#"cannot be used together") or
a malformed `--pin` value
(cli.ts:886-890#"must be non-empty with no internal whitespace") are usage
errors at exit code 2; an unreadable
(cli.ts:908#"back it up and repair it, or remove it and run") or absent
(cli.ts:915#"No operator setup found") operator manifest, and a target
that is not a directory (cli.ts:117-120#"Target is not a directory"), are
precondition failures at exit code 1; none of these install anything either.

Once the install has actually run, registration can still fail without a
second install attempt. If the operator-manifest lock cannot be acquired,
the kit is installed in the target but not registered, and the operator is
told to re-run `apply` to register it
(cli.ts:1143-1147#"the kit was installed but the target was not registered").
The same outcome follows if the operator manifest turns unreadable or absent
between this command's own top-of-run read and this later locked write:
`applyRegistrationFailureMessage` reports it and the command exits 1 with
the kit already installed but the target unregistered
(cli.ts:1160#"applyRegistrationFailureMessage(").

## `doctor`: report every registered target's status

`doctor` walks every entry in the operator manifest's registry and reports
each target's status against the operator's defaults; the citation below is
the plain path, and under `--prune` the same per-target walk runs inside the
locked read-modify-write described further down, its run-pointer search moved out of that lock and after it (the `pointerWarnings` key below says why)
(cli.ts:1180-1181#"Report each operator-registered target's status",
doctor.ts:1332-1334#"state.manifest,").
The vocabulary is a seven-member union, `TargetStatus`
(doctor.ts:64#"export type TargetStatus ="): `clean`, `divergent`,
`version-lag`, `drift`, `missing`, `no-manifest`, `unverifiable`.
Precedence is fixed: `drift` outranks `divergent`, which outranks
`version-lag`, which outranks `clean`
(doctor.ts:1045-1050#"else if (versionLag) {"); `unverifiable` is a distinct
case from both `missing` and `no-manifest`: it means the target directory or
its repo manifest could not even be *checked* (a stat failure other than
ENOENT, or a manifest file present but unreadable), so nothing is actually
known about that target's real state
(doctor.ts:47-62#"that basis would be an unrecoverable guess."). Only a
subset of `TargetReport`'s fields is part of the `--json` contract,
`TargetReportJson`
(doctor.ts:187-206#"reason: string | null;",
doctor.ts:208-234#"reason: report.reason,"); the fields outside that
contract are for the human-output printer in `cli.ts` (and `claudeHarness` for
`runDoctor`'s `envWarnings`), so nothing `inspectTarget` worked out is redone
(doctor.ts:81-86#"render detail lines without recomputing values"). The contract's optional `knowledgeWarnings` key carries the knowledge-bundle warnings (a configured `path` or `repoRoot` that is not a directory, a malformed manifest `knowledge` entry ignored on read, a non-empty list omitting an existing `docs/okf/`) and is omitted when there is none (doctor.ts:220#"? { knowledgeWarnings: report.knowledgeWarnings }"); the human output prints each one as a `knowledge:` detail line under any status (cli.ts:1395#"knowledge: ${esc(warning)}"), and they never change the status or the exit code. The contract's optional `codexWarnings` key (doctor.ts:223#"? { codexWarnings: report.codexWarnings }") likewise carries at most one Codex instruction-budget warning per codex-selecting target, decided without fall-through by the highest config layer that sets `project_doc_max_bytes` (the project config, the user config, or the 32768 default). Each layer's file is parsed whole with `@iarna/toml` (doctor.ts:598#"function readCodexProjectDocMaxBytes"), never line-scanned, and that parser implements TOML 0.5 while Codex reads TOML 1.1, so doctor never claims Codex rejects a file the parser refuses: such a file is reported as a layer whose budget is unknown, with the parser's first message line quoted back (doctor.ts:631#"function parseTomlFirstLine"), Codex noted as possibly loading it, and the AGENTS.md size and the default budget given for context. doctor follows no link in the target and stops at 8 MiB per file: a linked, linked-behind or oversized project config is reported as such an unknown layer, with the reason, and a linked or oversized instruction file gives the one warning that the budget was not checked for it; the user config may be a link. Only the top-level key counts, a key inside a `[table]` header is a different key. A parsed value is used only when it is an integer from 0 up to 9223372036854775807 (doctor.ts:652#"function decideCodexBudgetValue"): the deciding budget below the file's size (`AGENTS.override.md` when it is a regular file, else `AGENTS.md`) warns that Codex silently truncates it to the budget; the deciding value `0` warns that Codex loads no project instruction file at all; a value Codex cannot use (a string, a boolean, an array, a table, a negative or fractional number) warns that Codex refuses to load the file, naming the reason; and an unknown layer (an unreadable file, or a `BigInt` the parser returns for any integer literal outside the safe JS range, narrowed to 64 bits with the high bits dropped, doctor.ts:661#"outside the range doctor can read exactly") warns that the budget is unknown -- every one of these with no size comparison, and the check assumes Codex trusts the project. Two known mismatches are not detected: an integer-valued float like `65536.0` is indistinguishable from that integer in JavaScript and reads as the budget although Codex rejects it (a test pins it), and a file the TOML 0.5 parser accepts but Codex rejects whole (stricter TOML 1.x rules, a wrong-typed other key) still yields its budget. With profiles, the system layer, managed layers and `-c` session flags not considered, it prints as a `codex:` detail line (cli.ts:1400#"codex: ${esc(warning)}") and never changes the status or the exit code either. The contract's optional `pointerWarnings` key (doctor.ts:226#"? { pointerWarnings: report.pointerWarnings }") carries one warning per `.ai/run` pointer the strict run-pointer reader refuses, in the target's top level or in a work tree `git worktree list` names for it; the human output prints each as a `pointer:` detail line; every value of the `doctor` and `adopt` human output that comes from the target repository or the registry (every detail line, the status path, the messages `adopt` prints around them) passes through `escapeControlChars`, so a control character in it is shown as an escape and never reaches the terminal (cli.ts:1404#"pointer: ${esc(warning)}"), and these never change the status or the exit code either. That search is the only part of a target inspection that starts a child process (`git`, up to two calls per target, each capped at 30 s by `run-pointer.ts`), so under `--prune` it does not run while the operator-manifest lock is held (see the `--prune` paragraph below): the warnings it produces decide neither a status nor what is pruned, so running it after the lock yields the same `pointerWarnings` for the same target, and a status the plain path never scans (`missing`, `no-manifest`, `unverifiable`) is never scanned by the deferred search either (see the `--prune` paragraph below).

Two more states are reported. A target whose manifest was read carries `untrackedFiles`, the sorted files that sit at a kit path although the manifest's file ledger does not list them (doctor.ts:403#"function computeUntrackedFiles(", doctor.ts:993#"computeUntrackedFiles(target.path, manifest)"): the role files of all roles and tiers for the three harnesses, every file below the kit's own skill directories and the shipped template names, matched by exact name and whatever the manifest records about harnesses, profile and tiers. A user can own a file under such a name, so the human line reads "kit path not in the manifest" (cli.ts:1408#"untracked: ${esc(file)}"). Directories are listed and no file is read, and nothing behind a symbolic link is listed (doctor.ts:413#"return readdirSync(dir, { withFileTypes: true });"). The report itself, not one target, carries `envWarnings` when `CLAUDE_CODE_EFFORT_LEVEL` is non-empty in the environment of `doctor` and an inspected target records the `claude` harness: it overrides every pinned effort (doctor.ts:452#"function computeEnvWarnings(", doctor.ts:1351#"options.codexInputs?.env ?? process.env,", cli.ts:1305#"env: ${esc(warning)}"). The check sees only the shell of `doctor`, not what a Claude Code session takes from its settings; `adopt` shows the untracked files of its one target and not this warning. Neither changes a status or the exit code.

Exit codes: `2` when no operator manifest exists at all (nothing else is
evaluated), whether the file is simply absent or present-but-unreadable
(doctor.ts:1204-1215#"a possibly-fine targets array sitting next to the unreadable");
also `2`, via a separate path in `cli.ts` rather than in `runDoctor` itself,
when a `--prune` run's locked read-modify-write throws instead of returning
a report (a foreign lock held past its timeout, or any other error
acquiring or writing the lock, e.g. `EACCES` in a read-only operator home):
the manifest is left untouched and `cli.ts`'s own `catch` block prints a
differently-shaped JSON object with `error: "operator-manifest-locked"` or
`"operator-manifest-write-failed"` plus a `message` string, carrying no
`unvalidatedDropped` field at all (cli.ts:1211-1239#"error: doctorError,").
Otherwise: `1` if any remaining target (after an optional prune) is
`drift`, `missing`, `no-manifest`, or `unverifiable`; else `0`
(doctor.ts:1341-1349#": 0;"). Outside that thrown-lock-error path, `--json`
prints the `DoctorReport` as one JSON object with each target projected to
its `TargetReportJson` subset
(cli.ts:1270#"targets: report.targets.map(targetReportToJson),"), including the
report-level `unvalidatedDropped`
(doctor.ts:306#"unvalidatedDropped: number;") and `pruned`
(doctor.ts:284#"pruned: string[];")
(cli.ts:1265-1275#"report.error ? { error: report.error }"); within that
object, `error` is set only when no manifest was evaluated, distinguishing
"never ran `setup`" from "manifest exists but does not parse or validate"
(doctor.ts:316-321#"(corrupt JSON, or an envelope that does not match this kit)."). That
lock-failure JSON object above is assembled directly by `cli.ts`'s `catch`
block, not by `runDoctor`, and carries its own, differently-named `error`
values outside `DoctorReport`'s error contract entirely.

`--prune` removes exactly the `missing` and `no-manifest` targets from the
registry before reporting, rewriting the whole manifest file in normalized
form; `unverifiable` targets are never removed by it, since an unreadable
target might still be perfectly fine and dropping its row on that basis would
be an unrecoverable guess
(cli.ts:1189#"remove missing and no-manifest targets from the operator registry",
doctor.ts:1081#"const REMOVE_ON_PRUNE: ReadonlySet<TargetStatus> = new Set<TargetStatus>([").
The prune's own re-read, per-target inspection, prune decision, backup and rewrite run inside `updateOperatorManifest`'s single locked section, the same as every other registry write, except for the run-pointer search: it starts `git` with a limit of 30 s per call, and the lock counts as stale after 30 s, so one slow repository could let a second process take the lock over.
`runDoctor` therefore switches that search off for every target it inspects under the lock (doctor.ts:1255#"skipPointerWarnings: true,") and runs it over the targets the prune kept only after the lock was released (doctor.ts:1329#".map(attachPointerWarnings);"), so a `--prune` run starts no `git` process while it holds the lock and still reports exactly the pointer warnings of the plain path.
A status the plain path never scans (`missing`, `no-manifest`, `unverifiable`) is not scanned by the deferred search either (doctor.ts:1142#"const NO_POINTER_SEARCH_STATUSES: ReadonlySet<TargetStatus> =").
Inside that locked section `--prune` copies the current file to `manifest.json.bak`
first (one generation; a failed copy aborts with exit 2, manifest unchanged;
doctor.ts:1275#"const backup = backupOperatorManifestUnlocked(home);"). Dropped or reset `defaults`
values and unknown keys get one `warning:` stderr line naming the field path, never the value
(operator-manifest.ts:966#"export function describeOperatorManifestDrops"); dropped target entries stay in `unvalidatedDropped`.
`setup`, `apply` and `adopt` share that rule through `updateManifestWithBackup`, a wrapper around
`updateOperatorManifest`: when a rewrite of an existing manifest would drop anything (the drop lines
plus one count line for unreadable `targets` entries), the same backup is written first
inside the lock and each line is printed as `warning:` on stderr; a clean rewrite writes no
backup, and a failed backup throws `OperatorManifestBackupError` before the write
(operator-manifest.ts:1154#"export function updateManifestWithBackup(").

## `adopt`: register an already-installed target verbatim

`adopt [dir]` registers a repository that already has the kit installed,
touching nothing in the repository itself
(cli.ts:1463-1464#"touching nothing in the repository",
cli.ts:1592-1603#"bootstrapped = !current;", the action's only write call,
targeting the operator manifest and never the target repository). When no
operator manifest exists yet at all, it bootstraps one from the target's own
recorded
settings (harnesses/profile/tiers/models/routing) instead of falling back to the
shipped defaults `setup` would use
(cli.ts:1463-1464#"bootstraps the operator manifest from the repository's own recorded settings",
cli.ts:1446-1453#"models: { ...repoManifest.models },",
cli.ts:1592-1603#"bootstrapped = !current;"). It then prints the one
target's doctor report and exits with `adoptExitCodeForStatus`'s own
single-target mapping, a function scoped to `adopt`'s contract
(doctor.ts:236-237#"single-target exit-code") and not something `doctor`'s
own multi-target exit code is built from: `0` for
`clean`/`divergent`/`version-lag`, `1` for `drift`, `2` for
`missing`/`no-manifest`/`unverifiable`
(doctor.ts:248-259#"return 0;",
test/adopt.test.ts:1000-1001#"maps all seven TargetStatus values to adopt").
This three-way, per-status split is deliberately finer than `doctor`'s own
two-way `0`/`1` aggregate exit code over all registered targets (above),
which never derives a `2` from any individual target's status
(doctor.ts:1341-1349#": 0;"). The same `adoptExitCodeForStatus` mapping also
drives whether the success line is suppressed
(doctor.ts:276-277#"return adoptExitCodeForStatus(status) === 2;") and
whether the `--json` output carries an `unexpected-target-status` error key
(doctor.ts:1408-1411#"return adoptExitCodeForStatus(status) === 2"), both
wired into `adopt`'s own action
(cli.ts:1676-1677#"const unexpectedStatus = suppressSuccessLine(targetReport.status);").
Every failure `adopt` can report before it has a target report to return
(not a directory, no repo manifest, a foreign or unreadable repo manifest, a
repo manifest path that is or lies below a symbolic link, a lock failure) is a usage/precondition error at exit code 2, unlike `apply`
above: only `apply`'s unreadable/absent operator manifest and its own
not-a-directory check land on exit code 1, while `apply`'s own
`--pin`/`--unpin` usage errors exit at 2, the same code as every one of
`adopt`'s failures here.

## The pin rule

A repo manifest's optional `pin` field
(init.ts:177-204#"pin?: string;") records a kit-version an operator wants that
repo to stay at, independent of `version` (the actually-installed kit
version); `InitOptions.pin` is how a caller sets it: a `string` to set, `null`
to clear, `undefined` to carry the previous value forward unchanged
(init.ts:134-142#"pin?: string | null;"). A stored pin that is empty or
whitespace-only is treated as no pin at all, both on write and on read back
(init.ts:647-651#"? { pin: candidate.pin.trim() }"). `doctor`'s `versionLag`
computation applies the pin rule precisely: a recorded pin suppresses
`version-lag` only when the pin equals the repo's own *installed* version;
that is the expected, deliberate-stay state. When the pin and the installed
version differ (someone changed the pin without reapplying, or the installed
version drifted some other way), the target is still reported `version-lag`
even though it carries a pin; with no pin at all, `version-lag` compares the
installed version against the running kit version instead
(doctor.ts:1015-1027#": manifest.version !== kitVersion;").

## Uninstall does not touch the registry

`runUninstall` takes only a target directory and a force flag; it has no
operator-home parameter, takes no lock, and never reads or writes the
operator manifest at all
(uninstall.ts:138-141#"}): UninstallReport {"). A target that is uninstalled
therefore stays registered until a `doctor` run reclassifies it: once its
`.ai/workflow/manifest.json` is gone, `inspectTarget` reports it
`no-manifest`, and only `doctor --prune` actually removes that row from the
registry (doctor.ts:1081#"const REMOVE_ON_PRUNE: ReadonlySet<TargetStatus> = new Set<TargetStatus>(["). A target directory removed outright reports `missing`
instead, pruned by the exact same mechanism.

See [index.md](index.md) for the rest of this bundle.
