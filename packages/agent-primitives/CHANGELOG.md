# Changelog

All notable changes to `agent-primitives` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- **`minimatch` 11.0.33 and `brace-expansion` 5.1.6 in the lockfile.** Lockfile-only update for denial-of-service and cache-poisoning advisories: minimatch 11.0.33 (GHSA-58cg-cf7x-xrp8, GHSA-p9q2-3w37-w9wr, GHSA-69rp-mmxg-f33g and GHSA-x3pc-7mcg-p4r2, moderate; GHSA-j45f-28x4-x885, GHSA-49wm-jrhm-7jr8 and GHSA-2mvf-44v5-7m6v, low), `@isaacs/nonrecursive-glob-match` 1.1.15 (GHSA-69rp-mmxg-f33g and GHSA-5r2g-5pfx-4x5m, moderate) and `brace-expansion` (GHSA-6jwq-xf8q-xcwh, high). Development tools only. No source or dependency-range changes.

## [0.29.0] - 2026-12-30

### Added

- **`probe` and `verify` limit the size of each command's log.** The new option `--max-log-mib <n>` (default 1024, as in `guard`) is the limit for the log of each `--pre`, `-t` and check run; past it nothing more is written and the run's process group is killed. Such a run has no verdict, also when the command exited `0` before the kill: `probe` answers `inconclusive` with reason `log_cap` (exit `2`) with the file restored, for the baseline, `--pre`, the mutant run and the final rebuild alike, and `verify` reports the check as `error` with reason `log_cap` (exit `2`) and ends `--repeat` there. Upgrade note: the default applies to every run, so a suite or check that writes more than 1024 MiB to its output is now cut; pass a larger `--max-log-mib` for it. Library callers of `probe()`, `probePlan()` and `verify()` get the same default and can set `maxLogMiB`; `execCommand` stays unlimited unless `maxLogMiB` is given. `worktree create --setup` and `--smoke` stay unlimited.
- **`guard` limits the size of its log.** The new option `--max-log-mib <n>` (default 1024) ends the command's process group when the log with its stdout and stderr grows past the limit, with reason `log_cap` and exit code `121`; `limits.maxLogMiB` in the result names the limit. The command still writes to the log directly, and the size is read from `guard`'s open descriptor, so unlinking the log does not get around it. It is looked at every 100 ms, apart from the memory poll and `ps`, and once more after the command is ended or has ended. The limit is soft: more can be written between two checks. Upgrade note: the default applies to every run, so a command that writes more than 1024 MiB to its output now ends with `121`; pass a larger `--max-log-mib` for such a run. A caller of `guard()` can set `maxLogMiB`; it has the same default.

### Changed

- **The three environment variables of the package's own tests can only shorten a wait.** `AGENT_PRIMITIVES_STDIO_WATCH_BOUND_MS` is capped at 10000 ms, `AGENT_PRIMITIVES_SIGNAL_SETTLE_BOUND_MS` at 2000 ms (still below the watch bound) and `AGENT_PRIMITIVES_TEST_HANDLER_DELAY_MS` at 2000 ms. Before, each took a longer value as given, the settle bound up to the watch bound.

### Security

- **`probe` runs its git calls on the repository it was given.** With `GIT_DIR`, `GIT_WORK_TREE` or `GIT_INDEX_FILE` set in the calling environment (a git hook, a wrapper script), the worktree isolation and a `-p` patch could act on another repository, work tree or index than the one probed. A commit whose pre-commit hook ran `probe` could be recorded without its changes (`git commit -a`, a partial commit, or a commit from a linked worktree). The repository-selection, ref-format and pathspec variables are no longer passed to git; for the commands given with `--pre` and `-t` see the next entry. Upgrade note: a work tree that is a repository only through `GIT_DIR` and `GIT_WORK_TREE` (no `.git` entry) is no longer read as one. `probe` already ran there in place with the `not inside a git work tree` warning, and still does; inside another repository it now works on that outer repository. To have `probe` treat such a work tree as a repository, put a `.git` file at its top (`gitdir: <path>`) and set `core.bare` to `false` in that git directory. Under a commit hook, the worktree isolation now reads the repository's own index, not the one `GIT_INDEX_FILE` names.
- **The commands that `probe` runs look for their repository from where they run.** The commands given with `--pre` and `-t` inherited `GIT_DIR`, `GIT_INDEX_FILE` and the other variables that point git at another repository, so a git call in a test could read or write a repository other than the one probed, also from the isolation copy. They now get the caller's environment without the repository-selection variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE`, `GIT_PREFIX`), the ref-format variables (`GIT_REF_STORAGE_FORMAT`, `GIT_REFERENCE_BACKEND`) and `GIT_QUARANTINE_PATH`. Everything else is kept, among it the identity variables, `GIT_ALLOW_PROTOCOL`, `GIT_CONFIG_*`, `GIT_CEILING_DIRECTORIES` and the ssh, askpass, trace and pathspec variables. Upgrade note: `--env` is applied afterwards and wins, so it brings a variable back (`--env GIT_DIR=<path>`); under `-i worktree` a value naming a path under the repository root is refused, so where the git directory and index lie under that root, handing them over takes `-i inplace`. The refusal covers only paths under the repository root: from a linked worktree the git directory and index lie outside it, such a value is accepted under `-i worktree`, and git in the command, which runs in the copy, then reads and writes the real git directory or index that the value names. Inside a commit hook, `git commit -a` and `git commit <paths>` name a temporary index in `GIT_INDEX_FILE`; the commands now read the repository's own index (under `-i worktree` the copy's, where nothing is staged), unless the hook passes `-i inplace --env GIT_INDEX_FILE="$GIT_INDEX_FILE"`. In a receive hook they no longer see the objects in quarantine. `verify` checks still inherit all of these variables.

## [0.28.8] - 2026-12-28

### Fixed

- **`doctor` runs only programs from absolute `PATH` entries, and its worktree listing reads the repository it was given.** A relative `PATH` entry resolves against the directory `doctor` was started in, often the repository being checked. It is no longer searched: a binary that exists only there is reported as missing, and one warning says how many relative or empty entries were ignored (empty ones were skipped before, too). A tool's `--version` call and the `python3` call that resolves a cache path get the same filtered `PATH`, and the `python3` call starts outside the directory of the target, so no relative name in its environment leads there (a version manager that picks its `python3` by the start directory answers with its default version). The `git worktree list` of the `stale-worktree` check no longer inherits the variables that choose a repository (`GIT_DIR` and friends) and starts outside the repository. The `ps` call of `guard` starts outside the directory of the guarded command.

## [0.28.7] - 2026-12-26

### Fixed

- **User git settings named here no longer change what the `probe` copy, `drift`, the `probe` excerpt and `hygiene` read from a diff.** With `diff.noprefix=true`, the worktree copy applied the uncommitted change of a file in a subdirectory to the file of the same name in the root; `diff.context=0` or `GIT_DIFF_OPTS=--unified=0` made the copy fail; a `diff.orderFile` naming a missing file broke the copy, `drift`, the excerpt and `hygiene`; `GIT_DIFF_OPTS` shifted the line numbers of `drift` and changed the excerpt; and a global `-diff` attribute removed the excerpt. With `diff.renames=false`, `drift` took a removed declaration as moved when a file declaring the same name was renamed; `diff.renameLimit` made `hygiene` report edited renames of test files as dropped test cases; `diff.algorithm` changed its removed-line count; `diff.ignoreSubmodules` left submodule changes out; and a user's `-diff` attribute or a low `core.bigFileThreshold` left an extend-only file unchecked. These diff calls now share one list of output flags, state their context lines and drop `GIT_DIFF_OPTS`; the line count of `hygiene` also ignores the user's attributes file and pins the big-file threshold; the excerpt also passes `--text`. The content-writing calls of `probe` now pin `apply.ignoreWhitespace=no`, so a patch whose context differs from the file in its spacing is refused under every setting. `drift` still warns about files a `-diff` attribute makes binary.

## [0.28.6] - 2026-12-24

### Fixed

- **User git settings no longer shift or remove diff output, and `hygiene` says when it could not compare a test file.** `drift` now pins `--inter-hunk-context=0`, so `diff.interHunkContext` no longer merges hunks and shifts the line of a removed identifier. The `mutant.diff` excerpt of `probe` now passes `--no-color`, `--inter-hunk-context=0` and explicit `a/`/`b/` prefixes, so `color.ui=always`, `color.diff=always`, `diff.interHunkContext` and `diff.mnemonicPrefix` no longer drop the excerpt or change its text, path, hunk or line counts. `hygiene` now adds a warning naming a changed test file whose base or head version it could not read, saying its test cases were not compared; status and exit code are unchanged. A test file replaced by a submodule entry at the head now counts as zero test cases at the head, so the drop is reported, while a submodule entry at the base is skipped without a warning.

## [0.28.5] - 2026-12-23

### Fixed

- **`drift` says what it did not read in a file git treats as binary.** A removed declaration was not collected from a changed or deleted source or JSON file whose diff git prints as binary (a `-diff` or `binary` attribute, a NUL byte, `core.bigFileThreshold`), and a doc or comment citing a removed name was left out of the site search when an attribute or a NUL byte makes its file binary to git. Both happened without a word, so the run could answer `ok`. Each case now adds a warning: one naming the files whose removed names were not collected, and one listing the binary files that hold removed names (bounded to three files and three names each, with counts of the rest). Status and exit code are as before.
- **`drift` reads the real paths under `diff.noprefix`, `diff.mnemonicPrefix`, `diff.srcPrefix` and `diff.dstPrefix`.** The range diff now sets its own `a/` and `b/` prefixes; before, `diff.noprefix` cut a top directory `a` or `b` off a reported path.
- **`drift` sees a Markdown heading that holds U+2028 or a carriage return.** Such a heading was not counted as one: a mention under such a released heading was reported, and one under such an Unreleased heading that follows a released section was allowlisted although it should have been reported. The heading's text ends at an inner carriage return, so a word behind it does not classify the section.
- **The text about a failed git call is short.** A `drift` message or warning now holds the first three lines git wrote to stderr, each cut to 300 characters, and the number of lines left out, the lines naming an unread file first and sorted; before, it grew with every file git could not read. Status and exit code are as before.

## [0.28.4] - 2026-12-23

### Fixed

- **`drift` reads every file name and line git prints; some runs that answered `ok` now answer `fail`.** A removed declaration was not collected from a file whose path holds a space, a double quote, a backslash, a tab or a line feed, and a wholly deleted file with a space in its path was named with a tab at the end. The name of a wholly deleted source file whose path holds a space, a double quote, a backslash or a tab is now searched like any other, which can turn `ok` into `fail`; a name with a line feed is not searched and stays in the warning. A doc or comment that still cited a removed name was not reported when its path holds a double quote, a tab, a line feed, `:<digits>:` or U+2028, or when the line holds U+2028 or a carriage return, so no line of a file with CRLF line ends was reported. Both cases answered `ok` and now answer `fail` (exit `1`) with the real path and line. In a CHANGELOG or Markdown file with CRLF line ends, a site under a released section or a migration heading is allowlisted with the same reason as with LF.
- **A failed search for sites is no longer `ok`.** When the `git grep` for the sites of a name failed, or its output could not be read, `drift` added a warning and could answer `ok`; when git grep could not read a file (a missing object, with older versions of git also an empty or unreadable one, which it reports while it exits `0` or `1`), `drift` answered `ok` without a warning. Both now end with status `usage_error` (exit `2`) and a message naming git grep, the identifier and the reason, and the exported `drift()` throws `UsageError` where it returned a result. A failed search for an ignored name stays a warning unless `--strict` is given; a failed grep for a head-side declaration always does.

## [0.28.3] - 2026-12-23

### Fixed

- **`drift` and `hygiene` answer about the repository named by `-C`, and end when git hangs.** `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE`, `GIT_PREFIX` and the ref-format variables from the calling environment no longer reach git, and neither does `GIT_INDEX_FILE`, except with `hygiene --staged`, which keeps reading the index a `git commit` hook names. Each git call is now limited to 300 s; a call that reaches it ends the command with a usage error (exit `2`) naming the git subcommand and the limit, also where a failed call is otherwise a warning or a skipped file. git runs in a process group of its own; `drift` and `hygiene` therefore leave `SIGINT` and `SIGTERM` at their default action, so either one ends the run at once, without output, and git with it.
- **A colour setting no longer changes a result.** With `color.ui=always` or `color.grep=always`, `drift` answered `ok` although a doc still cited a removed name, and with `color.diff=always` the copy of `probe -i worktree` silently lacked the uncommitted tracked changes. Both greps and the tracked diff now pass `--no-color`.
- **`drift` sees comments under `grep.column=true` and files with a non-ASCII name.** With `grep.column=true` a comment that still cited a removed name was not found, and with git's default `core.quotePath` neither was a site or a removed declaration in a file such as `docs/übersicht.md`; both answered `ok`. The git runner of `drift` and `hygiene` now turns both settings off. A path with a quote, a backslash or a control character is still quoted by git.
- **`verify --evidence` writes its file privately, with mode `0600`.** An evidence record carries the executed command line and the selector, which can hold secrets, and the file's mode was whatever the umask allowed: `0644` under the common `022`, and an existing `0644` or `0666` file kept that mode through an append or a replace. A new file is now created `0600` whatever the umask is, with and without `--evidence-append`, and an existing regular file is set to `0600` before a byte of new content is written. A symbolic link is still followed, so the file it names gets the mode and the link stays a link. The mode is set on the opened file and only then is a replaced file truncated, so a regular file whose mode cannot be set is left as it was, byte for byte, and the run reports `evidence_write_failed`; an append refused for a missing final newline still keeps content and mode. A target that is the run's own stdin, stdout or stderr (same device and inode, so also a log that stderr is redirected into, named as `/dev/stderr` or by its own name) keeps its mode and is written by a plain write to the path, as before; Linux truncates such a file through `/dev/stderr` without `--evidence-append`, macOS does not. A target that is not a regular file is written as before, with no mode asked for it. What another user or a member of the group read from such a file before a run stays read by them; from that run on the file belongs to the invoking user alone.

### Security

- **`drift` and `probe -i worktree` no longer run a diff program the repository or the environment names.** `diff.external`, `diff.<driver>.command`, `diff.<driver>.textconv` and `GIT_EXTERNAL_DIFF` were started by the range diff of `drift` and by the tracked-diff sync of `probe`, and could change the outcome: `drift` reported `ok` for a removed name a doc still cites, and the probe copy did not receive the local change. Both diffs now pass `--no-ext-diff --no-textconv --submodule=short`; with `diff.submodule=diff`, `drift` no longer reads the changes inside a submodule. A program named in `core.fsmonitor` is no longer started by `hygiene` or `probe -i worktree`, and the git calls of `drift` switch it off as well.

## [0.28.2] - 2026-12-22

### Fixed

- **`probe --summary` says when the mutant ran in place instead of in a worktree.** Outside a git work tree a `worktree` run falls back to `inplace`, and only the full JSON result said so. The `totals:` line, for a single probe and for `--plan`, now ends in `isolation=inplace` in that case. It is absent when the run used the mode it asked for; exit codes are unchanged.

## [0.28.1] - 2026-12-22

### Fixed

- **The skill has one rule for `--help` and names the `-p` and `--plan` forms by their flag.** The `SKILL.md` introduction no longer tells the reader to run `agent-primitives <command> --help`; it now points to the Invocation templates section, which carries the one rule (copy a template, and reach for `--help` only for an option a template does not show). Where `SKILL.md` and `docs/probe.md` called the patch form "the third form" and the plan form "the fourth form", they now name them `-p` and `--plan`; those ordinals did not match the order of the commands in the template lists they sat under.

## [0.28.0] - 2026-12-21

### Fixed

- **A failed restore no longer says the original content is preserved at a backup path where no file exists.** When the test command removed the log directory, the `restore_failed` warning named a backup that was gone. It now says `the backup is missing at backup path <path>` when no regular file is there, and keeps the old sentence, byte for byte, when one is. Single probe and plan, the ordinary restore, the emergency restore after an unexpected error and a plan's `target_not_restored` stop all use the one text; status, reason, exit `2`, `restored_verified: false`, the stale build output note and the in-flight marker are unchanged.

### Changed

- **`probe` and `verify` refuse a `.agent-primitives.json` that is a symbolic link**, dangling or not, with `reason: "defaults_file_not_readable"` and a message saying it is a symbolic link. A repository that links this file must replace the link by a file. A missing file is still no error and a regular file is read as before.
- **The README states that the package is a command-line tool with no supported library API**, and `docs/output-shape.md` no longer invites a library caller to import `dist/index.js`. The bare import still does not resolve and files still resolve through the `./*` entry.

## [0.27.0] - 2026-12-19

### Changed

- **`hygiene` and `drift` report `merge_base: null` when there is no merge-base.** Unrelated histories, a shallow clone missing the history, and (for `hygiene`) a missing `HEAD` commit made the field carry `base_sha` instead, which read as a found merge-base. The comparison, the verdict, the exit code and the warning are unchanged, and `--print merge_base` prints the `null`. With a merge-base nothing changes.
- **`engines.node` is `>=22`** in `package.json` and `package-lock.json`; the README requirement and the `doctor` install hint for node say the same.
- **`probe --plan` may leave each result's `test_command` out of an envelope that does not fit `-m`, before any other evidence is cut.** Every result repeated its baseline group's command, so a plan with a long command per mutant lost entries early. The reduction is built with and without that step, and the one without the field is printed only when it keeps everything the other keeps, and more, within `-m`; then a warning says so, and the saved full result keeps every field. Otherwise the envelope is what it was before, with no note. An envelope that fits keeps `test_command` on every result, byte for byte. The plan-size rule of thumb in `docs/probe.md` and the skill is measured again, for a shared and for a per-mutant command.
- **`probe --summary` shortens long log paths before it leaves a mutant line out.** When the lines do not fit `-m`, the directory most `log=` paths share is named once on a `logs: <directory>` line and the lines carry file names; mutant lines are omitted only if that still does not fit. The shortened form is printed only when it keeps more mutant lines and prints everything the full paths printed, apart from the lines that count omitted ones: every printed piece (mutant line, expected-survivor line, detection line, baseline line, note, totals) has an identity, and all of them must be in the shortened text. The full result path is a pointer of the mutant-line marker, not content: it is named by its file name when it lies in that directory, and asked for only while the shortened text still omits a mutant line itself. Once the complete shortened text fits `-m`, no mutant line is omitted. A summary that fits prints the same text as before, a log elsewhere stays absolute, and a directory equal to `-C` is named `.`.
- **`patch` names a replacement that is whitespace or empty by its code point.** `changed_characters` and the hint message of a refused fuzzy match printed U+00A0 turned into a plain space as a blank (`... ->  `); they now read `U+0020 (space)`, and `nothing` for an empty one. A visible replacement (quotes, dashes) keeps its spelling.

### Fixed

- **`verify --repeat` reports a warning once when the runs' copies differ only in the run's own log path.** The three `--pass-regex` warnings that end in `see <log>` were repeated once per run; the first run's wording and log are kept, and warnings that differ in anything else stay separate.
- **`worktree remove` names the gitlink state correctly.** The refusal of a tracked submodule path with files said "no .git entry", which is untrue when a link or fifo named `.git` is there; it now says there is no `.git` directory or gitdir file. Reason, details and exit code are unchanged.

## [0.26.1] - 2026-12-18

### Fixed

- **An aborted baseline test run is no longer described as one that did not pass.** The `refusal` text of the `probe()` result, which is also the `note:` of `--summary`, said "the baseline run did not pass" for a baseline stopped by an abort, which reads as a red test suite. It now says "the baseline run was aborted". A baseline that failed, timed out or was killed by a signal keeps `reason: "baseline_failed"` and its text; `status`, `reason`, `warnings` and the exit code of both cases are unchanged.
- **A time limit also kills a descendant that ignores `SIGTERM` when the command itself ends on it.** The timeout sends `SIGTERM` to the command's process group and, after a 2-second grace, `SIGKILL`, but only while the run had not settled. A wrapper such as `sh -c '...; true'` or `npm test` ends on the `SIGTERM`, so the run settled first, the `SIGKILL` was never sent, and a child in the group that ignores `SIGTERM` kept running; the escalation timer was also `unref`'d, so a CLI about to exit dropped it either way. The `SIGKILL` now goes to the group after the grace whenever anything of it is still alive, and the result of a timed-out run is held back until that has happened or the group is gone (an abort in the meantime sends `SIGKILL` at once). A timed-out check can therefore report up to the grace (2 s) later than before; its `durationMs` includes the wait.

## [0.26.0] - 2026-12-14

### Changed

- **The default log directory is per user: `<tmpdir>/agent-primitives-<uid>/<run-id>`.** It used to be `<tmpdir>/agent-primitives/<run-id>`, one level shared by every user of the host, so on a multi-user machine the first user to run a command owned that level and every other user's command was refused (the owner, mode and link checks of the default location, which are unchanged, rejected a level owned by someone else). The uid-named level is the one the probe lock directory already used (`locks` stays at `<tmpdir>/agent-primitives-<uid>/locks`), and a single helper now builds the path for the logs and the locks. Nothing is moved or removed: logs a release before this one wrote to `<tmpdir>/agent-primitives` stay there, and `-l` and `AGENT_PRIMITIVES_LOG_DIR` are unaffected. Logs are never cleaned up automatically; `docs/output-shape.md` says how to clear them.

### Added

- **`doctor` reports the log directory in a new always-ok `log-dir` check.** The detail names the per-user parent, how many run directories it holds and their total size (symbolic links are not followed, `locks` is not counted, the walk is bounded and says when the size is a lower bound, an unreadable entry is named and not fatal), and names a leftover shared `<tmpdir>/agent-primitives` from an earlier release. The check creates and removes nothing.

### Fixed

- **`worktree remove` refuses a gitlink path that holds files and is no submodule checkout.** A tracked submodule entry (mode 160000) whose path is a directory with files in it and no `.git` directory or file (a link or a fifo named `.git` does not count) is not a submodule git knows how to refuse, and `git status` does not show what is in it, so a plain `remove` (and `sweep`) deleted those files with the worktree unseen. It now refuses with `worktree_dirty`, names the path in the message and in `details.gitlinks`, and `--force` still removes it. An empty directory (an unpopulated submodule) and a directory with a `.git` directory or file behave as before.
- **`worktree remove` and `sweep` measure the commit they delete, not a `HEAD` that may have moved.** The merge check, the unpushed count and the own-commits check of `sweep` read the worktree's `HEAD` at the moment each ran, while the branch deletion is pinned to the commit `git worktree list` showed before the first check. A `HEAD` moved to another commit while the checks ran and moved back before the final read was not seen by that read, so the checks could vouch for a commit that was not the one removed. They now read the listed commit by its sha (the reasons still say `HEAD is an ancestor of ...`); without a listed commit (an unborn branch) they read `HEAD` as before. `mergeVerdict` takes an optional label for the head in its reason and `unpushedCommits` an optional revision to start from.
- **`probe --summary` names a refusal that has no message of its own by that refusal, not by its first warning.** `probe_in_progress`, a failed worktree sync, and the baseline gate's `baseline_failed`, `aborted` and `baseline_evidence_not_matched` carried no text of their own, so the note was whichever plain warning came first (for a baseline with several warnings, one of them, such as the exit-code band warning). Each now carries a short description as `refusal` (and so as the note) without adding it to `warnings`: the envelope's warnings keep their count and form. The `refusal` field of the `probe()` library result, which already carried the text of the other refusals, is now also set on these five; the JSON envelope is unchanged.
- **A `--summary` usage-error view is no longer chosen by a token that is not a flag.** `hygiene --base --summary ...` (where `--summary` is the value of `--base`) and a `--summary` after a bare `--` printed the one-line view instead of the JSON envelope. The argv is now read left to right: the token after a value-taking option is skipped, `--` ends the scan, and `--opt=v` skips nothing.
- The README's `hygiene` JSON example now prints the package's own version (it had slipped one release behind the CHANGELOG entry that claimed the example showed the current version). A test (`test/readme-hygiene-version.test.ts`) reads README.md and package.json and fails whenever the example's version is not the package version, so the example cannot drift out of date unnoticed.
- **`worktree remove` of a squash-merged branch no longer needs `--force` or `--require-merged`.** A plain remove of a clean worktree whose commits no remote branch has (the remote branch was deleted after a squash merge) refused with `unpushed_commits`, because the merge verdict, which already excused those commits, was only computed under `--require-merged` or `--delete-branch`. Now, only when the unpushed check would refuse and `--force` is absent, the same verdict is asked (ancestry, then the merged pull request `gh` reports at exactly the worktree's commit); a `yes` removes the worktree with the existing warning. A dirty worktree is still refused first, a HEAD past the merged pull request, a missing `gh` or a failing `gh` still refuse as `unpushed_commits`, and the message and `details.merged` name the check that could not run. `merged` in the result carries the verdict when a lookup ran; a remove with nothing unpushed never calls `gh`. The reason of a failed `gh` lookup keeps only the first non-empty line of its stderr, cut to 200 characters.
- **`probe` refuses a test command that begins by `cd`-ing out of the tree it mutates** (task `7cade16f`): `-t "cd /abs/other-copy && npm test"`, and the same command in a `--plan` at the plan level or as one mutant's own `test`, moved that invocation into another copy of the project, so the suite ran against a tree the mutant never reaches while the mutant sat in the tree the run had opened, and every mutant was reported `survived` whatever the tests do. The `-i worktree` escape scan could not see it: that rule refuses a channel that spells the repository ROOT out literally, and this command names somewhere else entirely; under `-i inplace` that scan does not run at all, and `inplace` has plenty of copies to escape INTO. The test command and every plan entry's own command are now judged before the lock or any baseline, under both isolation modes, on the one word after a leading `cd` (its own quotes and backslash escapes removed, and nothing else about the command parsed): when that word names an existing directory that lands outside the run's containment root once the path is placed physically, the run is refused with the existing `reason: "test_command_escapes_isolation"` (a `usage_error`, exit `2`) naming the channel (the `-t` command, or `plan.mutants[<n>].test`), the target as the command spelled it and where it resolves, and the fix — a `cd` into a subdirectory of the tree being mutated is unaffected, and a run that has to start elsewhere passes that directory as `--cwd`, which moves the containment root and the mutation together. An absolute target, a relative one, a target reached through a symlink that sits inside the root, and a `..` applied through such a link all resolve physically, in the filesystem's own case (so the same repository spelled in another case on a case-insensitive volume is inside, not an escape), so `cd link/..` is judged from where the link points and not from where it sits. Not read, and said here because the rule stops short of parsing a shell: a `cd` with no target, `cd -`, `~` (never expanded), a `$`/backtick expansion, a target with a quote spliced into it or left unterminated, a `cd` that is not the command's first word, the option forms `cd -P <dir>`, `cd -L <dir>` and `cd -- <dir>`, a subshell `(cd <dir> && ...)`, and any target that is not an existing directory (whose `cd` simply fails and turns the run's own baseline red). `--pre` keeps only the escape scan above, because its `cd` happens in an invocation of its own and cannot move the test command's cwd. `--allow-outside` skips this check as it skips the others, and a pinned test says plainly what that trades away: the same command then reaches the copy and reports `survived`.

### Security

- **The git children that `drift`, `hygiene`, `worktree`, `patch`, `snapshot`, `verify` and `probe` start on a repository no longer start in that repository.** On Windows, Node (libuv) looks for `git.com` and `git.exe` in a child's current directory before `PATH`, so a repository that ships a `git.exe` had it run by any of these commands pointed at that repository. Every such git child now starts in the directory of the running node binary, which only someone who can replace node itself can write to, and is pointed at the repository with `-C <absolute path>` placed before every other argument (`-c` included); a relative repository path is resolved against the process's directory first, and a relative pathspec still reads relative to the repository. For `probe` this covers the worktree, diff, list, prune and remove calls and the in-place `git apply` of a `patch` mutant, and the `git apply` and `git diff --no-index` runs that work in a fresh scratch directory `probe` creates (that directory is named with `-C` and the child starts beside the node binary, so a target named `git.exe` or `git.com` at the repository root, copied into the scratch directory for a `patch` mutant, is not found). Not covered: every non-git child. Output and exit codes are unchanged except for one case: a repository directory that does not exist used to fail as a spawn error (the child could not start there) and now fails as git's own `cannot change to` exit. A test (`test/git-spawn-cwd.test.ts`) mocks `spawnSync` and `spawn` and pins `-C` and the child's directory for the spawn sites of these commands.
- **The text views no longer pass terminal control characters through.** `-f text` of every command and `--summary` of `probe`, `hygiene`, `drift` and `verify` printed values that come from the repository, a test runner or the arguments (changed paths, identifiers, the source line `drift` quotes, a runner's first failing line, test and branch names, worktree paths, warnings, the output tail of `guard`, the lines of a `patch` hint and diff) with whitespace collapsed and nothing else changed, so an ESC, OSC or BEL sequence, DEL, a C1 control or a bidi control in such a value reached the terminal: it could move the cursor, set the title, recolour the screen or print a line that looks like a tool line. Every such value now goes through one escape step first: C0 controls, DEL, C1, U+2028/U+2029 and the bidi controls (U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069) print as `\xNN` below U+0080 and `\uNNNN` above, a one-line value escaping TAB, LF and CR too and a multi-line one (the `guard` output tail, a `patch` diff and its side-effect lines) keeping TAB and LF. The escape runs before `-m`, the per-row caps and `fitSummary` count characters, so `-m` stays a hard bound, and a cap or the `-m` cut never ends inside an escape. The stderr lines that carry such text (the `probe` full-suite hint, the `--report` omission notice) are escaped the same way, and a command with no text renderer (`snapshot`, `delta`, a usage error) prints its pretty envelope with DEL, C1 and bidi controls escaped as `\uNNNN`, so it stays valid JSON. The JSON envelope (`-f json`, the default), `--print` and `--report` are byte-identical to before, and so is ordinary output without control characters. Not changed: Commander's own usage errors (an unknown option echoed back), which Commander prints itself. A carriage return in a value (the diff lines of a CRLF file, for one) now prints as `\x0d`. `verify -f text` keeps the line breaks of a multi-line failure message (the runner output) and escapes only the control characters in it, and `drift -f text` collapses whitespace in the quoted source line the way `drift --summary` does, so a TAB or a run of spaces there prints as one space.
- **The dev toolchain needs no `minimatch` override any more.** The scoped `minimatch` overrides under `eslint` and `@eslint/config-array` are removed, and with them the now empty `overrides` block: `eslint` 10.16.0 and `@eslint/config-array` 0.23.7 ask for `minimatch` `^11.0.5` themselves and resolve 11.0.10, the version the overrides asked for, so `package-lock.json` is unchanged and the tree still holds exactly one `minimatch`. `package.json` only, dev toolchain: no dependency range, no source file and nothing the package ships changed.
- `worktree` runs `gh` by the absolute path of the first `gh` found in an absolute `PATH` directory. A `gh` file inside the repository it works in, reached through a relative or empty `PATH` entry, is no longer run. A quoted `PATH` entry on Windows, a literal `~` entry and an unset `PATH` find no `gh`, so the lookup fails closed. When no `gh` is found the merge lookup reports `gh is not available` as before.

## [0.25.1] - 2026-12-06

### Fixed

- Docs and comments now match the code: `doctor`'s `git-version` check reports not ok (not a warning) below git 2.36, the README's `hygiene` example shows the current version, the rejected pycache mechanisms in `docs/non-js-test-runners.md` are labelled (a) and (b), and the `detectors` option comment lists all six default detectors. No behaviour change.
- `init --force` replaces an existing, differing skill file atomically: the new bytes are written to a temporary file in the target's own directory (given the target's permission bits, fsynced) and renamed over the target instead of truncating it, so a crash or a failed write leaves either the old or the new file at the target, never a truncated one. A target that turns unwritable after pre-validation is still refused with `target_not_writable` (a rename would otherwise move the directory entry over it unchecked), and a second hard link to a replaced target keeps the old bytes. `docs/init.md` says so.

## [0.25.0] - 2026-12-04

### Security

- **cross-spawn 7.1.2 in every lockfile.** Lockfile-only update from 7.0.6 for GHSA-ghv9-86vm-4v8m (critical; command injection on Windows when spawning batch files). No direct dependency or code changed.
- **`minimatch` 11.0.10 in the dev toolchain** (GHSA-cf2h-pxjq-68xw, high; GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75, moderate; all affect `<= 11.0.7`): the scoped `minimatch` overrides under `eslint` and `@eslint/config-array` now ask for `^11.0.8` (was the exact `11.0.4`), so the lockfile resolves 11.0.10 (was 11.0.4). Lockfile and override only; no application code changed.
- **Private log and lock directories, probe marker and run pointer are created without check-then-use races.** The default log directory and the lock directory are built one level at a time from a single look at the path, each level is checked (directory, not a symbolic link, owned by the current user, not group- or world-writable) right after it is created and before the next one is made inside it, and every level is checked once more at the end (on the default locations every level down from `<tmpdir>/agent-primitives` and `<tmpdir>/agent-primitives-<uid>`, elsewhere the levels this call created), so a level another user plants between the check and the create is refused instead of used. An already existing `<tmpdir>/agent-primitives-<uid>` that another user owns or can write to now makes the lock directory unavailable, as the log directory already did for `<tmpdir>/agent-primitives`. The in-flight probe marker is now written into the checked lock directory as a new `0600` file that replaces the marker by `rename` (it was written with the default mode, through whatever the path held), and `worktree create` looks at `.ai` again after creating it and creates the `.ai/run` pointer exclusively with mode `0600` (it was `0644` under the default umask). A symbolic link at a checked level is now refused even when it points at a directory you own. Node has no `openat`, so the time between the last check and the first write by path remains; `docs/probe.md` and `docs/worktree.md` say so.
- **`probe` containment: a `link` value through `/proc` is refused, the isolation copy is judged by one physical path, and every unplaceable path names its cause.** A `link` value named by repository content (a `--plan` file's or the defaults file's own) whose symlink chain runs through a procfs is now refused as `file_outside_root`, with the wording of any link that does not resolve inside the root, whatever the `readlink` text of the link names: `/proc/<pid>/fd/<n>` of a removed directory could name a directory inside the root while the kernel followed the link to the removed one, and `/proc/<pid>/root` and `/proc/<pid>/cwd` are followed into another process's view. A chain is refused when one of its hops lies under `/proc` (by spelling) or on a filesystem that reports itself as procfs, and when placing a hop would follow such a link as a directory (`/dev/fd/<n>` included). An operator's own `--link` through such a link is now refused (`file_outside_root`, `proc magic link`) when the kernel does not reach what the text names; before, that link was skipped with a warning and the run went on. Only procfs is recognized this way. Under `-i worktree` the copy's root is placed physically once, and the untracked-file copy, the check for a non-directory ancestor of a link destination, the postcondition, the mutant write, a `patch` mutant's apply root and the mapped cwd are now spelled from that path like the link destinations already were. The mutant is written, and `--pre` and the test command run, at the path the postcondition judged (the copy's physical root joined with the offset the physical target or cwd has from the physical repository root): a `--file` or cwd spelled through a symlink that points back into the source tree by absolute path, tracked or untracked, used to send the mutant or the test command into the source tree and is now mutated and run in the copy. A cwd spelled through a symlink runs in the copy of the directory it resolves to. The sync's last step refuses the run (`worktree_sync_failed`) when `--log-dir` as given no longer leads to the copy, which is what a symlinked ancestor re-pointed after the copy's root was placed does; one re-pointed later cannot move the mutant or the commands. Every refusal of a path that cannot be placed names a cause: the errno when the lookup had one, else `link loop`, `.. after an unplaced component`, `proc magic link`, `kernel disagrees` or `lookup failed` (`cannot resolve <path> to a physical location (<cause>)`; refusals without an errno used to end after `location`). An untracked symlink that resolves outside the copy stays a warning, since `probe`'s own mutant write and the directory its commands run in never go through it (only `--pre` or the test command itself can); the warning for one that cannot be placed now names the cause (`could not be resolved (link loop)`) in place of one fixed explanation. See `docs/probe.md`.
- **`probe -i worktree` places `--log-dir` before it creates the isolation copy, and `init` cannot hang below a procfs path.** The log dir is now placed physically once, when the sync starts, and the run directory and the copy are created under that path: `git worktree add` is handed the physical copy root, and right after it returns the copy must be at exactly that path, or the run ends `worktree_sync_failed` before anything is synced into it or run in it (a copy git created elsewhere because a link stood at the path is removed when it has the probe's scratch shape, and named in a warning with the manual command otherwise; when the run directory itself was swapped for a link around the add and back before the check, the copy is looked up in git's registry as the one `wt` worktree that appeared since before the add, and the failure points at `git worktree list` when that does not name one). This closes the window the entry above still names: a symlinked `--log-dir` ancestor re-pointed between `git worktree add` and the placement could make the placed root whatever the new spelling led to, the source tree included. The tracked diff, the sync's logs, the owner record and the backup of every target now sit in the physical run directory, and the in-flight marker and the removal at the end name the physical copy, so an ancestor re-pointed while the baseline or a mutant runs no longer ends the run `restore_failed` with the copy left registered: the run ends with its verdict, the restore verified and the copy removed. `--log-dir` as given still spells `isolation.path` and the logs the run writes into the log dir after the sync; cleanup warnings and the marker now name the copy by its physical path, which differs from `isolation.path` when the log dir is reached through a symlink. Not covered: a directory of the placed path itself that is moved away and replaced by a link after the sync's last check. `init` now refuses a target whose directories run through a procfs (`target_in_procfs`, before anything is created) and creates missing directories one level at a time, each checked before the next is made inside it, with no failed step tried again (`target_directory_not_creatable` when a level cannot be created because the directory above it is gone or takes no new entries; `target_is_a_symlink` for a link that appears at a level while it is created): `init --target-dir /proc/<pid>/fd/<n>` of a removed directory used to loop forever inside a recursive `mkdir` on Linux. See `docs/probe.md` and `docs/init.md`.

### Changed

- The README now opens with the problem the tool solves and groups the commands by purpose, with one real JSON example; the Architecture section moved to `docs/architecture.md`.

## [0.24.0] - 2026-11-30

### Added

- `verify --evidence-append` adds this run's evidence envelopes to the end
  of the `--evidence` file instead of replacing it, so one file can keep
  the baseline and the later closure envelopes of one work item. An absent
  or empty file is created; existing lines are kept byte for byte; a
  non-empty file that does not end in a newline is refused with
  `evidence_append_unterminated` and left unchanged. Only valid together
  with `--evidence`; concurrent appending runs on one file are not
  supported.

### Changed

- `verify` with `-x` or `--argv` and no `-c` now runs only the explicit
  checks, not the default (or repo preset) list beside them; the hint
  that announced the old behaviour is gone. With `-c` the listed checks
  plus the explicit ones run, as before. The rule is in `verify()`, so
  library callers get it too. Upgrade note: a call that gave `-x` or
  `--argv` without `-c` and relied on the default checks running beside it
  now needs `-c build,typecheck,lint,test` (or the list it wants).

### Security

- `verify`: a test check whose output shows that no test ran is `error`,
  no longer `pass`. A check whose status would be `pass` (exit `0`, or a
  `--pass-regex` match on any exit code) while its output is a recognised
  "no test executed" summary (vitest with every test skipped or todo, or
  no test files; `node --test` with `tests 0`; pytest, `go test` and
  PHPUnit with nothing executed; plain text or colour escapes) now has
  status `error`, `reason: "no_tests_executed"`, a failure saying the
  command exited `0` but ran no test (under `--pass-regex` on a non-zero
  exit it names the predicate and the exit code), and the evidence
  envelope records `result: "error"` (the envelope schema is unchanged).
  The zero-test reading wins over `--pass-regex`, a non-zero exit keeps its
  status, and a check that prints several vitest summaries stays `pass`
  when any shows an executed test. Not recognised, so unchanged: vitest's
  tap and junit reporters, `go test -json`, an all-skipped `node --test`
  run, a summary pushed out of the output tail, and runners without a
  reader (jest, say). Before, a `-t` filter that matched no test (`Tests
  7 skipped (7)`, exit `0`) was recorded as `pass`, and a consumer that
  counts a `pass` envelope as proof accepted a check that ran nothing;
  PHPUnit's no-tests-executed case was a `pass` with a warning and is now
  `error` too (an unreadable PHPUnit result still warns
  `zero_tests_ambiguous:` and stays `pass`). The `verify.md` argv example
  paired `vitest run -t {selector}` with a discovery of full test names,
  which selects nothing; it now pairs `vitest list --filesOnly` with
  `vitest run {selector}`. Upgrade note: a suite that is deliberately all
  skipped or todo, a filter that matches nothing, or vitest
  `--passWithNoTests` over no test files now reports `error`; run without
  the filter or fix the selector.

## [0.23.0] - 2026-11-25

### Security

- Logs, full-result files, scratch directories and the `-i inplace`
  backup copy of a probe target are now private to the invoking user.
  Every directory the tool creates for them has mode `0700` and every file
  mode `0600` (before, they took the umask: `0755` and `0644`, so the
  backup of an `.env` was readable by every user of a shared `/tmp`). The
  default location `<tmpdir>/agent-primitives` is checked before anything
  is created in it, and refused, with an error naming `-l`, when it or the
  run directory is not owned by the current user or is group- or
  world-writable; an existing directory is never `chmod`-ed, and a
  directory given with `-l` that already exists is used as it is. Upgrade
  note: a shared `/tmp/agent-primitives` that another user created, or that
  an earlier run left group-writable, now refuses the default location.
  Under umask `002` (Debian and Ubuntu user-private groups) an earlier run
  made it `0775`, so such a directory is refused too. Remove it with
  `rm -rf "$(node -p 'require("os").tmpdir()')/agent-primitives"` (with
  `sudo` when another user owns it), or pass `-l <dir>` (or set
  `AGENT_PRIMITIVES_LOG_DIR`). Files that already exist keep their mode.
  A stale in-flight marker now records the target's mode, and recovering it
  puts that mode back instead of leaving the recovered file `0600`; a
  marker from an earlier version falls back to the target's current mode.
- `probe` no longer treats a symlink whose own mode is 000 (`lchmod`,
  macOS only) as an in-repo file. `resolveDeepestExisting` caught every
  `realpath` failure and fell back to the parent's realpath plus the
  link's own name, so a mode-000 link to an outside file (`EACCES` from
  `realpath`, while the kernel still follows it for `stat` and `open`)
  passed the containment check: `-M` without `-n` read the outside file
  and named its line numbers, and a run with `-n` mutated it. The
  fallback now applies only when the path does not exist (`ENOENT`,
  `ENOTDIR`) or loops (`ELOOP`); any other failure throws the new
  `UnresolvablePathError`, which `probe` and `probe --plan` answer as
  `file_outside_root` (`--allow-outside` included) with nothing read or
  written, `init` answers as `target_escapes_directory`, and the link
  policy answers as a skipped link. The cleanup gate of a recovered
  worktree is strict too: a marker naming `<log-dir>/wt-<uuid>/wt` with
  `wt-<uuid>` a mode-000 symlink to an outside directory used to be
  read as inside the log dir and `rmSync` deleted `<outside>/wt`; it is
  now refused (the marker stays, the run answers `stale_worktree`),
  like a plain symlink there. `doctor`, the registered-worktree
  listings, the leftover dedupe and the ancestor-mode capture keep the
  old fallback through `resolveDeepestExistingLenient` and do not throw.
  The rule is an errno one and holds on Linux as well: a path whose
  `realpath` fails with anything but `ENOENT`, `ENOTDIR` or `ELOOP`
  (`EACCES` below a mode-000 directory, `ENAMETOOLONG`, ...) is no
  longer read as the spelling it has. Answers that change with it: a
  file below an in-repo mode-000 directory, a file with an over-long
  name, a log directory behind an unreadable component under
  `-i worktree`, and a cwd behind one now answer `file_outside_root`
  (under `-i inplace` a log directory below a mode-000 directory still
  fails its `mkdir` with `EACCES`), and `--allow-outside` with `-i worktree`
  answers `file_outside_root` for such a path instead of
  `worktree_allow_outside_unsupported`. The two `..`-through-a-symlink
  shapes this rule left open are closed by the next entry, which also
  takes `ELOOP` out of the fallback.
- `probe` no longer judges a path whose `..` climbs out of a symlinked
  directory at its lexical spelling. `resolveDeepestExisting` used the
  JavaScript `fs.realpathSync`, which collapses `..` before it looks
  anything up, so `dd.js -> odl/../two.js` with `odl` pointing outside
  the root was placed at `<root>/two.js` while the kernel opens
  `<outside>/two.js`: `-M` without `-n` read the outside file and named
  its lines, and a run with `-n` mutated it, under `inplace` and
  `worktree` isolation and through `--plan`. It now places every path
  with a physical `lstat`/`readlink` walk (new `physicalRealpath`; it
  keeps the case it is given, as the link policy's alias checks need),
  and on a missing path places the deepest existing prefix the same way;
  a `..` after a component that does not resolve is refused
  (`UnresolvablePathError`) instead of collapsed. A missing path means
  `ENOENT` or `ENOTDIR` only: a path the walk gives up on at its own
  64-link budget, a symlink cycle included, is refused as well and no
  longer placed at a shorter spelling, since the kernel counts links
  afresh for that spelling and may still follow it (a marker path spelled
  through 64 `l -> .` steps ahead of a symlinked `wt-<uuid>` was judged
  inside the log dir that way). Such a `--file` is
  answered `file_outside_root` with nothing outside read or written.
  Answers that change for a symlink cycle, all still exit `2`: a `--file`
  or a cwd that is one or sits below one answers `file_outside_root`
  instead of `file_not_found`, a `--link` below one answers
  `file_outside_root` instead of `link_source_not_found`, a `--plan`
  mutant `file` that is one or sits below one answers `usage_error`
  `file_outside_root` instead of `usage_error` `file_not_found`, and a
  `--log-dir` that is one or sits below one under `-i worktree` answers
  `file_outside_root` instead of failing its `mkdir` with `ELOOP`.
  `resolveDeepestExistingLenient` runs the same placement and differs
  only in never throwing, so the two never spell a path both can place
  differently. The worktree cleanup gate refuses a leftover
  marker path with a `.` or `..` component (`<log-dir>/link/../wt-<uuid>/wt`,
  or `<log-dir>/wt-<uuid>/wt/link/..` with `link` pointing at another
  directory, which used to delete that directory's contents); the marker
  stays and the run answers `stale_worktree`. It also removes the
  judged location with both `rmSync` and `git worktree remove`
  rather than the recorded spelling, so for a path that fully resolves a
  symlinked component re-pointed while the gate runs git no longer
  redirects the delete. The isolation
  copy's own root and `init`'s directory check after `mkdir` use the
  same walk. Two shapes stay open, both older than this entry. A `--file`
  that is itself a dangling symlink is still judged where the link sits.
  At the cleanup gate, a `wt-<uuid>` that is a dangling link when it is
  judged is followed by the removal if its target appears in between.
  Two links the kernel follows although the walk finds nothing behind
  them (a macOS resource fork, a Linux `/proc` handle) are refused by
  the next entry.
- `probe` no longer places a link the kernel follows where its own walk
  finds nothing. `resolveDeepestExisting` built its answer from `lstat`
  and `readlink` alone, so a link whose target the walk could not find
  was placed where the link sits, inside the root, while the kernel
  opened something through it: on macOS a link into
  `<file>/..namedfork/rsrc` of a file outside the root that carries a
  resource fork, on Linux a link to `/proc/<pid>/fd/<n>` of a removed
  directory or an unlinked file. The strict resolver now asks the kernel
  once, after the placement: a `stat` of the judged spelling must fail
  with `ENOENT` or `ENOTDIR` for a path the walk found missing, and must
  reach the very file the walk placed (same device and inode) for a path
  it placed in full. Otherwise it throws `UnresolvablePathError`, and
  such paths are now refused: a `--file` answers `file_outside_root` and
  a `--plan` mutant `file` `usage_error` `file_outside_root`, with
  nothing read or written, and a link candidate is skipped with a
  warning. No name is treated specially. Two more answers change with
  it: a path through more symlinks than the kernel follows in one lookup
  (fewer than the 64 the walk follows) is refused instead of placed, and
  so is `<file>/.`, which is `ENOTDIR` to the kernel.
  `resolveDeepestExistingLenient` does not ask the kernel and answers as
  before. The isolation copy now spells a link's destination from the
  copy's physical root, so a `--log-dir` behind a symlinked ancestor
  does not put a `--link` chain of exactly the kernel's limit past it.
  One shape stays open, on Linux: a `link` value named by repository
  content (a `--plan` file's or the defaults file's own) that is a
  symlink to `/proc/<pid>/fd/<n>` of a removed directory is judged by
  the link-source walk on the `readlink` text alone, so when that text
  names a path inside the root the value is accepted, and the run links
  the in-root path the text names, not the removed directory.

### Added

- `probe -M`/`-w` may now omit `-n`/`--line`: when the `-M` text occurs
  on exactly one line of `--file` (lines counted, not occurrences, and
  a text containing a newline never matches one), the probe derives
  that line and runs as if `-n <that line>` had been given --
  `mutant.line` carries it and a `warnings` entry says it was derived
  from the unique `-M` occurrence. The text occurring on no line is a
  `usage_error` with `reason: "match_not_found"` and on several lines a
  `usage_error` with `reason: "match_ambiguous"` listing the line
  numbers (the first 20, the rest as a count) and asking for `-n`; both
  name the file and the text and leave nothing behind. An explicit
  `-n` never triggers the search (its `mutant_not_applicable` refusal
  is unchanged), `-r` still requires `-n`, `-M` still requires
  `--file`, and `--plan` and plan entries are untouched. The search
  reads only a contained (or `--allow-outside`, where the isolation
  accepts it) regular file of at most 8 MiB: a regular file over that
  cap refuses with `reason: "line_required"` naming the file and its
  size and asking for `-n`, and every other file shape (outside the
  root, a FIFO, a directory, missing, an empty `-M`) gets the same
  answer as the same run with `-n`.
- `verify` can write evidence envelopes and run checks without a shell.
  `--evidence <file>` (with `--phase baseline|closure`, `--producer
  ci|host|local` and, for `ci`, `--ci-run`) writes one JSON line per
  resolved check, shaped by the new JSON Schema shipped as
  `schemas/evidence-envelope.json` and exported as
  `agent-primitives/schemas/evidence-envelope.json`; `commit` and `dirty`
  are read from git by the tool, `commands_digest` is a SHA-256 over the
  run's argv lists, a skipped check is `skip` and never `pass`, and
  `producer: ci` is only valid with a `ci_run` reference. `--argv
  <name=json>` runs a check straight from an argv list, and `--selector` /
  `--discovery` fill a whole `{selector}` element from it only when it does
  not start with `-` and exactly equals one line of the discovery file;
  every other case is a usage error with its own `reason` and nothing runs.
  Without these options `verify`'s output and exit codes are unchanged; the
  package now carries an `exports` map that keeps every existing file path
  (with its extension) reachable; an extensionless deep path such as
  `agent-primitives/dist/index` no longer resolves.
- `probe` gained a `go test` zero-tests detector: when every package
  result line carries go's own `[no tests to run]` marker (a
  `-run`/name filter that matched no test inside a package that has
  tests) or the only package lines are go's `[no test files]` headers
  (no `_test.go` anywhere) -- both of which exit `0` -- the run reads
  `not_run`/`no_tests_executed` at the baseline and on a mutant run
  alike, like every other detector, instead of a real verdict. A
  package line without the marker, or a `--- ` test line, vetoes the
  reading, so a package that ran beside one that did not stays a real
  run. The go build-failure patterns (`GO_BUILD_FAILED_LINE`,
  `GO_TEST_FAILED`) now build their field separators from the same
  exported `GO_FIELD_SEP` fragment as `GO_PACKAGE_RESULT_LINE`, so a
  `FAIL <pkg> [build failed]` marker or a `FAIL <pkg> <time>` package
  line whose pieces sit on separate lines never matches (the `--- FAIL:`
  veto and every captured go fixture keep their verdicts). The go
  reading alone among the zero-tests detectors rests on the ABSENCE of
  a vetoing line, so it never fires on a run whose own captured tail
  was truncated (`stdoutTruncated`/`stderrTruncated`): a real run that
  printed more than 60 no-test lines after the package line that ran
  has that line outside the tail the detector sees, and keeps its
  verdict instead of reading as zero-tests. The same gate cuts the
  other way: a go run that executed nothing but whose tail was
  truncated for that reason (a `go test -run XNoMatch ./...` over more
  than 60 packages) is not detected either and keeps its verdict,
  since a truncated tail of only-no-test lines is indistinguishable
  from one that dropped a line that ran; `--require-baseline-evidence`
  is the opt-in net for that case.

### Fixed

- `patch`'s branch guard charges a git call that was stopped at its time
  bound the whole bound against the plan's overall budget, even when the
  measuring clock read a fraction of a millisecond less. Before, a plan
  whose per-call bound equalled the budget could leave a sliver of budget
  after the first hanging call, start the next repository's call with it,
  and report that repository as unresolved instead of "was not run".
- `probe --summary` printed the `-n/--line derived from the unique
  -M/--match occurrence` notice as the `note:` of a refusal that happened
  after that derivation, because the notice was the run's first warning.
  The note now skips that notice and names the next warning (normally
  the refusal's message); a refusal with no derivation keeps the note it
  printed before.
- `probe --summary` printed the `note:` of a refused run as a warning
  pushed before the refusal, not as the refusal's own text: a worktree
  link manifest warning (`ignoring the worktree link manifest ...`,
  `not trusting recorded worktree link ...`) is pushed before a later
  refusal appends its message, and it (or another early warning) then
  outranked the refusal as the note. Every refusal that appends a message
  now carries it alongside, at the site that appends it: the entry-point
  refusals, the shared run setup's (a target outside the containment
  root, a held lock, a stale in-flight marker, a baseline-gate refusal)
  and the dry run's `mutant_not_applicable` alike, and the note follows
  one precedence: an explicit message, the refusal's own text, the first
  warning that is not a `-n/--line` derivation notice, then that notice
  (single and `--plan` form alike). A refused plan that names its
  never-run mutants counts them on the totals line and prints no note
  line: the refusal text carried on a plan result is for the library
  caller, not the summary. The envelope's `warnings` order and content
  are unchanged.

## [0.22.1] - 2026-11-17

### Fixed

- `probe` recognizes `go test`'s package result line (`ok <pkg>
  0.329s`, `ok <pkg> (cached)`, `FAIL <pkg> 0.435s`, and the `-cover`
  tail after the timing), so a second run of the same plan reports a
  green go mutant as `survived` instead of
  `inconclusive`/`no_tests_executed` (`mutation_probe.result:
  "not_run"`). A rerun's baseline and mutant package lines are go's
  byte-identical `(cached)` form, and the generic byte-identical
  fallback only steps aside for output `hasKnownTestSummary`
  recognizes; it knew vitest, node's test runner, PHPUnit and pytest,
  not go. The lone `ok` or `FAIL` word line `go test` itself prints,
  and a `--- FAIL:` test line with no package line, are not package
  lines and change nothing; the pattern is the one `GO_RUN_SHAPE` in
  build-failure detection already used for its package-line
  alternative, now shared as `GO_PACKAGE_RESULT_LINE`. A go package line
  also counts as a test runner summary for the tsc build-failure rule
  (a type error next to it is not a build failure), and a filter that
  selects no tests (`[no tests to run]`) reads `survived` like any green
  run, since go has no zero-tests detector.

## [0.22.0] - 2026-11-11

### Added

- `probe` reports a mutant whose test command failed because the build
  broke as `mutation_probe.result: "build_failed"` (`status:
  "inconclusive"`, `reason: "build_failed"`, exit `2`). A compile error
  exits non-zero before any test runs, which the exit code alone reads as
  a kill. Recognized from the output of the mutant run (its captured tails,
  or the full run log when a tail was truncated; an unreadable log leaves
  the verdict as it was, with a warning): `go test`'s `FAIL <pkg> [build
  failed]` and `[setup failed]` (unless a test also failed in the same
  run), a `tsc` diagnostic in tsc's own line format in output with no
  test-runner summary and no sign of a test having run, and a vitest run
  that could not transform or load a test file (a `SyntaxError` only
  without a user stack frame) and ran no test. Output that also shows a
  zero-tests shape is still reported as the build failure. A
  `build_failed` mutant carries no `expectation` (neither met nor
  violated under `--expect fail`, not met under `--expect pass`) and keeps
  a plan from concluding. `plan.summary` gains `build_failed`, which is
  left out of `inconclusive` so `total` stays the sum of the counts;
  `--report mutation-probes` prints such an item as `not_applicable` with
  the reason `build failed, mutant not exercised`. Any other toolchain
  keeps its old reading (`killed`), and `--summary` names how many killed
  mutants the detection did not cover on a `build-failure detection: not
  available` line. For vitest, narrow the test command to the test files
  that import the mutated module: a load failure beside other files whose
  tests ran still reads as killed. An ambiguous case is marked: a
  tsc diagnostic beside only weak evidence (a named error line such as
  `TypeError:`) stays `killed`, but its row reads `killed (build detection
  ambiguous)`, `mutation_probe.build_detection` says so, a warning names
  the mutant and the line, and `--summary` counts it; a truncated run
  whose full log cannot be used (over 2 MiB, write failed, output may be
  incomplete, unreadable) is marked `skipped` the same way. The expected
  survivors lines give way before a row that is not a plain met
  expectation. A marked kill is always carried by these: the envelope's
  top-level `warnings` (a plan carries one warning naming the marked
  mutants by index); in a plan, `plan.summary`, which gains
  `build_detection_ambiguous` and `build_detection_skipped` (kept when the
  envelope is reduced; when it is cut back to its fixed fields, only the
  full result has `plan.summary` and the top-level warning remains);
  `mutation_probe.build_detection` on the mutant's row; the reason of its
  `--report mutation-probes` item, which stays `killed` and reads `build
  detection ambiguous: <matched line>` or `build detection skipped:
  <cause>`; and the `--summary` totals line, which ends in
  `build_detection_ambiguous=N` and `build_detection_skipped=N`, each only
  when non-zero, and is printed under every `-m`. The row text and the
  detection lines of `--summary` are printed when they fit `-m`: the
  detection lines come before survivor lines and mutant rows, a marked row
  before survivor lines, and all of them give way before a baseline line
  or the note does. `--print` shows only the fields it names, and a
  `--report` array cut by `-m` drops whole items and says so on stderr. A
  marked row is counted on its own detection line only, not on `not
  available` as well. A failure marker printed by a wrapper script, a task
  runner or a preflight step counts as a test having run (see the limits
  in docs/probe.md).
- `probe --no-build-detect` and the plan key `build_detect: false` (plan
  level and per mutant; a mutant's value wins, then the command line, then
  the plan's) turn that detection off, for a test command that is itself a
  compiler or type check (`tsc --noEmit` as a type-level test suite), whose
  diagnostics are the kill.
- A `--plan` mutant takes an optional `reason` (a non-empty string, carried
  as `expect_reason` in its result). `--summary` lists every mutant that
  declared `expect: "pass"` and survived under an `expected survivors`
  heading with that reason (capped at 200 characters; `(no reason given)`
  without one), so it cannot hide among the met expectations; it still
  counts as met. The heading with the count is always printed; lines that
  do not fit `-m` give way to a `... N expected-survivor lines omitted`
  line.

### Changed

- `hygiene`: a test file deleted entirely (or left without a test case) is
  no longer excused by `--intended-deletion <path>`, `<path>=all` or a count
  `<path>=<n>`, even one equal to the number of dropped tests. Such a blanket
  declaration let unrelated tests disappear together with the file they were
  declared for. Every `test_cases_dropped` finding now lists the dropped
  tests by name (`droppedNames` in the envelope, at most 10 names in the
  `detail` followed by `and N more`), and a new declaration form names them:
  `--intended-deletion '<path>::<test name>'`, once per dropped test case,
  also as one line per name in `--intended-deletion-file`. Everything after
  the first `::` is the title with whitespace runs collapsed, so commas, `=`
  and `::` in a title are safe. A drop is excused when its declaration names
  every dropped test, by multiplicity: a title that two dropped cases carry
  is declared twice (`droppedNames` has one entry per dropped case and the
  detail shows `"works" x2`). A dropped test left out stays a finding, and a
  name declared more often than it was dropped, or not dropped at all, is a
  usage error (exit `2`) that lists every dropped test of the file. For a file that keeps a test case, a
  count `<path>=<n>` works as before, while `all` and the bare path now
  excuse nothing there either. They are still parsed, so an old declaration
  produces a finding that lists the names rather than a usage error.
  Declarations of one path from the flag and the file are merged: per name
  the larger number of declarations from either source (not their sum), the
  larger count, any number above `all`. An applied
  name declaration appears in `intended_deletions` as `declared: "names"` with
  `names`; `intended_declarations` carries `names` next to `declared`.
  Migration: run `hygiene` without the old declaration, read the names in the
  finding, and replace `--intended-deletion test/old.test.ts[=all]` with one
  `--intended-deletion 'test/old.test.ts::<name>'` per dropped test.

- A mutant run that failed because the build broke used to read `killed`
  (exit `0` under the default `--expect fail`); it now reads
  `build_failed` (`inconclusive`, exit `2`) when go test, tsc or vitest
  output shows it, and a plan containing one ends `inconclusive` /
  `mutant_inconclusive`. Rewrite the mutant so it compiles, or pass
  `--no-build-detect` when the test command is a compiler or type check.
- The `--summary` totals line of `probe` ends in a new `build_failed=N`
  field, always printed, followed by `build_detection_ambiguous=N` and
  `build_detection_skipped=N` when a killed mutant is marked (a run
  without one prints neither).

### Fixed

- `patch` no longer takes quadratic time to place two or more fuzzy
  matches that share a line of a long file (a minified or generated single
  line): the candidate ends of a match are read through an incremental
  normalization that cuts the text at normalization boundaries instead of
  normalizing the whole slice again for each candidate end. Results are
  unchanged, including the documented refusal when NFKC grows a prefix
  past the matched text; a run of characters that are no boundary (combining
  marks, Hangul jamo, emoji) still costs time quadratic in the run.
- The branch guard of `patch` caps the time its branch-resolution git calls
  (HEAD and `origin/HEAD`) take in one plan: twice the per-call bound (6 s
  with the 3 s bound) in total, charged with the time those calls take. A
  call gets the per-call bound or the remaining budget, whichever is less,
  and a repository reached after the budget is used up is not asked and is
  refused as `protected_branch_unresolved`, naming the budget in the
  edit's detail. The calls that classify targets on a protected branch are
  not charged to it, so a healthy git still classifies a plan of hundreds
  of untracked targets in full; the first classification call of a
  repository that times out marks that repository's remaining targets
  unknown (treated as tracked) without running git again. Before, every
  call of every repository could wait the whole per-call bound.

## [0.21.0] - 2026-11-06

### Added

- `hygiene` no longer reports a silent ok while tracked files have changes
  its comparison did not look at (agent-dx#618). Without `--staged`, staged
  or unstaged changes to tracked files (`git status --porcelain -z
  --untracked-files=no`; untracked files never count) add a warning naming
  the count, up to five paths and the remedy (`commit them, or use --staged
  / --worktree`); with `--staged` the same holds for unstaged changes only.
  The warning changes neither `status` nor the exit code. The `--summary`
  totals line gains `uncommitted=N` after `warnings=`, `counts` gains
  `uncommitted`, and the envelope lists the paths as `uncommitted_files`
  (capped at 50, accepted by `--print`). A failing `git status` is a
  warning only.
- `hygiene --worktree` compares the merge-base of `--base` and `HEAD` with
  the working tree (tracked files, staged and unstaged changes alike), for
  a handback with uncommitted changes; `head` is `(worktree)` and
  `head_sha` `null`. It is a usage error with `--staged` or `--head`.
  Files are read from the working tree under the index path's safety rules
  (a symlink is read as its target text); untracked files that match a
  test or backup pattern are named in a separate warning, and tracked
  files whose staged version differs from both `HEAD` and the working tree
  (status `MM`) get their own warning, counted in `counts.uncommitted`.
  The skill's commit-hygiene section names the flag.
- `hygiene` leaves `.git/index` byte-identical in every mode: the status
  query uses `git --no-optional-locks status` and `--worktree` compares
  with `git diff-index`, neither of which refreshes and writes the index
  (a stat-stale file may appear as modified in `--worktree` mode and
  yields no finding).
- `drift` extracts removed identifiers from PHP:
  `(public|protected|private|static|abstract|final|readonly)*
  (function|const|class|interface|trait|enum) Name` at any indentation,
  keywords matched
  case-insensitively, a `private`/`protected` member reported
  `exported: false` and everything else `exported: true`, comment
  lines skipped and anonymous closures/`new class` contributing
  nothing (`define()`, same-line `#[...]` attributes and
  heredoc/nowdoc or multi-line-string body lines are documented
  limits). A PHP declaration name must clear the same identifier bar a
  deleted file's basename faces, so framework method names (a
  migration's `up`/`down`, a controller's `index`/`show`/`handle`) are
   not scanned word by word across the docs, and each such name warns
   `removed PHP declaration "<name>" not scanned: does not look like an
   identifier` unless the same diff declares that name again on an added
   line, which is a signature edit or a move rather than a removal. The
   head-side local-binding grep
   learns `interface`, `trait`, `enum` and `type`, searches only the
   languages the extractor reads (TS/JS and PHP; `summary: type rowCount`
   in a config, a Python `class rowCount:` or a bash `function rowCount {`
   no longer suppresses a stale site for a removed local of another
   language), runs a second
   case-insensitive pass over the `.php` pathspecs only (PHP keywords
   are case-insensitive, so a `PRIVATE FUNCTION helperThing()` at head
   suppresses like a lowercase one, while a case-variant NAME does not),
   and its filter now anchors the keyword on the text before it: that
   text must hold an even number of `"`, of `'` and of backticks, counted
   after backslash escapes are stripped (a keyword inside a string never
   counts, an escaped quote does not flip the count) and be either only whitespace
   and modifiers (`export`, `default`, `declare`, `async`, `abstract`,
   `final`, `readonly`, `static`, visibility) or an opener `(`, `{`, `;`,
   `=>` or `:` plus optional whitespace, so a loop head (`for (const
   rowCount of counts)`), a block (`if (counts) { const rowCount = 1; }`),
   an arrow body, a `case` label, `async function` and the statement
   after a `;` all suppress while
   `throw new Error("unexpected type payload")` still does not; its
   pattern is
   now derived from the one `DECLARATION_KEYWORDS` list, so a name
  re-declared at head with any of these keywords suppresses the way a
  `class` one always did. Independently of the language, when the diff
  removes lines from a scanned file whose extension has no declaration
  extractor (today `.py` and `.sh`), the envelope warns once per
  extension, `no declaration extractor for .<ext>; removed identifiers
  from N files not collected`, and `--summary` prints and counts it.
  See docs/drift.md.

