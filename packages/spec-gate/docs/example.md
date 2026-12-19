# A worked example

This page takes one small request through the whole chain, with the real CLI,
and shows what each step reads, writes and prints. If you have not seen the
picture of the chain yet, look at [diagrams.md](diagrams.md) first.

The files of the example are committed in the repository under
`packages/spec-gate/examples/truncate-ellipsis/`. They are not part of the npm
package, so read them on GitHub or in a clone. A test
(`test/example.test.ts`) rebuilds the target repository, runs the CLI on those
files, and fails when the example files stop passing the CLI or when the digest
and the report lines of `triage`, `status`, `repo-check`, `drift`,
`plan-evidence` and `closure` printed by the CLI are no longer the ones pasted
on this page. For Step 9 it replays the implementation commits from
`examples/truncate-ellipsis/implementation/` together with the envelopes that
`agent-primitives verify` wrote when the page was made, and asks `closure`
what they prove; it runs no runner and writes no envelope, so the runner
commands of Step 4b and Step 9 are not run by it.

## The request

A tiny library, `toy-text-utils`, has one function:

```js
// src/truncate.js
export function truncate(text, max) {
  return text.slice(0, max);
}
```

and one test, `test/truncate.test.js`, that checks that short text is returned
unchanged. Someone files this request, saved as `ticket.md`:

```markdown
# truncate: show that text was cut

Users cannot tell when `truncate(text, max)` cut their text, because it just stops.

- When text is cut, the result ends with the ellipsis character "…".
- The result is never longer than `max` characters.
- Text that already fits is returned unchanged.
- Keep the first `max` characters of the text before the ellipsis.
- Do not change the function signature.
```

Read the second and fourth bullet together: with `max` 5, "hello world" cannot
be both "hell…" (never longer than 5) and "hello…" (the first 5 characters,
then the ellipsis). That disagreement is what the chain is for: it has to come
out as a question to a person before anyone writes code.

The repository also holds the two files spec-gate reads from `.spec-gate/`,
both written by people in pull requests of their own:

```yaml
# .spec-gate/commands.yaml: the only commands a runner may execute
discovery:
  argv: ["git", "ls-files", "test"]
commands:
  unit:
    argv: ["node", "--test", "{selector}"]
```

```yaml
# .spec-gate/config.yaml: who may approve, and which accounts are agents
questions:
  warn_above: 7
approvers: [alice]
agent_identities: [spec-bot]
```

The toy repository's `origin` is a local bare repository, so every git step
below works offline. In real use `origin` is your remote.

## Who does what

Three steps need judgement and are done by an agent role: the discoverer, the
translator and the cold-reader (see [roles.md](roles.md)). The CLI does the
checks and the state changes. People answer questions and approve. In this
example the role steps were done by following the role texts in
`assets/agents/` by hand, because there is no agent session to run them; in
real use an agent role writes these files. The commands are written
`spec-gate ...`; every command shown with its output was run, and the output is
what it printed (long lines are cut and marked with `...`). The commands that
need GitHub were not run and are shown without output.

## Set up the toy repository

To follow along, make a working directory (called `demo` here) that holds a bare
repository as `origin` and the toy repository itself, and take the files of
`base/` from a clone of this repository (`$CLONE` is its path):

```sh
mkdir demo && cd demo
git init -q --bare -b main origin.git
git init -q -b main toy
cd toy
git remote add origin ../origin.git
cp -R $CLONE/packages/spec-gate/examples/truncate-ellipsis/base/. .
git add -A
git commit -q -m "Add truncate and its test"
git push -q origin main
git fetch -q origin
git switch -q -c spec/truncate-ellipsis
cd ..
```

The commit id in `base_commit` below comes from a fixed author and fixed dates. To get the same ids, export these before the `git commit`:
`GIT_AUTHOR_NAME="Example Author"`, `GIT_AUTHOR_EMAIL=author@example.com`,
`GIT_COMMITTER_NAME="Example Author"`, `GIT_COMMITTER_EMAIL=author@example.com`,
and `GIT_AUTHOR_DATE` and `GIT_COMMITTER_DATE` both `2000-01-01T00:00:00+0000`.
With other values everything still works, and every commit id on this page is
different. The ids of the later commits differ in any case: they hold evidence
lines with the time of your run. Save the request shown above as `ticket.md` in `demo`, next to `toy`.
Install `spec-gate` as shown in the README (`npm i -D @lannguyensi/spec-gate`
and `npx`, or any other way to get it on your `PATH`).

## Step 0: intake (CLI)

Run from `demo`, the directory above the toy repository (the branch was made in
the set-up above):

```sh
spec-gate intake file ticket.md --id truncate-ellipsis --repo toy
```

It prints nothing and exits 0. It created `specs/truncate-ellipsis/source/`
with two files:

- `ticket.md`: the request, byte for byte as it was filed.
- `meta.json`: where the request came from (`"origin": "ticket.md"`), the
  SHA-256 of its bytes, one ID per non-empty line of it, and the two commits
  that every later step reads the repository at:

```json
{
  "adapter": "file",
  "origin": "ticket.md",
  "fetched_at": "...",
  "sha256": "82ca322a7a369056c1591d4744f3772d90c0bae584a5384dfc68c7e898b3cef2",
  ...
  "lines": [
    { "id": "L1-c32767589c76", "kind": "text" },
    { "id": "L2-ce3868210802", "kind": "text" },
    ...
  ],
  "base_commit": "314c29eb47640fada5ea245c5a94b40f905103c9",
  "commands_ref": "314c29eb47640fada5ea245c5a94b40f905103c9"
}
```

