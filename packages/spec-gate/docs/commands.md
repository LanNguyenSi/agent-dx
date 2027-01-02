# Command reference

This page holds the full description of every verb. For a first walk through
the chain, read the [README](../README.md) and the [worked example](example.md)
first; [diagrams.md](diagrams.md) shows the order of the verbs and who acts at
each step. Each verb has a one-line entry in the README table and,
where it has one, a page of its own for the rules.

## Install notes

From 0.1.0 on the package is published on npm as `@lannguyensi/spec-gate`;
the command it installs is `spec-gate`.

```sh
npx @lannguyensi/spec-gate --help
npm i -D @lannguyensi/spec-gate   # then: npx spec-gate --help
```

Every JSON report line ends with `gate_version`, the version of the spec-gate
that wrote it.

Text from a repository does not reach the terminal or a log as itself. In a
report line, DEL, the C1 controls, format characters (bidi controls,
zero-width characters, the byte order mark, tags) and the line and paragraph
separators stand as `\uXXXX` escapes, as the C0 controls do in any JSON;
parsing the line gives the exact values. On stderr, and in the text lines the
verbs print on stdout, the same characters and every C0 control except newline
and tab are written as `\u{XX}`. A newline inside a quoted value therefore
still starts a new line there. The `export` briefing and the files the intake
writes are data and are not escaped.

## The git calls of every verb

Every verb that starts git (`intake file`, `intake github`, `digest`, `lint`,
`propose`, `bind`, `answer`, `coldread archive`, `repo-check`, `doctor`, `export`, `closure`, `drift`, `plan-evidence` and
`approve-check`) starts it the same way. The program is the first `git` on
`PATH` that is found at an absolute entry; an empty entry, `.` and any other
relative entry of `PATH` are skipped, and no `git` is looked for in the
repository or in the current directory. The child starts in the directory of
the running node binary, not in the repository and not in the directory the
command was run from, and reaches the repository through `git -C <absolute
path>` (a relative `--repo` is resolved against the current directory first).
A repository that ships a file named `git` therefore cannot have it run.