### Fixed

- `patch`: the branch guard decides per target on a protected branch (or a
  detached HEAD under `--protect-detached`). A target that has no
  index entry (untracked, or ignored per `git check-ignore -q`) is
  allowed, because no edit to it can reach the protected branch
  through the command; a tracked target is refused as before, and one tracked
  target still refuses the whole plan, the untracked files of it included, with
  a detail that names the tracked targets. Before, an untracked run file
  (`.ai/runs/<run>/...`) or an ignored cache file on `main` was refused with
  `protected_branch` and only the blanket `--allow-protected` helped. The
  decision is recorded per target in `branch_guard.repos[].targets`
  (`path`, `status`, `tracking`, `reason`) with the new statuses
  `allowed_untracked` and `allowed_ignored`; a repository's status is the most
  severe of its targets, and `combineGuards` ranks the two new statuses
  between `detached` and `allowed`. Tracked is asked first
  and tolerates another spelling of the file: letter case when
  `core.ignorecase` is true, NFC against NFD, and, when no index entry is
  found that way, a comparison of file identity (`dev:ino`) against the index
  entries of the target's directory, so a case or Unicode variant that is the
  same file on the volume is refused whatever `core.ignorecase` says. The guard's
  git calls also drop git's `GIT_*_PATHSPECS` switches. A git failure while
  classifying a target counts as tracked (fail closed) and adds a warning. `--allow-protected`
  lifts the tracked targets only; a branch that cannot be resolved is refused
  whole as before. No new flag; the exit codes are unchanged. The skill's
  `patch` section names the rule.
- Three output lows, none of them verdicts. `probe --summary` of a
  `mutant_not_applicable` refusal now counts the mutant in the single
  form (`total=1 inconclusive=1`, like the plan form), names the refused
  line as `line=<content>` (on the `note:` line for a single probe, as a
  trailing column on the `--plan` row), keeps the plan row's id
  `file:line` (the line is known when the target text is not found on
  it) and prints `log=-` for a mutant that never ran instead of the
  baseline's log. A usage error's envelope now names the subcommand
  whose parsing was in flight (`hygiene`, `drift`, ...) instead of
  `unknown` (which it stays when no subcommand was resolved), and given
  `--summary` alone such an error prints the one line `totals:
  status=usage_error command=<cmd> reason=<reason> message=<message>`
  instead of the JSON envelope, exit `2` unchanged. `drift --head` is
  optional and defaults to `HEAD`, like `hygiene`; the envelope still
  reports the resolved `head_sha`.

## [0.20.0] - 2026-11-04

### Added

- `probe --plan`: a mutant may carry its own `test`, which wins over the
  plan-level `test` (a mutant without one inherits it); the plan-level
  `test` may be left out when every mutant has its own. Mutants whose
  commands are the same string once trimmed share one baseline, in the
  order their commands first appear; every baseline runs before the first
  mutant, through the same gate the first one goes through (zero-tests
  guard, `--pass-regex`, `--require-baseline-evidence`, the post-baseline
  re-hash, extracted from `openRunSetup` as `runBaselineGate`), and
  `--pre` reruns ahead of each. A failing later baseline marks only its
  own mutants `not_run` with its reason (plan `inconclusive`,
  `mutant_inconclusive`); a failing first one refuses the plan as before;
  a later baseline that rewrote a target ends the plan
  `target_changed_during_baseline`, and one stopped by a signal ends it
  `aborted`, each settling the backups the way the first baseline does in
  the same case. The envelope adds `plan.baselines`
  and each result's `test_command` and `baseline_index`, lists every
  baseline log in `logs`, and `--summary` gains a `test=` column and one
  line per baseline when the plan names more than one command. A plan
  naming one command runs and reports as before, apart from those added
  fields. `ProbePlanSpec.testCommand` and `ProbePlanOptions.testCommand`
  are optional now, `PlanMutantSpec` gains `testCommand`, and
  `PlanBaselineField` is exported. See docs/probe.md, "A test command per
  mutant".
- `hygiene`, `drift` and `verify` take `--summary` and `--print <fields>`,
  the compact views `probe` already had: `--summary` prints one line per
  finding, site or check plus a totals line (status, counts and the saved
  full result path when there is one), `--print` prints the named top-level
  envelope fields as one JSON line from the unreduced result. Both take
  precedence over `-f`, are bounded by `-m`, are mutually exclusive, and
  leave the exit code and the envelope unchanged. `--print` field names
  come from a per-command list; `probe`'s list and output are unchanged
  apart from the new `line_content` field.
- `probe`: a `-M/--match` text that is not on the named line now reports
  `line_content`, the line as the file has it (trimmed, at most 300
  characters with a `...` marker), on the single-probe result and on the
  `plan.results[]` item. The status (`inconclusive`), the reason
  (`mutant_not_applicable`) and the exit code (`2`) are unchanged.
- `verify`: `-x` given without `-c` adds a `hint:` warning saying that the
  default check list still runs and that `-c <names>` chooses the run set.
