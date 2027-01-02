# Approval check

## In one minute

A spec has no stored "approved" state. `spec-gate approve-check` derives it,
each time it is asked, from the reviews of a GitHub pull request and from git,
by eight conditions: among them, an approving review stands on the head commit,
the approver is allowed and is not the author or an agent, the digest of the spec
did not change after the review, the spec is `proposed` with a clean final lint,
the host enforces a review, and nothing under `.spec-gate/` changed. It exits 0
only when all eight hold; exit 1 means "not approved", exit 2 means it could not
run. A repository whose settings say `approval: none` is never reported as
approved: the conditions are evaluated all the same, and the exit code is 1.
`--merged` asks the same question after the merge, from the tip of the
default branch. The decision flow is drawn in [diagrams.md](diagrams.md), and
[example.md](example.md) shows where the check sits in the chain (the check
itself needs a pull request on GitHub, so the example does not run it).

The reference below describes both modes and the host adapter.

A spec in the tree is `draft` or `proposed`. There is no `approved` status to
write: "approved" is derived, each time it is asked for, from facts about the
pull request that carries the spec. `checkApproval` in `src/approve/` is that
derivation. It is a library function; the CLI verb `spec-gate approve-check`
calls it for a pull request on GitHub (see "CLI").

It has two modes. This page describes the open mode first: the check of an
open pull request, at its head commit. With `merged: true` (`--merged`) it
checks a merged pull request instead, at the tip of the default branch; what
differs then is described in "After the merge".

```ts
import { checkApproval } from "./src/approve/index.js";

const result = await checkApproval({ repo, specDir, defaultRef, base, host });
```

It decides from two sources and nothing else:

- facts a host adapter supplies (`HostAdapter` in `src/host/`): the pull
  request, its reviews, what the host enforces;
- git, read at fixed commits through the same hardened calls the lint uses
  (see "Git inputs" in [lint.md](lint.md)): offline and read-only, it never
  fetches and never writes.

It never reads text a pull request author controls. The title, the body,
comments and commit messages of the pull request are not an input, and the
settings are never taken from the head of the pull request or from the work
tree.

## Inputs

| Field | Meaning |
|---|---|
| `repo` | the trusted checkout root, as `--repo` of the lint: never discovered from the spec directory |
| `specDir` | the spec directory, `<root>/<name>` inside `repo`, with `<root>` the spec root of the settings at the tip of the default branch (`specs` unless `specs_root` says otherwise; see [formats.md](formats.md), "config.yaml") |
| `defaultRef` | the full name of the ref that holds the default branch in `repo` (for example `refs/remotes/origin/main`), as `--default-ref` of the lint; required |
| `defaultCommit` | the full id of the commit `defaultRef` named when the caller resolved it; optional, for a caller that read the ref before it called the check (the command does). The check works from this commit and does not read the ref for it. It is validated like a commit the check resolved itself (the name of `defaultRef`, the commit in the repository, `base` on it), and the comparison after the final lint still asks that `defaultRef` names this very commit, so it never leads to an approval for another one (`default-ref-moved`; a ref that no longer exists shows as `lint-failed` in condition 4, or as `git-failed` when it went away after the lint). Left out, the check resolves `defaultRef` itself. Not a string: refused; not the full id of a commit of the repository: refused |
| `base` | the full id of the pull request base commit; optional. It is only compared with the base the host reports, and no condition measures from it |
| `merged` | `true` for the check after the merge (see "After the merge"); optional. Left out or `false`, an open pull request is judged. Any other value is refused |
| `host` | the host adapter |

`repo`, `defaultRef` and `base` are validated as the lint validates its git
inputs, but the check derives its own measuring base and history check
instead of the lint's: `base` must be the full id of a commit and lie on the
default ref. That is all `base` is checked for, and it has one use: condition 2
compares it with the base commit the host reports. The final lint is given
`repo` and `defaultRef` only, never `base`. What the pull request changes is
measured from one commit, the measuring base (see "The measuring base"),
whether `base` is given or not. The settings
(`approvers`, `agent_identities`, `review_enforcement`, `approval`) are always read at
the commit `defaultRef` names, the tip of the default branch, whether `base`
is given or not. The head
is `HEAD` of `repo`: the checkout must be at the head commit of the pull
request, not at a merge of it with the target branch.

## Result

A report, whenever the inputs can be used; otherwise a refusal.

```ts
type ApproveResult =
  | { kind: "report"; report: ApproveReport }
  | { kind: "refused"; message: string };
```

