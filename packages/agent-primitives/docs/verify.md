# `verify`

Runs a fixed set of named checks (`build`, `typecheck`, `lint`, `test` by
default, or a repository `.agent-primitives.json` preset when there is one)
and reports a compact, bounded summary instead of raw tool output.
Part of the [agent-primitives](../README.md) CLI.

```bash
agent-primitives verify
agent-primitives verify -c typecheck,test
agent-primitives verify -x lint='eslint . --format stylish' --fail-fast
```

- `-c, --checks <list>`: comma-separated check names, in run order
  (default `build,typecheck,lint,test`, deduplicated preserving the first
  occurrence; build before typecheck, matching the CI convention of
  building before typechecking against built output). When the repository
  carries a `verify` preset and `-c` is absent, the preset's own list is
  the default instead (see "Repo preset" below). An item that is
  not a valid check name is accepted as an implicit `-x`: the item runs
  as the check's command under a derived name, with a warning naming the
  canonical `-c <name> -x '<name>=<command>'` form (see below). Such an
  item executes as a shell command, like an `-x` value: never fill `-c`
  from untrusted text. Empty items are dropped (an empty list resolves to
  `nothing_verified`); at the API, an empty or whitespace-only item is a
  usage error.
- `-x, --exec <name=command>`: override a check's command (repeatable; a
  name that is not in the run list is still run, appended in the order
  given). Its value executes as a shell command; never fill it from
  untrusted text (repository content, issue or PR text, or any other
  content that did not come from the trusted caller).
- `--fail-fast`: stop after the first check that fails or errors; a
  skipped check falls through instead of stopping the run; the next
  check's command is never invoked once a real failure or error stops it.
- `--timeout <s>`: per-check timeout in seconds (no timeout by default).
  The check's whole process group gets `SIGTERM`; `SIGKILL` follows after a
  2-second grace for whatever of the group is still alive, also when the
  command itself already ended on the `SIGTERM` (a wrapper such as
  `sh -c '...; true'` or `npm test` whose child ignores it). The check
  therefore reports its result up to that grace later than the timeout, so
  nothing of it outlives the CLI. A descendant that put itself in a process
  group of its own is out of reach.
- `--max-log-mib <n>` (API `maxLogMiB`): limit on the log of each check run
  (its stdout and stderr together), a positive number of MiB, default
  `1024`, the same as `guard`'s. What is counted is what is written to the
  log, the output decoded as UTF-8. Output that would take the log past the
  limit is not written, nothing after it is either, and the check's process
  group is killed with `SIGKILL`. The check is then `status: "error"`,
  `reason: "log_cap"` (exit `2`) with one failure naming the limit,
  whatever its exit code (`exitCode` is `0` when the command ended before
  the kill) and whatever `--pass-regex` would find; the later checks still
  run unless `--fail-fast` is given. An aborted run is reported as aborted
  instead; `log_cap` comes before a timeout. `--repeat` stops after a run
  that was cut. Files a command writes itself are not limited, and neither
  are the `--setup` and `--smoke` commands of `worktree create`.
- `--max-failures <n>`: caps each check's own `failures` list, a positive
  integer, default `20`; a cut sets `truncated: true` and writes the full,
  uncapped result to the log directory.
