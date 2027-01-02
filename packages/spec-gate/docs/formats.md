# Formats

## In one minute

A spec is a directory of plain files, `specs/<id>/`: the request as it was
filed, the triage answers, `spec.md` (goal, acceptance criteria, non-goals,
decisions, and a source ledger that gives every line of the request one fate),
`testplan.yaml` (how each criterion is proven), `bindings.yaml` (which test
proves which row) and `questions.json`. Every normative line carries a stable ID
such as `AC-1` or `TP-2`, and IDs are never reused. The parsers are strict on
purpose: an unknown key, a duplicate ID or an invisible character is an error,
not something skipped. The commits a check reads at (`base_commit`,
`commands_ref`) are set by code, never by a model.

See each file in a real spec directory, with the command that wrote or checked
it, in the [worked example](example.md). The reference below is the exact
grammar.

This page describes the files `spec-gate` reads and writes, how each one is
parsed, and which revision of each input a step reads. The parsers live in
`src/formats/`. They are pure: text (or an already decoded value) in, a
result out, with no file system or network access, and they never throw on
bad input. A parse returns either `{ ok: true, value }` or
`{ ok: false, errors }`. Every error has a stable `code`, a dotted `path`
(`TP-1.kind`, `AC-2.owner`, `[3].phase`; `$` is the document itself), a
human-readable `message` that names the field, row and kind, and, for line
oriented formats, a 1-based `line`.

## Layout

A spec lives in `<root>/<name>/` of the target repository, a directory exactly
one level below the spec root. The root is `specs` unless `specs_root` in
`.spec-gate/config.yaml` names another repository path (see "config.yaml"
below); this page writes `specs/<id>/` for the default. `propose` refuses a
spec directory anywhere else (the root itself, another directory, one deeper
inside the root), and the `bindings-log` lint rule reports one as
`spec-off-layout` at `proposed` and under `--final` (see [lint.md](lint.md));
the name of the directory is not compared with the `id`. Repo-wide settings
live in `.spec-gate/`. `intake file`, `intake github`, `propose`, the
`bindings-log` rule of `lint`, `approve-check` and `doctor` read the root
from the settings at a commit of the reference side (the commit intake
fetches, for the other verbs the `--default-ref` commit), never from the head
of a pull request; `repo-check` reads it there too, and also at the diff base
and at `HEAD`, to report a changed root; `answer`, `bind`, `coldread archive`
and `intake file --check` read it from the work tree, for placement only.
`closure` takes the spec directory it is given and reads no root, except under
`--at-head`, whose check of the bindings log reads it at the `--default-ref`
commit.

| File | Content |
|---|---|
| `specs/<id>/source/ticket.md` | the raw request, unedited |
| `specs/<id>/source/meta.json` | where it came from, a hash, the base and command-set commits |
| `specs/<id>/triage.json` | the triage fields and the derived class |
| `specs/<id>/spec.md` | goal, acceptance, non-goals, defaults, decisions, residuals, source ledger |
| `specs/<id>/testplan.yaml` | the normative checks |
| `specs/<id>/discovery.md` | the discoverer's record of the repository facts the translation relies on; read by no check and not part of the digest |
| `specs/<id>/drafts/commands.yaml` | the translator's draft of a command set, a proposal for a pull request of its own; never run, read by no check and not part of the digest |
| `specs/<id>/bindings.yaml` | the binding of each check to a concrete test |
| `specs/<id>/bindings.log` | the record of every binding change after `proposed`, written by `propose` and `bind`; committed with the spec, never ignored by git |
| `specs/<id>/questions.json` | questions and their answers |
| `specs/<id>/evidence/` | evidence envelopes written by a runner, one `TP-<n>.jsonl` per test-plan row |
| `specs/<id>/review/coldread.md` | the cold reader's record: the digest it read and whether it worked independently, then its findings as free text |
| `specs/<id>/review/history/coldread.r<n>.md`, `coldread.probe.r<n>.md` | the cold reads of earlier rounds, moved there by `spec-gate coldread archive`; read by no check and not part of the digest |
| `.spec-gate/config.yaml` | repo-wide settings |
| `.spec-gate/commands.yaml` | the only commands a runner may execute |

## Reference states

Every input is read at a named revision. One rule governs all of them: a
reference revision is set by a code step, never by a model role. A model may
write the content of a spec file; it never decides which commit a check is
read at. Repo-wide inputs are read on the default branch (for a pull request,
at its base), never at the head of a spec pull request. `<root>` in the table
is the spec root: `specs` unless `specs_root` in `.spec-gate/config.yaml` says
otherwise (see "config.yaml").

