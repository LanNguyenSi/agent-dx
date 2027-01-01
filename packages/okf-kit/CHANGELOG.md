# Changelog

All notable changes to `okf-kit` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.33.0] - 2027-01-01

### Added

- `restamp --only <docs>` stamps only the docs it names, so a caller stamps
  only the docs it has checked. The names are bundle-relative doc paths,
  comma-separated and repeatable as `--rule` is on `check`; `./doc.md` names
  `doc.md` and a name given twice counts once. In a dry run and with `--write`
  only the named docs are stamped, checked for an uncommitted source and
  written to `log.md`; the stale docs it does not name stay byte for byte and
  are listed as `left` (and under `left` in `--json`), and by themselves they
  do not change the exit code. A name that is no doc or a doc that is not
  stale is a usage
  error (exit 2) listing the stale docs, raised before the first write, so
  nothing is stamped even when other names are fine; `--only` with an empty
  value is the same usage error. Without `--only` the text output, the
  `--json` output and the exit codes are unchanged.

## [0.32.2] - 2026-12-31

### Security

- The workflow template `templates/okf-staleness.yml` installs okf-kit with
  `--ignore-scripts`, so no install script of a dependency runs in the job. A
  copy made earlier keeps the old install line; copy the template again.

### Fixed

- Documentation: a fresh v0.2 or v0.3 scaffold exits 0 without `--strict` only
  when `check` has no repository root or once the placeholder paths are
  replaced; such a scaffold differs from v0.1 in a third way, the extra
  guidance bullet; the placeholder errors come from the four docs that carry a
  placeholder, not from every template doc. The README lists `linear-scan.ts`
  among the modules.

## [0.32.1] - 2026-12-30

### Security

- `check` no longer stalls on a document built to be slow to scan (a very long
  run of path characters, brackets, backticks, unclosed comments, blanks, or
  citations). The affected patterns and per-citation lookups now take time
  proportional to the size of the document. Findings are unchanged. Not
  covered, these still take more: very many citations or `:N` continuations of
  one large cited file (the document itself included), which is read again for
  each; very many citations in a document with many `sources`; and the opt-in
  `--prose-line-references`. A `log.md` that starts with a blank line and cites
  a file above its first heading or list item no longer loops forever.

### Fixed

- A git call that does not come back no longer hangs a command. Each call is
  stopped after 60 seconds (`OKF_KIT_GIT_TIMEOUT_MS` changes the limit) and the
  command exits 2 naming the git subcommand and the limit, instead of reading
  the cut-off call as a clean, "not a commit" or "not assessable" result.

## [0.32.0] - 2026-12-24

### Security

- `citations-resolve` and `prose-line-references` look a target up only inside
  `--repo-root` or, for a bundle that lies outside it, inside the bundle
  directory; anything else is a missing file and is not looked at. A bare
  filename is searched in the parent directories up to the root or bundle
  directory, whichever comes first, so with a bundle outside the root it no
  longer resolves to a file above the bundle. A `sources` entry or a prior
  mention written with `..` no longer reads a file outside these two
  directories, wherever the bundle lies. Both are judged by their real paths:
  a bundle reached through a symlink to a directory inside the root, or spelled
  in another case on a case-insensitive file system, now counts as inside it,
  so its bare filenames are searched up to the root and a symlink that leads
  out of the root is reported as not checked. Any other bundle inside the root,
  or equal to it, resolves as before. A symlink in a bundle outside the root is
  followed wherever it leads, now also through a link to the root; a citation
  into a root that lies below the bundle is held to the root.

### Fixed

- `sources-fresh` and `sources-fresh-future` now read a document's own
  history with a literal pathspec, as they already did for `sources` entries,
  so a document whose name contains glob characters (`a[b].md`) or starts
  with `:` is judged by its own commits instead of a glob-matching sibling's. Under
  `--dirty-as-now` an edited document named `:doc.md` is no longer taken for a
  new one, which hid its `STALE` warning.
- The `re-stamp moved backwards` and `re-stamp did not move the ... forward`
  messages now name the key the current stamp came from, `` `generated.at` ``
  or `timestamp`, in the wording the `STALE` message uses. A document stamped
  with `timestamp` keeps both messages byte for byte.

## [0.31.0] - 2026-12-19

### Changed

- The Node.js floor is `>=22` (was `>=20`) in `engines` and the package-lock,
  matching the other packages and the CI runner.
- `sources-fresh` and `sources-fresh-future` now name the frontmatter key the
  compared stamp came from: a `STALE` or `FUTURE-DATED` finding on a doc stamped
  with `generated.at` says ``doc `generated.at` `` instead of `doc timestamp`. A
  doc stamped with `timestamp` keeps the previous wording byte-for-byte, and
  every `STALE` message still begins with `STALE:`.
- `generated-shape` warns when a well-shaped `generated.by` still carries the
  `init --spec v0.2|v0.3` scaffold placeholder id (`human:<id>`, `process:<id>`,
  and under v0.3 any `<scheme>:<id>`), asking for the real id. A filled-in id
  such as `human:alice` gets nothing, a value never gets both this and the shape
  warning, and the v0.1 scaffold (no `generated` block) is unchanged.

## [0.30.2] - 2026-12-18

### Fixed

