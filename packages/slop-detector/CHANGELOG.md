# Changelog

All notable changes to `slop-detector` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.19.0] - 2027-01-01

### Changed

- **The composite action refuses a `changed-files-only` value it does not know.** It accepts exactly `true` and `false`, and an empty value means `false`. Anything else fails the step with exit 2, before anything is scanned, with an error that names the input, the value and the accepted values. Upgrade note: `yes`, `on`, `1` and `True` passed as text ran a full scan until now and fail from here on; write `true` to scan only the files changed in the pull request, or `false` for the full `path`.

### Security

- **`minimatch` 11.0.33 and `brace-expansion` 5.1.6 in the lockfile.** Lockfile-only update for denial-of-service and cache-poisoning advisories: minimatch 11.0.33 (GHSA-58cg-cf7x-xrp8, GHSA-p9q2-3w37-w9wr, GHSA-69rp-mmxg-f33g and GHSA-x3pc-7mcg-p4r2, moderate; GHSA-j45f-28x4-x885, GHSA-49wm-jrhm-7jr8 and GHSA-2mvf-44v5-7m6v, low), `@isaacs/nonrecursive-glob-match` 1.1.15 (GHSA-69rp-mmxg-f33g and GHSA-5r2g-5pfx-4x5m, moderate) and `brace-expansion` (GHSA-6jwq-xf8q-xcwh, high). They come in through `@typescript-eslint/parser`, a runtime dependency. No source or dependency-range changes.

## [0.18.0] - 2026-12-31

### Security

- **A file name, a match message, a warning, a notice or an error text can no longer put a control character into the job log.** The composite action wrote the data and the properties of its `::error`, `::warning` and `::notice` annotations with only GitHub's `%`, CR and LF encoding, so ESC, another C0 control, DEL, a C1 control or U+2028 in text it had read from the repository wrote a control character straight into the log of the job. Those characters now read as visible `\xNN` or `\uNNNN` escapes first, and only then do `%`, CR and LF become `%25`, `%0D` and `%0A` (a property then encodes `:` and `,` as `%3A` and `%2C`); a tab stays a tab, and an annotation for a file with accented letters, CJK characters or emoji in its name still carries exactly that name. The two plain log lines the action writes (`no changed files to scan` and the not-scanned tally) carry no `%` encoding to hide in, so they take the escaping of the text report: control characters as visible escapes, a newline as `\n`, `##[` as `#\x23[`, and a `::` that would open a log line as `:\x3a:`. See `README.md` ("GitHub Action") and `docs/integration.md` ("CI usage", "CLI reference").

## [0.17.0] - 2026-12-28

### Changed

- **A setting that had no effect is now refused instead of ignored.** `loadConfig` rejects a `slop.config.yml` key it does not know at every level of the file (the top level, `placement`, `workflow`, `review`, an entry of `workflow.auditGateTemplates`, an entry of `rules`) and a rule id under `rules:` that the registry does not carry; the refusal names the key or id, says where it sits and lists the keys that belong there, and for a rule id says to run `slop-detector list-rules`, which lists the valid ones. `check` and `list-rules` take exactly `text` or `json` for `--format`: any other value, the empty string and another letter case included, prints one line to stderr, prints nothing on stdout, and exits `2`. Both are usage errors: exit `2` on the CLI with nothing scanned, a failed step in the composite action, an error result from the `slop_check` MCP tool. `mergeConfig` is unchanged and still validates nothing, so a library caller with rule packs of its own keeps its own rule ids. Upgrade note: a config that loaded with a stray key or a typo'd rule id now fails the run, and a `--format` value that was silently read as `text` (a mistyped or capitalized one, or the empty string) now ends the run; fix the key, the rule id, or the flag value. In the same spirit, a `changed-files-only` run whose `path` excludes changed files that would otherwise have been scanned now says so in one `::notice` with their number and the first few names, and names `path` as the reason on the line it logs when nothing is left to scan; the exit code is unchanged by either.

### Security

- **hono 4.13.28 in the lockfile.** Lockfile-only update from 4.13.18 for GHSA-fchq-xxfc-3c5m (low; the AWS Lambda adapters put the `Host` header into the request URL without a check), GHSA-mw99-gmf7-9h45 (high; the response body of a `HEAD` request is not cancelled, so its handler keeps running) and six medium advisories (GHSA-35wx-x9pq-979x, GHSA-4g8q-x826-x59j, GHSA-c3fr-c59r-vjqg, GHSA-j3r2-rrfw-mq2r, GHSA-w7f3-43qv-6mx9, GHSA-wc4m-2pcm-27j4). No source or dependency-range changes.

## [0.16.2] - 2026-12-23

### Security

- **A file name or a YAML parser warning can no longer open a job log line with a command of the GitHub runner.** The runner trims the white space off the start of a log line and reads a workflow command from what is left once it begins with `::`, so a scanned file called `::error::two.md`, ` ::error::two.md` or U+3000 followed by the same, and a mistyped argument that carries a line feed, each began a line of the report with a command. The text output of the CLI, the `slop_check` MCP tool result, the error lines on stderr and the argument errors of the command parser now show the second colon as `\x3a` wherever a line would begin with the pair, so such a path reads `:\x3a:error::two.md`; a `::` elsewhere in a line is left as it is, the older `##[` form is broken up as before, and `--format json` still carries the raw path. A warning the YAML parser emits for a config file or for a scanned `pnpm-workspace.yaml` reaches stderr as one escaped line naming the file, without the excerpt the parser prints under it, which carried the same two colons and the `##[` form raw; the config still loads and the findings and the exit code are unchanged. These lines are written to stderr directly, so `NODE_NO_WARNINGS=1` and `--no-warnings` no longer silence them, and a `warning` listener of a library caller no longer receives the parser's warnings. See `docs/integration.md` ("CLI reference").

## [0.16.1] - 2026-12-22

### Fixed

- **A match that waits for a processor on a busy machine is started again instead of failing the check.** The match time bound (250 ms, plus 1 ms for every 50,000 characters of input times patterns) counted wall time, so a harmless regex or glob that waited for a processor was reported as over-bound and `check` exited `2`. The bound now counts processor time, by the rule of the parse bound: a call that ran out of wall time having used less than four fifths of its bound in processor time is started again with more wall time, at most twice. A pattern that does not finish is still over-bound, with the same report and exit code. On a busy machine finding that out takes longer: one call can cost up to 21 times its bound. This also covers the empty-string test a pattern gets when the config loads. See `docs/configuration.md` ("Regex and glob bounds").

### Security

- A file name or a matched text that contains `##[` can no longer start a command of the GitHub runner when the text report or an error line is printed in a job log. The text output of the CLI, the `slop_check` MCP tool result, the error lines on stderr and the argument errors of the command parser show the sequence as `#\x23[`. `--format json` is unchanged and carries the raw text.

### Changed

- Tests only: the refused config parse test and the equal-copy line index test limit processor time instead of wall time, so a slow or busy runner no longer fails them.

## [0.16.0] - 2026-12-22

### Added

- **`check --fail-on warn` makes `warn`-severity findings fail the run.** `slop-detector check` takes a new `--fail-on <block|warn>` option, default `block`, which keeps today's verdict unchanged. With `warn`, a run that holds no `block` violation but at least one `warn` violation exits `1`; `block` violations still fail whatever the option says. Only violation severities count: `info` findings never change the exit code, and neither does the summary's `warnings` list (skipped targets, unmatched globs). A run whose pattern went over the match time bound or whose parser refused a file still exits `2`, and an unknown value is a usage error that exits `2` with nothing scanned, like an unknown pack id. The option never changes the output, only the exit code. The composite GitHub action keeps its own `severity-threshold` input and is unchanged.

### Changed

- The CLI tests also run the `check --stdin-path COMMIT_MSG` shape without `--pack`, which the orchestrator-workflow implementer prompt now prescribes next to the pack-limited one. The CLI behaves as before.

## [0.15.0] - 2026-12-21

### Added

- **A registered `workflow.auditGateTemplates` entry that matches nothing now gives a warning.** A `workflow-slop` scan that reads an audit workflow file (`.github/workflows/audit.yml` or `audit.yaml`) names every registered template whose digest matches no gate block in those files, for example after a typo or after the block was rewritten into a form a built-in shape accepts. Findings and exit code do not change. Nothing is said when the pack is not selected, when no audit workflow file was scanned, or when one was left out for its size or could not be parsed. A deleted or renamed `audit.yml` is not reported. See `docs/workflow-slop.md` ("Registering a gate template").

## [0.14.0] - 2026-12-19

### Added

- **A scan now names every path it was handed that it did not scan.** A file excluded by `ignorePaths` or the built-in ignore list, or an unreadable or empty directory, left a `check` with no trace at all: it was only missing from the `filesScanned` count, so a fail-closed caller could not tell it apart from a path that was checked and clean. The summary grows an optional `notScanned` field, a list of `{ "path", "reason" }` with one entry per handed-in path that was not scanned, where `path` is the argument exactly as it was handed in and `reason` is one of `ignored-by-default`, `ignored-by-config`, `too-large`, `outside-working-directory`, `duplicate` or `no-files`. Every argument is either scanned or named once, and for file arguments `filesScanned` plus the length of `notScanned` equals the number of arguments; a directory argument never lists the files below it (it carries at most one entry, itself with `no-files`, when nothing below it was scanned). The field is absent when it would be empty, so a run that scans everything prints the same JSON as before; exit codes, `filesScanned`, violations and every existing `skipped ...` warning are unchanged. The text output and the `slop_check` MCP result add one line with the count per reason (a `path` the tool skips no longer reads as a plain clean scan), and the composite action prints the same tally as one plain log line without changing its exit code. `checkPath` and `checkFiles` return the field for their own target and oversized files, and `NotScannedReason` is exported from the package entry.

### Changed

- Node 20 is no longer supported: `engines.node` is `>=22`. Node 20 reached end of life, and no CI job of this repository runs it.

## [0.13.0] - 2026-12-18

### Security

