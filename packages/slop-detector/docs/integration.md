# Integration reference

Sample output, the scan pipeline, pre-commit and CI wiring (including the composite GitHub Action and the reusable workflow), the MCP server, the CLI reference, exit codes, and the pack roadmap. See the [README](../README.md) for the quick-start commands.

## What a run looks like

```
examples/slop-sample.md
  WARN  21:1  agent-tics/claude-code-footer  Auto-appended Claude Code attribution footer
  WARN  15:1  agent-tics/doubled-summary-heading  Second `Summary` heading in the same document
  WARN  19:1  agent-tics/placeholder-todo  Unresolved template placeholder
  WARN  12:42  prose-slop/em-dash  Em-dash in prose
  WARN  3:1  prose-slop/hedging-opener  Hedging opener `It is important to note that`
  WARN  3:40  prose-slop/marketing-adjectives  Empty marketing adjective `cutting-edge`
  WARN  3:121  prose-slop/delve-tapestry  LLM idiom `leverage the power of`
  WARN  7:42  prose-slop/delve-tapestry  LLM idiom `delve into`

1 files scanned, 20 violations (block 0, warn 20, info 0)
```

Output shortened: the CLI prints every violation, and each message ends with a fix hint that is cut here. The sample is `examples/slop-sample.md` at the repository root, scanned with `slop-detector check examples/slop-sample.md`.

`--explain` adds a one-line rationale per violation. Promote any rule to `block` per repo via `slop.config.yml`; the two `agent-tics` rules that catch leaked tool-call XML wrappers (`</result>`, `</invoke>`) ship as `block` by default since those are objectively wrong.

## Scan pipeline

The scan pipeline shows how slop-detector routes input through config, pattern-anchor and pack selection into the rule engine, which hands its result to the CLI, the MCP tool and the library API; the pre-commit hook, the composite action and the reusable workflow all run the CLI.

The first flowchart shows the path from input to violations.

```mermaid
flowchart LR
    subgraph In["Inputs"]
        A["files / directory"]
        B["text / stdin<br/>commit msg, PR body"]
    end

    subgraph Cfg["Configuration"]
        C[("slop.config.yml")]
        D["config.ts<br/>loadConfig / mergeConfig"]
        PA["util/pattern-anchor.ts<br/>resolvePatternAnchor"]
    end

    subgraph Packs["Packs: packs/registry.ts"]
        E["registry.ts<br/>allPacks / packsByFilter"]
        F["agent-tics.ts"]
        G["prose-slop.ts"]
        H["comment-slop.ts<br/>off by default"]
        I["code-slop.ts<br/>off by default"]
        J["ui-slop.ts<br/>off by default"]
        P["placement-slop.ts<br/>off by default"]
        W["workflow-slop.ts<br/>off by default"]
        RV["review-slop.ts<br/>off by default"]
    end

    K["engine.ts<br/>checkPath / checkFiles / checkText"]
    L["Violations / CheckSummary<br/>block / warn / info"]

    A --> K
    B --> K
    C --> D
    D --> K
    PA -->|"scan root, config anchor"| K
    F --> E
    G --> E
    H --> E
    I --> E
    J --> E
    P --> E
    W --> E
    RV --> E
    E --> K
    K --> L
```

The second flowchart shows the surfaces that consume the engine's result, and the three wrappers that run the CLI.

```mermaid
flowchart TD
    L["Violations / CheckSummary"]
    N["mcp.ts + mcp-check.ts<br/>slop_check MCP tool"]
    M["cli.ts<br/>exit code + report"]
    API["index.ts<br/>library API"]

    subgraph Wrap["Run the CLI"]
        O["pre-commit hook<br/>recipe below"]
        ACT["action/run.ts<br/>composite action, annotations"]
        RW["workflow-guard.yml<br/>reusable workflow"]
    end

    L --> N
    L --> M
    L --> API
    M -->|"exit code"| O
    M -->|"JSON summary"| ACT
    M -->|"exit code"| RW
```

## Pre-commit recipe (Husky)

slop-detector is not on npm, so the hooks below call the built CLI by path. Build it first as in the README's [Install / quick start](../README.md#install--quick-start) section, and replace `<path-to-agent-dx>` with the absolute path of your agent-dx checkout. The bare `slop-detector` name works in hooks and npm scripts only where you have put the CLI on `PATH`; the README's shell alias covers interactive shells only.