`base_commit` and `commands_ref` are the head of the remote default branch when
intake ran. Only code sets them; no person and no model edits them. The line IDs
(`L3-1b27c34ce4a1`) are what the spec later refers to.

## Step 1: discover (discoverer role)

The discoverer reads the request and the repository at `base_commit` and
writes two files. `triage.json` holds six yes/no/unknown answers, each with its
evidence, and the list of blocking unknowns:

```json
{
  "single_goal": { "value": "yes", "evidence": "L3-1b27c34ce4a1 to L7-ab319fe8cafe all describe one change to the result of truncate" },
  "code_related": { "value": "yes", "evidence": "..." },
  "core_is_decision": { "value": "no", "evidence": "..." },
  "scope_within_request": { "value": "yes", "evidence": "..." },
  "multiple_repos": { "value": "no", "evidence": "..." },
  "trivial": { "value": "no", "evidence": "L4-667bd1b2034c and L6-bfc77b3c1821 can give two different results for the same input" },
  "blocking_unknowns": []
}
```

`discovery.md` is the discoverer's notes for the translator: what exists
(`src/truncate.js`, the one test), the line `Test command at commands_ref:
unit` (the command set has a command that runs the tests, so this is not a
greenfield repository), and an "Open questions" list holding the disagreement
between the two bullets. A disagreement about behaviour is an open question, not
a blocking unknown: a spec can carry it as a question. No check reads
`discovery.md` and it is not part of the digest.

## Step 2: triage (CLI)

Inside `demo/toy/specs/truncate-ellipsis`, the directory step 0 created, where
the next steps run until the page says otherwise:

```sh
spec-gate triage .
```

```
{"class":"actionable","rule_version":1,"row":6,"unknown_fields":[],"profile":"full","gate_version":"<version>"}
```

Exit 0. The verb derived the class from the six fields by the table in
[triage.md](triage.md) and wrote `class` and `rule_version` into `triage.json`
(the discoverer never writes those two). `actionable` leads to the full
profile. Had the class been `unsuitable`, `decision`, `split` or `clarify`, the
run would have ended here with that class as the report.

## Step 3: translate (translator role)

The translator turns the request and the discovery notes into the four files of
the spec. The first pass wrote the two disagreeing bullets as an open residual,
`RS-1`, tied to a question. `questions.json` held:

```json
{
  "questions": [
    {
      "id": "QN-1",
      "target": "AC-2",
      "class": "divergence",
      "blocking": true,
      "question": "Does the ellipsis count toward max? ...",
      "options": [
        { "label": "counts", "consequence": "the result keeps max-1 characters of the text and is exactly max long" },
        { "label": "extra", "consequence": "the result keeps max characters of the text and is max+1 long, so AC-2 cannot hold" }
      ],
      "recommended": "counts",
      "recommended_reason": "L4-667bd1b2034c makes the length cap a hard limit, which only counting the ellipsis keeps",
      "evidence": "L4-667bd1b2034c says the result is never longer than max, L6-bfc77b3c1821 says to keep the first max characters before the ellipsis"
    }
  ]
}
```

## Step 4: questions (CLI, and a person)

```sh
spec-gate questions .
```

It printed one JSON line with the question in it (the `questions` array above
and `"counts":{"total":1,"answered":0,"unanswered":1,"blocking_unanswered":1,"provisional":0}`)
and exited 1: a question is open. Exit 1 here means "not done yet", not an
error.

A person decides. In this example the person is `alice`, the approver of
`config.yaml`, answering in a comment on the ticket. The main agent records the
answer; it never answers for the person:

```sh
spec-gate answer . QN-1 --accept-recommended --channel comment --author alice --comment-url https://example.com/toy-text-utils/issues/1#comment-2
```

```
answered QN-1 (answer 1)
```

Exit 0. The verb appended this to `questions.json`, taking the time from the
clock:

```json
"answers": [
  {
    "question": "QN-1",
    "answer": "counts",
    "option": "counts",
    "channel": "comment",
    "author": "alice",
    "time": "...",
    "comment_url": "https://example.com/toy-text-utils/issues/1#comment-2"
  }
]
```

`spec-gate questions .` now exits 0 with `"unanswered":0`.

## Step 3 again: the decision pass (translator role)

The translator runs once more and turns the answer into a decision, `DC-1`,
copying channel, author, time and comment URL into its provenance. `RS-1` becomes
`resolved`, `AC-1` now says exactly what the result is, and the test plan's
expected values are pinned. The finished files:

`spec.md`:

```markdown
---
id: truncate-ellipsis
source: source/meta.json
base_commit: 314c29eb47640fada5ea245c5a94b40f905103c9
commands_ref: 314c29eb47640fada5ea245c5a94b40f905103c9
status: draft
retired_ids: []
---

# truncate shows that text was cut

## Goal

- GOAL: A caller of `truncate` can tell from the result that the text was cut.

## Context

`truncate(text, max)` in `src/truncate.js` returns `text.slice(0, max)`, so a
cut text and a text that was exactly `max` characters long look alike. The
request asks for an ellipsis on a cut text. Two lines of the request gave
different results for the same input; QN-1 asked which one is meant, and
DC-1 records the answer.

## Acceptance

- AC-1: When `text` is longer than `max`, the result is the first `max - 1` characters of `text` followed by the ellipsis character "…" (U+2026).
  - source: SL-3
  - owner: alice
- AC-2: The result is never longer than `max` characters.
  - source: SL-4
  - owner: alice
- AC-3: When `text` is no longer than `max`, the result is `text`, unchanged.
  - source: SL-5
  - owner: alice

## Non-goals

- NG-1: The signature of `truncate(text, max)` does not change.
- NG-2: Which result `truncate` gives for a `max` below 1 is not decided by this change: no acceptance criterion or test covers it.
- NG-3: `max` counts UTF-16 code units, as `String.prototype.slice` does today; characters outside the basic plane are not treated specially.
- NG-4: The existing test file `test/truncate.test.js` is not edited.
  - paths: test/truncate.test.js

## Decisions

- DC-1: The ellipsis counts toward `max`: a cut text keeps `max - 1` characters and the result is exactly `max` long.
  - question: QN-1
  - provenance:
    - channel: comment
    - author: alice
    - time: ...
    - comment_url: https://example.com/toy-text-utils/issues/1#comment-2

## Residuals

- RS-1: Whether the ellipsis counts toward `max` was undecided.
  - class: divergence
  - status: resolved
  - question: QN-1

## Source ledger

- SL-1: L1-c32767589c76 -> out
  - reason: Title of the request, no requirement.
- SL-2: L2-ce3868210802 -> out
  - reason: Background, states the problem and no requirement.
- SL-3: L3-1b27c34ce4a1 -> AC-1
- SL-4: L4-667bd1b2034c -> AC-2
- SL-5: L5-ffed0c469ed0 -> AC-3
- SL-6: L6-bfc77b3c1821 -> RS-1, DC-1
- SL-7: L7-ab319fe8cafe -> NG-1
```

Read it from the bottom: the source ledger gives every line of the request one
fate (a requirement, a decision, a residual, or `out` with a reason), so
nothing in the request is silently dropped. The acceptance criteria are the
checkable statements, each with an owner. The non-goals say what the change must
leave alone, and `NG-4` names a path, which `drift` can check later. The format
is described in [formats.md](formats.md).

`testplan.yaml` says how each criterion is proven:

```yaml
- id: TP-1
  covers: [AC-1, AC-2, AC-3]
  kind: red-first
  claim: "a text longer than max comes back cut and marked, and a text of exactly max characters comes back whole"
  input: 'truncate("hello world", 5), truncate("abcdefgh", 3), truncate("abcdef", 5) and truncate("abcde", 5)'
  expected: '"hell…", "ab…", "abcd…" and "abcde"'
  oracle: "AC-1, AC-2, AC-3 and DC-1"
  level: unit
  seam: "truncate in src/truncate.js"
  red_reason: "truncate returns the plain slice today, so the first three results have no ellipsis"
- id: TP-2
  covers: [AC-3]
  kind: stays-green
  claim: "a text shorter than max comes back unchanged"
  probe_hint: "make truncate always append the ellipsis, and the test must fail"
```

A `red-first` row must fail today, for a stated reason, and pass after the
change. A `stays-green` row must pass before and after. `bindings.yaml` ties
each row to a concrete test, `new` (to be written) or `existing`:

```yaml
TP-1:
  status: new
  selector: test/truncate-ellipsis.test.js
  file: test/truncate-ellipsis.test.js
TP-2:
  status: existing
  selector: test/truncate.test.js
  file: test/truncate.test.js
```

The selector `test/truncate.test.js` is one line of what the discovery command
(`git ls-files test`) prints, and the command `unit` takes it as one argument.

## Step 5: lint (CLI)

```sh
spec-gate lint .
```

```
{"format":"spec-gate-lint/1","spec":"truncate-ellipsis","mode":"lint","profile":"full","profile_source":"triage","status":"draft","ok":true,"errors":[],"warnings":[{"rule":"unproven","level":"warning","file":"testplan.yaml","path":"TP-2.kind","id":"TP-2","message":"TP-2 is stays-green and has no fresh passing baseline envelope in evidence/TP-2.jsonl: ..."}],"acked":[],"skipped":[{"rule":"base-commit-not-ancestor","reason":"no-git"},{"rule":"binding-status","reason":"gate"}, ...],"counts":{"errors":0,"warnings":1,"acked":0},"gate_version":"<version>"}
```

Exit 0: no error. Two things in the line matter. The warning `unproven` says that
`TP-2` claims to stay green and nothing yet shows it is green today. In a draft
it is a warning; it is an error once the spec is `proposed` or under `--final`,
so `propose` refuses until the baseline exists, and no acknowledgement can take
it away. And the
list `skipped` shows the rules that did not run: without git inputs the rules
that read the repository are skipped, so a plain `lint` can look cleaner than
the spec is. The remedy for the warning comes first.

## Step 4b: baseline evidence (host runner)

Baseline evidence is gathered by a runner, never by a model and never by the
main agent. spec-gate has no verb that runs or writes it, but one that says what
to run: `plan-evidence` is read-only and prints, per row, the command, the
selector, the digest an envelope must carry and the evidence file, so nobody
copies them by hand. From the root of the toy repository:

```sh
spec-gate plan-evidence specs/truncate-ellipsis --phase baseline --repo . --default-ref refs/remotes/origin/main
```

```json
{"format":"spec-gate-evidence-plan/1","spec":"truncate-ellipsis","phase":"baseline","base_commit":"314c29eb47640fada5ea245c5a94b40f905103c9","commands_ref":"314c29eb47640fada5ea245c5a94b40f905103c9","discovery_argv":["git","ls-files","test"],"rows":[{"id":"TP-2","kind":"stays-green","command":"unit","argv":["node","--test","{selector}"],"selector":"test/truncate.test.js","commands_digest":"aced430b439c354caa04c1375234d8b2e192e1b23014e4bd347a432f7f79245c","evidence_file":"evidence/TP-2.jsonl"}],"blocked":[],"gate_version":"<version>"}
```