- **A crafted file can no longer hold up a scan in the YAML or the TypeScript parser, and a workflow with very many keys no longer costs time quadratic in their number.** Both third-party parsers need time that grows with the square of the input on crafted text (a long run of `export ` in a TypeScript file, of `* ` or of double quotes in a workflow file), and the YAML parser needs gigabytes for a 5 MiB list of short items. Every parse of a scanned file now runs under a time bound of 2000 ms plus 1 ms per 250 characters, counted as processor time (a parse that ran out of wall time on a busy machine is started again with more, at most twice), and `workflow-slop` parses no file over 1 MiB. A file over either bound is refused and fails the run instead of passing as clean: one `not parsed: <file>: ...` warning names the file and the reason, it is listed in `overBound` and in the new `unparsed` field of the summary, `check` exits `2`, the `slop_check` tool returns an error, `checkText` throws, and a run without violations prints `failed, not clean (N files scanned, M file(s) not parsed)`. It is not a finding, so neither a `rules` entry nor a disable comment of the scanned repository can silence it; there is no config key or flag for the bounds. A workflow file between 1 MiB and the 5 MiB read limit, which was scanned before, is now refused. A TypeScript or JavaScript parse that fails with anything but a syntax error (a stack overflow on deeply nested code, or on a chain of some hundreds of calls, members, `else if` branches or concatenated strings in a generated or minified file) is refused the same way, so a scan that covers such a file now exits `2` until the file is listed in `ignorePaths`; before, such a file read as clean and could make the files scanned after it read as clean too. The TypeScript parser is loaded as an instance of this package's own and replaced after an interrupted or failed parse, because such an instance misreads later files. `workflow-slop` also stops paying the YAML parser's duplicate-key check once per pair of keys: a mapping of 30,000 keys took about 16 s and takes under 2 s, with the same findings (the first parse error of a file is still the one the parser reports, a repeated key included). See `docs/configuration.md`, "Parse bounds".
- **The config file and `pnpm-workspace.yaml` are parsed under the same time bound, and no parser throw reads as clean in `workflow-slop`.** Both YAML reads were still unbounded: a config value of a long run of `* ` took 1.1 s at 100 KB, 4.6 s at 200 KB and 16 s at 400 KB, and a `pnpm-workspace.yaml` that `code-slop/phantom-import` reads was no better. A config whose parse does not finish within the bound (2000 ms plus 1 ms per 250 characters), or fails with anything but a syntax error or an unresolvable alias, is now an error of `loadConfig` that names the file, the parser and the bound and says the config was not loaded: `check` exits `2` and the `slop_check` tool returns an error. A `pnpm-workspace.yaml` that does not finish is refused like a scanned file: one `not parsed: <manifest>: ...` warning, an entry in `overBound` and `unparsed`, `check` exits `2`, and `code-slop/phantom-import` reports nothing based on the manifest nobody read. The refusal is kept with the refused text, so the bound is waited for once however many files and directories ask for the manifest while it is unchanged, and a refused manifest that was changed or deleted is read afresh by the next run of the same process. A syntax error or an alias with no anchor reads as before (an error for the config, a manifest that declares nothing). A text too deep for the parser (its own `RESOURCE_EXHAUSTION` error, which used to read as a syntax error and so as an empty manifest) and a merge source that is not a mapping (`<<: 3` under `%YAML 1.1` or with a `!!merge` tag) are refused, not read as empty. Separately, a throw of the YAML parser, or of any rule of `workflow-slop` while it reads the parsed document, which the `catch` sites of the pack read as "nothing to report" or which ended the whole run, now makes the file a refused one (`not parsed: <file>: ...`), enforced by one guard around every rule of the pack and around the check of `workflow.allowExpressions` entries; the other files of the run are still scanned with all their findings. The memory of a bounded parse stays limited by the 5 MiB read limit only. See `docs/configuration.md`, "Parse bounds".

## [0.12.0] - 2026-12-17

### Added

- **Piped stdin is capped like a file, and a corpus run that builds the index without running a corpus rule now says so.** `check` reading stdin stops at the same fixed 5 MiB byte limit as a scanned file, counting the raw bytes of each read (multi-byte input counted in bytes, a character split across reads decoded whole, and invalid bytes counted as the bytes they are rather than the wider characters they decode to), and stdin over the limit ends the run through the same usage-error path and exit code (2) as an empty one, naming the limit with its own advice (a file is skipped by the same limit, so passing the content as a path does not lift it), with nothing scanned; input of exactly the limit is scanned. Separately, a file or directory scan whose corpus pre-pass is on while no cross-file rule runs (`code-slop/unused-export`, `code-slop/single-callsite-helper`), or that runs a cross-file rule with the pre-pass off, now carries one warning naming only the switch or switches that are missing and how to set them (a pack excluded by a `--pack` filter is blamed on the filter, since a config `packs:` entry cannot override it), so such a run no longer reports nothing in a way indistinguishable from a clean codebase. The warning does not change the exit code, and the CLI collapses identical warning texts when it merges one summary per target, so a multi-path run says a run-level warning once.

### Docs

- Docs now say what the code does. `docs/rule-packs.md` names the off-by-default rules of the two default-on packs (`agent-tics/coauthored-by-claude`, `agent-tics/ellipsis-promise`, `prose-slop/redundant-note`, `prose-slop/tldr-at-end`, `prose-slop/triple-adjective`) and how to switch them on; the config example in `docs/configuration.md` says that `prose-slop/redundant-note` is off by default; the M3 roadmap line in `docs/integration.md` no longer reads as the current `ui-slop` rule count and points at `docs/rule-packs.md` instead; and the `placement.allow` JSDoc states the real semantics: patterns are matched per line and only the matched span is excused.

### Security

- **Crafted input no longer costs time quadratic in its length in these rules.** In `ui-slop`: the declaration read (a long name, a long run of spaces in a value, or many colons in front of a `{`), the `background:` read of `gradient-text`, repeated unclosed `<h1`, `<meta` and `<!--` openers, `<img` tags whose quote or brace is never closed, repeated `@keyframes` rules that are never closed, gradient calls nested in each other (`ai-color-palette`), and many `:focus` removals, or removals and `:focus-visible` blocks with many declarations (`focus-outline-removed`). In `prose-slop`: `redundant-note` and `tldr-at-end` on blank lines or long runs of spaces. In `comment-slop`: `comment-restates-next-line` on many comment lines in a row. In `placement-slop` and `review-slop`: the check that a match lies inside an allow, URL or link span, with many matches and many spans. Each of them now takes linear or near linear time with the same findings, positions and messages.
- **A file with some hundred thousand findings no longer ends the run with a `RangeError`.** The matches of `review-slop` and the findings of each file are appended one by one instead of being spread into the arguments of `push`, so the findings of that file, and of the others in the run, are reported. The same holds for a workflow with a very long list or a very long line of statements, which no longer scans clean or ends the run, and for a glob over a very large tree.

## [0.11.0] - 2026-12-16

### Security

- **A scan no longer loads an oversized file into memory.** Scanned files, the config file, `package.json` and `pnpm-workspace.yaml` are read up to a fixed limit of 5 MiB, which also holds for a file that grows while it is read. A scanned file over the limit is left out of the scan and of `filesScanned`, and one warning names it, its size and the limit in the text report, the JSON output, the `slop_check` tool and the action's annotations; the exit code does not change because of it. A config file over the limit is an error. A `binary` file is no longer opened at all and still counts as scanned. When the corpus pre-pass leaves a file out, or the `package.json` that names the entrypoints is over the limit, `code-slop/unused-export` and `code-slop/single-callsite-helper` report nothing in that run. `code-slop/phantom-import` reports nothing for files whose check needs a `package.json` or `pnpm-workspace.yaml` over the limit. The limit has no configuration.
- **Crafted input no longer stalls these rules.** A comment line of a few thousand `*` followed by another character took seconds in one regex test of `comment-slop/ascii-banner` (about 1.5 s for 2000, growing with the cube of the length), and a block comment of `todo old`, a long run of spaces and a second line did the same in `comment-slop/orphan-markers`. Both rules now decide a line in linear time with the same verdicts. The same repair covers `prose-slop/hedging-opener` (a text of blank lines), `agent-tics/stray-invoke-tag` (repeated `<invoke ` that is never closed), `placement-slop` (repeated `](` that is never closed, which the home-path, dated-evidence, opaque-id and tally-phrase rules read through), `workflow-slop` (repeated `${{` that is never closed, and a long run of `#` after a pinned `uses:`) and in `ui-slop` the `font-size` number read and the hsl() colour read of `ai-color-palette`. Some `ui-slop` rules (the pack is off by default), `comment-slop/comment-restates-next-line` on many comment lines in a row, and `prose-slop/redundant-note` and `prose-slop/tldr-at-end` (off by default) still take time quadratic in the length of a crafted file.
- **semver 7.8.6 in the lockfile.** Lockfile-only update of 1 vulnerable record for GHSA-rfgr-cjwv-66j6 (moderate; quadratic CPU use when parsing a crafted version range). No source or dependency-range changes.

## [0.10.2] - 2026-12-15

### Security

- The text report of `slop-detector check` and the text the `slop_check` MCP tool returns keep the path, rule id, message, rationale and warnings of a finding on one line each. A line feed in a file name or a message is shown as a visible `\n` instead of starting a new line, so a name can no longer forge a line of the report. JSON output is unchanged, and `sanitizeForTerminal` keeps its contract for other callers. The MCP error result and the stderr error lines use the same escape. The repository's CI guard scripts apply the same rule to the names they print, encode `%`, CR and LF in `::error::` annotations as GitHub defines it, break the legacy `##[` command form in plain lines, and report an uncaught error as one escaped `::error::` line instead of Node's raw source-line dump.
- The GitHub Action no longer starts `git diff` inside the checkout it scans. It names the checkout with `git -C <workspace>` and starts git from the directory of the running Node binary, so a program placed in the pull request checkout is not picked up by the lookup. The list of changed files is unchanged.

## [0.10.1] - 2026-12-09

### Docs

- The README states that `v1` now points at the release commit of the current version and moves with later releases.
- Four copied examples now work as written. The cross-file rules docs say that the corpus pre-pass switch, the `code-slop` pack and the two `rules` entries are needed together, since the pre-pass alone leaves both rules off and reports nothing, and each example now shows a complete command. The install and CI snippets run `npm ci --no-audit --no-fund` where they said `npm install`. The README's pre-commit line pipes into the built CLI by path, because `xargs` execs the command itself and never sees a shell alias. The action docs tell consumers to set `timeout-minutes` on the job, because the action's own install and build steps cannot carry one.
- The 0.9.0 entry that introduced the `workflow-guard.yml` reusable workflow listed "needs no caller-side Node setup" as a reason it was chosen over the composite action. The composite action sets up Node itself (`actions/setup-node` in `action/action.yml`), so that reason does not distinguish the two: the difference is the dedicated job, the `contents: read` scope and the pin check against `job.workflow_sha`. The released 0.9.0 text is left exactly as it was.

### Security

- The `review-slop` rules found the sentence a context word had to share with
  a match by walking outward from both edges of the match, so a text with no
  sentence boundary in it (a long run of bare `R1` tokens, a machine-generated
  list) made every match re-read the whole text and the cost of a scan grew
  quadratically with the file size. The boundary positions of a text are now
  collected once per scan of it, each window is read off that index with a
  binary search, and the context verdict of each distinct window is computed
  once and reused for the matches that share it. The window, and so every
  finding, is identical to what the outward walks produced; the tests compare
  the two implementations span by span over a seeded corpus and bound the cost
  by counting the characters the window code examines.
- Every command-line byte that appears in a `slop-detector` parse-error message (unknown option, unknown command, the "Did you mean" suggestion, a missing or excess argument) is now escaped before it reaches stderr, so a control or bidirectional character passed as an argument cannot drive the terminal that reads the error. The help output and every exit code are unchanged.
- The composite action now passes a `path` or `config` input spelled through any alias of the workspace (not just the workspace as given or its real path) to the CLI relative to the workspace, so the CLI sees the path as spelled inside the checkout and never follows a symlink there out of it; a path under an in-tree symlink is left for the CLI to judge rather than resolved beforehand.
- The scoped `minimatch` overrides under `@eslint/config-array`, `@typescript-eslint/typescript-estree` and `eslint` are removed, and with them the now empty `overrides` block. Here `eslint` is not a dependency of the package at all but the peer the runtime dependency `@typescript-eslint/parser` pulls in, and the peer the lockfile held (`eslint` 10.3.0, `@eslint/config-array` 0.23.5) asked for a `minimatch` inside the advisory range once the override was gone, so the peer was updated within its own range instead: the lockfile now holds `eslint` 10.16.0 and `@eslint/config-array` 0.23.7, which ask for `minimatch` `^11.0.5` themselves and resolve 11.0.10, the version the overrides asked for, and `@typescript-eslint/typescript-estree` 8.74.0 asks for `^11.0.1` and shares that one `minimatch`. Consumers are not affected: each resolves its own `eslint` peer, none of them takes an override from this package, and the `package.json` of the published package changes only by losing the empty `overrides` block. Dev toolchain and lockfile only: no dependency range, no source file and nothing the shipped rules do changed.

## [0.10.0] - 2026-12-02

### Fixed

