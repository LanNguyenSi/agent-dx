# Closing check

`spec-gate closure` answers, for every row of a proposed spec's test plan,
whether the evidence files in the spec directory prove the row at or after the
start commit of the work, and why. It is read-only: it reads
`spec.md` and `testplan.yaml` as the merged spec commit holds them, the history
and the command set from git, all through the same hardened calls as `lint`
(see "Git inputs" in [lint.md](lint.md)), and only `bindings.yaml` and
`evidence/` from the spec directory on disk. It never writes. Without
`--github-repo` it is offline: it fetches nothing and makes no network
request. With `--github-repo` the only network calls are the CI-run checks
of the counted `producer: ci` envelopes, GET requests to the GitHub host
through the same read-only adapter as `approve-check` (see "CI runs checked
with the host"); no answer of the host changes what a row is.

It counts only evidence it can attribute to the work. An envelope that it
cannot tie to a commit on `start..head`, to the row's one command and to the
row's binding is listed and never counted.

## CLI

```
spec-gate closure <spec-dir> --repo <dir> --default-ref <ref> --start <commit> [--head <commit>] [--at-head] [--github-repo <owner/name> [--api-url <url>]]
```

| Flag | Meaning |
|---|---|
| `<spec-dir>` | the spec directory inside `--repo`; `bindings.yaml` (optional) and `evidence/` are read from it on disk, `spec.md` and `testplan.yaml` at the merged spec commit |
| `--repo <dir>` | the trusted checkout root, as for `lint`; never discovered from the spec directory |
| `--default-ref <ref>` | the full ref name of the fetched default branch (for example `refs/remotes/origin/main`), resolved offline |
| `--start <commit>` | the full id of the start commit, given by the host: the commit the implementation work started from |
| `--head <commit>` | the full id of the commit the work is evaluated at; default: `HEAD` of the checkout |
| `--at-head` | judge exactly what the evaluated head commit holds: refuse unless the spec directory equals the head's byte for byte, `spec.md` and `testplan.yaml` at the head are the merged copies, and the bindings log check, run with that head from the merged spec commit and from `--start`, has no finding; see "At the head" |
| `--github-repo <owner/name>` | check the run of every counted `producer: ci` envelope against this GitHub repository; needs a token in the environment variable `GITHUB_TOKEN`, read from there only, never from an option |
| `--api-url <url>` | the API root of the host (default: `https://api.github.com`); `https:`, or `http:` for a loopback host; only read with `--github-repo` |

The flag shapes of `--github-repo` and `--api-url` are validated by the
same shared construction as `approve-check`. Like `approve-check`, the verb
has no help option of its own and does not stop at an option it does not
know: an unknown argument or option is refused by the verb itself and never
repeated on stderr, so a token given as `--token=...` by mistake is not
printed (`spec-gate help closure` prints the help). A `<spec-dir>` that
starts with `-` is taken for such an unknown argument (an option given in
its place), never as a directory: a directory so named is given as `./-x`.

The rows, their kinds and `check_command_ref`, the spec id and `commands_ref`
all come from the copies at the merged spec commit: a change of `spec.md` or
`testplan.yaml` in the work tree or on the work branch changes nothing in the
report. `.spec-gate/commands.yaml` is read at that `commands_ref`, never at the
head or the tip of the default branch, as the `stale-evidence` lint rule reads
it. A missing `bindings.yaml` binds nothing: a row that needs a selector then
has no command, and its envelopes are `command-unknown`.

## Preconditions

Each of these is a refusal: one line on stderr, `spec-gate: closure: <code>:
<message>`, nothing on stdout, exit 2.

| Code | When |
|---|---|
| `unknown-argument` | the command line held an argument or option the verb does not know, including a `<spec-dir>` that starts with `-` (a value so given is named in the refusal only as such: it is not repeated) |
| `token-missing` | `--github-repo` was given and `GITHUB_TOKEN` is absent, empty or only whitespace (whitespace around a token is dropped) |
| `host-input-invalid` | `--github-repo` or `--api-url` is not accepted by the host adapter (a name that is not `<owner>/<name>`, an API root that is not `https:` or a loopback `http:`); `--api-url` without `--github-repo`; a `GITHUB_TOKEN` that is still not usable after the whitespace around it is dropped (a space, a control or non-ASCII character inside it, or over 4096 characters; the message names `GITHUB_TOKEN` and never the value); a `SPEC_GATE_GITHUB_TIMEOUT` that is set but empty or not a whole number of seconds from 1 to 3600 (the message names the variable, not the value) |
| `ci-pairs-too-many` | `--github-repo` was given and the counted `producer: ci` envelopes name more than 100 distinct `(commit, ci_run)` pairs (the refusal is made before the host is asked, and repeats nothing from the evidence) |
| `start-invalid`, `head-invalid` | `--start` or `--head` is not a full commit id (40 or 64 lower-case hex digits) |
| `spec-dir-invalid` | the spec directory is a symbolic link, not a directory, or a path that cannot be read from a commit |
| `probe-artefact-present` | the spec directory holds an entry at `review/coldread.probe.md` (a file, a link or a directory), or the path cannot be checked: the spec was tried against a probe command set, see [roles.md](roles.md); checked once the directory is known to be a directory, before `bindings.yaml` and `evidence/` are read |
| the loader's codes | `bindings.yaml` exists and does not load, or a file under `evidence/` does not load (no row is judged from half-read evidence; `lint` names the findings) |
| `git-input-invalid` | `--repo` or `--default-ref` does not resolve, validated as for `lint`; unlike `lint`, a shallow repository and several merge bases are not refused, since the check measures no range |
| `start-not-a-commit`, `head-not-a-commit` | the id is no commit of the repository |
| `spec-not-merged` | no commit on `--default-ref` changed `<spec-dir>/spec.md` or `<spec-dir>/testplan.yaml` |
| `spec-invalid` | `spec.md` at the merged spec commit is missing, not a regular UTF-8 file or not a valid spec |
| `spec-not-proposed` | `spec.md` at the merged spec commit does not have status `proposed` |
| `testplan-invalid` | `testplan.yaml` at the merged spec commit is missing, not a regular UTF-8 file or not a valid test plan |
| `start-before-spec` | `--start` is not the merged spec commit or a descendant of it |
| `start-not-on-default` | `--start` is not an ancestor of (or equal to) the `--default-ref` commit |
| `head-before-start` | `--head` is not `--start` or a descendant of it |
| `worktree-not-head` | only with `--at-head`: the spec directory of the work tree is not, file for file and byte for byte, the one the evaluated head commit holds (a file more or less, an uncommitted edit, an ignored file, `evidence/` included; a checkout that rewrites line ends is refused too) |
| `spec-changed-on-branch` | only with `--at-head`: `spec.md` or `testplan.yaml` at the evaluated head is not, byte for byte, the copy the merged spec commit holds, which is the one closure judges; a branch that changes its own spec needs the spec merged first |
| `bindings-log-failed` | only with `--at-head`: the `bindings-log` check, run with the evaluated head from the merged spec commit and, when `--start` is another commit, from `--start` as well, has a finding in either run; the message names the finding codes only, never their text |
| `bindings-log-not-checked` | only with `--at-head`: the `bindings-log` check could not run because an input of the spec directory did not load (`spec.md`, `bindings.yaml` or `testplan.yaml`); the loaders of both reads agree and the copies were compared before, so only a file that changed between the reads gets here; a check that did not run is no pass |
| `commands-ref-untrusted` | `commands_ref` is not a commit or not an ancestor of the `--default-ref` commit |
| `commands-file-missing`, `commands-file-invalid` | the command set at `commands_ref` is missing, not a regular file, not UTF-8 or does not parse |
| a git code (`git-failed`, ...) | git could not be read |

The merged spec commit is the last commit along the first parents of the
`--default-ref` commit whose change touches `<spec-dir>/spec.md` or
`<spec-dir>/testplan.yaml`: for a merge commit the merge, for a squash or
rebase merge the commit that landed. A later change on the work branch does
not move it.

## At the head

Without `--at-head` the check reads `bindings.yaml` and `evidence/` from the
work tree and judges whatever they hold. With `--at-head` the run first
requires that the spec directory of the work tree is the one the evaluated
head holds, byte for byte (`specDirMatchesCommit`, the comparison
`approve-check` makes before it runs the final lint), so the verdict is about
that commit and not about a file somebody changed afterwards.

It then requires that `spec.md` and `testplan.yaml` at the head are, byte for
byte, the copies the merged spec commit holds (`spec-changed-on-branch`). The
closing check judges those merged copies, so a head that holds other ones
would be judged by files it does not carry, and a branch that changed the
spec id, set the status back to draft and dropped or re-proposed the log
would otherwise slip past the log check below. `--start` descends from the
merged spec commit and the head from `--start`, so a branch that only does the
work never trips on this; a branch that amends its own spec needs the spec
merged first. Both sides are read as blobs of the two commits, never from the
work tree, and compared as decoded text, so a byte order mark added on the
branch is the one difference this check does not see.

Last it runs the `bindings-log` check alone with that head, as
`approve-check --merged` runs it from the start of a merged step: from the
merged spec commit and, when `--start` is another commit, from `--start` as
well, and a finding of either run is a refusal. The bindings at the head must
be the replay of the bind entries of `bindings.log` over the bindings the spec
was proposed with, and a log merged at either base must be extended by the one
at the head. A binding changed by hand instead of through `spec-gate bind` is
refused (`bindings-log-failed`) before the work is merged, after a merge
commit, after a squash merge of the work, and when the spec itself was squash
merged; a binding changed through `bind` passes in the same cases. Two bases
are needed because neither stands for the other: `--start` alone passes a
hand edit that landed on the default branch before it, and the merged spec
commit alone misses a bind entry that was merged between the two and rewritten
on the branch. The `lint --final` of the merged tip compares the tip with
itself, so it passes a binding changed by hand.

The anchor is the merged spec commit: the latest commit of the default branch
that changed `spec.md` or `testplan.yaml`. When the spec came in by a squash
or a rebase merge, the files that commit holds are taken as they are, because the commit
the spec was proposed in is not in the history or not its ancestor. Any hand
edit of the bindings that landed before that commit or with it is therefore not
found. Examples:

- a hand edit made inside the spec's own pull request after `propose`;
- a hand edit that landed together with a change of `spec.md` or
  `testplan.yaml`, by a squash or a merge commit; and
- a hand edit that landed alone and was followed by a merged change of the spec.

In the last two cases a `--start` before the new merged spec commit is refused
as `start-before-spec`, and the refusal names that commit. A hand edit that
landed after the merged spec commit is found, whatever `--start` is.

One honest history is refused: a rebase-merged spec whose `spec.md` and
`bindings.log` were committed separately after `propose`. Its merged spec commit
holds no log yet, so the check from there has a finding
(`propose-not-ancestor`). Commit the two files together.

`--start` is the commit before any work landed.

A hand-written bind entry with a valid hash chain, a TP ID the anchor has and
a status its row's kind allows passes: the check replays the log, it does not
know who wrote an entry (see [approve.md](approve.md)).

The flag only refuses: a run that passes it prints the report a run without
it prints, and a run without it is unchanged, its report and its exit code
included.

## Counted envelopes

An envelope of `evidence/TP-<n>.jsonl` counts for row `TP-<n>` only when all
of these hold. The first condition it fails is its reason, in this order:

| Reason | The envelope does not count when |
|---|---|
| `phase-baseline` | its phase is `baseline` (baseline evidence is informative; `stays-green` is decided at the start commit) |
| `before-start` | its commit is held by the head but is not the start commit or a descendant of it |
| `not-on-head` | its commit is not in the repository, or is not an ancestor of (or equal to) the head |
| `dirty` | it was gathered on a dirty work tree |
| `command-unknown` | the row has no determinable command: a `static` row whose `check_command_ref` names no command of the set, a row that is not `static` and whose binding has no selector, or a selector-bound row while no command of the set carries `{selector}` |
| `digest-mismatch` | its `commands_digest` is not `expectedCommandsDigest` of the row's one command at `commands_ref`, with `{selector}` left unsubstituted |
| `selector-mismatch` | its `selector` is not the row's binding selector (`null` for a `static` row) |

Every ignored envelope is listed under its row as `{ "line": <n>, "reason":
<code> }`, `line` being its 1-based line in the file.

Producers: `local` and `host` count and mark the row `self_reported: true`
(a `host` envelope is written by the producer's own host process, so nothing
outside the spec directory confirms it). `ci` counts and marks the row `ci_unverified: true`;
with `--github-repo` the run it names is checked with the host and the row
is marked `ci_unverified: false` only when every counted ci envelope of the
row names a run the host vouches for (see "CI runs checked with the host").

Order: the counted envelopes of a row are ordered by commit ancestry (an
envelope at an ancestor commit is earlier), at one commit by `time`, then by
line. When two counted envelopes lie at commits neither of which is an
ancestor of the other (two branches merged into the head), or an envelope that
shares its commit with another has a `time` that does not parse, a
`stays-green`, `red-first` or `static` row is `unproven` with reason
`unordered-evidence`: an order the check cannot tell decides nothing in the
row's favour. A later envelope does not resolve such a row, even at a commit
that descends from both branches; to decide it, remove the envelope lines
that cannot be ordered, or re-run the check so that the counted envelopes sit
on one line of history (for example only on the first-parent chain from the
start commit to the head).

## Per-kind rules

| Kind | `proven` | `failed` | `unproven` | otherwise |
|---|---|---|---|---|
| `stays-green` | a counted `pass` at the start commit itself, and the latest counted envelope is a `pass` | the latest counted envelope is a `fail` or an `error` | no counted envelope, the latest is a `skip`, or no `pass` at the start commit | |
| `red-first` | the last counted `fail` is followed by a counted `pass` at a strict descendant of its commit, and the latest counted envelope is a `pass` | the latest counted envelope is a `fail` or an `error` and a `pass` came before it (`latest-fail`, `latest-error`; checked first), or no `pass` follows the last `fail` and none sits at its commit (`no-green-after-red`) | no counted `fail` (green without red; an `error` or a `skip` is not red), nothing counted, a `skip` latest when a `pass` follows the last `fail` or sits at its commit (`latest-skip`), the latest is a `pass` and the only `pass` beside the last `fail` is at the same commit (`red-and-green-at-one-commit`: a rerun is no red-then-green), or the row would be `red-then-green` but its selector is bound to another non-static row (`shared-selector`) | |
| `static` | the latest counted envelope is a `pass` with `exit: 0` | the latest is a `fail` or an `error` | nothing counted, the latest is a `skip`, or a `pass` with another exit | |
| `measurement`, `manual`, `runtime` | | | | `not-decidable`, reason `kind-needs-review` |
| `post-deploy` | | | | `pending-post-deploy` |

A row of the first three kinds without an evidence file is `unproven`
(`no-evidence-file`). The envelopes of a `measurement`, `manual`, `runtime` or
`post-deploy` row are listed as counted or ignored but decide nothing. The
`reason` codes are `pass-at-start-and-latest-pass`, `red-then-green`,
`latest-pass-exit-zero`, `latest-fail`, `latest-error`, `latest-skip`,
`no-pass-at-start`, `no-red`, `no-green-after-red`,
`red-and-green-at-one-commit`, `shared-selector`, `pass-exit-not-zero`,
`no-counted-evidence`, `no-evidence-file`, `unordered-evidence`,
`kind-needs-review` and `post-deploy`.

A `red-first` row is proven from evidence made before the implementation, not
beside it: the tests of the row are committed in a commit that changes no
production file, before
the commit that turns them green, and the red run is recorded at that
test-only commit. Its last counted `fail` then names the test-only commit and
the counted `pass` names the implementation commit or a descendant of it. Red
that was only ever re-run at the commit that also turned the test green proves
nothing (`red-and-green-at-one-commit`), and an envelope recorded at a commit
the head does not hold is not counted at all, which is what a squash merge of the work leaves behind (see the bullet on
it under "What is not checked"). The row needs a selector of its own: a
`red-first` row whose selector another non-static row shares is `unproven` with
reason `shared-selector`. The `red-first-shared-selector` lint rule flags the
same overlap before closure runs.

[example.md](example.md), Step 9, gathers the closing evidence of a `red-first`
and a `stays-green` row with `agent-primitives verify` and shows the report that
proves both.

## Report

One JSON line, `spec-gate-closure/1`, fields in this order:

| Field | Meaning |
|---|---|
| `format` | `spec-gate-closure/1` |
| `spec` | the spec id |
| `start`, `head` | the start commit and the evaluated head |
| `spec_commit` | the merged spec commit |
| `host` | only with `--github-repo`, after `spec_commit`: `{ "repo": "<owner/name>", "api_url": <--api-url or null> }`, the host the CI runs were checked with (`api_url` is `null` when the adapter's default root was used); a report without the flag holds no `host` field at all |
| `approval` | only when `.spec-gate/config.yaml` at the `--default-ref` commit does not leave the approval at `required` (the default), after `spec_commit` and `host`: `"none"` when the file switches the approval off, `"unreadable"` when the file there cannot be read or does not parse. It changes no row, `ok` or the exit code: closure is not gated on an approval |
| `ok` | true when no row is `failed` or `unproven`; a host answer never changes it |
| `rows` | one entry per test-plan row, in test-plan order |
| `counts` | the number of rows per state: `proven`, `failed`, `unproven`, `not-decidable`, `pending-post-deploy` |
| `unknown_rows` | the TP IDs of well-named evidence files that are no test-plan row (`lint` reports them as `evidence-unknown-row`), in numeric order |
| `gate_version` | the version of the spec-gate that wrote the report, read from its `package.json`; always the last field |

A row holds `id`, `kind`, `state`, `reason`, `self_reported`,
`ci_unverified`, `counted` (the number of counted envelopes) and `ignored`;
a `stays-green` row adds `probe: "not-checked"`, a `red-first` row
`red_reason: "not-checked"`, and a `measurement`, `manual` or `runtime` row
`evidence_location` (the row's field, `null` when it has none).

A report with `approval` comes with one line on stderr, beside the report on
stdout and also on a run that exits 0: `spec-gate: closure: not approved
(approval: none)` for `"none"`, and `spec-gate: closure: approval level not
readable (.spec-gate/config.yaml at the default ref cannot be read or does
not parse)` for `"unreadable"`. Without the field stderr stays empty.

## CI runs checked with the host

With `--github-repo` the host is asked, once per distinct
`(commit, ci_run)` pair of the counted `producer: ci` envelopes of the whole
report, whether a run named `ci_run` ran at `commit` in that repository
(`ciRunStatus`, see "CI runs" in [approve.md](approve.md): `verified` only
for a completed run of the repository at that commit) and how that run ended.
An envelope is marked `verified` only when the run's `conclusion` fits the
`result` it claims: `pass` needs `success`; `fail` accepts `success` or
`failure`. Every other pair is `unverified`: a `skip` or `error` result, and
a `cancelled`, `timed_out`, `skipped`, `neutral`, `action_required`, `stale`
or `startup_failure` conclusion, a missing or `null` one and one the adapter
does not know. One pair is asked once even when a pass and a fail envelope
name the same run; each envelope is judged by its own result. The pairs are asked at most four at a time, so
a large evidence set never opens one host call per pair at once. More than
100 distinct pairs is refused as `ci-pairs-too-many` before the first host
call, and nothing from the evidence is repeated in the refusal; duplicate
envelopes of one pair count once, and without `--github-repo` there is no
cap. The answer marks the row; it decides nothing: no answer, and no host
failure, changes a row's `state` or the report's `ok` or the exit code.

| The host's answer for a pair | The pair is marked | The row with such an envelope |
|---|---|---|
| `verified`, with a conclusion that fits the envelope's `result` | `verified` | `ci_unverified: false` when every counted ci envelope of the row is `verified` |
| `verified`, with a conclusion that does not fit (or none) | `unverified` | `ci_unverified: true`, `ci_status` at least `unverified` |
| `unverified` or `unknown` | that answer | `ci_unverified: true`, `ci_status` at least that status |
| the method throws, or answers a status outside `verified`, `unverified` and `unknown`, or a conclusion that is neither a string nor `null` | `host-failed` | `ci_unverified: true`; the row's `ci_status` is `host-failed` (no status is worse) |
| no `--github-repo` | nothing is asked | `ci_unverified: true` for any counted ci envelope; no `host`, no `ci_status`: the report is the offline one |

A row that holds a counted ci envelope gains `ci_status` (added last, after
the fields its kind adds): the worst status of its counted ci envelopes, in
the fixed order `host-failed`, `unknown`, `unverified`, `verified`. Without
`--github-repo` no row gains it.

The host is built from `--github-repo`, `--api-url` and the token in
`GITHUB_TOKEN` only, through the same shared construction and the same
rules as `approve-check`: no option takes the token; a refusal names the
input that is wrong and never its value; before the report or an error line
is returned, both are searched for the token and an output that holds it is
withheld as a whole (`token-in-output`). A host that fails mid-check is not
a refusal: its pairs are `host-failed` and the report is printed. The time one
request may take is 10 seconds, or `SPEC_GATE_GITHUB_TIMEOUT` (whole seconds from 1
to 3600); a request is not repeated. The only
refusal about the pairs themselves is `ci-pairs-too-many`, made before the
host is asked.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | a report with `ok: true`; `not-decidable` and `pending-post-deploy` rows do not make `ok` false |
| 1 | a report with a `failed` or `unproven` row |
| 2 | a usage error, a refusal (see "Preconditions") or an unexpected exception; no report |

## What is not checked

- The probe of a `stays-green` row: an envelope says whether the check passed,
  not whether a probe was run against it.
- The red reason of a `red-first` row (`red_reason`, `fail_match`): the
  envelope holds no output.
- Which test was red. A selector names a test or a test file, and a file
  runs every test in it: a `fail` and a later `pass` of one selector say that
  something in it was red and later green, not which test. So a `red-first`
  row whose selector is bound to at least one other non-static row of the
  plan (the same string in `bindings.yaml`, compared exactly, no path
  normalisation) cannot be proven row by row: where it would be
  `red-then-green` it is `unproven` with reason `shared-selector`, and `ok` is
  false. The report names no partner; the rows that share are the ones whose
  `bindings.yaml` selector is the same string. A `static` row has no selector
  and never shares; a verdict other than `red-then-green` (a `failed` row, no
  red) and a `stays-green` row (a whole-file pass does show each test green)
  are judged as before. The check compares strings only: two spellings of one
  file, a directory and a file inside it, and a single row on a file that holds
  other tests are not detected and still prove `red-then-green`. Per-test
  selectors are not supported: closure cannot tell the tests behind one
  selector apart, so to prove such a row, bind it to a selector of its own that
  no other row uses. The `red-first-shared-selector` lint rule flags the same
  overlap at lint time, naming the other row IDs, so the plan can be fixed
  before closure reaches `shared-selector`.
- The squash rule (`evidenceSurvivesSquash`): it needs facts about the merge
  and the pull request's CI run that no host adapter reports yet. Until it
  does, an envelope at a commit the head does not hold, such as a commit of a
  pull request branch before a squash merge, never counts. The merge method is
  therefore part of the evidence and not of the report: the work must reach the
  default branch by a merge commit (or a fast-forward), which keeps the
  test-only commit of a `red-first` row, and every commit its envelopes name,
  reachable from the head. A squash drops those commits out of that history,
  and a rebase merge replaces them by new commits with other ids. The symptom
  of both is `not-on-head`: every envelope recorded at a commit of the branch
  is listed as ignored with that reason. The row falls to `unproven` with
  reason `no-counted-evidence` when nothing was recorded at a commit the head
  holds, and with reason `no-red` when only a `pass` was recorded again at the
  commit that landed or later (for example by CI on the default branch),
  because nothing red is then counted. A branch that is rebased after its runs
  loses them the same way and needs them again at the new commits.
- What a CI run did: with `--github-repo` the run of a `producer: ci`
  envelope is checked (see "CI runs checked with the host") as to whether
  the host vouches that it ran at the envelope's commit and whether the
  conclusion of the whole run fits the envelope's result. It is the run's
  conclusion, not a job's: another failing job of the run makes an envelope
  that claims a pass `unverified`, and a re-run of the run changes what is
  read the next time. Without the flag the run is not checked at all and the
  row stays `ci_unverified: true`.
- Measured values, manual and runtime evidence: those rows are for review.
- `bindings.yaml`: it is read from the spec directory, as `lint` reads it;
  that a selector was changed only through `bind` is the `bindings-log` lint
  rule's question, which `--at-head` asks (see "At the head"); without it the
  question is not asked. With it, a hand-written bind entry with a valid hash
  chain passes, a hand edit made inside a squash-merged spec's own pull request
  after `propose` is not found, and neither is one squashed together with a
  change of `spec.md` or `testplan.yaml`.
- Whether the evidence files are the ones `--head` holds: they are read from
  the spec directory on disk, unless `--at-head` requires the directory to
  equal the head's.
