# Digest

`spec-gate digest <spec-dir> [--repo <path>] [--probe-commands <path>]` prints one line, `sha256:<64
lower-case hex digits>`, the digest of the normative layer of a spec. The
digest is not stored in any file. A pull request, a cold read and the
implementation workflow refer to a spec by this value, and a later step
recomputes it to find out whether the normative layer changed.

The code lives in `src/canonical/`. `computeSpecDigest` is the whole
operation; `buildDigestInput` and `computeDigest` are its pure parts.

## What goes in

All of it is read through the parsers in `src/formats/`; nothing is parsed a
second time.

From `spec.md`:

- the frontmatter's `id`, `base_commit`, `commands_ref` and `retired_ids`
  (the spec's name is part of what is signed off, so renaming a spec changes
  its digest; retired IDs are normative too: adding, removing or changing
  one changes the digest);
- `GOAL`;
- every `AC` with its text, `source` and `owner`;
- every `NG` with its text and `paths`;
- every `DF` with its text, `reason` and `affects_behavior`;
- every `DC` with its text, `question` and its whole `provenance` block
  (`channel`, `author`, `time`, and `comment_url` when present);
- every `RS` with its text, `class`, `status` and `question` when present;
- the source-ledger assignment: for every `SL` its source line ID, its
  targets, whether it is `out`, and the reason of an `out` entry.

From `testplan.yaml`: every field of every row whose layer is `normative`
in the field-to-layer table (`FIELD_LAYERS`, see `formats.md`). The digest
code asks that table; a field added there as normative joins the digest
without a change to the digest code.

From the repository: the argv list of each command that a normative
test-plan field refers to. Today that is `check_command_ref`. The entry is
looked up by name in `.spec-gate/commands.yaml` as it is at the commit
`commands_ref` names, read from git's object database with `git ls-tree`
and `git cat-file`. The entry must be a regular file (git mode 100644 or
100755): a symbolic link, a submodule and a directory are refused, because a
link would bind the text of the link and not the file it points at. The file in the work tree, the head of any branch and any
later commit are never read. The package starts `git` with an argument list
and without a shell, and never runs anything the repository holds.

Not referenced by a normative field, and so not in the digest as an argv
list: the `discovery` command and the command that uses `{selector}`, which a
runner picks without a reference. They are still bound to the digest through
`commands_ref`, the commit they are read at.

## What stays out

- `status` and `superseded_by` (so `propose` does not change the digest),
  and the frontmatter `source`;
- the title line and the whole Context section, which the parser does not
  expose;
- line numbers and the order of lines, attributes and keys;
- `bindings.yaml`, `bindings.log` and `acks.yaml`, which are never opened;
- every informative field (`notes`) and every binding field;
- the cold read;
- everything under `source/`, `questions.json`, `triage.json` and `evidence/`;
- every command entry that no normative field refers to, and every later
  version of the commands file.

A change to any of these leaves the digest as it was. The golden fixtures
under `test/fixtures/golden-digest/` pin each of them.

## Canonical form

The digest input is one JSON value, written by one function per section, then
serialised and hashed.

1. **Layout.** An object with the keys `format` (the constant
   `spec-gate-digest/1`), `base_commit`, `commands_ref`, `retired_ids`,
   `goal`, `acceptance`, `non_goals`, `defaults`, `decisions`, `residuals`,
   `source_ledger`, `test_plan` and `commands`. A missing optional field is
   left out, never written as `null`; a missing `GOAL` is `null`.
2. **Rows sorted by ID.** Rows of a section are sorted by the prefix of their
   ID in code-unit order, then by the number in the ID as an integer, so
   `AC-2` comes before `AC-10`. The same order applies to lists that are sets
   of IDs: `retired_ids`, an `AC`'s `source`, a source-ledger entry's
   `targets` and a test-plan row's `covers`. The `paths` of an `NG` are a set
   too and are sorted by code units. `steps` of a runtime row is a sequence
   and keeps its order; so does every argv list.
