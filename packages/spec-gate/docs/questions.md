# Questions, answers and status

The three state verbs for `questions.json`. The file format (a `questions`
list and an optional `answers` list, at most one answer per question, and an
optional `recommended` option with a one-line `recommended_reason`, allowed
on any question of any class; the full lint profile warns when a question
carries no recommendation or a recommendation with no reason) is in
[docs/formats.md](formats.md); the lint rules that read answers
(`residual-open`, `dc-unanswered`, `dc-self-reported`, `dc-provisional`,
`question-budget`, `question-recommendation`) are in [docs/lint.md](lint.md). All three verbs read
every file through the
lint's hardened reader, so a link, a non-regular file, a file over 4 MiB or
non-UTF-8 text is refused as a named error (`input-missing`,
`input-not-regular`, `input-too-large`, `input-not-utf8`).

When the translator asks is a rule of its role, in [roles.md](roles.md): an
open behaviour choice a user can observe, which no request line or repository
path settles, is a question and never a default.

## The frontier: every unanswered question

The format has no field by which one question depends on another, so the
frontier of a spec is exactly its unanswered questions: a question is open
until it has an answer, whatever else is open. `questions` lists them in
numeric ID order (`QN-2` before `QN-10`), each with the fields exactly as the
file holds them, and counts them. A question with a provisional answer is
answered, so it is not on the frontier; the `provisional` count tells how many
such answers there are.

## `spec-gate questions <spec-dir>`

Prints one JSON line (`spec-gate-questions/1`) and writes nothing:

- `spec`: the `spec.md` frontmatter id; `spec.md` is required.
- `questions`: the unanswered questions, numeric ID order.
- `counts`: `total`, `answered`, `unanswered`, `blocking_unanswered` and
  `provisional` (the answered questions whose current answer is provisional).
- `gate_version`: the version of the spec-gate that wrote the report, always the
  last field.

A `questions.json` that is absent is no questions. Exits 0 with no unanswered
question, 1 with at least one listed, and 2 on a usage error or a file that
does not load.

### A comment draft: `--comment-draft <file>`

The open questions have to be asked where the people are, and the usual place
is one comment on the issue the source came from. `--comment-draft <file>`
writes those same questions, in the same numeric ID order, to `<file>` as
Markdown, and posts nothing: a person reads the file, pastes it as a comment,
and the answers come back one at a time through
`answer --channel comment --comment-url <url>`.

The draft holds one section per question: its ID as a heading, the target, the
class and whether it blocks, the question, its options with their consequences,
and its recommendation with its reason when it has one. An option label goes
into a code span whose backtick run is longer than any backtick run inside the
label (with one padding space when the label itself begins or ends with a
backtick, or begins and ends with a space), so a label with backticks stands as it is. It opens
with the spec ID and one line saying to answer one question per comment and to
name the question's ID in the answer, which is what makes a comment answerable
by `answer`. An answered question is not in it, and with no unanswered question
nothing is written at all.

A person must read the draft before posting it: the question text comes from an
untrusted `questions.json`, and `@mentions`, `#123`-style issue references and
images in it are live on GitHub the moment the comment is posted, so the poster
decides what the draft sends (the verb itself never posts).

The file must not exist: a comment draft is only ever written to a new file, so
a run never overwrites a draft someone has already started to answer, and a
link there is refused the same way. The refusal exits 2 and leaves the file as
it was. Writing a draft changes no file of the spec directory, and the exit code
is still what the report alone gives.

## `spec-gate answer <spec-dir> <question-id> ...`

