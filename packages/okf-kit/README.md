# okf-kit

A knowledge bundle is a folder of short Markdown reference docs about a
codebase (how the installer works, what the review rules are), written so that
both people and AI agents can read them. Each doc says which source files it
describes and cites exact lines. Without a check, those docs rot quietly: the
code moves, the cited line now points at something else, a link breaks, and an
agent that trusts the doc acts on a claim that stopped being true. `okf-kit`
is the check. It reads the bundle next to the git history of the code and
reports broken links, malformed frontmatter, docs whose source changed after
they were last verified, and citations whose line numbers shifted. Run it in
CI or before a commit.

Part of [agent-dx](https://github.com/LanNguyenSi/agent-dx), playbooks and tooling for teams shipping with AI agents.

## Overview

`okf-kit` checks bundles written in the Open Knowledge Format (OKF), a shape for markdown-plus-frontmatter knowledge bundles meant to be readable by both humans and agents. It supports spec v0.1, v0.2 and v0.3, as published in the canonical [open-knowledge-format/open-knowledge-format](https://github.com/open-knowledge-format/open-knowledge-format) repository (the `GoogleCloudPlatform/knowledge-catalog` copy of the spec is frozen at v0.2). Spec v0.3 is checked by the v0.2 rules except where v0.3 deliberately relaxes them, one relaxation at a time: the bundle-root `index.md` may carry any frontmatter key except the ones the spec defines for concept documents, i.e. the v0.3 bundle-metadata keys (`title`, `description`, `license`) plus any extension key, meaning any key the spec does not define, `x-`-prefixed or not (v0.3 section 8.1 with section 4.1); a `.md` with no frontmatter block or no non-empty `type` is not a concept and only warns, and dot files and dot directories leave the bundle (section 3.2, conformance 11.1); a date-only `generated.at` is admitted and read as the start of that UTC day, and `sources-fresh-future` compares it as such (section 5); `generated.by` admits any `<scheme>:<id>` actor, `team:x` as valid as `human:` or `process:` (section 7); see [Upstream baseline](docs/check-catalog.md#upstream-baseline).

It validates frontmatter shape, link resolution, staleness against git history, and citation drift (a `path:N` citation whose line numbers shifted under it); `init` scaffolds a starter bundle and `docs-for` answers "which docs claim this source path".

`okf-kit` is the producer-side check: it validates a bundle you are authoring or maintaining. Consuming a bundle at query time (loading, indexing, ranking passages for an agent) lives in [codebase-oracle](https://github.com/LanNguyenSi/codebase-oracle), a separate tool.

## Key features

- 16 rules covering frontmatter shape, reserved files, link resolution, and staleness/citation drift assessed against git history; see the [check catalog](docs/check-catalog.md).
- `init` scaffolds a starter bundle: `index.md`, `log.md`, and one template doc per concept type.
- `docs-for` reverse lookup: given one or more changed paths, which bundle docs claim them as `sources` or `applies_to` (a lookup-only field that `sources-fresh` ignores).
- A citation can carry an anchor (`#heading` or `#"text"`) so a `path:N-M` citation survives content moving above it; see [Citation resolution](docs/citations.md).
- Citation targets cover `.ts`, `.js`, `.mjs`, `.md`, `.yml`, `.yaml`, `.json`, `.prisma`, `.go`, `.tsx`, `.php` and the Drupal module-file extensions `.module`, `.install`, `.inc`, `.theme`, `.profile`; `.twig` is out of scope; a backticked `` `path.ext:N` ``/`` `path.ext:N-M` `` citation whose extension is outside that set reports an `extension-unrecognised` notice (advisory, never counted toward `--strict`) instead of being silently skipped -- directory-qualified in any form, directory-less in the range or anchored form, with a malformed `#anchor` or without one.
- `--dirty-as-now` makes a pre-commit `check` run report the same staleness verdict CI reports after the commit lands; see [Staleness](docs/staleness.md).
- `--require-anchors` and `--prose-line-references` opt into stricter checks for a bundle whose citations are already anchored.

## Example

This repository ships a bundle for `orchestrator-workflow` at
`packages/orchestrator-workflow/docs/okf`. From the repository root, check it
for stale docs, broken links and moved citations:

```bash
okf-kit check packages/orchestrator-workflow/docs/okf --rule sources-fresh,links-resolve,citations-resolve --min-severity warning
```

```text
okf-kit: clean, no findings in <repo>/packages/orchestrator-workflow/docs/okf
```

The exit code is `0`. Each finding prints one line: severity, rule id, file,
message. An error finding exits `1`; a warning exits `1` only under `--strict`.
Then ask which docs of the bundle claim a source file:

```bash
okf-kit docs-for packages/orchestrator-workflow/docs/okf packages/orchestrator-workflow/src/init.ts
```

```text
install-fence-mechanics.md: packages/orchestrator-workflow/src/init.ts
model-preselection.md: packages/orchestrator-workflow/src/init.ts
operator-install-and-registry.md: packages/orchestrator-workflow/src/init.ts
```

If you change `src/init.ts`, those three docs are the ones to re-verify. In the
output above, `<repo>` stands for the absolute path of the checkout.

## Install

```bash
# one-off, no install
npx okf-kit check path/to/bundle

# or install it
npm install -g okf-kit
```

Requires Node 22 or newer, and `git` on the PATH for repo-root auto-detection and for the staleness rules, which read commit history; see the [check catalog](docs/check-catalog.md#repo-root-auto-detection) for what runs without it.

Every git call is limited to 60 seconds; set `OKF_KIT_GIT_TIMEOUT_MS` (a positive whole number of milliseconds) to change that. A call past the limit ends the command with exit 2 (see [check catalog](docs/check-catalog.md#git-time-limit)).

The README on the default branch can describe options that are not yet published to npm; `CHANGELOG.md`'s `[Unreleased]` section lists them.

## Usage

```bash
okf-kit check path/to/bundle

# explicit repo root, used for sources-shape existence checks, staleness
# checks and citation checks (see docs/check-catalog.md's "repo-root
# auto-detection" for what happens when you omit this)
okf-kit check path/to/bundle --repo-root /path/to/repo

# JSON output for tooling (format: docs/check-catalog.md's "Output")
okf-kit check path/to/bundle --json

# fail on warnings too, not just errors (STALE and FUTURE-DATED findings are warnings)
okf-kit check path/to/bundle --strict

# resolve frontmatter refs like `shipped:runbooks/r.md` into another bundle (repeatable);
# add --skip-companion-refs to report an unpassed alias as a notice instead of an error
okf-kit check path/to/bundle --companion shipped=path/to/other/bundle

# report only some rules and/or a minimum severity (the exit status counts only what is reported)
okf-kit check path/to/bundle --rule citations-resolve,links-resolve --min-severity warning

# check against a specific OKF spec version (default: detected from the bundle-root index.md
# `okf_version` frontmatter; v0.1 when that key is absent; see docs/check-catalog.md's
# "Spec version (--spec)")
okf-kit check path/to/bundle --spec v0.3

# flag every line citation whose cited text moved or changed since a git ref (opt-in `citation-drift`
# rule; see docs/citations.md's "Drift since a git ref")
okf-kit check path/to/bundle --base origin/main
```

`check` exits `0` with no errors (and, under `--strict`, no warnings), `1` when it finds one, and `2` on an invocation or tool error; see [check catalog](docs/check-catalog.md#exit-codes) for the full table and [Output](docs/check-catalog.md#output) for the text and JSON formats.

Other commands:

```bash
# scaffold docs/okf (the default target, relative to the current directory)
okf-kit init

# which docs claim src/foo.ts (or a directory it lives under) as a source?
okf-kit docs-for path/to/bundle src/foo.ts

# a source edit inserted or removed lines: re-point the line citations that moved since
# origin/main. Dry run by default (prints the plan); --write rewrites the docs. A citation whose
# cited lines were themselves edited is listed for manual handling and never rewritten.
okf-kit repoint path/to/bundle --base origin/main
okf-kit repoint path/to/bundle --base origin/main --write
# --include-log also re-points the live citations of log.md (a detected `old -> new` pair is left as written, see docs/repoint.md)
okf-kit repoint path/to/bundle --base origin/main --write --include-log

# source changes are committed and the stale docs re-verified: set their stamp to now, and add one
# log.md entry. Dry run by default; refuses while a source of such a doc has uncommitted changes.
okf-kit restamp path/to/bundle
okf-kit restamp path/to/bundle --write --log-entry "re-verified after the retry change"
# --only <docs> stamps only the named (stale) docs and leaves the other stale docs as they are
okf-kit restamp path/to/bundle --write --only doc.md,sub/x.md
```

See [Scaffold a bundle](docs/init.md), [Reverse lookup](docs/docs-for.md), [Re-pointing citations](docs/repoint.md) and [Re-stamping docs](docs/restamp.md) for the full command reference, including flags and output formats.

### Use in CI

Pin the exact version and use a full (non-shallow) checkout; [CI usage](docs/ci.md) explains why:

```yaml
- uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0
  with:
    fetch-depth: 0
- name: OKF bundle check
  run: npx okf-kit@0.32.2 check path/to/bundle
```

## Documentation

- [Check catalog](docs/check-catalog.md): all 16 rules, the 16 MiB file size limit, repo-root auto-detection, exit codes, output format.
- [Scaffold a bundle (`init`)](docs/init.md): generated files, placeholder sources, authoring guidance.
- [Reverse lookup (`docs-for`)](docs/docs-for.md): matching rules, path resolution, output formats.
- [Staleness (`sources-fresh`)](docs/staleness.md): the re-stamp rule, comment-only source edits, designator-less timestamps, squash-merge interaction, `--dirty-as-now`, `sources-fresh-future`.
- [Citation resolution (`citations-resolve`)](docs/citations.md): every finding id, anchor forms, continuation and short-form citations, `--require-anchors`, and the opt-in `--base` drift check (`citation-drift`).
- [Re-pointing citations (`repoint`)](docs/repoint.md): rewrite the line numbers of citations that moved since a git ref, with a dry run, and what is refused.
- [Re-stamping docs (`restamp`)](docs/restamp.md): set the stamp of the docs `check` reports stale, after the source commit, with an optional `log.md` entry, optionally only the docs you name (`--only`), and when it refuses.
- [Prose line references](docs/prose-line-references.md): the opt-in `--prose-line-references` check for line numbers written outside `citations-resolve`'s own grammar.
- [CI usage](docs/ci.md): shallow-clone caveats, the pinned-version rationale, the template's pin, and the `templates/okf-staleness.yml` warn-only workflow template.

## Background

The check catalog was shaped by the Phase-0 OKF pilot in agent-tasks ([PR #385](https://github.com/LanNguyenSi/agent-tasks/pull/385)), where a few structural mistakes (bad links, absolute paths) turned out to be easy to make and easy to catch mechanically.

## Development

```bash
npm install
npm run build
npm test
```

See [CONTRIBUTING.md](https://github.com/LanNguyenSi/agent-dx/blob/master/CONTRIBUTING.md) for issue and PR conventions, and the release process (including `CONTRIBUTING.md`'s "Releasing okf-kit" section for bumping this repo's own `okf-kit@<version>` pins).

### Architecture

Modules under `src/`:

- `cli.ts`: the `check`, `docs-for`, `repoint`, `restamp` and `init` commands, `runCheck`, and the mapping of results and errors to exit codes.
- `bundle.ts`: `loadBundle` walks the bundle's `*.md` files and parses their frontmatter (`parseFrontmatter`).
- `rules/`: one file per rule (`sources-fresh.ts` holds both `sources-fresh` and `sources-fresh-future`); `rules/index.ts` registers them in `allRules`.
- `report.ts`: `summarize`, and the text (`renderText`) and JSON (`renderJson`) output of `check`.
- `git.ts`: `runGit`, the git child-process wrapper (it runs `git -C <repo>` from the directory of the running node binary, never from the scanned repository), and `detectRepoRoot`.
- `bounded-walk.ts`: the bounded path walk (`makeBound`, `reachWithin`) every rule and `docs-for` use to look a repository path up on disk, following a symlink only while the path stays inside the repository or bundle.
- `spec-version.ts`: the spec-version gates `isV02OrLater` and `isV03OrLater`, which the rules use instead of comparing against a version literal, and `okfVersionText`, which returns the text of the `okf_version` frontmatter value for a spec version.
- `terminal.ts`: `visible`, which escapes control and bidi characters in every value the text output and the stderr lines print.
- `util.ts`: frontmatter `sources` (string and v0.2 mapping entries)/`applies_to` getters, `resolveRepoPath`, and `timestamp` parsing.
- `footnotes.ts`: `scanFootnotes`, the `[^id]` reference and definition scanner shared by `footnotes-resolve` and `citations-resolve`.
- `bounded-read.ts`: `readFileBounded` and the 16 MiB `MAX_FILE_BYTES`, the one reader of every repository-controlled file.
- `links.ts`: `extractMarkdownLinks`, shared by `links-resolve` and `no-absolute-links`.
- `linear-scan.ts`: the scan helpers that keep matching on long hostile text proportional to its length, used by `links.ts`, `citations-resolve`, `prose-line-references` and `reserved-files-structure`.
- `companions.ts`: `--companion` parsing (`parseCompanions`).
- `docs-for.ts`: `runDocsFor` and its text and JSON output.
- `citation-drift.ts`: the diff-hunk line mapping and the per-citation verdicts behind `check --base` (rule `rules/citation-drift.ts`) and `repoint`; `repoint.ts`: `runRepoint` and its text and JSON output; `restamp.ts`: `runRestamp` (the stale set is `sources-fresh`'s own verdict) and its text and JSON output; `log-entry.ts`: `addLogEntry`, the `log.md` entry placement.
- `init.ts` and `templates.ts`: `runInit` and the scaffolded file bodies; `safe-fs.ts`: the link-free walk of the target path and the no-follow writes `init` uses.
- `types.ts`: the shared types (`Finding`, `Rule`, `BundleContext`, `RunGit`); `errors.ts`: `UsageError`.

The diagram shows how `check` and `docs-for` share repo-root detection, bundle loading and path resolution, where the rule registry and the exit code sit, and that `init` (registered in `cli.ts` like the other two commands) stands apart: it only writes the `templates.ts` bodies.

```mermaid
flowchart TD
  CHECK["check: runCheck (cli.ts)"] --> DETECT["detectRepoRoot (git.ts)<br/>when --repo-root is omitted"]
  DOCSFOR["docs-for: runDocsFor<br/>(docs-for.ts)"] --> DETECT
  CHECK --> COMP["parseCompanions (companions.ts)"]
  CHECK --> LOAD["loadBundle (bundle.ts)"]
  DOCSFOR --> LOAD
  DETECT -->|"git rev-parse"| GIT["runGit (git.ts)"]
  LOAD -->|"ctx"| RULES["allRules (rules/index.ts)"]
  COMP -->|"ctx.companions"| RULES
  RULES -->|"git (sources-fresh rules)"| GIT
  RULES --> RESOLVE["resolveRepoPath (util.ts)"]
  DOCSFOR -->|"sources, applies_to entries"| RESOLVE
  RULES -->|"findings"| REPORT["summarize / renderText / renderJson<br/>(report.ts)"]
  REPORT --> EXIT["exit 0 / 1, or 2 on an error"]
  INIT["init: runInit (init.ts)<br/>+ templates.ts"]
```

To add a rule:

1. Implement `Rule` (`id`, `description`, `run(ctx)`) in `src/rules/<id>.ts`.
2. Register it in `allRules` in `src/rules/index.ts` and add its id to `test/rules-registry.test.ts`.
3. For an opt-in rule: add a `CheckOptions` field and a commander option in `cli.ts` and a `BundleContext` field in `types.ts`, copy the option onto `ctx` in `runCheck`, and return `[]` from `run()` when it is unset.
4. Add a row to the [check catalog](docs/check-catalog.md) and update the rule count in this README (Key features and Documentation).

## License

MIT, see [LICENSE](./LICENSE).
