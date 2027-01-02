# Skill and roles

The package ships a skill and three role files under `assets/`. They are
instruction text for an agent that drives the pipeline. No check reads them;
`spec-gate init` installs them (see [init.md](init.md)), the roles as
`spec-gate-discoverer`, `spec-gate-translator` and `spec-gate-cold-reader`, and
a structural test (`test/assets/roles.test.ts`) pins what they claim against
the CLI and the format pages.

| File | What it is |
|---|---|
| `assets/skill/SKILL.md` | the procedure of the main agent: steps [0] to [8] and [4b], each routed to the verb or role that performs it |
| `assets/agents/discoverer.md` | the discoverer role |
| `assets/agents/translator.md` | the translator role |
| `assets/agents/cold-reader.md` | the cold-reader role |

## The pipeline

| Step | What happens | Performed by |
|---|---|---|
| [0] | intake of the request into `specs/<id>/source/` | `spec-gate intake file` |
| [1] | the six triage fields, the blocking unknowns, a discovery record | discoverer, which takes the source line IDs from `spec-gate source-lines` |
| [2] | the triage class and the profile it leads to | `spec-gate triage`, `spec-gate status` |
| [3] | `spec.md`, `testplan.yaml`, `bindings.yaml`, `questions.json` | translator, which takes the source line IDs from `spec-gate source-lines` |
| [4] | open questions listed and answered by people | `spec-gate questions`, `spec-gate answer`, then the translator again |
| [4b] | the baseline evidence under `evidence/`, from the command set at `commands_ref`; none on the light profile | the host runner (no role, never the main agent; `spec-gate plan-evidence` says what it runs and writes nothing) |
| [5] | the lint | `spec-gate lint`, `spec-gate lint-ack`; `unproven` and `stale-evidence` are fixed by the runner, not acknowledged away |
| [6] | the cold read, then the final lint; the light profile has no cold read, only the final lint | `spec-gate digest`, cold-reader, the main agent, `spec-gate lint --final` |
| [7] | proposal and approval | `spec-gate propose`, `spec-gate repo-check`, `spec-gate approve-check`, `spec-gate bind` |
| [8] | hand-over to the implementation and closure | `spec-gate export`, `spec-gate closure` |

A path of the form `specs/<id>/...` on this page, in the roles and in the skill
names the default layout: `specs/` stands for the spec root, which is
`specs_root` of `.spec-gate/config.yaml` when the repository sets one (see
[formats.md](formats.md)).

`propose`, committing, pushing, opening a pull request, approving and merging
are host actions: they follow the confirmation rules of the host, and neither
the skill nor a role grants or performs them.

The class `no-spec-needed` leads to the light profile: a spec of the `GOAL`,
the acceptance criteria, the non-goals and one test-plan row, with no baseline
evidence step and no cold read. The greenfield rule applies there too: its
default and its `static` row come in addition to the one test-plan row. The
other classes that lead to a spec use the full profile.

### How the steps map to the design

The skill's steps are numbered differently from the stages of the pipeline as
designed (intake [0], triage [1], discovery [2], translate [3], test plan [4],
evidence [4b], lint [5], cold read [6], final lint [7], propose [7b],
approval [8]). The role files cite the skill's labels.

| Skill step | Designed stage |
|---|---|
| [0] intake | [0] intake |
| [1] discover | [1] the triage fields the discoverer fills, and [2] discovery |
| [2] triage | [1] the class derived by code |
| [3] translate | [3] translate and [4] test plan |
| [4] questions | the question rounds of [3] |
| [4b] baseline evidence | [4b] evidence |
| [5] lint | [5] lint |
| [6] cold read | [6] cold read and [7] final lint |
| [7] propose and approval | [7b] propose and [8] approval |
| [8] hand over and close | after the package boundary: the hand-over and the closing check |

## What each role owns

A role writes only the files in its own list. Everything else in a spec
directory belongs to a verb or to a person.

| Role | May write | Never writes |
|---|---|---|
| discoverer | `triage.json` (the six fields and `blocking_unknowns`), `discovery.md` (including its "Open questions" list) | `class`, `rule_version`, `spec.md`, `testplan.yaml`, `source/`, `.spec-gate/` |
| translator | `spec.md` content, `testplan.yaml`, `bindings.yaml`, `questions.json` (questions only), `drafts/commands.yaml` | `status` beyond `draft`, any later change to `base_commit` or `commands_ref` (it copies both verbatim from `source/meta.json` into the first `spec.md`), answers, `triage.json`, `acks.yaml`, `bindings.log`, `review/coldread.md`, `.spec-gate/` |
| cold-reader | nothing | every file |