The runner reads that line: it runs `argv` with `{selector}` replaced by
`selector` in a clean checkout at `base_commit`, and writes one envelope whose
`commands_digest` is the one printed, to `evidence_file` in the spec directory.
The runner itself stays outside spec-gate. Here the runner is
`agent-primitives verify`, a separate package (`npm i -g agent-primitives`, see
its README); any runner that writes the same envelope, described in
[formats.md](formats.md) under "Evidence", will do. It runs in a clean work tree
of the base commit, because a dirty work tree makes the envelope stale. From the
root of the toy repository (`demo/toy`):

```sh
mkdir -p specs/truncate-ellipsis/evidence
git worktree add --detach ../baseline 314c29eb47640fada5ea245c5a94b40f905103c9
cd ../baseline
git ls-files test > ../discovery.txt
agent-primitives verify -c unit --argv unit='["node","--test","{selector}"]' --selector unit=test/truncate.test.js --discovery unit=../discovery.txt --evidence ../toy/specs/truncate-ellipsis/evidence/TP-2.jsonl --phase baseline --producer local
```

Then go back to the root of the toy repository and remove the extra work tree:

```sh
cd ../toy
git worktree remove --force ../baseline
```

It printed a JSON envelope of its own (`"status":"pass"`, the command
`node --test test/truncate.test.js`, `"exitCode":0`, ...) and exited 0. The file
it wrote, `evidence/TP-2.jsonl`, holds one line:

```json
{"schema_version":1,"phase":"baseline","producer":"local","time":"...","commit":"314c29eb47640fada5ea245c5a94b40f905103c9","dirty":false,"commands_digest":"aced430b439c354caa04c1375234d8b2e192e1b23014e4bd347a432f7f79245c","selector":"test/truncate.test.js","command":["node","--test","test/truncate.test.js"],"exit":0,"result":"pass"}
```

It names the commit, says the work tree was clean, and carries a digest of the
command it ran. Lint later compares all of that with the spec. The row `TP-1`
is `red-first` and needs no baseline envelope in this example; its evidence
comes with the implementation (Step 9).

This envelope is what `propose` requires, and nothing more: the closing check
does not count an envelope of phase `baseline`. The evidence that `closure`
judges is gathered after the implementation, with `--phase closure`, in Step 9.

## Step 5 again: lint with git inputs (CLI)

Now from the root of the toy repository, with the git inputs that let the
repository rules run:

```sh
spec-gate lint specs/truncate-ellipsis --repo . --default-ref refs/remotes/origin/main
```

```
{"format":"spec-gate-lint/1","spec":"truncate-ellipsis","mode":"lint","profile":"full","profile_source":"triage","status":"draft","ok":true,"errors":[],"warnings":[{"rule":"self-reported","level":"warning","file":"evidence/TP-2.jsonl","path":"$","id":"TP-2","message":"TP-2 has an envelope of producer local: ..."}],"acked":[],"skipped":[{"rule":"binding-status","reason":"gate"},{"rule":"bindings-log","reason":"gate"},{"rule":"coldread","reason":"gate"},{"rule":"coldread-not-independent","reason":"gate"},{"rule":"coldread-outcome","reason":"gate"},{"rule":"residual-open","reason":"gate"}],"counts":{"errors":0,"warnings":1,"acked":0},"gate_version":"<version>"}
```

Exit 0. `unproven` is gone and the git rules ran. `stale-evidence` is one of
them: like `unproven` it is an error at the gate, and it fails only when no
baseline envelope of the row is clean (for a stays-green row, clean and
passing), so gathering the baseline again in a clean work tree clears it, as
long as the command set has a command for the row: an unknown command or an
unreadable command set stays a finding. The new warning,
`self-reported`, says that an envelope made by a local run (or one of
`producer: host`) is the spec directory vouching for itself. The five rules still skipped are the ones that
apply only once a spec is `proposed` or under `--final` (`reason: gate`).

`--default-ref` takes the full name of the remote-tracking ref; a short name
such as `origin/main` is refused. Run the final lint to see what a proposal
would face:

```sh
spec-gate lint specs/truncate-ellipsis --final --repo . --default-ref refs/remotes/origin/main
```

```
{"format":"spec-gate-lint/1",...,"mode":"final",...,"ok":false,"errors":[{"rule":"coldread","level":"error","file":"review/coldread.md","path":"$","code":"coldread-missing","message":"review/coldread.md does not exist: a full spec needs a cold read of the current normative layer (...)"}],"warnings":[...],"skipped":[],"counts":{"errors":1,"warnings":1,"acked":0},...}
```

Exit 1, with one error: the spec has no cold read yet.

## Step 6: cold read (CLI, cold-reader role, main agent)

Still from the root of the toy repository, as in every step below. First the
digest, a SHA-256 of the part of the spec an approver signs off (the normative
layer; see [digest.md](digest.md)):

```sh
spec-gate digest specs/truncate-ellipsis --repo .
```

```
sha256:583e2257fe5fc4466164c937dbc9ac2ca0ab00e36c359a53370a40ca940d3fc0
```