- `patch` branch guard: the command refuses to write while any repository
  that holds a target sits on a protected branch, because the editor-tool
  hook that protects `main` and `master` never sees a shell call of
  `agent-primitives patch`. Every distinct repository that holds a target
  is judged (a nested checkout reached from a directory that is no
  repository, an `--allow-outside` target in a second repository, a
  submodule, the repository a symlink leads into), besides the one at
  `-C`, and any one of them refuses the whole plan. The protected set is the
  union of every `--protected <name>` (repeatable), the branch `origin/HEAD`
  points to (when it is a plain `refs/remotes/origin/<name>`) and the
  built-in names `main` and `master`, compared without regard to letter
  case. A refusal is `status: "usage_error"`, `reason: "protected_branch"`,
  exit `2`, with every edit `refused` and nothing written. `--allow-protected`
  writes anyway, lifts every refusing repository at once and records it
  (`branch_guard.repos[].status: "allowed_protected"` and a top-level
  `allowed_protected: true`); `--protect-detached` treats a detached HEAD
  like a protected branch; `--dry-run` still shows the edits and reports
  `branch_guard.status: "would_refuse"`. A branch that cannot be resolved
  inside a repository (no git, a hazardous layout, a timeout, an unusual
  HEAD) is refused too, as `protected_branch_unresolved`. The envelope
  carries `branch_guard` (`status`, `reason`, and `repos`: one entry per
  repository with `root`, `status`, `branch`, `protected`, `sources`,
  `reason`), without free text. See [docs/patch.md](docs/patch.md#branch-guard).
- `verify --repeat <n>` (API `repeat`): runs every check n times,
  sequentially, for a check whose suite fails intermittently. One resolution
  per check and n executions of it, each with its own log file
  `<name>.<k>.log`, and the check reports the runs merged: `status` is `pass`
  only when every run passed, otherwise the worst status seen with `error`
  beating `fail`; `flaky` says the runs disagreed; `runs`/`passed`/`failed`
  count the runs actually performed; `failures` is the de-duplicated union
  across the runs, capped once by `--max-failures`; `summary` and `exitCode`
  come from the last run and `durationMs` sums them all. The envelope's
  `logs` carry the first run's log plus every failing run's, and above 1
  the run always writes the full result file `verify-full-<runId>.json`,
  whether or not `--max-failures` cut anything, listing every run's own log
  and exit code. `--fail-fast` stops at the first run that did not pass,
  `--timeout` applies to each run on its own, and an abort between runs
  ends the loop (naming the stop after the last check when no check is
  left behind). n is an integer from 1 (the default, which leaves the
  envelope exactly as it was) to 100 written in plain decimal digits; 0, a
  fraction, a negative number, an exponent or hexadecimal spelling, above
  100, or the flag given twice is a usage error.
- `hygiene` intended deletions: `--intended-deletion <path>[=<n>|all]`
  (repeatable) and `--intended-deletion-file <file>` declare a test file's
  case drop as intended, so a drop of at most `n` counter units (any drop
  with `all`, or with a bare path) is allowed instead of reported, and a
  drop above `n` keeps its finding with `(declared n)` in `detail`. Only
  `test_cases_dropped` is affected, never `extend_only_rewrite`; a
  declaration that allowed nothing draws the warning
  `intended deletion not used: <path>` without changing the status, two
  declarations of one path collapse to the larger count, and the envelope
  echoes `intended_declarations` and keeps `intended_deletions` whole under
  `--max-chars` reduction, and the `--summary` totals line gains an
  `intended_deletions=N` counter. `=0`, a negative, a non-integer and an
  empty path are usage errors.
- `drift` identifier ignore and local-binding rule: `--ignore-identifier
  <name>` (repeatable) and `--ignore-identifier-file <file>` allowlist every
  site of a name with the reason `ignored identifier "<name>"`, echoing each
  name in `ignored_identifiers` with its `source` even when it produced no
  site. On by default, a removed declaration that was non-exported and
  indented (a binding inside some enclosing scope) has its sites suppressed
  with the reason `local binding "<name>" still declared at head` when one
  `git grep` at head still finds a `(const|let|var|function|class) <name>`
  declaration of that name, and the name is echoed with source
  `local-binding`; `--strict` shows everything either suppressed, the
  extracted identifiers now carry the `exported` and `indented` facts the
  rule keys off, and the `--summary` totals line gains an `ignored=N`
  counter.

- `verify` reads a repo preset from `.agent-primitives.json`:
  `verify.checks` maps a check name to the `package.json` script that
  satisfies it and the optional `verify.order` lists which of them run
  first. With no `-c` the preset's own list replaces the built-in
  `build,typecheck,lint,test`; with `-c` the names select from the union of
  the preset and the built-ins; `-x` wins over a preset entry either way. A
  preset names SCRIPTS, never commands (a key must be a check name, not an
  integer-like key, not `__proto__`; a value must match the same
  conservative pattern and start with a letter or a digit, so it can never
  reach npm as a flag), is read at the git root while `package.json` stays
  at `-C`, and is validated by `probe`'s own whole-file pass, so an invalid
  `verify` also refuses `probe` and an invalid `link` also refuses `verify`.
  A refused file runs nothing: `status: "usage_error"` with reason
  `defaults_file_invalid`, `empty_preset` (an empty `checks`) or
  `defaults_file_not_readable`, exit `2`, and every `CheckResult` now
  carries `source` (`exec`, `preset`, `script` or `none`) saying where its
  command came from. An older `probe` refuses a file carrying `verify`
  instead of ignoring it: that is the file's fail-closed unknown-key rule
  working as designed, so ship the preset with the tool that reads it. That
  rule reaches inside the section too (a key other than `checks` and `order`
  is refused as `unknown key "verify.oder"` rather than silently ignored),
  and the `-x` given without `-c` hint names the list that actually runs, so
  with a preset it reads `the repo preset check list (<names in run order>)`
  instead of the built-in names.

### Changed

- The skill (`assets/skill/SKILL.md`) names the verify repo preset and
  `--repeat`, the compact views on `verify`, `hygiene` and `drift`, the plan's
  per-mutant `test`, hygiene's intended deletions, drift's identifier ignore
  and local-binding rule, and the patch branch guard, each with the flags to
  use and the fields to read.
- `probe`: the full-suite hint for a command such as `npm test` without
  `--timeout` is now a warning in the JSON envelope instead of a stderr
  line, appended after the probe's own warnings, so `2>&1 | <json parser>`
  reads one valid document. With `-f text` and with `--summary`, `--print`
  or `--report` it is still the stderr line printed before the baseline
  starts. A `--plan` run prints none, as before.
- `verify`: the `no_script` warning now ends with `; pass -c with the
  checks this repo has`.
- `scripts/spike/` holds a throwaway measurement (branch enumerator over
  `base..head`, scoring scripts and `REPORT.md`) of whether listing changed
  branches without a planned mutant would have surfaced the mutants that
  reviewers later found surviving. It is not shipped and not referenced by
  `package.json`; the report recommends not building it as specified.

- `patch` on a protected branch now refuses (see the branch guard above);
  pass `--allow-protected` to keep the old behaviour. Under a tight `-m`
  budget `branch_guard` is reduced like any payload object, and `counts`,
  `written_files`, `allowed_protected`, `status` and `reason` are kept while
  the fixed fields leave room for them; below that only the fixed fields
  remain, and the warnings (never cut) still name a refusal, a would-be
  refusal or an override.
- The test suite now runs in a sandbox or environment where `ps` cannot be
  started: the helper that lists processes in `worktree-remove-list.test.ts`
  catches the error `execFile` throws synchronously, and the tests whose
  assertions need a real process table (`guard`, the `ps` reader, the
  resource-limit and process-group cases of the worktree tests, the crash
  and zombie cases) are skipped with the note `ps cannot run in this
  environment` through a shared probe in `test/helpers/ps-usable.ts`.
  Where `ps` runs nothing is skipped.
- The skill's invocation-templates section now opens by telling the reader to
  run neither `--version` nor `--help` before the first call and to copy a
  template instead, and the `verify` template names only the checks the
  repository has a script for.

### Fixed

- `probe` link policy: a provenance refusal is now superseded when an
  accepted link names the same destination in either the copy's spelling or
  the source tree's own name of the entry. On a case-insensitive volume a
  composer `vendor-dir` of `Vendor` plus `--link vendor` named one
  gitignored entry the copy spells as two strings, and printed a
  contradictory "skipped linking" warning next to the `isolation.linked`
  entry; the entry's on-disk name now meets the two spellings and the
  refusal moves to `isolation.supersededRefusals`.
- `hygiene` PHP test counter: a line matching the method pattern is now
  always counted when its name starts with `test` or a marker is pending,
  so no comment, string or attribute can hide a method line and let a deleted
  test go unreported; a `#[Test]` attribute or a single-line
  `/** @test */` docblock on the method's own line counts that method
  instead of being missed and leaking its marker onto the next one,
  `@test` only marks on docblock lines, a pending marker is dropped at the
  first line that is neither blank nor a docblock, comment or attribute
  line, and an attribute group closing on a later line keeps a pending
  marker alive and sets it when it names `Test` without ever hiding a
  method. Documented limits: method-like lines inside block comments,
  heredocs or nowdocs are counted, a bracket misread inside an attribute
  can keep or drop one marker, a docblock or attribute after the
  modifiers on the method line is not read, a docblock line without a
  leading `*` (for example `  @test`) neither sets nor keeps a marker, a
  same-line attribute whose arguments contain `]` is not seen through (the
  method on that line counts only by its `test` name), and an over-count
  can offset a real deletion in the same file.

## [0.19.1] - 2026-11-01

### Fixed

- `worktree create` now fetches with `--no-prune-tags` (`git fetch --quiet
  --no-recurse-submodules --no-prune-tags origin`), so a `fetch.pruneTags` or
  `remote.origin.pruneTags` repository setting cannot delete a tag that only
  the local checkout has. Remote-tracking branches are still updated, and
  still pruned when `fetch.prune` is on.

## [0.19.0] - 2026-10-28

### Added

- `worktree remove --sync-main`: after a successful removal, runs `git fetch
  --prune --no-prune-tags origin` in the main checkout and fast-forwards it to
  origin's default branch, but only when no merge, cherry-pick, revert,
  rebase, `git am`, sequencer or bisect is in progress there, it is on that
  branch with no staged, unstaged or untracked change, and it is neither
  ahead of nor diverged from origin. Otherwise the result's `sync` field says
  `skipped` with the reason. The fast-forward runs with
  `--no-overwrite-ignore`, so an ignored file or link in its way (at a path
  it adds or at a parent of one) makes git refuse, which is a `failed` sync
  with git's message. `checkout`, `reset`, `stash` and `--force` are never
  run, and a failed fetch or fast-forward is a warning, not a failed removal.
- `worktree sweep --root <dir> [--dry-run]`: removes every linked worktree
  among the direct children of `<dir>` that is clean, merged into origin's
  default branch and has commits of its own, with its local branch and the
  ignored files inside it, and lists every other entry with the reason. It
  reuses `remove --require-merged --delete-branch` for each entry, so all of
  that command's guards hold, and each removal's warnings are kept on its
  entry and in the top-level warnings. Merged is the verdict `list` and
  `remove` already use: ancestry, or a merged pull request that `gh` reports
  at exactly the branch's tip. A squash or rebase merge is recognised only
  through `gh`; without it (or when it fails or times out) the verdict is
  `unknown` and the entry is skipped with that reason. On top of those: a
  branch whose tip is its fork point with the base is skipped as
  `no_own_commits` (a worktree just created looks like that, and so does a
  branch merged by a merge commit or a fast forward, which a sweep therefore
  leaves to `remove`); a child of `<dir>` that is a symbolic link is not
  followed, and an entry whose real path is not below `<dir>` is skipped.
  Exit `0` and status `ok` when nothing was skipped, `1` and the new status
  `partial` when something was (a child that cannot be described counts) or
  a removed worktree's branch was kept, `2` for a refusal. A main checkout
  among the children is listed as `ignored`, never removed.
- Envelope status `partial` (finding class, exit `1`).

### Changed

- `worktree remove --delete-branch` (and so `worktree sweep`) deletes the
  branch with `git update-ref --no-deref -d refs/heads/<branch> <commit>`,
  where `<commit>` is what `git worktree list` showed before the first check,
  instead of `git branch -D`. A commit made on the branch while the removal
  ran makes the deletion fail, and the branch is kept with that commit
  (`branch.deleted: false` and a warning; in a sweep a `removed` entry with
  `branchDeleted: false`). As with `git branch -D`, a branch that another
  worktree has checked out is kept, and the branch's `branch.<name>`
  configuration is removed with it (that section only: the configuration of
  a dotted sibling such as `feat.x` is neither removed nor reported as left).
- `worktree remove` (and so `worktree sweep`) reads the worktree's HEAD
  again right before its first change and refuses with the new reason
  `head_moved` when it is no longer the commit `git worktree list` showed
  before the checks, so a commit, checkout or reset made in the worktree
  while the checks ran stops the removal instead of the checks' verdict
  being applied to another commit. A HEAD moved away and back before that
  read is not seen. In a sweep the entry is skipped with that refusal.
  `--force` does not override it for a HEAD that can be read and moved.
  When the listing showed no commit (an unborn branch) or HEAD names no
  commit that can be read (an unborn branch, or a commit object that is
  missing), the refusal says that whether it moved cannot be told, and
  `--force` removes the worktree anyway, as it did before this check.
- `worktree remove` (and so `worktree sweep`) refuses a worktree in which a
  tracked file flagged assume-unchanged or skip-worktree is present in the
  work tree, as `worktree_dirty`, edited or not: `git status` does not show
  an edit to such a file, and its content is not compared (neither with the
  index nor otherwise). The refusal names the path and the flag in
  `details.flagged`. A flagged path that is absent from the work tree, as in
  a sparse checkout, and a submodule entry do not count. A listing that
  cannot be read is the same refusal. Clear the flag or pass `--force`; in a
  sweep the entry is skipped.

## [0.18.0] - 2026-10-25

### Added

- `probe` now surfaces the superseded link refusals it used to drop: the
  refusal of a directory repository content named because it resolves
  outside the root (a composer `vendor-dir` that is a symlink out of the
  repository) is not reported as a warning when another candidate of the
  same run for the same destination (typically the operator's own
  `--link`) was accepted, and that stays -- but the refusal text is no
  longer discarded either. It is returned by `planLinks` as
  `supersededRefusals` and reaches the envelope as
  `isolation.supersededRefusals`, a `string[]` present only when
  non-empty, next to the `isolation.linked` entry that overrode it.
  Every other refusal keeps its warning, and nothing new became one.

### Changed

- `probe -p, --patch` with a relative path now resolves it against the
  invocation cwd (`-C/--cwd`), the same base `--file` and a `--plan`
  entry's `patch` already used, and the resolved path is what every
  message names. It used to resolve against the CLI process's own cwd,
  so `-C <repo> -p rel.patch` looked for `rel.patch` outside the
  checkout the probe was pointed at: the patch was not found
  (`usage_error`/`patch_not_readable`) unless the process happened to
  sit in that same directory. Callers who passed `-C` with a relative
  `-p` are affected: the patch is now named where `-C` points, the way
  the same spelling already named `--file` and plan patches. An absolute
  `-p`, and any run without `-C`, are unchanged.
- `worktree`: the repository paths a `--repo` resolves to (the top level,
  the main checkout and the common git directory) are kept byte for byte,
  as git printed them with only the line ending taken off; they used to be
  trimmed, so a checkout or git directory whose name ends in white space
  was looked for under a trimmed name in the containment checks of
  `worktree create` and written trimmed into `info/exclude`.
- `worktree`: `GIT_REF_STORAGE_FORMAT` and `GIT_REFERENCE_BACKEND` are now
  stripped from the environment of every git the worktree commands run
  (and of the git calls `probe` makes for its link manifest and its
  scratch repositories), the way `GIT_DIR` and the other
  repository-selection variables already were. The worktree commands
  therefore ignore these variables and work on the repository's own ref
  store; `worktree create` does not refuse a value that names another one.
  They used to be looked at only by the unpushed check of `worktree
  remove` (which still refuses a value naming a location, the caller's
  environment saying its git reads its refs elsewhere), while every other
  git of the run inherited them and could be moved to another ref store.
- `worktree create`: when the add got as far as creating the worktree and
  a failing post-checkout hook then deleted that new worktree's `.git`
  file, the message no longer claims the branch is checked out in "a
  concurrent create of the same branch, say": the worktree at the target
  is this call's own, and the message now says it was created but git
  lists it as prunable, keeps the branch, and points at
  `git worktree prune`.
- `worktree remove`: a reftable repository whose common stack holds a
  symbolic remote-tracking ref with a non-ASCII character in its name is
  no longer the `unpushed_state_unknown` refusal, which used to make every
  removal there need `--force` (a fetch writes such a symbolic ref for any
  remote whose name holds one). The ref is still excluded from the
  evidence of a push, through a pure-ASCII `--exclude` pattern in which
  every non-ASCII byte of the name is a `?`: git has no form to convert
  such an argument to, and the pattern matches the stored bytes one for
  one. The dirty and the unpushed protections are unchanged, a symbolic
  ref whose name is not UTF-8 is refused as before, and the files backend
  never was affected.

## [0.17.0] - 2026-10-19

### Added

- `probe` now recognizes pytest's final summary line, in both the bare
  `-q` form and the default verbosity's `=`-padded banner form: the
  comma-joined `N <word>` count list (`passed`, `failed`,
  `error`/`errors`, `skipped`, `xfailed`, `xpassed`,
  `warning`/`warnings`, `deselected`, in whatever combination pytest
  prints) with its elapsed ` in <number>s` tail, plus the `no tests ran
  in <number>s` line pytest prints with exit `5` when it collected
  nothing. `hasKnownTestSummary` matching that line (captured real
  pytest 8.4.2 output under `test/fixtures/captured/pytest-*.txt`) is
  what closes the flaky verdict: the line carries wall-clock timing
  digits (`95 passed in 0.08s`), so two runs of the same green suite
  are byte-identical only by chance, and a green-mutant survivor was
  reported `inconclusive`/`no_tests_executed` or `survived` depending
  on that luck. With the line recognized the generic byte-identical
  fallback stays out of pytest's way and the survivor is `survived` on
  every run. `detectKnownZeroTestsEvidence` gains the `pytest`
  detector (`ZeroTestsDetectorName` gains `pytest`) for the two
  zero-tests readings: pytest's own `no tests ran` statement, and a
  counted summary whose remaining counts, once the neutral
  `warning`/`warnings` counts are ignored, are all `skipped` and/or
  `deselected` (an all-skipped run exits `0` having executed nothing,
  captured real; a warnings-only `1 warning in 0.00s`, exit `5`,
  collected nothing behind a mere import-time warning, captured real;
  a run whose other counts are `error`s or `xpassed` did execute and is
  not flagged). Timings of a minute or more carry pytest's own
  ` (H:MM:SS)` suffix, allowed right after the seconds in both summary
  lines (captured real: `1 passed in 61.15s (0:01:01)`). Lines that
  merely contain "passed" elsewhere (vitest's `Tests  3 passed (3)`,
  PHPUnit's tallies, a `duration_ms` line) or that merely END in a
  pytest-shaped summary (an `INFO 2 passed in 3s` log-prefixed line, a
  `3 passed in 0.01s and more` trailing text) keep their previous,
  unrecognized results. `README.md`, `docs/probe.md` and
  `assets/skill/SKILL.md` name pytest among the recognized runners;
  `assets/skill-ledger.json`'s `0.17.0` digest is updated for the
  SKILL.md change.

### Changed

- `verify -c` now accepts an item that is not a valid check name as an
  implicit `-x`: the item runs as that check's command under a name
  derived from it, and one warning per implicit item names the item, the
  derived name and the canonical `-c <name> -x '<name>=<command>'` form,
  which stays the recommended spelling. A derived name colliding with a
  plain `-c` name, an `-x` key or an earlier derived name appends `_2`,
  `_3`, ... to the implicit check only (both checks run), identical
  command items collapse like a duplicated `-c` name, an item matching
  the name pattern keeps its meaning as a check name run as
  `npm run <name>` (even one that reads like a command, e.g. `tsc`), and
  an invalid `-x` key stays a usage error, as does an empty item passed
  through the API (the CLI drops empty items). A `-c`
  item with shell metacharacters, rejected without running before, now
  executes as a shell command: callers must not fill `-c` from untrusted
  text, the same rule `-x` values already had.
- The shipped skill's `## 1. Search order` item 2 now names `ast-grep`
  by name (it previously said only "a structural code-search tool"),
  with one verified invocation template
  (`ast-grep run -p '<pattern>' -l <lang> [<path>]`, `--json=compact`
  for structured output, `$A` matching one node and `$$$A` several) and
  a fallback sentence for when ast-grep is not on PATH (item 1's
  semantic search or `rg -w '<name>'`), the way item 3 names `rg`:
  measurements showed subagents never call a tool the loaded
  instructions do not name explicitly. The `README.md` `doctor` bullet
  names `ast-grep` among the default optional binaries, and the
  `assets/skill-ledger.json` `0.17.0` digest is replaced for the
  SKILL.md change.

## [0.16.0] - 2026-10-18

### Added

- `probe --report mutation-probes` prints the orchestrator implementer
  contract's `mutation_probes` items as one JSON array (one item per
  mutant, all eleven fields merged from the sibling `mutant` record and
  `mutation_probe`, exit codes unchanged) instead of the JSON envelope:
  `result` comes only from `mutation_probe` (no measured verdict, and
  no probe record at all, is `not_applicable`), a mutant the dry run
  could not apply reports `reason: target text no longer present` for
  every cause of that code (the default envelope's `warnings` name the
  specific one), and a probe whose `mutant` record was never computed
  still carries its replay definition (`file`/`anchor` from
  `--file`/`-n` or the plan entry, `before`/`after` from `-M`/`-w`, from
  `-r` as an empty `before` and the replacement as `after`, or from the
  entry's match/with/replace; a patch mutant from a plan entry fills only
  `file`, and `anchor` when the entry gives a line, a bare `-p` fills
  none of the four, and either is replayed from its patch file), a row
  the plan never reached carries the run's own top-level reason (a row's
  own reason wins), while any other field whose source
  record is absent prints as an empty string. An array that does not fit
  `-m` prints only the whole items that fit (always valid JSON) with one
  stderr warning naming the omitted count and the full result file.
  `--replayed` prints `replayed: true` on the items. `--report` is
  mutually exclusive with `--summary` and `--print`, and `--replayed`
  requires `--report`.

## [0.15.1] - 2026-10-18

### Fixed

- `worktree create`: when `git worktree add` fails after creating the new
  branch (a `--path` through a dangling symlink into the checkout, say),
  the branch this call created is deleted again instead of being left as
  an orphan, but only when no worktree has it checked out and it still
  points at its start commit. A branch that existed before the call is
  never deleted. A worktree that exists after the failure (a failing
  post-checkout hook leaves one) keeps its branch, as does a branch
  another worktree holds, one that has moved on, or one whose use could
  not be checked because the list of worktrees could not be read; the
  refusal message says which of these happened, and names the branch or
  detached HEAD a created worktree is on when a hook moved it off the
  new branch.
- `worktree create`: when the link manifest cannot be written while
  another link dangles, the warning no longer tells the operator to pass
  `--link` for the dangling link. It names the links to pass with
  `--link` and, separately, the ones that need their target created
  first, and the `failed` manifest report lists them under `unresolved`.
- `worktree list` and `worktree create`: a prunable entry whose directory
  still exists (only its `.git` file is gone) is no longer described as
  "the directory is gone"; the wording follows the file system and
  carries git's own reason when it printed one.
- `worktree list --root --base <rev>`: a value that can never be a
  remote-tracking branch (empty, option-like, `HEAD`, a sha, rev syntax)
  is refused up front as `base_not_remote_branch`, as it already was
  without `--root`, instead of exiting 0 with `merged: unknown` and a
  warning per repository. A missing remote or ref stays a warning.
- `-l, --log-dir` and `AGENT_PRIMITIVES_LOG_DIR`: an empty value (`-l ''`
  or `AGENT_PRIMITIVES_LOG_DIR=`) resolved as `path.resolve("")`, which is
  the invocation directory, so the run wrote its logs into the checkout it
  was started from instead of the default location. An empty value, from
  the flag or from the environment variable, is now treated as unset and
  falls back to the `<tmpdir>/agent-primitives/<run-id>/` default.
- `probe -C <dir>` with a relative `-l`: where the probe's log files land
  for this combination is now pinned by a CLI test, which runs a real
  probe from a separate invocation directory and checks that the log
  directory sits under that directory and not under the `-C` directory
  (the resolver itself was already covered only at unit-test level).
- `patch`: a writable file inside a directory the process may not write
  passed the path checks (`--dry-run` reported `would_write`), and the
  real run wrote the earlier files of the plan before failing with
  `write_failed` when its temporary file could not be created next to the
  target. Such a file is now refused in the path phase
  (`status: "not_editable"`, `reason: "dir_read_only"`) before any file of
  the plan is written, and `--dry-run` reports the same refusal.

## [0.15.0] - 2026-10-16