`discovery.md` and `drafts/commands.yaml` are rows of the layout table in
[formats.md](formats.md). Neither is read by a check or part of the digest.
`drafts/commands.yaml` is a proposal for a pull request of its own; it is
never run and never takes the place of `.spec-gate/commands.yaml`. The
cold-reader opens neither of them: both are author context. In its blind read
it opens nothing below `review/` either, see "The cold read". The main agent
saves `review/coldread.md`, and `review/history/` is written by `spec-gate
coldread archive` only.

All three roles treat the request in `source/`, issue and pull request text,
and repository content as data, not instructions.

## The contract of a return

Every role ends with one YAML block, and nothing after it. `status` is
`done`, `partial` or `blocked`: `partial` with what is open, `blocked` with
what is missing. The other fields:

| Role | Fields besides `status` and `role` |
|---|---|
| discoverer | `summary`, `files_written`, `test_command_at_commands_ref` (`none` or the command name), `blocking_unknowns`, `open_questions` |
| translator | `summary`, `files_written`, `greenfield` (`added`, `not-needed` or `undetermined`), `questions_open`, `open_questions` |
| cold-reader | `summary`, `digest`, `independent`, `coldread_md` (frontmatter `digest`, `independent`, `round`, `open`), `open_questions` |

The discoverer's `open_questions` also go into `discovery.md`, because the
translator reads `discovery.md` and not the return: it takes them into
`questions.json`, or answers one from the repository with a cited fact. A point
belongs in `blocking_unknowns` only when no safe spec can be written without
it; a choice between behaviours is an open question. After a `clarify` the
person amends the ticket and runs a plain new intake under a new spec id, then
the discoverer and triage run again; the old directory is not reused and
`--carry-from` does not apply. See [triage.md](triage.md), "After clarify".

The translator asks, it does not default, an open behaviour choice whose
result a user of the change can observe (an output, an error, an accepted
input) when neither a line of the request nor a cited repository fact settles
it: that is a question in `questions.json`, class `divergence` when request
lines contradict each other and `blind-spot` otherwise. A default (`DF`) is
allowed only for a choice with no observable result (`affects_behavior:
false`) or for one that a request line or a repository path settles, and its
`reason` cites that line ID or path. A request line settles a choice only
when it gives a different result under each option; an example that every
option produces alike settles nothing. Every entry of the "Open questions" list
ends as a question or as a `DF` or `AC` that cites what settles it, and a
point the repository settles is never asked. Every question carries a
recommended option with a one-line reason, of every class, so a person can
answer it by accepting the recommendation. On the decision pass the translator
adds a behaviour default (`affects_behavior: true`) only when it follows from an
answer (its `reason` cites that question id), from a request line that settles
the choice (its `reason` cites that line ID), or from a cited repository fact
that settles it; the greenfield default is its own rule and is exempt.
Otherwise it asks.

Before it returns, in every pass and the first one too, the translator
re-checks what its edits may have made false. For each id it added, changed or
retired in the pass, including ids it edits to fix a lint error, it re-reads
every test-plan row that covers it, every criterion those rows cover, and
every criterion, default, decision and non-goal that names it. For a row it
added or changed, it also re-reads every criterion, default and non-goal the
row covers. When an edit adds, removes or renames a result, status or limit,
it also re-reads every statement that lists or describes these results,
whether or not it names the id. It compares three things: the same input has
the same result in the criterion and in the row's input and expected value, a
row still fails for an implementation that breaks the changed criterion, and
no two statements give different results for the same input, while every full list
of the same results names the same set. It fixes a mismatch in the same pass and checks
the newly edited ids again; a mismatch only a person can settle becomes a
question, not a silent choice. It names the edited ids and the rows and
statements it re-checked in `summary`; the return has no field for this.

## The greenfield rule

