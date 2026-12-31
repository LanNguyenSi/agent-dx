# Operator-level install

See the [package README](../README.md) for the single-repository `init` /
`uninstall` commands this layer sits alongside.

Alongside `init`, which installs the kit into one repository from that
repository's own working directory, an operator who maintains many
repositories can set defaults once and project them onto each target
instead of re-answering the same prompts per repo. This layer adds no new
binary: `setup`, `apply`, `doctor`, and `adopt` below are subcommands of the
same `orchestrator-workflow` CLI `init` and `uninstall` already ship as, and
`init`/`uninstall` remain fully supported and unchanged for a
single-repository install.

```bash
orchestrator-workflow setup --yes
orchestrator-workflow apply --target /path/to/repo
```

The first diagram shows which command reads or writes the operator manifest
and a target's own manifest.

```mermaid
flowchart LR
  OM[("operator manifest<br/>manifest.json in the operator home")]
  SETUP["setup"]
  APPLY["apply --target"]
  DOCTOR["doctor"]
  ADOPT["adopt"]
  RM[("target manifest<br/>.ai/workflow/manifest.json")]

  OM ---|"setup writes defaults"| SETUP
  OM ---|"apply reads defaults,<br/>registers the target"| APPLY
  OM ---|"doctor reads targets,<br/>rewrites on --prune"| DOCTOR
  OM ---|"adopt registers, or<br/>bootstraps when absent"| ADOPT
  APPLY ---|"apply reads, then rewrites<br/>through the install"| RM
  DOCTOR ---|"doctor inspects"| RM
  ADOPT ---|"adopt reads only"| RM
```

The second diagram shows the order of the steps inside one `apply` run,
including the pin gate and the precedence step described below.

```mermaid
flowchart TD
  START["apply --target"]
  LOADOP["read the operator manifest"]
  NOSETUP["exit 1"]
  LOADT["read the target manifest"]
  PIN{"target pinned to another<br/>version, and no --pin,<br/>--unpin, or --force-pin?"}
  SKIP["skip, exit 0"]
  PREC["resolve options:<br/>flag, then target record,<br/>then operator default;<br/>--sync: operator default<br/>over target record"]
  RUN["runInit: install, rewrite<br/>the target manifest"]
  REG["register the target in the<br/>operator manifest, under the lock"]

  START --> LOADOP
  LOADOP -->|"absent or unreadable"| NOSETUP
  LOADOP --> LOADT
  LOADT --> PIN
  PIN -->|yes| SKIP
  PIN -->|no| PREC
  PREC --> RUN
  RUN --> REG
```

**`setup`** writes or updates this operator's default install options
(harnesses, profile, legacy models, routing, tiers) as the baseline for future installs; it
touches no repository. A flag always wins; a flag-less re-run keeps the
previously stored values; a first-ever `setup` falls back to `claude` /
`full` / the kit's default routing / tiers off. `setup` takes the same
option flags as `init` (`--harness`, `--profile`, `--models`, `--codex-models`, `--routing`,
`--codex-catalog`, `--codex-fallback`, `--tiers` / `--no-tiers`, `--opencode-provider`, `--yes`).
The defaults live in
`<operator home>/manifest.json`, where the operator home is
`~/.orchestrator-workflow/` unless the `ORCHESTRATOR_WORKFLOW_HOME`
environment variable names a different directory. A relative value is
resolved against each command's working directory, so set an absolute path:
`setup`, `apply`, `doctor` and `adopt` then share one home and one lock.
The kit creates an operator home it did not find with mode `0700`, and the
manifest, its backup and the lock owner file with mode `0600`, while an
operator home that already exists keeps its mode. A backup an older version
left with a wider mode keeps it until the next backup replaces it, and the
files are readable only by the account that last wrote them, so a home
cannot be shared between accounts.