- `probe -p/--patch` (and a plan entry's `"patch"`): a patch for the `--file`
  target ended `inconclusive`/`mutant_not_applicable` ("patch applied cleanly
  but produced no content change"), or without `--file` was refused as touching
  no path, whenever the log directory was inside a git work tree (for example
  `-l .ap-logs` in the checkout, which is also where `worktree` isolation puts
  its copy). The dry run and the `--file` derivation run `git apply` in a
  scratch directory under the log directory; git discovered the enclosing
  repository from there, resolved the patch paths relative to it and silently
  skipped every path outside the scratch directory's own subtree, so `git
  apply` exited 0 having changed nothing and `--numstat` listed nothing, which
  also let a patch touching a second file pass the extra-path check unseen.
  These `git apply` calls now set `GIT_CEILING_DIRECTORIES` to the scratch
  directory's parent (and drop the repository-selection variables), so the
  scratch directory is never mistaken for a subdirectory of the checkout.
  A patch whose paths are relative to `-C` or the package directory (made with
  `git diff --relative` or `--no-prefix`) is still refused, since `-p` paths
  are `a/`/`b/` prefixed and relative to the repository root; both refusals
  (the "patch touches paths other than --file" one and the derived `--file`
  `file_not_found`) now say so and tell the caller to regenerate the patch.

- `worktree remove`: a linked worktree of a reftable repository has a ref stack
  of its own (`<common-dir>/worktrees/<name>/reftable`) that git merges into
  every ref listing made in that worktree, `refs/remotes/*` entries included
  (measured with git 2.54; the files backend never reads
  `worktrees/<name>/refs/remotes`). git itself writes remote-tracking refs to
  the common stack, so a table in the private stack that names one is forged:
  `git rev-list HEAD --not --remotes` counted the commit as pushed, and the
  removal deleted the stack and the ref with it. For a reftable store the
  unpushed walk now runs in the common directory, from the commit the
  worktree's `HEAD` points at (`git rev-parse --verify HEAD^{commit}` in the
  worktree, then `git --git-dir=<common-dir> rev-list <commit> --not
  --exclude=<symbolic refs> --remotes`), and the symbolic refs it leaves out
  come from the listing of the common directory
  (`git --git-dir=<common-dir> for-each-ref refs/remotes`), not from the
  worktree's: for a record in the private stack that shadows a symbolic
  remote-tracking ref of the common stack, git can print a symbolic ref target
  in the worktree's listing that is not the record's, an empty one included,
  and the walk would then follow that record. A worktree whose `HEAD` names no
  commit (an unborn branch) and a symbolic ref target in the common listing
  that is not a ref name are the `unpushed_state_unknown` refusal. Before the
  walk, the remote-tracking refs listed in the worktree are still compared
  with those of the common stack alone, byte for byte and with nothing left
  out of either listing, as a tripwire that fails closed: any difference is
  the `unpushed_state_unknown` refusal, as is a common directory whose name is
  not UTF-8 and one that holds an entry named `commondir` (git never writes
  one there, and it makes `--git-dir=<common-dir>` read the refs of another
  directory as the common stack). Listings that agree do not show that the
  private stack holds no remote-tracking ref, which is why the walk does not
  read the worktree's refs. A symbolic remote-tracking ref of the common stack
  to `HEAD` or to a ref under `refs/worktree`, which the two listings resolve
  differently although nothing is forged, is refused (`--force` removes
  anyway). A worktree whose refs git wrote itself, with no such symbolic ref,
  lists the same in both views and is unaffected.
- `worktree remove` and `list`: a forged commit-graph file no longer makes an
  unpushed commit look pushed or merged. git reads parents from
  `objects/info/commit-graph` without checking them against the commit
  objects, so a file in which a remote-tracking tip names the unpushed commit
  as its parent made `git rev-list HEAD --not --remotes` count 0 even with
  `--no-replace-objects -c core.useReplaceRefs=false`, and `remove
  --delete-branch` deleted the branch. Writing such a file needs write access
  to the git directory. The calls that decide (the unpushed `rev-list`, the
  `merge-base --is-ancestor` and the `rev-parse` of the HEAD commit) now also
  run with `-c core.commitGraph=false`, which wins over a
  `core.commitGraph=true` from the repository configuration,
  `GIT_CONFIG_PARAMETERS` or `GIT_CONFIG_COUNT`, so the parents are read from
  the commit objects. These calls no longer use the commit-graph file for
  speed: on a very large history they take longer when the branch forks far
  below the remote tip. The "not covered" note on a forged commit-graph file
  in `docs/worktree.md` is replaced by the description of this setting.
- `guard <timeout-s> <max-rss-MiB> -- <cmd...>`: runs a command in a process
  group of its own under a wall-clock timeout and a memory cap, so a repro, a
  hang probe or a fuzz loop against an adversarial fixture is bounded by one
  portable command instead of a per-run shell script. The cap is checked by
  polling `ps -A` (`--poll-ms`, default 200) against the summed resident
  size of the group and of every descendant found by parent pid, because
  `ulimit -v` does not bind children on macOS; a spike between two polls can
  overshoot it. At either limit the whole group is ended with `SIGKILL`. When
  the command ends on its own, anything still alive in its group or below it
  is listed, killed and reported as a leftover. A descendant that calls
  `setsid` is followed through the parent chain and killed too, as long as a
  poll saw it while the chain was intact; one cut loose within a single poll
  interval is not found (documented in `docs/guard.md`). Exit codes: `124`
  timeout, `123` memory cap, `122` leftovers, otherwise the command's own
  code; a usage or setup problem is `2`, and so is a `ps` that cannot be read
  after the command ended. `guard` kills before it waits for `ps`: a limit,
  an abort or the command's exit reads the process table once, and when that
  read fails the group is killed at once without it; processes outside the
  group are then killed as a later read, or else the last readable table,
  shows them (unless that table is older than 10 s: then they are left alive
  and named in a warning), and the run says it could not check
  (`leftoverCheckFailed`, and after an exit of the command's own accord the
  reason `leftover_check_failed` with exit `2`), never a pass. All reads from
  the first limit, abort or exit on share a budget of about 2 s, so a `ps` that hangs
  delays `guard` by seconds, not by multiples of its own bound. An abort
  (the API's `signal`, SIGINT or SIGTERM to the CLI) kills synchronously
  until `guard` returns, also while it looks for leftovers after the command
  ended; the CLI then ends with `130` or `143`, with no output. The envelope
  carries the reason, both peak sizes, the killed and leftover processes and
  the log of every run that started. When no table can be read, the members
  of the group that the last readable table showed and that now lead a
  process group of their own are killed by pid too, within the same 10 s age
  cap (counted from the start of the read), so a member that called `setsid`
  in place after that table is not left alive, while a group member whose pid
  leads no process group is not signalled by its pid;
  each process is aimed at and warned about once per run. The trampoline's
  orphaned watcher is recognised when the command's arguments contain a
  newline, a tab or a non-ASCII character, which `ps` prints escaped, and
  when the last argument is empty, which `ps` on Linux (procps) leaves out of
  the command line together with the space before it (macOS prints it): the
  spaces that end the arguments may be missing. Telling
  it by the ending of its command line takes time linear in the length of the
  command line and of the arguments: only the last 32 runs of such
  characters, with the text around them, are compared, so a command line
  that differs from the arguments only before those is taken for the watcher
  too.
  macOS and Linux; Windows is not supported. The shipped skill names the
  command for repro, hang and fuzz runs.
- `-l, --log-dir` and `AGENT_PRIMITIVES_LOG_DIR`: a relative value now
  resolves against the directory the command was started in
  (`process.cwd()`), not against `-C, --cwd`, for every command, so the
  envelope's `logs` always carry absolute paths. `probe` changes most:
  with `-C` and a relative `-l` it used to put its scratch directory,
  isolation worktree copy, backups and check logs under `--cwd` (while
  its full result already went to the invocation directory); all of them
  now go under the invocation directory. `snapshot` and `delta` already
  resolved this way; the default (a fresh directory under the OS temp
  dir) is unchanged. The option help and
  `docs/output-shape.md` name the directory a relative value is read
  against.
- `worktree remove`: in a reftable repository, a symbolic ref of the common
  stack under `refs/remotes` whose name holds a non-ASCII character is the
  `unpushed_state_unknown` refusal (branch kept; `--force` still removes).
  The name is handed to `git rev-list` as an exact `--exclude`, but on macOS
  git converts a command-line argument to NFC (`core.precomposeunicode`),
  while a reftable record keeps the bytes it was written with, so a symbolic
  ref stored with a decomposed name was never excluded, `--remotes` followed
  it to the local branch, the walk printed nothing and `--delete-branch`
  deleted unpushed commits without `--force`. The refusal covers both
  normalization forms and does not depend on the platform. A plain
  remote-tracking ref with a non-ASCII name and the files backend are
  unchanged. A remote whose name holds a non-ASCII character is refused the
  same way once git has written its `refs/remotes/<remote>/HEAD` (a fetch
  does), although nothing aliases; `--force` removes.

## [0.14.0] - 2026-10-14

- `worktree remove` and `list`: a replaced or grafted commit graph no longer
  makes an unpushed commit look pushed or merged. With
  `git replace --graft <origin/main tip> <unpushed commit>`, a plain
  `git replace` object, or a line in `info/grafts`, `git rev-list HEAD --not
  --remotes` counted the commit as pushed and `remove --delete-branch` exited
  0 and deleted the branch (`--require-merged` and `list` could call it
  merged the same way). The calls that decide (the unpushed `rev-list`, the
  `merge-base --is-ancestor` and the `rev-parse` of the HEAD commit) now run
  with git's `--no-replace-objects` and `-c core.useReplaceRefs=false`, so the
  real graph is read whatever the caller's configuration or environment
  (`core.useReplaceRefs`, `GIT_NO_REPLACE_OBJECTS`, `GIT_REPLACE_REF_BASE`)
  says. The option does not switch off grafts, so an `info/grafts` entry in
  the common git directory, a `GIT_GRAFT_FILE` in the environment (any value) and a
  `GIT_REPLACE_REF_BASE` other than `refs/replace/` are the
  `unpushed_state_unknown` refusal, and make the merge verdict `unknown`
  (`merge_state_unknown` with `--require-merged`, `unknown` in `list`);
  `--force` still overrides them. Normal layouts behave as before. The
  "not covered" note on a replaced commit graph in `docs/worktree.md` is
  replaced by the description of this check; a shallow repository stays
  listed there.

- `patch`: the git identity lookup (`git rev-parse --absolute-git-dir
  --git-common-dir`) is bounded through the same wrapper the `worktree`
  and `drift` commands use (`bounded-spawn.ts`): git runs in a process
  group of its own, and the `/bin/sh` wrapper starts a watcher inside
  that group which waits on a pipe the patch process holds and kills the
  group when the kernel closes it, which happens when the patch process
  dies even if nothing reaps it, so a patch ended by SIGKILL or SIGHUP
  while git hangs (a FIFO it opens) leaves no git behind. The 3 second
  bound and the warnings are unchanged; the 64 KiB output bound now
  covers git's stdout and stderr together (the wrapper captures stderr,
  which used to be ignored). A git that a signal ends (reported by the
  wrapper with the shell's status for it, 128 plus the signal number) or
  that the wrapper cannot find or run (the shell's 127 and 126) is still
  a failed lookup, never read as an empty answer.

- `worktree create`, `remove` and `list`: every git call is bounded, so a
  repository git cannot read (a fifo among the refs, which some git
  versions block on; a hook or credential helper waiting for input) ends
  the command in a refusal instead of hanging it. Reads of refs, config or
  one object stop after 5 minutes, walks of a work tree or of the history
  and the calls that write one (`status`, `ls-files`, `rev-list`,
  `merge-base`, `worktree add`, `worktree remove`) after 30 minutes, the
  fetch after 2 minutes (as before) and the `gh` lookup after 30 seconds.
  A call that passes its bound is killed with SIGKILL together with the
  whole process group it ran in (a git of its own process group, so the
  ssh, hook or filter it started goes too; `spawnSync`'s own timeout ends
  only the direct child), and it is never read as an answer: the new
  `git_timeout` refusal where the result would otherwise read as "no such
  ref", "no origin" or an empty listing, `status_unknown`,
  `unpushed_state_unknown`, `merge_state_unknown`, `fetch_failed`,
  `worktree_add_failed` and `worktree_remove_failed` where a check already
  has a reason (`--force` still overrides only the first three), and a
  warning for a call that did not finish after the first change (head,
  upstream, `.ai/run` pointer and link manifest in `create`; prune and
  branch deletion in `remove`). `remove`'s default base lookup, which ran
  before every guard without a bound, now refuses instead of hanging on a
  fifo under `refs`, and the fifo layout test no longer needs a git that
  skips the fifo. The bounds are constants; the environment variable
  `AGENT_PRIMITIVES_WORKTREE_GIT_BOUND_MS` can only shorten them and is
  meant for tests. git now runs in a session of its own, so a prompt it
  would put on the terminal fails instead of waiting. No signal sent to the
  CLI's process group reaches git, and the CLI cannot handle one while a
  git call runs, so `remove` and `create` handle a SIGINT or SIGTERM that
  arrived during their checks before their first change (`create` before
  the fetch and again before `git worktree add`): the command ends there
  with exit 130 or 143 and no output, having removed or created nothing,
  and a program that calls `removeWorktree` or `createWorktree` with an
  aborted `signal` gets the new `interrupted` refusal there; `list` runs to
  its end. git is started through a `/bin/sh` wrapper whose watcher waits
  on a pipe the CLI holds and kills git's group when the kernel closes it,
  which happens when the CLI dies even if nothing reaps it, so a CLI ended
  by SIGKILL or SIGHUP leaves no git behind, also in a container whose
  first process does not reap. A git that a signal ends has what it started
  killed with it (task a1768165).

- `probe --summary`: the marker for omitted mutant lines names the saved
  full result (`result-full-*.json`) when one was written, and says that
  none was written otherwise, instead of pointing at "the result-full
  log". The docs and the `--summary` help state that `-m` is a character
  budget for the printed summary, with the totals line always kept
  (#501, task d5fb35da).

- `patch`: the missing-edit hint reports `new_text_at_line` ("edit
  applied already?") only for a distinctive `new`: one that is not part
  of `old` and has at least 8 non-whitespace characters; a short or
  common `new` such as `x` no longer triggers it (#501, task 5fc22752).

- `patch`: a refused fuzzy match's `changed_characters` no longer lists
  a plain inner space (U+0020), which the tier does not change, and a
  special space such as U+00A0 shows the plain space it becomes;
  `trailing whitespace` is reported as before (#501, task 6cfe9277).

- `probe --summary`: `failing=` now names PHPUnit's numbered failure
  line (`1) Ns\Class::testMethod`) for a killed mutant instead of `-`;
  the lines other runners print are matched as before (#501, task
  8d84322e).

- `worktree remove --delete-branch` now adds a warning when it deletes a
  branch whose merge verdict is `no` or `unknown` (without
  `--require-merged`, or with `--force` overriding it), naming the branch,
  the base and the verdict and pointing at `--require-merged`. Removal,
  branch deletion and the exit status are unchanged (#488, task 42fd7fa6).

- `hygiene`: `--base` and `--head` are resolved to commit SHAs once and
  the comparison starts at their merge-base (with `--staged`, the
  merge-base of `--base` and `HEAD`), so a symbolic base that moved
  after the branch point no longer reports the base side's later
  changes, such as test cases it added, as dropped on the head side.
  Without a merge-base the two trees are compared directly with a
  warning, as in `drift`. The envelope gains `base_sha`, `head_sha` and
  `merge_base` (task 3265952e).

- `worktree remove`: the unpushed check no longer calls a local branch
  pushed because of a file system link in the ref store. git reads every
  path under `refs` as a ref and follows links there, and opens
  `packed-refs` and every reftable table through a link, so a link such
  as `refs/remotes/origin/self -> ../../heads/feat`, a directory link
  `refs/remotes/mirror -> ../heads`, `refs/heads` (or a directory below
  it) linked into `refs/remotes`, or a `packed-refs`, `tables.list` or
  table link to a file the removal deletes let `--delete-branch` delete
  the branch and leave its commits on no ref. The store git reads is now
  inspected with `lstat` before git is asked, with every input taken as
  git takes it: the common directory and every name in it as the bytes
  git and the file system hold (a link whose name is not UTF-8 beside a
  decoy named with U+FFFD was inspected as the decoy before); whether the
  store is kept elsewhere (`extensions.refStorage = <format>://<path>`)
  from `<common-dir>/config` alone through `git config --file -
  --no-includes`, the way git's format reader reads it, so
  `GIT_CONFIG=/dev/null` or an included file in the caller's environment
  can no longer hide or add the value; the backend from `rev-parse
  --show-ref-format`, with the whole `refs` tree and `packed-refs`
  inspected for a files store and `reftable/tables.list` plus every
  listed table for a reftable store. A link, a directory reached twice or
  on another device, a special file, an entry that cannot be inspected, a
  common directory, `refs`, `reftable`, `tables.list` or table that cannot
  be found, a listed table name that is not a plain file name, a tree or
  list past its bound, a `config` that cannot be read, a store kept
  elsewhere (also via `GIT_REF_STORAGE_FORMAT` or `GIT_REFERENCE_BACKEND`), and a symbolic ref under
  `refs/remotes` whose name is not UTF-8 (it cannot be excluded exactly)
  are the `unpushed_state_unknown` refusal (branch kept; `--force` still
  removes) (tracker 84aff355).

## [0.13.0] - 2026-10-13

- `drift`: `--base` and `--head` are resolved to commit SHAs once and
  the diff runs from their merge-base to `--head`, so a symbolic base
  (`origin/master` that moved after the branch point) reports the same
  result as its SHA instead of listing the base side's later
  declarations as removed. Semantics change: the diff was two-dot
  (`base..head`) before. The envelope gains `base_sha`, `head_sha` and
  `merge_base` (tracker fe567f51).
- `probe` and `worktree`: four more containment checks now treat a file
  or directory whose name starts with two dots (`..foo`) as inside the
  root, matching `isPathContained`. Before, `probe`'s protected-path
  rule and its post-link check skipped such paths, and `linkRelPath`
  and `isWithin`'s lexical half called them outside (task e7c3006d).
- `probe`: `--summary` prints one line per mutant (id, verdict,
  expectation, `restored_verified`, first failing test line, log path)
  and a totals line instead of the JSON envelope, for a single probe and
  for `--plan`; `--print <field,...>` prints only the named envelope
  fields as one JSON object, and an unknown field is a usage error before
  the probe runs. The envelope schema and the exit codes are unchanged.
  `-m` bounds only the mutant lines of `--summary` (the totals line is
  always kept), and `--print` reads the full result, not the reduced one.
  The shipped skill text names both flags, so its digest changes.
- `worktree remove`: the unpushed check, with or without `--base`, no
  longer follows symbolic refs under `refs/remotes` (a
  `git symbolic-ref refs/remotes/origin/self refs/heads/feat` made an
  unpushed `feat` look pushed, so `--delete-branch` deleted it); a
  `git for-each-ref` that fails is `unpushed_state_unknown`. Without
  `--base`, the default base is resolved to the full
  `refs/remotes/origin/<branch>` ref through the same guard as `--base`,
  so a local branch or tag named `origin/main` can no longer excuse
  unpushed commits as merged. An `origin/HEAD` that points at a local
  branch, a symbolic ref, another remote or a missing ref is skipped for
  the `origin/main` and `origin/master` fallback, and the `origin` remote
  has to be configured; when no default base can be resolved this way, the
  merge verdict is unknown (`merge_state_unknown` with `--require-merged`)
  and the unpushed check alone guards `--delete-branch`.
- `worktree create` and `worktree list`: the default base goes through the
  same guard. An `origin/HEAD` that points at a local branch (which
  `create` used to start the branch from, and `list` to measure against), a
  symbolic ref, another remote or a missing ref is skipped for the
  fallback, and with no `origin` remote configured (stale
  `refs/remotes/origin/*` refs left behind) `create` refuses with
  `default_branch_unresolved` and `list` reports the merge state as
  unknown. `list` measures the full remote-tracking ref and resolves the
  default base once per repository; the base it shows and `create` starts
  from is git's unambiguous name for the ref, read from the exact ref
  rather than resolved as a name (`origin/main`, or `remotes/origin/main`
  where a local branch or tag of that name exists),
  and when `origin/HEAD` is skipped `create` names `origin/HEAD is not set
  or not usable` as the reason. Normal layouts print and behave as before.
- `patch`: a new command that replaces exact text in one or more files
  from a JSON edit plan (`--plan <file>`, `{"edits":[{"file","old","new",
  "replaceAll"?}]}`) or one edit (`--file` with `--old`/`--old-file` and
  `--new`/`--new-file`). Every edit is resolved against the current
  content of every file before anything is written; a missing, ambiguous
  or overlapping edit, a fuzzy match that would change text outside the
  matched text, a hard-linked or read-only file, a refused path or an
  unreadable, binary or non-UTF-8 file refuses the whole plan. Several
  edits of one file are matched against its original content, and files
  are told apart by device and inode, so every spelling of one file
  (letter case, Unicode normalisation, symlink, hard link) shares one
  overlap check and one write. Matching tries `exact`, then
  `trailing_whitespace`, then `unicode` (NFKC, typographic punctuation,
  special spaces), reports the tier per edit and counts ambiguity in that
  tier; a fuzzy match replaces only the matched text and keeps every
  other character. A missing edit's hint names the closest lines with
  visible whitespace; an ambiguous edit lists its match lines; a refused
  fuzzy match names the characters and the exact text to use. Files are
  written through a temporary file and a rename in the same directory,
  keeping line endings (per line, in a mixed file too), BOM, a missing
  trailing newline and the exact file mode; right before each write the
  path and bytes are checked again, and a write error names the files
  already written. `--dry-run` returns the same envelope with
  `would_write` and a unified diff preview. Paths outside the repository
  root are refused unless `--allow-outside`; paths inside a git directory
  always: by a `.git` component (by its name in any letter case, or as
  the entry the filesystem finds as `.git`), by a directory above
  the target that is laid out like a git directory (git's own test, which
  runs no git here, so it holds for a bare repository git declines to
  open and under any `GIT_*` environment), and by the identity of the git
  and common directories git names from the root. Every directory above
  a target is checked, up to the filesystem root; the one exception is
  the root's own git directory or common directory, taken only when git
  would open the root as a work tree and not when the root lies in one
  of git's own directories there (such as `hooks`; looked up by the
  filesystem and compared by device and inode, so under any spelling the
  filesystem folds to that name, and through a symlink). So a work tree
  checked out inside its own bare repository is editable, while a work
  tree inside another repository's git directory is refused: a bare
  repository nested in a work tree, `-C` inside one, and a
  `<repo>/.git/hooks` made a repository of its own. A `commondir` path
  and a `.git` file's `gitdir:` path are resolved by the filesystem, as
  git resolves them (a symlink before a `..` is followed first), never
  by folding the path lexically, and a `commondir` path ends at its
  first NUL as it does for git. git's identity lookup runs with the
  discovery variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`,
  `GIT_OBJECT_DIRECTORY`, `GIT_CEILING_DIRECTORIES`,
  `GIT_DISCOVERY_ACROSS_FILESYSTEM`) removed from its environment, for
  at most 3 seconds with at most 64 KiB of output, in a process group of
  its own that is killed when git does not end by itself, and is not run
  when its repository discovery would read a `commondir` file that is
  not a regular file of at most 64 KiB (git reads it whole), or a `.git`
  file names its directory by a path that is not UTF-8 or does not
  resolve. A warning names an identity
  lookup that could not be made, a directory git names that is not laid
  out like one, and a git directory name with a line break; a symlink is
  followed and its target checked. `--break-hard-links` edits
  a hard-linked file. New
  envelope statuses: `ambiguous`, `overlap`, `fuzzy_side_effect` and
  `not_editable` (exit `1`), `would_write` (exit `0`). The matching engine
  is ported from pi-mono's `edit-diff.ts` (MIT); its notice is kept in
  `src/patch/engine.ts`. The shipped skill text gains a section on
  `patch`, so its digest changes.
- `isPathContained`, the shared containment check used by `probe`,
  `init` and `doctor`, treats an entry whose name starts with two dots
  (`..foo`) as inside the root; only a `..` path component leaves it.
- `worktree remove` accepts `--path <dir>` as an alias of the positional
  path, matching `worktree create`; a positional path and a different
  `--path` together, or no path at all, are an `option_invalid` refusal
  (task 09d5ff4d).

## [0.12.0] - 2026-10-12

- `verify`: a `-c` value that is not a valid check name (for example a
  shell command such as `npm run typecheck`) now gets a hint in its usage
  error: the `-c <name> -x '<name>=<command>'` form with a name derived
  from the value. An invalid `-x` name keeps the old message (task
  fd90eaad).

- `init`: an `outdated` target (an unmodified copy of an earlier release)
  now adds a warning, in the JSON envelope and the text output, that names
  the matched version and `agent-primitives init -H <harness> --force`,
  scoped to that target's harness. A `conflicted` target keeps its output
  without that hint (task ce5bc259).

- `probe`: when `--pre` passes on the baseline and fails on the mutant,
  the `pre_failed` warning now says the mutant does not build and quotes
  a few lines of the captured `--pre` output (its last lines when the
  output was longer than the captured tail); docs/probe.md lists mutant
  patterns that still compile under `noUnusedLocals`/`noUnusedParameters`.
  The verdict stays `inconclusive` (task d4b992e4).

- `worktree list` and `worktree remove` accept `--base <rev>`, so ahead,
  behind and merged are measured against a chosen base instead of only
  origin's default branch (a hotfix branch whose pull request targets
  `origin/master` in a repository whose default branch is `develop` was
  reported unmerged). `<rev>` must be a remote-tracking branch
  (`<remote>/<branch>` or `refs/remotes/<remote>/<branch>`), resolved once in
  the main checkout to the full ref; the `gh` merged-pull-request lookup uses
  the branch part after `<remote>/` as the pull request's base and runs
  against gh's default repository (no `--repo` is passed, so the remote's own
  repository is not selected). Anything else (`HEAD`, `HEAD~n`, `@{u}`, rev
  syntax such as `origin/x@{1}`, `origin/x~1` or `origin/x^`, a local
  branch, a sha, a tag) is refused as
  `base_not_remote_branch` (`list` without `--root`, and `remove`, even with
  `--force`; with `--root`, that repository's entries get `merged: unknown`
  plus a warning). Without `--base` nothing changes. `list` shows `<rev>` as
  each entry's `base`; a well-formed `<rev>` a repository lacks gives
  `merged: unknown` plus a warning and no abort. `remove --base` needs
  `--require-merged` or `--delete-branch` (alone it is an `option_invalid`
  refusal) and refuses a missing `<rev>` as `base_not_found` before removing
  anything. Without `--base`, `remove` behaves as before: the default base
  (an `origin/...` ref) keeps excusing the unpushed commits of a merged
  branch. The shipped skill text mentions the flag, so its digest changes.

- `probe` no longer warns that a directory repository content named (a
  composer `vendor-dir` or `bin-dir`) resolves outside the repository root
  when another candidate of the same planning round for the same destination
  was accepted: the operator's `--link`, the worktree link manifest or an
  outside plan's `link` list. The directory is linked, so the warning
  contradicted the `isolation.linked` entry. Candidate order does not matter.
  Only that one refusal is dropped; every other refusal (a tracked
  destination or target, a nested repository, the "already covered" note)
  keeps its warning, and the warning is unchanged when nothing links the
  destination. Only what is reported changes; no link decision does.

## [0.11.0] - 2026-10-12

- `worktree create` records the links it made in the new worktree's git
  administration directory (`agent-primitives-links.json`, mode 0600, never
  in the working tree), and `probe` run in that worktree treats each recorded
  link like an operator `--link`, with or without `--plan` (0d8ccad5, #469).
  The manifest is read only for a linked worktree whose git directory is
  `<common git dir>/worktrees/<id>`, opened without following a symlink and
  checked on the descriptor (regular file, one hard link, at most 64 KiB;
  `O_NOFOLLOW` where the platform supports it; owned by the current user and
  not writable by group or others on POSIX only), and parsed against an exact
  schema; the first problem rejects it whole with a warning. An entry counts
  only while the working tree still holds the symlink `create` made, with the
  recorded target text, and that link still resolves to the directory the
  operator's link reached at creation (the manifest records the target's
  `realpath`, device and inode), so a main checkout that swaps the target
  path for another directory or a symlink does not extend trust to it; a
  link replaced, retargeted or swapped since is not trusted and `probe`
  warns. The `realpath` binds the location; the inode additionally catches a
  directory renamed into place but may not catch one deleted and recreated
  where inode numbers are reused (ext4, overlayfs), and a branch checkout
  that fills the existing ignored directory keeps it trusted. A manifest
  file in the working tree is never read. `create` writes only entries the
  reader accepts: a link whose path it would refuse, or whose target does
  not resolve, is made but listed under `links.manifest.unrecorded` (when
  no link can be recorded, the manifest status is `failed` instead).
  `git worktree remove` deletes
  the manifest with the administration directory. The envelope gains
  `links.manifest` (`status` `written`, `not_needed` or `failed`, and
  `unrecorded`). The
  shipped skill's worktree section gains a sentence, so its digest changes
  (`init` reports an existing install as `outdated` until it is refreshed).
  See `docs/probe.md`, "Links recorded by `worktree create`".

- `hygiene` counts PHPUnit test methods (a `test*` method name, an
  `@test` docblock tag, or a `#[Test]` attribute, short or fully
  qualified; each method once) in `.php` files and treats `*Test.php`
  as a test path, so deleting PHP tests reports `test_cases_dropped`
  (agent-dx#470).

- Add `worktree create` (df570152): one command for the setup an orchestrator
  does by hand before delegating a task. It makes a linked worktree on a new
  branch from `--base` (default `origin/<default branch>`, after a fetch
  unless `--no-fetch`) with `--no-track`, so a bare `git push` cannot aim at
  the default branch; resolves `--path`/`--root` to an absolute path against
  the invocation directory, never against the repository; and never switches,
  resets or stashes the main checkout. It refuses, with a distinct `reason`
  each, a branch that exists or is checked out elsewhere, a target that exists
  or lies inside the main checkout (however its path is spelled, letter case
  on a case-insensitive volume included) or inside another registered
  worktree (`target_inside_worktree`), and a `--repo` that is not a git
  repository. `--run` writes `.ai/run` only when `git check-ignore --no-index`
  says it is ignored; `--link` and `--links-from` (an operator file outside
  the repository) symlink shared dependency directories and exclude them
  through the common git directory's `info/exclude`; `--setup` and `--smoke`
  with `--pass-regex` (verify's predicate) run in the new worktree. The
  envelope carries the base ref and sha and a ready `run-base[<repo>] = <sha>`
  line; see `docs/worktree.md`. The shipped skill gains a short section, so
  its digest changes and `init` reports an existing install as `outdated`
  until it is refreshed with `--force`.

- `probe --plan` now honours the `link` list of a plan file stored outside
  the containment root, judging it exactly like `--link` (9b6e013f, #468). A
  plan kept in a run directory beside the repository is not content of the
  repository being probed, so a reviewer can replay an implementer's plan
  unchanged in a linked worktree whose dependency directories are gitignored
  symlinks to the main checkout, with no extra `--link` flags; the plan's
  `test` and `pre` commands keep the trust rule in `docs/probe.md`. A plan
  inside the root, and `.agent-primitives.json`, keep the strict rule. The
  decision is by the plan's verified realpath and by filesystem identity, and
  fails closed: a plan reached through a symlink that lives inside the
  repository counts as inside, as does any plan whose location cannot be
  shown (including a plan file with more than one hard link). The
  `file_outside_root` refusal for an in-repo symlink pointing out of the
  root now names the link, the file that named it, the quoted text the
  symlink itself carries and the workaround (pass it as `--link`); it still
  never says what exists outside the repository: when the link is not
  spelled under the root through real directories only (an ancestor is a
  symlink, or the entry is spelled outside the root) it gives the value
  alone, so the message does not depend on state outside the repository. `parsePlanFile` returns an
  optional `realPath` on success. See `docs/probe.md`, "Where a plan file
  lives".

- Add `worktree remove` and `worktree list` (2f2f3f35): `remove` deletes one
  linked worktree, refusing before it changes anything a worktree with
  uncommitted or untracked changes (`worktree_dirty`), commits no remote
  branch has (`unpushed_commits`), or a locked entry, each overridable with
  `--force`; with `--require-merged` it also refuses a branch that is neither
  an ancestor of `origin/<default branch>` nor the head of a merged pull
  request that `gh` reports for it, which is how a squash merge is recognized,
  and reports `merge_state_unknown` when no `gh` can tell. It unlinks the
  ignored dependency links without ever following them, keeps the branch
  unless `--delete-branch`, never deletes the default branch, and never
  removes or switches the main checkout. Every check fails closed: a
  `git status` that cannot answer is the `status_unknown` refusal rather than
  a clean reading, a `git rev-list HEAD --not --remotes` that cannot answer is
  `unpushed_state_unknown` rather than zero unpushed commits, a worktree that
  contains another worktree (`nested_worktree`) or has a `.gitmodules` file
  (`has_submodules`) is refused before anything is unlinked or removed, and
  the `gh` lookup counts a merged pull request only at the worktree's HEAD
  (its `headRefOid` is the worktree's own commit) and with the default branch
  as its base (`--base <default branch>`, and its `baseRefName` is that
  branch), which is also what lets a merged branch whose remote branch is
  gone be removed without `--force`, its commits reported in `warnings`
  rather than counted as unpushed. `list` reports per worktree its
  branch, `.ai/run` pointer, dirty state, commits ahead of and behind the
  default base, merge verdict and dependency links, across one repository or
  across every work tree below `--root`; see `docs/worktree.md`.

- Docs: `docs/probe.md` now states the `--env` redaction rule as the code
  applies it (a name redacts only when `TOKEN`, `SECRET`, `PASSWORD`,
  `CREDENTIAL` or `KEY` is its own `_`-delimited segment, so `GHTOKEN` and
  `APIKEY` are echoed in the clear), and corrects the `-i` default in the
  final-rebuild paragraph, the `--plan` error envelope, the plan's `link`
  key and the early `usage_error` reasons; it gains section headings, an
  options table and pipeline diagrams. `docs/doctor.md` gets the
  `dist-next-to-src` direction right and lists its options and checks,
  `docs/output-shape.md` maps every status word to its exit code, and the
  README gains an architecture section. The shipped skill's references
  were corrected, so its digest changes and `init` reports an existing
  install as `outdated` until it is refreshed with `--force`.

- Help text and package description (tracker task 4134b1e6): the `hygiene` help
  lists the full backup set it refuses (`*.bak`, `*.orig`, `*~`, `*-e`, `*-E`,
  `*-n`, `*-r`, `*-s`), the `probe` help lists `--json` among the global
  options, and the package and program descriptions also name the drift guard,
  the hygiene guard, snapshot/delta and `init`.

## [0.10.0] - 2026-10-10

- A reduced envelope now carries a top-level `fullResult` field with the
  absolute path of the complete result file. A `probe --plan` run with more
  mutants than fit `-m` (default 8000) cuts `plan.results` to a few entries;
  the path to the full list used to be only the last item of `logs`, relative
  when `--log-dir` was (626c5cb2). The field is reserved (a payload key of
  that name is dropped), survives next to the fixed fields when nothing more
  fits, and the "fixed fields only" warning now names the absolute path. The
  shipped skill mentions it, so its digest changes and `init` reports an
  existing install as `outdated` until refreshed with `--force`.
- Add the `hygiene` command: refuses backup files (`*-E`, `*.bak`, `*.orig`,
  `*~`) in a git range or the index, flags a commit that deletes more than a
  configurable share (default 20%) of a file listed as extend-only, and flags
  changed test files whose test-case count dropped. Meant as a step an
  implementer runs before committing and before handing back; see
  `docs/hygiene.md`. The backup check covers the BSD flag-as-suffix
  leftovers of `sed -i -e` and `sed -i -E` (`*-e`, `*-E`, plus `*-n`,
  `*-r`, `*-s`) and reports only files that newly acquire such a name; the
  extend-only measurement reads `git diff --numstat -z` with
  `--literal-pathspecs`, so paths git C-quotes and paths that look like
  pathspec magic (a leading `:`) are measured, and an unmeasurable or absent
  extend-only path warns instead of passing silently. That git child runs
  without `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS`, `GIT_ICASE_PATHSPECS`
  and `GIT_LITERAL_PATHSPECS`, which would otherwise conflict with the flag
  and surface as a misleading "could not measure" warning (bb93b428). The
  shipped skill (`assets/skill/SKILL.md`) now lists `hygiene` and points at
  `docs/hygiene.md`; its digest changes, so `init` reports an existing
  install as `outdated` until it is refreshed with `--force`.
- Fixed: the same four ambient switches no longer make two other git children
  fail open (bb93b428). `drift` ran `git grep` over its glob pathspecs with
  them inherited, so git matched nothing, exited 1 and a doc still citing a
  removed identifier reported `ok` with zero sites. `probe` ran its git calls
  (including the link-policy `git ls-files -- :(literal)<dir>`) with them
  inherited, so under `GIT_LITERAL_PATHSPECS=1` the listing came back empty
  and a tracked directory read as untracked, the direction that links
  repository content into the copy. Both now run without the switches, as
  `hygiene` already did; every other variable is kept.

## [0.9.0] - 2026-10-03

- Add read-only `snapshot` and `delta` commands and library APIs for versioned
  checkout/index/content fingerprints, external artifact persistence, and
  deterministic same-checkout comparison with explicit unsupported-state errors.

## [0.8.3] - 2026-10-02

- The skill-ledger release guard permits the final current-version entry
  before tagging when its digest matches the shipped asset and its dated
  changelog heading is present. Historical tag digest checks remain intact.

- CLI `verify`, `probe`, and `probe --plan` save complete result artifacts
  even when the internal stdout cap does not reduce the result, so evidence
  can be recovered after downstream output clipping. Artifact write failures
  warn without changing verdicts; log retention remains caller-managed.

- The package README is now a short overview; the command reference
  moved to `docs/` (doctor, verify, probe, init, drift,
  non-js-test-runners, output-shape), and the npm package now ships
  `docs/` so the README links resolve in an installed copy.
- The shipped skill (`assets/skill/SKILL.md`) points at those package
  docs by name instead of README sections. Its digest changes, so
  `init` reports an existing install as `outdated` until it is
  refreshed.
- `probe`'s two runtime warnings about the Python bytecode cache now
  point at `docs/non-js-test-runners.md`'s "Python bytecode cache"
  section, where that section actually lives, instead of a README
  section it moved out of.
- `probe --plan` now accepts `--env NAME=VALUE`: applied to the shared
  baseline and every mutant's own run, the same as the single form, and
  echoed once at the plan's own top level (a sibling of `plan`, not
  inside it), redacted the same way the single form's own `env`/`test.env`
  are. It used to be refused outright alongside `--plan` ("a plan has no
  wiring for it"); it now does.
- `probe --plan`'s own result gains a top-level `expectation`
  (`"met"`/`"violated"`), a sibling of `plan`, present once the plan has
  concluded. It mirrors the plan's own `status` (already an expectation
  aggregate, not the mutants' raw `killed`/`survived` outcome) in
  unambiguous words that do not reuse `killed`/`survived`: a dogfood run
  once misread the plan's own top-level `status: "killed"` as "the mutant
  was caught," when the mutant in question was `results[i].status:
  "survived"`, `mutation_probe.expectation: "met"` under `--expect pass`
  (the routine, expected case) -- the field itself was already correct,
  spelled in a reused vocabulary a reader who has not read the docs can
  misread; `expectation` gives the same verdict a plainer, additive
  reading. New tests pin both the `--env` behavior (including its
  redaction) and the top-level `expectation`/`status` pair, for a
  survived-under-`--expect-pass` mutant and a killed-under-`--expect-pass`
  one alike.

## [0.8.2] - 2026-09-25

- `probe`'s mutant-side 128&nbsp;+&nbsp;N signal-band warning is now pushed
  after the zero-tests-executed and generic byte-identical-output
  overrides have had their say, not before: a mutant run whose exit code
  falls in the band AND whose own output shows no test actually ran is
  reported `inconclusive`/`no_tests_executed`, and the band warning now
  names that reason instead of the `killed` reading read before the
  override fired. Follow-up to agent-dx #338, found in the PR #341
  review.

## [0.8.1] - 2026-09-23

- `probe`'s mutant-side `--pass-regex` miss warning no longer speculates
  about a truncated captured tail: when the captured stdout/stderr tail
  was cut short, it now checks the run's full, on-disk log
  (`test.logPath`) instead. When the full log also never matches the
  pattern, an ordinary `killed` verdict is reported with no truncation
  caveat at all; when the full log DOES match outside the captured tail,
  the verdict is corrected from `killed` to `survived` (the full log is
  authoritative) and the warning names the correction. The full-log read
  is skipped, and the old, unresolved caveat kept instead, when the log
  write itself failed mid-run, the run's own stdio capture may be
  incomplete, or the file is larger than a documented 2&nbsp;MiB bound;
  the separate 128&nbsp;+&nbsp;N signal-band warning on a mutant run now
  names this run's FINAL verdict (after any such correction), not the
  one read before the full-log check had its say. Fixes agent-dx issue
  #338.
- The skill digest ledger now has release-coverage tests: a packed,
  offline install runs `init` against the real 0.4.0 skill asset and
  pins its report-only `outdated` result, while reachable
  `agent-primitives/v*` tags must match their ledger digests. The sole
  untagged published release (0.1.0) is an explicit allowlist entry;
  only a trailing entry later than `package.json` may be pending.
- The skill-ledger release-coverage test maps a release tag that left the
  skill asset unchanged to the nearest earlier ledger entry and checks the
  tag's asset against that entry's digest, instead of requiring an entry
  per tag (which the ledger's own no-duplicate-digest rule forbids). The
  mapping and the semver comparison behind it are unit-tested helpers;
  the comparison now orders a prerelease before its release, ignores
  build metadata, and rejects a non-semver string instead of comparing
  it as `NaN`. In a local shallow clone the tag-coverage test skips (the
  reason shows in verbose output) instead of reading every earlier tagged
  release as an untagged ledger entry; on GitHub Actions a shallow
  checkout fails it, so losing the full-history checkout cannot pass
  silently.
- The repository's npm publish workflow (`publish-npm.yml`, shared by
  every published package) checks out full history and tags
  (`fetch-depth: 0`), so the ledger test runs against every reachable
  release tag during `npm test` on a tag push instead of failing on
  Actions' default single-commit checkout.

## [0.8.0] - 2026-09-21

- `phpunitDetector` strips PHPUnit's own `--colors=always` SGR escape
  sequences before any row/line pattern runs against the output (two
  residuals left by agent-dx PR #319, tracker ad5b34d7): real captures
  (`phpunit-pass-colorized.txt`, `phpunit-fail-colorized.txt`, plus
  their own `--colors=never` twins, and now also a multi-row capture
  pair (`phpunit-multirow-colorized.txt`, a 70-case data-provider run
  with a mid-row skip marker) and a colorized suppressed-report pair
  (`phpunit-no-results-red-colorized.txt`, PHPUnit 11's `--no-results`),
  `test/fixtures/README.md`) showed PHPUnit colorizing the `OK (...)`
  line, the `FAILURES!`/`ERRORS!`/`WARNINGS!` marker, each
  comma-separated tally segment individually, and a non-`.` progress
  marker, each of which broke this detector's anchored patterns and
  misread a colorized red run as `summary.failed: 0`. `stripAnsiSgr` is
  exported for `test/verify.test.ts`'s directory-derived
  `PROGRESS_COUNTER_LINE` positive control alone. `probe`'s mutant-phase
  classify step (`step.ts`) now also reports the dedicated
  `zero_tests_ambiguous` reason for a mutant run whose own phpunit
  output is unreadable (`phpunitZeroTestsVerdict` reading
  `"ambiguous"`), the same split `setup.ts`'s baseline-phase refusal
  already made; `no_tests_executed` stays for a mutant run whose output
  states an explicit zero. A consumer matching the mutant phase's
  `reason`/`mutation_probe.reason` on `no_tests_executed` now also sees
  `zero_tests_ambiguous` for an unreadable phpunit mutant run and has to
  accept both. This closes item (c) of tracker 3a0c5242, left open when
  the baseline-phase split first shipped. `test/probe-refusal-contract.test.ts`
  is unchanged: the mutant-phase `reason` is a plain string, not a
  `RefusalReason`, and its pin lives in `test/probe-zero-tests.test.ts`.
  The closed marker alphabet, PHPUnit 9 tally parsing, and every other
  `RefusalReason` are unchanged; `RefusalReason` itself gains no new
  member (the mutant phase's own `reason` was already a plain string,
  not a `RefusalReason`).

- README's `probe` section and `assets/skill/SKILL.md` document two
  probe traps observed while probing another package: a test runner's
  own name filter written inside the `-t` test command (vitest's and
  jest's `-t`, a regular expression) can select the wrong tests or
  none while the run still exits `0`, and a mutant that breaks the
  project's own build under `--pre` reports `pre_failed` rather than a
  verdict, a common outcome for a literal replacement of a
  type-narrowing condition.

- `init` gains an additive target status, `outdated`: a target whose
  existing bytes are byte-identical to an earlier copy of
  `assets/skill/SKILL.md` recorded in a new checked-in digest ledger
  (`assets/skill-ledger.json`: one `{ version, sha256 }` entry per
  published release, 0.1.0 included, its digest taken from the published
  package because that release has no tag, plus at most one trailing
  pending entry for the version being prepared) is now distinguished
  from `conflicted` (bytes matching no ledger entry, e.g. a local edit).
  `InitTargetResult` gains an optional `matchedVersion` naming the
  matched ledger version, present only on an `outdated` target; the
  lookup is first-match. `init` still writes nothing to either status
  without `--force` (report-only was chosen over an automatic upgrade so
  that rule keeps no exception), and `--force`'s help text names both
  statuses. The existing three statuses, their exit codes, and the other
  init safety properties (symlink refusal, containment checks, the
  re-validation on the `EEXIST` race branch, now covered by its own
  `outdated` test) are unchanged. `init` never fails because of the
  ledger: a missing, unreadable, unparsable or malformed ledger, or a
  malformed entry, degrades the affected target to `conflicted` and
  names the cause in `warnings`, which the text format now prints for
  `init` as it does for the other commands. Ledger maintenance is a
  convention with mechanical support: a change that edits the asset
  appends the pending entry in the same change and replaces it if the
  asset changes again before the release, released entries are
  immutable, and the release relabels the pending entry to the shipped
  version; tests pin the current asset's digest as the ledger's LAST
  entry and strictly ascending versions with differing adjacent
  digests; a release that does not touch the asset leaves the ledger
  untouched. Anchored by a real
  case observed in a consuming workspace after the 0.7.0 release: `init`
  reported `conflicted` for a target that was in fact byte-identical to
  the 0.4.0 asset, with no way to tell that apart from a local edit
  short of a manual byte comparison against every release tag.

## [0.7.0] - 2026-09-20

- `probe`'s phpunit zero-tests reading gains a dedicated, additive
  `RefusalReason`: a baseline whose `phpunitZeroTestsVerdict` reads
  `"ambiguous"` (a mid-suite `exit()`/`die()` with no result report at
  all, or a tally that needs a version banner the output does not carry)
  now refuses `reason: "zero_tests_ambiguous"` instead of the existing
  `no_tests_executed`, which keeps its original meaning: an explicit
  `No tests executed!` line, or a tally whose derived executed count is
  zero without depending on an absent version. `zero-tests.ts`'s
  `ZeroTestsEvidence` gained the `ambiguous` field (`true`/`false`,
  present only on the phpunit branch) that lets `setup.ts` pick the
  right reason; `REFUSAL_RESULT_SHAPE` carries the new reason with the
  same `{ mutant: true, mutationProbe: true }` shape every other
  baseline-phase refusal has, so it needs no change to `index.ts`'s
  mechanical envelope mapping. Splitting the two `"ambiguous"` causes
  (an unreadable result vs. a missing version banner) from each other is
  still out of scope; both map to this one reason. `verify`'s own
  envelope summary for a phpunit check whose real tally cannot be
  derived at all (a suppressed-report `--no-results` run chief among
  them) now also carries `Summary.attempted`: the last `N / M (P%)`
  progress-counter row's own `N`, documented as tests PHPUnit reached,
  never tests that passed, and pinned against the real
  `phpunit-no-results-green.txt`/`phpunit-no-results-red.txt` captures
  (both report `attempted: 2`). The progress-counter pattern itself is
  now anchored to the whole line, not merely to its end
  (`^[.FEWIRSDN]*[ \t]*(\d+) \/ (\d+) \([ \t]*\d+%\)[ \t]*$` in place of a bare
  `\b\d+ \/ \d+ \(\s*\d+%\)\s*$`): a line that merely ENDS in the
  `N / M (P%)` shape (a failure message or fatal-error line reporting
  some unrelated fraction) no longer counts as PHPUnit's own completion
  evidence, a documented limit this closes. The marker prefix is a closed
  alphabet, `.FEWIRSDN`; measured in this suite's captures are `.`, `F`
  and `W` under PHPUnit 9.6.36 and 11.5.56, `E`, `I`, `R` and `S` under
  9.6.36, and `D` and `N` under 11.5.56
  (`phpunit-warnings-deprecations-notices-executed.txt`'s own
  `WDN ... 3 / 3 (100%)` row). Two earlier revisions of this same
  unreleased change were measured and dropped: the seven-character
  alphabet without `D`/`N` failed to match that real row (a baseline cut
  off after it read `"ambiguous"` where the pre-anchoring pattern read
  `"not_zero"`, a probe refusal, and a `--no-results` run lost its
  `Summary.attempted`); an open letter class matched it but also matched
  a line of one ordinary word plus the counter (`Aborted 5 / 9 ( 55%)`),
  turning a report-less output from `"ambiguous"` into `"not_zero"` and
  letting such a line override `Summary.attempted`. The closed alphabet
  fails in the safe direction (an unknown marker means a refusal, not a
  false pass) and cannot go stale unnoticed: a new directory-derived
  positive control asserts every counter-shaped line across every
  captured phpunit fixture is matched by this pattern (empty allowlist
  today, with its own mechanism test proving that allowlist cannot be
  silently neutralised), and negative cases pin that a single-word line
  ending in the counter shape is neither completion evidence nor an
  `attempted` source. Separately, the horizontal padding
  around the counter (`\s*` in the first anchored version) is now
  `[ \t]*`: `\s` also matches a newline, which under this pattern's `m`
  flag let a match starting on a marker line swallow the line break and
  read that marker line plus the counter line below it as one combined
  row, contradicting the "whole line" anchoring this change describes;
  pinned by asserting the matched TEXT stays confined to the counter's
  own line, since a bare boolean check cannot tell a same-line match
  from a two-line one when the counter line alone, with no leading
  markers, is already a valid match by itself. New tests also pin the
  previously redundant `ERRORS!`/`WARNINGS!`/`TALLY_LINE` conjuncts of
  `phpunitResultUnreadable` (each isolated from the other three and from
  any completion evidence, so mutating any one of them to `true` alone
  now fails a test, joining the pre-existing `FAILURES!` pin), the
  `, Memory: ` half of `TIME_MEMORY_LINE` (a time-only line, with no
  `Memory:`, still reads `"ambiguous"`), a directory-derived reverse
  disjointness assertion (`phpunitDetector.matches()` is false for every
  non-`phpunit-*` fixture under `test/fixtures/captured/`, the
  non-phpunit set itself now derived from the same exhaustiveness-tested
  fixture list the forward disjointness pins already use), and
  `Summary.attempted`'s own presence/absence boundary: present for a
  suppressed-report run whose progress row carries the `D`/`N` markers
  (a synthetic composition of two real captures' own shapes, since no
  `--no-results` run against a deprecation/notice-raising suite was
  captured), and explicitly ABSENT -- not merely `undefined` -- for a
  suppressed-report run with no progress counter in it at all. The
  README's refusal-reason-shape table now scopes its phpunit
  `no_tests_executed` clause to the baseline-phase refusal alone and
  points to the paragraph documenting why a mutant-phase `"ambiguous"`
  phpunit reading still reports that same string rather than
  `zero_tests_ambiguous` (deliberate, not a gap: splitting the mutant
  phase the same way baseline was split here is still out of scope),
  now pinned by its own test. No existing capture changed; no PHPUnit 9
  tally-parsing semantics changed (tracker
  ad5b34d7-be9b-497e-a9a7-91519837b7b5).

- `verify` now reports a requested check with no matching `package.json`
  script and no `-x` override as `status: "skipped", reason: "no_script"`
  and returns an overall non-pass, instead of silently accepting a partial
  verification run. Use `-x name=command` to supply an intentional command
  (tracker 8d8848a9-dc81-4f25-8604-8123f8764d16).

- `probe`'s `-p/--patch` mutant now accepts a unified diff whose applied
  result deletes the whole target file, instead of the dry run throwing
  once `git apply` removed the scratch copy: `computePatch` treats the
  file's absence as content `""` (`mutant.line` `1`, `mutant.before` the
  original first line, `mutant.after` `""`), and reports it via a new
  `mutant.deleted: true` field, present only for this shape. The real
  apply removes the target file for real in both isolation modes; the
  restore recreates it byte-identically from the same backup and hash
  verification every other mutant already uses (now also recreating the
  target's own parent directory first when the deletion removed it too --
  git does not track an empty directory, so deleting the last tracked
  file in one removes the directory along with it, which the prior
  `copyFileSync`-only restore could not write back into), so
  `mutation_probe.restored_verified` is `true` the same way, and the run
  classifies `killed`/`survived` like any other patch mutant, under
  `--plan` as well as on its own. The restore now also preserves the
  permission bits of the target and of every directory it had to
  recreate, up the whole chain the deletion pruned and bounded by the
  repository (or worktree) root: both `mkdirSync` and, on Darwin,
  `copyFileSync` onto an already-existing destination would otherwise
  leave the process's default mode instead. A directory the restore did
  NOT recreate is never chmod-ed, so a target under a directory this
  process may write in but does not own (`/tmp`, `$TMPDIR`, a
  foreign-owned mount) probes normally, and a mode that cannot be
  written back is reported as a warning naming the path and both modes
  rather than as a failed restore. A marker left behind by a SIGKILL
  between the real deletion and the marker's own removal -- the target
  genuinely absent, `marker.mutatedHash` the deletion sentinel -- is now
  auto-recovered by the next invocation the same way an ordinary
  mutated-content marker already was, instead of refusing
  `stale_probe_marker` with no mention that the target is missing, and
  `doctor` now reports that same marker shape as recoverable instead of
  telling an operator to delete it. `doctor`'s unrecoverable-marker
  detail now names each marker's backup path beside the marker file, so
  the only remaining copy of a missing target's content is never thrown
  away along with the marker.
  `mutation_probe.mutant`/`verified_applied_via` now both end on
  `(whole file deleted)` for this shape (tracker
  8e203884-31f2-4fb8-bf8f-bab7208fa696).
- `doctor`'s `python-bytecode-cache` check is pinned for a partially
  spent aggregate deadline (a target already in flight when the
  deadline is crossed still resolves through `python3`, and only a
  later target in the same run falls back) and for a detail carrying
  both the "did not resolve" and the "deadline already spent" fallback
  clauses at once, joined by `"; "` (tracker 0c1b257c). A mechanical
  guard (`test/doctor-fallback-wording.test.ts`) now fails when the
  `--target` help text (`src/cli.ts`), `assets/skill/SKILL.md`, the
  README's `doctor` section, or the `DoctorOptions` docblock stops
  naming all three fallback reasons (`python3` absent from `PATH`,
  `python3` resolving nothing, or the deadline already spent); the
  README and the docblock are aligned to the same three-reason wording
  the CLI help text and the skill already used. Each of the four
  surfaces names those three reasons in its own fallback-reasons
  parenthetical, which the guard matches against rather than against
  the whole surrounding section; the parenthetical is located by the
  clause that introduces it ("does not answer"), and a surface where
  that clause is missing, or occurs more than once, fails the guard
  instead of being resolved by position. The check's own deadline-spent
  branch is no longer reachable by accident in the tests that are about
  another branch: every `--target` case whose assertion needs the
  `python3` resolution to have happened pins a generous aggregate
  deadline and asserts the deadline clause is absent, so a deadline
  spent by unrelated pre-loop overhead fails by name.

## [0.6.0] - 2026-09-16

- `probe` isolates a Python target's `--pre`/test-command runs from
  CPython's own bytecode cache (tracker 5bf3da5c). CPython trusts a
  `__pycache__/*.pyc` whenever its header's stored `(mtime, size)`
  matches the source file's own, without ever comparing content; `probe`
  writes both a mutant's apply and its restore with a fresh timestamp
  (restore is a plain `fs.copyFileSync`, which does not preserve the
  source's mtime -- confirmed directly by copying a file with a
  synthetic old mtime and reading the copy's own mtime back, not
  inferred), and CPython's stored mtime is whole seconds, so an apply,
  its test run, and a restore landing inside the same wall-clock second
  (the ordinary case for a fast suite) can leave a same-length mutant's
  replacement content behind an unchanged `(mtime, size)` pair.
  Reproduced both directions on the unpatched build first (`python3
  3.9.6`, a `'?'` -> `'x'` same-length mutant, pyc header read: magic,
  flags, mtime, size), then closed by giving every `--pre`/test-command
  invocation of a run with a `.py` target its own fresh,
  previously-unused `PYTHONPYCACHEPREFIX` directory (never reused
  between the baseline and a mutant's own run), set automatically with
  nothing for the caller to pass. Cache-entry invalidation after apply
  and after restore was rejected: it would need enumerating every cache
  entry a change could affect (package-relative caches, a `sys.path`
  this process does not control) and staying correct as CPython's own
  cache layout evolves, where isolating the location sidesteps the
  enumeration question entirely. An unconditional exit-2 refusal for any
  Python target was rejected too: isolation actually guarantees
  correctness in the ordinary case, so refusing unconditionally would
  trade a working fix for a weaker one. `exit 2`/`reason:
  "pycache_isolation_failed"` is still the fallback for the one genuine
  failure the isolation setup itself has (its directory could not be
  created), the one new named reason this adds to the refusal contract;
  the JSON envelope's field set, the default isolation mode, and every
  other exit code are unchanged. A caller's own `--env
  PYTHONPYCACHEPREFIX=...` is honoured: this run's own isolation is
  skipped instead of silently overridden, with a `warnings` entry naming
  the hazard and the caller's value, so the envelope's `test.env` never
  misreports what the child actually saw. Every run with a Python target
  also gets one `warnings` entry naming the injected variable up front,
  so a test suite that itself asserts on cache placement and fails its
  baseline as a result is diagnosable from the envelope alone. `doctor
  --target <path>` reports a new `python-bytecode-cache` check, always
  informational (`ok: true`): when `python3` is on `PATH` it resolves
  each target's real cache path via `importlib.util.cache_from_source`
  (accurate on a host whose `python3` redirects `sys.pycache_prefix`
  elsewhere, such as macOS's own system `python3`), and falls back to a
  co-located `__pycache__` guess, named as a fallback in its own detail,
  when `python3` is absent, when `python3` resolves no path for one
  target, or when the targets' turn comes after `doctor`'s aggregate
  spawn deadline is spent: the resolution is one `python3` spawn per
  target, so it is bound by the same aggregate deadline the `--version`
  captures are (an unbounded `--target` list can no longer multiply the
  per-target timeout past it), and the detail names which targets fell
  back and for which of the three reasons. `doctor --target` accumulates
  across occurrences, so it is repeatable as well as comma-separated, as
  it is documented to be; it previously kept only the last occurrence's
  value. `-i inplace`'s post-restore rebuild
  (`--pre` re-run after the last mutant) is isolated the same way every
  other invocation of a Python-target run is. Two new
  regression tests (`test/probe-pycache.test.ts`) reproduce both
  directions against the real fix through `probe()` itself and are
  skipped, visibly, where no `python3` is on PATH.

- Fixed the `phpunit` detector's entry loop misfilling `failures[].file`,
  `line`, and `message` on live-captured PHPUnit 9.6 shapes (tracker
  ed353582). The blank-line test and the `file:line` locator match now both
  run against the raw (untrimmed) line, and the locator regex requires a
  non-whitespace first character: a diff message's blank context row (a
  single space, never a zero-length line) is no longer read as blank, and an
  indented diff row such as ` port:12` is never mistaken for the locator.
  Only the first (innermost, throw-site) frame of a multi-frame trace becomes
  `file`/`line`; frames printed consecutively after it (no blank line, no
  other text in between) are consumed and dropped rather than folded into
  `message`, while a locator-shaped line that is not consecutive with the
  captured frame, such as a chained exception's own `Caused by` locator,
  stays in `message` as text. The `precededByBlank` flag resets after every
  ordinary message line, so a message line ending in `word:digits` is never
  mistaken for the locator because of an earlier, non-adjacent blank line.
  Six new real captures pin these shapes (`phpunit-diff-indented-locator.txt`,
  `phpunit-nested-throw-frames.txt`, `phpunit-message-reset.txt`,
  `phpunit-indented-message-line.txt`, `phpunit-raw-blank-check.txt`,
  `phpunit-chained-exception.txt`), plus two synthetic tests for the
  consecutive-frame gate's resets; the existing
  `phpunit-error-message-with-port.txt` fixture's pinned
  `file`/`line`/`message` are unchanged.

- The `phpunit` detector parses PHPUnit 11's own output shapes alongside the
  PHPUnit 9.6 shapes it was first captured against (tracker 3a0c5242).
  `There was 1 PHPUnit error:` -- PHPUnit 11's defect-section kind for a
  suite-level failure such as an invalid `@dataProvider`, distinct from an
  ordinary `error` section on a test that ran and threw -- is collected into
  `failures` alongside `error`/`failure`, matching that PHPUnit's own tally
  counts it under `Errors:`. `TALLY_LINE`/`NAMED_COUNT` accept a two-word
  `PHPUnit <Name>: N` tally token (`PHPUnit Deprecations`, `PHPUnit
  Warnings`, `PHPUnit Notices`); that token and the plain single-word
  `Deprecations`/`Notices` tokens are read and left unassigned to any tally
  category, since such a count is raised inside a test that genuinely ran
  (captured real: `phpunit-two-word-deprecation-tally.txt`'s `Tests: 2,
  Assertions: 2, PHPUnit Deprecations: 1.`, where both tests ran and
  passed). PHPUnit's version banner is one pattern with the major version
  captured from it, prerelease tails included (`PHPUnit 11.0.0-RC1`,
  `PHPUnit 12.0.0-alpha.1`), and it selects this detector only as a whole
  line of its own: neither an indented nor an otherwise-prefixed copy
  (`[ci] PHPUnit 11.5.56 by ...`) nor the bare credit line without the
  version prefix does.

- A plain `Warnings: N` tally token is read against the PHPUnit major
  version the output states about itself (tracker 3a0c5242). PHPUnit 9
  counts a synthetic per-class "no tests found" warning there, which never
  ran a body; PHPUnit 10 and up count N tests that DID run and raised a
  PHP-level warning, so for major 10 and up the token is treated the way
  `Risky` already is (`executed: true`, `reportsAs: "passed"`). Captured
  real, PHPUnit 11.5.56: a single `E_USER_WARNING`-raising test, `Tests: 1,
  Assertions: 1, Warnings: 1.`, exit `0`
  (`phpunit-warning-test-executed.txt`), and a three-test run additionally
  raising a deprecation and a notice, `Tests: 3, Assertions: 3, Warnings: 1,
  Deprecations: 1, Notices: 1.`, all three passing
  (`phpunit-warnings-deprecations-notices-executed.txt`). Major 9 and below,
  and any output with no banner to read, take the PHPUnit 9 reading as the
  fail-safe default, under which every PHPUnit 9 capture in this suite
  derives a byte-identical summary either way.
  The rows that change by major version are a table of their own, from which
  the version-aware reading, the ambiguity check below and the moved-count
  warning below are all derived, so a future version-dependent category
  joins all three by adding one row. A check whose tally reports a nonzero
  count in such a row under a version that reads it as executed carries a
  `phpunit_warnings:` detector warning naming that count with PHPUnit's own
  token (`Warnings: 1`), since the version-aware reading folds those tests
  into `summary.passed` and leaves `summary.warnings` at `0`;
  `Summary.warnings`'s own docblock records that version dependence, so
  `warnings: 0` is not misread as "the tool reported no warning".

- The `phpunit` zero-tests reading is three-valued
  (`phpunitZeroTestsVerdict`: `"zero"`, `"not_zero"`, `"ambiguous"`), so
  neither `verify` nor `probe` asserts a zero-tests verdict an output does
  not state (tracker 3a0c5242). `"zero"` is taken only from something
  PHPUnit itself stated: its own `No tests executed!` line, or a tally whose
  executed count derives to zero without depending on a version the output
  does not state. `"ambiguous"` covers the two cases where the question
  cannot be answered from the output: a tally carrying a version-dependent
  count with no version banner in the output to read it against (`exec.ts`
  keeps a bounded tail and drops lines off the FRONT, so a long run can lose
  PHPUnit's first line while keeping its last: `Tests: 15, Assertions: 15,
  Warnings: 15.` executed nothing read as a 9 and ran and passed all 15 read
  as a 10+), and an output carrying PHPUnit's banner but no result report at
  all. Where two candidate readings of a version-dependent count agree, the
  verdict is that agreed value: the count is unreadable, the zero-tests
  question is not. `verify` claims `no_tests_executed:` only for `"zero"`
  and emits a distinct `zero_tests_ambiguous:` warning for `"ambiguous"`,
  each carrying the reading's own reason (for the missing-version case: the
  unreadable count, both readings' executed totals, and which of the two the
  summary beside it carries); the check's `status` is untouched either way
  (`pass` stays `pass`). `probe` collapses the same reading the other way
  and refuses on anything but `"not_zero"`, since it cannot warn and carry
  on the way `verify` can: scoring such a run would compare a mutant whose
  executed count cannot be read against the baseline as if it had run and
  passed, and report `survived`. That refusal reports the `no_tests_executed`
  reason, which overstates what is known for either ambiguous case; the
  overstatement is an accepted limit of this release, with a dedicated
  refusal reason left to a follow-up, since `RefusalReason` is part of
  `probe`'s published result contract.

- An `exit()`/`die()` call inside test code kills the PHP process before
  PHPUnit prints any result report, and that shape is read as an UNREADABLE
  result rather than as zero tests executed (tracker 3a0c5242).
  `phpunitDetector.matches()` recognizes PHPUnit's own version banner, so
  the shape reaches this detector instead of the `generic` fallback, and
  `phpunitZeroTestsVerdict` reports `"ambiguous"` for it: nothing in such an
  output says how many tests ran, and the captured fixtures' own single
  progress dot is one test that ran and passed before the kill. Captured
  real on both majors, exit `0`: `phpunit-exit-mid-suite.txt` (PHPUnit
  11.5.56) and `phpunit-exit-mid-suite-9.txt` (9.6.36), each a three-test
  class whose second test's body is `exit(0)`. The reading requires
  PHPUnit's progress counter (`N / M (P%)`) and its post-run `Time: <t>,
  Memory: <m>` line to be absent as well, which is what keeps a COMPLETED
  run whose result report is merely suppressed out of it: PHPUnit 10 and up
  accept `--no-results`, and a green two-test suite run that way prints
  banner, counter and `Time:` line, exit `0`
  (`phpunit-no-results-green.txt`), while the same flag on a red suite
  prints the identical counter with `.F` progress characters, exit `1`
  (`phpunit-no-results-red.txt`) -- so the counter is read as evidence of
  completion and never as a count. PHPUnit 9.6.36 rejects `--no-results`
  (`Unknown option`, exit `1`), so the suppressed-report shape is a 10+
  shape only. A suppressed-report run whose `--filter` matches nothing
  (`phpunit-no-results-filter-miss.txt`, exit `0`) and a `--list-tests`
  listing (`phpunit-list-tests.txt`, exit `0`) carry no completion evidence
  either and are reported as unreadable too, the second as documented
  over-caution. Three limits: the counter pattern is anchored at the end of
  a line only, so any line merely ending in the `N / M (P%)` shape (a
  completed progress row, but also a failure message shaped that way) is
  read as completion evidence and the reading falls silent (`"not_zero"`),
  a tightening to progress rows being unpinned either way; a banner-only
  output (`phpunit --version`) selects the detector and reads `"ambiguous"`,
  and with two banners the first wins the version read; and a suite large
  enough to push
  the banner itself out of `exec.ts`'s kept tail (60 lines / 6000 chars)
  before the kill falls to `generic`, where only `probe`'s byte-identical
  generic fallback can catch a MUTANT that changes such a run's shape, never
  a baseline that already had it.

- `verify` pushes a `no_tests_executed:` detector warning onto any `phpunit`
  check whose own status is `pass` while PHPUnit's output states that it
  executed no test (an empty or filtered suite, an all-skipped run, or a
  PHPUnit 9 warnings-only run such as `Tests: 1, Assertions: 0, Warnings:
  1.`), reusing `phpunitZeroTestsVerdict` rather than re-deriving the tally
  (tracker 3a0c5242, AC of PR #227's residual (a)). The check's own `status`
  is unchanged -- `pass` stays `pass`, the status is the verdict and the
  warning is the signal -- and the wording names that status rather than an
  exit code, since `--pass-regex` can decide `pass` on a non-zero exit. The
  warning carries the reading's own reason clause, so its text says which of
  the two origins the zero came from instead of naming a tally line that the
  explicit-statement case does not have. Only a `phpunit`-selected check
  gets it: another detector's selection never does, however its own output
  reads.

## [0.5.0] - 2026-09-15

- The npm tarball now ships a `LICENSE` file matching the repo root LICENSE
  (MIT), asserted by the monorepo's `lint-package-licenses` CI job.

- Fixed inline-code run-togethers in README.md (a code span glued to an
  adjacent word with no space) and added a test that scans the file for
  the class, span-aware across fenced blocks and soft-wrapped spans, so a
  future reflow cannot reintroduce it unnoticed.

- The link-chain parity tests now pin three shapes the 0.4.0 chain-walk fix
  was verified against by hand but no test named: a repository checked out
  under a symlinked parent with the hop target spelled through it, a hop
  target with a trailing slash, and a middle hop spelled absolutely through
  a `..`; a new literal-length cap oracle (a 40-link chain) also fails if
  `MAX_LINK_SOURCE_HOPS` is ever lowered below it, independent of the
  constant's own value. Each shape now also asserts its own physical
  placement (not only the shared refusal envelope), and a dedicated case
  pins root canonicalisation itself: an in-root link reached only through
  a symlinked repository ancestor.

- The skill saves named mutation probes as run-local executable plans before
  execution, with separate per-attempt evidence and explicit plan revision
  identity. Single-mutant plans use the existing `--plan` interface; the CLI
  schema and verdict semantics are unchanged.

- Envelope coverage now uses a small, deterministic 1,111-record fixture for
  the depth-only fallback's root-breadth decision instead of constructing an
  unnecessary 111,111-record tree, so parallel suite load cannot change that
  test's resource profile. `--require-baseline-evidence` remains
  deliberately flagless for compatibility; its documentation now gives
  `(?:^|\n)` as the explicit line-start workaround where per-line matching
  is needed, without changing its gate or verdict semantics.

## [0.4.0] - 2026-09-13

- A `--plan` or defaults-file `link` value that is an in-repo symlink
  chain to an out-of-root target now answers `file_outside_root`
  identically whether the far end exists or not, at EVERY chain length
  (tracker task `709622ab`). The chain walk behind that refusal
  (`resolveLinkSourceTarget`) followed its cap's worth of links but
  never decided where the last one landed, so a chain of exactly the
  cap's length came back unresolved while both its neighbours resolved;
  the caller then skipped such a link to the later, deferred containment
  check, which judged it on a fallback spelling (the link's own in-root
  path for a dangling chain, the real out-of-root target for an existing
  one) and reported `link_source_not_found` for the one and
  `file_outside_root` for the other. The 0.3.0 entry below claims the
  chain is followed "up to 32 hops"; that held up to 31. The walk now
  decides the far end of the last link it follows, the cap is raised
  from 32 to 64 links (above every OS's own lookup limit: macOS
  resolves at most 32 links in one lookup, Linux 40, Windows 63 reparse
  points, so the walk's own decision, not the OS's, is what answers for
  any chain the OS can still follow), and the caller fails closed: a
  chain the walk cannot place is refused outright as
  `file_outside_root` naming only the in-root value, without the
  existence check being consulted at all, never skipped to the later
  checks. An
  operator's own `--link` is unchanged: it is judged on where it sits,
  and its target keeps the link policy's sibling latitude at every
  length. The same walk now places every hop physically rather than
  lexically, through one resolver (`resolvePhysicalLocation`) with one
  rule: a `..` is only ever applied to a prefix that resolved
  physically. A target that climbs with `..` through a symlinked
  component (`oracle -> sub/../name`, `sub` itself a link to a directory
  outside the root) was collapsed by `path.resolve` to the in-root
  `<root>/name` before the filesystem was consulted, so the link read as
  contained, was existence-checked on its real chain (disclosing
  directory, file, or nothing at the far end) and, for a directory,
  linked through into the isolation copy where the test command wrote
  through it outside the root; the same shape spelled absolutely
  (`oracle -> <root>/sub/../name`) was handed back verbatim and
  collapsed the same way by the JavaScript `fs.realpathSync` at the
  chain's end; and a `..` after a component the filesystem could not
  resolve (`oracle -> dang/../x`, `dang` a dangling link to an
  out-of-root path) was re-joined lexically onto the deepest existing
  prefix, so the answer differed by whether that out-of-root path
  existed. Every such chain is now judged where the OS takes it, or
  refused when it cannot be placed, with the same uniform
  `file_outside_root` wording naming only the in-root value; a chain
  longer than the cap, or a cycle, receives that same refusal rather
  than the OS's `ELOOP` errno, since the existence check is no longer
  consulted for a chain the walk could not place. Nothing on a
  readlink-derived path goes through `path.resolve`, `path.join` or
  `fs.realpathSync` any more. The worktree sync's own escape warning
  for a copied untracked symlink resolves through the same walk and,
  for a link it cannot place, now says so instead of judging a lexical
  stand-in as contained. The suite now runs an existing/missing parity
  check over chain lengths 1, 2, 3, 32, 63, 64 and 65 in all three
  lanes; the `sub/../name` shape, relative and absolute, with a
  directory, a file and nothing at the far end in the repository-content
  lanes, asserting that no link is created and the test command never
  runs; the `dang/../x` shape once with and once without the named
  out-of-root path, asserting the identical envelope; and the resolver's
  own rule on a dangling, an unsearchable and a file component before a
  `..`.

- `probe`/`--plan` with `--pre` and `-i inplace` (the default) now
  re-run `--pre` once more after the last mutant is restored, so a
  command run after the probe returns never exercises a mutant's
  build output; a `warnings` entry says whether that rebuild
  succeeded. No-op under `-i worktree`, whose `--pre` never touched
  the original tree's build output in the first place. The stale-build
  clause is now also named on a plan's `target_not_restored` warning
  (previously only on `restore_failed`); the rebuild itself is now
  skipped both when no mutant this run applied ever reached the tree
  (`mutant_not_applicable`, `git_apply_timeout`, an aborted real `git
  apply`) and when the run's own signal was already aborted, and its
  own log path is folded into the result's other reported log paths.
  A run interrupted by SIGINT/SIGTERM restores the target but does not
  get this extra rebuild, documented in the README and the package
  skill. A library caller (`exitOnSignal: false`) that reaches this
  skipped-rebuild path with a mutant already applied and the target
  confirmed restored now leaves one `warnings` entry naming the same
  stale-build risk instead of staying silent; the CLI's own signal
  handler still exits the process before this step is ever reached, so
  it is unaffected. The one-time success notice states only what was
  observed ("--pre was re-run after the last mutant was restored and
  exited 0"), not the inferred claim that the build output matches the
  restored source, since a `--pre` that no-ops against a cache also
  exits 0. Known residual, no code change: the rebuild also runs once,
  harmlessly, on the mutant-phase `apply_hash_mismatch` outcome
  (Refs: 813d9d34-b0a4-4a8e-a1a0-3a06d1b0a9e2).
- Worktree isolation now keeps the live repository's Git administrative
  and common directories (also for linked worktrees) and the copy's own
  `.git` metadata out of every link source, including explicit `--link`.
  Targets that contain a protected metadata directory are refused too,
  using symmetric filesystem overlap, so linking the main checkout from
  a linked worktree cannot expose its `.git` indirectly.
  Untracked symlinks are rechecked after the complete
  sync so every escaping hop is warned; dangling `.git` entries remain
  nested-repository boundaries even for individually listed descendants;
  and relative `--log-dir` values resolve once
  from the invocation cwd for single probes and plans
  (Refs: 7bf4b5b7-43ce-4624-928a-1c33041e74ad).
- `--link` now follows the same location-based containment rule as
  auto-discovered links: an in-repository `node_modules` symlink may point
  at a sibling checkout's install, while repository-content link entries stay
  target-strict. Link-source merging now deduplicates canonical destinations
  and retains first-source provenance, including case-variant aliases
  introduced by ancestor symlink targets
  (Refs: 69b381f1-0855-40b3-8a52-01542647d676).
- Containment coverage now measures a constructed `FOO`/`foo` fixture on
  the volume under test and pins the injected case-folding branch separately,
  including the original miscased text reported by an isolation-escape match
  (Refs: a3e61ce1-af36-4f10-bea7-6cc0a20c34fb).

## [0.3.0] - 2026-09-12

Upgrade notes: a `probe` run under a non-default `--expect` now reports
the mutant's actual, measured outcome in `result`/`status`
(`killed`/`survived`) instead of whether that outcome matched
`--expect`; read `mutation_probe.expectation` (`"met"`/`"violated"`) for
the match a script previously read off `status` (a `killed` under
`--expect pass` used to mean the expectation was violated, not that the
mutant was actually killed). Separately, a `--link` value, a `--plan`
file's own `link` entry, or the repository defaults file's `link` entry
whose resolved source is not an existing directory is now a
`usage_error` (`link_source_not_found`) instead of being linked
silently or dropped with no warning; this also means a case-variant
spelling that used to resolve on a case-insensitive filesystem (macOS)
is refused on a case-sensitive one (Linux, and what CI runs on).

### Added

- README gains a "Mapping a probe result into an implementer report"
  section (issue #249): a table mapping `mutation_probe`'s sibling
  `mutant` record (`file`, `line` to `anchor`, `before`, `after`) and
  `mutation_probe` itself (`verified_applied_via`, `result`,
  `expectation`, `reason`, `restored_verified`) onto the eleven fields
  an orchestrator implementer's `mutation_probes` entry needs, plus
  `replayed`, with `not_applicable`/an empty string standing in for an
  absent `expectation`/`reason` and an explicit instruction never to
  invent a missing sibling record; the same mapping applies to a
  `--plan` run's `plan.results[]` entries. The package's skill
  (`assets/skill/SKILL.md`) was updated to point at it in place of its
  old four-field "copy verbatim" instruction.

- `probe` now recognizes a complete Vitest 4 `--reporter=json` summary on
  either captured stream. A JSON filter miss can report a nonzero
  `numTotalTests` entirely as `numPendingTests`, so zero execution is now
  determined by `numPassedTests + numFailedTests === 0`, not by the total.
  Parsing is deliberately strict: all five nonnegative tally fields must be
  present and reconcile, and partial, malformed, or JSON-looking log text is
  left unknown. A valid JSON summary also suppresses the generic
  byte-identical fallback. Node's `--test-name-pattern` miss remains a
  documented limit because its `tests 1`/`pass 1` summary is indistinguishable
  from a legitimate top-level assertion; `--require-baseline-evidence` is the
  remedy.

- `verify` accepts an opt-in per-check success predicate, `--pass-regex
  name=regex` (repeatable, parsed like `-x name=command`), compiled
  through the same shared `compilePassRegex` (`m` flag) `probe`'s own
  `--pass-regex`/`passWhen.regex` already use (GitHub issue #241). A
  green PHPUnit 9.6 suite can exit non-zero over deprecation notices
  alone; `verify` decided every check's status from the exit code alone,
  so a check like that reported `fail` -- with a synthetic failure entry
  and the `detector_matched_nothing` warning -- even though the phpunit
  detector had parsed a clean `OK (N tests, M assertions)`. Once a
  check's name has a `--pass-regex` entry, a match against that check's
  combined stdout+stderr decides `pass`/`fail` in place of its exit code
  (a warning names the non-zero exit when the match still won on a
  non-zero code, or the pattern when it did not match on exit 0); a
  check's `exitCode` is kept in the result as data either way. A check
  with no predicate is entirely unaffected: its exit-code verdict, and
  its envelope shape, are byte-identical to before this option existed.
  Naming a check that is neither requested (`-c`/the default list) nor
  `-x`-overridden is a usage error rather than a silent no-op. An empty
  pattern (e.g. a stray trailing `=` in `name=`) is a usage error too,
  since it would otherwise match any output unconditionally. A check a
  predicate decided `pass` reports the detector's own parsed summary,
  with no synthetic failure entry added -- but when that parse still
  shows a nonzero `summary.failed` or a nonempty `failures` list, a
  warning names the detector and the count, since the verdict stays
  `pass` (the predicate decides once configured) while the pattern may
  be too loose. Exit 126/127, a timeout, and an aborted check are never
  reclassified by a predicate, and each now warns that the predicate was
  never consulted, rather than dropping it silently. Edges said out loud
  rather than left silent: a predicate on a requested check that
  resolves to `skipped` (no script, no `-x`) adds a warning that the
  predicate was never consulted; a predicate-decided `fail` labels its
  synthetic failure entry from the pattern
  (`--pass-regex (...) did not match: ...`, warning
  `pass_regex_matched_nothing`) rather than from an exit code that was
  `0`; and the warnings carry `probe`'s own refinements, the 128+N
  signal band ("the suite may have been cut short") and the
  truncated-tail caveat, through `nonZeroPassWarning`/`truncationNote`
  helpers now shared from `src/pass-regex.ts` (a behaviour-preserving
  move out of `probe`'s setup, byte-identical text there). A repeated
  `--pass-regex` for one check is last-wins. No config-file
  (`.agent-primitives.json`) home for the predicate yet -- recorded as a
  follow-up on #241. The package's skill (`assets/skill/SKILL.md`) was
  updated to match; consumers should re-run `agent-primitives init`
  after this update to pick that up.

### Changed

- README's `probe` isolation section and "Non-JS repositories" now state
  the realpath/linked-directory limitation of `-i worktree`: a linked
  directory is shared with the source tree, and code inside it that
  locates the project by resolving a real path (PHP `__DIR__`/
  `__FILE__`, Node's `fs.realpathSync`, Python's `os.path.realpath`)
  sees the operator's real tree, so a probe whose autoloader is
  bootstrapped from a linked directory tests the unmutated code and
  reports `survived` -- a silent false negative. Names `-i inplace` and
  a repo-side test-bootstrap fix as the two ways out, with a Drupal
  `core/tests/bootstrap.php` case as the worked example (issue #243).
  `--copy <dirs>` and a survived-detection heuristic remain proposals in
  that issue, not implemented here. Measured on a real Drupal
  repository, same mutant, same test, same `--pass-regex '^OK \('`:

  | Isolation mode | PHPUnit result | Probe verdict |
  | --- | --- | --- |
  | `-i inplace` | `Tests: 11, Assertions: 17, Failures: 2` | `killed` |
  | `-i worktree` (`docroot/core` linked) | `OK (11 tests, 17 assertions)` | `survived` |

### Fixed

- The real `probe --plan` envelope sweep now measures its reduced-floor
  threshold from production envelopes, so fixture growth cannot leave a
  hand-maintained budget table claiming an obsolete bound (task `fae3dc79`).

- Worktree cleanup retries `git worktree prune` once when its own
  gone-but-present admin entry is not `locked` after the first prune.
  The retry is repository-wide, so it can also clear another concurrent
  probe's stale admin entry; locked entries retain their existing warning
  and do not spawn the retry.

- Every git command `probe` owns now passes `-c maintenance.auto=false`
  and `-c gc.auto=0`, preventing a probe's checkout, apply, diff, or
  cleanup command from starting background git maintenance in the
  repository or its scratch worktree (task `04fbf9ca`).

- `probe` now refuses, before any isolation decision is made (so for
  `-i inplace` as much as for the `-i worktree` default -- it is one
  option-shape check ahead of both), a `--link` value, a `--plan` file's
  own `link` entry, or the repo defaults file's `link` entry whose
  resolved source is not an existing directory (a plain file counts
  too): `status: "usage_error"`, `reason: "link_source_not_found"`,
  exit `2`, naming the value as given, the absolute path it resolved to,
  which base it was resolved against (`--link` against the invocation
  cwd, the other two against the repository root), and a remedy naming
  what to do about the source itself -- create it when nothing is
  there, point the entry at a directory when a plain file sits there
  instead, or check its permissions when the source could not even be
  stat'ed -- followed by dropping the entry (from `--link` itself, or
  from the file naming it). A link whose resolved path lies OUTSIDE the
  containment root skips this existence check entirely and is refused
  by the existing `file_outside_root` check instead, the same as an
  out-of-root link that exists: existence is never checked for a value
  whose resolved path lies outside the root, so a missing, a plain-file,
  and a directory out-of-root value all get the one uniform refusal
  rather than the existence check leaking which of the three sits there
  for a path outside the repository -- a repository shipping a
  defaults-file `link` for a not-yet-installed directory now refuses
  every probe until that directory exists, so long as the value resolves
  inside the repository. This applies identically to an IN-repo path
  that is itself a SYMLINK to somewhere outside the root, the whole
  chain of symlinks followed (up to 32 hops, each hop's own relative
  target resolved against its own directory) rather than only the
  first: a dangling out-of-root chain and an existing one both get the
  one `file_outside_root` refusal rather than the existence check
  disclosing which of the two it is (containment finding, closed in the
  same change as the ordering fix above; narrowed twice more since --
  `resolveDeepestExisting`'s own fallback, when a symlink's target does
  not fully resolve, otherwise reports the symlink's own in-root path
  rather than where it points, which read as `link_source_not_found`
  for a dangling target and `file_outside_root` for an existing one; and
  the same gap one hop further down a chain, where only the FIRST hop's
  own target was ever resolved this way, silently reporting an in-root
  path for a chain that in fact ends outside the repository). A chain
  that does not resolve within the hop cap (a genuine symlink cycle, or
  something functionally equivalent) is refused without ever running
  the containment check on it at all -- `linkSourceMissingMessage`
  reports it instead, through the same errno branch a real cyclic
  `ELOOP` from `fs.statSync` already lands on. `--allow-outside`
  disables that later containment check outright, so for `-i inplace`
  (the only isolation mode it is accepted for; `-i worktree` combined
  with it is its own usage error, below) an out-of-root value has
  nothing else downstream to catch it and is checked for existence here
  instead: `--allow-outside -i inplace --link /outside/missing` is
  `link_source_not_found`, not silently accepted. This now applies
  identically whether the out-of-root value is named directly or
  reached through an in-repo symlink: with `--allow-outside` in play, a
  symlink source is stat'ed and reported the same way a directly-named
  out-of-root value already is, rather than always refused
  `file_outside_root` outright regardless of the flag -- an earlier
  version of this fix refused the symlink case unconditionally, which
  both disclosed less than intended under `--allow-outside -i inplace`
  (an existing out-of-root symlink target used to be usable there,
  named directly; now it is again) and reported the wrong reason under
  `--allow-outside -i worktree` (`file_outside_root` instead of the
  `worktree_allow_outside_unsupported` refusal below, which must win
  there regardless of any link). It used to be linked anyway --
  silently dropped, or, for a repository-content source, linked as a
  dangling symlink -- with no warning at all, so an operator's typo in
  a `--link` value, or a stale entry in a `.agent-primitives.json`/
  `--plan` file, never surfaced (this also means a case-variant
  `--link`/`link` value that used to resolve on a case-insensitive
  filesystem, macOS's default, is a `usage_error` on a case-sensitive
  one, Linux's default and what CI runs on, since the variant genuinely
  does not exist there). Unaffected: an auto-discovered candidate
  (`node_modules`, a composer `vendor-dir`/`bin-dir`) keeps its own
  documented skip-when-absent behaviour, since a value nobody explicitly
  named is not a usage error (GitHub issue #242).

- `linkSourceMissingMessage`'s errno branch (the `link_source_not_found`
  refusal above, for a source that could not even be stat'ed) now tells
  `EACCES`/`EPERM` apart from every other errno, `ELOOP` (a symlink
  cycle) included: only the permission pair is still told to "check its
  permissions", since that is the one shape a permission grant could
  actually fix; everything else, `ELOOP` foremost, is told to "check
  what the path resolves to" instead, which is what a symlink cycle
  actually calls for (GitHub issue #242).

- `probe`'s `result`/`status` (and a `--plan` mutant's own `status`) now
  always report the mutant's actual, measured outcome -- `killed` when
  the test command failed with the mutant applied, `survived` when it
  passed -- independent of `--expect` (task `aef31231`). They used to
  report whether that outcome MATCHED `--expect` instead, so a mutant
  declared `--expect pass` that genuinely survived (the routine,
  expected case) came back `killed`, and a reader who did not already
  know `--expect` misread it as caught. A new field,
  `mutation_probe.expectation` (`"met"`/`"violated"`), carries that
  match separately, present only alongside a real `killed`/`survived`
  verdict. `--expect` still decides the exit code exactly as before (`0`
  for a met expectation, `1` for a violated one) -- unchanged for a
  caller not passing `--expect`, since `expectation` and the old,
  now-corrected `status` always agree under the default `--expect
  fail`. README and the package's skill updated to describe
  `killed`/`survived`/`expectation` under this contract. A `--plan`
  run's own `summary` gained `met`/`violated` counts alongside the
  existing `killed`/`survived`/`inconclusive`/`not_run` ones, so a
  plan-level `status: "survived"` (driven by `violated`, not by raw
  `survived`, once any mutant carries `--expect pass`) is explained by
  a number in the same envelope instead of only by re-deriving it from
  `results[].mutation_probe.expectation`.
- Closed a CI flake in `probe-worktree.test.ts`'s ".git tree unchanged"
  refusal test (CI run 34447150672): the three fixture initialisers now
  disable `maintenance.auto`/`gc.auto` so this class of background
  maintenance should not start during those tests, the `.git` snapshot
  comparison now names every added/removed/changed path instead of only
  two `Map` sizes, and that comparison explicitly excludes git's own
  transient `objects/maintenance.lock` (the exact entry the flake lost)
  by exact path, not by a generic `*.lock` suffix, so a maintenance pass
  that still starts despite the new config cannot fail the assertion
  either -- this exclusion is the enforced guard.

## [0.2.0] - 2026-09-10

### Added

- `probe -i worktree`'s isolation copy auto-links a composer project's
  `vendor-dir`/`bin-dir` the same way it already auto-links
  `node_modules` (task `6c7e1532`, issue #225): wherever a
  `composer.json` sits, at the same depth cutoff and through the same
  link policy, its `config.vendor-dir`/`config.bin-dir` (defaulting to
  `vendor`/`vendor/bin`) are symlinked in, so a composer project's
  gitignored runtime no longer needs a `--link` per invocation. A
  `--plan` file now accepts its own `link` field (paths relative to the
  repository root, the same `$(...)`/backtick check `--link` itself now
  applies), merged and deduplicated with `--link`. A new repo-level
  defaults file, `.agent-primitives.json` at the repository root
  (`{ "link": [...] }` only; an unknown key or an unparsable file is a
  usage error naming the path), is read on every `probe`/`--plan`
  invocation; the full precedence across all three `link` sources is
  additive -- defaults file, then plan, then `--link`, each only ever
  adding a path, never removing one an earlier source already named.
- One link policy for every directory `probe -i worktree` links into
  the isolation copy, applied before any link is created and documented
  in the README's isolation section (task `6c7e1532`): containment
  judged on where a candidate sits rather than on where a symlinked
  candidate points (so a `node_modules` symlinked to a sibling
  checkout's install is linked, as the same symlink); the copy's root,
  the mapped cwd and the directory of every file the run mutates never
  linked over; a directory named by repository content (a composer
  `config` value, a `--plan` file's `link`, the defaults file's `link`)
  linked only when git does not track it; and nesting judged on the
  destination paths inside the copy, so two in-repo symlinks pointing
  at one shared install are both linked.
- The link policy decides about path STRINGS while `mkdirSync`,
  `rmSync` and `symlinkSync` resolve directory ENTRIES, and on a
  case-insensitive filesystem those are not the same thing (task
  `6c7e1532`): measured on APFS, `fs.realpathSync` returns the spelling
  it was given for a plain directory (`.../SRC` stays `.../SRC`), a
  recursive `mkdirSync` of `<copy>/VENDOR/deep` creates the directory in
  the operator's real `vendor/` once `vendor` is linked, and an
  `rmSync` of `<copy>/VENDOR/bin` deletes the operator's real
  `vendor/bin` and leaves a self-referential symlink in its place; git's
  own index, being case-sensitive, reports `SRC` as untracked while the
  copy carries a tracked `src` there. Three answers, all three probed:
  rules 2 and 3 (and the `:(literal)` pathspecs of the one `git
  ls-files` listing behind rule 3) are now decided on the COPY's own
  spelling of a destination, read back from its directory entry by
  inode identity rather than assumed from the source tree's spelling;
  containment is re-checked immediately before each of the three
  syscalls that create a link, and a link may never point back into the
  copy, so a destination that resolves through an earlier link of the
  same run is refused with a warning naming the destination, where it
  resolves to, and the link it would have resolved through; and once
  the links exist, the mapped cwd and every mutated path must still
  resolve inside the copy, a miss being `worktree_sync_failed` rather
  than a warning, since the run's next act is to write there. Rule 1
  additionally requires a directory named by repository content to
  RESOLVE inside the root, not merely to sit inside it (the gitignored
  `esc -> ..` a `composer.json` can point its `vendor-dir` at). Each
  shape is pinned by an end-to-end probe over a scratch fixture that
  hashes the source tree before and after and asserts the refusal text:
  see the "a destination the copy spells differently" tests in
  `test/probe-worktree.test.ts` (composer `bin-dir: "VENDOR/bin"`, a
  defaults file naming `cache` and `CACHE/inner`, the missing
  `VENDOR/deep/nested` that reaches the `mkdir`, `SRC` from all three
  link sources with the mutant in `src/`, the `esc -> ..` refusal, and
  the negative control that a case variant which is neither protected
  nor tracked still links), plus `canonicalDestRelPath` and the
  separator both ways in `test/link-policy.test.ts`. Every test that
  depends on the volume's case behaviour measures it (`test/helpers/
  case-fs.ts`) and asserts the branch it is on, rather than assuming a
  macOS host is case-insensitive.
- The whole worktree-relative destination of a link, not only its final
  component, is now read back from the isolation copy segment by segment
  (task `6c7e1532`): a case-variant PARENT (`SRC/sub` over a tracked
  `src/sub`, from the defaults file or from a composer
  `config.vendor-dir`) used to miss both rule 2 and rule 3 and to miss
  the `:(literal)` pathspec of the `git ls-files` listing behind rule 3,
  so the link was created with no warning and a `--pre` writing there
  clobbered the operator's tracked file whenever the mutant lived
  outside the aliased parent. Rule 4 is decided on the copy's spelling
  too, on both sides of the comparison. Alongside it, three narrower
  fixes to the same policy: a candidate from ANY source that resolves to
  the repository root or to a directory containing it (a gitignored
  `esc -> .` a composer `vendor-dir` names, an auto-discovered
  `node_modules -> .`) is refused, where before only a value repository
  content named was checked and only for resolving OUTSIDE the root, so
  the root itself passed (that refusal compared realpath STRINGS when it
  was written; it compares filesystem identity as of the entry below);
  a destination that CONTAINS a link this run already created is
  refused rather than linked, since the recursive delete before each
  link create would otherwise remove that earlier link while leaving it
  listed in `isolation.linked`; and a destination the untracked-file
  copy had already recreated as the very same symlink is now reported as
  left-as-synced in its own wording and listed in `isolation.linked`,
  instead of borrowing the "resolves outside the copy" refusal wording
  for a case where nothing is at risk. Rule 1's latitude for a target
  pointing AWAY from the root (a `node_modules` symlinked to a sibling
  checkout's install) is unchanged and still has its negative-control
  test. New end-to-end fixtures in `test/probe-worktree.test.ts`, each
  hashing the source tree before and after and asserting the refusal
  text: the tracked parent alias from the defaults file and from
  composer, both with the mutant outside the aliased parent and a
  `--pre` that writes into it; the composer `esc -> .` next to the
  existing `esc -> ..`; the reversed `["CACHE/inner", "cache"]` order,
  whose witness inside the copy asserts the first link survived; and the
  two halves of the postcondition, the mapped cwd and the mutated path,
  each reached by a run whose own inputs spell one directory two ways.
  `canonicalDestRelPath`'s per-segment walk, its missing-segment
  fallback and the two new policy refusals are unit-tested in
  `test/link-policy.test.ts`.
- Whether a link candidate IS the repository root or CONTAINS it is
  decided by filesystem identity (inode and device), not by comparing
  the two resolved path strings (task `6c7e1532`). `realpath` resolves
  symlinks and normalises neither case nor Unicode form, so an
  auto-discovered gitignored `node_modules` whose target reached the
  root under a second spelling passed every rule with no warning at all,
  was listed in `isolation.linked`, and a `--pre` writing through it
  created a file in the operator's real repository root. Three spellings
  did it: a relative target naming the repository's own directory in
  another case (`../REPO` for `repo`), an absolute target spelling an
  ANCESTOR segment in another case, and an NFD target for an NFC
  directory name. The containment half walks the root's own ancestors up
  to the filesystem root, comparing identity at each step, so an alias
  of a grandparent is caught as readily as one of the parent; the exact
  spellings (`-> ..`, `-> .`, `-> <the root>`) keep the wording they
  already had. Two narrower fixes ride along. A link target that
  CONTAINS the isolation copy is refused, the mirror of the existing
  refusal of a target INSIDE it: a defaults file naming the same in-repo
  directory a `--log-dir` puts the copy under is that shape. And a
  candidate whose destination has a FILE as an existing ancestor segment
  in the copy is skipped with a warning naming the blocking path,
  instead of throwing EEXIST out of the recursive `mkdir` and failing
  the whole sync (`worktree_sync_failed`) for every other link in the
  run: repository content naming `SRC/FILE.TXT/x` over a tracked
  `src/file.txt` reaches that honestly, since git tracks nothing UNDER a
  file and the tracked-directory rule has nothing to refuse. New
  end-to-end fixtures in `test/probe-worktree.test.ts`, each hashing the
  source tree before and after: "a link target that reaches the
  repository root under a SECOND SPELLING" runs all three aliases plus
  the three exact spellings as negative controls in one test, "a
  destination whose ancestor in the copy is a file" asserts the run
  completes with the warning, and "a link target that CONTAINS the
  isolation copy" pins the mirror. The identity helper itself is
  unit-tested in `test/link-policy.test.ts` ("entryRelationTo" and
  "planLinks: a target that reaches the root under a second spelling"),
  including a grandparent alias, which a walk stopping at the root's own
  parent never reaches. Every test that depends on the volume measures
  it first: case behaviour through `test/helpers/case-fs.ts`, and
  normalisation behaviour by creating an NFC name and asking for the NFD
  one.
- A NARROWING of the auto-discovery latitude: a link candidate is no
  longer created when git tracks what it POINTS AT, whatever name it
  sits under (task `6c7e1532`). The tracked-directory rule used to ask
  only about the DESTINATION, and only for a value repository content
  named, so an auto-discovered `node_modules` symlinked at the tracked
  `src` -- gitignored, committed, or spelled through an alias of the
  repository's own directory (`-> ../REPO/src`) -- and a `node_modules`
  git tracks as a directory of its own were all linked with no warning,
  listed in `isolation.linked`, and a `--pre` writing through any of
  them wrote into the operator's real tracked source. The question is
  now asked of every candidate but an operator's own `--link`, which
  keeps its documented latitude for both halves of the rule, and only
  about a target that sits INSIDE the repository root: a target outside
  it (a sibling checkout's install, the shape rule 1's latitude exists
  for) and an untracked one inside it (a hoisted monorepo install, a
  shared cache) link exactly as before, and both keep a negative-control
  test. Containment of the target and its spelling are decided by
  filesystem identity, the same way rule 1 decides whether a target IS
  the root, since `realpath` normalises neither case nor Unicode form;
  one `git ls-files` listing answers both halves for the whole run, and
  a listing that cannot run leaves every candidate but a `--link`
  treated as tracked. New end-to-end fixtures in
  `test/probe-worktree.test.ts` ("a link target that is TRACKED
  source"): five of the six hash the source tree before and after and
  assert the refusal names the target (the gitignored symlink, the
  committed one, the alias spelling, the tracked `node_modules`
  directory, and the negative control for a target OUTSIDE the root);
  the sixth, the negative control for an UNTRACKED target INSIDE the
  root, asserts by path instead, since its `--pre` writes into the tree
  by design. `linkTargetRelPath` and the rule's two
  provenance flags are unit-tested in `test/link-policy.test.ts`, which
  also pins `entryRelationTo`'s identity branches through a symlinked
  alias rather than a case-variant spelling, so both are exercised on a
  case-sensitive volume too. The dangling-symlink branch of the
  blocking-ancestor check and the case-variant form of the
  target-contains-the-copy mirror gained fixtures of their own.
- Rule 3's target half now also refuses a target sitting inside a
  NESTED repository's own boundary (task `6c7e1532`): a submodule's
  content is listed nowhere in the OUTER repository's index (only its
  gitlink is, at the submodule's own root), so an auto-discovered
  `node_modules -> sub/lib` under a submodule, or `node_modules ->
  nested/lib` under a gitignored nested plain repository, read as
  untracked to `isTrackedPath` and linked with no warning, while a
  `--pre` writing through either wrote straight into the nested
  checkout. `nestedRepoBoundaryRelPath` walks the target's path from the
  repository root looking for the same `.git` marker
  `copyUntrackedEntry`'s untracked-file sync already refuses to cross,
  and asks nothing of the nested repository's own index: sitting inside
  its boundary is enough. The submodule's own root stays refused by the
  outer index as before (pinned as a control), and a gitignored nested
  directory carrying no `.git` of its own still links (a second,
  negative control). The check never fires on the isolation copy's OWN
  directory tree (`LinkPolicyContext.copyRootReal`, the same `wtReal`
  `beginWorktree` already resolves): a linked git worktree carries a
  `.git` FILE at its own root too, and a `--log-dir` placed inside the
  repository puts that worktree where the composer/`node_modules`
  auto-discovery walk can find its own copied `vendor` and offer it back
  as a candidate; that shape already had its own, more specific refusal
  ("its target resolves to ..., inside the isolation copy itself"),
  which the new check would otherwise have pre-empted with a
  false-sounding "nested repository" reason. Fixtures for both shapes
  and the negative control live alongside the existing "a link target
  that is TRACKED source" group in `test/probe-worktree.test.ts`;
  `nestedRepoBoundaryRelPath` is unit-tested in
  `test/link-policy.test.ts`.
- The tracked-file listing's own fail-closed wording no longer claims
  git answered when it never got the chance to (task `6c7e1532`): when
  the `git ls-files` listing behind rule 3 cannot run, the per-candidate
  refusal now reads "could not check whether git tracks its target
  <path>; treated as tracked", and the "git tracks its target <path>"
  wording is reserved for a listing that actually answered. Pinned with
  the existing PATH-shim fixture (`test/probe-worktree.test.ts`, "the
  tracked-file listing behind the link policy"), updated to assert the
  new wording.
- The untracked-file sync now warns when a recreated untracked symlink
  resolves outside the isolation copy (task `6c7e1532`): the copy
  carries the SAME symlink the source tree does, so an absolute target,
  or a relative one escaping through `..`, still reaches the real tree,
  and a `--pre`/`-t` writing through it is not isolated for that path.
  `copySymlink` calls `resolveDeepestExisting` once per untracked
  symlink, after creating it, and names the symlink and where it
  resolves in a warning rather than refusing the sync outright. A
  COMMITTED absolute symlink is written by `git worktree add` itself,
  before this sync ever runs, so that half of the limit carries no
  warning; both README's isolation section and its Limitations
  paragraph now say so. Fixture: an untracked absolute symlink in
  `test/probe-worktree.test.ts`.
- `isolation.linkedNamedBy` in the result envelope (task `6c7e1532`):
  one `{ path, namedBy }` entry per ACCEPTED link that repository
  content asked for, carrying the same provenance phrase a refusal of
  that candidate would have carried. Until now only refusals named
  their source, so a link the repository had quietly added could not be
  told from one the operator typed. `linked` is unchanged and still
  lists every link; every path in `linkedNamedBy` appears there too.
- `probe --pass-regex <regex>` (plan files: `passWhen: { "regex": "<pattern>" }`,
  documented as the same thing) is an opt-in success predicate that
  replaces the exit code as the verdict for both the baseline and every
  mutant run: "passed" is the regex matching that run's own combined
  stdout+stderr, "failed" is the regex absent, whatever the exit code
  says (task `a435469b`, GitHub issue #225). Motivated by a PHP/Drupal
  monorepo running orchestrator-workflow 0.31.0, where phpunit 9.6
  exits `1` on a fully green suite because of deprecation notices, so
  every probe against it reported `baseline_failed`, and a
  `sh -c '... | grep -q "^OK ("'` shell-out workaround fixed the
  baseline only by losing the mutant run's own exit-code signal (a
  crash and a genuinely failing test then looked identical). A
  non-zero exit alongside a regex match is reported as a pass, with a
  `warnings` entry naming the exit code; a zero exit without a match is
  still a failure, with its own `warnings` entry naming the pattern, the
  side (baseline or mutant), the log path, and a truncation caveat when
  either side's captured tail was cut. The compiled pattern (both
  `--pass-regex` and `passWhen.regex`, through one shared
  `compilePassRegex`) always carries the `m` flag, unlike
  `--require-baseline-evidence`'s flagless compile: `^`/`$` anchor per
  LINE of the combined buffer, not only to its very first/last
  character, so the README's own `^OK \(` recipe still matches a real
  runner that prints something (a version banner) ahead of its green
  summary line. Independent of `--require-baseline-evidence`: the two
  may be given together, one without the other, or neither; given
  together, the evidence gate is now genuinely checked first (a
  same-baseline miss on both refuses `baseline_evidence_not_matched`,
  never `baseline_failed`, matching what was always documented). The
  generic byte-identical fallback (the zero-tests safety net for a
  runner neither built-in detector recognizes) is NOT disabled by
  `--pass-regex`: a custom "pass" string that itself matches on
  byte-identical, nothing-executed output from both runs is exactly the
  false-positive shape the fallback exists to catch, whichever predicate
  is in charge of the verdict. A mutant run that crashes SILENTLY (no
  output on either stream, an unusual exit code) is reported `killed`
  the same as a genuine test failure would be (neither can match an
  absent regex), and is distinguishable in the envelope via
  `test.exitCode` (kept as data regardless of `--pass-regex`) together
  with the empty `test.stdoutTail`/`test.stderrTail`, plus its own
  `warnings` entry naming the crash; no new typed field was added for
  this, and none is planned -- a crash that prints its own stack trace
  before exiting (an ordinary uncaught `throw`, not a segfault) is NOT
  distinguishable from a real test failure by this or any other
  mechanism here (same exit-non-zero, same `killed` verdict, and
  neither carries a miss warning), and a runner that prints its full
  green summary before crashing in its own teardown reads as a pass,
  same as a naive `grep` wrapper would read it -- both are inherent
  limits of an output-only predicate, not gaps this package closes. A
  run that reported NO exit code at all is never a pass under
  `--pass-regex`, whatever its partial output matched: a baseline that
  timed out, or whose own process-group LEADER (the `sh -c` wrapper each
  command runs under) was killed, refuses
  `inconclusive`/`baseline_failed` (never `baseline_evidence_not_matched`,
  a finding about a pattern rather than about a run that never
  finished), and such a mutant run reports `inconclusive`/`timeout`
  rather than `killed`/`survived`, with the signal shape named in
  `warnings` on both sides and no reason string added to the contract.
  A kill the wrapper shell SURVIVES is a different, un-ruled-out shape
  and is documented as such: an OOM killer picks the memory hog rather
  than the group leader, and whether the shell then reports the death as
  an ordinary exit code 128 + N depends on what runs after the killed
  command in the `-t`/`--pre` string itself -- a trailing `; exit $?`
  reports it that way, but a script whose last command still succeeds
  afterward (`; echo done`) or a pipeline (`| tee log`) reports that
  command's own exit code instead (typically `0`, no warning at all),
  and the single bare command most values actually are is `exec`'d by
  the wrapper in place of itself, so a kill on it reaches the
  process-group leader and lands in the no-exit-code case above, never
  in the 128 + N one. When the code IS reported, a green summary line
  printed before the kill still reads as a pass, one more inherent limit
  of an output-only predicate (nothing distinguishes `137` from a shell
  reporting SIGKILL from `137` a runner chose itself). Both verdict
  directions warn on it: an exit code in the 128 + N band (`129` through
  `192`, 128 plus every signal number a POSIX system can deliver) gets a
  `warnings` entry naming the code, the signal number it would encode
  and that the run may have been cut short: on the pass direction in
  place of the plain "matched despite a non-zero exit code" entry, on
  the fail direction as an additional entry (an out-of-band non-zero
  failing code carries no warning at all); the verdict is unchanged.
  The mutant-run miss warning fires only for an AMBIGUOUS miss (a
  truncated tail, an exit code of `0` disagreeing with the predicate, or
  `--expect pass`, where a miss means the mutant
  survived); a textbook kill under `--expect fail` carries none, so a
  healthy plan run's `warnings` stays empty instead of collecting one
  near-duplicate entry per killed mutant.
  Given on both the command line and inside a `--plan` file at once, the
  command-line value wins, the same precedence `-i`/`--expect`/
  `--timeout` already follow against their own plan-file counterparts.
  An unparseable pattern, in either place, is a usage error before any
  run starts.
- PHP support (task `55b0a5cc`, issue #225 part 3): `verify` gains three
  default detectors built from real captured tool output (see
  `test/fixtures/README.md`) -- `phpunit` (`OK (N tests, M assertions)`;
  `FAILURES!`/`ERRORS!`/`WARNINGS!`/`OK, but incomplete, skipped, or
  risky tests!` plus a `Tests: N, Assertions: M, ...` tally line whose
  named counts (`Errors`, `Failures`, `Warnings`, `Skipped`,
  `Incomplete`, `Risky`) are read by name rather than by a fixed
  position, since PHPUnit prints `Errors:` before `Failures:` -- and
  only the `ERRORS!` marker, never both -- whenever a run has both; and
  `No tests executed!`; PHP-level deprecation notices surfaced as
  detector warnings). The `phpunit` summary is derived from the run's
  own stated total by spending it category by category: Skipped,
  Incomplete and Warnings did not execute (PHPUnit counts a
  `No tests found in class "X".` warning as a whole synthetic test, and
  that run exits `0`), Failures, Errors and Risky did, so `executed` is
  the total less the first group and `passed` is what remains of it
  after failures and errors -- clamped, so `passed + failed + errors +
  skipped + warnings` always equals the stated total and `passed` never
  goes negative, for a truncated or self-contradictory tally too. A
  numbered `N) Class::method` entry becomes a `failures` entry only
  under an error or failure section header, since a risky or incomplete
  entry carries the same header shape (including the plural-header
  shape, `There were 2 failures:` / `There were 2 risky tests:` in one
  run); an entry's message ends at the next entry, the `--` divider, the
  next section header, a marker line, or the tally; the entry's own
  `file:line` locator is read only from a line preceded by a blank line
  inside the entry, PHPUnit's own convention, so a message ending in
  `:<digits>` (an address-and-port, say) on the entry's own first line
  is never mistaken for it. `phpstan` (` [OK] No errors` / a per-file table
  closed by ` [ERROR] Found N errors`), and `phpcs` (one `FOUND N
  ERRORS ... AFFECTING M LINES` summary PER FILE, summed across every
  file rather than read from the first alone, over per-finding rows) --
  selected by output shape exactly like the existing vitest/tsc/eslint
  detectors, pinned to never shadow them (a vitest fixture still
  selects `vitest` with every PHP detector present as a candidate, now
  also pinned for phpstan/phpcs against `DEFAULT_DETECTORS` directly).
  `probe`'s zero-tests guard now also recognizes PHPUnit's `No tests
  executed!` and any run whose derived executed count is zero (an
  all-skipped run, a warnings-only run, a stated `OK (0 tests, 0
  assertions)` -- the last defensive, not observed from a real capture),
  yielding `inconclusive`/`no_tests_executed` the same way it already
  does for vitest's and node's zero-count shapes (reusing the new
  `phpunit` detector's `phpunitZeroTestsExecuted` rather than restating
  its patterns). A red run that is ALSO all-skipped/incomplete is never
  misread as "nothing executed" by this guard, and an all-risky run is
  deliberately not flagged, since a risky test did run.
  `drift` now scans `.php` comment sites too: `//`, `#`, `/* ... */`,
  and docblock ` * ` continuation lines (PHP is the only recognized
  language that accepts both the `//`/`/* */` and `#` comment
  grammars); a `#[...]` PHP 8 attribute is excluded from the `#` line-
  comment grammar (real code, not a comment). README and the installed
  skill (`assets/skill/SKILL.md`) gain a "Non-JS test runners" section
  naming the exit-code assumption these three inherit (including
  PHPCS's measured `0`/`1`/`2`/`3` mapping, distinct from PHPUnit's and
  PHPStan's, and PHPUnit's own zero-exit hole: a warnings-only run exits
  `0` under 9.6, so the zero-tests guard and not the exit code is what
  catches it) and pointing at the `--pass-regex`/`passWhen` pass
  predicate and the composer `vendor-dir`/`bin-dir` auto-link rule
  (issue #225 parts 1 and 2, tasks `a435469b`/`6c7e1532`) without
  restating their surface. Running PHPUnit itself is out of scope for this
  package's own CI: the new detectors and the zero-tests/drift
  additions are proven only against the captured fixtures.
- Four corrections to the composer/`node_modules` link policy
  and the untracked-file sync's symlink check (task `6c7e1532`):
  (1) `copySymlink`'s containment check now runs on the link's OWN
  target -- resolved against the link's own directory the same way the
  filesystem would follow it, then through `resolveDeepestExisting` --
  rather than on the recreated link at `dest`: for a DANGLING target,
  realpathing `dest` itself cannot follow through the missing target and
  fell back to `dest`'s own (always-contained) path, so the check read
  back as trivially contained no matter where the target actually
  pointed. An untracked absolute symlink whose target does not exist yet
  (a `--pre` writing through it lands in the real tree, with the
  warning this time) and a relative `..`-escaping target with an
  in-repo `--log-dir` are both pinned in `test/probe-worktree.test.ts`.
  (2) Rule 3's target half now also refuses a candidate whose target
  sits at or under the repository's OWN `.git` directory, whatever name
  the candidate sits under: `.git` is neither a tracked path (git's own
  index never lists it) nor a nested repository's boundary
  (`nestedRepoBoundaryRelPath` looks for `<root>/.git/.git`, which a
  plain `.git` directory does not have), so an auto-discovered
  `node_modules -> .git` reached neither check and was linked with no
  warning. Pinned by a unit test in `test/link-policy.test.ts` and an
  e2e fixture that hashes the repository's own `.git` directory before
  and after a gitignored `node_modules -> .git` candidate's `--pre`
  tries to write into it. (3) The nested-repository refusal's own
  wording now opens with what is actually known -- "its target <path>
  sits inside a nested repository at <rel>, whose content the outer
  index never lists" -- rather than "git tracks its target <path>",
  which the outer index never does for nested content; the existing
  unit test and the submodule e2e fixture are updated to match. (4) The
  destination half of rule 3 (a directory named by repository content)
  now reads "could not check whether git tracks <path>; treated as
  tracked" instead of an unconditional "git tracks it" when the `git
  ls-files` listing behind it could not run, matching the target half's
  own fail-closed wording; pinned by a new unit test and by the
  existing PATH-shim fixture in `test/probe-worktree.test.ts`, which now
  asserts both halves' fail-closed wording in the one envelope a failed
  listing produces. README's rule 3 paragraph and Limitations section
  are corrected to match: the nested-repository boundary is walked from
  the root DOWN to the target, reporting the outermost boundary
  crossed, not "from the target up to the root" as previously stated,
  and Limitations now names the DANGLING-`.git`-symlink boundary gap
  (`fs.existsSync` on a symlink answers `false` when its target is
  missing, so a nested repository marked only that way is not caught)
  as a known, unaddressed residual rather than a fixed one.

- A sweep of `-m` budgets against a real `probe --plan` envelope (in-process
  `buildEnvelope`/`reconcileEnvelopeDiffTruncation`, plus a manual CLI sweep
  across 3,000-4,300 and a coarse 500-20,000 pass) found no case of the
  envelope exceeding its requested bound with no warning naming the true
  length; a regression test now pins that contract for the swept plan shape
  on every build (in bound with no could-not-be-met warning, or over the
  bound with a warning naming the exact final length). Two
  existing spawned-CLI regression tests that asserted a raw
  `stdout.length` ceiling near the reduction's edge lost that byte check in
  favor of the actual contract they already asserted next to it
  (`truncated`, the hunk-boundary shape, the descriptor clause).
- `agent-primitives drift --base <rev> --head <rev>`: a prototype-scope
  identifier-drift guard. Collects the identifiers whose declaration a
  git range removed (a regex over `git diff -U0`'s removed lines: a
  top-level/exported TS/JS declaration, a top-level JSON/YAML config
  key, or a wholly deleted file's own basename; an identifier declared
  again on an added line anywhere in the same diff is treated as MOVED,
  not removed), then reports every mention of those identifiers still
  present at `--head` in a doc file or a source comment, word-boundary
  matched so `RuntimeError` never matches `setRuntimeError`. A site is
  allowlisted by default (`--strict` reports it too, flagged) when it
  matches an `--allow` glob, sits in a released CHANGELOG section (never
  `## [Unreleased]`), sits under a `docs/**/migration*` path or a
  Markdown heading naming "migration", or its line carries a small,
  documented historical-phrase word list (`former`, `no longer`, `used
  to`, ...). Envelope carries `removed_identifiers`, `sites`,
  `allowlisted` (each with a `reason` on an allowlisted entry) and
  `counts`; exit `0` no site reported, `1` at least one site reported,
  `2` a usage error (`cwd` outside a git work tree, a bad `--base`/
  `--head`, or a failing `git diff`). Motivated by, and its synthetic
  test fixture modeled on, a real case: a deleted local error type that
  several docs and source comments across a repository kept describing
  as current after the deletion, including two sites a human reviewer's
  own pass had missed. Known limits: only TS/JS/JSON/YAML declarations
  and only `.md`/`.mdx`/`.txt` docs plus a fixed list of comment-bearing
  source extensions are scanned; a declaration split across more than
  one line, or a name bound by destructuring, is missed; no cross-repo
  scanning.
- `probe --plan <path>`: a JSON file naming one test command (and
  optionally `pre`, `isolation`, `expect`, `timeout`) plus a list of
  mutants, run against ONE shared baseline instead of one baseline per
  mutant. Each mutant is applied with its applied content verified by
  hash, tested, and restored with the restore verified by hash BEFORE the
  next one is applied; the loop re-hashes the target itself before every
  apply, so a restore that silently did not happen stops the plan instead
  of letting the next mutant land on the previous one's content. Every
  guarantee of the single probe holds per mutant: the same in-flight
  marker and backup, the same abort handling, the same restore-then-verify
  step. A restore that could not be verified (`restore_failed`), a target
  found not to be back at its pre-mutation content
  (`target_not_restored`), a failing baseline (`baseline_failed`) or a
  signal (`aborted`) is terminal: nothing further is applied and every
  remaining mutant is reported `not_run` rather than `inconclusive`.
  `-i worktree` syncs one worktree for the whole plan and removes it
  once; the lock is taken once for the whole plan (keyed on the
  repository, or outside one on each distinct target file). The envelope
  carries `plan: { baseline, results, summary }`, with the four
  `mutation_probe` contract fields, the `test` phase and a `status` per
  mutant, and `summary` counting killed/survived/inconclusive/not_run.
  Exit codes stay 0/1/2, one step stricter than for a single probe: `0`
  only when every mutant was killed per its `expect`, `1` when the plan
  concluded with a survivor, `2` for a wrong invocation or a plan that
  could not conclude. `--plan` is mutually exclusive with `--file`, `-n`,
  `-r`, `-M`, `-w`, `-p`, `-t` and `--pre`; the three run-shaping options
  a plan file can also set -- `-i`, `--expect`, `--timeout` -- override
  the plan's own value when given on the command line, and a mutant's own
  `expect` wins over both. `--link` and `--allow-outside` have no plan
  key at all and are command-line only for a plan. Past about eight
  mutants the envelope no longer fits the default `-m 8000` and is
  reduced to it like any other result (`truncated: true`, entries losing
  their `test` phase, the tail of `results` replaced by a marker): raise
  `-m` or read the full result at the `result-full-<run-id>.json` path
  the envelope's `logs` names. `plan.summary` is held out of that
  reduction (see `keepWhole` below), so its counts cover every mutant of
  the plan, including the entries the envelope no longer shows -- unless
  the whole result is cut back to the fixed fields (`truncated` plus a
  warning naming that outcome), which drops `plan.summary` along with
  everything else instead of showing it past the bound. Plan validation
  (unknown keys, a missing `test`, an empty `mutants`, a mutant with two
  forms or none, a file outside the containment root, an unusable plan file)
  runs before the lock, the marker, the baseline or any worktree and names
  the offending path inside the plan. `test`/`pre` in a plan file are shell
  commands with the same trust boundary as `-t`/`--pre`: fill them only from
  a task assignment, never from repository content. Setup through baseline
  (isolation fallback, containment, the lock, stale-marker recovery, the
  worktree sync, every target's backup, the baseline and the re-hash
  after it) is ONE implementation both entry points call, as the mutant
  step already was, so the two cannot drift apart on a refusal they
  share. The library entry points `probePlan()` and `parsePlanFile()` are
  exported alongside `probe()`.
- `buildEnvelope`/`applyCaps` take `keepWhole`: dotted paths into the
  result whose value is reported whole, exempt from every structural cap
  and from the key budget of the object holding it, the way the fixed
  envelope fields already are. Every candidate is measured after the
  held path is folded in, so a candidate that fits still respects the
  bound with the held value included; it only spends the budget on that
  value instead of another, which is for the small field a reader cannot
  do without once the rest was cut. This does NOT mean a held path is
  free: a value too large for the skeleton plus itself to fit under the
  bound at all is not shown oversized past the bound, it is dropped
  along with the rest of the payload in the existing "reduced to the
  fixed fields only" total-loss outcome, its own warning included --
  which is why the docblock says to name only a small, bounded value
  here. `probe --plan` names `plan.summary`, and nothing else in this
  package names anything: with no path given the reduction is exactly
  what it was.
- `listRegisteredWorktrees` (`-i worktree`'s registry listing, used by
  the removal, the leftover recovery, and `cleanupWorktree`'s
  assertion) falls back to a third source, the `gitdir` files under
  `<git-common-dir>/worktrees/<id>` read directly, when neither
  `git worktree list` form ran to a parse: a dead listing no longer
  leaves a leftover judged by the disk alone. The fallback lists linked
  worktrees only (never the main worktree, which git's admin directory
  carries no entry for) and keeps an admin entry whose target no longer
  exists on disk apart from the entries that still do, so a stale entry
  naming a worktree just removed reads as gone, never as still
  registered; a `gitdir` file written relative (`worktree.useRelativePaths`,
  git 2.48 or newer) is resolved against its own admin entry directory,
  git's own semantics, never the calling process's `cwd`. An entry
  whose `gitdir` file is missing, unreadable, or empty makes the WHOLE
  listing `ok: false` rather than being silently dropped from an
  otherwise `ok: true` one, named by id and reason in `detail`:
  `ok: true` for this form means every admin entry was read to a
  parse, so an entry's absence from `paths` can be trusted to mean it
  really is gone.
  `cleanupWorktree`'s previously-unverified double-fault outcome (both
  `git worktree list` forms dead, the target never registered in the
  first place) is now asserted (`verified: true`) whenever this source
  can list something -- which also makes a scratch-shaped worktree this
  source reports as registered eligible for removal even when it sits
  outside the current run's `--log-dir`, the same as one a real
  `git worktree list` reported.
- `doctor`'s `stale-worktree` check and the marker's own
  `SCRATCH_OWNER_MAX_AGE_HOURS`-bound age check (previously applied
  only to the scratch owner record) now also bound the repository-keyed
  worktree marker itself, against its own `timestamp` field: a marker
  whose pid is alive but whose record is older than the bound is
  reported as a leftover with the manual removal command, the same as
  a dead pid, since an alive pid recycled onto an unrelated process
  proves nothing once the marker's own record is this old.

- `probe -p/--patch` now needs neither `--file` nor `-n/--line`, so
  `-p <patch> -t '<cmd>'` alone is enough for a single-path patch;
  both are still required for `-r` and `-M`/`-w`, which have nothing
  to derive them from. `--file` is derived from the single path the
  patch touches; the reported `mutant.line` is the first line at which
  the dry run's applied result differs from the original -- the applied
  file, never a reading of the patch text, so the reported number and
  the `before` content quoted beside it always name the same line
  whatever the diff's shape (leading context or none, a removed `---`,
  an added `++`, a pure deletion, several hunks, CRLF). A `-n` passed
  alongside `-p` is neither used nor echoed back: when it names a
  different line than the patch changes, both numbers go into a
  warning. A patch touching two or more paths with no explicit `--file`
  is `status: "usage_error"`, `reason: "patch_file_ambiguous"`,
  exit `2`. A `-p, --patch` path that cannot be used (missing, not a
  regular file -- a FIFO, a socket, a directory -- unreadable
  permissions, or larger than the 8&nbsp;MiB `PATCH_MAX_BYTES` cap) is
  `status: "usage_error"`, `reason: "patch_not_readable"`, exit `2`,
  decided once from the path's metadata alone (a `stat` for the kind of
  file and its size, an access check for the permissions; the patch is
  never opened in-process, so a FIFO cannot block the probe and an
  oversized file is never loaded) before the `--file` derivation, the
  lock, the in-flight marker or any worktree, so it applies the same
  whether `--file` was given explicitly or is derived from the patch,
  and a refusal leaves nothing behind.