<!-- BEGIN generated: reference-states -->
| Input | Revision read | Set by | Step | Stored in | Ancestry check |
|---|---|---|---|---|---|
| `spec.md` | the head of the spec pull request for lint, digest and propose; the merged default-branch tip once approved | translator writes the content; `propose` sets `status` only | translate, propose | `<root>/<id>/spec.md` | none; the approval check compares the digest at the head with the digest at the approving review's commit, and again on the default branch after the merge |
| `testplan.yaml` | as `spec.md` | translator | test plan | `<root>/<id>/testplan.yaml` | none; same digest comparison as `spec.md` |
| `bindings.yaml` | the head of the pull request; after `proposed`, compared with the binding reference | translator until `proposed`, then only `bind` | test plan, bind | `<root>/<id>/bindings.yaml` | see binding reference |
| `triage.json` | the head of the pull request | discoverer writes the fields; `triage` derives the class | triage | `<root>/<id>/triage.json` | none |
| `questions.json` | the head of the pull request | translator writes questions; `answer` writes answers | translate, answer | `<root>/<id>/questions.json` | none |
| `.spec-gate/config.yaml` | the default-branch tip; for a pull request its base commit; never the head of a spec pull request | a person, in a pull request of its own | every step that reads it (lint, approval check, export, closure) | `.spec-gate/config.yaml` | none; a spec pull request that changes any file under `.spec-gate/` is a lint error and is never approved |
| `.spec-gate/commands.yaml` | the file at `commands_ref`; the runner, lint and digest all read this one revision | a person, in a pull request of its own; the translator may only draft a proposal that never runs | every step that reads it (runner, lint, digest) | `.spec-gate/commands.yaml` | the revision is `commands_ref`; see `commands_ref` |
| `source/meta.json` | the head of the pull request | `intake` | intake | `<root>/<id>/source/meta.json` | none; it holds `base_commit` and `commands_ref`, and lint checks that the `spec.md` frontmatter matches |
| `base_commit` | the head of the fetched remote default branch at intake; every discovery and baseline check runs there | `intake`; `propose` only verifies and sets nothing | intake | `source/meta.json` and the `spec.md` frontmatter | must be an ancestor of the default branch: of the fetched remote default branch while no pull request exists, of the pull request base afterwards; otherwise a lint error and the runner stops. A spec pull request whose target is not the default branch stops the runner and is never approved |
| `commands_ref` | the head of the fetched remote default branch at intake, the same commit as `base_commit` | `intake`; `propose` only verifies and sets nothing | intake | `source/meta.json` and the `spec.md` frontmatter | must be an ancestor of the default branch, checked as for `base_commit`; the approval check resolves the argv lists at this commit itself and prints them |
| binding reference | `bindings.yaml` at the commit `propose` ran at; once the log is on the default branch and the propose commit is no ancestor of the head (a squash or rebase merge), `bindings.yaml` at the diff base, read from git | `propose`, as the hash of `bindings.yaml` in the first `bindings.log` entry | propose | `<root>/<id>/bindings.log` (outside the digest) | the propose commit must be an ancestor of the head; after a squash or rebase merge it may not be, and then the diff base must hold the log of the spec at the same path with the same propose entry, the log at the head must extend it, and only the bind entries after it are checked and replayed; otherwise a lint error |
| start commit | the commit the implementation work started from; closing evidence is compared there | the host, passed as `closure --start <commit>` | closure | not stored; an argument of the closing check | must be a descendant of the merged spec commit; otherwise the closing check stops |
| evidence envelopes | the commit each envelope names in its `commit` field, which the runner reads from its own checkout | the host runner; never a model role | evidence (phase `baseline`) and closure (phase `closure`) | `<root>/<id>/evidence/TP-<n>.jsonl`, one file per test-plan row, JSON Lines, both phases in one file | `baseline`: the commit must equal `base_commit`, the work tree clean, the `commands_digest` the digest of the row's one command at `commands_ref` and the selector the binding's, else `stale-evidence`; `closure` (which includes per-slice evidence): the closing check counts an envelope only when its commit is on `start..head`, the start commit or a descendant of it and an ancestor of (or equal to) the head it evaluates; the squash rule (after a squash merge an envelope stays valid if its commit is reachable from the default branch, otherwise only if it was on the PR branch before the squash and the PR's CI run references it) is not applied yet, so an envelope at a commit the head does not hold never counts |
<!-- END generated: reference-states -->

The table is exported as `REFERENCE_STATES`; a test fails when this page and
the constant differ. The ancestry checks and the git reads they need are
performed by later steps (lint, propose, approval check, closure); the format
layer only names them.

## IDs

Normative lines carry stable IDs. IDs are never reused: an ID that was
retired stays retired.

<!-- BEGIN generated: id-prefixes -->
| Prefix | Form | Meaning |
|---|---|---|
| `GOAL` | `GOAL` | goal (exactly one per spec) |
| `AC` | `AC-<n>` | acceptance criterion |
| `NG` | `NG-<n>` | non-goal or must-not-change line |
| `DF` | `DF-<n>` | default (an answer set by the translator, with reason) |
| `DC` | `DC-<n>` | decision (an answer given by a person) |
| `RS` | `RS-<n>` | residual (an open point carried into the spec) |
| `SL` | `SL-<n>` | source-ledger entry |
| `TP` | `TP-<n>` | test-plan row |
| `QN` | `QN-<n>` | question |
<!-- END generated: id-prefixes -->

`<n>` is a positive integer without leading zeros. Gaps are allowed.

Outside a spec folder (exports, ticket comments) an ID is qualified with the
spec ID: `<spec-id>#AC-1`. A spec ID is lower-case letters and digits in
hyphen-separated groups, at most 64 characters. `parseQualifiedId` and
`formatQualifiedId` convert both ways.

**Retired IDs.** `retired_ids` in the `spec.md` frontmatter lists every
numbered ID that was once used and has been withdrawn. It lives there
because it belongs to the spec's normative text, is reviewed in the same
diff as the lines it retires, and is the only place a later check can read
it without another file. The parser rejects a file in which a retired ID is
also a live line. A later lint step compares the list with the version on
the base: a retired ID that disappears from the list, or a live ID that was
retired on the base, is reuse.

**Duplicate IDs** within a file are rejected by the parser.

**Source line IDs.** The source ledger refers to lines of the original
request by `L<position>-<hash>`.

- A request is split into units. Line breaks are `\n`, `\r\n` or `\r`. A
  fenced code block (three or more backticks or tildes, up to the matching
  fence or the end of the text) is one unit, even when empty. As in
  CommonMark, a backtick fence opener has no backtick after its opening run,
  so a line such as "```npm test``` runs" is an ordinary line. A Markdown image
  `![alt](target)` is one unit of its own, cut out of its line; the rest of
  the line is a unit if anything is left, and comes before the images.
  Every other line is a unit. Indented code blocks are not recognised. A
  request over 1 MiB is refused with an `input-too-large` error, and image and
  link recognition is a linear scan.
- Text is normalised by: Unicode NFC; stripping leading block markers
  (block quote `>`, heading `#` to `######` plus a space, list bullets `-`,
  `*`, `+`, `<digits>.`, `<digits>)`, task boxes `[ ]`, `[x]`); turning a link
  `[text](url)` into `text url`; removing the inline markers `*`, `_`,
  `` ` ``, `~` and the table pipe `|`; collapsing whitespace to single
  spaces; and trimming. A line left with only `-`, `=`, `:` and spaces
  (a rule, a table separator row) is empty. A code unit's text is `code:`
  plus its content with whitespace collapsed; an image unit's text is
  `image:` plus its target. Case is kept.
- Empty units are dropped and the rest numbered from 1: that is the position.
  "Source line N" means the unit at position N, not line N of
  `source/ticket.md`: a blank line, a rule or a fenced block moves them apart,
  and an image shares its line with the text around it. The file line of a
  unit (for a code unit, its opening fence) is not part of the ID or of
  `meta.json`; `spec-gate source-lines <spec-dir>` lists every ID with its
  position, its file line, its kind and its normalised text.
- The hash is the SHA-256 of the UTF-8 bytes of the normalised text, and the
  ID uses its first 12 lower-case hex characters, for example
  `L3-64ec88ca00b2`.

A line keeps its ID while its text does not change, wherever the formatting
changes; inserting a line above it changes the position part only.

## source/meta.json

Written by `intake`. A file adapter records a local ticket file:

```json
{
  "adapter": "file",
  "origin": "ticket.txt",
  "fetched_at": "2000-01-31T12:00:00.000Z",
  "sha256": "<sha256 of the raw bytes>",
  "trust": "untrusted",
  "sections": [{ "name": "body", "author": null, "sha256": "<same hash>" }],
  "attachments": [],
  "raw": true,
  "lines": [{ "id": "L1-64ec88ca00b2", "kind": "text" }],
  "base_commit": "<40 or 64 hex>",
  "commands_ref": "<40 or 64 hex>"
}
```

The keys appear in exactly this order, the file is 2-space JSON with a
trailing newline. A carry-over (`--carry-from`, below) adds one more key
after `commands_ref`, `"carried_from": "<old spec id>"`; a plain intake
never writes it. `origin` is the path of the source file relative to the
target repository, with forward slashes: the same value for an absolute and
for a relative argument and from whatever directory the command runs, and the
file name alone when the file is outside the repository. The path belongs to
the file whose bytes were read. It is taken while that file is still open: when
by then the name given, or a directory above it, no longer leads to that file,
or the name has become a link, only the file name given is recorded; a later
change of the name does not alter it. It is informative
only: nothing reads it. A `meta.json` written by an earlier release may hold
the source path exactly as given on the command line, including an absolute
path; such a file is still read and is never rewritten. `fetched_at` is the
wall-clock time of the intake in ISO 8601 UTC. `sha256` is the hash of the
raw bytes of the file. `trust` is
always `untrusted`: intake never vouches for content. `sections` for the
file adapter is exactly one entry, `{ "name": "body", "author": <--author
or null>, "sha256": <hash of the raw bytes> }`. `attachments` holds one
entry per `--attach` in command-line order: `{ "name": <basename>,
"sha256": <hash>, "size": <bytes>, "type": <type from the extension> }`;
the extension table is small and fixed, an extension outside it becomes
`application/octet-stream`, and the attachment file itself is never copied
into the repository. `raw` is `false` with `--no-raw`, when
`source/ticket.md` is not written. `lines` is always present, with and
without raw: `{ "id", "kind" }` per non-empty unit of `splitSourceLines`,
with the ID from `formatSourceLineId`, so the ledger works either way.
`base_commit` and `commands_ref` are the same commit: the head of
`refs/heads/<branch>` on the remote, 40 hex characters (SHA-1) or 64
(SHA-256), and nothing else. That branch is the one `--branch <name>` names,
or, without it, the remote's default branch. Only code sets them; no option and
no input file sets or overrides a commit (`--branch` names a branch whose head
is fetched, never a commit). The default branch is read from the remote's own
HEAD symref and must be a valid branch name under `refs/heads/` that does not
start with `-`; otherwise intake stops with `bad-default-branch`. A `--branch`
name is checked the same way, before any fetch, and refused with `bad-branch`.
The remote is named
by `--remote` and must be a configured remote (a plain name; a URL, a path or
`.` is refused with `bad-remote`, an unknown name with `no-remote`). Intake
fetches the full ref `refs/heads/<branch>` only, so a tag of the same
name is never picked; it writes no local ref, fetches no tag, prunes nothing,
reads the commit id from the one line `FETCH_HEAD` holds and peels it to a
commit. Every git call runs without a shell, without any `GIT_*` variable of
the caller, without a terminal prompt, from an absolute `git` found on `PATH`
and in a directory outside the repository (see [the git calls of every
verb](commands.md#the-git-calls-of-every-verb)), and with a timeout that kills
the whole process group. The timeout is 15 seconds per git call by default;
`--git-timeout <seconds>` or the environment variable `SPEC_GATE_GIT_TIMEOUT`
sets it for every git call of the run, to a whole number of seconds from 1 to
3600 in plain decimal digits (no sign, fraction, exponent, space or leading
zero). The flag wins over the variable, the variable over the default, and the
variable is not read when the flag is given; a value that is set but empty or
out of range is refused with `bad-git-timeout` before any git call, also with
`--check`. An error message never carries a command line, a URL or git's own
output. The fetch passes `--write-fetch-head` explicitly, so a repo-local
`fetch.writeFetchHEAD=false` cannot leave a stale FETCH_HEAD standing in for
the fetch.

The remote is trusted as configured: its URL and the repository-local git
config (a `url.<base>.insteadOf` rewrite, a remote whose URL is a local path)
are used as given, so a configured remote whose URL is a local path yields
that repository's default-branch head. Integrity against the shared upstream
is checked later by lint, not by intake.

Before anything is written the raw bytes are scanned for secret patterns: a
private key header (also `PRIVATE KEY BLOCK`), an AWS access key id, a GitHub
token (`ghp_`, `gho_`, `ghs_`, `ghu_`, `ghr_`, `github_pat_`), a Slack token,
and a generic assignment whose key contains `password`, `secret`, `token`,
`api_key`, `api-key` or `apikey` anywhere (`DB_PASSWORD`,
`AWS_SECRET_ACCESS_KEY`, `access_token`, `apiKey`) with an optional closing
quote after the key (`"password": "..."`) and a quoted value of 12 characters
or more. A value without quotes is not caught by the generic pattern. A match
is an error that names the pattern and the line and never prints the value,
and nothing is written. Input that is UTF-16 (a byte order mark) or holds a
NUL byte is refused with `source-encoding`, because the scan reads UTF-8 text.

`intake file` writes `specs/<id>/source/` with `ticket.md` first and
`meta.json` last, each through a temporary name and a rename. `source/` is
created without overwriting anything: an existing one (also a dangling
symlink) is `source-exists`. A `specs` or `specs/<id>` that already exists as
a symlink (to anywhere) is refused as `source-not-in-repo` before anything is
created, so nothing is written outside the repository through it. If a write
fails, everything the command created is removed again. `meta.json` is written
last, so a `source/` directory without a `meta.json` is the leftover of a run
that was killed.

Exit codes of `intake file`: 0 on success, 2 on an error (a named code on
stderr, nothing on stdout, nothing written). A usage error of this command (a
missing `--id` or `<path>`, an unknown option) and an unexpected exception
also exit 2, as does a refused git timeout (`bad-git-timeout`). `--help` and
`--version` exit 0. With `--check`: 0 when the file
is unchanged, 1 on drift, 2 on an error (no recorded `meta.json`, a
`meta.json` that is not strict JSON, not an object, or without a `sha256`
string and a `lines` array of `{ id, kind }`, or a `meta.json` that is a
symlink, another non-regular file or larger than the 4 MiB the readers of
the files of a spec directory cap at, which is refused as `meta-unusable`;
so is a link at `source/`, at `specs/<id>` or at a directory of the spec
root, whether it leads to a real directory or loops back to itself, and the
message names the path of the link. A directory that does not exist, or is a
file, stays `meta-missing`).
`intake file --check` reads the existing `meta.json` and the file again,
fetches nothing and writes nothing:
same hash exits 0 with `{ "status": "ok" }`, a different hash exits 1 with
`{ "status": "source-drift", "changed_lines": [...], "added": [...],
"removed": [...] }` (both lines end with `gate_version`, the version of the
spec-gate that wrote them), where the diff aligns the recorded `lines` with the
current ones by position and `changed_lines` lists `{ "old", "new" }` IDs
of positions whose ID changed, `removed` old IDs of positions no longer
present and `added` new IDs of new positions, each in position order. A
different hash can come with three empty lists: a change that the line
normalisation does not see (extra blank lines, for example) still exits 1,
because the bytes changed.

### The github adapter

`intake github` records one GitHub issue with the same keys in the same order:

```json
{
  "adapter": "github",
  "origin": "https://github.com/acme/widgets/issues/5",
  "fetched_at": "2000-01-31T12:00:00.000Z",
  "sha256": "<sha256 of ticket.md>",
  "trust": "untrusted",
  "sections": [
    { "name": "title", "author": "dana", "sha256": "<hash>" },
    { "name": "body", "author": "dana", "sha256": "<hash>" },
    { "name": "comment-1", "author": "dana", "sha256": "<hash>" },
    {
      "name": "comment-2",
      "author": "otto",
      "sha256": "<hash>",
      "divergence": "no-living-owner"
    }
  ],
  "attachments": [],
  "raw": true,
  "lines": [{ "id": "L1-64ec88ca00b2", "kind": "text" }],
  "base_commit": "<40 or 64 hex>",
  "commands_ref": "<40 or 64 hex>"
}
```

`ticket.md` is composed by code: one block per section (`# <name>`, a blank
line, the section text with CRLF and CR line endings turned into LF and its
trailing white space removed, then the newline that ends the block), and a
blank line between the blocks. The title is `title`, the body is `body`, the
comments are `comment-1`, `comment-2` in the order the host returns them, and
an issue with no body is one empty `body` section. The host's text is data,
but it stands under headings the code wrote. The guarantee is a check on the
result: before anything is written, the composed ticket is read by the line
model of the source ledger (`splitSourceLines`, which the `lines` of
`meta.json` come from), and its text units that carry a section name (`title`,
`body`, `comment-<digits>`) must be exactly the headings the code wrote, each
on its own line, in order. A ticket whose sections the line model would read
differently than written (a section name on any other line, or a heading that
is not read as one where it stands) is refused as `section-forged`; the
message names the section whose text did it and the line of the composed
ticket, never the text, and nothing is written.