- `--repeat <n>`: runs each check `n` times, sequentially, instead of once:
  an integer from `1` (the default) to `100`, and given twice is a usage
  error. See [Repeating checks](#repeating-checks) below for what one check
  then reports.
- `--pass-regex <name=regex>`: opt-in per-check success predicate
  (repeatable, parsed the same way as `-x name=command`: split on the
  first `=` only, so a pattern containing `=` is preserved intact; a
  later `--pass-regex` for the same check name replaces an earlier one,
  the same last-wins rule `-x` itself already follows). Compiled through
  the same shared `compilePassRegex` (always the `m` flag, so `^`/`$`
  anchor to each line of the check's combined stdout+stderr, not only to
  the buffer's first/last character) `probe`'s own `--pass-regex`/
  `passWhen.regex` already use. Once a check's name has an entry here, a
  match against that check's combined stdout+stderr decides `status:
  "pass"`/`"fail"` in place of its exit code, whatever that exit code is
  -- for a test runner whose exit code alone is not trustworthy (PHPUnit
  9.6 exiting non-zero on a green suite purely over deprecation notices
  is the motivating case): a match on a non-zero exit is a `pass`, with a
  warning naming the exit code (a shell's own 128+N signal-kill band gets
  its own wording -- "the suite may have been cut short" -- rather than
  reading like deprecation noise); no match on exit `0` is a `fail`, with
  a warning naming the pattern, and a truncated output tail on that miss
  is called out too, since the pattern may simply have matched whatever
  fell outside it. `exitCode` itself is still reported in the check's
  result as data either way, and the result names the pattern that was
  applied (`passRegex`), so a reader can tell an opt-in verdict from a
  plain exit-code one apart from the warning. A check with no
  `--pass-regex` entry is entirely unaffected: its verdict, and its
  result shape, are byte-identical to before this option existed. A
  predicate-decided `pass` still reports the detector's own parsed
  `summary`/`failures` as data (unlike a predicate-decided `fail`, which
  gets no synthetic failure entry either): when that parse still shows a
  nonzero `summary.failed` or a nonempty `failures` list -- a pattern
  that matched a banner line ahead of a genuinely red summary is the
  motivating shape -- a warning names the detector and how many failures
  it parsed, since the verdict itself stays `pass` (the predicate, not
  the detector, decides once configured) but a reader should know the
  pattern may be too loose. Exit `126`/`127`, a per-check timeout, and a
  check killed by an abort are never reclassified by a predicate -- those
  shapes answer nothing about pass/fail either way, predicate or not --
  and each now warns that the predicate was never consulted, the same as
  a requested-but-`skipped` check already does, rather than dropping the
  predicate silently; naming a REQUESTED check that nonetheless resolves
  to `skipped` (no matching `package.json` script and no `-x` for it) is
  not an error, but a warning names the pattern that was never
  consulted, since a predicate on a check that never runs at all is
  otherwise a silent no-op. Naming a check here that is neither
  requested (`-c`/the default list) nor `-x`-overridden at all is
  `status: "usage_error"`, exit `2`, rather than a silent no-op: the
  predicate would never be consulted. An empty pattern (e.g. a stray
  trailing `=` in `--pass-regex name=`) is rejected as a usage error too,
  since `new RegExp("", "m")` matches any output and would silently turn
  the check into an unconditional pass. No config-file
  (`.agent-primitives.json`) home for this predicate yet: the file's
  `verify` section presets which checks run and which script each one
  names (see "Repo preset" below), never a predicate.

Every resolved check name, from `-c` and from `-x` alike, is validated
against a conservative pattern (letters, digits, `_`, `.`, `:`, `-`) before
any command is built. An `-x` key outside that pattern is `status:
"usage_error"`, exit `2`, and is never run. A `-c` item outside the
pattern is not a usage error: it is accepted as an implicit `-x`. The
canonical form stays `-c <name> -x '<name>=<command>'`; the implicit form
is a convenience for the common mistake, and every implicit item carries
one warning naming the item, the name it was given, and its canonical
form. To run a script that is not one of the default check names (for
example `typecheck:test` or `format:check`), prefer giving it a name with
`-c` and its command with `-x`:

```sh
# canonical (recommended):
agent-primitives verify -c typecheck_test,format_check \
  -x 'typecheck_test=npm run typecheck:test' \
  -x 'format_check=npm run format:check'

# accepted as two implicit -x checks, each with a warning naming the
# canonical form:
agent-primitives verify -c 'npm run typecheck:test,npm run format:check'
```

How a `-c` item resolves:

- An item matching the name pattern is a check name run as
  `npm run <name> --silent`, exactly as before, even when it reads like
  a command (`tsc`); no warning.
- Any other item is the check's own command, run through exactly the
  `-x` resolution path, under a name derived from the item (non-name
  characters become underscores, leading non-alphanumerics and trailing
  underscores are dropped, `check` when nothing remains).
- A derived name that collides with an already-resolved name (a plain
  `-c` name, an `-x` key, or an earlier derived name) gets a numeric
  suffix (`_2`, `_3`, ...) until it is unique: the plain name or `-x`
  key always keeps its own name, and both checks run.
- Identical command items collapse to one check, the same way a
  duplicated `-c` name does.

A check's command inherits the caller's environment, including the variables
that point git at another repository (`GIT_DIR`, `GIT_INDEX_FILE` and the
like, as a git hook sets them). `probe` removes those from its `--pre` and
`-t` commands (see [probe.md](probe.md)); `verify` does not.

## Repo preset

`.agent-primitives.json` may carry a `verify` section that says which
checks this repository runs and which npm script satisfies each one, so a
clone needs no `-c`/`-x` incantation. It is the same file `probe` reads for
its `link` list (see [probe.md](probe.md), "Repo defaults file"), and it is
read the same way and by the same loader: **the whole file is validated
once, for every consumer**. An invalid `verify` therefore also refuses a
`probe` run in that repository, and an invalid `link` (or an unknown key,
or an unreadable file) also refuses `verify`. And because that validation
is fail-closed on unknown keys, an older `probe` refuses a file carrying
`verify` outright instead of ignoring the key: that is the design, not a
bug.

```json
{
  "verify": {
    "checks": { "build": "compile", "lint": "lint:ci", "test": "test:ci" },
    "order": ["build"]
  }
}
```

`checks` maps a check name to the npm SCRIPT that satisfies it, `order`
(optionally) lists the subset of those names to run first; the rest follow
in the file's own key order. A preset never adds a command, only a script
name, and that is its trust story: a script name is exactly as trusted as
the `package.json` `scripts` entry it points at, and it is checked against
the same conservative allowlist, so it cannot carry a shell metacharacter,
and it cannot start with `-`, so it can never reach npm as a flag
(`--workspaces` would silently change what every script in the run means).
Commands stay where they always were: in `-x`, given by the caller who runs
the command, not in a file inside the repository.

The file is read at the repository root -- the git work-tree root, or the
invocation cwd outside a repository, exactly `probe`'s own containment root
-- while `package.json` is still read at the invocation cwd. In a monorepo
that means one file at the root whose script names are looked up in the
package `-C` pointed at.

Precedence, and what runs:

| Input                | What runs                                                                                                                                                                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| file alone (no `-c`) | the preset's own list (`order`, then the remaining keys in file order), NOT the built-in list; every check resolves to its preset script                                                                                               |
| `-c` alone (no file) | unchanged: the `-c` names, each resolved against `package.json`                                                                                                                                                                        |
| file + `-c`          | the `-c` order selects from the union of the preset names and the built-ins; a selected preset name still runs its preset script                                                                                                       |
| file + `-x`          | only the `-x` check runs (an explicit check without `-c` is the whole run set, see Check resolution); the preset list does not run beside it                                                                                           |
| file + `-c` + `-x`   | `-c` gives the order, the preset gives the script, `-x` wins wherever it speaks (an implicit `-x` from a command `-c` item counts as `-x`)                                                                                             |
| `verify` key absent  | the built-in list, exactly as before this option existed                                                                                                                                                                               |
| `checks` empty       | nothing runs: `status: "usage_error"`, `reason: "empty_preset"`, exit `2`                                                                                                                                                              |
| file absent          | unchanged: the built-in list                                                                                                                                                                                                           |
| invalid file         | nothing runs: `status: "usage_error"`, `reason: "defaults_file_invalid"` (or `defaults_file_not_readable` for a directory, a symbolic link, an unreadable file or one over the 64 KiB cap), exit `2`, the message naming the path and the offending key |

A preset key must be a check name, must not look like an integer (a JSON
object reorders such keys, so the file's own order could not be honoured)
and must not be `__proto__`; a preset value must be a non-empty string
naming a script; `order`, when present, must be an array of distinct names
taken from `checks`; and `checks` and `order` are the only keys the section
takes, so a key beside them (an `oder`, a typo for `order`) is refused the
way an unknown top-level key is, its message naming the full path
(`verify.oder`) rather than being read as a key that was not given. Any of
those refused is `defaults_file_invalid` naming the key, before anything is
spawned. A preset entry whose script `package.json` does not define is that
check's ordinary `no_script` non-pass, and its warning names the preset
entry (`<name>: no_script: the repo preset maps this check to the npm
script "<script>", which package.json does not define, and no -x override
was given`); a preset never falls back to the script of the check's own
name.

Every `CheckResult` carries `source` saying where its command came from:
`exec` (an explicit or implicit `-x`), `preset` (the repo preset's script),
`script` (the `package.json` fallback on the check's own name), `argv` (an
`--argv` check, see [Argv-form checks and selectors](#argv-form-checks-and-selectors))
or `none` (the `no_script` skip). The text renderer shows it on each per-check line
(`  [pass] build [preset] (npm run compile --silent) - 120ms`) and the JSON
envelope carries it per check, so a reader can tell a preset's script from
a `-x` command without recomputing the precedence.

## Check resolution

An explicit check given without `-c` is the whole run set. `verify -x
name=cmd` runs `name` and nothing else, and so does `verify --argv name=[...]`
(or both together: just those checks); neither the built-in list
(`build`, `typecheck`, `lint`, `test`) nor a repo preset's list runs beside
them, and no hint is printed. With `-c` the listed names run and the
explicit checks are added after them (`-c build -x extra=cmd` runs `build`
and `extra`; `-c ''` with `--argv` runs just the argv checks). With none of
`-c`, `-x` and `--argv` the preset's list, or the built-in list, runs as
before. The rule lives in the library: `verify()` called with `overrides` or
`argvChecks` and without `checks` behaves the same way. To keep the default
checks beside an explicit one, name them: `-c build,typecheck,lint,test -x
extra=cmd`.

Check resolution, per name: an `-x` override wins; then a repo preset entry
runs the script it names; otherwise a matching `package.json`
`scripts[name]` runs as `npm run <name> --silent`; a requested name with
none of these is recorded as `status: "skipped", reason: "no_script"`,
with a warning naming the missing script and, when no preset entry
named it, the remedy (`pass -c with the checks this repo has`). It is an
explicit non-pass: the
overall result is `status: "error"`, exit `2`, even when other requested
checks pass. Supply the command deliberately with `-x name=command` when
that is intended. When the resolved check list is empty (e.g. `-c ''`), or
every requested check resolves to `skipped`, the run also carries
`reason: "nothing_verified"`. A shell exit of `126` (not executable)
or `127` (not found) is `status: "error"`, never `"fail"`: it means the
check itself could not run, not that it ran and found a problem; the same
is true when the exec layer itself fails to even start a check at all
(e.g. an unwritable log directory): that check is `status: "error"` with
a synthetic failure naming the error, and the run continues. Every
check's output is run through a detector: candidate detectors are
consulted first by output shape, and the fallback detector (`generic` by
default) is used whenever none, or more than one, of them matches; command
text is only ever a tiebreaker among two or more matching candidates,
matched on whole-token boundaries, and only when it names exactly one of
them, otherwise the fallback is chosen and a warning lists the candidate
shapes seen. The default candidates parse `vitest` (the `Tests` summary
line, parsed segment-wise: whichever of `failed`/`passed`/`expected
fail`/`skipped`/`todo` vitest included, in any combination, e.g. `Tests  N
failed | M passed (T)`, `Tests  N passed (N)`, or `Tests  N skipped (N)`;
`expected fail` (an `it.fails` test that failed as expected, i.e. still a
pass) is folded into `summary.passed`, and `skipped`/`todo` both count
into `summary.skipped`; the ` FAIL  file > name` block with its assertion
on the next line, or ` FAIL  file [ file ]` with no name for a file that
failed to collect (a broken import); the `No test files found` case; and
the `Tests  no tests` case a failed collection also prints; this detector
does not parse vitest's separate `Type Errors`, `Errors`, or `Leaks`
summary lines, so a run whose only failure signal is one of those is left
to the failures invariant below instead of adding to `summary`), `tsc`
(`file(line,col): error TSnnnn: message`, identically whether or not
`--pretty false` was passed explicitly, since a non-interactive `tsc`
never colorizes on its own either way; `summary.errors` counts the
diagnostics), and `eslint`'s stylish formatter (a file header line, then
`line:col  severity  message[  rule]`; `error` rows populate `failures`,
with the rule id appended to the message when the row carries one, and
omitted for a rule-less row such as a `Parsing error: ...`; `warning` rows
count into `summary.warnings` alone and never become a failure, even on a
zero-exit check). Three more default candidates cover PHP: `phpunit`
(`OK (N tests, M assertions)`; `FAILURES!`/`ERRORS!`/`WARNINGS!`/`OK,
but incomplete, skipped, or risky tests!` plus a `Tests: N, Assertions:
M, ...` tally line whose named counts -- `Errors`, `Failures`,
`Warnings`, `Skipped`, `Incomplete`, `Risky`, and, under PHPUnit 11, the
two-word `PHPUnit Deprecations`/`PHPUnit Warnings`/`PHPUnit Notices` (a
meta issue about the test suite's own use of a deprecated PHPUnit
feature, not about the code under test) or the plain single-word
`Deprecations`/`Notices` -- are read by name, not position, since
PHPUnit's own field order changes with which marker fired; and `No
tests executed!`; a PHP-level deprecation notice on an otherwise green
run is reported as a detector warning, not a failure. The counts are
derived by spending the run's own stated total, one category at a time:
Skipped and Incomplete never execute, Failures, Errors and Risky always
do (a risky test ran, it just asserted nothing), so `passed` is what
remains of the executed count after failures and errors, never a
negative number and never more than the run itself reported. `Warnings`
is version-dependent, read off PHPUnit's own version banner: under
PHPUnit 9 it does not execute either (PHPUnit counts a warning such as
`No tests found in class "X".` as a whole synthetic test that never ran
a body), but under PHPUnit 10/11 the same plain `Warnings: N` token
counts N tests that DID run and raised a PHP-level warning during their
own execution, so it executes there, folded into `passed` the same way
`Risky` is (captured real, PHPUnit 11.5.56: a single test raising
`E_USER_WARNING`, `Tests: 1, Assertions: 1, Warnings: 1.`, exit `0`,
derives `passed: 1`, not `passed: 0`, and names the count in a
`phpunit_warnings:` detector warning, since `summary.warnings` stays `0`
there). A prerelease banner (`PHPUnit 11.0.0-RC1`) is read at its own
major too. Output whose banner is not present at all (front-truncated
away) keeps the PHPUnit 9 reading for the summary, as the fail-safe
default, but is NOT read as a verdict about whether anything ran: see
[probe.md](probe.md)'s zero-tests reading.
`Deprecations`/`Notices` and their two-word `PHPUnit `-prefixed
counterparts are read (so a two-word one no longer breaks the whole
tally line's match) but deliberately spent nowhere on any PHPUnit
version: they are raised inside a test that genuinely ran, so treating
them as not-executed would wrongly shrink a real `passed` count. A
numbered `N) Class::method` entry becomes a `failures` entry only under
an error or failure section header, or under PHPUnit 11's own `There was
1 PHPUnit error:` section kind (a suite-level failure such as an invalid
data provider, counted under the tally's `Errors:` the same as an
ordinary error), since a risky or incomplete entry carries the same
header shape), `phpstan` (` [OK] No errors`, or a per-file table closed by
` [ERROR] Found N errors`, `summary.errors` preferring that stated
total over the row count), and `phpcs` (one `FOUND N ERRORS ...
AFFECTING M LINES` summary PER FILE, summed across every file rather
than read from the first alone, over one `<line> | ERROR | message` row
per finding; a clean run prints nothing at all, so there is no "no
errors" shape for this one to match, same as the tsc/eslint detectors'
own clean captures). Each `phpunit` entry's own `file:line` locator line
(set off by a blank line above it in PHPUnit's default reporter) is
matched against the RAW line, never a trimmed one, both for the blank
check and for the locator regex itself: so an indented diff row that
merely looks like `word:digits` once trimmed (a `sebastian/diff`
context/added/removed row always carries a leading space, `-` or `+`)
is never mistaken for it, and a one-space "blank" row (the same
`sebastian/diff` shape for an unchanged blank line) never wrongly
blank-gates the very next unindented row into being misread as the
locator either. An uncaught exception's multi-frame trace prints one
`file:line` per frame back to back with no blank line between them, and
only the first (innermost, throw-site) frame becomes `file`/`line` --
the same convention every single-frame capture already follows -- with
the remaining CONSECUTIVE frames (no blank line, no other text, between
them) consumed and dropped rather than folded into `message`; a LATER
locator-shaped line that is not consecutive with that captured frame,
such as a chained exception's own PHPUnit 9.6 `Caused by` block, is
folded into `message` like any other text instead of being consumed.
All three target each tool's own DEFAULT non-colorized text
output; a non-default format (PHPUnit's JUnit XML, PHPCS's
`--error-format=raw`, or forced ANSI colors on any of the three) is out
of scope and falls to `generic`. PHPUnit's `--testdox` and `--teamcity`
reporters are the measured exception: both still print the run's marker
line and its `Tests: N, Assertions: M, ...` tally unchanged, so
`phpunit` is still selected and every summary count is right under them;
what they drop is the numbered `N) Class::method` entries, so `failures`
comes back empty. See [non-js-test-runners.md](non-js-test-runners.md)
for the exit-code assumption these three inherit like every other
check here.
No reporter flags are injected: whichever of these shapes a check's own
script happens to print is parsed as-is; a check that emits more than
one shape at once (a `pretest` build followed by `vitest`, say) is
ambiguous and falls back to `generic`, same as any other ambiguous
case. Every file-path capture across these detectors is matched
structurally (up to the shape's own separator, such as vitest's `>` or
tsc's `(line,col):`), never merely up to the first whitespace, so a path
containing a space is still captured whole. ANSI color codes are stripped
before any of the vitest/tsc/eslint detectors matches or parses, since a
tool run in a fully non-interactive environment can still default to
colorized output (only SGR sequences are stripped; none of these three
tools' default text output emits cursor-movement or other non-SGR
escape sequences). eslint 10
(a devDependency, used only for the `eslint` detector's test fixtures)
requires Node `^20.19.0 || ^22.13.0 || >=24`,
narrower than the `>=22` this package itself requires; that floor
applies to developing this package, not to a caller running the built CLI.

A check whose output shows that no test ran is not `pass`. When a check's
status would be `pass` (the command exited `0`, or `--pass-regex` decided
`pass` on any exit code) and its combined output is a summary that `probe`'s
zero-tests guard reads as "no test executed" (see [probe.md](probe.md)), the
check is `error`, not `fail` or `skipped`: `reason: "no_tests_executed"`, a
failure that says the command exited `0` but ran no test (naming the runner
and carrying the output tail; when `--pass-regex` decided `pass` on a
non-zero exit, the text names the predicate and the exit code instead),
`summary.errors >= 1`, and a run-level warning `<name>: no_tests_executed:
...`. An evidence envelope records `result: "error"` through the usual
status mapping; the envelope schema is unchanged.

The rule covers the recognised plain-text summaries (colour escapes are
stripped first) of vitest (every test skipped or todo, vitest's own `No
test files found` line or the phrase under a vitest banner, a JSON summary
with nothing executed), `node --test` (`tests 0`), pytest (nothing
collected, or only skipped or deselected tests), `go test` (`[no tests to
run]` on every package, or only `[no test files]`) and PHPUnit (`No tests
executed!`, an all-skipped run, a stated `OK (0 tests, ...)`, a PHPUnit 9
warnings-only run). A check that prints several vitest `Tests` summaries
is judged on all of them: one showing a passed or failed test keeps the
`pass`, whichever comes first. The rule reads the output, not the selected
detector, wins over `--pass-regex` (a match never turns a no-test run into
a pass), and only ever downgrades a `pass`: a non-zero exit keeps its
`fail` or `error`. It does not cover vitest's tap and junit reporters,
`go test -json`, an all-skipped `node --test` run (`tests N` with `skipped
N`), a summary pushed out of the captured output tail, or a runner with no
reader (jest and others): their output keeps today's result. A PHPUnit run
whose output cannot be read either way (a banner-truncated tally, a
mid-suite `exit()`/`die()`) is not claimed to have run nothing: it stays
`pass` with the `zero_tests_ambiguous:` warning. A suite that is
deliberately all skipped or todo, or a filter that matches nothing (a `-t`
name that selects no test, vitest `--passWithNoTests` over no files),
therefore reports `error`: run without the filter or fix the selector.
Under `--repeat`, a merged `error` carries the reason when any run ran no
test.

Whatever the detector, a check that ends `fail` or `error` with zero
parsed failures always gets one synthetic failure entry (naming `timedOut`, or the exit code, plus the output tail) instead of shipping an
empty `failures` list, and an `error` check always reports at least one `summary.errors`; this synthetic entry is added on top of whatever count
the detector already reported, never doubling a count the detector already
got right. This synthetic entry, and the invariant that produces it, are
skipped entirely for a check whose `--pass-regex` predicate decided
`pass`: its `summary` and `failures` come straight from the detector's
own parse (e.g. PHPUnit's `OK (N tests, M assertions)` line gives
`summary.passed = N`, `summary.failed = 0`, `failures = []`), never
padded with a synthetic entry the predicate has already overruled. The
entry is still added when the predicate decided `fail` and the detector
itself parsed zero failures, the same as for a plain exit-code `fail`.
Truncation is read from exec.ts's own
`stdoutTruncated`/`stderrTruncated` flags (set when the command's real
output, at either its own 60-line or 6000-character-per-stream bound,
exceeded what the captured tail could keep), never recomputed from the
tail text itself: a captured tail that happens to end with a trailing
newline is not a reliable way to tell a truncated tail from an untruncated
one, since the phantom empty element a trailing newline leaves behind
after splitting on it is not a real line. When either flag is set, a
detector's own issue-row count can undercount the real total; the eslint
detector's own reported total is preferred, when the eslint detector was
the one selected for this check, where one can still be found in the tail
(eslint's `✖ N problems (N errors, M warnings)` line, which survives most
truncation since it is the last thing eslint prints); either way a warning
names the truncation, since the `failures` list itself can still be
missing entries even when the total is trustworthy. A detector's own
warnings, and a log file the run could not write to, are reported in the
top-level `warnings`, each prefixed with the check name.

Overall `status` is `error` if any check errored or was unresolved, else
`fail` if any check failed, else `pass`; `error` wins over `fail`. Exit code follows `status`
the same way every other subcommand's does.

`SIGINT` and `SIGTERM` are handled for every subcommand except `drift` and
`hygiene` (the signal ends those at once, see their docs). For the others the CLI kills
the command it is running with `SIGKILL` on that command's whole process
group, waits for that run to settle (so whatever the killed command had
in flight has landed), and then exits `130` or `143`. There is no
`SIGTERM` grace on this path, because a command that traps `SIGTERM`
would sit the grace out and the escalation that would eventually reach it
dies with the process that is exiting. Each command runs in a process
group of its own, so a terminal's Ctrl-C reaches the CLI alone; without
this a check's own worker would outlive the Ctrl-C that ended the CLI.
`probe` owns the two signals for as long as it runs, since it also has a
mutated file to restore and a lock to release before the process may end.

The environment variable `AGENT_PRIMITIVES_STDIO_WATCH_BOUND_MS` exists for
the package's own tests: a positive number of milliseconds that shortens how
long the pipes of a run that settled early are still watched (10000 ms by
default), and with it, when below 2000 ms, the wait on a signal. A larger
value changes nothing. `probe` has two more variables of this kind,
`AGENT_PRIMITIVES_SIGNAL_SETTLE_BOUND_MS` and
`AGENT_PRIMITIVES_TEST_HANDLER_DELAY_MS`, which `verify` does not read (see
[`probe`](probe.md#signals-locks-and-recovery)).

The exported `verify()` reports a run stopped that way rather than
guessing at it: the check that was running becomes `status: "error"` with
a failure naming the abort (never a synthesized `exit code null`
finding), every check queued behind it is left unstarted and named in a
warning, and the result carries `reason: "aborted"`. The CLI prints none
of that on a signal (see the "Signals, locks and recovery" section of
[probe.md](probe.md)).

## Repeating checks

`--repeat <n>` (API `repeat`) runs each check `n` times, sequentially, in
place of the single run taken without `--repeat`: one resolution per check
(so `-c`/`-x` resolution, name validation and the `package.json` lookup
all happen once) and `n` executions, each through its own command. `n` is
an integer from 1 to 100 written in plain decimal digits; `0`, a negative
number, a fraction, an exponent or hexadecimal spelling, anything above
100, or the flag given twice, is `status: "usage_error"`, exit `2`.
`--repeat 1` is the default and leaves the envelope exactly as it was:
none of the fields below appear, and the log file keeps its plain
`<name>.log` name.

A repeated check reports its runs merged into one row:

- `status` is `pass` only when every run passed. Otherwise it is the worst
  status seen across the runs, and `error` beats `fail` there exactly as it
  does across checks: a run that timed out, exited `126`/`127`, or never
  concluded makes the check an `error` whatever the other runs did. No new
  status string is introduced, and the overall status rule above is
  unchanged: it reads these merged per-check statuses like any other.
- `runs`, `passed` and `failed` count the runs actually performed and how
  they ended; `failed` counts every run that did not pass, an errored run
  included. `runs` is below the requested `n` when something stopped the
  loop early (`--fail-fast`, an abort, a run cut at the log limit, a check
  whose exec layer could not even start). A merged row carries `reason:
  "log_cap"` when a run was cut.
- `flaky` is true when the runs disagreed: at least one passed and at least
  one did not. It is the reader's cue that the check's own output is one
  sample rather than the story. A check that failed every run, and a check
  whose runs were bad in two different ways, are both not flaky: nothing
  passed.
- `warnings` are the union of the runs' warnings, in first-seen order. A
  warning that names the run's own log (`--pass-regex ... did not match
  ...; see <log>`, and the two other `--pass-regex` warnings that end in
  one) appears once when the runs' copies differ only in that path, and
  names the first such run's log; warnings that differ in anything else
  (an exit code, a pattern) stay separate.
- `failures` is the union of the runs' failures, de-duplicated by
  file+line+message (a detector that locates nothing de-duplicates on the
  message alone), in first-seen order. `summary`, `exitCode` and `timedOut`
  are the LAST run's, and `durationMs` sums every run's.
- `failures` is capped by `--max-failures` once, on that merged list: the
  cap is a limit on what the envelope reports about a check, not something
  a repeat multiplies. A cut sets `truncated: true` and writes the full,
  uncapped result to the log directory as always. Whatever the cap did, a
  run with `--repeat` above 1 always writes that file too, because it is
  where the per-run detail lives: `verify-full-<runId>.json` lists every
  run's own log path and exit code (`runLogs`), which the compact `checks`
  row does not carry.

Each run writes its own log file, `<name>.<k>.log` from `k = 1`, because
exec.ts opens a log file in append mode and two runs writing one name would
interleave their output. The envelope's protected `logs` key carries the
first run's log plus every failing run's: a run that passed adds nothing a
reader needs, while the first run's log is what a `flaky` check's pass looks
like. On every repeated run the path of that `verify-full-<runId>.json` file
is appended to the envelope's `logs` too, the way it is when `--max-failures`
cuts a list, while `--summary`'s `fullResult=` still names
`result-full-<runId>.json`, the envelope's own full result.

`--fail-fast` stops the repeat loop at the first run that did not pass,
and then skips the later checks exactly as it does without `--repeat`: the
check reports the runs it got (`runs` below `n`), and the checks behind it
are never started. `--timeout` applies to each run on its own (a 30-second
timeout with `--repeat 3` is three 30-second budgets, not one shared one),
and `--max-failures` caps the merged list as above. An abort is looked at
between runs as well as between checks: a run that had already started is
reported as an aborted `error` naming the abort, a run that had not
started yet is not started, and the checks behind this one are named in
the run-level warning with `reason: "aborted"`, as without `--repeat` (a
run stopped after the last check, with none left behind to name, says so
in the warning instead).

`--repeat` measures; it does not raise a limit for you. To bound a repeated
run by wall-clock time or memory (a repeat multiplies both), wrap it in
`guard`, which caps the whole `verify` invocation rather than any one run.

## Argv-form checks and selectors

`-x` and every default check run through `sh -c`. To run a command with no
shell in between, give it as a JSON array of strings:

```sh
agent-primitives verify -c unit \
  --argv 'unit=["npx","vitest","run","{selector}"]' \
  --selector 'unit=test/parser.test.ts' \
  --discovery unit=discovered-files.txt