3. **Whitespace.** Only prose is normalised: in a prose field, each run of
   the ASCII characters space, tab, line feed, carriage return, form feed and
   vertical tab becomes one space, and a space at either end is removed.
   Other Unicode space characters inside a text are kept, so a change to one
   of them changes the digest. Every other value is used exactly as the parser
   returns it: two values that differ only in whitespace, inside or at the
   ends, are different values. No other normalisation is applied (no case
   folding, no Unicode normalisation).

   In the spec, `text` of every item and the `reason` of a `DF` or an `out`
   source-ledger entry are prose. Everything else is exact: IDs, the commit
   IDs, `owner`, `paths`, the `provenance` fields `author`, `time` and
   `comment_url`, and every argv element.

   In the test plan the class of each normative field is data, in
   `PLAN_FIELD_CLASSES` (`src/canonical/digest.ts`):

   - prose test-plan fields: `claim`, `oracle`, `level`, `seam`,
     `red_reason`, `baseline`, `threshold`, `check`, `probe_hint`;
   - exact test-plan fields: `id`, `covers`, `kind`, `check_command_ref`,
     `input`, `steps`, `environment`, `verifier`, `evidence_location`, `fail_match`, `expected`, `control`, `method`,
     `runs`.

   A normative field that has no class is treated as exact, and a test fails
   until it is classified. Numbers (`baseline`, `threshold`, `runs`) are never
   normalised.

   The spec parser itself trims every Unicode whitespace character at the
   ends of an item text and of an attribute value before the digest sees it,
   so there the digest is blind to more than the ASCII rule above: a trailing
   no-break space or em space on a line does not change it. A test-plan string
   reaches the digest as the YAML parser returns it, with its ends intact.

4. **Keys.** The keys of every object are sorted as RFC 8785 says: by UTF-16
   code units. Files may list their keys in any order.