The escape is the normal path, so that an ordinary issue is written and not
refused. Each section is read where the reader of the ticket meets it, under
its heading (a byte order mark at the start of a host text stays in the text
and is read as the white space it is there, not skipped as at the start of a
file). A host line the line model reads as text is written with a leading
backslash when it is an ATX heading, whatever its text (any spaces or tabs
before one to six hashes, then a space, a tab or the end of the line), or when
the line model reads it as a unit that is one of the names `title`, `body` or
`comment-<digits>`, which also catches a bare name, a name in emphasis, in a
quote, in a list item or behind a no-break space; a name in another letter
case is not a section name and stays as it is. A line inside a code fence is
code and stays as it is. A section whose text ends inside an open fence (three
or more backticks or tildes opening it, closed only by the same character at
least as long and nothing but white space after it, as the line model reads
it) is closed by a fence of the same character and length, so a fence does
not swallow the next heading. A section changed by one of these rules carries
`"escaped": true` in `meta.json`, the key before `divergence`; a section
without the key holds its text as the host gave it, but for the line endings
and the trailing white space. What neither the check nor the escape covers is
a rendered view, which the line model does not see: a heading line the line
model reads no text in (an image alone, as in `# ![alt](target)`, or markers
alone, as in `# ---`) is left as it is and a Markdown renderer may show it as
a heading; a setext heading (a line over `=` signs or dashes) is no heading
for the line model and is left as it is; and a raw HTML block that a renderer
leaves open (an unclosed `<!--` or `<pre>`) can hide the text after it when
`ticket.md` is shown on a page. `ticket.md` is meant to be read as text.
`sha256` is the hash of the whole `ticket.md`,
so with `--no-raw` it is the hash of what the file would have held; the
`sha256` of a section is the hash of that section's text as the file holds
it, newline included. `author` is the login of whoever wrote the section,
spelled as the host spells it; an answer whose author holds no login (none,
an empty text, or white space only) is refused as `github-shape`.
`divergence` is present only on a section whose author is not the author of
the issue, and its only value is `no-living-owner`: a comment by someone else
is a voice the source itself does not own; it is the last key of the section,
and logins are compared ignoring ASCII case. The limit: an issue whose author
is `ghost` (whatever the case) has no living owner to speak for the
repository, so every comment of it is a divergence, even a comment of `ghost`
itself. `attachments` is always empty: intake never copies a file, and an
image in a body stays the text it is. `origin` is built by code from the
repository and the number; for the GitHub API it is the
`https://github.com/...` page of the issue, and for a root given with
`--api-url` that root's own address.