- `restamp --log-entry` puts the entry at the top of a mixed log. When the
  first top-level bullet stands above the first `## YYYY-MM-DD` heading and
  begins with an ISO date or timestamp that is not older than that heading's
  date, the log's newest entries are that flat list, so the entry now goes
  above that bullet (in that flat list's spacing) instead of under the date
  heading below all of them. A bullet above the first heading that does not
  begin with a date (a note or a legend), a flat bullet older than the newest
  heading, or one inside a fence or an HTML comment still leaves the entry
  under the heading, and a newest heading later than today is still a usage
  error in a mixed log too. The text report and `--json` now say where the
  entry went: `under ## <date>` only when it sits under a date heading, and
  `at the top of the list` otherwise (a purely flat log also reported the
  wrong `under ## <date>` before). `logEntry` in `--json` gains a `placement`
  field (`"heading"` or `"top"`).

## [0.30.1] - 2026-12-17

### Fixed

- `citation-drift` (with `check`/`repoint --base`) names the right reason when
  a cited source, or the doc itself at the ref, cannot be read at the base
  commit: a blob over the 16 MiB file size limit is skipped as over the named
  limit instead of "did not exist at <ref>", a path that really does not exist
  keeps that wording, and any other git failure is reported as neither.
  `restamp` also excludes the bundle's own documents from the dirty-source
  check when the bundle path or the repository root is given through a
  symlinked alias (for example `/tmp` against `/private/tmp`), as it already
  did for the real paths. `sources-fresh` and `sources-fresh-future` now cut
  the doc's own path relative to the repository root in its real location too,
  so the `FUTURE-DATED` and `re-stamp moved backwards` verdicts no longer
  silently vanish when the bundle path or `--repo-root` names the location
  through such an alias, and the two commands share one root-resolution helper.

## [0.30.0] - 2026-12-16

### Security

- Every read of a repository-controlled file (bundle documents, citation
  targets, prose-reference targets, the files `citation-drift` compares) goes
  through one bounded reader with a 16 MiB limit, the cap on a blob read through
  `git show`. A multi-GiB file no longer fills the heap, and an oversized file is
  never read as clean. A bundle document over the limit is one `doc-too-large`
  error finding that names the file, its size and the limit, instead of ending
  `check` with exit 2; no rule judges its content. A cited file over the limit
  is recorded by the rules that read targets (`citations-resolve`,
  `prose-line-references`, `citation-drift`), none of which reports it itself,
  and the new last rule `target-too-large` reports one error per file and
  document that cites it in the working tree, under the path as cited. `--rule`
  and `--min-severity` never filter out either finding, and both exit 1 with and
  without `--strict`. A bundle that cites a file over 16 MiB could pass before
  and now fails. `repoint` lists an oversized cited file, changes none of
  its citations and exits 1. When the oversized document
  is the bundle-root `index.md` and `--spec` is not given, the spec version is
  unknown: `check` runs only `doc-too-large` and exits 1, `repoint` and `restamp`
  change nothing and exit 1, and `docs-for` says so and leaves dot-path docs out.
  `docs-for`, `repoint` and `restamp` list an oversized doc and never write it;
  `repoint` and `restamp` exit 1 on one (`repoint` ignores an oversized
  `index.md`, and an oversized `log.md` unless `--include-log`, at any depth).

### Fixed

- `templates/okf-staleness.yml`: the job summary now lists every extension
  `citations-resolve` recognises (it named only the first ten), and the comment
  at `BUNDLE_PATH` says that the `knowledge` entry of
  `.ai/workflow/manifest.json` exists only in repositories set up with
  orchestrator-workflow and that other repositories choose the bundle
  directory, by convention `docs/okf`. Consumers copy the template again to
  pick both up. The README's module list now names `bounded-walk.ts` and
  `spec-version.ts`.

## [0.29.0] - 2026-12-15

### Security

- `docs-for` no longer follows a symlink out of the repository. It decided
  whether a `sources` or `applies_to` entry is a directory with `statSync`,
  which follows any link, so an entry reaching outside through a link (or
  through a linked parent directory) was examined on disk and could match
  given paths as a directory. The entry is now looked up with the bounded walk
  `check` uses, so nothing behind a link that leaves the repository is looked
  at; such an entry matches only by exact equality. Links that stay inside the
  repository, and repositories given through an alias, match as before. One
  exception, the same as for `sources-shape`: an absolute symlink to a
  directory inside the repository whose target is spelled through an alias of
  the repository root (`/tmp/repo/src` for `/private/tmp/repo/src`) counts as
  leaving and is no longer a directory here.
- `templates/okf-staleness.yml` no longer echoes finding text raw into the job
  summary and the workflow-command annotations. It runs on pull requests and
  decoded `file`, `message` and `ruleId` with `jq -r`, so a markdown file whose
  name held a line feed and a code fence could end the summary's code fence and
  place free Markdown in the job summary, and a name holding a line break or a
  `%0A` could start a second `::error` or `::warning` command. The jq program
  now replaces control characters (C0 including LF and CR, DEL, U+0080 to U+009F, the bidi
  controls, U+2028 and U+2029) with a visible `\xNN` or `\uNNNN` escape,
  replaces every run of three or more backticks with `\x60` escapes, and
  encodes `%` as `%25` in annotation text. Findings without such characters
  render as before. Only `bash` and `jq` are used. A repository that copied the
  template must copy it again (the pin does not change).

## [0.28.0] - 2026-12-14

### Security

- `citations-resolve`, `prose-line-references`, `frontmatter-refs-resolve`,
  `sources-shape` and `sources-fresh` no longer follow a symlink out of the
  repository. They looked a path up with a plain `statSync`, `existsSync` or
  `readFileSync`, which follows a link anywhere, so a doc could aim a citation,
  a prose file mention, a `derived_from` entry or a `sources` entry at a link
  to a file outside the repository and make the scan open it. They now share
  the walk `links-resolve` already used (moved into `src/bounded-walk.ts`):
  the path is read one part at a time from the repository root, each symlink
  is read with `readlink` and followed only while it stays inside, and nothing
  outside is looked up. Such a target is a warning in the wording of
  `links-resolve` (`... leaves the repository, not checked`; a new
  `target-outside-repository` finding for `citations-resolve`, `unresolvable`
  for `prose-line-references`) and never an error; a `sources-fresh` source
  that leaves the repository is skipped, as a missing one is, because
  `sources-shape` reports it. A symlink that stays inside the repository is
  followed and gives the findings a plain file gets. For
  `frontmatter-refs-resolve` the bound is the repository (the bundle when no
  repo root is known, the companion dir for an alias ref whose companion lies
  outside the repository or when no repo root is known), so a symlink in a
  bundle or in a companion dir that points at another file in the same
  repository is still followed. A bundle path or `--repo-root` spelled through
  an alias of the repository (`/tmp` for `/private/tmp` on macOS, a symlinked
  checkout) is matched to the repository by its physical ancestors, so the
  same bound holds for it. One exception to "a symlink that stays inside is
  followed": an absolute symlink target spelled through such an alias is not
  followed, because it cannot be judged without looking the alias up on disk,
  so it counts as leaving the repository (`links-resolve` already treated it
  this way).

### Fixed

- `test-range-start-not-head` for a Go test file now names the subtest form the
  grammar accepts, `<ident>.Run(..., func(`, instead of only `t.Run(`. The
  JavaScript, TypeScript and PHP messages are unchanged.
- `sources-fresh` no longer judges a doc against a day its date-only stamp
  never named. `Date.parse` does not reject a date that does not exist in its
  month, it rolls it forward into the next one, so a `timestamp` of
  `2026-02-30` read as 2026-03-02 and every comparison used that invented
  instant: a source committed on 2026-03-01 read as older than the stamp the
  doc carried, so the doc looked fresh, while one committed on 2026-03-05 made
  it STALE against a stamp two days newer than the one written. Every reader
  of the effective stamp now resolves a DATE-only value through the UTC-day
  round trip `sources-fresh-future` already used under v0.3 (`stampValueToMs`
  in `src/util.ts`), so a stamp that looks like a date and names no calendar
  day (`2026-02-30`, `2026-04-31`, a February 29 in a non-leap year) is
  reported by the existing `staleness not assessable: no valid timestamp`
  notice, never as a verdict. The round trip is not v0.3-only, so this holds
  for every bundle version: a v0.1 or v0.2 bundle carrying such a value in its
  `timestamp` gets the notice through that key, and so does one carrying it in
  `generated.at` (where `generated-shape` separately reports the value as
  naming no instant under v0.3, and the missing UTC designator under v0.2).
  `sources-fresh-future` stops emitting its designator-less skip notice for
  such a value -- it is not a timezone ambiguity, it names no instant --
  leaving `sources-fresh`'s single notice for it. Date-only stamps of real
  calendar days, and full date-times of every spelling, resolve to exactly the
  instants they always did.

## [0.27.0] - 2026-12-13

### Changed

- `reserved-files-bare` implements the first deliberate OKF v0.3
  deviation: under v0.3 the bundle-root `index.md` may carry any
  frontmatter key except the keys the OKF v0.3 spec defines for concept
  documents. `okf_version`, `title`, `description`, `license` and any
  other key are accepted, because section 2 (with section 4.1) defines
  an extension key as any key the spec does not define (the
  `x-<producer>-<name>` spelling is only its naming convention), so a
  plain `owner` is as welcome as an `x-` key. The concept-document keys (`type`, `resource`, `tags`,
  `sources`, `generated`, `verified`, `status`, `superseded_by`,
  `stale_after`, `runtime`, `parameters`, `computation`, `executor`,
  `attester`) stay an error on the bundle-root `index.md`, and the
  finding names the offending keys. A bundle-root block carrying an
  unrecognized `okf_version` now gets the "not a recognized OKF spec
  version" hint whatever else the block carries, not only when the
  version key stands alone. A non-root `index.md` and `log.md` are
  unchanged under v0.3, and v0.1 and v0.2 are unchanged (both baseline
  snapshots pass untouched); the v0.3 parity test now pins, as an
  explicit list, exactly this documented deviation and still requires
  every other finding of a v0.3 bundle to match the same bundle declared
  as v0.2.

- `frontmatter-required` implements the OKF v0.3 non-concept relaxation
  (section 3.2, conformance 11.1): under v0.3 a `.md` file with no
  frontmatter block, or with a `type` that is absent or blank, is not a
  concept, so that finding drops from error to warning and its message
  names "not a concept". An unparseable frontmatter block stays an error
  under every version: a malformed block is not an absent one. v0.1 and
  v0.2 are unchanged (both baseline snapshots pass untouched). `check`
  additionally excludes, under v0.3 only, every doc whose bundle-relative
  path has a segment starting with `.` (a dot file like `.foo.md`, or any
  file under a dot directory like `.hidden/x.md`) from every rule,
  because v0.3 keeps dot paths out of the bundle; the exclusion runs
  after the `--spec` override, so `--spec v0.3` on a detected-v0.2
  bundle ignores dot paths and `--spec v0.1` or `--spec v0.2` on a
  detected-v0.3 bundle checks them again. The `loadBundle` walk stays
  version-blind (v0.1 and v0.2 keep their dot-path findings, and
  symlinks stay skipped in every version). `docs-for`, `restamp` and
  `repoint` drop dot paths under the detected v0.3 too (they have no
  `--spec`), so `restamp` never re-stamps a doc `check` does not report;
  as a consequence, under v0.3 an uncommitted dot file inside a
  directory source counts as a dirty source for `restamp`, because
  `restamp` no longer writes dot docs.

- `generated-shape` and `sources-fresh-future` implement the OKF v0.3
  timestamp and actor relaxations. Under v0.3 `generated.at` may be a date
  (`YYYY-MM-DD`, quoted or native YAML, section 5): it names the start of
  that UTC day, is accepted by `generated-shape` instead of reported as the
  designator-less error, and `sources-fresh-future` compares the EFFECTIVE
  stamp (`generated.at` when present, else the v0.1 `timestamp`, so a
  date-only `timestamp` is compared too) against the doc's own last commit
  as that day start (a date after the commit day is
  FUTURE-DATED, the commit day's own date is not). A
  date-only value that is no real calendar day (`2026-02-30`) names no
  instant: `generated-shape` gives it the same warning as an unparseable
  `at` and `sources-fresh-future` does not compare it, because
  `dayStartUtcMs` round-trips the parsed day back to the input instead of
  accepting the day roll-over `Date.parse` would apply (February 30 as
  March 2). A
  designator-less date-time stays the v0.2 error under v0.3, and an `at`
  naming no instant stays the same warning. Also under v0.3, `generated.by`
  admits any `<scheme>:<id>` actor (section 7), so `team:x` is as valid as
  `human:` or `process:`, and `<producer>/<version>` stays valid; a value
  that is neither a `<scheme>:<id>` nor a `<producer>/<version>` with both
  sides non-empty (`foo`, `human:`, `x/`) warns as before, with the v0.3 message
  naming the two v0.3 shapes. v0.1 and v0.2 are unchanged (both baseline
  snapshots pass untouched, and v0.2 still reports the date-only stamp as
  the designator-less error, still warns for `team:x`, and still skips the
  date-only value in `sources-fresh-future` silently); the v0.3 parity test
  adds this changed v0.3 warning message to its list of documented
  deviations.

## [0.26.0] - 2026-12-13

### Added

- OKF v0.3 is recognized as a third spec version. A bundle whose root
  `index.md` declares `okf_version: "0.3"` (or the number form `0.3`) is
  detected as v0.3 instead of being reported as an unrecognized version
  and checked as v0.1, `check --spec v0.3` is accepted, and
  `init --spec v0.3` scaffolds a bundle that declares `okf_version: "0.3"`
  and checks clean. For now v0.3 is checked by exactly the v0.2 rules (a
  v0.3 bundle's findings equal those of the same bundle declared as v0.2):
  every rule gated on v0.2 (`generated-shape`, `footnotes-resolve`, the
  footnote line check in `citations-resolve`, the `log.md` error severity
  in `reserved-files-structure`, the root `okf_version` block in
  `reserved-files-bare`, and the designator-less skip notice in
  `sources-fresh-future`) now applies from v0.2 onward. The v0.3
  relaxations are not implemented yet. The default stays v0.1, and v0.1
  and v0.2 findings are unchanged (pinned by a new v0.2 baseline
  snapshot next to the v0.1 one). A value other than `0.1`, `0.2` and
  `0.3` is still reported by `reserved-files-bare` as unrecognized,
  now listing `0.3` among the supported versions, and an invalid
  `--spec` value is still a usage error (exit 2) whose message now lists
  `v0.3`.

## [0.25.1] - 2026-12-13

### Changed

- Docs: the README and the check catalog now name the canonical
  `open-knowledge-format/open-knowledge-format` repository as the spec
  source, state that v0.1 and v0.2 are supported and v0.3 is not yet, and
  the check catalog gains an "Upstream baseline" section with the
  checked-against revisions (v0.2 baseline: open-knowledge-format
  `SPEC.md` at `ad30107c`, text of 2026-08-21, identical to the
  knowledge-catalog copy; v0.3: `SPEC.md` at `527e81af`, 2026-11-18, not
  supported). The README no longer calls okf-kit a v0.1
  checker. No behaviour change.

## [0.25.0] - 2026-12-09

### Added

- `citations-resolve` and `prose-line-references` now recognise `.php`
  and the five Drupal module-file extensions `.module`, `.install`,
  `.inc`, `.theme` and `.profile` among their citation target
  extensions, the way `.go` and `.tsx` joined them: a
  `` `path:N` ``/`` `path:N-M` `` citation into such a file is collected
  and checked like the same citation into `.ts`, a `foo.php` file mention
  binds a prose line reference the same way, and a longer extension made
  of word characters is refused rather than truncated: `foo.phpt` is not
  matched as `foo.php`, `foo.include` not as `foo.inc`, a Drupal
  `foo.themes` file not as `foo.theme`, and `foo.twig` stays out of scope
  as an `extension-unrecognised` notice (a dotted suffix is unchanged
  here, as it always was: `foo.php.bak` is still cut at `.php` for a
  prose mention, and `foo.php.bak:3` is a `.bak` notice for a citation).
  These extensions are closing-brace targets too (a PHP block closes on
  `}`), and `*Test.php` joined the test-file naming convention, matched
  case-sensitively so a lower-case `foo.test.php` stays an ordinary PHP
  target, held to PHP's own grammar: a `function testXxx(`-style method
  head (optional modifiers in any order, the name starting at `test`)
  closing on a line that is exactly `}` once trimmed, with the opt-in
  `test-range-straddles-block` check selecting the same grammar. A
  method of any other name is a head too when PHPUnit treats it as a test
  because it carries a `Test` attribute (`#[Test]`, optionally qualified,
  alone or in a list, on the `function` line or on a one-line attribute
  line above it) or an `@test` docblock tag (only one-line attribute
  lines, docblock lines and blank lines may sit between the marker and
  the method). The head line is the `function` line, so a range starting
  on the attribute or docblock line is still reported as drift for a
  short-form range, while a full range under `--require-anchors` may
  begin on the marker lines of its own method without a straddle.
  Not recognised, so a marker in one is not seen: a multi-line attribute
  group, an attribute line with a trailing `//` or `#` comment, a `]`
  inside a string of a same-line attribute, a one-line `/** @test */`
  before `public function` on the same line, and a docblock whose body
  lines do not start with `*`. `#[TestDox]`, `#[TestWith]`,
  `#[Depends]`, `@testdox` and comment look-alikes are not markers
  (#652).

## [0.24.0] - 2026-12-06

### Security

- Text output and stderr lines no longer print control characters from the
  scanned tree. File names, front matter values, link targets, citation text
  and error messages that carry an escape sequence, a carriage return, a line
  break, a line or paragraph separator or a bidirectional control are printed
  as `\xNN` (C0, DEL, C1) or `\uNNNN` (the rest) in the `check`, `docs-for`,
  `repoint`, `restamp` and `init` text output and in every `okf-kit:` error
  line, so a bundle can neither redraw the terminal nor forge a report line.
  `--json` output is unchanged.
- `git` is now run as `git -C <repo>` from the directory of the running node
  binary instead of from the scanned repository, so a repository that ships its
  own `git` executable is no longer picked up by the Windows lookup of the
  child's current directory. Results are unchanged.
- `links-resolve` is bounded at the repository root (the bundle directory when
  no repo root is known). A link to a file inside the repository is checked as
  before; a link that leaves it is reported as a warning (`Link leaves the
  repository, not checked`) and is no longer looked up on disk, so a link can
  no longer probe paths outside the repository. A symlink inside the
  repository is judged the same way: the target is walked one part at a time,
  each symlink is read and followed only while it stays inside the repository,
  and one that leads out of it (also through a `..` after a symlinked
  directory) is the same warning, with no lookup beyond it; a dangling symlink
  inside, or a loop of more than 40 symlinks, is the unresolved-target error.
  The bundle directory and the repo root are compared by their physical paths,
  so a symlinked spelling of either gives the same result.
- `restamp --write` and `repoint --write` no longer write a bundle doc through
  a symbolic link or a second hard-link name. Before the first write every
  target (the docs and the `log.md`) is checked, and a refusal there writes
  nothing, not even the other docs; each write then opens the existing file
  without following a link and without creating or truncating it, checks the
  opened file (regular, a single name), checks again that the name still leads
  to that very file (same device and inode, a single name) and only then empties
  and writes it, so a link swapped in after the check, even one swapped in
  before the open and removed from the bundle before the check of the opened
  file, is refused before the file it led to is truncated. A refusal or an
  operating-system error at write time names the docs already written. A
  symbolic-link `log.md` is refused up front under `restamp --log-entry` and
  `repoint --include-log`. The messages name the command; `init`'s messages are
  unchanged. A directory below the bundle that is swapped for a symbolic link
  while the command runs is not covered.

### Fixed

- Three docs now match the code and the policy they describe. The CI snippets
  in `README.md` and `docs/ci.md` pin `actions/checkout` by the same commit
  SHA the shipped `templates/okf-staleness.yml` pins it to, with the release in
  a trailing comment, instead of the floating `@v5` tag, and `docs/ci.md` says
  where to take current SHAs (as the template header does); a new test keeps
  every `uses:` line in both docs' fenced YAML a 40-character SHA equal to the
  template's pin for that action. The `footnotes-resolve` rule description and
  its check-catalog row now name the finding they had omitted: two `sources`
  entries that share an `id`, an error reported once per duplicated id.
  `docs/init.md` no longer states that `index.md` and `log.md` always carry no
  frontmatter; it names the OKF v0.2 exception, the bundle-root `index.md`
  carrying only the `okf_version` key.
- `templates/okf-staleness.yml`: the install step now writes its exact pin
  once, inside a `bash` array whose element also becomes the job env var
  `OKF_KIT_PIN`, and the assert step fails the job (`::error`, exit 1) when
  `okf-kit --version` prints nothing, prints a version other than
  `OKF_KIT_PIN`, or runs with `OKF_KIT_PIN` unset, instead of accepting any
  non-empty output. A consumer re-syncing the template gets the stricter
  assert: the job now fails when the `okf-kit` on PATH is not the version
  the template pins, and a template whose pin drifted from the release that
  ships it fails this package's own test suite.
- The README links that left the package directory (`LICENSE` and
  `CONTRIBUTING.md`, two levels up) now point at the package's own `LICENSE`
  and at the GitHub URL of `CONTRIBUTING.md`, so no relative link is dead in the
  published package; a test checks that no relative link in the README or
  `docs/` leaves the package directory or points at a missing file.

### Changed

- The README now opens by explaining what a knowledge bundle is and what goes wrong without the check, adds a real `check` and `docs-for` example, and moves the pilot reference to a Background section.

## [0.23.0] - 2026-11-25

### Security

- `templates/okf-staleness.yml` pins `actions/checkout` and `actions/setup-node`
  by commit SHA with the release in a trailing comment, instead of floating
  major tags.
- `okf-kit init` no longer creates, truncates or writes a file through a
  symbolic link. A repository or an unpacked archive can ship a link such as
  `docs -> ~/somewhere` or `docs/okf/index.md -> ~/.zshrc` (git keeps
  symlinks), and the scaffold followed it to a path outside the repository.
  `init` now walks the absolute target from the filesystem root down with
  `lstat` and refuses (exit `2`, nothing written) a symbolic link at any
  component, a dangling link and the target itself included, wherever the
  link points. No directory is trusted, and neither the working directory
  nor a `.git` entry changes the verdict, so the same link is refused from a
  subdirectory, from outside the checkout and through any spelling of the
  path. This also refuses a link of your own above the checkout when the
  target is spelled through it: pass the real path (`realpath`) instead; a
  relative target from a checkout you entered through a link is unaffected.
  The one exception is a link that is a direct entry of `/` on macOS and
  Linux (`/tmp`, `/var`), which is followed when it leads to an existing
  directory; nothing is exempt on Windows. A component that is not a
  directory, or that cannot be examined, is refused. Each of the eight
  scaffold files must be missing or a regular file with a single hard link
  (a link, directory, FIFO, socket, or a file with more hard links is
  refused), and all eight are checked before any is written. Missing
  directories are created one level at a time and files are opened with
  `O_NOFOLLOW` (`O_EXCL` without `--force`), so a link planted at a scaffold
  name after the check fails the open. Not covered: a link swapped into a
  parent directory, or a hard link created, between the check and the write
  (Node has no `openat`); on Windows only the `lstat` checks apply. Direct
  entries of `/` are trusted, so do not run `init` on content unpacked into
  the filesystem root. Scaffold bytes are unchanged. See
  [Scaffold a bundle](docs/init.md#symbolic-links-are-refused).

### Added

- `okf-kit restamp <bundleDir>`: sets the stamp of every doc `check`
  reports `STALE` to the current UTC time, replacing the hand-written loop
  over `check --json`. The stale set is the `sources-fresh` rule's own
  verdict. It is a dry run unless `--write` is given, writes
  `generated.at` for a doc that has one and `timestamp` otherwise (quoting,
  comments and line endings kept), and never writes a stamp equal to or
  earlier than the one it replaces (a previous stamp further in the future
  than the `sources-fresh-future` allowance is listed for manual
  handling). It refuses, writing nothing and exiting `1`, while any
  `sources` entry of a doc it would stamp has uncommitted changes or git
  cannot report the work tree state, because a stamp has to follow the
  source commit; run it after committing the source changes, then commit
  the docs. `--log-entry <text>` adds one `- <stamp>, <text>` entry to the
  bundle-root `log.md`, first under today's `## YYYY-MM-DD` heading
  (created above the newest one when that is older), above the first bullet
  of a flat log, or appended to a log with neither. The stamp is never
  earlier than the latest commit of the doc's sources (a source commit dated
  after the clock sets it; one past the allowance lists the doc as manual),
  `--future-skew-minutes <n>` sets the allowance as for `check`, and a
  directory source that contains the bundle does not count the bundle's own
  docs and log as uncommitted.
- `okf-kit repoint --include-log`: also re-points the citations of
  `log.md` (any depth) that the drift analysis judges moved. A citation
  written as one side of an `old -> new` pair is narration and is left as
  written, both sides together. The detected forms: an arrow (`->`, `-->`,
  `=>`, `==>`, `→`, `⇒`, `⟶`) outside backticks directly before or after a
  citation; an arrow between a citation and the next one in the same entry
  (one line, or across a line break with no blank line, bullet or heading
  between); and `from <citation> to <citation>`. Other wordings are judged
  like any citation. Without the flag `log.md` stays untouched, as before.

### Changed

- `citations-resolve` now recognises two more Go test-block shapes as
  heads for a `_test.go` target's block-boundary check (`test-range-*`) and
  the opt-in `test-range-straddles-block`: a testify suite method
  (`func (r *T) TestXxx(`) and an `<ident>.Run(..., func(` subtest at any
  indent. The closing line is paired to the head kind, so a subtest block
  ends on `})` and a function or suite-method block ends on `}`; a
  mismatched pair keeps the `test-range-end-not-closing` notice. The `(`
  must follow `Run` exactly and a `func` literal must open on the same line,
  so an `x.Runner(` call and a callback-less `cmd.Run()` or
  `suite.Run(t, new(S))` call are not heads, and a look-alike is not a head
  unless the line starts with it, so a `t.Run` inside a string or comment
  never is; a generic receiver (`func (s *S[T]) TestX(`) and an unnamed
  receiver are not recognised. In the straddle check the `func` head
  alternative counts at column 0 only, exactly as in the boundary check, and
  two sibling subtests at the same indent inside one range straddle, while a
  subtest nested deeper than the range's start does not.

## [0.22.0] - 2026-11-17

### Added

- `citations-resolve` and `prose-line-references` now recognise `.tsx`
  among their citation target extensions, the same way `.go` joined them:
  a `` `path:N` ``/`` `path:N-M` `` citation into a `.tsx` file is
  collected and checked like the same citation into `.ts`, a `foo.tsx`
  file mention binds a prose line reference the same way, and `foo.tsx2`
  is still not matched as `foo.tsx`. `.tsx` is also a closing-brace
  target, and the closing-only grammar now covers the JSX shapes a cited
  line can land on: a start line that is only `/>`, a `</div>`-style
  named closer, `</>`, or `)}` is flagged `closing-brace-start-line`
  exactly like a lone `}`, and the same tokens are closing boilerplate
  for the opt-in `anchor-not-on-last-line` check exactly like `}`.
  `TEST_FILE_RE` grew to match `.test.tsx`/`.spec.tsx` and Go's `_test.go`
  naming convention, so the short-form test-range boundary check applies
  to those targets too, each held to its own file kind's grammar: Go test
  files to a `func TestXxx(`/`Benchmark`/`Fuzz`/`Example` head line and a
  closing line that is exactly `}` once trimmed (instead of the JS/TS
  `describe(`/`it(` head and `});` close), and the opt-in
  `test-range-straddles-block` check selects the same grammar by file kind.

### Fixed

- Three citation shapes `citations-resolve` used to skip in silence now
  report the `extension-unrecognised` `notice` (same code as the
  directory-qualified one -- every one of these spans is the same fact, a
  backticked citation whose extension this rule does not check -- so
  triage stays a single grep): a directory-less citation in RANGE form
  (`` `install.sh:561-618` ``) or ANCHORED form, the same shapes with a
  malformed `#anchor` (an unterminated quote or a trailing bare `#`,
  mirroring `anchor-malformed`'s posture for recognised extensions), and
  a continuation (`` `:20` ``, `` -`30` ``, `` (`40`) ``) written after an
  unrecognised citation, which used to be silently checked against
  whatever recognised file was cited before it and now, like a
  continuation after any citation this rule refused, resolves against
  nothing. The bare directory-less single number (`` `foo.sh:12` ``)
  stays silent, because it is the `host:port` shape; a directory-less
  RANGE whose extension is one of the original seven generic TLDs or the
  reserved `.internal` pseudo-TLD   stays silent unanchored too, so
  `` `example.com:80-90` `` does not fire, while `install.sh` keeps
  firing -- two-letter extensions are deliberately outside the silent
  list because `.sh`, this feature's motivating example, is also a
  country code. These two notice-silent shapes also reset the
  continuation chain like the noticed ones do, so a continuation after
  `` `foo.sh:12` `` or `` `example.com:80-90` `` resolves against nothing
  either. See [Citation resolution](docs/citations.md).

### Changed

- The `templates/okf-staleness.yml` job now sets `timeout-minutes: 10`, so a
  hung install or check cannot hold a runner for the six-hour default. A repo
  that copied the template picks this up when it re-syncs from the release
  that ships it.
- The CLI description, the package description and both READMEs now say the
  tool validates OKF v0.1 and v0.2 bundles; `--spec` already accepted both.

## [0.21.0] - 2026-11-12

### Added

- `citations-resolve` and `prose-line-references` now recognise `.go` among
  their citation target extensions: a `` `path:N` ``/`` `path:N-M` ``
  citation into a `.go` file is collected and checked like the same
  citation into `.ts` or `.json`, and a `foo.go` file mention binds a
  prose line reference the same way, while `foo.gox` is still not matched
  as `foo.go`. Before, nothing was ever checked against `.go` files: a
  bundle in a Go repo carried 129 citations into `.go` files and a
  `check --require-anchors` run stayed silent even for a citation past the
  last line of an existing file. The recognised set is now `.ts`, `.js`,
  `.mjs`, `.md`, `.yml`, `.yaml`, `.json`, `.prisma`, `.go`, the same set
  both rules use (two regexes kept in step); `.go` is also a closing-brace
  target (Go blocks end in `}`), so a citation starting on a lone `}` is
  flagged `closing-brace-start-line` like in a `.ts` file.

### Changed

- A backtick-delimited `` `path.ext:N` ``/`` `path.ext:N-M` `` citation
  whose extension is not recognised now reports an `extension-unrecognised`
  `notice` naming the extension and saying the citation is not checked, so
  a language this rule does not cover yet cannot read as a clean pass. It
  fires only when the whole span between one pair of backticks is such a
  citation, only for a directory-qualified relative path (which is what
  keeps `host:port` from firing), and only for an extension of 1-10
  letters/digits with at least one letter; the optional `#anchor` of the
  anchored (recommended) citation form is accepted before the closing
  backtick, so `` `src/lib.rs:1#"main"` `` fires exactly like the bare
  `` `src/lib.rs:1` ``; bare prose, a URL with a port,
  and a digits-only extension fire nothing. A notice was chosen over a
  configurable extension list because okf-kit has no bundle-level config
  file today and a notice is advisory, never counted toward `--strict`, so
  it surfaces the gap without changing any bundle's exit status. See
  [Citation resolution](docs/citations.md).

## [0.20.0] - 2026-11-01

### Added

- `check --base <ref>` and `okf-kit repoint <bundleDir> --base <ref>`: line
  citations that a source edit moved onto other, non-empty lines are now
  detected and can be re-pointed mechanically. `citations-resolve` only flags
  a drifted citation through structural symptoms (blank line, lone closing
  brace, range past the end of the file); with a base ref the check compares
  the text a citation named at the ref with the text at its current lines.
  The new opt-in `citation-drift` rule (off without `--base`, so existing
  output is unchanged) reports `citation-moved` (the cited text moved; the
  message names the new lines) and `citation-content-changed` (an edit touched
  the cited lines themselves) for primary, continuation, extension and
  short-form citations. `repoint` maps each citation through the hunks of
  `git diff -U0 <ref>`, verifies the text at the shifted lines, and rewrites
  only the digits; it prints the plan as a dry run by default, rewrites with
  `--write`, refuses (lists, exit 1) a citation inside a changed hunk, and
  never re-stamps a doc or writes a `log.md` entry. A citation the doc did not
  already carry at the ref (written or re-pointed since) is not judged, so a
  second run is a no-op; a citation paired with the ref only by file and
  numbers (its sentence was reworded) is reported, never rewritten, since it
  may have been fixed by hand. `--repo-root` may be a subdirectory of the git
  top level. Anchor citations (`path:#heading`), footnote line
  numbers and reserved docs are out of scope; a renamed cited file is followed
  only for a citation that still resolves. See
  [Drift since a git ref](docs/citations.md#drift-since-a-git-ref---base) and
  [Re-pointing citations](docs/repoint.md) (task 51b19593).

## [0.19.2] - 2026-10-25

### Fixed

- `citations-resolve` step 5 ("the nearest earlier citation in the same doc")
  is per entry in `log.md`. `log.md` grows by appending at the TOP, so one
  backticked full path in a new entry (e.g. `src/cli/apply/generate-settings.ts`)
  sat earlier in the doc than every older entry and silently re-resolved 13
  old bare-basename citations (`generate-settings.ts:NNN`) against it (observed
  in the dogfood bundle: warnings 45 -> 58 on a single log entry). For `log.md`
  only, the scan now starts at the entry containing the citation: the nearest
  preceding top-level list item (`- ` at column 0) or heading line (`#` at
  column 0), whichever is nearer. A same-entry full path still resolves
  through step 5; a bare citation without one falls through to the repo-wide
  step 6 search as before. Continuation citations (`` `:N` ``, `` -`M` ``,
  `` (`N`) ``) are scoped per entry the same way: a bare continuation tail in
  an older entry no longer chains to a full path in a newer entry above it
  (it used to be checked against that path, so adding the newer entry could
  mint a `range-exceeds-file` warning in the older entry), and a
  continuation with no same-entry citation to chain to is skipped like one
  at the very start of a doc. Every other doc keeps the whole-doc scan and
  the document-wide continuation chain (task
  41b604f0). See [Citations](docs/citations.md).

## [0.19.1] - 2026-10-18

- `citations-resolve` now recognises `.prisma` among its citation target
  extensions: a `` `path:N` ``/`` `path:N-M` `` citation into a `.prisma` file
  is collected and checked like the same citation into `.ts` or `.json`, where
  before a `.prisma` path was never treated as a citation at all, so e.g.
  `schema.prisma:999` past the last line passed the check in silence. The
  recognised set is `.ts`, `.js`, `.mjs`, `.md`, `.yml`, `.yaml`, `.json`,
  `.prisma`, the same set `prose-line-references` uses for its file-mention
  matching (two regexes kept in step); `.prisma` is also a closing-brace
  target (its blocks end in `}`), so a citation starting on a lone `}` is
  flagged `closing-brace-start-line` like in a `.ts` file. See
  [Check catalog](docs/check-catalog.md#rules).

- An unrecognized `okf_version` on the bundle-root `index.md` now names itself.
  Such a value resolved to v0.1 in silence before, leaving the author with the
  generic `reserved-files-bare` error "must not carry a frontmatter block" as
  the only hint; the finding now quotes the value the doc declares and lists
  the supported versions (`0.1`, `0.2`). Version detection itself is unchanged
  (the value still resolves to v0.1, so no bundle's rules move), and a
  recognized value keeps the generic error, since under v0.1 no reserved file
  may carry a block at all, version block included. The comparison reads the
  frontmatter's own spelling, so the YAML number `0.20`, which YAML resolves to
  `0.2`, is no longer accepted as the `0.2` number form; a trailing comment
  (`0.2 # current spec`) is still `0.2`, and the quoted-string form
  (`okf_version: "0.2"`) is unchanged. See
  [Check catalog](docs/check-catalog.md#spec-version---spec).

- Under OKF spec v0.2, `generated-shape` now checks the `generated` key itself
  and not only the `by` and `at` it could read: a `generated` that is not a
  mapping (a scalar stamp, a native YAML date, a list, an empty value) is one
  warning naming what was found, and a mapping is reported once per missing
  key (`by`, `at`),
  because such a doc carries the key while the freshness rules read no stamp at
  all. Severity is `warning` (the doc stays checkable, and a `check --strict`
  run is the switch that fails on it). Under v0.1 the key is not that version's
  own, so every one of these shapes keeps passing exactly as before. See
  [Check catalog](docs/check-catalog.md#rules).

- The staleness docs now state that a comment-only edit to a cited source (a
  comment, whitespace or formatting change) still makes the doc stale and needs
  the usual re-verify-and-re-stamp, and recommend the merge order: land the pull
  request that changes the cited files before the one that re-stamps the bundle,
  or re-stamp in the same pull request, so the bundle pull request is not stale
  on arrival. Docs only; no behaviour change. See
  [Comment-only source edits](docs/staleness.md#comment-only-source-edits).

### Fixed

- `citations-resolve` now maps fenced code blocks with the CommonMark fence
  rules (one scanner now backs both the target-side heading search and the
  Markdown range-boundary check). An info string containing a space (for
  example an opener reading "three backticks then `js title`") now opens a
  fence, where before such a line was not recognised as a delimiter at all and
  its own closing marker silently flipped the fence state of the whole rest of
  the file. A fence now closes only on a line that uses the same fence character
  as the opener, has at least as many of them, and carries nothing but trailing
  spaces: a shorter backtick run or a tilde line inside a backtick block, or a
  same-length marker carrying an info string, is content rather than a closer.
  These are the rules `reserved-files-structure` already applied; no code is
  shared, the two scanners agree on the fence character, length and info-string
  rules, and they differ on indentation: `reserved-files-structure` caps the
  indent at 0-3 spaces, while `citations-resolve` trims each line before
  matching fences and so ignores leading indentation (unchanged behavior).
  See [Citation drift checks](docs/citations.md).

- A body footnote is scanned with fenced code blocks and HTML comments tracked
  in one pass. An `<!--` written inside an inline code span no longer opens a
  comment that swallows the following prose (and the `[^id]` references in it)
  up to a later `-->`, and `<!-->` and `<!--->` are now complete empty
  comments. A `<!--` opens a comment only when a `-->` outside fenced code
  follows it, as before: an unclosed `<!--` in prose, inline or at line start,
  is plain text and hides nothing, and so is a `<!--` whose only later `-->`
  sits inside a fenced block. A comment that fills its own line (at most three
  spaces before the `<!--`, nothing after the `-->`) ends an inline code span
  left open by an unpaired backtick, as an HTML block interrupts the
  paragraph. A fence marker inside an open comment no longer
  opens a fence. A comment counts as open only once a `-->` outside fenced
  code licenses it, so a fence marker inside a comment whose block (read
  without regard to comments) holds every later `-->` still opens a fence, as
  before. See [Footnote citations](docs/citations.md#footnote-citations-okf-v02).

- Under OKF v0.2, `generated-shape` now also warns when `generated.at` is
  present but names no instant (a null value, a blank string, or a string that
  is not a parseable date-time, that is, one `Date.parse` does not accept),
  reporting it as a missing stamp in the same
  style as an absent `at` rather than passing it in silence. Previously only an
  absent `at` warned, a null or blank `at` passed clean, and a non-date string
  drew only the missing-offset error. An `at` that really is a date-time but
  omits its UTC designator keeps that error, and a valid date-time stays clean.
  See [Check catalog](docs/check-catalog.md#rules).

## [0.19.0] - 2026-10-14

- OKF v0.2 support, step 2 (`sources` mappings and footnote citations, so a
  v0.1 bundle can migrate without losing `sources-fresh`, `docs-for` or
  citation drift checks). A `sources` list may now mix v0.1 path strings
  and v0.2 mappings (`resource` required; optional `id`; `title`, `author`,
  `usage_count`, `last_modified` are accepted and unread), under either
  spec version. A mapping `resource` that is not a `scheme://` URL is a
  repo-relative path resolved per `--repo-root` exactly like a string
  entry, with the same containment, existence, staleness and `docs-for`
  behavior; a URL `resource` is skipped for all of them and never fetched.
  A mapping without a non-empty `resource` is one `sources-shape` error per
  mapping (the doc's other entries are still checked and assessed); an `id`
  that is not a non-empty string or number is an error too. The list-level
  error keeps its exact v0.1 text unless the list contains a mapping. The
  shared reader is `analyzeSources` in `src/util.ts`; `getValidSources`
  keeps its `string[]` shape and now returns the path entries of both
  forms, so `sources-fresh`, `docs-for`, `citations-resolve` and
  `prose-line-references` need no change for string lists. New rule
  `footnotes-resolve` (spec v0.2 only): every body `[^id]` must resolve to a
  `sources` entry with that `id` (error, once per id) and every `sources`
  `id` must be referenced (warning). A definition line `[^id]: ...`, fenced
  and inline code and a backslash-escaped `[^id]` are not references; a
  definition alone does not count as referencing its entry; ids are
  case-sensitive. Line-precise code citations in v0.2 are written as a
  footnote whose `sources` entry names the file and whose definition text
  carries the lines in backticks (`` `L42-57` ``); under v0.2
  `citations-resolve` checks them like an inline `path:N-M` citation, so
  drift detection survives migration (inline `path:N-M` with `#anchor`
  stays an okf-kit extension). A bundle on v0.1 checks exactly as before
  under the rules this step changed (the full findings snapshot is
  unchanged for every rule that existed when it landed; the newer
  `reserved-files-structure` adds v0.1 warnings on top of it). See
  [Check catalog](docs/check-catalog.md#sources-entries-strings-and-v02-mappings)
  and [Citation resolution](docs/citations.md#footnote-citations-okf-v02).

- New rule `reserved-files-structure`: the body structure of the reserved
  files, on top of `reserved-files-bare` (which only checks their frontmatter).
  `log.md` entries must group under level-2 `## YYYY-MM-DD` headings (a real
  calendar date, nothing after it), strictly newest first: one finding per
  non-date level-2 heading, per date heading at the wrong level, and per date
  heading that is not strictly older than the one before it, plus one file-level
  finding when a non-empty `log.md` has no date heading at all; fenced code
  blocks never contribute a heading. `index.md` should be headings plus
  `- [Title](url) - description` entries, so a free-prose paragraph is one
  warning per paragraph (a list item that begins with a link is an entry, its
  optional description and separator unchecked, nested link items and wrapped
  descriptions allowed, an optional `#` title, fences and HTML comments
  exempt). A `log.md` violation is an error under OKF v0.2 and a warning under
  v0.1 (the existing corpus predates the log format); the `index.md` warning is
  a warning under both. Each finding names the file and line. A `check
  --strict` run treats the new v0.1 warnings as failures, since `--strict`
  exits non-zero on any warning. `init` now
  scaffolds a conformant `log.md` (first entry under a date heading) and
  `index.md` (placeholder intro in an HTML comment) so a fresh bundle checks
  clean; the v0.1 scaffold content snapshot is refreshed to match. See
  [Check catalog](docs/check-catalog.md#reserved-file-bodies-reserved-files-structure).

- OKF v0.2 support, step 1 (spec version + the `generated: { by, at }`
  stamp; v0.2 `sources` mappings and citations are later steps). `check`
  now resolves the spec version a bundle is checked against from the
  bundle-root `index.md` frontmatter `okf_version` key (both the quoted-
  string and the YAML number form of `0.1`/`0.2` are accepted; absent key,
  absent frontmatter or an unrecognized value mean `v0.1`, byte-identical
  to before), and `check --spec v0.1|v0.2` overrides that detection in
  either direction (any other value is a usage error, exit 2). The
  resolved version is exposed to rules as `ctx.specVersion`. A
  bundle-root `index.md` whose frontmatter carries exactly the one
  `okf_version` key is now clean under `reserved-files-bare` under v0.2;
  every other reserved-file block stays an error, including any other key
  next to it and the key on a non-root `index.md` or `log.md`.
  `sources-fresh` and `sources-fresh-future` now read the doc's EFFECTIVE
  stamp, `generated.at` when present and `timestamp` otherwise, through
  one shared resolution in `src/util.ts` (`getTimestampEpoch`,
  `getTimestampEpochMs`, `getRawTimestampString`, `getTimestampIdentity`),
  so the re-stamp check's historical-blob side sees the same stamp as the
  current-file side: a re-stamp that migrates a stamp between the two
  keys is judged by instant (forward move rescues, backwards move gets the
  `re-stamp moved backwards` warning, same-instant rewrite gets the
  same-instant notice, because the stamp identity carries its key). New
  rule `generated-shape`: `generated.by` must match `<producer>/<version>`,
  `human:<id>` or `process:<id>` (warning); under v0.2 a `generated.at`
  without an explicit UTC designator or numeric offset is an error (and
  `sources-fresh-future`'s designator-less skip notice is suppressed for
  it, so the error is the only finding for that value); a `generated.at`
  and `timestamp` naming different instants is reported once as a warning
  (`generated.at` is what the freshness rules read; equal instants are a
  redundant mid-migration state, not a finding). `init --spec v0.1|v0.2`
  scaffolds for the chosen version: v0.2 writes `okf_version: "0.2"` in
  the bundle-root `index.md` and `generated: {by, at}` instead of
  `timestamp` in the template docs; the default `v0.1` scaffold is
  unchanged except for the reserved-file bodies (see
  `reserved-files-structure`; pinned by a content snapshot). A bundle with
  no `okf_version` key checks exactly as before (pinned by a full findings
  snapshot over every pre-existing fixture, `test/v01-baseline.test.ts`).
  See [Check catalog](docs/check-catalog.md#spec-version---spec) and
  [Staleness](docs/staleness.md) for the rule text.

- `check --rule <ids>` and `check --min-severity <level>` report only the
  selected rule ids and/or findings at or above a severity, in text and
  JSON output (JSON `summary` included); the exit status counts only the
  reported findings. An unknown rule id, an empty `--rule` value or an
  invalid level is a usage error (exit 2) (task 74896a5f).

- Help and runtime text only: the `citations-resolve` rule description and the
  `okf-staleness.yml` job summary now name the recognised target extensions
  (`.ts`, `.js`, `.mjs`, `.md`, `.yml`, `.yaml`, `.json`), the `no-absolute-links`
  description says only `.md` link targets are checked, and the
  `--require-anchors-allow` help says the exemption also covers
  `anchor-required-continuation` through the governing citation's path
  (tracker task 4134b1e6).

## [0.18.0] - 2026-10-12

### Added

- `frontmatter-refs-resolve` rule: frontmatter `lessons[].runbook` and `derived_from[]`, when present, must resolve to an existing `.md` file, relative to the doc inside the bundle or as `<alias>:<path>` into a companion bundle. Containment is enforced for both forms. URL-shaped values and absolute unprefixed paths are errors. URL schemes are matched case-insensitively, and `http`, `https`, `file` and `mailto` are reserved: `--companion` rejects them as an alias.
- `check --companion <alias>=<dir>` (repeatable) declares a companion bundle; malformed values are CLI errors. `check --skip-companion-refs` downgrades a ref whose alias was not passed from an error to a notice. See [Check catalog](docs/check-catalog.md#frontmatter-references-frontmatter-refs-resolve).
- `init` scaffolds `incident-template.md` (`type: incident`), a post-defect analysis with `area`, `root_cause`, `escape_reason`, `applies_when` and `lessons[]` (`id`, `rule`, `check`, `status`, and a `runbook` reference once adopted). Like the benchmark template it has no `sources`, so it never goes stale; its guidance covers personal data and keeping internal analyses in a bundle that points into the shipped one (task 02e80747, issue #429).
- Optional frontmatter field `applies_to: [path, ...]` (files or directories, resolved and matched (exact path or directory containment) exactly like `sources`, no globs; any doc type may carry it). It is lookup-only: `docs-for` matches it in addition to `sources`, while `sources-fresh` never reads it, so wiring a runbook to a broad directory does not mark it stale on every edit there. `sources-shape` validates it like `sources` (non-empty array of non-empty strings, each path must exist under the repo root, same error severity). The `runbook` scaffold from `init` now shows `applies_to` and notes when to use `sources` instead. See [docs-for](docs/docs-for.md) and the [check catalog](docs/check-catalog.md). Closes agent-dx#428.
- `docs-for` matches now carry `via` (`["sources"]`, `["applies_to"]` or both, in that order; a doc matching through both fields is reported once) and, when `applies_to` entries matched, `appliesTo`. Text output appends `applies_to: <entries>` for those entries. Additive: for a bundle without `applies_to` the JSON differs from before only by the new `via` key, and the match lines of the text output are unchanged (the empty-result message now mentions `applies_to`).

### Fixed

- `check`, `docs-for` and `init` no longer end the process with `process.exit()` right after writing to stdout. For a pipe the write is asynchronous, so `check --json | jq` received a report cut at the pipe buffer size (platform dependent) when the output was larger. The commands now set `process.exitCode` and return, so the output drains first; exit codes are unchanged, and a reader that closes early (`| head -1`) still ends the run silently with the verdict code, while any other stdout write failure exits 2 with one stderr line (task 740a4bc8).
- `sources-shape` now rejects a `sources` or `applies_to` entry that escapes the repo root (a `..` escape such as `../../outside`; the check is lexical and does not resolve symlinks) with an error naming the field, instead of passing it because the target exists. Containment uses `path.relative`, not a string prefix. `docs-for` ignores such an entry, so it never matches. Tracker task 799b0465.

## [0.17.1] - 2026-10-05

### Changed

- The `templates/okf-staleness.yml` pin (install line and header) is now rewritten to the release version by `scripts/bump-okf-kit-pin.mjs` at each release cut, so it no longer needs a manual bump. The script also re-syncs the header of this repo's generated copy `.github/workflows/okf-staleness.yml` and fails before writing when the template lacks exactly one install pin and one header. For consumers: the template shipped in 0.17.0 still pinned okf-kit 0.16.0; the 0.17.1 template pins the release that ships it.

## [0.17.0] - 2026-10-03

### Added

- `templates/okf-staleness.yml`: the canonical warn-only `okf-staleness.yml` GitHub Actions workflow for a repo that carries an OKF bundle (exact pin, `--require-anchors`, exit-code contract that stays green on findings and fails red on a tool error). Only the default-branch line and the `BUNDLE_PATH` line are marked `REPO-SPECIFIC`; consuming repos copy it, set those two lines, and re-sync on each pin bump instead of calling it a "canonical pattern, keep in sync". The npm package ships `templates/`. See [CI usage](docs/ci.md).

### Changed

- `--require-anchors`, `--prose-line-references`, and `--dirty-as-now` CLI help text now points at the specific `docs/*.md` file that covers each flag, instead of a generic "see README" pointer, matching where the package README's own reference sections moved to. Text-only; no behaviour change.
- The npm package now ships `docs/` (the reference files the README and the CLI help text link to), so those links resolve in an installed copy.

## [0.16.0] - 2026-09-25

### Changed

- `sources-fresh` and `citations-resolve` now resolve a frontmatter `sources` entry through the shared `resolveRepoPath` helper, like `sources-shape` and `docs-for`, so every rule agrees on what a source is. This changes check semantics for a source spelled with a leading slash (`/src/foo.ts`), which is repo-relative everywhere now: `sources-fresh` hands git the repo-relative path instead of the raw spelling, so such a source is tracked (and can go STALE) instead of reading as "untracked by git, staleness unknown", and under `--dirty-as-now` it matches its dirty path; `citations-resolve` resolves a citation matched by such a source to the file inside the repository instead of the filesystem root, and `prose-line-references`, which shares that resolution, binds a bare prose line reference to such a source the same way. A `check --strict` run that was green can therefore exit 1 now, because a leading-slash source that was only a notice before can be reported STALE. `sources-fresh` also passes each source to `git log` as a `:(literal)` pathspec, so glob characters in a source path no longer match other files and a leading `:` is not read as pathspec magic; git is spawned without `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS` and `GIT_ICASE_PATHSPECS` in its environment, so a caller that exports one of them (for example a hook run under `git --literal-pathspecs`) cannot turn every source into "untracked".

## [0.15.0] - 2026-09-25

### Added

- `docs-for <bundleDir> <path>...` subcommand: reverse lookup listing every bundle doc whose frontmatter `sources` claims one of the given paths (exact match, or containment under a `sources` entry that is a directory), with human and `--json` output. Resolves `sources` entries the same way `check`'s `sources-shape` rule does (`path.join(repoRoot, source)`, shared via a new `resolveRepoPath` helper), so both agree on what counts as a source, including a leading-slash spelling. A given path, relative or absolute, is resolved by one rule (`path.resolve(repoRoot, path)`, normalized, then checked for containment in `--repo-root`); a path outside `--repo-root` is a usage error rather than a silent empty result. See the README's "Reverse lookup (`docs-for`)" section.

## [0.14.0] - 2026-09-20

### Changed

- `sources-fresh`'s re-stamp direction check (`compareRestampDirection`,
  D-013) is now judged by `parseTimestampInstantMs` (D-016) instead of a
  bare `Date.parse` fallback for a designator-less value; see the Fixed
  entry below. This can turn an existing `--strict` run red: a
  designator-less backwards re-stamp that previously passed silently is
  now reported (`re-stamp moved backwards`).

### Fixed

- `sources-fresh` treats a frontmatter `timestamp` string with no UTC
  designator (`Z`) or numeric offset (e.g. `2026-09-17T07:36:36`)
  consistently and timezone-invariantly across BOTH of its comparisons
  (D-016). Previously the two comparisons disagreed: the re-stamp
  direction check (`compareRestampDirection`) fell back to an
  any-textual-change escape hatch for such a value (a genuine backwards
  re-stamp between two designator-less timestamps silently passed as an
  ordinary re-stamp), while the day-wide staleness comparison
  (`getTimestampEpoch`) parsed it with `Date.parse` in the machine's
  local timezone (the same repository content could read STALE on one
  runner and clean on another, hours apart). Both now go through one
  UTC-forcing parse (`parseTimestampInstantMs` in `src/util.ts`, shared
  by `getTimestampEpoch` and `getTimestampEpochMs`): a designator-less
  value is treated as UTC everywhere `sources-fresh` reads a `timestamp`
  (Treatment A of the two considered, see the measurement below), so a
  backwards designator-less re-stamp is now reported (`re-stamp moved
  backwards`) exactly like a `Z`-suffixed one, and the day-wide
  comparison no longer depends on `TZ`. D-016 supersedes D-013 for
  `sources-fresh`'s direction check (a native YAML date still takes the
  `Date#getTime()` branch and is unaffected); `sources-fresh-future`'s
  designator-less skip notice (D-013) is untouched, since its clock-skew
  allowance is minutes wide, too narrow to safely absorb an hours-wide
  timezone shift, so it keeps skipping a designator-less timestamp with a
  notice rather than forcing UTC on it (see the README's "Designator-less
  timestamps" section for why the two rules differ). `parseTimestampInstantMs`
  also trims the raw `timestamp` string before parsing (needed so the `Z`
  it appends for a designator-less value lands at the end, not after
  trailing whitespace); as a side effect, a whitespace-padded value that
  previously read as `staleness not assessable: no valid timestamp` is
  now assessed by both `sources-fresh` and `sources-fresh-future` the
  same as its untrimmed form. A native YAML date (`!!timestamp`, no raw
  string, already resolved to a fixed UTC instant by the YAML parser) was
  already timezone-invariant and is unaffected. New tests pin timezone
  invariance under both `TZ=UTC` and `TZ=Asia/Tokyo` for the direction
  check and, separately, for the day-wide comparison
  (`test/cli-staleness.test.ts`, subprocess-based, following the existing
  D-013 pattern), plus a committed-path unit pin (`test/sources-fresh.test.ts`),
  unit-level UTC-forcing and trim pins for `getTimestampEpoch`/
  `getTimestampEpochMs` (`test/util.test.ts`), and a padded-value pin for
  `sources-fresh-future` (`test/sources-fresh-future.test.ts`).

  Measured by running the built CLI (`dist/cli.js check`) over every real
  `docs/okf` bundle in this repository (test fixtures under
  `packages/okf-kit/test/fixtures/` excluded as synthetic) -- the only
  one is `packages/orchestrator-workflow/docs/okf`, whose six docs'
  frontmatter timestamps are all `Z`-suffixed already. Ran both plain
  `check --json` and `check --json --require-anchors`, each under
  `TZ=UTC` and `TZ=Asia/Tokyo`:

  | Config | Treatment A (parse as UTC, chosen) | Treatment B (designator required) |
  |---|---|---|
  | `check`, `TZ=UTC` | 0 errors, 0 warnings, 0 notices | 0 errors, 0 warnings, 0 notices |
  | `check`, `TZ=Asia/Tokyo` | 0 errors, 0 warnings, 0 notices | 0 errors, 0 warnings, 0 notices |
  | `check --require-anchors`, `TZ=UTC` | 0 errors, 0 warnings, 0 notices | 0 errors, 0 warnings, 0 notices |
  | `check --require-anchors`, `TZ=Asia/Tokyo` | 0 errors, 0 warnings, 0 notices | 0 errors, 0 warnings, 0 notices |

  Identical under both treatments and both timezones: the only real
  bundle in this repository has no designator-less stamp to treat
  differently, so no existing bundle verdict flips either way; Treatment
  A is adopted because it keeps `sources-fresh` a single rule answering
  the same "did this move forward" question for every `timestamp` shape
  it accepts, closing the backwards-move gap without a second finding
  class for the same value.

## [0.13.0] - 2026-09-17

### Changed

- `sources-fresh`'s re-stamp escape hatch now requires the new frontmatter
  `timestamp` value to be a strictly LATER instant than the value it
  replaced, on both the committed path (`restampedByOwnLastCommit`) and the
  `--dirty-as-now` working-tree path (`dirtyDocRestampVerdict`). A commit
  (or working-tree edit) that moves the stamp BACKWARDS no longer counts as
  a re-verification: the affected sources stay STALE, and the doc gets one
  additional `re-stamp moved backwards: timestamp <prev-iso> -> <new-iso>
  <where> is not a re-verification` warning naming both instants. A rewrite
  to the same instant in a different raw spelling (`...00Z` to
  `...00.000Z`) also no longer counts as a re-stamp, correcting a known
  limitation the README previously documented the other way; that case gets
  its own `re-stamp did not move the timestamp forward: <prev-raw> was
  rewritten as <new-raw> <where>, but both name the same instant (<iso>),
  so this is not a re-verification` notice (not a warning, so `--strict` is
  unaffected), guarded once per doc the same way the backwards warning is.
  An unchanged, byte-identical timestamp value still gets neither: it was
  never a re-stamp attempt. The comparison reads both instants at
  MILLISECOND resolution (a new `getTimestampEpochMs` helper in
  `src/util.ts`, used only here), so two re-stamps less than a second apart
  are not misread as the same instant. Direction is judged only where both
  values name the same instant on every machine: a value that cannot be
  parsed to an instant at all, or one spelled without a UTC designator
  (`2026-01-01T13:00:00`, which `Date.parse` resolves in the machine's own
  timezone), falls back to comparing the raw values' identity exactly as
  before this direction rule existed, so no direction verdict, and no
  `--strict` exit code arising from one, can depend on the runner's `TZ`;
  that holds for either side of the comparison, the new value and the one
  it replaced alike. The rule's day-wide staleness comparison still
  resolves a designator-less stamp in local time, unchanged by this
  release, and a native YAML date (`!!timestamp`) needs no designator and
  is judged normally. Tracker: agent-dx task `ccdf051b`.

- CI: the agent-dx `okf-anchor-guard` job (`.github/workflows/ci.yml`) and
  `okf-staleness` job (`.github/workflows/okf-staleness.yml`)'s "Install
  okf-kit" step now probes the pinned version with `npm view
  okf-kit@<pin> version`, confirms a failed probe with a second,
  package-level `npm view okf-kit versions --json` probe before deciding
  anything, then installs the published pin, builds
  `packages/okf-kit` from the PR tree when the pin is confirmed
  unpublished and equal to `packages/okf-kit/package.json`'s version, or
  fails loudly otherwise. Previously the step installed the pinned
  version unconditionally with no fallback. See
  `packages/orchestrator-workflow/docs/okf/log.md` for the full behavior
  and the design considered and rejected along the way.

## [0.12.1] - 2026-09-15

- The npm tarball now ships a `LICENSE` file matching the repo root LICENSE
  (MIT), asserted by the monorepo's `lint-package-licenses` CI job.

## [0.12.0] - 2026-09-13

### Added

- Adds a pinned fixture-repository regression test for the documented
  two-branch squash-merge decision procedure, including every stale branch
  state's re-verify-and-re-stamp rescue.

### Fixed

- `sources-fresh` under a `--repo-root` naming a SUBDIRECTORY of the
  repository: both re-stamp rescues read the doc's committed value with
  `git show <rev>:<path>`, and git resolves that path against the
  repository's top level, never the cwd, while the rule's own doc path is
  relative to the passed root. Spelled bare, the read failed (every rescue
  collapsed to a `staleness not assessable` notice: a locally re-stamped
  doc, or a doc re-stamped in the same commit as its source, no longer read
  clean) or, with a same-named doc at the top level, read THAT doc's stamp
  in the subdirectory doc's place (a dirty-but-not-re-stamped doc could
  read clean, a false green). The same frame mismatch made the committed
  rescue's rename-aware `git diff-tree` lookup never match the doc, so a
  doc created in the co-commit read `not assessable` instead of clean. All
  three sites now go through one helper that respells the path in the
  top-level frame via `git rev-parse --show-prefix` (read at most once per
  run and shared with `--dirty-as-now`'s dirty-path matching, which
  already used it), so a subdirectory root now judges exactly as the top
  level does. Cost with the flag off: one extra `git rev-parse` per run on
  the re-stamp path, none per doc; a top-level `--repo-root` is otherwise
  byte-identical to before. The README's "prefer the top level" limitation
  paragraph is gone. (task agent-dx 266d64d3)
- `--dirty-as-now`'s shared virtual-commit instant is now pinned: the clock
  is read exactly once per `check` run through an injectable `ctx.now`
  (default `Date.now`), and a test asserts both the read count and that
  every dirty path in both rules cites the identical instant, so a
  per-call re-read can no longer slip in unnoticed. Also adds an
  ignored-only new-directory control for the `--untracked-files=all`
  status read, and trims `src/rules/sources-fresh.ts`'s comments to the
  invariants and their reasons.

## [0.11.0] - 2026-09-12

### Added

- `check` gets `--dirty-as-now`: an opt-in flag under which every
  uncommitted change (modified, staged, or untracked per `git status
  --porcelain --untracked-files=all`) is modeled as though it landed in
  ONE virtual commit made
  right now, applied at a single shared choke point
  (`commitEpochWithDirtyAsNow` in `src/rules/sources-fresh.ts`) so both
  `sources-fresh` (a dirty `sources` path's epoch) AND `sources-fresh-future`
  (a dirty DOC's own epoch) read the identical virtual instant, rather than
  each rule -- or each path kind -- getting its own patch. Closes a gap
  surfaced by the 2026-09-11 review-method dogfood (agent-dx PR #236): a
  test file four OKF docs list as a source was edited, a pre-commit `check`
  run reported 0 warnings because the source's last commit still predated
  every doc's `timestamp`, and CI's strict freshness guard then failed once
  the commit landed and gave the source a new, later commit time. Omit the
  flag and both rules are unchanged; see the README's "Uncommitted edits
  (`--dirty-as-now`)" section for the recommended pre-commit invocation and
  the exact parity matrix (six working-tree states, each reproduced
  through the built CLI with `--strict` exit codes, including the one
  shape inherent to the model where a clean local run does NOT imply a
  clean CI run: a source edit committed alone while its doc re-stamp stays
  uncommitted). Carries a working-tree
  analogue of `sources-fresh`'s own co-commit re-stamp rescue, evaluated
  against that same virtual commit: a doc re-stamped locally (uncommitted,
  on-disk `timestamp` differing -- in EITHER direction -- from the value
  committed at `HEAD`; an untracked doc counts as re-stamped too) rescues a
  dirty source exactly like a real re-stamp landing in the same commit
  does, so the README's recommended `--dirty-as-now --strict` pre-commit
  gate can actually be made green by following its own remedy (re-stamp,
  then commit) while the source stays uncommitted. Reads the work tree's
  dirty paths once per `check` run (`git --no-optional-locks status
  --porcelain=v2 -z --untracked-files=all`), not once per unique source
  path, and normalizes a `./`-prefixed or `/`-suffixed path spelling
  before matching it against that dirty-paths set, so any spelling of the
  same source or doc path matches consistently. `--untracked-files=all` is
  load-bearing, not decoration: git's default untracked mode collapses a
  brand-new directory into a single `? newdir/` record and never names the
  files inside it, so a source or doc inside one matched nothing and the
  flag reported `untracked by git` (exit 0) for content a plain `check`
  reported STALE (exit 1) the moment it was committed -- the exact
  divergence the flag exists to close. A `sources` entry spelled `.`/`./`
  (the repo root) is matched by containment rather than by lookup, since
  `git status` never reports the root as an entry; a `--repo-root` naming
  a SUBDIRECTORY of the repository is handled by rebasing the queried path
  onto the repository top level (`git rev-parse --show-prefix`, the run's
  second and last extra git process) instead of silently matching nothing.
  When git cannot be read at all (`status` failing, its output past the
  16 MiB `MAX_GIT_OUTPUT_BYTES` cap, git missing), the run emits one
  bundle-level notice -- "`--dirty-as-now` not applied: git status could
  not be read, judging by committed history only" -- rather than falling
  back to committed history in a silence indistinguishable from a clean
  tree. Distinguishes a genuinely untracked doc (no entry
  for it at `HEAD` at all) from a real git failure reading an existing
  `HEAD` blob when deciding whether a dirty doc's own re-stamp counts,
  falling through to the ordinary not-assessable notice in the latter
  case rather than guessing.

### Documented

- Decision (task agent-dx 27c4f709): the anchored, path-less continuation
  form the `orchestrator-workflow` package's dogfood bundle writes
  (`` `:N-M#"anchor"` ``) is declared bundle-local, not ported into
  `CONT_COLON_RE`/`SHORT_FORM_COLON_RE`. See the README's "Citation
  resolution (citations-resolve)" section for the who-pays and the port
  trigger.
- Decision, kept option (a): the rule stays as-is; two loosening
  alternatives were considered and rejected. The README's "Staleness
  (sources-fresh)" section now documents the two-branch squash-merge
  interaction as the rule's own three-step decision procedure (the
  doc-last-commit lookup under git's default history simplification, the
  epoch gate, and the value-level re-stamp check) instead of an
  enumeration of merge shapes, plus the one consequence that follows for
  any branch merging a squash-carrying trunk. The two rejected
  alternatives: (b) a source counts fresh whenever the doc's last commit
  merely postdates it, with no re-stamp required -- readers pay, because
  any merge or unrelated doc touch would silence real drift; (c) compare
  against the doc's own last commit rather than the frontmatter stamp when
  they disagree -- readers pay, because the stamp stops being the
  verification claim. Under the kept option (a), branch authors pay
  instead: one re-verify-and-re-stamp commit after merging a
  squash-carrying trunk (or after changing a source past a trunk squash
  the doc's history resolved through), the recipe now in the README.
  Reproduced with a fixture repo (the trunk and eight branch variants:
  doc untouched, B1; doc untouched with a second source changed after the
  squash, B3; own-older-stamp kept wholesale before the squash, B2, and
  after it, B2late, discriminating the epoch gate from the re-stamp
  check; own-older-stamp with a mixed conflict resolution that changes
  the stamp value, B2a, or does not, B2b; and both re-verify-and-re-stamp
  recipe follow-ups, B2r and B3r) before writing the decision text, then
  checked the procedure's own prediction against all eight plus the
  trunk; no rule change. No fleet pin bump needed (no rule/behavior
  change).
- Concrete case that motivated this decision: in the `agent-grounding`
  repo, `docs/okf/grounding-stack-overview.md` read STALE after merging
  master (batch-42 task branch `f31ad37f`'s squash-merged re-stamp) into a
  second, longer-lived task branch (`d341afd5`), which carried its own
  older stamp of the same doc; the batch-42 orchestrator run (pandora
  workspace) recorded the resolution as decision D-015, exactly the
  re-verify-and-re-stamp commit this README section now generalizes as
  the recipe.

### Security

- devDependencies: vitest and @vitest/mocker 4.1.6 -> 4.1.11
  (GHSA-82fw-gwwq-j7x9), lockfile only, no runtime dependency changed
  (CVE sweep 2026-09-11, agent-dx PR #235).

## [0.10.0] - 2026-09-06

### Added

- A new rule, `sources-fresh-future`, complements `sources-fresh`: it flags
  a doc's frontmatter `timestamp` that is later than the doc file's own
  last commit by more than a clock-skew allowance (default 10 minutes,
  `--future-skew-minutes <n>`), catching a local wall-clock time
  mistakenly written with a `Z`/UTC suffix it doesn't actually have.
  Unlike `sources-fresh`, it never looks at `sources` commit times, only
  at the doc file's own git history, and it is assessed over the same doc
  population (a validly-shaped `sources` list and a repo root available).
  An uncommitted doc (no own commit yet) is "unknown, not flagged", the
  same posture `sources-fresh` already takes for an untracked source path.
  `FUTURE-DATED` findings are `warning` severity, same as `STALE`; run
  with the existing `--strict` flag to fail the build on either, rather
  than a second, rule-specific strictness switch. Extends
  `src/rules/sources-fresh.ts` (shares its `getLastCommitEpoch` git
  helper and its doc-population filter) instead of adding a parallel
  mechanism; see the README's "Staleness (sources-fresh)" section,
  "Future-dated timestamps (`sources-fresh-future`)" subsection, for the
  full rule contract and how the two rules relate. Together with the
  `sources-fresh` narrowing below, catches: a source path committed
  after the doc's `timestamp`; a source and the doc co-committed
  together where that commit did not re-stamp the doc; and a local
  wall-clock time hand-written with a `Z`/UTC suffix it doesn't
  actually have. Does NOT catch a doc-only prose edit that leaves
  `sources` untouched and the `timestamp` stale -- neither rule has a
  source-side signal to compare against in that case, so it stays a
  reviewer judgment call.
- `sources-fresh-future` skips (severity `notice`) a `timestamp` string
  with no `Z`/UTC designator or numeric offset (e.g.
  `2026-01-01T00:00:00`): such a string parses in the machine's own
  local timezone under `Date.parse`, which would swing the check's
  verdict by hours between a UTC+2 laptop and a UTC CI runner against a
  default 10-minute allowance. A numeric offset (`+02:00`, `-0500`) is
  unambiguous and is still assessed normally. `sources-fresh`'s own
  thresholds are days wide, so this ambiguity does not practically
  matter there; the gate applies only to `sources-fresh-future`.
- CI: the agent-dx `okf-anchor-guard` job (`.github/workflows/ci.yml`)
  gained a strict freshness step that fails the build on any
  `sources-fresh`/`sources-fresh-future` warning for
  `packages/orchestrator-workflow/docs/okf`. **Release dependency:**
  `sources-fresh-future` did not exist in the okf-kit version this job
  installed before this release (a pinned release from npm, kept in sync
  with `package.json`'s own version by
  `orchestrator-workflow/test/docs-consistency.test.ts`), so the step's
  filter matched only `sources-fresh` findings until this release; the
  job's pin moves to 0.10.0 in the same commit as every other
  `okf-kit@<version>` pin (per this file's "Changed" entry below), so it
  now matches both rule ids and no other change to the step is needed,
  since it already filters by rule id rather than a fixed list.

### Fixed

- `sources-fresh`'s co-commit staleness exception (a source committed
  at/before the doc file's own last commit is treated as fresh) is
  narrowed to a commit that actually re-stamped the doc. A commit that
  co-commits a source change with the doc (a prose edit, a typo fix)
  WITHOUT touching the stamp no longer suppresses staleness --
  previously this unconditional exception let exactly that case (a
  source and the doc's prose committed together with the timestamp left
  stale) pass silently, which was the review class this rule pair
  exists to close. "Re-stamped" is decided by VALUE: the doc's parsed
  frontmatter `timestamp` at that commit is compared against its value
  in the commit's FIRST PARENT, and they must differ (a doc created
  there, having no parent revision at all, counts as re-stamped). The
  lookup follows a rename, so a `git mv` is not read as a creation, and
  it reads trees rather than a patch, so a merge commit -- including the
  `refs/pull/N/merge` ref CI checks out -- is assessed like any other
  commit. Consequently a `timestamp:` line inside a fenced YAML example
  in the doc's BODY is not mistaken for a re-stamp. The check answers
  "did the value change", never "is the new value right": a hand-typed
  or backdated stamp still counts (`sources-fresh-future` is the rule
  that catches an implausible value), and a doc-only prose edit with
  unchanged sources remains outside both rules' reach. When git cannot
  answer the question at all, the doc gets one `staleness not
  assessable` notice rather than a STALE warning or a silent pass. See
  the README's "Staleness (sources-fresh)" section for the full contract
  and its remaining known limitations.
- `sources-fresh`'s re-stamp lookup no longer misjudges two more shapes
  the value comparison above did not yet cover. (1) In a SHALLOW clone
  (`git clone --depth`, including `actions/checkout`'s default), the
  grafted history boundary commit reports an EMPTY parent list for every
  path touched at or before it -- indistinguishable from a real root
  commit by the parent-list check alone, which previously trusted it and
  assumed "created" (re-stamped) unconditionally. The lookup now checks
  `git rev-parse --is-shallow-repository` (once per `check` run, not per
  doc: only spent at all when some doc's re-stamp lookup actually
  reaches a commit with no parents) and, when the repository is shallow,
  answers `not assessable` there instead -- see the README's "CI usage"
  section for the `fetch-depth: 0` remedy. (2) A NON-ASCII doc path was
  C-quoted by `git diff-tree`'s default `--name-status` output
  (`core.quotePath` defaults to true, e.g. `"bundle/\303\266lt.md"` for
  `bundle/ölt.md`), so the rename/created lookup's plain string match
  against the doc's real (unquoted) path never matched, silently fell
  through to the wrong path, and turned a normal rename or creation into
  a `not assessable` notice instead of the real verdict. The lookup now
  runs with `-z` (NUL-delimited, never quoted regardless of
  `core.quotePath`) instead of the default form. New fixtures also pin:
  an octopus merge (three parents) as a doc's last commit without a
  re-stamp still reports STALE (only the FIRST parent is ever consulted,
  however many there are); and a cosmetic rewrite of the stamp to the
  same instant in another string representation (`...00Z` to
  `...00.000Z`) still counts as a re-stamp, since the comparison is by
  raw parsed VALUE, not by resolved instant -- while adding or removing
  quotes around an otherwise-unchanged value does NOT count, since YAML
  parsing already normalizes those away before the comparison ever sees
  them.
- `--future-skew-minutes ''` (empty or whitespace-only) is now rejected
  as the same usage error (exit 2) a negative value already gets,
  instead of silently accepting it as `0`.
- The internal git runner now sets an explicit 16 MiB output cap.
  Node's default for a synchronous child process is 1 MiB, and
  `sources-fresh` reads whole doc blobs to compare frontmatter
  timestamps, so a doc larger than 1 MiB previously resolved to "git
  failed" -- and therefore to a permanent not-assessable notice -- on a
  perfectly healthy repository.
- CI: the `okf-anchor-guard` job's freshness step (`.github/workflows/ci.yml`)
  now rejects any `error`-severity freshness finding too (was: only
  `warning`), gained a self-test mirroring the neighbouring
  Anchor-citation guard's shape (its `assert_numeric` guard included),
  guards explicitly against a missing or malformed report before its
  first `jq`, and runs with `if: success() || failure()` so its findings
  surface in the same CI round as the Anchor-citation guard's rather
  than being skipped after an anchor failure -- while, unlike
  `always()`, staying out of the way of a cancelled run or an earlier
  setup failure that never produced a report. The self-test step now
  carries the same `if: success() || failure()` (it previously ran
  unconditionally), and both it and the real step now read the SAME
  `FRESHNESS_FILTER` jq expression from the job's `env:` rather than the
  self-test guarding its own hand-kept copy: an edit to the real filter
  is now exercised by the self-test, not silently bypassed by it.

### Changed

- The release procedure now bumps orchestrator-workflow's okf-kit pins
  (every `npm install -g okf-kit@<version>` or `npx okf-kit@<version>`
  occurrence under `.github/workflows/`) in the same commit as the
  okf-kit version cut, via `scripts/bump-okf-kit-pin.mjs` (repo root,
  supports `--dry-run`). The reason: a release PR that only cuts
  okf-kit's own version leaves OW's docs-consistency parity guard red on
  master, and since `publish-npm.yml` runs the tests at the tag tree, the
  OW tag then cannot publish either. See CONTRIBUTING.md's "Releasing
  okf-kit" section for the full order.

## [0.9.0] - 2026-09-01

### Added

- A new opt-in rule, `prose-line-references` (`--prose-line-references`,
  strict sub-flag `--prose-line-references-strict`), closes a gap
  `citations-resolve` leaves open: a prose-embedded line reference written
  outside its backtick grammar ("lines 496-498",
  "generate-codex-config.ts lines 129-132") is structurally invisible to
  `citations-resolve`'s `CITATION_RE`, which requires a literal `:` between
  the path and the digits. A doc can be re-verified, re-stamped, and pass
  `check` with 0 findings while its prose line numbers are drifted, because
  nothing ever looked at them -- exactly what happened in harness task
  ad66c43f (2026-08-30/31): review round 1 of that OKF sweep found 9 wrong
  prose references behind a fresh `citations-resolve`-clean stamp, the fix
  round's own sweep found more (including one citing the wrong file
  entirely), and the verification round a third residue; both reviewers
  named the missing mechanical guard as the structural cause. Extracts
  `line N`/`lines N-M`/`lines N to M` (deliberately not `L N`, a
  comma-separated list of several numbers, or a second unlabelled range
  chained by "vs"; see the README for the full, deliberately conservative
  grammar), binds each to the nearest named file (same sentence first,
  then same paragraph, reusing `citations-resolve`'s own path-resolution
  rules verbatim rather than a second, drift-prone copy), and reports
  `out-of-bounds`, `blank-start-line`, `unresolvable`, or `ambiguous`.
  `--prose-line-references-strict` additionally flags EVERY extracted
  reference (resolved or not) with the remedy: lift it into a backtick
  anchored citation, or de-precise it to a symbol name. Off by default;
  see "Prose line references (opt-in, `--prose-line-references`)" in the
  README for the full grammar, binding rule, and finding table.

- `prose-line-references` review-round fixes, found by a reviewer pass on
  the rule above before it shipped: a start line of `0` no longer indexes
  `lines[-1]` and is now its own `out-of-bounds` finding rather than a
  misclassified `blank-start-line`; `LINE_REF_RE`'s leading `\b` no longer
  matches right after a hyphen, so "in-line 999", "multi-line 999", and
  "command-line 999" are no longer mis-extracted as citations to line 999;
  a reference inside an HTML comment (`` <!-- see line 5 above --> ``) or
  on a line that is itself a Markdown ATX heading (`## Line 3 semantics`)
  is now excluded from extraction, the same way a fenced code block's
  example already was; and a finding now quotes the doc's own matched text
  verbatim (an en-dash range stays an en-dash range) instead of a
  re-rendered, always-hyphenated approximation, with the normalised
  hyphen-ranged form folded into the message body only when it actually
  differs from what the doc wrote. Also closes a coverage gap the
  reviewer found: the binding rule's paragraph-level fallback
  (`nearestPrecedingMentionInParagraph`) and its same-sentence
  "following mention" branch had no test that could tell them apart from
  a hypothetical "always bind to the first mention in the paragraph"
  mutant; see "Verification" below for the fixture and the mutation
  check.

- `citations-resolve`: a fifth `--require-anchors` check,
  `anchor-required-continuation` (warning), closes a gap the four checks
  added in 0.8.0 left open: they all fire only for a "full" citation, so a
  continuation (`` `:N` ``/`` `:N-M` ``, `` -`M` ``/`` –`M` ``, `` (`N`) ``)
  or a bound paragraph-bound short-form `:N-M` chained off an
  ALREADY-anchored full citation was invisible to `--require-anchors`
  entirely: it carries no path of its own to hang an anchor on (see
  "Anchored citations" in the README), so it was never itself an in-repo
  full citation `anchor-required` could reach, and the anchor on its
  governing citation does not (and structurally cannot) extend to a later
  continuation of it. A line-shift that lands the continuation on still
  non-blank, in-bounds, unrelated content -- exactly the drift class this
  rule exists to catch -- was previously silent for a continuation the
  same way it was for an unanchored full citation before 0.8.0. Fires once
  the continuation's governing citation resolves in-repo, mirroring
  `anchor-required`'s own exemptions (a reserved citing doc; a
  `requireAnchors.allow` pattern, matched against the GOVERNING citation's
  raw citedPath, since a continuation has no path of its own to match).
  The paragraph-bound short form is included under the identical
  reasoning. See "Anchor strictness (opt-in, `--require-anchors`)" in the
  README for the full rationale.

### Verification

- `prose-line-references`: default mode (no `--prose-line-references`) is
  byte-identical before and after this change: verified by building the
  CLI at both the pre-change commit and this change, then running `check
  --json` in default mode against the same three real bundles as below
  (each repo's full real tree as `--repo-root`, not a narrow `docs/okf`-
  only extraction, since this rule's own file-mention resolution needs the
  rest of the repo present) and diffing the JSON output byte for byte --
  0 bytes of diff on all three.
- `prose-line-references` migration backlog, run with
  `--prose-line-references` after this change against the same three
  bundles, full real repo tree as `--repo-root`: agent-dx's own
  orchestrator-workflow bundle 3 findings (2 `out-of-bounds`, 1
  `blank-start-line`), harness 5 (2 `ambiguous`, 1 `blank-start-line`, 2
  `unresolvable`), agent-grounding 0. Spot-checked, not exhaustively
  audited: the harness `ambiguous` pair is a real collision (`intercept.ts`
  resolves to both `src/cli/policy/intercept.ts` and
  `src/runtime/intercept.ts`); the agent-dx `out-of-bounds`/
  `blank-start-line` trio is a real false positive of the binding rule's
  own stated limitation (a "test lines N-M" phrase bound to a file named
  elsewhere in the same sentence for an unrelated reason, not the file the
  line numbers actually belong to -- once before the reference, once
  after) -- see the README's closing paragraph on "Prose line references"
  for that known category. No
  consumer CI currently selects on `[prose-line-references]` findings by
  rule id, so no consumer pin bump is required before this rule starts
  reporting; enabling `--prose-line-references` anywhere is itself the
  opt-in.
- `prose-line-references` review-round fixes above: default mode is still
  byte-identical, re-verified the same way as above (build both commits,
  `check --json` on the same three real bundles, diff byte for byte -- 0
  bytes of diff on all three). The migration backlog counts are unchanged
  by these fixes: agent-dx 3, harness 5, agent-grounding 0, identical
  reasons to the counts above -- none of the three real bundles contained
  a `line 0`, a hyphen-joined "-line N" word, an ATX heading naming a
  line, or an HTML comment naming one. Four mutation probes verified
  by hand against the new tests: replacing nearest-in-sentence binding
  with first-in-paragraph binding, deleting the en-dash/em-dash/"to"
  alternation from `LINE_REF_RE`, deleting the inverted-range branch in
  `checkTarget`, and disabling the reserved-doc skip each fail a
  dedicated new test, and pass again once reverted.
- Regression test added for a latent `FILE_MENTION_RE` extension-matching
  bug found while measuring the migration backlog above: the extension
  alternation lists `js` before `json`, and `js` is a strict prefix of
  `json`; without forcing the regex to reject a truncated match, a real
  `config.json` mention resolved (or failed to resolve) as `config.js`
  instead. Fixed with a trailing `(?!\w)` on the match; `citations-resolve`'s
  own `CITATION_RE` does not have this problem, since its mandatory
  trailing `:` already forces the same backtracking.
- Default mode (no `--require-anchors`) is byte-identical before and
  after this change: verified by building the CLI at both the pre-change
  commit and this change, then running `check --json` in default mode
  against three real bundles (this repo's own
  `packages/orchestrator-workflow/docs/okf`, harness's `docs/okf`, and
  agent-grounding's `docs/okf`, each extracted read-only at a pinned
  commit) and diffing the sorted finding lists -- 0 lines of diff on all
  three, both against a narrow `docs/okf`-only extraction and against the
  full real repo tree as `--repo-root`.
- Migration backlog, run with `--require-anchors` after this change
  against the same three bundles with their full real repo tree as
  `--repo-root` (a narrow `docs/okf`-only extraction under-counts this,
  since most citations fail to resolve without the rest of the repo
  present): agent-dx's own orchestrator-workflow bundle 70
  `anchor-required-continuation` findings, harness 24, agent-grounding
  24. Consumer CI pins (agent-dx's and agent-grounding's own
  `okf-anchor-guard` jobs, which select findings by the trailing
  `[rule-id]` bracket) must be bumped to this version before
  `anchor-required-continuation` starts gating; that bump is out of scope
  here.

## [0.8.0] - 2026-08-27

### Added

- `citations-resolve`: a new backtick-delimited `` `path:#heading` `` citation
  form (`.md` targets only) resolves to a whole Markdown section instead of
  a line range, so it is immune to a line-number shift caused by an edit
  anywhere above the cited section -- unlike even a heading-anchored
  `path:N-M#anchor` citation, whose line range still drifts on every such
  edit even though the anchor catches it landing in the wrong section. The
  heading text must match exactly one level 1 or 2 heading in the target
  (`heading-section-not-found` / `heading-section-ambiguous`), and the
  resolved section must have at least one non-blank line before the next
  heading of the same or shallower level (`heading-section-empty`). An
  optional content anchor, `` `path:#heading#"text"` ``, must occur on
  exactly one line inside the resolved section
  (`heading-section-content-anchor-not-found` /
  `-content-anchor-ambiguous`); a malformed attempt is reported rather than
  silently dropped (`heading-section-malformed`). See the doc comment above
  `HEADING_SECTION_CITATION_RE` in `src/rules/citations-resolve.ts` for the
  full rationale, including why the grammar requires the `:#` colon-hash
  rather than a bare `#`. Existing bundles that already use the older
  `` `path#heading` `` shape in ordinary prose (a Markdown link's target
  written in backticks) are unaffected: they no longer parse as a citation
  at all, producing the same findings as before this form existed.
- `citations-resolve`: a new `--require-anchors` opt-in (and
  `--require-anchors-allow <patterns...>` for exempting specific citedPath
  globs/exact matches) adds four stricter, `warning`-severity checks, off
  by default so an existing bundle's plain `check` findings are unaffected:
  `anchor-required` (an in-repo full citation carries no `#anchor` at all,
  except a reserved citing doc or an allowlisted target),
  `anchor-not-on-last-line` (a string anchor was found in its cited range,
  but not on the range's own last content line -- an anchor on the first
  line survives a small insertion above the range, since the shifted
  window still contains its original content just at a different offset;
  the last content line falls out of the window on any insertion at all),
  `anchor-not-unique-in-range` (a string anchor occurs on more than one
  line of its cited range; a count of zero stays
  `anchor-not-found-in-range` as before, unconditionally), and
  `test-range-straddles-block` (a FULL citation's own range into a
  `.test.`/`.spec.` target (`.ts`, `.js`, `.mjs`) contains a
  `describe`/`it`/`test` block-head line, at the same or a shallower
  indent than the range's own first line, on any line other than that
  first line -- its own new rule, not a reuse of the existing
  `test-range-start-not-head`/`test-range-end-not-closing` pair, which
  stay short-form-only). See "Anchor strictness (opt-in,
  `--require-anchors`)" in the README for the full rationale; verified
  byte-identical findings on existing bundles before and after this
  change, off by default and additive only.
- `citations-resolve`: four details of the `--require-anchors` checks
  added above, worth knowing when adopting them:
  `test-range-straddles-block` no longer flags a block-head line nested
  strictly deeper than the range's own start line, so citing a whole
  `describe` in full (including every `it(` nested inside it) is no
  longer misreported as straddling into another block; only a sibling or
  outer block-head line still counts. `anchor-not-on-last-line` now
  anchors against a range's last CONTENT line rather than its literal
  last line, so a range that (correctly) ends on bare closing boilerplate
  (`});`, `]);`, `}),`, and similar) can anchor on the real content line
  before it instead of being forced onto the boilerplate itself. Both of
  the opt-in's per-atom checks (`test-range-straddles-block` and the
  string-anchor checks) are now also exempt for a reserved citing doc
  (`index.md`/`log.md`), matching `anchor-required`'s existing exemption
  rather than only that one check having it; and a citation that both
  straddles a block boundary and carries a missing/misplaced anchor now
  gets both findings instead of the anchor problem silently vanishing
  behind the straddle one.

## [0.7.0] - 2026-08-26

### Added

- `citations-resolve`: a new `anchor-malformed` notice fires when a `#`
  immediately follows a full citation's range but the text after it does
  not parse as either anchor form (unbalanced quotes, a backtick inside a
  quoted anchor, or nothing at all after the `#`, e.g. `path:N-M#` at end
  of a line). The citation is still checked exactly as an ordinary
  anchorless citation would be (backward compatible, no new error); without
  this, a typo in an anchor silently disabled the very drift check it was
  written for. A valid anchor, or a `#` in prose not immediately following
  a citation's range, produces nothing. Zero new findings on the
  orchestrator-workflow bundle (still 35 findings / 13 warnings / 22
  notices, 0 anchor findings).

### Changed

- `citations-resolve`: an anchored full citation's finding label now
  carries the anchor (`path:N-M#anchor`, or `path:N-M#"text"` for a string
  anchor), and the `anchor-heading-does-not-enclose` /
  `anchor-heading-not-found` messages now name the anchor text, matching
  `anchor-heading-mismatch` and `anchor-not-found-in-range`, which already
  did. Previously, two citations to the identical range with different
  anchors were indistinguishable in the output.

### Internal

- `citations-resolve`: the three independent fence-state scanners
  (`computeFencedSpans` for the citing doc, `computeFencedLineIndices` for
  the target, `isFenceOpeningLine`) now all derive from one shared
  `scanFenceLines` state machine instead of each replaying the same
  open/close fence logic on its own; behavior is unchanged (existing fence
  tests, including the citing-side tilde-fence and fence-opening-exception
  cases, stay green), plus two new target-side tests (a tilde fence and an
  unterminated fence reaching end of file) added as a regression net for
  the derivation itself.
- Review-round follow-up on the anchor heading form's known limitations
  (substring rather than token-boundary matching, and running the heading
  search against non-Markdown targets too): both revisited and kept as
  documented known limitations rather than implemented, given this round's
  deliberately small, non-speculative scope; see the README's "Known
  limitations" note.

## [0.6.0] - 2026-08-25

### Added

- `citations-resolve` now also resolves **short-form** citations: a bare
  (no backtick, no file name) `:N-M` colon-range, collected only when the
  nearest preceding non-whitespace text is a serial connective (`,`, `;`,
  `(`, or the word `and`/`or`) and bound to the last full `path:N-M`
  citation named earlier in the same paragraph (a paragraph boundary is a
  blank line), with no further check on the two ranges' relationship. A
  gate-cleared candidate with no full citation earlier in its own
  paragraph is reported `short-form-unbound` (notice), not silently
  skipped; a candidate the gate rejects is dropped before binding is ever
  attempted and produces no finding of any kind. Only a range form is
  recognised (`:580-588`); a bare single number (`:5`) is not, since it is
  too easily an unrelated enumeration marker (e.g. a numbered list) rather
  than a citation. Never collected at all inside a fenced/indented code
  block, an inline code span, or a Markdown table row. Reserved files
  (`index.md`, `log.md`) are excluded from short-form matching: they are
  append-only narrative journals that routinely describe historical "old
  :N-M -> new :X-Y" line-number deltas as prose, not live citations
  against current content; full/continuation citations in reserved files
  are unaffected. A bare parenthesized range `(N-M)` is deliberately NOT
  collected as a short-form citation at all -- see "Fixed" below for why.
  See "Short-form citations" in the README for the full shape/exclusion
  rules and their known limitations.
- `citations-resolve` now additionally checks, for a short-form citation's
  range into a test file (`.test.ts`/`.spec.ts`, and the `.js`/`.mjs`
  equivalents), that the range starts on a `describe(`/`it(` head line
  (`test-range-start-not-head`, a **warning**) and ends on a matching
  closing `});` line (`test-range-end-not-closing`, a **notice**: a
  correct start with a short end is also consistent with a deliberate
  partial citation, not necessarily drift).
- `citations-resolve` now additionally checks, for any short-form
  citation's range into a Markdown target, whether its start or end line
  is a bare bracket (`)`, `]`, `}`, `(`, `[`, `{`, optionally with a
  trailing `,`/`;`) or a bare code-fence delimiter -- a common signature of
  a boundary that drifted onto structural punctuation rather than real
  content. This is a **notice**, not a warning (`markdown-range-boundary-bracket-or-fence`):
  mechanical verification of "is this still the same block" is far less
  reliable for prose than for code brace structure. A range starting on a
  genuine *opening* fence line is exempted from the fence-as-drift-signal
  part of this check: citing a fenced block starting at its own opening
  delimiter is the natural, correct way to cite it.
- `citations-resolve` now supports an optional **anchor** on a full
  citation: `` `path:N-M#anchor` `` (e.g. `` `CHANGELOG.md:50-144#0.24.0` ``),
  closing a gap the range/blank/closing-brace checks above cannot: a
  CHANGELOG.md that grows by insertion at the top shifts every later
  entry's absolute line numbers on every release, so a citation that lands
  15 lines off in the wrong release section is exactly as green as before
  the shift (the motivating case: 16 `docs/okf/*.md` -> `CHANGELOG.md`
  citations in this repo's own `orchestrator-workflow` bundle, migrated to
  this form as part of the same change -- see that package's CHANGELOG).
  Two forms, told apart by the anchor text itself:
  - **Heading form** (bare/unquoted, e.g. `#0.24.0` or `#[0.24.0]`): the
    citation's nearest *enclosing* Markdown heading must contain the
    anchor text, and no heading of the same or shallower level may start
    before the range's end line -- i.e. the heading must enclose the
    *whole* range, not merely precede its start. Deliberately capped at
    heading level 2: a Keep-a-Changelog `CHANGELOG.md` nests `## [x.y.z]`
    release headings around identically-named `### Added`/`### Changed`/
    `### Fixed` subsections repeated in every release, so "nearest heading
    of any level" would make this check nearly useless (it would match the
    wrong release's own `### Changed` just as readily as the right one's);
    deeper subsection headings are transparent to the search instead. The
    anchor text itself matches word characters, `.`, and `-`, but never
    starts or ends on a `.`/`-`, so a trailing sentence period or a
    following `,`/`)` is never captured as part of it, and a hyphenated
    token (`0.24.0-rc1`) is captured whole rather than truncated at the
    first hyphen. A `#`-led comment line inside a fenced code block in the
    *target* is excluded from the heading search on both ends of the
    enclosure check, the same way a citing doc's own fences are already
    excluded from short-form matching. Mismatch is reported as
    `anchor-heading-mismatch` (wrong section) or
    `anchor-heading-does-not-enclose` (right section, but the range runs
    past its end); no heading at all precedes the citation is
    `anchor-heading-not-found`. All three are **warnings**.
  - **String form** (double-quoted, e.g. `#"reproduction requirement"`):
    the anchor text must occur, verbatim, on at least one line of the
    cited range itself -- "occurs inside it" rather than "encloses it", so
    this form also works against a non-Markdown target where "enclosing
    heading" has no meaning. The quoted text cannot cross a line break or
    a backtick, so an unterminated opening quote fails to parse as an
    anchor at all instead of greedily consuming everything up to some
    unrelated later quote character in the document -- which would
    otherwise silently hide every citation in between from this rule
    entirely. Mismatch is `anchor-not-found-in-range`, a **warning**.
  Anchors are full-citation-only (a continuation or short-form citation
  never carries its own path to hang one on) and strictly additive: the
  `#anchor` suffix is optional, so an existing anchorless citation matches
  and is checked exactly as before. Three rejected alternatives: embedding
  the literal heading markup (`` #"## [0.24.0]" ``) was rejected as reading
  worse in prose for no additional precision over the shorter heading-form
  token; a detached anchor elsewhere in the sentence was rejected as
  needing a second, unparseable-without-a-new-grammar citation site that
  is easy to leave behind when a sentence is edited later; a named-capture
  slug matching `sources-fresh`'s YAML shape was rejected because it would
  require a second citation site (frontmatter plus prose) to stay in sync,
  the exact class of drift this rule exists to catch.
  **Known limitations:** the heading form's containment check is a plain
  substring match against the heading's raw text, not a token-boundary
  match (an anchor `0.1` matches a heading containing `[0.10.0]`); this is
  a deliberate mechanical simplification, not a semantic guarantee. The
  heading form also runs against a target's raw lines regardless of file
  type, so a `# comment` line in a `.yml`/`.json` target is matched as a
  heading; restricting the heading form to `.md` targets is left as a
  known limitation rather than implemented in this change.
  **Measured** (this change; see the PR for the full mutation-probe log):
  the migrated `orchestrator-workflow` bundle (3 docs, 16 anchored
  citations) reports the same 0 errors / 13 warnings / 22 notices with the
  anchors present as without them (0 true findings, since all 16 were
  already correct; 0 false positives from the new check, in this corpus).
  A read-only sample against `agent-grounding/docs/okf` (not migrated to
  this form, out of scope for this change, and carrying no anchors at all)
  serves as a backward-compatibility check rather than a false-positive
  measurement of the anchor check itself: it reports 0 anchor findings,
  confirming an anchorless corpus is unaffected, as expected from the
  backward-compatible design. Two mutation probes against the
  `orchestrator-workflow` bundle: shifting one migrated citation's range
  into its neighbouring release section raised the warning count from 13
  to 14 (`anchor-heading-mismatch`), reverted to 13 clean; inserting an
  8-line dummy entry at the top of that package's `CHANGELOG.md`
  (simulating a normal release-note insertion) raised the warning count
  from 13 to 29, flagging all 16 migrated citations as
  `anchor-heading-mismatch` (the historical failure mode this change
  targets), reverted to 13 clean.

### Fixed

- The test-file block-boundary check above previously applied only to
  paren-form short forms, on the documented theory that a colon-form short
  form inside a compound `path:N-M, :X-Y, :Z-W`-style list marked an
  approximate detail location rather than a block citation. Reviewing that
  claim by sampling this rule's own dogfood bundle -- replacing the
  paren-only gate with an unconditional check locally raised the dogfood
  finding count from 1 to 14, and reading a sample of the new findings
  against both the citing prose and the cited file showed every one was a
  whole cited block shifted by the same constant line offset, i.e. real
  drift the carve-out was hiding for the dominant colon-form syntax, not a
  granularity convention. The carve-out is removed; see the new
  warning/notice severity split above for how a wrong start (strong drift
  evidence) and a wrong end (also consistent with a deliberate partial
  citation) are now told apart instead of one gating the whole check by
  syntax form.
- `short-form-unbound` previously fired at warning severity, so an
  unrecognised bare `N-M` range anywhere in ordinary prose (a year range,
  a port range, a small plain-English number range) could fail a
  consumer's `--strict` run. It is now a notice.
- Short-form matching previously scanned fenced code blocks, indented code
  blocks, Markdown table rows, and (partially -- only a match directly
  touching a backtick was excluded) inline code spans for bare ranges. All
  four are now excluded from short-form matching entirely.
- The README stated the test-file block-boundary check applied "for a
  paren-form short form only", including for the Markdown notice; the
  Markdown notice was never actually gated that way in code (the CHANGELOG
  already said so correctly). Both are now stated accurately and
  consistently (moot for the test-file check specifically, now that its
  paren-only gate is removed).
- The `short-form-unbound` message ("no target document named earlier in
  this paragraph") was inaccurate for a paragraph that does name a target
  document but without a `:N` line number (e.g. this rule's own dogfood
  target, `log.md`, narrating historical deltas): the target document was
  named, `CITATION_RE` just never matched it as a full citation. Reworded
  to "no full `path:N` citation earlier in this paragraph to bind to".
- Three successive rounds tried to separate a real short-form citation
  from ordinary prose that merely contains an N-M-shaped number pair by
  deciding from the range's *values*: an inverted-pair/span-cap check,
  then a year/well-known-port plausibility gate, then a
  containment-or-adjacency check against the paragraph's last full
  citation (`isContainedOrAdjacent`, now removed -- there is no longer a
  second value-shape filter layered behind the gate). All three were
  defeated by the same class of false positive: a doc with
  `src/t.test.ts:3-7` followed by "covers phases (1-2), (2-4), and (5-6)"
  produced two false `test-range-start-not-head` warnings under the
  containment/adjacency version, because every real paren-form citation
  this rule was ever built against has the identical shape
  `<English word> (N-M)` as ordinary prose -- there is no lexical signal
  that tells them apart. The bare parenthesized form `(N-M)` is therefore
  no longer collected as a short-form citation candidate at all. Measured
  against this rule's own dogfood bundle
  (`packages/orchestrator-workflow/docs/okf`), a compiled copy with paren
  collection disabled produced an identical finding count to one with it
  enabled (39 findings / 17 warnings / 22 notices either way) -- dropping
  it cost nothing.
- The colon form does not have the paren form's problem, but still needs
  a gate to avoid the same false-positive class: a candidate `:N-M` is
  now collected only when the nearest preceding non-whitespace text is a
  serial connective -- `,`, `;`, `(`, or the word `and`/`or` -- and, once
  collected, binds unconditionally to the paragraph's last full citation
  (the containment-or-adjacency check above is gone; a bound candidate is
  simply checked, with no further gate on the two ranges' relationship).
  Measured over the 137 markdown files in this repo: 37 bare `:N-M`
  occurrences preceded by whitespace or punctuation, 29 of them
  serial-connective-preceded, and all 29 are genuine citations (13
  preceded by `(`, 12 by a comma, 4 by `and`) -- the comma is
  load-bearing at 12 of 29, so the gate is not narrowed to `(` and `and`
  only. The 8 non-serial occurrences the gate correctly excludes are this
  package's own README quoting false-positive examples (now removed from
  the README along with the plausibility-gate description they
  illustrated), this rule's own test fixture, and `docs/okf/log.md`'s
  "old :N-M -> new :X-Y" delta narration (a reserved file, already
  skipped regardless of the gate). Documented residual, not fixed: a
  prose shape where the serial connective happens to precede a bare range
  that is still not a real citation (e.g. "the exposed ports, :80-443,
  stayed open") still binds and can produce a false warning; not observed
  anywhere in the 137-file corpus.
- Net effect on this rule's own dogfood bundle
  (`packages/orchestrator-workflow/docs/okf`): 49 findings / 16 warnings /
  33 notices (previous round, containment-or-adjacency) -> 39 findings /
  17 warnings / 22 notices (this round). The delta is exactly the 11 false
  `short-form-unbound` notices the containment/adjacency gate was
  producing disappearing, plus exactly one warning appearing:
  `init.ts:538-569 (short-form)`, `closing-brace-start-line` -- see "Known
  finding" below, this is a real, previously-suppressed finding, not a
  new false positive. All findings present before this round's gate
  change are unaffected.

### Known finding

Dogfooding this change against `packages/orchestrator-workflow/docs/okf`
surfaces citation drift beyond the single pre-existing one already known
(`install-fence-mechanics.md`'s `init.ts:538-569`, a short-form landing on
a lone closing brace, restored to a warning by this round's gate change --
see "Fixed" above): a compound colon-form list in the same doc, citing
`test/init.test.ts`'s `describe("tier variants (\`--tiers\`)")` block,
names 15 short-form sub-ranges. 13 of them produce a citations-resolve
finding (12 `test-range-start-not-head` warnings, 1
`test-range-end-not-closing` notice on `:1229-1265`); 11 of those 13 are
exact-length blocks shifted by a constant offset from their real
`describe`/`it` block (+33 lines for three of them, +116 for the other
eight -- consistent with roughly two rounds of content having been
inserted earlier in the same block without the rest of the list being
re-numbered). The other 2 of the 13 do not fit that pattern: `:1229-1265`
is at offset 0 (its start line is the real block head) but cites a
37-line span against a real 70-line block that grew; `:1636-1725` cites a
90-line span against a real 91-line block. Of the 2 remaining
citations that produce no finding at all: `:1170-1227` is genuinely
correct (not drifted); `:1614-1626` is drifted by the same +116 pattern
as the 8 above but produces no finding -- a known, inherent blind spot of
this mechanical, non-semantic checker: its cited start line coincidentally
lands on a real (but different) `describe`/`it` head, and its cited end
line coincidentally lands on a real (but unrelated, nested) closing
`});`, so the check cannot distinguish it from a correct citation. Fixing
any of these citations is out of scope for this change (no content fixes
to consumer-bundle citations).

Separately, the reserved-file carve-out (see "Fixed" above) leaves
genuine short-form citations in `index.md`/`log.md` completely unchecked.
The current dogfood bundle has four such citations, around
`log.md:362-370`.

## [0.5.0] - 2026-08-22

### Added

- New rule `citations-resolve`: for docs with a repo root, flags a
  `` `path:N`/`path:N-M` `` citation (and its `` `:N` ``/`` -`M` ``/`` (`N`) ``
  continuations) whose target file is missing, whose range is inverted or
  exceeds the file, or whose start line is blank or (for a non-markdown
  target) only a closing brace. Ported from agent-grounding's
  `scripts/okf-citations-resolve.mjs` (agent-grounding PR #185), a
  repo-local spike that closed a gap `sources-fresh` cannot: `sources-fresh`
  only compares a doc's `sources` list against file mtimes, so it is
  structurally blind to an edit that shifts line numbers inside a still-fresh
  source file. `citations-resolve` gives every repo consuming okf-kit this
  check without copying the script. See "Citation resolution
  (citations-resolve)" in the README. Not ported: the original's
  `docs/testing`-file expansion (an agent-grounding-specific convention, not
  part of the OKF spec, and not exercised by the ported tests) -- this rule
  only scans the docs already loaded for the bundle being checked.
  `citations-resolve` findings are warn-level: an existing `okf-kit check
  --strict` run that was previously green can now fail once this version is
  picked up, purely from this rule's new warnings, with no other change to
  the bundle. Two path-resolution refinements differ from the
  agent-grounding original: (1) a bare filename with no `/` (e.g.
  `README.md`) now tries the citing doc's own directory and each ancestor
  directory up to the repo root, nearest first, before falling back to a
  plain repo-root-relative lookup, so a package-level file is not shadowed
  by a same-named file that happens to also sit at the repo root; (2) a
  `` `path:N` `` match that starts at column 0 of its line, right after a
  previous line ending in `-`/`–`, is treated as the phantom tail of a
  filename hard-wrapped across the line break and skipped, instead of being
  checked (and typically flagged `missing-file`) as its own citation.

## [0.4.0] - 2026-08-13

### Changed

- `sources-fresh` no longer reports STALE when the doc file's own last-commit
  time is at or after the source's last-commit time, in particular when doc
  and sources landed in the same commit. Squash-merge PRs that ship a doc
  re-stamp together with its changed sources previously made every such doc
  stale-on-arrival: the merge gave all sources a commit time later than any
  frontmatter timestamp set before the merge. The frontmatter timestamp
  remains authoritative when a source changed after the doc's last commit,
  and for docs without git history (e.g. uncommitted) the behavior is
  unchanged. Accepted limitation (documented in the README): any commit
  touching the doc suppresses staleness for all sources changed before it,
  not only for same-commit sources.
