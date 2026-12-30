# `probe`

Runs one mutation probe: mutate a line (or apply a patch), confirm the
unmutated test passes first (the baseline; there is no `--no-baseline`,
because a probe whose test was never shown to pass unmutated is not a
probe), run the test against the mutant, restore the file, and classify
the result. Part of the [agent-primitives](../README.md) CLI.

## Options

Exactly one mutant form (`-r`, `-M` with `-w`, or `-p`) is required
unless `--plan` supplies the mutants. `-M`/`-w` may omit `-n, --line`
when the `-M` text occurs on exactly one line of `--file`: the line is
derived (see [Mutant forms](#mutant-forms--r--m-w--p)). The global
options (`-f`, `-C`, `-m`, `-l`, `--json`; see
[Output shape](output-shape.md)) apply as for every command.

| Option | Meaning | Default |
| --- | --- | --- |
| `--file <path>` | file to mutate; long-only, since the global `-f` is `--format` | required unless `-p` derives it from a single-path patch |
| `-n, --line <n>` | 1-indexed line to mutate | required except with `-p` and with `-M`/`-w` when the `-M` text occurs on exactly one line of `--file` (then derived) |
| `-r, --replace <text>` | replace the whole line with this text | none |
| `-M, --match <substr>` | substring to find on the line; requires `-w`; with `-n` omitted, must occur on exactly one line of `--file` (that line is derived) | none |
| `-w, --with <text>` | replacement for the first match of `-M` | none |
| `-p, --patch <path>` | unified diff, applied with `git apply`; a relative path resolves against `-C/--cwd`, the same base as `--file` and a plan patch | none |
| `-t, --test <command>` | shell command that runs the test | required unless `--plan` supplies it |
| `--pre <command>` | shell command (e.g. a rebuild) run before each test invocation | none |
| `--env <NAME=VALUE>` | environment variable for `--pre` and `-t` in the baseline and the mutant run; repeatable | none |
| `--require-baseline-evidence <regex>` | the baseline's own output must match before any verdict is issued | off |
| `--pass-regex <regex>` | a match against a run's combined output is a pass, in place of the exit code | off (the exit code decides) |
| `-i, --isolation <mode>` | `worktree` (mutates a detached git worktree) or `inplace` | `worktree` |
| `--expect <verdict>` | `fail` (the mutant should break the test) or `pass` | `fail` |
| `--no-build-detect` | keep a failing mutant run's exit code as a kill instead of reading its output for a build failure (`build_failed`); for a test command that is itself a compiler or type check; a plan sets `build_detect: false` | off (detection on) |
| `--timeout <seconds>` | bound for every `--pre` and `-t` invocation | none |
| `--max-log-mib <n>` | limit on the log of each `--pre` and `-t` invocation, in MiB; see [The log limit](#the-log-limit---max-log-mib) | `1024` |
| `--plan <path>` | JSON file with a list of mutants and their test command (the plan's, or each mutant's own), run against one baseline per distinct test command | none |
| `--link <dirs>` | comma-separated extra directories to link into the `-i worktree` copy | none |
| `--allow-outside` | allow `--file`/`--link` to resolve outside the containment root | off |
| `--summary` | print one line per mutant and a totals line instead of the JSON envelope; see [Compact views](#compact-views---summary---print-and---report) | off |
| `--print <fields>` | print only these comma-separated envelope fields as one JSON object; see [Compact views](#compact-views---summary---print-and---report) | off |
| `--report <kind>` | print a ready-to-paste report (only `mutation-probes`) instead of the JSON envelope; see [Compact views](#compact-views---summary---print-and---report) | none |
| `--replayed` | with `--report`, print `replayed: true` on the items; without `--report` a usage error; see [Compact views](#compact-views---summary---print-and---report) | off |

## Verdicts and --expect

`killed`/`survived` always report the mutated run's ACTUAL, measured
outcome, independent of `--expect`: `killed` means the mutated run's
test exited non-zero (or, under `--pass-regex`, failed the pattern),
`survived` means it exited `0` (or matched the pattern), the usual
mutation-testing sense, whichever `--expect` was given -- a mutant that
broke the suite is `killed` whether or not that was wanted, so a reader
never has to already know `--expect` to read the word correctly.
`--expect` names what the mutant SHOULD do to the test, and a separate
field, `mutation_probe.expectation` (`"met"` or `"violated"`), reports
whether the actual outcome agreed: under the default `--expect fail` (a
real mutation-testing probe: the mutant should break a suite that
actually covers the mutated code) the expectation is met by a `killed`
verdict and violated by a `survived` one. Under `--expect pass` (a
negative-control probe: this mutant must NOT break the suite, because it
targets dead code, an equivalent rewrite, or anything else the suite is
not supposed to react to) it is the other way round: met by `survived`
(the suite tolerated the mutant, as expected), violated by `killed` (the
suite reacted to something it was not supposed to react to).
`mutation_probe.expectation` is present only alongside a real
`killed`/`survived` verdict -- `inconclusive`/`not_run` measured nothing
to compare against an expectation. `--expect` still decides the exit
code (`0` for a met expectation, `1` for a violated one; see below), the
same exit code it always decided -- only the human-readable
`killed`/`survived` label no longer flips meaning under it. That "no
longer flips" claim is about THIS mutant's own `status` (a single probe's
top-level one, and, under `--plan`, each entry's own
`results[i].status`): a `--plan` mutant's own `expect` (or the plan's, or
`--expect` on the command line; see below) decides which expectation its
own `killed`/`survived` is measured against, mutant by mutant, but that
per-mutant word itself still never flips. It does NOT describe a plan's
OWN top-level `status`: that field is already an expectation aggregate,
not a raw per-mutant outcome, and it DOES flip between `killed` and
`survived` depending on `--expect` -- see the `--plan` section below, and
its own top-level `expectation` field for the same verdict spelled
without reusing the `killed`/`survived` words at all.

## Pipeline

A single probe runs its main safety gates in a fixed order, and a gate
that fails ends the run with a refusal (`status: "usage_error"` or
`"inconclusive"`, exit `2`) before anything after it runs; the
[Refusal reason shape](#refusal-reason-shape) table lists every reason.
`probe()` first checks the option shape and reads the repository
defaults file (either failing is a `usage_error`). It also refuses a
`--link` or defaults-file link whose source is missing
(`link_source_not_found`, `usage_error`) or outside the root
(`file_outside_root`, `inconclusive`), and a `-p` patch whose touched
paths cannot be listed (`inconclusive`). `openRunSetup`
(`src/probe/setup.ts`) then refuses two `-i worktree` shapes, both a
`usage_error`: `--allow-outside` (`worktree_allow_outside_unsupported`)
and a test command, `--pre` or `--env` value that names the real
repository root, or, under either mode, a test command that begins by `cd`-ing
out of the tree it mutates (`test_command_escapes_isolation`). It then checks
containment (`file_outside_root`), takes the lock
(`probe_in_progress`, `lock_unavailable`), recovers or refuses a stale
in-flight marker (`stale_probe_marker`), prepares the worktree copy under
`-i worktree` (`stale_worktree`, `worktree_sync_failed`), and computes
the mutant in a dry run (`mutant_not_applicable`).

```mermaid
flowchart TD
  A["Option shape, defaults file,<br/>link sources, -p listing"] -->|refused| U["usage_error, or inconclusive<br/>for a link or -p listing"]
  A --> S["openRunSetup (setup.ts)"]
  S --> I{"-i worktree with<br/>--allow-outside, a command<br/>naming the root, or a<br/>leading cd out of the tree?"}
  I -->|yes| R0["worktree_allow_outside_unsupported or<br/>test_command_escapes_isolation"]
  I -->|"no, or -i inplace"| C{"Every target inside<br/>the containment root?"}
  C -->|no| R1["file_outside_root"]
  C -->|yes| L{"Lock acquired?"}
  L -->|no| R2["probe_in_progress or<br/>lock_unavailable"]
  L -->|yes| M{"Stale in-flight marker<br/>absent or recoverable?"}
  M -->|no| R3["stale_probe_marker"]
  M -->|yes| W["Prepare the worktree copy<br/>(-i worktree only)"]
  W -->|refused| R4["stale_worktree or<br/>worktree_sync_failed"]
  W --> D{"Dry run: does<br/>the mutant apply?"}
  D -->|no| R5["mutant_not_applicable"]
  D -->|yes| N["Baseline (next diagram)"]
```

The baseline runs `--pre` and then the test command against the
unmutated code. It is refused when either passes the log limit (`log_cap`,
see [The log limit](#the-log-limit---max-log-mib)), when `--pre` fails
(`pre_failed`), when no
test ran (`no_tests_executed`, `zero_tests_ambiguous`), when it fails
(`baseline_failed`), when it rewrote the target
(`target_changed_during_baseline`), or when `--require-baseline-evidence`
is given and does not match (`baseline_evidence_not_matched`).

```mermaid
flowchart TD
  B["Baseline: --pre, then the test command"] -->|"--pre fails"| R6["pre_failed"]
  B -->|"either passes the log limit"| R17["log_cap"]
  B --> Z{"Did any test run?"}
  Z -->|"no, or unreadable"| R7["no_tests_executed or<br/>zero_tests_ambiguous"]
  Z -->|yes| F{"Baseline passed?"}
  F -->|no| R8["baseline_failed (or<br/>baseline_evidence_not_matched<br/>under --pass-regex)"]
  F -->|yes| T{"Target unchanged<br/>by the baseline?"}
  T -->|no| R9["target_changed_during_baseline"]
  T -->|yes| E{"Baseline evidence<br/>matched?"}
  E -->|no| R10["baseline_evidence_not_matched"]
  E -->|"yes, or not given"| N["Mutant step (next diagram)"]
```

Only then is the mutant applied (`runMutantAttempt` in
`src/probe/step.ts`, which writes the in-flight marker first under
`-i inplace`), tested, restored and verified by hash, and classified.
A mutant run whose output shows no test ran, or matches the baseline's
output byte for byte with no test summary either detector recognizes,
is reported `inconclusive` (`no_tests_executed`, `zero_tests_ambiguous`)
instead of a verdict. A failing run whose output shows the build broke
(`go test` `[build failed]`, a `tsc` error, vitest unable to load a file)
is `build_failed`, also instead of `killed`; see "Mutants that do not
compile". The diagram shows that mutant step up to its verdict or
refusal.

```mermaid
flowchart TD
  AP["Write marker (-i inplace only),<br/>apply the mutant"] -->|"applied hash differs"| R11["apply_hash_mismatch"]
  AP --> MT["--pre and test on the mutant"]
  MT --> RS{"Restore verified<br/>by hash?"}
  RS -->|no| R12["restore_failed"]
  RS -->|"yes, but --pre failed"| R13["pre_failed"]
  RS -->|"yes, but --pre or the test<br/>passed the log limit"| R18["log_cap"]
  RS -->|yes| K{"Did the mutant run<br/>report an exit code?"}
  K -->|no| R14["timeout"]
  K -->|yes| Z{"Did any test run?<br/>(mutant output)"}
  Z -->|"no, or unreadable"| R15["no_tests_executed or<br/>zero_tests_ambiguous"]
  Z -->|yes| BF{"Failed because<br/>the build broke?<br/>(go, tsc, vitest output)"}
  BF -->|yes| R16["build_failed"]
  BF -->|no| V["killed or survived,<br/>expectation met or violated"]
```

A run that got past the lock ends in the same teardown after a verdict
and after every refusal from the stale-marker check on: the final
`--pre` rebuild under `-i inplace` (only when `--pre` was given, a
mutant was applied and its restore was verified), the worktree removal,
and the lock release. A run interrupted by `SIGINT`/`SIGTERM` skips
that rebuild. The CLI's signal handler restores the target, removes the
worktree, releases the lock and exits `130` or `143` with no output;
a library caller gets a `warnings` entry about the stale build instead
(see [--pre, --timeout and --env](#--pre---timeout-and---env) and
[Signals, locks and recovery](#signals-locks-and-recovery)). Otherwise
the exit code is `0` for a met expectation, `1` for a violated one, and `2` for
every refusal.

`--plan` runs the same setup, without the dry run, and the baseline
once. Each mutant's dry run, apply, test and restore then run per
mutant, and a mutant that does not apply is recorded `inconclusive`
without ending the plan. A plan reports `file_outside_root` as a
`usage_error`, where a single probe reports it `inconclusive`.

## Mutant forms (-r, -M/-w, -p)

```bash
agent-primitives probe --file src/foo.js -n 12 -r 'return false;' \
  -t 'npm test'
agent-primitives probe --file src/foo.js -n 12 -M 'n > 0' -w 'n >= 0' \
  -t 'npm test' -i inplace
agent-primitives probe --file src/foo.js -M 'n > 0' -w 'n >= 0' \
  -t 'npm test' -i inplace
agent-primitives probe -p mutant.patch -t 'npm test'
agent-primitives verify -c build,typecheck,lint,test
agent-primitives doctor
```

The `-M`/`-w` form may omit `-n` (the third command above): when the
`-M` text occurs on exactly one line of `--file`, that line is the only
one the run could mean, so the probe derives it and runs as if `-n
<that line>` had been given -- `mutant.line` carries the derived number
and a `warnings` entry says it was derived from the unique `-M`
occurrence. The text occurring on no line is a `usage_error` with
`reason: "match_not_found"`, and on several lines a `usage_error` with
`reason: "match_ambiguous"` listing the line numbers (the first 20, the
rest as a count) and asking for `-n`; both name the file and the text,
and both fire before the lock, the marker and any worktree exist, so
neither leaves anything behind. The search reads the `--file` the probe
would mutate (before any isolation copy), counts LINES not occurrences
(two hits on one line derive that line), and a `-M` text containing a
newline therefore matches no line at all. It reads only a file the run
could honestly mutate, checked by metadata before anything is opened:
the path is resolved exactly as the mutation resolves it, and the
search runs only when it lies within the containment root (or
`--allow-outside` is given and the run's effective isolation accepts it:
with `-i worktree` in a git work tree that flag pair is refused by
`worktree_allow_outside_unsupported`, so the derivation reads nothing and
that refusal answers, as with an explicit `-n`) and `statSync` reports a regular file of at most the 8&nbsp;MiB
`MATCH_DERIVATION_MAX_BYTES` cap (the same bound as `-p`'s
`PATCH_MAX_BYTES`). A resolved `--file` outside the root, a not-a-regular
file (a FIFO, a directory) and a missing file are never read -- the run
then answers exactly what the same run with an explicit `-n` answers
(`file_outside_root`, the not-a-regular-file refusal, `file_not_found`),
and a regular file that cannot be read (no read permission) gets the
answer of the same run with `-n` too;
a regular file over the cap is never read either, and instead refuses
as a `usage_error` (`reason: "line_required"`) naming the file and its
size and saying to pass `-n`, which reads the file anyway because the
mutation itself must. An empty `-M` text is never searched (every line
contains it, so the search would answer `match_ambiguous` for any
multi-line file): the existing `mutant_not_applicable` refusal
`-M/--match text must not be empty` answers, the same one an explicit
`-n` run gets. An explicit `-n` always wins: it never triggers the
search, and a `-M` text missing from the named line stays the existing
`mutant_not_applicable` refusal.

The `-p` form needs neither `--file` nor `-n`. `--file` is derived from
the single path the patch touches (resolved against the containment
root) when the patch touches exactly one. `-n` is not derived at all:
the reported `mutant.line` is the first line at which the patch's
applied result differs from the original, taken from the dry run itself,
so the line number and the `before` content quoted beside it always name
the same line -- whatever the diff's shape (leading context or none, a
removed `---`, an added `++`, a pure deletion, several hunks). Passing
`-n` alongside `-p` neither moves the mutation nor changes what is
reported; when it names a different line than the patch changes, both
numbers appear in a warning.

`mutant.line`/`before`/`after` (and the one-line
`mutation_probe.mutant` string built from them) only ever name that
FIRST changed line, even when the patch changes several: reading them
alone as the whole mutant is exactly the mistake to avoid, and for some
shapes they are actively misleading -- a pure one-line deletion or
insertion, or a one-hunk change removing or adding more than one line,
shifts every following line up or down by one, so the naive line-by-line
comparison finds its first disagreement on a line the patch never
touched at all. `mutant.diff` covers the rest, attached whenever the
applied change is anything other than exactly one hunk with exactly one
removed and one added line (the only shape `before`/`after` truly
cover, a like-for-like line replacement): `{ text, path, hunkCount,
removed, added, changedLineCount, truncated, hunkTruncated?,
bodyOmitted? }`, a `git diff --no-index --unified=0` body (every hunk's
header and its added/removed lines, no surrounding context) bounded to
100 lines / 3,000 characters, so the result stays one bounded JSON
object, while `hunkCount`, `removed`, `added` and `changedLineCount`
always report the true totals, uncut.

The bound cuts in this order, and says which of them happened:

- whole hunks are dropped from the end first, so the excerpt ends at a
  hunk boundary: `truncated: true`;
- the two `--- `/`+++ ` preamble lines go before any hunk content does,
  once no whole hunk fits beside them (they name only the comparison's
  own scratch copies);
- when the FIRST hunk alone still exceeds the bound, that hunk is cut
  inside itself, at a line boundary, keeping its `@@` header plus the
  whole body lines that fit: `hunkTruncated: true` beside
  `truncated: true`. The bound applies to every hunk, the first one
  included -- a one-hunk change of any size is bounded like any other;
- when not even the header fits, `text` is `""` and `bodyOmitted: true`
  says so, so an empty string is never delivered as if it were an
  excerpt.

`mutant.diff.path` names the WHOLE applied diff, written to the probe's
own log directory (`mutant-diff-<random>/mutant-diff.patch`) before any
bound ran and never bounded itself; it is in the mutant's own `logs`
too. Whatever either bound leaves out of `text`, that file has. If it
could not be written, `path` is absent and a warning names why.

`mutant.diff.text` is the SINGLE carrier of the excerpt: nothing else in
the result repeats it. `mutation_probe.mutant` names the totals
(`"... (first of 4 changed lines across 1 hunk; see mutant.diff
(truncated); full diff at mutant.diff.path)"`) and, when
`removed !== added` (a pure deletion, a pure
insertion, or a mixed edit), drops the `before -> after` pair rather than
present a false one -- unequal counts mean the two do not correspond to
each other one for one (see `MutantComputed.diff`'s own docblock on why
`before`/`after` can name an untouched neighbour in these shapes).
`mutation_probe.verified_applied_via` is a short, bounded descriptor
pointing at `mutant.diff`, never a second copy of the excerpt: `"git
diff --no-index of the before/after scratch copies: 3 hunks, 6 changed
lines (3 removed, 3 added); see mutant.diff (whole); full diff at
mutant.diff.path"`. Both descriptors end on the same clause, built from
the same field, so they can never make different claims about it: it
names which of the four states above the delivered excerpt is in, and
names `mutant.diff.path` as a field rather than pasting the path itself
(a path is unbounded, and a descriptor that grew with it would be the
excerpt paid for twice again). Both are absent for
`-r`/`-M`/`-w` (which only ever change the one line they are given) and
for an ordinary single-hunk, single-line-replacement patch, so every
such result -- and the identity fixture built from one -- stays
byte-identical. When the excerpt itself could not be computed (an
unreadable `git diff`, or its own output too large to read back in
full), `diff` is absent but a warning names why, rather than the gap
staying silent.

Carrying the excerpt once, rather than in both `mutant.diff.text` and
`verified_applied_via`, is what keeps a multi-hunk result from having to
fit inside `verify`/`probe`'s own default 8,000-character envelope
budget TWICE over. It is not, on its own, a guarantee that the excerpt
survives that budget unmodified: a `--plan` batch of several such
excerpts, or a caller-supplied `-m`/`--max-chars` below the default, can
still make the envelope's own generic string reduction cut `diff.text`
further than `computeAppliedDiffExcerpt`'s own bound already did (that
reduction has no notion of a hunk, and would otherwise cut mid-hunk with
no marker to say so, while `truncated` still read the pre-envelope
`false`). Both `probe` and `probe --plan` correct that after the fact:
once `buildEnvelope` has built the envelope, the CLI walks it (`mutant`
for a single probe, every `plan.results[].mutant` for a plan -- an
array, which the envelope's own `keepWhole` cannot protect a nested
value inside) WITH the pre-envelope result beside it, and compares each
delivered `diff.text` against the one the probe actually produced. Only
a text that differs is corrected, and it is corrected by rebuilding the
excerpt from the original under the same bound rule as above, within the
character budget the delivered text already occupied -- never by
repairing the cut string, and never on the strength of a trailing
omission marker alone (a legitimate excerpt can end in that literal, and
emptying it on that evidence is a false truncation of its own). The
delivered excerpt is therefore always a line-prefix of what the probe
produced, ending at a hunk boundary or, when even the first hunk did not
fit, at a line boundary inside it with `hunkTruncated: true`.
`hunkCount`/`removed`/`added`/`changedLineCount` never change: they were
fixed, to the true totals, before either bound ran, and neither does
`path`, whose file has the whole diff regardless.

Both descriptor strings are rebuilt from the corrected field, so
`mutation_probe.mutant` and `mutation_probe.verified_applied_via` state
the excerpt's delivered state rather than the state it had before the
envelope ran. A descriptor the envelope's own string cap had already cut
is re-capped rather than restored -- restoring it would put back the
characters the reduction removed to meet the bound -- so at a tight
enough `-m` a descriptor can end in the reduction's own omission marker,
carrying no claim about the excerpt at all; what it can never carry is a
stale one.

At a budget tight enough that the whole `diff` object cannot fit at all
(alongside everything else in the result), the generic reduction may
still drop it entirely (a dropped key, or a depth-pruned placeholder)
the same way it would any other oversized field. Nothing is put back
there either, but the descriptors stop pointing at a field that is not
in the result: they say the excerpt was omitted from this envelope and
point at `logs` instead -- the top-level `logs`, specifically: a
protected field the reduction never cuts, which carries the full,
unreduced result's own path whenever anything was cut at all. In
`probe --plan`, a plan entry's OWN `plan.results[i].logs` is a
different field and is capped like any other value on that entry; the
route to the full diff there is the top-level `result-full-<run-id>.json`
the top-level `logs` names instead.

Library callers composing their own envelope get the same correction:
`reconcileEnvelopeDiffTruncation(envelope, { mutant })` for a single
probe result, or `{ planResults }` for a plan's `results` array, both
exported from the package root alongside the `MutantDiffField` type.

When restating a plan's descriptors and excerpts pushes the WHOLE
envelope back over `-m`/`--max-chars` (the correction restores content
`buildEnvelope`'s own generic reduction had cut, which can grow the
result even though no excerpt is longer than it was delivered at), the
excerpts are shrunk again, one mutant at a time, LARGEST CURRENT EXCERPT
FIRST: each is binary-searched down to the largest size that still fits
the whole envelope before the next one is touched at all, rather than
spreading a uniform cut across every mutant in the plan or shrinking
them in whatever order `plan.results` happens to list them; two
excerpts of equal current length keep their `plan.results` order (the
sort is stable). A mutant
whose excerpt already fits is left alone for as long as the ones ahead
of it in size can absorb the deficit on their own; once there is
nothing left here to shrink and the envelope still exceeds `-m`, a
warning names the true final length, the same wording `buildEnvelope`'s
own overrun warning uses.

This re-measure runs even for a mutant whose `diff` was dropped entirely
(no excerpt left to shrink, so nothing is pushed into the shrink search
above): a dropped `diff` with no `path` rewrites its descriptors to the
longer "omitted from this envelope" clause, and that rewrite alone can
push the envelope back over `-m` with no target to shrink it back down.
The re-measure and overrun warning still run in that shape too, rather
than being skipped because there was nothing to shrink. This is
reachable for an envelope a library caller composes itself, or one
handed in from a prior, harsher reduction pass whose `mutant.diff` is
already gone while both descriptors are still pristine (`src/probe/mutant.ts`,
`rewriteProbeDescriptors`, its `wasIntact` check); a sweep of `probe`'s
own single-pass reduction across a range of `-m` values did not produce
this shape (see `test/mutant.test.ts`, the `reconcileEnvelopeDiffTruncation`
describe block's case-3 fixtures) -- do not read this paragraph as a
claim about `probe`/`probe --plan` CLI output.

The same overrun warning is kept honest on the SHRINK side too, not
only the grow side above: when a correction re-cuts an excerpt to a
hunk boundary and that lands shorter than `buildEnvelope`'s own generic
mid-hunk cut, an envelope that was already over `-m` before the
correction ran can end up smaller without the shrink search above ever
running (the shrunk result already sits at or under the envelope's
pre-correction size). A prior "could not be met" warning is still
reconciled against the envelope's TRUE final length in that shape: kept
and restated if the envelope is still over `-m`, or dropped once the
shrink brought it back within bound -- but only a warning about THIS
`-m`: a prior warning that names a DIFFERENT, harsher bound from an
earlier, stricter reduction pass is left untouched either way, since it
remains true regardless of what this correction's own `-m` is (at most
one "could not be met" warning is kept PER bound, not one overall).
Reachability is the same as the case-3 shape above -- a warning next to
a `diff.path`-bearing excerpt is not something `probe`'s own
single-pass reduction produces either (below its skeleton floor the
reduction drops `mutant`, and `diff` with it, before ever appending a
warning; at or above it, the reduction always fits `-m` on its own and
appends none), so this too is reachable only for a library caller's own
composed envelope, or one handed in from a prior, harsher reduction
pass. See the CHANGELOG for the measured shrink/grow numbers this
closes against.

Every git command the probe owns pins `-c maintenance.auto=false` and
`-c gc.auto=0`, so it cannot start background maintenance in the
repository or scratch worktree while the probe is running. The probe also
pins its own content-writing git commands with `-c core.autocrlf=false`,
`-c apply.whitespace=nowarn` and `-c apply.ignoreWhitespace=no`: the patch dry
run, the real patch apply, the worktree checkout, and the tracked-diff
apply. A machine's global `core.autocrlf` or `apply.whitespace` setting
therefore cannot rewrite content while the probe is checking, applying,
or syncing a mutation, and `apply.ignoreWhitespace` cannot let a patch
apply whose context differs from the file in its spacing. The
`mutant.diff` excerpt's own `git diff --no-index` read is pinned too (`-c
core.autocrlf=false -c diff.noprefix=false --no-color --no-ext-diff
--no-textconv --submodule=short --inter-hunk-context=0 --src-prefix=a/
--dst-prefix=b/ -O/dev/null -M -l0 --diff-algorithm=myers
--ignore-submodules=untracked --unified=0 --text`, with `GIT_DIFF_OPTS`
removed from git's environment), so neither a global `diff.external` nor
a `core.attributesFile`-assigned `diff.<driver>.textconv` can silently
swallow or fabricate it, a `-diff` or `binary` attribute cannot replace
it with "Binary files differ", `color.ui` and `color.diff` cannot colour
it, `diff.interHunkContext` cannot merge its hunks, `diff.mnemonicPrefix`
(or a `diff.srcPrefix`/`diff.dstPrefix`) cannot rename its headers,
`GIT_DIFF_OPTS` cannot add context lines, and a `diff.orderFile` naming a
missing file cannot fail it.

A patch touching two or more paths without an explicit `--file` is
`status: "usage_error"`, `reason: "patch_file_ambiguous"`, exit `2`,
naming the touched paths in a warning; pass `--file` naming the one to
mutate to resolve it (the extra-path refusal below then applies as it
always has). `-p, --patch` naming a path that cannot be used at all
(missing, not a regular file -- a directory, a FIFO, a socket --
unreadable permissions, or over the 8&nbsp;MiB `PATCH_MAX_BYTES` cap) is
`status: "usage_error"`, `reason: "patch_not_readable"`, exit `2`,
whether or not `--file`/`-n` were also given. A patch that changes no
content at all (a rename-only patch, say) has nothing for a mutation
probe to mutate: its derived `--file` is the rename's destination, which
does not exist yet, so it ends in `reason: "file_not_found"`.

Patch paths must be `a/`/`b/` prefixed and relative to the repository
root, as plain `git diff` produces, not relative to `-C` and not made
with `--no-prefix` or `--relative`. A patch made that way (from a
subdirectory with `git diff --relative`, say) records shorter paths; the
derivation above always resolves the derived `--file` against the
containment root, so such a patch ends in `reason: "file_not_found"`
(derived `--file`) or in the "patch touches paths other than --file"
refusal (explicit `--file`), and both messages carry a hint to
regenerate the patch from the repository root.

`file_required` and `line_required` are `reason` values a library
caller of `probe()` can see when it omits `--file`/`-n` for a form that
cannot derive them (for `line`, a `-M`/`-w` run with no `-M` text, or
one whose `--file` is over the derivation's size cap, counts as such a
form; a run the derivation declined for the file's shape -- outside
the root, not a regular file, missing, or a regular file that cannot
be read -- is not: it answers what the same run with an explicit `-n`
answers). The CLI never emits `file_required`,
since `requireFile` (see `cli.ts`) rejects that case before `probe()`
is even called; it can emit `line_required` only for those `-M`/`-w`
cases, and otherwise hands the library's `line_required`,
`match_not_found` and `match_ambiguous` refusals through unchanged
(exit `2`, the reason in `reason`, the detail in `warnings`).

## Isolation (-i worktree / -i inplace)

Every git call `probe` makes works on the repository it names itself. The
variables that select a repository (`GIT_DIR`, `GIT_WORK_TREE`,
`GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`,
`GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE`, `GIT_PREFIX`), the
ref-format variables and the pathspec switches are not passed to it;
`GIT_CONFIG_*` is.

The commands given with `--pre` and `-t` get the caller's environment
without the repository-selection variables above, the ref-format variables
(`GIT_REF_STORAGE_FORMAT`, `GIT_REFERENCE_BACKEND`) and
`GIT_QUARANTINE_PATH`, so git inside them looks for its repository from the
directory they run in; under `-i worktree`, that is in the isolation copy.
Every other variable is kept, among them the identity variables,
`GIT_ALLOW_PROTOCOL`, `GIT_CONFIG_*`, `GIT_CEILING_DIRECTORIES` and the
ssh, askpass, trace and pathspec variables. `--env` is applied afterwards
and wins, so it is the way to hand a dropped variable to these commands
(`--env GIT_DIR=<path>`). Under `-i worktree`, an `--env` value that names
a path under the repository root is refused (see below), so where the git
directory and index lie under that root, handing them over takes
`-i inplace`. The refusal covers only paths under the repository root. From
a linked worktree the git directory and index lie outside it: such a value
is accepted under `-i worktree`, and git in the command, which runs in the
copy, then reads and writes the real git directory or index that the value
names.

Inside a git hook this changes what those commands see. `git commit -a`
and `git commit <paths>` name a temporary index to their commit hook in
`GIT_INDEX_FILE`. The commands no longer get it, so git inside them reads
the repository's own index (under `-i worktree` the copy's, where nothing
is staged), and `git diff --cached` there does not list what is being
committed. `-i inplace --env GIT_INDEX_FILE="$GIT_INDEX_FILE"` in the hook
restores that. In a receive hook, git inside them no longer sees the objects
still in quarantine.

`verify` checks still inherit the caller's environment, these variables
included (see [verify.md](verify.md)). `worktree create --setup` and
`--smoke` run without the repository-selection, ref-format and pathspec
variables (see [worktree.md](worktree.md)).

`-i worktree` is the default: `--file` is mutated in a detached git
worktree, never in the working tree itself. Every git invocation this
mode makes (the worktree add, the tracked-diff capture and apply, the
untracked-file listing, and the worktree removal) runs through an argv
array with no shell involved, the same as `-p`'s patch path: a `--file`,
`--log-dir`, or `--link` value containing `$(...)` or a backtick reaches
`git` as one opaque argument, never as something a shell could expand.
The add that checks out the worktree and the apply that replays the
tracked diff also use the content-write pins above; the capture and
listing calls do not alter checkout content.

The tracked-diff capture is `git diff HEAD --binary --no-color
--no-ext-diff --no-textconv --submodule=short --inter-hunk-context=0
--src-prefix=a/ --dst-prefix=b/ -O/dev/null -M -l0
--diff-algorithm=myers --ignore-submodules=untracked --unified=3`, and the
file count beside it takes the same flags without `--unified=3`. So a colour
setting cannot turn the file into a patch that applies nothing,
`diff.external`, `diff.<driver>.command`, `diff.<driver>.textconv` and
`GIT_EXTERNAL_DIFF` are not started and cannot change what reaches the
copy, `diff.submodule=diff` does not start a second `git diff` inside a
submodule, `diff.noprefix`, `diff.mnemonicPrefix`, `diff.srcPrefix` and
`diff.dstPrefix` cannot move a change to another file, `diff.context`
cannot leave the patch without the context `git apply` needs, and a
`diff.orderFile` naming a missing file does not fail the call.
`diff.ignoreSubmodules` and `submodule.<name>.ignore` (the one in
`.gitmodules` included) do not leave a submodule's change out. Settings
that decide how git compares the working tree with the index, such as
`core.autocrlf`, `core.eol` and `core.fileMode`, are not pinned here.
`GIT_DIFF_OPTS`, which would win over `--unified=3`, is removed from the
environment of these calls. `-O/dev/null` is not verified on Windows.
These calls also carry `-c core.fsmonitor=false`, which the
checkout that `git worktree add` runs inherits, so a program named in
`core.fsmonitor` is not started by them. A clean filter configured for
the repository (`filter.<driver>.clean`) runs when git compares the
working tree for this capture, so the copy can receive the filtered
content; `probe` does not switch it off.

`-i worktree` mutates a throwaway copy, but the `-t`/`--test`,
`--pre`, and every `--env NAME=VALUE` value you supply run wherever
THEIR OWN cwd/args/environment point them: nothing about the isolation
copy touches any of the three. An absolute path named in any of them
under the real repository root (a `cd <abs>` back into the checkout,
an absolute file/dir argument under it, or an `--env` value carrying
it) never runs against the isolated copy at all, so the run exercises
the unmutated real tree while the mutant sits untested in a copy
nobody ran anything against, and reports `killed`/`survived` for
whichever verdict the REAL tree happened to produce, whatever the
mutant actually did. `probe` refuses this outright (`reason:
"test_command_escapes_isolation"`, a `usage_error`) rather than warn.
What it refuses is precisely this: a channel that SPELLS THE
REPOSITORY ROOT OUT LITERALLY, IN A FORM THE SCAN MODELS. That is a
text scan, not a shell parse,
so it does not depend on tokenising the command: an absolute path
under the root contains the root spelled out whatever quoting,
escaping, `=`-form or wrapper surrounds it (a plain `cd /abs/...`, a
single- or double-quoted path containing whitespace, a
backslash-escaped space, the value half of a `--key=/abs` token, or
the whole command wrapped in `sh -c "..."`), and separator noise
inside the path (`<root>//pkg`, `<root>/./pkg`, a backslash-escaped
separator `<parent>\/<base>/pkg`, which the shell reads as a plain
`/`, and a line continuation `<parent>\`+newline+`/<base>/pkg`, which
the shell deletes) is tolerated because it names the same directory. A
path outside the root never spells the root, so this scan never flags
a path outside the root (a leading `cd` out of the tree is the separate
rule described after the residual list below). It is not a proof that a command stays inside
the copy: a command that reaches the root WITHOUT spelling it
literally is a residual, and the residuals known today are listed at
the end of this section. The root is matched under two spellings (its
own, as resolved, and its realpath, so a repository root itself
reached through a symlink still refuses under either spelling), each
also with every space backslash-escaped, and three further rules shape
the match:

- A match is a mention of the root unless the text CONTINUES THE PATH WORD
  with a further name character there; a boundary is required only at the
  END of the match, not at its START, so a longer path that merely
  CONTAINS the root's spelling somewhere inside it
  (`/mnt/backup<root>/pkg`, a bind mount or backup mirror at
  `/mnt/host<root>/...`) is refused too, with the reported region starting
  at the root's own spelling rather than at the start of the longer path.
  The rule enumerates what continues a path word, not what terminates one,
  and it takes that alphabet from POSIX shell word lexing, since the
  scanned string is what `sh -c` is handed. A path word is continued by a
  portable filename character (`A-Z a-z 0-9 . _ -`) or any non-ASCII
  character, which makes the match a DIFFERENT path's prefix and not a
  mention; by `/`, a further component, which leaves it a mention
  (`<root>/pkg`); by `\` plus any character other than `/`, a newline, or
  an ANSI-C numeric-escape starter (see below), an escaped character
  inside the same word, which again is not a mention; and by `\` plus a
  newline plus a continuation, since the shell deletes that pair before it
  lexes the word, so what follows the pair decides. A `\` before a `/` is
  a separator, not an escaped character, so `<root>\/pkg` is a mention. A
  `\` before `x`, `u`, `U`, or an octal digit (`0`-`7`) is ALSO a boundary
  rather than an in-word escape: bash/dash's `$'...'` (ANSI-C) quoting
  decodes `\xHH`, `\uHHHH`/`\UHHHHHHHH` (hex) and `\NNN` (one to three
  octal digits) by numeric value, and `/` (0x2f) is reachable through any
  of the three (`\x2f`, `/`, `\057`), so `$'<root>\x2fpkg'` reaches
  `<root>/pkg` exactly as `$'<root>/pkg'` itself does; this over-refuses a
  spelling like `$'<root>\x71pkg'` (`\x71` decodes to `q`, a sibling), the
  same trade the rest of this rule already makes, and the scan does not
  decode the escape to compute a deeper reported region -- it stops right
  before the `\`. This WIDE rule is what matches the root's own spelling;
  matching the `--log-dir` spelling for the exclusion below uses its OWN,
  narrower rule throughout -- not only at the ANSI-C sub-rule -- since
  ending the `--log-dir` match validates an EXCLUSION rather than a
  refusal: only a path separator and the shell's own word separators end
  it there, nothing wider. The exclusion bullet below has the full
  enumeration and what it costs. Everything else ends the word
  and therefore marks a boundary: the end of the string, whitespace,
  either quote, every POSIX operator character (`|`, `&`, `;`, `<`, `>`,
  `(`, `)` and a backtick), `$`, and punctuation such as `,`, `=`, `:`,
  `#`, `!`, `*`, `?`, `{`, `}`, `[`, `]` and `~`. So a sibling directory
  whose name merely starts with the root (`<root>2`, `<root>-backup`,
  `<root>\ backup`, where the backslash escapes a space belonging to the
  sibling's own name, or `<root>\`+newline+`-backup`) is not a mention and
  is not refused, while `cd <root>>/dev/null`, `cd <root><&-` and a
  backtick closing right after the root all name the root itself and are.
  Enumerating the continuations is what makes this total: a character
  nobody thought of ends the word, so an unforeseen spelling over-refuses
  (with a named remedy) instead of silently reaching the real tree, at the
  cost of a false refusal for a sibling named with a character outside the
  portable set (`<root>~`, the likeliest real hit -- an editor's own
  backup-directory convention -- and `<root>@2`). The scan also reads raw
  text rather than shell semantics, so a mention sitting in a here-doc
  body, or anywhere else the root's spelling occurs as DATA rather than as
  a path the shell would actually resolve, is refused the same way, and so
  is a single-quoted `'<root>\`+newline+`/pkg'`, where the shell does NOT
  delete the `\`+newline pair (single quotes suspend backslash processing
  entirely) even though this scan's separator pattern tolerates one there.
  The `\` rules come from the shell, and an `--env` VALUE is not
  shell-processed, so the same widening over-refuses an env value naming a
  directory whose own name carries a literal backslash (`<root>\/pkg` read
  as a path rather than as a separator) by design; its two remedies below
  apply to it unchanged.
- On a filesystem that resolves a differently-cased spelling to the
  same directory, both sides are compared CASE-FOLDED, so
  `cd '/PRIVATE/TMP/MY REPO/PKG'` is refused exactly as the
  exactly-cased spelling is. Whether the filesystem does that is
  measured, not assumed: the root is stat'ed again under the
  case-flipped spelling of its own absolute path and the two are
  compared by device and inode (macOS's default APFS volume and
  Windows answer yes; a case-sensitive volume answers no, and so does
  any stat error). On a case-sensitive filesystem the match stays
  exact, since a miscased spelling there names a different path.
- A match that resolves under this run's own `--log-dir` is EXCLUDED
  rather than refused: that is the one case an absolute path under the
  repository root legitimately names the isolation copy itself
  (`--log-dir` pointed inside the repository puts the copy at
  `<log-dir subpath>/wt-<uuid>/wt`, still under the repository root).
  The exclusion applies only when `--log-dir` is STRICTLY under the
  repository root, and only to a mention that itself ends at a path
  boundary: with `--log-dir` at the repository root (or above it) the
  exclusion would erase every mention of the root and pass an escape
  as plain as `cd '<root>/pkg'`, and a `--log-dir` of `<root>/logs`
  must not swallow the unrelated `<root>/logsrc/x.js`. That boundary is
  decided by its OWN rule, narrower than the root's wide one throughout
  -- not only at the ANSI-C sub-rule -- since ending the `--log-dir`
  match validates an EXCLUSION rather than a refusal, and the exclusion
  exists for exactly one shape: the isolation copy at `<log-dir>/wt-
  <uuid>/wt`, which always continues with a FURTHER path component.
  Only FOUR terminators end the `--log-dir` match: `/`; a
  backslash-escaped `/`; a backslash-newline pair followed by one of
  those two; or the end of the text. This is deliberately not a claim
  about where a shell word terminates -- an earlier rule accepted the
  shell's own separator set (space, tab, newline, `|`, `&`, `;`, `<`,
  `>`, `(`, `)`) on that theory, but every one of those characters is
  also a legal filename character once quoted: a sibling directory
  named `<root>/l 2`, `<root>/l&2`, `<root>/l(2` or `<root>/l;2` reads
  as a single shell word once quoted (`"<root>/l 2/y.js"`), so treating
  any of those characters as ending the `--log-dir` match excluded the
  sibling -- and the root mention underneath it -- along with the log
  dir itself: `-l <root>/l` beside a test command naming `node
  "<root>/l 2/y.js"` used to run against the real tree unrefused. No
  enumerable set of "hard" word enders closes this, since a quote makes
  every shell separator character a legal filename character somewhere;
  restricting the accepted terminators to a spelling that is never
  itself a filename character sidesteps the problem instead. Every
  other character rejects the match instead, protecting the exclusion
  with the same over-refusal trade the root's own wide rule makes: a
  bare `--log-dir` mention followed by anything other than one of the
  four terminators above -- a space, an operator, a quote (bare or
  around a continuing sibling name), or any other character -- no
  longer excludes the region, so the root mention underneath it is
  refused instead, the same as it would be without a `--log-dir` naming
  that spot at all. With `--log-dir` at or above the root, an absolute
  mention under the root is refused like any other, with the same
  fixes.

The refusal message names the offending channel(s) (the test command,
`--pre`, or `--env NAME`), the matched REGION as that channel spells
it (the root spelling plus the path text that follows it, e.g.
`<root>/pkg`, rather than the bare root, which would read as if the
command had named the root itself), and the fix FOR THAT CHANNEL. For
the test command and `--pre`: run the command as a relative invocation
resolved inside the copy, or pass `--isolation inplace` (exempt from
this check entirely, since the real tree IS the intended target
there). For an `--env` value, which is not a command and cannot be
"run relatively": pass the value as a path relative to the package
directory, which resolves inside the copy because both `--pre` and the
test command run with the copy's package directory as their cwd, or
pass `--isolation inplace`. An absolute path to a runner binary under
the root (e.g. `node <repo>/tools/runner.js`, or an absolute
`node_modules/.bin` entry) is refused for the same reason and by the
same message; the fix there is the same relative-invocation form, or
`--link` naming the binary's own directory so the isolation copy
carries it too.

The check cannot tell a path that pulls the run back into the real
tree apart from a path under the root that would have been harmless,
so a legitimate cache or output directory named absolutely (`--env
CACHE_DIR=<root>/.cache`, or the same path inside `-t`) is refused
too, and takes those same two fixes: name it relative to the package
directory, or pass `--isolation inplace`. That is the deliberate
trade, in both directions: a false refusal names itself and has a
remedy, whereas the verdict this check prevents is a silent
`survived` for a mutant the tests would have killed.

The residuals known today follow directly from a rule that matches the
root's two spellings as text, in the forms the scan models. Read the
list as open: it names the shapes this rule is known not to catch, and
is not a proof that no other shape reaches the real tree. A path reached
only through a shell variable this tool does not own (`cd "$REPO" &&
...`), or through a command substitution whose own text does not spell
the root out (`$(git rev-parse --show-toplevel)`, `$(cat .repo-path)`),
is invisible, since neither ever spells the root literally in the
scanned string. A substitution that DOES spell it is not a residual:
backticks included, it is refused like any other literal spelling, since
the backtick or `)` closing it ends the path word. `~` expansion is the
invisible shape again (`cd ~/git/repo && ...` reaches the root without
the scanned string ever containing it), as is any other expansion the
shell performs at run time. A RELATIVE path that walks out of the
isolation copy via `..` (e.g. `cd ../../real-checkout && ...`) is not
inspected either, since it never names the root as an absolute path at
all -- and neither is an ABSOLUTE path that walks back into the root
through `..` (`cd /abs/x/../my repo && ...`): the scan does not
normalise a path, it matches a spelling, so a `..` segment (unlike a
`//` or a `/.`, which name the same directory) makes the spelling a
different one. A spelling BROKEN UP FROM THE INSIDE by quoting or
backslash escaping is not matched either: `cd /x/re"p"o/pkg` and `cd
/x/re\po/pkg` both reach `/x/repo/pkg`, because the shell strips the
quotes and the backslash before it ever opens the path, but the scan
does not model what the shell decodes there, and this scan sees only the
raw string. An ANSI-C (`$'...'`) escape that decodes a root CHARACTER
rather than the separator, or a `\c`-style control escape (which cannot
decode to a separator either), is the same shape: `$'/x/re\x70o/pkg'`
(`\x70` decodes to `p`) reaches `/x/repo/pkg` exactly as the unescaped
spelling does, but the literal text `/x/re\x70o/pkg` never contains
`/x/repo` contiguously, so the scan does not match it at all (measured:
`probe` reports `survived` against this spelling, never a refusal). The
`$'...'` family is a residual for a root CHARACTER this way, and ALSO
for a separator escape sitting INSIDE the root's own spelling rather
than at its end: `$'<parent>\x2f<base>/pkg'`, where `<parent>/<base>` is
the root, decodes its interior `\x2f` to the separator between them, but
the boundary rule that widens for an ANSI-C starter only ever fires at
the END of an already-matched spelling, never while a match is still
forming, so this is a residual the same way. Only a separator escape AT
OR AFTER the end of the root's own spelling (`\xHH`,
`\uHHHH`/`\UHHHHHHHH`, `\NNN` decoding to `/`) is covered (see the
boundary bullet above). The `--log-dir` exclusion's own remaining
residual is the general over-refusal the exclusion bullet above names:
a bare `--log-dir` mention followed by anything other than the four
accepted terminators (`/`, a backslash-escaped `/`, a
backslash-newline pair followed by one of those, or the end of the
text) is refused rather than excluded, even where the shell would in
fact still reach the isolation copy through it. Practical shapes this
covers: a `--log-dir` mention immediately followed by a shell operator
with legitimate isolation traffic after it (`cd <log-dir> && node
t.js`); any line ending directly after the mention (LF or CRLF); a
mention immediately followed by a comment marker
(`<log-dir>#note`); and a mention used as an unquoted `PATH` segment
(`PATH=<log-dir>:/usr/bin`). (Every sibling shape this closes is
folded into that one general rule now: a sibling of the log dir whose
name continued its spelling with a filename-legal word terminator such
as `@`, `~`, `,`, `=`, `{`, `?`, a non-ASCII whitespace code point, a
quote, or the shell's own separator set (space, tab, newline, `|`,
`&`, `;`, `<`, `>`, `(`, `)`) -- including a sibling reached only once
that separator sits inside a quoted word, `"<log-dir> 2/y.js"` -- used
to reach the real tree EXCLUDED rather than refused; the exclusion's
own boundary rule, described in the bullet above, no longer treats any
character other than the four terminators as ending its match, so
every one of those shapes is refused now, the same as the ANSI-C-
junction and bare-quoted-mention cases named in earlier revisions of
this residual.)
Separator noise, an escaped separator and a line
continuation are the exceptions the rule does tolerate; an escape or a
quote INSIDE a path component is not. A spelling that differs from the
root's only in unicode normalisation (a decomposed form of a composed
root, or the reverse, which macOS in particular may resolve to the same
directory) is not matched for the same reason. A wrapper script that
itself runs `cd` using a path not spelled out in the scanned string is
shell-level indirection like the first group; a path reaching the root
only through a THIRD, unrelated symlink alias (one that is neither the
root's own as-given spelling nor its realpath) is not recognized, since
the rule matches spellings, not filesystem identity; and a repository
root containing a character neither spelling represents (e.g. a literal
quote inside the path) falls outside what the two spellings cover. Each
of these reaches the real tree with `-i worktree` and is NOT refused, so
a run whose command is built that way still needs `-i inplace` (or a
relative command) to be trustworthy.

A second, separate rule shares the reason `test_command_escapes_isolation`
and runs under BOTH isolation modes: a test command that BEGINS by `cd`-ing
into a directory outside the tree the run mutates. Such a run tests a copy
the mutant never reaches while the mutant sits in the tree the run opened,
so every mutant would read `survived`. The rule looks at the first word of
the command only, no other shell parsing: when it is `cd` and the one word
after it (read as a plain path, its own quotes and backslash escapes
removed the way the shell removes them) names an EXISTING DIRECTORY that,
placed physically (symlinks resolved, a `..` applied where the components
before it point, the filesystem's own case on a case-insensitive volume),
lies outside the containment root, the run is refused before the lock or
any baseline (`usage_error`, exit `2`), naming the channel, the target as
spelled and where it resolves. It judges the `-t` command, a plan's
top-level `test`, and each `plan.mutants[n].test`. A `cd` into a
subdirectory of the root (or the root itself) is unaffected. Carve-outs:
`--pre` is never read by this rule (it runs in its own invocation, so its
`cd` cannot move the test command's cwd), and `--allow-outside` skips it
like the other containment checks, with the run then reporting `survived`
against the unmutated copy. The fix is to keep the `cd` inside the tree, or
to pass the directory as `--cwd`, which moves the root and the mutation
together.

Residuals, in the same open-list spirit as above: a bare `cd`, `cd -`, a
`~` target (never expanded), a `$` or backtick expansion, a word with a
quote spliced into it, an unterminated quote, a `cd` that is not the
command's first word, a target that is not an existing directory (its
`cd` fails and the baseline goes red instead), the option forms `cd -P
<dir>`, `cd -L <dir>` and `cd -- <dir>`, and a subshell `(cd <dir> &&
...)` are not read and are not refused.

`-i worktree` needs git 2.35 or newer: the sync relies on `git apply
--allow-empty`, which an older git rejects, so the run ends in
`inconclusive`/`worktree_sync_failed`, never a verdict (`-i inplace` has
no such floor). From git 2.36 on, the worktree listing behind the
removal, the leftover recovery, and `doctor` runs as `git worktree list
--porcelain -z`; on an older git it falls back to the newline-separated
`--porcelain` form, and a worktree path containing a newline is then
reported as unparseable rather than misread. `git worktree remove`
itself dates from git 2.17 and `git worktree list --porcelain` from
2.7; 2.20 is the oldest release the fallback listing, the removal, the
leftover recovery, and `doctor`'s report were checked against.
`agent-primitives doctor` reports the installed git against both floors
(see its `git-version` check).

Each run gets its own scratch subdirectory under `--log-dir`
(`<log-dir>/wt-<random>/`), never a fixed name reused across separate
invocations that happen to share `--log-dir`: a fixed name plus a
previous run's leftover content is exactly how a stale diff would get
replayed into a fresh, clean-tree worktree. Before the mutation runs,
the worktree is synced to look like the actual working tree, not just
`HEAD`: uncommitted tracked modifications are captured with `git diff
HEAD --binary --output=<scratch file>` (written by `git` directly to
that file, never through this process's own output capture, so a
binary hunk's bytes are never at risk of UTF-8 decoding) and replayed
with `git -C <worktree> apply --allow-empty` (run unconditionally, even
against an empty diff, so a clean tree exercises the same steps as a
dirty one); the file count in `isolation.syncedTrackedFiles` comes from
a separate `git diff HEAD --numstat -z`, never from scanning the diff's
own text.

Left at its default, `--log-dir` places this scratch subdirectory (and
so the `-i worktree` copy itself) under the OS temp directory. A test
whose own precondition is that its cwd sits OUTSIDE the OS temp
directory -- for instance, one proving that a temp-directory exemption
elsewhere does not silently swallow the non-exempt case too -- cannot
rely on that precondition once it runs inside the copy; pointing
`--log-dir` at a directory outside the OS temp directory avoids it.

Everything a probe writes under `--log-dir` (the exec logs, the applied
diff and its scratch copies, the Python bytecode cache, the `-i worktree`
run directory, and the backup copy of the target that `-i inplace` takes
before it mutates the file) is private to the invoking user: directories
the tool creates are `0700`, files are `0600`, so a backup of a
secrets file is not readable by other users. An existing file that is
appended to keeps its mode. The default `--log-dir` is refused, with an
error naming `-l`, when `<tmpdir>/agent-primitives-<uid>` or the run directory
exists and is a symbolic link, is owned by another user or is group- or
world-writable; a directory given with `-l` that already exists is used
as it is, never `chmod`-ed. The levels the tool creates are made one at a
time and each is checked (owner, mode, not a link) before the next goes
inside it; a level that someone else made in between is refused, and all
levels are checked once more when the path is complete.

Every untracked, non-ignored path (`git ls-files --others
--exclude-standard`) is synced by its own type: a regular file is
copied; a symlink (including a dangling one) is recreated as a symlink
pointing at the same target, never followed; a directory that is itself
a git repository is skipped, named in a warning, rather than pulling in
an unrelated checkout. Every listed entry's ancestor directories below
the source root are checked for a `.git` entry too: a dangling `.git`
symlink remains a boundary even when Git lists the files beneath it
individually. Presence, not target reachability, defines that boundary.
Any other entry is skipped, named in a warning
of its own. A path inside `--log-dir` itself (this probe's own scratch
space, including the worktree just created) is never treated as a
source to sync; that is decided by where the entry itself sits, so an
untracked symlink that merely points into `--log-dir` is recreated
like any other symlink. The copy therefore carries the SAME symlink the
source tree does: an absolute target, or a relative one resolving out
of the copy through `..`, still reaches the real tree, so a `--pre`/`-t`
writing through it is not isolated for that path; after the complete
untracked sync the copy rechecks every recreated symlink, so every hop
of an escaping chain is warned. That is a warning and stays one, not a
refusal: the warning names the symlink and where it resolves (`untracked
symlink <path> resolves to <target>, outside the isolation copy`), or,
for a chain that cannot be placed, why (`untracked symlink <path> could
not be resolved (<cause>)`, the cause being `link loop`, `.. after an
unplaced component` or `proc magic link`), and the run goes on. The
boundary: probe's own mutant write and the directory `--pre` and the
test command run in never go through such a link; only `--pre` or the
test command itself can. That holds for a `--file` or a cwd that is
spelled through the link too (and through a tracked symlink alike): the
mutant is written, and the commands run, at the place the physical
target or cwd has in the copy, not where the link leads (see "the copy's
root" below). `isolation.syncedUntrackedFiles` counts the
`ls-files` entries this sync acted on, not the number of files that
ended up on disk -- entries excluded by the scratch or ancestor-boundary
filter do not count; an entry skipped by its own type still counts as one. A gitignored
`--file` is therefore never synced either way (not tracked, and
excluded by `--exclude-standard`); probing one under `-i worktree`
fails fast with `reason: "target_not_synced"` rather than a raw file-not-
found further into the run. `--allow-outside` is rejected outright as a
usage error (`reason: "worktree_allow_outside_unsupported"`) when
combined with `-i worktree`: its placement is relative to the
containment root, which has no meaning once re-based onto a worktree
copy. Submodule contents are not synced by any of the above; a
submodule directory is tracked as a gitlink, not walked into.

### Linked directories

Every `node_modules` directory or directory symlink (e.g. a hoisted or
workspace-linked install) found in the source tree up to 3 levels deep
(never one nested inside another `node_modules`) is a candidate for
being symlinked into the worktree at the same relative path. A composer
project gets the same treatment: wherever a `composer.json` sits, at the
same depth (the repository root included), its `vendor-dir` and
`bin-dir` -- read from `composer.json`'s own `config` object, defaulting
to `vendor` and `vendor/bin` the way composer itself does -- are
candidates too, provided each already exists as a directory on disk (one
that does not exist yet, the common case before `composer install` has
run, is not a candidate at all, and is not reported either). Neither the
node_modules nor the composer walk descends into what it just matched
anywhere in the walk, not only inside the directory a `composer.json`
itself sits in, so a vendored package's own nested
`node_modules`/`composer.json`, however many directories below a matched
`vendor-dir`, is never found a second time. All of that, plus every
`--link` extra, a `--plan` file's own `link`, and the repository
defaults file's `link` (see below, and "Non-JS repositories"), is merged
and deduplicated into one candidate list, and everything the link policy
below accepts is symlinked into the worktree at the same relative path,
so installed dependencies and tool caches are shared rather than
reinstalled per probe. `--pre`/`-t` run with their cwd mapped onto the
worktree at the offset the physical `--cwd` has from the physical
containment root (symlinks in either spelling resolved first). Any
non-zero exit while syncing, or a genuine filesystem failure while
copying/linking, is `status: "inconclusive"`,
`reason: "worktree_sync_failed"`, exit `2`, never a verdict.

The link policy decides about every candidate, from every source, BEFORE
any link is created, and every refusal is a warning in the envelope,
never a silent drop, with one exception: the refusal of a directory
repository content named because it resolves outside the root (a
composer `vendor-dir` that is a symlink out of the repository) is not
reported as a warning when another candidate of the same round for the
same destination was accepted -- met on either key: the copy's own
spelling of it, or (for a gitignored destination the copy carries under
no spelling, where two case variants of one source-tree entry would
elsewhere stay two strings) the source tree's own name of the entry --
such as the operator's `--link`, the worktree link manifest or an
outside plan's `link` list for that path. The source-tree spelling match
assumes the copy and the source tree are on volumes with the same case
rules, and nothing verifies that assumption. The destination is planned to
be linked (a later syscall-time refusal is reported on its own), so the
warning would contradict `isolation.linked`. Such a superseded refusal is
not dropped either: it appears, with the very text it would have carried,
in the `isolation.supersededRefusals` array (`string[]`, present only
when non-empty), next to the `isolation.linked` entry that overrides
it. Every other refusal keeps its
warning: a tracked destination or target describes a hazard of the
destination or its target that a second candidate does not remove, and
the "already covered" note reports a duplicate that was left out. Each
link is a delete followed by a symlink-create
at a path inside the copy, and both of those resolve symlinks in the
path they are given: a link created at the copy's own root, over a
directory this run writes into, or underneath a link the same step
already created does not replace something inside the copy at all -- it
reaches straight back into the real source tree, which is why the
decision comes first rather than as a check afterwards. Four rules
decided up front, plus an invariant enforced at each syscall, plus a
postcondition once the links exist.

The four rules, in this order:

1. Where a candidate SITS decides whether it is inside the repository,
   never where it points. A `node_modules` that is itself a symlink to a
   directory outside the repository (a checkout provisioned by
   symlinking a sibling checkout's install) sits inside the repository
   and is linked, and the copy gets the same symlink the real tree has;
   a candidate whose own parent chain leaves the root (a `vendor-dir` of
   `../../elsewhere`) is skipped, and so is a candidate whose target
   cannot be placed physically (a `node_modules` symlink whose own mode
   is 000, `EACCES`), with the warning `skipped linking <dir>: its target
   cannot be resolved (EACCES)`; no rule below can be applied to a target
   whose location is unknown. The parent chain is resolved through
   realpath on both sides of the comparison, so a repository reached
   through a symlinked ancestor (macOS's `/tmp` -> `/private/tmp` is the
   common case) links exactly the same as one reached directly. A
   directory named by repository CONTENT must additionally RESOLVE
   inside the root: a gitignored `esc -> ..` that a `composer.json`
   points its `vendor-dir` at sits inside the repository and leaves it,
   and repository content gets no such latitude. The latitude this rule
   does grant belongs to a candidate the walk found on disk, which
   names no path at all, and it is latitude for a target pointing AWAY
   from the root, or at an UNTRACKED directory inside it, and no
   further: a candidate of ANY source that resolves TO the root, or to
   a directory containing it (`esc -> .`, `node_modules -> .`), is
   skipped here, and one that resolves to TRACKED source inside the
   root (a gitignored or a committed `node_modules -> src`) is skipped
   by rule 3 below. Linking any of them would hand the copy the
   operator's own source under that name, and every write through it
   would land in the real tree. Both halves of that -- IS the root, CONTAINS the
   root -- are decided by filesystem identity (inode and device), not by
   comparing the two resolved path strings: `realpath` resolves symlinks
   and normalises neither case nor Unicode form, so a `node_modules ->
   ../REPO` for a directory really named `repo`, an absolute target
   spelling an ANCESTOR segment in another case, and an NFD target for
   an NFC directory name each resolve to the root while spelling a path
   outside it. The root's own ancestors are walked up to the filesystem
   root and compared the same way, so an alias of a grandparent is seen
   as readily as one of the parent. An explicit operator `--link` follows
   this LOCATION rule too: its named directory must sit inside the root,
   while its target is then judged by the shared policy (so an in-repo
   `node_modules` symlink to a sibling checkout's install works exactly as
   auto-discovery does). A `--plan` file's `link` or defaults-file `link`
   whose value resolves outside the root never reaches this rule: it refuses
   the whole run up front (`reason: "file_outside_root"`), before the policy
   sees any candidate, since a
   path an invocation explicitly asked for and cannot have is a usage
   error rather than something to skip past. Only an auto-discovered
   candidate is skipped with a warning and the run carried on. The one
   exception is a `--plan` file that itself lies outside the containment
   root: it is not content of the repository being probed, so its `link`
   is judged exactly like `--link` (see "Where a plan file lives" under
   `--plan` below). The other is a link `worktree create` recorded for the
   linked worktree being probed (see "Links recorded by `worktree create`"
   below). The defaults file, stored inside the repository, always
   sits at the root and has no such exception.
2. The copy's own root is never linked, and neither is any directory
   that CONTAINS the cwd `--pre`/`-t` will run in or the directory a
   mutant is written into: those have to stay real directories of the
   copy's, or this run's own writes land in the source tree. A
   `composer.json` carrying `"bin-dir": "."`, or a defaults file naming
   the directory under test, is exactly this shape.
3. What git tracks is never shared, asked in two places. A directory
   named by repository CONTENT -- a composer `config` value, the `link` of
   a `--plan` file stored inside the repository, the `link` of the
   defaults file stored inside the repository -- is linked
   only when git does not track that DESTINATION; and no candidate but
   an operator's own `--link`, the auto-discovered ones included, is
   linked when git tracks what it POINTS AT, whatever name it sits
   under -- including a target inside a nested repository's own
   boundary (a submodule, or a nested plain checkout), which the outer
   index lists nowhere but a `--pre`/`-t` would still write straight
   into. These inputs exist for gitignored runtime output (`vendor/`, an
   install directory, a tool cache); a tracked directory is source, and
   source is copied into
   the isolation copy, never shared with the tree being isolated from.
   The destination question is asked about the copy's own spelling of
   the whole path (see below), so a value naming a tracked directory
   under any spelling is refused with a warning naming the file and the
   entry. The target question is the one the auto-discovery walk needs:
   a `node_modules` symlinked at `src`, gitignored or committed, and a
   `node_modules` git tracks as a directory of its own both sit under a
   name the rules above have nothing to say about, while linking either
   hands the copy the operator's real source. It is asked only about a
   target INSIDE the root (one outside it is the latitude rule 1 grants,
   and an untracked one inside it -- a hoisted monorepo install, a
   shared cache -- is exactly what these links exist for), and both the
   containment and the spelling of that target are decided by filesystem
   identity rather than by relativizing two `realpath` strings: a
   `node_modules -> ../REPO/src` for a directory really named `repo`
   resolves INTO the root while spelling a path outside it, and a target
   really named `SRC` is the tracked `src` the repository carries, which
   git's case-sensitive index would otherwise report as untracked. A
   refusal names the target and that git tracks it. A target overlapping
   the repository's own Git administrative or common directory is refused
   outright for every candidate, including an operator's own `--link`,
   whatever either question above would otherwise answer. Both directories
   are resolved through Git, so a linked worktree's `.git` file protects
   its real administrative directory and the main checkout's shared
   metadata too. Overlap is symmetric and uses filesystem identity: the
   target may neither sit inside a metadata directory nor contain one.
   This also refuses a link from a linked worktree to its main checkout,
   whose `.git` would otherwise become writable through that link.
   `.git` is not itself a
   tracked path (git's own index never lists it) and it is not a nested
   repository's boundary either (that check looks for a `.git` entry
   BELOW the target, which a plain `.git` directory does not have), so
   an auto-discovered `node_modules -> .git` reaches neither question
   with a reason to refuse it; the refusal names the target and that it
   sits at or under, or contains, the repository's own Git metadata.
   A target sitting inside a
   nested repository's own boundary -- a submodule's root, or a nested
   plain checkout's -- is refused the same way even though the OUTER
   index never lists its content, only the submodule's own gitlink (the
   boundary is the same one an untracked nested repository is skipped at
   during the untracked-file sync, walked from the root down to the
   target, reporting the outermost boundary crossed); that refusal names
   the target and the nested repository's own path, and asks nothing of
   the nested repository's own index -- sitting inside the boundary is
   enough. A listing that cannot run leaves every such destination or
   target treated as tracked, and either refusal says the listing could
   not check rather than claiming git answered.
   `--link`, typed by the person running the probe, keeps its latitude
   for the tracked destination and target halves; the live repository's
   administrative and common directories and the copy's own `.git`
   metadata remain non-linkable.
   Rules 1, 2 and 4 apply to it the same as to
   everything else. That latitude has a price worth naming: a `--link`
   that names a tracked directory, or points at one, SHARES it with the
   source tree, so a `--pre` or a `-t` that writes there writes into the
   operator's own tracked files, and the isolation copy is no longer
   isolated for that subtree. Rule 2 still refuses it whenever the run's
   own cwd or the file a mutant is written into sits inside it, which is
   the case that would corrupt this run's own measurement; everything
   else is the operator's call. Whichever half is asked, one `git
   ls-files` listing answers both for the whole run, and a listing that
   cannot run leaves every candidate but an operator's own `--link`
   treated as tracked, so none of them is linked.
4. A candidate at or underneath a path this run already linked is
   skipped as already covered (composer's own defaults, `vendor` and
   `vendor/bin`, are exactly this shape). Nesting is judged on the
   destination paths inside the copy, both sides in the copy's own
   spelling, not on what the links resolve to, so two different in-repo
   symlinks pointing at one shared install are both linked while a case
   variant of a destination already planned is seen as the same one.
   Every comparison here is containment, never a prefix match on the
   string: `vendor-bin` is not covered by `vendor`, and `src-cache/app`
   does not make `src` a directory that must stay real. The other
   direction is refused too: a destination that CONTAINS a link this run
   already created is skipped rather than linked, since the delete that
   precedes every link create is recursive and would take that earlier
   link with it (a defaults file naming `CACHE/inner` and then `cache`
   is that shape on a case-insensitive volume).

Rules 2, 3 and 4 are decided on the COPY's own spelling of a
destination, not on the source tree's. On a case-insensitive filesystem
(APFS and HFS+ by default) `SRC` and `src` are one directory, so a
`vendor-dir` of `SRC` names the directory under test while comparing as
a different string against every protected and tracked path, and git's
own index, which is case-sensitive, reports that spelling as untracked.
The copy is asked instead: each segment of the destination is read back
from the copy by inode identity, in turn, so `SRC/sub` is `src/sub`
before any rule looks at it and a case-variant PARENT is no more
invisible than a case-variant final component. From the first segment
that does not exist the rest is taken as given: nothing is on disk there
to alias it, and the planned name is the one the link would be created
under. Rule 3's target half asks the same question of the SOURCE tree
instead, segment by segment from the repository root, since the path it
is about is one of the source tree's own and `realpath` hands a target
back in the spelling it was given.

The invariant, enforced immediately before each of the three syscalls
that create a link (the recursive `mkdir` of the destination's parent,
the delete at the destination, the symlink-create): the destination's
parent must still RESOLVE inside the copy, and a link may only ever
point at the source tree, never back into the copy and never at a
directory the copy itself sits inside (a defaults file naming the same
in-repo directory a `--log-dir` puts the copy under is that second
shape, and it is judged by the same identity comparison rule 1 uses).
A destination whose own existing ancestor in the copy is a file rather
than a directory is skipped here too, naming the blocking path: the
recursive `mkdir` cannot create a directory below a file, and one
candidate's impossible destination is a skipped link like any other,
never a failed sync for the whole run. Repository content naming
`SRC/FILE.TXT/x` over a tracked `src/file.txt` is that shape, and it
reaches this point honestly, since git tracks no path UNDER a file and
rule 3 therefore has nothing to refuse. This is what the
rules above cannot decide on their own, because it is not a property of
the candidate at all: the links this same step created earlier are part
of the path those syscalls walk, so a destination that was a plain path
in the copy when the policy looked at it can resolve into the source
tree by the time it is acted on. A candidate refused here is a warning
naming the destination, where it resolves to, and the earlier link it
would have resolved through; the run carries on without that link. One
destination that resolves out of the copy is reported for what it is
rather than refused: one that is ALREADY the very symlink this link
would have created, which the untracked-file copy leaves behind whenever
the source tree carries a non-ignored symlink there. Nothing is deleted
or recreated, and the directory is listed in `isolation.linked` all the
same, because the copy really does resolve through it.

The postcondition, once every link exists: the mapped cwd and every
file this run mutates must still resolve inside the copy. A miss is
`reason: "worktree_sync_failed"`, never a warning and never a verdict,
since the run's next act is to write there.

The log dir is placed physically once, when the sync starts: `--log-dir`
is created when it is missing, and where it leads at that moment is the
run's log dir, whatever a symlink on the way to it is pointed at later.
The run directory `wt-<uuid>` is created under that placed path and the
copy's root is `wt` in it. `git worktree add` is handed that root, and
right after it returns the copy must be at exactly that path: when a
link stood there, or in a directory above it, git has created the copy
elsewhere, and the run fails with `worktree_sync_failed` before anything
is synced into it or run in it. A copy git created elsewhere is removed
by the run's own cleanup when it has the probe's scratch shape
(`wt-<uuid>/wt`); any other one is left, and a warning names it with the
manual `git worktree remove` command. When nothing is at the placed path
after the add (the run directory was swapped for a link around the add
and swapped back before the check), the run finds the copy through git's
registry: the one worktree that appeared there under the name `wt` since
before the add. If there is none, or more than one, no path is handed on
and the failure says to look at `git -C <root> worktree list`.

That one root is what `git worktree add`, the tracked-diff apply, the
untracked-file copy, the escape check of the recreated untracked
symlinks, every link destination, the check for a non-directory ancestor
of a destination, the postcondition, the mutant write, a `patch`
mutant's `git apply`, the mapped cwd, the path the in-flight marker
records and the removal at the end are spelled from. The run directory
beside it holds the tracked diff, the sync's own logs, the owner record
and the backup a restore reads. The mutant is written, and `--pre` and
the test command run, at the very path the postcondition judged: the
copy's physical root joined with the offset the physical target, or the
physical cwd, has from the physical repository root. The spelling of
`--file` or of the cwd plays no part in it, so one spelled through a
symlink that leads back into the source tree by absolute path is mutated
and run in the copy; a cwd spelled through a symlink runs in the copy of
the directory it resolves to, and a cwd that resolves outside the
repository root fails the sync (`worktree_sync_failed`).

What is still spelled through `--log-dir` as given: `isolation.path`,
which reports the copy and is not used to reach it, and the files the
run writes into the log dir itself once the sync is done (the logs of
`--pre`, of the test command and of a `patch` mutant's `git apply`, the
saved result, the applied-diff scratch directory `mutant-diff-<random>/`
and the Python cache directory `pycache-<random>`). As its last step the sync asks where that spelling
leads and fails with `worktree_sync_failed` when it is no longer the
copy, so a symlinked ancestor of the log dir that is re-pointed between
the placement and the end of the sync refuses the run before a mutant is
written. The copy is then removed at its physical path, and no part of
it was created where the spelling leads. One re-pointed later, while the baseline or a mutant
runs, moves neither the mutant nor the commands, the backup, the restore
or the removal: the run ends with its verdict, the restore verified and
the copy removed, and the source tree is not written. The logs written
after such a re-point land where the spelling leads by then; when it
leads to nothing that can be created, the next command fails on its log
and the run ends without a verdict, the copy removed all the same.

What this does not cover is a directory of the placed path itself (not a
link on the way to it) that is moved away and replaced by a link while
the run is under way. Between the placement and `git worktree add` the
check after the add catches it; during the sync its last step refuses
the run, but what the sync wrote before that (the tracked-diff apply and
the untracked-file copy) went where the path led by then; after that it is not detected, and what the run writes and runs next
goes where the path leads by then.

Limitations. A linked directory is SHARED with the source tree, not
copied, and the policy judges only that link's own destination and its
own target: a symlink INSIDE a linked directory that points back into
the repository (a sibling install carrying a `back -> ../repo`) is
reached through the link like any other file in it, so a `--pre` writing
through that inner path writes into the source tree. The same limit
applies without any link at all: an untracked, non-ignored symlink that
is itself absolute, or that resolves outside the copy, carries the
sync's warning (see above) but is still recreated and still reaches the
real tree -- a DANGLING target (nothing exists there yet) carries the
same warning, checked against the target's own spelling rather than
against the recreated link, whose realpath a missing target would
otherwise make unfollowable; a COMMITTED absolute symlink is written by
`git worktree add` itself, before this package's own sync ever runs, so
it reaches the copy with no warning at all. Either way, a `--pre`/`-t`
must not assume such a path is isolated. The nested-repository boundary
(rule 3's target half, and the untracked-file sync's own skip) is
decided by `fs.existsSync` on a `.git` entry at each ancestor; a `.git`
that is itself a DANGLING symlink answers `false` there, so a nested
repository marked only that way is not caught by either check -- a
known, unaddressed gap rather than a fixed one. The invariant is
checked and then acted on, so a second process that changes the copy in
between (replacing a directory with a symlink in the microseconds
between the check and the syscall) is not covered; the copy lives in a
fresh, per-run scratch directory under `--log-dir` that nothing else is
expected to write into, and the
repository-keyed lock keeps a second probe out of it. The rules compare
each candidate's destination, in the copy's spelling, against the
protected paths in the SOURCE tree's own spelling, so a run whose own
two inputs spell one directory two ways (a `--file` reaching the mutant
through `SRC/sub` while a `--link` names `src/sub`, or an invocation
whose cwd is spelled differently from the directory it names) is caught
by the postcondition rather than by the rules: the whole sync is refused
instead of one link being skipped, which is safe but blunter. Windows is
not a supported
platform for this package, and its own aliasing (8.3 short names, which
are a second spelling no inode comparison resolves) is not addressed.

A linked directory being SHARED rather than copied has a second
consequence beyond a write reaching through it: code that locates its
own project by resolving a real path -- PHP's `__DIR__`/`__FILE__`
(PHP resolves symlinks when it sets them), Node's
`fs.realpathSync`, Python's `os.path.realpath` -- sees the operator's
real tree when it runs from inside a linked directory, never the copy,
whatever `--cwd` or the mapped cwd says. When the code that does this
is the one bootstrapping the test run's own autoloader, the mutation
under test is silently never exercised: the test class itself loads
from the copy (the test runner is handed that path directly), but the
autoloader registers the class UNDER test from the real tree the
realpath call resolved to, so the mutant in the copy is applied,
verified, and never reached. `-t`/`--pre` then observe the unmutated
code, the mutant is reported `survived`, and nothing in the envelope
distinguishes that from a genuinely surviving mutant -- a silent false
negative, not an error this package can detect from the outside.
Measured on a real Drupal repository: `core/tests/bootstrap.php`,
reached through a `--link docroot/core` symlink, computes `$root =
dirname(__DIR__, 2)` and registers every module namespace (including
the one under test) from the REAL `docroot/modules`; the same mutant,
same test, same `--pass-regex '^OK \('` reported opposite verdicts
under `-i inplace` and `-i worktree` with `docroot/core` linked -- run
detail (the two-mode PHPUnit output table) is in the CHANGELOG entry
for this change and issue #243. This is not Drupal-specific: `node_modules`
is this package's own default auto-link, so a JS repository whose test
bootstrap lives inside a linked `node_modules` package and resolves
paths by `fs.realpathSync` has the identical shape. Two ways out: run
that probe under `-i inplace` instead, which mutates the real tree
directly and so needs no link at all; or fix it at the repository side,
by having the project's own test bootstrap register its own namespaces
from itself (relative to the test tree it is actually running in, computed
without resolving through a symlink) ahead of the framework's own
registration, the way `core/tests/bootstrap.php` would need to register
`docroot/modules` from a path relative to its own `__DIR__` rather than
from a real path derived from it. A `--copy <dirs>` option copying such a
directory into the isolation copy instead of linking it, and a
survived-detection heuristic inspecting the test output for paths under
the source tree, are proposals tracked in issue #243, not implemented by
this package.

### Worktree removal and leftover recovery

The sync runs under the same abort machinery as `--pre`/`-t`: every git
call it makes is killed on `SIGINT`/`SIGTERM` and waited for before
anything removes the worktree underneath it, and the untracked-file copy
checks the abort between batches rather than running to the end of the
listing. A sync stopped that way is `reason: "aborted"` for a library
caller, never `worktree_sync_failed`; on the CLI the signal handler ends
the process first, so nothing is printed (see
[Signals, locks and recovery](#signals-locks-and-recovery) below). The worktree is removed on normal completion, on any error,
and on `SIGINT`/`SIGTERM`, including a signal that lands while the sync
is still running or while `git worktree add` itself is: whatever is on
disk at the path is deleted, then `git worktree remove --force --force`
runs (with the directory gone git accepts a missing worktree, and the
second `--force` clears the `locked` registration an interrupted add
leaves behind, which a single `--force` refuses and `git worktree
prune` skips), then `git worktree prune`; the outcome is then checked
against `git worktree list` and the disk rather than read off an exit
code, and a removal that did not take keeps the repository-keyed marker
and adds a warning naming the path and the manual command. When
`git worktree list` cannot run in EITHER form (a git that rejects `-z`
and then also fails the newline-separated fallback, or one whose
`worktree list` is broken outright, whatever the option), a third
source stands in before the registry is given up as unknown: every
`<git-common-dir>/worktrees/<id>/gitdir` file is read directly, no
`git worktree list` invocation at all, since `git rev-parse
--git-common-dir` (already relied on to find that directory for the
half-written-entry repair below) still answers when the listing itself
is dead. This source lists LINKED worktrees only -- git's admin
directory carries no entry for the main worktree, so it is never
reported by this form -- and it does not know `locked` or `prunable`
the way `git worktree list` does, so an admin entry a real listing
would have pruned is read the same as a live one, UNLESS its own
target directory no longer exists on disk, in which case it is kept
apart from the paths that do (never folded in as though still
registered): a stale entry naming a worktree `cleanupWorktree` just
removed must read as gone, not as still there. A `gitdir` file written
relative to its own admin entry directory (`worktree.useRelativePaths`,
git 2.48 or newer) is resolved against that directory -- git's own
semantics for the file, never the calling process's working
directory -- so it is read the same as an absolute one, not treated as
odd. An entry whose `gitdir` file is missing, unreadable, or empty
makes the WHOLE listing not ok rather than being silently dropped from
an otherwise ok one, named by id and reason instead: an ok result from
this source means every admin entry was read to a parse, so an entry's
absence from the paths it lists can be trusted to mean it really is
gone, not merely that this source could not read it. The cost of that
all-or-nothing rule: a single unreadable admin entry makes the whole
fallback registry unusable for that repository, so a leftover outside
this run's `--log-dir` is refused rather than removed and a leftover
the registry would otherwise have named is not recovered either; a
manual `git worktree prune` or repair of the unreadable entry restores
it. An entry whose `gitdir` content does not end in `/.git` counts as
unreadable here even though git's own reader would still resolve it
(git writes `<worktree>/.git` itself; only a hand-written entry takes
another shape): the fallback errs toward "unverified", never toward
guessing a worktree path. Once this source
can list something (ok), the removal is asserted against it exactly as
it would be against a genuine `git worktree list` -- which also makes
a scratch-shaped worktree this source reports as registered eligible
for removal even when it sits outside the current run's `--log-dir`,
the same as one a real `git worktree list` reported -- `cleanupWorktree`'s
half-written-entry repair (below) having already had its own chance
against the real listing failure first, since that repair fixes git's
own admin state for every future listing on the repository, which a
read-only fallback cannot do. When this source cannot run either
(`git rev-parse` itself
fails, or the repository has no `worktrees/` admin directory to read
at all -- true of a repository that has never had a linked worktree,
and also true right after the LAST linked worktree of a repository is
removed, since `git worktree prune` deletes the now-empty `worktrees/`
directory itself), the registry is unknown rather than "still
registered": the removal is judged by the disk alone (never by
`git worktree remove`'s exit status, which is non-zero for a path git
never registered, the very leftover an add killed early leaves), a
warning reports it as done but unverified, and the marker is cleared,
so a git that cannot list never turns a removal that took into a
`stale_worktree` on every later run. A leftover still on disk after
such an unverified removal keeps the marker and is reported with the
marker file as the escape, not with the manual `git worktree remove`,
which cannot be relied on for a path whose registration is unknown.
The one state git cannot recover from on its own, an entry the add
left half-written (its `commondir` present but still empty, which
makes every `git worktree` command in the repository fail), is cleared
by removing that entry from the repository's `worktrees` administrative
directory, and only when it names the probe's own worktree. That marker
is written before `git worktree add` runs and records the `--log-dir`,
so a `SIGKILL` or a crash at any point from there on leaves it, along
with whatever git had registered by then, and `agent-primitives doctor`
reports the leftover as a `stale-worktree` check naming the path and
the manual command. `doctor` reads git's own `git worktree list` as
well as the marker, so a marker deleted by hand still leaves the
registration reported, and the next `probe -i worktree` run on the same
repository removes every such leftover before it starts (a warning
names `recovered_stale_worktree`), marker or not. Each scratch
directory also carries an `owner.json` recording the pid of the probe
that created it and when: a registered scratch worktree whose owner is
still alive under a record within 24 hours of the clock is a probe in
flight under another `AGENT_PRIMITIVES_LOCK_DIR` (the lock serializes
probes within one lock directory only), which the recovery names in a
warning and leaves alone and `doctor` names in a hint (the pid, the
path, the record, and the bound). A record older than that no longer
vouches for its worktree whatever its pid says, since a probe's
worktree lives for one run and a pid can be recycled: the worktree is
a leftover again, removed by the next run and reported by `doctor`
with the manual command. `doctor`'s own `stale-worktree` check applies
the same 24-hour bound to the repository-keyed worktree MARKER too,
against the marker's own `timestamp` field (written when the marker is
created, never the marker file's mtime): a marker whose pid is still
alive but whose own timestamp is past the bound is treated as stale
regardless, the same as a dead pid, since an alive pid a marker
happens to name proves nothing about whether ITS probe is still
running once its own record is this old. The worktree-marker recovery
`probe -i worktree` itself runs before its own baseline never consults
a marker's pid at all, alive or dead, past the bound or not: the lock
already excludes a second live probe on the same repository under the
same lock directory before that recovery ever runs, so any marker
found there is unfinished work from a run that is definitely over.
Only a path of
the probe's own scratch shape (`<log-dir>/wt-<uuid>/wt`, the uuid in
its 8-4-4-4-12 hex layout) that git reports as a worktree of the
repository, or that sits under the recovering run's own `--log-dir`, is
ever deleted; the `--log-dir` a marker recorded is never the directory
a marker's path is checked against, since a marker that supplied both
the path and the root would certify itself, and a path whose
registration could not be checked is deleted only under the run's own
`--log-dir` as well. A marker naming anything else, or a leftover that
cannot be removed, stops the run with `reason: "stale_worktree"`,
keeps the marker, and names the path and either the manual command or
the marker file to delete. The lock for `worktree`
is keyed on the repository root rather than on `--file` (two probes on
the same repository serialize, which also covers the shared, linked
node_modules caches, and matches `-i inplace`'s own lock key whenever
`--cwd` is inside a repository); the in-flight marker and its automatic
recovery described below apply only to `inplace`, since nothing in the
original tree is ever mutated by a `worktree` probe -- the
repository-keyed lock/marker above is what covers a `worktree` probe's
own leftover-on-crash case instead. Outside a git work tree, `worktree`
falls back to `inplace` with a warning naming the fallback, never an
error.

### -i inplace, restore and the dist trap

`-i inplace` backs up the target file before mutating it and restores
from that backup afterward (on normal completion, on any error, and on
`SIGINT`/`SIGTERM`; on a signal the CLI then ends the process, while the
exported `probe()` restores and returns control instead, unless the
caller passes `exitOnSignal: true`).

`--file` is long-only (the global `-f` is `--format`), and every global
option (`-f`, `-C`, `-m`, `-l`, `--json`) may precede the subcommand. Exactly one
mutant form is required: `-r, --replace` (replace the whole line),
`-M, --match` with `-w, --with` (replace the first occurrence of a
substring on the line), or `-p, --patch` (apply a unified diff via
`git apply`, applied against the worktree for `-i worktree`, against
the working tree itself for `-i inplace`). `--file` is required for
`-r` and for `-M`/`-w`; `-n, --line` is required for `-r`, which has
nothing to derive it from, while `-M`/`-w` may omit it and have it
derived from a unique occurrence of the `-M` text in `--file` (see
[Mutant forms](#mutant-forms--r--m-w--p)); `-p` alone needs neither, as
described above.

`-p, --patch` supports a patch whose applied result deletes the whole
target file (a `deleted file mode`/`+++ /dev/null` unified diff, the
shape `git rm` plus `git diff --cached` produces), the same as any
other patch shape: the dry run treats the file's absence after `git
apply` as content `""`, so `mutant.line`/`mutant.before` are the first
line at which the applied result actually differs from the original
(the original's own first line for most files, but line 2, not 1, for
one whose first line is already empty, and so on for every leading
empty line) and `mutant.after` is `""`; `mutant.deleted` is `true` only
for this shape (absent for every other mutant, including a patch that
empties a file's content while leaving the file itself in place -- a
different applied result `mutant.deleted` does not describe), and both
`mutation_probe.mutant` and `mutation_probe.verified_applied_via` end on
`(whole file deleted)` for it. Deleting a file that was already empty
has no content to change, so it is refused as `mutant_not_applicable`
with `patch applied cleanly but produced no content change (the patch
deletes a file that was already empty)`, the same way an identity patch
against a non-empty file is. The real apply removes the target file for
real, in both isolation modes; the restore recreates it byte-identically
from the same backup any other mutant restores from, verified by hash
the same way, so `mutation_probe.restored_verified` is `true` the same
way. The run classifies `killed`/`survived` like any other patch
mutant, from whether the test command depends on the file's presence.
A `--plan` mutant of this shape behaves identically, including beside
other mutants on the same file: the deletion is restored and the
restore verified before the next mutant is even computed.

Modes, on that restore: git tracks no directory mode at all and removes
every directory a deletion emptied (it never tracks an empty one), so a
plain `mkdirSync` would put the whole chain back at the process's
default mode rather than the modes those directories actually had. The
restore records each level's mode up to the repository (or worktree)
root beforehand and writes it back for exactly the levels it had to
recreate, plus the target file's own mode. Directories that were there
all along are never touched -- a probe does not chmod a parent
directory it did not disturb, which also means a target under a
directory this process may write in but does not own (`/tmp`,
`$TMPDIR`, a foreign-owned mount) probes normally. A mode that cannot
be written back is reported as a warning naming the path and both
modes, never as a failed restore: the content is what
`mutation_probe.restored_verified` attests, and it is verified by hash
either way. Only the permission bits are restored, never ownership.

The dist trap: a project whose test command runs built output
(`dist/`, `lib/`, ...) rather than `--file` itself needs `--pre` to
rebuild before every test invocation, or a real mutant never reaches the
code the test actually runs and is misreported as `survived`:

```bash
agent-primitives probe --file src/foo.js -n 12 -r 'return false;' \
  -t 'npm test' --pre 'npm run build'
```

`agent-primitives doctor` flags a `src/` directory without a `dist/`
beside it (`dist-next-to-src`) as a hint that a probe on that project may
need `--pre`.

`-i inplace` mutates the working tree directly and restores it from a
backup afterward (on normal completion, on any error, and on
`SIGINT`/`SIGTERM`, as
[Signals, locks and recovery](#signals-locks-and-recovery) below
describes); because
`SIGKILL` cannot be trapped, a probe killed outright while `-i inplace`
is running can leave the mutation in place, which is why `worktree` is
the default rather than `inplace`: a `worktree` probe killed the same
way leaves the original tree untouched. The in-flight marker and its
hash-verified recovery described below apply to `-i inplace`; a
`worktree` probe's leftover is covered by the repository-keyed marker,
git's own registry, and `doctor` as described in this section.

## Shell commands, containment and --link

`-t` and `--pre` are shell commands, executed through `sh -c` as given,
so neither may be filled from untrusted text (an issue body, a model's
output, a file in the tree under test); `-p`'s patch path is not, and is
handed to `git apply` as one element of an argv array with no shell
involved, so a path containing `$(...)` or a backtick is a path and
nothing else.

`--file` and every explicit link LOCATION must resolve inside the git
work-tree root (or inside the cwd when not in a repo), unless
`--allow-outside` is passed; otherwise the result is `status: "inconclusive"`,
`reason: "file_outside_root"`, exit `2`.

The placement rule is a physical one plus one about errno codes. The path
is resolved by a `realpath` walk that follows every symlinked component
and applies each `..` to where the component before it physically
points, the way the kernel opens a path that fully resolves (keeping the case it was
given, as the JavaScript `realpath` does; the shapes where the walk and
the kernel still part are named below); when that fails with `ENOENT` or `ENOTDIR`
(the walk reached a name that is missing, or one below something that is
not a directory), the path is placed by its deepest existing prefix,
resolved the same way, plus the missing tail verbatim. A `..` in that
tail would climb from a component that does not resolve
(`missing/../x`, `dangling-link/../x`), so such a path is not placed at
all and is not read as inside the root. Any
other failure (`EACCES`, `ENAMETOOLONG`, `EIO`, `ELOOP`, ...) means probe cannot
say where the path is: it is not read as inside the root, and it is never
placed at a shorter spelling instead. `ELOOP` is the walk's own limit. It
follows at most 64 links for the whole path and refuses a path that needs
more, a symlink cycle and a merely long path alike (64 `l -> .` steps
ahead of a symlinked component, say), because the kernel counts links
afresh for a shorter spelling and may still follow what the walk stopped
at; probe does not try to predict whether it would. A `--file` that is a
symlink cycle, or sits below one, is therefore answered
`file_outside_root`, not `file_not_found`. The case
that motivated the errno rule: a symlink whose own mode is 000 (`lchmod`, macOS only)
still opens through to its target, yet `realpath` fails on it with
`EACCES`. `--file` naming such a link, or sitting below one, is answered
`file_outside_root` with and without `-n`, under `inplace` and `worktree`
isolation, and also with `--allow-outside` (so `--allow-outside` with
`-i worktree` answers `file_outside_root` for such a path rather than
`worktree_allow_outside_unsupported`); nothing behind the link is read or
written. The same answer now covers a file below a directory this process
may not traverse (mode 000, `EACCES` on Linux and macOS) or named by a
component too long for the filesystem, a log directory behind an
unreadable component under `-i worktree` (under `-i inplace` its `mkdir`
still fails with `EACCES`), and a cwd behind one. A `--file` whose link
target walks `..` out of a symlinked directory (`dd.js -> odl/../two.js`
with `odl` pointing outside the root) is judged at `<outside>/two.js`,
where the kernel opens it, whether or not a `two.js` exists in the root,
and is answered `file_outside_root` with nothing outside read or written.
What a run judges is always the path it then acts on: a `..` in the
`--file` argument itself (`-f odl/../two.js`) is resolved against the cwd
before anything is judged, so that run judges and mutates `<root>/two.js`
and never reaches the outside file. The worktree cleanup gate refuses a
leftover marker path with a `.` or `..` component outright (the scratch
shape `<log-dir>/wt-<uuid>/wt` never has one), judges every other one at
its physical location, and for a path that fully resolves removes exactly
that location, never the recorded spelling. One race stays open there: a
`wt-<uuid>` that is a dangling link when the gate judges it is judged
where it sits, and if its target appears before the removal, the removal
follows the link. What the rule does NOT establish: a `--file` that is
itself a dangling symlink is still judged where the link sits, not where
it points, so for a dangling link to an outside path the answer
(`file_not_found` inside the root, `file_outside_root` once the outside
path exists) still depends on whether that path exists. The placement is
a model of the kernel's own lookup, so the kernel is asked once whether
it agrees: a `stat` of the spelling that was judged must fail with
`ENOENT` or `ENOTDIR` when the placement found the path missing, and must
reach the very file the placement names (same device and inode) when it
placed the path in full. A path where the two disagree cannot be placed:
as a `--file` it is answered `file_outside_root` with nothing read or
written, and as a link candidate it is skipped with a warning. That
covers, on macOS, a link into `<file>/..namedfork/rsrc`, which opens the
resource fork of `<file>` when that file already carries one while the
walk gets `ENOTDIR` for `<file>/..namedfork`; on Linux, a link into
`/proc` that the kernel follows by handle rather than by the text
`readlink` returns for it (`/proc/<pid>/fd/<n>` of a removed directory or
an unlinked file); a path through more symlinks than the kernel follows
in one lookup (fewer than the 64 the walk follows); and `<file>/.`, which
is `ENOTDIR` to the kernel. Such a refusal always names its cause: the
errno when the failed lookup had one (`cannot resolve <path> to a
physical location (EACCES)`), else one of `.. after an unplaced
component`, `proc magic link` (the two answers disagree and the walk
followed a link of a procfs), `kernel disagrees` (they disagree without
one) and `lookup failed`. The link-source walk, which judges a `link`
value by where its own symlink chain ends, does not ask the kernel; it
refuses a chain that runs through a procfs instead. A chain is refused
as soon as one of its hops lies under `/proc` (by its spelling, so
whether the path exists or the process id in it is alive changes
nothing) or on a filesystem that reports itself as procfs (a procfs
mounted elsewhere, Linux), and when placing a hop would mean following
such a link as a directory (`/proc/<pid>/cwd/<path>`,
`/proc/<pid>/root/<path>`, `/dev/fd/<n>`). A `link` value named by
repository content (a `--plan` file's or the defaults file's own) whose
chain does that is answered `file_outside_root` with the wording of any
link that does not resolve inside the root, whatever the `readlink` text
of the link names: `/proc/<pid>/fd/<n>` of a removed directory can name
a directory inside the root while the kernel follows the link to the
removed one. An operator's own `--link` through such a link falls back
to the placement above, so the run is refused (`file_outside_root`,
`proc magic link`) when the kernel does not reach what the text names
and goes on as before when it does. Only procfs is recognized this way:
a link the kernel follows by handle on some other filesystem is still
judged on its text. A `--link` value carrying a
`$(...)` command substitution or a backtick is refused outright
(`InvalidArgumentError`, before anything runs) rather than merely being
inert the way it already is for `-p`/`--file` above: the same rule
applies identically to a `--plan` file's own `link` field and to the
repository defaults file's `link` field below, so all three `link`
sources share one check rather than the command line being "safe" while
the two file-sourced ones are merely "checked" -- see `link-list.ts`'s
own docblock for why the check exists at all given none of the three
ever reaches a shell.

`--link <dirs>` is a comma-separated list resolved against the
**invocation cwd**, one directory per entry; a `--plan` file's own
`link` and the repository defaults file's `link` (below) are resolved
against the **repository root** instead, so either reads the same
regardless of which subdirectory `--cwd` names. Whichever base applies,
each resolved source must already exist as a directory: one that does
not exist, or exists but is a plain file, is refused, `status:
"usage_error"`, `reason: "link_source_not_found"`, exit `2`, naming the
value as given, the absolute path it resolved to, which of the two
bases it was resolved against, and a remedy naming what to do about the
source itself -- create it when nothing is there, point the entry at a
directory when a plain file sits there instead, or check its
permissions when the source could not even be stat'ed -- followed by
dropping the entry (from `--link` itself, or from the naming file)
(GitHub issue #242) -- unlike an auto-discovered candidate
(`node_modules`, a composer `vendor-dir`/`bin-dir`), which keeps its own
documented skip-when-absent behaviour below, an explicitly named source
that is not there is a usage error, not something to skip past. This
runs in `probe()`'s own option-shape checks, ahead of any isolation
decision -- for `-i inplace` as much as for `-i worktree` -- but it
runs AFTER the containment check just above for a LOCATION whose resolved
path lies outside the containment root: a location that is both outside
the root and missing is `file_outside_root`, not
`link_source_not_found` -- existence is never checked for an outside
location. An in-root operator `--link` may point to a sibling checkout's
install; its target follows the shared link policy instead. Repository-content
plan/defaults entries remain target-strict, so an in-root symlink they name
that resolves outside the root still receives the uniform refusal regardless
of whether nothing, a file, or a directory happens to sit at that target.
A hop, relative or absolute, is placed the way the filesystem follows it,
not the way a lexical path normalisation spells it: a target that climbs
with `..` through a symlinked component (`oracle -> sub/../name`, or the
same shape spelled `<root>/sub/../name`, with `sub` itself a link to a
directory outside the root) is judged at `<that directory's parent>/name`,
where the OS takes it, so it receives the same uniform refusal rather than
being read as an in-root path that happens not to exist, linked through
into the isolation copy, and written through by the test command. A `..`
is only ever applied to a prefix the filesystem resolved: when the
component before it cannot be resolved (a path component that does not
exist, a dangling link, a directory this process cannot search, a file
where a directory was expected), the chain
is refused with that same uniform wording rather than collapsed lexically,
so the answer never depends on whether an out-of-root path that component
names happens to exist. The whole symlink chain is followed for that
decision, up to 64 links, and a chain of exactly 64 links is decided on its
far end; a longer chain, or a cycle, is refused the same way, without the
containment question or the existence check ever being asked (the OS
itself stops following a chain earlier than that, at 32 links on macOS and
40 on Linux). The bound sits above every OS's own limit so that the chain
walk's decision, not the OS's, always answers for a chain the OS can still
follow.

`--allow-outside` disables that later containment check, and with it
the ordering the previous paragraph describes -- for `-i worktree` the
combination is refused outright before either check runs
(`worktree_allow_outside_unsupported`, see below), but for `-i inplace`
(where `--allow-outside` is otherwise accepted) a value whose resolved
path lies outside the root has nothing left downstream to catch it, so
it is refused right here instead: `--allow-outside -i inplace --link
/outside/missing` is `link_source_not_found`, not silently accepted --
the flag disables the containment check, not this existence check. Under
`--allow-outside -i inplace` a symlink source takes the SAME path as a
value naming the directory directly, by operator choice: its resolved
target is stat'ed here (existence and type visible) rather than refused
`file_outside_root` outright, so `--allow-outside -i inplace --link
oracle` (`oracle -> /outside/existing-dir`) is accepted exactly as
`--allow-outside -i inplace --link /outside/existing-dir` already is,
and one pointing at a missing path is `link_source_not_found` like any
other. Only a value that resolves INSIDE the root, or reaches the
existence check here for want of anything else to catch it under
`--allow-outside -i inplace`, is checked for existence at all; every
other out-of-root value is skipped here as described above. It runs
once, when the invocation
starts, checking that each such source exists at that moment; it is not
re-checked immediately before the link is actually created. The check
is also where the filesystem's case rules show: a case-variant spelling
(`SRC` for a directory named `src`) resolves on a case-insensitive
filesystem (macOS's default) and reaches the link policy below, but
does not exist on a case-sensitive one (Linux's default, and what CI
runs on), where the same value is `link_source_not_found` rather than a
skipped or refused link.

### Non-JS repositories

`node_modules` and a composer project's `vendor-dir`/`bin-dir` are the
two auto-link rules probe ships with; anything else a non-JS
repository's gitignored build/dependency output needs (Drupal's
`docroot/core`, `docroot/modules/contrib`, `docroot/themes/contrib`,
`docroot/libraries`, or an ecosystem with no auto-link rule at all) goes
into `--link` (relative to the invocation cwd), a `--plan` file's own
`link` (relative to the repository root), or -- so every invocation
picks it up without repeating any of them -- the repository defaults
file below (its `link` is repository-root-relative too). Each of the
Drupal paths above must exist as a directory once linked this way, the
same as any other explicit `link` source (see the `--link` paragraph
just above): pointing one at a path that has not been created yet is a
usage error, not a silently skipped candidate.

Linking `docroot/core` this way carries the realpath limitation
described above: Drupal's own `core/tests/bootstrap.php` locates the
real docroot by resolving `__DIR__` through the symlink, so a probe
whose test bootstraps through a linked `docroot/core` reports
`survived` on a mutant that never actually ran. Use `-i inplace` for
such a probe, or fix the repository's test bootstrap to register its
own namespaces relative to itself ahead of the framework's.

### Repo defaults file

`.agent-primitives.json` at the repository root (the same directory
`probe` treats as the containment root: the git work-tree root, or the
invocation cwd outside a repository) is read on every `probe`/`--plan`
invocation, no flag required. Its schema is `{ "link": [...], "verify": {...} }`:
the `link` list below, and the `verify` check preset `verify` runs when `-c`
says nothing else ([verify.md](verify.md), "Repo preset"). `link` entries
are paths relative to the repository root. The two keys are
read by one loader and validated in one whole-file pass for every consumer,
so an invalid `verify` refuses a `probe` run exactly as an invalid `link`
refuses a `verify` run; and, because the unknown-key rule is fail-closed, a
binary older than the `verify` key refuses a file carrying it rather than
ignoring it. Any other key is a usage error
naming the file's path and the offending key (`reason:
"defaults_file_invalid"`, fail-closed, so a typo does not silently do
nothing), and a present-but-unparsable file (not JSON, not a JSON
object, `link` not an array of valid link strings, `verify` not a valid
preset) is a usage error
naming the path. A file that is not a regular file, exceeds 64&nbsp;KiB,
or cannot be read is `reason: "defaults_file_not_readable"`. A symbolic
link at that path, dangling or not, is refused with the same reason and
a message saying it is a symbolic link; it is never followed, so a
repository that links this file must replace the link by a file. An absent
file is not an error: nothing to add. Every
`link` entry is checked the same way `--link`/a plan's own `link` is
(non-empty, no `$(...)` or backtick), and, like a plan's own `link` and
a composer `config` value, may only name a directory git does not track
(rule 3 of the link policy above).

Precedence across all three `link` sources is additive, not an
override: the defaults file's own entries, then the plan's, then
`--link`'s, are merged and deduplicated by canonical destination (each
distinct destination is kept once, in that order) -- a later source can only
ADD a path, never remove one an earlier source already named. The first
source's provenance is retained when case or symlink aliases name the same
destination.

## --pre, --timeout and --env

`--pre <command>` runs (e.g. a rebuild) before each test invocation, in
both the baseline and mutant runs, and in the invocation cwd (not the
containment root, so a probe run from a subdirectory of a monorepo sees
the same cwd its test command normally would): needed whenever the test
executes built output (`dist/`) rather than the source file being
mutated, otherwise the mutant never reaches the test and the probe
reports a false `survived`. A non-zero `--pre` exit in either run is
`status: "inconclusive"`, `reason: "pre_failed"`, exit `2`, never a
verdict.

Under `-i inplace`, the build output `--pre` produced from
the LAST mutant would otherwise sit on disk until the next rebuild: once
every mutant a run applies has been restored, `--pre` runs once more
against that now-restored source, so a command run after the probe
returns never sees a mutant's build output. This costs one extra
`--pre` run per invocation (a `--plan` run pays it once for the whole
plan, not once per mutant) and leaves exactly one `warnings` entry
saying `--pre` was re-run after the last mutant was restored and exited
0; a `--pre` that fails or cannot be confirmed on that extra run says
the build output may still be stale rather than staying silent about
it. Under `-i worktree`, this is a no-op: that mode's
`--pre` always ran against the worktree's own copy, never the original
tree, and the worktree is discarded once the run ends either way -- there
is nothing to rebuild in the tree the operator's own shell sees, and no
notice is printed for it.

A run interrupted by SIGINT/SIGTERM still restores the target (the
signal handler's own restore-then-exit) but skips this extra `--pre`,
for one of two distinct reasons depending on who called `probe`/`probePlan`:
the CLI (which calls `probe()`/`probePlan()` with `exitOnSignal: true`) exits the process from
inside the signal handler itself, before this rebuild step is ever
reached, so nothing about it can be reported -- rebuild by hand after an
interrupted CLI run before trusting the build output. A library caller
(`exitOnSignal: false`, the default `probe()`/`probePlan()` use) instead
returns normally and DOES reach this step, which then deliberately skips
the rebuild itself (an already-aborted run's own exec environment would
just get the attempt SIGKILLed) but leaves one `warnings` entry naming
the same stale-build risk, exactly as if the extra `--pre` had failed --
so a library caller reading `warnings` is told, even though no rebuild
ran. `--timeout <seconds>` bounds every `--pre`/`-t` invocation (both
the baseline and the mutant run); a run that hits it is killed and
reported as `timedOut: true` on that run's own phase (`baseline` or
`test`), so a killed baseline is distinguishable from one that genuinely
failed. A run that reported no exit code for any other reason than the
timeout and [the log limit](#the-log-limit---max-log-mib) (something
outside this probe killed it: a `kill` reaching the run's own
process-group leader, an OOM killer picking that leader, a CI cancel) is
treated the same way, with or without `--pass-regex`: the baseline
refuses `baseline_failed`, and such a MUTANT run is
`status: "inconclusive"`, `reason: "timeout"`, never `killed`/`survived`
-- a `null` exit code is not a test failure, so `--expect fail` may not
certify a kill from it; `test.timedOut` is `false` there, and a
`warnings` entry names the signal, so the two are distinguishable in the
envelope. It also bounds every `git apply` the `-p` form runs (the path
check, the dry run, and the real apply); with no `--timeout` those keep a
fixed ten-second bound of their own, so an apply that hangs cannot leave
the probe sitting under an in-flight marker forever. An apply killed by
that bound is `status: "inconclusive"`, `reason: "git_apply_timeout"`,
exit `2`, kept apart from `mutant_not_applicable`, which means the patch
itself did not apply.

`--env NAME=VALUE` (repeatable) sets an environment variable for both
`--pre` and `-t`, in both the baseline and the mutant run (they share one
environment: the caller's, without the variables named under
[Isolation](#isolation--i-worktree---i-inplace), plus every `--env` given,
which wins): the
alternative -- smuggling `HOME=<dir> npx vitest ...` into `-t` itself,
needed whenever the suite under test requires an isolated environment
variable the caller cannot otherwise set for a plain shell command --
is no longer necessary. Every override actually given is echoed back at the run level (`env`) and
under the mutant's `test.env` in the result, so the isolation a caller
asked for is visible in the report rather than only inferable from the
command string. `probe`'s result is routinely pasted into PRs and task
trackers, so a value whose NAME carries `TOKEN`, `SECRET`, `PASSWORD`,
`CREDENTIAL` or `KEY` (optionally followed by `S`) as its own
`_`-delimited segment, case-insensitive, is redacted to `"<redacted>"` in
both echoes before that happens (`API_TOKEN`, `AWS_SECRET_ACCESS_KEY`
and `API_KEY_ID` redact; `MYTOKEN`, `APIKEY` and `TOKENIZER_MODEL` do
not); every other name's value is echoed verbatim. That name check is
the only guard here: `--env` still passes the real value to the child
process either way, and a credential under a name it does not recognize
is echoed in the clear -- do not pass one through `--env` under a name
this pattern would miss. No `=` at all, or an empty name before it, is a
usage error rather than a silently dropped variable. Available under
`--plan` too, command-line only (a plan file has no key for it): applied
to the shared baseline and every mutant's own run, the same as the
single form, since both go through the same setup code either way -- see
`--plan`'s own section below for where its `env` echo lands.

## The log limit (--max-log-mib)

Each `--pre` and `-t` invocation writes its stdout and stderr, together,
into one log file, and `--max-log-mib <n>` (a positive number of MiB,
default `1024`, the same as `guard`'s) limits each of those files. What is
counted is what is written to the log, the output decoded as UTF-8, so
bytes that are not valid UTF-8 count up to three times. Output that would
take a log past the limit is not written (the piece that would cross it is
dropped whole, so a log can end short of the limit), nothing after it is
written either, and the run's process group is killed with `SIGKILL`. A
descendant that put itself in a process group of its own is out of reach;
its output is not written.

A run cut this way carries no verdict, whatever its exit code (the command
can have exited `0` before the kill) and whatever `--pass-regex` would
find in its output. The probe is `status: "inconclusive"`, `reason:
"log_cap"`, exit `2`, and the mutated file is restored. A rewrite of the
target made by the baseline's own `--pre` or test command is not undone: it
stays as written (after a cut baseline test command a warning names the kept
backup; after a cut `--pre` of the first baseline no backup is kept).

- a baseline `--pre` or test command refuses the run before any mutant is
  applied;
- a mutant `--pre` or test command leaves that mutant unmeasured;
- the final `--pre` rebuild under `-i inplace` leaves the run without a
  conclusion, after the mutant was measured: a single probe then also
  reports `mutation_probe.result: "inconclusive"` with no `expectation`.

A run that was stopped is `aborted`, ahead of `log_cap`; a run that passed
the limit is `log_cap`, ahead of `timeout`. Under `--plan` a cut mutant is
one `inconclusive`/`log_cap` row and the plan goes on; a cut baseline of
the first test command refuses the plan with `log_cap`, a cut baseline of a
further command leaves that command's mutants `not_run` with it, and a cut
final rebuild makes the plan `inconclusive`/`log_cap` while each row keeps
its own mutant run's verdict; `--report mutation-probes` shows only the
rows, so it names the cut rebuild and `log_cap` in one line on stderr.

Only the log is limited: files a command writes itself are not, and neither
are the `--setup` and `--smoke` commands of `worktree create`. A library
caller sets `maxLogMiB` on `probe()` or `probePlan()` (same default); the
exported `execCommand` limits its log only when `maxLogMiB` is given, and
reports a cut as `logCapped: true`.

## Zero-tests guard, --require-baseline-evidence and --pass-regex

A baseline that exits `0` but never actually ran a test is never read as
a real pass: both the baseline (before any mutant is even applied) and,
past that, the mutant run itself are checked for known zero-tests
evidence -- vitest's own "No test files found" (no matching file at all)
or a `Tests` summary with nothing `passed` and nothing `failed` (an
all-skipped/all-todo run, the shape a `-t`/name filter that matches no
test inside files vitest still loaded produces), or a complete vitest
`--reporter=json` result whose `numPassedTests + numFailedTests` is zero,
node's built-in
`--test` runner's own zero-count summary line, PHPUnit's own
zero-tests reading (which additionally refuses an output that cannot be
read either way -- see the PHP section's zero-tests paragraphs), and
pytest's zero-tests readings (its own `no tests ran in X.XXs` line,
printed with exit `5` when it collected nothing, or a final summary
line whose remaining counts, once the neutral `warning`/`warnings`
counts are ignored, are all `skipped` and/or `deselected` -- an
all-skipped run exits `0` while having executed nothing, and a
warnings-only `1 warning in X.XXs` (exit `5`) collected nothing behind
a mere import-time warning), and go's zero-tests readings (every
package result line carrying go's own `[no tests to run]` marker -- a
`-run`/name filter that matched no test inside a package that has
tests, exit `0` -- or a run whose only package lines are go's `[no
test files]` headers, no `_test.go` anywhere, exit `0`; a package line
without the marker, or a `--- ` test line, vetoes the reading). Any hit is
`status: "inconclusive"`, `reason: "no_tests_executed"`, exit `2`,
`mutation_probe.result: "not_run"` -- never `"killed"`/`"survived"`, a
verdict that measured nothing. A baseline that reported no exit code of
its own is never reclassified this way: a run this package's `--timeout`
killed, or one something outside it killed, has a cut-short tail that
proves nothing about the suite, whatever happens to sit at its end, so a
zero-count summary line in such a tail leaves the refusal at
`baseline_failed` (with the signal named in `warnings`) rather than
claiming the suite executed nothing. **These detectors, the generic
fallback, `--require-baseline-evidence`, `verify`'s own `--pass-regex`
check, and `--pass-regex`'s own BASELINE-side verdict, all
described below, only ever see each side's CAPTURED output tail** (the
same 60-line/6000-character bound every exec result reports as
`stdoutTruncated`/`stderrTruncated`), never a command's full, untruncated
output; a summary line, or a `--require-baseline-evidence` pattern, that
scrolled out of the tail (on any of those paths) reads as a plain miss,
not "not present at all" -- see the truncation paragraph below for how
that is surfaced.
`--pass-regex`'s own MUTANT-side verdict is the one exception: a miss
whose captured tail was truncated is additionally checked against the
run's full, untruncated log on disk before that miss is accepted -- see
the `--pass-regex` paragraph below for how that check and its
correction work. In short, the two windows differ: the baseline (and
`verify`) never see past the captured tail; only a mutant's own miss can
still be resolved from the full, untruncated log.

For a test runner no built-in detector recognizes, a mutant run
whose own verdict rests on a PASS -- exit code `0` by default, or
`--pass-regex`'s own match when that flag is given (a `survived`
verdict, whichever `--expect` was given -- the predicate direction is
`--expect`-independent, so the same silent-pass evidence certifies
`survived` under either `--expect`) -- additionally falls back to
comparing its own output
against the baseline's: byte-identical stdout/stderr on both sides, with
no summary line any of those detectors recognizes on either side either, is
read as "this ran the same nothing twice" rather than a real verdict. A
`survived`/`killed` verdict resting on a FAILING verdict already
carries a real signal (the run itself disagreed with the baseline)
this output-only heuristic has no business second-guessing, whichever
direction `--expect` points. The fallback is further scoped to only when
there is some real output to compare (two empty tails are common and
legitimate -- many hand-rolled test scripts print nothing on a pass,
relying on the exit code alone -- and carry no discriminating signal
either way, so empty output on both sides never triggers it), when
NEITHER side's captured tail was truncated (a byte-identical comparison
of two truncated tails proves nothing about the untruncated output), and
unless a given `--require-baseline-evidence` matched the baseline (see
next). `--pass-regex` does NOT exclude this fallback: a runner whose
custom "pass" text (`--pass-regex` matches it on both runs) is really a
zero-tests-shaped false positive -- a quiet suite that never executed
anything, worded to look like a green summary -- is exactly the shape
this fallback still has to catch, the same as it does for the exit-code
default.

A test command that prints nothing at all on either run is protected by
neither mechanism -- no regex can match empty output, and there is
nothing to compare -- so a genuinely silent suite must be made to print
some real, discriminating evidence (even just an "N tests ran" line)
before either one can protect it.

`--require-baseline-evidence <regex>` is the opt-in safety net for a
suite neither built-in detector recognizes at all: when given, the
baseline's own stdout+stderr (concatenated) must match the pattern
before this run may go on to apply a mutant, whatever the exit code and
the zero-tests detectors said. A miss is
`status: "inconclusive"`, `reason: "baseline_evidence_not_matched"`,
exit `2`, `mutation_probe.result: "not_run"`; when either side of the
baseline's own captured tail was truncated, the warning names which
side, since a pattern that matched output outside the captured tail
would otherwise read as a plain, unexplained miss. The pattern is a bare
JS `RegExp` source with no flags syntax (fold `i`/`m`/`s` into the
pattern itself, e.g. `(?i)` is not supported); an unparseable one is a
usage error before the run ever starts. Unlike `--pass-regex`, this
option's compiled pattern deliberately stays flagless (no `m`) for
compatibility: `^`/`$` anchor to the WHOLE combined stdout+stderr buffer,
not to each line. A pattern copied from a `--pass-regex` recipe
(`^OK \(` matching a summary line that is not the buffer's very first
line) therefore silently misses and reads as a plain
`baseline_evidence_not_matched`. Prefer an unanchored pattern (drop the
leading `^`), or use the explicit line-start workaround `(?:^|\n)OK \(`
when the summary must begin a line. For example:
`--require-baseline-evidence '(?:^|\n)OK \('`. Available under `--plan`: a plan
runs every mutant against ONE shared baseline, so there is no
two-sources conflict for this flag to referee; like `--allow-outside`
and `--env` there is no
plan-file key for it, so it is command-line only, and it gates the
plan's own baseline the same way it gates a single probe's -- a miss is
the plan's own top-level `status: "inconclusive"`, `reason:
"baseline_evidence_not_matched"`, before any mutant of the plan is
reached. Once given AND matched against the
baseline, it is also the escape hatch for the generic fallback above: a
quiet, deterministic runner with real, non-empty, non-summary output on
both runs (`node --test --test-reporter=dot`'s bare `..`, for example)
is exactly what this flag exists to vouch for, so a genuine `survived`
of such a runner is reported as `survived`, not second-guessed by the
fallback -- without the flag, the SAME command reads `inconclusive`/
`no_tests_executed` by design (no way to tell "ran nothing" from "ran
the same thing twice" without the caller's own evidence).

`--pass-regex <regex>` (plan files: `passWhen: { "regex": "<pattern>" }`,
the same thing) is an opt-in success PREDICATE, not another gate: once
given, it REPLACES the exit code as the verdict for both the baseline
and every mutant run -- "test passed" is the regex matching that run's
own combined stdout+stderr, "test failed" is the regex absent, whatever
the exit code says. It exists for a runner whose exit code alone cannot
be trusted at all, the motivating case a shell-out gate cannot fix:
phpunit 9.6 exits `1` on a fully green suite because of deprecation
notices, so every probe against it reports `baseline_failed` without
this flag, and a `sh -c '... | grep -q "^OK ("'` wrapper "fixes" the
baseline only by losing the mutant run's own exit-code signal (a crash
and a genuinely failing test then look identical). With `--pass-regex
'^OK \('` against that same suite: the baseline passes despite its
exit `1` (a `warnings` entry names the exit code, so the override is
visible rather than silently swallowed), and a mutant that flips the
runner's own output to `FAILURES!` is killed, exactly as it would be
under the exit-code default. The pattern is a bare JS `RegExp` source
with no flags syntax to write yourself: JS `RegExp` has no inline-flag
form at all, so there is nothing to "fold `i`/`s` into the pattern"
with beyond hand-rolling the equivalent -- a case-insensitive match
becomes a character class (`[oO][kK]` rather than `(?i)ok`), and
Node 23+ additionally supports scoped inline modifier groups
(`(?i:ok)`) for a runtime guaranteed to be at least that version. An
unparseable pattern (on the command line, or in a plan file's
`passWhen.regex`) is a usage error before any run starts. Unlike
`--require-baseline-evidence`, the compiled pattern always carries the
`m` flag: `^`/`$` anchor to each LINE of the combined stdout+stderr
buffer, not only to the buffer's very first/last character, so a real
runner that prints something ahead of its own summary line (phpunit's
own version banner, before the green `OK (...)` line the recipe above
matches) still matches. `(?m)` is NOT a redundant-but-
harmless no-op here: it is not valid JS `RegExp` source at all (there
is no inline-flag syntax to parse it as), so it is rejected as a usage
error like any other unparseable pattern -- the `m` flag is simply
never needed, since it is already always on. Given on both the command
line and inside a `--plan` file at once, the command-line value wins,
the same precedence `-i`/`--expect`/`--timeout` follow against their own
plan-file counterparts. A miss -- the pattern given but absent from a
run's own combined output -- gets its own `warnings` entry naming the
pattern and the log path (and, when either side of that run's own
captured tail was truncated, the same truncation caveat
`--require-baseline-evidence`'s own miss carries) on the BASELINE path,
where a miss is always the reason the run refuses. On a MUTANT run a
miss is the routine, expected outcome under `--expect fail` (the
predicate agreeing the mutant broke the suite, exactly like every
killed mutant of an N-mutant plan), so warning on each one would fill
`warnings` with N near-duplicate entries instead of N findings: there
the miss warning fires only for an AMBIGUOUS miss -- the exit code reads
`0` while the predicate reads "failed" (the process and the predicate
disagree), or `--expect pass`, where a miss still means the mutant was
KILLED (the predicate reads FAILING regardless of `--expect`) but that
killed verdict VIOLATES the expectation. A textbook kill -- real
non-matching output, a non-zero exit code, under `--expect fail`, and
(when the captured tail was truncated) a full on-disk log that also
never matches the pattern -- carries no miss warning at all.

A truncated captured tail on the mutant path is not left as pure
speculation: rather than warning that the pattern "may have matched
output the run never captured," a miss whose captured tail was
truncated is checked against that run's own full, untruncated log on
disk (`test.logPath`, the same file every result already points at).
When the full log also never matches the pattern, the truncation was
never actually ambiguous, and the miss carries no warning at all (the
same as a textbook kill). When the full log DOES match outside the
captured tail, the verdict this run actually earned is `survived`, not
`killed` -- the full log is authoritative, so the verdict is corrected
rather than merely flagged, and the warning names the correction (a
mutant run cut short by a signal, see the 128 + N band paragraph below,
names the verdict after this correction, not the one read before this
check ran). The read itself is skipped, and the old,
unresolved caveat kept exactly as before this check existed, in four
cases: the full log cannot be read back at all (the file was removed),
an internal log write failed mid-run, the run's own stdio capture may be
incomplete (the separate incomplete-output warning), or the file is
larger than 2 MiB, the size bound this package will read into memory
for the check -- none of the four leaves an on-disk file this check can
trust to rule a match out.

`--pass-regex` is independent of `--require-baseline-evidence`: the two
answer different questions and may be given together, one without the
other, or neither. `--require-baseline-evidence` stays a GATE on the
baseline only ("may this run go on to apply a mutant at all", checked
once, before the first mutant) and never touches a mutant's own verdict;
`--pass-regex` decides the VERDICT itself, for the baseline and for
every mutant run alike. Given together, the evidence regex is checked
first (a miss still refuses `baseline_evidence_not_matched` before any
mutant runs, whatever `--pass-regex` would have said), and once it
matches, `--pass-regex` -- not the exit code -- decides the baseline's
(and then each mutant's) own pass/fail. Given only
`--require-baseline-evidence`, verdicts are still read from the exit
code exactly as before this option existed; given only `--pass-regex`,
there is no evidence gate to satisfy at all, and the regex alone
decides every verdict; given neither, behavior is entirely unchanged.

A test command's own output can go silent in a way no exit code
distinguishes from a real failure: a mutant run that crashes SILENTLY
(a segfault, an uncaught exception before the runner's own reporter ever
printed anything) produces no output at all on either stream, and
`--pass-regex` cannot match empty output any more than a real failure's
non-matching output -- both read as "failed", and as `killed`, whichever
`--expect` was given. The two are NOT the same finding, and the
envelope keeps a SILENT crash distinguishable: `test.exitCode` is never
dropped from the result just because `--pass-regex` is in charge of the
verdict (a crash's unusual exit code, e.g. `2`, differs from whatever
exit code a real failing run of that same command uses), and a mutant
run with `--pass-regex` set that produced no output on EITHER stream at
all gets its own `warnings` entry naming the crash outright, distinct
from the plain "matched despite a non-zero exit code" warning above and
from the plain "did not match" miss warning above. A caller that cares
checks `test.exitCode` together with empty
`test.stdoutTail`/`test.stderrTail` to tell a SILENT crash apart from a
run that printed real (non-matching) output. This only ever catches a
crash that produced no output at all: an uncaught exception that prints
its own stack trace to stderr before the process exits (an ordinary
`throw`, not a segfault) exits non-zero with real, non-empty output and
is `killed`, whichever `--expect` was given, with an envelope indistinguishable
from a real failure of that same command -- neither carries a miss
warning, since neither miss is ambiguous; nothing in this package tells
the two apart, and a caller who needs to must read the log itself.

`--pass-regex` is a PREDICATE over output, not a process-health check: a
runner that prints its full green summary and then crashes during its
own teardown (after the reporter already wrote `OK (...)`) is read as a
pass, exactly as a naive `grep` wrapper would read it -- there is no way
for an output-only predicate to see past a crash that happens after the
evidence it looks for was already printed.

One shape IS ruled out, though the predicate alone could not tell: a run
that reported NO exit code at all. `--timeout` killing a hanging run, or
a kill from outside this probe reaching the run's own process-group
LEADER -- the `sh -c` wrapper each `--pre`/`-t` command runs under, which
`exec.ts` starts in a process group of its own -- leaves `exitCode:
null` (with `timedOut: false` for the second shape), a run that measured
nothing whose partial output printed before dying may well match the
pattern anyway. Neither side reads such a run as a pass: the BASELINE
refuses `inconclusive`/`baseline_failed`, with the signal case named in
its own `warnings` entry (`baseline.timedOut` and a `null`
`baseline.exitCode` tell the two apart in the envelope), and never as
`baseline_evidence_not_matched`, which is a finding about a pattern
rather than about a run that never finished; a MUTANT run reports
`inconclusive`/`timeout` -- one reason for both shapes, with the signal
case likewise named in `warnings`, since `reason: "timeout"` beside
`test.timedOut: false` would otherwise read as this package's own bound
having fired. This holds with or without `--pass-regex`: under the
exit-code default a `null` exit code is not `0` either, which would
otherwise read as "the test failed" and, under `--expect fail`, certify
a kill the suite never actually made.

What that does NOT cover is a kill the wrapper shell SURVIVES, which is
the everyday shape of most of the examples usually reached for: an OOM
killer picks the memory hog (the test process), not the shell above it,
and a `kill <pid>` aimed at the runner leaves the shell running too.
Whether the shell then reports the death at all, and how, depends on what
runs after the killed command in the `-t`/`--pre` STRING itself, not on
this package: a script whose LAST command is the one killed (`node
runner.js; exit $?`) reports the signal death the way any POSIX shell
reports one, as exit code 128 + N (`137` for SIGKILL); a script whose
last command still runs and succeeds afterward (`node runner.js; echo
done`) or a pipeline (`node runner.js | tee log`) reports THAT command's
own exit code instead -- typically `0` -- with no warning of any kind,
since nothing in the envelope distinguishes it from a genuinely green
run; and the single bare command most `-t`/`--pre` values actually are
(`node runner.js`, nothing after it) is `exec`'d by the `sh -c` wrapper
in place of itself on the shells this package has been measured against
(`/bin/sh` on macOS and Linux), so a kill on it reaches the process-group
LEADER after all and lands in the no-exit-code case just above (refused), never
in the 128 + N one. Only the first of these three shapes is an ordinary
non-zero exit code that never reaches the no-exit-code handling above,
and under `--pass-regex` -- which means "ignore the exit code" by
construction -- a green summary line printed before the kill still reads
as a pass there, the same way the green-then-crash shape above does. It
is one more inherent limit of an output-only predicate rather than a gap
this package closes: nothing distinguishes `137` from a shell reporting
SIGKILL from `137` chosen by a runner exiting on its own, and the `echo
done`/pipeline shape is a plain limit with no warning at all, named here
rather than closed. Both verdict directions WARN on the band, though,
whenever it IS reported: an exit code in the 128 + N band (`129` through
`192`: 128 plus every signal number a POSIX system can deliver, the 1..31
macOS and Linux share plus Linux's real-time signals 32..64) gets a
`warnings` entry naming the code, the signal number it would encode, and
that the run may have been cut short. On the PASS direction (a
`--pass-regex` match despite the code) it takes the place of the plain
"matched despite a non-zero exit code" entry every other non-zero code
gets; on the FAIL direction (the plain exit-code default, a
`--pass-regex` miss, or a baseline-side refusal such as
`no_tests_executed` or `baseline_evidence_not_matched`, or a mutant run
the zero-tests detector overrides to `inconclusive`) it is an
additional entry naming that refusal or reason, since a failing run with an
out-of-band non-zero code carries no warning at all. The verdict is
unchanged either way (a killed mutant stays `killed`, a
matching mutant run stays `survived`); the warning exists so a reader has
something to check. A runner that exits `137` of its own accord, nothing
killed at all, gets the same warning, since the exit code cannot tell the
two apart.

Node's `--test` with `--test-reporter=dot` (or any reporter besides the
default `spec`/`tap` shapes) remains invisible to the detectors. Vitest
JSON is recognized only when one captured stream is a complete, internally
consistent JSON summary; malformed, truncated, and JSON-looking log
fragments are deliberately left unknown. Node's `--test-name-pattern` matching no test
name is a second, reporter-independent gap: the file itself still counts
as "a test" in node's own summary (`tests 1`), so the zero-count check
never fires for a name-filter miss even under the default reporter.
No reporter-independent Node signal distinguishes that case from a
legitimate top-level assertion, which has the same `tests 1`/`pass 1`
summary. `--require-baseline-evidence` remains the remedy for the Node
limitation and for any unrecognized custom reporter.

pytest's final summary line is recognized in both forms it prints: the
bare `-q` form (`3 passed in 0.01s`) and the default verbosity's
`=`-padded banner form, with the count list spelled out in any order
pytest prints it (`passed`, `failed`, `error`/`errors`, `skipped`,
`xfailed`, `xpassed`, `warning`/`warnings`, `deselected`). Recognition
here is what makes a green pytest survivor stable: that line carries
wall-clock timing digits (`95 passed in 0.08s`), so two runs of the
same green suite are byte-identical only by chance, and a survivor's
`survived`-versus-`inconclusive` outcome used to ride on that chance.
With the line recognized, neither the zero-tests detectors (nothing
zero about `95 passed`) nor the generic byte-identical fallback (which
only ever fires for output no detector recognizes) second-guesses the
run, on either side of the `--expect` split. A timing of a minute or
more keeps the line recognizable too: pytest then appends its own
` (H:MM:SS)` form right after the seconds (`1 passed in 61.15s
(0:01:01)`, captured real), and that suffix is part of the accepted
timing tail in both the counted summary and the `no tests ran` line.
ANSI-coloured pytest output (`--color=yes`) is not recognized: its
escape codes break the anchored summary line, so such output keeps the
old fallback behaviour (the generic byte-identical comparison)
unchanged.

`go test`'s package result line is recognized too: `ok <pkg> <time>s`,
`ok <pkg> (cached)`, `FAIL <pkg> <time>s`, with or without the `-cover`
tail, at a line start and with both separators inside the line. A second
run of the same plan prints the `(cached)` form on both sides, so the two
tails are byte-identical; recognizing the line keeps the generic fallback
away and a green go mutant reads `survived` on every run. Go also has a
zero-tests detector: when EVERY package result line carries go's own
`[no tests to run]` marker (`ok <pkg> 0.1s [no tests to run]`, a `-run`
or name filter that matched no test inside a package that has tests,
exit `0`), or when the only package lines at all are go's `[no test
files]` headers (`? <pkg> [no test files]`, no `_test.go` anywhere, exit
`0`), the run is read as `not_run`/`no_tests_executed` -- a baseline
refused, a mutant run's verdict overridden -- like every other detector.
A package line without the marker vetoes the reading, so a package that
ran next to one that did not is a real mixed run and stays a verdict, and
a `--- ` test line vetoes it too; a `[build failed]`/`[setup failed]`
line belongs to the build-failure reading below, not to this one. This
reading alone among the detectors here rests on a line being ABSENT (any
vetoing package or test line), and a detector that only ever sees the
captured tail cannot tell "absent" from "scrolled out", so the go reading
NEVER fires when the run's own captured tail was truncated
(`stdoutTruncated`/`stderrTruncated`, see the truncation paragraph
above): a real `go test ./...` that printed one `ok <pkg> <time>` line
followed by more than 60 no-test lines has lost exactly the line that
vetoed the reading, and keeps its verdict instead of being refused as
`no_tests_executed` (or, on a mutant run, overridden). The gate cuts
both ways: a go run that genuinely executed nothing but whose tail was
truncated for the same reason -- a `go test -run XNoMatch ./...` over
more than 60 packages, every package line carrying `[no tests to run]`
yet the tail cut past 60 lines -- is NOT detected either and keeps its
verdict, because a truncated tail of only-no-test lines is
indistinguishable from one that also dropped a line that ran. That
unreadable-on-a-truncated-tail case is what `--require-baseline-evidence`
covers: give it a pattern the run must print before any verdict, so an
empty or unreadable baseline is refused even when the go reading stays
silent on a truncated tail. A go
package line also counts as a test runner summary for the tsc
build-failure rule, so a type error printed next to it is not reported as
a build failure.

With no `--timeout` given and a test command that looks like a whole test
suite rather than one targeted file -- `npm test`, `npm run test`/`npm
run test:<anything>`, `yarn test`, `pnpm test` (each with nothing after
it but flags, a bare `--` argument separator judged the same way as any
other token: it is flag-shaped in its own right (it starts with `-`), so
it never by itself disqualifies a command from looking full-suite, and
whatever follows it is judged by this exact same rule, token by token --
there is no separate stripping step anywhere in this matcher, so `npm
test -- --coverage` is still full-suite while `npm test --
test/x.test.ts`, a real file forwarded through it, is not), or
`vitest run` (bare, through `npx` or not) with nothing after it but
flags, `-t <pattern>` and a forwarded `--` included by the same rule, so
`npx vitest run -- --coverage` also counts as full-suite -- `probe`
prints one line to stderr
before the baseline starts, naming that the baseline and the mutant run
the command serially with no time bound and that `--timeout` caps each
run: worth knowing before a probe over, say, `npx vitest run --coverage`
sits for minutes running the whole suite twice. A targeted command such
as `vitest run test/x.test.ts` (a file argument after `run`) or
`npm test -- test/x.test.ts` prints nothing; passing `--timeout` also
suppresses it, whatever the command looks like.

Where the hint goes depends on the output. When the output is the JSON
envelope (no `-f text`, no `--summary`/`--print`/`--report`), it is
appended to the envelope's `warnings`, after any warning the probe itself
raised, and nothing is written to stderr, so `2>&1 | <json parser>` reads
one valid document. For `-f text` and the views it stays one stderr line
printed before the baseline starts, because a person watching the run
needs it before the wait, and it is not part of the printed text. A
`--plan` run prints no hint in either place.

## Signals, locks and recovery

Every `--pre`/`-t` invocation runs in a process group of its own, and the
timeout, `SIGINT`, and `SIGTERM` all signal that whole group: the timeout
sends `SIGTERM` and escalates to `SIGKILL` after a short grace (also when
the command itself ended on the `SIGTERM`, since a descendant that ignores
it is still in the group; the result is held back until that `SIGKILL` is
sent or nothing of the group is left), while a signal sends `SIGKILL`
outright. A worker the command spawned
therefore dies with it instead of outliving the run while still holding
its stdout and stderr, which is what would otherwise stretch a bounded
run to the descendant's own lifetime and leave a process writing to the
target while the restore is happening. What that does not cover is a
descendant that puts itself in a process group of its own: it is out of
reach of the group signal, and the run then settles a short grace after
the command's own process exits rather than waiting on the pipes. A run
that settles that way may be missing whatever was still in flight on
those pipes, and both `probe` and `verify` say so in a warning instead of
presenting the captured tail as the whole output. On the signal path
specifically, the restore paragraph below does not stop at this flush
grace: it waits further, and bounded, for the pipes to actually close
before treating the restore as final.

A probe stopped by `SIGINT`/`SIGTERM` restores the target before it does
anything else. Whatever child was in flight (a `--pre`, a `-t`, the
`git apply` of a `-p` mutant, or one of the git calls the `worktree`
sync makes) is killed with `SIGKILL` on its whole
process group; the handler then waits, bounded, for that child's stdio
to truly close, not merely for the run's own promise to settle (which
the flush grace above can do early), and only then copies the backup
back and hash-verifies it. The restore is therefore the last write to
the target for every process still in the command's own process group,
including one that traps `SIGTERM` and an interrupted `git apply`. A
descendant that left the group is covered too, for as long as it holds
the command's stdio open: the same bounded wait applies to it. One that
both leaves the group and detaches its own stdio, or that writes after
the bound expires, is beyond what this wait can cover. In that bounded
case the target is still restored, but the marker (and its backup) are
kept rather than removed, even though the restore itself already
landed: a write that lands later would otherwise leave no trail, so the
marker stays, `doctor` reports it, and the next `probe` on that target
recovers from the hash-verified backup the same way it already does for
any other in-flight marker.

What the caller sees splits by caller. The exported `probe()` (or a
library caller's own abort) returns `status: "inconclusive"`,
`reason: "aborted"` in either phase, never a `killed`/`survived` verdict:
the interrupted test child exits non-zero, which under `--expect fail`
would otherwise read exactly like a mutant the suite caught. A baseline
stopped the same way is `aborted` rather than `baseline_failed`, for the
same reason: nothing was learned about the test, the run was stopped. The
CLI never prints that envelope: on a signal it restores, releases the
lock, and exits `130` or `143` with no output, because a signal is the
operator saying stop rather than asking for a result.

Probes are serialized against each other by a lock file outside the
repository (`$AGENT_PRIMITIVES_LOCK_DIR` or
`<tmpdir>/agent-primitives-<uid>/locks/`, created `0700` and owned by the
current user), keyed on the repository's work-tree root: an `inplace`
probe mutates the one working tree that every probe in that repository
builds and tests in, so two of them are not independent even when their
target files differ. Outside a repository there is no shared tree, and
the lock is keyed on the target file itself. A second probe started while
one is running is refused rather than queued: `status: "inconclusive"`,
`reason: "probe_in_progress"`, exit `2`. A lock directory this process
cannot trust (wrong owner, unwritable, a symbolic link, group- or
world-writable, or a created level owned by another user) gets
`reason: "lock_unavailable"`, exit `2`, instead of a raw filesystem error.
The lock directory is built level by level and checked the way the log
directory is: on the default location (`<tmpdir>/agent-primitives-<uid>/locks`,
or an `AGENT_PRIMITIVES_LOCK_DIR` below that per-user level) an existing
per-user level is checked too (owner, mode, not a link) before anything is
created inside it and again at the end; an `AGENT_PRIMITIVES_LOCK_DIR`
elsewhere has its existing ancestors used as given, like `-l`. The in-flight marker is written the same way for every
umask: into that checked directory, as a new file with mode `0600`
(created exclusively, never through a link) that then replaces the
marker by `rename`, so a link planted at the marker path is replaced and
not followed, a repeated write for one target still works, and a reader
never sees half a marker. No temp file is left behind when the write or
the rename fails. As for the log directory, the time between the last
check of the lock directory and the create by path remains (Node has no
`openat`). If a probe is killed outright (`SIGKILL` or a
crash) mid-mutation, it leaves an in-flight marker behind; the next
probe on that same target recovers automatically (restores from the
recorded backup, verifies by hash, adds a `recovered_stale_probe`
warning) when it can prove two things: that the file is still in the
exact mutated state the marker describes, and that the recorded backup
still hashes to the pre-mutation content the marker recorded. That second
check happens before any copy, because the copy is destructive: a backup
that no longer matches would otherwise be written over the target,
destroying the only remaining copy of the mutated file. A `SIGKILL`
between a deletion mutant's real apply and the marker's own removal
leaves this same shape behind, only with the target genuinely absent
rather than mutated in place (the marker's `mutatedHash` is the
deletion sentinel, never a real content hash): recovery there is the
same proof against the backup, then recreating the file, and any
directory removed with it, from that backup -- rather than waiting on a
mutated-content hash that will never appear. This recovery restores
content only, never modes: it runs in a later process than the one that
took the backup, and the marker records hashes alone, so the mode the
target (or a recreated directory) had before the mutation is not
knowable from anything left on disk. The in-process restore of a probe
that was not killed does put modes back, because it recorded them
itself before mutating anything.

When either proof fails, the probe refuses with
`reason: "stale_probe_marker"`, leaves the target exactly as it found
it, and names the backup path for a human to inspect -- by hand, either
`git checkout -- <file>` (when the target is tracked and unmodified
upstream of this marker) or copying the named backup back into place.
The backup lives under the probe's own `--log-dir` (a per-run scratch
directory, not something a crash is guaranteed to have left behind);
when it is gone, automatic recovery is not possible and the warning
says so and names the marker file itself instead -- delete that file to
clear it manually.

`agent-primitives doctor` also reports any such marker left for the
current repository, and applies the same proofs before it says anything
about automatic recovery: it hashes the recorded backup and compares
the target (an absent target counts as the mutated state for a marker
whose `mutatedHash` is the deletion sentinel, and for no other), points
at re-running `probe` only for a marker the next probe would really
recover, and names both the marker file and the backup it points at for
every other one, since that backup may be the only remaining copy of
the target's pre-mutation content. It compares the marker's target
against the current repository with both paths fully resolved, so a
symlinked ancestor cannot hide a marker that is really there.

The target file is backed up immediately, before the baseline ever runs,
and the backup is verified against the file's pre-mutation hash; a backup
that does not match is `status: "inconclusive"`,
`reason: "backup_verification_failed"`, exit `2`, before anything is
mutated. If the baseline itself fails and also rewrote the target, the
backup is kept rather than discarded, and a warning names it: it holds
the only remaining copy of the target's pre-baseline content. After
the baseline passes, the target is re-hashed; if it no longer matches
(a formatter or codegen step run as part of the baseline rewrote it),
the probe aborts with `status: "inconclusive"`,
`reason: "target_changed_during_baseline"`, exit `2`, before any
mutation or marker is created, and leaves the target exactly as the
baseline run wrote it (never restored, since that write was not this
probe's own).

A failed restore (the backup or the target became unwritable) is
terminal: `status: "inconclusive"`, `reason: "restore_failed"`, exit `2`,
never a `killed`/`survived` verdict, with a warning naming the absolute
backup path. When a regular file is at that path the warning says the
original content is preserved there; when none is (the test command
removed the log directory, say) it says `the backup is missing at backup
path <path>` and does not claim anything is preserved. Both wordings
hold for the ordinary restore, the emergency restore after an unexpected
error, and a plan's stop with `reason: "target_not_restored"`; only
existence is looked at, never content. The in-flight marker is left in place on a failed restore
(deliberately, for the same manual recovery described above) and removed
only once a restore is hash-verified.

A mutant whose applied content does not hash to what the dry run
predicted is `status: "inconclusive"`, `reason: "apply_hash_mismatch"`,
exit `2`, carrying `mutation_probe` with its real `restored_verified`:
the mutation is undone and the restore verified first, and the mismatch
is reported as a verdict the caller can read rather than raised as an
error.

`--file` naming a path that does not exist is `status: "usage_error"`,
`reason: "file_not_found"`, exit `2`, with the resolved path in a
warning. `-p, --patch` combined with `--allow-outside` is rejected
outright as `status: "usage_error"`,
`reason: "patch_allow_outside_unsupported"`, exit `2`: a patch's own
relative paths could otherwise escape the scratch directory used for its
dry run. `-p` touching two or more paths with no explicit `--file` to
say which one is the target is `status: "usage_error"`,
`reason: "patch_file_ambiguous"`, exit `2`. `-p, --patch` naming a path
that cannot be used (missing, not a regular file -- a directory, a
FIFO, a socket -- unreadable permissions, or larger than the 8&nbsp;MiB
`PATCH_MAX_BYTES` cap) is `status: "usage_error"`,
`reason: "patch_not_readable"`, exit `2`, decided once up front from the
path's metadata alone (a `stat` for the kind of file and its size, an
access check for the permissions; nothing in this process ever opens the
patch, so a FIFO cannot block it and a large file is never loaded) and
before the containment check, the lock, the in-flight marker or any
worktree, so a refusal leaves nothing behind and applies the same
whether `--file` was given explicitly or is derived from the patch.

Three environment variables exist for the package's own tests, not for
callers, and none of them makes a wait longer than its limit:
`AGENT_PRIMITIVES_STDIO_WATCH_BOUND_MS` (how long the pipes of a run that
settled early are still watched; 10000 ms by default and at most),
`AGENT_PRIMITIVES_SIGNAL_SETTLE_BOUND_MS` (the signal handler's bounded
wait described above; 2000 ms by default and at most, and always below the
watch bound) and `AGENT_PRIMITIVES_TEST_HANDLER_DELAY_MS` (a pause of the
signal handler before the restore; none by default, at most 2000 ms). A
value that is not a positive number changes nothing.

## Two probe traps

- A name filter inside the test command belongs to the test runner, not
  to this CLI: `-t`/`--test` here takes the whole test COMMAND, and a
  runner's own name filter written inside that command (vitest's and
  jest's `-t`/`--testNamePattern`) is interpreted by the runner. For
  vitest and jest it is a regular expression, so a test name containing
  a regular-expression metacharacter (`(`, `[`, `|`, `.`, `+`, `*`, `?`,
  `\` and the rest) can select the wrong tests, or none at all, while
  the run still exits `0`. Escape the metacharacters, or name the whole
  test file in the command instead of filtering by name. A filter that
  selects NOTHING is already refused at the baseline as
  `no_tests_executed` for the runners the zero-tests detectors recognize
  (vitest, node's `--test`, PHPUnit, pytest, go; see the paragraph on a baseline
  that exits `0` but never actually ran a test, above), and
  `--require-baseline-evidence` is the opt-in safety net for any runner,
  including jest and every other one the detectors do not recognize.
  Nothing detects a filter that selects the WRONG tests on its own: pin
  what you expect in `--require-baseline-evidence` (a pattern naming the
  count you expect, for example `Tests +4 passed`), or read the
  baseline's own output (the log at `baseline.logPath`) to confirm that
  the tests you meant to exercise actually executed.
- A mutant must still compile under the project's own build whenever
  `--pre` builds before the test runs: a build failure there is
  `status: "inconclusive"`, `reason: "pre_failed"`, never a verdict. A
  condition the compiler uses for type narrowing is a common trigger:
  replacing it outright with a bare literal (`if (false) {`) can leave
  the branch using a type the compiler can no longer prove. Mutate the
  condition's substance instead, so the mutant still type-checks: change
  a comparison operator (`-M 'n > 0' -w 'n >= 0'`), make a predicate's
  callback return a constant (`.some(() => false)`), or change the value
  the branch returns. Negating a narrowing condition is not such a
  mutant: it can break the narrowing the same way the literal does.

  Mutants that do not compile: when `--pre` passed on the baseline and
  fails on the mutant, the warning says the mutant does not build and
  quotes a few lines of the captured `--pre` output: its first lines,
  or, when the output was longer than the captured tail, its last
  lines, where compilers print the error. Under strict TypeScript
  settings (`noUnusedLocals`, `noUnusedParameters`) a mutant that stops
  using a variable, parameter or import fails with TS6133 (TS6192 when
  every import of a declaration becomes unused, TS6196 for an unused
  type) even though it is otherwise valid. Keep every name in use:
  `cond && false` instead of `false`, `[a, b][1]` instead of `b`, or
  change a literal the code compares against (`.endsWith(".php")` to
  `.endsWith(".nophp")`).

  Build failures inside the test command: a mutant that does not
  compile can also fail the test command itself (`go test` compiles the
  package first; a `pretest` `tsc` step; vitest transforming a file),
  and a non-zero exit would read as a kill although no test ran. The
  probe reads the output of the mutant run (the captured tails, or the
  full run log when a tail was truncated; see below for when that log
  cannot be used) and, when it shows the build broke, reports
  `mutation_probe.result: "build_failed"` (`status: "inconclusive"`,
  `reason: "build_failed"`, exit `2`) instead of `killed`. Three output
  shapes are recognized: `go test`'s `FAIL <pkg> [build failed]` /
  `[setup failed]` (unless a test also failed somewhere in the same run,
  in which case a test observed the mutant); a `tsc` diagnostic in tsc's
  own format at the start of a line (`path(line,col): error TS<code>:` or
  `path:line:col - error TS<code>:`, the path carrying no colon) in
  output that carries no test-runner summary and no clear sign of a test
  having run; and a vitest run that
  could not transform or load a test file (`Transform failed`,
  `[PARSE_ERROR]`, `Failed to load url`, `Failed to resolve import`,
  `Cannot find module`, or a `SyntaxError` with no stack frame in user
  code, so a `JSON.parse` failing at import stays a kill) and ran no test
  at all (`Tests  no tests`). Output that also shows a zero-tests shape is
  still reported as the build failure.

  What counts as a sign of a test having run, for the tsc rule, in three
  outcomes. No sign: a build failure. Clear evidence: the run stays
  `killed`. These are clear: a failure marker line (`FAIL`, `FAILED`,
  `not ok`, `--- FAIL`, a `✗`, `✖` or `●` mark, an `AssertionError`), a
  PHPUnit numbered failure, JUnit `<testcase>` or `<failure>`, a jest
  `Tests:` totals line, and a TAP `ok N` line inside a TAP stream (a
  `TAP version` line, a `1..N` plan, `# pass` or `# fail`). Not
  evidence: lines that are themselves tsc diagnostics (a root-level
  `AppError.ts` is a path, not an error), eslint's `✖ N problems` line, a
  bare `Error:` line, pnpm's `ERR_PNPM_*` footer and `×` line, and a
  `ok 1 - ...` line outside a TAP stream. Only weak evidence, a named
  error line such as `TypeError:` or `TSError:`, is the third outcome: the
  run stays `killed` but is marked. The row reads `killed (build
  detection ambiguous)`, `mutation_probe.build_detection` is
  `"ambiguous"` with the matched line in `build_detection_detail`, a
  warning names the mutant and that line, `--summary` counts it on a
  `build-failure detection ambiguous for N killed mutants` line and in
  `build_detection_ambiguous=N` on its totals line, and its
  `--report mutation-probes` item carries the reason `build detection
  ambiguous: <the matched line>`. An ambiguous run is never turned into
  `build_failed`; check its log, or use the opt-out below.

  Where that warning lands: in the single form it is one of the
  envelope's top-level `warnings`. In a `--plan` run it is one of the
  mutant's own, `plan.results[i].warnings`, which a reduced envelope cuts
  together with the row. A plan therefore also carries one top-level
  warning, `build-failure detection could not settle N killed mutants (by
  plan index): ambiguous for #3, #7; skipped for #5; ...` (at most 20
  indices per kind, then `(and M more)`), and `plan.summary` counts the
  marked kills in `build_detection_ambiguous` and
  `build_detection_skipped`. Top-level `warnings` and `plan.summary` are
  both held out of the reduction, so a marked row that was cut from
  `plan.results` is still named and counted.

  A marked kill (ambiguous, or skipped as described next) is always
  carried by these: the envelope's top-level `warnings`; in a `--plan`
  run, `plan.summary.build_detection_ambiguous` /
  `build_detection_skipped` (in the full result when the envelope is
  cut back to its fixed fields, where the top-level warning remains); `mutation_probe.build_detection` on its row
  (in the full result when the reduction cut the row); the `reason` of
  its `--report mutation-probes` item; and the `--summary` totals line.
  The row text and the detection lines of `--summary` are printed when
  they fit `-m`, a `--print` projection shows only the fields it names,
  and a `--report` array cut by `-m` drops whole items and says so on
  stderr (see [Compact
  views](#compact-views---summary---print-and---report)).

  When a tail was truncated the full run log is read instead of the
  tail, and a log that cannot be used leaves the verdict `killed` but
  marked: `mutation_probe.build_detection` is `"skipped"`, the row reads
  `killed (build detection skipped: <cause>)`, `--summary` counts it on a
  `build-failure detection skipped for N killed mutants` line (and not on
  the `not available` line as well, whatever its truncated tail shows)
  and in `build_detection_skipped=N` on its totals line,
  its `--report mutation-probes` item carries the reason `build detection
  skipped: <cause>`, and the warning (placed as described above) names the
  cause: the log is larger than the 2 MiB read bound
  (`log too large`), writing it failed (`logWriteFailed`, `log write
  failed`), the output may be incomplete (`outputMayBeIncomplete`,
  `output may be incomplete`), or it could not be read (`log
  unreadable`).

  Limits follow from reading output. For vitest, narrow the test
  command to the test files that import the mutated module: a load
  failure beside other files whose tests ran reads as `killed`, because
  some test ran. A test command that IS a compiler or type check (a
  type-level test suite run as `tsc --noEmit`) prints exactly the
  diagnostics a real kill prints, so it needs the opt-out,
  `--no-build-detect` (a plan: `build_detect: false`, plan-wide or on a
  mutant; a mutant's value wins, then the command line, then the plan's,
  then on); with it a failing run keeps the plain `killed` reading. (The
  `go test` markers are not a compiler's diagnostics, so a plain
  `go build` or `go vet` step carries no marker and the opt-out changes
  nothing there.) These tsc shapes are not recognized, so the run stays
  `killed` and `--summary` says the toolchain was not covered: drive-letter
  absolute paths (`C:\src\a.ts(1,2): error TS...`), output prefixed
  by a runner (`web:build: `, `@scope/pkg: `, `packages/a test: ` from
  `pnpm -r`) and global diagnostics without a path (`error TS6053:`).
  The evidence rule reads lines, not their author: a failure marker
  printed by a wrapper script, a task runner or a preflight step (an
  `echo 'FAILED: typecheck'`, an ora or listr `✖` line, a complete TAP
  stream from a preflight check) counts as a test having run, so a tsc
  error beside it stays a plain `killed`. Run tsc through `--pre` for
  such a command (a compile error is then `pre_failed`), or narrow the
  test command to the runner itself. Likewise, when tests ran and passed
  before a later tsc step failed (`vitest run && tsc`), the output
  carries the runner's summary and the row stays `killed`. A `build_failed` mutant is neither met nor
  violated under `--expect fail`, and not met under `--expect pass`
  either (a mutant that never ran did not survive): it carries no
  `expectation`, is not counted in `met`, and keeps a plan from
  concluding. Rewrite it into a mutant that compiles. For any other
  toolchain the old reading stays (a compile error is a failing exit
  code, so `killed`); `--summary` says so on a
  `build-failure detection: not available for N killed mutants` line
  whenever a killed mutant's output matches none of the three.

## Compact views: --summary, --print and --report

Callers that only need the verdict used to parse the JSON envelope with
an ad-hoc script. Three flags replace that; all are views over the same
result, so the envelope schema, the exit code and the saved full result
(`result-full-*.json`, see [Output shape](output-shape.md)) are exactly
what they are without the flag. All work for a single probe and for
`--plan`, take precedence over `-f`, are bounded by `-m` (see below for
how), and are mutually exclusive: naming two of `--summary`, `--print`
and `--report` is a `usage_error` with exit `2` before anything runs, as
is `--summary` with `--print` alone. `--replayed` shapes only the
`--report mutation-probes` items, so giving it without `--report` is a
usage error too rather than a silently ignored flag.

What a run that stops early prints, by case:

- An argument or option error is raised before any probe work and prints
  the JSON `usage_error` envelope with exit `2`, as for every other
  command: an unknown `--print` field, an unknown `--report` kind,
  `--summary` together with `--print`, `--report` together with either
  of them, `--replayed` without `--report`, an invalid value, an invalid
  combination such as `--plan` with `--pre`. The envelope's `command`
  names the subcommand that was dispatched and whose parsing or action
  failed (`probe` here), or `unknown` when the failure happened before
  any subcommand was dispatched (an unknown subcommand, a bad global
  option such as `--max-chars x` given ahead of the subcommand name).
  Given `--summary` alone (no `--print`, no `--report`), a usage error
  of a command that supports `--summary` prints instead of the envelope
  one summary line, exit `2` unchanged:
  `totals: status=usage_error command=<command> reason=<reason> message=<message>`,
  with the message collapsed onto that one line. Whether that line
  stands in for the envelope is decided from the raw argv, so a
  `--summary` token appearing after the failing argument still gets it,
  and any `--print` or `--report` token (in any form, even one whose
  own value failed to parse) keeps the JSON envelope. Only a token in
  flag position counts: the argv is read left to right, the token after
  a value-taking option is that option's value (`--base --summary` names
  a ref called `--summary`; `--opt=v` carries its own value), and
  everything after a bare `--` is an operand. The same line
  stands in for the JSON envelope of a `hygiene`, `drift` or `verify`
  usage error given `--summary` alone; `patch` has no `--summary` and
  always gets the envelope.
- A refusal that names no mutant prints the `totals:` line (`total=0`)
  and a `note:` line. The note follows one precedence rule: an explicit
  `message` first, then the refusal's own text (every refusal that has a
  message carries it explicitly, at the site that appends the warning,
  rather than the summary picking it out of `warnings` by position),
  then the first warning that is not a `-n/--line` derivation notice,
  then that notice itself. A `-M/--match` run that derived its line
  pushed an informational `-n/--line derived ...` notice as that run's
  first warning, and a worktree link manifest warning can sit before a
  later refusal too; the `note:` of a refused run names the refusal, not
  one of those. (A defaults-file refusal cannot be one of those later
  refusals: it is itself a refusal, and it returns before any manifest
  link is read.) A refusal that has no message of its own to append
  (`probe_in_progress`, a failed worktree sync, a baseline gate
  refusal: `baseline_failed`, `aborted`, `baseline_evidence_not_matched`)
  carries a short description of the refusal as its text, without adding
  it to `warnings`: the note names the refusal (for a baseline gate, the
  gate, not whichever of its warnings came first) and the envelope's
  warnings are unchanged. The text is the `refusal` field of the
  `probe()` library result, which these five refusals now also set. An unreadable plan file, a manifest-link refusal and a
  single-probe `--file` outside the containment root each print their own
  refusal text as the note. A refused `--plan` whose never-run mutants
  are counted on the `totals:` line prints no `note:` line at all: the
  refusal text carried on a plan result is there for the library caller
  reading the result, not for the summary.
- A single-probe `mutant_not_applicable` refusal prints a `totals:` line
  that counts the mutant (`total=1 inconclusive=1`) and a `note:` line
  with its own warning (a derivation notice, if any preceded it, is not
  the note), ending with `line=<the line's content>` when
  the refusal carries `line_content`. In a `--plan` the same refusal is
  an ordinary mutant line (`inconclusive(mutant_not_applicable)`) whose
  id is `file:line` like every other line (the line is known even when
  the target text was not found on it), with `log=-` when the dry run
  left no log and a trailing `line=<the line's content>` column when the
  refusal carries `line_content`.
- A refusal or failure that concerns a mutant prints that mutant's
  `not_run(...)` line, or `not_run` with the reason in `totals:`, and the
  `totals:` line with `not_run=1`, and no `note:` line: a failing
  baseline or a `--pre` failure (single and `--plan`), a `--plan` mutant
  whose file lies outside the root.
- `--print` prints its one JSON line in every case that is not an
  argument error, with `null` for a field the run did not produce.
- `--report mutation-probes` prints its JSON array in every case that is
  not an argument error: one item per mutant of the run, and the empty
  array (`[]`) for a run that refused before any mutant existed (an
  unreadable plan file; a stopped plan still reports one `not_applicable`
  item per mutant it never reached).

They are flags rather than a new `-f` value: `-f` is a global option
shared by every command, and `--print` needs an argument, which a format
value cannot carry. `hygiene`, `drift` and `verify` have `--summary` and
`--print` too, with their own line formats and field lists (see
[hygiene](hygiene.md#compact-views---summary-and---print),
[drift](drift.md#compact-views---summary-and---print) and
[verify](verify.md#compact-views---summary-and---print)); `--report` and
`--replayed` are `probe`'s alone.

`--summary` prints one line per mutant, fields separated by ` | `:

```text
<file>:<line> | <verdict> | expectation=<met|violated|-> | restored=<true|false|-> | failing=<first failing test line|-> | log=<path>
totals: status=<status> [reason=<reason>] total=N killed=N survived=N inconclusive=N not_run=N met=N violated=N build_failed=N [build_detection_ambiguous=N] [build_detection_skipped=N] [isolation=<mode>]
```

`<file>` is relative to `-C` when it lies under it. A `--plan` line is
prefixed with the mutant's `#<index>`. `<verdict>` is
`mutation_probe.result` (`killed`, `survived`, `not_run`, `build_failed`);
a mutant that never reached a verdict shows its status instead, with the
reason in parentheses (`not_run(pre_failed)`). A `build_failed` row reads
`build_failed(build failed, mutant not exercised)`, and the totals line
counts it in `build_failed=N`, not in `inconclusive` (so `total` is
`killed + survived + inconclusive + not_run + build_failed`). The
totals line ends in `build_detection_ambiguous=N` and
`build_detection_skipped=N`, each only when non-zero: the killed mutants
build-failure detection could not settle (see "Mutants that do not
compile" above). They are counted in `killed` as well, and a run without
one prints neither key. `isolation=<mode>` ends the line, after those,
only when the run used another isolation mode than the one it asked for
(the `-i` flag, else a `--plan` file's `isolation`, else `worktree`).
Outside a git work tree a `worktree` run falls back to `inplace`, so every
mutant that ran was applied to the working tree itself and the line ends
in `isolation=inplace`. A run that stopped after the fallback without
applying a mutant ends in it too; an explicit `inplace` run prints no such
key, and neither does a run refused before the fallback. It is on the `totals:`
line so that no `-m` drops it. `failing=` is the first line of the
test's captured output tails that looks like a failing test (`FAIL`,
`not ok`, `AssertionError`, a leading cross mark and similar), `-` when
none does or the verdict is not `killed` (a survived mutant passed, so
error-shaped output it printed is not a failing test); it is a heuristic over free text,
because the envelope has no structured failing-test field. `log=` is the
mutant run's log, or the baseline's when no mutant run happened (for a
`--plan` naming more than one test command, its own command's baseline;
such a plan also ends every mutant line in a `test=<command>` column and
prints one line per baseline above the `totals:` line, see [A test
command per mutant](#a-test-command-per-mutant)). A
`mutant_not_applicable` row prints `log=-` instead of the baseline when
its dry run left no log (a target text that matched nothing leaves
none; a refused `git apply` leaves its own log, which is then named),
and ends in a
trailing `line=<the line's content>` column naming what the refusal's
`line_content` quotes (a refusal that carries no `line_content` prints
no `line=` part); the single form has no such row, so there the
same `line=` rides at the end of the `note:` line. The cases above say what an early stop prints. `-m` is a character budget for the printed summary, not a line count: when
the mutant lines do not fit, the last ones are replaced by a marker line
naming how many were omitted and, when the run saved one, the path of the
full result (`result-full-*.json`) if it fits within `-m` beside the totals
line (otherwise the marker says the path did not fit); without a saved full
result the marker says so. Before a mutant line is left out, the log paths
give way: the lines print the file name for the `log=` paths that lie in
one directory (the one most of them lie in), and one `logs: <directory>`
line above the baseline lines and the totals names the directory once
(relative to `-C` when it lies under it); a log in another directory stays
absolute. A directory equal to `-C` is named `.`, and the result file in
the omission marker is named by its file name when it lies in that
directory. That form is used only when it keeps more mutant lines than the
full paths would and prints everything they printed, apart from the
lines that count omitted ones: each printed piece (mutant line,
expected-survivor line and its heading, build-failure detection line,
baseline line, note, totals) has an identity of its own, and every
identity of the full-paths text must be in the shortened one; otherwise the
full paths are printed. The full result path is not content but a pointer:
the marker for omitted mutant lines is the only line that names it, so the
shortened text must name it only while it has such a marker itself. A text
that shows every mutant line has none and names no result path, also when it
leaves out an expected-survivor reason. A summary that fits `-m` is printed
with the full paths, as before. The `totals:` line is always printed (the `note:` line is dropped
before the totals line if even those two do not fit), and with it the
`build_detection_ambiguous` and `build_detection_skipped` counts: no `-m`
drops them.

Above the baseline lines and the totals, a `--plan` summary adds up to
two blocks. An `expected survivors (expect: pass, survived, counted as
met): N` heading with one `  #<index> <file>:<line> | reason: <text>`
line per mutant that declared `expect: "pass"` and survived (the entry's
optional `reason` key, capped at 200 characters with a trailing `...`,
`(no reason given)` without one), so a survivor a plan calls expected
cannot hide among the met expectations; it still counts as met. The
heading with the count is never dropped; when the lines do not fit `-m`,
fewer are printed followed by `... N expected-survivor lines omitted (-m
<n>)`. And the detection lines: when a killed mutant's output matches no
build-failure shape (go test, tsc, vitest), one `build-failure detection:
not available for N killed mutants ...` line; one `build-failure detection
ambiguous` and one `build-failure detection skipped` line for the marked
rows (see "Mutants that do not compile" above; a marked row is counted on
its own line only). The single form prints the detection lines too.

When `-m` is short, the detection lines and the omission line come before
the survivor lines and before the mutant rows: a row cut by `-m` may be
the one a detection line counts. They are printed when they fit; what no
`-m` drops is the count on the totals line. In order: the detection lines beside as many survivor lines
as still leave every mutant row printed that is not a plain met
expectation (violated, `build_failed`, inconclusive, not run, or a killed
row marked ambiguous or skipped); when no number of survivor lines leaves
room for those rows, the heading, the omission line and the detection
lines, then the heading and the detection lines, with as many mutant rows
as fit and the marker for the rest. The detection lines, the `not
available` one included, are given up in
two cases only. One: they do not fit `-m` even with every mutant row
omitted, while the survivor lines and every such row fit without them;
then those rows are printed, a marked one with its `(build detection
...)` text. Two: they do not fit `-m` beside the survivors heading, the
baseline lines, the note and the totals line, since they give way before
a baseline line or the note does; then the
heading and the omission line stay, or the heading alone. The
`build_detection_ambiguous` and `build_detection_skipped` counts on the
totals line are given up in neither case. The `not available` line has
no such count: it says what the detection covers and marks no mutant. In the narrow
range where the detection lines and the totals fit but the marker for the
omitted mutant lines does not fit beside them, they are printed and the
marker runs past `-m`.

`--print <field,...>` prints one JSON object on one line, one key per
requested field in the order given. A name is a top-level envelope field
(`status`, `reason`, `logs`, `mutation_probe`, `test`, `plan`, ...) and a
dotted path descends into objects (`mutation_probe.result`,
`plan.summary`) and is read from the full result (what
`result-full-*.json` holds), not from the `-m`-reduced envelope, so a
field the JSON view shortened or cut still prints whole; only the
printed line itself is bounded by `-m`. The exceptions are `warnings`,
`logs`, `fullResult` and `truncated`, which come from the emitted envelope
(they only exist after the real build, and `truncated` then agrees with the
reduction warnings beside it). A top-level name outside the envelope's field list is a
`usage_error` raised before the probe runs, naming the field and listing
the known ones; a known field this run did not produce (for example
`test` after a failing baseline) prints `null`, as does a dotted path
that does not resolve. A projection shows only what it names:
`--print mutation_probe.result` prints a kill that build-failure
detection marked ambiguous or skipped as `killed` like any other, so name
`mutation_probe` whole (or `warnings`, or `plan.summary` for a plan) to
see the mark.

`--report <kind>` prints a ready-to-paste report instead of the
envelope; `mutation-probes` is the only kind, and an unknown kind is a
`usage_error` raised before the probe runs, like an unknown `--print`
field. It prints the orchestrator implementer contract's
`mutation_probes` items as one JSON array (pretty-printed, exit code
unchanged): one item per mutant, each carrying exactly the eleven
contract fields in contract order (`mutant`, `file`, `anchor`, `before`,
`after`, `verified_applied_via`, `result`, `expectation`, `reason`,
`restored_verified`, `replayed`), so a caller pastes the items instead of
merging the sibling `mutant` record into `mutation_probe` by hand. The
field rules are the mapping table in
[Mapping a probe result into an implementer report](#mapping-a-probe-result-into-an-implementer-report)
below, and each item's printed values are the full result's own values
(read like `--print`, not from the `-m`-reduced envelope): `file`,
`anchor` (the `mutant` record's line), `before` and `after` come from
the `mutant` record, `mutant`, `verified_applied_via` and
`restored_verified` from `mutation_probe`. When a probe never computed a
`mutant` record (a missing target, say), these four definition fields
are filled from the probe's own inputs instead: `--file` and `-n` (a
plan entry's file and line) and `-M`/`-w` (the entry's match/with); a
whole-line `-r` has no `before` substring, so `before` is empty and
`after` is the replacement text. A patch mutant (`-p`, or a plan entry's
`patch`) has no before/after text to fill: without a `mutant` record a
plan entry's item fills only `file` (and `anchor` when the entry gives a
line) and a bare `-p` fills none of the four, because its definition is
the patch file, which is what it is replayed from. Without that fill an item would read as "no definition recorded",
a non-regression, hiding the regression case the replay is for. `-m` bounds the printed array without cutting it into
invalid JSON: when the whole array fits it prints verbatim; otherwise
only the whole leading items that fit print (a valid array, possibly
empty) and one warning line on stderr names the omitted count and the
path of the full, untruncated result (`result-full-*.json`). `result` is
`killed` or `survived` as measured, and nothing else is ever measured:
every other internal value (`not_run`, `inconclusive`) and an absent
`mutation_probe` map to `not_applicable`; `expectation` is
`not_applicable` whenever `result` is, and the `met`/`violated` value
otherwise. `reason` is the empty string for a measured verdict, with one
exception: a `killed` item that build-failure detection could not settle
prints `build detection ambiguous: <the matched line>` or `build detection
skipped: <cause>` (see "Mutants that do not compile" above), so the pasted
item never reads as a plain kill; its `result` stays `killed`. When
`result` is `not_applicable`: a `build_failed` result prints exactly `build failed,
mutant not exercised`; the internal `mutant_not_applicable` prints
exactly `target text no longer present` for every cause of that code
(the target text no longer in the file, a replacement identical to the
original line or to the matched text, an empty `-M`, a line out of
range, a patch that does not apply, touches other paths, or overflows
the numstat check; the default envelope's `warnings` name the specific
one), and any other internal reason string is carried verbatim. A row
the plan never reached (or a run that stopped before any mutant ran)
carries the run's own top-level reason, such as `baseline_failed`,
`pre_failed` or `restore_failed`; a row's own reason always wins. A field
whose source record is absent, and which the probe's own inputs do not
fill either, prints as the empty string (for `restored_verified` too):
a missing sibling record is never invented. `--replayed` prints
`replayed: true` on every item (replays of prior-round definitions);
without it every item says `false`.

## Result shape

The single source of truth for a consumer of `probe`'s JSON: every field
beside the common envelope (`tool`, `version`, `command`, `status`,
`durationMs`, `cwd`, `truncated`, `logs`, `warnings`; see
[Output shape](output-shape.md)), what type it is, and when it is present.
Update this table in the same change as any change to the shape it
describes.

This table describes the single-mutant form (no `--plan`) after option
parsing has succeeded. Two narrower envelopes sit outside it: a
**top-level usage error** -- thrown by commander's own option parsing, or
by a check this CLI runs before `probe()`/`probePlan()` is ever called
(`-t/--test is required`, `--json` conflicting with `-f text`, `--plan`
combined with a single-mutant flag) -- reports `command` as the
dispatched subcommand, `probe` here (all of these are raised after the
`probe` subcommand has been dispatched; `command` is `unknown` only
when no subcommand was resolved, e.g. an unknown subcommand or a bad
global option ahead of it) and carries only `reason` and `message` from
the rows below: no `mutant`,
`mutation_probe`, `baseline`, `test`, `env`, `isolation` or
`totalDurationMs`, because none of them were ever computed. A `--plan`
file that cannot be read or parsed is not one of these: it reports
`command: "probe"`, `status: "usage_error"`, `reason`
(`plan_not_readable`, `plan_invalid` or `plan_empty`), and the parser's
message in `warnings`, with no `message` field. A **`--plan`**
run replaces `mutant`/`mutation_probe`/`test`/`env`/`totalDurationMs` at
the top level with its own `plan: { baseline, results, summary,
baselines }`; see
[`--plan`](#--plan-several-mutants-one-baseline) below for that shape and
for where its status/reason semantics differ from the single-mutant form
(a failing baseline, for one, is never remapped to a literal
`status: "baseline_failed"` there).

The `aborted` rows anywhere below describe `probe()`'s own result as a
library caller sees it (`exitOnSignal: false`, `probe()`'s own default):
a SIGINT/SIGTERM lands, the in-flight run is stopped and restored, and
the call returns this envelope like any other refusal. Under the CLI,
`exitOnSignal` is `true` (`src/cli.ts`, the single-mutant `probe({ ... })`
call the CLI's own probe action makes): there, the same signal instead ends
the process with its own conventional exit code once the restore has
settled, and prints no envelope at all -- an `aborted` row is reachable
from a library caller, never from the CLI's own JSON output. A consumer
that only needs to know whether THIS run ever got as far as computing a
mutant, without keying off which particular refusal reason fired, reads
`result.mutation_probe?.result`: it is always the string `"not_run"`
once this run's dry run had already computed the one mutant it would
have applied, and `undefined` on every refusal from before that point
(see the [refusal reason shape](#refusal-reason-shape) table below for
exactly which `reason` is which).

| Field | Type | Present | Notes |
| --- | --- | --- | --- |
| `status` | string | always | `"killed"`, `"survived"`, `"inconclusive"`, `"usage_error"`, or `"baseline_failed"`. The last is the CLI envelope's own literal status for a failing baseline (the library's `probe()` itself still returns `status: "inconclusive"`, `reason: "baseline_failed"`; the CLI remaps it so a consumer does not also have to read `reason` to tell a failing baseline apart from every other inconclusive outcome). Same exit-code class either way (`cannot-conclude`, exit `2`), so a caller gating on the exit code alone sees no difference. `"killed"`/`"survived"` are always this mutant's actual, measured outcome (see the `--expect` paragraph above) -- under a non-default `--expect`, the exit code follows `mutation_probe.expectation` instead of this field's own word (`0` for `"met"`, `1` for `"violated"`), so a caller gating on the exit code alone still sees `--expect` honored even though `status` itself no longer flips. |
| `reason` | string | whenever `status` is not a clean verdict | machine-readable cause, e.g. `"baseline_failed"`, `"pre_failed"`, `"restore_failed"`, `"aborted"`, `"target_changed_during_baseline"`, `"mutant_not_applicable"` |
| `message` | string | top-level usage error only (see above) | the human-readable message commander (or this CLI's own pre-`probe()` check) produced; `reason` is still present alongside it, so a consumer can key off `reason` without also reading `message` |
| `mutant` | `{ file, line, before, after, form, diff?, deleted? }` | once the mutant has been computed AND this refusal reports it | present for `killed`, `survived`, and every mutant-phase inconclusive reason (`apply_hash_mismatch`, mutant-phase `pre_failed`/`aborted`, `restore_failed`, `worktree_original_tree_modified`, `timeout`, `log_cap`); for a refusal from before any mutant run (reported before or during the run's own setup), see the [refusal reason shape](#refusal-reason-shape) table below -- it is present for exactly nine of those reasons (`aborted`, `pre_failed`, `baseline_failed`, `target_changed_during_baseline`, `no_tests_executed`, `zero_tests_ambiguous`, `baseline_evidence_not_matched`, `pycache_isolation_failed`, `log_cap`, all past the dry run that computes the one mutant this run would apply) and absent for every other one. `diff` only for a `-p/--patch` mutant whose change is not fully shown by `before`/`after` alone (see above). `deleted` (boolean) only for a `-p/--patch` mutant whose applied result deletes the target file outright (see the `-p, --patch` paragraph above); absent (never `false`) for every other mutant. A `mutation_probe.result` of `"not_run"` also reaches a `survived`-shaped mutant run whose classify step itself found zero-tests evidence (mutant-side, or the generic byte-identical fallback): there `mutant`/`mutation_probe` are present as usual for a mutant-phase outcome, `status`/`reason` are `"inconclusive"`/`"no_tests_executed"` in place of `"survived"` (or, for a phpunit mutant run whose own output reads `"ambiguous"` rather than a stated `"zero"`, `"inconclusive"`/`"zero_tests_ambiguous"`), and `mutation_probe.result` is forced to `"not_run"` even though the commands did run -- see the zero-tests paragraph above. A mutant run whose test command failed because the build broke (see "Mutants that do not compile" above) reports `status`/`reason` `"inconclusive"`/`"build_failed"` and `mutation_probe.result: "build_failed"` with `mutation_probe.reason: "build_failed"`, in place of `"killed"`. |
| `mutation_probe` | `{ mutant, verified_applied_via, result, restored_verified, build_detection?, build_detection_detail?, reason?, expectation? }` | once the mutant has been computed | present for every reason `mutant` covers above (the same nine setup-phase refusals, plus every mutant-phase outcome): `result` is always a string once this object is present, so a consumer reading `mutation_probe.result` does not have to shape-sniff `status` first; `"not_run"` for the nine setup-phase refusals (`aborted`, `pre_failed`, `baseline_failed`, `target_changed_during_baseline`, `no_tests_executed`, `zero_tests_ambiguous`, `baseline_evidence_not_matched`, `pycache_isolation_failed`, `log_cap`), `reason` naming which, and for the mutant-phase zero-tests override described just above. `expectation` (`"met"`/`"violated"`) is present only alongside a `result` of `"killed"` or `"survived"`: whether that actual outcome matched the `--expect` this mutant ran under (see the `--expect` paragraph above); absent for `"not_run"`/`"inconclusive"`/`"build_failed"`, which measured nothing to compare against an expectation. `build_detection` (`"ambiguous"`/`"skipped"`, with `build_detection_detail`) is present only on a `"killed"` result build-failure detection could not settle (see "Mutants that do not compile" above). ABSENT (both `result` and `expectation`) for every other setup-phase refusal (see the table below), none of which ever computed a mutant. See the mapping below for an implementer report. |
| `baseline` | `{ exitCode, durationMs, logPath, timedOut }` | once the baseline has run | absent for `mutant_not_applicable` and any earlier refusal, and for the baseline-phase `pre_failed`/`aborted` (the baseline itself never ran: the `--pre` ahead of it did); `exitCode` is unchanged by `--pass-regex` -- it is always the baseline's real exit code, kept as data even once the regex, not this field, decides `status`/`reason` (see `--pass-regex` above) |
| `test` | `{ command, exitCode, durationMs, timedOut, stdoutTail, stderrTail, logPath, env? }` | once the mutant run has happened | `env` only when at least one `--env NAME=VALUE` was given: the overrides this run applied, redacted (see `env` below); `exitCode` is likewise unchanged by `--pass-regex` -- the field that distinguishes a mutant run that crashed (no output on either stream) from a genuine test failure once the regex is what decides `killed`/`survived` |
| `env` | `Record<string, string>` | whenever at least one `--env NAME=VALUE` was given | echoed once at the run level, independent of which phase actually ran: present on every status including `baseline_failed` and the other baseline-phase refusals, none of which reach a `test` phase to carry their own `test.env`. Both `env` and `test.env` redact a value whose NAME carries `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`/`CREDENTIALS`, or `KEY` as its own `_`-delimited segment (case-insensitive; the segment must sit at the start or end of the name, or between two underscores), replacing it with the literal string `"<redacted>"` and keeping the name visible: `API_TOKEN`, `TOKEN`, `MY_SECRET_VALUE` redact, but `TOKENIZER_MODEL` and `KEYBOARD` do not (the recognized word is a substring of a longer segment, not a segment of its own). Every other value is echoed verbatim (never the whole merged environment). This redaction covers only these two echoes (`env` and `test.env`); it does not, and cannot, redact a secret the test command itself prints -- that value appears verbatim wherever the command's own output does (`test.stdoutTail`/`test.stderrTail` above, and the exec log `test.logPath` links to), the same as it would running that command directly. Under `--plan`, this same `env` row appears on the plan's own top-level envelope (`plan`'s sibling, not inside it), applied to the shared baseline and every mutant's own run, echoed once the same way. |
| `expectation` | `"met"` \| `"violated"` | `--plan` only, once the plan has concluded (`status` is `killed` or `survived`) | the plan's own verdict as an expectation aggregate, in the same words `mutation_probe.expectation` uses for one mutant: `"met"` when every mutant's own expectation was met, `"violated"` when at least one was, mirroring `summary.met`/`summary.violated` (see the `--plan` section below). Absent when the plan did not conclude (`status: "inconclusive"`, whatever the `reason`): nothing was aggregated. The single-probe form carries no top-level `expectation` of its own -- its one verdict already sits in `mutation_probe.expectation`, so there is nothing separate to aggregate. |
| `isolation` | `{ mode, path, linked, linkedNamedBy, supersededRefusals?, syncedTrackedFiles, syncedUntrackedFiles }` | always, for this envelope (see the top-level-usage-error carve-out above, which has no `isolation` at all) | `path` is the worktree directory for `worktree`, `null` for `inplace`; `linked` lists the absolute source-tree paths the copy resolves through a symlink (every link this run created, plus a destination the untracked-file copy had already recreated as the very same symlink, which the link step leaves as synced) -- every entry in it names a source that was checked to exist as a directory when the run started (an auto-discovered candidate is only ever a candidate once it already exists, and `--link`/a `--plan` file's/the defaults file's `link` are refused up front, `reason: "link_source_not_found"`, when their source does not, see "Non-JS repositories" above); that check runs once, so a source removed between it and the link actually being created is not re-checked and can still end up a dangling link -- `linkedNamedBy` is one `{ path, namedBy }` entry per link REPOSITORY CONTENT asked for (a composer `config` value, the `link` of a `--plan` file stored inside the repository, the `link` of the defaults file stored inside the repository), carrying the same phrase a refusal of that candidate would have carried, and empty for a copy whose links all came from `--link` or from the auto-discovery walk; every `path` in it appears in `linked` too; `supersededRefusals` lists, one entry per refusal, the warning text of a provenance refusal that an accepted link for the same destination superseded (see the link policy above), and is ABSENT (never empty) when nothing was superseded; `syncedTrackedFiles`/`syncedUntrackedFiles` are counts, `0` for both on a clean tree and for every `inplace` run |
| `totalDurationMs` | number | always, for this envelope (see the top-level-usage-error carve-out above, and `--plan`, whose own envelope carries no `totalDurationMs` at all) | wall-clock time of the whole `probe()` call, every branch (a normal return, a refusal before any mutant ran, or the emergency-restore path); the same field name and meaning `verify`'s own result carries |

### Mapping a probe result into an implementer report

`mutation_probe` is not directly pasteable into an orchestrator
implementer's `mutation_probes` entry: the definition needed to replay a
mutant lives beside it in `mutant`. When both objects are present, map one
newly run probe as follows:

| Implementer report field | Probe-result source or value |
| --- | --- |
| `mutant` | `mutation_probe.mutant` |
| `file` | `mutant.file` |
| `anchor` | `mutant.line` |
| `before` | `mutant.before` |
| `after` | `mutant.after` |
| `verified_applied_via` | `mutation_probe.verified_applied_via` |
| `result` | `mutation_probe.result` |
| `expectation` | `mutation_probe.expectation`, or `not_applicable` when absent |
| `reason` | `mutation_probe.reason`, or an empty string when absent; for a `killed` result with `mutation_probe.build_detection`, `build detection ambiguous: <build_detection_detail>` or `build detection skipped: <build_detection_detail>` |
| `restored_verified` | `mutation_probe.restored_verified` |
| `replayed` | `false` for a newly introduced probe; `true` when rerunning a prior-round definition |

For a `--plan` run, apply the same mapping to each
`plan.results[].mutant` and its sibling `plan.results[].mutation_probe`.
If either sibling is absent, do not invent the missing report fields:
report the incomplete evidence and resolve it before claiming the probe.

`--report mutation-probes` (see "Compact views" above) performs this
mapping mechanically and prints the items as one JSON array, one item
per mutant, in the contract's field order. For a mutant whose sibling
records are absent it still prints a complete item rather than inventing
the missing records: `file`, `anchor`, `before` and `after` are filled
from the probe's own inputs (the `--file`/`-n` and `-M`/`-w`, or plan
entry, the run was given; an empty `before` and the replacement as
`after` for a whole-line `-r`; a patch mutant from a plan entry fills
only `file`, and `anchor` when the entry gives a line, a bare `-p` fills
none of the four, and either is replayed from its patch file), `result`
and `expectation` are
`not_applicable`, `reason` is exactly `target text no longer present`
for an internal `mutant_not_applicable` (whatever its specific cause,
which the default envelope's `warnings` name), the internal reason
string otherwise, and the run's own top-level reason for a row the plan
never reached (a row's own reason wins), every other field the empty
string. A `killed` mutant that carries `mutation_probe.build_detection`
(build-failure detection could not settle it) keeps `result: killed`
and its `expectation`, and its `reason` reads `build detection
ambiguous: <the matched line>` or `build detection skipped: <cause>`:
read its log before relying on that kill. This table and its
manual mapping stay the rule for probe versions that predate the option.

#### Refusal reason shape

Every `reason` `openRunSetup` (`src/probe/setup.ts`) itself can return for
a single-mutant run -- a status short of `killed`/`survived`, reported
before or during the run's shared setup, past option parsing -- and
whether `mutant`/`mutation_probe` are present for it. `src/probe/session.ts`'s
`REFUSAL_RESULT_SHAPE` constant is this table's single source of truth in
code (typed `Record<RefusalReason, ...>`, so a reason with no entry there
fails to compile); `test/probe-refusal-contract.test.ts` provokes every
row below through `probe()` itself and asserts the presence matches
exactly, in both directions, so this table cannot drift from what
`REFUSAL_RESULT_SHAPE` itself declares, and every reason below is
provoked at the table-named site the row below describes. Eleven more
`usage_error` reasons fire earlier, in `probe()`'s own option-shape
checks (`src/probe/index.ts`), before `openRunSetup` is ever called:
`--patch` combined with `--allow-outside` outside its supported shape
(`patch_allow_outside_unsupported`), an unreadable `--patch` file
(`patch_not_readable`), a `--patch` whose touched paths cannot pick a
single `--file` for it (`patch_file_ambiguous`), a missing `--file`
(`file_required`), a missing `-n`/`--line` where nothing can derive it
(`line_required`: always for `-r`, and for `-M`/`-w` only when there is
no `-M` text to derive from, or the file is over the `-n` derivation's
size cap -- the message then names the file and says to pass `-n`), a
`-M`/`--match` text
that occurs on no line of `--file` for a `-n`-less `-M`/`-w` run
(`match_not_found`), and the same text occurring on several lines
(`match_ambiguous`, the message listing the line numbers -- the first
20, the rest as a count -- and asking for `-n`), and a
`--link`/`--plan` file's/defaults file's `link` value whose source is
not an existing directory (`link_source_not_found`, see "Non-JS
repositories" above), and a repository defaults file
(`.agent-primitives.json`) that is invalid (`defaults_file_invalid`),
whose `verify` preset names no check at all (`empty_preset`, which
`verify` reports the same way), or that
cannot be used at all: not a regular file, over its 64&nbsp;KiB cap, or
unreadable (`defaults_file_not_readable`, see "Repo defaults file"
above). They
sit outside this table entirely, reporting neither `mutant` nor
`mutation_probe`, the same as the top-level usage error carve-out
above.

| `reason` | `mutant` | `mutation_probe` | When it fires |
| --- | --- | --- | --- |
| `worktree_allow_outside_unsupported` | absent | absent | `--allow-outside` combined with `--isolation worktree`; refused before containment is even checked |
| `test_command_escapes_isolation` | absent | absent | `-i worktree`'s test command, `--pre`, or an `--env` value spells the real repository root out literally, in a form the scan models (any quoting, escaping, `=`-form, wrapper, separator noise such as `//`, `/./` or an escaped `\/`, an ANSI-C `$'...'` escape decoding to a separator, and any casing on a case-insensitive filesystem), which the isolated copy never receives -- unless the mention resolves under a `--log-dir` strictly inside the repository, which the isolated copy does; or, under either isolation mode, the test command (`-t`, a plan's `test`, or `plan.mutants[n].test`) begins with a `cd` into an existing directory outside the containment root |
| `file_outside_root` | absent | absent | `--file` (or a `--link`) resolves outside the containment root |
| `probe_in_progress` | absent | absent | the repository- or file-scoped lock is already held by another run |
| `lock_unavailable` | absent | absent | the lock directory itself could not be acquired (an unwritable lock dir, an ancestor owned by another user) |
| `stale_probe_marker` | absent | absent | a previous run's in-flight marker was found and could not be safely recovered |
| `file_not_found` | absent | absent | `--file` does not exist |
| `stale_worktree` | absent | absent | a leftover worktree-mode marker names a directory this run cannot safely reclaim |
| `worktree_sync_failed` | absent | absent | syncing the `-i worktree` copy failed: placing the log dir or the scratch owner record, `git worktree add`, the check after the add that the copy is at the placed path, the tracked-diff apply, an untracked-file copy, the postcondition, or the last step's check that the log dir as given still leads to the copy |
| `target_not_synced` | absent | absent | `--file` is gitignored, so `-i worktree` never synced a copy of it to mutate |
| `backup_verification_failed` | absent | absent | the pre-mutation backup does not hash-match the target right after it was taken |
| `mutant_not_applicable` | absent | absent | the dry run (before the baseline) found the mutant does not apply -- the string is not on the line (the refusal then also carries `line_content`, see below), the patch does not apply cleanly, etc. |
| `git_apply_timeout` | absent | absent | the dry run's own `git apply` hit its bound and was killed |
| `aborted` | present | present | a SIGINT/SIGTERM landed during the baseline phase (its `--pre`, or the baseline test itself); see the `exitOnSignal` note above for why this is a library-caller-only row |
| `pre_failed` | present | present | `--pre` exited non-zero during the baseline phase |
| `baseline_failed` | present | present | the baseline test itself exited non-zero, or reported no exit code at all (it timed out, or a signal killed it), or `--pass-regex` was given and its pattern did not match the baseline's own output |
| `target_changed_during_baseline` | present | present | the baseline run rewrote the target (a formatter, a codegen step) before any mutation |
| `no_tests_executed` | present | present | the baseline's own output shows a known test runner (vitest, node's built-in `--test`, phpunit, pytest, go) executed nothing, whatever its exit code -- for phpunit, this BASELINE-phase refusal fires only where the output itself STATES that (its own `No tests executed!` line, or a tally whose executed count derives to zero without depending on a version the output does not state); see the zero-tests paragraphs above. A phpunit MUTANT run whose own output is merely unreadable (the `"ambiguous"` shape, the row below) reports `zero_tests_ambiguous` instead, the same split the baseline phase already makes on the identical field: see the "An `exit()`/`die()` call mid-suite is read as an UNREADABLE result" paragraph above. |
| `zero_tests_ambiguous` | present | present | phpunit only: the baseline's own output cannot be read for whether any test executed at all -- either its result report is missing altogether (a mid-suite `exit()`/`die()`, banner present but no `OK (`/marker/tally/progress counter/post-run `Time:` line), or it states no PHPUnit version banner and its tally carries a version-dependent count that decides the question with no version to read it against; see the zero-tests paragraphs above. This table covers the BASELINE-phase refusal only (`RefusalReason`, `REFUSAL_RESULT_SHAPE`); a MUTANT run whose own phpunit output reads the same way reports the identical `zero_tests_ambiguous` string as `mutation_probe.reason`, a plain string there rather than a `RefusalReason` (see the mutant-phase zero-tests paragraph below) |
| `baseline_evidence_not_matched` | present | present | `--require-baseline-evidence <regex>` was given and did not match the baseline's own output |
| `log_cap` | present | present | the baseline's `--pre` or test command passed the [log limit](#the-log-limit---max-log-mib) and was cut, so the baseline was never measured |
| `pycache_isolation_failed` | present | present | this run has at least one Python (`.py`) target and creating its isolated `PYTHONPYCACHEPREFIX` directory failed (an unwritable or full log directory); see [non-js-test-runners.md](non-js-test-runners.md)'s "Python bytecode cache" entry |

The nine `present` rows are exactly the refusals that fire past the dry
run: `openRunSetup` computes the one mutant this run would apply (the
`beforeBaseline` hook) BEFORE the baseline runs, so every refusal from
that point on already has it to report; every `absent` row above fires
strictly before that point, with no mutant to report yet. `mutant_not_applicable`
and `git_apply_timeout` are two-site reasons: this table names only their
setup-phase occurrence, the dry run above. The same two reason strings
can also be reported later, past the baseline, when the REAL apply (not
the dry run) fails during the mutant phase itself -- there `mutant` and
`mutation_probe` are unconditionally present, the same as every other
mutant-phase outcome (`apply_hash_mismatch`, `restore_failed`,
`worktree_original_tree_modified`, `timeout`, `log_cap`, and the mutant
phase's own `pre_failed`/`aborted`), because a real apply was already attempted
against the real target by then; this table's `absent` row for each of
those two names only the earlier, setup-phase site.

When the `mutant_not_applicable` cause is `-M/--match` text that is not on
the named line (`substring not found on line N`), the result also carries
`line_content`: the line as the file has it, trimmed and capped at 300
characters with a trailing `...` when longer, so the caller can correct
the substring without opening the file. It sits at the top level of a
single probe's result and on the `plan.results[]` item of a `--plan`
mutant, and `--print line_content` reads it. The status stays
`inconclusive`, `reason` stays `mutant_not_applicable` and the exit code
stays `2`; the other causes of that reason (an empty `-M`, a replacement
identical to the matched text, a line out of range, a patch that does not
apply) carry no `line_content`. `--report` does not print it;
`--summary` prints it as the trailing `line=` column of a refused `--plan`
row or, for a single probe, at the end of the `note:` line (see
[Compact views](#compact-views---summary---print-and---report)). The line
is repository content, the same class as the `mutant.before`
the result already echoes for an applied mutant.

`aborted` is itself a three-site reason, the mirror image of
`mutant_not_applicable`/`git_apply_timeout` above: this table's `present`
row names only the baseline-phase pair (an aborted `--pre` or an aborted
baseline test, both past the dry run, both with a mutant already
computed to report). Two earlier sites report the same `"aborted"`
string with neither field, the same as every `absent` row above, because
both fire before `beforeBaseline` ever runs: the dry run's own abort
(`src/probe/step.ts`, `prepareMutant`'s `computeMutant` call) and, for
`-i worktree`, the worktree sync's own abort (`src/probe/isolation.ts`'s
`abortedResult` helper, surfaced through `session.ts` to `setup.ts`'s
`openRunSetup`, which hardcodes `reportsMutant: false` for this one site
rather than trusting `REFUSAL_RESULT_SHAPE.aborted`, precisely because
that table's `true` is right only for the baseline-phase pair). A
consumer keying off `reason === "aborted"` alone cannot tell these three
sites apart; `mutant`/`mutation_probe`'s presence does that instead.

The `file` part of `mutation_probe.mutant`/`verified_applied_via` (the
`<file>:<line>` header both descriptors start with) is capped at 200
characters, in the same truncation-marker wording the envelope's own
string cap uses: a kept prefix followed by `...(N more characters
omitted)`, `N` the true number of characters left out. A target
resolved through a very long `-C`/`cwd` or a deep temp/log directory
would otherwise paste its whole absolute path into both descriptors
uncapped, unlike the excerpt beside it. An ordinary path, including
every path in this document's examples, is unaffected.

## `--plan`: several mutants, one baseline

`--plan <path>` takes a JSON file naming a test command and a list of
mutants, and runs them against ONE baseline instead of one baseline per
mutant (one baseline per distinct test command, when the mutants name
their own; see [A test command per mutant](#a-test-command-per-mutant)
below). Each mutant is applied (its applied content verified by hash),
tested, and restored (the restore verified by hash) before the next one
is applied; nothing runs in parallel.

```bash
agent-primitives probe --plan mutants.json
```

This illustrates the plan file's shape only; every path and line below
is a placeholder, not a real one, and the file is not runnable as-is.

```json
{
  "test": "npm test",
  "pre": "npm run build",
  "isolation": "worktree",
  "expect": "fail",
  "timeout": 900,
  "link": ["vendor", "docroot/core"],
  "passWhen": { "regex": "^OK \\(" },
  "mutants": [
    { "file": "src/example.ts", "line": 42, "replace": "  return true;" },
    { "file": "src/example-two.ts", "line": 44, "match": "n > 0", "with": "n >= 0" },
    {
      "file": "src/example-three.ts",
      "patch": "mutants/example-three.patch",
      "expect": "pass",
      "test": "npm test -- example-three"
    }
  ]
}
```

Every key except `test` and `mutants` is optional, and `test` too when
every mutant carries its own (a mutant's `test`, see below); `timeout` is in
seconds, the same unit `--timeout` takes; `passWhen: { "regex":
"<pattern>" }` is the plan-file equivalent of `--pass-regex <regex>` (see
its own section above), and a command-line `--pass-regex` given
alongside a plan wins over this key when both are given. Each mutant needs `file` and
exactly one form: `replace` (with `line`), `match` together with `with`
(with `line`), or `patch` (whose line comes from the diff, as with `-p`);
`expect`, `reason` and `test` are its optional per-mutant keys. `reason` is
a non-empty string saying why the mutant expects what it expects; it
changes nothing about the run and is printed by `--summary` beside an
`expect: "pass"` mutant that survived. `build_detect` is a boolean, at
the plan level and on a mutant, that turns build-failure detection off
(`false`) the way `--no-build-detect` does; see "Mutants that do not
compile".
Unlike the single-probe `-p`, a plan mutant's `file` is never derived
from the patch: every path in the plan is known before the run starts, so
the containment check below can cover all of them up front. Paths in a
plan file (`file`, `patch`), the single probe's `-p, --patch` path and
its `--file` path all resolve against the invocation cwd (`-C/--cwd`),
one base for every spelling; `link` is the one exception, resolved
against the
repository root instead, so a plan's own `link` entries
mean the same thing regardless of which subdirectory `--cwd` names, the
same way the repository defaults file's entries do. An unknown key, a
missing `test` (no plan-level `test` while at least one mutant has none
of its own, named as `plan.test` together with that mutant), a mutant
`test` that is not a non-empty string, an empty `mutants`, a mutant with
two forms or none, a
`link` entry that is empty or carries a `$(...)`/backtick, or a
`replace`/`match` mutant without a `line` is `status: "usage_error"`,
`reason: "plan_invalid"` (or
`"plan_empty"`), exit `2`, naming the offending path inside the plan
(`plan.mutants[2].patch`). A plan file that cannot be used at all
(missing, not a regular file, unreadable, or over the 1&nbsp;MiB cap) is
`reason: "plan_not_readable"`, decided from the file's metadata alone,
the same way `-p` is checked. All of that, plus the containment check
(`reason: "file_outside_root"` for a plan, a `usage_error` rather than
the single probe's `inconclusive`), runs BEFORE the lock, the in-flight
marker, the baseline or any worktree, so a plan that cannot run leaves
nothing behind.

`--plan` is mutually exclusive with `--file`, `-n`, `-r`, `-M`, `-w`,
`-p`, `-t` and `--pre`: the plan file supplies all of those, and a
command line naming one beside `--plan` is a `usage_error` naming the
conflicting option. The run-shaping options are accepted instead of
refused, under one rule: a value given on the command line wins over the
plan file's own value, which wins over the CLI default. That covers the
three a plan file can set -- `-i` (`isolation`), `--expect` (`expect`)
and `--timeout` (`timeout`); a mutant's own `expect` wins over both,
since it is the only one of them that is per mutant rather than per run.
`--allow-outside` has no plan key at all: for a plan it is command-line
only and there is nothing for it to override. `--env` is the same shape:
no plan key (a plan file cannot set it at all), command-line only, and
applied to the baseline and every mutant's own run, the same as the
single form -- see its own paragraph above. `--link` is different:
a plan's own `link` (see above) is not a run-shaping
override at all, so the CLI/plan precedence rule above does not apply to
it -- instead it is merged and deduplicated with `--link`'s own values
(and with the repository defaults file's `link`, read for a plan the
same as for a single probe), in that order: defaults file, then plan,
then `--link`, each source only ever adding a path, never removing one
an earlier source already named. `--require-baseline-evidence` keeps the
older shape too: no plan key, command-line only, not refused under
`--plan` -- see its own paragraph above. `--pass-regex` is
different again: it DOES have a plan key (`passWhen.regex`), so it
follows the `-i`/`--expect`/`--timeout` precedence instead -- a
command-line `--pass-regex` wins over the plan file's own
`passWhen.regex` when both are given -- rather than being command-line
only; see its own paragraph above for what it does once resolved.

Output: the envelope carries `plan: { baseline, results, summary,
baselines }`
instead of the single probe's top-level `mutant`/`mutation_probe`/`test`,
plus its own top-level `env` (a sibling of `plan`, not inside it) whenever
at least one `--env` was given, the same echo the single form carries at
its own top level (see the `env` row of the result-shape table above),
and its own top-level `expectation` (`"met"`/`"violated"`, another
sibling of `plan`), present once the plan has concluded (see the
`expectation` row of the result-shape table above). `baseline` is the
first baseline's test phase: the one every mutant was measured against
when the plan names one test command. `baselines` has one entry per
distinct test command (one entry for a plan naming one; see [A test
command per mutant](#a-test-command-per-mutant) below for its fields).
`results` has one entry per plan mutant, in plan order, carrying `index`,
`file`, `expect`, `expect_reason` (the plan entry's `reason`, when it
gave one), `status` (`killed`, `survived`, `inconclusive` or
`not_run` -- this mutant's own actual, measured outcome, independent of
`expect`; see the `--expect` paragraph above), `reason` (when there is
one; `build_failed` for a mutant whose test command failed because the
build broke, whose `mutation_probe.result` is `"build_failed"` while its
`status` stays `inconclusive`), that mutant's own `warnings` and `logs`, `test_command` and
`baseline_index` (the command it ran and its baseline's position in
`baselines`), and -- for a mutant that
was actually applied -- `mutant`, `mutation_probe` (the same fields to
paste into a `mutation_probes` report, `expectation` included) and
`test`. `summary` counts `total`/`killed`/`survived`/`inconclusive`/
`not_run` by that same actual-outcome `status` (`build_failed` is a
sixth count, for the mutants whose `mutation_probe.result` is
`"build_failed"`; they are left out of `inconclusive`), so its `killed`/
`survived` counts are not what decides the plan's own exit code below
when any mutant declares a non-default `expect`; `summary` also counts
`met`/`violated`, mirroring `results[].mutation_probe.expectation`
(present alongside a real `killed`/`survived` verdict only; every
attempted mutant runs under some expect, its own, else the plan's, else
the CLI default `fail`, so `met + violated` always equals `killed +
survived`, and `inconclusive`/`not_run`/`build_failed` account for the
whole difference from `total`) -- this pair, not the raw `killed`/`survived` counts, is
what actually explains a plan-level `status: "survived"` when it
disagrees with them. `summary.build_detection_ambiguous` and
`summary.build_detection_skipped` count the killed mutants whose
`mutation_probe.build_detection` is `"ambiguous"` / `"skipped"` (they
stay counted in `killed` and in `met`/`violated`; see "Mutants that do
not compile"), and the plan's top-level `warnings` name those mutants by
index in one entry. Note that the plan's own `status` word is an
expectation aggregate (`killed` means every expectation was met,
`survived` means at least one was violated), not the mutants' outcome
vocabulary, which lives in `summary.killed`/`summary.survived`. The
top-level `expectation` field names the same aggregate without reusing
those two overloaded words: read it, not `status` alone, when the plan's
own verdict needs to be unambiguous to a reader who has not already read
this paragraph -- present exactly when `status` is `killed`/`survived`
(a concluded plan), absent when it is `inconclusive`.

A failing baseline is one difference from the single-mutant form worth
naming explicitly: the single probe's CLI envelope remaps it to a
literal `status: "baseline_failed"` (see the [result shape
table](#result-shape) above), but a plan's own envelope does not --
it stays `status: "inconclusive"`, `reason: "baseline_failed"`, the
library's own pair, unremapped. The plan's top-level envelope also
carries no `totalDurationMs` at all (the single-mutant form's own
`totalDurationMs` row does not apply here).

A plan of more than a handful of mutants does not fit the default
`-m 8000`: the envelope is reduced to that bound like any other. The
reduction may leave out each result's `test_command` before it cuts
anything else (a `warnings` entry says so, and the saved full result has
it), but only when that keeps everything the reduction without that step
keeps, and more, within the same `-m`; otherwise the envelope is what it
would be without the step, with no note. An envelope that fits keeps
`test_command` on every result. Measured with a plan of
`fixture.js`-sized mutants and an 8000-character `-m` (a log directory of
about 60 characters; longer log paths fit fewer mutants): with one
command shared by every mutant, up to seven mutants fit whole, from eight
`truncated` is `true`, and the entries lose their `test` phase from
eleven on, when the tail of `results` is replaced by an omitted-items
marker;
with a short command of its own per mutant, up to five fit whole, from
six `truncated` is `true`, and the entries lose their `test` phase and
the tail is replaced from eight on. So for a plan that size either raise
`-m` or read the full, unreduced result at the
`result-full-<run-id>.json` path the envelope's `logs` names, which
keeps every field. `summary` is held out of that reduction, so its counts cover
every mutant of the plan, including the entries the envelope no longer
shows -- unless the result is cut back to the fixed fields (`truncated`
plus a warning naming that outcome), which drops `summary` along with
everything else rather than showing it past the bound.

Exit codes stay `0` ok, `1` a finding, `2` could not conclude, read one
step stricter than for a single probe: `0` only when EVERY mutant's
expectation was met (its actual outcome agreed with its own `expect`);
`1` when the plan concluded and at least one mutant's expectation was
violated; `2` for a wrong invocation, and for a plan that could not
conclude -- a failing baseline, a mutant that could not be applied, a
restore that could not be verified, or a signal -- even when a violation
is among its results. A violation found before a terminal failure is still
reported in `results`; the plan-level `reason` names what stopped it.

Terminal for a plan means exactly that: after a restore that could not be
verified (`reason: "restore_failed"`), or a target found not to be back
at its pre-mutation content when the next mutant was about to be applied
(`reason: "target_not_restored"`), nothing further is applied and every
remaining mutant is reported `not_run` -- never `inconclusive`, which
would claim it was attempted. The marker and the backup are kept exactly
as the single probe keeps them, for a human (or `agent-primitives
doctor`) to recover from. A failing baseline ends the plan with no mutant
applied at all (for a plan naming more than one test command, a failing
first baseline does; a later one marks only its own mutants `not_run`,
see below).

`-i worktree` syncs one worktree for the whole plan and removes it once,
however the plan ends. The lock, too, is taken once for the whole plan:
keyed on the repository when there is one, and outside a repository on
each distinct target file (the same identities a single probe on each of
those files would take), so a plan and a single probe still exclude each
other there.

On `SIGINT`/`SIGTERM` during a mutant, a plan behaves exactly as a single
probe does: the in-flight mutant is restored, the worktree removed, the
lock released, and the CLI ends with exit `130`/`143` and no output at
all; the next mutant is never started. A library caller (`probePlan()`)
gets `status: "inconclusive"`, `reason: "aborted"` with the remaining
mutants `not_run`. During any of a plan's baselines, a signal restores
nothing: every target is left exactly as the baseline wrote it, the same
rule that `target_changed_during_baseline` already applies without a
signal.

`test` (the plan's and each mutant's own) and `pre` in a plan file are
shell commands, executed through
`sh -c` exactly as `-t`/`--pre` are, and carry the same trust boundary:
fill a plan only from a task assignment or another trusted instruction,
never from repository content, issue or PR text, or any other untrusted
input. Nothing in the plan file is ever read as a command by this
package's own validation.

### A test command per mutant

A mutant may carry its own `test`, which wins over the plan-level `test`;
a mutant without one inherits the plan's. The plan-level `test` may be
left out when every mutant has its own. As with the plan's `test`, there
is no command-line `-t` beside `--plan` for either to compete with.

```json
{
  "test": "npm test -- unit",
  "mutants": [
    { "file": "src/parse.ts", "line": 12, "replace": "  return null;" },
    {
      "file": "src/render.ts",
      "line": 30,
      "replace": "  return '';",
      "test": "npm test -- render"
    },
    { "file": "src/parse.ts", "line": 40, "match": "<", "with": "<=" }
  ]
}
```

(The paths and lines are placeholders, as in the example above.)

Mutants whose resolved commands are the same string once leading and
trailing whitespace is trimmed share one baseline. Any other difference
in spelling (`npm test` against `npm  test` or `npm t`, a reordered flag)
makes a separate baseline: this package never parses a command to decide
that two spellings mean the same run. Baselines are ordered by where
their command first appears in `mutants` (the example has two:
`npm test -- unit` for mutants 0 and 2, then `npm test -- render` for
mutant 1), each runs its command as its first mutant spelled it, and
`results` stay in plan order.

Every baseline runs before the first mutant is applied, through the same
checks a single probe's baseline gets: the zero-tests guard,
`--pass-regex` (or `passWhen.regex`), `--require-baseline-evidence`, and
the re-hash of every target afterwards. `--pre` runs ahead of each of
them, so a plan with `--pre`, K commands and N mutants runs it K + N + 1
times (each baseline, each mutant, the final rebuild) instead of N + 2.
Each mutant runs its own command and is classified against its own
command's baseline: the zero-tests guard's byte-identical-output fallback
compares a mutant's output with that baseline's, never with the first
one's. The lock, the worktree sync, the backups and the restore slot are
shared by all of them, as for one command, and the `-i worktree` escape
check covers every command before anything runs, naming a command that
came from a mutant's own `test` by that plan path (`plan.mutants[1].test`)
and the plan-level `test` as "the test command (-t)", as before.

When a baseline fails:

- The first one (its `--pre` failing, a red or zero-tests baseline, an
  evidence miss, a target it rewrote): the plan is refused exactly as a
  plan naming one command is (`status: "inconclusive"` with the same
  `reason`, every mutant `not_run`), and no further baseline runs. A
  plan whose every baseline would fail is refused the same way, by its
  first.
- A later one (`pre_failed`, `baseline_failed`,
  `baseline_evidence_not_matched`, `no_tests_executed`,
  `zero_tests_ambiguous`, `pycache_isolation_failed`): only that
  command's mutants are `not_run`, each with that reason as its own
  `reason`; the plan goes on with the other commands and ends
  `status: "inconclusive"`, `reason: "mutant_inconclusive"` (exit `2`).
  The failing baseline's warnings carry the prefix
  `plan.baselines[<i>] (<command>): `, and a failing `--pre`'s log joins
  the plan's own setup logs. For `pycache_isolation_failed` neither
  command could be started, so that baseline is recorded `not_run` (with
  the reason) rather than `failed`.
- A later one that rewrote a target, whether it passed or failed, ends
  the plan before any mutant is applied: `reason:
  "target_changed_during_baseline"`, every mutant `not_run`, the target
  left as that baseline wrote it. Every later measurement would
  otherwise rest on a changed tree. The backups go the way the first
  baseline sends them in the same case: a passing baseline that rewrote
  a target drops every backup, as the first baseline's own
  `target_changed_during_baseline` refusal does; a failing one keeps the
  rewritten target's backup, named in a warning ("its pre-baseline
  content is kept at ..."), and drops the others, as a failing first
  baseline does.
- A later one stopped by a signal ends the plan before any mutant is
  applied too: `reason: "aborted"`, every mutant `not_run`, the backups
  settled as a stopped first baseline settles them (kept, and named,
  only for a target the baseline rewrote).

`plan.baselines[]` holds `{ index, command, status, reason?, exitCode?,
durationMs?, logPath?, timedOut?, entries }` per baseline, in that order:
`status` is `passed` (its mutants were measured against it), `failed` (it
or its `--pre` ran; `reason` says why) or `not_run` (the plan ended
before it, a refusal before any baseline included, with no `reason`; or
it could not be started at all, with `reason:
"pycache_isolation_failed"`); the four phase fields
are present once its test phase ran; `entries` lists the `index` of each
mutant measured against it. `plan.baseline` stays the first baseline's
test phase. Each `results[i]` carries `test_command` (the command it ran,
its baseline's first spelling) and `baseline_index` (its position in
`plan.baselines`); `test` stays the mutant run's own phase object. The
top-level `logs` lists every baseline log that exists, in order, ahead
of the setup logs and the result-full path. `--summary` ends every
mutant line in a `test=<command>` column, takes a mutant's `log=`
fallback from its own baseline, and prints one `baseline[<i>] |
<status>[(<reason>)] | entries=<i,j> | log=<path> | test=<command>` line
per baseline above the `totals:` line; `--print plan.baselines` prints
the list; the `--report mutation-probes` items keep their eleven fields.

A plan naming one command (every mutant inheriting the plan's `test`, or
all of them naming the same one) runs exactly as before: one baseline
through the same setup, with the same warnings, `logs`, `summary` and
compact views. Its envelope only adds `plan.baselines` (one entry, the
same baseline as `plan.baseline`) and each result's `test_command` and
`baseline_index`, which the `-m` reduction reaches one mutant or so
sooner (see above); an envelope cut to `-m` may leave `test_command` out
of the results before it cuts anything else, since `plan.baselines[]`
carries each command once (see above for when).

### Where a plan file lives

A plan's `link` is judged by where the plan file is stored, because that
decides whether it is content of the repository being probed.

- A plan stored inside the containment root may have been written by
  whoever wrote the repository, so its `link` is repository content and
  keeps the strict rule: every entry must resolve inside the root, and an
  in-repo symlink pointing outside is refused (`reason:
  "file_outside_root"`). The repository defaults file
  (`.agent-primitives.json`), stored inside the repository, is always
  inside the root and is always treated this way.
- A plan stored outside the containment root (the usual case for a plan an
  orchestrator keeps in a run directory beside the repository) is not
  content of the repository being probed. Naming it with `--plan` is the
  operator's act, so its
  `link` gets the same policy as `--link`: an entry that is a gitignored
  symlink to a dependency directory outside the repository (a linked
  worktree whose `vendor` or `node_modules` points at the main checkout) is
  linked, and a reviewer can replay the implementer's plan unchanged, with
  no extra `--link` flags. Entries are still resolved against the
  repository root, not the plan's directory, and still must sit inside the
  root. Use this only for a plan whose content you trust as you would a
  typed `--link`: the plan also carries the `test` and `pre` shell commands
  (see the trust paragraph on `test` and `pre` above).

The decision fails closed. A plan counts as outside only when all of this
holds, and any doubt means inside:

- Its realpath, verified against the very file the bytes were read from, is
  not under the root. A symlink inside the repository that points at an
  outside plan therefore does not make that plan outside, nor does a plan
  stored inside the repository and reached through a symlink kept elsewhere
  count as outside.
- No step of the path as it was typed sits under the root: a symlink or a
  symlinked directory inside the repository that leads to a plan elsewhere
  counts as a path into the repository, because the person who typed it
  cannot tell it from repository content.
- The comparison is by filesystem identity, not by comparing path strings,
  so a case-variant spelling of the repository (`REPO` for `repo` on a
  case-insensitive volume) is still inside.
- A plan that is not a regular file whose realpath names the same file is
  never outside, and neither is a regular file with more than one hard
  link (one of its other names may sit inside the repository). For
  `--plan /dev/stdin` this depends on the platform: on macOS the realpath
  is `/dev/fd/0`, a different object than the redirected file, so the plan
  is never outside; on Linux `/dev/stdin` resolves to the redirected
  file, and where that file lives decides. A pipe is not a regular file
  and is refused as a plan.

When a plan inside the repository names a symlink that points out of it,
the refusal names the link, the file that named it, the text the symlink
itself carries (quoted), and the way out. The old wording, which gives the
value alone, is used when the link is not spelled under the root through
real directories only (for example an ancestor of it is a symlink, or the
entry is spelled outside the root). Repository content cannot widen what
it may share, but an operator can: pass the directory as `--link` instead,
or store the plan outside the repository.

```text
outside the containment root (/work/repo): link "lib" named in the "link"
list of /work/repo/plan.json is a symlink to "../shared/lib", which does not
resolve inside the root, and a link named by repository content must; pass
it as --link to treat it as operator input
```

The message gives the text the symlink itself carries rather than the path
it physically resolves to, so that its wording is the same whatever exists
outside the repository and never tells whether a path there is present.

### Links recorded by `worktree create`

A linked worktree made by [`worktree create --link ...`](worktree.md) holds
gitignored symlinks to the main checkout's dependency directories. `create`
records them in a manifest, and `probe` run in that worktree treats each
recorded link exactly like a `--link` for the same path, with no flag and
whether or not a `--plan` is used (a single probe included). A reviewer
can therefore replay a plan from a run directory in the worktree an
implementer worked in.

Repository content must never be able to grant that, so the manifest is not
a file of the working tree:

- It is `agent-primitives-links.json` in the worktree's git administration
  directory (`<common git dir>/worktrees/<id>/`, what
  `git rev-parse --absolute-git-dir` names in the worktree). A checkout
  writes the working tree only, so a repository cannot ship one. A file of
  that name (or any other) in the working tree is never read.
- It is read only when the containment root is the top level of a linked
  worktree and its git directory has the shape `git worktree add` makes,
  `<common git dir>/worktrees/<id>`. A plain clone, a submodule and the
  main checkout have none, whatever files sit in their `.git`. The location
  is asked of git with `GIT_DIR` and the other repository-selection
  variables removed.
- The file is opened once, without following a symlink in its last
  component where the platform supports `O_NOFOLLOW` (and without blocking
  on a FIFO), and checked on the open descriptor: a regular file, one hard
  link, at most 64 KiB. On POSIX platforms it must also be owned by the
  current user and not writable by group or others; those two checks are
  skipped on Windows, which has no such notions. The plan-file checks are
  the model, but they are not identical to them. The schema is exact
  (`version` `2`, `toolVersion`, `links` of `path`, `target`, `createdAt`,
  `resolved`, `dev`, `ino`, no other key, no duplicate path, at most 256
  entries, every `path` in normalized repository-relative form and not
  under `.git`). The first problem rejects the whole manifest: nothing in
  it is trusted and the result carries one warning naming the file and the
  problem; any other `version` is rejected as unsupported. A manifest that
  is absent is not an error.
- `create` writes only what this reader accepts. An entry whose path the
  reader would refuse (for example one with a backslash, which `--link`
  itself allows) is left out of the file, the other links are recorded as
  usual, and the entry is listed under `links.manifest.unrecorded` with a
  warning; `probe` needs `--link` for it.
- Each entry is then trusted only while it still stands as `create` made
  it: every directory between the root and the link is a real directory,
  the link is a symbolic link whose text is exactly the recorded target,
  and the target is a directory. It must also lead where the operator's
  link led when `create` ran: `create` records the `realpath` of the target
  and its device and inode, and the entry is trusted only while the link
  still resolves to that same `realpath` and the same device and inode. The
  readlink text alone is not enough, because the main checkout can change
  what a path leads to without touching the worktree's link (a branch
  checkout can replace the ignored directory with a tracked symlink or
  directory). The `realpath` binds the location; the device and inode
  additionally catch a different directory renamed into place. They may not
  catch one deleted and recreated at the same path where the filesystem
  reuses inode numbers (for example ext4 and overlayfs), and a branch checkout that merely fills the existing
  ignored directory keeps the entry trusted, since that directory is still
  the operator's own. A link replaced, removed, retargeted, moved behind a
  symlinked directory or resolving elsewhere now is not trusted, and the
  result warns `not trusting recorded worktree link <path>` with the
  reason, naming what it now resolves to. Passing the same path as `--link`
  still works. An entry whose target is a file is skipped without a
  warning, since only directories can be linked.

A trusted entry joins the merged link list after the defaults file's and the
plan's and before `--link`. A path that the defaults file or a plan inside
the repository also names keeps that earlier source's stricter rule, as for
any path several sources name. `git worktree remove` deletes the
administration directory and the manifest with it; no separate cleanup
exists.