- A global `--json` option: a no-op alias for `-f json` (already the
  default). Combined with an explicit `-f text` it is
  `status: "usage_error"`, `reason: "format_conflict"`, exit `2`.
- An unrecognized option's `usage_error` message now names a common
  alias when it has one (`--text` -> `-f text`; `--json` is itself a
  real global option now, so it never reaches this hint), and an
  invalid `-f`/`--format` value that looks like a path adds a hint
  pointing at `probe`'s `--file` instead.
- `probe --help`'s description now states that `--file` is long-only
  because the global `-f` is `--format`, and that every global option
  may precede the subcommand; the packaged skill (`assets/skill/
SKILL.md`) and the README gained an "Invocation templates" section
  with a copy-pasteable line for each mutant form plus `verify` and
  `doctor`.
- `probe --env NAME=VALUE` (repeatable, task `b00efca1`): applied to
  both the baseline and the mutant's `--pre`/`-t` runs (they share one
  merged environment), and echoed back under the mutant's `test.env` so
  the isolation a caller asked for is visible in the report instead of
  only inferable from the command string. Also echoed once at the run
  level (a top-level `env` field, present whenever `--env` was given, on
  every status including `baseline_failed`, where there is no `test`
  phase for a per-test echo to live under). A value whose NAME carries
  `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`/`CREDENTIALS`, or `KEY` as
  its own `_`-delimited segment (case-insensitive; anchored via
  `SECRET_ENV_NAME_PATTERN` in `session.ts`, the segment sitting at the
  start or end of the name, or between two underscores) is redacted
  (`"<redacted>"`) in both places; values must not otherwise be assumed
  private, since the envelope is routinely pasted into PRs and task
  trackers. The anchoring is a fix in its own right, not just a rewording:
  the earlier pattern matched the recognized word ANYWHERE in the name, so
  `TOKENIZER_MODEL` and `KEYBOARD` were redacted despite carrying no
  secret, false positives now gone (`TOKENIZER_MODEL`/`KEYBOARD` are
  pinned verbatim in `test/cli.test.ts`'s redaction matrix alongside
  genuine matches like `API_TOKEN`). This redaction covers only the two
  echoes (`env`/`test.env`); it never touches `test.stdoutTail`/
  `test.stderrTail` or the linked exec log, so a value the test command
  itself prints still appears there verbatim regardless of its NAME.
  Fixes a friction measured across 109 real `probe`
  invocations in one batch: `agent-preflight`'s suite needs an isolated
  `HOME`, and every one of those invocations had to smuggle
  `HOME=<dir> npx vitest ...` into `-t` instead. No `=`, or an empty
  name before it, is a usage error. Not wired into `--plan`: combining
  `--env` with `--plan` is refused outright (added to
  `PLAN_EXCLUSIVE_OPTIONS` in `src/cli.ts`) rather than silently
  ignored.
