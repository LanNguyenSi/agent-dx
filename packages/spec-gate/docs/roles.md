# Skill and roles

The package ships a skill and three role files under `assets/`. They are
instruction text for an agent that drives the pipeline; no code of this
package reads them at run time, and a structural test
(`test/assets/roles.test.ts`) pins what they claim against the CLI and the
format pages.

| File | What it is |
|---|---|
| `assets/skill/SKILL.md` | the procedure of the main agent: steps [0] to [8], each routed to the verb or role that performs it |
| `assets/agents/discoverer.md` | the discoverer role |
| `assets/agents/translator.md` | the translator role |
| `assets/agents/cold-reader.md` | the cold-reader role |

## The pipeline

| Step | What happens | Performed by |
|---|---|---|
| [0] | intake of the request into `specs/<id>/source/` | `spec-gate intake file` |
| [1] | the six triage fields, the blocking unknowns, a discovery record | discoverer |
| [2] | the triage class and the profile it leads to | `spec-gate triage`, `spec-gate status` |
| [3] | `spec.md`, `testplan.yaml`, `bindings.yaml`, `questions.json` | translator |
| [4] | open questions listed and answered by people | `spec-gate questions`, `spec-gate answer`, then the translator again |
| [5] | the lint | `spec-gate lint`, `spec-gate lint-ack` |
| [6] | the cold read, then the final lint | `spec-gate digest`, cold-reader, the main agent, `spec-gate lint --final` |
| [7] | proposal and approval | `spec-gate propose`, `spec-gate repo-check`, `spec-gate approve-check`, `spec-gate bind` |
| [8] | hand-over to the implementation and closure | `spec-gate export`, `spec-gate closure` |

`propose`, committing, pushing, opening a pull request, approving and merging
are host actions: they follow the confirmation rules of the host, and neither
the skill nor a role grants or performs them.

## What each role owns

A role writes only the files in its own list. Everything else in a spec
directory belongs to a verb or to a person.

| Role | May write | Never writes |
|---|---|---|
| discoverer | `triage.json` (the six fields and `blocking_unknowns`), `discovery.md` | `class`, `rule_version`, `spec.md`, `testplan.yaml`, `source/`, `.spec-gate/` |
| translator | `spec.md` content, `testplan.yaml`, `bindings.yaml`, `questions.json` (questions only), `drafts/commands.yaml` | `status` beyond `draft`, `base_commit`, `commands_ref`, answers, `triage.json`, `acks.yaml`, `bindings.log`, `review/coldread.md`, `.spec-gate/` |
| cold-reader | nothing | every file |

`discovery.md` and `drafts/commands.yaml` sit in the spec directory beside the
files of the layout in [formats.md](formats.md). Neither is read by a check or
part of the digest. `drafts/commands.yaml` is a proposal for a pull request of
its own; it is never run and never takes the place of `.spec-gate/commands.yaml`.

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
| cold-reader | `summary`, `digest`, `independent`, `coldread_md`, `open_questions` |

## The greenfield rule

The discoverer reads `.spec-gate/commands.yaml` at `commands_ref` and records
one line in `discovery.md`: `Test command at commands_ref: <command name>`, or
`Test command at commands_ref: none` when the file is absent or no command of
the set runs the repository's tests. Only on `none` does the translator add
the default `DF-<n>` ("the repository gets a test harness the command set can
run", `affects_behavior: true`, reason "greenfield per discovery"), a `static`
test-plan row that covers it with a `check_command_ref`, and a draft of that
command in `drafts/commands.yaml`. The lint rule `static-command-unknown`
reports the command until the command set at `commands_ref` holds it, so the
spec waits for the pull request that adds the command set. The format needs no
change for this.

## The cold read

The cold-reader is read-only. It runs `spec-gate digest <spec-dir> --repo
<repo>` first, copies the line into `digest`, reads, and returns the whole text
of `review/coldread.md` as `coldread_md`. The main agent saves that text
verbatim; the file format is in [formats.md](formats.md) and the rules that
read it in [lint.md](lint.md). The cold-reader reports on six duties: the
builder check, a refutation attempt per test-plan row, the ledger assignment,
the evidence kind of each row, the plausibility of the triage, and
instruction-shaped requirements in `source/`.

## Without subagents

When the host has no subagents, the main agent runs the roles itself, one
after another, each from its role file and within that role's list of files.
The cold read it writes then says `independent: false`; the lint reports that
as the warning `coldread-not-independent`, and the approval check lists the
gap `cold-read-not-independent` (see [lint.md](lint.md) and
[approve.md](approve.md)). The approval does not fail on it.