- The composite action's `changed-files-only` input description in `action/action.yml` named only `pull_request` events; it now names `pull_request` and `pull_request_target`, matching what `src/action/run.ts` and the README already handle.
- `docs/configuration.md` named the rule-override key `ruleOverrides` when
  enabling the corpus rules; the `slop.config.yml` key is `rules`.
- The default ignores now include `**/pnpm-lock.yaml` and `**/bun.lockb`, so the documented "lockfiles" claim holds for pnpm and bun as it already did for npm and yarn (`pnpm-lock.yaml` used to be scanned as YAML and `bun.lockb`, which has no known extension, as prose). The MCP `slop_check` tool's pack lists can no longer drift from the registry: the off-by-default list in the `packs` argument description is generated from `DEFAULT_PACKS` through a new exported `OFF_BY_DEFAULT_PACKS`, the tool description names all eight packs including `ui-slop` and `review-slop`, and a parity test pins both against the registry and the pack defaults.
- The README's pre-commit example (`xargs cat | slop-detector check --stdin-path PR_BODY.md`)
  merged every staged file into one invented document: file names with
  spaces broke the pipeline silently, line numbers and path-scoped rules
  pointed at `PR_BODY.md` instead of the real files, and a staged deletion
  was passed to `cat`. The example is now
  `git diff --cached --name-only -z --diff-filter=ACMR | xargs -0 -r slop-detector check`,
  which scans each staged file under its own path and does nothing when
  nothing is staged, and stdin is shown only for one document (for
  example a commit message through `--stdin-path`).
- The README's GitHub Action example now pins commit SHAs (`actions/checkout` and a `<commit-sha>` placeholder for the action) and explains why a tag is not enough; it also says that `v1` does not contain the fixes listed under `[Unreleased]`. `docs/integration.md` no longer recommends pinning the action at `@v1`.
- An unknown pack id under `packs:` in `slop.config.yml` is still refused (exit 2), and the error now names the unknown id(s) and lists every valid pack id again, as the `--pack` filter does; the list is derived from the pack id schema.
- A `placement.markers`, `placement.allow` or `review.allow` regex that is refused as unsafe (nested quantifier, backreference, over the length cap) and also matches the empty string, such as `(a*)*`, now gets only the safety message. It used to get a second, misleading empty-match message as well.
- Findings in a large file no longer cost time quadratic in their number when the file text reaches the line index as an equal-content copy of the string it cached last. The line-index cache compared the whole text on every lookup in that case and kept the old string object, so each finding read the full file again; it now keeps the newest object, which makes later lookups an identity comparison. Findings and positions are unchanged.

### Security