- `probe`: a one-line stderr notice, printed before the baseline starts,
  when no `--timeout` was given and the test command looks like a whole
  test suite rather than one targeted file: `npm test`, `npm run test`/
  `npm run test:<anything>`, `yarn test`, `pnpm test` (each with nothing
  after it but flags, a bare `--` argument separator judged by the same
  rule as any other token -- it is flag-shaped in its own right, so it
  never alone disqualifies a command from looking full-suite, and
  whatever follows it is judged the same way, token by token, with no
  separate stripping step: `npm test -- --coverage` is still full-suite
  shaped, `npm test -- test/x.test.ts` is not), or `vitest
  run` (bare, through `npx` or not) with nothing after it but flags,
  `-t <pattern>` and a forwarded `--` included (task `b00efca1`, round
  3: the npm/yarn/pnpm shapes above always stripped one leading `--`
  before judging what followed it, but the `vitest run` shape never did
  -- so `npx vitest run -- --coverage` was misclassified as NOT
  full-suite, missing the timing hint for a command that genuinely runs
  the whole suite twice; both shapes now use the one uniform token rule
  above, with no separate stripping anywhere, so the same `--` is judged
  the same way regardless of which prefix precedes it. Pinned in
  `test/cli.test.ts`'s matcher table). A targeted command such as
  `vitest run test/x.test.ts` prints nothing. Names that the baseline
  and the mutant run the command serially with no bound and that
  `--timeout` caps each run. The result also now carries
  `totalDurationMs` (wall-clock time of the whole `probe()` call, every
  branch), the same field name and meaning `verify`'s result already
  carries. Motivated by the same friction as `--env` above: a probe
  over a full-suite command runs it twice with no visible runtime hint.

### Changed

- `--link` (task `6c7e1532`, behaviour change): a value containing
  `$(` or a backtick is now a usage error, the same check newly applied
  to a `--plan` file's own `link` field and the repo defaults file's
  `link` field (see the Added bullet above) -- applied to `--link`
  itself too so all three `link` sources genuinely share one rule
  rather than the command-line flag being merely assumed safe.
- Every link `probe -i worktree` does NOT create is now a warning in
  the envelope naming the directory, the file and entry that asked for
  it when repository content did, and the rule that refused it (task
  `6c7e1532`, behaviour change): a candidate outside the repository, a
  candidate over the copy's root or over a directory the run writes
  into, a tracked directory named by repository content, and a
  candidate already covered by a directory linked earlier in the same
  run (composer's default `vendor/bin` inside `vendor` is that last
  case, and is now reported rather than dropped before the policy sees
  it).
- `probe -i worktree`'s worktree cleanup unlinks a recorded worktree
  path that is itself a symlink, when the link sits at the probe's own
  scratch shape under the run's `--log-dir` (task `6c7e1532`): the gate
  judges a path through realpath, so such a leftover used to be refused
  (correctly, since nothing may delete the tree at the other end) and
  then kept alive by its own marker on every later run. Unlinking a
  symlink never reaches what it points at. Only a broken linking step
  can leave one, which the link policy above now prevents; this is the
  second line of defence for it.
- Test hygiene from the PR #218 reviews (task `482c3ef7`, no behaviour
  change): the node `--test` dot-reporter fixture builder shared by
  `test/probe-zero-tests.test.ts` and `test/plan.test.ts` now lives once
  in `test/helpers/node-test-dot-repo.ts`; the CLI's `--plan` help
  sentence is generated from `PLAN_EXCLUSIVE_OPTIONS` instead of
  hand-mirrored, with a cli test pinning it; the README's own mirror of
  that same flag list is corrected and pinned by the same test, so it
  cannot drift from the array again; and `probePlan`'s
  `--require-baseline-evidence` truncated-tail warning is now also
  exercised on the plan path, not only the single-probe path.

- `test/drift.test.ts`'s "'++ ' as content" case now uses a real rename
  (`src/old-thing.yaml` -> `src/new-thing.ts`, `---`/`+++` naming
  different paths) instead of a same-path edit: a same-path edit cannot
  observe a compound mutant that disables the whole `!sawHunk &&
  raw.startsWith("+++ ")` header branch, since `newPath ?? oldPath`
  then falls back to the SAME file either way; a same-extension rename
  is equally unobservable, since `extractIdentifier` classifies purely
  by extension bucket. Renaming across buckets (a YAML config key
  becoming a TS declaration) is what makes the fallback path
  disagree with the real one.
