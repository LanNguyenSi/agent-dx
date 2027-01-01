# Install reference

Details behind the install commands in the [package README](../README.md):
what the agent-led installer's conflict check does, the exact rules for
`--harness none` (templates-only mode) on a re-run, the optional
`knowledge` manifest field for a repository whose bundle is not at the
default location, the file-ownership rules a re-run follows, and the exit
codes of the install commands.

## Agent-led installation: bundle and conflict handling

The compact skill entrypoint and its routed references form one installed
bundle. On a reinstall, the installer checks the core and every required
reference for local conflicts before activating a new core; it leaves the
current coherent bundle intact unless an explicitly authorized `--force` run
replaces the affected files.

## Templates-only mode (`--harness none`)

`--harness none` (the literal word `none`, on its own) installs only
`.ai/workflow/**` and `.ai/runs/.gitkeep`: no `AGENTS.md`, no `CLAUDE.md`, no
harness-specific directory, and a manifest recording `harnesses: []`. Use it
for a repo that wants the run-state templates and the workflow itself, but no
per-harness subagent files yet (e.g. no harness has been chosen, or the files
were dropped by hand). `none` combined with a real harness name
(`--harness none,claude`) is rejected as ambiguous rather than silently
picking one. A plain **non-interactive** re-run (no `--harness` flag) after a
templates-only install stays templates-only, for `init` and `apply` alike,
even when `apply`'s own operator-defaults name a harness or the target has
harness files on disk from something else; add a harness back with an
explicit `--harness <list>` on a later run, the same explicit-flag-wins rule
`--profile`/`--models`/`--tiers` use, applied to the no-harness case. An
**interactive** re-run is different: it still prompts, with nothing forced
pre-selected, instead of silently skipping straight back to templates-only
without asking; deselect every checkbox to stay templates-only. `init` and
`apply` both pre-check nothing at all on this prompt, and both still
annotate what is detected on disk with a " (detected)" label; select a
harness to install it.

```bash
npx orchestrator-workflow@0.70.0 init --harness none --yes
```

## The `knowledge` manifest field

`manifest.json` may also carry a `knowledge` list of `{ path, repoRoot }`
entries, for a repo whose knowledge bundle is not at the default location (a
workspace-level bundle with sources in a sub-repo, a bundle elsewhere, or
several bundles). `path` is the bundle directory and `repoRoot` (default
`"."`) the root of the repository the bundle's sources live in. Each is a
relative path resolved against the worktree top level on its own (`path` is
not nested under `repoRoot`), so a workspace bundle for a sub-repo's sources
reads `{ "path": "kb/app", "repoRoot": "app" }`. Entries are stored
normalised (`./kb/app/` becomes `kb/app`); an empty or absolute path
(POSIX, or a Windows form such as `C:/x`), any other path starting with a
Windows drive letter (the drive-relative `C:x` or `C:..`), a `path` of `.`, a
path escaping the worktree top level, and any path containing a backslash are
invalid (use `/` as the separator on every platform). The absolute, drive and
escape rules apply both as written and to the normalised value that is stored,
so `./C:x` and `docs/../C:/x` are invalid too. The CLI has no flag for the
field: edit it in the manifest by hand, and every re-install preserves its
valid entries (the programmatic `runInit` option `knowledge` writes it and
refuses an invalid entry). A hand-edited invalid entry is ignored on read
and reported by `doctor`; a re-install that rewrites the manifest removes it
from disk and prints a note naming its index and reason. The field carries
no check argv; the concrete bundle-check command is named in the
briefing of each task. When
`knowledge` in `.ai/workflow/manifest.json` is absent or an empty list, the
default `docs/okf/` applies, today's behaviour. `doctor` prints a
`knowledge:` detail line (the `knowledgeWarnings` key in `--json`) for a
configured `path` or `repoRoot` that is not a directory, for each ignored
invalid
entry, and when a non-empty list omits an existing default bundle directory.
These warnings never change the status or the exit code.

## Ownership and re-runs

`init` is idempotent: a second run changes nothing. `apply` installs
through that same `runInit` path and is subject to the same
conflict/`--force`/ownership rules; on the repository side it changes
nothing either, but it refreshes this target's entry in the operator
manifest on every run that the [kit-version
pin](operator-install.md) does not skip (a target pinned to a different
version is skipped before its entry is touched). The rules:

- `AGENTS.md` and `CLAUDE.md` belong to you. The installer only appends its
  fenced section or the import line, and on re-run replaces only the content
  between its own markers. A broken or duplicated marker fence is reported as
  a conflict and left alone. An optional "Runbook pins" block that you keep in
  `AGENTS.md` outside the markers is yours too, and the installer never reads
  or rewrites it.
- Templates, skills, and subagent definitions are kit-owned. The manifest
  records a hash of each file as installed, so a re-run after a kit upgrade
  updates files you never touched and reports files you edited as conflicts
  instead of overwriting them; `--force` overwrites those too.
- `.ai/workflow/manifest.json` is the kit's state file. It records the kit
  name and applied version, harnesses, role profile, legacy models, the
  effective `routing` map, the Codex substitutions under `routingResolution` when there are any, the `--tiers` flag, the optional kit-version pin,
  the optional `knowledge` list, the opencode compatibility maps
  (`opencodeModels`, `opencodeClassModels`) when present, file hashes, and the
  first install time, and is rewritten whenever that state changes. Apart from
  the `knowledge` field described above, do not edit it by hand. It is
  replaced atomically: a temporary sibling is renamed over it and an existing
  file mode is kept, so a failed write leaves the previous manifest.
