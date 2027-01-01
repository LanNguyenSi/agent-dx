# slop-detector

Configurable AI-slop linter for PRs and committed content: catches leaked tool-call XML wrappers, em dashes in user-facing prose, hedging openers, marketing adjectives, and doubled summary headings.

Part of [agent-dx](https://github.com/LanNguyenSi/agent-dx), playbooks and tooling for teams shipping with AI agents.

## Overview

Agents leave fingerprints in committed text: leaked `</result>` artefacts from MCP serialisation, em dashes and hedging openers in prose, empty marketing adjectives, and doubled `## Summary` blocks. None of these are caught by tests, typecheck, or a reviewer under load, so they accumulate. slop-detector turns the recognisable ones into a deterministic linter for pre-commit, CI, or a directory scan, so slop is caught at commit time instead of months later. The first real run against a sampled org's merged PR bodies found real violations, mostly em dashes and auto-appended agent-harness footers, across a majority of the sample, with zero false positives.

## Key features

- Eight rule packs, 52 rules total: `agent-tics` and `prose-slop` on by default, six more opt-in (`comment-slop`, `code-slop`, `ui-slop`, `placement-slop`, `workflow-slop`, `review-slop`).
- CLI (`slop-detector check`), stdio MCP server (`slop-detector-mcp`), and a programmatic API (`checkPath` / `checkFiles` / `checkText`).
- Per-line and per-pack disable comments, JSON output (schema in the [CLI reference](docs/integration.md#cli-reference)) that names every handed-in path it did not scan and why (`notScanned`), and a `--explain` mode.
- `workflow-slop` catches GitHub Actions expression injection into `run:` steps and executed action inputs; `placement-slop` catches org-, machine-, and time-bound evidence leaking into reusable instruction files.

## Install / quick start

Requires Node.js 22 or newer (`engines.node` in `package.json`). Not yet published to npm (the bare `slop-detector` name is an unrelated package), so run it from a local build of this monorepo:

```bash
git clone https://github.com/LanNguyenSi/agent-dx
cd agent-dx
cd packages/slop-detector && npm ci --no-audit --no-fund && npm run build && cd ../..

# alias the local CLI for this shell; the examples below use the bare `slop-detector` command
alias slop-detector="node $PWD/packages/slop-detector/dist/cli.js"
```

Without the alias, invoke the built CLI directly: `node packages/slop-detector/dist/cli.js check README.md`. The alias covers an interactive shell only, so anything that runs the command through `xargs` or a hook has to name the built CLI by path (see the pre-commit example below).

## Usage

```bash
# scan a path (file or directory)
slop-detector check packages/

# pre-commit: scan each staged file under its own path; -z and -0 keep
# names with spaces intact, --diff-filter=ACMR drops deleted files, and
# xargs -r does nothing when nothing is staged. `xargs` execs the command
# itself, so the alias above is invisible to it and the bare
# `slop-detector` name is not on PATH here: run the built CLI by path.
git diff --cached --name-only -z --diff-filter=ACMR | xargs -0 -r node packages/slop-detector/dist/cli.js check

# stdin is exactly one document, for example the last commit message or a
# PR body file; --stdin-path gives that document a name for path-scoped rules
git log -1 --format=%B | slop-detector check --stdin-path COMMIT_MSG.md

# only run a specific pack, and see why a rule fires
slop-detector check . --pack agent-tics --explain
```

Run `slop-detector list-rules` for the full rule catalogue with severities and rationales. See [What a run looks like](docs/integration.md#what-a-run-looks-like) for sample output. To run the scanner from a commit hook (Husky or lint-staged), see the [pre-commit recipe](docs/integration.md#pre-commit-recipe-husky).

Three refusals are worth knowing about, because each of them is a setting that would otherwise have no effect and say nothing:

- A `slop.config.yml` key the tool does not know, at any level of the file, and a rule id it does not know under `rules:`, are refused rather than ignored: the run ends with exit 2 (a failed step in the action, an error result from the `slop_check` tool) and a message naming the key and where it sits; for a rule id the message says to run `slop-detector list-rules`, which is what lists the valid ones. See [Configuration reference](docs/configuration.md#configuration).
- `check` and `list-rules` take exactly `text` or `json` for `--format`. Anything else, the empty string and another letter case included, prints one line to stderr, prints nothing on stdout, and exits 2. See [CLI reference](docs/integration.md#cli-reference).
- In the action, `changed-files-only` with a `path` narrower than the pull request says what it left out: changed files that would be scanned but lie outside `path` are named by their number and their first few names in one `::notice`, and the exit code is unchanged by it. See the `changed-files-only` row below.

## GitHub Action

A composite action builds this package from the checkout at the action's ref and runs the CLI, so the ref you pin is the exact CLI source you run. The action builds and runs that code inside your job with your job's permissions, so pin a full commit SHA of a release commit, not a tag (a tag can move); the reusable workflow already enforces the same rule:

```yaml
- uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
- uses: LanNguyenSi/agent-dx/packages/slop-detector/action@<commit-sha> # <version>
  with:
    path: .
    pack: placement-slop
    config: slop.config.yml
    severity-threshold: block
```

Set `timeout-minutes` on the job that runs this action. The action installs and builds the package inside your job, and a composite step cannot carry a `timeout-minutes` of its own, so the job's value is the only bound those steps get; the reusable workflow does exactly that, `timeout-minutes: 5` on its job.

`v1` points at the slop-detector 0.18.0 release commit and moves when a later release is cut, so a `v1` pin can change under you; pin the release commit whose CHANGELOG section contains the fixes you need. 0.10.0 also changes behaviour: a run whose configured regexes or globs exceed the time bound fails with exit 2, and so does 0.13.0 for a run with a file its parsers could not read to the end; since 0.17.0 a config key or rule id it does not know fails with exit 2 too (see [CHANGELOG.md](CHANGELOG.md)). The action does not install from the npm registry because the bare `slop-detector` name there belongs to an unrelated package. To run the `workflow-slop` pack in another repository as a separate, minimally permissioned job, call the reusable workflow instead; see [Use from another repo](docs/workflow-slop.md#use-from-another-repo).

| Input | Default | Meaning |
| --- | --- | --- |
| `path` | `.` | File or directory to scan. |
| `pack` | none | Comma-separated pack ids, passed as repeated `--pack`. An unknown id fails the step (exit 2). |
| `config` | none | Path to a `slop.config.yml` / `.json`. A config inside the workspace that is a symbolic link leading outside it fails the step (exit 2) without being read. A key the tool does not know, at any level of the file, or a rule id it does not know under `rules:`, also fails the step with a message naming the key and its place. |
| `severity-threshold` | `block` | Fail at or above this severity: `block`, `warn` or `info`. Any other value fails the step. |
| `changed-files-only` | `false` | On `pull_request` and `pull_request_target` events, scan only files from `git diff --name-only <base>...<head>` that still exist as regular files inside the workspace (needs a checkout with enough history, for example `fetch-depth: 0`); a changed symbolic link is never followed and gets a `::warning` annotation, a file whose real path leaves the workspace gets a `::warning`, a non-regular entry such as a submodule gets a `::notice`, and none of them is scanned; a changed file that would be scanned but lies outside `path` is not scanned either, and the first few of them are named in one `::notice` with their number, which does not change the exit code; when nothing is left to scan the log line says whether `path` is why; on other events the input is ignored with a notice and the full `path` is scanned. Accepts exactly `true` or `false` (an empty value means `false`); any other value, `yes`, `on`, `1` and `True` included, fails the step (exit 2) before anything is scanned. |

Each violation becomes a workflow annotation: `block` as `::error`, `warn` as `::warning`, `info` as `::notice`. The step exits 1 when any violation is at or above the threshold, 0 otherwise, and 2 (with an error annotation) when the CLI exits 2 or higher (an unusable `config`, including one with a key or a rule id the tool does not know), its output is not parseable JSON or not a well-formed summary, `severity-threshold` is invalid, `changed-files-only` is not `true`, `false` or empty, `pack` names an unknown pack, `git diff` fails (changed-files-only), or the event file is missing or unreadable or carries a base/head that is not a full commit SHA (changed-files-only), or the action hits any other unexpected error. When the summary names paths it did not scan (the `notScanned` field), the action also prints one plain log line with the count per reason; it is not an annotation and never changes the exit code. The one `::notice` for changed files outside `path` is a log line of the same kind: it never changes the exit code either.

No file name, match message, warning, notice or error text can put a control character into the job log. In an annotation's data and in its properties, ESC, the other C0 controls (tab and the two line breaks excepted), DEL, every C1 control and U+2028 / U+2029 read as a visible `\xNN` or `\uNNNN` escape, and only then do `%`, CR and LF get GitHub's own `%25`, `%0D` and `%0A`; a property encodes `:` and `,` as `%3A` and `%2C` last. Nothing else is rewritten, so an annotation for a file with accented letters, CJK characters or emoji in its name still carries exactly that name. The two plain log lines (`no changed files to scan` and the not-scanned tally) carry no `%` encoding, so they take the escaping of the text report instead: control characters as visible escapes, a newline as `\n`, `##[` as `#\x23[`, and a `::` that would open a log line as `:\x3a:`. See [CI usage](docs/integration.md#ci-usage).

The action runs `actions/setup-node` (Node 22), which changes `node` on the `PATH` for the later steps of the same job.

## Documentation

- [Rule pack reference](docs/rule-packs.md): the full pack table, plus `ui-slop` and `placement-slop` worked examples.
- [workflow-slop rule pack](docs/workflow-slop.md): GitHub Actions expression-injection and CI-guard rules, worked examples, scope and limitations.
- [review-slop rule pack](docs/review-slop.md): run-local review-token rules, in depth.
- [Configuration reference](docs/configuration.md): full `slop.config.yml` schema, severity overrides, the "Path pattern anchor" rule (and its migration note), the cross-file corpus pre-pass, and per-line opt-out.
- [Integration reference](docs/integration.md): sample output, the scan pipeline, pre-commit/CI recipes, the MCP server, the CLI reference (options, input rules, JSON output), exit codes, and the roadmap.
- [CHANGELOG.md](CHANGELOG.md): release notes from 0.3.1 on.

## Development

```bash
npm install
npm run build       # tsc -> dist/
npm test            # vitest run
npm run typecheck
npm run format:check
```

This repository also runs a dedicated `review-guard` CI job: it builds this package and runs `node packages/slop-detector/dist/cli.js check . --pack review-slop --config slop.config.yml` against the whole repository.

The `check` argument shape (`[paths...]`, `--pack`, `--config`, `--stdin-path`) and the exit-code meanings are used verbatim by orchestrator-workflow's implementer prompt and pinned by `test/cli.test.ts`; change them only together with that prompt.

## License

MIT, see [LICENSE](LICENSE) in this package.