A refusal means the check could not start: `specDir` is not a directory or is
a link, a git input does not resolve (the lint's own messages), `defaultRef`
is missing, `merged` is neither `true` nor `false`, or the spec directory is
not `<root>/<name>`, one level below the spec root. The root is read at the
tip of the default branch (`defaultRef`), never at the head, so a pull request
that changes `specs_root` cannot move where its own spec is judged. The host is not asked
anything then. A refusal is never an approval.

A report is not an approval either: it says `approved: true` or
`approved: false`. The CLI verb keeps the three apart by its exit code (see
"CLI").

### Approval switched off

`.spec-gate/config.yaml` on the default branch takes `approval: required |
none`. `required` is the default, also when the key is absent, and the check
this page describes.

With `approval: none` the repository says that its specs need no approval,
and the check reports none. The eight conditions are evaluated and listed
exactly as with `required`, `approved` is `false` whatever they say, `gaps`
ends with `approval-disabled`, and the CLI verb exits 1. `approve_reported`
keeps its meaning. The key can only take an approval away: no value of it
makes the check say `approved: true` for a pull request it would not approve
under `required`.

The key is read at the tip of the default branch only, in both modes, like
the other settings. A spec pull request that writes it, in either direction,
fails condition 7 (`spec-changes-config`). While the pull request is open it
is judged by the level of the default branch. After its merge the tip holds
the change the pull request made, so the gap then follows the merged level;
conditions 2 (`config-in-merge`) and 7 fail and the spec is not approved. A
value outside the list makes the settings invalid:
conditions 2 and 5 are `config-invalid`, nothing is approved, and the report
carries no `approval-disabled`, because a value that does not parse is not
read as a level.

`spec-gate export --format ow` and `spec-gate closure` are not gated on this
check. They read the same key at their `--default-ref` commit and say `not
approved (approval: none)` in their output (see [commands.md](commands.md)).

## Conditions

`approved` is true only when all eight conditions hold and the approval is not
switched off (see "Approval switched off"). The report has one
entry per condition, in this order, each with `ok`, a `code` (`ok` when it
holds) and a `message`. The table and the sections below describe the open
mode; "After the merge" says what each condition asks for a merged pull
request, and each list of codes names the codes of both modes.

| # | Name | Holds when |
|---|---|---|
| 1 | `approval-at-head` | an approving review stands on the head commit of the pull request, and the checkout is at that commit |
| 2 | `approver-allowed` | an approver of the head commit is in `approvers`, is not the pull request author and is not an agent identity; the settings are read at the tip of the default branch and the pull request targets the default branch |
| 3 | `digest-unchanged` | the digest of the spec at the head equals the digest at the commit of every approving review considered |
| 4 | `proposed-and-clean` | the spec is `proposed` at the head, the spec directory of the work tree is the one the head holds, and the final lint has no error |
| 5 | `agent-identities-separate` | `agent_identities` is not empty and shares no account with `approvers` |
| 6 | `review-enforced` | the host enforces a review for the spec root (default `specs/`) and for `.spec-gate/` (with `review_enforcement: report` a path whose enforcement the host cannot read holds too, and the report names it as a gap), and reports the last change under `.spec-gate/` |
| 7 | `config-untouched` | no file under `.spec-gate/` differs between the merge base of the head with the default branch and the head |
| 8 | `repo-check-clean` | the repository check has no finding between the merge base of the head with the default branch and the head: no protected spec disappears, changes its id, goes back to `draft` or loses its log |

A condition that could not be evaluated does not hold. A host method that
throws, rejects or returns a value outside its type gives `host-failed` for
every condition that needed the fact; a git read that fails gives
`git-failed`. Neither is ever a pass. One fact is asked for after the merge
only and has a code of its own: without the host's record of the target
branch an approval is `review-order-unknown` (see "When the approval was
given").

### The measuring base

Three conditions measure what the pull request changes: the final lint of
condition 4 (its rules `bindings-log` and `spec-changes-config`, and the
ancestry rules for `base_commit` and `commands_ref`), the change under
`.spec-gate/` of condition 7 and the repository check of condition 8. All
three measure from one commit, derived once for the check: the measuring
base. It is the one merge base of `HEAD` and the default commit, the commit
`defaultRef` names, read with `git merge-base --all`.

It is not taken from `base`. A base commit says where the pull request
started, and a host can report one that is older than a commit of the
default branch the head has merged since. Measured from that older commit, a
settings file the pull request puts back to its old text shows no change, a
spec the default branch gained in between and the pull request deletes is not
in the tree the repository check starts from, and a `bindings.log` merged in
between is not there for the lint to compare with, so a second propose can
replace it. Merging such a pull request would still undo, delete or replace
what the default branch holds. Measured from the default branch, all three
show.

The lint is given `repo` and `defaultRef`. It resolves its reference to the
default commit and its diff base to the merge base of `HEAD` with it, which
is the measuring base whenever there is exactly one.

A shallow repository is refused before anything is measured, in both modes:
conditions 2, 4, 7 and 8 are `shallow-repository` (and `git-failed` when git
cannot say whether it is shallow). At a shallow boundary a commit shows no
parents, and a hidden merge base makes git report an older one, from which a
settings file put back to its older text shows no change. After the merge
conditions 1 and 3 are `shallow-repository` as well: whether an approval
counts is read from the same history (see "When the approval was given").

When there is not exactly one, nothing is measured and conditions 4, 7 and 8
do not hold:

- more than one merge base: `ambiguous-merge-base`. This happens when the
  histories crossed: the default branch and the pull request branch each
  merged a commit the other one reached on its own. git's plain `merge-base`
  then prints one of them, and the check cannot rely on which: from one whose
  tree lacks a spec, the deletion of that spec does not show although a merge
  makes it. The check does not pick and does not run the lint. Merging
  the tip of the default branch into the pull request branch, or rebasing
  onto it, leaves one merge base;
- no merge base, or a read that fails: `git-failed`.

### 1. An approving review on the head

Per account, the latest decisive review counts. `APPROVED`,
`CHANGES_REQUESTED` and `DISMISSED` are decisive; `COMMENTED` is not. So a
comment after an approval leaves the approval standing, and a later request
for changes or a dismissal takes it away. Reviews are ordered by the time the
host reports, not by their position in the list. Two spellings of a login that
differ only in case are one account. When an account has several decisive
reviews at its latest time, the approval stands only if all of them approve
one commit: a tie is never resolved in favour of an approval.

An approval stands on the commit the review was submitted on. Only an
approval whose commit is the head counts: a review of an older commit is
`approval-stale`, whatever the pull request looked like then.

The head is `HEAD` of the checkout, and it must be the head commit the host
reports for the pull request (`head-mismatch` otherwise): everything else the
check reads from git is read at `HEAD`, so a checkout at another commit would
judge another tree than the one that was reviewed.

Codes: `host-failed`, `head-mismatch`, `no-approval`, `approval-stale`; after
the merge `not-merged` in place of `head-mismatch`, and, when approvals stand
on the head commit and none of them counts (see "When the approval was
given"), `approved-before-base-move`, `approved-before-retarget`,
`review-order-unknown`, `review-commit-unavailable`, `ambiguous-merge-base`,
`git-failed` and `shallow-repository`.

### 2. An allowed approver

At least one approver of the head commit must count. An approver counts when
all three hold; the report names the first that does not, in this order:

| Problem | Meaning | Comparison |
|---|---|---|
| `is-agent` | the login is one of `agent_identities` | wide |
| `is-author` | the login is the author of the pull request | wide |
| `not-allowlisted` | the login is not in `approvers` | narrow |

Host logins are case-insensitive, and a comparison can be wrong in two
directions, so there are two:

- narrow, for "is this reviewer an approver": equal but for the case of the
  ASCII letters. A letter outside ASCII is compared exactly, a compatibility
  form (a full-width letter) or a letter of another script is a different
  login, and `alice[bot]` is not `alice`.
- wide, for "might this be the author or an agent": Unicode compatibility
  forms and case are folded, and the `[bot]` suffix a host puts on the login
  of an app is ignored. `spec-bot[bot]` is the agent identity `Spec-Bot`.

Both err towards "not approved". An approver that could not be judged because
the settings or the pull request are unavailable is `not-evaluated`.

`approvers` and `agent_identities` come from `.spec-gate/config.yaml` read
from git at the commit `defaultRef` names, the tip of the default branch,
through the reader the lint uses. That holds with and without `base`: who may
approve is what the default branch says now, not what it said at the base of
the pull request, so an approver removed there since, or an account made an
agent identity there since, does not count. A pull
request that edits the file, in a commit or in the work tree, changes nothing
about who may approve it. A repository without the file has empty lists; a
file that cannot be read or does not parse is `config-invalid`.

The condition also ties the settings to the branch the spec is merged into:

- `target-not-default`: the branch the host reports as the target
  (`refs/heads/<branch>`) is not the branch `defaultRef` holds. `defaultRef`
  holds it when it is that same name, or `refs/remotes/<remote>/<branch>` with
  a remote name that has no `/`. The first component after `refs/remotes/` is
  always read as the remote and the rest as the branch, so under a remote
  named `a/b` the ref `refs/remotes/a/b/main` is taken for the branch `b/main`
  of a remote `a`: a pull request that targets `refs/heads/b/main` is accepted
  and one that targets `refs/heads/main` is refused. Name the default ref
  under a remote without `/`, or as `refs/heads/<branch>`.
- `base-mismatch`: `base` was given and the host reports another base commit.
- `base-not-on-default`: `base` was not given and the base commit the host
  reports is not the commit `defaultRef` names or an ancestor of it (a stale
  local default ref gives this too; the job must fetch the default branch,
  the check does not).
- `head-in-reference`: the head commit is the commit `defaultRef` names or an
  ancestor of it. The settings are trusted because the pull request did not
  write the commit they are read at; a head that the tip of the default branch
  already contains (a merged pull request, a branch without a commit of its
  own) breaks that, since its own change to the settings would be read as the
  settings. This holds with and without `base`. The check judges an open pull
  request; it does not judge a merged one.

Codes: `host-failed`, `config-invalid`, `target-not-default`,
`base-mismatch`, `base-not-on-default`, `head-in-reference`, `no-approval`,
`approver-not-qualified`, `git-failed`, `shallow-repository`; after the
merge, in place of `head-in-reference`: `not-merged`, `merge-not-on-default`,
`head-unavailable`, `merge-shape-unknown`, `ambiguous-merge-base`,
`config-in-merge`, and, when no approval of the head commit counts,
`approved-before-base-move`, `approved-before-retarget` and
`review-order-unknown`.

### 3. The digest that was approved

The digest (see [digest.md](digest.md)) of the spec at the head must equal the
digest at the commit of every approving review that is considered. Both are
computed from git: `spec.md` and `testplan.yaml` from the tree of the commit,
the commands at `commands_ref`. The work tree is not read, and no digest
quoted in the pull request is.

The reviews considered are the approvals that stand on the head; when there
are none, the approvals that stand on other commits. With an approval on the
head the comparison is of a commit with itself and the condition asks only
that a digest exists there. Without one it tells the reader whether the
normative layer changed since the approval: an approval of an older commit
with an unchanged digest fails condition 1 and holds here.

Codes: `host-failed`, `no-approval`, `digest-unavailable` (no digest exists
at the head: a file is missing or does not parse, a command is unknown),
`review-commit-unavailable` (the commit of a review is not in the repository;
nothing is fetched), `review-digest-unavailable`, `digest-mismatch`,
`git-failed`; after the merge `digest-mismatch-after-merge` in place of
`digest-mismatch`, `review-not-proposed`, `spec-not-in-merge` and
`ambiguous-merge-base`, and, when no approval of the head commit counts,
`approved-before-base-move`, `approved-before-retarget`,
`review-order-unknown` and `shallow-repository`.

### 4. Proposed, and the final lint is clean

- The frontmatter `status` of `spec.md`, read from git at the head, is
  `proposed` (`status-not-proposed`; `spec-unreadable` when the file is
  missing there, is not a regular file or does not parse).
- The spec directory of the work tree holds exactly the files the head commit
  holds there, byte for byte, and nothing but regular files and directories
  (`worktree-not-head`). The lint reads the spec directory from the work
  tree, so its verdict is about the head only when the two are the same. An
  edited, added or removed file fails this, and so does a file the repository
  ignores, a link, and a checkout that rewrites line ends.
- The spec directory at the commit that is judged holds no entry at
  `review/coldread.probe.md`, of any type (`probe-artefact-present`; `git-failed`
  when the tree cannot be read). Such a spec was tried against a probe command
  set (see [roles.md](roles.md)) and is not approved on it. The tree of the
  commit is read, never the work tree, so a probe file that only the work tree
  holds is `worktree-not-head`.
- There is a measuring base (`ambiguous-merge-base` and `git-failed`
  otherwise, see "The measuring base"); the lint does not run without one.
- The final lint (`lint --final` with `--repo` and `--default-ref`, never
  with `--base`, run in process) has no error (`lint-errors`, with the rule
  ids; `lint-failed` when it cannot run). Warnings do not count. The lint so
  measures from the measuring base: a `bindings.log` merged on the default
  branch is compared with the one at the head whatever base the host reports.
- The final lint includes the `coldread` rule (see [lint.md](lint.md)): a
  spec without `review/coldread.md`, or whose cold read names another digest
  than the one the normative layer has now, fails here with `lint-errors`
  naming `coldread`. The cold read is the one in the spec directory at the
  head, which the work-tree check above makes the one the commit holds.
- `HEAD` is still the commit the check started at (`head-moved`).
- The default ref still resolves to the commit the check started with
  (`default-ref-moved`; `git-failed` when it cannot be read again). The
  check works from one commit of the ref, the one the caller handed in as
  `defaultCommit` or, left out, the one the check resolves when it validates
  the git inputs: the checks on `base`, the measuring base, the settings, the
  host comparisons and the report all belong to it. The lint reads the ref
  itself; this comparison is the only further read of the ref by the check.
  The window starts where the ref is read first: for the command, before the
  check (see the CLI section); for a direct call, at the validation of the
  git inputs. A ref that moves away and returns to the same commit, or moves
  after the comparison, is not seen.
  A move after the first read of the ref that changes `specs_root` never ends
  as `host-failed`; it shows by moment. Before the lint reads the ref it is
  the lint's own verdict (`lint-errors`, or `lint-failed` when the ref no
  longer exists or shares no history with `HEAD`); after it,
  `default-ref-moved`; with `--merged`, `checkout-not-default-tip` for a
  checkout that had already followed the ref when the check started,
  `head-moved` for one that follows later. Where the spec directory fits only
  the spec root of the new commit, the check refuses the layout of the commit
  it works from. Such a move is reported even when the spec would hold at the
  new tip; running the command again settles it.
  When the command cannot read the ref, it hands on no commit and the check
  resolves the ref itself; if the ref has become readable in between and its
  settings name another `specs_root`, condition 6 can still end as
  `host-failed`, and running again settles it.

Codes: `spec-unreadable`, `status-not-proposed`, `probe-artefact-present`,
`worktree-not-head`,
`ambiguous-merge-base`, `lint-failed`, `lint-errors`, `head-moved`,
`default-ref-moved`, `git-failed`, `shallow-repository`; after the merge also
`checkout-not-default-tip`, `bindings-after-merge`, and, when where the
pull request landed is not known, `host-failed`, `not-merged`,
`merge-not-on-default`, `head-unavailable`, `merge-shape-unknown`.

### 5. Agent identities are set apart

`agent_identities` at the tip of the default branch must not be empty, and no agent
identity may be an approver (the wide comparison). Otherwise nothing tells an
agent's approve from a person's: `approval-not-verifiable`.

Codes: `config-invalid`, `approval-not-verifiable`.

### 6. The host enforces the review

The adapter reports, for the spec root (`specs/`, or `<root>/` when `specs_root` is set; the root is read at the tip of the default branch) and for `.spec-gate/`, one of `enforced`,
`not-enforced` and `unknown`. What the condition makes of the answers depends
on `review_enforcement` in `.spec-gate/config.yaml` at the tip of the default
branch (see [formats.md](formats.md), "config.yaml"):

| `review_enforcement` | Both `enforced` | A path `not-enforced` | A path `unknown`, none `not-enforced` | The host fails to answer |
|---|---|---|---|---|
| `require` (the default, also when the key is absent) | holds | `approval-not-enforced` | `approval-not-enforced` | `host-failed` |
| `report` | holds | `approval-not-enforced` | holds, with the gap `review-enforcement-unverified` | `host-failed` |

With `require` both paths must be `enforced`; `unknown` counts as not
enforced: `approval-not-enforced`. The detail of the failure names, for
each path that is not `enforced`, why: for `unknown` that the host could not
read whether a review is enforced, with a pointer to "Token and permissions"
below; for `not-enforced` that the host reports no required review. The
check fails closed in both cases.

`report` is for a repository where nobody can read whether the review is
enforced, for example a branch protected by a classic protection that the
token of the job may not read. The host answers `unknown` in a second case
that looks the same from outside: a branch with no ruleset and no classic
protection at all (the rules list is empty and the protection answers 404,
also for a token that may read everything). Such a branch holds under
`report` too, although nothing enforces a review there; `not-enforced` is
only what a readable classic protection without a required review yields. A
ruleset that requires an approving review is readable with any token that
can read the repository, so enforcing the review through a ruleset keeps
`require` working. `report` changes one cell of the table and nothing
else: a path the host answers `unknown` for no longer fails the condition.
The condition then holds, its message says that the review enforcement could
not be verified and that a merge without a review may be possible, and the
report carries the gap `review-enforcement-unverified` (see "Report"), which
names condition 6 and the paths. A report with that gap can say
`approved: true`: an allowed approver approved the commit, and whether the
host would have stopped a merge without that review was not verified. A path
the host could read and reports as `not-enforced` fails under `report` as
under `require`, also beside an `unknown` path (the detail then says that
the path with no required review fails the condition, not the unread one),
and so does a host that does not answer. No other condition reads the key, and no value of it lets the
author or an agent identity count as an approver.

The key is read at the tip of the default branch only. A spec pull request
that writes it, in either direction, changes a file under `.spec-gate/`:
condition 7 fails (`spec-changes-config`), and while the pull request is
open the level it wrote is not used. After its merge the tip holds that
level, so condition 6 and the gap then follow it; conditions 2
(`config-in-merge`) and 7 fail and the spec is not approved. Settings that
do not parse there, a value other than
`require` and `report` included, fail conditions 2 and 5 (`config-invalid`),
and condition 6 is then judged as `require`.

The adapter also reports the last change under `.spec-gate/` on the default
branch and who approved it, and the report always lists it
(`last_config_commit`). A review rule that was switched on later does not
cover an earlier merge, so the reader sees who let the current settings in.
"Unknown" (`null`) is an answer and does not fail the condition; an adapter
that fails to answer does (`host-failed`).

Codes: `host-failed`, `approval-not-enforced`.

### 7. Nothing under `.spec-gate/` changes

No path under `.spec-gate/` differs between the measuring base and the head
(see "The measuring base"). This is the lint rule `spec-changes-config`,
called as it is: the first path component is compared without regard to
case.

A settings file the pull request puts back to its text at an older base is a
change: merging the pull request would undo what the default branch decided
in between (an approver taken off the list, for one). A change the default
branch made itself does not count, before or after the pull request merged
it. The final lint of condition 4 runs the same rule from the same base, so
a change here fails condition 4 as well.

Codes: `spec-changes-config`, `ambiguous-merge-base`, `git-failed`,
`shallow-repository`; after the merge also `host-failed`, `not-merged`,
`merge-not-on-default`, `head-unavailable`, `merge-shape-unknown`.

### 8. The repository check is clean

The repository check (see "Repository check" in [lint.md](lint.md)) has no
finding. It is `checkRepository`, the function behind `spec-gate repo-check`,
called as it is over the tree of the measuring base and the tree of the head
(see "The measuring base"), both read from git, whether `base` is given
or not: a spec the default branch gained after the base the host reports,
which the head has merged and then deletes, is in the tree the walk starts
from. So a pull request that carries an approved spec and, beside it,
deletes another proposed spec, changes its id, puts it back to `draft` or
removes its `bindings.log` is not approved.

- The work tree is not asked. A spec the head deletes stays deleted when the
  file is restored in the work tree without a commit, and a spec the head
  holds is not a finding when the work tree lacks it.
- The whole tree is walked, not only the spec root: a protected `spec.md`
  anywhere counts, as for `repo-check`. The finding that looks at the spec root
  (default `specs/`) alone is `log-missing`: a proposed spec the head adds or
  changes under `<root>/<name>/` without a regular `bindings.log` beside it
  (see lint.md). `specs-root-moved` compares the root at the measuring base
  with the one at the head: a changed root with a protected spec under the old
  one in the tree of the measuring base, of the default-branch tip or of the
  head (the root is set once, see lint.md).
- The walk starts at the measuring base, not at the tip of the default
  branch: a spec merged there after the pull request forked, which the head
  has not merged, is not counted as removed.

A finding is `repo-check-findings`. The message gives the number of findings
and, for the first 20 in the order of the repository check (by path, then
code), the code and the path, the path quoted as a JSON text; the rest is
counted (`(and 3 more)`). A tree over a cap of the repository check is
`tree-too-large`: a tree that was not read in full is never passed.

This condition covers the pull requests `approve-check` runs on. A pull
request without a spec to approve deletes a spec just as well, so
`repo-check` still runs on every pull request.

Codes: `repo-check-findings`, `tree-too-large`, `ambiguous-merge-base`,
`git-failed`, `shallow-repository`; after the merge also `host-failed`,
`not-merged`, `merge-not-on-default`, `head-unavailable`,
`merge-shape-unknown`.

## After the merge

`checkApproval({ ..., merged: true })`, on the command line
`approve-check --merged`, answers another question than the open mode: is the
spec a merged pull request left on the default branch the spec that was
approved?

The open mode cannot answer it. A squash merge and a rebase merge write new
commits, so the approved head is not what the default branch holds; a merge
can be made by an actor who may bypass the review; and the default branch
moves on afterwards. The open mode refuses a head the default branch already
holds (`head-in-reference`).

Like the open mode it decides from the host's facts and from git, never from
text of the pull request. It needs three more facts of the host: whether the
pull request is merged, the commit the merge put on the target branch
(`merged` and `mergeCommit` of `HostPullRequest`), and the host's record of
the updates of the target branch (`targetRefUpdates`), from which it reads
where that branch pointed when a review was submitted. A fourth says whether
that branch was the target then: the host's record of the changes of the
target of the pull request (`targetChanges`).

The eight conditions keep their numbers and names, and `approved` is still
all of them:

| # | After the merge, the condition asks |
|---|---|
| 1 | The host reports the pull request as merged, and an approving review that counts stands on the head commit the host reports for it: by the host's record of the changes of the target of the pull request no change of the target happened at or after the review, and by the host's record of the target branch the pull request as it stood when the review was submitted already brought the spec. |
| 2 | An approver of that head commit whose approval counts is in `approvers`, is not the pull request author and is not an agent identity; the settings are read at the tip of the default branch, the pull request targeted the default branch, its merge commit is on the default branch and no range of the merge changes a path under `.spec-gate/`. |
| 3 | The digest of the spec at the tip of the default branch equals the digest at the commit of every approving review considered, which are the approvals of the head commit that count; the spec is `proposed` at each of those commits, and the state judged at the tip (`proposed`, with the digest at the tip) arrives both over the reviewed commits and over a measured step of the default branch. |
| 4 | The spec is `proposed` at the tip of the default branch, the checkout is at that commit, the spec directory of the work tree is the one it holds, the bindings at the approved head are the replay of its own log, the bindings at the tip are the ones the approved head and the default branch before the merge hold, extended by log entries only, and the final lint has no error. |
| 5 | `agent_identities` is not empty and shares no account with `approvers`. |
| 6 | The host enforces a review for the spec root (default `specs/`) and for `.spec-gate/` (with `review_enforcement: report` a path whose enforcement the host cannot read holds too, and the report names it as a gap), and reports the last change under `.spec-gate/`. |
| 7 | No path under `.spec-gate/` differs over a range of the merge. |
| 8 | The repository check has no finding over a range of the merge. |

Conditions 5 and 6 ask what they ask in the open mode.

### What is judged, and where

The tip of the default branch is the commit `defaultRef` names when the check
runs. `spec.md` and `testplan.yaml` are read from git at that commit, and
`spec`, `digest` and `commands` of the report are those of the spec as that
commit holds it (the command set still comes from its `commands_ref`, see
"Commands"). The merge commit may lie below the tip: a commit the
default branch gained after the merge is part of what is judged. So the answer
is about the default branch as it is now, and it can change when the branch
moves on.

- Condition 1 does not look at the checkout. The approval must stand on the
  head commit the host reports for the pull request; a review of the merge
  commit or of the tip is `approval-stale`. A pull request the host does not
  report as merged is `not-merged`, also when it names a merge commit: for an
  open pull request a host can name a trial merge there.
- An approval of the head commit counts for conditions 1, 2 and 3 only when
  the pull request, as the host showed it when the review was submitted,
  already brought the spec (`approved-before-base-move`,
  `approved-before-retarget`, `review-order-unknown`, see "When the approval
  was given").
- Condition 3 also asks that the pull request is the one that brought the
  spec to the state judged at the tip (`spec-not-in-merge`, see "The pull
  request that brought the spec").
- Condition 3 asks that the spec is `proposed` at the commit of every
  approving review considered (`review-not-proposed`, which names the
  commit). Condition 4 reads the status at the tip only, and the status is no
  part of the digest: without this, an approval of a pull request that added
  the spec as a draft would count once another pull request, approved by
  nobody, set the status to `proposed`. The open mode needs no such test: an
  approval counts there only on the head, where condition 4 reads the status.
- Condition 3 compares the digest at the tip with the digest at the commit of
  each approving review considered, both computed from git. A difference is
  `digest-mismatch-after-merge`, and the message names both digests and both
  commits. It covers a squash that carried other content than the approved
  head and a later commit that changed the spec. The commit of the review is
  usually not in the history of the default branch after a squash or rebase
  merge: the job must have it in the repository
  (`review-commit-unavailable` otherwise; nothing is fetched).
- Condition 4 reads the status at the tip. The lint reads the spec directory
  from the work tree and its git view from `HEAD`, so `HEAD` must be the
  commit `defaultRef` names (`checkout-not-default-tip`) and the spec
  directory of the work tree must be the one that commit holds
  (`worktree-not-head`).
- Condition 4 also checks the bindings after the merge. The final lint at
  the tip compares the tip with itself, so its `bindings-log` rule (see
  [lint.md](lint.md)) is run once more, alone, with the tip as `HEAD` and
  each of these commits as the diff base: the head commit the host reports,
  where the approving reviews stand, and the start of every measured
  first-parent step (see "The ranges of the merge"), the first parent of the
  merge commit first. From each, every `bindings.log` that commit holds for
  a spec of this id must be extended by the log at the tip, entry for entry
  with the hash chain continued, and `bindings.yaml` at the tip must be the
  replay of the entries after it over `bindings.yaml` read from git there
  (or over the propose commit, when that is an ancestor of the tip). A
  commit of the steps that holds no log for the spec is not asked: it has
  no log to extend. The head commit must hold a `bindings.log` at the path
  of the spec that parses, so that it has a propose entry; a head without
  one (no log, an empty or a cut-off one) is `bindings-after-merge`, since a
  log written on the default branch later would be anchored at whatever
  commit it names. The head's own log is held to what the open mode holds
  a log to, and `bindings.yaml` at the head commit is measured against it,
  not only the tip. The log is anchored in one of two ways. Where the
  commit the propose entry names is in the repository and is an ancestor of
  the head commit, `spec.md` at that commit must be a draft with no
  `bindings.log`, and `bindings.yaml` read from git there must be a regular
  UTF-8 file that parses and hashes to the propose entry. Where it is not
  (the log was merged by an earlier squash or rebase merge, so its propose
  commit is in no history the head has), the default branch before the pull
  request (the commit the pull request branched from: the one merge base of
  the head commit and the first parent of the merge commit, which after a
  squash or rebase merge is the reviewed base; none or several fail the
  condition) must hold a `bindings.log` for the spec with the same propose entry, and
  `bindings.yaml` there must parse and hold the last bound value of every TP
  ID that log binds; a head with no such merged state has no anchor. Then
  `bindings.yaml` and `testplan.yaml` at the head commit must be regular
  UTF-8 files that parse; every bind entry after the anchor must name a TP
  ID the running set has and keep to the kind of its row at the anchor and at
  the head (for a row of a red-first kind, never from `existing` back to
  `new`): an entry is allowed only if both kinds allow it, the anchor kinds
  being those of `testplan.yaml` at the propose commit, or at the commit the
  pull request branched from when the merged state is the anchor, and the head
  kinds those of `testplan.yaml` at the head commit, so neither a propose entry
  that names an earlier draft nor a kind changed after propose decides alone
  (after a squash merge too); and the replay of those bind entries over
  `bindings.yaml` at the anchor must equal `bindings.yaml` at the head commit as parsed bindings,
  over every TP ID (a missing, an extra and a changed one all differ). Each
  failure has its own reason. The checks of the commit, of the merged
  anchor and of the bind entries are the functions the `bindings-log` rule
  runs (see [lint.md](lint.md)). So a head whose bindings were changed without a
  log entry that passes these checks, or whose log was rewritten to name
  another commit as its anchor, is not approved, whether or not a later
  commit of the default branch puts the bindings back. A finding is
  `bindings-after-merge`; the message names the commit it was measured from
  (the head commit, the first parent, or a step below it) and the codes of
  the rule, never the content of a file. For the head against its own log it
  gives the reason, and for the bindings the TP IDs that differ (at most
  five), also never a content.
  This covers a squash that carried other bindings than the approved head,
  a log entry of the head dropped or rewritten on the way to the tip, a
  later commit that changed `bindings.yaml` without a log entry, and a pull
  request that put a merged spec back to `draft` and proposed it again. The
  rule does not run when `bindings.yaml` or `testplan.yaml` of the spec
  directory does not parse; that is `bindings-after-merge` as well. A git
  read that fails is `git-failed`. Where the pull request landed must be
  known for this; when it is not, condition 4 carries the code of the
  landing, as conditions 2, 7 and 8 do.
- The settings of conditions 2 and 5 are read at the tip, as in the open mode:
  an approver taken off the list on the default branch after the merge does
  not count, and neither does an account made an agent identity there since.

### The ranges of the merge

What the pull request changed is measured over ranges of commits that are
derived from git and from two facts of the host, the head commit of the pull
request and its merge commit (`landingOf` in `src/approve/landing.ts`), and,
for how far down the first-parent chain the merge reaches, from the host's
record of the updates of the target branch. The merge commit must be the commit
`defaultRef` names or an ancestor of it (`merge-not-on-default`; a default ref
that was not fetched since the merge gives this too).

The first range runs from the first parent of the merge commit to the merge
commit: the first parent is what the default branch held before. Whether that
range is the whole pull request depends on how it was merged, and git shows
two shapes that can be told:

| Shape | git shows | Ranges |
|---|---|---|
| `merge-commit` | the merge commit has two parents, the second is the head commit of the pull request, and that head was not in the history of the first parent | first parent to merge commit |
| `single-commit` | the merge commit has one parent, and the head commit of the pull request is not in its history: a squash merge or a rebase merge | each of the last N first-parent steps below the merge commit, N being the number of commits between the reviewed base and the head commit, or, where the host's record of the target branch says the merge pushed fewer, exactly those fewer steps; and the reviewed base to the head commit |

The reviewed base is the one merge base of the head commit with the first
parent of the merge commit. The head commit must be in the repository for it
(`head-unavailable`), and it must have exactly one merge base with that
parent (`ambiguous-merge-base` for several, `git-failed` for none).

A squash merge puts the whole pull request into its one commit. A rebase merge
replays the commits of the pull request one by one, and the host names the
last of them; the others are the commits before it on the first-parent chain.
Git does not say which of the two happened, and no comparison of the trees at
both ends does. A replay can undo a change of the default branch in one commit
that an earlier commit of the same pull request repeated: the reviewed commits
as a whole then change nothing, the last replayed commit changes nothing, and
the default branch still loses the change. A pull request whose commits copy a
change of `.spec-gate/config.yaml` from the default branch and then undo it
puts a revoked approver back that way, and one that adds and deletes a spec
the default branch gained deletes that spec.

So every step is measured on its own. A replay makes at most one commit per
commit of the pull request, so the last N first-parent steps below the merge
commit hold every replayed commit, and each of them is a range of its own.
After a squash merge of a pull request of several commits the steps before
the last are commits of the default branch itself, and what they change is
counted too: a squash that follows a commit of the default branch that
changed `.spec-gate/` or removed a proposed spec, within N - 1 commits, is not
approved, although the pull request did neither. The check cannot tell that
commit from a replayed one, and by itself git knows no more.

A rebase merge can reach commits of the default branch as well. N counts
every commit of the pull request, its merge commits included, and a replay
makes no commit for a merge commit and none for a commit that would change
nothing. A pull request that merged the default branch once (an update of the
branch) and is then replayed has one step more than replayed commits, and that
step is the commit of the default branch below them.

The host's record of the updates of that branch, which the merged mode asks for
once (`targetRefUpdates` of the adapter, see "When the approval was given"),
can say what the merge pushed (`pushedSteps` and `MERGE_PUSH_KINDS` in
`src/approve/landing.ts`). The update that says it is the one of kind
`pr_merge` or `merge_queue_merge` whose `after` is the merge commit, and there
must be exactly one such entry; its `before` must be one of the first-parent
steps below the merge commit and no deeper than the N steps of the pull
request. The steps measured are then exactly the commits between that `before`
and the merge commit: after a squash of a pull request of N commits one step,
the squashed commit alone, and after a rebase of a pull request whose merge
commits and empty commits the replay dropped, the replayed commits alone.
Nothing else is asked of the record: not the time of the entry, and no test of
what the update changed. A push that names the merge commit later (a branch
moved back below it and pushed forward again) says nothing: it is of neither
of the two kinds, and an entry of another kind is ignored: it neither counts
as the merge push nor makes two. `merge` of the report gives the number of
steps measured, and `steps_from_record` says whether they are the ones the
record named.

Where the record does not say it, the steps of the rule of git alone stay the
steps, and that is the over-refusal this leaves: no record at all (the open mode
never asks for one, and a host can report none), a record that does not reach
back to the push, no update of one of the two kinds whose `after` is the merge
commit (a later push that names it is none), several such updates naming it, an
update whose `before` is the merge commit itself, one that is no step of the
first-parent chain below it (a commit the branch only reached through a second
parent), or one deeper than the N steps. Fewer steps than N are never measured
without a record that says so.

Two more refusals keep the steps honest: a pull request of more than 50
commits is not measured, and neither is a merge commit whose first-parent
history is shorter than the steps measured (both `merge-shape-unknown`).

The trees are only compared. No merge is computed to say what the landed tree
should be: a merge started by git could run a merge driver the repository
configures and writes objects, and a merge of the head onto a replayed commit
gives the landed tree as well, so it would tell nothing.

Conditions 2, 7 and 8 use every range, and a path or a finding that several
ranges show is counted once:

- condition 7: no path under `.spec-gate/` differs over a range, by the lint
  rule `spec-changes-config` as in the open mode;
- condition 8: the repository check has no finding over a range;
- condition 2: after the merge the tip of the default branch holds the pull
  request, so the settings read there could be its own. They are trusted only
  when no range changes a path under `.spec-gate/`; otherwise the condition
  is `config-in-merge`, whoever approved. This takes the place of
  `head-in-reference`.

Every other shape is `merge-shape-unknown`, and conditions 2, 7 and 8 do not
hold:

- the head commit of the pull request is itself in the history of the merge
  commit without a merge commit of its own: the default branch was moved to
  it by fast-forward, or the branch was pushed there. The first parent of
  such a commit is a commit of the pull request, and a range from it would
  leave out what the commits before it changed;
- a merge commit whose second parent is the head while the first parent
  already held that head;
- a merge commit with two parents whose second parent is not the head, with
  more than two parents, or with none.

A change the default branch made itself lies in no range and is not counted,
with the exception named above: the commits right before a squash merge, as
many as the pull request has commits less one, and the commits right before
the replayed commits of a rebase merge, as many as the pull request has merge
commits and commits the replay dropped. The record of the target branch lifts
that exception where it names the push of the merge.

### The pull request that brought the spec

Condition 3 ties the pull request to the spec. What it guarantees is this
claim, and no more: the check after the merge approves only when

- the spec is `proposed` with the digest judged at the tip at the approved
  head commit, and is not so at the one merge base of that head with the first
  parent of the merge commit; and
- some measured first-parent step of the default branch goes from another
  state to that state.

Both parts are one question about the two ends of a range (`arrives` in
`src/approve/binding.ts`). At a commit the spec is in one of four states:

| State | The spec at the commit |
|---|---|
| `absent` | no `spec.md` that parses |
| `not-proposed` | a `spec.md` that parses with another status than `proposed` |
| `proposed-other` | `proposed`, with another digest than the tip has, or with none |
| `proposed-tip` | `proposed`, with the digest judged at the tip |

The state judged at the tip arrives over a range when the spec is
`proposed-tip` at its end and is not at its start: three of the sixteen pairs.
A range whose end is in another state never counts, whatever its start is. So
a spec that is a draft, or is not there, at both ends of a step was not
brought by it, and neither was one that arrives at a text the tip does not
hold.

The first part is asked over the reviewed commits in both shapes. For
`single-commit` the range is the one conditions 2, 7 and 8 measure as well.
For `merge-commit` the merge base of the head with the first parent is read
for this condition alone, and the ranges of conditions 2, 7 and 8 stay as
they are; no merge base is `git-failed` and several are
`ambiguous-merge-base`, for condition 3 only. The second part asks each
measured step on its own, not the two ends of all steps: a pull request that
puts an earlier text back right after another one changed it leaves both ends
equal.

When a part does not hold, the condition is `spec-not-in-merge`, and the
message says which. That refuses:

- a later pull request that only edits another file: the spec is
  `proposed-tip` at both ends of its steps and of its reviewed commits;
- a pull request merged while the default branch held the spec as a draft,
  when a later push proposes it again: the spec is a draft at both ends of the
  step;
- a merge commit whose own tree proposes the spec while the reviewed commits
  never touched it: the step arrives, the reviewed commits do not;
- a merge commit the host names where the spec is at neither end of a
  measured step, or is `proposed-tip` at both.

It approves a pull request that only proposes a draft the default branch
already held (the status is no part of the digest, and the state arrives over
it), an approved edit, and an approved pull request that puts an earlier text
back.

The claim does not say that the approver was shown the change: the states at
these commits are the same when the default branch moved under the pull
request after the approval. That is asked per approval, see "When the approval
was given".

### When the approval was given

A pull request shows its change against the target branch as that branch
stands at the moment. The states of a spec at commits do not say what a
reviewer was shown. A branch that first sets a proposed spec back to `draft`
and then restores the same text beside another change shows that other change
alone, as long as the default branch holds the proposed spec. Once the first
commit alone has reached the default branch, the same commits show what a
pull request shows that only proposes a draft the default branch held. Git
does not tell the two apart; the order of the review and the move of the
branch does.

So after the merge an approval of the head commit counts for conditions 1, 2
and 3 only when, at the moment it was submitted, the pull request as the host
then showed it already brought the spec. Let D be the commit the target
branch pointed to when the review was submitted, by the host's own record of
the updates of that branch (`targetRefUpdates` of the adapter). The spec must
not be in the state judged at the tip (`proposed-tip`) at the one merge base
of the approved head and D, which is where a pull request shows its change
from:

| D known | Merge bases of the head and D | The spec there | The approval |
|---|---|---|---|
| yes | one | not `proposed-tip` | counts; the other conditions decide |
| yes | one | `proposed-tip` | does not count: `approved-before-base-move` |
| yes | none, or several | | does not count: `git-failed`, `ambiguous-merge-base` |
| no | | | does not count: `review-order-unknown` |

D is the `after` of the newest update on record that is older than the review
(`targetAt` in `src/approve/binding.ts`). The time of the review is the time
of the account's latest approving review, the one that makes the approval
stand. D is known only when all of the following holds; everything else is
`review-order-unknown`, never a pass:

- the adapter reported the record, every entry in its type and the newest
  first. A method that throws or one entry that cannot be read leaves no
  record;
- an update older than the review is on record. A host keeps the record for a
  limited time and an adapter may stop reading at its old end, so the oldest
  entry it gives is never taken for the beginning of the branch: a review
  older than the record reaches has no known place;
- no update lies in the margin before the review: in the second of the review
  or in the 10 seconds before it (`REVIEW_ORDER_MARGIN_SECONDS`). Both times
  are compared to the second, and they come from two records of the host that
  do not agree to the second: for one and the same merge the update of the
  branch was observed a second before the merge time the host reports. An
  update stamped shortly before a review may therefore have taken effect
  after it, and the margin keeps such a difference from being read as "the
  branch moved before the review". An update 11 seconds before the review is
  before it. The margin covers an update stamped before the review only: an
  update stamped after the review, by however little, is read as after it
  (see "Known gaps" for what that leaves open);
- the record holds the update of the merge: an entry of kind `pr_merge` or
  `merge_queue_merge` whose `after` is the merge commit the host reports for
  the pull request (`mergeCommit`). A list without it does not reach the
  merge and names no commit for any review (see "The record must reach the
  merge and the review" below);
- an update newer than the review is on record. For a review submitted
  before the merge the update of the merge is one. A review submitted after
  the merge has no order until the target branch has a later update;
- the update that follows the review in time starts where the update before
  it ended, and so does every update between those two and the update of
  the merge. Otherwise the branch moved in between without an entry;
- the commit the record names is in the repository and is the commit
  `defaultRef` names or an ancestor of it. After a forced move of the branch
  it is not, and neither is the all-zero id a deleted branch leaves in the
  record.

The record must reach the merge and the review. A host writes the newest
update last, and a list it has not written to its end lacks its newest
updates with nothing in it to show that: what it holds is in order, with
none left out in between. Read as the record, such a list names the commit
before an update it lacks, and an approval given after the target branch
moved is judged against the commit before the move and counts.

Three updates of the record carry the answer. With R the review:

- E, the update of the merge: the update the host itself made to merge the
  pull request or its merge-queue group, an entry of kind `pr_merge` or
  `merge_queue_merge` whose `after` is the merge commit the host reports for
  the pull request;
- the update before R: the newest update that is older than R by more than
  the margin. D is its `after`;
- the update after R: the oldest update that is newer than R. For a review
  submitted before the merge it is E or an update older than E.

The assurance: after the merge the record names a commit for a review only
when it holds E, an update before R and an update after R, and every update
from the newest of the three down to the oldest starts where the update
before it ended. A record that lacks one of the three, or that breaks
between them, is `review-order-unknown` whatever else it holds. So a list
that lacks its newest updates never names another commit for a review than
the whole record does: cut before the merge it lacks E, cut after the merge
and before the review it holds no update after R, and cut after the review
it lacks nothing the answer is read from. A review submitted before the
merge needs no update newer than the merge, since E is newer than the
review. A review submitted after the merge counts only when the record
reaches past the review: until the target branch has a later update the
approval has no order, and from then on it is judged like any other.

Only the host's own update of the merge is E. An update of another kind
whose `after` is the merge commit is an update an account made at a time of
its choosing: a `push` or a `force_push` that puts the branch back on the
merge commit, a `branch_creation` at it. It is not the merge and does not
show that the list holds the merge, so it never stands in for E. An update
that only starts at the merge commit is not E either. Where the record
holds no E, no approval has a known order: so for a pull request for which
the host names no merge commit, as one that is not merged, and for a member
of a merge-queue group whose merge commit is the `after` of no update (see
"Known gaps"). A rebase merge of N commits is one update whose `after` is
the last replayed commit, the merge commit the host reports, and that
update is E.

The chain is compared over the updates the answer is read from and over no
other: from the newest of E and the update after R down to the oldest of E
and the update before R, and when several updates are E, from the newest of
them and down to the oldest of them, so two updates of a merge kind that
name the merge commit and are not one chain (one merge recorded twice) leave
no approval with a known order. One update missing anywhere in that
span leaves two entries whose ends do not meet, at the review or away from
it. A break above the newest of these updates or below the oldest is not
read: what is missing there is newer than every update the answer is read
from or older than all of them, and changes neither D nor what E and the
update after R show. Comparing the whole list would add no proof, and it
would leave every pull request of a repository without an approval for as
long as one old break is among the entries read.

| The record holds | R | An update after R | The chain from the newest to the oldest of E, the update after R and the update before R | D |
|---|---|---|---|---|
| E of kind `pr_merge` | before E | E at least | whole | the `after` of the update before R |
| E of kind `merge_queue_merge` | before E | E at least | whole | the `after` of the update before R |
| a `push` whose `after` is the merge commit, and no E | | | | not known: no update of the merge |
| a `force_push` whose `after` is the merge commit, and no E | | | | not known: no update of the merge |
| a `branch_creation` whose `after` is the merge commit, and no E | | | | not known: no update of the merge |
| no update whose `after` is the merge commit | | | | not known: no update of the merge |
| E | after E | one | whole | the `after` of the update before R: the merge commit, or a later commit the record holds |
| E | after E | none | | not known: no update newer than the review |
| E | in the second of an update or in the 10 seconds after it, E included | | | not known: an update in the margin |
| E | older than every update | | | not known: no update older than the review |
| E | before E | E at least | broken at R | not known: a gap |
| E | before E | E at least | broken between the update after R and E | not known: a gap |
| E | after E | one | broken at R | not known: a gap |
| E | after E | one | broken between E and the update before R | not known: a gap |
| E | before or after E | as in the rows above | broken only above the newest or below the oldest of the three | as without the break |
| E of a rebase merge of N commits: one `pr_merge` whose `after` is the last replayed commit | before or after E | as in the rows above | whole | as in the rows above |
| the update of a merge-queue group whose `after` is the merge commit of another member | | | | not known: no update of the merge |

"Not known" is `review-order-unknown`. When several reasons hold, the
message names the first of: an update in the margin, no update older than
the review, no update of the merge, no update newer than the review, a gap.
E shows that the record was written up to the merge, and the update after R
that it was written past the review. That no updates are missing between
them whose ends meet is the host's word (see "Known gaps").

D is read from the record of the branch the host reports as the target now.
That is the branch the reviewer was shown the pull request against only when
the target of the pull request did not change at or after the review. A pull
request stacked on a branch that already holds the proposed spec shows a
reviewer the rest alone. Once its target is changed to the default branch,
the same commits bring the spec, and the record of the default branch says
nothing about what the reviewer was shown. So before D is read, the check
asks the host for every change of the target of the pull request
(`targetChanges` of the adapter) and puts each one in an order with the
review, by the rule and the margin that hold for an update (`orderToReview`
in `src/approve/binding.ts`):

| The changes of the target on record | The approval |
|---|---|
| none | the table above decides |
| every one more than 10 seconds before the review | the table above decides |
| one in the second of the review or in the 10 seconds before it | does not count: `review-order-unknown` |
| one after the review | does not count: `approved-before-retarget` |
| not reported, or one entry cannot be read | does not count: `review-order-unknown` |

An approval counts only when the record proves that no change of the target
happened at or after the review; everything else is never a pass. The record
must be whole: an adapter whose host keeps none, whose request fails or that
reads an entry it cannot type throws, and an answer that is no list of
changes with a time each leaves no record. A change after the review wins
over one in the margin, and the message names the time of the newest change
after the review, the commit of the review and the reviewer. The record of
the target branch is asked for first: when the adapter reports neither, the
code is `review-order-unknown`. The time of the review is the same as above,
so an approver who approves again after the change counts.

Two more cases leave nothing to read a merge base from and keep their own
codes: a shallow repository (`shallow-repository`, or `git-failed` when git
cannot say) and an approved commit that is not in the repository
(`review-commit-unavailable`).

Conditions 1, 2 and 3 use the approvals that count, and no other:

- condition 1 holds when one of them stands on the head commit. When
  approvals stand there and none counts, the condition carries the code of
  the first approval in the order of `approvals`, and its message gives the
  reason of every one, with the commit of the review and, where they are
  known, D, the merge base and the state there. When some count and some do
  not, the message names the ones left out;
- condition 2 asks for an approver among the accounts whose approval counts.
  An allowed account whose approval does not count and another account whose
  approval counts are not one allowed approval between them;
- condition 3 compares the digest at the commits of the approvals that count.
  Only when no approval stands on the head at all does it compare the
  approvals of other commits, as before the merge.

That refuses the pull request described above when the review was submitted
while the default branch still held the proposed spec, whether the first
commit reached the default branch by a merge commit or by fast-forward and
whether the pull request was merged by a merge commit, a squash or a rebase.
It approves the same merge when the review was submitted after that commit
reached the default branch, since the pull request then showed the status go
from `draft` to `proposed`; a pull request that only proposes a draft the
default branch held; the first pull request that brings a spec; and an
approver who approves again after the move, since the latest approving
review is the one that counts.

It also refuses the stacked pull request that was approved against the branch
below it and merged into the default branch after its target was changed,
however it was merged, and approves it when the review was submitted more
than 10 seconds after the change.

The open mode asks no such question and does not ask the host for the record,
nor for the changes of the target.

### The measuring base and `base` after the merge

The measuring base of the open mode, the merge base of `HEAD` and the default
commit, is not used after the merge: `HEAD` is the default commit, so that
merge base is the tip itself and nothing would differ from it. The ranges of
the merge take its place for conditions 7 and 8.

No range starts at `base`, and none at the base commit the host reports. A
base the host reports can be older than the first parent of the merge commit:
measured from it, a settings file the merge puts back to its old text shows no
change. `base` keeps its one use, the comparison with the base the host
reports in condition 2 (`base-mismatch`, `base-not-on-default`), and the
report is the same with and without it but for `reference`.

The final lint of condition 4 is given `repo` and `defaultRef`, as in the open
mode. Its diff base is then the tip itself, so its rules that measure a change
(`spec-changes-config`, and `bindings-log` against a log merged before)
compare the tip with itself and report nothing the pull request did. What the
pull request changed under `.spec-gate/` and to other specs is measured by
conditions 7 and 8. A `bindings.log` it replaced is not: see "Known gaps".

### In a job after the merge

- Run it for the pull request the host names for the merge (the event of the
  merge or the pull request the host associates with the pushed commit),
  never for a number taken from text.
- Check out the commit `--default-ref` names, with the complete history of the
  default branch (for example `fetch-depth: 0`). A shallow repository is
  refused (`shallow-repository`, exit 1): at a shallow boundary a commit shows
  no parents, so a merge commit is not recognised, and a hidden merge base
  makes git report an older one, from which the reviewed range shows another
  change than the pull request made.
- Bring the head commit of the pull request into the repository before the
  check, with its history down to the default branch. The check never fetches.
  On GitHub that commit stays readable as `refs/pull/<number>/head` after a
  squash or rebase merge.
- `--base` is optional and nothing is measured from it.
- The token must be able to read the record of the target branch and the
  events of the pull request (see "Token and permissions"). Without either no
  approval counts (`review-order-unknown`, exit 1).
- An approval submitted after the merge counts only once the target branch
  has an update newer than that review (see "When the approval was given").
  A run before that update exits 1 (`review-order-unknown`); run the check
  again after it.
- The exit codes are those of the open mode: 0 only for `approved: true`. An
  open pull request with `--merged` exits 1 (`not-merged`).
- When the default branch moves on, the answer of an earlier run is about an
  earlier tip. Run the check again to have it for the new one.

## Report

Format `spec-gate-approve/1`. The report is deterministic: the same
repository state and the same host facts give the same report. It holds no
time, no absolute path, and nothing a host adapter threw.

| Field | Meaning |
|---|---|
| `format` | `spec-gate-approve/1` |
| `mode` | `open`, or `merged` for the check after the merge |
| `spec` | the frontmatter `id` at the commit that was judged (the head; after the merge the tip of the default branch), or `null` |
| `path` | the spec directory in the repository, `<root>/<name>` (`specs/<name>` by default) |
| `approved` | true only when every condition holds and the settings of the default branch do not say `approval: none`; with `none` always `false` (see "Approval switched off") |
| `approve_reported` | true when an approving review stands on the head (condition 1 holds) and condition 5 is `approval-not-verifiable` or condition 6 is `approval-not-enforced`: an approve was seen, an approval is not claimed. Never true together with `approved` |
| `head` | `HEAD` of the checkout: in the open mode the commit that was judged. After the merge that commit is `default_commit`, and condition 4 holds only when `head` equals it |
| `reference` | the base commit that is compared with the base the host reports: `base` when given, else `default_commit`. No condition measures from it; conditions 4, 7 and 8 measure from the one merge base of `head` and `default_commit` |
| `default_commit` | the commit `defaultRef` named when the check, or the caller as `defaultCommit`, resolved it, the one resolution the whole check works from; the settings were read there. Without `base` it equals `reference` |
| `digest` | the digest of the spec at the commit that was judged, or `null` |
| `pull_request` | `number`, `author`, `head`, `base`, `target_ref` as the host reports them, or `null` when the host failed |
| `merge` | after the merge, the merge as it was measured: `commit` (the merge commit the host reports), `first_parent`, `shape` (`merge-commit` or `single-commit`), `reviewed_base` (the merge base of the reviewed range, `null` for `merge-commit`), `commits` (how many first-parent steps were measured), `steps_from_record` (whether those steps are the ones the host's record of the target branch says the merge pushed, see "The ranges of the merge") and `ranges` (each with `from` and `to`: the steps, the last one first, then the reviewed range). `null` in the open mode, and after the merge when no range could be derived; conditions 2, 7 and 8 then say why |
| `conditions` | eight entries: `condition`, `name`, `ok`, `code`, `message` |
| `approvals` | every approval that stands, on the head or not: `login`, `commit`, `at_head`, `problem` (`null` for an approver that counts). After the merge the head is the head commit the host reports for the pull request. `problem` is about the account: an approval that does not count for the time it was given (see "When the approval was given") is listed with the `problem` of its account, and conditions 1, 2 and 3 say that it does not count |
| `last_config_commit` | `commit` and `approver` of the last change under `.spec-gate/`; `null` is unknown |
| `commands` | the commands the spec at the commit that was judged refers to, each with `name` and `argv`, sorted by name; `null` when they cannot be read (see "Commands") |
| `gaps` | the checks the approval does not make, each with a `code` and a `message`; a gap never changes `approved`. Empty unless a gap below applies (`cold-read-not-independent`, `cold-read-not-resolved`, `commands-not-resolved`, `review-enforcement-unverified`), in that order; after them `approval-disabled` when the settings of the default branch say `approval: none`: there the level makes `approved` false, and the entry says so |
| `gate_version` | the version of the spec-gate that wrote the report, read from its `package.json`; always the last field |

### Commands

`commands` shows the reader what a runner may start for the spec:

- every command a test-plan row names with `check_command_ref`;
- the command of the set that carries `{selector}`, when the set has one. It
  is what a runner starts for every row whose binding has a selector, and it
  is listed whatever the bindings say: a binding can gain a selector after the
  approval.

`spec.md` and `testplan.yaml` are read from git at the head, the set from
`.spec-gate/commands.yaml` at the `commands_ref` of that spec, through the
readers of the digest (see [digest.md](digest.md)). The set is never read at
the tip of the default branch, at the head or from the work tree: a set that
changed since `commands_ref` is not what the spec binds. Each entry has the
`name` and the `argv` list, element for element, `{selector}` left as it is
written. The entries are sorted by name, by code units. No other command of
the set is listed.

When the commands cannot be read, `commands` is `null` and `gaps` holds
`commands-not-resolved` with the reason in its message: `spec-unreadable`,
`testplan-unreadable`, `commands-ref-unresolvable`, `commands-file-missing`,
`commands-file-invalid`, `command-ref-unknown` (a row names a command the set
lacks) or `git-failed`. A set that cannot be read is never shown as an empty
list. An empty list means a set was read, no row names a command and no
command carries `{selector}`.

The field is not a condition and changes none: the list of conditions is the
same with and without it. What it shows is bound elsewhere. `commands_ref` and
the argv list of every command a row names are part of the digest (condition
3), and the final lint (condition 4) refuses a `static` row that names a
command the set lacks. A spec without such a row, in a repository without a
command set, can therefore be approved with `commands: null`.

## CLI

```
spec-gate approve-check <spec-dir> --repo <dir> --default-ref <ref> [--base <commit>]
    --github-repo <owner/name> --pr <number> [--api-url <url>] [--merged]
```

runs the check for one open pull request on GitHub and prints the report as
one JSON line on stdout. It makes one GitHub adapter (see "GitHub adapter")
and calls `checkApproval` once, with the commit `--default-ref` names as
`defaultCommit`, read once for the adapter and the check together. The code is `runApproveCheck` in
`src/approve/verb.ts`. With `--merged` it runs the check after the merge for
one merged pull request (see "After the merge" and "In a job after the
merge").

| Argument | Meaning |
|---|---|
| `<spec-dir>` | `specDir` |
| `--repo`, `--default-ref`, `--base` | the inputs of the same name; `--repo` and `--default-ref` are required |
| `--github-repo` | `repository` of the adapter: `<owner>/<name>` of the repository the pull request targets; required |
| `--pr` | the number of the pull request: digits only, 1 or more; required |
| `--api-url` | `apiUrl` of the adapter; `https://api.github.com` when left out |
| `--merged` | `merged: true`: the check after the merge. It takes no value |

### Exit codes

| Code | Meaning |
|---|---|
| 0 | a report whose `approved` is `true` |
| 1 | a report whose `approved` is not `true`; the conditions in the JSON line say why, and `gaps` does (`approval-disabled`) when the approval is switched off |
| 2 | no report: a usage error, a refusal of the check, an option the adapter refuses, a missing token or an exception. stderr says which, stdout is empty |

Only exit 0 means approved. A job that reads "the command ran" as a pass is
wrong for 1 and for 2 alike.

Exit 0 without a report exists, and a job must not read it as an approval:

- `--version` and `-V` anywhere on the command line, among the arguments of
  the verb too, print the version and exit 0. They are options of the
  program, which reads them before the verb does.
- `spec-gate help approve-check` and `spec-gate --help` print help and exit 0.

So a job must also require the JSON line with `approved: true` on stdout;
help and version print none. `--help` and `-h` among the arguments of the
verb are no help request: the verb has no help option of its own, they are
arguments it does not know, and the exit code is 2. A job that takes the spec
directory from the pull request (a changed path) passes it after `--`, so
that a value which starts with `-` is read as the directory and refused, not
as an option.

All of this holds from the verb name on. Arguments before the verb name are
handled by the program, not by the verb: an option the program does not know
there is reported on stderr with the usage, and the exit code is 1 with an
empty stdout, not 2. The report names the option and never repeats its value
(`--token=<redacted>`, in the `--name=value` form; a short option with
something attached, `-tVALUE`, is reported as `-t<redacted>`; the value of
`--name value` is not part of the report at all; an option name is kept as
given, also when it holds a line break, and its value is masked). A bare
argument there is not an option: it is reported as an unknown command and
printed as it is, unless it holds the value of `GITHUB_TOKEN`, so the token is
passed in `GITHUB_TOKEN` only, never on the command line.

A host that answers with an error or cannot be reached is not a refusal: the
conditions that needed its facts are `host-failed`, the report is printed and
the exit code is 1.

### Token

The token is read from the environment variable `GITHUB_TOKEN` and from
nowhere else. There is no option for it. Whitespace and line breaks around it
are dropped, so a token pasted with its newline works. Without the variable,
with an empty one, or with one that holds only whitespace, the verb exits 2 and
names the variable. A token that is still not usable (a space, a control
character or a non-ASCII character inside it, or more than 4096 characters) is
refused before any request, with a message that names `GITHUB_TOKEN` and never
shows the value or a part of it. Every verb that reads the token (`approve-check`,
`closure --github-repo`, `init --github-repo`, `intake github`) reads it the same
way.

The token is not printed:

- the report holds no field for it, and the adapter does not use an answer of
  the host that repeats it (see "Errors and limits");
- a refusal names the input that is wrong and never its value;
- an argument or option the verb does not know is refused without being
  repeated on stderr, so a token passed as `--token=...` by mistake after the
  verb name is not printed either. Before the verb name the program handles
  the argument and repeats it on stderr (see "Exit codes"): a token put
  there by mistake is printed, unless it is the value of `GITHUB_TOKEN`
  ([commands.md](commands.md#no-output-shows-the-token));
- before anything is written, both outputs and the report behind them are
  searched for the token, as it is, as a JSON text holds it, and with control
  characters and format marks read as `?` in both: the token that is sent, with
  the whitespace around it dropped. An output that holds it is withheld as a
  whole and the verb exits 2;
- no `git` process of spec-gate gets `GITHUB_TOKEN` in its environment, on
  any path that starts git (the reads of the lint and the digest, and the
  fetch of intake). A credential helper or a hook that git starts cannot read
  the token from there. spec-gate passes the token to git nowhere: a helper
  that takes its password from `GITHUB_TOKEN` is not given it, and the two
  git calls of `intake` that talk to a remote (`ls-remote` and `fetch`) then
  go without it. Every other variable of the environment, such as `GH_TOKEN`,
  is passed on unchanged, apart from the `GIT_*` variables and the `PATH`
  entries the runner already removes.

The permissions the token needs are listed under "Token and permissions".

### In a pull request job

- Check out the head commit of the pull request, not a merge of it. A pull
  request job of GitHub Actions checks out a merge of the head with the
  target branch unless it is told the head commit; at such a merge condition 1
  is `head-mismatch` and the exit code is 1.
- Fetch the default branch with its history before the check. The check
  never fetches: it needs the commit `--default-ref` names (for example
  `refs/remotes/origin/main`) and the merge base of that commit and the head.
- The checkout must hold the complete history of the head and of the default
  branch (for example `fetch-depth: 0`). A shallow repository is refused:
  conditions 2, 4, 7 and 8 are `shallow-repository` and the exit code is 1. A
  shallow boundary can hide the true merge base, so that git reports an older
  one and the conditions that measure from it see less than the merge changes.
  When `HEAD` and the default ref share no history the checkout can see (a
  clone of depth 1, for one), the check refuses before that test, as for git
  inputs that do not resolve: exit 2, no report and no word about a shallow
  repository. The remedy is the same full-history checkout.
- `--base` is optional. When given, it must lie on the default ref and be
  the base commit the host reports for the pull request (`base-mismatch`
  otherwise). Nothing is measured from it: the report is the same with and
  without it, but for `reference` and condition 2.
- When the report says `ambiguous-merge-base`, merge the tip of the default
  branch into the pull request branch (or rebase onto it) and run the check
  on the new head.
- For a host other than github.com, give its API root as `--api-url`.
- Whether the pull request can change the job that runs the check is a
  property of the host setup, outside this command.

## What the check can and cannot say

It can say: an identity on the approver list, other than the pull request
author and other than every configured agent identity, approved exactly this
commit, on a host that enforces that review, for a spec whose normative layer
is the one at that commit, with settings the pull request did not write.
With `review_enforcement: report` and the gap `review-enforcement-unverified`
in the report, the part about the host is not said: the check could not read
whether the host enforces the review. With `approval: none` it says none of
this: `approved` is `false`, and the conditions only show what the check
would have found.

It cannot say that a person approved. The host condition for a real approval
is outside this package: the agent works under an identity of its own that
has no right to approve (a bot account), and the host enforces the review for
the spec root (default `specs/`) and `.spec-gate/`. An agent that holds the token of an identity on
the approver list is not detected.

## What a host adapter must guarantee

`HostAdapter` (`src/host/types.ts`) has seven methods. An adapter must:

- take every value from the host's own event or API, never from text of the
  pull request (title, body, comments, commit messages, labels);
- report commits as full commit ids, the target as `refs/heads/<branch>`, and
  times as ISO 8601 with a zone;
- report `merged: true` only when the host itself says the pull request was
  merged, and then `mergeCommit` as the commit the merge put on the target
  branch (the merge commit, the one commit of a squash merge, the last commit
  of a rebase merge). For a pull request that is not merged `mergeCommit` is
  `null`: a trial merge the host computed for an open pull request is never
  reported;
- return every submitted review, all pages, with the state each has now (a
  dismissed approval is `DISMISSED`), and leave out a review that was never
  submitted;
- report `enforced` for a path only when the host refuses to merge a change
  there without an approving review (a branch protection or ruleset that
  requires it); a code-owners file that nothing enforces is `not-enforced`,
  and what it cannot determine is `unknown`;
- return the updates of the target branch (`targetRefUpdates`) from the host's
  own record of them, each with the commit the branch pointed to before, the
  commit it pointed to after (the all-zero id where the branch did not
  exist), the time the host recorded and the kind of update (`pr_merge` and
  `merge_queue_merge` only for an update the host itself made to merge a pull
  request or a merge-queue group, never for a push): the newest first, and from the first entry on every update the host recorded, none
  left out. The list may end before the host's record does (a host keeps the
  record for a limited time, and an adapter may stop reading at its old end),
  so its last entry need not be the first update the branch ever had, nor the
  oldest one the host has. A commit date is no such record, and neither is
  anything a pull request says. An adapter whose request fails, or that reads
  an entry it cannot type, throws: a list with a hole in it, or one that
  lacks its newest entries, would name another commit for a time. What an
  adapter cannot see is a list its host has not written to its end. The
  check does not take that on trust: it reads the record for a review only
  when it holds the update of the merge, an entry of kind `pr_merge` or
  `merge_queue_merge` whose `after` is `mergeCommit`, and an update newer
  than the review (see "When the approval was given"). The check asks for
  the record after the merge only;
- return every change of the branch the pull request targets
  (`targetChanges`) from the host's own record of the pull request, each with
  the time the host recorded: every change the host recorded, all pages, none
  left out, in any order. The record is the event the host itself wrote when
  the target was changed, by an account or by the host; the target the host
  reports now is no such record, and neither is anything a pull request
  says. An empty list says that the host keeps the record and that it holds
  no change. An adapter throws when it cannot say so: its host keeps no such
  record, its request fails, the list is longer than it reads, it reads an
  entry it cannot type, or the record does not reach the merge of the pull
  request. It never returns a shortened list, and never an
  empty one in place of an answer it does not have: a list that lacks one
  change makes an approval count that was given before it. The check asks
  for the list in the merged mode only, so the record must be one the host
  has written up to the merge: an adapter whose host marks the merge in that
  record throws when the mark is missing;
- throw when it cannot answer, instead of guessing, and end every call in
  bounded time: the check waits for each answer;
- keep secrets out of what it returns. What it throws is discarded.

`ciRunStatus(commit, run)` is part of the interface for the evidence checks;
the approval check does not call it. `run` is the host's own name of a CI run:
its id, or its address on the host. It answers `{ status, conclusion }`:
`status` is `verified`, `unverified` or `unknown`, and `verified` means only
that such a run exists in this repository, has completed and ran at `commit`.
`conclusion` is how the whole run ended as the host names it (a string, or
`null` unless the status is `verified` and the host names one); the caller
judges whether it fits what an evidence file claims. It does not say which
workflow ran, or that a given evidence file came out of it.

## GitHub adapter

`createGitHubHost` in `src/host/github.ts` is a `HostAdapter` for one pull
request of one repository, over the GitHub REST API. `spec-gate approve-check`
makes one per run (see "CLI").

```ts
import { createGitHubHost } from "./src/host/index.js";

const host = createGitHubHost({
  repository: "acme/widgets",
  pullRequest: 7,
  token,
});
```

| Option | Meaning |
|---|---|
| `repository` | `<owner>/<name>`, the repository the pull request targets: letters, digits, `-` and `_`, and `.` in the name |
| `pullRequest` | the number of the pull request, a positive integer |
| `token` | a token that may read the repository: printable ASCII without a space, 1 to 4096 characters. The verbs read it from `GITHUB_TOKEN`, and a refusal names that variable |
| `timeoutMs` | the time one request may take, headers and body together, in milliseconds from 1 to 3600000; 10000 when left out. A value that is not a whole number in that range, `null` included, is refused. The verbs set it from `SPEC_GATE_GITHUB_TIMEOUT` |
| `apiUrl` | the API root, `https://api.github.com` when left out. It must be `https:`; `http:` is accepted only for the loopback hosts `127.0.0.1`, `[::1]` and `localhost`. It carries no credentials, query or fragment. A value that is not a text, `null` included, is refused and not read as left out |
| `specsRoot` | the spec root the review is asked about, `specs` when left out: a valid `specs_root` (see [formats.md](formats.md), "config.yaml"). `reviewEnforcement(path)` answers for `<specsRoot>/` and `.spec-gate/` only; `approve-check` sets it from the settings at the one default commit it hands to the check |
| `fetch` | a replacement for the global `fetch`: a seam for tests |

An option that does not fit is refused when the adapter is made, before
anything is sent, and the refusal does not repeat the value.

One adapter is one view of the host. It asks for the pull request and for the
enforcement once and keeps the answer, a failure too, so the branch whose
enforcement it reports is the branch it reports as the target. Reviews, the
last change under `.spec-gate/`, CI runs, the record of the target branch and
the changes of the target are asked for on every call. Make a new adapter for
a new check.

### Requests

Every request is a `GET` with `Accept: application/vnd.github+json` and an
`X-GitHub-Api-Version` header that pins one version of the API
(`GITHUB_API_VERSION` in `src/host/github.ts`, the version the mapping below
was checked against). The paths are below `/repos/{owner}/{repo}`; `{branch}`
is `base.ref` of the pull request.

| Method | Requests | Described in the GitHub REST documentation under |
|---|---|---|
| `pullRequest()` | `/pulls/{number}` | "Get a pull request" |
| `reviews()` | `/pulls/{number}/reviews`, every page | "List reviews for a pull request" |
| `reviewEnforcement(path)` | `/rules/branches/{branch}`, every page; then `/branches/{branch}/protection` | "Get rules for a branch", "Get branch protection" |
| `lastConfigCommit()` | `/commits?sha={branch}&path=.spec-gate&per_page=1`; `/commits/{sha}/pulls`, every page; `/pulls/{n}/reviews`, every page | "List commits", "List pull requests associated with a commit" |
| `ciRunStatus(commit, run)` | `/actions/runs/{id}` | "Get a workflow run" |
| `targetRefUpdates()` | `/activity?ref=refs/heads/{branch}`, page after page by its cursor, up to the cap | "List repository activities" |
| `targetChanges()` | `/issues/{number}/events`, every page | "List issue events", "Issue event types" |

The pull request: `author` is `user.login`, `head` is `head.sha`, `base` is
`base.sha` and `targetRef` is `refs/heads/` followed by `base.ref`. `merged`
is the boolean `merged`, and an answer without it throws. `mergeCommit` is
`merge_commit_sha` for a merged pull request, where it must be a full commit
id, and `null` for every other one: for an open pull request that field holds
the trial merge GitHub computed, which is on no branch, and it is not read.
`merged_at` and `state` of the pull request are not read: a closed pull
request is not a merged one.
`base.repo.full_name` must name the repository the adapter was made for (the
case of the ASCII letters aside) and `number` must be the number asked for;
otherwise the method throws. The head may lie in a fork. The title, the body,
the labels and the branch name of the head are not read.

A review: `login` is `user.login`, `state` is `state`, `commit` is `commit_id`
and `submittedAt` is `submitted_at`. A `PENDING` entry was never submitted and
is left out. Any other state outside `APPROVED`, `CHANGES_REQUESTED`,
`COMMENTED` and `DISMISSED` throws, and so does an entry without a login, a
full commit id or a time with a zone: a review that cannot be read is never
dropped, because the reviews that remain would then tell another story. That
holds for a review whose commit the host no longer has (`commit_id` is `null`)
and for a review without a user as well: such a pull request stays
`host-failed`.

An update of the target branch is an entry of the list of activities of the
repository for the ref `refs/heads/{branch}`, in the order the host gives,
which is the newest first: `before` is `before`, `after` is `after`, `at` is
`timestamp` and `kind` is `activity_type`, one of `push`, `force_push`,
`branch_creation`, `branch_deletion`, `pr_merge` and `merge_queue_merge`. An
entry throws when its `ref` is not the ref that was asked for, when `before`
or `after` is no full commit id (the all-zero id of a created or deleted
branch is one), when `timestamp` is no time with a zone, and when
`activity_type` is another one. An entry that cannot be read is never dropped,
because the entries that remain would name another commit for a time. The
`actor` is not read. The adapter does not sort the list and does not compare
its entries with each other; the approval check refuses a list that is not
the newest first.

A change of the target is an entry of the list of events of the issue that
has the number of the pull request (on GitHub a pull request is an issue of
the same number), whose `event` is `base_ref_changed` (an account changed the
base branch) or `automatic_base_change_succeeded` (GitHub changed it itself,
as after the branch below a stacked pull request was merged and deleted).
These are the two kinds "Issue event types" documents for a base branch that
changed; `at` is `created_at`. The kind is compared as it is written. Every
entry of the list must be an object with a text as `event` and a time with a
zone as `created_at`, whatever its kind, and the method throws for one that
is not: an entry that cannot be read is never dropped, because it could be
the change that follows a review. Nothing else of an event is read: not the
`actor`, not a label, a title or a commit. The event names neither the old
nor the new target, so the adapter reports that the target changed and when,
not from which branch to which. The list of events is read and not the
timeline of the issue: per "Issue event types" the timeline does not carry
the change GitHub makes itself.

The list must reach the merge. GitHub writes an event of the kind `merged`
when it merges a pull request, and the method throws for a list in which no
entry has exactly that kind (`the events do not reach the merge`), after
every page was read: an empty list, the list of a pull request that is not
merged, and a list the host has not written to its end are no record,
because a change of the target could be among what such a list lacks (for a
pull request that is not merged, `--merged` therefore reports
`review-order-unknown` on condition 3 beside `not-merged`). A list
that holds the event is taken as the record; where the event stands in the
list is not read, and its time is compared with nothing.

### Pages

A list is asked for 100 entries at a time. Per "Using pagination in the REST
API", a response whose list goes on carries a `Link` header with a
`rel="next"` entry. The adapter reads a further page when that entry is there
or when the page is full, so a full page whose header is missing is not taken
for the end. The next link must stay on the origin of the API root, name the
same list (under `/repos/{owner}/{repo}` or, as GitHub writes it,
`/repositories/{id}`) and name the page that follows; a link that does not is
an error, as is a header that cannot be read. The page itself is then
requested at the adapter's own path: the token is never sent to an address
taken from a header. At most 30 pages of one list are read; a longer list is
an error, never a shortened list, with the one exception below.

The record of the target branch is paged by cursor, not by page number
("List repository activities"): its next link carries the cursor of the page
that follows in `after`. That link is checked like every next link (the
origin, the same list), and the cursor is the only thing taken from it, in
the form of a cursor alone: letters, digits, `-`, `_` and `=`. A link with no
cursor, with two, or with one of another form is an error. The next page is
asked for at the adapter's own path with that cursor.

This list may end before the host's record does. The cap of 30 pages holds
for it too, and at the cap the adapter hands on the pages it read instead of
an error. Without a cursor no further page can be asked for, so a full page
without a next link ends the list as well, whether or not the host has more.
Both cut the record at its old end only: the entries are the newest ones, in
order and with none left out, and the approval check never takes the oldest
entry it gets for the beginning of the branch. A review older than every
entry that was read is `review-order-unknown`, and a review the entries reach
is judged as with the whole record, as long as the entries also hold the
update of the merge. A request that fails, on whichever page,
and a next link that fails its checks are still errors.

The newest end is not the adapter's to judge. A list the host has not
written to its end is in order and whole as far as it goes, and nothing in
it shows what it lacks, so the adapter hands on the list as the host gave
it. The approval check takes it for the record of a review only when it
holds the update of the merge, an entry of the kind `pr_merge` or
`merge_queue_merge` whose `after` is the `merge_commit_sha` of the pull
request, and an update newer than the review. Without the first every
approval is `review-order-unknown`, and without the second every approval
submitted after the merge is (see "When the approval was given").

The events of the pull request are read to their end or not at all. They are
paged by page number like the reviews, and past 30 pages the method throws:
a list cut at either end could lack the change that follows a review. A list
that was read to its end and holds no `merged` event throws as well. After
the merge no approval of such a pull request counts (`review-order-unknown`).

### Enforcement

`enforced` needs positive evidence that every pull request into the target
branch needs at least one approving review. Two sources can give it:

- a ruleset: `/rules/branches/{branch}` lists a rule of type `pull_request`
  whose `parameters.required_approving_review_count` is 1 or more. Per "Get
  rules for a branch" the list holds the active rules that apply to the
  branch, from the repository and from the organization, and leaves out the
  rules of rulesets in `evaluate` or `disabled` mode;
- a classic branch protection: `/branches/{branch}/protection` answers with
  `required_pull_request_reviews.required_approving_review_count` of 1 or
  more.

The ruleset is asked first, and the classic protection only when the ruleset
does not prove the review.

| Rulesets | Classic protection | Answer |
|---|---|---|
| require an approving review | not asked | `enforced` |
| no such rule, or not readable | requires an approving review | `enforced` |
| readable, no such rule | readable, no such requirement | `not-enforced` |
| anything else | | `unknown` |

A source is not readable when it answers 403 or 404. "Get branch protection"
documents 404 without saying whether the branch has no protection or the
token may not see it, and "Troubleshooting the REST API" names 404 as the
answer to a request that may not see a private resource. So the adapter does
not tell the two apart: a branch without a classic protection and without a
ruleset that requires the review is reported as `unknown`, not as
`not-enforced`. Both fail condition 6 under `review_enforcement: require`,
the default; under `report` only `not-enforced` does (see condition 6).

A required code-owner review (`require_code_owner_review` in a ruleset,
`require_code_owner_reviews` in a classic protection) with a review count of
0 is not evidence: the adapter does not read a code-owners file and cannot
say which paths it covers. Who may bypass a rule (the bypass list of a
ruleset, `enforce_admins` and the bypass allowances of a classic protection)
is not read either; see "Admin bypass" under "Known gaps". Any actor on such
a list (a role, a team, an app, not only an administrator) can merge without
the review while the adapter reports `enforced`.

Rulesets and branch protections hold for a branch, not for a path, so the
answer is the same for `specs/` and `.spec-gate/` (for `<root>/` and
`.spec-gate/` when the adapter is made with `specsRoot`).

`readBranchReviewEnforcement` in `src/host/github.ts` reads the same two
sources by the same table for a branch the caller names, without a pull
request. It is not a method of the adapter and no condition calls it;
`spec-gate init` uses it for its proposal (see [init.md](init.md)). It sends
no request the adapter does not send.

### Last change under `.spec-gate/`

`commit` is the first entry of the commits of the target branch that touch
the path `.spec-gate`, or `null` when there is none. The adapter asks for
that path as it is written here: a change under a directory spelled in
another case, such as `.Spec-Gate`, is not seen here (the lint rule of
condition 7 does see it).

`approver` is looked up through the pull requests the host associates with
that commit. Exactly one of them must be merged, into the target branch of
this repository, with that commit as its `merge_commit_sha`. An approval of
that pull request counts only when it is tied to what was merged: it was
submitted on the head commit of the merged pull request (`head.sha`) and not
after the merge (`merged_at`). The approver is then the account whose
approval stood at the merge and was submitted last, by the rule of condition
1 (on a tie, the first account in order). So none of these names an approver:

- (a) an approval of an earlier commit, when more was pushed before the
  merge;
- (b) a later approval of an older commit, whoever gave it;
- (c) an approval submitted after the merge. A review after the merge does
  not take an earlier approval away either.

In every other case `approver` is `null`: a change that was pushed without a
pull request; usually a pull request merged with a merge commit, since the
commit that changed the files is then a commit of the merged branch and not
the merge commit; a merged pull request whose head commit or merge time the
host does not give in a readable form; and reviews of that pull request that
cannot be read as reviews (an entry without a user, without a commit or with
an unknown state, or more pages than the cap). `null` is "unknown" and does
not fail condition 6, so one unreadable review on an old pull request does
not fail the fact for every pull request of the repository. A request that
fails (a status other than 200, a time limit, a body over the cap or a body
that is not a JSON list) still throws.

### CI runs

`run` is a run id (digits) or the address
`https://github.com/{owner}/{repo}/actions/runs/{id}` of a run of the same
repository; anything else is `unverified` and nothing is asked. The address
is read only when the API root is `https://api.github.com`: on another root
the id in it would name another run than the one the address shows, so the
answer is `unverified` and nothing is asked. So is a `commit` that is not a
full commit id. Then `verified` needs all of: the run
exists (404 is `unverified`), its `repository.full_name` is this repository,
its `head_sha` is `commit` and its `status` is `completed`. The answer then
carries the run's `conclusion` (`null` when the run names none or not a
string). The remaining gaps: any workflow of the repository counts, whatever
started it; the conclusion is that of the whole run, so another failing job of
the run makes an envelope that claims a pass `unverified` (and a job that
failed does not show in a run that ended `success`); a re-run of the run
changes what is read, because the host answers with the run as it stands
now; and a run address on another host than `github.com` is never verified.
This adapter never answers `unknown`.

### Errors and limits

The adapter throws instead of guessing, and the approval check turns that
into `host-failed` (for the record of the target branch and for the changes
of the target, into `review-order-unknown`):

- any status other than 200, except the ones named above (403 and 404 for a
  source of the enforcement, 404 for a CI run);
- a redirect. Redirects are not followed, so the token does not travel to
  another address;
- a rate limit: 403 or 429 with `x-ratelimit-remaining: 0` or a `retry-after`
  header ("Rate limits for the REST API"). The error says `rate limited`, and
  the request is not repeated. With one of these headers a rate limit is
  never read as a missing permission. A secondary rate limit that carries
  neither is known only by the text of its message, which the adapter does
  not read: on a source of the enforcement it counts as not readable, which
  fails condition 6 as well;
- a request that takes longer than 10 seconds, headers and body together. The
  limit is set with the environment variable `SPEC_GATE_GITHUB_TIMEOUT`, in
  whole seconds from 1 to 3600 in plain decimal digits, by the rule of
  `SPEC_GATE_GIT_TIMEOUT`: unset means 10 seconds, a value that is set but
  empty or out of range is refused (exit 2, the message names the variable
  and not the value). The error of a request that ran out of time names the
  variable: `github: GET <path> failed (timed out; the limit is set with
  SPEC_GATE_GITHUB_TIMEOUT)`. `approve-check` and `closure` show only
  `host-failed` for a failed request, not this message (a slow host is one
  possible cause; the variable raises the limit), and `init` and `intake
  github` print it. The built-in `fetch` of Node has timers of its own that
  `SPEC_GATE_GITHUB_TIMEOUT` neither lowers nor raises: a connect limit
  (10 seconds observed on Node 26.15), a limit for the response headers and a
  limit for a body that stops coming (both 300 seconds, the defaults of the
  `fetch` Node ships). They are values of the Node in use, with no promise for
  every Node version. A request that ends in one of them fails with `failed
  (timed out in the HTTP client of Node itself; SPEC_GATE_GITHUB_TIMEOUT does not
  raise this limit)`, or `answered 200 (...)` with the same phrase for a body.
  A request is not repeated;
- a body over 4 MiB, a body that is not UTF-8 or not JSON, and a field that
  is missing or of another type;
- a body that holds the token in any text or key.

The message of a failed request holds the method, the path the adapter built,
the status and one fixed phrase, for example `github: GET
/repos/acme/widgets/pulls/7 answered 403 (rate limited)`. It never holds the
token, a response body or a header, and the error carries no cause. The path
can hold the name of the target branch and a commit id as the host reported
them, both only after their form was checked; nothing else of a response
reaches a message.

### Token and permissions

The token is sent as `Authorization: Bearer` and nowhere else, only to the
API root, and only over TLS or to a loopback host. The adapter object does not
hold it.

Reading needs these repository permissions ("Permissions required for
fine-grained personal access tokens"; in a workflow the keys of
`permissions:`):

| Permission | For |
|---|---|
| Pull requests: read (`pull-requests: read`) | the pull request, its reviews, the pull requests of a commit, and after the merge the events of the pull request |
| Contents: read (`contents: read`) | the commits of the target branch, and after the merge the record of its updates |
| Actions: read (`actions: read`) | CI runs |
| Metadata: read (every token has it) | the rules of rulesets |
| Administration: read | the classic branch protection |

The token of a workflow run cannot be given the administration permission.
With such a token the classic protection is not readable, and a repository
that enforces the review through a classic protection alone gets `unknown`.
A branch without any classic protection gets `unknown` the same way,
because the host answers both cases alike.
A ruleset is readable with every token that can read the repository.
With a workflow token, enforce the review through a ruleset: classic
protection alone reads as `unknown` and the check fails closed.

Where that is not possible, `review_enforcement: report` in
`.spec-gate/config.yaml` on the default branch lets condition 6 hold for a
path that reads as `unknown` and names the gap
`review-enforcement-unverified` in the report (see condition 6). It is a
statement of the repository that the enforcement cannot be read, made by a
person in a pull request of its own; it gives the token no permission and
proves nothing about the branch. `spec-gate init --github-repo <owner>/<name>
--branch <name>` asks the host the same question for a branch and proposes a
level in its report, without writing the settings (see [init.md](init.md)).

The list of activities stands under the same permission as the commits in
"Permissions required for fine-grained personal access tokens". A token that
may not read it gets an error, and after the merge no approval counts then
(`review-order-unknown`).

The list of events of a pull request stands under "Pull requests: read" or
"Issues: read" in "Permissions required for fine-grained personal access
tokens": either one is enough there, so the permission the adapter needs for
the pull request covers it. That is what GitHub documents, not a measurement
with such a token: the one thing measured is the scope the endpoint names as
accepted for a classic token, `repo`. A token that may not read the list
gets an error, and after the merge no approval counts then
(`review-order-unknown`).

## Known gaps

Named here instead of closed:

- The cold read proves freshness, not a reading. Condition 4 (through the
  `coldread` lint rule) checks that `review/coldread.md` exists and names the
  digest of the normative layer at the commit that is judged; nothing checks
  that anyone read the spec, or that what the file says is true.
- `cold-read-not-independent` (in `gaps` when the cold read at the commit that
  is judged says `independent: false`): the cold reader worked with the
  author's context, or its blind read took in a file closed to it. The check
  read the file from git at that commit; it does not make the approval fail. A cold read that is missing or does not parse
  fails condition 4 and adds no gap; a stale one that says `independent: false`
  still adds `cold-read-not-independent`.
- `cold-read-not-resolved` (in `gaps` when the final lint of the full profile
  found nothing against `review/coldread.md` but the file cannot be read or
  parsed from git at that exact path at the commit that is judged: absent
  there, a failed git read, not UTF-8, or not parsable). The lint reads the
  work tree through the file system, which on a volume that folds case finds
  `review/COLDREAD.md` for `review/coldread.md`, so its independence is not
  known. The approval does not fail on it. A light spec needs no cold read
  and gets no such gap.
- Admin bypass and every other bypass actor: who may bypass a ruleset or a
  branch protection is not read. That is the bypass list of a ruleset, and
  `enforce_admins` and the bypass allowances of a classic protection. Any
  actor on such a list (an administrator, a role, a team, an app) can merge
  without the review the adapter reports as enforced.
- `commands-not-resolved` (in `gaps` when `commands` is `null`): the commands
  of the spec could not be read at its `commands_ref`, so the report shows
  none. No condition depends on it.
- `review-enforcement-unverified` (in `gaps` when the settings of the default
  branch say `review_enforcement: report` and the host could not read whether
  a review is enforced for a review path): condition 6 holds without the
  evidence it asks for under `require`. The approval then says that an
  allowed approver approved the commit, not that the host would have refused
  a merge without that review. Whoever reads `approved: true` reads `gaps`
  beside it.
- `approval-disabled` (in `gaps` when the settings of the default branch say
  `approval: none`): the repository switched the approval off, so no report
  says `approved: true` there, whatever the conditions say. Nothing else
  stops a step that does not ask this check: `export` and `closure` run
  without an approval and only say `not approved (approval: none)` in their
  output.
- Squash merges: what lands on the default branch can differ from the head
  that was approved. The open mode judges the head of the pull request and
  says nothing about what was merged; the check after the merge compares the
  digest at the tip of the default branch with the digest at the commit of the
  approving review (see "After the merge"). A job that runs only the open mode
  leaves this open.
- Merges whose shape git cannot tell: after a fast-forward of the default
  branch to the head of the pull request, or a push of the branch, and for a
  merge commit that is not a merge of that head into the default branch, the
  check after the merge reports `merge-shape-unknown` and never approves.
  There is no setting that makes it pick a range for such a merge. The same
  holds for a pull request of more than 50 commits merged into one commit or
  replayed.
- A squash merge is measured like a rebase merge wherever the host's record of
  the target branch does not name the push of the merge: git does not tell the
  two apart, so for a pull request of N commits the N - 1 commits of the default
  branch before a squashed commit are measured as if the pull request had made
  them. When one of them changed `.spec-gate/` or removed a proposed spec, the
  check after the merge does not approve that pull request. The same holds for a
  rebase merge of a pull request that holds merge commits or commits the replay
  drops: N counts them, the replay makes no commit for them, and as many commits
  of the default branch below the replayed ones are measured. The record lifts
  both where it says what the merge pushed: one update of kind `pr_merge` or
  `merge_queue_merge` whose `after` is the merge commit, with a `before` that is
  a step of its first-parent chain within the N steps (see "The ranges of the
  merge"). It says nothing where the record does not reach back to the push,
  where several updates of those kinds name that commit, where a later re-push
  of the merge commit is all the record holds, where the commit it names is no
  step of that chain or lies deeper than the N steps, and where the host reports
  no record at all: there the check measures the N steps and leaves a pull
  request unapproved that the measure of the record would have cleared.
- Bindings after the merge: condition 4 measures the log at the tip from the
  approved head and from the start of every measured first-parent step, not
  from a commit of the default branch after the merge commit. An entry that
  a later pull request appended there and a still later commit rewrote (with
  a recomputed hash chain and bindings that match it) is not noticed, as
  long as the log the approved head holds is still extended and the bindings
  at the tip are the replay of the entries after it. The removal of a log is
  noticed in both modes, by condition 8. The head's own log is held to what
  the open mode holds it to and to no more: a bind entry written by hand
  with a valid hash chain, a TP ID the anchor has and a status its row's
  kind allows is the same as one `spec-gate bind` wrote, as it is in the
  open mode.
- Which pull request, in the open mode: an approval of a commit counts for
  every spec in the tree of that commit, whether the pull request changed
  that spec or not. The check after the merge asks that the pull request
  brought the spec to the state judged at the tip (`spec-not-in-merge`); the
  open mode does not.
- When an approval was given, in the open mode: the check after the merge
  asks, per approval, where the target branch pointed when the review was
  submitted (`approved-before-base-move`, `review-order-unknown`, see "When
  the approval was given"). The open mode does not: there an approval of the
  head commit counts whatever the pull request showed when it was given. A
  job that runs only the open mode leaves this open.
- The order of a review and an update is the host's word: the two times come
  from two records of the host, and the check allows for a difference between
  them in one direction only, an update stamped up to 10 seconds before a
  review. An update the host records 11 seconds or more before a review is
  read as before it. A merge was observed whose update is recorded one second
  before the merge time the host reports for the pull request; how far the
  two records can differ, and in which direction, is not measured beyond
  that.
- The margin reaches back only. An update the host stamps after a review is
  read as after it, with no allowance. When such an update took effect before
  the reviewer loaded the diff, the review is judged against the commit the
  branch pointed to before it, and the approval can count although the pull
  request no longer showed the spec. That needs a difference between the two
  records opposite to the one observed, and longer than the time from loading
  the diff to submitting the review. No margin is taken on that side: it
  would leave every approval submitted in the 10 seconds before an update
  without an order, the merge of the pull request included, as when a pull
  request is approved and merged at once or merged automatically.
- The price of the margin: an approval submitted within 10 seconds after an
  update of the target branch does not count. The check after the merge is
  the one that says so, and approving again helps after a squash or rebase
  merge only, and there only once the target branch has an update newer than
  the new review. After a merge by a merge commit a review submitted after
  the merge does not count (see below), and the pull request stays not
  approved.
- The time of a review is the time it was submitted, not the time the
  reviewer loaded the diff. A review that was started before the target
  branch moved and submitted after it counts, although the reviewer may have
  read the pull request as it was shown before the move. The host records no
  time for what a reviewer was shown.
- The record of the target branch is finite. How long a host keeps it is not
  measured, and the adapter reads its newest 30 pages of 100 updates; a
  review older than the entries that were read does not count. Whether the
  host sends a next link with a full last page is not measured either: if it
  does not, the list ends there, and a review older than that page does not
  count. An approval submitted after the merge also stops counting once the
  update of the merge is older than the entries that were read. A host that
  keeps no record of the updates of a branch has an
  adapter that can only throw, and no pull request is approved there after
  the merge.
- A review submitted after the merge waits for the next update of the target
  branch. The record names a commit for it only when it holds an update newer
  than the review, which shows that the list was written past the review.
  Until the target branch moves again such an approval does not count
  (`review-order-unknown`), however long that takes, and the check must be
  run again after that update. On a branch that gets no further update it
  never counts.
- The chain of the record shows a missing update only where two ends do not
  meet. The check compares every update with the one before it from the
  update of the merge to the updates around the review, so one missing
  update there is noticed wherever it is missing. Updates that are missing
  together and whose ends meet, as when the branch moved away and came back
  to the same commit, leave a chain that is whole, and nothing in the list
  shows them: that the list holds every update between its first entry and
  its last is the host's word and the guarantee of the adapter. Above the
  newest and below the oldest of the updates the answer is read from, no
  entry is compared.
- The kind of an update is the host's word. The check takes an update for
  the update of the merge only when the host records it as `pr_merge` or
  `merge_queue_merge`, and relies on the host to give those kinds to its own
  merges alone. A host that records the merge of a pull request under
  another kind has no update of the merge on record, and no approval counts
  there after the merge (`review-order-unknown`).
- A merge without an update of its own: where a host moves the target branch
  over the merge commits of several pull requests in one update, as a merge
  queue that merges a group at once may, only the last of them is the
  `after` of an update. For the others the record holds no update of the
  merge, and no approval counts after the merge (`review-order-unknown`).
- The list of reviews is the host's word, in both modes. The adapter reads
  every page, and nothing the host returns says that the list is whole: the
  pull request carries no count of its reviews, and no entry of the list
  names the one that follows it. A list the host has not written to its end
  leaves an approval standing that a later request for changes took away,
  and a list that shows an earlier state shows a dismissed approval as
  `APPROVED`. The check relies on the host to answer with the reviews as
  they are when it is asked. The same holds for the reviews of the pull
  request that brought the last change under `.spec-gate/`.
- The pull requests of a commit are the host's word as well. The `approver`
  of the last change under `.spec-gate/` is read when exactly one pull
  request the host lists for that commit was merged into the target branch
  of this repository with that commit as its `merge_commit_sha`, and each of
  these is compared. That no second such pull request exists is not shown
  by anything in the list: a list that lacks one is read as a list of one,
  and the approver is taken from the pull request it holds.
- A target that was changed, in the open mode: the check after the merge does
  not count an approval that was submitted before the last change of the
  target of the pull request (`approved-before-retarget`, see "When the
  approval was given"). The open mode does not ask for the changes: there an
  approval counts although the pull request was shown against another branch
  when it was given. A job that runs only the open mode leaves this open.
- The changes of the target are the host's word. The check reads them from
  the one record the host keeps, the events of the pull request, and cannot
  verify that the list is whole. How long a host keeps an event is not
  measured. A change the host no longer lists, or one it records under
  another kind of event than the two the adapter reads, is not seen, and an
  approval before it counts by the rule of the target branch.
- The GitHub adapter takes the events for the record only when they hold the
  event of the merge (`merged`); a list without it fails closed
  (`review-order-unknown`). That GitHub lists this event was measured for
  pull requests merged by squash only, each of which had one. For a rebase
  merge and for a merge commit it is not measured, and neither is how long
  after the merge the list can lag behind. Where the event is missing, no
  approval of that pull request counts after the merge. The event shows that
  the list reaches the merge, not that no entry before it is missing.
- The record says that the target changed and when, not from which branch to
  which. A target that was changed away and back after a review is refused
  like every other change, and so is a change that left what the pull
  request showed as it was.
- The order of a review and a change of the target has the margin, and the
  limits, of the order of a review and an update: the two times come from
  two records of the host, a change stamped up to 10 seconds before a review
  has no order with it, and one stamped 11 seconds or more before it is read
  as before it. How far the two records can differ is not measured. A change
  the host stamps after a review is read as after it, and that side is the
  refusal. An approval submitted within 10 seconds after a change of the
  target does not count either; as with an update, approving again once the
  check has said so helps after a squash or rebase merge only. A review that
  was started before the target was changed and submitted more than 10
  seconds after the change counts, although the reviewer may have read the
  pull request against the earlier target.
- A host that keeps no record of the changes of a target has an adapter that
  can only throw, and no pull request is approved there after the merge. The
  same holds for a pull request with more events than the adapter reads (30
  pages of 100) and for a token that may not read them.
- Whether a host takes an approval away when the target of a pull request
  changes is a setting of the host, and the check does not rely on it: an
  approval the host took away is `DISMISSED` and counts nowhere, and one it
  left standing is judged by the changes on record.
- A review submitted after the merge is judged by the same rule, with the
  commit the target branch pointed to then, once the record holds an update
  newer than the review; until then it is `review-order-unknown`. After a
  merge commit the head lies in the history of that commit, the merge base
  is the head itself and the approval does not count. After a squash or
  rebase merge the head is not in that history, and the approval counts like
  one given before the merge.
- A second pull request with the same commits: when a pull request whose
  commits hold a spec that already landed (the same commits, or a cherry-pick
  of them) is squashed within N - 1 commits after the commit that brought that
  spec, or rebase merged within as many commits as it has merge commits and
  commits the replay drops, the measured steps hold that landing and the
  reviewed commits hold the spec, so it is taken for the one that brought it.
  The state is judged against the digest at the tip, so this holds even when
  that pull request was squashed with another text and the approved text was
  put back on the tip later. Where the record of the target branch names the
  push of the merge, the measured steps are the commits that push holds, and a
  landing below them is not among them.
- The merge commit and the head are the host's word: the check verifies that
  the merge commit is on the default branch and reads its history from git,
  and cannot verify that it is the commit that merged this pull request. A
  host that names another commit moves the measured steps: when they still
  hold the commit that brought the spec, they are measured as they are, and
  when no step of them brings the spec to the state judged at the tip, the
  condition is `spec-not-in-merge`. Named later by fewer
  commits than the pull request has, the steps can leave out the first
  commits of a rebase merge. The number of steps comes from the head commit
  the host reports, so the check relies on the host to report the head that
  was merged. The start of the steps can be the host's word as well: where
  the record of the target branch names the push of the merge, the check
  takes its `before` for the commit the branch pointed to then, and verifies
  with git only that it is a step of the first-parent chain below the merge
  commit. The kind that marks that update as the push of the merge is the
  host's word too.
- Enforcement is the host's word: the check cannot verify a ruleset, it
  relays what the adapter reports.
- The check reads the work tree once for the lint and compares it with the
  head before; a file changed between the comparison and the lint is not
  noticed.
