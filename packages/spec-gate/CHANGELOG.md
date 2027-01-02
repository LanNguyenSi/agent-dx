# Changelog

All notable changes to `spec-gate` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The skill, the cold-reader role and the roles doc now explain a probe run at
  its first use, by naming the flag it passes: `--probe-commands <file>` on
  `digest` and `lint`, which read the command set from that file of the work
  tree instead of from `.spec-gate/commands.yaml` at `commands_ref`. Step [6]
  of the skill says that a probe run saves the read as
  `review/coldread.probe.md`, archives it as `review/history/coldread.probe.r<n>.md`
  and passes the flag to the final lint as well, and the digest command in the
  skill and in the role says that a probe run passes `--probe-commands <file>`.
  Step [6] also says which file that is, and that a probe run ends after the
  final lint without evidence and without `propose`; step [3] points there. The
  skill and the role say that the briefing of a probe run names the run and its
  command file.

### Security

- What the command line writes to stdout and stderr no longer shows the value
  of `GITHUB_TOKEN`. Paths, refs and names taken from git or the file system
  could print it in messages and reports of most verbs. The token is now
  withheld where the output is written: the line of a message that holds it,
  the whole message when it spans a line break, and each string and key of a
  JSON report that holds it, shown as `(withheld: it holds GITHUB_TOKEN)`.
  `export` withholds the paths it puts into a briefing. The whole stderr of
  git is searched before a line of it is chosen, so a token with a line break
  inside is found; a local git call of `intake` keeps and searches the first
  8 KiB only. Exit codes, counts and comparisons are unchanged.

## [0.13.1] - 2027-01-02

### Security

- The line of git's stderr that a message carries, and the path and pattern of
  an ignore rule, are searched for `GITHUB_TOKEN` before they are cut or
  masked, in its plain, JSON-escaped and masked form. In `doctor`, `propose`
  and the `bindings-log` rule of `lint`, an ignore file path or pattern that
  holds the token is shown as `(withheld: it holds GITHUB_TOKEN)`, so `doctor`
  now reports where it withheld the whole run before. A token that straddled
  the 200 character cut of these fields, or that sat in a non-ASCII ignore file
  path, could be printed in part. The ignore file path is read without git's
  octal quoting, so a non-ASCII path is shown as it is. A line of git's stderr
  that holds a token the mask changes is withheld.

### Fixed

- The cold-reader role, step [6] of the skill and the roles doc let the delta
  step of a probe run open the probe cold reads in place of the real ones. The
  example of a source directory that shares a name with a closed file is
  `src/evidence/`.
- The texts on `independent: false` (lint rule, approval gap and their docs)
  name both reasons: the author's context, and a blind read that took in a file
  closed to it.
- The README and the help of `intake github` name the issue title beside the
  body and the comments.
- The `answer` command in the translator role and in the open-questions comment
  draft carries `--channel` and `--author`, and the help of `answer` says that
  `--accept-recommended` takes no text.
- `intake file` records as `origin` the path of the file it read, taken while
  that file is still open. A source name or a directory above it that is swapped,
  for a link for one, no longer puts the other place into `meta.json`: swapped
  during the read it gives the file name given, swapped later it changes
  nothing. A `..` after a linked directory in the path given is followed as the
  open follows it.

## [0.13.0] - 2027-01-01

### Security

- `intake file` reads the source through one open, so a link put in place
  between a check and the read is not followed, and it refuses a source over
  4 MiB (`source-too-large`). An attachment is opened once without blocking,
  has to be a regular file and is hashed in chunks; one over 256 MiB is refused
  (`attachment-too-large`).
- `doctor`, `approve-check` and `init` look for `GITHUB_TOKEN` in the report
  before it is escaped, and also in text masked earlier, so a token that holds
  a control, format or separator character is withheld again.

### Fixed

- The cold-reader role, the skill and the roles page say that a recursive
  search or glob counts as opening every file it takes in, name the files of
  a spec directory the reader may open and close the rest, `acks.yaml`,
  `evidence/` and `bindings.log` among them, keep `spec-gate lint` and
  `spec-gate status` out of a blind read, and have a blind read that took in
  a closed file record `independent: false`, also when nothing was printed.
  Installed copies change when `spec-gate init` is run again.
- The README names `intake github` where it says how the host token is read,
  and says that the connect, headers and body limits of the HTTP client of
  Node apply beside `SPEC_GATE_GITHUB_TIMEOUT`.
- Two runs that change one spec directory can no longer overwrite each other
  silently: `answer`, `bind`, `lint-ack`, `triage`, `propose` and
  `coldread archive` take the lock file `.<name>.spec-gate-lock` beside the
  spec directory, and the second run is refused with exit 2. A file changed by
  hand between a verb's read and its write is refused and kept. The lock works
  on one machine; a killed run leaves the lock file for a person to delete, and
  an editor takes no lock. The directory that holds the spec directory must now
  be writable for these verbs.
- Documentation corrections, no behaviour change: the `approve-check` diagram
  now lists its optional `--base` and `--api-url` and speaks of the spec root
  of the settings at the default ref (`specs` by default) instead of a fixed
  `specs/`; the formats page corrects where the verbs read the spec root;
  the question format describes the `recommended` option and its reason as
  optional, with the full lint profile warning when one is missing and
  `--accept-recommended` refused on a question without one; and the README
  usage block adds the `closure` options `--head`, `--github-repo` and
  `--api-url`, the `export --check <file>` form, and says which verbs its
  list of git-input options leaves out.

### Security

- **Text from a repository is no longer printed with raw control or format
  characters.** JSON report lines write DEL, C1, format characters and the line
  and paragraph separators as `\uXXXX` escapes (parsing gives the same values),
  and stderr and the text lines on stdout show them, and C0 except newline and
  tab, as `\u{XX}`. In the raw text of a report, joined emoji and soft hyphens
  therefore appear as escapes. The ignore rule that `propose` and `doctor` name
  and the path of `spec-changes-config` now print all of these characters as
  `?`. The `export` briefing and `source/ticket.md` are unchanged.
- **`minimatch` 11.0.33 and `brace-expansion` 5.1.6 in the lockfile.** Lockfile-only update for denial-of-service and cache-poisoning advisories: minimatch 11.0.33 (GHSA-58cg-cf7x-xrp8, GHSA-p9q2-3w37-w9wr, GHSA-69rp-mmxg-f33g and GHSA-x3pc-7mcg-p4r2, moderate; GHSA-j45f-28x4-x885, GHSA-49wm-jrhm-7jr8 and GHSA-2mvf-44v5-7m6v, low), `@isaacs/nonrecursive-glob-match` 1.1.15 (GHSA-69rp-mmxg-f33g and GHSA-5r2g-5pfx-4x5m, moderate); `brace-expansion` follows because this minimatch needs it. Development tools only. No source or dependency-range changes.

## [0.12.0] - 2026-12-21

### Changed

- `spec-gate bind` now builds the new binding from the row's current binding in
  `bindings.yaml` and the options of the call: a field the call gives replaces
  that field, a field it does not give keeps the value the row has (read from
  `bindings.yaml` as it is in the work tree), and a new repeatable
  `--clear <field>` (`selector`, `file`, `fixtures` or `notes`) removes one. A
  script that relied on leaving an option out to drop that field from the
  binding must now pass `--clear <field>` instead. `--clear` of a field the row
  does not have is not an error; `--clear` of a field that is also given, or of
  a name that is not one of the four, is refused with exit 2 and writes nothing.
- `intake file` records in `source/meta.json` an `origin` that no longer
  publishes a local path outside the repository: the source file's path
  relative to the target repository, with forward slashes (the same value for
  an absolute and for a relative argument, and from whatever directory the
  command runs), or the file name alone when the file is outside the
  repository. `origin` is informative only and nothing reads it: files written
  by earlier releases are not rewritten and stay valid, also when their
  `origin` is an absolute path, and `--check` and `--carry-from` keep working
  against them. A local path in an already committed `meta.json` stays there
  until you edit that field by hand.

## [0.11.0] - 2026-12-20

### Added

- `spec-gate init --agents-md` also installs the entry rule into `AGENTS.md` of
  the target directory: new behaviour with open questions goes to spec-gate
  first, specified tasks, bug fixes with a clear target, docs, releases and
  trivial changes go directly to the delivery workflow, and a triage result of
  `no-spec-needed` goes back to it. The text sits between the lines
  `<!-- spec-gate:begin -->` and `<!-- spec-gate:end -->`; the file is created,
  or the section is appended, and only the lines between the markers are ever
  replaced (a differing text is `outdated` or `conflicted` and replaced only
  with `--force`; a fence that is broken, duplicated, reversed, entangled with
  another kit's markers or inside a code block is `conflicted` and never
  written, and so is a file that ends in a code block that is never closed or in
  another kit's open section; the user removes the marker lines of an example,
  or closes the block or section that was left open, and runs `init` again). A
  link, a file that is not
  regular or not readable, a file over 1 MiB, a file that the section would grow
  past 1 MiB and a file that is not UTF-8 are refused with exit 2 before any
  file is written. The report lists
  `AGENTS.md` as one more target, last, with no `harness` field. The ledger
  entries gain an optional `sections` map with the digest of the section text;
  entries of earlier releases stay valid without it. Without the option `init`
  does not touch `AGENTS.md` and nothing about its report changes. Claude Code
  reads `AGENTS.md` only through an import in `CLAUDE.md`, which `init` does
  not write.
- `spec-gate doctor --repo <repo> --default-ref <ref>` reads the repository
  before the first intake and prints one JSON report line
  (`spec-gate-doctor/1`) that says whether the repository is ready to hold an
  approved spec: the review the host enforces on the default branch, an approver
  that is not an agent identity, a `bindings.log` that git would not ignore, and
  a command set and settings present and valid at the default ref. It is
  read-only, writes nothing, and each entry is `met`, `not-met` or `unknown`
  with a reason, `unknown` whenever a source cannot be read; exit 0 only when
  every entry is met. With `--github-repo` and `--branch` (token in
  `GITHUB_TOKEN`, as for `approve-check`) it asks the host the review question
  `init` asks; without them that entry is `unknown`. The code lives in
  `src/doctor/`.

### Changed

- The translator role re-checks every pass what its edits may have made false:
  for each id it added, changed or retired (lint fixes included), the rows that
  cover it, the criteria those rows cover and every statement that names it; for
  each row it added or changed, the statements the row covers; and every
  statement that lists a result, status or limit the pass added, removed or
  renamed. A mismatch is fixed in the same pass or becomes a question. The
  translator file of 0.10.0 is reported as `outdated` by `init`; the ledger
  holds the new output under 0.11.0.

### Docs

- `docs/roles.md` states as a decision that a probe run (`--probe-commands`)
  produces no evidence, neither baseline nor closing, and gives the reason:
  evidence stands for a run of the commands people reviewed at `commands_ref`,
  a probe set is an unreviewed file, and a second, marked kind of evidence
  would have to be kept out of every gate without proving anything the gates
  may use. The section says how to get evidence: merge the command set and
  start again with a new intake of the same ticket file that carries the draft
  over. The refusals it lists now include `drift`, which looks for the probe
  cold read in the work tree, and with `--allow-unmerged` at the commit of the
  default branch alone.

## [0.10.0] - 2026-12-19

### Changed

- The skill (steps [4b] and [8]) and `docs/example.md` give the path to baseline
  and closing evidence with the public tools: `agent-primitives verify` as the
  runner, `plan-evidence --phase closure` for the closing rows,
  `--evidence-append` to keep the lines of an evidence file, and the commits
  at which each kind of row needs evidence. The example continues through the
  test-only commit, the implementation commit and a `closure` report that
  proves both rows. The five notes "not in 0.3.0" in `docs/commands.md`,
  `docs/digest.md` and `docs/lint.md` are removed.
- Node 20 is no longer supported: `engines.node` is `>=22`. Node 20 reached end of life, and no CI job of this repository runs it.

### Fixed

- `approve-check` works from one resolved default ref. The command reads
  `--default-ref` once, takes the spec root of the host adapter from that
  commit and hands it to the check as the new optional `defaultCommit` of
  `ApproveRequest`; the check no longer resolves the ref a second time. A move
  of the ref after that read no longer ends as `host-failed` for condition 6
  when `specs_root` differs: before the lint reads the ref it is the lint's own
  verdict, after it `default-ref-moved`. The comparison after the final lint is
  unchanged, so a commit handed in that the ref does not name is never
  approved. A spec directory that fits only the new root is refused for the
  layout of the commit the command read. A ref the command cannot read hands
  on no commit and the check resolves it itself, as before, as does
  `checkApproval` without `defaultCommit`.

## [0.9.0] - 2026-12-18

### Security

- The error list of a document holds at most 1000 entries in all, over the
  existing limit of 100 for `forbidden-character` and for
  `context-heading-lookalike`. A longer list ends after 1000 with one
  `too-many-errors` error at `$` that states the total.
  Before, a text with the same fault on every line (170,000 prose lines under
  `## Goal`, or 60,000 bad test-plan rows) gave an error list as long as the
  text. A document over the limit is still refused, and a list of
  1000 entries or fewer is the same as before, in the same order. A message
  that prints "N error(s)" prints the number listed.
- `intake file --carry-from` refuses a file of the old spec over the 4 MiB
  limit of the files of a spec directory before loading it (`carry-file-invalid`
  for a carried file, `carry-source-differs` for `source/meta.json` and
  `source/ticket.md`), naming the file, its size and the limit. Every other
  refusal of the carry-over is unchanged.