5. **Numbers and strings.** Numbers (`baseline`, `threshold`, `runs`) keep
   their JSON type: `120` and `"120"` are different values. They are written
   as ECMAScript writes them. Strings are written as JSON does, escaping only
   `"`, `\` and the characters below U+0020.
6. **Canonical JSON.** RFC 8785 (JSON Canonicalization Scheme), implemented in
   `src/canonical/jcs.ts` without a dependency, and tested against the RFC's
   examples. No whitespace between tokens.
7. **Hash.** SHA-256 over the UTF-8 bytes of the canonical JSON, written as
   `sha256:` and 64 lower-case hex digits.

A file that is not valid UTF-8 is an error and is never decoded with
replacement characters, so two different files cannot give one digest.

## Reading the inputs

`<spec-dir>` holds `spec.md` and `testplan.yaml`; both must exist (an empty
plan is written `[]`). A link, a directory or a file over 4 MiB in their
place is an error.

`--repo <path>` is the git work tree `commands_ref` is read from. Without
it the repository is the git top level of `<spec-dir>`. When both are
possible, `--repo` wins. The commands file is always resolved from the repository root, also when `--repo` names a subdirectory of the work tree. A bare repository
and a `.git` directory are not work trees and are refused (`repo-invalid`).
`commands_ref` must name a commit in that
repository whether or not a row refers to a command. It must be a full
commit ID (40 or 64 lower-case hex digits) naming a commit object itself: a
branch name, `HEAD`, a tag name, a short ID (also a 40-digit prefix in a
SHA-256 repository) and the ID of an annotated tag are refused, because each of them moves or names something else. The
read is local: an object a partial clone does not hold is reported, never
fetched. The commands file is
read only when at least one row refers to a command; a spec without static
rows has a digest even if the file is missing or broken at `commands_ref`.

## Probe mode

`--probe-commands <path>` reads the command set from a file in the work tree
instead of `.spec-gate/commands.yaml` at `commands_ref`, so that a command set
can be tried before it is committed. Everything else is read as without the
option: the repository must still be a work tree and `commands_ref` a commit
in it, but the commands file at `commands_ref` is not read. For the same
command set the digest is the one the committed file gives.

The file is read like an input of the spec directory: the path (relative to
the current directory, or absolute) must lie inside the work tree of the
repository (`probe-outside-work-tree` otherwise), every component from the
top level of the work tree down to the file must be a real directory and the
file a regular file (a symbolic link anywhere below the top level is
refused, `input-not-regular`), it must not be over 4 MiB and it must be valid
UTF-8. Whether two paths are the same directory is decided with the case the
file system reports, as for the repository check: a spelling of a component in
another case is that directory on a volume that folds case and no path at all
on a volume that does not. The stamp below names the file as it was given,
below the top level of the work tree. It is read whether or not a row refers to
a command, and parsed like the committed file
(`commands-file-invalid`, `command-ref-unknown`).

stdout stays the bare digest line. stderr gets one line that says the run
was in probe mode, names the file relative to the work tree and the
`sha256:<hex>` of its bytes, and says that the digest is not valid for
`propose`, `approve-check`, `export --format ow` or `closure`:

```text
spec-gate digest: probe mode: the command set was read from <file> (sha256:<hex>), not from .spec-gate/commands.yaml at commands_ref; this digest is not valid for propose, approve-check, export or closure
```

None of those verbs takes the option, so a probe digest is never accepted
by them: they recompute the digest from the file at `commands_ref`, and they
refuse with `probe-artefact-present` while `review/coldread.probe.md`
exists. A cold read written for a probe digest belongs in
`review/coldread.probe.md`, which only `lint --probe-commands` reads (see
[lint.md](lint.md#probe-mode)).

## Errors

Any error means no digest: nothing is written to stdout and a report goes to
stderr. The exit codes follow the same 0/1/2 scheme as `lint`: 0 with a digest,
1 for a completed run whose inputs have invalid content, 2 for everything
else. One difference: an input file that cannot be read (missing, not a
regular file, too large, not UTF-8, unreadable) exits 2 here, where `lint`
reports it as a finding with exit 1.

- Exit 1: `spec-invalid`, `testplan-invalid`, `commands-file-invalid` and
  `command-ref-unknown`. The input was read and its content is wrong: a format
  error of `spec.md`, `testplan.yaml` or the commands file, reported with the
  format layer's own codes, one line each, behind a line that names the file,
  or a row that refers to a command the commands file does not define.
- Exit 2: every other code below, which means an input that cannot be read
  (`spec-dir-invalid`, `input-missing`, `input-not-regular`,
  `input-too-large`, `input-not-utf8`, `input-unreadable`), a repository or
  commit that cannot be used (`repo-not-found`, `repo-invalid`, `git-failed`,
  `commands-ref-unresolvable`), a commands file that is not there
  (`commands-file-missing`) or a probe file outside the work tree
  (`probe-outside-work-tree`); and a usage error (a missing argument, an unknown
  option), which the option parser reports on stderr.

A script that treated every non-zero exit alike keeps working; one that tested
for exit 1 alone now sees 2 for an unreadable input, a git failure and a usage
error.

| Code                        | Meaning                                                                                                                                                           |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec-dir-invalid`          | `<spec-dir>` is not a directory, or is a symlink                                                                                                                  |
| `input-missing`             | `spec.md`, `testplan.yaml` or the `--probe-commands` file does not exist                                                                                          |
| `input-not-regular`         | one of them is a link, a directory or another non-file                                                                                                            |
| `input-too-large`           | one of them is over 4 MiB                                                                                                                                         |
| `input-not-utf8`            | one of them is not valid UTF-8                                                                                                                                    |
| `input-unreadable`          | one of them cannot be read                                                                                                                                        |
| `spec-invalid`              | `spec.md` does not parse; the format errors follow                                                                                                                |
| `testplan-invalid`          | `testplan.yaml` does not parse; the format errors follow                                                                                                          |
| `repo-not-found`            | no `--repo`, and `<spec-dir>` is not inside a git work tree                                                                                                       |
| `repo-invalid`              | the repository is not a git work tree (a bare repository or a git directory is refused), or it is not the one the `.git` entry of its work tree names (see below) |
| `git-failed`                | `git` is missing, timed out, wrote more than 4 MiB, or could not read an object (in a partial clone, an object that is not available locally; nothing is fetched) |
| `commands-ref-unresolvable` | `commands_ref` is not a full commit ID, or is not a commit object in the repository (the ID of an annotated tag is refused)                                       |
| `commands-file-missing`     | a row refers to a command and `.spec-gate/commands.yaml` is not a regular file at `commands_ref` (absent, or a link, a submodule or a directory)                  |
| `commands-file-invalid`     | the commands file at `commands_ref` does not parse or is not UTF-8; the format errors follow                                                                      |
| `command-ref-unknown`       | a row refers to a command the commands file at `commands_ref` does not define                                                                                     |
| `probe-outside-work-tree`   | the `--probe-commands` file does not lie inside the work tree of the repository; its other read problems are the `input-*` codes above                            |