The cold-reader role reads the spec directory without the author's context
(it never opens `discovery.md`, `drafts/` or anything below `review/`: this is
the blind read of a round) and reports, per duty, what a builder could not
implement or a reviewer could not check. It fills `round` and `open` in the
frontmatter. It writes no file; its return holds the text of
`review/coldread.md`, and the main agent saves that text:

```markdown
---
digest: sha256:583e2257fe5fc4466164c937dbc9ac2ca0ab00e36c359a53370a40ca940d3fc0
independent: false
round: 1
open:
  high: 0
  medium: 0
---

This read was done by the main agent itself, following the cold-reader role
file, so `independent` is false. ...
```

Two things to see. The first read of this example found that `NG-2` left a
builder guessing whether a `max` below 1 must keep its old result. The
translator reworded `NG-2` and `NG-3` (the cold-read file says the same; `NG-3`
states the unit of `max`); that changed the digest, so the cold read was done again for the new one (the digest
above is the new one). A cold read is only valid for the digest
it names. In a loop that goes on, the main agent first archives the previous
round with `spec-gate coldread archive specs/truncate-ellipsis`, which moves
`review/coldread.md` to `review/history/coldread.r1.md`; the new blind read is
saved as `review/coldread.md`, and a separate delta step records which earlier
findings are fixed. This example keeps the file of the read that ended the loop
only, so it holds no `review/history/`. And `independent: false` is honest here: the same session wrote the
spec and read it. With an agent session that has subagents, the cold-reader runs
in a fresh context and the file says `independent: true`.

```sh
spec-gate lint specs/truncate-ellipsis --final --repo . --default-ref refs/remotes/origin/main
```

```
{"format":"spec-gate-lint/1",...,"mode":"final",...,"ok":true,"errors":[],"warnings":[{"rule":"self-reported",...},{"rule":"coldread-not-independent","level":"warning","file":"review/coldread.md","path":"frontmatter.independent","code":"coldread-not-independent","message":"review/coldread.md says independent: false, ..."}],"acked":[],"skipped":[],"counts":{"errors":0,"warnings":2,"acked":0},...}
```

Exit 0: no error, and nothing was skipped. The warning `coldread-not-independent`
cannot be acknowledged; it stays visible, and the approval check lists it as a
gap later. The warning `self-reported` can be acknowledged, with a real reason:

```sh
spec-gate lint-ack specs/truncate-ellipsis self-reported TP-2 --reason "The baseline envelope was produced on the author's machine with agent-primitives verify; closure evidence comes from CI."
```

```
acknowledged self-reported TP-2
```

Exit 0. It wrote `acks.yaml`. The final lint now reports `"acked":1` and one
warning left.

## Step 7: propose (CLI; commit and pull request are host actions)