- `intake file --check` refuses as `meta-unusable` a link at `source/`, at the
  spec directory or at a directory of the spec root, and names the link. Before,
  only a link at `meta.json` itself was refused, and `meta.json` was read through
  a link above it. A missing directory is still `meta-missing`.

### Fixed

- The check of `approve-check` resolves `--default-ref` once. It read the ref
  a second time right after validating the git inputs, so a ref that moved
  between the two reads left the report's `reference` and the checks on the
  first commit (the `--base` ancestry, the diff base) on another commit than
  `default_commit`. The check now works from the one commit the first
  resolution gave. After the final lint, which resolves the ref itself, it
  reads the ref once more to compare: a ref that moved and still differs then
  fails condition 4 (`default-ref-moved`, or the lint's own code when the moved
  ref makes the lint fail first). Without `--base`, `reference` and
  `default_commit` are always the same commit. The refusals for a ref that does
  not resolve, an invalid ref name and a `--base` that is not on the default
  ref keep their messages and exit code. The other commands that resolve git
  inputs are unchanged.
- A `static` test-plan row whose `bindings.yaml` entry carries a `selector` is
  judged the same by `lint`, `plan-evidence` and `closure`. The selector an
  envelope of a row must carry is `null` for a `static` row whatever its
  binding carries and the binding's selector otherwise, now read through the
  one shared `expectedSelector` of `src/lint/commands-at-ref.ts` that
  `rowTemplate` already followed. Before, `stale-evidence` called such a row's
  `baseline` envelope with `selector: null` stale (`selector-mismatch`) while
  `closure` counted that envelope and `plan-evidence` planned `null` for the
  row, and an envelope carrying the binding's selector was fresh for lint but
  ignored as `selector-mismatch` by closure. A `static` row is never
  selector-bound either, so the selector of its binding no longer makes
  `stale-evidence` report `command-unknown` (a selector-bound row with no
  command carrying `{selector}`) for a row whose command is its
  `check_command_ref` entry; a `static` row naming no command of the set is
  still reported by `static-command-unknown`. Rows of every other kind are
  unchanged.

## [0.8.0] - 2026-12-17

### Security

- No `git` process of spec-gate gets `GITHUB_TOKEN` in its environment any
  more, on every path that starts git (the lint and digest reads, the intake
  `ls-remote` and fetch). A credential helper that read the token from the
  environment is not given it; configure it with its own credential source.
  Other variables, such as `GH_TOKEN`, are passed on unchanged.

### Added

- `spec-gate drift --allow-unmerged` accepts a `--to` that is not on
  `--default-ref`, to ask for drift before the work is merged. The spec, test
  plan and bindings are then read from the `--default-ref` commit alone and the
  work tree copies are not compared, so a `bindings.yaml` that `spec-gate bind`
  changed on the branch does not refuse, and an edit of these files in the work
  tree or on the branch changes nothing; the spec directory is still located by
  name in the work tree, and a symbolic link among its parents is refused
  (`spec-dir-invalid`). Every other refusal stays, and the report says
  `allow_unmerged: true` so that it is not read as a check of merged work.
  Without the flag the command and its report are unchanged.
- `spec-gate closure --at-head` judges exactly what the evaluated head commit
  holds: it refuses (`worktree-not-head`) unless the spec directory equals the
  head's byte for byte, refuses (`spec-changed-on-branch`) unless `spec.md` and
  `testplan.yaml` at the head are the copies the merged spec commit holds (a
  branch that changes its own spec needs it merged first), and then runs the
  `bindings-log` check with that head from the merged spec commit and, when
  `--start` is another commit, from `--start` as well. A binding changed by
  hand instead of through `spec-gate bind` is refused (`bindings-log-failed`,
  naming finding codes only; `bindings-log-not-checked` when the check could
  not run) before the work is merged and after a merge commit, a squash merge
  of the work and a squash merge of the spec. Not found: a hand-written bind
  entry with a valid hash chain, and, when the spec was squash or rebase
  merged, a hand edit that landed before or with the latest change of `spec.md`
  or `testplan.yaml` on the default branch; `docs/closure.md` says why.
  Without the flag the report and the exit code are unchanged.
- `spec-gate plan-evidence <spec-dir> --phase baseline|closure --repo <dir>
  --default-ref <ref>` prints one JSON line (`spec-gate-evidence-plan/1`) that
  tells a runner outside spec-gate which command to run for which test-plan
  row: the command name, the argv template with `{selector}` still in it, the
  selector, the `commands_digest` an envelope must carry and the evidence file,
  plus `base_commit`, `commands_ref` and the discovery argv. A row that cannot
  be planned is listed under `blocked` and the exit code is 1; a
  `commands_ref` that is not on `--default-ref` is refused. It runs no command
  and writes nothing. The skill step [4b], `docs/commands.md` and the example
  describe it as the input of the host runner.
- `spec-gate lint-ack <spec-dir> <rule> <id>... --reason <text>` takes several
  IDs of one rule and writes one entry per ID in one replace of `acks.yaml`. An
  ID that is refused (blank, already acknowledged, given twice) refuses the
  whole call and leaves the file byte for byte as it was. The format of
  `acks.yaml` is unchanged and a call with one ID behaves as before.
- `SPEC_GATE_GITHUB_TIMEOUT` sets the time one GitHub request may take, in whole
  seconds from 1 to 3600 by the rule of `SPEC_GATE_GIT_TIMEOUT` (default 10
  seconds), for `approve-check`, `closure --github-repo`, `init --github-repo`
  and `intake github`. A value that is set but empty or out of range is refused
  with exit 2, naming the variable and not the value. `init` and `intake
  github` print the error of a request that ran out of time and name the
  variable in it; `approve-check` and `closure` still show `host-failed`. The
  timers of the built-in `fetch` of Node (connect, response headers, a body
  that stops coming) are not affected by the variable, and an error from one of
  them says so. A request is still not repeated.

### Changed

- **BREAKING:** `unproven` and `stale-evidence` are errors, not warnings, when
  the status gate is open (status `proposed`, or `--final`); in a plain lint of
  a draft they stay warnings. `propose`, `approve-check` and the final lint
  refuse a full spec with a stays-green row that has no fresh passing baseline
  envelope, and `stale-evidence` without git inputs gives a `rule-skipped`
  error under `--final` like the other error rules. Neither rule can be
  acknowledged any more, in any mode: `lint-ack` refuses them, and an entry for
  them in an existing `acks.yaml` is an `ack-invalid` error; delete the entry
  and gather the baseline instead. After a `bind` that changes the selector of
  a stays-green row, gather the baseline again for the new selector (in a
  clean checkout at `base_commit`); the old envelope carries the old selector
  and is stale; the bind affects every row that has baseline envelopes, not
  only stays-green rows, because every envelope carries its row's selector. A
  stays-green row needs a command with `{selector}` in the command set at
  `commands_ref`: without one it cannot be proposed, and `plan-evidence`
  names the missing command (gathering again does not clear an unknown
  command or an unreadable command set). Upgrade: a spec already proposed or
  merged without a baseline, or with an old acknowledgement of these rules,
  fails `approve-check` until a follow-up commit repairs it. The rule table in
  `docs/lint.md` shows both levels.
- `stale-evidence` reports a row only when none of its baseline envelopes is
  free of every stale cause: a file with a dirty first line and a later clean,
  matching line passes, in either order of the lines. For a stays-green row
  the clean line must also prove it green (`result: pass`, exit 0): a stale
  passing line next to a clean failing or skipped one stays stale, in either
  order, and `unproven` no longer accepts a pass with a non-zero exit. The
  finding about an unreadable command set stays.
- Where a verb reports a git failure, its one stderr line now ends with a
  reason. A call that stays local shows git's own line: the first `fatal:`,
  else `error:`, else `warning:` line from the first 8 KiB of stderr, at most
  400 characters, control characters and format marks as `?`, withheld whole
  when it holds `GITHUB_TOKEN`, an `@`, or `://` with a `?` or a `#`. The two
  calls of `intake` that talk to a remote show no text of git: the message
  names a recognised failure in fixed words (`; reason: the host name of the
  remote could not be resolved`), or says that git's text is not shown and how
  to read it by hand (`docs/commands.md`, "What a git failure message says").
  A call whose exit status is the answer the verb asked for prints nothing of
  its stderr, the reads of the lint do not ask for it at all, and report
  shapes, error codes and exit codes are unchanged. A `--probe-commands` path
  is compared with the case the file system reports, so a spelling of one of
  its components in another case is read on a volume that folds case (it was
  refused with `probe-outside-work-tree`); a file outside the work tree and one
  below a link that leads out are still refused.
- Whitespace and line breaks around `GITHUB_TOKEN` are dropped, so a token
  pasted with its newline works; a value of whitespace only reads as no token.
  A token that is still not usable (a space, a control or non-ASCII character
  inside it) is refused with a message that names `GITHUB_TOKEN` and never
  shows the value. The output guard looks for the trimmed token that is sent.
- Closure with `--github-repo` marks a counted `producer: ci` envelope
  `verified` only when the conclusion of the run it names fits its `result`:
  `pass` needs `success`; `fail` accepts `success` or `failure`; every other
  pair (a `skip` or `error` result, a `cancelled`, `timed_out`, `skipped`,
  `neutral`, `action_required`, `stale` or `startup_failure` conclusion, a
  missing or unknown one) is `unverified`. The host is still asked once per
  distinct `(commit, ci_run)` pair, and each envelope is judged by its own
  result. The conclusion is that of the whole run, so another failing job
  makes a passing envelope `unverified`, and a re-run changes what is read.
  `HostAdapter.ciRunStatus` now resolves to `{ status, conclusion }` (the
  new `CiRunAnswer`) instead of the bare status; an adapter of your own must
  return the object, and an answer of any other shape is `host-failed`.
- `producer: host` envelopes set `self_reported` in closure and raise the
  `self-reported` lint warning, like `local`; the warning message names the
  producer found.

## [0.7.0] - 2026-12-16

### Security

- The digest (`digest`, and with it `propose`, `approve-check`, `export` and
  `closure`), the work tree reads of `propose`, the work tree comparison of
  `export` and the `meta.json` read of `intake file --check` now read a file
  the way the lint does: a link at the name is refused by the open itself, and
  the type and the size (at most 4 MiB) are checked on the open file before a
  byte is read. Between the check and the read, a file could be swapped for a
  link before. All of them, the lint, the `.git` gitdir file and the init
  ledger share one function; the last two keep their own limits. On a platform
  without `O_NOFOLLOW`, such as Windows, the name is looked at before the open.
  `intake file --check` refuses a `meta.json` that is a link, not a regular
  file or over the limit with the new code `meta-unusable`.

### Fixed

- `propose` refuses when `bindings.log` is committed at `HEAD` and missing in
  the work tree. It created a new log before, which dropped the committed
  propose entry. It also refuses a file over 4 MiB, naming the file and the
  limit.

## [0.6.0] - 2026-12-15

### Added

- `review/coldread.md` frontmatter gains two optional keys that record how
  the cold-read loop ended: `round` (a positive integer, 3 being the cap of
  the loop) and `open`, a mapping of exactly `high` and `medium` with
  non-negative integer counts. The new lint rule `coldread-outcome` (warning,
  gated, full profile, acknowledgeable with id `open`) warns when the read
  leaves open findings, with a distinct message once the round reaches the
  cap, and when the keys are missing so the counts are unknown; a read that
  names zero open findings raises nothing. `spec-gate status` gains an
  additive `coldread` field read from the work tree: `{round, open}` with
  `null` for a key the file leaves out, absent when there is no cold read.
  `parseColdRead` splits the required keys (`digest`, `independent`) from the
  optional ones; unknown keys are still refused.
- `spec-gate answer` takes `--provisional [--until <text>]` to record a working
  answer and `--confirm` to make a provisional answer final. A provisional
  answer can be answered again; the replaced answer moves into an optional
  `history` list on the new one (oldest first), and `--confirm` keeps the text,
  records the confirming channel, author and time, and clears the flag. A final
  answer is still refused with `already-answered`; `--confirm` on a final or
  unanswered question is refused as `not-provisional`. `questions.json` gains
  the optional answer keys `provisional` (only `true`), `until` (only with
  `provisional`) and `history`; none reaches `spec.md`, so no digest changes.
  The `counts` of `questions` and `status` gain `provisional`, and the new lint
  rule `dc-provisional` (warning, gated, full profile, ackable) warns once per
  DC that rests on a provisional answer.
- `spec-gate coldread archive <spec-dir> [--probe]` moves the cold read of a
  draft spec to `review/history/coldread.r<n>.md` (the probe artefact to
  `coldread.probe.r<n>.md`) before the next round saves a new one. `n` is the
  `round` the file records, or one more than the highest archive number of its
  kind when it records none. An existing archive is never replaced; a missing
  source, a spec that is not a draft, a spec directory that is not
  `<root>/<name>` and a cold read that does not parse are refused with exit 2.
  The lint, `digest`, `status` and the probe-artefact checks never read
  `review/history/`. The init ledger gains an entry for 0.6.0.

### Changed

- The cold-read procedure reads blind first: in every round the cold-reader
  excludes `review/` from its input, reports the findings it sees and fills
  `round` and `open`. From round 2 a separate delta step (the main agent, or
  the cold-reader as a second pass) compares the new read with the archived
  previous round and records which earlier findings are fixed. The main agent
  archives the previous round with `coldread archive` before saving the new
  read. The skill, the cold-reader role file and the docs follow, and the skill
  names `answer --provisional` and `--confirm`.