- A manifest that exists but cannot be used is not the same as no install: it
  cannot be read, is no regular file, is not valid JSON, is no JSON object, or
  carries another `kit` value (or none). `init` and `apply` then exit `1`
  before writing anything, in the repository or in the operator manifest,
  also with `--force`, and `uninstall` exits `1` and removes nothing. The
  message names the file and the reason. Restore the manifest from git, or
  move it aside and run `init` or `apply` again; moving it aside loses the
  recorded pin, routing and file list, and kit files that differ from the
  shipped ones are then reported as conflicts. `doctor` reports such a target
  `unverifiable`, and `adopt` reports `foreign-manifest`,
  `unreadable-repo-manifest` or `unverifiable-repo-manifest`.
- `uninstall` also exits `1` before removing anything when the manifest's file
  list is empty (a hand install, or a list whose every entry was dropped on
  read): the manifest, the `AGENTS.md` section and the `CLAUDE.md` import
  stay, and the files must be removed by hand.
- Symbolic links in the target repository are refused, never followed. A git
  checkout can contain links, for example `AGENTS.md` pointing at a file
  outside the repository, and following one would edit or create a file
  somewhere else. `init`, `apply`, and `uninstall` therefore check, with
  `lstat`, every path they would read, write, or remove and each directory
  above it, and refuse the whole run before the first change when any of them
  is a symlink: a linked file, a dangling link, or a linked directory such as
  `.ai/`, `.claude/`, `.codex/`, `.agents/`, `.opencode/`, or one of their
  subdirectories. The message names the link; replace it with a regular file
  or directory and run the command again. The same holds for the manifest:
  a linked `.ai/workflow/manifest.json` is refused by `init`, `apply`,
  `uninstall`, and `adopt` (which reports `symlinked-repo-manifest`) instead
  of being read as the install record. A `CLAUDE.md` that links to
  `AGENTS.md` is refused too. The target directory itself may be a symlink,
  and links the installer never touches are ignored. `uninstall` also leaves
  a linked directory out of its empty-directory pruning, with a note. The
  operator manifest lives outside the repository and is not affected.

## Read limit

Every command reads at most 8 MiB (8388608 bytes) from one file or from stdin.
The input of `validate-briefing` and `validate-review-report` is bounded
lower, at 256 KiB (262144 bytes), because their read is what must end before
any parsing; every other read of theirs, a rules file included, keeps 8 MiB.
The limit bounds the read, not what parsing an input inside it may need.
A larger input is an error that names the file and the limit; it is never cut
short and used. `init` and `apply` then exit `1` before writing anything, also
with `--force`. `uninstall` exits `1` before removing anything when the file is
`AGENTS.md` or `CLAUDE.md`; a kit file over the limit counts as locally edited,
so it is kept unless `--force` is given. An oversized option file exits `2`.
There is no setting to raise the limit. A path in the repository that is a
named pipe, a device or another non-regular file is refused without waiting on
it. A file the operator names on the command line (an option file, `--rules`, the input of
`validate-review-report` or `validate-briefing`) may be a pipe such as
`<(command)`, or a symbolic link. Not limited are the operator manifest in the
operator's home and the package's own files; `run new` copies the templates
without reading them into memory, except `00-goal.md`, which it reads.

## Exit codes

`init`, `setup`, and `apply` exit `2` when an option file (`--routing`,
`--codex-models`, `--codex-catalog`) cannot be read or parsed as JSON, or
when a `--routing` or `--codex-models` file fails validation (a `--routing`
Codex leaf that names an internal class, `small`, `balanced` or `strong`, as
its model is such a failure), or when `--codex-fallback` is neither `stop` nor
`degrade`; `apply` also
exits `2` for `--pin` combined with `--unpin`, or for a `--pin` value that is
empty or contains whitespace. When Codex is a selected harness, a
`--codex-catalog` file with an invalid shape, or one missing a selected Codex
model or effort, exits `2` for all three commands (a missing model does not end the run when `--codex-fallback degrade` finds a substitute for every affected leaf); without
Codex the catalog is parsed but not checked. Any other failure exits
`1`, for example a missing target directory, an unknown harness or profile,
a missing or unreadable operator manifest for `apply`, a symbolic link on a
path the installer would touch or a target manifest that cannot be used (see
"Ownership and re-runs"), `uninstall` on a manifest that records no installed
files, or `uninstall` without `--yes` in a non-interactive session. Every other run exits `0`, including an
`apply` skipped by a pin and an install that reported conflicts. `doctor`,
`adopt`, `validate-review-report`, `validate-briefing`, and the `run`
commands have their own exit codes, listed in [Operator-level install](operator-install.md), the
[`validate-review-report` CLI reference](validate-review-report.md), the
[`validate-briefing` CLI reference](validate-briefing.md), and, for `run check`
(0 no finding, warnings allowed; 1 at least one finding, a run file over the
[read limit](#read-limit) included; 2 usage error or unreadable input, a
`00-goal.md` over that limit included) and `run new`, `run bind` and `run close` (0 done; 1
refused, for example missing templates, a path outside a git work tree, an
unborn HEAD, a pointer git does not ignore, a symbolic link at or above the
`.ai/workflow/templates` of the current directory, at `.ai` or
`.ai/run`, a `00-goal.md` over the read limit, or a pointer to another live run without `--force`; 2 usage error,
including an unknown `--outward` class), the [README "Run check" section](../README.md#run-check).