The same rule holds for the helpers git starts from `PATH`, such as `ssh`
during an intake fetch. The `PATH` the child is given keeps only the entries
that find the `git` program itself (absolute on POSIX, fully qualified on
Windows), joined with `:` or `;`; an empty entry, `.` and any other relative
entry are dropped, an unset `PATH` stays unset, and one with no usable entry
has the variable removed (git then uses its own absolute default search path,
never the current directory; an empty `PATH` would search it). git starts a
helper inside the scanned repository, because it runs there through the `-C` above, so a
helper the repository ships can no longer be reached through a relative `PATH`
entry. Upgrade note: a caller that relied on a relative `PATH` entry to give
git a helper (a credential helper, a wrapper) must now place that helper at an
absolute `PATH` entry, or configure it with an absolute path (for example
`core.sshCommand` in the user's global configuration naming the full path); a
relative entry no longer reaches the git child.

Each git call times out after 30 seconds, after 15 seconds for the two intake
verbs. The environment variable `SPEC_GATE_GIT_TIMEOUT` sets the limit of every
git call of every one of these verbs, to a whole number of seconds from 1 to
3600 in plain decimal digits; the two intake verbs also take `--git-timeout
<seconds>`, which wins over the variable. A value that is set but empty or out
of range stops the verb with exit 2 before its first git call, and the message
names the setting and not its value. A git call that runs past its limit fails
as a git failure of the verb, and its message names the limit and the setting,
and ends with a reason when there is one to give (see "What a git failure
message says").

The environment of every git call has no `GITHUB_TOKEN`, on every path that
starts git (the lint and digest reads and the fetch of `intake`): the token is
for the host API only. Other variables, such as `GH_TOKEN`, are passed on
unchanged. Upgrade note: a credential helper that takes its password from
`GITHUB_TOKEN` in the environment is not given it by spec-gate; configure the
helper with its own credential source. A private remote that only such a
helper could open fails in the two `intake` calls that talk to a remote, with
`spec-gate: no-remote: remote "origin" cannot be read: git ls-remote exited
with status 128; reason: the remote asked for credentials or refused the ones
it was given` or `spec-gate: fetch-failed: cannot fetch "main" from "origin":
git fetch exited with status 128; reason: the remote asked for credentials or
refused the ones it was given` (see "What a git failure message says"); the
message does not say that git was not given `GITHUB_TOKEN`.

Before its first fetch, `intake file` and `intake github` check the layout of
the repository, as `digest` and `lint` do: from the current directory, or from
the directory `--repo` names. The work tree, the git directory and the common
git directory come from one `git rev-parse` call that starts there. The `.git`
entry of the work tree must be a directory or a `gitdir:` file (never a
symbolic link) that leads to that git directory, and the common git directory
must not lie inside the work tree; otherwise the verb stops with `repo-invalid`
and the reason. A linked worktree and a separate git directory outside the work
tree pass. Paths are compared in the form the file system reports, so a
spelling in another case on a case-insensitive volume is the same path. The
check needs git 2.31 or newer (`--path-format=absolute`); the other protections
of these calls already need git 2.38.

`--repo` is strict: a directory that is not inside a git work tree, one git
gives no top level for (for example a work tree whose `.git` file leads to a
bare git directory), and a lookup that times out are refused as `repo-invalid`
and nothing is fetched. From the current directory, a directory with a `.git`
entry that git gives no work tree for is reported as `repo-invalid` with the
reason, not as `no-git-toplevel`. In `intake github`, input errors (spec ID,
issue, token, API URL) are reported before a directory error.

## What a git failure message says

Where a verb reports a git failure, its one stderr line ends with a reason.
Where that reason comes from depends on whether the call talks to a remote.

A call that stays local (every call of `digest`, and the calls of `intake` that
read the repository) shows one line of git's own stderr: the first that starts
with `fatal:`, or with `error:` when there is no `fatal:` line, or with
`warning:`, in any case of the prefix. A line without one of these prefixes is
never shown; it can be the output of another program. The line is taken from
the complete lines in the first 8 KiB of stderr, at most 400 characters of it
are shown (three dots mark a cut), and control characters and format marks
become `?`. It is shown as git wrote it or not at all: it is withheld whole
when the stderr holds `GITHUB_TOKEN` anywhere (as it is, as a JSON text holds
it, or with control characters and format marks read as `?`; asked about the
whole text as git wrote it, before a line is chosen, masked or cut, so that a
token with a line break inside is found), when it holds an `@` (one `git@` that is the user of an ssh
remote, in a line with no other URL, does not count), or `://` together with a
`?` or a `#`. With no line to show, the message says what it said before.

The two calls of `intake` that talk to a remote (`ls-remote` and `fetch`) show
no text of git at all, for a non-zero exit, a timeout, too much output and a
signal alike. git, a credential helper, ssh and the server all write to that
stderr, and each can repeat a secret of the URL, of the proxy or of a helper's
command line. The message names a failure it recognises in fixed words instead,
for example `git ls-remote exited with status 128; reason: the host name of the
remote could not be resolved`. The first row whose phrase stands in the first
8 KiB of stderr, in any case, gives the reason:

| Phrase in stderr | Reason in the message |
| --- | --- |
| `timed out` | the connection to the remote timed out |
| `could not resolve host`, `unable to look up` | the host name of the remote could not be resolved |
| `host key verification failed` | ssh did not accept the host key of the remote |
| `certificate problem`, `certificate verification`, `certificate subject` | the certificate of the remote was not accepted |
| `terminal prompts disabled`, `authentication failed`, `returned error: 403`, `permission denied (` | the remote asked for credentials or refused the ones it was given |
| `repository not found` (also with the quoted URL in between), `does not appear to be a git repository` | the repository was not found at the remote |
| `couldn't find remote ref` | the branch was not found at the remote |
| `url rejected`, `unsupported proxy syntax`, `remote helper` | the URL of the remote or of its proxy is malformed, or its protocol is not supported |
| `failed to connect`, `connection refused` | no connection to the remote could be made |

When stderr holds something else, the message ends with `git's own text is not
shown because it can hold credentials: run the same git ls-remote or git fetch
by hand to read it`; when it is empty, the message ends as it did before. The phrases are
the untranslated wording, so the two calls run with `LC_MESSAGES=C` (a set
`LC_ALL` is moved to the other locale categories, which stay as they were). A
git, curl or ssh that words a failure in another way gets the hint.

A git call whose exit status is the answer the verb asked for (a name that is
not a branch, a ref that is not there, a path that is ignored) prints nothing of
its stderr, and a lint finding never carries any of it: the messages of the lint
rules are fixed text per code, and the reads of the lint do not ask for stderr
at all, which keeps a git that writes a great deal of it from failing a read
that succeeds today. The digest reports a corrupt commit object in the words of
a commit that is not there, without a reason.

### What a message says about an ignore rule

`doctor`, `propose` and the `bindings-log` rule of `lint` name the ignore file,
the line and the pattern of the rule that would leave `bindings.log` out, as
`git check-ignore -v` reports them. The ignore file is read with
`core.quotePath=false`, so a non-ASCII path is shown as it is and not as octal
escapes; git still quotes a path that holds a control character, a double
quote or a backslash. The path and the pattern are each checked for
`GITHUB_TOKEN`, in the same forms as above, before anything changes them. A
field that holds it is replaced by `(withheld: it holds GITHUB_TOKEN)`.
Otherwise control characters and format marks become `?` and the field is cut
after 200 characters (three dots mark the cut). An empty or unset token
withholds nothing.

## No output shows the token

What spec-gate writes to stdout and stderr does not show the value of
`GITHUB_TOKEN`, apart from the text you asked to print (the last point below).
All of it leaves through the writers of the command line, which look for the
token as it is, as a JSON text holds it, and with control characters and format
marks read as `?`. An unset or empty variable withholds nothing; any other
value, however short, is looked for.

- In a message, a line that holds the token is replaced as a whole, its opening
  words included, by `(withheld: it holds GITHUB_TOKEN)`, and every other line
  stays. The message is replaced as a whole when the token spans a line break.
  An error of `intake file` keeps its code in front of these words, and an
  unexpected error keeps its opening words.
- In a JSON report, each string and each key is checked by itself before the
  report is serialised, and one that holds the token is replaced by the same
  words. The line stays valid JSON.
- Only the output changes. Rules, reports and comparisons work on the real
  paths and names, so findings, counts and exit codes are what they are
  without the token in them. Where a verb refuses its whole output because it
  holds the token, it still does.
- Text you asked to print stays as it is: the briefing of `export` and the
  listing of `source-lines` are the text of your files. A path `export` itself
  puts into the briefing is withheld.

Not covered: the token in another encoding (git writes some control characters
of a path as octal escapes), the output of other programs, and one limit of the
local git calls of `intake`, which are asynchronous and keep only the first
8 KiB of stderr: a token with a line break inside that crosses that bound is
not found, and the part in front of the bound can be shown. This section is
about the two streams; what holds for a file spec-gate writes is said where the
file is described.

## Integration branch other than main

A repository that integrates on another branch than its host default branch
(a gitflow repository whose host default is `main` and whose integration
branch is `develop`) needs no configuration and no new verb: it names that
branch on the command line of every verb that reads git. No verb consults
`origin/HEAD`. Only `intake file` and `intake github` read the remote's HEAD
symref, and only when `--branch` is absent.

The verbs that take the reference branch take it as a full ref name under
`refs/`, exactly as `lint` documents it; the short form `origin/develop` is
refused. For a checkout that fetched `develop` from `origin` that is
`refs/remotes/origin/develop`:

- `spec-gate intake file <path> --id <spec-id> --branch develop` records
  `base_commit` and `commands_ref` as the head of `refs/heads/develop` on the
  remote (`--remote <name>` picks the remote, `--branch <name>` the branch;
  without `--branch` the remote's own default branch is read, as before).
  `--check` neither writes nor fetches, so it uses neither of the two.
- `spec-gate intake github <issue> --id <spec-id> --branch develop` records
  them the same way, from the same code path as `intake file`.
- `spec-gate lint <spec-dir> --repo <dir> --default-ref refs/remotes/origin/develop`
- `spec-gate propose <spec-dir> --repo <dir> --default-ref refs/remotes/origin/develop`
- `spec-gate repo-check --repo <dir> --default-ref refs/remotes/origin/develop`
- `spec-gate doctor --repo <dir> --default-ref refs/remotes/origin/develop`
- `spec-gate export <spec-dir> --format ow --repo <dir> --default-ref refs/remotes/origin/develop`
- `spec-gate approve-check <spec-dir> --repo <dir> --default-ref refs/remotes/origin/develop --github-repo <owner/name> --pr <number>`
  (also with `--merged`)
- `spec-gate closure <spec-dir> --repo <dir> --default-ref refs/remotes/origin/develop --start <commit>`
- `spec-gate drift <spec-dir> --repo <dir> --default-ref refs/remotes/origin/develop --to <commit>`

The pull request that carries the spec must then target `develop` as well:
`approve-check` reports `target-not-default` when the branch the host reports
as the pull request's target is not the branch `--default-ref` holds. The
checkout must hold the branch's history: the fetch of `develop` is the job of
the CI run, exactly as for `main`, and a `--default-ref` that does not resolve
to a commit exits 2.

## The lock of the verbs that change a spec directory

`answer`, `bind`, `lint-ack`, `triage`, `propose` and `coldread archive` take
a lock on the spec directory before they first read its content and release it
after their last write, also after a refusal or an error. Of two of these runs
on one directory, one works and the other is refused with exit 2; nothing
waits for the lock or takes it later.

The lock is the file `.<name>.spec-gate-lock` beside the spec directory
`<name>`, not inside it: a file more in the directory would make it differ
from the commit for `approve-check` and `closure`. It is part of no digest.
The refusal names the file, relative to the directory that holds the spec
directory, and the process id, host and time of its holder. The holder writes
these after it has created the file, so a refusal that finds the file empty or
gone reads it again for about a quarter of a second: a lock that is gone by
then is reported as just released, to be run again, and only a file that stays
empty or unreadable, or names no process, is refused without a holder. A run
removes its own lock only, never that of another process, however old, with
one window: the release looks at the file and then removes it, so a lock that
another run created between these two calls, after a person deleted the first,
is removed. A run that cannot
create the lock file, because the directory that holds the spec directory
cannot be written, is refused like a write that failed (exit 2).

The lock works between runs on one machine. It is not a lock between machines
that share a directory, and two clones or work trees are two directories.

A killed run (a signal it does not survive, a power loss) leaves its lock file
behind, and it can leave a temporary file (`<file name>.tmp-<pid>`) beside the
file it was writing. When no process with the named id runs on the named host,
delete the lock file; do not commit it. A temporary file left in the spec
directory makes it differ from the commit, so delete it as well.

An editor takes no lock. Right before `answer`, `bind`, `lint-ack`, `triage`
and `propose` replace a file, and before `coldread archive` removes the read it
has archived, the verb compares that file with what it read: a file changed in
between is refused with exit 2 and left as it is. An edit saved in the instant
between that compare and the replace or removal is not seen and is lost.
`bind` compares both of its files before it writes the first; when
`bindings.yaml` changes after `bindings.log` was written, the refusal says
that the log holds the entry and the same `bind` is run again.

`intake` and `questions --comment-draft` only create files that do not exist
yet and take no lock.

## intake file

`spec-gate intake file <path> --id <spec-id>` creates `<root>/<id>/source/`
(the spec root: `specs` unless `specs_root` in `.spec-gate/config.yaml` says
otherwise, read at the fetched commit; see [formats.md](formats.md)) in the
target repository from a local file, with `base_commit` and
`commands_ref` set to the head of the remote default branch, or of the branch
`--branch <name>` names. Its other options
are `--repo <dir>` (the target repository, default the git toplevel of the
current directory), `--remote <name>` (the remote whose default branch sets
`base_commit` and `commands_ref`, default `origin`), `--branch <name>` (the
branch of that remote whose head sets them, for a repository that integrates on
another branch than the remote's default; the name must be one `git
check-ref-format --branch` accepts and must not start with `-`, and it is
refused before anything is fetched; see [Integration branch other than
main](#integration-branch-other-than-main)), `--author <name>` (the
author recorded on the body section), `--attach <path>` (record a local
attachment by name, hash, size and type, repeatable; the file is never copied;
see the limits below),
`--no-raw` (do not write `ticket.md` and record `raw: false`) and `--check`
(compare the file with the recorded source: exit 0 when unchanged, 1 on drift, 2
on an error; it writes nothing and does not fetch, so it has no commit to read
`specs_root` at: it reads `.spec-gate/config.yaml` of the working tree's git
toplevel, for the place to look only, and uses the default root `specs/` when
the directory is outside a git work tree or the file does not exist; a file
that cannot be read or is not valid is refused with `specs-root-unusable`
instead of being read as the default). The file
format is described in [formats.md](formats.md). Each git call
times out after 15 seconds; `--git-timeout <seconds>` or
`SPEC_GATE_GIT_TIMEOUT` changes that (the variable is read by every verb that
starts git, with 30 seconds as the default of the others; see [the git calls of
every verb](#the-git-calls-of-every-verb)). With `--carry-from <old-id>` it also
carries the greenfield draft spec `<root>/<old-id>/` of the same repository
over to the new spec ID once the command set it needs has merged: a fresh
`source/` with the new refs, the translation files copied, and in `spec.md`
only the `id`, `base_commit` and `commands_ref` lines changed (see
[formats.md](formats.md#carrying-a-greenfield-spec-over)).

The source must be a regular file at the name itself, not a link, of at most
4 MiB (4194304 bytes), also with `--check`; a larger one is refused with
`source-too-large` and nothing is written. An attachment that is a link is
followed, because you name it. It must be a regular file (a FIFO, a device or a
directory is refused at once) of at most 256 MiB (268435456 bytes); a larger
one is refused with `attachment-too-large`.

The root is read from the commit the intake fetches, so the intake contacts the
remote before a refusal that depends on the spec directory (`source-exists`,
and the checks of a carry-over that read the old spec directory). A refusal
that does not depend on the root, an attachment that cannot be used or a
`--carry-from` value that is no spec ID, is made before anything is fetched.

## intake github

`spec-gate intake github <issue> --id <spec-id>` creates `<root>/<id>/source/`
in the target repository from one GitHub issue and nothing else: the issue
title, body and comments become the sections of `ticket.md` (`title`, `body`,
`comment-1`, ...), in the order the host returns them, and `base_commit` and
`commands_ref` are set the same way `intake file` sets them. `<issue>` is
`<owner>/<name>#<number>`, or the issue number alone with `--github-repo
<owner/name>`; the two ways of naming the repository together are refused. A
number that is a pull request is refused. It writes under the spec root of the
commit it fetches, as `intake file` does: `specs_root` of
`.spec-gate/config.yaml` at that commit, `specs/` without one. The remote is
fetched first, even when the directory already exists, so a refusal that
depends on the root (`source-exists`) is made before the host API is asked
anything; an address or repository name that cannot be used
(`bad-github-input`) is refused before that, and wins over `source-exists`.
Its other options are `--repo
<dir>`, `--remote <name>`, `--branch <name>` (as for `intake file`, the branch
of the remote whose head sets `base_commit` and `commands_ref`), `--git-timeout
<seconds>` (15 seconds by default, `SPEC_GATE_GIT_TIMEOUT` as for every verb)
and `--no-raw` as for `intake file`, and `--api-url <url>` (an
`https:` root, or `http:` for a loopback host, for a test or another host).

The command reads and never writes: every request it makes is a `GET`, and one
that is not is refused before it leaves. It follows no redirect, reads at most
4 MiB per response and 100 comments per page up to 30 pages, and stops at its
own request timeout: 10 seconds, or `SPEC_GATE_GITHUB_TIMEOUT` (whole seconds
from 1 to 3600, by the rule of `SPEC_GATE_GIT_TIMEOUT`; a request is not
repeated; the connect, response header and body timers of Node's own
`fetch` are not changed by it, see [approve.md](approve.md), "Errors and
limits"). The token is read from the environment variable
`GITHUB_TOKEN` only: no option takes it, whitespace and line breaks around it
are dropped, an empty value or one of whitespace only reads unauthenticated
with no `Authorization` header at all, a value that is still not a header value
is refused with a message that names `GITHUB_TOKEN`, and the value is never printed, never
written and never sent to any host but the API root. The source of an issue is
as untrusted as the source of a file: the composed ticket goes through the same
secret scan before anything is written, so a secret in a body or a comment
refuses the run and names the pattern and the line of `ticket.md` without
printing the value. A ticket whose sections the line model of the source
ledger would read differently than written is refused as `section-forged`: the
composed ticket is read by that model before anything is written, and a section
name on any line but the headings the command wrote, or a heading that is not
read as one, stops the run and names the section. An ordinary issue does not
get there: a host line that reads as a heading is written with a leading
backslash and an open code fence is closed at the end of its section;
[formats.md](formats.md) has the rule.

Exit codes: 0 on success with nothing on stdout, 1 is not used, 2 on any
refusal with the code on stderr and nothing written. The codes of this adapter
are `bad-issue` and `bad-github-input` (the argument, the repository or the API
root), the shared intake codes (`invalid-spec-id`, `source-exists`,
`source-not-in-repo`, `secret-scan`, `source-encoding`, `token-in-output`,
`input-too-large` (a section, named in the message, or the composed ticket over
the size the line model reads), `bad-git-timeout`, the git codes),
`section-forged` (above), and the host codes `github-unauthorized`,
`github-forbidden`, `github-not-found`, `github-rate-limited`,
`github-redirect`, `github-body-too-large`, `github-timeout`,
`github-too-many-pages`, `github-shape` and `github-request-failed`. The
refusals of the text come in this order: `source-encoding` for a host text
that is not well-formed UTF-16 (a lone surrogate, named by section), then
`input-too-large` for a section, then
for the composed ticket, then `section-forged`, and only then
`source-encoding` (a NUL byte), `secret-scan` and `token-in-output`; a
section over the size that also holds a secret is refused as
`input-too-large`. A comment
whose author is not the author of the issue is recorded as a divergence, as is
every comment of an issue whose author is `ghost`; the format is in
[formats.md](formats.md).

## source-lines

`spec-gate source-lines <spec-dir> [--json]` lists the units of
`source/ticket.md` read-only and offline, so a role can quote the source line
IDs of the ledger without counting lines. Per unit it gives the ID, the
position (the number in the ID, which is not a line of the file), the line of
`source/ticket.md` (for a code unit the opening fence; an image shares the
line of its text), the kind and the normalised text. Text mode prints one
row per unit with the five values separated by tabs; the text comes from an
untrusted ticket, so every control character (C0, DEL, C1), format character
(bidi controls, zero-width characters, tags) and line or paragraph separator
in it is printed as `\u{XX}`, and a backslash is left as it is. With
`--json` it prints one JSON line (`spec-gate-source-lines/1`, `gate_version`
last) of `{ "id", "position", "line", "kind", "text" }` entries, in which the
same characters are `\uXXXX` escapes and the text round-trips exactly. The
ticket is split again and its IDs and kinds must equal `lines` of
`source/meta.json` in order. It exits 0 for a listing and 2 for a usage error
or a refusal, with one stderr line and nothing on stdout: no `source/meta.json`
or one that does not load, no `source/ticket.md` (a spec taken with
`--no-raw` keeps no text), a spec directory or a file that is a link, a file that is not a regular
file, or a ticket whose line IDs or kinds differ from `source/meta.json`. An edit that keeps the IDs and kinds is not detected: the listing then shows the lines of the file as it is now. The messages name relative paths only.
The code lives in `src/state/`; the IDs are described in
[formats.md](formats.md).

## triage

`spec-gate triage <spec-dir>` derives the triage class from
`<spec-dir>/triage.json`, writes `class` and `rule_version` back through a
temporary file renamed into place, and prints the derivation; a
`triage.json` or a `<spec-dir>` that is a symlink, or a file or directory that
cannot be written, is refused with a named error. It exits 0 when written, 1
when `triage.json` is not valid and 2 on a file that cannot be read or
written and on a usage error: the same 0/1/2 scheme as `lint`, except that a
file that cannot be read exits 2 here, where `lint` reports it as a finding
with exit 1. The rule and the exit codes are
documented in [triage.md](triage.md).

## lint and lint-ack

`spec-gate lint <spec-dir> [--strict] [--final] [--profile <light|full>] [--config <path>] [--repo <dir>] [--default-ref <ref>] [--base <commit>]`
checks a spec directory and prints one JSON report line (`spec-gate-lint/1`);
it exits 0 without errors, 1 with findings (with `--strict`, also for
unacknowledged warnings) and 2 on a usage error (including `--config` with an
empty path or together with `--default-ref` or `--base`, and a git input that
does not resolve). With `--default-ref <full ref name>` it also checks the
reference states of the spec against git, offline and read-only (it never
fetches), in the repository `--repo <dir>` names, which is required with it
and never discovered from `<spec-dir>`; a change is measured from the one merge
base of `HEAD` and the `--default-ref` commit, and several merge bases, none or
a shallow repository exit 2. `--base <full commit id>` is optional: it must lie
on `--default-ref`, measures nothing, and without `--default-ref` exits 2.
Without git inputs those rules are skipped, and under `--final` a skipped error
rule fails the run. A full spec also needs `review/coldread.md`, written for
the digest of its normative layer, once it is `proposed` or under `--final`.

`spec-gate lint-ack <spec-dir> <rule> <id>... --reason <text>` acknowledges the
warnings of one rule for one or more IDs in `acks.yaml`, one entry per ID with
the same reason, in one write: an ID that is refused (blank, already
acknowledged, given twice) refuses the whole call and leaves the file as it
was. `unproven` and `stale-evidence` are refused, whatever the mode: they are
warnings in a draft and errors from `proposed` on, and a missing or stale
baseline is fixed by gathering it again (a `stays-green` row also needs a
command with `{selector}` in the command set; `plan-evidence` names a missing one). The rules, the report, profiles and exit codes are
described in [lint.md](lint.md); the code lives in `src/lint/`.

## propose and bind

`spec-gate propose <spec-dir> --repo <dir> --default-ref <ref> [--base
<commit>]` first refuses unless `spec.md`, `bindings.yaml`, `testplan.yaml`
and, when present, `review/coldread.md`, `triage.json`, `questions.json`,
`source/meta.json`, `acks.yaml` and the files of `evidence/` are the committed
files at `HEAD` (a file at `HEAD` that the work tree lacks is a refusal too).
It also refuses a file over 4 MiB, and a spec whose `bindings.log` is committed
at `HEAD` and missing in the work tree, because a new log would drop the
committed entry.
Only then does it run the final lint with those git inputs (resolved as for
`lint`) and, when it is clean, set the frontmatter `status` to `proposed` and
create `bindings.log` with the commit it ran at; it exits 0 when written, 1 when the final
lint has findings and 2 on any refusal. The log must be committed with the
spec: before it writes anything `propose` asks git whether `bindings.log`
would be ignored (a `.gitignore` or `<root>/.gitignore` rule, `.git/info/exclude`
or a global ignore file) and refuses when it would, naming the file, the line
and the pattern; add an exception such as `!<root>/*/bindings.log`. The spec
directory must be `<root>/<name>`, one level below the spec root of the
settings at the `--default-ref` commit (`specs` unless `specs_root` says
otherwise).

`spec-gate bind <spec-dir> <tp-id> --status
<new|existing> [--selector <s>] [--file <path>] [--fixtures <path>]...
[--notes <text>] [--clear <field>]...` changes one binding of a proposed spec,
appending the full new binding to `bindings.log` and rewriting `bindings.yaml`;
it exits 0 when written and 2 on any refusal. A field the call gives replaces
that field of the row's current binding, a field it does not give keeps the
value it has in `bindings.yaml` as it is in the work tree, and
`--clear <field>` (one of `selector`, `file`, `fixtures` or `notes`) removes
one; an empty `--fixtures` list keeps the list and only `--clear fixtures`
empties it, `--clear` of a field the row does not have is not an error, and
`--clear` of a field that is also given or of a name that is not one of the
four is refused. A kept value is read from the work tree, so the lint reports a
hand edit of the row before the next bind carries it into an entry. The spec
directory must be `<root>/<name>`, as
for `answer`: the root is the `specs_root` of `.spec-gate/config.yaml` in the
work tree (default `specs`), read for the place only. A `bind` that changes the
selector leaves the baseline envelopes of that row with the old selector (any
row kind that has baseline envelopes, not only `stays-green`): the final lint
then reports `stale-evidence`, and `unproven` for a `stays-green` row, as
errors until the baseline is gathered again for the new selector. Both are described in
[lint.md](lint.md), the log format in
[formats.md](formats.md); the code lives in `src/state/`.

## repo-check

`spec-gate repo-check --repo <dir> --default-ref <ref> [--base <commit>]`
checks the whole repository rather than one spec directory: every `spec.md`
at the diff base (the one merge base of `HEAD` and the `--default-ref`
commit, resolved as for `lint`) that is not a draft or has a `bindings.log` must still be
at its path at `HEAD`, parse, keep its id, not go back to `draft` and keep
its log, and a proposed spec that `HEAD` adds or changes under `<root>/<name>/`
has its log beside it in the tree (`log-missing`, the sign of a log an ignore
rule kept out of the commit); a `specs_root` that differs between the diff base
and `HEAD` while a protected spec lies under the old root (in the tree of the
diff base, of the default-branch tip or of `HEAD`) is `specs-root-moved`
(the root is set once; moving specs to a new root is not supported). It prints one JSON report line (`spec-gate-repo-check/1`) and exits
0 without findings, 1 with findings and 2 on a usage error. CI runs it on
every pull request, not only on spec pull requests; it is described in
[lint.md](lint.md) ("Repository check"), the code lives in
`src/repo/`.

## doctor

`spec-gate doctor --repo <dir> --default-ref <ref> [--github-repo
<owner/name> --branch <name> [--api-url <url>]]` reports, read-only and before
the first intake, whether a repository is ready to hold an approved spec: one
JSON report line (`spec-gate-doctor/1`) with one entry per prerequisite in a
fixed order, each with a stable id, a state and a reason, an overall `ok`, and
`gate_version` last. A state is `met` when a source was read and proved the
prerequisite, `not-met` when a source was read and showed it is not met, and
`unknown` when the source could not be read or did not answer; `ok` is true only
when every entry is `met`. The one place a reader's result becomes a state
defaults to `unknown`, so nothing shows up as `met` unless it was read and
proved. The verb writes nothing, locally or on the host.

The entries, in their fixed order, the source each is read from and where, and
what gives each state:

| entry | source, and where it is read | `met` | `not-met` | `unknown` |
| --- | --- | --- | --- | --- |
| `review_enforcement` | the host, asked for `<owner/name>` and `<branch>` (host) | the host enforces a review on the branch (`enforced`) | the host reads the branch's rules and none requires an approving review (`not-enforced`) | the host flags are absent, the request fails, or the host reads neither a ruleset nor classic protection, which a branch with no rule at all reads the same way |
| `approver` | `.spec-gate/config.yaml` at the default ref | `approvers` and `agent_identities` are both non-empty and share no account | one of the two lists is empty, or an account is in both | the settings do not parse or cannot be read |
| `bindings_log` | git, asked at the checkout top level of the working tree | git was asked about one new log under the root, `<root>/spec-gate-doctor/bindings.log`, and would not ignore it | git would ignore that path (the reason names the ignore file, line and pattern) | git cannot answer, or the settings do not parse so the spec root is not known |
| `command_set` | `.spec-gate/commands.yaml` at the default ref | present and valid | absent, or present and invalid | it cannot be read |
| `settings` | `.spec-gate/config.yaml` at the default ref | present and valid | absent, or present and invalid | it cannot be read |

The `approver` reason says that the verb reads the settings and cannot know which
account an agent actually uses; a `settings` entry that does not parse leaves the
`approver` and `bindings_log` entries `unknown`, because both depend on it. An
entry that cannot be read names the known cause of the failed read (the fixed
text of the git reader, never a path outside the repository or git's own output).
With `approval: none` in the settings the entries are still reported as they
read, and the `approver` and `settings` reasons say that `approve-check` never
reports an approval for such a repository. The ignore rules are read from the
working tree and the user's git configuration while the settings are read at the
default ref; a tracked log is never ignored, so the question is asked of a name
that does not exist yet. Only that one path is asked, so an ignore rule that
matches only particular spec names is not seen; the reason says so, and a rule
that covers the whole spec directory is not undone by the advised exception
alone, which is why the reason advises removing the rule as well.

The two git flags are required: `--repo <dir>` is the trusted checkout root and
`--default-ref <ref>` the full ref name of the fetched default branch. `--repo`
is resolved to the checkout top level once, as `repo-check` resolves it, so the
ignore question is asked at the top level even when `--repo` names a directory
below it; only the resolved repository and commit are read afterwards, and a
resolution that refuses ends the run as a usage error. The settings and the
command set are read at that commit, never from the work tree. The host flags are
the optional add-on `init` has: with `--github-repo <owner/name>` and `--branch
<name>` (and `--api-url <url>` only with them) the verb asks the same branch-level
read `init --github-repo` asks and fills `review_enforcement`; the token is read
from the environment variable `GITHUB_TOKEN` only, as for `approve-check`, and no
option takes it. Without the host flags the host is not asked and
`review_enforcement` is `unknown`; a request that was sent and failed makes that
one entry `unknown` and the others are still reported. Incomplete host flags, host
flags without a token, a malformed host option (a `--github-repo` that is not
`<owner/name>`, a `--branch` that is no branch name, an `--api-url` that is no
https URL, a token of a shape the adapter refuses) are all refused before any
request is sent, as a usage error.

Exit codes: 0 when every entry is `met`, 1 when one is `not-met` or `unknown`,
and 2 on a usage error or a refusal, with nothing on stdout. The code lives in
`src/doctor/`.

## export

`spec-gate export <spec-dir> --format ow --repo <dir> --default-ref <ref>`
prints the deterministic `ow` slicer briefing of a proposed spec whose
`spec.md`, `testplan.yaml` and `bindings.yaml` are merged unchanged on the
default branch (the work-tree copies must be byte-equal to the copies at
the `--default-ref` commit, read offline through the same hardened git
layer as `lint`; otherwise a named error exits 2). The export is not gated on
an approval: when `.spec-gate/config.yaml` at the `--default-ref` commit says
`approval: none`, the briefing starts with one comment line, `# not approved
(approval: none): ...`, and is otherwise unchanged; with `required` or
without the key there is no such line, and settings that do not parse there
give the line `# approval level not readable (...)` instead. And
`spec-gate export <spec-dir> --check <slicer-return.yaml>` exits 0 when
every qualified AC and TP id of the spec appears as a whole token in a
string field of at least one task of the slicer return, 1 with the missing
ids listed, 2 on a usage or parse error; the briefing keys, the path
conventions and the token rule are described in
[export.md](export.md); the code lives in `src/exporters/`.

## questions, answer and status

`spec-gate questions <spec-dir>` prints one JSON line
(`spec-gate-questions/1`) with a spec's unanswered questions in numeric ID
order and their counts, exiting 0 with none unanswered and 1 with at least one
listed. With `--comment-draft <file>` it also writes those same questions to
that file as Markdown, ready to paste as one comment, still exiting 0 or 1 by
what it printed; the file must not exist yet, and writing it is refused with
exit 2 when it does. It never posts anything anywhere.

`spec-gate answer <spec-dir> <question-id> (--answer <text> [--option
<label>] | --accept-recommended) --channel <file|chat|comment> --author <login>
[--comment-url <url>] [--provisional [--until <text>]]` appends one answer to a
draft spec's `questions.json`, with the time taken from the clock and the
channel, author and optional comment URL recorded as provenance; it exits 0
when written and 2 on any refusal. `--provisional` records a working answer
(`--until` says what it waits for and needs `--provisional`); a provisional
answer can be answered again, which keeps the old one in `history`, and
`spec-gate answer <spec-dir> <question-id> --confirm --channel <file|chat|comment>
--author <login> [--comment-url <url>]` makes it final, keeping its text. A final
answer is never replaced. Details in [questions.md](questions.md).

`spec-gate status <spec-dir>` prints one offline JSON line
(`spec-gate-status/1`) with the spec's status, triage class stored and derived,
question counts, open residuals, bindings by status, `bindings.log` entry count
and propose commit, ack count, and the cold-read outcome (`coldread`), exiting 0
for a report. A file that does not
load is `null` with its code in `errors` and the same code beside its file
name in `error_details`. The frontier rule, the provenance and the exit codes
are described in
[questions.md](questions.md); the code lives in `src/state/`.

## coldread archive

`spec-gate coldread archive <spec-dir> [--probe]` moves the cold read of a
draft spec out of the way before the next round of the cold-read loop saves a
new one. `review/coldread.md` becomes `review/history/coldread.r<n>.md`; `n` is
the `round` the file records, and a file that records none takes one more than
the highest archive number of its kind already in `review/history/` (1 when
there is none). With `--probe`, or without it when `review/coldread.md` does
not exist and `review/coldread.probe.md` does, the probe artefact becomes
`review/history/coldread.probe.r<n>.md` the same way; with both files present
and no `--probe`, only `review/coldread.md` moves. The archive is created
through the same exclusive write the other state verbs use, then the source is
removed, so an archive is never replaced and a refusal leaves both files as
they were. The verb prints `archived <from> as <to> (round <n>)` and exits 0.

It exits 2 on a usage error and on every refusal, with one line on stderr and
nothing on stdout: `<spec-dir>` is not a directory, is a symlink or is not
`<root>/<name>` under the spec root of the work tree; `spec.md` cannot be
read or its status is not `draft`; the file to move does not exist, cannot be
read as a regular file or is not a valid cold read; `review/history` is not a
real directory; the archive name already exists; another run holds the lock of
the spec directory; the file to move changed since it was read; a write is
refused (the lock file, the archive or the removal). Nothing in `review/history/`
is read by the lint, `digest`, `status` or the probe-artefact checks (so an
archived probe cold read does not stop `propose`). The procedure the verb
belongs to is in [roles.md](roles.md). The code lives in
`src/state/coldread-archive.ts`.

## approve-check

`spec-gate approve-check <spec-dir> --repo <dir> --default-ref <ref> [--base
<commit>] --github-repo <owner/name> --pr <number> [--api-url <url>]` checks
whether the proposed spec of an open GitHub pull request is approved and
prints one JSON report line (`spec-gate-approve/1`) with the eight conditions,
the repository check among them, and the commands the spec refers to. It
exits 0 when approved, 1 when not and 2 on a usage error or refusal; only 0
means approved. With `review_enforcement: report` in `.spec-gate/config.yaml`
on the default branch a review enforcement the host cannot read does not fail
condition 6; the report then names the gap `review-enforcement-unverified`
(with the default, `require`, it fails). With `approval: none` there the
check never reports an approval: the conditions are evaluated as always,
`approved` is `false`, the report names the gap `approval-disabled`, and the
exit code is 1. The token is read from the environment variable
`GITHUB_TOKEN` only (whitespace around it is dropped): no command line option
takes it. The time one request to the host may take is 10 seconds, or
`SPEC_GATE_GITHUB_TIMEOUT`, set like `SPEC_GATE_GIT_TIMEOUT`. spec-gate never
prints the value of an option in its error output (the option's name stays).
A bare argument before the verb name is printed as an unknown command, so the
token belongs in the environment only. The checkout
must be at the head commit of the pull request, not at a merge of it. It is
described in [approve.md](approve.md) ("CLI"); the code lives in
`src/approve/` and `src/host/`.

## closure

`spec-gate closure <spec-dir> --repo <dir> --default-ref <ref> --start
<commit> [--head <commit>] [--at-head] [--github-repo <owner/name>
[--api-url <url>]]` prints one JSON report line
(`spec-gate-closure/1`) that says for every row of the test plan, as the
merged spec commit holds it, whether the evidence files in the spec directory
prove it at or after the start commit: `proven`, `failed`, `unproven`,
`not-decidable` (measurement, manual and runtime rows, which are for review)
or `pending-post-deploy`, with the reason and every envelope that does not
count. `spec.md` and `testplan.yaml` are read at the merged spec commit, never
from the work tree; `bindings.yaml` and `evidence/` are read from the spec
directory. An envelope counts only when its phase is `closure`, its commit
lies on `start..head`, its work tree was clean and its digest and selector
match the row's command and binding. It exits 0 when no row is `failed` or
`unproven`, 1 when one is, and 2 on a usage error or a refusal (a start commit
that is not the merged spec commit or a descendant of it, or not an ancestor of
(or equal to) the `--default-ref` commit, a head that is not the start or a
descendant of it, a merged spec that is not proposed, a command set that cannot
be read, an evidence or bindings file that does not load, or, with `--github-repo`,
more than 100 distinct `(commit, ci_run)` pairs among the counted `producer:
ci` envelopes: `ci-pairs-too-many`). It is
read-only, and offline unless `--github-repo <owner/name>` asks for the host:
with it the run of every counted `producer: ci` envelope is checked against
that GitHub repository (the token from `GITHUB_TOKEN`, as for
`approve-check`) and the row is marked verified only when the host vouches
for the run and the conclusion of the run fits the envelope's result; no
host answer changes a row's state. The squash rule is not
applied. The closing check is not gated on an approval: when
`.spec-gate/config.yaml` at the `--default-ref` commit says `approval: none`,
the report carries `approval: "none"` before `ok` and stderr holds the one
line `spec-gate: closure: not approved (approval: none)`; settings that do
not parse there give `approval: "unreadable"` and the line `spec-gate:
closure: approval level not readable (...)`. Neither changes a row, `ok` or
the exit code, and with `required` or without the key there is no field and
no line. With `--at-head` the run also refuses unless the spec directory
equals the one of the evaluated head byte for byte (`worktree-not-head`),
`spec.md` and `testplan.yaml` at the head are the copies the merged spec commit
holds (`spec-changed-on-branch`: a branch that changes its own spec needs it
merged first), and the `bindings-log` check, run with that head from the merged
spec commit and from `--start`, has no finding (`bindings-log-failed`, naming
the finding codes only; `bindings-log-not-checked` when it could not run);
without it nothing changes. A hand edit that landed before or with the latest
change of a squash- or rebase-merged spec is not found; see "At the head" in [closure.md](closure.md).
It is described in [closure.md](closure.md); the code lives in `src/closure/`.

## drift

`spec-gate drift <spec-dir> --repo <dir> --default-ref <ref> --to <commit>
[--allow-unmerged]` prints one JSON report line (`spec-gate-drift/1`) listing every path that
changed between a merged proposed spec's `base_commit` and `--to` that a
binding `file` or `fixtures` entry or a Non-goal `paths` entry covers, with
the Non-goal IDs of each hit and the Non-goal IDs that name no paths listed
under `review_only`. It reads the spec, test plan and bindings from the
`--default-ref` tree through the export merged check and measures the changes
with one `git diff-tree` of `base_commit` with `--to`, both sides of a rename
included. It fails closed: `--to` must be `base_commit` or a descendant of it
on the default branch, `base_commit` an ancestor of the default commit, and a
Non-goal path it cannot judge is a refusal, never a silent "no drift". It
exits 0 with no hit, 1 with a hit, and 2 on a usage error or a refusal. With
`--allow-unmerged` a `--to` that is not on the default branch is accepted, the
spec, test plan and bindings are read at the `--default-ref` commit alone (the
work tree copies are not compared) and the report carries `allow_unmerged:
true`; every other refusal stays, and the spec directory is still located by
name in the work tree (a link among its parents is refused). It is read-only
and offline, and `discovery.md` (free text, no path grammar) is never matched. It is described in [drift.md](drift.md); the code lives in
`src/drift/`.

## plan-evidence

`spec-gate plan-evidence <spec-dir> --phase baseline|closure --repo <dir>
--default-ref <ref>` prints one JSON line (`spec-gate-evidence-plan/1`): the
input of the host runner of step [4b] and of the evidence of the closing check.
For each test-plan row of the phase it names the command to run, so nobody
copies commands, selectors and digests by hand. The runner itself stays outside
spec-gate: the verb runs no command of the repository, writes nothing and
fetches nothing.

The fields, in the order of the line: `format`, `spec` (the spec id), `phase`,
`base_commit` (the commit a `baseline` run is made at), `commands_ref`,
`discovery_argv` (the `discovery` argv of the command set, `null` when it has
none), `rows`, `blocked` and `gate_version`, last as in every report. A `rows`
entry holds:

| field | value |
|---|---|
| `id`, `kind` | the test-plan row |
| `command` | the name of the command in `.spec-gate/commands.yaml` at `commands_ref`: the `check_command_ref` of a `static` row, the one command that carries `{selector}` for any other row |
| `argv` | the argv template exactly as in the command set, the `{selector}` element still in it |
| `selector` | the selector of the row's binding to put in its place, `null` for a `static` row |
| `commands_digest` | the digest an envelope of the row must carry (`expectedCommandsDigest` of `argv`, the one the lint and the closing check compare with) |
| `evidence_file` | the file the envelope is appended to, relative to the spec directory (`evidence/TP-<n>.jsonl`) |

An envelope made from a row, with the `commands_digest` and the `selector` as
printed, is neither `digest-mismatch` nor `selector-mismatch` in the lint and
the closing check. The runner still sets `commit`, `dirty`, `phase` and the
rest of the envelope itself.

Phase `baseline` plans the `stays-green` rows. Phase `closure` plans the kinds
the closing check judges from envelopes: `stays-green`, `red-first` and
`static`. Rows of other kinds are left out.

A row that should be planned but has no determinable command or selector is
listed under `blocked` with its `id` and a `reason`: `selector-missing` (a row
that is not `static` and whose binding has no selector), `selector-command-missing`
(a selector-bound row while no command of the set carries `{selector}`) or
`command-unknown` (a `static` row whose `check_command_ref` names no command of
the set). The line is still printed, with the rows that could be planned.

It exits 0 when every row of the phase is planned, 1 when `blocked` is not
empty, and 2 on a usage error or a refusal (a precondition that does not hold;
no line is printed then).

`spec.md`, `testplan.yaml` and `bindings.yaml` are read from the spec directory
on disk, a draft included, because the runner works while the spec is written.
Only the command set needs a trusted source: it is read through the same
function as the lint and the closing check, at `commands_ref` only, and a
`commands_ref` that is not a commit of `--repo` that is an ancestor of the
`--default-ref` commit is refused (`commands-ref-untrusted`), so a command file
of the work tree, such as `drafts/commands.yaml`, is never read. The other
refusal codes are `commands-file-missing`, `commands-file-invalid`,
`git-input-invalid`, `spec-dir-invalid`, `spec-invalid`, `testplan-invalid`,
`bindings-invalid`, `phase-invalid` and `unknown-argument`; the verb has no
help option of its own and does not repeat an argument it refuses. The code
lives in `src/plan-evidence/`.

## init

`spec-gate init [-H, --harness <list>] [-t, --target-dir <dir>] [--force] [--agents-md]
[--github-repo <owner/name> --branch <name> [--api-url <url>]]`
installs the skill and the three role files of the package for Claude Code,
Codex and opencode (`all`, or a comma list of `claude`, `codex` and `opencode`;
default `claude`) below the target directory, which is the working directory
unless given and must exist: `.claude/skills/spec-gate/SKILL.md` and
`.claude/agents/spec-gate-<role>.md`, `.agents/skills/spec-gate/SKILL.md` and
`.codex/agents/spec-gate-<role>.toml`, `.opencode/skills/spec-gate/SKILL.md` and
`.opencode/agents/spec-gate-<role>.md`. It writes a file only when it is absent,
leaves a file with other bytes as `conflicted` (exit 1), or as `outdated` (exit 1,
with `from_version`) when the bytes are what an earlier release rendered for that path,
unless `--force` is given (then it replaces it), refuses a link and a path outside the target
directory, and inspects every file of every requested harness before it writes
the first, so a refusal known from the tree (exit 2) leaves the tree as it was.
A directory replaced by a link after its last check is followed and the write
can land outside the target; after each write `init` checks the real location
of the file and reads it back, and reports `write_failed` for that file when it
lies outside, cannot be read back, is not the file whose identity was taken or
holds other bytes than planned; the checks are by path and do not cover every
swap (see [init.md](init.md), which states what stays unnoticed). With `--agents-md`
it also installs the entry rule, when a request goes to spec-gate first, as a
section between spec-gate's own markers in `AGENTS.md` of the target directory:
the file is created or the section appended, only the lines between the markers
are ever replaced (and only with `--force`, when the text differs), a fence that
is not well-formed (a marker inside a code block included) is `conflicted` and
never written, and a link, a file that is not regular, not readable, over 1 MiB
(or grown past it by the section) or not UTF-8 is refused (exit 2) before any
file is written. Without the option `AGENTS.md` is neither read nor written.
Claude Code reads `AGENTS.md` only through an import in `CLAUDE.md`, which `init`
does not write. It prints one JSON report line
(`spec-gate-init/1`) with the status of each file, `AGENTS.md` last and without a
`harness` field. With `--github-repo` and
`--branch` (both, with the token in `GITHUB_TOKEN` as for `approve-check`) it
first asks the host whether a review is enforced on that branch and adds a
`proposal` to the report: `review_enforcement: require` when the host enforces
the review or reads as not enforcing it (the reason then says a review rule is
needed), `report` when the host cannot be read. It never writes
`.spec-gate/config.yaml` and never proposes a value for `approval`; a host
that cannot be asked ends the run with exit 2 before anything is written, and
without the flags no host is asked. Re-run it after an update of
the package. It is described in [init.md](init.md); the code lives in
`src/init/`.

## digest

`spec-gate digest <spec-dir> [--repo <path>]` prints the digest of the
normative layer of a spec directory, reading the commands from a git work
tree whose git directory is the one a checkout has (a pull request cannot
commit one of its own). It exits 0 with the digest, 1 when an input's content
is invalid and 2 on an input that cannot be read, a git failure and a usage
error: the same 0/1/2 scheme as `lint`, except that an input file that cannot
be read exits 2 here, where `lint` reports it as a finding with exit 1; nothing is printed to stdout on an error. What goes in,
what stays out, the canonical form and the errors are described in
[digest.md](digest.md). The code lives in `src/canonical/`.

## Skill and roles

The package ships a skill (`assets/skill/SKILL.md`) and three role files
(`assets/agents/discoverer.md`, `translator.md` and `cold-reader.md`) for an
agent that drives the pipeline from request to proposed spec. The skill routes
each step to the verb or role that performs it, and each role file lists the
files that role may write, treats the request and repository content as data,
and ends with a YAML return. `spec-gate init` installs them into a repository
for Claude Code, Codex and opencode (see [init.md](init.md)). What
each role does and returns is described in [roles.md](roles.md).

## Formats

The files `spec-gate` reads and writes, their grammars, the field-to-layer
table and the revision each step reads each input at are described in
[formats.md](formats.md). The parsers live in `src/formats/`.

## Approval (the check behind approve-check)

Whether a proposed spec counts as approved is derived by `checkApproval` in `src/approve/` from the facts a host adapter (`src/host/`) supplies and from git; `spec-gate approve-check` runs it for a pull request on GitHub. After the merge, `spec-gate approve-check --merged` checks from the tip of the default branch whether what the merged pull request left there is the spec that was approved; an approval counts there only when the host's record of the target branch shows that the pull request already brought the spec when the review was submitted, so the token must be able to read that record (the permission that reads the commits of the branch), and only when the events of the pull request show no change of its target at or after the review, so the token must also be able to read those events (covered by the permission for pull requests). The conditions, the report and the limits are described in [approve.md](approve.md).
