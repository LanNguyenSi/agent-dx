# Configuration reference

Full `slop.config.yml` schema, severity overrides, the path-pattern anchor rule, the cross-file corpus pre-pass, and the per-line disable comments. See the [README](../README.md) for the quick-start commands.

## Severity model

Each rule has a default severity:

- `block`: exits non-zero in CLI, fails pre-commit / CI checks. Used where a match is almost never legitimate: leaked tool-call tags, machine-bound paths and configured org markers in instruction files, all six `workflow-slop` rules, and run-local review finding ids and round references. `slop-detector list-rules` shows each rule's default.
- `warn`: surfaced but does not fail by default. Default for stylistic rules. A caller that treats warnings as mandatory runs `slop-detector check --fail-on warn`: a run then exits `1` as well when it holds at least one `warn` finding (`block` being the other value and the default; see the [CLI reference](integration.md#cli-reference)).
- `info`: listed but treated as advisory. Used for rules that have legitimate counter-examples.

Promote any rule to `block` (or downgrade to `info`) per repo:

```yaml
# slop.config.yml
rules:
  prose-slop/em-dash:
    severity: block
  agent-tics/claude-code-footer:
    enabled: false
```

## Configuration

```yaml
# slop.config.yml
packs:
  agent-tics: true
  prose-slop: true
  comment-slop: false

rules:
  prose-slop/em-dash:
    severity: block
  prose-slop/redundant-note:
    enabled: true # the rule is off by default, so it needs this explicit opt-in

ignorePaths:
  - "**/vendor/**"
  - "docs/legal/**"

treatAsProse:
  - "**/CHANGELOG.md"
  - "**/templates/*.txt"

treatAsCode:
  - "**/Dockerfile.*"

placement:
  markers:
    - "example-org"
  instructionGlobs:
    - "**/PLAYBOOK.md"
  allow:
    - "github\\.com/example-org/"

workflow:
  allowExpressions:
    - "matrix.node"

review:
  allow:
    - "R1"
  allowPaths:
    - "**/CHANGELOG.md"
```

Defaults applied even without a config: `agent-tics` and `prose-slop` packs on; `comment-slop`, `code-slop`, `ui-slop`, `placement-slop`, `workflow-slop`, `review-slop` off; ignores cover `node_modules`, `dist`, `build`, `coverage`, `.git`, lockfiles (`*.lock` such as `yarn.lock` and `bun.lock`, `package-lock.json`, `pnpm-lock.yaml`, `bun.lockb`); `placement.markers`, `placement.instructionGlobs`, `placement.allow`, `workflow.allowExpressions`, `workflow.node20Majors`, `workflow.node20MajorsIgnore`, `workflow.auditGateTemplates`, and `workflow.executedActionInputs` default to `[]`; `review.allow` defaults to `[]` and `review.allowPaths` defaults to `["**/CHANGELOG.md"]` (a configured list replaces it; see [the review-slop docs](review-slop.md)).

An `ignorePaths` entry, or a built-in default, that keeps a file handed to the run out of the scan is reported in `CheckSummary.notScanned` rather than counted in `filesScanned`: reason `ignored-by-default` when the built-in list matches it and `ignored-by-config` when only a configured entry matches it (a file both match reads `ignored-by-default`). A directory argument from which nothing was scanned is named `no-files`, also when an ignore list is the cause. See [the accounting rule in the integration reference](integration.md#cli-reference).

### Unknown keys and rule ids are refused

A key the tool does not know is a setting the operator believes they made and which changes nothing, so the config loader refuses the file instead of ignoring the key. This holds at every level of the file: the top level, `placement`, `workflow`, `review`, an entry of the `workflow.auditGateTemplates` list, and an entry of `rules`. A rule id under `rules:` that the registry does not carry is refused the same way, because an override of `prose-slop/em-dsh` silences nothing. The message names the offending key or id, says where it sits (`in placement`, `in rules."prose-slop/em-dash"`, `in workflow.auditGateTemplates[0]`, `at the top level of the config file`) and lists the keys that do belong at that place; for a rule id it says to run `slop-detector list-rules`, which prints every valid one. The refusal ends the run as a usage error: exit 2 on the CLI, a failed step in the composite action, an error result from the `slop_check` MCP tool, with nothing scanned.

`mergeConfig` is the library caller's entry and validates nothing: it takes the `ConfigFile` the caller built and merges it over the defaults, so a caller with rule packs of its own keeps rule ids this package's registry has never heard of. Only `loadConfig`, which reads a config file for this tool's own registry, refuses.

The two adjacent settings that are refused on the same grounds are outside this file's schema and are documented where they are read: `--format` takes exactly `text` or `json` on both `check` and `list-rules` (any other value, the empty string and another letter case included, prints one line to stderr, nothing to stdout, and exits 2; see [the CLI reference](integration.md#cli-reference)), and the action's `changed-files-only` says in one `::notice` which changed files a narrower `path` left out of the scan (see [the action inputs in the README](../README.md#github-action)).

## Path pattern anchor

One rule, for every path pattern family in the config: when a `--config`/`configPath` is given AND the checked target lies inside that config file's own directory, every path pattern is matched against the target's path made relative to the config file's directory. Without that containment each family keeps its own pre-existing resolution, and those differ from one another, so the table below states both columns per family rather than one rule for all six:

| config key | target inside the `--config` file's directory | otherwise (no `--config` given, or a target outside its directory) |
| --- | --- | --- |
| `review.allowPaths` | the scanned file's path relative to the config file's directory | the scanned file's path relative to the scan root: a directory target is its own scan root, a single-file target's scan root is its parent directory |
| `placement.instructionGlobs` | the scanned file's path relative to the config file's directory | the scanned file's path relative to the same scan root `review.allowPaths` uses |
| `entrypointGlobs` | the scanned file's path relative to the config file's directory | the scanned file's path relative to the same scan root `review.allowPaths` uses |
| `ignorePaths` | the candidate path relative to the config file's directory | the candidate path exactly as spelled on the command line: the target as it was typed, plus each walked directory and file name joined onto it |
| `treatAsProse` | the scanned file's path relative to the config file's directory | the scanned file's path exactly as spelled on the command line |
| `treatAsCode` | the scanned file's path relative to the config file's directory | the scanned file's path exactly as spelled on the command line |

**Stdin:** a `--stdin-path` value the caller actually gave (and an MCP `slop_check` `filename` the caller actually gave) is the target path for both the containment decision and the patterns above; without one (absent or empty) there is no named target, so the working directory never decides WHETHER the input is anchored: it is not, and it takes the right-hand column. In that column `review.allowPaths` and `placement.instructionGlobs` fall back to the nearest directory holding a `package.json`, walking up from the directory of the named value, from the process working directory when no value was given, and from one level above it for an explicitly empty value, since `path.resolve("")` is the working directory itself (and failing that, `process.cwd()`), so for unnamed input the scan root still depends on where the command runs, exactly as before the anchor existed; `treatAsProse`/`treatAsCode` match the target path exactly as spelled: the named value, the placeholder when nothing was named (`input.md` for MCP `text`, `<stdin>` for the CLI), or the empty string for an explicitly empty value. Two families never apply to stdin or MCP `text` at all: `entrypointGlobs`, since those branches build no corpus, and `ignorePaths`, since the content is scanned directly rather than reached by walking a directory.

**Symlinks:** containment is decided with `path.resolve` alone, never `fs.realpathSync`, for the target and for the `--config` path alike, so a config spelled through a symlink anchors to the symlink's own directory (a target spelled through that same symlink is inside it; the identical file spelled through the real directory is not) and a symlinked target is judged by the path it was spelled with rather than by where it points. The CLI's separate rule that skips an explicit target spelled inside the working directory but resolving outside it (see [Input rules](integration.md#cli-reference)) does compare real paths, and it decides only whether a target is read, never where the anchor sits.

**Library callers:** `CheckOptions.scanRoot` drives the first three families and the optional `CheckOptions.configAnchor` drives the other three, so a direct caller of `checkPath`/`checkFiles`/`checkText` has to set both (to the config file's directory) to get the anchored behaviour, and gets the as-spelled matching of the bottom three rows whenever it leaves `configAnchor` unset.

This is what makes `check <file> [<file>...] --config slop.config.yml` judge each named file exactly as `check . --config slop.config.yml` judges it, from the same working directory: a root-anchored pattern (e.g. `packages/foo/README.md`) still matches when `packages/foo/README.md` is scanned as an explicit file argument instead of being reached by walking `.`. All four entry points, the CLI's file/directory branch, the CLI's `--stdin-path` branch, and the MCP `slop_check` tool's `path` and `text` branches, derive the anchor through the same helper (`resolvePatternAnchor` in `src/util/pattern-anchor.ts`), so a root-anchored pattern reads the same way from any of them. It also means an out-of-tree or central `--config` (one whose directory does not contain the scanned target, for example `check . --config ../shared/slop.config.yml`, or an absolute path to a config outside the scan) leaves every pattern family in the right-hand column: pointing at a shared config from inside a subdirectory does not retroactively move the anchor to that config's own directory, so a directory scan's own verdict is never affected by an out-of-tree `--config`.

**Migration note:** a directory or file target that lies below the config file's own directory now resolves every pattern relative to that config directory, not relative to the target itself. A pattern written relative to a scanned subdirectory (for example `entrypointGlobs: ["src/index.ts"]` meant relative to that subdirectory, while `--config` lives at the repo root) stops matching once `--config` is given; rewrite it relative to the config file's directory instead (`packages/my-pkg/src/index.ts`).

The `placement` block only matters once `placement-slop` is enabled (see [`placement-slop` by example](rule-packs.md#placement-slop-by-example)):

- `markers`: regex patterns (compiled as given, no implicit `i` flag) naming this org's own handles, products, or paths: each match is a `placement-slop/org-marker` violation. Empty by default, so the rule never fires until you configure it. A pattern that would match the empty string (e.g. `"a*"`) is rejected at config-load time, and matching runs per line with a 50-violations-per-file cap, so a runaway or pathological pattern can't blow up the output. These are repo-authored regexes, evaluated by the linter itself, not by an external process. The common shapes that backtrack without bound are refused at config-load time, and every run of a pattern is cut off after a time bound, see [Regex and glob bounds](#regex-and-glob-bounds).
- `instructionGlobs`: additive glob patterns, on top of the pack's built-in instruction-file globs (`SKILL.md`, `AGENTS.md`, `CLAUDE.md`, `.claude/agents/**`, `.opencode/agents/**`, `.claude/skills/**`); this only ever widens the built-in set, it can't narrow it. Matched against each scanned file's path relative to the anchor described in [Path pattern anchor](#path-pattern-anchor) above. A pattern must not start with `/`, same restriction as `entrypointGlobs`, and a leading `./` is normalized away. A pattern that matches zero scanned files is surfaced in `CheckSummary.warnings`, same mechanism as an unmatched `entrypointGlobs` pattern.
- `allow`: regex patterns (also rejected at config-load time if they'd match the empty string), matched per line, and only the matched span is excused across every rule in the pack, including `block`-severity ones (the escape hatch for something like a legitimate install URL that carries an org handle). The exclusion is scoped to the matched span, not the whole line: a home path, a date, or a tally phrase elsewhere on the same line as an allowed match still fires. For narrower, single-rule suppression use a per-line disable comment instead (see [Per-line opt-out](#per-line-opt-out) below).

The `workflow` block only matters once `workflow-slop` is enabled (see [`workflow-slop` by example](workflow-slop.md)): `allowExpressions` is an additive list of exact, whitespace-trimmed `${{ ... }}` expression bodies treated as safe on top of the pack's built-in allowlist, consumed by `run-expression`. `node20Majors` (additive) and `node20MajorsIgnore` (subtractive, applied after `node20Majors`) are both lists of exact `owner/repo@vN` entries consumed by `node20-action-major`, on top of the pack's built-in default list. `auditGateTemplates` is a list of `{ name, sha256 }` or `{ name, statements }` entries consumed by `audit-gate-shape`, each registering one exact gate block as recognised (see "Registering a gate template" in [the workflow-slop reference](workflow-slop.md)); an entry carrying neither or both of `sha256`/`statements` is rejected at config-load time. An entry that matches no gate block in the scanned audit workflow files is named in `CheckSummary.warnings`; a deleted `audit.yml` is not reported by it. `executedActionInputs` is an additive list of exact `owner/repo:input` entries (no `@ref`; matching is ref-independent) consumed by `run-expression` to decide which `with:` inputs are scanned like `run:` scalars before the ordinary `with:` exemption applies, on top of the pack's built-in default list (see [Executed action inputs](workflow-slop.md#workflow-slop-executed-action-inputs)). All five are empty by default, so none of them widen or narrow what a rule accepts until you configure them.

### Regex and glob bounds

The engine and every rule run synchronously, so a pattern that backtracks without bound would stall the whole scan (CLI, MCP server and action alike), and a config can sit inside the tree being scanned. Two layers keep that from happening. The first is a structural check when the config loads: `placement.markers`, `placement.allow` and `review.allow` are checked, and `loadConfig` throws, naming the field and the pattern, for the common shapes that cause it. That check is best-effort, it does not recognise every slow pattern:

- a nested quantifier: a group repeated more than twice whose body holds a repeat with a variable count (`(a+)+`, `(a*)*`, `(.*)+x`, `(\w+\s?)+$`, `((ab)+)+`, `(?:a{2,})+`, `(a{1,16})+x`, `(a?a?)+x`, `(aa?)+x`, `(a+){3}x`). A repeat has a variable count when its upper count exceeds its lower count: `*`, `+`, `?`, `{n,}` and `{n,m}` with `m` above `n`. A fixed count (`{n}`) is not variable, so `(?:a{2})+` and `(a+){2}` load. The `?` that opens a group (`(?:`, `(?=`, `(?<name>`) is not a repeat, and a repeat inside a character class (`[a+]+`) or an escaped parenthesis (`\(a+\)+`) is a literal and does not count. This also refuses delimited repeats such as `(\w+/)+`, `(\d+\.)+`, `(\w+,\s*)+` and `(a?b)+`, which are safe in practice but cannot be told apart structurally; rewrite them as one class (`[\w/]+`) or with a small outer count (`(?:\w+/){1,2}`);
- a backreference (`\1`, `\k<name>`);
- a pattern longer than 512 characters.

Every glob field (`ignorePaths`, `treatAsProse`, `treatAsCode`, `entrypointGlobs`, `placement.instructionGlobs`, `review.allowPaths`) may carry at most 8 wildcards (`*` or `**`) per pattern; a run such as `**/**/**/x` is collapsed to one `**/` when the glob is compiled, but separated wildcards still count.

What the structural check does not stop: a pattern it accepts can still run for a very long time on long lines, and so can a glob. Named residuals are overlapping alternation under one repeat (`(a|a)*`, `(a|ab)*`), an alternation with a branch that can match the empty string (`(a|)`, `(a|b{0})`, `((?=a)|a)`; for example `((a|)(a|))+x`), adjacent overlapping repeats (`a*a*a*b`, `a+a+x`), nested fixed counts (`((a+){2}){2}`), and a glob at the 8-wildcard cap (`*a*a*a*a*a*a*a*b` stalls on file names of a few dozen characters).

**The time bound.** The second layer runs every config regex and glob against text under a time limit, whatever the structural check let through. The fields are `placement.markers`, `placement.allow` and `review.allow` for regexes, and `ignorePaths`, `treatAsProse`, `treatAsCode`, `entrypointGlobs`, `placement.instructionGlobs` and `review.allowPaths` for globs. A call may take 250 ms, plus 1 ms for every 50,000 characters of input times patterns it works through. As for the [parse bound](#parse-bounds), this is read as processor time: on a busy machine a call can run out of wall time while waiting for a processor, and one that has used less than four fifths of its bound in processor time is started again with more wall time, at most twice. A call is stopped once it has had its processor time without finishing, or on its third attempt. The most one call can cost is therefore 21 times its bound in wall time (5.25 s for the base 250 ms), and that only on a machine that gives the scan almost no processor; such a machine can still stop a pattern that would have finished. A stopped call that held several patterns is run again one pattern at a time, each a call of its own under the same rule. A pattern whose own call is stopped is over-bound:

- It is treated as not matching for the rest of the run, wherever it comes up: a marker that never matches reports nothing, an allow pattern that never matches excuses nothing, an ignore glob that never matches ignores nothing. Everything else in the scan carries on, including the other patterns of the same field.
- It is reported once, as a warning naming the config field and the pattern (the pattern text is escaped and cut to 80 characters), for example `placement.markers pattern "a+a+x" did not finish within the 250 ms match bound: it is treated as not matching for the rest of this run`. The warning is part of `CheckSummary.warnings` (the text and JSON output of `check`, the `slop_check` tool result, the action's `::warning` annotation), and it is also listed in `CheckSummary.overBound`, which marks the run as failed: see the next item.
- A run in which any pattern went over the bound still scans to the end and reports everything, but it fails, for every field alike: `check` exits `2` (also when it found violations; one stderr line names each over-bound pattern), the action prints the warnings and every violation annotation as for any other run and then fails with an `::error` that names the patterns, and the `slop_check` tool returns an error result that carries the full text. With no violations, the text output and the tool text say "failed, not clean" instead of "clean". The reason is that a miss can hide a finding: a marker that stopped matching reports nothing in any later file, and an allow pattern that stopped matching excuses nothing. Rewrite a pattern that was reported.
- The scanned content, not only the config, can push a pattern over the bound. A legitimate marker such as `\w+@corp\.com` takes quadratic time on one very long line of word characters, so a single hostile file in the tree can make it over-bound, and it then stays non-matching for every file scanned after it in that run. That is the reason the run fails instead of passing as clean. The file order does not matter for the exit code; it only decides which files were scanned with the marker still live.
- "Once" holds per loaded config: `check` with several paths loads the config once and reports, and waits for, a pattern once. The MCP server loads the config on each call and reports on each.
- A single document (`check --stdin-path`, or `slop_check` with `text`) has no warnings channel, so an over-bound pattern fails that run with an error instead of a report: exit code 2 from the CLI, a tool error from the MCP server, with the same message. A `dir/**` entry of `ignorePaths` is reported once, under the text the config carries, whichever of its two forms (the glob and the directory `dir`) went over the bound.
- The structural check that runs when the config loads (the empty-string test of a pattern) runs under the same bound; a pattern that does not finish there is refused by `loadConfig`.

The bound interrupts the match on the same thread (a `vm` context with a timeout), so the engine and the library functions stay synchronous. Globs of at most a few wildcards on ordinary paths cannot run long and are matched without it; every other run of a config pattern is bounded. A single run of a pattern can therefore no longer stall a scan, but the bound is per call, not per run, and two costs stay outside it (named residuals):

- The total cost can grow with the number of files and chunks while no single call goes over the bound: a pattern that stays just under it on every file costs that time on every file (more wall time on a busy machine, up to the 21 times above), with no warning (a batch that does run out of time is re-run one pattern at a time, so a file can cost the bound plus the individual runs). A config from the scanned tree can make a scan slower this way, and it can make a marker miss; treat a config from the scanned tree as code you chose to run.
- After a pattern has matched, the check that a match lies inside an allow span (`placement.allow`, `review.allow`) compares each match with each span in the engine itself and is not bounded: a file with very many matches and very many allow spans is slow in proportion to their product.

No cumulative budget per run exists.

## File size limit

A scan reads no file over 5 MiB (5,242,880 bytes). The limit also covers the files the scan reads besides the scanned ones: the config file, `package.json` and `pnpm-workspace.yaml`. There is no config key or CLI flag for it, so the config of a scanned repository cannot raise it. The size is checked on the opened file, and the read stops at the limit, so a file that grows during the scan is not loaded whole either.

Piped content is capped by the same limit: `check` with no path (or a bare `-`) counts the raw bytes it reads on stdin (multi-byte characters count as their bytes, not as one, and invalid bytes stay one byte each even though they decode to a wider replacement character), and stops reading as soon as that is over the limit. The run then ends through the same usage-error path and exit code as an empty stdin: exit 2 with an error that names the limit and says nothing was scanned, with its own advice (writing the content to a file and passing its path does not lift the limit, because the same limit makes a scan skip an oversized file); no content is scanned. Input of exactly the limit is scanned. The limit guards reads from disk and stdin; text handed directly to the `slop_check` MCP tool or the library `checkText` arrives whole and carries no size limit.

A scanned file over the limit is left out. It does not count in `filesScanned`, and one warning names it, its size and the limit:

```
slop-detector: warning: skipped /repo/dist/bundle.js: 8388608 bytes is over the 5242880-byte (5 MiB) scan limit, not read
```

The warning appears in the text report, the JSON output, the `slop_check` MCP answer and the action's `::warning` annotations. It does not change the exit code, so a run that left a file out can still exit 0: read the warnings when a complete scan matters. A `binary` file is never opened, so it draws no size warning, and it counts as scanned. When an oversized file is a path handed to the run (a `check` argument, or a file in a `checkFiles` list), it is named once more in `CheckSummary.notScanned` with reason `too-large`, so a caller accounts for every path it passed; an oversized file reached only by walking a directory is named by this warning alone and never gets its own `notScanned` entry (see [the accounting rule in the integration reference](integration.md#cli-reference)).

A config file over the limit is an error, like one that cannot be parsed. When a `package.json` or `pnpm-workspace.yaml` that `code-slop/phantom-import` needs is over the limit, the rule reports nothing for every file whose check needs that manifest, because the names declared there are unknown. An oversized workspace manifest therefore silences the rule for all packages of the workspace. No warning names the manifest when it is not among the scanned files. A config file or `pnpm-workspace.yaml` within the limit whose YAML parse does not finish in time is not left out silently: the config is an error, and the manifest fails the run with a warning that names it (see [Parse bounds](#parse-bounds)).

When the corpus pre-pass of the cross-file rules below leaves out a file, or the `package.json` that names the entrypoints is over the limit, `code-slop/unused-export` and `code-slop/single-callsite-helper` report nothing in that run: the missing reference, call or entrypoint may sit in the file that was not read. The warning then names that `package.json` too.

## Parse bounds

The packs hand scanned files to two third-party parsers: `workflow-slop` parses workflow and action files with `yaml`, and `comment-slop`, `code-slop`, `review-slop` and the corpus pre-pass parse TypeScript and JavaScript with `@typescript-eslint/parser`. Both parsers need time that grows with the square of the input on crafted text (a long run of `export ` for the TypeScript parser, a long run of `* ` or of double quotes for `yaml`), and the YAML parser needs some 800 bytes of memory per list item, so a file of nothing but short list items costs about 200 times its size. Two bounds keep one such file from holding up or exhausting a scan. Neither has a config key or a CLI flag, so the config of a scanned repository cannot raise them.

- **The parse time bound.** Every parse of a scanned file may take 2000 ms, plus 1 ms for every 250 characters of the file (the config file and `pnpm-workspace.yaml` get the same bound, see below). Ordinary files parse some ten times faster than that. The bound is read as processor time: on a busy machine a parse can run out of wall time while waiting for a processor, and one that has used less than four fifths of its bound in processor time is started again with more wall time, at most twice. One parse therefore costs at most 21 times its bound in wall time, and that only on a machine that gives the scan almost no processor.
- **The workflow parse limit.** `workflow-slop` parses no file over 1 MiB (1,048,576 bytes), about twice the 500 KB above which GitHub Actions does not start a run from a workflow file. A file of exactly the limit is parsed.
- **A parse that fails.** A TypeScript or JavaScript parse that ends in anything other than a syntax error, for example a stack overflow, is refused as well. Very deeply nested code overflows the parser, and so does a long chain in a generated or minified file (some hundreds of chained calls, members, `else if` branches or concatenated strings); such a file was skipped without a word before and now fails the run until it is shortened or listed in `ignorePaths`. The message reads `not parsed: src/a.ts: the TypeScript parser failed (RangeError: Maximum call stack size exceeded): ...`. A syntax error is not a refusal: the rules that read the syntax tree have nothing to say about such a file, as before.
- **A workflow parse or walk that throws.** The YAML parser records a syntax error on the document and does not throw it, so a throw of the parser, or of any rule of this pack while it reads the parsed document (a stack overflow on a deeply nested or alias-heavy file, an internal error), is never a verdict on the text. The file is refused as well, wherever in the pack the throw happens: one guard around every rule of the pack and around the check of `workflow.allowExpressions` entries turns it into a refusal of that file, so the other rules do not read it as having nothing to report, and no throw ends the whole run. A parser throw reads `not parsed: .github/workflows/ci.yml: the YAML parser failed (RangeError: Maximum call stack size exceeded): ...`, a throw after the parse `not parsed: .github/workflows/ci.yml: reading the YAML document failed after it was parsed (RangeError: Maximum call stack size exceeded): ...`. The other files of the run are scanned as usual, with all their findings.

A file over either bound is refused, and no rule that needs it parsed looks at it: the `workflow-slop` rules for a workflow or action file, the rules that read the syntax tree for a TypeScript or JavaScript file (the text-only rules of the other packs still scan it). Such a file never counts as clean. It is not reported as a finding, which a `rules` entry or a disable comment in the scanned repository could switch off, but as a failed run:

- One warning names the file and the reason, for example `not parsed: src/a.ts: the TypeScript parser did not finish within the 2560 ms parse bound for its 140000 characters: no rule that needs it parsed looked at it, so this run is not clean` or `not parsed: .github/workflows/ci.yml: 2097152 bytes is over the 1048576-byte (1 MiB) parse limit for a workflow file: ...`. It is part of `CheckSummary.warnings`, of `CheckSummary.overBound`, which marks the run as failed, and of `CheckSummary.unparsed`, which lists the refused files among the `overBound` entries.
- The scan goes on to the end and reports every finding of the other files, and of the refused file where a rule does not need it parsed. It still counts in `filesScanned`. Then the run fails as it does for a config pattern over the match bound: `check` exits `2` (also when it found violations) and names each file on one stderr line, the action prints the warnings and annotations and then fails with an `::error`, and the `slop_check` tool returns an error result with the full text. With no violations, the text output and the tool text say `failed, not clean (N files scanned, M file(s) not parsed)` instead of "clean".
- A single document (`check --stdin-path`, `slop_check` with `text`, the library `checkText`) has no warnings channel, so a refused parse fails that run with an error carrying the same message.
- A file is reported in every run that meets it, once per run however many rules asked for its parse.

Two rules read more than the file in front of them, and say less when a file was refused. When the corpus pre-pass could not parse a file, `code-slop/unused-export` and `code-slop/single-callsite-helper` report nothing in that run, as for a file left out for its size: the missing reference or call may sit in the file that was not parsed. And when a workflow file was refused, no warning is given for `workflow.allowExpressions` entries that matched nothing, because an entry may match only there. The same holds for `workflow.auditGateTemplates` entries when an audit workflow file was refused or left out for its size.

To get a clean run again, fix or shrink the file, or take it out of the scan with `ignorePaths` (which leaves it unscanned by every pack, and is visible in the config).

The two other YAML reads of a scan run under the same time bound, 2000 ms plus 1 ms for every 250 characters of the file, counted as processor time:

- **The config file.** A YAML config whose parse does not finish within the bound, or that fails with anything but a syntax error, is an error of `loadConfig`, like a config that cannot be parsed: `check` exits `2`, the `slop_check` tool returns an error result, and nothing is scanned. The message names the file, the parser and the bound, for example `not parsed: /repo/slop.config.yml: the YAML parser did not finish within the 3601 ms parse bound for its 400003 characters: the config was not loaded, so nothing was scanned (see docs/configuration.md, "Parse bounds")`. A syntax error, or an alias the parser cannot resolve, is still reported as the parser's own error, and a valid config reads as before. A text too deep for the parser to read (it records its own stack overflow as an error with the code `RESOURCE_EXHAUSTION`) is not a syntax error: it is refused with `the YAML parser failed (...)` and the same closing sentence, so the config is never read as an empty one. The same holds for a merge source that is not a mapping (`<<: 3` under a `%YAML 1.1` directive or with a `!!merge` tag).
- **`pnpm-workspace.yaml`.** When `code-slop/phantom-import` needs this manifest and its parse does not finish within the bound (or fails with anything but a syntax error), the manifest is refused like a scanned file: one warning names it, `CheckSummary.overBound` and `CheckSummary.unparsed` list it, `check` exits `2`, and the rule reports no finding for the files whose check needs it, because the names declared there are unknown. The refusal is kept with the text that was refused: while the manifest holds that text, the bound is waited for once however many files and directories ask for it, and every later run of the same process (the MCP server, the library) reports it again at once. A refused manifest that was changed or deleted is read afresh by the next run, with no restart; what a manifest that could be read declares is kept for the life of the process, as before. A syntax error, or an alias the parser cannot resolve, still reads as a manifest that declares nothing, as before; a text too deep for the parser to read (`RESOURCE_EXHAUSTION`) and a merge source that is not a mapping (`<<: 3` under a `%YAML 1.1` directive or with a `!!merge` tag, a plain `Error` of the parser package) are refused like a parse that did not finish, because neither is a verdict on the names declared there.

What the bounds do not cover (named residuals): a parse that stays under its bound still costs its time, and a file tuned to stay just under it costs that time once per rule that parses it (`workflow-slop` parses a file once per rule); no cumulative budget per run exists. The two other YAML reads of a scan, the config file and a `pnpm-workspace.yaml` that `code-slop/phantom-import` reads, have no size limit of their own: besides the time bound, the memory of their parse is capped by the 5 MiB file size limit only.

## Cross-file rules (experimental)

Two `code-slop` rules analyse symbols across all files in the scan root rather than per file. They are **off by default** and require a corpus pre-pass that parses every TypeScript/JavaScript file once before the rule loop runs. The pre-pass also builds an inverted name → referencing-files index, so `unused-export`'s "does any other file use this?" check is an O(1) map lookup per export rather than an O(files) scan repeated for every export in the scan root.

| Rule                               | Default severity | What it finds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code-slop/unused-export`          | warn             | Exported symbols not imported by any other file and not reachable via `package.json` entrypoints (`main`, `bin`, `exports`, or `entrypointGlobs`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `code-slop/single-callsite-helper` | warn             | Named functions/`const`s with a body of at most 3 statements that are called from at most one place in the package (candidates for inlining). Exempts files reachable via an entrypoint, same as `unused-export`: a helper whose only real callers are external to the scan is expected to show a low in-package call count. Precision cost of that exemption: it's file-wide, so a genuinely inlinable one-callsite helper that happens to live in the entrypoint/barrel file is now permanently invisible to this rule, not just the helpers that are actually part of the public API. This also applies to a bare `export *` barrel target, not just `package.json`/`entrypointGlobs` entrypoints (see the blast-radius note in Known limitations below). |

### Enabling the corpus pre-pass

Three switches are needed together, and the pre-pass is only one of them:

1. the corpus pre-pass, which builds the cross-file index the two rules read (`SLOP_CORPUS=1`, `corpus: true`, or `corpusEnabled: true`);
2. the `code-slop` pack, which is off by default (`packs: { code-slop: true }` in the config, or `--pack code-slop` on the CLI);
3. the two rules themselves, each `enabledByDefault: false`, via the `rules` key.

Switching on the pre-pass alone is not enough: the index is built, the pack stays off, both rules stay off, and the run reports nothing. A file or directory scan now says so instead: its `CheckSummary.warnings` carry one warning that the pre-pass is on while no cross-file rule runs, built from the current switch positions and naming only what is missing: the pack (with the advice that fits: a `--pack` filter that excludes `code-slop` is named as the reason, because a config `packs:` entry cannot override it), the two rules, or both. The mirror mismatch warns too: with the `code-slop` pack selected and at least one of the two rules enabled while the pre-pass is off, the run carries one warning that the rule has no corpus to read and therefore reports nothing, naming the three forms of the pre-pass switch. Both warnings travel through the usual warnings channel (the text report, the JSON output, the `slop_check` tool and the action's annotations) and do not change the exit code; there is no warning when the pre-pass and at least one cross-file rule are both on, and none when everything is off. A single-document scan (`check` on stdin, or `slop_check` with `text`) builds no corpus at all, so neither warning applies there. The pre-pass itself has three equivalent forms, use whichever fits your workflow, but pair it with the other two switches:

**Environment variable** (one-off or CI step), with the pack named on the command line and the two rules coming from the config:

```sh
SLOP_CORPUS=1 slop-detector check src/ --pack code-slop --config slop.config.yml
```

**Config file** (`slop.config.yml`), which carries all three switches so the command needs nothing but the config, here `slop-detector check src/ --config slop.config.yml`:

```yaml
corpus: true
packs:
  code-slop: true

rules:
  code-slop/unused-export:
    enabled: true
  code-slop/single-callsite-helper:
    enabled: true
```

**Programmatic API** (`CheckOptions`):

The package is not on npm (the registry name belongs to an unrelated package), so `slop-detector` resolves only after you install it from a local build, for example `npm install <path-to-agent-dx>/packages/slop-detector` after `npm run build` there.

```ts
import { allPacks, checkFiles, mergeConfig } from "slop-detector";

// `mergeConfig` fills in the defaults, so this names only the three switches.
const config = mergeConfig({
  corpus: true,
  packs: { "code-slop": true },
  rules: {
    "code-slop/unused-export": { enabled: true },
    "code-slop/single-callsite-helper": { enabled: true },
  },
});
checkFiles(files, { packs: allPacks, config, corpusEnabled: true });
```

### Opting individual rules in

Because both rules are `enabledByDefault: false` you must also enable them via the `rules` key, alongside the pre-pass switch and the pack:

```yaml
# slop.config.yml
corpus: true # enable the pre-pass
packs:
  code-slop: true # the pack is off by default

rules:
  code-slop/unused-export:
    enabled: true
  code-slop/single-callsite-helper:
    enabled: true
```

A `rules` entry alone changes nothing either: the rule is enabled inside a pack that the engine skips. `--pack code-slop` is the exception to the pack switch: a pack named on the command line runs even when the config leaves it off, and each rule's own `enabled` entry still decides whether it fires.

### Marking a src barrel as an entrypoint

`package.json` `main`/`bin`/`exports` fields typically point at compiled output (`dist/index.js`). When the scan targets `src/`, those paths don't resolve to any file in the scan root, so the real `src/` public-API barrel is never recognised as an entrypoint and its re-exports get flagged as unused. Use `entrypointGlobs` to mark it explicitly. That entry is the only addition below; the pre-pass switch, the pack and the two rule entries are still required:

```yaml
# slop.config.yml
corpus: true
packs:
  code-slop: true

entrypointGlobs:
  - "src/index.ts"

rules:
  code-slop/unused-export:
    enabled: true
  code-slop/single-callsite-helper:
    enabled: true
```

Patterns are matched against each scanned file's path relative to the anchor described in [Path pattern anchor](#path-pattern-anchor); a bare `checkFiles([...])` call with no `scanRoot` option falls back the same way, to the nearest directory containing a `package.json`, and failing that, `process.cwd()`. A pattern must not start with `/`: that can never match a relative path and is rejected at config-load time. A pattern that matches zero scanned files (a typo, or the wrong root assumption) doesn't fail silently: `checkFiles`'s returned `CheckSummary.warnings` names it. There's no equivalent guard against an _overly broad_ pattern, though: `entrypointGlobs: ["**"]` is valid config that silently exempts every file and reduces both rules to zero output; treat a broad barrel pattern as suspicious paired with the two rules producing nothing.

### Known limitations (v1)

- **Name-only, scope-blind symbol matching.** The corpus matches symbols by identifier name across files, not by import binding or lexical scope. Two unrelated exports with the same name in different files are counted as references to each other (false negative on `unused-export`). A local variable or parameter that shadows an imported/exported name may likewise suppress a violation (false positive suppression). Both re-export forms are handled: a named re-export (`export { x } from "./mod.js"`) counts as a reference to `x`, so the original declaration is no longer flagged, but the re-export statement itself is also tracked as an export _of the barrel file_, so if nothing consumes `x` from the barrel either (and the barrel isn't an entrypoint), the "unused" violation simply moves from the declaration to the barrel rather than disappearing; that's a defensible outcome (the barrel re-export genuinely is the dead surface in that case) but worth knowing when triaging a violation's location. `export * as ns from "./mod.js"` declares a real name (`ns`) on the barrel file and is tracked exactly like a named re-export (same "moves to the barrel" behavior applies to it). A _bare_ `export * from "./mod.js"` (no `as ns`) is different: it declares no trackable name of its own, so instead the whole resolved target file is treated as reachable public API (like a `main`/`entrypointGlobs` entrypoint) rather than tracking which individual symbols the barrel actually forwards (resolving that precisely would mean walking the full re-export graph). **Blast radius of that exemption: it applies to both corpus rules, not just `unused-export`.** A file that's the target of a bare `export *` is fully invisible to `single-callsite-helper` too: a genuinely dead or genuinely inlinable symbol inside it won't be flagged by either rule, not only the ones actually re-exported through the barrel. TypeScript's `export = foo` (CommonJS-style export assignment) is recognised as neither an export nor a reference at all; a file using it will misbehave under both corpus rules. A **non-call** use of an identifier (passing a function by reference, e.g. `arr.map(helperA)`, `setTimeout(helperA)`, `export const onClick = helperA`) is also still not tracked, so a helper consumed only that way can be misflagged as unused or single-callsite. Treat both rules as directional signals to double-check, not ground truth, until these are closed.
- **`buildCorpus` still makes a separate initial pass** over every file before the per-file rule loop runs. Measured on a synthetic 500-file project (median of 7 warmed runs, `code-slop` pack with both corpus rules enabled): `checkFiles` took ~172ms with the corpus pre-pass off and ~343ms with it on: the extra pass costs roughly as much as the rest of the scan combined (about half of corpus-on runtime), several times more than the O(files²)→O(1) lookup this change removed. It exists because `buildCorpus` and the per-file rule loop each construct their own `FileTarget` for the same file, and `parseTsFile`'s cache is a `WeakMap` keyed by that object, so the second pass's parse is always a cache miss, never reused. Unlike the double-parse `code-slop/unused-export` used to do (fixed in this change: it now reads `corpus.exportsByFile` directly instead of re-parsing), this one is structural: threading the corpus's own `FileTarget`s through into the main loop, or keying the parse cache by path+text instead of by object identity, would close it, but that's a `checkFiles`-level change and is an open follow-up, not something fixed here.

## Per-line opt-out

Disable on a single line:

```md
It is important to note that this sentence keeps its hedging opener. <!-- slop-detector:disable-line=prose-slop/hedging-opener -->
```

Or scope by pack:

```md
<!-- slop-detector:disable-next-line=agent-tics -->
</result> a real example for the docs
```

`slop-detector:disable-line` and `slop-detector:disable-next-line` accept either a rule id, a pack id, or no argument (disables every rule on that line).

`disable-next-line` covers only the line directly below the comment; a blank line in between leaves the target line unsuppressed.