From the root of the toy repository. `propose` refuses unless every file it
judges is committed at `HEAD`. So the spec directory is committed first (this is a host action: a person or an agent
under the host's confirmation rules does it):

```sh
git add specs
git commit -m "Add the draft spec truncate-ellipsis"
```

```sh
spec-gate propose specs/truncate-ellipsis --repo . --default-ref refs/remotes/origin/main
```

```
proposed truncate-ellipsis at 54d88d44264a58cee2e10f25428800f67458111f
```

Exit 0. `propose` ran the final lint again, and since it was clean it did two
things: set `status: proposed` in `spec.md`, and created `bindings.log`, whose
first line records the commit it ran at and a hash of `bindings.yaml` there:

```json
{"seq":1,"kind":"propose","commit":"54d88d44264a58cee2e10f25428800f67458111f","bindings":"sha256:af2a29d491587f69efff33ab87a5ac75bf6e59854a5d712573e48a92d872b09e"}
```

From now on a binding changes only through `spec-gate bind`, which appends to
this log; `bindings.yaml` can no longer be edited freely. The commit that holds
these two changes goes into the pull request:

```sh
git add specs
git commit -m "Propose the spec truncate-ellipsis"
```

```sh
spec-gate status specs/truncate-ellipsis
```

```
{"format":"spec-gate-status/1","spec":"truncate-ellipsis","status":"proposed","path":"specs/truncate-ellipsis","triage":{"stored":"actionable","derived":"actionable","profile":"full"},"questions":{"total":1,"answered":1,"unanswered":0,"blocking_unanswered":0,"provisional":0},"residuals":{"total":1,"open":0,"open_ids":[]},"bindings":{"by_status":{"new":1,"existing":1}},"rows_without_binding":[],"bindings_log":{"entries":1,"propose_commit":"54d88d44264a58cee2e10f25428800f67458111f"},"acks":1,"coldread":{"round":1,"open":{"high":0,"medium":0}},"errors":[],"error_details":[],"gate_version":"<version>"}
```

```sh
spec-gate repo-check --repo . --default-ref refs/remotes/origin/main
```

```
{"format":"spec-gate-repo-check/1","ok":true,"reference":"314c29eb47640fada5ea245c5a94b40f905103c9","diff_base":"314c29eb47640fada5ea245c5a94b40f905103c9","head":"72e4a2a8d601346184a657025bc446cad08c40f7","spec_files":0,"findings":[],"gate_version":"<version>"}
```

`repo-check` looks at the whole repository, not at one spec: here it found no
protected spec that disappeared, changed its id or lost its log. CI runs it on
every pull request.

## The steps that need GitHub

These two (run from the root of the toy repository) need an open or merged pull request on GitHub and a token in
`GITHUB_TOKEN`, so this example does not run them and shows no output. The
commands are:

```sh
spec-gate approve-check specs/truncate-ellipsis --repo . --default-ref refs/remotes/origin/main --github-repo <owner>/<name> --pr <number>
```

It asks GitHub for the pull request's reviews and settings and reads git, and
prints one JSON line with eight conditions. Among them: an approving review
stands on the head commit of the pull request, from an account listed in
`approvers` that is not the author and not an agent identity (`alice`, not
`spec-bot`); the digest of the spec at the head is the digest at the reviewed
commit; the spec is `proposed` and the final lint is clean; GitHub enforces a
review for `specs/` and `.spec-gate/`; and the pull request changes nothing
under `.spec-gate/`. It exits 0 only when every condition holds; 1 means "not
approved" and 2 means the check could not run. The decision flow is drawn in
[diagrams.md](diagrams.md), and the rules are in [approve.md](approve.md).

After the pull request is merged:

```sh
spec-gate approve-check specs/truncate-ellipsis --repo . --default-ref refs/remotes/origin/main --github-repo <owner>/<name> --pr <number> --merged
```

checks from the tip of the default branch that the spec the merge left there is
the one that was approved. The checkout must be at that tip.

When the implementation is done and its evidence is in `evidence/`,
`spec-gate closure` says per test-plan row whether the evidence proves it
(`proven`, `failed`, `unproven`, ...). It is offline unless `--github-repo`
asks GitHub to vouch for the evidence of a CI run. Step 9 below runs it
against the example. See [closure.md](closure.md).

## Step 8: hand over (CLI)

From the root of the toy repository. For the steps that run offline, the pull
request is stood in for by pushing the branch to the local `origin` as its
default branch, and fetching it:

```sh
git push -q origin spec/truncate-ellipsis:main
git fetch -q origin
```

Then `export` prints the
briefing for whoever slices the work. It needs the spec merged unchanged:

```sh
spec-gate export specs/truncate-ellipsis --format ow --repo . --default-ref refs/remotes/origin/main
```

```
spec_ref: specs/truncate-ellipsis@72e4a2a8d601346184a657025bc446cad08c40f7
digest: sha256:583e2257fe5fc4466164c937dbc9ac2ca0ab00e36c359a53370a40ca940d3fc0
goal: A caller of `truncate` can tell from the result that the text was cut.
acceptance_criteria:
  - 'truncate-ellipsis#AC-1: When `text` is longer than `max`, ...'
  ...
suggested_tests:
  - id: TP-1
    ...
forbidden_changes:
  - specs/truncate-ellipsis/spec.md
  - specs/truncate-ellipsis/testplan.yaml
  - test/truncate.test.js
constraints:
  - "truncate-ellipsis#NG-1: The signature of `truncate(text, max)` does not change."
  ...
allowed_changes_hint:
  - specs/truncate-ellipsis/bindings.log
  - specs/truncate-ellipsis/bindings.yaml
  - specs/truncate-ellipsis/evidence/
  - test/truncate-ellipsis.test.js
```

Exit 0. The test file the spec forbids editing (`NG-4`) is in
`forbidden_changes`, and the new test (`TP-1`'s binding) is in
`allowed_changes_hint`. The qualified IDs (`truncate-ellipsis#AC-1`) are what the
slicer's return must name; `spec-gate export <spec-dir> --check <slicer-return.yaml>`
checks that it does. See [export.md](export.md).

Last, before the implementation starts, `drift` asks whether the repository moved
under the spec since `base_commit`:

```sh
spec-gate drift specs/truncate-ellipsis --repo . --default-ref refs/remotes/origin/main --to 72e4a2a8d601346184a657025bc446cad08c40f7
```

```
{"format":"spec-gate-drift/1","spec":"truncate-ellipsis","base_commit":"314c29eb47640fada5ea245c5a94b40f905103c9","to":"72e4a2a8d601346184a657025bc446cad08c40f7","hits":[],"interrupt_candidates":[],"review_only":["NG-1","NG-2","NG-3"],"gaps":["discovery-not-read"],"gate_version":"<version>"}
```

Exit 0: no path that a binding or a path-bearing non-goal covers has changed.
`review_only` lists the non-goals that name no path, which only a reviewer can
judge. See [drift.md](drift.md).

## Step 9: implement, gather the closing evidence, close (CLI and runner)

The implementation is a separate pull request. Its files are in
`examples/truncate-ellipsis/implementation/` (the test, the new
`src/truncate.js` and the envelopes that were written). The commands run from
the root of the toy repository, in one shell, because the commit ids are kept
in shell variables. Start a branch for the work and keep the commit it starts
from: here that is the merged tip, which is also the merged spec commit.

```sh
git switch -q -c impl/truncate-ellipsis
START=$(git rev-parse HEAD)
```

`plan-evidence` now plans the closing phase. It lists the kinds that `closure`
judges from envelopes (`stays-green`, `red-first` and `static`), so `TP-1` is
in it too:

```sh
spec-gate plan-evidence specs/truncate-ellipsis --phase closure --repo . --default-ref refs/remotes/origin/main
```

```json
{"format":"spec-gate-evidence-plan/1","spec":"truncate-ellipsis","phase":"closure","base_commit":"314c29eb47640fada5ea245c5a94b40f905103c9","commands_ref":"314c29eb47640fada5ea245c5a94b40f905103c9","discovery_argv":["git","ls-files","test"],"rows":[{"id":"TP-1","kind":"red-first","command":"unit","argv":["node","--test","{selector}"],"selector":"test/truncate-ellipsis.test.js","commands_digest":"aced430b439c354caa04c1375234d8b2e192e1b23014e4bd347a432f7f79245c","evidence_file":"evidence/TP-1.jsonl"},{"id":"TP-2","kind":"stays-green","command":"unit","argv":["node","--test","{selector}"],"selector":"test/truncate.test.js","commands_digest":"aced430b439c354caa04c1375234d8b2e192e1b23014e4bd347a432f7f79245c","evidence_file":"evidence/TP-2.jsonl"}],"blocked":[],"gate_version":"<version>"}
```

Exit 0. Ask `closure` what the spec directory proves before any closing
evidence exists:

```sh
spec-gate closure specs/truncate-ellipsis --repo . --default-ref refs/remotes/origin/main --start $START
```

```json
{"format":"spec-gate-closure/1","spec":"truncate-ellipsis","start":"72e4a2a8d601346184a657025bc446cad08c40f7","head":"72e4a2a8d601346184a657025bc446cad08c40f7","spec_commit":"72e4a2a8d601346184a657025bc446cad08c40f7","ok":false,"rows":[{"id":"TP-1","kind":"red-first","state":"unproven","reason":"no-evidence-file","self_reported":false,"ci_unverified":false,"counted":0,"ignored":[],"red_reason":"not-checked"},{"id":"TP-2","kind":"stays-green","state":"unproven","reason":"no-counted-evidence","self_reported":false,"ci_unverified":false,"counted":0,"ignored":[{"line":1,"reason":"phase-baseline"}],"probe":"not-checked"}],"counts":{"proven":0,"failed":0,"unproven":2,"not-decidable":0,"pending-post-deploy":0},"unknown_rows":[],"gate_version":"<version>"}
```

Exit 1: `TP-1` has no evidence file, and the baseline envelope of `TP-2` is
listed as ignored (`phase-baseline`). The closing evidence is three runs, one
per commit, all of them by the runner and all with `--phase closure`. They run
in one clean work tree that is moved from commit to commit (the evidence file
is never inside the measured tree, which would make the envelope `dirty`), and
each run adds its line to the evidence file of the row with `--evidence-append`.

First, `TP-2` at the start commit. A `stays-green` row is proven only by a
`pass` at `--start` itself:

```sh
git worktree add -q --detach ../clean $START
cd ../clean
git ls-files test > ../discovery.txt
agent-primitives verify -c unit --argv unit='["node","--test","{selector}"]' --selector unit=test/truncate.test.js --discovery unit=../discovery.txt --evidence ../toy/specs/truncate-ellipsis/evidence/TP-2.jsonl --evidence-append --phase closure --producer local
cd ../toy
```

It exits 0 and prints its JSON envelope (`"status":"pass"`, `"evidence":{"file":...,"count":1}`,
...). `evidence/TP-2.jsonl` now holds two lines, the baseline one from Step 4b
and a new one:

```json
{"schema_version":1,"phase":"closure","producer":"local","time":"...","commit":"72e4a2a8d601346184a657025bc446cad08c40f7","dirty":false,"commands_digest":"aced430b439c354caa04c1375234d8b2e192e1b23014e4bd347a432f7f79245c","selector":"test/truncate.test.js","command":["node","--test","test/truncate.test.js"],"exit":0,"result":"pass"}
```

Two things matter here, and both were tried on this example. Without
`--evidence-append` the run replaces the file: `TP-2.jsonl` would hold this
line only and the baseline envelope would be gone. And without a run at
`--start`, a later `pass` is not enough: with the `pass` taken at the
implementation commit only, `closure` reports `TP-2` as `unproven` with reason
`no-pass-at-start`.

Next the test. It is committed first, alone, in a commit that changes nothing
under `src/`:

```sh
cat > test/truncate-ellipsis.test.js <<'EOF'
import { test } from "node:test";
import assert from "node:assert/strict";
import { truncate } from "../src/truncate.js";

test("marks a cut text with the ellipsis, inside max", () => {
  assert.equal(truncate("hello world", 5), "hell…");
  assert.equal(truncate("abcdefgh", 3), "ab…");
  assert.equal(truncate("abcdef", 5), "abcd…");
});

test("returns a text of exactly max characters whole", () => {
  assert.equal(truncate("abcde", 5), "abcde");
});
EOF
git add test
git commit -q -m "Add the test for the ellipsis"
RED=$(git rev-parse HEAD)
```

`TP-1` is `red-first`, so the runner records its `fail` at this commit. The
run exits 1, because the test fails, and that is what is wanted: the envelope
says `"result":"fail"`.

```sh
git -C ../clean checkout -q --detach $RED
git -C ../clean ls-files test > ../discovery.txt
(cd ../clean && agent-primitives verify -c unit --argv unit='["node","--test","{selector}"]' --selector unit=test/truncate-ellipsis.test.js --discovery unit=../discovery.txt --evidence ../toy/specs/truncate-ellipsis/evidence/TP-1.jsonl --evidence-append --phase closure --producer local)
```

```json
{"schema_version":1,"phase":"closure","producer":"local","time":"...","commit":"cc8ea1de35400710013a4c684a21367aa6fce696","dirty":false,"commands_digest":"aced430b439c354caa04c1375234d8b2e192e1b23014e4bd347a432f7f79245c","selector":"test/truncate-ellipsis.test.js","command":["node","--test","test/truncate-ellipsis.test.js"],"exit":1,"result":"fail"}
```

Then the change itself, in the second commit, and the `pass` of `TP-1` at it:

```sh
cat > src/truncate.js <<'EOF'
// Cuts text to at most `max` characters; a cut text ends with the ellipsis.
export function truncate(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}
EOF
git add src
git commit -q -m "Mark a cut text with the ellipsis"
GREEN=$(git rev-parse HEAD)
git -C ../clean checkout -q --detach $GREEN
git -C ../clean ls-files test > ../discovery.txt
(cd ../clean && agent-primitives verify -c unit --argv unit='["node","--test","{selector}"]' --selector unit=test/truncate-ellipsis.test.js --discovery unit=../discovery.txt --evidence ../toy/specs/truncate-ellipsis/evidence/TP-1.jsonl --evidence-append --phase closure --producer local)
git worktree remove --force ../clean
```

It exits 0 and `evidence/TP-1.jsonl` now ends with the line

```json
{"schema_version":1,"phase":"closure","producer":"local","time":"...","commit":"dce182c47312ddd865c5b039438a6ce6d909f618","dirty":false,"commands_digest":"aced430b439c354caa04c1375234d8b2e192e1b23014e4bd347a432f7f79245c","selector":"test/truncate-ellipsis.test.js","command":["node","--test","test/truncate-ellipsis.test.js"],"exit":0,"result":"pass"}
```

Here `--evidence-append` matters a second time: both lines of `TP-1` must be
in the file, the `fail` at `$RED` and the `pass` at `$GREEN`, because the row
is proven by a `fail` followed by a `pass` at a later commit. (The commit ids
on this page come from the fixed identity of the set-up, with `GIT_AUTHOR_DATE` and
`GIT_COMMITTER_DATE` set to `2000-01-04T00:00:00+0000` for the test commit,
`2000-01-05T00:00:00+0000` for the change and `2000-01-06T00:00:00+0000` for
the evidence commit; with other values the ids differ.)

The evidence files are committed with the branch. `closure` with `--at-head`
refuses a spec directory that differs from the head commit (it exits 2 with
`worktree-not-head`), so commit first:

```sh
git add specs
git commit -q -m "Add the closing evidence"
```

```sh
spec-gate closure specs/truncate-ellipsis --repo . --default-ref refs/remotes/origin/main --start $START --at-head
```

```json
{"format":"spec-gate-closure/1","spec":"truncate-ellipsis","start":"72e4a2a8d601346184a657025bc446cad08c40f7","head":"018afe6f58ef70b62038c385808f579e3af0a18b","spec_commit":"72e4a2a8d601346184a657025bc446cad08c40f7","ok":true,"rows":[{"id":"TP-1","kind":"red-first","state":"proven","reason":"red-then-green","self_reported":true,"ci_unverified":false,"counted":2,"ignored":[],"red_reason":"not-checked"},{"id":"TP-2","kind":"stays-green","state":"proven","reason":"pass-at-start-and-latest-pass","self_reported":true,"ci_unverified":false,"counted":1,"ignored":[{"line":1,"reason":"phase-baseline"}],"probe":"not-checked"}],"counts":{"proven":2,"failed":0,"unproven":0,"not-decidable":0,"pending-post-deploy":0},"unknown_rows":[],"gate_version":"<version>"}
```

Exit 0: `TP-1` is proven by `red-then-green` (two counted envelopes), and `TP-2`
by `pass-at-start-and-latest-pass`; its baseline line is still listed as
ignored, because a baseline envelope never counts here. `self_reported: true`
says that both rows rest on envelopes of producer `local`. Each such closing
envelope also adds a `self-reported` warning for its row to the lint (here
`TP-1`; the acknowledgement of `TP-2` in Step 6 does not cover it), so a
change that matters gets its closing evidence from CI (`producer: ci`, with
`--github-repo` to have the host vouch for the run).

The merge method of this pull request matters. The `fail` of `TP-1` lies at
the test-only commit, and `closure` counts an envelope only when the head
holds the commit it names. A squash merge drops the test-only commit from the
default branch: the same report taken at a squashed commit lists both lines of
`TP-1.jsonl` as ignored `not-on-head`, and `TP-1` is `unproven`
(`no-counted-evidence`). A rebase merge writes the commits again with other
ids and gives the same report. So the pull request reaches the default branch
by a merge commit, never by a squash or a rebase merge. The run of Step 8
merged only the spec; it is this pull request whose merge method keeps or drops
the commits.

## What is in the spec directory

| File | Written by | What it is |
|---|---|---|
| `source/ticket.md` | `intake` | the request, unedited |
| `source/meta.json` | `intake` | origin, hash, line IDs, `base_commit`, `commands_ref` |
| `triage.json` | discoverer (fields), `triage` (class) | the six answers and the class derived from them |
| `discovery.md` | discoverer | notes for the translator; read by no check |
| `spec.md` | translator; `propose` sets `status` | goal, acceptance, non-goals, decisions, residuals, source ledger |
| `testplan.yaml` | translator | how each criterion is proven |
| `bindings.yaml` | translator; after `proposed` only `bind` | which test proves which row |
| `questions.json` | translator (questions), `answer` (answers) | the open point and its answer |
| `evidence/TP-2.jsonl` | the host runner | the baseline envelope and, after Step 9, the closing one |
| `evidence/TP-1.jsonl` | the host runner | after Step 9: the `fail` at the test-only commit and the `pass` at the implementation commit |
| `acks.yaml` | `lint-ack` | the acknowledged warning and its reason |
| `review/coldread.md` | the main agent, from the cold-reader's return or its own delta step | the digest read and the findings |
| `bindings.log` | `propose` (and `bind`) | the record of every binding change after `proposed` |

The same table, for every file spec-gate knows, is in [formats.md](formats.md).
