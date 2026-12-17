# Drift check

`spec-gate drift` answers one question about a merged proposed spec: since
the spec's `base_commit`, which of the paths its bindings and Non-goals name
have changed on the default branch, up to a commit you name? A binding names
the `file` and `fixtures` of a test-plan row; a Non-goal names `paths`. A
change to one of those is drift the spec cares about: a Non-goal path was
touched, or a bound test's file or fixtures moved. It is read-only and
offline: the spec, the test plan and the bindings are read from the
`--default-ref` tree through the same merged check `export` runs (see
[export.md](export.md)), never from the work tree beyond that check's
byte-equality test (without `--allow-unmerged`; with it the work tree copies
are not compared, see "Before the merge"), and the changed paths come from one `git diff-tree` of
`base_commit` with `--to` through the hardened git layer (see "Git inputs" in
[lint.md](lint.md)). It never writes and fetches nothing.

The check fails closed: it never reports "no drift" for a path set it could
not read. A range it cannot measure, a `--to` or `base_commit` it cannot
place on the default branch, and a path entry it cannot judge are refusals
(exit 2), never an empty `hits`.

## CLI

```
spec-gate drift <spec-dir> --repo <dir> --default-ref <ref> --to <commit> [--allow-unmerged]
```

| Flag | Meaning |
|---|---|
| `<spec-dir>` | the spec directory inside `--repo`; its `spec.md`, `testplan.yaml` and `bindings.yaml` are read at the `--default-ref` commit and must be unchanged in the work tree (without `--allow-unmerged`; the directory is located by name in the work tree in either case) |
| `--repo <dir>` | the trusted checkout root, as for `lint`; never discovered from the spec directory |
| `--default-ref <ref>` | the full ref name of the fetched default branch (for example `refs/remotes/origin/main`), resolved offline; the spec, test plan and bindings are read there |
| `--to <commit>` | the full id of the commit changes are measured to: `base_commit` or a descendant of it, on `--default-ref` (without `--allow-unmerged`) |
| `--allow-unmerged` | accept a `--to` that is not on `--default-ref`, to ask before the work is merged; see "Before the merge" |

Like `closure`, the verb has no help option of its own and does not stop at an
option it does not know: an unknown argument or option is refused by the verb
itself and never repeated on stderr (`spec-gate help drift` prints the help).
A `<spec-dir>` that starts with `-` is taken for such an unknown argument,
never as a directory.

The no-echo rule covers every unknown argument and option value: the refusal
names only its code and a plain sentence, never the value that was rejected.
A refusal message may still name the spec dir, the `--default-ref` ref, and a
binding or Non-goal entry it is refusing (as `closure` does); none of those is
a secret the caller may have passed by mistake.

## Preconditions

Each of these is a refusal: one line on stderr, `spec-gate: drift: <code>:
<message>`, nothing on stdout, exit 2.

| Code | When |
|---|---|
| `unknown-argument` | the command line held an argument or option the verb does not know (the verb knows `--repo`, `--default-ref`, `--to` and `--allow-unmerged`), including a `<spec-dir>` that starts with `-` (a value so given is not repeated) |
| `to-invalid` | `--to` is not a full commit id (40 or 64 lower-case hex digits) |
| `git-input-invalid` | `--repo` or `--default-ref` does not resolve, validated as for `lint`; as for `closure`, a shallow repository and several merge bases are not refused, since the range is given by `--to` |
| the export merged-check codes (`spec-dir-invalid`, `not-merged`, `not-proposed`, `spec-invalid`, `testplan-invalid`, `bindings-invalid`, `not-utf8`, ...) | the three spec files are not byte-equal in the work tree and at `--default-ref` (with `--allow-unmerged` that comparison is not made), or the spec there is not a proposed spec that parses; with `--allow-unmerged` a spec directory that is, or is reached through, a symbolic link is `spec-dir-invalid` and a directory name the git reads do not accept is `path-invalid`, as without it |
| `binding-path-not-canonical`, `binding-path-glob` | a binding `file` or `fixtures` entry export cannot judge; checked by the merged check, before any path is compared |
| `to-not-a-commit` | `--to` is a well-formed id but no commit of the repository |
| `base-untrusted` | the spec's `base_commit` is not the full id of a commit on `--default-ref`: it must be an ancestor of the `--default-ref` commit |
| `to-before-base` | `--to` is not `base_commit` or a descendant of it |
| `to-not-on-default` | `--to` is not an ancestor of (or equal to) the `--default-ref` commit; not checked with `--allow-unmerged` |
| `nongoal-path-not-canonical`, `nongoal-glob-unsupported` | a Non-goal `paths` entry is not canonical or uses a glob character other than `*` and `**`; every Non-goal path is checked whether or not any path changed |
| a git code (`git-failed`, ...) | git could not be read |

`base_commit` is read from the spec's own frontmatter. It must be a commit of
the repository and an ancestor of the `--default-ref` commit. A base the spec
put on a branch of its own is not such an ancestor, and `base-untrusted` names
that cause directly; were that base accepted, a `--to` on the default branch
would not descend from it and the same input would only be refused later, as
`to-before-base`.

## Before the merge