## [0.5.0] - 2026-12-14

### Added

- `status` now prints an `error_details` field next to `errors`: one
  `{code, file}` entry per error, the `file` being the spec-dir-relative name
  the read failed on (`spec.md`, `testplan.yaml`, `questions.json`,
  `triage.json`, `bindings.yaml`, `bindings.log`, `acks.yaml`). The two lists
  always have the same length and order; `errors` and the format
  `spec-gate-status/1` are unchanged.
- `spec-gate digest` and `spec-gate lint` take `--probe-commands <path>`
  (probe mode): the command set is read from that file in the work tree
  instead of `.spec-gate/commands.yaml` at `commands_ref`, through the same
  hardened reader as the spec files (inside the work tree, no symbolic link
  below its top level, 4 MiB, strict UTF-8; `probe-outside-work-tree` is a new
  digest error code). `digest` keeps stdout as the bare digest line and writes
  one stderr line with the file and its `sha256:<hex>`; the lint report gains
  `probe: true` and `probe_commands_sha256` only in probe mode, and its cold
  read is `review/coldread.probe.md`. A probe result is never accepted by
  `propose`, `approve-check`, `export --format ow` or `closure`, which take no
  such option. Without the option nothing changes.
- `propose`, `approve-check`, `export --format ow` and `closure` refuse with
  `probe-artefact-present` while the spec directory holds an entry at
  `review/coldread.probe.md` (a file, a link or a directory), the cold read of a
  run against a probe command set. `propose`, `export` and `closure` look at the
  work tree, `approve-check` at the commit it judges (condition 4). The code is
  listed in `docs/export.md`, `docs/closure.md` and `docs/approve.md`.
  `intake file --carry-from` does not carry the file.

### Security

- `intake file --carry-from` refuses a source file that has more than one hard
  link (`carry-source-invalid`) and opens each file it reads without following
  a link, then checks that the opened file is the one it had checked (same
  device and inode). A path swapped for a link between the check and the read,
  or a hard link to a file outside the repository, is no longer read. On a
  platform without `O_NOFOLLOW` the carry-over is refused instead of reading
  without that guard. A path swapped for a link or for another file in that
  window is refused as `carry-source-invalid`.
- `intake file` and `intake github` now check the layout of the repository
  before the first fetch, both for the repository found from the current
  directory and for `--repo`, with the check `digest` and `lint` make: a `.git`
  entry that is a symbolic link or a gitdir file that leads to another git
  directory, or a common git directory inside the work tree, is refused as
  `repo-invalid`. A linked worktree and a separate git directory outside the
  work tree are still accepted. The check compares paths in the form the file
  system reports (`realpath.native`), so a spelling in another case on a
  case-insensitive volume no longer makes a gitdir file that names the right
  directory look like it names another one; this applies to `digest` and
  `lint` too. The check needs git 2.31 or newer for `--path-format=absolute`,
  which the existing requirement of git 2.38 for the other protections already
  covers.
- `intake file --repo` and `intake github --repo` are now strict. A directory
  that is not inside a git work tree is refused as `repo-invalid` before any
  fetch (in 0.4.0 it ended as
  `no-remote`, or as `meta-missing` with `--check`). A work tree whose `.git`
  file leads to a bare or foreign git directory, which git gives no top level
  for, is refused as `repo-invalid` too; 0.4.0 accepted it and recorded the
  base commit of that git directory's remote. A layout lookup that times out
  is `repo-invalid` as well. From the current directory, a layout git refuses
  or times out on, in a directory with a `.git` entry on the way up, is
  reported as `repo-invalid` with the reason, not as the hint to pass
  `--repo`. `intake github` now reports input errors (`bad-github-input`, the
  token, the reader) before directory errors.

### Changed

- The rule for a repository path that reaches a git read is now one function,
  `isRepoPath` in `src/git/repo-path.ts`, used by the lint git primitives, the
  bindings and tree readers, the closing check and the ignore check. Before,
  four copies of the rule had to be kept in step. The accepted paths are
  unchanged.

### Docs

- `docs/roles.md` gains "Trying spec-gate before you have a command set": what
  steps [0] to [5] give without a command set, how `--probe-commands` lets a
  team run the cold-read loop and the final lint, what a probe run proves and
  what it never proves, and that evidence stamping is out of scope.
- `docs/export.md` now says that `export --check` needs no git and no
  merge: it reads `spec.md` and `testplan.yaml` from the work tree, so it
  works on a draft spec directory, and a bare `AC-1` in a slicer return
  never stands for a qualified `tiny-valid#AC-1`. The merged mode states
  the order of its two draft refusals: `not-merged` first (the files of
  the spec directory are not the ones at `--default-ref`), `not-proposed`
  only for a spec merged unchanged at `--default-ref` whose `status` is
  not `proposed`. Behavior is unchanged.

## [0.4.0] - 2026-12-09

### Changed

- `SPEC_GATE_GIT_TIMEOUT` now sets the limit of every git call of every verb
  that starts git, not only of `intake file` and `intake github`. The default
  stays 30 seconds for those verbs and 15 seconds for the two intake verbs, and
  `--git-timeout` still wins over the variable on the intake verbs. Upgrade
  note: a value that is set but empty or out of range (anything but a whole
  number of seconds from 1 to 3600 in plain decimal digits) used to be ignored
  by the other verbs and now stops them with exit 2 before their first git
  call, with a message that names `SPEC_GATE_GIT_TIMEOUT` and not the value. A
  git call that runs past its limit now says in its message which limit it was
  and which setting changes it.

### Docs

- `docs/formats.md` and the comments in `src/formats/config.ts` now say what
  `signing_keys` does: the key is reserved and not evaluated. `config.yaml`
  keeps accepting it and validating it as a list of distinct non-empty strings
  (an entry may contain spaces, so a fingerprint line is accepted), and nothing
  in spec-gate reads the list, so writing keys into it enables no signature
  check and an empty list skips none; the parser and the validator are
  unchanged. The same page pair is corrected on versions: the quickstart of
  `README.md` and the pasted report lines of `docs/example.md` write
  `gate_version`, and the `--version` output, as `<version>`, the placeholder
  `docs/init.md` already uses, so an example names no release older than the
  installed one. `docs/init.md` and the release notes are untouched, and
  `test/example.test.ts` already normalises `gate_version` before it compares
  the page with the CLI.
- The 0.3.0 release note for `intake github` claimed it writes under the default spec root `specs/` only and does not read `specs_root` yet; that note was corrected to the shipped behaviour: it writes under the `specs_root` of the fetched commit, as `intake file` does. Nothing changed but the note.

### Security

- A git child no longer starts in the scanned repository and no longer finds
  its program by the name `git` alone. Every git call of the lint, the digest
  and intake goes through one runner that resolves an absolute `git` from
  `PATH` itself (an empty or relative `PATH` entry is skipped, and on Windows
  only fully qualified entries count), starts the child in the directory of the
  node binary and points git at the repository with `-C <absolute path>`. A
  repository that ships an executable named `git` can therefore no longer have
  it run, neither on Windows, where the current directory is searched first,
  nor on a system whose `PATH` has an empty or `.` entry.
- A git child now gets a `PATH` of usable entries only, so a helper it starts
  from `PATH` (such as `ssh` during an intake fetch, which git runs inside the
  scanned repository because of the `-C` above) can no longer be reached from
  that repository through a relative `PATH` entry. The child's `PATH` keeps
  only the entries that find the `git` program itself (absolute on POSIX, fully qualified on Windows), joined
  with `:` or `;`: an empty entry, `.` and any other relative entry are
  dropped, an unset `PATH` stays unset, and one with no usable entry has the
  variable removed (an empty `PATH` would make git search the current
  directory). Upgrade note: a caller that relied on a relative `PATH`
  entry to give git a helper (a credential helper, a wrapper) must now place
  that helper at an absolute `PATH` entry, or configure it with an absolute
  path (for example `core.sshCommand` in the user's global configuration naming
  the full path); a relative entry no longer reaches the git child. Tests:
  `test/git/git-env-path.test.ts`.
- The parser error masking of an unknown option's value no longer lets a
  value through when the option name holds a line break. The name is kept as
  given, line break included, and the value is masked: an argument like
  `--na<line break>me=SECRET` is reported as `--na<line break>me=<redacted>`,
  and the short form `-<line break>SECRET` as `-<line break><redacted>`. The
  masked output shape is otherwise unchanged: a name that holds a line break
  but carries no value still comes back as it is. Tests:
  `test/cli-output.test.ts`, `test/cli.test.ts`.
- The scoped `minimatch` overrides under `eslint` and `@eslint/config-array` are
  removed, and with them the now empty `overrides` block: `eslint` 10.16.0,
  `@eslint/config-array` 0.23.7 and `@typescript-eslint/typescript-estree`
  8.74.0 ask for `minimatch` `^11.0.5` and `^11.0.1` themselves and resolve
  11.0.10, the version the overrides asked for, so `package-lock.json` is
  unchanged and the tree still holds exactly one `minimatch`. `package.json`
  only, dev toolchain: no dependency range, no source file and nothing the
  package ships changed.

## [0.3.0] - 2026-12-04

### Added

- Lint rule `red-first-shared-selector` (warning, full profile, ackable): a
  red-first row that shares its `bindings.yaml` selector with another non-static
  row is reported, naming the other row IDs, because closure cannot tell their
  results apart and leaves the row `unproven` with reason `shared-selector`.
