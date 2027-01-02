# Lint

## In one minute

`spec-gate lint <spec-dir>` reads a spec directory, runs a fixed list of rules
and prints one JSON line. An error means the spec is not ready and gives exit 1;
a warning is visible but does not fail the run (unless `--strict`), and a
warning that can be acknowledged takes a reason through `lint-ack`. Two
warnings, `unproven` and `stale-evidence`, are errors once the status is
`proposed` or the run is `--final`, and cannot be acknowledged at all: a
stays-green row needs a fresh passing baseline envelope before the spec can be
proposed. Three modes
matter in practice. A plain `lint` reads the files only, and lists the rules that
need git under `skipped`. With `--repo` and `--default-ref` the git rules run
too. With `--final` the spec is judged as if it were `proposed`, and a skipped
error rule (one that could not look for lack of git or of an input) is an
error, so a final run that did not look is not a pass. `propose` runs
the final lint itself before it changes anything.

The [worked example](example.md) runs all three on one spec and shows the line
each prints. The reference below lists every rule.

`spec-gate lint <spec-dir>` checks a spec directory and prints one JSON
report line. It is deterministic: the same files give the same report, byte
for byte, and the report holds no absolute path and no time. The engine
reads the spec directory's files; it never runs a command, and it reads a git
repository only when it is given a reference (see "Git inputs"), offline and
read-only: it never fetches and never writes.

```
spec-gate lint <spec-dir> [--strict] [--final] [--profile <light|full>] [--config <path>]
                          [--repo <dir>] [--default-ref <ref>] [--base <commit>]
                          [--probe-commands <path>]
spec-gate lint-ack <spec-dir> <rule> <id>... --reason <text>
spec-gate propose <spec-dir> --repo <dir> --default-ref <ref> [--base <commit>]
spec-gate bind <spec-dir> <tp-id> --status <new|existing> [--selector <s>] [--file <path>]
               [--fixtures <path>]... [--notes <text>] [--clear <field>]...
```

`propose` and `bind` change the state of a spec and are described under
"Propose and bind" below.

## What is read

| File | Required | Read as |
|---|---|---|
| `spec.md` | yes | the spec grammar in [formats.md](formats.md) |
| `testplan.yaml` | yes | the test-plan format |
| `bindings.yaml` | no | the bindings format |
| `questions.json` | no | the questions format |
| `triage.json` | no | the triage format; decides the profile |
| `source/meta.json` | no (the full profile reports its absence through `ledger-complete`) | `base_commit` and `commands_ref` (each a full commit id, 40 or 64 lower-case hex digits, both required) and the source line list (`lines[]`, each `{ id, kind }`) |
| `acks.yaml` | no | acknowledged warnings, see below |
| `review/coldread.md` | no (the full profile reports its absence through `coldread`, once the status gate is open; a file that is there must parse in every profile and status) | the cold-read format in [formats.md](formats.md): a frontmatter of `digest` and `independent` and the optional `round` and `open`, then free text that is never read; `review/history/` below it holds the archived reads of earlier rounds (`spec-gate coldread archive`) and is never read by the lint |
| `evidence/` | no | the runner's evidence directory, one `TP-<n>.jsonl` per test-plan row, JSON Lines (see [formats.md](formats.md)); the layout itself is checked, see the evidence rules |
| the file given to `--config` | no | repo-wide settings in `.spec-gate/config.yaml` format; it sits outside the spec directory and is only read for `--config`, which cannot be combined with git inputs |
| `review/coldread.probe.md` | only in probe mode, in place of `review/coldread.md` (see "Probe mode") | the cold-read format, for the probe digest |
| the file given to `--probe-commands` | no | the command set, in place of `.spec-gate/commands.yaml` at `commands_ref`; see "Probe mode" |
| `.spec-gate/config.yaml` at the reference commit | no | the same settings, read from git instead of a path when git inputs are given; see "Git inputs" |

The spec directory itself must not be a symlink: `lint` refuses it with exit 2
before reading anything. Every read refuses a symlink and anything that is not
a regular file (a file below a directory that is a link counts), refuses a file over 4 MiB, and
decodes UTF-8 strictly. Each problem is an error finding, never an
exception and never exit 2:

- rule `file`: the file is missing (only for a required file), or its code is
  one of `input-missing`, `input-unreadable`, `input-not-regular`,
  `input-too-large`, `input-not-utf8`.
- rule `format`: the file does not parse. The format error's `code` and
  `path` are carried through, and `id` is set when the path starts with an ID.

A file that did not parse is skipped by every rule that needs it. A broken
`testplan.yaml` gives its format errors and no "AC is uncovered" findings.

## Report

One line on stdout, format `spec-gate-lint/1`:

```json
{"format":"spec-gate-lint/1","spec":"<frontmatter id or null>","mode":"lint","profile":"full","profile_source":"triage","status":"draft","ok":true,"errors":[],"warnings":[],"acked":[],"skipped":[],"counts":{"errors":0,"warnings":0,"acked":0},"gate_version":"<version>"}
```

| Field | Meaning |
|---|---|
| `spec` | the frontmatter `id`, or `null` when `spec.md` did not parse |
| `mode` | `lint`, or `final` with `--final` |
| `profile` | `full` or `light` |
| `profile_source` | `triage`, `flag` or `default` |
| `status` | the frontmatter `status`, or `null` |
| `ok` | no error, and with `--strict` no unacknowledged warning |
| `errors`, `warnings` | findings |
| `acked` | acknowledged warnings, each a finding plus `reason` |
| `skipped` | the rules not evaluated in this run, each `{ rule, reason }`, sorted by rule id |
| `counts` | the length of `errors`, `warnings` and `acked` |
| `probe` | `true`, only in probe mode (`--probe-commands`); absent otherwise |
| `probe_commands_sha256` | `sha256:<hex>` of the bytes of the `--probe-commands` file, only in probe mode; absent otherwise |
| `gate_version` | the version of the spec-gate that wrote the report, read from its `package.json`; always the last field |

A finding is `{ rule, level, file, path, id?, line?, code?, message }`:

- `file` is relative to the spec directory. A finding about a repository file
  outside it names `repo:<path relative to the repository root>` instead. A
  finding about the file given to `--config` names `config:<basename of that
  path>` (for example `config:config.yaml`); the caller's path never appears
  in the report, and its message names the basename only.
- `path` is dotted like the format layer: `$`, `AC-2`, `TP-1.kind`, `[0].rule`.
- `id` is the spec or test-plan ID the finding is about, or a target the rule
  defines (`triage` for `profile-default`).
- `line` is the 1-based line where the file is line oriented.
- `code` is the stable code of the underlying problem for `file` and `format`
  findings.
- `level` comes from the rule registry, never from the rule. A rule that is
  raised at the gate (`unproven`, `stale-evidence`) has two levels there, and
  the finding carries the one that holds in this run: `warning` in a plain lint
  of a draft, `error` when the status is `proposed` or the run is `--final`.

`skipped` names every rule that was not evaluated, with one reason: `profile`
(the rule does not run in the active profile), `gate` (a gated rule while the
status gate is closed), `input-absent` (an input the rule needs is not there),
`input-failed` (an input the rule needs or uses did not parse or could not be
read) and `no-git` (the rule needs a repository and no git input, neither
`--default-ref` nor `--base`, was given). A rule
that was evaluated and found nothing is not listed. Reasons are checked in the
order `profile`, `gate`, `no-git`, `input-failed`, `input-absent`; the first
that applies is the one named. `skipped` is sorted by rule id.

A skipped rule did not look, so it is not a pass. Under `--final`, which is the
run that gates `propose` and approval, every error rule skipped with reason
`no-git` or `input-absent` adds one error finding of the engine rule
`rule-skipped`: `file` and `path` are `$` (the run, not a file), `id` is the
skipped rule's id, `code` is the reason, and the finding cannot be
acknowledged. The reasons `profile` and `gate` are legitimate (the rule does
not apply, and no gate is closed under `--final`), and `input-failed` already
failed the run with the `file` or `format` error of the broken input, so none
of them adds a finding. A rule raised at the gate (`stale-evidence`) counts as
an error rule under `--final`, so a final run without git inputs gives
`rule-skipped` for it. Warning rules never add one. The `skipped` list stays
as it is. Without `--final` nothing changes. In practice a final run needs
git inputs, and every optional file that an error rule needs, such as
`triage.json` for `triage-stale` or `source/meta.json` for
`meta-frontmatter-mismatch`, must be there.

`errors`, `warnings` and `acked` are each sorted by `file`, `line` (a finding without a line first),
`path`, `rule`, `id` (none first) and `message`; strings compare by UTF-16 code
unit. Usage errors go to stderr as text, never into the report.