```

Here `discovered-files.txt` is the output of `npx vitest list --filesOnly`,
one test file per line, and `{selector}` is a file filter. Do not pair an
`npx vitest list` entry (`file > describe > name`) with `-t {selector}`:
`-t` matches on the test name alone, a full `file > describe > name` line
selects no test, and the run is then reported as `error`
(`no_tests_executed`) rather than `pass`. One placeholder cannot carry a
file and a test name together.

- `--argv <name=json>` (repeatable): check `name` is executed straight from
  the list, program first. The result row says `source: "argv"` and carries
  the executed list as `argv`; `command` is only its display form: the same
  list as a POSIX shell string, every element that is not a plain word in
  single quotes. The label is also what `verify()` hands to a custom
  `execFn` as `cmd` (with the list in `options.argv`), so an `execFn` that
  ignores `options.argv` and runs `cmd` through `sh -c` still executes
  exactly that list. This holds for POSIX sh-compatible shells (sh, bash,
  zsh, dash, ksh); an `execFn` that uses csh, tcsh, fish or cmd.exe must
  honour `options.argv`. A selector must be one line without control
  characters (`selector_invalid` otherwise). The name follows the same rules as any check name. It runs where
  `-c` puts it, after the listed checks when `-c` does not name it, and alone
  when there is no `-c` (see Check resolution), and
  it wins over a repository preset entry and a `package.json` script of the
  same name. Naming the same check with `-x` is a usage error
  (`argv_name_collision`), and so is giving `--argv` twice for one check.
  Like `-x`, the list is executed as given: never fill it from untrusted
  text. `-x` itself is unchanged.
- An element equal to `{selector}` is replaced by the check's selector as
  ONE argv element, so the selector is never split, quoted or interpreted. A
  list may carry it any number of times, but never as the program and never
  inside a longer element (`--name={selector}`): `argv_invalid`.
- `--selector <name=value>` and `--discovery <name=file>` (repeatable, one
  of each per check). The discovery file lists the allowed selectors, one
  per line; lines are split on `\n` only (a `\r` stays part of the entry),
  empty lines and lines with a NUL are not entries, and nothing is trimmed.
  A selector is accepted only when it does not start with `-` and is
  exactly equal to one entry: no prefix, substring, case-insensitive or
  pattern match. Anything else is a usage error before any command runs,
  each with its own `reason`:

| reason                         | when                                                                    |
| ------------------------------ | ----------------------------------------------------------------------- |
| `selector_leading_dash`        | the selector starts with `-`, even if the discovery list holds it       |
| `selector_not_in_discovery`    | the selector is not exactly equal to an entry (an empty one included)   |
| `selector_for_shell_command`   | `--selector` names a check that runs as a shell string (`-x`, a script) |
| `selector_check_not_run`       | `--selector` names a check that is not in the run list                  |
| `selector_without_placeholder` | the check's `--argv` has no `{selector}` element                        |
| `selector_without_discovery`   | no `--discovery` for the check                                          |
| `discovery_without_selector`   | a `--discovery` with no `--selector`                                    |
| `selector_missing`             | the `--argv` has `{selector}` but no `--selector` was given             |
| `discovery_not_readable`       | the discovery file is missing, not a regular file or over 1 MiB         |
| `argv_invalid`                 | not a non-empty array of strings, no program, a NUL, a bad placeholder  |
| `selector_invalid`             | (library) a selector that is not a string, or contains a newline or other control character |
| `discovery_invalid`            | (library) a discovery list that is not an array of strings              |

On the command line, two mistakes are caught by the option parser before
`verify` runs and reported as a plain `usage_error`: an `--argv` value
without `name=` (or with an empty name), an `--argv` value that is not valid
JSON, and the same check given twice for `--argv`, `--selector` or
`--discovery`. A well-formed JSON value of the wrong shape reaches
`verify` and is `argv_invalid`.

Without `--argv`, `--selector` and `--discovery` nothing in this section
applies and the output of `verify` is what it was.

## Evidence envelopes

`--evidence <file>` makes `verify` also write one evidence envelope per
resolved check (JSON Lines, one object per line, in run order) and name the
file and the count in its own envelope (`evidence: { file, count }`, also
available through `--print evidence`). It is
opt-in: without it `verify`'s output and exit codes are byte-for-byte what
they were. The shape is the JSON Schema (draft 2020-12) shipped with the
package and exported as `agent-primitives/schemas/evidence-envelope.json`;
`additionalProperties` is false.

| field             | content                                                                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `schema_version`  | `1`                                                                                                                                       |
| `phase`           | `baseline` or `closure`, from `--phase` (required with `--evidence`)                                                                      |
| `producer`        | `ci`, `host` or `local`, from `--producer` (default `local`), recorded as the caller states it                                            |
| `ci_run`          | the CI run id or URL from `--ci-run`; present, and required, exactly for producer `ci`; any other producer with `--ci-run` is an error     |
| `time`            | ISO 8601 UTC, when the check finished                                                                                                     |
| `commit`          | HEAD of the git work tree `verify` runs in                                                                                                |
| `dirty`           | whether that tree had a tracked change or an untracked, non-ignored file                                                                  |
| `commands_digest` | SHA-256 hex over the run's command set, see below                                                                                         |
| `selector`        | the selector substituted into the command, or `null`                                                                                      |
| `command`         | the argv that was executed: `["sh","-c","<command>"]` for a shell check, the substituted list for an `--argv` check, `[]` for a skip      |
| `exit`            | the exit code, `null` when there is none (skipped, timed out, killed, not started)                                                        |
| `result`          | `pass`, `fail`, `skip` or `error` (the check's status, `skipped` becoming `skip`: a check that did not run is never a `pass`)             |

- `commit` and `dirty` are read by running git, once per check just before
  it starts, so they describe the tree that check ran against (an earlier
  check that writes into the tree shows up as `dirty` on the next one).
  They are never taken from input. Outside a git work tree `--evidence` is
  a usage error (`evidence_requires_git`) and nothing runs; a tree that
  becomes unreadable mid-run leaves that check without an envelope and a
  warning says so. An evidence file inside the work tree that git does not
  ignore makes the tree dirty for the checks after it was written, so keep
  it outside the tree or ignored.
- `commands_digest`: SHA-256 (lower-case hex) of the UTF-8 JSON text of an
  array holding one argv array per check that resolved to a command, in run
  order, with no whitespace. Each argv is as it is spawned:
  `["sh","-c","<command>"]` for a shell check, and the `--argv` list with
  its `{selector}` element still unsubstituted. For arrays of strings that
  text is the RFC 8785 canonical form. Checks without a command (skipped)
  contribute nothing; the selector and the outcome are not part of it. Every
  envelope of one run carries the same digest.
- `--repeat` yields one envelope per check, with the merged result and the
  last run's exit code.
- `producer` and `phase` are labels the caller supplies; `verify` cannot
  tell a CI job from a workstation. A consumer that trusts `producer: ci`
  checks the `ci_run` reference against the CI itself.
- `--evidence-append` (only with `--evidence`) adds this run's lines to the
  end of the file instead of replacing it, so one file can hold the
  baseline and the later closure envelopes of the same work. An absent or
  empty file is created or filled with exactly this run's lines; a file
  that already holds lines keeps them byte for byte. A non-empty file whose
  last byte is not a newline is refused: the checks run as usual, nothing
  is written, the file stays unchanged, and a `pass` run becomes an `error`
  with `reason: "evidence_append_unterminated"` (exit `2`), because the
  first appended line would otherwise be glued onto the last one. The run's
  text is written with one append call, and `evidence.count` states how many
  lines this run wrote, not how many the file holds. A symlink is followed,
  as without the flag. No locking is done: two runs appending to one file at
  the same time are not supported, and neither is another writer between the
  last-byte check and the append. The check opens the file for reading, so
  an existing file that is write-only for the user fails as
  `evidence_write_failed`, and a FIFO or other special file blocks: append
  only to regular files. `--evidence-append` without `--evidence`
  is a usage error (`evidence_option_without_file`).
- The evidence file is readable by the invoking user only. It is created
  with mode `0600` whatever the umask is, with or without `--evidence-append`,
  and an existing regular file is set to `0600` before a byte of new content
  is written, whether the run replaces it or appends to it. The mode is set
  on the opened file, so a new file is never left group- or world-readable
  by the umask, and a file that was open to others is closed to them before
  the run's records land in it. A record carries the executed command line
  and the selector, which can hold secrets: another user or a member of the
  group that could read a `0644` or `0666` file could still read whatever it
  held up to that run, and from the run on the file is the invoking user's
  alone. The owner of the file is never changed. A symbolic link is followed,
  so the link stays a link and the file it names is the one set to `0600`.
- A target that is the same file as the run's own stdin, stdout or stderr
  (device and inode) is the caller's stream, not an evidence file: its mode
  is not changed, and it is written by a plain write to the path. That covers
  `--evidence /dev/stderr 2>>run.log`, and also `run.log` named directly or
  through a link. What a redirected file keeps is what that plain write
  keeps: on macOS `/dev/stderr` writes through the open stream, on Linux it
  opens the file again and truncates it without `--evidence-append`, and
  naming the file itself without the flag replaces it on both. With
  `--evidence-append`, macOS cannot read a redirected `/dev/stderr` or
  `/dev/stdout` back and reports `evidence_write_failed`; on macOS the
  log has to be named directly instead of `/dev/stderr` or `/dev/stdout`.
  A target that is
  not a regular file (a pipe, a terminal) is written with no mode asked for
  it.
- An evidence file that cannot be written (also with `--evidence-append`: a
  directory, an unwritable path, or a regular file whose mode cannot be set)
  makes a `pass` run an `error`
  (`reason: "evidence_write_failed"`, exit `2`); a run that already failed
  keeps its status. Where the mode is the problem nothing is written at all:
  the old content and the old mode are left as they were. `--phase`,
  `--producer`, `--ci-run` and
  `--evidence-append` without `--evidence` are a usage error (`evidence_option_without_file`),
  and `--evidence` without `--phase` is `evidence_phase_required`.

## Compact views: --summary and --print

`--summary` and `--print <field,...>` print a second rendering of the same
result; they work like the views of [probe](probe.md#compact-views---summary---print-and---report).

`--summary` prints one line per check, one `warning:` line per warning,
and a final totals line:

```text
<name> | <pass|fail|skipped|error> | exit=<code|-> | <N>ms | passed=N failed=N skipped=N errors=N[ | reason=<reason>][ | first failure: <file:line: message>][ | runs=N runs_passed=P runs_failed=F][ | flaky]
totals: status=<pass|fail|error> [reason=<reason>] checks=N pass=N fail=N skipped=N error=N totalDurationMs=N warnings=N fullResult=<path>
```

A repeated check (one whose `--repeat` ran more than once) appends its run
counts, so a reader can see the line describes a merge, and a bare `flaky`
when its runs disagreed. They are named `runs_passed` and `runs_failed`
because the `passed=` and `failed=` before them are the LAST run's test
tallies, which count something else. `fullResult=` names the saved
`result-full-*.json`; `verify` writes it on every run. `-m` is a character
budget: rows that do not fit are replaced by one marker line naming how
many were omitted, and the totals line is always printed.

`--print` prints one JSON object on one line, one key per requested field
in the order given. A name is a top-level envelope field (`status`,
`reason`, `checks`, `totalDurationMs`, `warnings`, `logs`, `truncated`,
`fullResult` and the other fixed fields); a dotted path descends into
objects but not into arrays, so a single check is not addressable
(`checks.0.name` prints `null`). Fields are read from the unreduced result,
so `-m` does not shorten a printed field; `--max-failures` still caps each
check's `failures` list and sets `truncated` as it does for the JSON
envelope, with the uncapped list in `verify-full-*.json`. Only the printed
line is bounded by `-m`. A field this run did not produce prints `null`.

`warnings`, `logs`, `fullResult` and `truncated` are taken from the emitted
envelope (so a "full result not written" warning and the reduction marker
show, and `truncated` agrees with `warnings`), while every other field comes
from the unreduced result. `--summary` builds its `warning:` rows and
`warnings=N` from the same emitted warnings but leaves out the two notices
`-m` adds to the JSON view (`envelope is N characters; requested max-chars
M could not be met` and `result reduced to the fixed fields only: ...`), so
only the command's own warnings are listed and counted.

Both views take precedence over `-f`, are bounded by `-m`, are mutually
exclusive (naming both is a `usage_error` with exit `2` before anything
runs, as is an unknown `--print` field, which lists this command's own
fields), and leave the envelope schema, the exit code and the saved full
result untouched. A usage error prints the JSON `usage_error` envelope as
for every other command; with `--summary` alone it prints the one-line
`totals: status=usage_error command=<cmd> ...` form instead.