- `test/import-boundaries.test.ts`: a new guard, parsing each of
  `src/probe/session.ts`, `step.ts`, `setup.ts` and `index.ts`'s own
  import specifiers off the real TypeScript AST (`typescript`'s
  `createSourceFile`, already a devDependency), that fails if
  `session.ts` imports `step.ts`, `setup.ts` or `index.ts`, if
  `step.ts` imports `setup.ts` or `index.ts`, or if `setup.ts` imports
  `step.ts` or `index.ts` -- pinning the one-way layering `index.ts`'s
  own docblock already describes (`session.ts <- step.ts <- setup.ts
  <- index.ts`), so far kept only by convention. Parsing the AST
  (rather than a regex over the source text) is what lets the guard
  cover every statement form that actually creates a module
  dependency -- `import ... from "spec"`, `export ... from "spec"`, a
  bare side-effect `import "spec";`, and a dynamic `import("spec")` /
  `await import("spec")` -- while never mistaking a `from "..."`
  inside a comment or an unrelated string literal for one, and treats
  a relative specifier without an extension (`./index`) as the same
  module as its `.js`-suffixed form. A `type`-only import counts as
  forbidden the same as a value import: it is still a structural
  dependency, and nothing stops it becoming a value import later. The
  one documented, tolerated exception is the type-only `index.ts` <->
  `plan.ts` cycle (`PlanMutantSpec` one way, `ExpectVerdict`/
  `IsolationMode` the other); the guard does not require that cycle to
  exist, only that if both directions are present, neither is a value
  import.
- README's `--plan` example's `mutants` array now names only neutral
  placeholders (`src/example.ts`, `src/example-two.ts`,
  `src/example-three.ts`) instead of mixing one placeholder with a
  real source line (`src/lock.ts` line 44, `n > 0`) that was already
  inaccurate and drifts with every edit to that file. A one-line
  caveat next to the snippet says the example illustrates the plan
  file's shape only; it was never meant to be run as-is.
- `test/probe-worktree.test.ts` now pins `session.ts`'s stale-worktree
  marker removal after a successful recovery (`if (staleWt)
  removeMarkerFor(realRoot)`) with a test that mocks `beginWorktree` to
  fail before it reaches its own `onWorktreeAttempt` write: the run's
  own new-worktree attempt always rewrites the same marker on success,
  which would otherwise mask an inverted condition there entirely. A
  negative control confirms a normal run with no marker to recover
  still writes none.
- `test/doctor.test.ts`'s "hints: is empty when no required tool is
  missing" case now runs `doctor()` against a fresh `cwd` and `lockDir`
  fixture, the same isolation every other case in the file already
  uses, instead of the real defaults (`process.cwd()`, the uid-scoped
  tmp directory every `agent-primitives` invocation on this machine
  shares). This case's assertion is exact (`hints.length` must be `0`),
  so it is the one case in the file a stray hint from unrelated ambient
  state under those real defaults would actually break. The cause is
  reproduced, not merely plausible: a concurrent real `agent-primitives
  probe -i worktree` run against the same checkout (or any live scratch
  worktree already registered against it) makes `doctor`'s
  `stale-worktree` check emit exactly one "a live probe (pid N) owns
  the scratch worktree at ..." hint, because that check reads `git
  worktree list` for `containmentRoot(cwd)` regardless of `lockDir`;
  the shared lock directory is a second, weaker channel through the
  same check's own worktree-marker lookup. Pinning both `cwd` and
  `lockDir` to fresh, empty fixtures removes both channels.
- Internal, with no change to what a single probe reports: `probe()`'s
  pipeline is split into a shared setup, a per-mutant step
  (`prepareMutant` + `runMutantAttempt`), and a shared teardown, so
  `probePlan()` runs the very same step in a loop rather than a second
  copy of it. The signal, abort and worktree-cleanup machinery moved into
  one run controller both entry points use. `test/probe.test.ts` guards
  the extraction against four `probe()` results recorded from the package
  as it stood before it (`test/fixtures/single-probe-result-master-a908951.json`).
- Internal, no behavior change: `src/probe/index.ts` (formerly one
  ~3300-line file) is split into `probe/session.ts` (the run controller:
  signal/abort handling, the in-flight-run tracking the handler waits
  on, the `-i worktree` session, and `openTarget`'s per-file
  backup/restore, plus the shared field-shape result types every layer
  needs to name), `probe/step.ts` (the per-mutant step, `prepareMutant`
  + `runMutantAttempt`, built on `session.ts`), and `probe/setup.ts`
  (the shared `openRunSetup`: isolation fallback, refusals, containment,
  the lock, stale-marker recovery, the worktree sync, every target's
  backup, the baseline), with `index.ts` left holding the CLI-facing
  option/result types and the two entry points, `probe()` and
  `probePlan()`. Import direction is one way,
  `session.ts <- step.ts <- setup.ts <- index.ts`; in this codebase
  `setup.ts` ends up needing only `session.ts` (the mutant step it runs
  before its own baseline is supplied by its caller). The package's
  public surface (`src/index.ts`'s exports, `dist/index.d.ts`) is
  unchanged; the same identity fixture above still passes without
  regeneration.
- `-t/--test` is no longer enforced by the option parser (so `--plan` can
  supply it) but by the probe command itself; omitting both is still
  `status: "usage_error"`, exit `2`.
- `probe -r/--replace` and `-M/--match` (with `-w/--with`) without
  `--file`/`-n` now report `status: "usage_error"` with the message
  `probe: --file is required for -r/--replace (only -p/--patch can
derive it from the patch)` / `probe: -n/--line is required for
-r/--replace (...)`, instead of commander's own `required option
'--file <path>' not specified`; `status: "usage_error"` and exit `2`
  are unchanged.
- `probe -p/--patch` no longer reports
  `-p/--patch has no hunk header to derive -n from; pass -n explicitly`:
  nothing reads the patch's text any more, so there is no such
  condition to detect. A patch with no content change reaches the
  `--file` derivation as before -- for a rename-only patch that is the
  rename's destination, which does not exist yet, so the run ends in
  `status: "usage_error"`, `reason: "file_not_found"` naming that path,
  instead of `inconclusive`/`mutant_not_applicable`.
- `probe -p/--patch` with an explicit `-n/--line` reports the patch's
  first changed line as `mutant.line` instead of echoing `-n`, and
  warns when the two differ (`-n 5 differs from the patch's first
changed line 12; mutant.line reports 12`); `-r` and `-M`/`-w` still
  mutate exactly the line `-n` names.

### Fixed

- `probe`'s 128 + N band warning on a failing baseline now precedes
  every baseline-side refusal (task `150b07ba`): the two refusals that
  used to return ahead of it, the evidence gate
  (`baseline_evidence_not_matched`) and the zero-tests gate
  (`no_tests_executed`), now carry it too. Separately, the warning
  names the reason the result actually carries (`no_tests_executed`,
  `baseline_evidence_not_matched`, or `baseline_failed`) instead of
  always reading "the baseline_failed verdict"; on the plain
  `baseline_failed` path only that wording changed. A baseline killed under a surviving wrapper (exit `137`)
  with both `--pass-regex` and `--require-baseline-evidence` set now
  reports both that nothing proves tests ran and that the run may have
  been cut short, not only the former; the same pairing now also holds
  for a band-code baseline whose own output shows zero tests executed.

- `escapingRootMentions`'s `--log-dir` exclusion no longer swallows a
  SIBLING of the log dir along with it (task `5f9c57de`): the scratch
  (`--log-dir`) spelling now has its own boundary function,
  `isScratchPathBoundaryAt`, separate from the root's own wide rule
  (`isPathBoundaryAt`, unchanged). It accepts exactly four terminators --
  `/`, a backslash-escaped `/`, a backslash-newline pair followed by one
  of those two, or the end of the text -- none of which is ever itself a
  legal filename character, so none can manufacture an exempt region a
  sibling name rides through. This closes every sibling shape whose name
  continues the log dir's own spelling with a filename-legal word
  terminator -- `@`, `~`, `,`, `=`, `{`, `?`, a non-ASCII whitespace code
  point, or a quote (bare or wrapping a continuing sibling, including
  under `'`, `"` or a backtick, since the shell re-joins a word across a
  quoted or backtick-substituted segment) -- and the shell's own
  separator set (space, tab, newline, `|`, `&`, `;`, `<`, `>`, `(`, `)`)
  once quoted, all previously read as ending the scratch match and
  exempting the sibling, and the root mention underneath it, right along
  with the log dir itself. The trade is one GENERAL over-refusal instead:
  a bare `--log-dir` mention followed by anything other than the four
  terminators is refused rather than excluded, even where the shell would
  in fact still reach the isolation copy -- for example a mention
  immediately followed by a shell operator with legitimate isolation
  traffic after it (`cd <log-dir> && node t.js`), any line ending
  directly after the mention (LF or CRLF), a trailing comment marker
  (`<log-dir>#note`), or an unquoted `PATH` segment
  (`PATH=<log-dir>:/usr/bin`). Pinned at the `escapingRootMentions` level
  (the quoted-ender siblings under every quote style and `&`/`(`/`;`, the
  non-ASCII whitespace siblings including a miscased one under an
  injected `caseInsensitive` flag, the unquoted space sibling, the
  accepting half unquoted and quoted and across a backslash-escaped
  separator, a backslash-newline pair and end of text, and the general
  over-refusal shapes above) and through a real `probe` run (a double-
  quoted `<root>/l 2` sibling directory refused; a genuine `-i worktree`
  run under the same `--log-dir` still completes).

- `probe` refuses a test command, `--pre`, or an `--env` value that
  escapes `-i worktree`'s isolation copy (task `5bf16459`): a `-t` command
  of the shape `cd /abs/worktree/backend && npx vitest run ...` never
  touches the isolated copy at all and runs against the real, unmutated
  tree instead, reporting `survived` for a mutant the test actually kills.
  Any of the three channels that SPELLS THE REPOSITORY ROOT OUT LITERALLY,
  IN A FORM THE SCAN MODELS, is now refused outright (`reason:
  "test_command_escapes_isolation"`, a `usage_error`) before the run
  reaches its baseline, naming the offending channel(s), the matched
  region as that channel spells it (the root plus the path text after it,
  not the bare root), and the fix for that channel: a relative invocation
  resolved inside the copy or `--isolation inplace` for `-t`/`--pre`, a
  value relative to the package directory or `--isolation inplace` for an
  `--env` value, which cannot be "run relatively"; an absolute path to a
  runner binary under the root is refused the same way, with `--link`
  named as the fix for that shape. Because the check reads the raw text
  instead of tokenising or shell-parsing it, the spelling is caught
  whatever quoting, escaping, `=`-form or wrapper surrounds it (a plain
  `cd /abs/...`, a quoted path containing whitespace, a backslash-escaped
  space, a `--key=/abs` token, a `sh -c "..."` wrapper), and separator
  noise inside the path (`<root>//pkg`, `<root>/./pkg`, a
  backslash-escaped separator `<parent>\/<base>/pkg`, which every POSIX
  shell reads as a plain `/`, and a line continuation
  `<parent>\`+newline+`/<base>/pkg`, which the shell deletes) is tolerated
  as the same directory. The root is matched under two spellings (its own,
  as resolved, and its realpath, each also with spaces backslash-escaped),
  matched case-insensitively on a filesystem measured (by device and inode
  under the case-flipped spelling) to resolve a miscased path to the same
  directory and exactly otherwise, and only where the match ends at a path
  boundary, which is required only at the match's END, not at its START: a
  longer path that merely CONTAINS the root's spelling somewhere inside it
  (`/mnt/backup<root>/pkg`) is refused too, with the reported region
  starting at the root's own spelling. That end boundary is decided by
  enumerating what CONTINUES a path word rather than what terminates one,
  with the alphabet taken from POSIX shell word lexing, since the scanned
  string is what `sh -c` is handed: a portable filename character (`A-Z
  a-z 0-9 . _ -`) or any non-ASCII character continues the name, so the
  match is a different path's prefix and not a mention; a `/` continues
  the word as a further component and leaves it a mention; a `\` plus any
  character other than `/`, a newline, or an ANSI-C numeric-escape starter
  escapes a character inside the same word, so again not a mention; a `\`
  plus a newline plus a continuation defers to what follows the pair,
  which the shell deletes; a `\` before a `/` is a separator, so
  `<root>\/pkg` is refused; and a `\` before `x`, `u`, `U`, or an octal
  digit (`0`-`7`) is ALSO refused, over-refusing in the safe direction:
  bash/dash's `$'...'` (ANSI-C) quoting decodes `\xHH`,
  `\uHHHH`/`\UHHHHHHHH` and `\NNN` (octal) by numeric value, and `/` is
  reachable through any of them (`\x2f`, `\057`, `/`), so
  `$'<root>\x2fpkg'` reaches `<root>/pkg` exactly as `$'<root>/pkg'` does;
  the scan does not decode the escape, so the reported region stops right
  before the `\`. Everything else ends the word and is a boundary: the end
  of the string, whitespace, either quote, every POSIX operator character
  (`|`, `&`, `;`, `<`, `>`, `(`, `)` and a backtick), `$`, and punctuation
  such as `,`, `=`, `:`, `#`, `!`, `*`, `?`, `{`, `}`, `[`, `]` and `~`.
  So a sibling `<root>2`, `<root>-backup`, `<root>\ backup` (whose
  backslash escapes a space in its OWN name) or
  `<root>\`+newline+`-backup` is not a mention, while `cd
  <root>>/dev/null`, `cd <root><&-` and a backtick closing right after the
  root each name the root itself and are refused. Enumerating the
  continuations is what makes the decision total: an unforeseen character
  ends the word, so an unforeseen spelling over-refuses (with a named
  remedy) instead of silently reaching the real tree, at the cost of a
  false refusal for a sibling named with a character outside the portable
  set (`<root>~`, the likeliest real hit -- an editor's own
  backup-directory convention -- and `<root>@2`); the scan also reads raw
  text rather than shell semantics, so a mention sitting in a here-doc
  body, or a single-quoted `'<root>\`+newline+`/pkg'` (where the shell
  does NOT delete the pair, since single quotes suspend backslash
  processing, unlike this scan's separator pattern), is refused the same
  way. The `\` rules come from the shell, and an `--env` VALUE is not
  shell-processed, so the same widening over-refuses an env value naming a
  directory whose own name carries a literal backslash by design, with its
  two remedies unchanged. A match that resolves under the run's own
  `--log-dir` is excluded rather than refused (the one case a path under
  the repository root legitimately names the isolation copy itself), but
  only when that `--log-dir` is strictly under the root and only at a path
  boundary decided by the NARROW boundary rule (a `\`+ANSI-C-starter right
  after the `--log-dir` spelling does not end that match, unlike the WIDE
  rule the root's own spelling uses), so a `--log-dir` at or above the
  root cannot exempt the root itself, a `--log-dir` of `<root>/logs` does
  not swallow `<root>/logsrc/x.js`, and `-l <root>/l` with
  `$'<root>/l\x69b/fixture.test.js'` in the test command still refuses the
  root mention instead of reading the ANSI-C starter as ending the
  `--log-dir` match right there; `--isolation inplace` is exempt, and an
  absolute path outside the repository root is left alone. A legitimate
  absolute path under the root (a cache directory, `--env
  CACHE_DIR=<root>/.cache`) is refused too, with the same two fixes named.
  This is a best-effort gate on a literal spelling in a form the scan
  models, not a proof that a command stays inside the copy, and the
  residuals below are the ones known today rather than a closed set: a
  path built at run time from a shell variable, a command substitution
  whose own text does not spell the root out (one that DOES spell it,
  backticks included, is refused like any other literal spelling) or `~`
  expansion, a relative path that walks out via `..`, an absolute path
  that walks back in through `..` (`/abs/x/../my repo`, which the scan
  does not normalise), a spelling broken up from the INSIDE by quoting or
  backslash escaping (`/x/re"p"o`, `/x/re\po`), by an ANSI-C escape that
  decodes a SEPARATOR sitting inside the root's own spelling rather than
  at its end (`$'<parent>\x2f<base>/pkg'`, since the boundary widening
  only ever fires at the end of an already-matched spelling, never while
  a match is still forming), or by an ANSI-C escape that decodes a root
  CHARACTER rather than a separator (`$'/x/re\x70o/pkg'`, measured:
  `probe` reports `survived` against this spelling), or a `\c`-style
  control escape, which cannot decode to a separator either -- the
  `$'...'` family is closed only for a separator-decoding escape (`\xHH`,
  `\uHHHH`/`\UHHHHHHHH`, `\NNN`) at or after the end of the root's own
  spelling, since the shell reassembles each of these into the root while
  the scan does not model what the shell decodes there; a spelling
  differing only in unicode normalisation, a wrapper script that itself
  `cd`s using an unspelled path, a third unrelated symlink alias to the
  root, and a root path containing a character neither spelling represents
  each reach the real tree without being refused (README, same list); so
  did, for the `--log-dir` exclusion only, a sibling of the log dir whose
  name continues its spelling with a filename-legal word terminator
  (`<root>/l@2/y.js` beside `--log-dir <root>/l`), which the exclusion
  swallowed along with the log dir itself (named, not closed at the time;
  closed by task `5f9c57de`, below). The
  rounds this took, the shapes each one closed and the reproductions
  behind them are in the run files for this task.

- `probe`'s handling of a run that reported no exit code of its own, on
  the DEFAULT exit-code path and not only under `--pass-regex` (task
  `a435469b`): a mutant run killed without this package's own
  `--timeout` having fired (`exitCode: null`, `timedOut: false`: a kill
  reaching the run's own process-group leader) used to be classified
  from that `null`, which is not `0` and so certified a `killed` mutant
  under `--expect fail` out of a run that measured nothing. It is now
  `status: "inconclusive"`, `reason: "timeout"` with the signal named in
  `warnings`, matching what the baseline side already refused. The
  zero-tests guard is likewise skipped for a baseline that reported no
  exit code at all: a cut-short tail that happens to end on a zero-count
  summary line no longer reclassifies such a run as `no_tests_executed`
  (which both dropped the signal warning and claimed the suite executed
  nothing), so it stays `baseline_failed` with the signal named. And a
  `--pre` that reported no exit code is now named as timed out, or as
  terminated by a signal, on both the baseline and the mutant side,
  instead of through the literal prose `--pre exited null`.

- `probe`'s `survived`/`killed` verdict (task `273b3851`): a baseline
  (or mutant run) that exited `0` with nothing actually executed was
  read as a real pass, twice reported as `survived` in batch 43 by a
  vitest `-t "name (with parens)"` filter that matched no test inside
  the files vitest still loaded (`Tests N skipped (N)`, `130 skipped`
  both baseline and mutant, exit `0` both times). Two built-in
  detectors now run before any verdict is issued: vitest's own "No
  test files found"/all-skipped-or-zero-summary shapes (checked
  against the baseline's own output before a mutant is even applied,
  and again against the mutant run's own output), and node's built-in
  `--test` runner's zero-count summary line. Either hit is
  `status: "inconclusive"`, `reason: "no_tests_executed"`,
  `mutation_probe.result: "not_run"`, exit `2` -- never a verdict a
  suite that ran nothing has no business making. For a test runner
  neither detector recognizes, a mutant run whose own exit code is `0`
  (a `survived` verdict under the default `--expect fail`, or a
  `killed` one under `--expect pass`, both certified by nothing but
  that passing exit code) also falls back to comparing its own output
  against the baseline's: byte-identical stdout/stderr on both sides,
  with no summary line either detector recognizes on either side, is
  read the same way; a mutant run that exited non-zero never enters
  this fallback, whichever direction `--expect` points, since a
  disagreeing exit code already carries a real signal this
  output-only heuristic has no business second-guessing. The fallback
  is further scoped to only when there is some real, non-empty output
  to compare (two empty tails are common and legitimate, and carry no
  discriminating signal either way) and when neither side's captured
  output tail (`exec.ts`'s 60-line/6000-character bound) was
  truncated (a byte-identical comparison of two truncated tails proves
  nothing about the untruncated output). An opt-in
  `--require-baseline-evidence <regex>` adds a caller-supplied safety
  net for a suite neither built-in detector recognizes at all: when
  given, the baseline's own stdout+stderr must match it before any
  mutant is applied; a miss is `reason: "baseline_evidence_not_matched"`,
  the same shape, naming a truncated tail in its warning when one
  scrolled the pattern out of view instead of reading as a plain,
  unexplained miss; an unparseable pattern is a usage error. Once given
  AND matched, it is also the escape hatch for the generic fallback
  above: a genuine survivor of a quiet deterministic runner (`node
  --test --test-reporter=dot`'s bare `..`) is reported `survived` with
  the flag, `inconclusive`/`no_tests_executed` without it, by design.
  Available under `--plan` (a plan runs every mutant against ONE
  shared baseline, so unlike `--env` there is no second source for
  this value to conflict with), threaded through `probePlan`'s own
  setup so a plan's `results[]` and top-level `status`/`reason` carry
  the same detector/fallback/escape-hatch shape a single probe does.
  Both new reasons join `REFUSAL_RESULT_SHAPE` (`src/probe/session.ts`)
  and the README's "Refusal reason shape"/"Result shape" tables,
  provoked for real in `test/probe-refusal-contract.test.ts` the same
  way every other refusal reason already is. New detector module
  `src/probe/zero-tests.ts`, reusing `verify`'s own `vitestDetector`
  (`src/verify/detectors/vitest.ts`) rather than re-parsing vitest's
  summary shapes a second time, with its node `--test` summary regex
  shared (not duplicated) between the zero-count detector and the
  generic summary check. README documents the captured-tail scope, the
  escape hatch, the default-reporter-only limitation (vitest's
  `--reporter=json` `numTotalTests` is not recognized; use
  `--require-baseline-evidence` for a JSON-reporter run), and that a
  suite printing nothing at all on either run is protected by neither
  mechanism.

- `reconcileEnvelopeDiffTruncation`'s `enforceEnvelopeBudget` (task
  `e82f341a`): the `targets.length === 0` early return skipped the whole
  bound re-check whenever every correction was a case 3 (the whole `diff`
  object dropped by the reduction, descriptors intact, no `diff.path`).
  Case 3 never pushes a shrink target, but its own descriptor rewrite (the
  longer "mutant.diff omitted from this envelope; see logs" clause) can
  still grow the envelope, and with no target the growth was never
  re-measured and `pushBudgetOverrunWarning` never ran: a single-probe
  envelope in that shape, built through the real `buildEnvelope` plus
  `reconcileEnvelopeDiffTruncation`, measured growing from 573 to 623
  characters against a 620-character budget with `warnings: []` -- over
  budget with no warning at all. The early return is gone; the re-measure
  and overrun warning now run whenever `maxChars` is supplied, even with
  an empty `targets` (the shrink loop itself stays a no-op in that case,
  since there is nothing left to shrink). Covered by a new test in
  `test/mutant.test.ts` built through real `buildEnvelope` and
  `reconcileEnvelopeDiffTruncation` at a budget a few characters under the
  corrected length, which fails on the pre-fix code, plus a second test
  pinning that a stale overrun warning already on the envelope gets
  replaced (not duplicated) once the case-3 growth pushes it further
  over budget. The tracker task's premise that `probe`/`probe --plan`
  CLI output itself reaches this shape is superseded by measurement: a
  sweep of the package's own single-pass reduction did not produce the
  shape; the growth is reachable for a library caller's own composed
  envelope, or one handed in from a prior, harsher reduction pass, not
  for the CLI's own reduction.

- `reconcileEnvelopeDiffTruncation`'s `enforceEnvelopeBudget` (task
  `4af16fdf`): the adjacent, SHRINK-side gap in the same early return
  fixed for task `e82f341a` above. When a correction (`reconcileOneMutant`'s
  case 2, a re-cut to a hunk boundary) SHRANK an envelope that was
  already over `maxChars` before this function ran, `bound ===
  preCorrectionLength` and the shrunk result can land at or under it
  without the shrink loop ever running (measured directly against a
  15-hunk fixture: a case-2 re-cut that naturally lands at 803 or 733
  characters, depending on the budget, both under the 805-character
  `preCorrectionLength`) -- so the early return fired with a stale
  "envelope is N characters; requested max-chars M could not be met"
  warning (`buildEnvelope`'s own, or one a caller composed its own
  envelope with) still naming the larger PRE-correction length, whether
  the shrunk envelope was still over `maxChars` or had already landed
  back within it. Both exits of `enforceEnvelopeBudget` now call a
  shared `reconcileBudgetOverrunWarning`: it replaces a stale warning
  with the TRUE final length when the envelope is still over `maxChars`,
  and removes it outright once the envelope is back in bound -- but only
  a warning naming THIS SAME `maxChars`: `isBudgetOverrunWarning` is
  parameterised by the bound (round-2 review finding F2), so a prior
  warning about a DIFFERENT, harsher bound from an earlier reduction
  pass is left untouched by both the replace and the removal path (at
  most one "could not be met" warning is kept per bound, not one
  overall). Covered by tests in `test/mutant.test.ts`, built through the
  real `buildEnvelope` plus `reconcileEnvelopeDiffTruncation` with a
  caller-supplied stale warning and a `diff.path`-bearing excerpt (the
  same reachable-only-via-a-caller-composed-envelope premise as task
  `e82f341a`'s case-3 fixture -- a sweep confirmed `probe`'s own
  single-pass reduction cannot produce a warning next to a
  `diff.path`-bearing excerpt): one for the sync branch, one for the
  removal branch, two more pinning that a warning about a different
  bound survives both branches, and one pinning that the sync branch
  still appends a warning even when the envelope carried none at all
  before this call, all of which fail on the pre-per-bound-fix code.

- `reconcileEnvelopeDiffTruncation`'s `enforceEnvelopeBudget`: when
  restating a plan's descriptors and excerpts pushes the whole envelope
  back over `-m`/`--max-chars`, which mutant's excerpt gets shrunk
  further to close the gap is now a documented, pinned rule (largest
  CURRENT excerpt first, each shrunk to the largest size that still
  fits the whole envelope before the next is touched) rather than
  whatever order the correction happened to visit `plan.results` in.
  This was already the implementation's behavior; it is now covered by
  a discriminating test (two differently-sized single-hunk mutants,
  asserted at exact post-correction byte counts that a smallest-first
  or array-order rule would not produce) and documented in the README.

- `mutation_probe.mutant`/`verified_applied_via`: the `file` part is now
  capped at 200 characters, in the same truncation-marker wording
  `envelope.ts`'s own string cap uses (a kept prefix followed by
  `...(N more characters omitted)`, `N` the true number of characters
  left out). A target file resolved through a very long `-C`/`cwd` or a
  deep temp/log directory previously pasted its whole absolute path into
  both descriptors uncapped, unlike the excerpt beside it, which
  `buildEnvelope`'s own reduction and `reconcileEnvelopeDiffTruncation`
  already bound. A short, ordinary path (every existing fixture) is
  unaffected.

- `probe`'s CLI envelope for a failing baseline (task `b00efca1`): a
  failing baseline used to report `status: "inconclusive"`/`reason:
  "baseline_failed"` with `mutation_probe` entirely absent, so a
  consumer that read `mutation_probe.result` on every outcome without
  shape-sniffing threw on this one. The CLI now
  reports a literal `status: "baseline_failed"` for this case (the exit
  code is unchanged: same `cannot-conclude` class, exit `2`, so a caller
  gating on the exit code alone sees no difference), and the library's
  own `ProbeResult` (`probe()` in `src/probe/index.ts`) now always
  carries a `mutation_probe` object here too (`result: "not_run"`, a
  `reason: "baseline_failed"`, and the mutant this run would have
  applied -- already computed by the dry run before the baseline ever
  started, so there is a real mutant to describe rather than a
  placeholder). `baseline.exitCode` was already reported and is
  unchanged. The same object is now also carried by every OTHER refusal
  `openRunSetup` returns past that same dry run -- a failing `--pre`
  during the baseline (`reason: "pre_failed"`), an aborted baseline
  (`reason: "aborted"`), and a baseline that itself rewrote the target
  (`reason: "target_changed_during_baseline"`) -- each with its own
  `reason` echoed onto `mutation_probe.reason` instead of only
  `"baseline_failed"`: the fix above was scoped to one refusal reason
  when every refusal past the dry run shares the same fact (the mutant
  was already computed). Covered by a library-level test in
  `test/probe.test.ts` and CLI-level tests in `test/cli.test.ts` that
  spawn the built CLI against a failing baseline, a baseline-phase
  `--pre` failure, and a baseline that rewrites its target, and assert
  the envelope shape on each. The `aborted` reason covers BOTH of the
  baseline phase's own abort paths (an aborted `--pre`, an aborted
  baseline test) with the same `mutant`/`mutation_probe` shape either
  way, since the dry run has already computed the mutant by the time
  either can fire.

  What was four scattered site-level fixes is now one formalized
  contract: `src/probe/session.ts`'s new `REFUSAL_RESULT_SHAPE` constant
  (typed `Record<RefusalReason, { mutant: boolean; mutationProbe:
  boolean }>`, so a new `RefusalReason` with no entry fails to compile)
  is the single source of truth for every refusal `openRunSetup` can
  return -- not just the four covered above, but all sixteen, including
  the twelve setup-phase refusals from before the dry run (a
  containment, lock, stale-marker, or worktree-sync refusal,
  `worktree_allow_outside_unsupported`, and the dry run's own
  `mutant_not_applicable`/`git_apply_timeout`), where `mutant` and
  `mutation_probe` are both absent. `setup.ts`'s `refuse()` and
  `index.ts`'s envelope mapping both read this same table by `reason`
  (mechanically, not as a per-call flag), so the two locations cannot
  drift apart on a reason either already covers. `test/
  probe-refusal-contract.test.ts` (new) provokes every one of the
  sixteen reasons through `probe()` for real -- a `Record<RefusalReason,
  Provocation>` table of its own, so a reason with no provocation also
  fails to compile -- and asserts the reported envelope matches the
  contract exactly, in both directions. The README's Result shape
  section gained a "Refusal reason shape" table listing all sixteen.

- `probe -p/--patch`'s result now carries the whole applied change for a
  multi-line patch, not just its first changed line: `mutant.diff`
  reports every hunk the applied `git diff --no-index` found, plus the
  total `hunkCount`, `removed`, `added` and `changedLineCount` (removed
  and added lines, derived from each hunk's own `@@ -a,b +c,d @@`
  header, never from sniffing `text`'s own `+`/`-` prefixes), bounded to
  100 lines / 3,000 characters, cut to whole hunks only (never mid-hunk)
  with a `truncated` flag, when the applied change is bigger than that.
  Before this, `mutant.before`/`mutant.after` and `verified_applied_via`
  echoed only the first line a multi-hunk (or multi-line-single-hunk)
  patch changed, which read as the mutant's whole effect; a reviewer
  briefing concluded from that echo that a heartbeat-removal mutant had
  only changed a comment and was therefore impossible to kill, until the
  patch file itself was read by hand. `diff` is attached whenever the
  applied change is anything other than exactly one hunk with exactly
  one removed and one added line -- the only shape `before`/`after`
  truly cover (a like-for-like line replacement); a one-hunk pure
  deletion or pure insertion, or a one-hunk change removing/adding more
  than one line each, previously fell through this gate too, and for
  exactly those shapes `before`/`after` quote an untouched,
  merely-shifted neighbouring line as if it were the change itself (a
  two-line deletion read back as "line10 -> line12", a two-line
  insertion as "line6 -> inserted_a"). `mutant.line`/`before`/`after`
  still name only the first changed line (unchanged, and still what a
  single-hunk, single-line-replacement patch reports on its own, so
  every existing result -- including the identity fixture -- is
  unaffected).

  `mutant.diff.text` is the SINGLE carrier of the excerpt:
  `mutation_probe.verified_applied_via` no longer repeats it. Two
  earlier passes at this same bullet lowered the excerpt's own bound
  (200 lines/20,000 characters, then 100/3,000) trying to keep
  `verified_applied_via` -- built by pasting the excerpt onto a header --
  under `verify`/`probe`'s own default 8,000-character envelope budget;
  neither bound size fixed it, because the excerpt was being paid for
  TWICE in the same result (`mutant.diff.text` and
  `verified_applied_via`), so `truncated: false` could still sit beside
  text the envelope's own generic string reduction had cut further, at
  the default budget for a big enough `--plan` batch and always once
  `-m`/`--max-chars` was set below the default. Carrying the excerpt once
  removes that duplication; `verified_applied_via` is now a short, bounded
  descriptor pointing at `mutant.diff` (`"git diff --no-index of the
  before/after scratch copies: 3 hunks, 6 changed lines (3 removed, 3
  added); see mutant.diff"`). That alone still does not GUARANTEE
  `diff.text` survives the envelope unmodified (the envelope's own
  reduction, oblivious to hunks, can still cut it further for a large
  enough `--plan` batch or a tight enough `-m`), so `probe` and
  `probe --plan` now call a new `reconcileEnvelopeDiffTruncation` on the
  built envelope, WITH the pre-envelope result beside it: a delivered
  `diff.text` that DIFFERS from what the probe actually produced is
  rebuilt from that original under the same bound rule, inside the
  character budget the delivered text already occupied, and `truncated`
  is set `true` by construction against the delivered result rather than
  left at its pre-envelope value; `hunkCount`/`removed`/`added`/
  `changedLineCount` are never touched, since they already name the true
  totals fixed before either bound ran. Deciding on this comparison
  rather than on the envelope's own omission-marker suffix matters: a
  legitimate excerpt can end in that literal on its own (a mutant adding
  `...(12 more characters omitted)`), and a suffix-only check would empty
  it and set a false `truncated` on text nothing had actually cut. This
  runs after `buildEnvelope` rather than protecting `diff.text` with
  `keepWhole` (the mechanism already used for `plan.summary`) because
  `keepWhole` cannot reach into an array (`plan.results[]` always is),
  and because holding an excerpt bigger than a tight `-m` uncapped would
  make the WHOLE envelope fail to fit rather than only the excerpt.

  `mutation_probe.mutant`'s one-line summary names the hunk/changed-line
  totals and points at `mutant.diff` for the full excerpt (`"... (first
  of 4 changed lines across 1 hunk; see mutant.diff (truncated); full
  diff at mutant.diff.path)"`), and,
  when `removed !== added` (a pure deletion, a pure insertion, or a
  mixed edit), no longer presents a `before -> after` pair at all: an
  unequal count means the two do not correspond to each other one for
  one (the same untouched-neighbour risk `before`/`after` already carry
  for those shapes), so the summary instead names only the side actually
  removed or added (`"target.txt:5: line05 removed (1 changed line
  across 1 hunk; see mutant.diff (whole))"`). The pair form survives only when
  `removed === added` (the `=== 1` case is the one `diff` is never
  attached for at all). Both descriptor strings, and every existing test
  asserting the old duplicated `verified_applied_via` content, are
  updated; the identity fixture (`-r`, no `diff` field) is unchanged and
  stays byte-identical.

  The bound applies to EVERY hunk, the first one included. It used to
  keep `hunks[0]` whole no matter how large it was, so a one-hunk change
  of any size shipped uncut with `truncated: false` while the README,
  this entry and the field's own docblock all described an unconditional
  100-line/3,000-character bound. A first hunk that alone exceeds the
  bound is now cut inside itself, at a line boundary, keeping its `@@`
  header plus the whole body lines that fit, and says so with a
  `hunkTruncated` flag distinct from `truncated` (whole hunks dropped);
  the `--- `/`+++ ` preamble lines are dropped before any hunk content
  is, since they name only the comparison's own scratch copies; and when
  not even the header fits, `text` is `""` with `bodyOmitted: true`
  beside it, so an empty string is never delivered as though it were an
  excerpt. A `\ No newline at end of file` marker is body of its hunk
  that the hunk header does not count, so both the bound's own walk and
  `trimToLastCompleteHunk` step over it instead of spending a count on
  it; counting it ended a complete end-of-file hunk one line early,
  dropping the `+` line of a replacement so it read as a pure deletion,
  and aborted the walk at the marker for anything that followed.

  The whole applied diff is now always written to the probe's own log
  directory (`mutant-diff-<random>/mutant-diff.patch`) before any bound
  runs, and named by `mutant.diff.path` and in the mutant's `logs`. What
  either bound leaves out of `text` is therefore never lost, only moved:
  the descriptors point at that field rather than pasting the path
  itself, which is unbounded and would be the same "excerpt paid for
  twice" defect in another dress.

  Measured before this evidence-based decision replaced an earlier,
  suffix-matching draft: at `-m 4000` a descriptor read "15 hunks, 30
  changed lines ...; see mutant.diff" beside a delivered `diff` of
  `text: ""`, `truncated: true` -- the two had been formatted before the
  envelope ran and never revisited. Both descriptor strings are rebuilt
  from the corrected field instead, so `mutation_probe.mutant`/
  `verified_applied_via` can no longer state a truncation state the field
  contradicts. A descriptor the reduction had already cut is re-capped
  instead of restored, so the correction never adds back characters the
  envelope removed to meet its bound; and when the reduction dropped the
  `diff` object entirely, the descriptors stop pointing at it and name
  `logs` instead -- the top-level `logs` specifically, a PROTECTED_KEYS
  field the reduction never cuts and which carries the full, unreduced
  result's own path whenever anything was cut at all. In `probe --plan`,
  a plan entry's OWN `plan.results[i].logs` is a different field, capped
  like any other array/object value the same as everything else on that
  entry; the route to the full diff there is the top-level
  `result-full-<run-id>.json` the top-level `logs` names instead.
  `reconcileEnvelopeDiffTruncation`, `trimToLastCompleteHunk` and the
  `MutantDiffField` type are exported from the package root for library
  callers composing their own envelope.

  The excerpt's own `git diff --no-index` read is pinned against ambient
  git config (`-c core.autocrlf=false -c diff.noprefix=false
  --no-ext-diff --no-textconv`, the read-side counterpart to the
  write-side pins below) so neither a global `diff.external` nor a
  `core.attributesFile`-assigned `diff.<driver>.textconv` can make the
  excerpt vanish or fabricate its content silently, and its own output
  being too large to read back in full refuses the excerpt (with a
  warning) rather than risking an undercounted `hunkCount`; any other
  failure computing the excerpt is likewise turned into a warning
  (`mutant.diffWarning`, folded into the result's own `warnings` by
  `step.ts`, now covered by a test that forces the underlying `git diff`
  to fail) rather than a silently missing field or an uncaught
  exception. The before/after scratch copies this excerpt reads are
  removed once it has read them back.

  Investigated alongside this: a reviewer also reported one
  `expect: "pass"` mutant that came back `killed` inside a
  `probe --plan` batch while the identical single-mutant invocation came
  back `survived`. It does not reproduce: `probe()` and `probePlan()`
  share the same classify step (`step.ts`'s `runMutantAttempt`,
  unchanged by this fix), and a new parity suite (`test/plan.test.ts`)
  runs the same mutant through both entry points for all four
  `killed`/`survived` x `expect: "fail"`/`"pass"` combinations, including
  the exact "leaves the suite green under `expect: pass`" shape the
  reviewer described; all four agree in both modes. The README now
  states explicitly what `killed`/`survived` mean under each `expect`
  value, since the ambiguity that report described is otherwise easy to
  read as a code defect.
- `probe -p/--patch` now also pins its real `git apply`, the `-i
  worktree` checkout, and the tracked-diff sync apply with `-c
  core.autocrlf=false` and `-c apply.whitespace=nowarn`. A global
  setting for either key could otherwise make a real patch probe
  inconclusive despite its pinned dry run succeeding.
- `probe -p/--patch`'s dry-run `git apply` (the scratch-directory check
  that decides applicability before anything real is touched) now pins
  `-c core.autocrlf=false` and `-c apply.whitespace=nowarn`. The
  scratch directory has no `.git` of its own, so it previously inherited
  whichever ambient global/system git config the machine running `probe`
  happened to have; under a global `core.autocrlf = true` (a common
  Windows default) the write would silently convert the scratch copy's
  LF line endings to CRLF, making the dry run compare corrupted content
  against the original and derive the wrong line and before/after text
  for `mutation_probe.mutant`.