A path or a name from git or the file system that holds `GITHUB_TOKEN` is shown
as `(withheld: it holds GITHUB_TOKEN)` in the findings of `spec-changes-config`,
`bindings-log` and the `evidence/` layout; see [commands.md](commands.md#a-path-or-a-name-that-holds-the-token).

## Exit codes

| Code | Meaning |
|---|---|
| 0 | no error finding, and with `--strict` no unacknowledged warning |
| 1 | the report has an error, or with `--strict` an unacknowledged warning |
| 2 | a usage error (unknown option, missing argument, a bad `--profile` value, a `--config` value with no file name or together with git inputs, a git input without `--repo` or that is refused, see "Git inputs", a `--probe-commands` file that cannot be read or a probe run without git inputs, see "Probe mode"), a spec directory that is missing or not a directory, or an unexpected exception |

Help and version exit 0. `lint-ack` exits 0 when it wrote its entries and 2 on
any refusal. The two state verbs follow the same convention:

| Verb | 0 | 1 | 2 |
|---|---|---|---|
| `lint` | no error finding | findings | usage error, not a spec directory, unexpected exception |
| `lint-ack` | entries written | never | usage error, any refusal, unexpected exception |
| `propose` | `status: proposed` and `bindings.log` written | the final lint has an error finding (its report on stdout, nothing written) | usage error, any refusal (nothing written, except when the second write fails after the first: then `spec.md` is already proposed, see below), unexpected exception |
| `bind` | entry appended and `bindings.yaml` written | never | usage error, any refusal (nothing written, except when the second write fails after the first: then `bindings.log` already holds the entry, see below), unexpected exception |

A refusal is one line on stderr and nothing on stdout. `intake file` keeps its
own exit codes; `digest` and `triage` use 0/1/2 as described in
[digest.md](digest.md) and [triage.md](triage.md).

## Propose and bind

`spec-gate propose <spec-dir>` moves a draft to `proposed`. It needs git
inputs, given and resolved as for the lint (see "Git inputs"), and refuses,
writing nothing, when they are missing (`--repo` alone is not enough), when
the spec directory is not `<root>/<name>`, exactly one level below the
spec root of the repository (`specs`, or the `specs_root` of the settings at the
`--default-ref` commit), when
the frontmatter `status` is not `draft`, when `bindings.log` already exists or
is committed at `HEAD` and missing in the work tree,
when git would ignore `bindings.log` (see below), when the spec directory
holds an entry of any type at `review/coldread.probe.md`
(`probe-artefact-present`, see [roles.md](roles.md)), or when a file the final lint reads from the work tree is not, there, byte
for byte the file at `HEAD` at its exact path. The compared inputs are the
ones the lint loads (`loadInputs`, `loadAcks` and `loadEvidence` in
`src/lint/load.ts`), and no others. `spec.md`, `bindings.yaml` and
`testplan.yaml` are always judged: missing, not a regular file, over 4 MiB, not committed
at `HEAD` or different from `HEAD` is a refusal (the propose entry hashes the
committed `bindings.yaml`, so a spec without bindings commits a
`bindings.yaml` holding `{}`). `review/coldread.md`, `triage.json`,
`questions.json`, `source/meta.json` and `acks.yaml` are optional: a file that
is present must equal `HEAD` (not a regular file, over 4 MiB, not committed at `HEAD`
under that exact name, a file that a case-folding volume finds under another
case is not that file, or different from `HEAD` is a refusal), and a file that
`HEAD` holds but the work tree lacks is a refusal too, because the lint would
judge the spec without it. A `review` that is a link or not a directory is a
refusal. A `triage.json` that differs could otherwise pick the light profile
and skip the cold read, an uncommitted answer in `questions.json` could end
`dc-unanswered`, and a corrected `source/meta.json` could end
`meta-frontmatter-mismatch`. `evidence/` is compared as a whole: its files
in the work tree and at `HEAD` are the same set of names, each byte for byte
equal; an `evidence` that is a link or not a directory, a directory on one
side only (an empty one included), a missing or extra file and an entry that
is not a regular file are refusals. An optional file that is absent from the
work tree and from `HEAD` is left to the lint: a full spec without a cold read
gets `coldread-missing` (exit 1), a light one needs none. The comparison runs
before the lint, so a refusal prints no lint output, and a message names the
file, never its content. Then
it runs the lint as
`--final` with the same git inputs, in process. A report with an error
finding, a `rule-skipped` one included, is printed on stdout, exit 1, and
nothing is written. On a clean final lint it changes the frontmatter line
`status: draft` to `status: proposed` (no other byte of `spec.md` changes, so
the digest stays the same) and creates `bindings.log` with the propose entry
for the commit at `HEAD`; it prints `proposed <id> at <commit>`. The cold
read must therefore be committed before propose runs, with the test plan,
the triage and every other compared file. Commit `spec.md` and `bindings.log` next.

The log must reach the repository, so `propose` asks git whether the path it
would write is ignored, before it writes anything and after the existing-log
check: a plain `git check-ignore` on `<root>/<name>/bindings.log`, decided by its
exit status (never `--no-index`, so the answer is the one `git add` acts on).
An ignored path is a refusal that names the ignore file, the line and the
pattern (`.gitignore:3 (pattern *.log)`, `specs/.gitignore`,
`.git/info/exclude`, or the user's global ignore file), and nothing is written.
The fix is an exception after the rule, for example `!specs/*/bindings.log`
(`!<root>/*/bindings.log` for a configured spec root; the last matching line of a file decides); the file name and the pattern are
printed with control, format and line or paragraph separator characters
replaced by `?` and cut at 200 characters. A git that
cannot answer is a refusal with its code. The lint sees the other side of the
same fault: see `log-ignored` under "Bindings log". `spec.md` is written first and `bindings.log` second: a
run stopped between the two leaves a proposed spec without a log, which
`bindings-log` reports. To recover, restore `spec.md` from `HEAD` (for example
`git checkout -- <spec-dir>/spec.md`) and run `propose` again.

`spec-gate bind <spec-dir> <tp-id> --status <new|existing>` is the one way a
binding changes after `proposed`. It refuses, writing nothing, unless the
status is `proposed`, the TP ID is a row of `testplan.yaml` and already a key
of `bindings.yaml` (no ID is added or renamed), `bindings.log` parses, the new
binding (built field by field from the row's current binding in `bindings.yaml`
and the options of the call: an option given (`--status`, `--selector`,
`--file`, every `--fixtures` (which replaces the whole list), `--notes`)
replaces that one field, an option not given keeps the value the row has, and
`--clear` with one of `selector`, `file`, `fixtures` or `notes` removes a field
(an empty `--fixtures` list keeps the list; only `--clear fixtures` empties it).
A kept value is read from `bindings.yaml` as it is in the work tree, so a hand
edit of that row is taken over into the next entry, which the lint reports
before the bind; `--clear` of a field the row does not have is not an error,
while `--clear` of a field that is also given, or of a name that is not one of
the four, is a refusal) passes the bindings parser, and its status suits the
row's kind: a kind with binding
status `existing` at `proposed` takes `existing` only, `any` takes either,
`none` takes no binding, and `new` (red-first) may move on to `existing` once
the test exists but never back. It appends one bind entry with the full new
binding to `bindings.log` and rewrites `bindings.yaml` (a block mapping in its
key order; comments are dropped), each through a temporary file renamed into
place, and prints `bound <tp-id> (entry <n>)`. `bindings.log` is written
first: a run stopped between the two leaves a log one entry ahead of
`bindings.yaml`, which `bindings-log` reports as a replay mismatch, and
running the same bind again repairs it. `bind` reads no git; the lint checks
the log against the propose commit.

`propose` and `bind` hold the lock of the spec directory for their whole
read and write, and a file changed by hand in between (`spec.md` for
`propose`, `bindings.yaml` or `bindings.log` for `bind`) is refused and kept.
The lock works on one machine, a killed run leaves `.<name>.spec-gate-lock`
beside the spec directory for a person to delete, and an editor takes no lock
(see
[commands.md](commands.md#the-lock-of-the-verbs-that-change-a-spec-directory)).

A bind entry that a kind tightened after `propose` has made invalid (`bind-kind`)
cannot be saved by `bind`, and its log line is not edited in place. Before the
log is merged, recover on the branch: remove that entry and every entry after
it from `bindings.log` (the later entries follow its sequence number, so
removing it alone gives `log-seq`), restore `bindings.yaml` to the replay of the
entries that remain (the `bindings.yaml` as committed together with the last
entry that stays), and bind again under the new kind if that kind takes a
binding. The later entries that were removed with it were valid: bind each of
them again afterwards. After the merge the entries are fixed (`log-rewritten`).

## Repository check

The lint looks at one spec directory, the one it is run on. It cannot see a
spec that no longer has a directory at `HEAD`: a deleted spec directory, a
rename together with a new id, or a spec moved from anywhere into `specs/`
with a fresh `bindings.log` all leave no directory to lint under the old id.
`spec-gate repo-check --repo <dir> --default-ref <ref> [--base <commit>]`
closes that gap from the other side: it starts at the diff base and walks its
whole tree.

CI must run it on every pull request, not only on pull requests that touch a
spec: the pull request that deletes a spec is exactly the one a spec-only
trigger would skip. Give it the same git inputs as the lint; they are
resolved the same way (see "Git inputs"): `--repo` is the trusted checkout
root and never discovered, `--default-ref` is a full ref name and required,
`--base` a full commit id that must lie on `--default-ref` and measures
nothing, and the diff base is the measuring base: the one merge base of `HEAD`
and the `--default-ref` commit (several, none or a shallow repository is a
usage error). Every git
call goes through the lint's hardened runner; nothing is fetched or written,
and both trees are read from the object database, never from the work tree,
so a file restored in the work tree but not committed does not count.

Protected is every regular file named `spec.md` anywhere in the tree of the
diff base (ASCII case ignored, so `Specs/x/SPEC.md` counts; not only under
`specs/`) that parses as a spec and either has a status other than `draft`
or a regular sibling file named `bindings.log` (ASCII case ignored). A
symbolic link, a submodule or a directory named `spec.md` is not a spec and
protects nothing, and neither does a `spec.md` that does not parse at the
diff base. For each protected spec, the tree of `HEAD` must hold:

| Code | Condition at `HEAD` |
|---|---|
| `spec-removed` | a regular file at the same path that parses as a spec; a missing file, a link, a directory, a submodule in its place or a file that stops parsing are all this finding |
| `spec-id-changed` | the same `id` as at the diff base |
| `spec-status-reverted` | a status other than `draft`, when the status at the diff base was not `draft` |
| `log-removed` | a regular file at the path of every sibling `bindings.log` of the diff base |

Two more findings do not start at the diff base alone. `log-missing` starts at `HEAD`; `specs-root-moved` also reads the tip of the default branch and `HEAD`:

| Code | Condition |
|---|---|
| `log-missing` | a spec the pull request adds or changes at `<root>/<name>/spec.md` (its entry differs from the diff base's) with status `proposed` has a regular `bindings.log` (ASCII case ignored) beside it in the `HEAD` tree; `<root>` is `specs` unless `specs_root` says otherwise at the `--default-ref` commit |
| `specs-root-moved` | when `specs_root` at `HEAD` differs from the one at the diff base, no protected spec (a status other than `draft`, or a sibling `bindings.log`) lies at `<old root>/<name>/` in the tree of the diff base, in the tree of the `--default-ref` commit (a spec merged after the pull request forked) or in the tree of `HEAD` (a spec the same change adds); one finding for each spec path that does, whichever tree names it first. The root is set once: a repository that holds protected specs keeps its root, and moving specs to a new root is not supported, because their propose and bind records point at the old paths. Drafts without a log under the old root, and specs outside `<old root>/<name>/`, are not affected |

`log-missing` is the pull-request-wide side of the ignored-log fault: `propose`
writes the log with the status, so a proposed spec with no log in the tree was
committed without it, for example because a `.gitignore` rule matches it, and
the lint of that spec reports it only where the lint is run. The path of the
finding is the `spec.md`; the message says to look at the ignore rules
(`git check-ignore -v <spec-dir>/bindings.log`). It is not reported for a
`draft` or a `superseded` spec, for a spec outside `<root>/<name>/`, for one
the pull request leaves unchanged, nor for a spec whose log the diff base held
and `HEAD` lost (that is `log-removed`, once). It counts toward the cap on
files named `spec.md`: more than 1000 such changed specs at `HEAD` is
`tree-too-large`. Only the tree of `HEAD` is read; the work tree is not asked.

`log-missing` uses the root of the `--default-ref` commit. A proposed spec that
the pull request adds under a new root in the same change that sets
`specs_root` is therefore not judged by `log-missing` (and a later pull request
does not judge it either, as the reference then holds the new root only after
the merge and the spec is unchanged); the lint and `approve-check` of that
spec report the missing log where they run. This is a known gap. Such a change
cannot leave protected specs under the old root in any of the three trees
(`specs-root-moved`), but it can add new ones under the new root.

A protected spec that turns up at `HEAD` under another path is still
`spec-removed` for its old path: a proposed spec keeps its directory. A
superseded spec is protected as well; there is no deletion path for a spec
that left `draft`, it keeps its directory with `status: superseded`. A draft
without a log can be deleted, renamed or changed freely, as long as `HEAD`
does not hold it as `proposed` without a log (`log-missing`, above). A spec
merged on the default branch after the pull request branched off is not
checked for removal, because the diff base does not hold it; `specs-root-moved`
does read the default-branch tip.

Caps: the tree listing of the diff base and of `HEAD` (and, when `specs_root`
changes, of the default-branch tip) may hold at most 50000 entries and 4 MiB
of output (the output cap of every git call), and each tree whose specs are
read at most 1000 files named `spec.md`. Past any cap the report holds the
single finding `tree-too-large` with path `.` and the check stops: it never
passes a tree it did not read in full. A tree that names the same path twice
(a tree object with duplicate entries, which `git fsck` reports and some
hosts reject on push) is refused with exit 2: git's path lookup takes the
first of the entries and a checkout the last, so the check cannot tell which
one the path holds. A git read that fails, such as a tree or a blob missing
from the object database of a partial clone, also exits 2 and never passes.

The report is one JSON line:

```json
{"format":"spec-gate-repo-check/1","ok":false,"reference":"<commit>","diff_base":"<commit>","head":"<commit>","spec_files":3,"findings":[{"path":"specs/a/spec.md","code":"spec-removed","message":"..."}],"gate_version":"<version>"}
```

`reference` is the `--default-ref` commit, `diff_base` the measuring base the
two trees are compared from (the tree of the diff base against the tree of
`HEAD`), and `head` the commit `HEAD` names, all full commit ids; `--base`
changes none of them.
`spec_files` counts the regular files named `spec.md` at the diff base.
`gate_version` is the version of the spec-gate that wrote the report, as in the
lint report.
Findings are sorted by `path`, then `code`, then `message`; a path is
repository-relative and the report holds no absolute path. Exit codes: 0
without findings, 1 with findings, 2 on a usage error (a missing `--repo`, no
`--default-ref`, a `--base` without `--default-ref`, a git input that does not
resolve, several merge bases, none, a shallow repository) or a git read that
fails. The code lives in `src/repo/`. `spec-gate approve-check` runs this check
as its condition 8, from the same measuring base and never from `--base` (see
[approve.md](approve.md)); that does not replace the run on every pull
request.

## Git inputs

The reference-state rules compare what a spec names (`base_commit`,
`commands_ref`) and what a spec change touches (`.spec-gate/`) with git. The
caller gives the repository state; the lint never fetches, never writes and
never reads a remote, so the same repository gives the same report.

| Flag | Meaning |
|---|---|
| `--default-ref <ref>` | a full ref name under `refs/` (for example `refs/remotes/origin/main`): the remote-tracking ref of the pull request's target branch, fetched by the job; resolved to a commit once, offline. An annotated tag peels to its commit. Required with every git input |
| `--base <commit>` | the full id of the pull request base commit (a commit object; an abbreviation and the id of a tag object are refused); validated, it must lie on `--default-ref`, and it measures nothing |
| `--repo <dir>` | the trusted checkout root: a directory inside the git work tree to read; required with `--default-ref` and `--base`, never discovered from `<spec-dir>`; `<spec-dir>` must lie inside that work tree |

Git inputs are given when `--default-ref` or `--base` is, and they need
`--repo` and `--default-ref`: without either the run is a usage error. The repository is never found
by walking up from `<spec-dir>`, because the spec author writes that
directory, and a spec pull request can commit files that look like a git
directory (`HEAD`, `objects/`, `refs/`, `config`, `info/grafts`) and so
present a repository of its own choosing as the one to read. `--repo` alone is
not a git input: the git rules are skipped with `no-git` (and fail a `--final`
run, see above). Everything git needs is resolved once, before any rule runs,
into full commit ids:

- the reference commit: the commit `--default-ref` names. It is the commit
  the ancestry checks compare against and the commit the config is read at.
- the base: `--base` is validated and measures nothing. It must be the full
  id of a commit and an ancestor of the `--default-ref` commit, or equal to
  it (a usage error otherwise: a base that is not on `--default-ref` is a
  commit the author could have put on a branch of their own), and both flags
  are validated, so a bad value is never ignored. `--base` without
  `--default-ref` is a usage error. A host can report a base that is older
  than a default commit the head has merged since; measured from that older
  commit a file the pull request puts back to its old content shows no
  change, and a spec or a log the default branch gained in between is not in
  the tree a check starts from.
- the head: `HEAD` of the repository. The rules read committed state; the
  working tree is not diffed (the spec files themselves are read from the
  working tree as always).
- the diff base: the measuring base, the one merge base of `HEAD` and the
  `--default-ref` commit (`git merge-base --all`). A change made only on the
  default branch after the fork does not count against the spec change.
  Several merge bases (histories that crossed: each side merged a commit of
  the other that the other reached on its own) are a usage error, because git
  would pick one and from one whose tree lacks a spec or a log a change can
  fail to show: merge the default branch into the branch, or rebase onto it,
  so that one remains. A shallow repository is a usage error as well, checked
  first: behind the shallow boundary git can name an older commit as the one
  merge base.

A value that cannot be used is a usage error (exit 2, one line on stderr, no
report), never a finding: a `--default-ref` that is not a valid full ref name
under `refs/` (a short name, a leading dash, a name `git check-ref-format`
refuses), that names no ref, or that does not lead to a commit; a `--base`
that is not the full id of a commit in the repository, or not an ancestor of
(or equal to) the `--default-ref` commit; a `--base` without `--default-ref`; a
git input without `--repo`; a `--repo` with no path or outside a git work tree, or in a
repository that is not the one the `.git` entry of its work tree names (see
the repository check below); a spec
directory outside the repository; a
repository without a commit at `HEAD`; a shallow repository; a `HEAD` that
shares no history with the reference commit or has several merge bases with
it; and `--config` together with git inputs. The message
names the flag, never git's output, an argument or a path.

Every git call is an argument list (no shell) with a scrubbed environment (no
`GIT_*` variable of the caller; `GIT_NO_REPLACE_OBJECTS`, `GIT_NO_LAZY_FETCH`,
`GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, `GIT_GRAFT_FILE` set to the
null device and `GIT_ALLOW_PROTOCOL` set to the empty string, so a replace ref
or a graft file cannot change what an id means and no transport is started,
whatever `protocol.<name>.allow` the repository sets), four configuration
overrides before the subcommand (`safe.bareRepository=explicit`,
`core.fsmonitor=false`, `core.hooksPath` set to the null device and
`protocol.allow=never`, so that the repository's own configuration starts no
program and, with git 2.38 or newer, a bare repository is never found by
walking up), a time limit and an output cap of 4 MiB. The time limit is 30
seconds, or the number of seconds in the environment variable
`SPEC_GATE_GIT_TIMEOUT` (a whole number from 1 to 3600; any other value stops
the verb with exit 2 before its first git call). The program is the first
`git` found at an absolute entry of `PATH` (empty and relative entries are
skipped), and the child starts in the directory of the running node binary,
outside the repository, so a file the repository holds can never be what runs;
the repository is reached through `git -C <absolute path>`. A git that is stopped by a signal is never an exit status: it is a git
call that could not run (`git-failed`), so a killed ancestry check never reads
as "not an ancestor". A value from outside goes behind
`--end-of-options`, and only full commit ids are passed on after they were
resolved. A file is read at a commit by `ls-tree` first: the entry must be a
regular file (a symbolic link, a submodule and a directory are refused, and a
path below a link is not found), and only then is the blob read. Git's own
messages never reach the report: the reads of the lint do not ask for git's
stderr at all (see
[What a git failure message says](commands.md#what-a-git-failure-message-says)).
A git call that cannot run or does not
finish is an error finding of the rule that needed it (code `git-failed`), not
a pass.

The repository check. Git looks for the repository from `--repo` upwards, and
the one it finds is used only when all of this holds, each part with its own
usage error:

1. `<top level>/.git` exists and is not a symbolic link.
2. It leads to the git directory git found: it is that directory, or a
   regular file `gitdir: <path>` whose path (a relative one counts from the
   top level) is that directory.
3. The common git directory is not inside the work tree, unless it is the
   git directory and that is `<top level>/.git` itself.

Git never checks out an entry named `.git`, so nothing a spec author commits
can be the `.git` entry of a work tree: a git directory found by walking up
into committed files (`HEAD`, `objects/` and `refs/` somewhere in the tree)
fails part 1 or 2, wherever its `core.worktree` points. Every layout git
makes itself passes: a plain checkout, a linked worktree (also one inside a
bare repository), a separate git directory outside the work tree, a
submodule. A submodule's repository is whichever one its URL names, and a pull
request can set that URL, so `--repo` names the superproject root.

What the caller must guarantee. The lint can only be as strict as the
repository state it is given.

- `--repo` is the trusted checkout root: the directory the job's checkout step
  made, not a path taken from the spec or the pull request.
- `--default-ref` is the remote-tracking ref of the pull request's target
  branch (for example `refs/remotes/origin/main`, after a fetch the job made),
  or the base the host event names, that the spec author cannot move. It is never a local branch
  and never the head of the pull request, and a ref the author can push to is
  the author's own input.
- `--base`, when given, is the pull request base id from the host event (for
  example the base sha of a `pull_request` event), a full commit id. It is
  checked to lie on `--default-ref` and moves nothing the lint measures.
- The full history is fetched. A shallow repository is refused with exit 2:
  it may not hold the commits the ancestry checks compare, and when the
  shallow boundary hides the true merge base git names an older commit, from
  which a change can fail to show.
- The checkout is the one the job trusts: the lint refuses a repository that
  the `.git` entry of its work tree does not name (the repository check
  above), but it does not vouch for a checkout whose `.git` the pull request
  could have replaced, or that something other than git put on disk.
- Git is 2.38 or newer. The protection against a repository found by walking
  up from the spec directory relies on `safe.bareRepository=explicit`, which
  git has known since 2.38; an older git ignores it and only the layout check
  above stands. `GIT_NO_LAZY_FETCH` (git 2.45 and newer) is defence in depth:
  a read never fetches because no transport is allowed
  (`GIT_ALLOW_PROTOCOL`), whichever git version runs. The lint does not check
  the version.

A pull-request job, after checking out the merge or head commit with full
history, fetches the pull request's target branch and names its
remote-tracking ref (`PR_BASE_REF` is the name of the target branch and
`PR_BASE_SHA` its commit, both from the host event):

```
git fetch origin "+refs/heads/$PR_BASE_REF:refs/remotes/origin/$PR_BASE_REF"
spec-gate lint specs/<id> --final \
  --repo "$GITHUB_WORKSPACE" \
  --default-ref "refs/remotes/origin/$PR_BASE_REF" \
  --base "$PR_BASE_SHA"
```

Full history means a checkout that is not shallow: with `actions/checkout`
that is `fetch-depth: 0`, and its default of one commit is a shallow
repository, which lint, propose and repo-check refuse with exit 2. `--base` is
optional; given, it is checked to lie on the default branch and changes
nothing else, and a job that passes `--base` without `--default-ref` exits 2.
When the job checks out the head commit of the pull request, a pull request
whose history crossed the default branch's (several merge bases) also exits 2
until the default branch is merged into it or it is rebased onto it. With the
merge commit checked out, made against the default commit the job names,
that commit is an ancestor of `HEAD` and the one merge base.

The config. With git inputs `.spec-gate/config.yaml` is read at the reference
commit, never from the working tree and never from the head of the spec pull
request, so a pull request cannot change the limits it is checked against. A
config that does not exist there means the format defaults. One that is a
link, over 4 MiB, not UTF-8 or unreadable is a `file` finding, one that does
not parse is a `format` finding, both naming `repo:.spec-gate/config.yaml`,
and the rules still run on their defaults. Without git inputs `--config <path>`
works as before; with git inputs it is a usage error.

## Probe mode

`--probe-commands <path>` lints against a command set that is not committed
yet. The rules that read `.spec-gate/commands.yaml` at `commands_ref`
(`static-command-unknown`, `coldread`, `stale-evidence` and
`selector-command-trap`) read the given file instead, and `commands_ref` is
not read for them at all, so its standing (`commands-ref-untrusted`) does not
gate that read; `commands-ref-not-ancestor` still judges `commands_ref`
itself. The cold read is `review/coldread.probe.md`, in the same format as
`review/coldread.md`, and `coldread` compares it with the digest of the
probe set, the value `spec-gate digest --probe-commands` prints (see
[digest.md](digest.md#probe-mode)). In probe mode `review/coldread.md` is not
read, and outside probe mode `review/coldread.probe.md` is never read, so
neither file stands in for the other.

The option needs git inputs (`--repo` with `--default-ref` or `--base`): a
probe run without them is a usage error, because every rule it changes reads
the repository. The file (relative to the current directory, or absolute)
must lie inside the work tree of `--repo`; every component from the top
level of the work tree down to the file must be a real directory and the
file a regular file (a symbolic link anywhere below the top level is
refused), not over 4 MiB, and valid UTF-8. Whether two paths are the same
directory is decided with the case the file system reports, as for the
repository check: a spelling of a component in another case is that directory
on a volume that folds case and no path at all on a volume that does not. A
file that fails any of this is
a usage error, exit 2, with the code (`input-missing`, `input-not-regular`,
`input-too-large`, `input-not-utf8`, `input-unreadable` or
`probe-outside-work-tree`) in the one stderr line. A file that does not parse
is a `commands-file-invalid` finding, as the set at `commands_ref` would be.

The report gains `probe: true` and `probe_commands_sha256` (the
`sha256:<hex>` of the file's bytes), and stderr gets one line before the
report:

```text
spec-gate lint: probe mode: the command set was read from <file> (sha256:<hex>), not from .spec-gate/commands.yaml at commands_ref; this report is not valid for propose, approve-check, export or closure
```

Without the option neither key is in the report and nothing changes. A
probe report is never an input of a gate: `propose`, `approve-check`,
`export --format ow` and `closure` take no probe option, run their own
lint against the set at `commands_ref` and `review/coldread.md`, and refuse
with `probe-artefact-present` while `review/coldread.probe.md` exists.

## Profiles

The profile comes from `triage.json`: the class its fields give when
derived in memory (the file is never written). The stored `class` never
picks the profile, stale or not; the class the fields derive does, so even
a file whose stored class or `rule_version` no longer matches its fields
takes its profile from those fields. That mismatch is a `triage-stale`
error, and `triage-stale` runs in both profiles. `--profile` only fills in
when `triage.json` gives no usable profile.

| `triage.json` | `--profile` | Profile | `profile_source` | Finding |
|---|---|---|---|---|
| usable, class gives `light` or `full` | absent or equal | the class's profile | `triage` | none |
| usable, class gives `light` or `full` | different | the class's profile | `triage` | `profile-mismatch` |
| usable, class gives no spec | any | the flag, else `full` | `flag` or `default` | `profile-no-spec` |
| absent | given | the flag | `flag` | none |
| absent | absent | `full` | `default` | `profile-default` (warning) |
| unparsable | given | the flag | `flag` | the `format` errors |
| unparsable | absent | `full` | `default` | the `format` errors |

So `triage.json` wins over the flag. The light profile runs `file`, `format`,
the profile and acknowledgement rules, the three form rules, and `triage-stale`
(a stale `triage.json` is an error whatever the profile). The full profile
runs every rule.

## Status gating

A rule marked gated applies only when the frontmatter `status` is `proposed`
or the run is `--final`; `--final` rates a spec as if it were proposed. Every
other rule always applies. A rule that applies always can still change its
level at the gate: `unproven` and `stale-evidence` give a warning in a plain
lint of a draft and an error while the gate is open, and the Level column of
the table below names both. The gated rules are `binding-status`,
`residual-open`, `bindings-log`, `coldread`, `coldread-not-independent` and
`coldread-outcome`: they state what must hold at approval, not while a spec
is a draft.

## Rules

The table is generated from the registry in `src/lint/registry.ts`, and a test
fails when it drifts. A rule is added by registering it there; the report shape
does not change. Every registered rule that does not need git has a positive
and a negative fixture under `test/fixtures/lint-<rule>/`, and a test checks
that they exist; the rules that need git are covered as described under
"Writing a rule".

<!-- BEGIN generated: rules -->
| Rule | Level | Profiles | Gated | Ackable | Checks |
|---|---|---|---|---|---|
| `file` | error | light, full | no | no | A required file is missing, or a file is a link, not a regular file, over the size limit, not UTF-8 or unreadable; a link, subdirectory or other non-regular entry under evidence/ is reported here too. |
| `format` | error | light, full | no | no | A file does not parse; carries the format error's code and path. An entry of evidence/ whose name is not TP-<n>.jsonl is reported here (code evidence-layout). |
| `profile-no-spec` | error | light, full | no | no | The triage class leads to no spec (unsuitable, decision, split, clarify). |
| `profile-mismatch` | error | light, full | no | no | `--profile` disagrees with the profile the triage class gives. |
| `profile-default` | warning | light, full | no | yes | No `triage.json` and no `--profile`: the full profile is used. Acknowledge with id `triage`. |
| `ack-invalid` | error | light, full | no | no | An ack names an unknown rule, an error rule or a rule that cannot be acknowledged, or repeats an earlier ack. |
| `rule-skipped` | error | light, full | no | no | Under --final, an error rule (stale-evidence and unproven count as one) was skipped with reason no-git or input-absent: one error per rule, id the skipped rule's id, code the reason; a final run that did not look is not a pass. |
| `ack-unused` | warning | light, full | no | no | A valid ack for a rule that ran in this run matches no current warning. |
| `goal-count` | error | light, full | no | no | Exactly one GOAL line (form rule 1). |
| `ac-coverage` | error | light, full | no | no | Every AC is covered by at least one test-plan row; required fields per kind are checked by the format layer (form rule 2). |
| `non-goals-empty` | error | light, full | no | no | The Non-goals section is not empty; a non-goal needs no test-plan row (form rule 3). |
| `df-coverage` | error | full | no | no | Every DF with affects_behavior true is covered by at least one test-plan row. |
| `tp-covers-unknown` | error | full | no | no | Every ID in a test-plan row's covers is an AC, DF or NG ID of spec.md. |
| `binding-unknown` | error | full | no | no | Every key of bindings.yaml is a test-plan row ID; the file may be absent. |
| `binding-status` | error | full | yes | no | At proposed every binding has the status its row's kind requires, a kind needing one has one, and kind manual has none; a red-first row may be existing once bindings.log holds a bind entry for it. |
| `red-first-shared-selector` | warning | full | no | yes | A red-first row's selector is not also the selector of another non-static row: shared, closure reads one run for it and cannot tell the rows' results apart. Acknowledge with the red-first row ID. |
| `ledger-complete` | error | full | no | no | The ledger's source line IDs are exactly the IDs in the lines of source/meta.json; a missing source/meta.json is one error, not a skip. |
| `ledger-target-unknown` | error | full | no | no | Every target ID of a source-ledger entry is a live ID of spec.md. |
| `ac-source-unknown` | error | full | no | no | Every SL ID in an AC's source is the ID of a source-ledger entry. |
| `owner-none` | error | full | no | no | No AC has owner none: such a line is a divergence, not a requirement. |
| `residual-open` | error | full | yes | no | At proposed no residual has status open and no blocking divergence, blind-spot or untestable question of questions.json is without an answer. |
| `dc-unanswered` | error | full | no | no | Every DC's question has an answer in questions.json; an unknown question ID or no questions.json at all is the same error. |
| `dc-self-reported` | warning | full | no | yes | A DC whose answer has no comment_url has no checkable source. Acknowledge with the DC ID. |
| `dc-provisional` | warning | full | yes | yes | At proposed a DC whose question's current answer is provisional rests on an answer nobody has confirmed. Acknowledge with the DC ID. |
| `retired-id-live` | error | full | no | no | No ID of retired_ids is a live test-plan row ID or question ID; live spec IDs are already a format error. |
| `prose` | warning | full | no | yes | No AC text, test-plan claim or expected contains a whole word of the fixed vague-word list in src/lint/prose.ts. Acknowledge with the AC or row ID. |
| `question-budget` | warning | full | no | yes | The number of unanswered questions is at most questions.warn_above (default 7, set with --config). Acknowledge with id questions. |
| `question-recommendation` | warning | full | no | yes | Every question of questions.json carries a recommended option and that recommendation a one-line reason. Acknowledge with the question ID. |
| `triage-stale` | error | light, full | no | no | triage.json stores the class its own fields derive and the current rule version; it runs in both profiles. |
| `meta-frontmatter-mismatch` | error | light, full | no | no | base_commit and commands_ref in source/meta.json equal those in the spec.md frontmatter; it needs no repository and runs in both profiles. |
| `base-commit-not-ancestor` | error | light, full | no | no | The frontmatter base_commit is the full id of a commit in the repository and an ancestor of the reference commit (the --default-ref commit; --base never moves it); a commit that exists only on the pull request head or a fork is an error. |
| `commands-ref-not-ancestor` | error | light, full | no | no | The frontmatter commands_ref is the full id of a commit in the repository and an ancestor of the reference commit, checked like base_commit. |
| `spec-changes-config` | error | light, full | no | no | No path under .spec-gate/ (the first path component compared without regard to case, after Unicode normalisation) differs between the measuring base (the one merge base of HEAD and the --default-ref commit) and HEAD, renames not detected; changes made only on the default branch do not count. |
| `static-command-unknown` | error | light, full | no | no | Every static test-plan row's check_command_ref names a command of .spec-gate/commands.yaml at commands_ref; a missing or invalid command set there is an error, and the set is not read at a commands_ref that failed its ancestry check. |
| `selector-command-trap` | error | light, full | no | no | A command of .spec-gate/commands.yaml at commands_ref passes {selector} as the value of a test-name option (-t, --testNamePattern) while the discovery command is a list form whose lines are not name patterns: vitest list (any flags), jest --listTests. A selector taken from such a line matches no test and the runner records a pass with every test skipped. A known-trap list, not a proof: a pair not in the list gets no finding. |
| `bindings-log` | error | light, full | yes | no | At proposed bindings.log exists; it parses (seq from 1 in steps of 1, one propose entry and it is first, entry shapes, hash chain); its propose commit is an ancestor of HEAD where spec.md was a draft without a log; bindings.yaml read from git at that commit hashes to the propose entry; every bind entry names a TP ID it had and keeps to its row's kind at the anchor and at the head, so that it is allowed only if both kinds allow it: the anchor kinds are read from testplan.yaml in git at that commit (at the diff base when the merged log is the anchor), the head kinds from testplan.yaml of the spec directory; the replay of the bind entries over it equals bindings.yaml, compared as parsed bindings; when the propose commit is not a commit or not an ancestor of HEAD (after a squash or rebase merge) and the diff base holds the log of this spec at the same path with the same propose entry, bindings.yaml read from git at the diff base is the anchor instead and only the bind entries after that log are checked and replayed over it; the spec directory is <root>/<name>, one level below the spec root (specs unless specs_root says otherwise); every log the diff base holds there for a spec of the same id is extended, not rewritten or removed; a proposed spec has not left its directory; and a log that exists in the work tree is tracked or not ignored by git. |
| `stale-evidence` | warning, error when the gate is open | full | no | no | A row has baseline envelopes and none is free of every stale cause; an envelope is stale when its commit is not the frontmatter base_commit, its work tree was dirty, its commands_digest is not the expected digest of the one command its row uses at commands_ref, its row has no determinable command (a row that is not static and whose binding has no selector, or a selector-bound row while no command of the set carries {selector}; a static row is never selector-bound, its command is its check_command_ref entry), or its selector is not the selector its row expects (null for a static row, its binding selector otherwise); closure envelopes are never stale, and one clean envelope clears the row's other lines; for a stays-green row the clearing envelope must also have result pass and exit 0, so a stale passing line next to a clean failing or skipped one is still stale. An unreadable command set is reported with ID commands. A warning in a plain lint of a draft, an error when the status is proposed or under --final; it cannot be acknowledged, gather the baseline again. |
| `unproven` | warning, error when the gate is open | full | no | no | A stays-green row has no baseline envelope with result pass and exit 0 that is unstale by its own fields: commit equal to base_commit, work tree clean, selector equal to the row's binding selector. The digest cause is judged by stale-evidence, the only evidence rule that reads the repository. A warning in a plain lint of a draft, an error when the status is proposed or under --final; it cannot be acknowledged, gather the baseline. A row whose command set has no command with {selector} can never be proven: plan-evidence names the missing command. |
| `self-reported` | warning | full | no | yes | A row's evidence file holds an envelope of producer local or host. producer ci is not judged by lint: closure marks it verified only when the host vouches for its run and the run ended in a way that fits the envelope's result (closure --github-repo). Acknowledge with the row ID. |
| `evidence-unknown-row` | error | full | no | no | Every well-named evidence/TP-<n>.jsonl names a test-plan row: the file name is the mapping from an envelope to its row, and a file for an unknown TP ID is an error. |
| `coldread` | error | full | yes | no | review/coldread.md exists and its digest is the digest of the normative layer now, computed from spec.md, testplan.yaml and the argv at commands_ref (coldread-missing, coldread-stale, coldread-digest-failed). The check proves the cold read was written for the current layer, not that a reading took place. |
| `coldread-not-independent` | warning | full | yes | no | review/coldread.md says independent: false: the cold reader worked with the author's context, or its blind read took in a file closed to it. Cannot be acknowledged. |
| `coldread-outcome` | warning | full | yes | yes | review/coldread.md records how the cold-read loop ended and did not end clean: open findings (high and medium above 0) below the cap of 3 rounds (coldread-outcome-open), at the cap or later (coldread-outcome-cap: the loop ended there with open findings), or with the round and open keys missing so the counts are unknown (coldread-outcome-unknown). Acknowledge with id open. |
<!-- END generated: rules -->

The form rules:

- one GOAL: a missing GOAL is an error; a second GOAL is a `format` error
  (duplicate ID) and is not reported twice.
- every AC is covered by at least one test-plan row through `covers`. The
  required fields of each kind are checked by the format layer. A row may also
  cover a non-goal, but a non-goal needs no row.
- the Non-goals section is not empty.

The content rules run in the full profile, except `triage-stale` which runs in
both; the reference-state rules also run in both. Their families:

Coverage. `df-coverage`: every DF whose parsed `affects_behavior` is `true`
is named by at least one test-plan row's `covers`; a DF with `false` may
stay uncovered. `tp-covers-unknown`: every entry of a row's `covers` is an
AC, DF or NG ID that spec.md has.

References. `binding-unknown`: every key of `bindings.yaml` is a TP ID of
`testplan.yaml`; the rule runs when `bindings.yaml` is absent and finds
nothing then. `binding-status` (gated): for each row, the
`bindingStatusAtProposed` of its kind says what the binding must look like:
`new` and `existing` demand a `bindings.yaml` entry with exactly that
status (a missing entry is an error of its own), `none` (kind manual)
allows no entry at all, and `any` is unchecked. One exception: a row whose
kind needs `new` (red-first) may have status `existing` once
`spec-gate bind` moved it there, that is when `bindings.log` in the spec
directory parses and holds a bind entry for that TP ID. Whether the log is
authentic is checked by `bindings-log`. `red-first-shared-selector`
(warning, ackable): a red-first row shares its `bindings.yaml` selector with
no other non-static row. A selector shared with another non-static row (a
row of any kind but static) makes closure read one run for that selector
and so it cannot tell the rows' results apart: the red-first row is not
proven row by row. A selector is counted the way closure counts it: a
non-static row contributes its binding's selector, a static row and a row
without a selector contribute nothing, and the compare is exact string
equality. One finding per red-first row, naming every other row that shares
the selector by ID; acknowledge with the red-first row ID.

Ledger. `ledger-complete`: the `sourceLine` IDs of the ledger equal the IDs
of `lines[]` in `source/meta.json`, one error per meta line that no ledger
entry maps and one error per ledger entry whose source line the meta does
not list; without `source/meta.json` the rule does not pass and is not
skipped: it reports one error on that file (`input-missing` at `$`) because
the source lines the ledger must match are unknown. A `source/meta.json`
that failed to parse is skipped `input-failed`. `ledger-target-unknown`: every target ID of a
ledger entry is a live ID of spec.md. `ac-source-unknown`: every SL ID in
an AC's `source` is the ID of a ledger entry. `owner-none`: an AC whose
`owner` is the reserved word `none` is an error: nobody stands behind the
line, so it records a divergence rather than a requirement. The match trims
and lower-cases the `owner`, so `None` and `NONE` are the same error; the
message says the reserved word must be written `none`.

Residuals and decisions. `residual-open` (gated): no residual has status
`open` (a residual class is always `divergence`, `blind-spot` or
`untestable`), and every `questions.json` question with `blocking: true`
and one of the three open-point classes `divergence`, `blind-spot` or
`untestable` has an answer; the rule runs without
a `questions.json` and checks only the residuals then. `dc-unanswered`:
every DC's `question` ID has an entry in `answers[]`; a question ID the
file does not hold is the same error. With no `questions.json` there is no
answer anywhere, so every DC is an error; a `questions.json` that failed to
parse is skipped `input-failed`, its `format` error already failing the run.
`dc-self-reported`: a DC with an answer that has no `comment_url` is an
ackable warning about that DC. `dc-provisional` (gated): a DC whose
question's current answer is provisional (`provisional: true` in
`questions.json`, written by `answer --provisional`) is an ackable warning
about that DC, one per DC. The message names the question and the answer's
`until` (or says none was given). A warning does not fail `propose` or
`approve-check`; `answer --confirm` or a final re-answer removes it, and an
`acks.yaml` entry with the rule and the DC ID acknowledges it, as for
`dc-self-reported`. See [questions.md](questions.md) for how an answer
becomes provisional and final.

IDs. `retired-id-live`: no ID of `retired_ids` is a TP ID of
`testplan.yaml` or a QN ID of `questions.json`; a retired ID that is live
in spec.md is already a `format` error.

Prose. `prose`: an AC text, a row `claim` or a row `expected` containing a
whole word of the fixed list is an ackable warning naming the word. Before
matching, the text is normalised to NFC and every run of whitespace (a
no-break space included) collapses to one space, so a decomposed `möglichst`
and `bei  Bedarf` both hit. The
match is case-insensitive (so a list entry flags the month name `May` too)
and whole-word in the sense that the word may
only stand next to characters that are neither letters, digits nor `_`
(a listed word as the head or tail of a longer word, or followed by a digit
or `_`, does not match); phrases with a space match their words one collapsed
space apart. One finding per pair of
line and word; one acknowledgement for `(prose, <id>)` covers every listed
word found in that AC or row. The list, in `src/lint/prose.ts`: should, may, might,
could, appropriate, reasonable, fast, quickly, user-friendly, easy, robust,
as needed, if possible, etc, sollte, sollten, koennte, könnte, eventuell,
ggf, moeglichst, möglichst, schnell, benutzerfreundlich, einfach,
angemessen, bei Bedarf, usw.

Budget. `question-budget`: a question is unanswered when no entry of
`answers[]` names its ID; the number of unanswered questions must not
exceed `questions.warn_above`. `spec-gate lint --config <path>` reads that
number from a `.spec-gate/config.yaml`-format file parsed by the format
layer's config parser. A file that does not parse is a `format` finding and
one that cannot be read is a `file` finding, both naming `file` as
`config:<basename of the path>` (see the `file` field above), never the
path given to `--config`; in both cases the budget falls back to the default of
7 and the rule still runs. `--config ""` is a usage error: exit 2, one line
on stderr, no report. The finding is ackable with id `questions`.

Recommendation. `question-recommendation`: every question carries a
`recommended` option and that recommendation a one-line `recommended_reason`.
A question with no recommendation warns with path `<QN>.recommended`; a
recommendation with no reason warns with path `<QN>.recommended_reason`. It
is a warning, not an error, so a spec written before recommendations became
the norm still passes at `--final`. Each finding is ackable with the question
ID.

Reference states. The five rules below check the revisions a spec names; none
of them can be acknowledged. `meta-frontmatter-mismatch` needs no repository
and runs in both profiles, like the others, because a reference state is not a
matter of how much content a spec carries: `base_commit` and `commands_ref` in
`source/meta.json` must equal those in the `spec.md` frontmatter, one error
per field that differs. It needs `source/meta.json`: absent, it is skipped
`input-absent` (the full profile reports the absence through `ledger-complete`),
and failed (a missing or malformed commit id is a `format` error), skipped
`input-failed`. The remaining four need git inputs and are skipped `no-git`
without them.

- `base-commit-not-ancestor` and `commands-ref-not-ancestor`: the
  frontmatter value is the full id of a commit object in the repository and an
  ancestor of the reference commit (`git merge-base --is-ancestor`; the
  reference commit itself counts). "The commit exists" and "reachable from
  `HEAD`" are not the test: a commit that exists only on the head of the pull
  request, or on a fork, is the spec author's own input and is an error, even
  when the head descends from it and `meta.json` names the same commit. Codes:
  `not-a-commit` (absent, abbreviated, or the id of a tag object) and
  `not-ancestor`. After a squash merge the commits of the pre-PR default
  branch stay valid and a commit of the squashed pull request branch is not
  an ancestor of the new tip, so it is an error.
- `spec-changes-config`: no path at or below `.spec-gate/` differs between the
  diff base and `HEAD`; one error per changed path, named `repo:<path>`
  (control, format and line or paragraph separator characters in a path print
  as `?`). The first path component is
  compared without regard to case, after Unicode normalisation (NFC), so
  `.Spec-Gate/commands.yaml` counts: on a case-insensitive file system it is
  the same directory. The changed paths of the whole tree are listed and
  matched in code, not by a pathspec. Renames are not detected, so a
  moved file shows both paths, and no textconv or external diff program runs.
- `static-command-unknown`: every test-plan row of kind `static` has a
  `check_command_ref` that names a command of `.spec-gate/commands.yaml` at
  `commands_ref`. The file is read at that commit only, never from the working
  tree or the head. A missing or non-regular file there, a file that is not
  valid UTF-8 and one that does not parse are one error each (codes
  `commands-file-missing`, `commands-file-invalid`), and so is every row whose
  name the set does not have (the finding names the row). The command set at a
  `commands_ref` that failed `commands-ref-not-ancestor` is never read: the rule
  then reports one error with code `commands-ref-untrusted`. A spec with no
  static row needs no command set.

Selector trap. `selector-command-trap` needs git inputs, runs in both
profiles, is not gated and cannot be acknowledged. It reads the command set of
`.spec-gate/commands.yaml` at `commands_ref` (read at that commit only, like
`static-command-unknown`) and reports each command that passes `{selector}` as
the value of a test-name option (`-t`, `--testNamePattern` or
`--test-name-pattern`) when the `discovery` command is a list form whose lines
are not name patterns. Lint never runs discovery, so the rule judges the two
argv lists and nothing else. The known traps, one
table in `src/lint/rules/selector-trap.ts`:

| Discovery argv has | Command argv has | Why it fails |
|---|---|---|
| `vitest` and `list` (any flags, `--filesOnly` included) | `vitest` and `{selector}` after `-t`, `--testNamePattern` or `--test-name-pattern` | `vitest list` prints paths or `file > describe > name` lines, `-t` takes a name pattern; no test matches and the run is a pass with every test skipped |
| `jest` and `--listTests` | `jest` and `{selector}` after `-t`, `--testNamePattern` or `--test-name-pattern` | `--listTests` prints file paths, `-t` takes a name pattern |

A program is matched by an exact argv element or by the basename of the first
element (`npx vitest`, `pnpm exec vitest`, `node_modules/.bin/vitest`), each
without one trailing `@<version>` (`npx vitest@4`), never on a joined string.
The table is a list of known traps, not a proof: a pair that is not in it (a
pytest `--collect-only -q` with `pytest {selector}`, a discovery command that
is not a list form, a command set without `discovery`, a package script that
forwards the selector such as `npm test -- -t {selector}`, a runner with a
dist-tag or range instead of a version such as `npx vitest@latest`) gets no
finding,
and a clean result does not show that the selector reaches a test. The working
file-level pair is `vitest list --filesOnly` with `vitest run {selector}`. It
works only when no vitest project has a name: otherwise `vitest list`
prefixes each line with `[name] ` and `vitest run` does not accept that line.
One error per command and trap, file
`repo:.spec-gate/commands.yaml`, path `commands.<name>`, id the command name,
code the trap (`vitest-name-pattern`, `jest-name-pattern`). A command set that
cannot be read at `commands_ref` (not a trusted reference, missing, invalid)
gives no finding from this rule: `static-command-unknown` reports it when the
test plan has a static row, and otherwise `stale-evidence` does in the full
profile once a baseline envelope exists for a row that needs the set; before
any baseline is gathered, no rule reports it. A git read that fails is one error with the git error's code.

Bindings log. `bindings-log` needs git inputs and is gated; it runs in both
profiles and cannot be acknowledged. A spec directory that is not
`<root>/<name>`, exactly one level below the spec root of the
repository (`specs` unless `specs_root` in `.spec-gate/config.yaml` at the
`--default-ref` commit says otherwise; both compared as real paths), is one
error with code `spec-off-layout`, at `proposed` and under `--final`, with or
without a log: the root itself, a directory elsewhere (the old `specs/` after
the root moved included) and one deeper inside the root are all
reported, nothing else is checked then, and `propose` refuses the same
places. In `<root>/<name>` the rule reads `bindings.log` in the spec
directory (format in [formats.md](formats.md)). Without one it reports nothing
at `draft` (so the final lint `propose` runs can pass) and one error with code
`log-missing` at `proposed`. Otherwise it reports, as errors of the rule:

- a log that does not parse, with the parser's code and the line: `log-empty`,
  `log-line-ending`, `log-blank-line`, `log-not-json`, `log-entry-shape`,
  `log-propose-not-first`, `log-seq`, `log-chain`; nothing else is checked
  then;
- a propose commit that is not the full id of a commit (`propose-not-a-commit`)
  or not an ancestor of `HEAD` (`propose-not-ancestor`): a commit on a branch
  of its own, or one a force push removed, binds nothing, unless the merged
  state is the anchor (see below);
- `bindings.yaml` read from git at the propose commit, never from the work
  tree: missing there (`propose-bindings-missing`), its raw bytes not hashing
  to the propose entry (`propose-hash-mismatch`), or not parsing
  (`propose-bindings-invalid`);
- a propose commit at which `spec.md` was not a draft (`propose-not-draft`) or
  `bindings.log` already existed (`propose-log-present`): a propose entry that
  names a later commit would re-anchor the bindings there;
- a bind entry for a TP ID that `bindings.yaml` did not have at the propose
  commit (`bind-unknown-id`, at the entry's line), and one whose status breaks
  the rule of its row's kind given the status before it, the rule `bind`
  applies (`bind-kind`, at the entry's line). An entry must keep to the kind
  of its row at the anchor and at the head: it is allowed only if both kinds
  allow it. The anchor kinds come from `testplan.yaml` read from git at the
  propose commit, or from the diff base when the merged log is the anchor
  (see below); the head kinds come from `testplan.yaml` of the spec directory.
  The anchor is a commit the author names in the propose entry and the plan at
  the head is one the author can change, so neither decides alone: a kind
  loosened after `proposed`, or a propose entry that names an earlier draft
  with a looser kind, hides nothing, and a kind tightened after `proposed`
  refuses an entry that the anchor kind allowed. A TP ID that only one of the
  two plans has is judged by that plan, and a head plan that is missing or does
  not parse leaves the anchor kinds to judge (the input rules report it). A
  plan missing at the anchor or not parsing there is
  `propose-testplan-missing` or `propose-testplan-invalid` (at line 1), or
  `anchor-testplan-missing` or `anchor-testplan-invalid` for the diff base,
  and the bind entries are not checked then;
- a replay that differs from `bindings.yaml` in the spec directory, compared as
  parsed bindings: one error per TP ID that differs or only one side has
  (`replay-mismatch`, file `bindings.yaml`), so a hand edit after `proposed`
  is caught;
- a log at the diff base (for example the one merged with the spec) that the
  log in the spec directory does not extend byte for byte (`log-rewritten`): a
  merged entry is never changed, removed or reordered, even with a recomputed
  chain; a log at the diff base that is gone from the spec directory is
  `log-removed`, at `proposed` and under `--final` alike. The diff base is
  searched by the spec's identity, not only its path: every directory whose
  `spec.md` there carries the same frontmatter `id` counts, so a renamed or
  copied spec directory does not start a fresh log. The search covers the
  layout and nothing else: the directories directly inside `specs/`, listed
  one level deep, so what a spec directory holds (its evidence files, for
  one) never grows the listing. A spec directory anywhere else never passes
  this rule, so a log merged through the lint lives in `specs/`; a proposed
  spec that reached the default branch elsewhere without a passing lint is
  not followed when it later moves into `specs/`. Only a regular `spec.md`
  that parses counts, so a link or a submodule entry never fails the run;
- a directory that held this spec at the diff base with a `bindings.log` or a
  status other than `draft`, and that no longer holds a `spec.md` at `HEAD`
  (`spec-moved`): a proposed spec keeps its directory;
- a log that exists in the work tree, is not tracked and is ignored by git
  (`log-ignored`), at `proposed` and under `--final` alike: a commit made with
  `git add` leaves it out, so the spec is proposed with no log in any commit.
  The verdict is the exit status of `git check-ignore` without `--no-index`,
  so a log that is tracked is never reported, whatever the rules say; the
  message names the ignore file, the line and the pattern, and the fix (an
  exception such as `!specs/*/bindings.log`, or `git add -f` on the log).

A git read that cannot run is an error with its code, as for the
reference-state rules.

After a squash or rebase merge. Such a merge leaves the propose commit off
the default branch: it is not an ancestor of `HEAD` there and in every later
pull request, and a fresh clone may not hold it at all. The rule then takes
the merged state as the anchor when the diff base holds a `bindings.log` for
this spec at the same path whose propose entry (commit and hash) is the one
of the log in the spec directory, and the diff base holds a `bindings.yaml`
there that parses and gives, for every TP ID the merged log binds, the
binding of its last bind entry. The anchor is `bindings.yaml` read from git at the diff
base, never from the work tree. Only the bind entries after the last line of
the merged log are checked: each must name a TP ID the anchor has
(`bind-unknown-id`) and keep to its row's kind given the status before it,
taken from the anchor (`bind-kind`); their replay over the anchor must equal
`bindings.yaml` in the spec directory (`replay-mismatch`). That the log
extends the merged one byte for byte stays the check of `log-rewritten`, so
a log whose propose entry was swapped reports `log-rewritten` and, as it
anchors nothing, `propose-not-a-commit` or `propose-not-ancestor`. On the
default branch itself the diff base is `HEAD`, so a merged spec there passes
with nothing left to replay; the propose checks (draft at the propose commit,
no log there, the hash) ran in the pull request that merged the log. The
merged state is trusted: this holds only when the lint is a required check of
every pull request and the default branch takes no direct pushes. A change to
`bindings.yaml` on the default branch that skipped the lint is caught for a
TP ID the merged log binds (that binding no longer matches its last bind
entry, so the state anchors nothing); a TP ID that was never bound keeps its
value from the propose commit, which cannot be verified without that commit.
A spec
whose log is not on the default branch yet (or not at the diff base of the
pull request) still needs its propose commit as an ancestor of `HEAD`, as
does one whose merged log does not parse or whose `bindings.yaml` at the
diff base is missing, does not parse or differs from a bound value; a merge commit keeps the propose
commit an ancestor and takes the path above.

Triage. `triage-stale`: a `triage.json` that stores a `class` must store
the very class its own fields derive and the current `rule_version`; one
error per mismatch. The rule runs in both profiles: the profile step always
follows the class the fields derive, so a stale file is caught whichever
profile it lands in.

Evidence. `stale-evidence`, `unproven`, `self-reported` and
`evidence-unknown-row` read `evidence/` (layout and formats in
[formats.md](formats.md)): one `TP-<n>.jsonl` per test-plan row, JSON Lines,
both phases in one file. The layout is checked while the inputs are read: a
regular file there whose name is not a row file is a `format` finding (code
`evidence-layout`), a subdirectory, a link or any other non-regular entry is
a `file` finding, and an envelope line that does not parse is a `format`
finding. Any of these fails the input and the four rules skip `input-failed`.
All four run in the full profile only. `evidence-unknown-row` (error, not
acknowledgeable): every well-named file must name a TP ID of `testplan.yaml`;
a file for an unknown ID is one error on that file, because evidence for a
row that is not there is evidence nobody asked for. `unproven` (warning in a
plain lint of a draft, error when the status is `proposed` or the run is
`--final`, not acknowledgeable): every `stays-green` row must have, in its own file, a `baseline` envelope
with `result: pass` whose `commit` is the frontmatter `base_commit`, whose
`dirty` is false and whose `selector` is the row's binding selector (or
null with no selector); `fail`, `skip` and `error` results, a `pass` with an exit other than 0,
`closure` envelopes and envelopes stale by those fields prove nothing. A
stays-green row needs a command with `{selector}` in the command set at
`commands_ref`; without one the row can never be proven, and `plan-evidence`
names the missing command (`selector-command-missing`). The digest
cause is not judged here: `stale-evidence` owns it, being the only evidence
rule that reads the repository. `self-reported` (warning): a file holding a
`baseline` or `closure` envelope of `producer: local` or `producer: host`
is one warning for that row, and its message names the producer found
(that of the first such envelope in the file); `producer: ci` is not judged
by lint at all, because `closure` asks the host to vouch for a CI run and
marks the row verified only when the host does and the run ended in a way
that fits the envelope's result, with `--github-repo` (see
[closure.md](closure.md)). `stale-evidence` (warning in a plain lint of a draft, error when the status
is `proposed` or the run is `--final`, not acknowledgeable; needs git inputs,
skipped `no-git` without: a plain lint of a draft only lists it under
`skipped`, and `--final` turns the skip into a `rule-skipped` error like any
error rule): every
`baseline` envelope (closure envelopes are never stale, see
`staleEvidenceApplies` in [formats.md](formats.md)) is judged on five
causes, once per cause: its `commit` must equal `base_commit`
(`commit-mismatch`), its `dirty` must be false (`dirty`), its
`commands_digest` must equal `expectedCommandsDigest` of the one command
its row uses in `.spec-gate/commands.yaml` at `commands_ref`
(`digest-mismatch`), and its `selector` must equal the selector its row
expects: `null` for a `static` row whatever its binding carries, the
binding's selector for any other row and null when its binding has none
(`selector-mismatch`). A row whose command cannot be determined is stale
with `command-unknown`: `row is not static and its
binding has no selector`, or `selector-bound row but no command with
{selector} in .spec-gate/commands.yaml at commands_ref`; a `static` row is
never selector-bound, so the selector of its binding never makes it one. An
indeterminable command never lets the digest pass unjudged; a `static`
row whose `check_command_ref` names no command of the set is not reported
here, it is the `static-command-unknown` error. The row's command is the
`check_command_ref` entry for a `static` row and the command carrying the
`{selector}` placeholder for a row whose binding has a selector; the
placeholder stays unsubstituted in the digest, so lint names the command
set, never the test a run picked. The expected selector and this command
are the shared `expectedSelector` and `rowTemplate` of
`src/lint/commands-at-ref.ts`, the one rule `plan-evidence` and `closure`
follow too, so a row is judged the same by all three. The command set is
read at `commands_ref` only, like `static-command-unknown` reads it, never
from the working tree
or the default tip, and only when some row needs it: when the set cannot be
read (`commands-ref-untrusted`, `commands-file-missing`,
`commands-file-invalid`, or a git read that failed with its code) the rule
reports one finding with id `commands` on `repo:.spec-gate/commands.yaml`
and judges no digest; it has the level of the rule and is not acknowledgeable
either. A row is stale only when none of its baseline envelopes is free of
every cause: a file with a dirty first line and a later clean, matching line
passes, in either order of the lines, and the same file without the clean line
fails. For a `stays-green` row the clean line must also have `result: pass` and
exit 0; a clean failing or skipped line clears nothing. When no line clears the
row, every cause of every
baseline envelope of the row is reported. Findings carry the file `evidence/TP-<n>.jsonl`, the
line of the envelope and the row ID.

Cold read. `coldread`, `coldread-not-independent` and `coldread-outcome` read
`review/coldread.md` (`review/coldread.probe.md` in probe mode, see "Probe
mode") (layout in [formats.md](formats.md)): frontmatter with
the `digest` the cold reader read, `independent`, and the optional `round`
and `open` that record how the cold-read loop ended, then free text that no
code reads. All three run in the full profile only and are gated, so they apply
to a `proposed` spec and under `--final`; the light profile has no cold read.
`coldread` (error, not acknowledgeable, needs git inputs, skipped `no-git`
without, so under `--final` it becomes a `rule-skipped` error) judges one
thing, freshness: the file exists, and its `digest` equals the digest of the
normative layer that the lint computes itself from the `spec.md` and
`testplan.yaml` it read and the argv lists of `.spec-gate/commands.yaml` at
`commands_ref` (for a `commands_ref` that is an ancestor of the reference
commit, the same value `spec-gate digest` prints, see
[digest.md](digest.md); the digest code is called, no process is started).
The codes: `coldread-missing` (no file), `coldread-stale` (the digest in the
file is not the current one; the message names both) and
`coldread-digest-failed` (the current digest cannot be computed: `commands_ref`
is not a commit or is not an ancestor of the reference commit
(`commands-ref-untrusted`), the command set cannot be read at it or a row
names a command the set lacks; it is never a pass). A file that is a link, not a regular
file, over the size limit or not UTF-8 is a `file` finding, and one that does
not parse, has a key other than `digest`, `independent`, `round` and `open`,
lacks `digest` or `independent`, carries an `open` that is not a mapping of
exactly `high` and `medium` with non-negative integer counts or a `round`
that is not a positive integer, or
holds a digest that is not `sha256:` and 64 lower-case hex digits is a
`format` finding; the cold-read rules then skip `input-failed`. Those loader findings
are not gated and do not depend on the profile: a `review/coldread.md` that is
there must parse in every profile and status (a draft without `--final` and a
light spec included), while the rules themselves are skipped there. The rule proves that
a cold read was written for the current normative layer. It cannot prove that
a reading took place. `coldread-not-independent` (warning, not
acknowledgeable, needs no git): the file says `independent: false`, the
reader worked with the author's context, or its blind read took in a file
closed to it. `coldread-outcome` (warning,
acknowledgeable with id `open`, needs no git) reads the loop outcome and
stays silent only when the read came out clean: with both `round` and `open`
present and `high` plus `medium` above 0 the message names the counts and
the round (`coldread-outcome-open`), and once the round is 3, the cap of
the loop, it is a distinct message saying the loop ended at the cap with
open findings still open (`coldread-outcome-cap`); with `round` or `open`
missing the counts are unknown (`coldread-outcome-unknown`); with both
present and the sum 0 there is no finding. `propose` and the final lint of the
approval check run all three rules, so a spec without a fresh cold read is neither
proposed nor approved.

## Acknowledgements

`acks.yaml` sits next to `spec.md` and stays out of the digest. It is a YAML
list of `{ rule, id, reason }`: all strings, each one line and not empty, and
no other key.

```yaml
- rule: "profile-default"
  id: "triage"
  reason: "triage runs later in this flow"
```

An ack matches a warning by `(rule, id)`. A matched warning moves from
`warnings` to `acked` with its reason and is counted there; an acknowledged
warning does not fail `--strict`.

- An ack for an error rule, an unknown rule, a warning that cannot be
  acknowledged (`unproven` and `stale-evidence` among them, in every mode), or
  a repeat of an earlier `(rule, id)` is an `ack-invalid` error. It
  acknowledges nothing. An `acks.yaml` that holds an entry for `unproven` or
  `stale-evidence` must lose it: the finding is fixed by gathering the baseline
  again, not by an acknowledgement.
- A valid ack that matches no current warning is an `ack-unused` warning, but
  only when its rule was evaluated in this run. An ack for a rule listed in
  `skipped` (inactive profile, closed gate, a missing or failed input, no
  repository) is kept silently, because the warning could not have been
  raised. A rule that ran and did not fire still gives `ack-unused`: a
  `profile-default` ack while `--profile` is given is unused.
- An `acks.yaml` that does not parse is a `format` error; the other rules still
  run, without acks. An empty or comment-only file holds zero acks and is not
  an error.

`spec-gate lint-ack <spec-dir> <rule> <id>... --reason <text>` appends one
entry per id, all with the same reason, and creates the file when it is absent.
It accepts only a registered warning that can be acknowledged, refuses a
duplicate `(rule, id)` and an id given twice in one call, and refuses a reason
or id that is empty, has a line break or has a control character. The call
writes once: one refused id refuses the whole call and leaves the file byte
for byte as it was. The format of `acks.yaml` is the same whatever the number
of ids, and one id behaves as it always did. It
does not need the warning to be present now. The existing text is kept byte for
byte (a leading byte-order mark is the one exception: the reader decodes it
away, so it is dropped) and the entries are added after it, with a line feed first when the file did
not end in one. The result is parsed again. A file that cannot take an item
that way, such as a list written in flow style (`[]`) or a document closed by
an end marker, is rewritten as a block list, which drops its comments, and
the verb then prints one line on stderr saying so; that result is parsed again
too, and nothing is written when it does not hold exactly the old entries plus
the new ones. An empty or comment-only file takes the entries after its text.

The write is atomic: a temporary file next to `acks.yaml`, created exclusively
and renamed over it, so a reader sees the old or the new file whole. The
permission bits of an existing file carry over, never a setuid, setgid or
sticky bit. A symlink at `acks.yaml`, or at the spec directory itself, is
refused; so is an existing `acks.yaml` that is not valid. Any refusal is a
message on stderr and exit 2, and nothing is written.

`lint-ack` holds the lock of the spec directory from before it reads
`acks.yaml` until after the rename, so of two runs at once one writes and the
other is refused; an `acks.yaml` changed by hand in between is refused and kept
as it is. The lock works on one machine, a killed run leaves
`.<name>.spec-gate-lock` beside the spec directory for a person to delete, and
an editor takes no lock (see
[commands.md](commands.md#the-lock-of-the-verbs-that-change-a-spec-directory)).

## Writing a rule

A rule is a registry entry with a `check` that returns `RuleFinding`s; the
engine adds `rule` and `level` from the registry, last, so a rule cannot
change either. A finding of an ackable rule must carry an `id`, because an ack
matches on it; the engine throws an internal error (exit 2) when it is missing.
A rule whose findings are an error while the status gate is open and a warning
in a plain lint of a draft sets `gateLevel: "error"` next to `level:
"warning"`; the engine stamps the one that holds in the run, and the rule table
shows both. Such a rule is not ackable.

Declare the inputs the check reads:

- `needs`: inputs that must have parsed. The rule is skipped when one is
  absent (`input-absent`) or failed (`input-failed`), so a broken file gives
  its own `file` or `format` errors and no follow-up findings.
- `uses`: inputs the check reads when they are there. The rule runs when one
  is absent and is skipped only when one failed.

A skip is not a pass and not a finding: the rule did not look (under
`--final` an error rule, or a rule with an error `gateLevel`, skipped for
`no-git` or `input-absent` becomes a `rule-skipped` error). It shows in `skipped` with its reason, and acks for it
stay quiet. A rule that reads the repository sets `needsGit` and is skipped
with `no-git` when the run has no git inputs; it reads them from `ctx.git`
(resolved full commit ids, see "Git inputs") and calls the primitives in
`src/lint/git/`, never `git` itself. A rule that needs git has no static
fixture directory: its passing and failing cases are built from temporary
repositories in `test/lint/git-rules.test.ts`, which has a guard that every
such rule has both.