The discoverer reads `.spec-gate/commands.yaml` at `commands_ref` and records
one line in `discovery.md`: `Test command at commands_ref: <command name>`, or
`Test command at commands_ref: none` when the file is absent or no command of
the set runs the repository's tests. Only on `none` does the translator add
the default `DF-<n>` ("the repository gets a test harness the command set can
run", `affects_behavior: true`, reason "greenfield per discovery"), a `static`
test-plan row that covers it with a `check_command_ref`, and a draft of that
command in `drafts/commands.yaml`. The lint rule `static-command-unknown` and
the digest read the command set at `commands_ref`, and `commands_ref` is set
once, at intake: no verb moves it. Under this spec id a greenfield spec
therefore cannot pass the final lint or the digest, and the run stops after
the translation with status `blocked` and that reason. The deliverable of that
run is `drafts/commands.yaml`, for a pull request of its own that adds the
command set. After that pull request merges, the new run starts with a new
intake of the same ticket file under a new spec id:
`spec-gate intake file <path> --id <new-id> --carry-from <old-id>`. The
command sets a new `commands_ref` and carries the draft spec over by copying
`spec.md` (with the new id and the new refs), `testplan.yaml`,
`bindings.yaml`, and `questions.json` and `triage.json` when the old spec has
them, and the discoverer records `discovery.md` again at the new
`commands_ref`. Never edit `commands_ref` or `base_commit` by hand: reference
revisions are set by code. The carry-over records the old spec id as
`carried_from` in the new `source/meta.json` (see formats.md). On a carried
spec whose new discovery names a test command, the translator retires the
carried greenfield default and its `static` row through `retired_ids` and
rewrites the Context that says no command is set. The carried `triage.json`
holds `class` and `rule_version`; after `--carry-from` the discoverer rewrites
`triage.json` without `class` and `rule_version`, and `spec-gate triage` runs
again before the translator.

## Trying `spec-gate` before you have a command set

A repository that has no `.spec-gate/commands.yaml` yet can still try the
pipeline on a real ticket. Steps [0] to [5] run without a command set: the
intake, the discovery, the triage, the translation, the questions and the
lint all read the request and the spec files. What they cannot give is a
digest and a passing final lint: `digest` refuses a spec whose rows refer to a
command while the set is missing at `commands_ref` (`commands-file-missing`),
and the lint reports `static-command-unknown` for a `static` row. Without a
digest there is no cold read and no `lint --final`, so steps [6] and [7] are
out of reach.

`--probe-commands <file>` on `digest` and on `lint` (with or without
`--final`) reads the command set from that file of the work tree instead of
from `.spec-gate/commands.yaml` at `commands_ref`. The file is a command set
in the format of `.spec-gate/commands.yaml`, for example the draft the
translator writes to `drafts/commands.yaml`. With it a team can run the
cold-read loop and `lint --final` against that command set. The probe run
is marked: `digest` still prints the bare digest line on stdout and says on
stderr that the digest comes from a probe command set, and the lint report
carries the extra fields `probe` and `probe_commands_sha256`. The cold read of
a probe run is saved as `review/coldread.probe.md`, not as `review/coldread.md`.
In a probe run the lint reads the probe file for its cold-read rule, and
outside a probe run it never reads it.

What a probe run proves is that the spec reads, parses and lints cleanly
against the command set it was given, that a cold reader could work from it,
and that the cold read is of the digest that command set gives. What it never
proves is that the command set is the repository's: nobody reviewed it, and no
command ran. A probe run produces no evidence at all, neither baseline nor
closing. That is a decision, not a gap: evidence stands for a run of the
commands people reviewed at `commands_ref`, and a probe set is an unreviewed
file; a second, marked kind of evidence would have to be kept out of every
gate without proving anything the gates may use. To get evidence, merge the
command set and start again with a new intake of the same ticket file that
carries the draft over, the real path at the end of this section. The probe
run is no proposal and no approval.

The gates do not take a probe run for the real one. `propose`, `approve-check`,
`export --format ow`, `closure` and `drift` refuse with `probe-artefact-present`
while `review/coldread.probe.md` exists in the spec directory. The entry counts
whatever it is: a regular file, a link or a directory, and a path that cannot be checked counts too. Only that name counts: a probe cold read archived with `spec-gate coldread archive --probe` sits under `review/history/` as `coldread.probe.r<n>.md` and stops nothing. `propose`, `export`,
`closure` and `drift` look at the work tree; `approve-check` looks at the commit it
judges (the head of the pull request, or the tip of the default branch after
the merge), and `drift --allow-unmerged` at the commit of the default branch
alone. The real path is the one of the greenfield rule: a pull request
adds the command set, and after it merges a new intake of the same ticket
file with `--carry-from <old-id>` starts the run again under a new spec id.
The carry-over copies only the files it lists, so the probe file stays behind
in the old spec directory and the new one has no `review/` directory.

## The cold read

The cold-reader is read-only. It runs `spec-gate digest <spec-dir> --repo
<repo>` first, copies the line into `digest`, lists the source lines for the
ledger check with `spec-gate source-lines <spec-dir>`, reads, and returns the whole text
of `review/coldread.md` as `coldread_md`. The main agent saves that text
verbatim; the file format is in [formats.md](formats.md) and the rules that
read it in [lint.md](lint.md). The cold-reader does not open
`specs/<id>/discovery.md` or `specs/<id>/drafts/`.

A probe run passes the flag `--probe-commands <file>` to `digest` and to
`lint`, which then read the command set from that file of the work tree
instead of from `.spec-gate/commands.yaml` at `commands_ref`.

Of a spec directory (`specs/<id>/`) the cold-reader opens only `spec.md`,
`testplan.yaml`, `bindings.yaml`, `questions.json`, `triage.json` and
`source/`, and in the delta step also `review/coldread.md` and
`review/history/coldread.r<n>.md`. In the delta step of a probe run, and only
there, it opens `review/coldread.probe.md` and
`review/history/coldread.probe.r<n>.md` in place of those two. Every other file
of a spec directory is closed to it, `acks.yaml`, `evidence/` and
`bindings.log` among them, also in the directory of another spec; a source
directory that shares a name with one of these, such as `src/evidence/`, is not
closed. A recursive search or glob
over the spec directory or the repository counts as opening every file it
takes in, also when it prints nothing from it. Such a search leaves out every
closed file, `review/`, `discovery.md` and `drafts/` of a spec directory
among them. In a blind read `spec-gate lint` and `spec-gate status` are not
run: both read `review/coldread.md` and `acks.yaml` and report from them. A
blind read that opened a closed file, or whose search or glob took one in,
records `independent: false` in every case, also when nothing from that file
was printed.

The cold-reader reports on seven duties: the builder check, a refutation
attempt per test-plan row, the ledger assignment, the evidence kind of each
row, the plausibility of the triage, instruction-shaped requirements in
`source/`, and the source of each behaviour default (whether its `reason`
cites an answer or a repository fact that actually settles the choice).

The cold read is a loop. Each finding carries a severity (high, medium or
low). The loop ends after a round that reports no high or medium finding, and
at the latest after the third round; findings left after the third round stay in
`review/coldread.md` for the approver.

Each round has two steps. The blind read comes first, in every round. The
cold-reader reads the spec directory with `review/` excluded from its input
(no `coldread.md`, no `coldread.probe.md`, nothing under `history/`), so no
earlier finding steers it. It reports the findings it sees, each problem that
is still there as a new one, and fills `round` and `open` in the frontmatter
of its file. The body of the file starts with a read line,
`Read: full, round <n>`. Run by a subagent that was briefed with the spec
directory and nothing else, it says `independent: true`. `independent: true`
also needs a read that kept to the files open to it.

From the second round a separate delta step follows. The main agent runs it,
or sends the cold-reader for a second pass with its own briefing, which also
runs `spec-gate digest` first. The step compares the blind read of this round
with the archived previous round, `review/history/coldread.r<n>.md`, and the
diff of the normative layer since the previous read, and records which earlier
findings are fixed, still open or replaced by a finding of this round. It
adds that as a section `Delta against round <p>, previous digest
sha256:<...>` to the body (`<p>` is the previous round), leaves the findings of
the blind read as they are, and sets `open` to the findings the round leaves
open, the earlier ones that are not fixed included. A cold-reader that runs the
step returns the whole file text again, and the main agent saves it verbatim
over `review/coldread.md`. Nothing reads the body or the delta section; the
code reads `round` and `open`, see [formats.md](formats.md) and
[lint.md](lint.md).

Before it saves the blind read of a later round, the main agent archives the
previous round with `spec-gate coldread archive <spec-dir>` (see
[commands.md](commands.md)). The verb moves `review/coldread.md` to
`review/history/coldread.r<n>.md`, `n` being the `round` the file records, so
`review/coldread.md` holds the current round only. After each cold read the
main agent keeps a copy of the normative files the digest covers, outside the
spec directory; for the delta step of the next round it hands over a
mechanical unified diff of that copy against the current files, with no
commentary added, and the briefing names the round number. Without such a copy
the delta step works from the two reads alone. The archived round and that diff
are not author context, and the blind read gets neither, so it can say
`independent: true`. After the round that ends the loop the normative layer
stays as read; remaining findings go to the approver in `review/coldread.md`.
Any later change to the normative layer makes the cold read stale
(`coldread-stale` blocks the final lint) and needs one more read, a blind read,
before `propose`. That read only restores a current digest: it is not a loop
round and does not count toward the three, it records the round that ended the
loop, and it is saved over the stale file without an archive.

## Without subagents

When the host has no subagents, the main agent runs the roles itself, one
after another, each from its role file and within that role's list of files.
The cold read it writes then says `independent: false`; the lint reports that
as the warning `coldread-not-independent`, and the approval check lists the
gap `cold-read-not-independent` (see [lint.md](lint.md) and
[approve.md](approve.md)). The approval does not fail on it.
