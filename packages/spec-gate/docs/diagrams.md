# Diagrams

Three pictures of how spec-gate works: the chain of steps and who acts in
each, the life of a spec, and what `approve-check` decides. Each diagram is
written in Mermaid, which GitHub draws, and each is followed by the same
content as a plain list, so the page also reads where Mermaid is not drawn.

The step numbers are the ones of the skill (`assets/skill/SKILL.md`); see
[roles.md](roles.md). The commands are described in [commands.md](commands.md)
and walked through in [example.md](example.md).

## 1. The chain and who acts

```mermaid
flowchart TD
  T["Ticket or intent<br/>(a person)"] --> I["[0] intake file<br/>(CLI)"]
  I --> D["[1] discoverer<br/>(agent role)<br/>triage.json, discovery.md"]
  D --> TR["[2] triage<br/>(CLI) writes the class"]
  TR -->|"unsuitable, decision, split, clarify"| END1["The run ends:<br/>report the class"]
  TR -->|"actionable (full profile)<br/>or no-spec-needed (light profile)"| TL["[3] translator<br/>(agent role)<br/>spec.md, testplan.yaml,<br/>bindings.yaml, questions.json"]
  TL --> Q["[4] questions, answer<br/>(CLI) and the people<br/>who answer"]
  Q -->|"answers in"| TL2["[3] translator, decision pass<br/>(agent role)"]
  TL2 --> EV["[4b] baseline evidence<br/>(host runner; plan-evidence lists what it runs)"]
  TL2 -->|"light profile: no baseline evidence"| L
  EV --> L["[5] lint, lint-ack<br/>(CLI)"]
  L -->|"errors go back"| TL2
  L -->|"light profile: no cold read"| FL
  L --> CR["[6] digest (CLI), cold-reader<br/>(agent role, blind read), main agent<br/>saves review/coldread.md"]
  CR --> FL["[6] lint --final<br/>(CLI)"]
  CR -->|"from round 2"| CD["[6] delta step<br/>(main agent or cold-reader):<br/>earlier findings fixed?"]
  CD --> FL
  FL -->|"findings change the digest:<br/>coldread archive (CLI), read again"| TL2
  FL --> P["[7] propose<br/>(CLI, then commit, push, pull request:<br/>host actions)"]
  P --> CI["[7] repo-check and approve-check<br/>(CI on the pull request)"]
  CI --> AP["Review and approval, merge<br/>(an approver on the host)"]
  AP --> AM["[7] approve-check --merged<br/>(CI after the merge)"]
  AM --> H["[8] export, drift<br/>(CLI) then the implementation"]
  H --> CL["[8] closure<br/>(CLI, with evidence from the host runner)"]
```

The same chain as a list. Who acts is in brackets.

1. [person] A ticket or intent exists.
2. [0] [CLI] `intake file` copies it into `<root>/<id>/source/` (the spec root,
   `specs` by default) and records the base commit and the command set commit.
3. [1] [discoverer] fills `triage.json` and writes `discovery.md`.
4. [2] [CLI] `triage` derives the class. `unsuitable`, `decision`, `split` and
   `clarify` end the run; `actionable` (full profile) and `no-spec-needed`
   (light profile) go on. The light profile skips [4b] baseline evidence and the
   cold read of [6]; the final lint still runs.
5. [3] [translator] writes `spec.md`, `testplan.yaml`, `bindings.yaml` and
   `questions.json`.
6. [4] [CLI, people] `questions` lists the open ones, `answer` records what a
   person said. [translator] runs again and turns each answer into a decision.
7. [4b] [host runner] gathers baseline evidence under `evidence/`. No model
   writes it and the CLI has no verb that writes it; `plan-evidence` only
   prints what the runner runs.
8. [5] [CLI] `lint` (and `lint-ack` for a warning with a real reason). Errors
   go back to the translator.
9. [6] [CLI, cold-reader, main agent] `digest`, the blind read (it never opens
   `review/`; it fills `round` and `open`), then the main agent saves
   `review/coldread.md`; from the second round a separate delta step records which
   earlier findings are fixed. `lint --final` must be clean. A change to the
   normative layer changes the digest and repeats the cold read: the main
   agent first archives the previous round with `coldread archive`, which
   moves `review/coldread.md` to `review/history/`.
10. [7] [CLI, host] `propose` sets `status: proposed` and writes
    `bindings.log`; committing, pushing and opening the pull request are host
    actions.
11. [7] [CI] `repo-check` and `approve-check` run on the pull request.
12. [approver, host] reviews, approves and merges.
13. [7] [CI] `approve-check --merged` checks the merged spec.
14. [8] [CLI] `export` briefs the work, `drift` says what moved since the base
    commit, and `closure` says per test-plan row whether the evidence proves it.

## 2. The life of a spec

```mermaid
stateDiagram-v2
  [*] --> draft: translator writes spec.md
  draft --> draft: answer, lint-ack, translator and cold-reader rounds
  draft --> proposed: propose (committed files, clean final lint)
  proposed --> proposed: bind (one binding, logged in bindings.log)
  proposed --> approved: approve-check (derived, never stored)
  approved --> merged: pull request merge (host action)
  merged --> merged: export, drift, closure, approve-check --merged
  merged --> [*]
```

The same life as a list:

- `draft`: the state of a spec while it is written. `answer`, `lint-ack`,
  `lint` and the translator and cold-reader rounds all act here; `bind` does
  not (it refuses a draft).
- `proposed`: `propose` sets the status after the final lint is clean and the
  judged files are committed, and creates `bindings.log`. From here a binding
  changes only through `bind`, which appends to the log.
- `approved`: there is no such status in the file. `approve-check` derives it
  each time from the pull request's reviews and from git, for an open pull
  request and, with `--merged`, after the merge.
- `merged`: the spec on the default branch is still `proposed` in its
  frontmatter. `export` needs it merged unchanged, `drift` compares it with
  the default branch, `closure` reads it at the merged commit.
- `superseded` is the third status the format knows (`superseded_by` names the
  new spec); no verb sets it.

## 3. What approve-check decides

```mermaid
flowchart TD
  S["spec-gate approve-check<br/>--repo --default-ref --github-repo --pr<br/>[--base] [--api-url] [--merged]"] --> V{"Arguments, --pr and<br/>GITHUB_TOKEN usable?"}
  V -->|no| R2["exit 2, no report"]
  V -->|yes| C{"Spec directory, default ref<br/>and git inputs usable?"}
  C -->|no| R2
  C -->|yes| HF["Ask the host for its facts<br/>(a host error becomes host-failed<br/>for the conditions that need the fact)"]
  HF --> SH{"Shallow repository?"}
  SH -->|yes| SHF["open mode: conditions 2, 4, 7, 8 fail,<br/>merged mode also 1 and 3:<br/>shallow-repository"]
  SH -->|no| M{"--merged?"}
  M -->|"no: open mode"| O1["Measure from the one merge base<br/>of HEAD and the default ref"]
  O1 --> O2{"HEAD is the pull request head?"}
  O2 -->|no| O2F["condition 1: head-mismatch"]
  O2 -->|yes| O3{"HEAD already in the default branch?"}
  O3 -->|yes| O3F["condition 2: head-in-reference"]
  O3 -->|no| EV
  M -->|"yes: merged mode"| M1{"Host says the pull request<br/>is merged, merge commit on the default branch?"}
  M1 -->|no| M1F["conditions fail: not-merged,<br/>merge-not-on-default"]
  M1 -->|yes| M2["Measure each range of the merge<br/>and judge every approval"]
  M2 --> M3{"Approval counts?<br/>(target branch and target of the pull request<br/>did not move since the review)"}
  M3 -->|no| M3F["that approval is left out:<br/>approved-before-base-move,<br/>approved-before-retarget,<br/>review-order-unknown"]
  M3 -->|yes| M4{"Checkout at the tip of the default branch?"}
  M4 -->|no| M4F["condition 4: checkout-not-default-tip"]
  M4 -->|yes| EV
  SHF --> EV
  O2F --> EV
  O3F --> EV
  M1F --> EV
  M3F --> EV
  M4F --> EV
  EV["Evaluate all eight conditions:<br/>1 approval-at-head, 2 approver-allowed,<br/>3 digest-unchanged, 4 proposed-and-clean,<br/>5 agent-identities-separate, 6 review-enforced,<br/>7 config-untouched, 8 repo-check-clean"] --> A{"Every condition ok?"}
  A -->|yes| X0["exit 0: approved"]
  A -->|no| X1["exit 1: not approved, the report says why"]
```

The same flow as a list:

1. The verb checks its arguments, the pull request number and the
   `GITHUB_TOKEN` environment variable. A problem is exit 2 and no report.
2. The check refuses, also with exit 2 and no report, when the spec directory
   is not `<root>/<name>`, with `<root>` the spec root of the settings at the
   default ref (`specs_root` in `.spec-gate/config.yaml`, `specs` by default),
   or is a link, the default ref does not name a commit or a git input does
   not resolve.
3. It asks the host for its facts: the pull request, its reviews, whether a
   review is enforced for that spec root of the settings at the default ref
   and for `.spec-gate/`, the last change under `.spec-gate/`. A host error
   is not a refusal: every condition that needed the fact is `host-failed`,
   and the exit code is 1.
4. A shallow repository fails conditions 2, 4, 7 and 8 with
   `shallow-repository` in open mode, and also conditions 1 and 3 in merged
   mode; nothing is measured in it.
5. Open mode (no `--merged`): the pull request is measured from the one merge
   base of `HEAD` and the default ref. `HEAD` must be the head the host
   reports (otherwise `head-mismatch`) and must not already be in the default
   branch (otherwise `head-in-reference`).
6. Merged mode (`--merged`): the host must report the pull request as merged
   with a merge commit on the default branch (`not-merged`,
   `merge-not-on-default`). Each range of the merge is measured, and each
   approval is judged on whether the target branch and the target of the pull
   request had moved since the review (`approved-before-base-move`,
   `approved-before-retarget`, `review-order-unknown`); an approval that does
   not count is left out. The checkout must be at the tip of the default branch
   (`checkout-not-default-tip`).
7. All eight conditions are evaluated, whatever failed before. A git read that
   fails inside a condition fails that condition with `git-failed`.
8. All eight ok is exit 0; anything else is exit 1 with the report. Only exit 0
   means approved.

The rules behind every condition, and the host adapter, are in
[approve.md](approve.md).
