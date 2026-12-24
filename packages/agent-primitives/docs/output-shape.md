# Output shape

The JSON envelope every agent-primitives command returns, the global flags that shape it, and the `-m/--max-chars` reduction algorithm. Part of the [agent-primitives](../README.md) CLI.

Every result carries a common envelope (`tool`, `version`, `command`,
`status`, `durationMs`, `cwd`, `truncated`, `logs`, `warnings`) first, in
that order, followed by the subcommand-specific fields. `status` classes
into `ok` (exit 0), `finding` (exit 1), or `cannot-conclude` (exit 2,
includes `usage_error`), so a caller can gate on the exit code alone
without parsing the body. The status words map to the classes as
follows (`src/envelope.ts`):

| Class | Exit | Status words |
| --- | --- | --- |
| `ok` | `0` | `ok`, `pass`, `killed`, `unchanged`, `written`, `would_write` |
| `finding` | `1` | `missing`, `fail`, `survived`, `conflicted`, `outdated`, `ambiguous`, `overlap`, `fuzzy_side_effect`, `not_editable`, `partial` |
| `cannot-conclude` | `2` | `usage_error`, `inconclusive`, `error`, `baseline_failed` |

Any status not listed is treated as `cannot-conclude` (exit `2`). A
single `probe` with a `killed`/`survived` verdict takes its exit code
from `mutation_probe.expectation` instead (`0` met, `1` violated), so
under `--expect pass` a `survived` exits `0`; see [probe.md](probe.md).

`warnings` is where a command's notices belong when the output is the JSON
envelope: stdout and stderr stay one parseable stream (`2>&1 | <json
parser>`), and the field is held out of the reduction. A notice meant for a
person watching a run (the `probe` full-suite hint) is appended to
`warnings` in that case and goes to stderr only for `-f text` and the
`--summary`/`--print`/`--report` views, whose stdout is not the envelope; a
command's own warnings stay ahead of an appended notice.

`buildEnvelope` produces the whole envelope, and `applyCaps` applies the
four structural caps (`CapLimits`) to a plain object in one pass,
returning a new structure with every cut marked in place. Both are
exported from the built `dist/index.js` together with every command
function except `hygiene`, `patch`, `guard` and `worktree` (`doctor()`,
`verify()`, `probe()`, `probePlan()`, `init()`, `drift()`,
`captureSnapshot()` and `compareSnapshots()`). The package is a command-line tool with no
supported library API. `package.json` declares
no `main` and its `exports` map has no `.` entry, so
`import ... from "agent-primitives"` does not resolve; a file path with
its extension resolves through the `./*` entry.

## Global options

Every subcommand accepts:

- `-f, --format <format>`: `json` (default) or `text`.
- `-C, --cwd <dir>`: working directory (defaults to the process cwd).
- `-m, --max-chars <n>`: requested bound on the serialized result
  (default `8000`). A result that would exceed it is reduced
  structurally, never by cutting the JSON text: four caps derived from the
  bound (how many characters of a string, how many elements of an array,
  how many keys of an object, and how deep a subtree is kept) are applied
  in one pass over the result, and a bounded search over a single scale
  factor driving all four picks the largest setting that fits. Every
  cut is marked in place with an honest count: a trailing array element,
  a `...` key in an object, a suffix on a string, a placeholder for a
  pruned subtree, each naming how much of the original is missing. Equally
  sized siblings are therefore cut alike, and a large collection is
  trimmed entry by entry rather than deleted whole. An object key is kept
  whole or its entry is dropped; a result keyed by very long strings
  therefore reduces on the key count alone. Depth is part of the
  search as well, so a result too deeply nested to fit at any width comes
  back as a shallower sketch of itself, each pruned subtree naming the
  depth it was cut at, instead of vanishing; when not even the shallowest
  structure fits, a warning says the result was reduced to the fixed
  fields alone and names the full result on disk. The full untruncated
  result is written to the log directory and its path returned in `logs`,
  which stays authoritative. When the payload was reduced and the full
  result was written, the same path is also returned absolute in the
  top-level `fullResult` field (a `probe --plan` run's `plan.results` is
  cut like any other array, so `fullResult` is where every mutant's verdict
  lives). `fullResult` is absent when the write failed, when the payload
  was unserializable, or when verify's `--max-failures` cut set truncated
  without an envelope reduction, so `truncated: true` without `fullResult`
  is possible. `fullResult` is a reserved key: a payload field of that
  name is dropped.
  The reduction reads no clock and does no work proportional to how far
  over the bound a result is: within one process the same result always
  yields the same envelope, and between processes the only thing that
  differs is the run id in the full-result path. A handful of fixed fields
  (`tool`, `version`, `command`, `status`, `durationMs`, `cwd`,
  `truncated`, `logs`, `warnings`) are held out of the reduction entirely
  and lead the serialized object, so the real bound is `max(-m, size of
those fixed fields)`, not `-m` unconditionally; when even that cannot be
  honored, a warning names the envelope's true final length instead of
  silently exceeding what was asked for. `-f text` output is bounded the
  same way and never exceeds `-m`: its truncation marker names the full
  length, and below the marker's own size the marker itself is cut short.
  In `-f text` and in the `--summary` views, a value that comes from the
  repository, a runner or the arguments (a path, a branch name, a quoted
  source line, a runner's failure line, a warning) prints with every
  terminal control character shown as a visible escape (`\x1b`, `\x07`,
  `\x7f` below U+0080, `\u009b` or `\u202e` above), so it cannot move the
  cursor, retitle the terminal or reorder the line. The escape is applied
  before `-m` and the per-row caps count characters and never ends inside
  an escape. The JSON envelope, `--print` and `--report` are unchanged.
- `-l, --log-dir <dir>`: directory for logs and full (untruncated)
  results (defaults to `$AGENT_PRIMITIVES_LOG_DIR`, or a fresh directory
  under the OS temp dir otherwise, `<tmpdir>/agent-primitives-<uid>/<run-id>`; the uid
  keeps each user's logs in a level of their own). A relative value, from the option or
  from the environment variable, is resolved once against the directory
  the command was started in (`process.cwd()`), not against `-C, --cwd`,
  including `./` and `../`; every path the envelope's `logs` carries is
  therefore absolute. An empty value, from the option or from the
  environment variable, is treated as unset and falls back to the default;
  an empty `-l` with a non-empty `AGENT_PRIMITIVES_LOG_DIR` therefore uses the
  environment variable.

  Everything the tool writes into the log directory is private to the
  invoking user: directories it creates have mode `0700`, files it creates
  (logs, full results, the backup copy of an `-i inplace` probe target)
  have mode `0600`. A file that already exists and is appended to keeps the
  mode it has. A directory you name with `-l` or
  `AGENT_PRIMITIVES_LOG_DIR` that already exists is used as given, without
  a check and without a `chmod`; only the levels the tool creates there are
  `0700`. The default location is different, because its parent
  `<tmpdir>/agent-primitives-<uid>` sits in a temp directory other users can
  write to: if that directory, or the run directory under it, exists and is
  not a directory owned by the current user, or is group- or
  world-writable, the command refuses with an error that names `-l`
  (nothing is created inside it and nothing is `chmod`-ed); pass `-l <dir>`
  to use a directory of your own. A symbolic link is never followed there:
  a link at any level of the default location is refused, also when it
  points at a directory you own. The levels are created one at a time
  (never `mkdir -p` in one call) and each is checked right after its
  creation and before the next is made inside it, so a level that another
  user creates between the check and the create is refused like one that
  already existed; every level down from `<tmpdir>/agent-primitives-<uid>` is checked once more
  before the command goes on. What is left is the time between that last check and the first
  write by path (Node has no `openat`), which only someone who can
  already write the parent of the log directory could use. Under umask `002` (Debian and Ubuntu
  user-private groups) an earlier release left the legacy
  `<tmpdir>/agent-primitives` at `0775`, which that release then refused. That
  directory may still hold an earlier release's `locks`, in-flight markers and
  `-i inplace` backups, which `doctor` does not check there: when you own it and
  no earlier-release probe is running or waiting for recovery, remove it with
  `rm -rf "$(node -p 'require("os").tmpdir()')/agent-primitives"`; when another
  user owns it, leave it to them (it may hold their pending recovery) and pass
  `-l` if you still need it. The per-user
  `agent-primitives-<uid>` is always created `0700`; do not remove it as
  a whole, because it also holds `locks` (probe locks and in-flight
  markers) and run directories that may hold the backup of an `-i
  inplace` probe target. Run `agent-primitives doctor` first so that
  `stale-probe-marker` shows no pending recovery, and remove only run
  directories, never `locks`. Logs stay where they are: nothing is
  removed automatically, and the default location grows with every run
  until you clear it. `agent-primitives doctor` reports its path, the
  number of run directories and their size in its `log-dir` check; remove
  the run directories you no longer need with `rm -rf` on the path it
  names (leave `locks` alone while a probe may be running). A shared
  `<tmpdir>/agent-primitives` left by an earlier release is not written
  to by this release (another user's older release may still write there);
  `doctor` names it when it is still there, and you may remove it when
  you own it.
- `--json`: a no-op alias for `-f json` (already the default), for the
  common instinct to ask for JSON explicitly. Combined with an explicit
  `-f text` it is `status: "usage_error"`, `reason: "format_conflict"`,
  exit `2`; `-f json --json` is accepted, since the two agree.

An unrecognized option's message names a common alias when it has one
(`--text` -> use `-f text`; `--json` is itself a real global option, so
it never reaches this hint), and an invalid `-f`/`--format` value that
looks like a path adds a hint that `-f` is the global `--format` and
`probe`'s file option is `--file`.

## Complete result artifacts

CLI `verify`, `probe`, and `probe --plan` write a complete pre-envelope-reduction
JSON result to `result-full-<run-id>.json` in the log directory even when the
result fits `--max-chars`. Its path appears in `logs` near the start of the
returned envelope. Each CLI invocation has a fresh run id, so invocations
sharing a log directory keep separate artifacts. The saved result is rendered
before its own path is added to `logs`; it does not link to itself. Existing
verify failure caps still use `verify-full-<run-id>.json` for uncapped checks.
Read that artifact too when the failure cap removed entries before envelope
construction.

`truncated` describes agent-primitives' own reduction, including command-level
caps. It cannot detect a surrounding tool clipping stdout. A result with
`truncated: false` may still be clipped downstream; use the result artifact
for complete evidence when the transport omitted fields. Artifact paths and
write-failure warnings count toward the envelope bound. A failed write emits
an explicit warning, advertises no result artifact, and preserves the command's
verdict and exit semantics. Nonserializable library payloads retain their
existing warning and cannot be saved as complete JSON. Parser errors emitted
as `command: "unknown"` have no completed verify/probe result to persist.

Artifacts contain the same redacted result fields as the envelope, before
size reduction, and may be larger than stdout. This adds one disk write per
completed invocation. Files follow the existing log lifecycle: no automatic
cleanup or indefinite retention is promised. Temp-directory artifacts can be
removed by the OS; choose `--log-dir` on durable storage and manage retention
when evidence must survive temporary storage cleanup. Other commands and
library callers keep their existing persistence behavior unless a library
caller explicitly enables `persistFullResult`.