The same writing rules hold: `ticket.md` first and `meta.json` last, each
through a temporary name and a rename, with the `source-exists` and the symlink
refusals of the file adapter. What is scanned is the composed ticket, so a
secret in a comment is refused as `secret-scan` with the pattern and the line of
`ticket.md`, and a NUL byte in a body as `source-encoding`. A text that is
not well-formed UTF-16 (a lone surrogate) is refused first, also as
`source-encoding` and naming the section: written as UTF-8 it would become
U+FFFD, and the line IDs of `meta.json` would not be those of the file. The
size and the boundaries come next: a section over the size the line model
reads is refused as `input-too-large` with its name before the ticket is composed, then a
composed ticket over that size, then `section-forged`, and only then the
scans, so a section over the size that also holds a secret or a NUL byte is
`input-too-large`. Neither the
composed text nor `meta.json` may carry the value of `GITHUB_TOKEN`; a run that
would write it stops with `token-in-output` and writes nothing. The same guard
covers what the command prints: it prints nothing on stdout, every text on its
way to stderr is checked, and one that would hold the token (a path an argument named, for
example) is replaced by the one line naming `token-in-output` and exits 2.
What holds for the output of every verb is in
[commands.md](commands.md#no-output-shows-the-token).

### Carrying a greenfield spec over

A greenfield spec (see the greenfield rule in [roles.md](roles.md)) cannot pass
the final lint or the digest under its own spec ID, because its
`commands_ref` was set at intake, before the command set held the command its
`static` row names. Once that command set has merged, `intake file <path>
--id <new-id> --carry-from <old-id>` starts the new run:

- It writes `specs/<new-id>/source/` exactly as a plain intake does, with
  `base_commit` and `commands_ref` the head of the remote default branch, plus
  `carried_from` as the last key of `meta.json`. Nothing carried sets a ref.
- It copies from `specs/<old-id>/` into `specs/<new-id>/`: `spec.md`,
  `testplan.yaml`, `bindings.yaml`, and `questions.json` and `triage.json`
  when the old spec has them. It does not copy `source/`, `discovery.md` (the
  discoverer records it again at the new `commands_ref`), `drafts/`,
  `evidence/`, `review/`, `bindings.log` or `acks.yaml`.
- `spec.md` differs from the old one only in the frontmatter values `id`,
  `base_commit` and `commands_ref` (the new ID and the new refs). Each of the
  three lines is replaced with its line end kept; every other byte, a byte
  order mark and CRLF line ends included, is unchanged. Each of the three
  lines is written anew as `key: value` (quoted as JSON only when a plain
  value would not read back as the same string), so a trailing comment or
  the original quoting on those three lines is not kept. The result is
  parsed again and must be the old spec with those three values.
- The carried spec still holds the greenfield default and its `static` row.
  When the new discovery names a test command, the translator retires both
  through `retired_ids` and rewrites the Context that says no command is set.
- `specs/<old-id>/` is only read, never changed. The cold read has to be
  written again for the new digest.

`<old-id>` is a spec ID, never a path: the old spec is always
`specs/<old-id>/` of the target repository (`--repo` or the git toplevel).
Every check runs before anything is written; a refusal exits 2 with a named
code on stderr and writes nothing:

| Code | Refused when |
|---|---|
| `carry-source-invalid` | `<old-id>` is not a spec ID; `specs` or `specs/<old-id>` is missing or not a directory, or its `source/` exists but is not a directory; `specs`, `specs/<old-id>` or a file read from it resolves outside the repository, is a symlink, or has more than one hard link; also a file swapped for a link or for another file while it is being read |
| `carry-not-draft` | the old `spec.md` has a status other than `draft` |
| `carry-not-greenfield` | the old spec has no default with reason `greenfield per discovery` and `affects_behavior: true` that a `static` test-plan row with a `check_command_ref` covers |
| `carry-file-invalid` | `spec.md`, `testplan.yaml` or `bindings.yaml` is missing, a carried file (also `questions.json` or `triage.json` when present) is not a regular file, cannot be read or does not parse, or `spec.md` is not valid UTF-8, or a carried file is over the 4 MiB limit of the files of a spec directory (the message names the file, its size and the limit) |
| `carry-source-differs` | the old source cannot be compared: `source/` or `source/meta.json` is missing, `source/meta.json` or `source/ticket.md` is not a regular file, cannot be read or is over the 4 MiB limit of the files of a spec directory (the message names the file, its size and the limit), or `source/meta.json` is not strict JSON (a duplicate key included) or not a JSON object; or the file is not the old source: another hash or other bytes than the old `ticket.md`, other sections (the `--author`), other attachments or line IDs, or another raw choice (`--no-raw` only when the old intake had `raw: false`, and the other way round) |
| `carry-frontmatter-unchangeable` | `id`, `base_commit` or `commands_ref` is not exactly one frontmatter line of its own (a block scalar, a value continued on the next line, a quoted key) |
| `source-exists` | `specs/<new-id>/source/` or a file the carry-over writes already exists in `specs/<new-id>/` (also as a dangling symlink) |
| `carry-same-id` | `<old-id>` equals `<new-id>` |

`--carry-from` together with `--check` is a usage error (exit 2). The carried
files are written after `source/` is created and before `ticket.md` and
`meta.json`, each through a temporary name and a link, so an existing file is
never replaced; if a write fails, everything the command created is removed
again. Never edit `commands_ref` or `base_commit` by hand: reference revisions
are set by code.

## spec.md

Markdown with YAML frontmatter, read by a line grammar. A model can write it,
a person can read it in a diff, and no Markdown engine is involved.

```markdown
---
id: password-change-logout
source: source/meta.json
base_commit: <40 or 64 hex characters>
commands_ref: <40 or 64 hex characters>
status: draft
retired_ids: []
---

## Goal

- GOAL: After a password change, every existing session ends.

## Context

Free prose. Nothing in it is normative.

## Acceptance

- AC-1: A token issued before a password change is rejected with HTTP 401.
  - source: SL-1, SL-2
  - owner: alice
```

Frontmatter: `id`, `source` (always the literal `source/meta.json`),
`base_commit`, `commands_ref`, `status`
(`draft`, `proposed` or `superseded`) are required. No verb seeds a first
`spec.md`: the translator copies `base_commit` and `commands_ref` verbatim
from `source/meta.json` into it and never changes them afterwards (a
carry-over sets them by code), and lint compares both with `source/meta.json`. `superseded_by` is
required with `superseded` and not allowed otherwise. `retired_ids` is
optional. Unknown keys are rejected; in particular there is no `approved`:
approval is derived, never stored. The frontmatter is YAML parsed with the
rules under "YAML and JSON input" below.

Sections are `## ` headings with these exact titles, each at most once, in
any order: `Goal`, `Context`, `Acceptance`, `Non-goals`, `Defaults`,
`Decisions`, `Residuals`, `Source ledger`. A section may be absent, which
reads as empty. Any other `## ` heading is an error, so no normative line can
hide behind an unknown heading. A line before the first section must be blank
or a `# ` title line.

Context is free prose. It ends at the next line that starts at column 0 with
`## ` (two hashes and a plain space), and at nothing else. Code fences,
indented headings and setext headings do not end it: a line that renders as a
heading or opens a code block is prose here. A `## ` line inside what looks
like a code block does end Context, so it is a section start or an
unknown-section error; both fail closed. `###` and deeper headings are only
allowed there. The parser reads a Context line for three things only: whether
it is such a `## ` line, the character rule, and the lookalike rule. Apart from
that, the result of parsing never depends on what Context says.

**Heading lookalikes.** A Context line that reads like the heading of a known
section is an error (`context-heading-lookalike`, at `section.<title>` with
the line number). A reader would take the lines below it for that section,
while the parser reads them as prose. So an indented or underlined heading is
prose only as long as its words are not a known title. The test reduces a
line: Unicode NFKC, then everything but ASCII letters and `#` is removed, then
lower case. Two shapes are refused:

- One to six `#`, a known title reduced the same way, and optionally closing
  `#`. This covers a heading that is indented, has a tab, a no-break space or
  an invisible character before, between or after the hashes, has no space
  after them, is written in fullwidth forms, or differs in case or
  punctuation: ` ## Acceptance`, `#Defaults`, `### goal:`.
- A known title, reduced the same way, above an underline: after NFKC and
  without whitespace and other characters that are neither printable ASCII nor
  a letter or digit, the underline is one or more `-` or one or more `=`. The
  title may span lines (`Source`, then `ledger`, then `---`): the line above
  the underline is reduced alone and together with the lines directly above
  it, up to a blank line or another underline, and each of these texts is
  compared. The error is at the line the title starts on.

A third shape is refused whatever its text: a Context line that holds the
opening tag of an HTML heading, `<h1>` to `<h6>`, in any case, with or without
attributes, anywhere in the line, also when the tag breaks off at the end of
the line and goes on in the next. Such a tag renders as a heading. The error
is the same `context-heading-lookalike`, at `$`, because it names no section.
A closing tag alone is not refused.

A heading with any other words stays prose (` ## notes on goals`, `### Open
points`), and so does a known title with no underline below it. The rule also
refuses a sub-heading in Context whose only words are a known title, such as
`### Decisions`; word it differently. It does not apply outside Context, where
such a line is already an error, and it does not change what a column-0 `## `
line is.

Not recognised, and so still prose:

- a heading with an unknown title, indented or not at column 0, such as
  ` ## Acceptance criteria`;
- a known title spelled with a letter of another script that looks the same
  (the Cyrillic letter U+0435 for the `e` in `Defaults`), or with an ASCII
  character that looks the same (a capital `I` or the digit `1` for a small
  `l`): the rule compares ASCII letters after NFKC and nothing else;
- a title over a row of other line-like characters: dash punctuation other
  than `-` (en dash, em dash, U+2010, the minus sign), box drawing,
  underscores;
- a title with a blank line between it and the `---`;
- hashes written as HTML character references, such as `&#x23;&#x23;`.

**Error limits.** A document lists at most 100 `forbidden-character` errors
and at most 100 `context-heading-lookalike` errors. When there are more, one
more error, `too-many-errors` at `$`, states the total for that code. This
holds for `spec.md` and for the raw-text check of a YAML file. Over both, the
list of a document holds at most 1000 entries: when it would be longer, the
first 1000 are listed and then one `too-many-errors` error at `$` states the
total of all the errors found, including those that the two limits above left
out. The entries of the first two limits are among the 1000; when the list is
full before a code passes its limit, that code gets no entry of its own and
only the total counts it. A document over the limit is still refused: no parser
returns a value because later errors were not listed, and a list of 1000
entries or fewer is the same as before, in the same order. This holds for every
file the format parsers read (`spec.md`, `testplan.yaml`, `bindings.yaml`,
`questions.json`, `triage.json`, the evidence and the settings files). A message that says "N error(s)" names the
number listed, not the total; the total is in the last entry.

**Characters.** Every line of `spec.md` is checked against the rule under
"Forbidden characters" below, before anything else reads the line and with no
exemption: frontmatter lines and their comments, the title line, `## ` heading
lines, Context lines, lines that hold nothing visible, and lines below an
unknown heading are checked like item and attribute lines. Context is included
because a line is a heading only by its first three characters: with a
zero-width space in front of `## Defaults`, or between or after the hashes, a
reader sees a heading and the parser sees prose, and every section below it
would be read as Context. The error names the item or attribute where the line
is one (`AC-1.owner`), `frontmatter` for a frontmatter line and `$` for any
other line, always with the line number, once per line.

In every other section, every non-blank line is an item or an attribute:

- Item: `- <ID>: <text>` at column 0. The text is one line. The ID must
  belong to the section.
- Attribute: `  - <key>: <value>` indented by exactly two spaces below its
  item. One level more, indented by four spaces, exists below `provenance`
  only. Spaces only, no tabs.

| Section | ID | Attributes |
|---|---|---|
| Goal | `GOAL` | none |
| Acceptance | `AC-n` | `source`: `SL-n` IDs, comma separated; `owner`: who stands behind the requirement today (`none` records that nobody does); both required |
| Non-goals | `NG-n` | `paths`: comma separated repo-relative paths or globs, optional; a line without paths describes behaviour and is checked by review only |
| Defaults | `DF-n` | `reason` and `affects_behavior` (`true` or `false`), both required |
| Decisions | `DC-n` | `question`: a `QN-n` ID; `provenance` block with `channel` (`file`, `chat`, `comment`), `author`, `time` (ISO 8601 UTC) and optional `comment_url` |
| Residuals | `RS-n` | `class` (`divergence`, `blind-spot`, `untestable`), `status` (`open`, `resolved`), optional `question` |
| Source ledger | `SL-n` | the item text is `<source line ID> -> <targets>`: targets are `AC`, `NG`, `DF`, `DC` or `RS` IDs separated by commas, or `out`; `out` takes a required `reason`, and no other entry takes one |

The parser rejects: a missing frontmatter or section grammar violation, an
unknown section or attribute, a Context line that reads like a known heading,
a forbidden character on any line, a missing required attribute, an ID of the
wrong shape or in the wrong section, a duplicate ID, an ID listed in
`retired_ids` that is also live, a duplicate attribute, a source line mapped
by two ledger entries, bad indentation.

It does not check what a lint step owns: exactly one `GOAL`, a non-empty
Non-goals section, that every AC is covered by a test-plan row, that the
ledger covers every source line, that a reference such as `SL-9` or `QN-4`
points at something that exists.

## testplan.yaml

A YAML list of rows. Every row has `id` (`TP-<n>`, unique), `covers` (a
non-empty list of `AC`, `DF` or `NG` IDs), `kind` and `claim`. The other
fields depend on the kind. A kind is a way of proving a claim.

<!-- BEGIN generated: kinds -->
| Kind | Required (besides id, covers, kind, claim) | Optional (besides input, expected, oracle, level, seam, notes) | Binding status at `proposed` | Later evidence |
|---|---|---|---|---|
| `red-first` | `red_reason`, `expected`, `oracle` | `fail_match` | new | per slice red for the stated reason, then green |
| `stays-green` | `probe_hint` | none | existing | green at the start commit and afterwards, plus a probe |
| `measurement` | `baseline`, `threshold`, `runs` | none | any | measured values before and after |
| `static` | `check_command_ref` | none | any | exit code 0 of the referenced command |
| `manual` | `verifier`, `evidence_location` | none | none | evidence at the stated location |
| `runtime` | `environment`, `steps`, `expected`, `evidence_location` | `control`, `method` | any | evidence of the steps run in the stated environment, at the stated location |
| `post-deploy` | `check`, `environment` | none | any | evidence after deploy; the row is reported as pending until then |
<!-- END generated: kinds -->

The kind set is a working set. `post-deploy` is documented but not yet
validated by real usage, so its field set may change. `runtime` describes a
check run against a running system: `steps` is a non-empty list, `control`
(`base`, `negative` or `none`) says which control run accompanies it, and
`method` (`browser` or `script`) says how the steps are carried out.
`stays-green` is tied to binding status `existing`: the test it names must
already exist.

Value rules: `runs` is a positive integer; `baseline` and `threshold` are a
non-empty string or a number; every integer a format field holds must lie
in the IEEE-754 safe range `-(2^53-1)` to `2^53-1`, because a bigger one
has no exact representation once the document is decoded (two spellings of
it can arrive as one value); a big integer that must stay exact is written
as a quoted string; `check_command_ref` is a command name as in
`commands.yaml`; every other field is a non-empty string, `steps` a list of
them. Evidence is never a field of the plan.

### Field layers

Every field belongs to one layer.

- `normative`: what the approver signs off. It is part of the digest.
- `binding`: ties a row to a concrete test. It lives in `bindings.yaml` and
  may change after the spec is proposed.
- `informative`: notes, never read by a check.

<!-- BEGIN generated: field-layers -->
| Field | Layer | Used by |
|---|---|---|
| `id` | normative | testplan.yaml (every kind) |
| `covers` | normative | testplan.yaml (every kind) |
| `kind` | normative | testplan.yaml (every kind) |
| `claim` | normative | testplan.yaml (every kind) |
| `input` | normative | testplan.yaml (every kind) |
| `expected` | normative | testplan.yaml (every kind) |
| `oracle` | normative | testplan.yaml (every kind) |
| `level` | normative | testplan.yaml (every kind) |
| `seam` | normative | testplan.yaml (every kind) |
| `red_reason` | normative | testplan.yaml (red-first) |
| `fail_match` | normative | testplan.yaml (red-first) |
| `baseline` | normative | testplan.yaml (measurement) |
| `threshold` | normative | testplan.yaml (measurement) |
| `runs` | normative | testplan.yaml (measurement) |
| `check_command_ref` | normative | testplan.yaml (static) |
| `verifier` | normative | testplan.yaml (manual) |
| `evidence_location` | normative | testplan.yaml (manual, runtime) |
| `check` | normative | testplan.yaml (post-deploy) |
| `environment` | normative | testplan.yaml (runtime, post-deploy) |
| `steps` | normative | testplan.yaml (runtime) |
| `control` | normative | testplan.yaml (runtime) |
| `method` | normative | testplan.yaml (runtime) |
| `probe_hint` | normative | testplan.yaml (stays-green) |
| `status` | binding | bindings.yaml |
| `selector` | binding | bindings.yaml |
| `file` | binding | bindings.yaml |
| `fixtures` | binding | bindings.yaml |
| `notes` | informative | bindings.yaml; testplan.yaml (every kind) |
<!-- END generated: field-layers -->

The table is exported as `FIELD_LAYERS`. A row field with no entry is an
error (`unknown-field`) naming the field and the row. A field that has a layer
but belongs to the other file is `wrong-layer-field`, for example `selector`
in `testplan.yaml` or `claim` in `bindings.yaml`. A known field the row's kind
does not use is `field-not-allowed-for-kind`. A missing required field is
`missing-field` naming the kind, the row and the field.

## bindings.yaml

A mapping from `TP-<n>` to a binding. Only `status` is required: `new` (the
test is to be written) or `existing` (the test already exists). Optional:
`selector`, `file` (a repo-relative path), `fixtures` (a list of paths,
default empty) and `notes`. `file` and every `fixtures` entry are
repo-relative paths: no `..` segment, not absolute, not starting with `-`.
A `manual` row has no binding. A selector is
later passed to a test runner as one argument, never through a shell, so the
parser rejects an empty selector (`empty-value`), one with a forbidden
character (`forbidden-character`) and one that starts with `-`
(`invalid-selector`).

## bindings.log

Written by `propose` (its first line) and `bind` (every later line), never by
hand. It records every binding change after the spec became `proposed`, and the
`bindings-log` lint rule (see [lint.md](lint.md)) checks that `bindings.yaml`
at the head is what the log says it is. It lies outside the digest.

The log must be committed with the spec, so no ignore rule may match it: a
`.gitignore` line such as `*.log`, a `specs/.gitignore`, `.git/info/exclude` or
a global ignore file would make `git add` leave it out, and the spec would be
proposed with no log in any commit. `propose` asks git before it writes
anything and refuses when git would ignore the path, naming the ignore file,
the line and the pattern; the fix is an exception after the rule, for example
`!specs/*/bindings.log`. A log that exists, is not tracked and is ignored is
the lint finding `log-ignored` (a tracked log is never ignored, whatever the
rules say), and `repo-check` reports a proposed spec that a pull request adds
or changes without a log beside it as `log-missing`.

The file is JSON lines: one JSON object per line, every line ending in a line
feed (a carriage return anywhere, a blank line or a missing final line feed is
an error), each line strict JSON without duplicate keys. A byte order mark at
the start is removed by the reader, as for every file of a spec directory.

Line 1 is the propose entry, and there is exactly one:

```json
{"seq":1,"kind":"propose","commit":"<40 or 64 hex>","bindings":"sha256:<64 hex>"}
```

`commit` is the full id of the commit `propose` ran at (its `HEAD`), and
`bindings` the SHA-256 of the raw bytes of `bindings.yaml` in that commit: the
binding reference of the reference-state table above. Every later line is a
bind entry:

```json
{"seq":2,"kind":"bind","tp":"TP-1","binding":{"status":"existing","selector":"...","fixtures":[]},"prev":"sha256:<64 hex>"}
```

- `seq` is the line number: it starts at 1 and grows by exactly 1 per line.
- `tp` is one `TP-<n>` ID; `binding` is its full new binding, not a change to
  the old one, in canonical form: the bindings format above, its keys in the
  order `status`, `selector`, `file`, `fixtures`, `notes`, an absent optional
  key left out and `fixtures` always there.
- `prev` is the SHA-256 of the UTF-8 bytes of the line before, without its
  line feed. A line that is changed, removed, inserted or moved breaks the
  chain at the line after it.

Each entry has exactly these keys. The replay of a log is `bindings.yaml` at the
propose commit with the binding of every bind entry put in place in order; a
bind entry never adds an ID.

## triage.json

The discoverer's reading of the request. Each of `single_goal`,
`code_related`, `core_is_decision`, `scope_within_request`,
`multiple_repos` and `trivial` is `{ "value": "yes" | "no" | "unknown",
"evidence": "<text>" }`. `blocking_unknowns` is a list of strings.
`class` (`unsuitable`, `decision`, `split`, `clarify`, `no-spec-needed`,
`actionable`) and `rule_version` (a positive integer) are written together
by the triage step: a file has both or neither. The rule that maps the fields
to a class is not part of the format: it is a versioned truth table held in
[docs/triage.md](triage.md) and in `src/triage/`.

## questions.json

```json
{
  "questions": [
    {
      "id": "QN-1",
      "target": "AC-2",
      "class": "divergence",
      "blocking": true,
      "question": "Should old sessions stay valid?",
      "options": [
        { "label": "revoke", "consequence": "all sessions end at once" },
        { "label": "keep", "consequence": "old sessions stay until expiry" }
      ],
      "recommended": "revoke",
      "recommended_reason": "the request says to log out everywhere",
      "evidence": "the request says to log out everywhere"
    }
  ],
  "answers": [
    {
      "question": "QN-1",
      "answer": "revoke",
      "option": "revoke",
      "channel": "comment",
      "author": "alice",
      "time": "2000-01-31T12:00:00Z",
      "comment_url": "https://example.com/issues/1#comment-2"
    }
  ]
}
```

`target` is a spec or test-plan ID or a source line ID. `class` is
`divergence`, `blind-spot` or `untestable`. A question has at most four
options. Any question, of any class, may carry a `recommended` option label and
a one-line `recommended_reason`: the parser checks that a recommendation names
one of the labels and that a reason, when given, is not empty, and that a reason
is never given without a recommendation; the lint warns when a question has no
recommendation or none with a reason (see [lint.md](lint.md),
`question-recommendation`). A free answer is always possible: `answer` is free text, `option`
(optional) names the label it chose. An answer must point at an existing
question and each question has at most one answer. `channel` is `file`,
`chat` or `comment`; `comment_url` is optional. `answers` may be absent.

An answer may also carry three optional keys, written in this order after
`comment_url`: `provisional`, `until` and `history`.

```json
{
  "question": "QN-1",
  "answer": "revoke",
  "option": "revoke",
  "channel": "comment",
  "author": "carol",
  "time": "2000-02-03T09:00:00Z",
  "history": [
    {
      "question": "QN-1",
      "answer": "revoke",
      "option": "revoke",
      "channel": "chat",
      "author": "alice",
      "time": "2000-01-31T12:00:00Z",
      "provisional": true,
      "until": "legal confirms the retention period"
    }
  ]
}
```

`provisional` is `true` or absent (`false` is an error): a working answer that
a person will confirm or replace. `until` is a one-line text that says what it
waits for and is allowed only with `provisional`. `history` is a non-empty list
of the answers this one replaced, oldest first; each entry is a full answer of
the same question (it may itself be provisional) and has no `history` of its
own. A question still has exactly one current answer: the history is a record,
not a second answer. None of the three keys is in `spec.md`, so the digest does
not change. `answer` writes them (see [questions.md](questions.md)).

## config.yaml

```yaml
questions:
  warn_above: 7
approvers: [alice, bob]
agent_identities: [spec-bot]
signing_keys: []  # reserved: parsed, validated, never read
review_enforcement: require
approval: required
specs_root: specs
```

Every key is optional. Defaults: `questions.warn_above` is 7, the three lists
are empty (`signing_keys` is reserved: it is parsed and validated but never
read, so its default and its value change nothing), `review_enforcement` is
`require`, `approval` is `required`, `specs_root` is `specs`. An empty file is
an error; write `{}` to accept every default.
A person who is both an approver and an agent identity is not a parse error;
the approval check reports it.

`signing_keys` is reserved and not evaluated. The parser accepts the key and
validates its value as a list of distinct non-empty strings; unlike an
`approvers` or `agent_identities` entry, an entry here may contain spaces, so
a fingerprint line is accepted. Nothing else in spec-gate reads the list: no
check consults it, so writing keys into it enables no signature check and an
empty list skips no check. A value that is no list, an entry that is no string
or is empty, and a repeated entry are errors, as they are for the other two
lists.

`review_enforcement` is `require` or `report`. It says what condition 6 of
the approval check does with a review enforcement the host cannot read:
`require` fails the condition, `report` lets it hold and names the gap
`review-enforcement-unverified` in the report (see
[approve.md](approve.md), condition 6). A path the host reads as `enforced`
or as `not-enforced` is judged the same under both. A branch with no ruleset
and no classic protection at all is not read as `not-enforced`: the host
answers `unknown` for it, so it holds under `report`, while a ruleset that
requires a review (readable with any token that can read the repository)
keeps `require` working. Any other value, another spelling, an empty
value and a value that is no string are errors (`invalid-value` for a string
outside the list, `wrong-type` otherwise): the file then does not parse, and
no default stands in for the value. The key is read where the file is read,
at the tip of the default branch, never at the head of a spec pull request.

`approval` is `required` or `none`. `required` is the approval check as it
is. `none` switches the approval off for the repository: the approval check
still evaluates its conditions, never reports `approved: true`, names the gap
`approval-disabled` and exits 1 (see [approve.md](approve.md), "Approval
switched off"), and `export --format ow` and `closure` say `not approved
(approval: none)` in their output. The key is validated and read like
`review_enforcement`: a value outside the list is an error and never a
default, and only the default branch decides. The two keys are independent:
each keeps its own value and its own default whatever the other says.

`specs_root` is the directory below which every spec directory sits
(`<specs_root>/<name>/`). It is a repository path in POSIX form: not empty, not
absolute, no `\`, no empty, `.` or `..` segment (so no trailing slash and no
`./` prefix), segments of ASCII letters, digits, `.`, `_` and `-` that do not
start with `-`, and it is neither the repository root, nor `.spec-gate` or
`.git` (compared without regard to case) nor anything below them. `specs` and
`docs/specs` are valid. A value that is no string is `wrong-type`; any other
invalid value is `invalid-value`; the file then does not parse and no default
stands in. The root a spec is judged under is read at a reference commit,
never at the head of a spec pull request: the tip of the default branch for
`approve-check`, the `--default-ref` commit for `lint`, `propose`,
`repo-check`, `doctor` and `closure --at-head`, and the fetched head of the
remote branch for `intake file` and `intake github` (which fall back to
`specs` when the file there is absent or does not parse, so the check that
reads the file reports it). Condition 6 of the approval check asks the host
about `<specs_root>/` and `.spec-gate/`. Changing the key in a pull request
changes `.spec-gate/`, which fails condition 7. The root is set once: a
repository that already holds a protected spec (a status other than `draft`, or
a sibling `bindings.log`) at `<specs_root>/<name>/` keeps its root, and
`repo-check` reports `specs-root-moved` for each such spec when `specs_root`
differs between the diff base and `HEAD` and the spec lies under the old root
in the tree of the diff base, of the `--default-ref` commit or of `HEAD` (see
[lint.md](lint.md)). Moving specs to a new root is not supported,
because the propose and bind records of a protected spec point at its old path
and no later check can follow them to a new one. A change of the root is
allowed while the old root holds drafts without a log only, or no spec at all.
`answer`
and `intake file --check` have no reference commit, so they read the file of
the working tree's git toplevel (the default root outside a git work tree or
without the file; a file that cannot be read or is not valid is refused), for
the place to look only: `answer` accepts a spec directory that lies exactly at
the root and one name below the toplevel (outside a work tree, the last
segments decide), `--check` looks for `source/meta.json` under the
root. They decide nothing about trust; a verb that judges a spec by its root
reads the root at its reference commit.

## commands.yaml

```yaml
discovery:
  argv: ["npx", "vitest", "list", "--filesOnly"]
commands:
  unit:
    argv: ["npx", "vitest", "run", "{selector}"]
  typecheck:
    argv: ["npm", "run", "typecheck"]
```

A command is an argv list and never a shell string; a string where an argv
list belongs is rejected (`shell-string`). `{selector}` is the only
placeholder. It is valid only as a whole argv element (`selector-embedded`
otherwise) and never as the program (`selector-as-program`). `discovery` is
the command whose output lists the valid selectors; it takes no placeholder
and is required once any command uses `{selector}`. At most one command may
use `{selector}` (`multiple-selector-commands`): a binding carries no command
reference, so one selector template is the only one a runner can pick; a
later version may add a binding-layer `command` field and lift this. A
selector is one argv element taken from a discovery line, so the command must
accept a discovery line as it is. `-t` takes a test-name pattern and does not
accept a `vitest list` line. The `vitest list --filesOnly` pair of the example
works only when no vitest project has a name: otherwise `vitest list` prefixes
each line with `[name] ` and `vitest run` does not accept that line. Any other
whole element of the form `{name}` (braces around an identifier, any case,
optional inner spaces) is rejected (`unknown-placeholder`), and so are case
and spacing variants of `{selector}`. Command names are
lower-case letters, digits, `.`, `_` and `-`, at most 64 characters; a
test-plan row refers to one by `check_command_ref`. The parser does not stop
a person from writing a shell as the program (`["sh", "-c", "..."]`); the
pull request that adds a command is where that is reviewed.

## Evidence

A runner writes one envelope per check. Envelopes are JSON Lines (one object
per line) stored in one `TP-<n>.jsonl` file per test-plan row (Layout below).
The schema is shipped as
`schemas/evidence-envelope.json`, a copy of the reference runner's schema; a
test pins the copy byte for byte. Envelopes are validated in code, field for
field, without a schema library.

Evidence has two phases, named by the envelope's `phase`:

- `baseline`: gathered at `base_commit` while the spec is written.
  Informative, and the only phase that can be marked `stale-evidence` (its
  commit, cleanliness, command-set digest or selector no longer match).
- `closure`: gathered at the start commit or later, against the work as it is
  built and finished. Per-slice red and green evidence carries this phase. It
  decides the closing check and is never stale.

After a squash merge, the rule is keyed on the commit an envelope names, not
on its phase. An envelope whose commit is reachable from the default branch
after the merge stays valid. Any other envelope stays valid only if its commit
was on the pull request branch before the squash and the pull request's CI run
references that commit; otherwise it does not count. Without a squash merge
the rule does not apply. The three facts are git and host questions, and
nothing in the format layer runs git. The closing check does not apply this
rule yet: an envelope at a commit the head does not hold never counts there
(see [closure.md](closure.md)); `evidenceSurvivesSquash` is the format-layer
predicate for when the host facts are available.

**Layout.** Envelopes are stored under `specs/<id>/evidence/`, one file per
test-plan row, named `TP-<n>.jsonl` after that row's id: the file name is the
mapping from an envelope to its row. The file is JSON Lines and holds both
phases of the row. Nothing else lives in the directory. A regular file whose
name is not a row file is a format finding of code `evidence-layout`; a
subdirectory, a link or any other non-regular entry there is a file finding;
a row file over the reader's 4 MiB size cap is a file finding of code
`input-too-large`; a file for a TP ID that is no test-plan row is the error
`evidence-unknown-row`, because a file for a row that no longer exists is
evidence nobody asked for.

**commands_digest.** An envelope's `commands_digest` names the command set
the runner ran, so lint can see when the row's command changed underneath
the run. It is SHA-256 over the JSON serialization of the list of the run's
argv lists, the same bytes the reference runner hashes; a spec-gate check is
a run of one command, so the list holds the row's one argv list. The digest
is taken of the command template from `commands.yaml` read at `commands_ref`,
with a
`{selector}` placeholder left in unsubstituted: lint can name the command
set, but not the test the run picked. The function is
`expectedCommandsDigest`; `stale-evidence` compares it with the envelope's
and names the cause `digest-mismatch`.

## review/coldread.md

The record of a cold read of the normative layer: a reader that has only the
spec directory, not the author's context, reads the spec and test plan and
reports what it finds unclear. The file is Markdown with a YAML frontmatter
of the two required keys `digest` and `independent`, the two optional keys
`round` and `open`, then free text:

```
---
digest: sha256:<64 lower-case hex digits>
independent: true
round: 1
open:
  high: 0
  medium: 0
---

Findings, in the reader's own words.
```

- `digest` is the digest of the normative layer the reader was given: the
  output of `spec-gate digest` (see [digest.md](digest.md)), copied by the
  reader. It must be `sha256:` and 64 lower-case hex digits.
- `independent` is a boolean. `false` says the reader worked with the
  author's context, or that its blind read took in a file closed to it; it is
  allowed, and the lint warns about it (`coldread-not-independent`) and the
  approval check lists the gap `cold-read-not-independent`.
- `round` is the round of the cold-read loop this read is of: a positive
  integer, 3 being the cap of the loop. It is optional: a cold read from a
  flow that does not track rounds leaves it out.
- `open` counts the findings the read leaves open by severity: a mapping of
  exactly `high` and `medium`, each a non-negative integer. It is optional
  like `round`, and together the two keys say how the loop ended; the lint
  warns when they are missing (`coldread-outcome-unknown`) or name open
  findings (rule `coldread-outcome`, codes `coldread-outcome-open` and
  `coldread-outcome-cap`, see
  [lint.md](lint.md)).
- The body is free text that no code reads, and it is not part of the digest.
  The read line at its start (`Read: full, round <n>`) and, from round 2,
  the section `Delta against round <p>, previous digest sha256:<...>` are a
  convention of the cold-reader role, not part of the format.
  The frontmatter lines follow the character rule below.
- Any other key, a missing required key, a frontmatter that is missing or
  not closed, a value of the wrong type and the YAML problems of "YAML and
  JSON input" are format errors. So is an `open` mapping without one of its
  two keys, with another key, or with a negative or non-integer count, and a
  `round` that is not a positive integer. The parser is `parseColdRead`; a
  byte order mark at the start is removed.

Each round reads blind first: the cold reader reads the spec directory with
`review/` excluded from its input, reports its own findings and fills `round`
and `open`. From the second round a separate delta step compares that read with the
archived previous round and records in the body which earlier findings are
fixed, and sets `open` to what the round leaves open. Before the new read is
saved, `spec-gate coldread archive <spec-dir>` (see
[commands.md](commands.md)) moves the previous file to
`review/history/coldread.r<n>.md`, `n` being its `round`, or one more than the
highest archive number when it records none; a probe cold read goes to
`review/history/coldread.probe.r<n>.md` the same way. The history is a
directory below `review/`: no check reads it, it is no probe artefact, and the
digest does not cover it.

The file is written by the cold reader's text being saved by the main agent
or a person. It is set by no code step, and it is no reference revision, so
it has no row in the reference-state table: the lint compares its `digest`
with the digest it computes itself and reads `round` and `open` for the
outcome (rules `coldread`, `coldread-not-independent` and `coldread-outcome`,
see [lint.md](lint.md)); `spec-gate status` echoes `round` and `open` as
`coldread`. That proves the cold read was written for the current normative
layer; it does not prove that a reading took place. The code reads these
frontmatter keys only, never the body.

## Forbidden characters

A text may not contain a character of these Unicode general categories:

- `Cc` (control): C0 and C1 controls, DEL, line feed, carriage return, NEL.
  A tab is allowed, except in an argv element.
- `Cf` (format): zero-width and direction marks, bidirectional embeddings,
  overrides and isolates, byte order mark, word joiner, soft hyphen, Arabic
  letter mark, tag characters.
- `Zl` and `Zp`: the line separator and the paragraph separator.
- `Cs` (surrogate): a surrogate without its partner, which makes a string
  ill-formed. Two different lone surrogates become the same UTF-8 bytes, so a
  hash could not tell them apart. A well-formed pair, such as an emoji outside
  the basic plane, is one character of another category and passes.

Such a character makes a text read differently from what a parser or a
reviewer sees. The rule is by category, so a character added to a category
later is caught without a change; `Cn` (unassigned) is not part of it because
its contents depend on the runtime's Unicode version. The function is
`findForbiddenCharacter`, the error is `forbidden-character`, and its message
names the code point.

The rule is applied twice:

- To the raw text, line by line, before anything is parsed: every line of
  `spec.md` (see there), and every line of `testplan.yaml`, `bindings.yaml`,
  `config.yaml` and `commands.yaml`, comments included. A line ends at a line
  feed, alone or after a carriage return, and at nothing else, so any other
  carriage return, a line separator or NEL is a character of its line and is
  refused. A YAML parser drops comments and breaks lines only at a line feed;
  without this check a comment could show a reader a row or a key that the
  parser never reads. In a YAML file the error is at `$` with the line number,
  one per line. One byte order mark at the very start of `spec.md` or of a
  YAML file is accepted and ignored.
- To decoded values: every string field of `testplan.yaml`, `triage.json`,
  `questions.json`, `bindings.yaml` and `config.yaml`, every frontmatter
  value, and every argv element in `commands.yaml`. This finds a character
  written as an escape sequence (`"​"`), which is clean as raw text. The
  error is at the field, once per field. The raw text of a JSON file is not
  checked on its own: JSON has no comments, and outside a string it allows
  only spaces, tabs, line feeds and carriage returns.

**Single-line fields.** Every string field is one line: a line feed is a
control character, so a value that holds one is refused. In YAML this refuses
a literal block scalar (`|`), a folded one that keeps its final line end (`>`,
`>+`), and any block scalar whose value still holds a line feed after folding.
A folded, stripped scalar (`>-`) whose lines fold into one, a stripped literal
scalar (`|-`) of one line, and a plain or quoted scalar continued on the next
line are accepted, because their value is one line.

**What the rule leaves out.** It refuses categories, not everything that
renders as nothing. A character outside the five categories that shows as
blank, or not at all, is accepted: a space separator such as the no-break
space U+00A0, a thin space or the ideographic space U+3000 (`Zs`), a Hangul
filler such as U+3164 (`Lo`), a variation selector or the combining grapheme
joiner (`Mn`), a private-use character (`Co`). In Context, where such a
character at the hashes could make a line read like a heading, the lookalike
rule of `spec.md` refuses the line when the title is a known one. The rule
does refuse the zero-width joiner, so an
emoji sequence joined with it is refused; a single emoji and accented or CJK
text pass. The selector, command and CI run reference of an evidence envelope
and the raw request in `source/ticket.md` are not subject to the rule: a
runner writes the first three, and the request is kept unedited.

## YAML and JSON input

YAML is parsed as YAML 1.2 with the core schema, so `yes`, `no`, `on`, `off`
and timestamps stay strings. Duplicate mapping keys, aliases, anchors and
explicit tags are errors, on every node whatever its type (root, mapping
value, sequence item, mapping key; block or flow; collection or scalar); a
merge key `<<` is not merged and is then an unknown field. As a second, independent
check, a decoded value must hold only plain objects, arrays, strings, numbers,
booleans and null; a `Set`, `Map` or `Date` is refused. A file is exactly one document and must not be empty. Before a YAML
text is parsed, its lines are checked against the rule under "Forbidden
characters". JSON is
parsed strictly, and duplicate object keys are errors (`JSON.parse` would
silently keep the last one). Inputs over 1 MiB are rejected. A collection used
as a mapping key is an error, and keys are compared as the strings they
become in the resulting object. The duplicate check is linear in the number
of keys.

The parsers expect a string (or an already decoded value for the `validate*`
functions). Anything else is a programming error and may throw a `TypeError`;
they never throw on a string, whatever it contains.

None of the files carries a format version. A later version key will treat its
absence as version 1.