Husky runs the commands in `.husky/pre-commit`:

```sh
node <path-to-agent-dx>/packages/slop-detector/dist/cli.js check .
```

For a faster, staged-files-only variant pair with [lint-staged](https://github.com/okonet/lint-staged) in `package.json`:

```json
{
  "lint-staged": {
    "*.md": "node <path-to-agent-dx>/packages/slop-detector/dist/cli.js check"
  }
}
```

lint-staged appends the staged file paths to the command; `check` accepts several paths, so they are scanned in one run.

## CI usage

```yaml
- name: Slop check
  run: |
    (cd packages/slop-detector && npm ci --no-audit --no-fund && npm run build)
    node packages/slop-detector/dist/cli.js check . --format json > slop-report.json
```

Install from the lockfile (`npm ci --no-audit --no-fund`): the package's `package-lock.json` is committed, so a clean install fails loudly when the lockfile and `package.json` disagree instead of quietly resolving different versions. The composite action installs the same way.

Give the job a `timeout-minutes` value. When you use the composite action you cannot bound its install and build steps from the outside, because a composite step accepts no `timeout-minutes`; the job's value is the only bound those steps get. The reusable workflow sets its own with `timeout-minutes: 5` on the job.

For annotated pull request checks, use the composite action (see [GitHub Action](../README.md#github-action)). With `changed-files-only`, the action never follows a changed symbolic link or reads a file whose real path leaves the workspace; each such entry is named in an annotation instead. A changed file that would be scanned but lies outside the `path` input is not scanned either, and one `::notice` names their number and the first few of their names (five, then a count of the rest), which does not change the exit code; deleted files and files of a kind the scanner never reads are not counted, because `path` is not why they were left out. When nothing is left to scan, the `no changed files to scan` log line says whether `path` is the reason. Nothing the action writes to the log carries a control character: in an annotation's data and in its properties, ESC, the other C0 controls (tab and the two line breaks excepted), DEL, every C1 control and U+2028 / U+2029 read as a visible `\xNN` or `\uNNNN` escape, and only then do `%`, CR and LF get GitHub's own `%25`, `%0D` and `%0A` (a property encodes `:` and `,` as `%3A` and `%2C` last), so an annotation for a file with accented letters, CJK characters or emoji in its name still carries exactly that name. The two plain log lines (`no changed files to scan` and the not-scanned tally) carry no `%` encoding, so they take the escaping of the text report described under [CLI reference](#cli-reference) instead, which shows a newline as `\n`, `##[` as `#\x23[` and a `::` that would open a log line as `:\x3a:`. To run workflow-slop in another repository as its own job, use the reusable workflow (see [Use from another repo](workflow-slop.md#use-from-another-repo)).

This repository also runs a dedicated `review-guard` CI job. It builds this
package and runs `node packages/slop-detector/dist/cli.js check . --pack
review-slop --config slop.config.yml`; the root config documents the intentional
corpora and examples excluded from that whole-repository check.

## MCP server

slop-detector also ships a stdio [MCP](https://modelcontextprotocol.io) server (`bin`: `slop-detector-mcp`, entry point `dist/mcp.js`), so an agent can scan commit messages, PR bodies, and files as a native tool call instead of shelling out to the CLI.

It exposes one tool, `slop_check`:

| Param        | Type     | Notes                                                              |
| ------------ | -------- | ------------------------------------------------------------------ |
| `text`       | string   | In-memory string to scan. Mutually exclusive with `path`.          |
| `path`       | string   | File or directory to scan. Mutually exclusive with `text`.         |
| `filename`   | string   | Filename assumed for `text` input (prose-vs-code detection).       |
| `packs`      | string[] | Restrict to these packs; off-by-default packs only run when named. |
| `configPath` | string   | Path to a `slop.config.yml` / `.json`.                             |

It returns each violation as `SEVERITY line:col rule message`, grouped by file, plus a one-line tally.

`path` and `configPath` are confined to the server's working directory: a value is read only when it exists and its real path (every symbolic link followed) lies inside that directory. A relative value resolves against it, and anything else, such as an absolute path elsewhere, a `..` escape, or an in-tree symlink that points out, is refused with `slop_check: <path|configPath> is outside the server's working directory: <value>` and nothing is opened or loaded. The directory the server was launched from decides the boundary, so launch it from the repository it should scan. `text` input and `filename` are not affected: `filename` only steers prose-vs-code detection and is never opened.

Residual: a config inside the working directory can still enable `placement.markers`, whose matches echo the matched text of in-root files in the result. Only scan trees whose configs you trust.

Register it with your runtime by pointing at the built entry point:

```json
{
  "mcpServers": {
    "slop-detector": {
      "command": "node",
      "args": ["/absolute/path/to/slop-detector/dist/mcp.js"]
    }
  }
}
```

Run `npm run build` first so `dist/mcp.js` exists.

## CLI reference

`slop-detector check [paths...]` scans each file or directory it is given:

| Option | Default | Meaning |
| --- | --- | --- |
| `-c, --config <file>` | built-in defaults | Path to a `slop.config.yml` / `.json`. A key the tool does not know, at any level of the file, or a rule id under `rules:` it does not know, is refused: the run exits `2` with a message that names the key and its place (see [Unknown keys and rule ids are refused](configuration.md#unknown-keys-and-rule-ids-are-refused)). |
| `-p, --pack <pack>` | the packs enabled in the config (`agent-tics` and `prose-slop` without one) | Only run this pack. Repeat the flag, or pass a comma-separated list, for more than one. A named pack runs even when it is off by default. An unknown pack id exits `2`. |
| `-f, --format <fmt>` | `text` | Exactly `text` or `json`. Anything else, the empty string and another letter case included, prints one line to stderr, prints nothing on stdout, and exits `2`; the same on `list-rules`. |
| `--fail-on <level>` | `block` | Severity that ends the run with exit `1`: `block` or `warn`. With `warn`, a run that holds no `block` finding but at least one `warn` finding also exits `1`. `info` findings never fail the run. An unknown value is a usage error and exits `2`. |
| `--explain` | off | Print each rule's rationale alongside its violation. |
| `--stdin-path <path>` | `<stdin>` | Filename assumed for content read from stdin, used for prose-vs-code detection and path globs. |

Input rules:

- Several paths are scanned once each and folded into one result; the same file named twice (for example `a.md` and `./a.md`) is scanned once and the repeat is named in `notScanned` as a `duplicate`.
- Every argument is accounted for: it is either scanned or named once in `notScanned` with a `reason` (see [JSON output](#cli-reference)). For file arguments, `filesScanned` plus the length of `notScanned` equals the number of arguments; a directory argument instead counts every file below it in `filesScanned` and yields at most one `notScanned` entry (itself) only when nothing below it was scanned. The reason for a directory is always `no-files`: it is empty, cannot be read, holds nothing that could be scanned, or an ignore list covers it or everything below it. An oversized file below a directory is named only by its size warning, never as its own `notScanned` entry.
- A path spelled inside the working directory whose real path (every symbolic link followed) lies outside it is skipped, not read, and named in the summary's `warnings` (`skipped <path>: resolves outside the working directory (symbolic link)`); the skip alone does not change the exit code. A path spelled outside the working directory (`/abs/file`, `../x`) is scanned as given, an in-tree link such as `AGENTS.md -> CLAUDE.md` is scanned, and a directory walk still never follows a symlink entry. The same rule applies to `--config`, except that such a config stops the run with exit `2` and a message that names the path without quoting the file.
- No path, or a bare `-`, reads stdin. `--stdin-path` only names that content and never opens a file; passing it together with a path exits `2`.
- Stdin with nothing to read exits `2`: a TTY, `< /dev/null`, an empty pipe, or a pipe that carries only whitespace.
- A stdin that never writes a byte and never closes fails with the same error after a 10-second first-byte timeout. Set `SLOP_DETECTOR_STDIN_TIMEOUT_MS` to a positive number of milliseconds to change it. The timeout is cleared on the first chunk of data, so a producer that writes something and then stalls is not bounded.

Text output (and the `slop_check` MCP tool result) escapes control characters in file paths, rule ids, messages, rationales and warnings as visible `\xNN` or `\uNNNN` sequences, so scanned content cannot drive the terminal, and shows a line feed in those fields as `\n`, so each field stays on its own line. The sequence `##[`, the older form of a workflow command that the GitHub runner reads anywhere in a log line, is shown as `#\x23[`. A line that would begin with `::`, the current form of that command, shows its second colon as `\x3a`, so a file called `::error::two.md` is printed as `:\x3a:error::two.md`; the runner trims white space off the start of a log line before it looks for the two colons, so the rule covers a line that begins with them after any leading white space, and it applies to every line of a field that carries several. A `::` elsewhere in a line, inside a path or a message, is left as it is. `--format json` carries the raw text. The `slop-detector:` and `slop-detector-mcp:` error lines on stderr are escaped the same way, with a newline shown as `\n`, so each error stays on one line. Argument errors of the command parser are escaped too. A warning the YAML parser emits for a config file or for a scanned `pnpm-workspace.yaml` is written to stderr as one such escaped line naming the file, without the excerpt of the file the parser would otherwise print under it; a parse error is still thrown and reaches stderr as the error line that names the file. The composite action shows the control characters of a file name, a match message, a warning, a notice or an error text as the same visible escapes, and its two plain log lines (`no changed files to scan` and the not-scanned tally) are escaped as in this paragraph, `\n`, `#\x23[` and `:\x3a:` included; in the annotation it writes instead, the escapes come first and then `%`, CR and LF become `%25`, `%0D` and `%0A`, and a property encodes `:` and `,` as `%3A` and `%2C` (see [CI usage](#ci-usage)).

`slop-detector list-rules [-f text|json]` prints every rule. The text format is one tab-separated line per rule (id, default severity, `on`/`off` by default, rationale); the JSON format is an array of objects with `rule`, `pack`, `defaultSeverity`, `enabledByDefault` and `rationale`. `--format` is exactly `text` or `json` here too: any other value prints one line to stderr, prints nothing on stdout, and exits `2`.

`check --format json` prints one `CheckSummary` object, which the composite action parses:

```json
{
  "filesScanned": 1,
  "violations": [
    {
      "ruleId": "prose-slop/hedging-opener",
      "pack": "prose-slop",
      "severity": "warn",
      "path": "NOTE.md",
      "line": 1,
      "column": 1,
      "endLine": 1,
      "endColumn": 29,
      "message": "Hedging opener `It is important to note that` ...",
      "rationale": "...",
      "matched": "It is important to note that"
    }
  ],
  "blockCount": 0,
  "warnCount": 1,
  "infoCount": 0
}
```

`message` and `rationale` are shortened here. `endLine` and `endColumn` are optional per violation. A `warnings` array of configuration warnings (for example a glob that matched no file), skipped targets (see Input rules) and files over the [size limit](configuration.md#file-size-limit) is present only when it is non-empty. An `overBound` array, present only when non-empty, lists the warnings for config patterns that went over the match time bound and for files a parser refused (see [Parse bounds](configuration.md#parse-bounds)); such a run exits `2` (see Exit codes), and the `slop_check` tool returns an error result with the same text. An `unparsed` array, present only when non-empty, lists the refused files among the `overBound` entries. A `notScanned` array, present only when non-empty, names every path handed to the run that was not scanned, so a fail-closed caller accounts for each argument it passed; each entry is `{ "path": <the argument as handed in>, "reason": <one of the reasons below> }`:

```json
{
  "filesScanned": 1,
  "violations": [],
  "blockCount": 0,
  "warnCount": 0,
  "infoCount": 0,
  "notScanned": [
    { "path": "dist/bundle.js", "reason": "ignored-by-default" },
    { "path": "vendor/legacy.md", "reason": "ignored-by-config" },
    { "path": "assets/blob.bin", "reason": "too-large" },
    { "path": "link.md", "reason": "outside-working-directory" },
    { "path": "./same.md", "reason": "duplicate" },
    { "path": "empty-dir", "reason": "no-files" }
  ]
}
```

Every argument a `check` is given is either scanned (it adds to `filesScanned`) or appears exactly once in `notScanned`; the list is never longer than the argument list. The reasons are a closed set: `ignored-by-default` (the built-in ignore list matches the file), `ignored-by-config` (only a config `ignorePaths` entry matches the file; a file both lists match is `ignored-by-default`), `too-large` (a regular file over the [5 MiB limit](configuration.md#file-size-limit)), `outside-working-directory` (an explicit target spelled inside the working directory whose real path, a symbolic link, leaves it), `duplicate` (the same resolved path was handed in earlier in the run), and `no-files` (a directory, or an entry that is neither a regular file nor a directory, under which no file was scanned). The accounting rule that `filesScanned` plus the length of `notScanned` equals the number of arguments holds for FILE arguments; a directory argument counts every file below it in `filesScanned`, never lists those files here, and carries at most one entry (itself, when nothing below it was scanned, always with reason `no-files`). Two limits follow: a `binary` file counts as scanned even though it is never opened, and a file whose parse a parser refused still counts as scanned and is named in `unparsed`, not here. A config glob that went over the match bound counts as not matching, so the file under it is scanned and the run exits `2`: that is not a `notScanned` case.

## Exit codes

| Code | Meaning                                                                                 |
| ---- | --------------------------------------------------------------------------------------- |
| 0    | No violation at or above the `--fail-on` threshold (default `block`). With the default, `warn` and `info` are reported but do not fail the run; with `--fail-on warn`, only `info` is reported without failing. |
| 1    | At least one violation at or above the `--fail-on` threshold (default `block`).         |
| 2    | CLI usage or input error: a missing or invalid config, including one with a key the tool does not know at any level of the file or a rule id under `rules:` it does not know (`docs/configuration.md`, "Unknown keys and rule ids are refused"), a path that does not exist, an unknown pack id, an unknown `--fail-on` value, an unknown `--format` value on `check` or `list-rules`, `--stdin-path` given together with a path, or stdin with nothing to read; or the report could not be written to stdout for a reason other than a closed reader (a full disk, a bad descriptor); or a config regex or glob did not finish within the match time bound (`docs/configuration.md`, "Regex and glob bounds"), in which case the scan still ran to the end and the report is complete, with the over-bound patterns listed in `warnings` and `overBound` and named on one stderr line; or a parser refused a scanned file (`docs/configuration.md`, "Parse bounds": a parse that did not finish within the parse time bound, or a workflow file over the workflow parse limit), reported the same way and listed in `unparsed` as well. The composite action treats this exit code as a failure of the CLI; when stdout carries a well-formed summary with a non-empty `overBound`, it first prints the warnings and the violation annotations, then fails with an `::error` that names the patterns and files. |

A reader that closes early (`slop-detector check . -f json | head -c 10`) does not change the exit code: the run still ends with 0 or 1 by its verdict. The exit 2 of a usage, over-bound or refused-parse error wins over the `--fail-on` verdict: such a run exits `2` whatever the option says.

## Roadmap

- M1: `agent-tics` + `prose-slop` packs, CLI, config loader, per-line disables.
- M2: `comment-slop` + `code-slop` packs (TypeScript AST via `@typescript-eslint/parser`). Both off by default; opt in via config or `--pack`. Within-file analysis only for all rules except the two experimental cross-file rules (`code-slop/unused-export`, `code-slop/single-callsite-helper`), which require the corpus pre-pass (see [Cross-file rules](configuration.md#cross-file-rules-experimental)).
- M3: `ui-slop` v1 pack: gradient text, purple+cyan palette, animated layout properties, skipped heading levels, monospace-everywhere and flat type hierarchy. Regex-driven over CSS plus tag-shape scan for headings, no new dependencies. The pack has grown since v1: the [rule pack reference](rule-packs.md) is the authority on the current rule list, count and defaults. Tailwind class strings, JSX inline `style={{...}}` literals, headless-browser contrast/WCAG rules, and LLM-judged rules remain on the M3 backlog.
- `placement-slop`, `workflow-slop`, and `review-slop` shipped after M3; see [CHANGELOG.md](../CHANGELOG.md) for release notes from 0.3.1 on. The composite GitHub Action and the reusable `workflow-guard.yml` workflow shipped in 0.9.0: pin both the action and the reusable workflow at a commit SHA in `uses:`.

Track progress at [agent-dx](https://github.com/LanNguyenSi/agent-dx) issues and tasks.