- The composite action's `uses:` step (`actions/setup-node`) is now pinned to a full 40-hex commit SHA with the version as a trailing comment, and every remote `uses:` in the repo's `.github/workflows/*.yml` was swept the same way, so a moving major tag cannot silently change the action code a runner fetches. The local `uses: ./packages/slop-detector/action` and the `workflow-guard.yml` reference (already SHA-pinned by callers) are unchanged; Renovate already groups github-actions digest updates, so the pins stay current automatically.
- **`hono` 4.13.18** (GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-3gg2-335m-rxc6): the lockfile resolves 4.13.18 (was 4.13.13), which fixes `csrf()` ignoring `text/ping` requests, `validator('form')` skipping multipart bodies with extra parameters, `mount()` forwarding paths that bypass scoped middleware, RegExpRouter skipping wildcard middleware, and the `css` helper HTML injection (affected: `< 4.13.16`). Lockfile only, pulled in through `@modelcontextprotocol/sdk`; the declared ranges are unchanged.
- **`@hono/node-server` 2.1.8** (GHSA-qv5m-9pm6-hqp3, GHSA-jpvv-r467-5p4w): the lockfile resolves 2.1.8 (was 2.1.5), which fixes a process crash on `ECONNRESET` during an async WebSocket upgrade and a backslash in the request path being parsed as a separator (affected: `>= 2.0.0, < 2.1.6`). Lockfile only, pulled in through `@modelcontextprotocol/sdk`; the declared ranges are unchanged.
- **`zod` ^4.6.7** (GHSA-mrhx-c7xc-m3w5): the dependency range and lockfile now resolve the v4 core, which is where the advisory is fixed. `src/config.ts` moved to the native v4 API and `src/mcp.ts` runs unchanged on it (`z.partialRecord` keeps `packs:` partial; value-dependent `.refine` messages became `.superRefine`, since v4 silently drops the v3 function-parameter form). Config validation accepts and rejects exactly what it accepted and rejected before; the issue JSON inside the `Invalid config at ...` message changed zod's default fields (for example an unknown pack id now reports `unrecognized_keys` instead of `invalid_enum_value`). The `slop_check` tool schema is unchanged except for the `additionalProperties: false` key the SDK no longer emits for stripping objects, and its input-validation errors carry zod 4's default wording (for example `Invalid input: expected string, received number at text`).
- **`@hono/node-server` 2.1.5** (GHSA-rmxm-3fg6-px4f), installed through `@modelcontextprotocol/sdk`: the lockfile resolves 2.1.5 (was 2.0.12), which fixes `serveStatic` decoding the request path a second time so that middleware on static paths could be bypassed. Lockfile-only, within the existing range. The MCP server in `src/mcp.ts` uses the stdio transport only, so the HTTP adapter is not on a path this tool runs.
- **`minimatch` 11.0.3** (GHSA-g3hv-75wg-m249, globparts denial of service; fixed only in 11.x), installed through `@typescript-eslint/parser` (`@typescript-eslint/typescript-estree`) and its auto-installed `eslint` peer (`eslint`, `@eslint/config-array`): `package.json` gets scoped `overrides` entries for those three consumers (`minimatch` `^11.0.3`), and the lockfile resolves `minimatch` 11.0.3 (was 10.2.5) plus its new dependency `@isaacs/nonrecursive-glob-match` 1.0.3, so `npm audit` and `npm audit --omit=dev` report 0 in this package. A scoped override rather than a bump: minimatch is not a direct dependency, and every consumer in this tree only calls `minimatch()`, `new Minimatch(...).match()` (eslint also with `partial`) and reads `Minimatch#pattern`, all of which 11.x keeps (11.x removes `makeRe`, `Minimatch#regexp`, `AST` and `matchOne`, none of which these consumers call). Nothing in `src/` calls minimatch: the only parser entry is `parse()` without `project` or `projectService`, so the one minimatch call in typescript-estree (`allowDefaultProject`) and the `eslint` and `@eslint/config-array` code are not on a path this tool runs. npm `overrides` only apply to the root project, so they reach installs made from this package's own lockfile (repo CI, the composite action, the reusable workflow guard) and not an install of a packed tarball (`npm install ./slop-detector-<version>.tgz`) or a dependent package, which resolves minimatch from the installing project's tree.
- Text output of `check` and the `slop_check` MCP tool result now escapes terminal control characters (C0 except newline and tab, DEL, C1, U+2028 and U+2029) in file paths, rule ids, messages, rationales and warnings as visible `\xNN` or `\uNNNN` sequences, so a scanned file name or file content (for example an escape sequence inside a stray `<invoke ...>` tag) can no longer drive the terminal. `--format json` and the action annotations are unchanged.
- Symbolic links in repository content are no longer followed out of the checkout. The composite action's `changed-files-only` mode classifies each changed path with `lstat` and scans only regular files whose real path lies inside the workspace: a changed symbolic link (to a file or directory, inside or outside, or dangling) and a file reached through a symlinked parent get a `::warning` annotation, a non-regular entry such as a submodule gets a `::notice`, and none of them is passed to the CLI, so a pull request can no longer make the action read a file outside the checkout and echo matched text from it in an annotation. `check` with explicit targets skips a target spelled inside the working directory whose real path leaves it and names it in the summary's `warnings` (the exit code is unchanged by the skip); targets spelled outside the working directory, in-tree links and directory walks behave as before. A `--config` spelled inside the working directory that resolves outside it is refused with exit 2 before it is read, naming the path only. The action passes its `path` and `config` inputs relative to the workspace whenever they lie inside it, as spelled or through its real path (a symlinked `GITHUB_WORKSPACE`, `/tmp` against `/private/tmp`), so an absolute input cannot step around these checks. The containment helper lives in `src/util/path-containment.ts` and compares real paths on both sides; the pattern anchor stays lexical, and `checkPath`, `checkFiles` and `checkText` are unchanged.
- The MCP server's `slop_check` tool reads `path` and `configPath` only when they exist and their real path lies inside the server's working directory (symbolic links followed on both sides); a relative value resolves against that directory, and anything else is refused with a `slop_check: ... is outside the server's working directory` error before a file is opened or a config is loaded. `text` input and `filename` are unchanged. A config inside the working directory that enables `placement.markers` can still echo matched text from in-root files; `docs/integration.md` names this residual.
- A config regex or glob can no longer stall a scan on a single run against text. They are checked in two layers: a structural check when the config loads, and a time bound on every run of a pattern against text. The structural check is unchanged and still best-effort: `placement.markers`, `placement.allow` and `review.allow` refuse the common nested-quantifier shapes (a group repeated more than twice whose body holds a variable-count repeat, `?` included: `(a+)+`, `(.*)*`, `(\w+\s?)+`, `((ab)+)+`, `(?:a{2,})+`, `(a{1,16})+`, `(a?a?)+`, `(a+){3}`), a backreference, and a pattern over 512 characters, with a message naming the field and the pattern; glob fields (`ignorePaths`, `treatAsProse`, `treatAsCode`, `entrypointGlobs`, `placement.instructionGlobs`, `review.allowPaths`) refuse more than 8 wildcards (`*` or `**`), and a run of `**/` collapses to one when a glob is compiled; delimited repeats such as `(\w+/)+` are refused too, write `[\w/]+` instead. What it does not recognise (overlapping alternation under one repeat such as `(a|a)*`, an alternation with a branch that can match the empty string such as `((a|)(a|))+x`, adjacent overlapping repeats such as `a+a+x`, nested fixed counts such as `((a+){2}){2}x`, a glob at the 8-wildcard cap) now runs under the new bound: every run of those fields against text is interrupted after 250 ms (plus 1 ms per 50,000 characters of input times patterns), on the same thread through a `vm` context with a timeout, so the engine and the library functions stay synchronous. A pattern that is interrupted is reported once, in `CheckSummary.warnings` (the text and JSON output of `check`, the `slop_check` result, the action's `::warning` annotation) and in the new `CheckSummary.overBound`, naming the config field and the pattern, and is treated as not matching for the rest of the run (a marker that never matches finds nothing, an allow pattern excuses nothing, an ignore glob ignores nothing); the other patterns and files are scanned as before, to the end, and everything is reported. Such a run fails: `check` exits 2 (also when it found violations; one stderr line names the patterns), the action prints the warnings and every violation annotation as for any other run and then fails with an `::error` that names the patterns, and the `slop_check` tool returns an error result with the full text. A run with no violations is rendered as "failed, not clean" in the text output and the tool text, not as clean. The scanned content, not only the config, can push a legitimate pattern over the bound (a long line against `\w+@corp\.com`), and the pattern then stays disabled for every later file of that run, which is why the run fails instead of passing as clean. The report and the disabling hold per loaded config, so `check` over several paths reports and waits for a pattern once; a `dir/**` ignore glob is reported once under the text the config carries. A single document (`check --stdin-path`, `slop_check` with `text`, `checkText`) has no warnings channel, so an over-bound pattern fails that run with the same message (exit code 2 from the CLI). The bound is per call: the total cost of a scan can still grow with the number of files and chunks while no single call goes over it, and the check that matches found spans against allow spans after the match (`placement.allow`, `review.allow`) is not bounded. Both are named residuals in `docs/configuration.md`. The empty-string test of a pattern at config load runs under the same bound and refuses a pattern that does not finish. Globs of a few wildcards on ordinary paths cannot run long and are matched without the bound. The scan itself also does less work for the same result: compiled globs and regexes are reused, the allow patterns run only once a rule has a candidate to excuse, and the answers that several rules share for a file (instruction file, allowed path, allowed text) are computed once per file. `docs/configuration.md` ("Regex and glob bounds") has the full description.
- The stderr error lines of `check` (the action catch and the top-level `parseAsync` catch, prefix `slop-detector:`, exit 2) and of the MCP server's startup catch (prefix `slop-detector-mcp:`, exit 1) now carry the message through `sanitizeForTerminal` and escape literal newlines to `\n`, so a scanned file path, a `--config` path or a rule message holding terminal control characters can no longer drive the terminal or forge a second stderr line from inside one message; the line stays one line. Text and JSON reports, the `slop_check` tool result and the stdout-error line built from errno codes are unchanged.
- **cross-spawn 7.1.2 in every lockfile.** Lockfile-only update from 7.0.6 for GHSA-ghv9-86vm-4v8m (critical; command injection on Windows when spawning batch files). No direct dependency or code changed.
- **`minimatch` 11.0.10** (GHSA-cf2h-pxjq-68xw, high; GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75, moderate; all affect `<= 11.0.7`), installed through `@typescript-eslint/parser` (`@typescript-eslint/typescript-estree`) and the dev toolchain: the three scoped `minimatch` overrides now ask for `^11.0.8` (was `^11.0.3`), so the lockfile resolves 11.0.10 (was 11.0.3) and `@isaacs/nonrecursive-glob-match` 1.1.0 (was 1.0.3). `minimatch` 11.0.10 declares `engines.node` `20 || >=22`, which is the package's own `>=20` minus Node 21. Lockfile and override only; no application code changed.

### Changed

- Test only, no behaviour change: the line-index scaling test no longer asserts an absolute wall-clock bound, which failed at random on shared runners (the cause was the quadratic lookup cost listed under Fixed). It now asserts the index build count and a deterministic work count (a new `lineIndexWorkCount` export next to `lineIndexBuildCount`), which catch a per-finding scan through the counted paths or a per-finding index rebuild, and a second test compares the run time at 5000 and 20000 findings (median of three runs each, ratio below 11; the current code measures about 4, a scanning lookup about 12 to 17), which also catches an uncounted quadratic lookup.

## [0.9.0] - 2026-10-12

### Changed

- Reusable workflow `workflow-guard.yml` (task d9b3c9f1): the `ref` input is now optional. The tool is checked out from `job.workflow_repository` at `job.workflow_sha`, so the commit is pinned once, in `uses:`. With `ref` omitted the job requires `job.workflow_ref` to be exactly `<job.workflow_repository>/.github/workflows/<file>@<job.workflow_sha>` (a branch or tag pin fails closed); the job also prints `workflow_ref`, `workflow_repository` and `workflow_sha` before the checks; with `ref` given, the existing 40-hex and equality checks apply unchanged, so callers passing `ref` keep working. An empty or non-hex `job.workflow_sha` still fails.
- An unknown pack id now fails instead of being ignored (task d85097bd): `check --pack <id>`, the MCP `packs` argument and `packsByFilter` throw for an id the registry does not know, naming the unknown id(s) and listing the known packs. The CLI exits 2 and the composite action fails with exit 2 and an `::error` annotation, where a typo such as `ui-slp` previously scanned nothing and reported a clean run. Pack names under `packs:` in a config file were already rejected by schema validation.

### Added

- `ui-slop` grows from 6 to 10 rules (task 681fd3b9), re-implemented in this package: `focus-outline-removed`, `viewport-zoom-disabled`, `img-missing-alt` and `lorem-ipsum-placeholder`, all default-on (the pack itself stays opt-in). The package now ships 52 rules.
- Composite GitHub Action at `packages/slop-detector/action` (task 6b887410): builds the CLI from the checkout at the action's ref, runs it with `--format json`, emits one `::error`/`::warning`/`::notice` annotation per violation and fails at or above `severity-threshold` (`block` default; exit 2 for CLI or input failures). Changed-files-only lists files with `git diff --name-only -z`, so non-ASCII and unusual names survive, and validates the event's base/head SHAs. Inputs: `path`, `pack`, `config`, `severity-threshold`, `changed-files-only`. See the README's "GitHub Action" section.

- Reusable workflow `.github/workflows/workflow-guard.yml` (task a17055cc): other repositories run the `workflow-slop` pack with `uses: LanNguyenSi/agent-dx/.github/workflows/workflow-guard.yml@<sha>` and an optional `config` path (an optional `ref: <sha>` input repeats the pin as a consistency assertion; see the Changed entry for task d9b3c9f1). When `ref` is given, the job refuses one that is not 40 lowercase hex characters or differs from `job.workflow_sha` before any checkout or install; it builds the CLI from agent-dx at that commit, and scans the caller's checkout with `contents: read` only. Chosen over the composite action because it runs in its own job with `contents: read` only, needs no caller-side Node setup, and can verify its own pin against `job.workflow_sha`. See "Use from another repo" in `docs/workflow-slop.md`.

### Fixed

- `ui-slop` CSS comment stripping no longer treats an unquoted `url(/*x.png)` as a comment opener (task 7278f024): the unquoted url body runs to its closing paren, so a later rule such as `b:focus { outline: none; }` is no longer hidden up to the next `*/`.
- `ui-slop` style rules no longer lose findings behind a quoted `/*` (task 0a28dde8): CSS comment stripping now skips quoted strings, so `content: "/*"` followed by a later `*/` no longer hides every rule in between. A string ends at its closing quote or at a newline, as in CSS.

### Security

- **`@modelcontextprotocol/sdk` 1.32.1** (GHSA-6qxp-vccf-f47h, task aff72e2b): the lockfile resolves 1.32.1 and the dependency range is now `^1.32.1`, so consumers cannot resolve an affected version. Since 1.30.1 the SDK's HTTP server transports apply a 4 MiB default request-body limit and a 100-message batch cap.

### Docs

- The GitHub Action's usage example pins `@v1`, the action's first tag, which points at this release's commit; a commit SHA remains the immutable pin. `docs/integration.md` no longer calls the action and the reusable workflow unreleased.

## [0.8.0] - 2026-10-05

### Changed

- `workflow-slop/run-expression` now scans executed `with:` inputs (for
  example `actions/github-script`'s `script`) inside a composite action's
  `action.yml`/`action.yaml`, not only in workflow files, and
  `workflow.allowExpressions` usage counting follows the same file set.
  `workflow-slop/node20-action-major` now also reads a composite action's
  `runs.steps[].uses`. Repositories running `--pack workflow-slop` may see
  new findings in their composite actions.

## [0.7.0] - 2026-10-04

### Added

- Composite action metadata files are now scanned for the `run:` injection
  shape: `workflow-slop/run-expression`,
  `workflow-slop/unparseable-workflow` and
  `workflow-slop/unsupported-yaml-construct` also read an `action.yml` or
  `action.yaml` in any directory, including the repository root, because
  GitHub executes a composite action's `runs.steps[].run` exactly as it
  executes a workflow step's `run:`. `workflow-slop/node20-action-major`
  still only scans workflow files, and so does `run-expression`'s
  executed-input (`with:`) scan, which stays a documented blind spot inside
  an `action.yml`.

### Fixed

- `slop-detector-mcp --version` now exits cleanly when its stdout reader
  closes before the version write, without installing an error handler while
  the MCP stdio transport serves requests.
- `workflow-slop/audit-gate-shape` now accepts an explicitly tagged boolean
  whose decoded text is a core-schema false (including quoted case variants
  and YAML escapes) for a gate step's or job's `continue-on-error`. A sequence
  or mapping at either level now
  produces its own refusal instead of being read as absent, even when the
  separate YAML construct finding is disabled.
- `workflow-slop/audit-gate-shape` no longer certifies a gate whose
  `continue-on-error` a `%YAML 1.1` directive resolves to false without
  being written false: `off`, `no` and `n` (lower, Title or UPPER case) on the step or its job
  are now reported, as they already were in a 1.2 file. The rule clears a
  value only when its source text is `false`, `False` or `FALSE`, because
  whether GitHub Actions applies the 1.1 rules to such a file is not
  established. The finding names the value as written (`off`) instead of the
  resolved `false`.
- `workflow-slop/audit-gate-shape` now refuses a gate with no `shell:` whose
  `runs-on:` list holds a literal Windows label next to a label that is not
  a string (`[self-hosted, windows, 1]`, a `%YAML 1.1` boolean such as `on`,
  a null, an expression or a nested list). That list was left unresolved and
  certified as bash, while `[self-hosted, windows]` was refused.
- `workflow-slop/unsupported-yaml-construct`: the `matched` text of a
  merge-key or non-text-key finding quoted the key's whole source range, so
  a key written over many lines (`? !!merge |` with a block scalar, a
  multi-line quoted key) put an unbounded multi-line blob in the output. It
  is now the key's first line, cut to 80 characters, with an ellipsis when
  anything was dropped. Positions and verdicts are unchanged.
- The rule's rationale (shown by `--explain`) now states the YAML 1.1 case
  accurately: a key is read as a merge symbol whatever its text only with a
  `!!merge` tag; under a `%YAML 1.1` directive only a plain `<<` is.
- `slop-detector check -f json` piped into another process was cut at the
  pipe buffer, because the process exited right after the write. It now
  sets the exit code and lets stdout drain, so a large report arrives whole.
- A failed write of the report to stdout is now handled by kind. If the
  reader went away (`| head -c 10`; the write fails with `EPIPE`,
  `ENOTCONN` or `ECONNRESET` depending on the platform and the reader), the
  run ends with its verdict's exit code and prints nothing. Any other error
  (a full disk, a bad descriptor) prints one line naming the error code on
  stderr, without a stack, and exits 2, since the report was not delivered.
  A pty whose other end closed reports `EIO`, which a device error also
  raises, so it counts as such a failure.

## [0.6.0] - 2026-09-30

### Added

- `workflow-slop/unsupported-yaml-construct` (block, on by default with the
  pack): a `<<` merge key, a YAML alias the pack cannot resolve (no anchor
  of that name precedes it, it refers to a node that contains it, or
  resolving every alias in the file would visit more than 200000 nodes), an
  anchor name defined more than once in a file, or a mapping key that is
  itself a mapping or a sequence, is reported instead of scanning clean.
  YAML resolves an alias to the definition that precedes it, but a parser
  that replays anchored nodes can resolve an alias nested inside another
  anchored node to a different definition, so a redefined name is reported
  at the `&name` token of each later definition and no alias to it is
  resolved. `audit-gate-shape` refuses, instead of certifying, a gate whose
  shell, `runs-on` or `continue-on-error` read passes through an unresolved
  alias or a key it cannot name (such an alias or a collection used as a key
  in the workflow, job, `defaults`, `defaults.run` or step mapping, or
  inside `runs-on:`), even where the new rule's finding is disabled. The
  pack now has six rules and the package 48.

### Fixed

- A finding's line and column are read from one index of the newline
  positions per file (a binary search per offset) instead of a scan from
  the start of the file per finding, so a file with many findings costs
  its size plus its findings rather than their product. Every pack builds
  its positions through the same helper, so this applies to all of them; a
  `workflow-slop` file with 20000 `run:` findings took about 20 s and now
  takes well under a second on a development machine. Positions are
  unchanged, including CRLF, a BOM, an offset at a line start or past the
  end of the text, and multi-byte characters (the column still counts
  UTF-16 string indexes).
- `workflow-slop`: a `<<` merge key that `yaml` reads as a merge symbol
  never certifies an audit gate. Under a `%YAML 1.1` directive (and under a
  `!!merge` tag in a YAML 1.2 file) `yaml` parses `<<` as a scalar whose
  value is a symbol and merges it, so the key had no name the pack could
  read yet was not counted as unnameable: `audit-gate-shape` certified a
  gate whose `shell: pwsh` arrived through `<<: *b` (at the step, job,
  workflow, `defaults` or `defaults.run` level, or inside `runs-on:`), and
  `unsupported-yaml-construct` did not report the key. A scalar key is now
  nameable only when its value is a string, a null, a boolean or a number,
  so a merge symbol, a date or a binary value used as a key is refused by
  `audit-gate-shape` even where `unsupported-yaml-construct` is disabled.
  The merge symbol is reported by `unsupported-yaml-construct` like any
  `<<` key, and a date or binary key is reported by it too, with its own
  message. A key a `!!merge` tag makes a merge symbol (`!!merge shell:`) is
  quoted as written in the finding, at the same position, not as `<<`. The
  rule's rationale now lists the date or binary key. Plain `yes`, `on` and
  numeric keys of a `%YAML 1.1` file are unaffected.
- `workflow-slop`: a mapping that carries the same key twice once its alias
  keys are resolved (`shell: bash` followed by `*K : pwsh`, with `K`
  anchoring `shell`, in either order, or two alias keys resolving to the
  same name) was certified by `audit-gate-shape` and scanned clean: YAML's
  duplicate-key check does not see through an alias key, and the gate's reads
  take the first occurrence. `unsupported-yaml-construct` now reports the
  alias key with a block finding, and `audit-gate-shape` refuses a gate
  whose read path passes through such a mapping (the workflow, the job, a
  mapping enclosing the step, `defaults`, `defaults.run`, the step, or
  anything inside `runs-on:`), even where that finding is disabled. A
  duplicate of that kind anywhere else in an audit workflow (a step's
  `env:`, another job), any alias the pack could not resolve there (no
  preceding anchor, a self-containing alias, or a file over the alias
  resolution budget), and any anchor name defined twice, even one no alias
  refers to, refuses every gate in the
  file the same way; the message says the file cannot be read the way
  GitHub Actions reads it and names at most the first three sites by line,
  so its length does not grow with the number of sites. The check runs once per mapping
  during alias expansion. Keys are compared by their resolved value, so a
  plain `shell` matches an alias to `'shell'`, `"s\x68ell"` or
  `!!str shell`. Two plain keys of the
  same name are still reported by `unparseable-workflow`, as before.
- `workflow-slop` resolves YAML aliases before any structural read. GitHub
  Actions accepts anchors and aliases (its changelog entry "Actions: YAML
  anchors and non-public workflow templates" and the "Reusing workflow
  configurations" page), so an executed `with:` input supplied through
  `with: *w`, a `uses:` supplied through `uses: *act`, and a `shell:`,
  `defaults:`, `runs-on:` or `continue-on-error:` supplied through an alias
  were previously skipped or read as absent (`audit-gate-shape` certified a
  gate whose `defaults:` alias carried `shell: pwsh`, while an alias used
  directly as a `shell:` value refused as "not a scalar value"). They now
  read as the value they stand for, from one anchor table built in a single
  pass, so the work stays linear in the size of the file; a finding on
  aliased content is reported once, at the anchor (a disable comment on the
  anchor line therefore applies to every alias site).
- A `<<` merge key is not merged (GitHub documents no merge-key support and
  its workflow parser has no merge-key handling), and it no longer reads as
  absent: `audit-gate-shape` refuses a gate whose shell, `runs-on` or
  `continue-on-error` read passes through a merge key or an unresolvable
  alias instead of certifying it, and the new rule reports the key.
- New fixtures pin behaviour that had none: an unlisted bash path at job and
  workflow `defaults.run.shell`, the lone-path refusal for `/bin/bash` and
  `/usr/local/bin/bash`, a duplicated `runs-on:` key reported as
  `unparseable-workflow`, and the over-match direction of the executed-input
  name fold (`ßcript` against a configured `sscript`).

### Changed

- Runtime messages and findings that pointed readers to "the README section"
  for the pattern anchor, the workflow-slop rules, or the audit-gate scope
  now name the doc that actually holds that content (`docs/configuration.md`
  or `docs/workflow-slop.md`), matching where those sections moved.
- The published package now ships `docs/`, so the README's relative links
  and those runtime pointers resolve in the installed package too.
- `placement.instructionGlobs` in the agent-dx root `slop.config.yml` now
  also covers every package's own reference docs (`packages/*/docs/*.md`),
  closing a gap the package README refresh (#373, #374) left: those docs
  are public reference text (shipped on npm where a package's `files` include `docs/`) with the same leak risk, but only
  `packages/*/README.md` was covered. A single `*` segment never crosses
  `/`, so this glob reaches a file directly inside a package's own `docs/`
  directory but not a nested `docs/okf/**` bundle doc, with no separate
  exclude needed. The only hit this surfaced (`friction-log/docs/
  sync-export.md`'s `/Users/you/` example, moved there by the same README
  refresh, previously excused by a `placement.allow: "/Users/you/"` entry
  removed as dead once that content left `instructionGlobs`' scope) is
  fixed at its source: rewritten as the angle-bracket placeholder
  `/Users/<name>/`, which `home-path` already treats as generic, instead
  of reintroducing the allow entry.

## [0.5.0] - 2026-09-21

### Changed (breaking)

- `check <file> [<file>...] --config slop.config.yml` now anchors every
  path pattern family (`review.allowPaths`, `placement.instructionGlobs`,
  `entrypointGlobs`, `ignorePaths`, `treatAsProse`, `treatAsCode`) to the
  `--config` file's own directory, but only when the checked target
  actually lies inside that directory; an out-of-tree or central config
  (for example `check . --config ../shared/slop.config.yml`, or an
  absolute path to a config outside the scan) leaves the pre-existing
  per-target resolution unchanged, so `check .`'s own verdict never moves
  under a config it doesn't sit next to. The CLI's file/directory branch,
  its `--stdin-path` branch, and the MCP `slop_check` tool's `path` and
  `text` branches now all derive the anchor through the same helper
  (see the README's "Path pattern anchor" section), so an explicit file
  argument, a `--stdin-path` value, and an MCP call are judged exactly as
  `check .` judges the same target under the same config. Stdin without
  `--stdin-path` (or with an empty one), and MCP `text` without a usable
  `filename`, name no target and are never anchored, so the working
  directory cannot decide WHETHER the input is anchored; their scan root
  for `review.allowPaths` and `placement.instructionGlobs` is still
  derived from the process working directory, exactly as before the
  anchor existed. Previously a
  root-anchored pattern silently stopped matching once a file was passed
  as an explicit CLI argument instead of being reached by walking a
  directory target (measured against several findings across two files
  in an orchestrator run that `check .` did not reproduce), the MCP
  `path`/`text` branches never anchored at all and could disagree with
  the CLI for the same input, and `ignorePaths`/`treatAsProse`/
  `treatAsCode` matched a file's path exactly as spelled on the command
  line rather than relative to the config, so an absolute or
  differently-spelled argument could be scanned or classified
  differently than the same file reached by walking a directory.
  **Breaking:** a directory or file target that lies below the config
  file's own directory now resolves every pattern relative to that
  config directory, not relative to the target itself; a pattern written
  relative to a scanned subdirectory stops matching once `--config` is
  given, rewrite it relative to the config file's directory instead (see
  the README's "Path pattern anchor" section for the one-line migration
  note).

### Added

- New public API surface: `CheckOptions.configAnchor`, the optional
  config-pattern anchor that `ignorePaths`, `treatAsProse` and
  `treatAsCode` are matched against, alongside the existing `scanRoot`
  that `review.allowPaths`, `placement.instructionGlobs` and
  `entrypointGlobs` use. A library caller of `checkPath`, `checkFiles` or
  `checkText` that sets only `scanRoot` keeps the previous as-spelled
  matching for those three families; setting both to the config file's
  directory is what reproduces the CLI's and the MCP tool's behaviour.
  The README's "Path pattern anchor" section now states the resolution
  per family and per case as a table rather than as one rule, because the
  two groups genuinely differ once the anchor is absent.

## [0.4.0] - 2026-09-20

- `workflow-slop/run-expression` now also scans one `with:` input a data
  list names as code the action executes, BEFORE the rule's ordinary
  `with:` exemption applies: previously every `with:` input was treated
  as inert action data (a file path, a label), which is wrong for an
  action whose input is itself a script that action runs. The default
  list (`src/data/executed-action-inputs.ts`) has one entry:
  `actions/github-script` -> `script`, verified by reading that action's
  own source (`dist/index.js` passes `with.script` to `new
  AsyncFunction(...)` and invokes it). A `${{ ... }}` inside a listed
  input is now flagged with a message naming the input as executed code,
  scanned through the same allowlist `run:` uses (so the documented
  non-attacker-controllable contexts stay clean there too); every other
  `with:` input of the same step, and this input name on an action not on
  the list, stay exempt as before. Matching is `owner/repo` only,
  case-insensitive, independent of the step's ref (tag, sha, branch) --
  unlike `node20Majors`'s `owner/repo@vN` key, there is no version
  component, since the input is executed as code by every published
  version of a listed action. The input-name half is also matched
  case-insensitively, with a literal space folded to an underscore, by
  the expression `@actions/core`'s `getInput` itself applies
  (`name.replace(/ /g, "_").toUpperCase()`): `with: script:`,
  `with: Script:`, and `with: SCRIPT:` on `actions/github-script` all
  match the same entry. The fold goes up because Unicode case folding is
  not symmetric: a key spelled with a dotless i (U+0131) or a long s
  (U+017F) upper-cases to `SCRIPT`, reaches `INPUT_SCRIPT` on the runner,
  and is matched here, where a lower-case fold would scan it clean.
  This scan only reads `.github/workflows/*.yml`/`.yaml`, like every
  workflow-slop rule: a listed action's input executed inside a
  composite action's own `action.yml` is a documented, deliberate blind
  spot, not covered here. Extendable per repo via the new
  `workflow.executedActionInputs` config list (`owner/repo:input`
  entries, additive on top of the default list, rejected at config-load
  time if written with an `@ref`); the FIRST colon after `owner/repo`
  separates it from the input name, so an input name can never itself
  contain a colon, and a literal space in an input name must be written
  as an underscore (matching folds it back).
- Fail-closed fix in the same rule: a step whose `uses:` key is present
  but null (`uses:` with nothing after it) or an empty string
  (`uses: ""`) no longer counts as a `uses:` step for the `with:`
  exemption (or for the new executed-input match above). Previously the
  exemption only checked for the *presence* of a `uses:` key, so a
  malformed or placeholder `uses:` still silenced everything under its
  `with:` block, including a `run:` key placed there. A step whose
  `uses:` is a real, non-empty value (including a `./local` path or a
  `docker://` reference this pack cannot resolve to an `owner/repo`)
  keeps the ordinary exemption; only the null/empty case changes.
- `review-slop` now recognises `reviewed`, `reviews`, and `reviewing` as
  review-process context in the `round-reference` word form, bare `R` token,
  and severity-letter `finding-id` gates. Previously those gates accepted
  `review` and `reviewer` but missed these inflections, so `C4 was reviewed
  and closed.` stayed clean while `C4 was fixed.` fired. Measured with
  `node packages/slop-detector/dist/cli.js check . --pack review-slop --format json`
  from the monorepo root: 699 files scanned and 810 violations before, then
  699 files scanned and 813 violations after. Existing review-slop hits
  in the package's intentional examples remain fixtures; this change does not
  expand `allowPaths` or alter the pre-existing corpus.
- The npm tarball now ships a `LICENSE` file matching the repo root LICENSE
  (MIT), asserted by the monorepo's `lint-package-licenses` CI job.
- `review-slop/finding-id` now also matches a severity-letter finding id:
  an uppercase `H`, `M`, `L`, or `C` (high, medium, low, critical)
  followed by exactly one digit and an optional lowercase letter, the
  same shape and hyphenated-year exclusion the `F` form already has. The
  `F` form stays ungated; the new severity-letter alternative only
  counts when the same sentence also carries a review-process word
  (`review`, `reviewer`, `finding`/`findings`,
  `fix`/`fixed`/`fixes`/`fixing`, or `round`/`rounds`) -- the same
  sentence-window mechanism `round-reference`'s own bare-token gate
  already uses -- since these four letters collide with plain
  vocabulary (heading levels, chip generations, cache layers, a hazmat
  class) far more often than a capital `F` does. Measured with
  `node dist/cli.js check . --pack review-slop` from the monorepo root:
  696 files scanned both times, 530 violations before this change, 811
  after (281 new `finding-id` hits, entirely from severity-letter ids
  now caught in pre-existing content such as
  `packages/orchestrator-workflow/docs/okf/log.md`'s own review-round
  entries; that pre-existing corpus is not scrubbed as part of this
  change). The gate is coarse, not disambiguation: a sentence naming
  one of the four letters clears only because no review-process word
  shares it, not because the pack understood the sentence's topic, so
  a genuine bug-fix sentence that happens to name one of them (a chip
  generation, a cache layer) still fires as a known, accepted false
  positive; `review.allow` (or `review.allowPaths`) is the escape
  hatch for such a line, not a smarter gate.
- `package.json`: a new `exports` subpath, `slop-detector/packs/workflow-slop`,
  next to the existing pack subpaths; the `yaml` dependency floor moves
  from `^2.5.0` to `^2.8.3`.

### Added

- `workflow-slop` gains three rules closing the gap between a fleet
  sweep fixing something by hand and nothing then guarding against it
  recurring:
  - `workflow-slop/node20-action-major`: flags any `uses:` value
    (job-level or step-level, not inside a step's own `with:` input
    block) whose `owner/repo@major` is on a data-driven Node-20 GitHub
    Actions list, matched case-insensitively and tolerant of a trailing
    prerelease-ish ref suffix (`@v4-beta` still resolves to major `v4`).
    A prior fleet-wide sweep across the workspace's repos replaced every
    Node-20-runtime action major (`actions/checkout@v4`,
    `actions/setup-node@v4`, and others) with a newer major, but nothing
    stopped a later workflow edit from reintroducing one (a copy-pasted
    step from an old example, an unreviewed dependency bump). The list
    lives in `src/data/node20-actions.ts` (not hardcoded rule logic):
    each entry was verified by fetching that action's `action.yml` at
    the moving major tag and reading `runs.using`, confirming
    `actions/checkout@v4`, `actions/setup-node@v4`,
    `softprops/action-gh-release@v2`, `actions/github-script@v7`,
    `docker/build-push-action@v5`/`@v6`, `docker/login-action@v3`,
    `docker/metadata-action@v5`, `docker/setup-buildx-action@v3`,
    `astral-sh/setup-uv@v4`/`v5`/`v6`, `actions/setup-python@v5`,
    `codecov/codecov-action@v4`, `actions/upload-artifact@v4`,
    `actions/cache@v4`, `actions/download-artifact@v4`,
    `actions/setup-go@v5`, `actions/configure-pages@v5`,
    `actions/deploy-pages@v4`, `peter-evans/create-pull-request@v6`, and
    `pnpm/action-setup@v4` are all `node20` at those tags. Every entry was
    reached the same way: scan a corpus of real workflow files for live
    `uses:` majors, then fetch each candidate's own `action.yml` and read
    `runs.using`. `softprops/action-gh-release@v1` was checked and
    deliberately excluded: its `action.yml` reports `runs.using: node16`,
    not `node20`, at that tag (its `@v2` major is `node20` and is
    listed). The `docker/*`-owned actions above are JS actions
    (`runs.using: node20`, `main: dist/index.js`), not container actions,
    despite the `docker/` org prefix; a genuinely `runs.using: docker`
    action or a composite action is never Node-20 by itself and is
    intentionally never on this list. The list is extendable per repo via
    `workflow.node20Majors` (additive) and `workflow.node20MajorsIgnore`
    (subtractive, applied after `node20Majors`) in `slop.config.yml`, so
    a newly discovered or newly fixed major doesn't need a package
    release. A `uses:` pinned to a full commit sha is only checked when
    the same line also carries a trailing `# vN` comment; a bare sha pin
    is a documented limitation, not a finding.
  - `workflow-slop/audit-gate-missing`: reports an `audit.yml` in which
    no step's normalised shell statements invoke `npm audit` with a
    recognised `--audit-level` (`low`/`moderate`/`high`/`critical`;
    `moderate`/`low` are stronger gates than `high`/`critical` and also
    satisfy it). A gate command that exists only in a shell comment,
    only inside a here-doc body, or only in a `run:` scalar style this
    pack does not analyse as shell text (a folded `>` block, a
    multi-line or quoted scalar) is not a present gate. Scoped to files
    literally named `audit.yml`/`audit.yaml` under `.github/workflows/`,
    and to `npm audit` specifically: a `pnpm audit`, a non-npm audit
    command, or a reusable-workflow-call `audit.yml` with no `run:` step
    reports as missing rather than being silently skipped.
  - `workflow-slop/audit-gate-shape`: reports a gate step unless its
    normalised run block matches a recognised SHAPE or an exact template
    the consuming repo registered. This is an allowlist, not a
    blocklist of neutralisation patterns: an enumeration of the ways a
    gate can be defused leaks in the false-clean direction (the next
    bash construct nobody listed scans green), while an allowlist leaks
    into false positives, which are visible and fixable. For a
    `block`-severity security gate that is the only acceptable leak
    direction. The two recognised shapes are `R-bare` (exactly one
    statement, first in the block, an optional `timeout <arg>` prefix,
    any `npm audit` flags, and no operator, redirection or substitution)
    and `R-classify` (exactly one statement disabling `errexit`, the
    gate strictly inside the window, at most one `VAR=$?` capture after
    the gate, the gate optionally piped only into `tee` and only with
    `set -o pipefail` set earlier, exactly one `set -e` restore, then
    `if`/`then`/`else`/`elif`/`fi`/`echo`/`printf` statements plus
    `exit` statements that each exit either a non-zero literal or the
    captured status, including at least one of each, with no `exit 0`,
    no bare `exit`, no other `exit` operand and no reassignment of the
    captured variable; before the window only assignments,
    option-enabling `set -` statements, `mkdir`, `mktemp`, `cd`, `echo`,
    `printf`, and a `trap` whose own body does not call `exit`). Every spelling bash accepts for those `set`
    calls is parsed rather than pattern-matched, so `set +eu` and
    `set +o errexit` open the window and `set -eo pipefail` and
    `set -euo pipefail` restore it. A `continue-on-error` on the gate
    step or its enclosing job that cannot be proven `false` (a literal
    `true`, the string `"true"`, or an unresolved `${{ }}` expression)
    is reported too.
  - Both rules consume one normalised view of the run block instead of
    its raw text, and there is no second path: here-doc bodies dropped
    (the redirection statement itself kept), physical lines joined
    across backslash continuations, each logical line's trailing shell
    comment stripped by a quote-parity scan with escaped-double-quote
    handling, each line cut into statements at unquoted
    `;`/`&&`/`||`/`|` boundaries outside any command substitution, and
    each match honoured only where the shell would honour it (a command
    word such as `set +e` must start outside any quoted span, so
    `echo "set +e"` is data; an expansion such as `$?` also counts
    inside double quotes, so `STATUS="$?"` is a real capture).
  - The normaliser refuses to certify a block carrying a construct it
    does not model and reports the reason instead: a `run:` value that
    is not a literal block scalar (`|`) or a single-line plain scalar, a
    here-doc redirection (or one whose terminator cannot be located), a
    shell function definition, an `eval`, a backgrounding `&` (a
    `2>&1`/`&>log`/`>&2` redirection is not one), an unbalanced quote on
    a logical line, or a command substitution spanning a statement
    separator. A construct that slips past that list still has to match
    a recognised shape, and no shape permits a statement it does not
    name, so a miss there is a false positive rather than a false clean
    from an unnamed statement; which branch a named `exit` sits in is not
    evaluated (a documented limit).
  - New config knob `workflow.auditGateTemplates`, a list of
    `{ name, sha256 }` or `{ name, statements }` entries; an entry
    carrying neither or both is rejected at config-load time. A block
    whose normalised statements (each trimmed, prefixed with the `;`,
    `&&`, `||` or `|` boundary it followed, joined by newlines) hash
    to a registered digest is recognised, which is how a legitimate but
    unmodelled gate block (helper functions, a custom exit-code
    mapping) is accepted without rewriting it. A matched template is
    trusted as is: no shape analysis runs on it. The package ships no
    template of its own, since a canonical gate block is org content,
    not package content; `test/fixtures/fleet-audit-real-shape.yml` is
    the test fixture for the mechanism and the README shows how to
    register one. The operating cost is the flip side of the same
    property: a deliberate change to a registered block, including a
    harmless one, changes its digest and is reported until the operator
    updates the entry in that repo's `slop.config.yml`. Comments,
    indentation, blank lines and line-ending style are normalised away,
    so a pure reformat does not move the digest.
  - Documented limits, each with a fixture: the rules are bound to the
    file name (`audit.yml`/`audit.yaml`), so a gate living in another
    workflow file is outside both; `R-classify` requires that the
    captured status is handed to `exit` without proving that value is
    non-zero at runtime, and does not evaluate the branch conditions
    deciding which `exit` is reached; and a registered template is
    trusted as is, so the review that justified registering it is the
    only thing standing behind that block.

- New pack `workflow-slop` (off by default, opt in via `--pack
  workflow-slop` or `packs.workflow-slop: true`), rule
  `workflow-slop/run-expression`: flags any `${{ ... }}` expression
  interpolated directly into a `run:` scalar under
  `.github/workflows/*.yml`/`*.yaml`, unless the expression is one of a
  documented allowlist of non-attacker-controllable contexts. Anchored on
  a real incident: an agent-tasks release workflow interpolated
  `${{ steps.target.outputs.expected }}` (a tag-derived value) straight
  into a `run:` body; a tag such as `mcp-server-v0.0.0";id;"` passes
  `git check-ref-format`, GitHub substitutes the expression before bash
  parses it, and the job (holding `id-token: write` and publish rights)
  executed the payload, skipping the version gate (fixed in agent-tasks
  by routing through `env:`), but nothing in the fleet prevented the class
  from recurring in the next workflow edit.
  - **New pack, not a rule inside an existing one.** `placement-slop`'s
    domain is org-/machine-/time-bound evidence leaking into reusable
    Markdown instruction files (prose-kind); `code-slop`'s is
    source-level anti-patterns in TypeScript/JavaScript via its AST
    corpus. Neither fits a YAML-structural, security-severity check over
    `.github/workflows/*.yml`, and folding it into either would mean
    either pack's default-severity/config surface (`placement.*`,
    `corpus`) governing an unrelated concern. A new pack keeps its own
    `workflow.allowExpressions` config surface (mirroring
    `placement.allow`'s per-pack shape) and its own CI status check
    (`workflow-guard`, separate from `placement-guard`'s doc-hygiene
    lint), the same reasoning `placement-slop` itself was split out for.
  - **Detection is YAML-structure-aware**, not text/regex-shaped: the
    rule parses each candidate file with the `yaml` package (already a
    dependency) and walks the parsed tree for `Pair`s whose key is `run`
    and whose value is a scalar node, then scans that scalar's *raw
    source slice* (via the node's byte range) for `${{ ... }}`: this
    finds every `run:` style (plain, single- or double-quoted, and
    multi-line block scalars `|`/`>`) and never fires on a `${{ }}` in
    `name:`, `if:`, `with:`, or `env:`, since those are different keys
    entirely rather than a coincidentally-similar text pattern.
  - **Allowlist, verified against GitHub's own docs** (both fetched
    during this task, no local paraphrase assumed correct): the
    [contexts reference](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts)
    documents `github.workspace`, `github.action_path`, `github.run_id`,
    `github.run_number`, `github.run_attempt`, `github.sha`,
    `github.job`, `github.repository`, `github.repository_owner`,
    `github.actor`, `github.event_name`, `github.workflow`,
    `github.server_url`, `github.api_url`, `github.token`,
    `runner.temp`, `runner.os`, `runner.arch`, and `runner.tool_cache` as
    runtime-assigned metadata (ids, counts, usernames, paths), never
    attacker-supplied free text, so allowed. `secrets.<NAME>` (any name) is
    allowed structurally: the secret's value is never attacker-supplied.
    The [security hardening guide](https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions)
    walks through exactly this `run:`-injection shape using
    `github.event.pull_request.title` as its example of untrusted input
    and recommends the same `env:`-routing fix this rule's message
    points at; the contexts reference documents `github.head_ref` as
    "the `head_ref` or source branch of the pull request" (named by a
    forked contributor) and `github.ref`/`github.ref_name` as the
    triggering ref (attacker-controlled for a `push`-on-tag trigger,
    which is the exact incident shape above): all four
    (`github.ref`, `github.ref_name`, `github.head_ref`,
    `github.base_ref`), plus `github.event.*`, `steps.*.outputs.*`,
    `needs.*.outputs.*`, `inputs.*`, `env.*`, and `vars.*`, are NOT
    allowed, matching the task brief's list exactly.
  - **`matrix.*` deliberately excluded from the default allowlist**: it
    is only safe when every value the matrix can take is a literal
    written in the workflow, and a single `run:` scalar's text gives no
    way to confirm that (the matrix could be built from `steps.*.outputs`
    or an untrusted `include`/`exclude`). A repo that has verified its
    own matrix is literal-only can allowlist a specific field via the new
    `workflow.allowExpressions` config array (exact-match, additive).
  - **Found and fixed one refinement during fleet validation, not in the
    task brief**: `steps.<id>.outcome` and `steps.<id>.conclusion` are
    NOT step outputs (the contexts reference documents both as exactly
    one of `success`/`failure`/`cancelled`/`skipped`, assigned by the
    runner itself, never attacker-influenced), but the rule as first
    written flagged them anyway (`steps.` was entirely unallowlisted).
    Running the guard over this repo's own workflows surfaced two
    concrete instances (`npm-deprecate.yml`, `npm-dist-tag.yml`, both
    echoing `${{ steps.<id>.outcome }}` into a log line). Added a
    structural allowlist entry for `steps.<id>.(outcome|conclusion)`
    rather than routing those two lines through `env:` for no security
    benefit; `steps.<id>.outputs.*` stays unallowlisted and still fires.
  - **Fleet scan** (every git repo directly under the workspace root with
    `.github/workflows` on its resolved default branch, archived from
    `origin/<default>` without touching any repo's working tree): 39
    repos checked, 32 carry `.github/workflows`, 15 clean, 17 with
    findings totalling 54 occurrences. The dominant shape by far is a
    tag/version value computed into a step output and interpolated
    unrouted into `release.yml`'s `run:` (the same class as the
    motivating incident, just not yet exploited elsewhere); the remainder
    is unallowlisted `matrix.*`. Fixing those is explicitly out of scope
    for this change (each becomes its own task, or falls under the held
    fleet-wide guard-rollout task); see the run's fleet-scan table for
    the full per-repo breakdown. This repo's own `.github/workflows`
    scanned clean once the `steps.*.outcome`/`.conclusion` refinement
    above was in place.
  - Wired into this repo's own CI as a new `workflow-guard` job in
    `.github/workflows/ci.yml` (sibling to `placement-guard`, not folded
    into it): `node packages/slop-detector/dist/cli.js check . --pack
    workflow-slop --config slop.config.yml`. Wiring pattern for other
    repos documented in `README.md` ("workflow-slop by example").
  - **Follow-up review round, four fixes**:
    - New rule `workflow-slop/unparseable-workflow`: `yaml`'s parser
      does not throw on most syntax errors, it records them on
      `doc.errors` and still returns whatever partial tree it managed to
      build, which `run-expression` then walked without knowing it was
      incomplete. A workflow file broken partway through (an
      unterminated quoted scalar, an unbalanced flow collection) could
      silently drop everything after the break, including an unsafe
      `${{ ... }}` expression, and report clean. The new rule reports one
      `block`-severity finding whenever a scanned workflow file has a
      YAML syntax error, naming the file and the first parse error, so a
      broken file always produces at least one workflow-slop finding.
    - `run-expression` no longer treats a `run:` key nested under a
      step's `with:` block as a shell script: a custom action's own
      input can be named `run` (an arbitrary action parameter, not
      something GitHub executes), and the walk previously matched on the
      key name at any depth regardless of parent; the gate is now keyed
      on schema position (a `with:` pair's own containing mapping must
      also carry a `uses:` key), not on a mapping key literally spelled
      `with` anywhere, since the earlier name-only gate let a mapping
      merely named `with` (a job, for instance) silence every `run:` in
      its whole subtree.
    - `workflow.allowExpressions` entries are now validated at
      config-load time (the bare expression body only, not the
      `${{ ... }}` wrapper) and an entry that matched no scanned `${{ ...
      }}` expression is surfaced in `CheckSummary.warnings`, the same
      mechanism `placement.instructionGlobs` already uses for a
      zero-match pattern.
    - Corrected the fleet-scan totals above and the CHANGELOG entry that
      first shipped them: the agent-dx row was stale against the shipped
      `steps.<id>.outcome`/`.conclusion` allowlist entry, so the correct
      totals are 15 clean / 17 with findings / 54 occurrences, not the
      14/18/56 first reported.

- New pack `review-slop` (off by default, opt in via `--pack review-slop`
  or `packs.review-slop: true`): three rules, `review-slop/finding-id`
  and `review-slop/round-reference` (block), `review-slop/handoff-phrase`
  (warn), flag run-local review tokens (finding ids like `F1`/`F2a`,
  round references like `round 2`/`R3`/`review round 1 fixes`, and
  workspace-handoff phrases like `per the <workspace> handoffs`) leaking
  into Markdown files, TypeScript/JavaScript source comments, test titles,
  and a commit-message file (`check --stdin-path COMMIT_MSG`, or a path
  ending `COMMIT_EDITMSG`/`.commitmsg`).
  - Precision, since every one of these token shapes also occurs as
    ordinary prose: `finding-id` takes a capital `F` plus exactly one
    digit and an optional lowercase letter, so a two-digit `F16`/`F22` (a
    function-key range) and an `F1-2026`-shaped version or date never
    match. A digitless `review round` never matches at any severity: that
    is the workflow kit's own name for its own mechanism, not run-local
    evidence. `round N` and a bare `RN` token match only when the same
    sentence also carries a review-process word (`review`, `finding`,
    `fix`, or, for the bare token, `round` itself), so `round 2 of the DNS
    retry`, a Cloudflare `R2` bucket and `DeepSeek-R1` are left alone.
    "The same sentence" is bounded by a `.`, `!` or `?`, a blank line, a
    Markdown heading line, or the start of a list item, so a
    `## Review rounds` heading and a preceding bullet do not lend their
    words to the bullet below, while one list item's own soft-wrapped
    continuation line is part of the same sentence.
  - A test title is the first string-literal argument of an
    `it`/`test`/`describe` call, including a chained
    `.only`/`.skip`/`.each`/`.concurrent`/`.for` (up to two deep, so
    `it.only.each` counts) and the two curried `.each` forms whose title
    sits in the outer call, `it.each(table)("title", fn)` and
    ``it.each`table`("title", fn)``.
  - Config surface: `review.allow` (regex allowlist; a matched span is
    excused on the Markdown surface, and a matching whole comment or whole
    test title on the two code surfaces) and `review.allowPaths` (glob
    allowlist matched against the scan-root-relative path, with a
    user-typed leading `./` normalized away as `placement.instructionGlobs`
    already does, default `["**/CHANGELOG.md"]`, since a repo's changelog
    convention narrating rounds and finding ids by design is a
    config-level allow rather than a violation).
  - Negative fixtures that stay clean: a tracker id (`e904f25a`),
    `round-trip`, a version number (`v1.2.3`), a bare plural `rounds`
    without a digit or `review` prefix, a hyphenated `round-2`
    cross-reference, and an `R1`/`F1` code-block label; fenced and inline
    code spans are stripped from Markdown before either block rule runs.
  - Anchored on pandora batch 51
    (`.ai/runs/2026-09-13-quickwins-batch51`): four review rounds (or
    post-merge cleanup commits) across five repos were spent on exactly
    this token class, caught only by grep, nothing mechanical. agent-dx
    PR #263 (commits `8d46ca09`, `494f1a32`) carried finding-id test
    titles (`F1:`, `F2a:`, `F2/F5 crossover:`) and round/handoff-phrase
    comments (`review round 2 finding F5`, `(F1, review R1)`, `per the
    pandora handoffs`) before a follow-up cleanup commit removed them by
    hand.
  - `packages/orchestrator-workflow`'s `assets/agents/implementer.md`
    gains a matching pre-return rule naming this pack's exact check
    command; see that package's own CHANGELOG.md.

- `check` takes one or more positional paths (`check fileA fileB`), each
  scanned and folded into one result, with a path named twice (or spelled
  two ways) scanned once instead of counted twice. `--pack` is a
  repeatable single-value option (`-p a -p b`, or one comma-separated
  `-p a,b`) rather than a variadic one, so `--pack review-slop fileA
  fileB` no longer swallows the two paths as pack names. Two invocations
  that used to pass silently are usage errors (exit `2`): a real path
  together with `--stdin-path`, which only ever names piped content and
  never opens a file; and reading stdin with nothing to read, where
  emptiness rather than TTY-ness is the predicate, so a TTY,
  `< /dev/null`, an empty pipe and a whitespace-only pipe all report
  instead of printing a clean report over an empty document (exit `0`,
  "0 violations"), which reads as "checked, found nothing" when nothing
  was checked. A stdin that is opened and then never written to and never
  closed, which is what a CI step or an agent harness spawning the CLI
  with stdio inherited hands it, no longer hangs forever: the read is
  bounded by a 10-second first-byte timeout, armed once before the first
  byte and cleared for good on the first chunk that arrives (a producer
  that writes some data and then stalls forever mid-stream is not bounded
  by it and hangs like an ordinary pipe again, since a producer that has
  proven it is alive is trusted to keep going), and reports the same
  usage error. `SLOP_DETECTOR_STDIN_TIMEOUT_MS` overrides that bound for
  a producer that legitimately takes longer to write its first byte.

- `stripFencedCode`, shared by `prose-slop`, `agent-tics` and
  `review-slop`, anchors both the opener and the closer of a backtick or
  tilde fence to the start of a line, with CommonMark's up-to-three
  spaces of leading indentation. Unanchored, a mid-sentence run of three
  backticks or tildes (prose about fences, a `~~~` used as a visual
  separator) opened a "fence" that ran to the next such run anywhere
  later in the file and blanked every word between them, hiding real
  findings from every rule that reads prose through this helper. On this
  repo's own tree the anchoring surfaced 56 previously masked warnings
  (54 `prose-slop/em-dash`, 2 `prose-slop/hedging-opener`), all of them
  in one Markdown file that discusses a stray triple-backtick run in
  prose; the block count and both CI pack scans are unchanged.
- `workflow-slop/audit-gate-shape` now reads the shell a gate step
  actually runs under (the step's own `shell:`, else its job's
  `defaults.run.shell`, else the workflow's `defaults.run.shell`) and
  refuses to certify anything it does not resolve to bash, before the
  shape allowlist and before a registered template is considered (a
  template match is an attestation about the script as bash text).
  Previously every gate step's `run:` block was analysed as bash
  whatever its interpreter, so a `pwsh`/`python`/`cmd` gate whose text
  resembled a recognised shape, or matched a registered template, could
  be certified while never running as the script it was checked as.
  Certifiable: an absent shell at all three levels; the literal `bash`;
  and a custom shell command template whose program token is the bare
  `bash` or one of `/bin/bash`, `/usr/bin/bash`, `/usr/local/bin/bash`,
  whose last token is the only `{0}`, and whose tokens in between are
  all on a closed allowlist of options that neither suppress nor replace
  execution (`-e`, `-u`, `-x`, singly or clustered; `-o <name>` or a
  cluster ending in `o` followed by `<name>`, for `pipefail`, `errexit`,
  `nounset`, `xtrace`; `--noprofile`; `--norc`). So `bash {0}`,
  `bash -e {0}` and GitHub's own expansion
  `bash --noprofile --norc -eo pipefail {0}` certify, while
  `bash -c true {0}`, `bash -n {0}`, `bash --version {0}`, `./bash {0}`
  and `bash.exe {0}` refuse: the runner executes exactly the named file
  with exactly those arguments, so a first-token or basename match would
  certify a gate that never runs the audit. A template without `-e` is
  certifiable because neither recognised shape relies on the invoking
  shell's `-e`/`pipefail` (`R-bare` permits no trailing statement,
  `R-classify` manages `errexit` and its `exit` itself); that reasoning
  does not extend to a registered template. Refused with a message
  naming the shell, the level it came from and, for a template, the
  offending token: `pwsh`, `powershell`, `python`, `cmd`, `sh`, any
  other program, a differently-cased `Bash`, a non-literal `${{ ... }}`
  value, a `shell:` key present but empty or not a scalar, and an absent
  shell on a job whose `runs-on:` literally names a Windows runner
  (label `windows` or `windows-*`, case-insensitive, also through the
  runner-group object form's literal `labels:`). Residuals, documented
  in the README: a `runs-on:` given as an expression, a matrix reference
  or an object without literal labels is not resolved; YAML anchors and
  merge keys are not followed; `env bash {0}`, `sudo bash {0}` and a
  bash at an unlisted absolute path refuse although they run bash. A
  shell refusal carries its own message tail naming the real remedies
  (an explicit bash `shell:`, or the reviewed per-line or per-repo
  opt-out). README updated with the decision and a short adoption recipe
  for registering a reviewed gate block's digest; no change to the
  recognised `R-bare`/`R-classify` shapes.

## [0.3.1] - 2026-08-26

### Changed

- `placement.instructionGlobs` in the agent-dx root `slop.config.yml` now
  also covers every package README (`packages/*/README.md`), closing a
  gap the `placement-guard` CI job (`check . --pack placement-slop
  --config slop.config.yml`) had against that location kind (agent-tasks
  80e4743d, itself filed from two independent mutation-probe findings in
  agent-tasks batch27: an implementer inserted a dated/tallied evidence
  line into `okf-kit/README.md` and a reviewer repeated the same probe
  across five locations, in both cases with the guard staying clean). The
  repo-root `README.md` is deliberately not covered: it is the monorepo
  overview, not a single package's own doc.
  - The wildcard immediately surfaced 50 pre-existing findings across 6
    files, by rule: `home-path` 30 (27 bare `~/`, 2 `/Users/you/`, 1
    `/home/node/`), `tally-phrase` 8, `org-marker` 8, `dated-evidence` 2,
    `opaque-id` 2. Every one was resolved, not deferred, by one of three
    mechanisms:
    - **`placement.allow` (28 findings):** a new narrow entry for the
      literal two characters `~/` and one for the literal string
      `/Users/you/`. A bare `~/` is portable by construction (unlike
      `/Users/<name>/` or `/home/<name>/`, it never bakes in a literal
      username), so it carries no machine-bound information to leak;
      package READMEs use it constantly as the generic "your home
      directory" idiom in install/usage examples
      (`mcp-token-audit/README.md`, `git-batch-cli/README.md`,
      `friction-log/README.md`). `/Users/you/` is the same idiom spelled
      as a literal placeholder word instead of an angle-bracket one
      (`friction-log/README.md`'s `sync_export` example). Both entries
      are deliberately narrow (exact literal matches, no wildcards), so
      `/Users/<realname>/` and `/home/<realname>/` still fire; verified
      by two mutation probes: inserting `/Users/lannguyensi/git/pandora`
      into a covered README still BLOCKs, and `placement.markers` gained
      a lowercase `"lannguyensi"` entry (marker matching has no implicit
      `i` flag, and this org's own machine-path convention, e.g.
      `-Users-lannguyensi-git-pandora`, writes the handle lowercase)
      after a probe showed `~/.claude/projects/-Users-lannguyensi-git-pandora/`
      and `~/../lannguyensi/...` passing silently through the `~/`
      allow; both now fire as `org-marker` after the new marker. A third
      probe line, `~/git/pandora` (no username at all), still passes:
      this is a known, accepted limitation of the `~/` allow, not a gap
      to close, since there is no username in it to catch.
    - **`slop-detector:disable-line` / `disable-next-line` (12
      findings):** `slop-detector/README.md`'s own "`placement-slop` by
      example" section deliberately contains evidence-shaped lines (a
      home path, a dated tally, an opaque id, a table row listing
      `n=8`/`p=0.016`/`so far` as sample tokens, and a prose mention of
      `/home/node/app`) to demonstrate what each rule catches; rewriting
      them would defeat their purpose as examples. The fenced sample
      lines themselves stay pristine (no inline comment on the evidence
      text); the marker comment immediately above each carries a
      `slop-detector:disable-next-line=placement-slop` instead. The
      table row and the prose paragraph (not inside the fenced sample)
      keep an inline `disable-line` comment. This mechanism is
      file/line-scoped, unlike a config-level `allow` regex, so it
      cannot mask a finding anywhere else.
    - **Content edits (10 findings):** real example values with nothing
      to preserve, replaced with generic placeholders:
      `github-api-tool/README.md` (5 `org-marker` occurrences, a real
      org handle in CLI examples, now `your-org`, and the repo-name
      example next to it now reads `repo-a repo-b` for the same reason);
      `friction-log/README.md` (2 `org-marker` occurrences, a `repo:`
      YAML example and a "zero `<org>`-stack assumptions" sentence, plus
      1 `opaque-id`, a `projectId:` YAML example, now generic
      placeholders); `slop-detector/README.md`'s own dogfood anecdote (1
      `org-marker`, a real org handle naming this org's PR sample, now
      genericized with the specific counts moved into this entry: the
      first real run found real violations, mostly em-dashes and
      auto-appended agent-harness footers, across a majority of the
      sampled PRs, zero false positives). One real measurement,
      `orchestrator-workflow/README.md`'s Haiku 4.5 `effort:`-drop
      paragraph (1 `dated-evidence`), was reworded to what that
      package's own CHANGELOG `0.23.0` entry actually documents (the
      harness ignores the pinned `effort:` value on Haiku 4.5 rather
      than rejecting it) and anchored there, instead of duplicating a
      new `[Unreleased]` entry, since inserting one above versioned
      sections shifts every citation into that CHANGELOG by line count
      and would have re-broken 16 already-fixed anchored citations in
      the OW OKF bundle. A separate, more specific wire-probe claim
      (the Claude Code CLI itself silently drops the `effort:`
      parameter for Haiku 4.5 rather than rejecting it, dated
      2026-08-19) is not what `0.23.0` records, so the README no longer
      makes that exact claim; the orchestrator has that sentence and its
      date for the run files, since it is not duplicated in this
      CHANGELOG either (same reason).
  - `placement-slop/README.md` also gained a short recommendation (rule
    only, no counts, no task ids) pointing a monorepo at
    `packages/*/README.md` as a `placement.instructionGlobs` value, and
    dropped the now-inaccurate "the same content in README.md never
    fires" line in favor of describing the built-in defaults plus how a
    repo can widen them.
  - Corpus re-measured clean after all of the above: `check .` at the
    repo root stays green, 390 files scanned, 0 violations. Confirmed by
    toggling each mechanism independently: with the two `~/`/`/Users/you/`
    allow entries removed (disable comments and edits left in place),
    exactly 28 findings reappear; with every disable comment stripped
    (allow entries and edits left in place), exactly 12 findings
    reappear in `slop-detector/README.md`; 28 + 12 + 10 = 50.
- `packages/slop-detector/package.json`'s `files` array now includes
  `CHANGELOG.md`, so it ships with the published package alongside
  `README.md`.
- OKF bundle docs (`packages/*/docs/okf/**`) are deliberately **not**
  covered by `placement.instructionGlobs` at all, for the whole bundle
  consistently. Measured: a `packages/*/docs/okf/*.md` wildcard on the
  orchestrator-workflow bundle surfaces 14 pre-existing violations across
  5 of its 6 module docs (`index.md`, `model-preselection.md`,
  `review-gate-and-waivers.md`, `run-state-lifecycle-and-markers.md`,
  `subagent-contracts-superset.md`) plus 72 in `log.md` alone. These docs
  carry verification stamps, tallies, and task ids by design: okf-kit's
  sources-fresh / re-verify convention re-stamps them with exactly this
  kind of dated evidence on every verification pass, and the bundle
  already has its own mechanical freshness guard (`okf-kit check` in
  CI). `log.md` is the bundle's own append-only log, the same reason
  `CHANGELOG.md` is never in `instructionGlobs`. Editing bundle document
  content to satisfy a second, unrelated guard would fight the tool that
  already owns that content's shape. This change did touch two of the
  bundle's own listed *sources* (`orchestrator-workflow/README.md` and,
  transiently, `orchestrator-workflow/CHANGELOG.md`), which is not the
  same thing as touching the bundle documents themselves: the five
  module docs that list either file as a `sources:` entry
  (`install-fence-mechanics.md`, `model-preselection.md`,
  `run-state-lifecycle-and-markers.md`, `review-gate-and-waivers.md`,
  `subagent-contracts-superset.md`) were re-verified against the new
  README wording (no citation range or anchor targets the edited
  paragraph; the edit kept the same line count so no other citation into
  that file shifted either) and re-stamped per the bundle's own
  `timestamp:` frontmatter convention. `okf-kit check --json
  packages/orchestrator-workflow/docs/okf --repo-root .` reports the
  same 13 `citations-resolve` warnings and 22 notices as origin/master,
  and 0 `sources-fresh` warnings after the re-stamp (6 before it).
- `CHANGELOG.md` files anywhere in the repo: unchanged, still never
  matched by any `instructionGlobs` entry (verified: this very entry,
  carrying a date, a tally, and an agent-tasks task id, stays green under
  `check .`). This is the pack's existing, intentional carve-out for
  evidence that is supposed to live somewhere, and this change does not
  touch it.