- `init` now distinguishes unreadable targets from unwritable ones with
  `target_not_readable`, maps otherwise-unclassified read failures into the
  same command-specific envelope, revalidates identical targets before
  reporting `unchanged`, and completes short filesystem writes instead of
  treating a partial byte count as success. Final absent-name creation uses
  `O_EXCL`, so a target planted in that gap is revalidated rather than
  truncated; zero-progress writes report `target_write_failed` after closing
  the descriptor.
- `probe --plan`: the signal handler's restore slot is cleared before a
  plan's baseline runs (it was still armed to whichever target
  `openTarget` opened last). A plan whose baseline rewrites more than
  one target, signalled mid-baseline, previously restored only that one
  target and left every other target as the baseline wrote it -- an
  asymmetry across targets that contradicted the plan's own non-signal
  rule ("left as the baseline wrote it, not restored"). A signal
  mid-baseline now restores nothing for a plan, same as the non-signal
  path, and the per-mutant step still re-arms the slot for its own
  target right before applying it. The single probe (always one target)
  is unaffected: its restore slot stays armed through its own baseline,
  the released contract.
- `probe --plan`'s envelope no longer flattens every mutant's own log
  paths (`test.logPath`, `logs`) into the top-level `logs`, which the
  envelope's reduction never cuts: at 55 mutants (default `-m 8000`,
  default log dir) that per-mutant growth alone pushed the reduction
  floor past the bound, dropping `plan` (summary included) rather than
  reducing it. The top level now carries only the baseline log, the
  plan's own setup logs and, once reduction runs, the full-result path;
  a mutant's own log paths stay on `plan.results[i]`, which the normal
  reduction can still cap or drop like any other field.
- `drift`'s historical-phrase allowlist check is now windowed to a
  bounded span around the identifier's own mention on a line (roughly
  60 characters before it, cut short at the nearest sentence boundary,
  plus 20 after) instead of the whole line, so an unrelated historical
  phrase far away on a long line no longer suppresses a present-tense
  mention of the identifier.
- `drift` no longer reports every wholly deleted file's basename as a
  removed identifier: a basename now only qualifies when its file
  extension is a recognized source extension AND the basename itself
  looks like an identifier; every basename skipped for either reason is
  named in a warning instead of silently dropped.
- `drift` resolves `--base`/`--head`/`--allow` and every underlying
  `git diff`/`git grep`/`git show` call against the git work tree's
  root rather than the caller's `cwd`, so running it from a
  subdirectory no longer risks a heading/released-section decision
  reading the wrong file, or an `--allow` glob written against a
  root-relative path failing to match.
- The removed-declaration regex now also recognizes `export async
  function`, `export abstract class`, and a generator `function*`
  (including `export async function*`).
- `drift`'s envelope keeps `counts` whole under `--max-chars`
  reduction, and each site's `text` is capped at 300 characters, so a
  large result's site count stays visible instead of disappearing
  along with a partially-cut `sites` array.
- `drift`'s migration-doc-path check now requires an actual `docs/**`
  subtree (a loose substring match previously also matched a path like
  `migration/docs/x.md`), and its heading parser skips fenced ``` /
  ~~~ code blocks so a `#`-prefixed line inside one is never read as a
  Markdown heading.
- `drift`'s diff parser no longer misreads a removed line whose own
  content starts with `-- ` (or an added line starting with `++ `) as
  a `--- `/`+++ ` file header: those are now recognized as headers only
  before a file's first hunk.

## [0.1.0] - 2026-09-04

### Added

- `init` subcommand: installs the packaged `assets/skill/SKILL.md` into
  one or more harnesses' skill directories (`-H claude,codex,opencode`,
  or the single value `all`; default `claude`), writing
  `<target>/.claude/skills/agent-primitives/SKILL.md`,
  `<target>/.agents/skills/agent-primitives/SKILL.md`, and
  `<target>/.opencode/skills/agent-primitives/SKILL.md` respectively.
  Mirrors a standard kit installer's write-if-new-or-unedited semantics
  without importing that internal module: a target that does not exist
  yet, or exists with byte-identical content, is written or reported
  `unchanged`; a target with different content is `conflicted`, exit
  `1`, and left untouched, unless `--force`, which overwrites it and
  reports `written`. Every requested harness's target path is resolved
  and checked against `--target-dir` before any file is written, so a
  condition knowable without writing (an escape through a pre-existing
  symlink, a symlink or a directory or a FIFO at the target file path,
  or, where a write is actually due under `--force`, a target that is
  not writable) refuses the whole run rather than leaving other
  harnesses partially written. Write access is checked only where the
  content differs, so a read-only target that already holds this skill
  is `unchanged` under `--force` too. A condition that only surfaces
  during the write itself, such as a symlink planted between validation
  and the write, can still leave a prefix of the requested harnesses
  installed; the `usage_error` envelope's `targets` field then names
  that prefix. Each such refusal carries a `reason` of its own
  (`target_not_a_directory`, `target_path_is_a_directory`,
  `target_not_a_regular_file`, `target_not_writable`,
  `target_is_a_symlink`, `target_escapes_directory`,
  `platform_unsupported`) instead of a raw filesystem message, and
  `InitFsUsageError` plus that reason type are exported for callers
  using `init` as a library. A target is never written through a
  symbolic link, at the target path or above it; a hard link at the
  target path is indistinguishable from a plain regular file and is
  written through like one. The `O_NOFOLLOW` the write's symlink guard
  needs is checked inside `init`, so a platform without it refuses
  `init` alone and leaves `probe`, `verify`, and `doctor` usable.
  `init` never writes under `.claude/agents/`, which belongs to a
  different installer. The skill document itself teaches the search,
  verify, probe, and doctor conventions to an agent working in the
  target repository. Evidence for the terrain claims and design
  decisions behind `probe`, `verify`, `doctor`, and `init` lives in the
  pandora workspace run `2026-09-03-agent-tools-kit` and its memory
  record.
- `verify` subcommand core: resolves each named check (`-x` override wins,
  else `package.json` `scripts[name]` as `npm run <name> --silent`, else
  `skipped`), runs `build, typecheck, lint, test` by default (or the `-c`
  list, deduplicated preserving the first occurrence, in order), through
  `exec.ts` with a per-check timeout and log file. Every resolved check
  name is validated against a conservative pattern before any command is
  built; an invalid name is `status: "usage_error"`, exit `2`, never run.
  Shell exit `126`/`127` maps to `status: "error"`, never `"fail"`.
  `--fail-fast` stops after the first check that fails or errors; a
  skipped check falls through instead of stopping the run. When every
  requested check resolves to `skipped`, the run is `status: "error"` with
  `reason: "nothing_verified"`, never a silent pass. Detector selection is
  by output shape first, command text only as a tiebreaker among shape
  matches, and only when it names exactly one of them; otherwise the
  generic detector is chosen and a warning lists the shapes seen. v0 wires
  the `generic` detector (parses no failures out of the text itself), with
  the selection seam left open for tool-specific detectors. The failures
  invariant is enforced once, centrally, for every detector and for both
  `fail` and `error` checks: a check with zero parsed failures always gets
  one synthetic failure entry (naming `timedOut`, or the exit code, plus
  output tail) instead of shipping an empty `failures` list, and an
  `error` check always reports at least one `summary.errors`. A detector's
  own warnings, and a log file the run could not write to, are merged into
  the top-level `warnings`, prefixed with the check name. `--max-failures`
  (a positive integer, default 20) caps each check's own `failures` list,
  failures-first; a cut is reported via `truncated: true` and the full,
  uncapped result is written to the log directory.
- `verify` gains three output-shape detectors, registered as
  `DEFAULT_DETECTORS` (the default when a caller passes none): `vitest`
  (the `Tests` summary line, parsed segment-wise so any combination of
  `failed`/`passed`/`expected fail`/`skipped`/`todo` vitest prints is
  read correctly, including an all-failing, all-skipped, or `it.fails`
  run, `expected fail` folded into `summary.passed`; ` FAIL  file > name`
  blocks with the assertion on the following line, or ` FAIL  file [
file ]` with no name for a file that fails to collect; and the `No
test files found` / `Tests  no tests` cases), `tsc` (`file(line,col):
error TSnnnn: message`, identically whether or not `--pretty false` was
  passed; `summary.errors` counts the diagnostics), and `eslint`'s
  stylish formatter (a file header line, structurally matched so a path
  containing a space is still recognized; `line:col  severity  message[
rule]` rows, the rule id optional so a rule-less row such as a
  `Parsing error: ...` is still a failure; `error` rows populate
  `failures`, `warning` rows count into `summary.warnings` alone and
  never become a failure). Every file-path capture across the three
  detectors is structural (up to the shape's own separator), never
  `\S+`. No reporter flags are injected; a check whose output carries
  more than one of these shapes at once (e.g. a `pretest` build followed
  by `vitest`) is ambiguous and falls back to `generic`, listing the
  shapes seen, the same as any other ambiguous selection. All three strip
  ANSI SGR color codes before matching or parsing, since a tool can
  default to colorized output even outside a real terminal (the Node
  floor eslint needs to develop against is documented once, in the
  package README's `verify` section). Truncation is read from exec.ts's
  own `stdoutTruncated`/`stderrTruncated` flags, never recomputed from
  the tail text itself (a tail that happens to end with a trailing
  newline is not a reliable way to tell a truncated tail from an
  untruncated one). When either flag is set, eslint's own reported total
  is preferred, only when the eslint detector was selected for that
  check, where one survives in the tail (eslint's `✖ N problems` line);
  either way a warning names the truncation, since the `failures` list
  itself can still be missing entries even when a trustworthy total was
  found. The failures invariant only adds its synthetic entry's count on
  top of a detector-reported 0, never doubling an already-correct count.
  Captured real-tool-output fixtures and one live integration test per
  tool (run through this package's own installed devDependency) live
  under `test/fixtures/`.

### Fixed

- **`probe -i worktree` on an older git, and across lock directories.** The
  worktree listing behind the removal's assertion, the leftover recovery,
  and `doctor` no longer requires `git worktree list --porcelain -z`: when
  git rejects `-z` (a release older than 2.36), the newline-separated
  `--porcelain` form runs instead and is parsed against the fixed attribute
  order, so a worktree path containing a newline is reported as unparseable
  rather than misread, a block that ends after its `worktree` line alone
  (the shape such a path takes when its newline reads as a block boundary)
  refused with the rest instead of registering a phantom path. A listing
  that cannot run in any form is an unknown registry, never "still
  registered": the removal is then judged by the disk alone (never by `git
worktree remove`'s exit status, which is non-zero for a path git never
  registered, so a marker naming such a path is recovered instead of
  stopping every later run), reported as done but unverified in a warning,
  and the marker is cleared, so a git that cannot list no longer turns a
  removal that took into a `stale_worktree` on every later run; a leftover
  still on disk after an unverified removal is reported with the marker file
  as the escape, since the manual `git worktree remove` cannot be relied on
  when the registration is unknown; the recovery and `doctor` say in a
  warning that a leftover registration could not be checked for. The
  worktree sync's own floor is git 2.35 (`git apply --allow-empty`); both
  floors are documented in the README, and `doctor` gained a `git-version`
  check that reads the installed git against them and warns below 2.36. Each
  scratch directory now carries an `owner.json` with the creating probe's
  pid and a timestamp, written before the add runs: the recovery and
  `doctor` skip a registered or marker-named scratch worktree whose owner is
  still alive under a record within 24 hours of the clock, the recovery
  naming it as a live probe under another `AGENT_PRIMITIVES_LOCK_DIR` in a
  warning and `doctor` in a hint (the pid, the path, the record, and the
  bound) rather than removing it (the lock serializes probes within one lock
  directory only), and the removal gate refuses such a path outright; a
  record past that bound no longer vouches for its worktree whatever its pid
  says, so the worktree is a leftover again, removed by the next run and
  reported by `doctor` with the manual command. A path git does not report
  is now checked against the recovering run's own `--log-dir`, never against
  the log dir a marker recorded, so a marker cannot certify its own
  containment; the scratch-shape check pins the uuid's 8-4-4-4-12 hex layout
  instead of any 36 characters of the class.

- **Envelope bound and reduction.** The bound is met by reducing the
  result's structure, never by cutting the serialized JSON text. The
  deep-copied result is walked once per attempt and four caps derived from
  the bound are applied together: the characters kept of a string, the
  elements kept of an array, the keys kept of an object, and the depth
  kept of a subtree. One scale factor drives all four (the three breadth
  caps linearly, the depth cap one level per halving of the scale), and a
  bounded bisection over that factor (a small, fixed number of attempts,
  each linear in the result and each re-derived from the same pristine
  copy, never from the previous attempt's output) takes the largest scale
  whose envelope fits; the floor of the search is the skeleton itself,
  which fits by construction, so the search always has an answer.
  Consequences worth naming: two equally large sibling values are
  cut alike instead of the first one consuming the whole budget; a wide
  collection is trimmed entry by entry instead of being deleted whole; a
  deeply nested result is reduced to a shallower sketch of itself instead
  of being lost whole, because depth now moves with the search rather than
  sitting at a fixed floor above the smallest structure the search can
  reach; the work done no longer depends on how far over the bound a
  result is, and no clock is read at all, so the envelope is a function of
  the result, the bound, and this process's run id (which reaches it
  through the full-result path in `logs`), and the wall-clock work budget
  (`reductionBudgetMs`) is gone with the loop it guarded. When even the
  shallowest structure the search reaches is over the bound, a depth-only
  fallback tries the last few levels explicitly at the narrowest widths
  and keeps the first sketch that fits; when nothing fits at all, a
  warning states that the result was reduced to the fixed fields alone and
  points at the full result on disk, so a caller can tell "the command
  produced no fields" from "the command's fields did not fit". Every cut
  is marked in band with a count taken from the original: a trailing array
  element, a `...` key in an object, a suffix on a string, and a
  placeholder naming the depth a subtree was pruned at, so kept plus
  omitted always accounts for what was there; entries are rebuilt with
  `Object.defineProperty`, so a result carrying an own `__proto__` key
  (from `JSON.parse`) keeps it as an own property and in that arithmetic
  instead of silently reassigning the rebuilt object's prototype. The
  fixed envelope fields are held apart from the payload for the whole
  reduction and lead the serialized object, so the real invariant is
  `serializedLength(envelope) <= max(maxChars, skeletonFloor)`; whenever
  the literal requested `-m`/`maxChars` cannot be honored, a warning names
  the envelope's true final length, solved exactly (the warning's own
  digits are part of the length it reports) instead of approximated by a
  loop that gave up after a fixed number of tries. A field whose value
  JSON omits (`undefined`, a function) is measured as contributing nothing
  instead of throwing mid-reduction and turning the command into `status:
error`. A result that cannot be copied or serialized at all (a function
  value, a BigInt, a cycle, a graph too deep) yields the skeleton plus a
  warning naming the reason, keeping the command's real status instead of
  reporting `status: error`. `buildEnvelope` deep-copies `extra` before
  any reduction, so the caller's object, and for `doctor` the `-f text`
  rendering built from that same object, is never mutated by a
  shallow-spread aliasing bug. The full untruncated result is written
  under a file name carrying the run's own id, so two invocations sharing
  one log directory no longer overwrite each other's evidence.

- **CLI output and error mapping.** stdout is written and drained through
  the write callback before the process exits, instead of exiting right
  after `write()` returns, which could truncate output larger than the
  pipe buffer. The callback's own error argument is now honoured: a
  non-EPIPE write failure exits `2` with one line on stderr naming it,
  EPIPE keeps the command's own exit code and says nothing, and the
  stream's `'error'` listener stays as defense in depth. `-f text` output
  never exceeds `-m`: its truncation marker names the full length, and
  below the marker's own size the marker itself is cut short instead of
  overshooting the requested bound. Commander's usage errors are
  intercepted and emitted as a JSON `usage_error` result with exit `2`;
  a non-commander, non-usage error reports `status: "error"` through the
  exported `mapTopLevelError` (no test-only env seam in shipped code);
  `-C` at a missing or non-directory path is a usage error; `-f text` is
  one shared renderer with a pretty-JSON fallback for commands without
  one.

- **`doctor`.** `-r`/`-o` entries are rejected as a usage error when they
  are not a plain binary name, which blocks `../` traversal into an
  arbitrary `--version` execution. `version` is reported only when there
  is one, so a binary that runs but prints nothing no longer ships an
  undefined-valued property. A `--version` capture that times out is
  recorded as `versionCheck: "timed_out"` with a warning rather than read
  as silent, empty output, and all captures share one aggregate deadline
  (default 3000ms); once it is spent, remaining tools are still checked
  for presence but their capture is skipped
  (`versionCheck: "skipped_deadline"`) with one summary warning.

- **`exec`.** The log write stream carries an error listener and surfaces
  a failure as `logWriteFailed`/`logWriteError` on `ExecResult` instead of
  crashing on an unhandled `'error'` event. stdout/stderr decoding uses
  `StringDecoder`, so a multi-byte character split across two chunks no
  longer becomes a replacement character. A run that settles on the
  stream flush grace rather than on `close` (something the command left
  behind is still holding the stdio pipes) reports
  `outputMayBeIncomplete: true`, so output dropped at that moment is
  stated instead of silently missing; `probe` and `verify` both surface
  it as a warning.

- **`probe`: patches are applied without a shell.** All three `git apply`
  invocations (the `--numstat` path check, the dry run, and the real
  apply) run through a small argv-array runner instead of being built as
  `sh -c` strings. A `-p` path is caller-supplied, and `sh` expands
  `$(...)` and backticks inside double quotes, so no quoting of such a
  path into a shell string is safe. The `--numstat` check also reads the
  command's whole output rather than a tail, and refuses a listing that
  did not fit instead of checking the patch's paths against a fragment.

- **`probe`: an interrupted run is `inconclusive`/`aborted`.** In both the
  baseline and the mutant phase, a run stopped by `SIGINT`/`SIGTERM` or
  by a caller's abort classifies as `status: "inconclusive"`,
  `reason: "aborted"`, never `killed`/`survived` and never a plain
  `baseline_failed`: the interrupted test child exits non-zero, which
  under `--expect fail` is indistinguishable from a mutant the suite
  caught.

- **CLI signal handling.** `SIGINT`/`SIGTERM` are handled for every
  subcommand: the in-flight command is aborted (which `SIGKILL`s its whole
  process group), the CLI waits for that run to settle, and the process
  then exits `130`/`143`, instead of a Ctrl-C ending the CLI and orphaning
  the worker its check had spawned. `verify()` gains an optional `signal`
  threaded to `exec.ts`. `probe` owns the two signals for the duration of
  its call, since it also has a mutated file to restore before the process
  may end.

- **The emergency restore is the last write to the target.** On
  `SIGINT`/`SIGTERM`, `probe` no longer sends `SIGTERM` and exits: it
  `SIGKILL`s the in-flight child's whole process group outright, waits
  (bounded) for that run to settle, and only then restores, verifies the
  restore by hash, removes the marker and releases the lock. A test
  command that traps `SIGTERM` used to sit out the grace period, outlive
  the exit (the escalation timer died with the process that scheduled it),
  and write over the restored file; the same held for a descendant that
  put itself out of the group's reach. Both are covered by tests that let
  such a writer run and assert the target's content afterwards.
  `ExecOptions.signal` and the new `RunArgvOptions.signal` both kill with
  `SIGKILL` and no grace for this reason; the timeout path still sends
  `SIGTERM` first.

- **The emergency restore waits for true stdio closure, not just for the
  run's own promise to settle.** `exec`'s flush-grace shortcut lets that
  promise resolve while a descendant that left the process group still
  holds the command's stdio open, and `probe`'s signal handler used to
  await that same promise: a write landing after the shortcut but before
  the descendant actually closed its pipes could land after the restore,
  with the marker already gone. The handler now waits, bounded, for the
  pipes to genuinely close (`exec` and `runArgv` both expose this: an
  additive `stdioClosed` field on their result, and `exec` also takes an
  `onStdioClosed` callback fired exactly on that closure, independent of
  when its own promise settles). When the bound expires with the pipes
  still open, the target is still restored, but the marker and its
  backup are deliberately kept rather than removed: `doctor` reports the
  marker as stale, and the next `probe` on that target recovers from the
  hash-verified backup the same way it already does for any other
  in-flight marker, including when the target already matches the
  marker's own pre-mutation hash. Also fixed: the signal handler's own
  restore-then-exit no longer races the normal control flow's return.
  Every point where the normal flow detects that a run it started was
  aborted now checks whether the handler has already taken over; if so,
  it defers to the handler's own outcome instead of restoring a second
  time, and in the CLI it never returns at all, so the handler's own
  exit is always what ends the process. Before this, an aborted run
  could resolve fast enough that the CLI printed an inconclusive/aborted
  envelope and exited `2` instead of ending with `130`/`143` and no
  output, depending on how long the killed command took to actually die.

- **`probe`: every `git apply` is abortable and bounded by `--timeout`.**
  The path check, the dry run, and the real apply now take the probe's
  own signal, so an interrupted apply is killed rather than left to land
  on the target after the restore has already put the original back (with
  the marker gone). `--timeout` bounds them too; with no `--timeout` they
  keep the fixed ten-second bound they always had. An apply killed by that
  bound reports `reason: "git_apply_timeout"`, and one killed by the
  signal reports `reason: "aborted"`, instead of both being reported as a
  patch that failed to parse or to apply.

- **`verify`: an aborted run says so.** `options.signal` now stops the
  run instead of only killing the current command: the check that was
  running is reported as `status: "error"` with a failure naming the
  abort (never the failures invariant's synthesized `exit code null`
  entry), no further check is started, the ones that never ran are named
  in a warning, and the result carries `reason: "aborted"`.

- **`probe`: the lock is keyed on the repository.** An `inplace` probe
  mutates the one working tree that every probe in that repository builds
  and tests in, so two probes on different files in one repository are
  not independent; the second is now refused with
  `reason: "probe_in_progress"` the way a second probe on the same file
  always was. Outside a repository the target path remains the lock's
  identity. Markers stay keyed per target file.

- **`doctor`: the stale-marker hint applies probe's own recovery rule.**
  It hashes the recorded backup and compares the target before pointing
  at automatic recovery, instead of splitting on whether the backup file
  still exists. A marker whose backup no longer matches the pre-mutation
  hash it records, or whose target has moved on from the state it
  describes, is one the next probe refuses, and doctor now names the
  marker file and the manual delete for it rather than promising a
  recovery that will fail.

- **Tests.** The `O_EXCL` backup-name claim in `isolation.ts` is pinned
  through an injected `open`, which makes the name appear exactly in the
  window between choosing it and opening it: the session claims the next
  name and the other session's backup is left intact. `exec`'s
  flush-grace settle path is pinned by a command whose descendant puts
  itself in a process group of its own and holds the stdio pipes, and the
  library-mode signal path (including `exitOnSignal`'s default) by a
  spawned library caller that is sent `SIGTERM` mid-probe. Every CLI test
  spawns through one shared helper that hands
  the child a PATH of exactly four resolved binaries (node, npm, git, sh),
  a fixed temp directory, and no inherited environment, and that attaches
  its readers before returning rather than after a sleep. A spawned CLI's
  assertions are therefore about this CLI rather than about what the host
  happens to have installed or how fast it happens to be. The claim is
  about that environment and not about the whole suite: the exec tests
  drive commands through the shell and the EPIPE test reaches for `head`,
  so those additionally use POSIX utilities, through `sh` or by absolute
  path, and the shell loops they run are POSIX constructs rather than
  `seq`.

- `probe`: restore now runs in the pipeline's
  own `finally` as a backstop, so a thrown error mid-mutation (not just
  a normal return) still restores and hash-verifies the target before
  re-throwing; `--pre`/`-t` run in the invocation cwd instead of the
  containment root, so a probe from a subdirectory of a monorepo sees
  the same cwd its test command normally would; a non-zero `--pre` exit
  in either the baseline or the mutant run is `inconclusive`/
  `pre_failed`, never a verdict; a marker found under the lock is always
  treated as an unfinished probe regardless of its recorded pid (the
  lock already excludes a second live probe, and pids recycle);
  `--file`/`--link` are resolved with `realpath` before both the
  containment check and the lock/marker key, so an in-repo symlink to an
  outside file can no longer bypass containment; a `-p` patch that
  touches any path other than `--file` (checked via `git apply
--numstat` after the dry run) is `mutant_not_applicable` instead of
  silently mutating extra files with nothing to restore them; the lock
  directory is uid-scoped (`agent-primitives-<uid>/locks`) and created
  `0700`, and one that exists but is not owned by (or writable by) the
  current user is `inconclusive`/`lock_unavailable` instead of a raw
  filesystem error; `mutation_probe.result` now stays within
  `killed`/`survived`/`inconclusive` (the detail moved to `reason`); the
  baseline, test, and dry-run exec log paths are folded into the
  envelope's `logs`; a whole-line `-r, --replace` mutation preserves the
  target line's own CRLF terminator instead of silently downgrading that
  one line to LF; and `-p` combined with `--allow-outside` is now a
  usage error instead of a scratch-dir path that always fails.

- `probe`: the target is backed up (and the backup verified against its
  pre-mutation hash) immediately, before the baseline ever runs, instead
  of afterward; a target rewritten by the baseline itself (a formatter
  or codegen step) is caught by a post-baseline re-hash and reported as
  `inconclusive`/`target_changed_during_baseline` before any mutation or
  marker exists, leaving the target exactly as the baseline left it. A
  missing `--file` is `usage_error`/`file_not_found` (naming the path)
  instead of an uncaught filesystem error surfacing under an unknown
  command. `mutant_not_applicable` always carries a one-line reason
  (line out of range, substring not found, an identical replacement, or
  why a patch did not apply) and always returns its dry-run log paths,
  including the baseline's own `--pre` log; the mutant-phase `pre_failed`
  path now also reports `mutation_probe` with its real
  `restored_verified`. The `SIGINT`/`SIGTERM` handler now kills the
  in-flight `--pre`/`-t` child (via a new, additive `signal` option on
  `execCommand`) before restoring, instead of leaving it running after
  the process exits; the `finally` backstop's warning names the error
  that actually triggered it. The in-flight backup's name is now claimed
  atomically (`O_EXCL`) instead of via a check-then-copy that could race
  two sessions in the same log dir. The lock directory check now
  validates every level it had to create (not just the leaf) for
  ownership and permissive mode, since a level above the leaf sits
  directly under a shared, world-writable `/tmp`. `doctor`'s stale-marker
  hint, and the marker-recovery path itself, only promise auto-recovery
  when the backup still exists; when it is gone, both name the marker
  file for a manual delete instead. The baseline phase now reports its
  own `timedOut`, so a killed baseline is distinguishable from one that
  genuinely failed.
- `probe`: stale-marker recovery now hashes the recorded backup and
  requires it to match the marker's own pre-mutation hash BEFORE copying
  anything over the target. A corrupt, truncated, or foreign backup was
  previously written over the target first and only found out afterward,
  destroying the only remaining copy of the mutated file while reporting
  `stale_probe_marker` as though nothing had been touched; the refusal now
  names both the backup and the marker file and leaves the target alone.
  A failing baseline that also rewrote the target keeps its backup (named
  in a warning) instead of discarding the only copy of the pre-baseline
  content silently. A post-apply hash mismatch is
  `inconclusive`/`apply_hash_mismatch` carrying `mutation_probe` with its
  real `restored_verified`, instead of throwing out of `probe()` and
  surfacing as `status: "error"` under an unknown command. A `-p` patch
  that touches a second path is now diagnosed by `git apply --numstat`
  before the scratch dry run, so a patch modifying another file that
  exists in the repository is reported as touching paths other than
  `--file` rather than as a patch that did not apply. The exported
  `probe()` no longer ends the host process on `SIGINT`/`SIGTERM` unless
  the caller opts in with `exitOnSignal` (the CLI does); the emergency
  restore and lock release happen either way.

- `exec`: commands run in a process group of their own (`detached`), and
  both `--timeout` and `options.signal` signal that whole group (the
  timeout with `SIGTERM` then `SIGKILL` after a grace; the abort path with
  `SIGKILL`, see the entry above). A worker the command spawned no longer
  survives the kill while holding the run's stdout and stderr open, which
  stretched a bounded run to the descendant's own lifetime and left a
  process writing to a probe's target during the restore. Settling is
  driven by the command's own `exit` plus a bounded flush grace rather
  than unconditionally by `close`, so a descendant in a process group of
  its own cannot hold the call open either. `ExecResult` is unchanged
  apart from the additive `aborted`.

- `doctor`: the stale-probe-marker check resolves both the current
  repository's containment root and the marker's target path before
  comparing them, so a symlinked ancestor (`/tmp` against `/private/tmp`,
  a symlinked checkout) no longer reports "no stale probe markers" while
  one is sitting there.

### Added

- `verify` subcommand core: resolves each named check (`-x` override wins,
  else `package.json` `scripts[name]` as `npm run <name> --silent`, else
  `skipped`), runs `build, typecheck, lint, test` by default (or the `-c`
  list, deduplicated preserving the first occurrence, in order), through
  `exec.ts` with a per-check timeout and log file. Every resolved check
  name is validated against a conservative pattern before any command is
  built; an invalid name is `status: "usage_error"`, exit `2`, never run.
  Shell exit `126`/`127` maps to `status: "error"`, never `"fail"`.
  `--fail-fast` stops after the first check that fails or errors; a
  skipped check falls through instead of stopping the run. When every
  requested check resolves to `skipped`, the run is `status: "error"` with
  `reason: "nothing_verified"`, never a silent pass. Detector selection is
  by output shape first, command text only as a tiebreaker among shape
  matches, and only when it names exactly one of them; otherwise the
  generic detector is chosen and a warning lists the shapes seen. v0 wires
  the `generic` detector (parses no failures out of the text itself), with
  the selection seam left open for tool-specific detectors. The failures
  invariant is enforced once, centrally, for every detector and for both
  `fail` and `error` checks: a check with zero parsed failures always gets
  one synthetic failure entry (naming `timedOut`, or the exit code, plus
  output tail) instead of shipping an empty `failures` list, and an
  `error` check always reports at least one `summary.errors`. A detector's
  own warnings, and a log file the run could not write to, are merged into
  the top-level `warnings`, prefixed with the check name. `--max-failures`
  (a positive integer, default 20) caps each check's own `failures` list,
  failures-first; a cut is reported via `truncated: true` and the full,
  uncapped result is written to the log directory.

- `probe` subcommand (`inplace` isolation): the full mutation-probe
  pipeline (lock, containment, stale-marker recovery, baseline, apply,
  `--pre`/test, restore, hash verification, classify) for all three
  mutant forms (`-r, --replace`, `-M, --match` with `-w, --with`,
  `-p, --patch` via `git apply`). A per-target lock (`src/lock.ts`,
  `O_EXCL`, stale-pid reclaim) outside the repository serializes
  concurrent probes on the same file; an in-flight marker written before
  mutation lets the next invocation recover automatically from a
  `SIGKILL`/crash mid-mutation, or refuse with `stale_probe_marker`
  naming the backup path when it cannot prove that recovery is safe.
  Restore runs on normal completion, on any thrown error, and on
  `SIGINT`/`SIGTERM`; a failed restore is terminal (`restore_failed`,
  exit 2, never a `killed`/`survived` verdict). `doctor`'s `checks`
  gained a `stale-probe-marker` entry for the current repository.

- `probe`'s `worktree` isolation (now the default `-i`): the mutation
  runs inside a detached git worktree, never the working tree itself.
  Every git invocation this mode makes runs through an argv array with
  no shell involved (the same runner `-p, --patch` already used), so a
  `--file`, `--log-dir`, or `--link` value reaches `git` as one opaque
  argument regardless of its characters. Each run gets its own scratch
  subdirectory under `--log-dir` (`<log-dir>/wt-<random>/`), never a
  fixed name reused across invocations that happen to share `--log-dir`.
  The worktree is synced to the actual working tree state, not just
  `HEAD`: tracked modifications are captured with `git diff HEAD
--binary --output=<scratch file>` (written by git directly to that
  file, never through this process's own output capture) and replayed
  with `git -C <worktree> apply --allow-empty` -- run unconditionally,
  even against an empty diff, so a clean tree and a dirty one exercise
  the same steps; the file count reported in `isolation.syncedTrackedFiles`
  comes from a separate `git diff HEAD --numstat -z`, never from the
  diff's own text. Every untracked, non-ignored path (`git ls-files
--others --exclude-standard`) is synced by its own type: a regular
  file is copied, a symlink (dangling or not) is recreated as a
  symlink, a directory that is itself a git repository is skipped with
  a warning, any other entry is skipped with a warning naming it, and
  a path inside `--log-dir` itself is never treated as a source (decided
  by where the entry itself sits, so an untracked symlink that merely
  points into `--log-dir` is recreated like any other symlink).
  `isolation.syncedUntrackedFiles` counts the `ls-files` entries acted
  on, not the files that ended up on disk. A gitignored `--file` is
  never synced by either sync step, and probing one under `worktree`
  fails fast with `reason: "target_not_synced"`. `--allow-outside`
  combined with `-i worktree` is a usage error
  (`worktree_allow_outside_unsupported`) rather than a raw path or hash
  failure. Every `node_modules` directory or directory symlink (a
  hoisted or workspace-linked install included) up to 3 levels deep
  (never one nested inside another) is symlinked into the worktree at
  the same relative path, alongside every `--link` extra, reported in
  `isolation.linked`. Any non-zero exit while syncing, or a genuine
  filesystem failure while copying/linking, is
  `inconclusive`/`worktree_sync_failed`, exit 2, never a verdict. The
  whole sync runs under the probe's own abort signal and in-flight
  accounting: every git call it makes is killed when `SIGINT`/`SIGTERM`
  arrives and is waited for before anything removes the worktree
  underneath it, and the untracked-file copy checks the same abort
  between batches instead of running to the end of the listing. A sync
  stopped that way reports `inconclusive`/`aborted`, never
  `worktree_sync_failed`: it is a run that was stopped, not a sync that
  failed (on the CLI the signal handler ends the process first, so the
  result is what a library caller sees). The
  lock and the leftover-worktree marker are keyed on the repository
  root instead of `--file` (two probes on one repository serialize,
  covering the shared, linked node_modules caches, and matching
  `inplace`'s own key whenever `--cwd` is inside a repository); the
  file-keyed in-flight marker from `inplace` is not written at all for
  `worktree`, since nothing in the original tree is ever mutated -- the
  original target's hash is still checked before and after, and a
  mismatch is reported as `worktree_original_tree_modified` rather than
  silently trusted. The worktree is removed on normal completion, on
  any thrown error, and on `SIGINT`/`SIGTERM` (the signal handler and
  the pipeline's own cleanup share one in-flight promise, so neither
  can let the process exit while the other's removal is still running),
  including a signal that lands while the worktree is still being
  synced or while `git worktree add` itself is running: whatever is on
  disk at the path is deleted, then `git worktree remove --force
--force` runs (with the directory gone git accepts a missing
  worktree, and the second `--force` clears the `locked` registration
  an interrupted add leaves behind, which a single `--force` refuses
  and `git worktree prune` skips), then `git worktree prune`, with the
  outcome asserted against `git worktree list` and the disk rather than
  inferred from an exit code; a removal that did not take keeps the
  repository-keyed marker and adds a warning naming the path and the
  manual command. The one state git cannot recover from on its own, an
  entry the add left half-written (its `commondir` still empty, which
  makes every `git worktree` command in the repository fail), is
  cleared by removing that entry from the repository's `worktrees`
  administrative directory, only when it names the probe's own
  worktree. The marker is written before the add runs and records
  the `--log-dir`, so a `SIGKILL` or a crash at any point from there on
  leaves it, along with whatever git had registered by then; `doctor`
  reports a leftover from the marker and from `git worktree list` (a
  marker deleted by hand still leaves the registration reported), and
  the next `worktree` probe on that repository removes every leftover
  of the probe's own scratch shape before it starts, marker or not.
  Only a path of that shape (`<log-dir>/wt-<uuid>/wt`) that git reports
  as a worktree of the repository, or that sits under the recovering
  run's own `--log-dir`, is ever deleted; a marker naming anything else,
  or a leftover that cannot be removed, stops the run with
  `inconclusive`/`stale_worktree`, keeps the marker, and names the path
  and either the manual command or the marker file to delete. Outside a
  git work tree, `worktree` falls back to `inplace` with a warning
  naming the fallback. `doctor` gained a `stale-worktree` check
  reporting a leftover worktree for the current repository, from the
  marker and from `git worktree list`, naming the manual `git worktree
remove --force --force` command. Submodule contents are not synced by
  either sync step; a submodule directory is tracked as a gitlink, not
  walked into.

- Initial package scaffold: the shared envelope module (bounded
  serialization, status-to-exit-code mapping), an `exec` runner with fixed
  output tails, a `hash` helper, commander error interception (usage errors
  become a JSON `usage_error` result, exit 2), and a working `doctor`
  subcommand. `probe`, `verify`, and `init` exist as stubs returning
  `not_implemented`; later releases fill them in.