Appends one answer to `<spec-dir>/questions.json`. It refuses, writing
nothing, unless the spec directory is `<root>/<name>` (`specs/<name>` by default; the root is `specs_root` of the working tree's `.spec-gate/config.yaml`, see [formats.md](formats.md)), `questions.json` loads,
and the `spec.md` status is `draft`: an answer is recorded only while the
spec is a draft (see the digest note in [docs/digest.md](digest.md),
which keeps `questions.json` out of the digest). The file is replaced through
a temporary file renamed into place, keeping an existing file's permission
bits.

`answer` holds the lock of the spec directory from before it reads
`questions.json` until after the write, so of two calls at once one records its
answer and the other is refused (`spec-dir-locked`); a `questions.json` changed
by hand in between is refused and kept as it is. The lock works on one machine,
a killed run leaves `.<name>.spec-gate-lock` beside the spec directory for a
person to delete, and an editor takes no lock (see
[commands.md](commands.md#the-lock-of-the-verbs-that-change-a-spec-directory)).

One answer of `--answer <text>` or `--accept-recommended` exactly (or
`--confirm` alone, see below), plus `--channel <file|chat|comment>` and
`--author <login>`:

- `--answer <text>` is the free answer; `--option <label>` says which option
  label it chose and must be a label of that question.
- `--accept-recommended` answers with the question's `recommended` label
  (the `option` field carries the same label). It answers a question of any
  class that has a recommendation, which the format leaves optional; it is
  refused on a question without one, and it never takes the first option.
- `--comment-url <url>` records the comment that carries the answer; it is
  only allowed with `--channel comment` and must be an `https:` URL.

A working answer is recorded with `--provisional`, and `--until <text>` (one
line, needs `--provisional`) says what it waits for. It is stored as
`provisional: true` and `until` on the answer in `questions.json` and never in
`spec.md`, so the digest does not change. The rules for the one current answer
of a question:

- A provisional answer may be answered again. The new `answer` call (with or
  without `--provisional`) replaces it and moves the replaced answer into the
  new answer's `history`, oldest first, each entry the full earlier answer
  without a history of its own. The new answer takes the new call's channel,
  author and time.
- `--confirm` makes the provisional answer final: it keeps the answer text and
  `option`, drops `provisional` and `until`, records the `--channel`,
  `--author` (both still required), optional `--comment-url` and the time of
  the confirming call, and appends the provisional answer to `history`.
  `--confirm` takes no `--answer`, `--accept-recommended`, `--option`,
  `--provisional` or `--until` (`confirm-conflict`). `--until` without
  `--provisional` is refused first as `until-without-provisional`, also
  together with `--confirm`.
- A final answer is never replaced: `answer` on it is refused as
  `already-answered`, and `--confirm` on a final or an unanswered question is
  refused as `not-provisional`.

While a decision rests on a provisional answer, the lint rule `dc-provisional`
warns about it under `--final` and at `proposed`; it is acknowledged through
`acks.yaml` like `dc-self-reported`, and warnings do not stop `propose` or
`approve-check`.

Provenance is set by code, never typed: `channel` and `author` come from the
flags, and `time` comes from the clock, as a UTC second with a trailing `Z`.
There is no flag or environment override for the time. `--accept-recommended`
on an answer that keeps no `comment_url` is still reported by
`dc-self-reported`: a decision backed only by a self-reported answer has
nothing checkable behind it.

A refusal exits 2 and names its reason: an unknown question, an already
answered one, an `--option` that is not a label, `--accept-recommended`
without a recommendation, both or neither of `--answer` and
`--accept-recommended`, an empty answer or author, a `--comment-url` without
`--channel comment` or not `https:`, an `--until` without `--provisional` or
an empty one or one with a line break or a control character
(`until-invalid`), `--confirm` together with an answer, option, `--provisional` or
`--until`, `--confirm` on an answer that is not provisional, a missing, non-regular or invalid
`questions.json`, a status that is not `draft`, a directory that is not
`<root>/<name>`, a `.spec-gate/config.yaml` in the working tree that cannot
be read or is not valid, a lock another run holds, or a write that fails.

### Serialization

`answer` rewrites the whole file deterministically: a fixed key order,
two-space JSON and a trailing newline, so `parseQuestions` of the written text
deep-equals the document that produced it and two runs on one document give
byte-identical files. An answer's keys are `question`, `answer`, `option`,
`channel`, `author`, `time`, `comment_url`, `provisional`, `until` and
`history`, in that order, with absent ones left out; a `history` entry uses the
same order without `history`.

## `spec-gate status <spec-dir>`

Prints one offline JSON line (`spec-gate-status/1`), reads no git, writes
nothing: the id, the `status`, the `path` as given, the triage class as the
file stored it and as `src/triage/` derives it with its `profile`, the
question counts (with the `provisional` count), the open residuals, the bindings counted by status together
with the test-plan rows that hold no binding, the `bindings.log` entry count
and propose commit, the ack count, and the cold-read outcome `coldread` read
from the work tree's `review/coldread.md`: `{round, open}` with null for the
key the file leaves out, absent when there is no cold read. It ends with
`gate_version`, the version of the spec-gate that
wrote the report.

A file that does not load is reported as `null` and names its code in an
`errors` list; `error_details` repeats the same list, entry by entry, as
`{code, file}` objects naming the spec-dir-relative file each error came
from (`spec.md`, `testplan.yaml`, `questions.json`, `triage.json`,
`bindings.yaml`, `bindings.log`, `acks.yaml`, `review/coldread.md`). The two lists always have the
same length and order. An optional file that is simply absent is not an
error: a draft with no `triage.json` reads as no class, and a spec not yet
proposed with no `bindings.log` reads as zero entries. Exits 0 for a report
and 2 on a usage error or a directory that is not one.

## Exit codes

| verb | 0 | 1 | 2 |
| --- | --- | --- | --- |
| `questions` | no unanswered question | at least one listed | usage error, a file that does not load, or `--comment-draft` on a file that exists |
| `answer` | the answer was written | (none) | any refusal |
| `status` | a report | (none) | usage error or a directory that is not one |

The code lives in `src/state/answer.ts`, `src/state/questions.ts` and
`src/state/status.ts`.