**`apply --target <repo>`** projects the operator's install onto a target
repository and registers that target, by its real resolved path, in the
operator manifest. It requires a prior `orchestrator-workflow setup`;
without one it exits `1` with "No operator setup found". Option resolution
follows one precedence order: an
explicit flag wins, then the target's own previously recorded settings,
then the operator's defaults (harnesses fall back further, to what `init`
would detect, then to `claude`) -- except a target whose own
manifest recorded a real `harnesses: []` (a deliberate templates-only
install, see [Install reference](install-reference.md)'s "Templates-only
mode"), which stays templates-only on
a flagless run regardless of the operator's defaults or what is on disk;
an **interactive** re-run on such a target still prompts, with the same
nothing-pre-checked behaviour described there
(it applies identically to `apply`).
Pass `--sync` to invert that for
profile, tiers, legacy models, and routing: the operator's defaults then win over whatever
the target already had recorded. A target pinned to a kit version other
than the one being applied is skipped rather than touched (see the pin
rule below). `apply` also takes the same install options as `init` (`--harness`,
`--profile`, `--models`, `--codex-models`, `--routing`, `--codex-catalog`, `--codex-fallback`, `--tiers` /
`--no-tiers`, `--opencode-provider`, `--force`, `--yes`), which feed the
precedence rule above. An explicit routing file is the highest-precedence
deep patch; leaves it omits retain their resolved baseline values.
A target whose repo manifest exists but cannot be used (damaged, unreadable,
or another tool's file) ends `apply` with exit `1` before anything is written:
the repository and the operator registry stay as they were, also with
`--force` or `--force-pin`, so a recorded pin is not lost to an overwrite. See
[Install reference](install-reference.md) for the way out.

**`doctor [--json] [--prune]`** reports every operator-registered target's
status: `clean`, `divergent` (from the operator defaults, including routing), `version-lag`,
`drift` (installed files edited, deleted, or unreadable since install, or
replaced by a symbolic link: a recorded file that is a link or lies behind one
is not read, whatever it points to),
`missing`, `no-manifest`, or `unverifiable`. It exits `2` when the operator
manifest is missing or unreadable, or, with `--prune`, when the operator
manifest lock cannot be acquired or the rewrite fails; `1` when any target
is `drift`, `missing`, `no-manifest`, or `unverifiable`; and `0` otherwise.
`--json` prints one JSON object instead
of human output, with one entry per target plus the operator home and
version. `--prune` removes `missing` and `no-manifest` targets from the
registry before reporting (never an `unverifiable` one, since that status
means the check itself was inconclusive, not that the target is confirmed
gone) and rewrites the manifest file in its normalized form. A target whose
path no longer exists (ENOENT) or is no longer a directory counts as
`missing`, and a directory without a repo manifest counts as `no-manifest`;
both are de-registered, including a target on a removable or network mount
that is not mounted at that moment (the path is gone, or the empty mount point
has no manifest). Do not schedule `--prune` while targets live on such a
mount. After a non-empty prune the human output prints a restore hint after the pruned list;
`orchestrator-workflow adopt <dir>` restores a pruned entry once the target is
available again. `--json` prints no such hint; unsafe characters are `\uXXXX` escapes.
Before a prune rewrites the file, the previous bytes are copied to
`manifest.json.bak` in the operator home (one generation: the next prune or
dropping rewrite replaces it; a prune that removes nothing writes none). If that copy cannot
be written the prune stops with exit `2` and the manifest is left as it was.
To undo a prune, copy the backup over `manifest.json`. The rewrite also drops
or resets values the normalized form does not keep (an invalid or non-string
model id, an unknown harness, an invalid `profile`, a non-boolean `tiers`,
unknown keys under `defaults` or at the top level); each is named on stderr
as one `warning:` line with its field path (for example
`defaults.models.reviewer`) and never its value, in `--json` mode too, where
stdout stays one object.
`setup`, `apply` and `adopt` rewrite an existing manifest the same way
(the target registration or the new defaults go through the same normalized
write), and they follow the same rule: when the rewrite drops or resets
anything, including a `targets` entry that could not be read (reported as one
count line), each value gets one `warning:` line on stderr, the previous file
is kept as `manifest.json.bak` (one generation, replaced by the next such
rewrite) and a `backup:` line names it; a rewrite that drops nothing writes
neither and leaves an older backup alone. If the backup cannot be written the
command stops, the manifest stays as it was, and the exit is non-zero (`1`
for `setup` and `apply`, where `apply` says the kit was installed but the
target was not registered; `2` for `adopt`). `adopt --json` keeps stdout to
one object. The test-only variable
`OW_DOCTOR_TEST_LOCK_TIMEOUT_MS` is read only with `--prune` and accepts only
a positive whole number of milliseconds without leading zeros; any other
value is ignored with a stderr warning and the default lock timeout applies.
For a legacy opencode leaf without a recorded provider-qualified model id,
doctor reports `Routing comparison incomplete` and includes
`routingComparisonGaps` in JSON instead of declaring a false routing
divergence. The gap alone does not change the target status.
doctor also scans each registered target and each linked work tree that
`git worktree list --porcelain -z` names for it (git runs with `-C` from
a neutral directory; the work trees are listed only when the target is
itself a repository root, and a target reported as `missing`,
`no-manifest` or `unverifiable` is not scanned) for a `.ai/run` pointer,
and adds one `pointer:` warning (`pointerWarnings` in JSON, omitted when
there is none) per pointer that the strict reader refuses: a pointer
file that is itself a symbolic link or not a regular file, an empty one,
a path that is not absolute or not normalized (a `.` or `..` segment),
one that names no existing directory, one whose path is not the
directory's real path (a symbolic link on the way), and one whose
directory holds no regular `00-goal.md`. Each warning names the pointer
file and the reason. A work tree without a pointer is not a warning.
These warnings never change the status or the exit code.
`doctor --prune` reports the same warnings; it looks for the pointers after it
has released the lock on the operator manifest, because the search starts `git`. The pointer's
rules are in the skill reference `run-state-and-harness.md`.
For a target whose manifest selects the `codex` harness, doctor also
checks the Codex instruction budget: when the root instruction file Codex
loads (`AGENTS.override.md` when it is a regular file, else `AGENTS.md`)
is larger than the `project_doc_max_bytes` budget Codex reads it under,
doctor adds one `codex:` warning (`codexWarnings` in JSON) naming the
file, its size in bytes, the budget, where the budget came from (project
config `<target>/.codex/config.toml`, user config
`$CODEX_HOME/config.toml` falling back to `~/.codex/config.toml`, or the
default 32768), and the first heading that is lost entirely, because
Codex silently truncates the file at the budget. The highest layer that
sets the key decides, and a lower layer never applies because a higher
layer's file is unusable: a value of `0` warns that Codex loads no
project instruction file at all (naming that layer's file), and a
top-level `project_doc_max_bytes` value Codex cannot use (a string, a
boolean, an array, a table, a negative or fractional number) warns that
Codex refuses to load that configuration file (naming the file and the
reason); neither does a size comparison. doctor reads the config file
with a TOML 0.5 parser, while Codex reads TOML 1.1, so doctor says what
it does not know instead of claiming a rejection: a file the parser
cannot read (a syntax error, a key set twice, or a form newer than TOML
0.5 such as a mixed-type array or an inline table over several lines,
which Codex may load) and an integer outside the range doctor can read
exactly (Codex accepts up to 9223372036854775807) are each reported as
a layer whose budget is unknown, with the file's size and the default
budget for context and no size comparison. doctor follows no symbolic link in
the target and reads at most 8 MiB per file: a root instruction file that is a
link or over that limit gives a warning that the budget was not checked for it,
and a project config file that is a link, lies behind one, or is over the limit
is reported as a layer whose budget is unknown (the user config may be a link). Two known mismatches are not
detected: an integer-valued float (`65536.0`, `1e2`) is read as that
integer although Codex rejects it, and a file the TOML 0.5 parser accepts
but Codex rejects whole (stricter TOML 1.x rules, a wrong-typed other
key) still yields its budget. The check assumes Codex trusts the project; for a
project it does not trust, Codex loads neither the project config nor
any project instruction file. Codex layers profiles, a system file, managed layers
and `-c key=value` session flags over that resolution; this check
considers none of them. Like the routing gap, such a warning never
changes the target status or the doctor exit code.
For each target whose manifest it reads, doctor also names the files that
sit at a kit path although the manifest does not list them: one
`untracked: <path> (kit path not in the manifest)` line each, sorted
(`untrackedFiles` in JSON, omitted when there is none). Kit paths are exact
names, checked whatever harnesses, profile and tiers the target records:
`<role>.md` and `<role>-<tier>.md`, for every role and each of its
non-default tiers, under `.claude/agents/` and `.opencode/agents/`; the
`.toml` files of the same names under `.codex/agents/`; every file below the
`orchestrator-workflow` skill directory under `.claude/skills/`,
`.agents/skills/` and `.opencode/skills/`; and the shipped template names
under `.ai/workflow/templates/`. A file such as `implementer-foo.md` is not
named, and neither are `AGENTS.md` and `CLAUDE.md`. A named file can still be
the user's own, for example one that was already there under a kit name when
the kit was installed, which is why the line does not call it a kit file.
doctor only lists directories for this: it reads none of these files, does not
name a symbolic link at a kit path or anything behind a link, and names nothing
from a directory it cannot list.
When `CLAUDE_CODE_EFFORT_LEVEL` is set to a non-empty value in the
environment of `doctor` and at least one inspected target records the
`claude` harness, doctor adds one warning that the variable overrides every
pinned effort: an `env:` line, `envWarnings` at the top level in JSON. doctor
sees only its own shell, so a value that a Claude Code session gets from
elsewhere, such as the `env` block of a settings file, is not detected.
Neither this warning nor an untracked file changes a target status or the
doctor exit code.

**`adopt [dir] [--json]`** brings a repository that already has the kit installed,
by hand or by an earlier `init`, under the operator's management without
changing anything in that repository: it registers the repository
verbatim, using the repository's own recorded settings to bootstrap the
operator manifest when none exists yet, records the repository's own
installed version as its baseline, and prints that one target's `doctor`
report. It exits `1` only when the freshly adopted target itself reports
drift, and `2` for a precondition failure (no repo manifest, an unreadable
or foreign manifest, or a lock or write failure).

**The kit-version pin.** A repository's own manifest can additionally
carry an optional `pin`: a kit version that `apply` must match before it
will touch that repository again. `apply` skips (exit `0`) a target pinned
to a different version than the one being applied. `--pin <version>` sets
or replaces the pin and applies regardless of any existing one; `--unpin`
clears it and applies; `--force-pin` advances an existing pin that
differs, but has no effect on a target with no pin recorded (it stays
unpinned). `doctor` reports `version-lag` when the installed version
differs from the running kit version; on a pinned target the pin is
compared against the installed version instead, so a pin equal to the
installed version is `clean` and a pin that no longer matches it is
`version-lag`.

**The registry is implicit**, not a separate command: `apply` and `adopt`
register a target as a side effect of a real run, and `doctor --prune` is
how a registry entry is removed again; there is no bare register or
unregister command. The workspace root of a multi-repo checkout is treated
as an ordinary target, nothing special.

All writes to the operator manifest, by `setup`, `apply`, `doctor --prune`,
and `adopt` alike, go through one advisory lock in the operator home, so
concurrent orchestrator-workflow commands on the same machine cannot
corrupt each other's state. That lock covers only the operator manifest:
`init`, `apply`, and `uninstall` against the same target repository are not
serialized against each other and must not be run at the same time.

`apply` shares the file-ownership rules `init` uses; see the [package
README](../README.md)'s "Ownership and re-runs" section.

A sparse `--codex-models` file supplies only the internal Codex aliases it
intends to migrate and remains below an explicit routing leaf.