With `--allow-unmerged`, `--to` may be a commit that is not on `--default-ref`,
such as the tip of a work branch. The spec is still the merged one:

- `spec.md`, `testplan.yaml` and `bindings.yaml` are read from the
  `--default-ref` commit alone, and the work tree copies are neither read nor
  compared. A change of a Non-goal, of the spec or of the bindings in the work
  tree, or on the branch (a `bindings.yaml` that `spec-gate bind` changed
  there, for example), changes nothing in the report; the same goes for a
  `review/coldread.probe.md` that only the work tree holds (the probe artefact
  is looked for at the `--default-ref` commit).
- The directory is still located by name in the work tree: a spec directory
  that a branch removed or moved is refused (`git-input-invalid`, the spec
  directory is not inside the repository), and a parent of the directory below
  the repository root that is a symbolic link is `spec-dir-invalid`, so that
  a link on the branch does not make the run read another merged directory.
  Two spellings are not caught: a parent that links to the repository root
  itself, and a `<spec-dir>` with a `..` segment behind a link. Pass the
  directory without `..`, and run the check without the flag after the merge.
- The `to-not-on-default` refusal is the only one the flag lifts. Every other
  refusal stays: `base_commit` must be an ancestor of the `--default-ref`
  commit, `--to` must be `base_commit` or a descendant of it, the spec at the
  `--default-ref` commit must be proposed and hold the three files, and the
  binding and Non-goal path rules apply. A spec that is not merged is still
  `not-merged`.
- The report carries `"allow_unmerged": true` after `to`, so that nobody reads
  it as a check of merged work: `--to` may hold changes the default branch will
  never get. A report of a run without the flag has no such field and is the
  one it always was.

## What is checked

The changed paths are `git diff-tree -r --name-only --no-renames` between
`base_commit` and `--to`, both sides of a rename included (a rename is a
delete and an add, so the path it left and the path it arrived at each show),
an added or deleted path as itself. The list is not narrowed by a pathspec:
coverage is decided here, not by git. The shared `covers` rule (see
[export.md](export.md)) compares each path and each entry character for
character, so matching is exact, case- and normalisation-sensitive.

A changed path is a hit when a binding path or a Non-goal path covers it,
using the one coverage rule of `export` (`src/exporters/paths.ts`: an entry
covers the path it matches or one of the path's ancestor directories, with
`*` and `**` the only glob syntax):

- a Non-goal `paths` entry covers the path; or
- a binding `file` equals the path; or
- a binding `fixtures` entry (a directory or a file) covers the path.

A hit records every Non-goal ID whose `paths` cover it and every TP ID whose
binding covers it. A Non-goal that names no `paths` describes behaviour, is
matched against no path, and is reported under `review_only`.

## Report

One JSON line, `spec-gate-drift/1`, fields in this order:

| Field | Meaning |
|---|---|
| `format` | `spec-gate-drift/1` |
| `spec` | the spec id |
| `base_commit` | the merged spec's `base_commit` |
| `to` | the `--to` commit |
| `allow_unmerged` | only with `--allow-unmerged`, after `to`: `true`. A report without the flag holds no such field |
| `hits` | one entry per covered changed path, sorted by path: `{ "path": <p>, "nongoals": [<NG-n>], "bindings": [<TP-n>] }`, each list sorted |
| `interrupt_candidates` | the Non-goal IDs that cover at least one hit, sorted |
| `review_only` | the Non-goal IDs that name no `paths` entry, sorted; never a hit |
| `gaps` | always `["discovery-not-read"]`: see "What is not checked" |
| `gate_version` | the version of the spec-gate that wrote the report, read from its `package.json`; always the last field |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | a report with no hit |
| 1 | a report with at least one hit |
| 2 | a usage error, a refusal (see "Preconditions") or an unexpected exception; no report |

## What is not checked

- `discovery.md`: the discovery record is free text with no path grammar, so a
  change it describes is never matched against a path. This is the gap
  `discovery-not-read`; a path the discoverer named in prose but no binding or
  Non-goal names in `paths` is not reported.
- Case- or normalisation-insensitive matching: coverage compares the paths
  `git diff-tree` reports, decoded as UTF-8, character for character, so
  `Report.md` and `report.md` are different paths and only an exact match (or
  a `*` or `**` glob) covers. A file system that folds case or Unicode
  normalisation forms can change a path the spec names into a form this check
  does not match.
- Paths that are not valid UTF-8: they are decoded with replacement
  characters, so two such paths can read as the same string; a binding or
  Non-goal can only name valid UTF-8 paths.
- A Non-goal line without `paths`: it states a behaviour, not a path, and is
  matched against nothing. It is listed under `review_only` for a reader.
- The spec files themselves as drift: the merged check requires them byte-equal
  in the work tree and at `--default-ref`, so a change to them is a refusal,
  not a hit. With `--allow-unmerged` that comparison is not made: a change to
  them on the branch is neither a refusal nor a hit, and the report is about
  the spec as the default branch holds it.
- Whether a change was a good one: the check reports which named paths moved,
  not whether the change is acceptable. A Non-goal path hit is a
  `interrupt_candidates` entry for a human, not a verdict.
