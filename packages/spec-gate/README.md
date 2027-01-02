# spec-gate

A ticket says what someone wants; it rarely says how anyone will know the work
is right. `spec-gate` turns a ticket or intent into a checked, reviewable spec
and test plan before implementation starts: every line of the request ends up
as a criterion, a decision or a recorded reason to drop it, every criterion is
tied to a test that proves it, open questions go to a person, and a spec only
counts as approved when a named approver has reviewed exactly the text that
will be built. The CLI does the checks and the state changes; three agent
roles (discoverer, translator, cold-reader) do the reading and writing that
need judgement; people answer questions and approve.

## The chain

```
 ticket or intent                                   (a person)
        |
 [0] intake .......... CLI           source/ with the request and the base commit
 [1] discover ........ discoverer    triage.json, discovery.md          (agent role)
 [2] triage .......... CLI           class: actionable | no-spec-needed | a class that ends the run
 [3] translate ....... translator    spec.md, testplan.yaml, bindings.yaml,
        |                            questions.json                     (agent role)
 [4] questions ....... CLI + people  answers recorded, translator turns them into decisions
 [4b] evidence ....... host runner   baseline envelopes (never a model; plan-evidence says what to run)
 [5] lint ............ CLI           errors go back to the translator
 [6] cold read ....... cold-reader   blind read each round, then the main agent saves it;
        |                            from round 2 a delta step, after coldread archive
        |                            moved the previous round; lint --final
        |
 [7] propose ......... CLI           then commit, pull request, review, merge:
        |                            host actions, an approver; CI runs
        |                            repo-check and approve-check
 [8] hand over ....... CLI           export, drift, closure
```

The classes that end the run are `unsuitable`, `decision`, `split` and
`clarify`. `no-spec-needed` is the light profile: it skips the baseline evidence
[4b] and the cold read of [6], and the final lint still runs.

A Mermaid version of this chain, the life of a spec (`draft`, `proposed`,
approved and merged) and the decision flow of `approve-check` are in
[docs/diagrams.md](docs/diagrams.md).

## Install and quickstart

The package is on npm as `@lannguyensi/spec-gate`; the command it installs is
`spec-gate`. It needs Node 22 or newer and a git repository whose remote has a
default branch. In that repository:

```sh
npm i -D @lannguyensi/spec-gate
npx spec-gate --version
```

```
<version>
```

Install the skill and the three role files for Claude Code (`--harness` also
takes `codex`, `opencode` or `all`):

```sh
npx spec-gate init
```

```
{"schema":"spec-gate-init/1","ok":true,"status":"written","targets":[{"path":".claude/skills/spec-gate/SKILL.md","harness":"claude","status":"written"},{"path":".claude/agents/spec-gate-cold-reader.md","harness":"claude","status":"written"}, ...],"gate_version":"<version>"}
```

Write the request into a file and take it in as a spec:

```sh
npx spec-gate intake file ticket.md --id quiet-flag
npx spec-gate status specs/quiet-flag
```

```
{"format":"spec-gate-status/1","spec":null,"status":null,"path":"specs/quiet-flag","triage":{"stored":null,"derived":null,"profile":null}, ... ,"errors":["input-missing","input-missing"],"error_details":[{"code":"input-missing","file":"spec.md"},{"code":"input-missing","file":"testplan.yaml"}],"gate_version":"<version>"}
```

`intake` prints nothing and exits 0; it created `specs/quiet-flag/source/` with
the request and its base commit. `error_details` names the file behind each
entry of `errors`; the two `input-missing` errors say that
`spec.md` and `testplan.yaml` do not exist yet: they are written by the
translator role, which you start by asking your agent to follow the installed
`spec-gate` skill. Every JSON report line ends with `gate_version`, the
version of the spec-gate that wrote it; the blocks above write it as
`<version>`, the placeholder the docs use for it.

## A worked example

[docs/example.md](docs/example.md) takes one small request, a change to a
`truncate` function, through the whole chain with the real CLI: the two ticket
lines that disagree become a question, a person answers it, the answer becomes
a decision, a test plan and a cold read are written, and `propose` makes the
spec reviewable. It shows every file of the spec directory and the output of
every command that can run offline, and names the steps that need a pull
request on GitHub (`approve-check`, `closure` against the host). The files are
in the repository under `packages/spec-gate/examples/truncate-ellipsis/`.

## Commands

One line per verb; the full description of each is in
[docs/commands.md](docs/commands.md). Exit codes: 0 means done or clean, 1
means findings or "not yet", 2 means a usage error or a refusal.

