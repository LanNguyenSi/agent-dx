# Triage class derivation

The discoverer writes six yes/no/unknown fields and a list of blocking
unknowns into `triage.json`. The `triage` verb derives one class from them
and writes `class` and `rule_version` back. This page holds that rule. The
table lives as data in `src/triage/rules.ts` (`TRIAGE_RULE_TABLE`); the
version is `TRIAGE_RULE_VERSION`.

## Rule version

The rule is version `1`. `rule_version` written into a file is the version
that derived the class, so a reader can tell which table produced it. Any
change to the table below bumps this number.

## The truth table

The first matching row wins, in this order.

| Order | Class            | Condition                                                 |
| ----- | ---------------- | --------------------------------------------------------- |
| 1     | `unsuitable`     | `code_related` is `no`, or `scope_within_request` is `no` |
| 2     | `decision`       | `core_is_decision` is `yes`                               |
| 3     | `split`          | `single_goal` is `no`, or `multiple_repos` is `yes`       |
| 4     | `clarify`        | `blocking_unknowns` is not empty                          |
| 5     | `no-spec-needed` | `trivial` is `yes`                                        |
| 6     | `actionable`     | otherwise                                                 |

`row` in the report is the order number of the row that decided.
The report ends with `gate_version`, the version of the spec-gate that wrote it.

## Unknown precedence

Rows 1 to 3 are read in order, and each is evaluated in two steps.

- A row fires when its condition is true with the known values; that class
  decides and the unknown fields are empty.
- A row that does not fire but would fire for some value of a field it reads
  (that field is `unknown`) forces `clarify`, and that row is the deciding
  row. An unknown in rows 1 to 3 never leads to `actionable` and never lets
  a later row decide. `unknown_fields` lists every `unknown` field among
  `code_related`, `scope_within_request`, `core_is_decision`, `single_goal`
  and `multiple_repos`, in that order, not only the fields of the deciding
  row; `row` stays the deciding row. For every other result `unknown_fields`
  is empty.

So `code_related` = `no` with `single_goal` = `unknown` is `unsuitable`: row
1 fires before row 3 is reached. And `code_related` = `unknown` with
everything else clear is `clarify` at row 1, with `unknown_fields`
`["code_related"]`. `core_is_decision` = `unknown` with `single_goal` = `no`
is `clarify` at row 2: the unknown sits in row 2, so row 3 never decides.
With `code_related` = `unknown` and `multiple_repos` = `unknown` the
deciding row is 1 and `unknown_fields` is
`["code_related", "multiple_repos"]`.

`trivial` = `unknown` counts as not trivial, so row 5 does not fire on it;
an unknown `trivial` forces nothing, and `actionable` results when no earlier
row applies.

## The profile each class leads to

`profileForClass` maps a class to the spec profile it leads to. The classes
that end with no spec have no profile.

| Class                                        | Profile |
| -------------------------------------------- | ------- |
| `no-spec-needed`                             | `light` |
| `actionable`                                 | `full`  |
| `unsuitable`, `decision`, `split`, `clarify` | none    |

## After clarify

`clarify` ends the run, from either cause (an unknown field of rows 1 to 3 or
a non-empty `blocking_unknowns`). The person answers the open points by
amending the ticket, then runs a plain new intake of the amended ticket under
a new spec id: `spec-gate intake file <amended ticket> --id <new-id> --repo
<repo>`, with the same remaining options as the first intake. The discoverer
and the triage run again on the new id. The old spec directory is not reused,
and `--carry-from` does not apply: it carries a greenfield draft spec only,
and needs the same ticket bytes. The old directory stays as a record, or the
person deletes it before the spec pull request; that pull request holds the
spec directory of the new id, so the old directory is
never part of it unless it is committed on purpose. `unsuitable`, `decision`
and `split` end the run without this way back.

A discoverer marks a point as blocking only when no safe spec can be written
without it. A choice between behaviours is not a blocker: it goes to the
translator as an open question, which asks it in `questions.json`.

## Writing triage.json

The verb never edits `triage.json` in place. It writes the new content to a
temporary file next to it, created exclusively, gives it the permission bits
of the original (setuid, setgid and sticky are dropped), and renames it over
`triage.json`. The rename replaces the file, so a hard link to the old
`triage.json` keeps the old content. A symlinked `triage.json`, or a `<spec-dir>` that is itself a symlink, is
refused before anything is read. On
any failure the original stays unchanged, and the temporary file is removed
only if this run created it.

The verb holds the lock of the spec directory from before it reads
`triage.json` until after the rename, so a second run on the directory is
refused, and a `triage.json` changed by hand in between is refused and kept as
it is; both exit 2. The lock works on one machine, a killed run leaves
`.<name>.spec-gate-lock` beside the spec directory for a person to delete, and
an editor takes no lock (see
[commands.md](commands.md#the-lock-of-the-verbs-that-change-a-spec-directory)).

## Exit codes

The exit codes follow the same 0/1/2 scheme as `lint`, with one difference:
a `triage.json` that cannot be read (missing, a directory, a symlink, any
other file that is not a regular file, unreadable, too large, not valid UTF-8)
exits 2 here, where `lint` reports it as a finding with exit 1.

The verb reads the file with the checks of the lint's file reader: the size is
taken from the open file before any byte is read, and a file of more than 4,194,304 bytes
(4 MiB) is refused unread; the bytes are then decoded as UTF-8 and any invalid
sequence refuses the file, inside a JSON string or outside one. Nothing is
decoded lossily, so a file the verb could not read exactly is never written
back. A file of at most 4 MiB goes on to the format parser, which accepts at
most 1,048,576 characters: a longer text is a format error (exit 1), not a
size refusal. A UTF-8 byte order mark at the start is kept as a character and
makes the file fail as not JSON (exit 1).

The verb exits 0 when it wrote the class and printed the report. It exits 1
when `triage.json` was read and is not a valid `triage.json` (not JSON, more
than 1,048,576 characters, or a field the format rejects): the parser's errors
go to stderr, one line each, and the file is unchanged. It exits 2 when the run
could not read or write the file (a missing `triage.json`, a file that cannot
be read, a file over 4 MiB, a file that is not valid UTF-8, a symlinked
`triage.json` or `<spec-dir>`, a write that is refused, a lock another run
holds) and on a usage error (a
missing argument, an unknown option): one line goes to stderr and the file is
unchanged; the line names the reason (`is not valid UTF-8`, or `bytes, the
limit is 4194304`). A script that tested for exit 1 alone now sees 2 in the
second group.