- **Approval levels in `.spec-gate/config.yaml`.** `review_enforcement: require | report`
  (default `require`, today's check) says what condition 6 of `approve-check`
  does with a review enforcement the host cannot read: under `report` such a
  path no longer fails the condition, its message says that the enforcement
  could not be verified and that a merge without a review may be possible, and
  the report carries the gap `review-enforcement-unverified`. A path the host
  reads as `not-enforced` and a host that does not answer fail under both
  levels. `approval: required | none` (default `required`, today's check)
  switches the approval off for a repository: with `none`, `approve-check`
  evaluates its eight conditions as always, never reports `approved: true`,
  names the gap `approval-disabled` and exits 1; `export --format ow` starts
  its briefing with the comment line `# not approved (approval: none): ...`,
  and `closure` adds `approval: "none"` to its report and prints `spec-gate:
  closure: not approved (approval: none)` on stderr, without changing a row,
  `ok` or its exit code. Neither verb is gated on an approval. Both keys are
  read at the tip of the default branch only (`export` and `closure`: at the
  `--default-ref` commit); a value outside the list makes the file invalid
  and is never read as a default. Upgrade note: a repository that sets
  neither key behaves as before; the `spec-gate-approve/1` report can carry
  two new gap codes, the `spec-gate-closure/1` report an optional `approval`
  field, and a reader of the `ow` briefing must accept a leading YAML comment
  line. `spec-gate init --github-repo <owner/name> --branch <name> [--api-url
  <url>]` asks the host, with the token from `GITHUB_TOKEN`, whether a review
  is enforced on that branch (a branch-level read of the two sources condition
  6 reads, without a pull request) and adds a `proposal` to its
  `spec-gate-init/1` report: `require` when the host enforces the review or
  reads as not enforcing it, `report` when the host cannot be read, each with
  a reason. A branch with no ruleset and no classic protection at all also
  reads as `unknown`: it holds condition 6 under `report` and gets a `report`
  proposal, while a ruleset that requires a review (readable with any token
  that can read the repository) keeps `require` working. What the install
  refuses about the harness and the target directory is refused before any
  request is sent. It never writes `.spec-gate/config.yaml` and never proposes a
  value for `approval`; without the flags no host is asked and the report is
  as before.
- `spec-gate intake github <issue> --id <spec-id>` creates `specs/<id>/source/`
  from one GitHub issue, read-only: the issue title, body and comments become
  the sections of `ticket.md` (`title`, `body`, `comment-1`, ..., one block
  per section), and `base_commit` and `commands_ref` are set as `intake file`
  sets them, `--branch <name>` included. `<issue>`
  is `<owner>/<name>#<number>`, or the number alone with `--github-repo
  <owner/name>`; a number that is a pull request is refused. It writes under the
  `specs_root` of the fetched commit, as `intake file` does (see Fixed below).
  Every request it makes is a `GET` and one that is not is refused before it
  leaves; it follows no
  redirect, caps a response at 4 MiB and the comment list at 100 per page for at
  most 30 pages, and the token comes from `GITHUB_TOKEN` only: no option takes
  it, an empty value reads unauthenticated with no `Authorization` header, and
  the value is never printed, never sent to another host and never written
  (`token-in-output` stops a run whose written or printed output would carry
  it). A ticket whose sections the line model of the source ledger would read
  differently than written is refused as `section-forged` and nothing is
  written: the composed ticket is read by that model first, and its section
  names must stand on exactly the heading lines the command wrote. So that an
  ordinary issue is written and not refused, a host line the line model reads
  as text that is an ATX heading (whatever its text) or reads as one of the
  section names (`title`, `body`, `comment-<n>`) is written with a leading
  backslash, a line inside a code fence stays as it is, and a text that ends
  inside an open code fence is closed by a fence of the same character and
  length; a section so changed is recorded `"escaped": true` in `meta.json`.
  What a Markdown renderer shows is outside the line model and not covered: a
  setext heading, a heading line that holds only an image or markers, and text
  hidden by a raw HTML block (`<!--`, `<pre>`). A section over the size the
  line model reads is `input-too-large` with its name, before the secret scan
  reads it. A host text that is not well-formed UTF-16 (a lone surrogate) is
  refused first as `source-encoding`, naming the section, so the line IDs in
  `meta.json` are those of the written `ticket.md`. CRLF and CR line endings in
  a body become LF. A comment by someone other than the author of the issue is
  recorded as `"divergence": "no-living-owner"` on that section of `meta.json`,
  as is every comment of an issue whose author is `ghost`; logins are compared
  ignoring ASCII case. The composed ticket goes through the same secret scan
  as a ticket file, so a secret in a comment is `secret-scan` naming the
  pattern and the line of `ticket.md`, and nothing is written. Host failures
  are named codes: `github-unauthorized`, `github-forbidden`, `github-not-found`,
  `github-rate-limited`, `github-redirect`, `github-body-too-large`,
  `github-timeout`, `github-too-many-pages`, `github-shape` and
  `github-request-failed`; exit 0 with nothing on stdout, 2 on any refusal. A
  `meta.json` may now carry `adapter: "github"` and `escaped` and `divergence`
  keys on a section. `docs/commands.md` and `docs/formats.md` describe it.
- `spec-gate questions <spec-dir> --comment-draft <file>` also writes the
  unanswered questions it just reported, in the same numeric ID order, to `<file>`
  as Markdown ready to paste as one comment (per question: its ID as a heading,
  target, class, blocking, the question, its options with consequences, and its
  recommendation with reason), opening with the spec ID and the line that says to
  answer one question per comment and name its ID. It posts nothing, changes no
  file of the spec directory, and writes nothing when no question is unanswered;
  the file must not exist (a link is refused the same way), so a draft someone is
  already answering is never overwritten; that refusal exits 2, and the exit
  code stays 0 or 1 by what the report alone says. `docs/questions.md` describes
  it.
- **`specs_root` in `.spec-gate/config.yaml`: the directory the specs live under.**
  The key names the spec root of the repository (default `specs`, today's
  layout): a repository path in POSIX form, not empty, not absolute, with no
  `\`, no empty, `.` or `..` segment, no segment that starts with `-`, not the
  repository root and neither `.spec-gate` nor `.git` nor anything below them; `docs/specs` is valid, a
  trailing slash or a `./` prefix is not. A value that is no string is
  `wrong-type`, any other invalid value `invalid-value`, and the file does not
  parse. One resolver serves every verb that names the layout: `intake file`
  writes (and refuses an existing source under) `<root>/<id>/source/` and
  `--carry-from` reads `<root>/<old-id>/`; `propose` and `lint` accept a spec
  directory only at `<root>/<name>` (anything else, the old `specs/` included,
  is refused or reported as `spec-off-layout`); `repo-check` looks for
  `log-missing` under the root; `approve-check` (open and `--merged`) judges
  the spec directory against it, and condition 6 asks the host about `<root>/`
  and `.spec-gate/` instead of `specs/` (the GitHub adapter takes the root as
  the option `specsRoot`, set by the verb). The root is read at a reference
  commit and never at the head of a pull request: the tip of the default branch
  for `approve-check`, the `--default-ref` commit for `lint`, `propose` and
  `repo-check`, the fetched head of the remote branch for `intake file`. A new
  `repo-check` finding, `specs-root-moved`, reports a `specs_root` that
  differs between the diff base and `HEAD` while a protected spec (a status
  other than `draft`, or a sibling `bindings.log`) lies under the old root in
  the tree of the diff base, of the default-branch tip or of `HEAD`.
  Upgrade note: a repository that does not set the key behaves as before,
  with these changed texts: the `approve-check` and `propose` refusals and the `bindings-log`
  finding `spec-off-layout` now read "one level below the spec root specs/ of
  the repository" where they read "one level below specs/ at the top level of
  the repository", the `--carry-from` refusal for a value that is no spec ID
  no longer names `specs/`, and the description of the `bindings-log` rule
  names the spec root; the `spec-gate-repo-check/1` report can carry the new
  code `specs-root-moved`, and a reader of the `spec-gate-approve/1` report
  sees `<root>/` in the condition 6 message and detail. The root is set once:
  a repository that already holds proposed or otherwise protected specs keeps
  its root, and moving specs to a new root is not supported, because the
  propose and bind records of a protected spec point at its old path. The key
  can be set while the repository holds no protected spec. `intake file`
  now reads the root from the fetched default-branch commit, so it
  contacts the remote before the refusals that depend on the spec directory
  (`source-exists` and the carry-over checks that read the old spec); an
  attachment that cannot be used and a `--carry-from` value that is no spec ID
  are refused before the fetch and, when both they and `source-exists` hold,
  come first. `answer` accepts a spec directory whose parent is named `specs`,
  and `intake file --check` reads the default root only (in a repository with
  `specs_root` set it fails with `meta-missing`, and says so): neither has a
  trusted commit to read the key at.
  `docs/formats.md`, `docs/approve.md`, `docs/commands.md` and `docs/lint.md`
  describe it.

### Changed

- **`spec-gate init` reports a file of an earlier release as `outdated`, not `conflicted`.** A ledger shipped with the package, `assets/init-ledger.json`, holds the SHA-256 of every file `init` rendered for each harness in each release in which a rendered file changed (0.1.0, 0.1.2 and 0.2.0 so far). A file that differs from the text of this version is hashed (regular file, no link followed, at most 1 MiB) and looked up: when an earlier release rendered exactly those bytes for that path, the target is `outdated` and carries `from_version`, the first such release in the ledger; otherwise it is `conflicted` as before. `outdated` is only reported, nothing is written without `--force` (which replaces it like a `conflicted` file), the run exits 1 and `ok` is false. The overall `status` ranks `conflicted`, then `outdated`, then `written`, then `unchanged`. A missing, oversized or invalid ledger never stops a run: every differing file is `conflicted` and the report carries one `warnings` entry. `npm run init-ledger` (`--check`, `--check --release` once the version is bumped, `--version <next release>`) keeps the ledger in step with the assets, a test fails when the last entry is stale, and `CONTRIBUTING.md` names the step in the release checklist. Upgrade note: the `spec-gate-init/1` report has a new `status` value, `outdated`, an optional `from_version` on a target and an optional top-level `warnings`; the schema name is unchanged. A reader that treats every status other than `conflicted` as success, or that only knows the four old values, must be updated, and a script that reacted to exit 1 as "a file was edited" now also sees it for an unedited file of an earlier release. `docs/init.md` and `docs/commands.md` describe it.

- **`spec-gate digest` and `spec-gate triage` use the 0/1/2 exit scheme of `lint`.** Both exited 1 for every failure. They now exit 0 for a clean run, 1 when an input was read and its content is invalid (`digest`: `spec-invalid`, `testplan-invalid`, `commands-file-invalid`, `command-ref-unknown`; `triage`: a `triage.json` that does not parse or holds a value the format rejects), and 2 for an input that cannot be read, a git failure, a refused write and a usage error (a missing argument, an unknown option), which commander used to exit with 1. One difference from `lint`: an input file that cannot be read exits 2 here, where `lint` reports it as a finding with exit 1 (`digest`: missing, not a regular file, too large, not UTF-8, unreadable; `triage`: missing, a directory or another file that is not a regular file, a symlink, unreadable, over 4 MiB, not valid UTF-8). Upgrade note: a script that tested for exit 1 alone to catch any `digest` or `triage` failure must now treat 2 as a failure too; `docs/digest.md` and `docs/triage.md` list which case exits with which code.

### Fixed

- **`spec-gate intake file` recorded the host default branch, not the integration branch.** A repository that integrates on `develop` got `base_commit` and `commands_ref` of `main`, because intake always read the remote's own HEAD symref; every other verb already takes the branch it measures against as `--default-ref`. `intake file` now has `--branch <name>`: the branch of `--remote` whose head is fetched, validated with `git check-ref-format --branch` (so a name starting with `-` and a name git does not accept are refused with `bad-branch`) before anything is fetched; without the option the remote's default branch is read exactly as before. No verb needs the host default branch any more: `lint`, `propose`, `repo-check`, `export`, `approve-check` (open and `--merged`), `closure` and `drift` follow `--default-ref refs/remotes/origin/develop`, and the short form `origin/develop` is still refused. The docs section "Integration branch other than main" in `docs/commands.md` lists the exact flags of every verb, `docs/commands.md` describes the new option and `docs/formats.md` says which branch `base_commit` and `commands_ref` are the head of.

- **`answer`, `intake file --check` and `intake github` work in a repository that sets `specs_root`.** `answer` accepted only a spec directory whose parent is named `specs`, `intake file --check` looked under `specs/` only (it failed with `meta-missing` under another root), and `intake github` always wrote under `specs/`. `answer` now accepts a spec directory that is exactly the root and one name below the git toplevel (the last segments decide outside a git work tree), `intake file --check` looks for `source/meta.json` under the root, and `intake github` writes under the root of the settings at the commit it fetches, as `intake file` does (it fetches the remote first, even when the directory already exists, and asks the host API nothing before the root is known, so a `source-exists` refusal still costs no API request; a bad `--api-url` or repository name is refused as `bad-github-input` before it). `answer` and `--check` have no reference commit: they read `specs_root` from `.spec-gate/config.yaml` at the git toplevel of the working tree, for the place to look only, and use `specs/` outside a git work tree or without the file; a file that cannot be read or is not valid is refused (`specs-root-unusable`, exit 2) instead of being read as the default. Every verb that judges a spec still reads the root at its reference commit. The skill and the three role files say that `specs/` is the spec root by default, so `spec-gate init` reports an unedited file of this release as `outdated` (the init ledger has a new entry). `docs/commands.md`, `docs/formats.md`, `docs/questions.md` and `docs/roles.md` describe it.

- **`spec-gate bind` refuses a spec directory that is not `<root>/<name>`.** `answer` already did; `bind` rewrote `bindings.log` and `bindings.yaml` in any directory that held a proposed spec, wherever it sat. It now reads the root as `answer` does (`specs_root` of `.spec-gate/config.yaml` in the work tree, default `specs`, for the place only) and refuses with `<spec-dir> must be a spec directory <root>/<name>`.

- **The `bindings-log` rule judged the kind of each bind entry by the head `testplan.yaml` only, and `approve-check --merged` did the same.** A kind changed after propose moved what was accepted: a `stays-green` row relabelled `measurement` let a bind entry set status `new`. A bind entry must now keep to the kind of its row at the anchor and at the head, and is allowed only if both kinds allow it: the anchor kinds come from `testplan.yaml` read from git at the propose commit, or at the diff base when the merged log is the anchor (after a squash or rebase merge), the head kinds from the `testplan.yaml` of the spec directory. Neither alone decides, because the propose entry names a commit the author picks and the head plan is one the author can change: a propose entry that names an earlier draft with a looser kind, or a kind loosened after propose, gives `bind-kind` (in the `--merged` check: `bindings-after-merge`, also after a squash merge), and so does a kind tightened after propose. A TP ID that only one plan has is judged by that plan. A `testplan.yaml` that is missing or does not parse at the anchor is `propose-testplan-missing` or `propose-testplan-invalid` (`anchor-testplan-missing` or `anchor-testplan-invalid` at the diff base).

- **`spec-gate triage` no longer rewrites a file it could not decode exactly, and `lint` no longer imports `state`.** `triage` decoded `triage.json` lossily and read it with no size limit: an invalid UTF-8 byte inside a JSON string became U+FFFD and was written back (exit 0), outside a string it was reported as not JSON (exit 1), and a file of any size was read whole. It now opens the file once without following a link, takes the size from the open file, refuses more than 4 MiB (4,194,304 bytes) unread, and decodes UTF-8 fatally: a file over the limit (`too-large`) or not valid UTF-8 (`not-utf8`, inside or outside a string) exits 2 with the file byte-identical, and the stderr line names the reason. A text of more than 1,048,576 characters under 4 MiB stays a format error (exit 1), and a byte order mark stays not JSON (exit 1). Internally, `bindStatusProblem` moved to `src/formats/layers.ts` beside the kind table and the git blob readers to `src/lint/git/blobs.ts` (`src/state/git.ts` and `src/state/bind.ts` still export them), so no module under `src/lint` imports `src/state`; an ESLint `no-restricted-imports` rule for `src/lint` keeps it so. `docs/triage.md` lists the exit codes, and `docs/lint.md` says how to recover a bind entry that a tightened kind made invalid before the merge.

## [0.2.0] - 2026-12-02

### Changed

- `questions.json` now lets a question of any class carry a `recommended` option and a one-line `recommended_reason`. The parser accepts a recommendation on `blind-spot` and `untestable` questions as it always did on `divergence`, and `spec-gate answer --accept-recommended` answers a question of any class that carries one. A new lint warning `question-recommendation` fires when a question has no recommendation or its recommendation has no reason; it is a warning, not an error, so an existing spec still passes at `--final`. The translator role now gives every question a reasoned recommendation and adds a behaviour default only from an answer (citing the question id) or a cited repository fact that settles the choice, and the cold-reader gained a duty to check that every default with `affects_behavior: true` rests on such a source.

### Upgrade notes

- A `recommended` option is now accepted on a question of every class, and `recommended_reason` is a new optional field. An older `spec-gate` refuses a `recommended` on a non-`divergence` question and refuses the unknown field `recommended_reason`, so write these fields only once every reader of the spec directory runs this version or later. `--accept-recommended` keeps its old behaviour on `divergence` questions.

### Fixed

- **A `bindings.log` that an ignore rule matches no longer goes missing without an error.** `propose` wrote the log and left the spec proposed, but a `.gitignore` rule such as `*.log` (or a `specs/.gitignore`, `.git/info/exclude` or global ignore file) made `git add` skip it, so the spec was committed as `proposed` with no log. Now `propose` asks git, before it writes anything and after the existing-log check, whether `specs/<name>/bindings.log` would be ignored (the exit status of a plain `git check-ignore`, never `--no-index`) and refuses, naming the ignore file, the line and the pattern, with the fix: an exception such as `!specs/*/bindings.log`. The `bindings-log` rule reports `log-ignored` for a log that exists in the work tree, is not tracked and is ignored (a tracked log is never reported), at `proposed` and under `--final`; `repo-check` reports `log-missing` (path of the `spec.md`) for a spec that `HEAD` adds or changes under `specs/<name>/` with status `proposed` and no regular `bindings.log` beside it in the `HEAD` tree, with a hint to look at the ignore rules. Upgrade note: a repository whose ignore rules matched the log now has `propose` refuse (add the exception first), a lint run on a proposed spec with an untracked, ignored log now reports `log-ignored`, and a pull request that adds a proposed spec without its log now fails `repo-check` (and `approve-check` condition 8) with `log-missing`; a proposed spec that was merged without a log and is not changed is not reported. `docs/lint.md`, `docs/formats.md` and `docs/commands.md` describe all three.

### Docs

- `docs/closure.md` says how the evidence of a `red-first` row has to be made so the closing check counts it: the tests of the row go into a commit that changes no production file, before the commit that turns them green, with the red run recorded at that commit, and the work reaches the default branch by a merge commit or a rebase, because a squash drops that commit and the report then lists its red envelope as ignored `not-on-head` with the row `unproven` (`no-counted-evidence`, or `no-red` when a `pass` was recorded again at the squashed commit). `docs/example.md` shows the two commits and the non-squash merge in the worked example. No behaviour changed; `test/closure/docs.test.ts` pins the sentences.

### Security

- **`minimatch` 11.0.10 in the dev toolchain** (GHSA-cf2h-pxjq-68xw, high; GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75, moderate; all affect `<= 11.0.7`): the scoped `minimatch` overrides under `eslint` and `@eslint/config-array` now ask for `^11.0.8` (was the exact `11.0.4`), so the lockfile resolves 11.0.10 (was 11.0.4). Lockfile and override only; no application code changed.

## [0.1.2] - 2026-12-01

### Added

- `spec-gate source-lines <spec-dir> [--json]`: a read-only, offline verb that lists the units of `source/ticket.md` with the source line ID, the position (the number in the ID, not a file line), the file line, the kind and the normalised text, so the discoverer, translator and cold-reader quote line IDs without counting lines by hand. Text mode prints tab separated rows with the control, format (bidi, zero-width) and separator characters of the untrusted ticket escaped as `\u{XX}`; `--json` prints one `spec-gate-source-lines/1` line. It refuses (exit 2) a spec without `source/ticket.md` (`--no-raw`), a ticket that is a link and a ticket whose IDs no longer match `source/meta.json`. `splitSourceLines` returns the file `line` of every unit; `source/meta.json` and the IDs are unchanged. The skill and the role files name the verb where they ask for line IDs.

### Changed

- `approve-check` condition 4 now reads the default ref again after the final lint and fails with `default-ref-moved` when it no longer resolves to the commit the check started with (in open and merged mode; `git-failed` when it cannot be read), because the lint resolves the ref on its own and a ref that moved meanwhile measured another base. `lint-failed` and `lint-errors` are reported before this check, so a ref that moves and makes the lint fail shows as a lint failure; a ref that moves and returns to the same commit during the lint is not seen. Upgrade note: a check that raced a fetch of the default ref now reports condition 4 as failed with `default-ref-moved`; run it again.
- `closure` no longer reports a `red-first` row as `proven` (`red-then-green`) when its selector is bound to another non-static row: such a row is `unproven` with reason `shared-selector` and the report's `ok` is false, because a selector shared by several rows (typically a test file) cannot show which test was red, so one whole-file `fail` and one whole-file `pass` proved every row bound to it. A `stays-green` row, a verdict other than `red-then-green`, and a `static` row are unchanged; per-test selectors are not supported, and `docs/closure.md` states the limit (the new reason code is in its per-kind table); the translator role and the skill now tell the binder to give each `red-first` row a selector no other non-static row uses. Upgrade note: a closure run that passed with several `red-first` rows on one selector now exits 1 with `shared-selector` on each of them; bind each row to a selector no other row uses and re-run the evidence to get `red-then-green` again.
- `closure --github-repo` refuses, as `ci-pairs-too-many` (exit 2), a run whose counted `producer: ci` envelopes name more than 100 distinct `(commit, ci_run)` pairs, before the first host call; the message names the cap and repeats nothing from the evidence. Upgrade note: a closure run with `--github-repo` over more than 100 distinct pairs now refuses instead of asking the host for each; duplicates of one pair count once, and a run without `--github-repo` is unchanged.
- The cold read is now a bounded loop: findings carry a severity, the loop ends after a round with no high or medium finding and at the latest after the third round, and findings left stay in `review/coldread.md` for the approver. From the second round the cold-reader gets the previous cold read and the diff of the normative layer (a delta read) and records the read in a body line (`Read: full` or `Read: delta, round <n>, previous digest sha256:<...>`); the file format, the lint and the approval check are unchanged. Upgrade note: no action is needed; the read line and the severities are conventions of the role file, which `spec-gate init` refreshes.

### Security

- `init` narrows the window in which a swapped directory goes unnoticed: after each write the file is checked by three path lookups (the path is resolved, the device and inode of what the resolved path names are taken, and the file is read back at its path, a link at its own name never followed), and the read-back must have that device and inode, the planned size and exactly the planned bytes. A swap that falls after the identity is taken, other bytes or another file at the path the read-back reaches, a link, a FIFO or an unreadable file at the path now end with `write_failed` for that file (relative path only, files already written listed) where the run could report `written`. Upgrade note: a rare `write_failed` on a busy tree means another process changed the file between the write and the read-back, so re-run `init`. Still unnoticed, because the lookups are by path and `O_NOFOLLOW` covers the file's own name only: a directory that becomes a link between the resolution and the taking of the identity and stays one for the read-back (any bytes at the path inside), and the planned bytes put at the checked path by the same party (see `docs/init.md`).
- `approve-check --merged` condition 4 now measures the approved head's own `bindings.log` and `bindings.yaml`. Before, the runs of the `bindings-log` rule compared the tip with the logs and never the head's bindings with the head's log, and after a squash or rebase merge no run read the anchor of the head's log at all. So a pull request whose head carried bindings changed by hand was approved once a later commit of the default branch put the bindings back to what the log replays, and one whose log was rewritten to name another commit as its propose commit, or to hold a bind entry the open mode refuses, was approved outright. The head's log is now held to the open mode's checks. Its propose entry names a commit of the repository that is an ancestor of the head, where `spec.md` is a draft, no `bindings.log` exists and `bindings.yaml` is a regular UTF-8 file that parses and hashes to the entry; or, for a log an earlier squash or rebase merge brought (its propose commit is in no history the head has), the commit the pull request branched from (the one merge base of the head and the first parent of the merge commit; none or several fail) holds the log with the same propose entry and a `bindings.yaml` that matches it. Every bind entry after that anchor names a TP ID the running set has and keeps to its row's kind, and their replay over the anchor equals `bindings.yaml` at the head as parsed bindings, over the whole set of TP IDs. The commit checks, the merged anchor and the bind-entry checks are the functions the `bindings-log` rule runs. A `bindings.yaml`, `testplan.yaml` or propose commit that is missing, not a regular file, not UTF-8 or unparsable fails the condition. The code is `bindings-after-merge`, with its own reason in the message, and the TP IDs that differ (at most five) and no file content (`headBindingsProblem` in `src/approve/check.ts`; `docs/approve.md`, "After the merge"). Upgrade note: a pull request whose head had bindings or a log the open mode would refuse, and that an earlier version approved (after the default branch restored the bindings, or after a squash merge), is now reported `bindings-after-merge`. A bind entry written by hand with a valid hash chain and a status its row's kind allows is still the same as one `spec-gate bind` wrote, as in the open mode (see "Known gaps" in `docs/approve.md`).

## [0.1.1] - 2026-12-01

### Docs

- The README is now an entry path (the problem, the chain with who acts at each step, a quickstart, a verb index), and the full description of every verb moved unchanged in substance to `docs/commands.md`. New: `docs/example.md`, a worked example that takes one small request through the chain with the real CLI (its files are in `examples/truncate-ellipsis/`, kept out of the npm package, and `test/example.test.ts` runs the CLI on them so they cannot rot); `docs/diagrams.md` with the chain, the life of a spec and the decision flow of `approve-check`; and an "In one minute" section at the top of `docs/formats.md`, `docs/lint.md` and `docs/approve.md`.

### Security

- `approve-check --merged` reads the host's record of the target branch for a review only when the record reaches past the review and holds the host's own update of the merge. Before, a review submitted after the merge was read from a list whose newest entry was older than the review: a list the host had not written to its end named the merge commit, or a later commit it held, although the branch had moved on by then, and the approval counted. Two more proofs were weaker than the answer needs: any update whose `after` is the merge commit stood for the update of the merge, also a `push`, a `force_push` or a `branch_creation` that an account made later, and the list was compared for a missing update only at the review, so an update that did not start where the one before it ended went unnoticed between the review and the merge. The record now names a commit for a review only when it holds three updates as one chain: the update of the merge, of kind `pr_merge` or `merge_queue_merge` with the merge commit as its `after`; an update older than the review by more than the margin; and an update newer than the review. Every update from the newest of them down to the oldest must start where the update before it ended. Everything else is `review-order-unknown` on conditions 1, 2 and 3 (`targetAt` in `src/approve/binding.ts`; the truth table is in `docs/approve.md`, "When the approval was given"). No code is new; the message of `review-order-unknown` names the reason. Upgrade note: an approval submitted after the merge now counts only once the target branch has a later update on record, so a run right after such an approval reports `review-order-unknown` and must be repeated after the next update of the branch; a pull request whose merge the host records under another kind than `pr_merge` or `merge_queue_merge` is no longer approved after the merge. An approval submitted before the merge is judged as before, where the record is one chain from the review to the update of the merge.
- **cross-spawn 7.1.2 in every lockfile.** Lockfile-only update from 7.0.6 for GHSA-ghv9-86vm-4v8m (critical; command injection on Windows when spawning batch files). No direct dependency or code changed.

## [0.1.0] - 2026-11-30

### Added

- `gate_version` in every JSON report line (lint, repo-check, propose findings, triage, questions, status, approve-check, closure, drift, init, and the two lines of `intake file --check`): the version of the spec-gate that wrote the report, read once from the `package.json` next to `dist`, always the last field. `digest` prints a bare `sha256:` line and `export` prints the YAML briefing, so neither carries it.
- Initial package scaffold: CLI with --help and --version.
- Format schemas and pure parsers for `spec.md`, `testplan.yaml`, `bindings.yaml`, `triage.json`, `questions.json`, `.spec-gate/config.yaml`, `.spec-gate/commands.yaml` and evidence envelopes, with the field-to-layer table, the per-kind required fields, ID and source-line ID handling, the reference-state table and the evidence phase rules, documented in `docs/formats.md`.
- `spec-gate digest <spec-dir> [--repo <path>]`: a deterministic `sha256:` digest of the normative layer of a spec, frontmatter `id` included (canonical JSON per RFC 8785, whitespace normalised in prose fields only, `commands_ref` a full commit ID and the referenced argv lists read from git at that commit, from a regular file at the repository root only; `input`, `steps`, `environment` and `verifier` are kept exactly), with golden fixtures and the rules in `docs/digest.md`.
- `triage` verb: derives the triage class from `triage.json` with a versioned truth table in `src/triage/`, writes `class` and `rule_version` back through a temporary file renamed into place, keeping the file's permission bits and never removing a path it did not create (a symlink, or a file or directory that cannot be written, is refused with a named error), and reports the class, the deciding row, every unknown field of the precedence rows when an unknown forces `clarify`, and the spec profile; the rule is documented in `docs/triage.md`.
- `intake file` CLI verb: create `specs/<id>/source/` in the target repository from a local file with `base_commit` and `commands_ref` read from the remote default branch, a secret scan before anything is written, optional attachments and `--no-raw`, and a `--check` drift mode.
- `spec-gate lint <spec-dir> [--strict] [--final] [--profile <light|full>] [--config <path>]` and `lint-ack`: a deterministic JSON report (`spec-gate-lint/1`, findings sorted, nothing machine-local) over a rule registry with profiles and status gating, a git-free loader that refuses links, non-regular files, files over 4 MiB and non-UTF-8 text and turns every format error into a finding, the profile taken from `triage.json` (in-memory derivation, `--profile` only as a fallback), `acks.yaml` for acknowledged warnings with an atomic append writer, a `skipped` list naming the rules a run did not evaluate and why, and the form rules for one GOAL, AC coverage by a test-plan row and non-empty Non-goals; documented in `docs/lint.md`. Fifteen content rules run in the full profile: DF coverage, covers and binding references, source-ledger completeness and references, `owner: none`, open residuals and blocking questions gated on `proposed`, DC answers and checkable provenance, retired IDs still in use, vague words in normative text, an unanswered-question budget settable through `--config` (config findings name `config:<basename>`, never the caller's path), and the freshness of `triage.json`, checked in both profiles, whose stored class never picks the profile. Reference states are checked against git with `--repo`, `--default-ref` and `--base` (offline, read-only, a scrubbed git environment, regular files only at a commit): `base_commit` and `commands_ref` must equal their `source/meta.json` copies and be ancestors of the reference commit, a spec change under `.spec-gate/` is an error, every `static` row must name a command of the set at `commands_ref`, `.spec-gate/config.yaml` is read at the reference commit, and under `--final` an error rule skipped for no git or an absent input is itself an error (`rule-skipped`). The repository is the one `--repo` names (required with `--default-ref` or `--base`, never discovered from the spec directory), `--base` must lie on the `--default-ref` branch when both are given, and a spec change under `.spec-gate/` is matched without regard to the case of its first path component.
- `spec-gate propose` and `spec-gate bind` with `bindings.log`: `propose` needs git inputs, a spec directory that is `specs/<name>` (exactly one level below the top-level `specs/`), a `draft` status, no existing log and a work tree whose `spec.md` and `bindings.yaml` are the files at `HEAD`, runs the final lint in process (findings exit 1 and write nothing), then sets `status: proposed` alone (the digest stays the same) and records the propose commit and the hash of the committed `bindings.yaml`; `bind` changes one existing binding of a proposed spec within the rule of its row's kind, appending the full binding to a hash-chained log and rewriting `bindings.yaml`. The new lint rule `bindings-log` (gated, needs git) checks the log's sequence, shape and chain, that the propose commit is an ancestor of `HEAD`, the hash of `bindings.yaml` read from git at that commit, that the spec was a draft without a log at the propose commit, that no bind entry adds an ID or breaks its row's kind rule, that the replay equals `bindings.yaml`, that the spec directory is `specs/<name>` (`spec-off-layout` anywhere else, at `proposed` and under `--final`), that a log the diff base holds in `specs/` for a spec of the same id is never rewritten or removed, and that a proposed spec does not leave its directory; `binding-status` accepts a red-first row at `existing` once `bindings.log` holds a bind entry for it. Exit codes follow `lint` and `lint-ack` (0 written, 1 findings, 2 refusal); the log format is documented in `docs/formats.md`, the verbs and the rule in `docs/lint.md`.
- `spec-gate export <spec-dir> --format ow --repo <dir> --default-ref <ref>` and `spec-gate export <spec-dir> --check <slicer-return.yaml>`: the first prints the deterministic `ow` slicer briefing of a proposed spec (fixed key order, byte-identical across runs: pinned `spec_ref` and digest, goal, qualified AC and TP strings, test-plan rows, Non-goal paths and behaviour lines, relevant docs, allowed-changes hint), refusing unless the work-tree `spec.md`, `testplan.yaml` and `bindings.yaml` are byte-equal to the regular-file blobs at the `--default-ref` commit, read offline through the hardened git layer, with `status: proposed`; the second checks that every qualified AC and TP id of the spec appears as a whole token in a string field of at least one task of a slicer return, exiting 1 with the missing ids in file order. No entry of `allowed_changes_hint` is covered by an entry of `forbidden_changes` (a Non-goal path, the spec's `spec.md` and `testplan.yaml`; an entry covers a candidate it matches or lies above, with `*` and `**` as the only glob syntax), and a binding or Non-goal path the rule cannot judge is refused by name (`binding-path-not-canonical`, `binding-path-glob`, `nongoal-path-not-canonical`, `nongoal-glob-unsupported`). Exit codes follow `lint` (0 result, 1 missing ids, 2 usage and every refusal with a named error); documented in `docs/export.md`, the code lives in `src/exporters/`.
- Approval check as a library: a `HostAdapter` interface in `src/host/` for the facts a code host supplies (the pull request, its reviews, review enforcement for `specs/` and `.spec-gate/`, the last change under `.spec-gate/`, and a CI run status for later evidence checks), and `checkApproval` in `src/approve/`, which returns a deterministic report (`spec-gate-approve/1`) with one entry per condition: an approving review that stands on the head commit (the latest decisive review per account, a later request for changes or dismissal cancels it), an approver from `approvers` who is neither the author nor an agent identity (logins compared without regard to case, settings read from git at the tip of the default branch, with or without a base commit), the digest at the head equal to the digest at the commit of the approving review, `status: proposed` with a clean final lint of exactly the head's spec directory, agent identities configured and separate from approvers (`approval-not-verifiable` otherwise), review enforcement for both paths (`approval-not-enforced` otherwise, `unknown` counts as not enforced) and no change under `.spec-gate/`. `approved` is true only when all hold; `approve_reported` marks an approve that is not verifiable or not enforced; a host method that throws or returns an unexpected value fails its conditions with `host-failed`. The verb that runs it, an eighth condition and the diff base of conditions 7 and 8 are in the `spec-gate approve-check` entry under "Security". Described in `docs/approve.md`.
- `spec-gate questions`, `answer` and `status`: `questions` prints one JSON line (`spec-gate-questions/1`) listing a spec's unanswered questions in numeric ID order (the frontier, since the format has no field by which one question depends on another) with their counts, exiting 0 with none unanswered and 1 with one listed; `answer` is the only verb that writes an answer, appending one to a draft spec's `questions.json` (through the same hardened reader and an atomic replace that keeps the file's permission bits) with the answer and chosen option label (from `--answer`/`--option` or, for `--accept-recommended`, the question's `recommended` label, never the first option), the channel, the author and an optional `https:` comment URL recorded as provenance and the `time` taken from a clock seam with no flag or environment override, serialising the file deterministically (fixed key order, two-space JSON, trailing newline, `parseQuestions` of the text deep-equal to the document); `status` prints one offline JSON line (`spec-gate-status/1`) with the spec's status, triage class stored and derived, question counts, open residuals, bindings by status and rows without a binding, the `bindings.log` entry count and propose commit, and the ack count, reporting a file that does not load as `null` with its code in an `errors` list. Every file is read through the lint's hardened reader (a link, a non-regular file, a file over 4 MiB or non-UTF-8 text is a named error). Exit codes follow `lint` and `lint-ack` (`questions` 0/1, `answer` 0 when written, `status` 0 for a report, all 2 for a usage error or refusal). Documented in `docs/questions.md`, the code lives in `src/state/`.
- Evidence layout, the `commands_digest` definition and four evidence lint rules: envelopes live in `specs/<id>/evidence/`, one `TP-<n>.jsonl` (JSON Lines, both phases) per test-plan row, the file name the mapping from an envelope to its row; a regular file there whose name is not a row file is a `format` finding (`evidence-layout`), a link, subdirectory or other non-regular entry is a `file` finding, and the directory is parsed envelope by envelope as an optional lint input. `commands_digest` is defined as `expectedCommandsDigest`: SHA-256 over the JSON serialization of the list of a run's argv lists, the same bytes the reference runner hashes; a spec-gate check is a run of one command, so the list holds the row's one command template read at `commands_ref` with a `{selector}` placeholder left unsubstituted. The rules, registered after `bindings-log` and full-profile only: `stale-evidence` (warning, needs git, acknowledgeable with the row ID or ID `commands`) judges every `baseline` envelope on five causes (commit not `base_commit`, `dirty`, a `commands_digest` that is not the digest of the row's one command at `commands_ref`, read there and never at the default tip, an unreadable command set reporting once with id `commands` and judging no digest, a selector that is not the row's binding selector, and `command-unknown`: a row whose command cannot be determined (not static with no selector in its binding, or selector-bound while no command of the set carries the `{selector}` placeholder) never passes the digest unjudged; `closure` envelopes are never stale); `unproven` (warning) needs a fresh passing `baseline` envelope for every `stays-green` row, judging the fields the envelope carries itself; `self-reported` (warning) flags a row whose file holds a `producer: local` envelope (`host` is not flagged, `ci` is judged by the closing check); `evidence-unknown-row` (error) refuses a well-named file for an unknown TP ID. Documented in `docs/lint.md` and `docs/formats.md`.
- `createGitHubHost` in `src/host/github.ts`: a `HostAdapter` for GitHub over the REST API (version `2022-11-28`), read-only and without a new dependency. It maps the pull request, every page of its reviews (a `PENDING` review is left out, an unknown state throws), the review enforcement of the target branch (`enforced` only when an active ruleset rule or a readable classic branch protection requires at least one approving review, a code-owner review alone is `not-enforced`, a source that answers 403 or 404 gives `unknown`) and the last change under `.spec-gate/` with the approver of the pull request that merged it (an approval of the merged head commit, given no later than the merge; `null` when that cannot be told). `ciRunStatus` now takes the commit and the run (`ciRunStatus(commit, run)`) and is `verified` only for a completed run of the same repository at that commit. The adapter fails closed: any other status, a redirect (never followed), a rate limit (named, never retried), a request over 10 seconds, a body over 4 MiB, invalid JSON, a mistyped field, a next link to another origin or path and a list of more than 30 pages throw an error that holds the method, the path and the status only. The token is sent as `Authorization: Bearer` to the API root alone, which must be `https:` unless it is a loopback host, and never appears in an error or a returned value. Described in `docs/approve.md` ("GitHub adapter").
- `spec-gate closure <spec-dir> --repo <dir> --default-ref <ref> --start <commit> [--head <commit>]`: the per-row closing report (`spec-gate-closure/1`), read-only. For every row of the test plan as the merged spec commit holds it (the last first-parent commit of the default branch that changed `spec.md` or `testplan.yaml`, which must hold a proposed spec; `spec.md` and `testplan.yaml` are read there, never from the work tree) it says from the evidence files in the spec directory whether the row is `proven`, `failed`, `unproven`, `not-decidable` or `pending-post-deploy`, with a reason code, the number of counted envelopes and every ignored envelope with its line and reason. An envelope counts only with phase `closure`, a commit on `start..head`, a clean work tree, the digest of the row's one command at `commands_ref` and the row's binding selector (`phase-baseline`, `before-start`, `not-on-head`, `dirty`, `command-unknown`, `digest-mismatch`, `selector-mismatch` otherwise); `producer: local` counts and marks the row `self_reported`, `producer: ci` counts and marks it `ci_unverified`. Per kind: `stays-green` needs a pass at the start commit and a pass last, `red-first` a fail followed by a pass at a later commit with a pass last (an `error` is not red, a fail and a pass at one commit prove nothing, and a latest fail or error after a pass is `failed`), `static` a pass with exit 0 last; `measurement`, `manual` and `runtime` are `not-decidable` and `post-deploy` is pending; counted envelopes on two unrelated branches, or with a time that does not parse at a shared commit, leave a row `unproven` (a later envelope does not resolve it). A missing `bindings.yaml` binds nothing. The check refuses with exit 2 when the start commit is not the merged spec commit or a descendant of it, not on the default branch, the head is not after the start, the merged spec or test plan is invalid, the bindings or evidence do not load, or the command set at `commands_ref` cannot be read. The squash rule is not applied yet: an envelope at a commit the head does not hold never counts. The run of a counted `producer: ci` envelope is checked with the host under `--github-repo` (see the entry below). Exit 0 when no row is `failed` or `unproven`, 1 otherwise. `rowTemplate` and `templatesAtCommandsRef` of the `stale-evidence` rule moved to `src/lint/commands-at-ref.ts`, unchanged. Described in `docs/closure.md`.
- `intake file --git-timeout <seconds>` and the environment variable `SPEC_GATE_GIT_TIMEOUT` set the timeout of every git call of the run (a whole number from 1 to 3600; the flag wins over the variable, the variable over the default of 15 seconds). A value that is set but empty or out of range is refused with `bad-git-timeout` before any git call, also with `--check`. Documented in `docs/formats.md`.
- `spec-gate closure --github-repo <owner/name> [--api-url <url>]`: closure checks the run of every counted `producer: ci` envelope with the GitHub host. It asks `ciRunStatus` once per distinct `(commit, ci_run)` pair (the same adapter as `approve-check` uses); the run of an envelope is marked `verified` only when the host vouches for it, `unknown` and `unverified` are marked as themselves, and a host that throws or answers a value outside the three states is marked `host-failed`. The worst status of a row's counted ci envelopes, in the fixed order `host-failed`, `unknown`, `unverified`, `verified`, is added to the row as `ci_status` and the report gains `host: { repo, api_url }`; `ci_unverified` is false only when every counted ci envelope of the row is `verified`. Marking, not gating: no host answer, and no host failure, changes a row's state, the report's `ok` or an exit code. Without `--github-repo` the report and the exit codes are byte-identical to before and nothing is asked. The token is read from `GITHUB_TOKEN` only, the host construction and the output guard are shared with `approve-check` in `src/cli-host.ts` (whose behaviour is unchanged), a refusal about a host input or an unknown argument never repeats its value, and like `approve-check` the verb has no help option of its own and refuses an argument or option it does not know without repeating it. The `self-reported` lint message and rule summary and `docs/lint.md` now say what is true: closure marks a ci run verified only when the host vouches for it. Documented in `docs/closure.md`.
- `review/coldread.md` and the lint rules `coldread` and `coldread-not-independent`: a full spec needs a cold read that names the digest of its normative layer (`spec-gate digest`) and says whether the reader worked independently. `coldread` (error, gated, needs git inputs) reports `coldread-missing`, `coldread-stale` and `coldread-digest-failed`, computing the current digest in process from the inputs the lint read; it proves the cold read was written for the current layer, not that a reading took place. `independent: false` is the warning `coldread-not-independent`. Format in `docs/formats.md`, rules in `docs/lint.md`.
- A skill and three role files as package assets (`assets/skill/SKILL.md`, `assets/agents/discoverer.md`, `translator.md`, `cold-reader.md`), shipped in the package `files`: the skill routes each pipeline step to the verb or role that performs it and names `lint --final` before `propose`, each role lists the files it may write and treats the request and repository content as data, the cold-reader is read-only and returns the text of `review/coldread.md`, and the translator adds a default and a `static` test-plan row with a drafted command in `drafts/commands.yaml` when the discoverer records that the command set at `commands_ref` names no test command; such a greenfield spec cannot pass the final lint or the digest under its spec id, so the run ends `blocked` with the draft command set as its deliverable for a pull request of its own, and a new run follows under a new spec id. The skill has a step [4b] for the baseline evidence the host runner writes and describes the light profile. `docs/roles.md` describes the roles, the inline fallback and how the skill's steps map to the designed stages, and `test/assets/roles.test.ts` pins the verbs, the written files and the rules against the CLI and `docs/formats.md`.
- `spec-gate init [-H <list>] [-t <dir>] [--force]` installs the skill and the discoverer, translator and cold-reader role files for Claude Code, Codex and opencode (`.claude/`, `.agents/` and `.codex/`, `.opencode/`), the roles prefixed `spec-gate-`. It writes only absent files, reports a file with other bytes as `conflicted` (exit 1) unless `--force` is given, refuses a link, a path outside the target directory and any entry that is not a regular file (exit 2) before it writes the first file, and prints one `spec-gate-init/1` JSON line. A directory replaced by a link after its last check is followed and the write can land outside the target; `init` then ends with `write_failed` for that file when the link is still in place at its check after the write; a directory swapped back before that check is not noticed. The rules and these limits are in `docs/init.md`.
- `spec-gate drift <spec-dir> --repo <dir> --default-ref <ref> --to <commit>`: one JSON report line (`spec-gate-drift/1`) listing every path that changed between a merged proposed spec's `base_commit` and `--to` that a binding `file` or `fixtures` entry or a Non-goal `paths` entry covers. The spec, test plan and bindings are read from the `--default-ref` tree through the export merged check (byte-equal in the work tree and there, `status: proposed`), never from the work tree beyond that equality; the changes come from one `git diff-tree` of `base_commit` with `--to` through the hardened runner, rename detection off so both sides of a rename show. A path is covered by the one `export` coverage rule (`src/exporters/paths.ts`: an entry covers the path it matches or an ancestor directory, `*` and `**` the only globs), a binding `file` by equality and a `fixtures` entry as a directory or file; a Non-goal that names no `paths` is listed under `review_only` and matched against nothing. The report is `{ format, spec, base_commit, to, hits: [{ path, nongoals, bindings }], interrupt_candidates, review_only, gaps: ["discovery-not-read"] }`, keys in fixed order, every list sorted; exit 0 with no hit, 1 with a hit, 2 with a refusal. It fails closed: `--to` must be `base_commit` or a descendant of it on the default branch (`to-before-base`, `to-not-on-default`), `base_commit` an ancestor of the `--default-ref` commit (`base-untrusted`), `--to` a commit of the repository (`to-not-a-commit`), and every Non-goal path is checked for the export path rules whether or not anything changed (`nongoal-path-not-canonical`, `nongoal-glob-unsupported`); `discovery.md` is free text with no path grammar and is never matched (the `discovery-not-read` gap). Read-only and offline; like `closure` the verb has no help option of its own and refuses an unknown argument or option without repeating it. Documented in `docs/drift.md`, the code lives in `src/drift/`.
- `intake file <path> --id <new-id> --carry-from <old-id>` carries a greenfield draft spec over to a new spec ID: it writes a fresh `source/` exactly as a plain intake (`base_commit` and `commands_ref` the remote default head, `carried_from: <old-id>` as the last key of `meta.json`) and copies `spec.md`, `testplan.yaml`, `bindings.yaml` and, when present, `questions.json` and `triage.json` from `specs/<old-id>/` of the same repository; `spec.md` differs only in its `id`, `base_commit` and `commands_ref` lines. The old directory is only read. It is refused (exit 2, nothing written) unless the old spec is a `draft` with the greenfield default and its `static` row, every carried file parses, the file is the old source (same bytes, sections, attachments and raw choice), no path below the repository is a symlink or resolves outside it, and no target file exists; `--carry-from` with `--check` is a usage error.
- `lint` rule `selector-command-trap` (error, needs git inputs, both profiles, not acknowledgeable): a command of `.spec-gate/commands.yaml` at `commands_ref` that passes `{selector}` as the value of `-t` or `--testNamePattern` while the discovery command is a list form whose lines are not name patterns (`vitest list`, any flags, or `jest --listTests`) is an error: a selector taken from such a line matches no test, the runner skips every test and exits 0, and the run records a pass. The rule is a table of known traps, not a proof; a pair that is not in the table gets no finding, including a package script that forwards the selector (`npm test -- -t {selector}`). Documented in `docs/lint.md`.

### Changed

- spec-gate translator role: an open behaviour choice with an observable result (an output, an error, an accepted input) that no request line or cited repository path settles is a question in `questions.json` (`divergence` when request lines contradict each other, otherwise `blind-spot`), never a default; a default needs `affects_behavior: false` or a cited line or path, and every entry of the discoverer's "Open questions" list ends as a question or as a cited `DF` or `AC`. Mirrored in `docs/roles.md` and `docs/questions.md`. A request line settles a choice only when it gives a different result under each option; an example that every option produces alike settles nothing.
- spec-gate translator role: the lint call is `spec-gate lint <spec-dir> --repo <repo> --default-ref refs/remotes/<remote>/<default>` (the full remote-tracking ref; a short ref is refused and a local branch misleads), because the plain call lists the git rules under `skipped`; for the first `spec.md` the translator copies `base_commit` and `commands_ref` verbatim from `source/meta.json` and never changes them afterwards. Stated in `docs/roles.md` and `docs/formats.md`.
- spec-gate carried greenfield spec: when the new discovery names a test command, the translator retires the carried greenfield default and its `static` row through `retired_ids` and rewrites the Context that says no command is set; after `--carry-from` the discoverer rewrites `triage.json` without `class` and `rule_version` and `spec-gate triage` runs again before the translator. Stated in the translator role, the skill, `docs/roles.md` and `docs/formats.md`.
- The package is published on npm as `@lannguyensi/spec-gate` and is no longer private; the command stays `spec-gate`, so `npx @lannguyensi/spec-gate` runs it.

### Security

- `intake file` hardening: the remote default branch is validated and fetched by its full `refs/heads/` name only (a tag of the same name, or a branch named like a git option, can no longer change `base_commit` or the local repository), git runs with a scrubbed environment in its own process group, `--remote` must be a configured remote and no error echoes a URL, the secret scan covers keywords inside identifiers, quoted keys, PGP key blocks and `ghr_` tokens and refuses UTF-16 and NUL input, writes are atomic and rolled back, and `--check` exits 2 on an error.
- `intake file` exits 2 on its own usage errors and unexpected exceptions (exit 1 belongs to `--check` drift alone), refuses a `specs` or `specs/<id>` that is already a symlink with `source-not-in-repo` before anything is written, and the fetch passes `--write-fetch-head` so a repo-local `fetch.writeFetchHEAD=false` cannot leave a stale FETCH_HEAD; the remote is trusted as configured (local-path URLs and `url.<base>.insteadOf` rewrites included), with integrity against the shared upstream deferred to lint.
- Every git call of `lint`, `digest` and `intake` is started with `safe.bareRepository=explicit`, `core.fsmonitor=false`, `core.hooksPath` set to the null device and (not for `intake`, which fetches) `protocol.allow=never`, with `GIT_GRAFT_FILE` set to the null device and (not for `intake`) `GIT_ALLOW_PROTOCOL` set to the empty string, so that no transport starts whatever the repository's `protocol.<name>.allow` says (these protections need git 2.38 or newer), and a git that is stopped by a signal is a `git-failed` error instead of a refusal; `digest` and `lint` use a repository only when the `.git` entry of its work tree (a directory or a `gitdir:` file, never a symbolic link) leads to the git directory git found and the common git directory is not inside the work tree, so a spec pull request cannot commit a git directory of its own while a linked worktree, also one inside a bare repository, is accepted, and `digest --repo` no longer accepts a bare repository or a git directory.
- `spec-gate repo-check --repo <dir> (--default-ref <ref> | --base <commit>)`: a repository-wide check, meant for every pull request, that no protected spec at the diff base disappears. Protected is every regular `spec.md` anywhere in the diff-base tree (ASCII case ignored, not only under `specs/`) that parses and is not a draft or has a sibling `bindings.log`; at `HEAD` the same path must hold a regular `spec.md` that parses (`spec-removed`, also when the spec turns up under another path), with the same id (`spec-id-changed`), not back at `draft` (`spec-status-reverted`) and with its log (`log-removed`). It closes the cases the per-spec lint cannot see: a deleted spec directory, a rename together with an id change, and a spec moved into `specs/` with a fresh log. Both trees are read from git, never from the work tree, through the lint's git input resolution and hardened runner; the listings are capped at 50000 entries and 4 MiB and the diff base at 1000 `spec.md` files (`tree-too-large` past a cap); the report is one JSON line (`spec-gate-repo-check/1`, findings sorted), exit 0 clean, 1 findings, 2 usage error; documented in `docs/lint.md`.
- `spec-gate approve-check <spec-dir> --repo <dir> --default-ref <ref> [--base <commit>] --github-repo <owner/name> --pr <number> [--api-url <url>]`: the approval check as a command for a pull request job. It makes the GitHub adapter, calls `checkApproval` and prints the report as one JSON line; it exits 0 only for a report that says approved, 1 for a report that does not (a host that fails or cannot be reached included) and 2 for a usage error, a refusal or an exception. The token is read from the environment variable `GITHUB_TOKEN` only: there is no option for it, an argument the verb does not know is refused without being repeated on stderr, no refusal repeats a value, and an output that would hold the token is withheld. The report (`spec-gate-approve/1`) has an eighth condition, `repo-check-clean`: the repository check runs from the merge base of the head with the default branch to the head, both read from git and never from the work tree, so a pull request that also deletes another protected spec, changes its id, puts it back to `draft` or removes its log is not approved (`repo-check-findings`, `tree-too-large`). The new report field `commands` lists the argv lists a runner may start for the spec (every command a test-plan row names and the `{selector}` command of the set), read from git at the spec's `commands_ref`, never at the tip of the default branch; it is `null` with the gap `commands-not-resolved` when they cannot be read, and never a condition. Conditions 4 (the final lint), 7 (`config-untouched`) and 8 measure from one base, the one merge base of the head and the tip of the default branch, and never from `--base`, which is only compared with the base the host reports and is no longer handed to the lint: a base the host reports can be older than a default commit the head has merged, and measured from it a settings file put back to its old text, a spec that commit added and the pull request deletes, or a merged `bindings.log` replaced through a second propose did not show. With more than one merge base the three conditions fail with the new code `ambiguous-merge-base` and nothing is measured from a pick. `--help` and `-h` among the arguments of the verb are refused with exit 2 (`spec-gate help approve-check` prints the help); `--version` and `-V` still exit 0, so a job also requires the JSON line with `approved: true`. Described in `docs/approve.md`.
- `spec-gate approve-check --merged` and `checkApproval({ ..., merged: true })`: the approval check after the merge, which answers from the tip of the default branch whether what a merged pull request left there is the spec that was approved. The host adapter reports two more facts, `merged` and `mergeCommit` (the GitHub adapter reads `merged` and, for a merged pull request only, `merge_commit_sha`; the trial merge of an open pull request is never reported). The pull request must be merged (`not-merged`) and its merge commit on the default branch (`merge-not-on-default`); the approval is looked for on the head commit the host reports; the digest at the tip is compared with the digest at the commit of the approving review (`digest-mismatch-after-merge` names both); the status and the final lint are judged at the tip, where the checkout must be (`checkout-not-default-tip`); and the settings are read at the tip, so an approver revoked after the merge does not count. What the pull request changed is measured over ranges derived from git and the merge commit, never from a base commit: for a merge commit from its first parent to it; for a merge commit with one parent (a squash or rebase merge, which git does not tell apart) each of the last N first-parent steps below it on its own, N being the number of commits of the pull request, and the merge base of the reviewed head to that head. So a squash that carries its own change under `.spec-gate/` is not approved, and neither is a rebase merge whose replayed commits undo a change of the default branch that an earlier commit of the pull request repeated (`config-in-merge`, `spec-changes-config`, `repo-check-findings`); a squash that follows a commit of the default branch that changed `.spec-gate/` within N - 1 commits is not approved either. The pull request must be the one that brought the spec (`spec-not-in-merge`): the state judged at the tip, `proposed` with the tip's digest, must arrive over the reviewed commits (from the merge base of the approved head with the first parent of the merge commit to that head) and over some measured step of the default branch. A later approved pull request that never touched the spec does not approve it, a pull request merged while the spec was a draft at both ends of its step does not, and a pull request that only proposes a draft the default branch held does. An approval given before the default branch moved under the pull request still counts; the docs name that boundary. The spec must be `proposed` at the commit of every approving review counted (`review-not-proposed`): an approval of a draft does not count once somebody else sets the status. A merge whose shape git cannot tell (a fast-forward to the head, a merge commit that is not a merge of the head, more than 50 commits) is `merge-shape-unknown` and never approved. A shallow repository is refused in both modes of the check (`shallow-repository` for conditions 2, 4, 7 and 8). The report gains `mode` and `merge`. Described in `docs/approve.md` ("After the merge").
- `triage`, `lint`, `digest` and `export` (both `--format ow` and `--check`) now refuse a spec directory that is itself a symbolic link, before any read, with the refusal each verb already uses for a spec directory that is not a directory (`triage` kind `symlink`, `lint` exit 2, `spec-dir-invalid` for `digest` and `export`). Behaviour change: `lint`, `digest` and `export --check` previously followed such a link and read the target, and `export --format ow` followed a link that pointed inside the repository, so anyone who relied on that must pass the real directory. Links in the ancestors of the spec directory are not checked.
- No error line of the command line parser repeats the value of an option any more: `--name=value` is reported as `--name=<redacted>`, a short option with something attached (`-tVALUE`) as `-t<redacted>`, and a refused value of a known option (`argument '<redacted>' is invalid`) is masked, before and after the verb name, so a token put on the command line by mistake is not echoed to a log. Exit codes are unchanged (an option the program does not know before the verb name still exits 1). A bare argument before the verb name is still reported as an unknown command, so the token belongs in `GITHUB_TOKEN` only, as the README says.
- `lint`, `propose` and `repo-check` measure a change from the measuring base: the one merge base (`git merge-base --all`) of `HEAD` and the `--default-ref` commit, which is also the reference commit the ancestry checks compare against and the config is read at. `--base` is still validated (a full commit id on `--default-ref`) but measures nothing, so a base older than a default commit the head has merged no longer hides a setting put back to its old text, a replaced `bindings.log` or a spec deleted after it. Several merge bases, none, and a shallow repository are now usage errors (exit 2, nothing measured, `propose` writes nothing), and so is `--base` without `--default-ref`. Behaviour change: a job that runs on a shallow checkout (the default of `actions/checkout`) or passes `--base` alone now exits 2. `approve-check` and `closure` are unchanged: `approve-check` derives its own measuring base and history check, and `closure` reads only the repository, the default commit and the head, measures no range and does not refuse a shallow repository.
- `approve-check --merged` checks the bindings after the merge (condition 4, new code `bindings-after-merge`). The final lint at the tip of the default branch compares the tip with itself, so the `bindings-log` rule is now run once more, alone, from the head commit the host reports, which must hold a `bindings.log` that parses, and from the start of every measured first-parent step of the merge: a squash that carried other bindings than the approved head, a log entry of the head dropped or rewritten on the way to the tip, a later commit that changed `bindings.yaml` without a log entry, a pull request that put a merged spec back to `draft` and proposed it again, and an approved head without a log that parses (with a log written on the default branch later) no longer pass. Condition 4 after the merge now also carries the code of a landing that could not be derived (`host-failed`, `not-merged`, `merge-not-on-default`, `head-unavailable`, `merge-shape-unknown`). The new export `checkBindingsLogAt` runs that rule alone with git inputs the caller resolved.
- `approve-check --merged` no longer counts an approval that was given before the default branch moved under the pull request. A branch that sets a proposed spec back to draft and restores the same text beside another change shows that other change alone; once its first commit alone reached the default branch, git showed a pull request that proposes a draft, and the check approved it. After the merge an approval of the head commit now counts for conditions 1, 2 and 3 only when the pull request, as the host showed it when the review was submitted, already brought the spec: the spec must not be proposed with the digest at the tip at the one merge base of the approved head and the commit the target branch pointed to at the time of the review (new code `approved-before-base-move`). That commit is read from the host's own record of the updates of the target branch, through the new `HostAdapter` method `targetRefUpdates()`, and every unknown fails closed (new code `review-order-unknown`): a host that does not report the record, a record that holds no update older than the review, an update in the second of the review or in the 10 seconds before it (the host's two times for one event were observed a second apart, and the margin keeps such a difference from reading as "the branch moved before the review"; it reaches back only, an update stamped after the review is read as after it), a gap in the record at the review, and a commit the repository does not have or that is not in the history of the default ref. No merge base and several are `git-failed` and `ambiguous-merge-base`. The GitHub adapter reads the record from the list of repository activities of the target branch, page by page by the cursor of the next link, which is checked on every page like every next link and from which only the cursor is taken. That list may end before the host's record does: at the cap of 30 pages, and on a full page without a next link, the adapter hands on the newest entries it read instead of an error, and a review older than every entry read is `review-order-unknown`. Behaviour changes: after the merge the token must be able to read that list (the permission that reads the commits), a review older than the host's record (or than the 30 pages the adapter reads of it) or submitted in the second of an update or in the 10 seconds after it does not count (approving again helps after a squash or rebase merge only; after a merge by a merge commit the pull request stays not approved), in a shallow repository conditions 1 and 3 are `shallow-repository` as well, an approval of a commit the repository does not have fails condition 1 too (`review-commit-unavailable`), and a review submitted after a merge commit does not count. `readHostFacts` takes the mode as its second argument and asks for the record in the merged mode only. The open mode is unchanged and does not ask for the record. The time read is the submit time of the review, not when the reviewer loaded the diff: a review started before the move and submitted after it counts (a known gap). Documented in `docs/approve.md` ("When the approval was given", "Pages", "Known gaps").
- The approval check no longer reports the gap `coldread-not-checked`: condition 4 now runs the final lint with the `coldread` rule, so a spec without a fresh cold read is not approved. A cold read that says `independent: false` adds the gap `cold-read-not-independent` to the report; the approval still holds. A cold read that the lint accepted but that git does not hold, parsable, at the exact path `review/coldread.md` at the judged commit (a file under another case on a volume that folds case, a failed git read) adds the gap `cold-read-not-resolved`; it too changes no condition. Proposing is refused without a fresh cold read for the same reason.
- `propose` now refuses unless every file the final lint reads from the work tree is byte for byte the file at `HEAD` at its exact path: `testplan.yaml` joins `spec.md` and `bindings.yaml` (always); `review/coldread.md`, `triage.json`, `questions.json`, `source/meta.json` and `acks.yaml` are compared whenever the work tree or `HEAD` has them (a file at `HEAD` that the work tree lacks is a refusal); and `evidence/` must hold the same files as `HEAD`, each equal (a directory on one side only, an empty one included, is a refusal). A `review` or `evidence` that is a link or not a directory, a link or directory in place of a file, a file not committed at `HEAD`, and a file that a case-folding volume finds under another case than `HEAD` holds are refusals too (exit 2, nothing written); so is a directory that cannot be looked into, which is never taken for an absent one. The comparison runs before the lint and a refusal names the file, never its content. An uncommitted `triage.json` can no longer pick the light profile and skip the cold read, and an uncommitted cold read, test plan, answer, source meta, acknowledgement or evidence change can no longer be proposed. A file absent from both the work tree and `HEAD` is still left to the lint. Behaviour change: commit these files before `propose`, then commit `spec.md` and `bindings.log`; `docs/lint.md` ("Propose and bind") and the skill say so.
- `approve-check --merged` no longer counts an approval that was submitted before the target of the pull request was changed (new code `approved-before-retarget` on conditions 1, 2 and 3). A pull request stacked on a branch that already holds the proposed spec shows a reviewer the rest alone; once its target was changed to the default branch, the check read the approval against the record of the default branch, where the same commits bring the spec, and counted it. The host adapter has a seventh method, `targetChanges()`: every change of the target the host recorded, all pages, or an error. The GitHub adapter reads it from the events of the pull request (`/issues/{number}/events`, the kinds `base_ref_changed` and `automatic_base_change_succeeded`; every entry must carry a kind and a time, a list past the page cap throws, and so does a list without the `merged` event, which does not reach the merge, so a pull request that is not merged gets `review-order-unknown` on condition 3 under `--merged`), which the permission for pull requests covers by GitHub's documentation. An approval counts only when every change on record lies more than 10 seconds before the review: a change after it is `approved-before-retarget`, and a change in the margin, a list that was not reported or cannot be typed and a host without such a record are `review-order-unknown`. The open mode is unchanged and does not ask. Behaviour change: a `HostAdapter` of your own must implement `targetChanges()`; without it no pull request is approved after the merge. Described in `docs/approve.md` ("When the approval was given", "Known gaps").
- `approve-check --merged` no longer reads the host's record of the target branch when the record does not reach the merge of the pull request. Where the branch pointed when a review was submitted is the `after` of the newest update older than the review, and a list the host has not written to its end lacks its newest updates with nothing in it to show that: read as the record, it named the commit before an update it lacked, so an approval given after the default branch already held the spec could count. The record now names a commit for a review only when it holds the update of the merge, an entry whose `after` is the merge commit the host reports for the pull request (`targetAt` in `src/approve/binding.ts` takes that commit as a third argument); without it conditions 1, 2 and 3 are `review-order-unknown`, whatever else the record holds. Results change only for a record without that update. The rule and its truth table stand under "When the approval was given" in `docs/approve.md`; "Known gaps" names what stays the host's word: the record after the merge, the list of reviews in both modes, and the pull requests of the last commit under `.spec-gate/`.

### Fixed

- The discoverer role marks only a true blocker (no safe spec can be written without it) as a blocking unknown: a choice between behaviours is an open question, written into `discovery.md` for the translator, who takes it into `questions.json`. After `clarify` the run restarts by a plain new intake of the amended ticket under a new spec id (not `--carry-from`); documented in the skill, `docs/triage.md` and `docs/roles.md`.
- The `commands.yaml` example of `docs/formats.md` and of the command-set docblock paired `vitest list` with `vitest run -t {selector}`, which selects no test and passes; it now pairs `vitest list --filesOnly` with `vitest run {selector}`, says that the command must accept a discovery line as it is, and says that the pair works only when no vitest project has a name. The translator role names the working pair and the gap.
- `bindings-log` after a squash or rebase merge: when the propose commit is not a commit or not an ancestor of `HEAD` and the diff base holds the log of the spec at the same path with the same propose entry, `bindings.yaml` read from git at the diff base is the anchor and only the bind entries after the merged log are checked (unknown ID, kind rule) and replayed over it (provided every TP ID the merged log binds still holds its last bound value there), so a merged spec passes on the default branch, in a fresh clone and in later bind pull requests; without such a log `propose-not-a-commit` and `propose-not-ancestor` stay errors.
- Format fields that hold an integer (`runs`, `baseline` and `threshold` of a measurement row, `questions.warn_above` in `config.yaml`, `rule_version` in `triage.json`, `exit` in an evidence envelope) now refuse a value outside the IEEE-754 safe range -(2^53-1) to 2^53-1, which YAML and JSON decode to a double so that two spellings of one big integer arrive equal; a big integer that must stay exact is written as a quoted string, which stays accepted.
- `export`, `lint` and the spec state verbs resolve `--repo` and the spec directory through the native realpath, so a spelling of either in another case on a case-insensitive file system is compared with the spelling on disk before the containment test; a spec directory that really lies outside the repository is still refused with the same `spec-dir-invalid` message.
- `approve-check` condition 6 (`approval-not-enforced`) now says in its detail, per path, whether the host could not read whether a review is enforced (with a pointer to "Token and permissions" in `docs/approve.md`, since a workflow token cannot read classic branch protection) or reports no required review. The check still fails closed; the report format, the codes and the exit codes are unchanged.
- `approve-check --merged` measures only the commits a merge pushed, when the host's record of the updates of the target branch says what it pushed: the update that says it is the one of kind `pr_merge` or `merge_queue_merge` whose `after` is the merge commit, and there must be exactly one such entry; its `before` must be a commit of the first-parent chain below the merge commit and no deeper than the number of commits the pull request has. The measured first-parent steps are then exactly the commits between that `before` and the merge commit, and the new field `merge.steps_from_record` says so. A squash of a pull request of N commits that follows a commit of the default branch which changed `.spec-gate/` or removed a proposed spec, within N - 1 commits, is approved: those commits are the default branch's own, and a rebase merge of a pull request whose merge commits and empty commits the replay dropped no longer measures the commits of the default branch below the replayed ones. Where the record does not say it, the N first-parent steps of the rule of git alone stay the range and the over-refusal stays as it was: no record at all (the open mode never asks for one), a record that does not reach back to the push, no update of one of those two kinds whose `after` is the merge commit (a later push that names it is none), several such updates, an update whose `before` is the merge commit itself, one that is no step of that first-parent chain (a commit the branch only reached through a second parent), or one deeper than the N steps. Never fewer steps than N without a record that says so. The two kinds tell the merge push from a later re-push of the same commit: when the branch is moved back below the merge commit and pushed forward again, that re-push is of kind `push` or `force_push`, it is ignored, and a record cut above the merge push that holds only such a re-push says nothing rather than measuring the few steps the re-push names. No code is added and the report format stays `spec-gate-approve/1`. Documented in `docs/approve.md` ("The ranges of the merge", "Known gaps").
- Three docs findings: the three cross-links of `docs/questions.md` use the sibling form (`formats.md`, `lint.md`, `digest.md`) so they resolve from inside `docs/`; the `ack-invalid` bullet of `docs/lint.md` no longer labels a warning that cannot be acknowledged `ack-unused`, which is the code of the unused-ack warning the next bullet describes; the `closure` refusal list of the README says that a start must be the merged spec commit or a descendant of it and a head the start or a descendant of it, as `docs/closure.md` does, so a head equal to the start is not a refusal.

## [0.0.0]

The scaffold version in package.json. It was never published; its changes are listed in the first release above.