| Verb | What it does | Details |
|---|---|---|
| `intake file` | creates `<root>/<id>/source/` (`specs/` unless `specs_root` is set) from a ticket file, with the base and command-set commits (`--check`: did the file change; `--carry-from`: carry a greenfield draft over) | [formats.md](docs/formats.md) |
| `intake github` | creates `<root>/<id>/source/` (`specs/` unless `specs_root` is set) from one GitHub issue, read-only: the title, the body and the comments become the sections of the source | [formats.md](docs/formats.md) |
| `source-lines` | lists the source line IDs of a spec with their position, file line, kind and text, offline | [commands.md](docs/commands.md) |
| `triage` | derives the triage class from `triage.json` and writes it back | [triage.md](docs/triage.md) |
| `digest` | prints the digest of the normative layer of a spec | [digest.md](docs/digest.md) |
| `lint` | checks a spec directory, one JSON report line | [lint.md](docs/lint.md) |
| `lint-ack` | acknowledges warnings of one rule, one or more IDs in one call, with a reason | [lint.md](docs/lint.md) |
| `propose` | refuses unless the judged files are committed, runs the final lint, sets `status: proposed`, creates `bindings.log` | [lint.md](docs/lint.md) |
| `bind` | changes one binding of a proposed spec, logged | [lint.md](docs/lint.md) |
| `repo-check` | checks the whole repository for protected specs that vanish or regress; CI runs it on every pull request | [lint.md](docs/lint.md) |
| `doctor` | read-only, before the first intake: one JSON line reporting whether the repository is ready for an approved spec (enforced review, a non-agent approver, a log git would not ignore, a valid command set and settings at the default ref), each entry met/not-met/unknown | [commands.md](docs/commands.md) |
| `questions` | lists the unanswered questions (`--comment-draft`: the same list as a comment draft in a new file) | [questions.md](docs/questions.md) |
| `answer` | records one answer with its channel and author (`--provisional` for a working answer, `--confirm` to make it final) | [questions.md](docs/questions.md) |
| `coldread archive` | moves `review/coldread.md` (or, with `--probe`, the probe artefact) of a draft spec to `review/history/coldread.r<n>.md` before the next round | [commands.md](docs/commands.md) |
| `status` | prints status, class, question counts, residuals, bindings and acks, offline | [questions.md](docs/questions.md) |
| `approve-check` | says whether the proposed spec of a GitHub pull request is approved; `--merged` checks after the merge | [approve.md](docs/approve.md) |
| `export` | prints the slicer briefing of a merged spec; `--check` verifies a slicer return | [export.md](docs/export.md) |
| `drift` | lists paths changed since the base commit that a binding or non-goal covers | [drift.md](docs/drift.md) |
| `plan-evidence` | read-only plan of the evidence runs: per row the command, selector, digest and evidence file, the input of the host runner | [commands.md](docs/commands.md) |
| `closure` | says per test-plan row whether the evidence proves it | [closure.md](docs/closure.md) |
| `init` | installs the skill and the three role files | [init.md](docs/init.md) |

The options of the verbs that take git inputs or a host; the list leaves out
`intake file`, `intake github` and `digest`, whose options are in
[commands.md](docs/commands.md) and [digest.md](docs/digest.md):

```
spec-gate lint <spec-dir> [--strict] [--final] [--profile <light|full>] [--config <path>]
                          [--repo <dir>] [--default-ref <ref>] [--base <commit>]
                          [--probe-commands <path>]
spec-gate propose <spec-dir> --repo <dir> --default-ref <ref> [--base <commit>]
spec-gate repo-check --repo <dir> --default-ref <ref> [--base <commit>]
spec-gate doctor --repo <dir> --default-ref <ref>
                 [--github-repo <owner/name> --branch <name> [--api-url <url>]]
spec-gate approve-check <spec-dir> --repo <dir> --default-ref <ref> [--base <commit>]
                        --github-repo <owner/name> --pr <number> [--api-url <url>] [--merged]
spec-gate export <spec-dir> --format ow --repo <dir> --default-ref <ref>
spec-gate export <spec-dir> --check <file>
spec-gate plan-evidence <spec-dir> --phase <baseline|closure> --repo <dir> --default-ref <ref>
spec-gate closure <spec-dir> --repo <dir> --default-ref <ref> --start <commit>
                  [--head <commit>] [--at-head]
                  [--github-repo <owner/name> [--api-url <url>]]
spec-gate drift <spec-dir> --repo <dir> --default-ref <ref> --to <commit> [--allow-unmerged]
spec-gate init [--harness <list>] [--target-dir <dir>] [--force] [--agents-md]
               [--github-repo <owner/name> --branch <name> [--api-url <url>]]
```

`--default-ref` takes the full name of the remote-tracking ref, for example
`refs/remotes/origin/main`. The token for `approve-check`, and for `closure`,
`doctor` and `init` with their host flags, is read from the environment
variable `GITHUB_TOKEN` only; no option takes it. `intake github` reads it from
there too and, without one, reads a public issue unauthenticated. The time one
request to the host may take is 10 seconds, set with
`SPEC_GATE_GITHUB_TIMEOUT` (whole seconds from 1 to 3600). The connect, headers
and body limits of the HTTP client of Node apply as well: a higher value does
not raise them, a lower one still ends the request. After
the merge, `spec-gate approve-check --merged` checks that the spec on the
default branch is the one that was approved.

## Skill and roles

The package ships a skill and three role files for an agent that drives the
chain, and `spec-gate init` installs them below the target directory:

- Claude Code: `.claude/skills/spec-gate/SKILL.md` and
  `.claude/agents/spec-gate-<role>.md`
- Codex: `.agents/skills/spec-gate/SKILL.md` and
  `.codex/agents/spec-gate-<role>.toml`
- opencode: `.opencode/skills/spec-gate/SKILL.md` and
  `.opencode/agents/spec-gate-<role>.md`

What each role does and returns is in [docs/roles.md](docs/roles.md); the
installer is described in [docs/init.md](docs/init.md).

`spec-gate init --agents-md` also writes an entry rule into the `AGENTS.md` of
the target directory, between spec-gate's own markers, so that an agent knows
when a request goes to spec-gate first. Nothing outside the markers is ever
changed, and without the option `AGENTS.md` is not read. Claude Code reads
`AGENTS.md` only through an import in `CLAUDE.md`, which `init` does not write.

## More documentation

- [docs/formats.md](docs/formats.md): the files spec-gate reads and writes, their
  grammars, and the revision each step reads each input at.
- [docs/lint.md](docs/lint.md), [docs/approve.md](docs/approve.md): the rules
  behind `lint` and `approve-check`.
- [docs/diagrams.md](docs/diagrams.md): the three diagrams.
- [docs/commands.md](docs/commands.md): every verb in full.
- [CHANGELOG.md](CHANGELOG.md).
