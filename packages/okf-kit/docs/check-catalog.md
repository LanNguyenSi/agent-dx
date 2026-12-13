# Check catalog

The full set of rules `okf-kit check` runs, plus repo-root auto-detection,
exit codes and the output format. See the main [README](../README.md) for
install and quick-start commands.

## Rules

| Rule | Severity | What it enforces |
|------|----------|-------------------|
| `frontmatter-required` | error | Every non-reserved `.md` file has a frontmatter block that parses as YAML and carries a non-empty string `type`. |
| `reserved-files-bare` | error | Reserved files (`index.md`, `log.md`, at any depth) must not carry a frontmatter block. Exception under OKF v0.2 and later (see [Spec version](#spec-version---spec)): the BUNDLE-ROOT `index.md` may carry a frontmatter block; under v0.2 with exactly one key, `okf_version`; under v0.3 with any keys except the ones the spec defines for concept documents (section 8.1; section 2 (with section 4.1) defines an extension key as any key the spec does not define, and the `x-<producer>-<name>` spelling is only its naming convention, so `okf_version`, `title`, `description`, `license` and any other key are allowed, while `type`, `resource`, `tags`, `sources`, `generated`, `verified`, `status`, `superseded_by`, `stale_after`, `runtime`, `parameters`, `computation`, `executor` and `attester` are not: the bundle root is not a concept). A concept key, the key on a non-root `index.md` or on `log.md`, any block other than the one version key under v0.2, and any frontmatter at all under v0.1 stay errors; a v0.3 finding names the unexpected keys. When a bundle-root `index.md` block carries an `okf_version` this tool does not recognize, the finding names the value and the supported versions instead of the generic "must not carry a frontmatter block" text, whatever else the block carries. |
| `reserved-files-structure` | log.md: error (v0.2 and later) / warning (v0.1); index.md: warning | Body structure of the reserved files. `log.md`: every level-2 heading must be exactly `## YYYY-MM-DD` (a real calendar date, nothing after it) and the date headings must be strictly newest first; one finding per bad heading, per wrong-level date heading, and per out-of-order heading, plus one file-level finding when a non-empty `log.md` has no date heading at all. `index.md`: should be headings plus `- [Title](url) - description` link entries, so a free-prose paragraph is a warning (one per paragraph). A conformant optional `#` title, list items that are links without a description, nested link items, fenced code blocks and HTML comments are accepted. See [Reserved file bodies](#reserved-file-bodies-reserved-files-structure). |
| `links-resolve` | error / warning | Markdown links to other `.md` files must resolve to a real file. Relative targets resolve against the containing file's directory; targets starting with `/` resolve against the bundle root. The check is bounded at the repository root (the bundle directory when no repo root is known): a target inside that bound that does not exist is an error, and a relative target that climbs out of the bundle but stays inside the repository (`../../README.md`) is checked like any other. A target that leaves the bound (`../../../../etc/x.md`) is a warning, `Link leaves the repository, not checked` (`bundle` when no repo root is known), and is not looked up on disk at all, so a bundle cannot use a link to probe paths outside the repository. A symlink inside the bound is judged the same way: the target path is walked one part at a time from the bound's physical root, each symlink is read (never resolved on disk) and followed only while its target stays inside the bound, and a symlink (or a `..` after one) that leads out of it gives the same `Link leaves the repository, not checked` warning, with nothing outside the bound looked up. A part that does not exist, a dangling symlink inside the bound and a symlink loop (more than 40 hops) are `Link target does not resolve` errors. An absolute symlink target is followed only when it starts with the bound's own physical path; any other spelling (an alias such as `/tmp` for `/private/tmp`) counts as leaving. The first decision is made from the path text, after the bundle directory and the repo root are resolved to their physical paths. The `sources` containment check stays purely lexical and does not make its root physical first. |
| `no-absolute-links` | warning | Markdown links to `.md` targets should not start with `/`; links to other file types are not checked. GitHub resolves a leading slash against the repository root, not the bundle root, so an absolute link 404s once the bundle is viewed outside its own repository. Use a same-directory relative link instead. |
| `sources-shape` | error | Frontmatter `sources` and `applies_to`, when present, must each be a non-empty array of non-empty strings. With a repo root (explicit or auto-detected), each listed path (file or directory) must also stay inside it (a `..` escape is an error naming the field; the check is lexical and does not resolve symlinks) and exist under it. `applies_to` is validated exactly like `sources` (same shape, same existence check, same resolution, same severity, no globs) but is lookup-only: `docs-for` matches it and `sources-fresh` never reads it, so a broad directory there never makes the doc stale. Use `applies_to` for a doc that is a procedure for work in some area (a runbook); use `sources` for a doc that describes code whose changes must trigger re-verification. A finding names the offending field. A `sources` entry may also be an OKF v0.2 mapping (see [Sources entries](#sources-entries-strings-and-v02-mappings)): a mapping without a non-empty `resource` is one error per mapping, and a `resource` that is not a `scheme://` URL is checked exactly like a string entry. |
| `sources-fresh` | warning / notice | For docs with a `sources` list and a repo root, flags a source path whose last git commit is newer than both the doc's `timestamp` and the doc file's own last re-stamping commit. The doc's stamp is its EFFECTIVE stamp: the OKF v0.2 `generated.at` when present, else the v0.1 `timestamp` (same effective stamp on both sides of the re-stamp comparison, including the historical blobs it parses). A comment-only commit to a cited source still makes the doc stale (see [Comment-only source edits](staleness.md#comment-only-source-edits)). See [Staleness](staleness.md). |
| `sources-fresh-future` | warning / notice | For the same docs as `sources-fresh`, flags the effective stamp (`generated.at` when present, else `timestamp`) later than the doc file's own last commit by more than a clock-skew allowance (default 10 minutes, `--future-skew-minutes`). Catches a local wall-clock time mistakenly written with a `Z`/UTC suffix. A designator-less `timestamp` is skipped with a notice; a designator-less v0.2 `generated.at` is skipped silently, because `generated-shape` reports it as an error. See [Staleness](staleness.md). |
| `generated-shape` | error / warning | Frontmatter `generated` (the OKF v0.2 replacement for `timestamp`): `generated.by` must match one of `<producer>/<version>` (e.g. `okf-kit/0.19.0`), `human:<id>`, `process:<id>` (warning); under spec v0.2 and later the `generated` key itself is checked too, one warning each for a `generated` that is not a mapping (a scalar stamp, a native YAML date, a list, an empty value; the warning names what was found) and for a mapping missing `by` or missing `at` (or carrying an `at` that names no instant: null, blank, or a value that is not a parseable date-time, i.e. one `Date.parse` does not accept), since such a doc has no usable stamp even though the key is there, and `generated.at` must carry an explicit UTC designator (`Z`) or numeric offset like `+02:00` (error, only once a value that really is a date-time lacks it); a `generated.at` and a `timestamp` on one doc naming DIFFERENT instants is reported once (warning, `generated.at` is the stamp the freshness rules read; both naming the SAME instant is a redundant mid-migration state and passes). |
| `footnotes-resolve` | error / warning | Spec v0.2 and later. Every body footnote reference `[^id]` must resolve to a `sources` mapping entry with that `id` (error, once per distinct id), and every `sources` entry with an `id` must be referenced by at least one `[^id]` (warning, once per entry). Two `sources` entries that share an `id` are an error, once per duplicated id, naming the entry positions: a footnote `[^id]` cannot tell them apart. A definition line `[^id]: ...`, fenced code and inline code are not references; a definition alone does not count as referencing its entry. Ids are case-sensitive. See [Footnote citations](citations.md#footnote-citations-okf-v02). |
| `citations-resolve` | warning / notice | For docs with a repo root, flags a `` `path:N`/`path:N-M` `` citation (and its continuations and short forms) whose target file is missing, whose range is inverted or exceeds the file, or whose start line is blank or (for a non-markdown target) only a closing brace. `--require-anchors` opts into five additional checks. Only paths ending in `.ts`, `.js`, `.mjs`, `.md`, `.yml`, `.yaml`, `.json`, `.prisma`, `.go`, `.tsx`, `.php` or a Drupal module-file extension (`.module`, `.install`, `.inc`, `.theme`, `.profile`) are recognised; a backticked citation whose extension is outside that set (`.twig` included, deliberately) is not skipped in silence but gets an `extension-unrecognised` notice (directory-qualified in any form, directory-less in the range or anchored form, malformed `#anchor` included; advisory, never counted toward `--strict`). Under spec v0.2 and later it also checks the line numbers written in a footnote definition against the file the footnote's `sources` entry names. See [Citation resolution](citations.md). |
| `citation-drift` | (opt-in, `--base <ref>`) warning | Off by default. With `--base <ref>`, flags a line citation (primary, continuation, extension or short-form) whose cited text, as it was at the ref, is no longer at the cited lines: `citation-moved` when an edit shifted it and the new lines are known (`okf-kit repoint` re-points it), `citation-content-changed` when an edit touched the cited lines themselves. See [Drift since a git ref](citations.md#drift-since-a-git-ref---base). |
| `prose-line-references` | (opt-in, `--prose-line-references`) warning / notice | Off by default. Flags a prose-embedded line reference outside `citations-resolve`'s own backtick grammar (`line N`, `lines N-M`, `lines N to M`) that is drifted, unresolvable, or ambiguous once bound to the nearest named file. See [Prose line references](prose-line-references.md). |
| `frontmatter-refs-resolve` | error / notice | Frontmatter `lessons[].runbook` and `derived_from[]`, when present on any doc, must resolve to an existing `.md` file. See [Frontmatter references](#frontmatter-references-frontmatter-refs-resolve). |

## Frontmatter references (`frontmatter-refs-resolve`)

Checked only when the field is present; a bundle without `lessons` or `derived_from` produces no findings from this rule.

- `lessons[].runbook`: a string per `lessons` entry (an entry without a `runbook` key is ignored).
- `derived_from[]`: an array of strings.

Resolution:

- `<alias>:<path>` resolves to `<companion dir>/<path>`, where `<companion dir>` comes from `--companion <alias>=<dir>`.
- Anything else is a path relative to the doc's own directory inside the checked bundle.
- The prefix before the first `:` counts as an alias only when it matches `[a-z0-9-]+`. A value that contains a colon with any other prefix (`Notes v2:a.md`, `C:\x`) is an ordinary relative path and is not looked up as an alias. Windows drive paths are not supported.
- A value that looks like a URL (a prefix of `http`, `https`, `file` or `mailto`, or an alias-shaped prefix followed by `//`, matched case-insensitively) is an error: URLs are not supported, reference a `.md` file. This holds under `--skip-companion-refs` too.
- An absolute path without an alias prefix (`/etc/x.md`) is an error: unprefixed refs must be relative to the doc, consistent with `no-absolute-links`.
- The target must be an existing file whose name ends in `.md`.
- Containment: an unprefixed ref must stay inside the checked bundle and an alias ref inside its companion dir. A `../` climb or an absolute path that leaves that directory is an error even when the target exists. Containment is lexical (unlike `links-resolve`, which walks symlinks inside its bound): symlinks are not followed, so a symlink that points out of the bundle is not detected.
- An alias that was not passed is an error. With `--skip-companion-refs` it is a notice instead, so a bundle can be checked on its own without its companion.
- Malformed shapes are errors, never crashes: `lessons` or `derived_from` not an array, a `lessons` entry that is not a mapping, a `runbook` or `derived_from` element that is not a non-empty string. A doc with missing or unparseable frontmatter is left to `frontmatter-required`.

CLI options (on `check`):

| Option | Meaning |
|--------|---------|
| `--companion <alias>=<dir>` | Declares a companion bundle directory for `<alias>:<path>` refs. Repeatable. A value with no `=`, an empty alias or directory, an alias outside `[a-z0-9-]+`, a duplicate alias, a reserved URL scheme (`http`, `https`, `file`, `mailto`) as alias, or a directory that does not exist is a CLI error (exit 2). |
| `--skip-companion-refs` | An `<alias>:<path>` ref whose alias was not passed is reported as a notice instead of an error. Refs into the checked bundle and refs with a passed alias are still checked. |

## Sources entries (strings and v0.2 mappings)

A `sources` list may mix both shapes, under either spec version:

```yaml
sources:
  - src/client.ts                       # v0.1: a repo-relative path string
  - id: retry                           # v0.2: a mapping
    resource: src/client.ts             # required: a path or a URL
  - id: spec
    resource: https://example.com/spec  # a URL: never touched on disk
    title: The spec
```

- A mapping needs a non-empty string `resource`; without one `sources-shape` reports an error for that mapping (one per mapping) and the doc's other entries are still checked. The optional `id` must be a non-empty string or a number (it is the key a `[^id]` footnote resolves by); the other v0.2 keys (`title`, `author`, `usage_count`, `last_modified`, ...) are not read.
- A mapping `resource` that is not a URL is a repo-relative path, resolved against `--repo-root` exactly like a string entry: the same containment check (a `..` escape is an error), the same existence check, the same leading-slash rule, and the same staleness (`sources-fresh`) and reverse-lookup (`docs-for`) treatment. `citations-resolve` and `prose-line-references` treat it as an allowed citation target like any other source.
- A `resource` is a URL when it starts with `scheme://` (a scheme of at least two characters: `https://`, `file://`, ...). A URL resource is skipped for existence, containment, staleness and `docs-for`, and never fetched or validated. The test is anchored at the start, so `../x://y` and `docs/a://b.md` are paths and stay subject to the containment check. `urn:` and `mailto:` style resources have no `//`, so they count as paths (and fail the existence check); keep them out of `sources`, or write them as a `https://` URL.
- A **string** entry is always a path, whatever it contains, exactly as before v0.2.
- `applies_to` is unchanged: a list of path strings only.

## Reserved file bodies (`reserved-files-structure`)

The OKF spec reserves `log.md` and `index.md` at any depth and constrains their bodies (v0.1 section 7 / v0.2 section 9, conformance v0.1 9.3 / v0.2 11.3). `reserved-files-bare` checks that they carry no frontmatter block; this rule checks what is left. Findings carry the offending line in `message`.

- `log.md` (error under v0.2 and later, warning under v0.1):
  - a level-2 heading whose text is not exactly `## YYYY-MM-DD` is one finding (extra text after the date such as `## YYYY-MM-DD (release notes)`, a non-date heading such as `## Introduction`, or a date that does not exist, such as a February 30), naming the heading and its line;
  - a heading at another level whose text is a bare ISO date (`### YYYY-MM-DD`) is one finding: date headings must be level 2;
  - a non-empty `log.md` with no valid date heading at all and no bad heading to point at (a flat bullet list, a lone `#` title) is one file-level finding;
  - a date heading that is not strictly older than the previous valid date heading (out of order, or the same date twice) is one finding naming the heading and line;
  - lines inside a fenced code block are never headings, so a date heading shown as an example inside a fence is not reported; the fence opener may carry an info string (```` ``` bash ````), and a fence closes only on a line of the same fence character as the opener, at least as long as it and followed by nothing else (a `~~~` line or a shorter ```` ``` ```` run inside a ```` ``` ```` block is content; an unclosed fence runs to the end of the file). A fence is recognised with at most three leading spaces, as at the top level of a document; fences inside nested list items or block quotes are not tracked. An HTML comment contributes no heading either, and masking it out does not shift the other lines' numbers.
- `index.md` (warning, both versions): a run of free-prose lines (one paragraph) is one warning naming its first line. The shape the spec recommends is headings plus `- [Title](url) - description` entries, so:
  - a list item is a conformant entry when its content begins with a markdown link; the trailing ` - description` is optional and its separator (or a description that wraps onto following lines) is not enforced (the spec only says SHOULD);
  - nested list items are allowed when they are link entries, and their wrapped descriptions are absorbed into the item;
  - a list item that is not a link (a plain-text bullet, at any depth) and an ordinary paragraph are free prose;
  - an optional `#` title, fenced code blocks and HTML comments are not free prose.

## Spec version (`--spec`)

`check` resolves the OKF spec version to check against, exposes it to every rule as the bundle context's `specVersion`, and branches the version-sensitive rules on it: `reserved-files-bare` (the root `okf_version` block), `reserved-files-structure` (`log.md` findings are errors under v0.2 and later and warnings under v0.1, because the existing corpus predates the log format), `generated-shape` (the shape of the `generated` key, the requirement that it carry `by` and `at`, and the offset requirement for `generated.at`), `footnotes-resolve` (runs under v0.2 and later only) and the footnote line check inside `citations-resolve` (v0.2 and later only). OKF v0.3 is recognized as a spec version of its own; it inherits every v0.2 rule unchanged except the ones it deliberately relaxes, which are implemented one at a time: the bundle-root `index.md` key exception of `reserved-files-bare` is the implemented v0.3 deviation (section 8.1 with section 4.1: any key the spec does not define is an extension key and is allowed on the root `index.md`, `x-`-prefixed or not; only the keys the spec defines for concept documents are rejected; see [Upstream baseline](#upstream-baseline) for the relaxations that are not implemented yet and stay on the v0.2 behavior). Apart from the implemented deviations, the findings of a v0.3 bundle equal those of the same bundle declared as v0.2 (pinned, with a list of the allowed deviations, by the v0.3 parity test in `test/v02-baseline.test.ts`). The freshness rules read `generated.at` as the effective stamp under every spec version; only the designator-less skip notice of `sources-fresh-future` is suppressed under v0.2 and later, where `generated-shape` reports the error instead.

- **Detection:** the BUNDLE-ROOT `index.md` frontmatter may carry the `okf_version` key (OKF v0.2 and later), e.g. `okf_version: "0.2"` or `okf_version: "0.3"`; under v0.2 it is the block's only key, under v0.3 the block may also carry the other keys described in the `reserved-files-bare` row above, i.e. any key except the concept-document keys. The YAML number form (`okf_version: 0.2`, `okf_version: 0.3`) is accepted too, but only spelled exactly like that: YAML resolves the number `0.20` to `0.2`, and a misspelling is not a declaration. No key, no frontmatter, an unparseable block, or a value that is none of `0.1`, `0.2`, `0.3` resolves to `v0.1`, and a value that is present but unrecognized (a future `0.4`, a typo, a `0.20`) is then reported by `reserved-files-bare` with the value it declares and the supported versions, so a half-migrated bundle never has to work out on its own why its version block was rejected. A non-root `index.md` never declares the version (`reserved-files-bare` flags such a block).
- **Override:** `check <bundle> --spec v0.1`, `--spec v0.2` or `--spec v0.3` replaces the detected version, in either direction (e.g. `--spec v0.1` re-flags a v0.2 version block). Any other value is a usage error (exit 2). The frontmatter accepts the bare number form; the flag deliberately takes only the `v0.1`/`v0.2`/`v0.3` spelling.

## Upstream baseline

The OKF spec is maintained in [open-knowledge-format/open-knowledge-format](https://github.com/open-knowledge-format/open-knowledge-format) (`SPEC.md`); the copy under `okf/SPEC.md` in `GoogleCloudPlatform/knowledge-catalog` is frozen at v0.2. `okf-kit` checks against v0.1, v0.2 and v0.3; the v0.2 baseline is the canonical `SPEC.md` text, identical to the knowledge-catalog copy (the checked-against revisions are listed in the 0.25.1 entry of the [CHANGELOG](../CHANGELOG.md)). Spec v0.3 is recognized (`okf_version: "0.3"` and `--spec v0.3`) and checked by the v0.2 rules except for its deliberately implemented relaxations: the root `index.md` keys beyond `okf_version` (section 8.1 with section 4.1: `title`, `description`, `license` and any extension key, i.e. any key the spec does not define whatever it is named, are accepted by `reserved-files-bare` under v0.3; the keys the spec defines for concept documents stay rejected) are implemented; the remaining relaxations (non-concept `.md` files, date-only timestamps, `team:` actors) are not implemented yet, so a bundle that relies on one of those is still reported (see [Spec version](#spec-version---spec)).

## repo-root auto-detection

**Behavior:** when `--repo-root` is omitted, okf-kit runs `git rev-parse --show-toplevel` from the bundle directory and uses the result if it succeeds. A bundle that lives inside a git work tree gets `sources-shape` existence checks, `sources-fresh`/`sources-fresh-future` staleness checks and `citations-resolve` (and, when enabled, `prose-line-references`) citation checks by default, not just when `--repo-root` is passed explicitly.

If the bundle is not inside a git work tree (or `git` is unavailable), repo-root stays unset: `sources-shape` skips existence checks, and `sources-fresh` emits a single notice (`staleness skipped: not inside a git work tree`) rather than silently reporting nothing, so a "clean" run is never a fake pass; `citations-resolve` and, when enabled, `prose-line-references` each emit their own single notice the same way.

git is always run as `git -C <repo-root> ...` from the directory of the running node binary, never from the scanned repository: the repository is untrusted input, and on Windows, Node looks for `git.com` and `git.exe` in the child's current directory before `PATH`, so a repository that ships its own would otherwise be run by every check. The node binary's directory is used because only someone who can replace node can write there. Relative pathspecs keep their meaning, since `-C` makes the repository the directory they are relative to.

With an explicit `--repo-root` but no usable `git`, the existence and citation checks still run, and `sources-fresh` reports an `untracked by git, staleness unknown` notice for each source instead of a verdict.

Pass `--repo-root` explicitly to pin a specific root (useful in CI when the bundle and the code it documents live in different checkouts) or to opt out of the ambient repo (point it at the bundle directory itself to disable these checks' access to the rest of the repo).

## Filtering findings

`--rule <ids>` reports only findings of the given rule ids (comma-separated, and the flag is repeatable). The ids are the ones in [Rules](#rules); an unknown id is a usage error (exit `2`) whose message lists the valid ids.

`--min-severity <level>` reports only findings at that severity or above, in the order `error` > `warning` > `notice`; any other value is a usage error (exit `2`).

Both filters apply to the text and the JSON output alike, including the JSON `summary` counts, and the exit status is computed from the reported findings only: `okf-kit check <bundle> --rule no-absolute-links` exits `0` on a bundle whose only errors come from other rules, and `--strict --min-severity error` ignores warnings.

An empty `--rule` value (`--rule ""`, `--rule ,`) is a usage error (exit `2`) rather than "every rule"; omit `--rule` to report every rule. A filtered run reports only what passes the filters, so the text output can say `clean, no findings` while filtered-out errors or skip notices exist (for example a `sources-fresh` notice that staleness was not checked); run without the filters to see everything.

## Exit codes

| Code | Meaning |
|------|---------|
| 0 | No errors (and, under `--strict`, no warnings either). Only reported findings count (see [Filtering findings](#filtering-findings)). |
| 1 | At least one error (or, under `--strict`, at least one warning). Only reported findings count (see [Filtering findings](#filtering-findings)). |
| 2 | Invocation or tool error: the bundle directory does not exist or is not a directory; an invalid option value (`--future-skew-minutes` that is not a non-negative number, a malformed `--companion`, an unknown or empty `--rule` id list, an invalid `--min-severity` level or an invalid `--spec` version, see above; a `--base` ref that names no commit, or `--base` outside a git work tree); a `repoint` usage error (see [Re-pointing citations](repoint.md)); `init`'s target is non-empty without `--force`, or exists and is not a directory; a `docs-for` usage error (see [Reverse lookup](docs-for.md)); a commander usage error (unknown option, missing argument, missing/unknown command); or any other error that stops the run, such as an unreadable bundle file. `--help` and `--version` still exit 0. |

## Output

`check --json` prints one pretty-printed JSON object to stdout:

```json
{
  "bundleDir": "/abs/path/to/bundle",
  "findings": [
    { "ruleId": "...", "severity": "warning", "file": "a.md", "message": "...", "detail": "..." }
  ],
  "summary": { "errors": 0, "warnings": 1, "notices": 0 }
}
```

- `severity` is `error`, `warning` or `notice`. Only errors, and warnings under `--strict`, affect the exit code; notices never do.
- `file` is the doc's bundle-relative path, or the empty string for a bundle-level notice such as `staleness skipped: not inside a git work tree`.
- `detail` is present only on findings that carry extra context (for example a resolved path or a list of candidates).
- `bundleDir` is the absolute path the bundle argument resolved to, so it is not portable across machines.
- `ruleId` is one of the rule names in the table above. `citations-resolve` and `prose-line-references` report their finding id (for example `blank-start-line`) as a bracketed suffix at the end of `message`, not in `ruleId`; filter on that suffix to select one kind of finding (see [Citation resolution](citations.md) and [Prose line references](prose-line-references.md)).

Without `--json`, `check` prints one `<SEVERITY> <ruleId> <file>: <message>` line per finding, grouped by file. The severity label is left-aligned and padded to six characters (`ERROR `, `WARN  `, `NOTICE`), followed by one space and the rule id, so the rule ids line up (`ERROR` is followed by two spaces, `WARN` by three, `NOTICE` by one). A script that reads the text output has to split on runs of whitespace; `--json` is the format for machine readers. Each finding line is followed by an indented `detail` line when present, then a closing `<total> findings (errors <e>, warnings <w>, notices <n>)` line. A run with no findings prints `okf-kit: clean, no findings in <dir>` instead.

Text output and stderr lines escape every character a bundle could use to redraw the terminal or forge a line, because file names, front matter values, link targets and citation text come from the scanned tree: C0 controls (including tab, line feed and carriage return), DEL and the C1 controls print as `\xNN`, and U+2028, U+2029 and the bidirectional controls (U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069) print as `\uNNNN`. This holds for `check`, `docs-for`, `repoint`, `restamp` and `init`. `--json` output is not changed: it escapes only the C0 controls, so a consumer that prints JSON fields to a terminal has to escape them itself.

An invocation or tool error (exit 2) prints a message to stderr and no report.