The environment of every `git` call has no `GIT_*` variable of the caller, and
sets `GIT_NO_REPLACE_OBJECTS`, so that a replace ref cannot change what a
commit ID names, `GIT_GRAFT_FILE` (the null device), so that `info/grafts`
cannot either, `GIT_ALLOW_PROTOCOL` (the empty string), so that no transport
is started whatever `protocol.<name>.allow` the repository sets, and
`GIT_NO_LAZY_FETCH`, so that a read of a partial clone does not ask the
promisor remote for an object. Every call also carries four configuration
overrides before the subcommand (`safe.bareRepository=explicit`,
`core.fsmonitor=false`, `core.hooksPath` set to the null device and
`protocol.allow=never`), so that the repository's own configuration starts no
program and, with git 2.38 or newer, a bare repository is never found by
walking up from the spec directory. A git call that is stopped
by a signal is a `git-failed` error, never an exit status. A git call that runs
past its limit of 30 seconds (or of `SPEC_GATE_GIT_TIMEOUT`, a whole number of
seconds from 1 to 3600; not in 0.3.0: there only the intake verbs read it; any
other value stops the command with exit 2 before its first git call) is a
`git-failed` error whose message names the limit and the setting. The program
is the first `git` at an absolute entry of `PATH`,
started outside the repository (see [commands.md](commands.md#the-git-calls-of-every-verb)).

The repository check. Git looks for the repository from `<spec-dir>` upwards,
or from `--repo` upwards, and the one it finds is used only when all of this
holds (`repo-invalid` otherwise, the message says which part):

1. `<top level>/.git` exists and is not a symbolic link.
2. It leads to the git directory git found: it is that directory, or a
   regular file `gitdir: <path>` whose path (a relative one counts from the
   top level) is that directory.
3. The common git directory is not inside the work tree, unless it is the
   git directory and that is `<top level>/.git` itself.

Git never checks out an entry named `.git`, so nothing a spec author commits
can be the `.git` entry of a work tree: a git directory found by walking up
into committed files (`HEAD`, `objects/` and `refs/` somewhere in the tree)
fails part 1 or 2, wherever its `core.worktree` points. This closes the case
where a pull request carries a git directory of its own that the default
lookup from `<spec-dir>` would otherwise find first. Every layout git makes
itself passes: a plain checkout, a linked worktree (also one inside a bare
repository), a separate git directory outside the work tree, a submodule. The
check does not vouch for a tree that something other than git put on disk, and
a caller that cannot trust `<spec-dir>` names the checkout root with `--repo`.
A submodule passes because git made its `.git` file, but its repository is
whichever one the submodule URL names, and a pull request can set that URL: a
job that checks out submodules names the superproject root with `--repo`.

The protections rely on git 2.38 or newer: `safe.bareRepository=explicit`,
which keeps a bare repository from being found by walking up, is known since
that version, and an older git ignores it, so that only the layout check above
stands. `GIT_NO_LAZY_FETCH` (git 2.45 and newer) is defence in depth next to
`GIT_ALLOW_PROTOCOL`. The digest does not check the version.

## Golden fixtures

`test/fixtures/golden-digest/` holds a base spec directory with every
normative field and every excluded file, the repository content its
`commands_ref` names, and a table of variants. The commit ID in the base spec
is reproducible because the fixture commit is made from fixed inputs. For each
variant the table says whether the digest must change. The digests of the base
and of every changing variant are committed in `expected.json`.
`UPDATE_GOLDEN=1 npm test` writes them again after an intended change of the
digest format; the diff is then the thing to review.
