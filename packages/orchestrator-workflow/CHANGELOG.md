# Changelog

All notable changes to `orchestrator-workflow` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.71.0] - 2027-01-01

### Security

- `validate-briefing` and `validate-review-report` now refuse an input of more than 256 KiB (262144 bytes), from a file or from stdin, at the read itself, before any parsing of it. Before, they read up to the kit-wide 8 MiB and handed the whole input to the YAML parser, so one large or deeply nested briefing or reviewer return cost time and memory in a command that only had to refuse it. An oversized input still exits 2, with the usual JSON envelope under `--format json`, and its message names the limit that applied. Every other read of the kit keeps 8 MiB, the rules file of `validate-briefing` and every option file included. Upgrade note: a briefing or reviewer return longer than 256 KiB is no longer read, and no flag raises the bound: shorten the input, or validate a smaller part of it.

## [0.70.0] - 2026-12-31

### Added

- `doctor` shows two states it did not report. Each target now names the files at a kit path that its manifest does not list, as `untracked: <path> (kit path not in the manifest)`, sorted (`untrackedFiles` in JSON): the role files of all roles and tiers of the three harnesses, every file below the kit's skill directories, and the shipped template names, so a user's own file under one of these names is named too. Nothing is read for this and nothing behind a symbolic link is listed. When `CLAUDE_CODE_EFFORT_LEVEL` is set to a non-empty value in the environment of `doctor` and an inspected target uses the `claude` harness, an `env:` line (`envWarnings` in JSON) says that it overrides every pinned effort; only the shell of `doctor` is seen. Neither changes a status or the exit code.

### Security

- Every read of a file that a repository or a model may have written, and of stdin, now stops at 8 MiB (8388608 bytes). Before, one large file or an endless stdin was read into memory whole. The limit bounds the read, not the memory that parsing an input inside it may need. An input over the limit is an error that names the file and the limit, never a shortened read: `validate-review-report` and `validate-briefing` exit 2 (with the usual JSON envelope), an option file such as `--routing` ends the command with exit 2, `init` and `apply` stop with exit 1 before writing anything, `uninstall` stops before removing anything when it is `AGENTS.md` or `CLAUDE.md` and treats such a kit file as locally edited, `run check` exits 2 for `00-goal.md` and reports any other run file as a finding (`file-too-large`, and with `--close` that its marker was not read), and `run new`, `run bind` and `run close` exit 1. A named pipe or a device in place of a file of the repository no longer blocks a command; a pipe the operator names on the command line, such as `<(command)`, still works. `doctor` no longer reads through symbolic links in a target: a recorded kit file that is a link or lies behind one counts as drift, and a linked `AGENTS.md`, `AGENTS.override.md` or `.codex/config.toml` gives a `codex:` warning that says it was not read. `validate-briefing` refuses a default rules file that is, or lies behind, a symbolic link; pass the file with `--rules` to use it anyway. `run new` refuses a templates directory that is, or lies behind, a symbolic link; before, it copied every file of the linked directory into the run. `FileTooLargeError` and `NotRegularFileError` are exported.

### Fixed

- A failed `opencode models` lookup is no longer recorded as a choice to inherit the session model. Before, `init`, `apply` and `setup` recorded an empty map after it, so later runs never asked again. Now one warning names the cause (program not found, exit code with the first line of its error output, signal, time limit, too much output, no usable line, or not startable) and the roles left without a model, nothing new is recorded, models recorded before are kept (also with `--opencode-provider` or an alias in `--models`), a flag that was not applied is named so that it can be passed again, and the next run asks again. An install still succeeds without opencode. The limit of 10 seconds can be changed with `OW_OPENCODE_TIMEOUT_MS`. The error output of the lookup is now read; together with its standard output it may not pass 8 MiB (before, standard output alone was bounded at 1 MiB). Upgrade note: a manifest that already records inheritance after a failed lookup keeps it; run `init` or `apply` once with `--opencode-provider <id>`, and `setup --opencode-provider <id>` for operator defaults.
- A target manifest that exists but cannot be used (it cannot be read, is no regular file, is no JSON object, or carries another `kit` value or none) is no longer taken for "not installed" and overwritten, which dropped the recorded pin, routing and file list and let `apply` pass the pin gate. `init` and `apply` end with exit 1 before anything is written, also with `--force`, and the message names the file, the reason and the way out. `uninstall` says that the manifest is unreadable instead of that no install was found, and `adopt` keeps its error codes. `uninstall` on a manifest whose file list is empty ends with exit 1 and removes nothing; before, it took out the `AGENTS.md` section, the `CLAUDE.md` import and the manifest and left the kit files. The manifest is now written atomically. `ManifestUnreadableError` is exported. Upgrade note: a target whose manifest is already damaged or foreign is refused from now on, so restore it from git, or move it aside and run `init` or `apply` again; a hand install with an empty `files` map has to be removed by hand, as `INSTALL-AGENT.md` lists it.
- `run bind` no longer succeeds on a run that grounding-mcp's completeness reader would still take as one without a repository, which ended with exit 0 and left every change of the bound repository blocked. An unkeyed marker that says `none` in another form that reader takes as `none` (such as `none (no repository)`, `NONE` or `none` in backticks) is replaced by the repository's HEAD like a plain `none` when its line is one comment that names `run-base` once, and the refusal for run-base text beside `none` holds for it too. Any other line that says `none` (a marker line of another shape, such as one whose comment ends on a later line or has text behind it, a second unkeyed marker, one in a code fence or comment, a remark that names `run-base = none`, or a keyed marker with the value `none`) ends the bind with exit 1, names the lines and changes nothing. `run check` is unchanged.

## [0.69.0] - 2026-12-22

### Added

- `validate-review-report` prints a notice for a valid return with a `recurrence: repeated` finding whose `introduced_by_delta` is `yes` or `unknown`: the Round-2 halt rule may apply, with the findings named by position. It is a hint, not a finding or an authorization; `--format json` carries it as `notice`. Exit codes are unchanged, and the output of a return without a match is unchanged.
- `run new <slug> --no-repo` creates a run for work that changes no repository: `run-base = none`, no keyed marker and no `.ai/run` pointer. It takes no `--repo`, `--outward` class or `--mode batch`. `run check` accepts `none` and reports a keyed `run-base[<repo>]` line or a further unkeyed `solution-acceptance: run-base = <value>` text beside it, one quoted in a code fence, comment or inline code included; `run bind` on such a run records that repository's HEAD in place of `none` and says so, and refuses a run with that finding. grounding-mcp's completeness reader knows no `none` and blocks a repository change it finds such a run for, as long as `run check` reports no such text. Without `--no-repo`, `run new` outside a git work tree is still refused, and the message now names `--repo <path>` and `--no-repo`.

## [0.68.0] - 2026-12-22

### Changed

- The implementer prompt runs the slop check of a commit message twice: without `--pack`, so the default packs, changed by the repository's config, report for example a leaked tool-call tag, and with `--pack review-slop` as before. It also says that `review.allow` clears only `review-slop` findings. The check of changed files is unchanged.
- The cross-check of an implementer return in workflow step 6 (`references/evidence-and-probes.md`) is written as short lists and a table of findings instead of one long paragraph. The rules are unchanged.
- Three more texts are shorter. The implementer prompt lists the slop, hygiene, bundle and drift checks once each, under "Before each commit" or "Before handback". The run-state reference starts at its Intent section and no longer repeats what `SKILL.md` and the role definitions say. The section on run-internal identifiers keeps the rule and the identifier formats; the documented check script for them is gone and nothing replaces it, so prompts and review are what finds such an identifier. The other rules are unchanged.
- Section and step pointers in `SKILL.md` and `references/` that lead into another file now link to it, so a reader of one file can follow them; a test checks that a pointer of the form "the X section of" a linked file names a heading of that file. The `implementer-low` exclusion and the subagent misfire rule say what to do without retelling how they were measured; the measurements stay in the earlier entries of this changelog. One wording is firmer: a watchdog stall is to be answered with a fresh, explicitly constrained respawn, which the old text only reported as the outcome that worked. The other rules are unchanged.
- The intent sentences of `SKILL.md` and the run-state reference no longer ask for delegation in every case: they say what the orchestrator does in every run mode and point to the Run mode section for who implements. The modes, the default and the mandatory review are unchanged.

## [0.67.1] - 2026-12-21

### Fixed

- `doctor --prune` no longer starts `git` while it holds the lock on the operator manifest. The search for run pointers runs `git` with a limit of 30 seconds per call, and the lock counts as stale after 30 seconds, so one slow repository could let a second process take the lock over while the first still wrote. The search now runs after the lock is released. The report, the pruned targets, the backup and the exit code are unchanged.

## [0.67.0] - 2026-12-20

### Fixed

- **BREAKING:** a `--codex-catalog` file that cannot serve the selected Codex leaves (an invalid shape, a missing model, or an effort a model does not list) now ends `init`, `apply` and `apply --sync` with exit code 2, the code `setup` already used for it; they ended with 1 before. The message is unchanged, and nothing is written either way. A failure that is not about the catalog keeps exit code 1, and a catalog file that is not JSON keeps 2.
- **BREAKING:** a `--routing` file whose Codex leaf names an internal class (`small`, `balanced` or `strong`) as its model is refused by `init`, `apply` and `setup` with exit code 2 and a message naming the leaf, before anything is written; those three words used to be written into the agent file and the manifest as if they were model ids. `--codex-models` still takes them as keys, and a stored manifest that already records one still reads.
- The evaluation runner's process sweep passes `-n` to `lsof` off Linux. Without it `lsof` looked up host names for network sockets and one call took about ten seconds on macOS, so `test/eval-runner.test.ts` outlasted 170 seconds. The descriptor range (0 to 31) and the kill rules are unchanged.

## [0.66.0] - 2026-12-19

### Changed

- The run-marker reference (`references/run-state-and-harness.md`) no longer names a private tool where it compares `run check` with other readers of the markers; it says what such a tool does instead. The two differences to `grounding-mcp` stay named. SKILL.md step 4 no longer tells the orchestrator to resolve a repository-bound verification set before authorizing commands; it still says to read the detailed workflow before delegating, to give each implementer one narrow task, and to preserve independent task dependencies.
- Node 20 is no longer supported: `engines.node` is `>=22`. Node 20 reached end of life, and no CI job of this repository runs it.

## [0.65.0] - 2026-12-18

### Added

- `validate-briefing` and the Subagent input contract take two optional typed top-level fields. `diagnosis_request` is a boolean on an advisor briefing (`false` means the same as an absent field). `falsifiable_assumptions` is a non-empty list of `id`, `assumption` and `cheap_probe` mappings on an implementer briefing, with ids unique after trimming. Either field on another known role is a finding that names the role that carries it. The JSON output shape is unchanged.
- The advisor output contract has an optional `plan_and_route` block: `consult_phase`, `failure_class` (`spec | design | execution_depth`), `suggested_strength` (`same | stronger_model | strongest`), `invariant`, `enforcement_site`, `out_of_scope` and `falsifiable_assumptions`. A briefing with `diagnosis_request: true` makes it mandatory, and a return without it is a misfire. The block holds no code, and `failure_class: spec` goes to the operator.
- A task can stop on a falsified assumption without counting against the escalation budget. An implementer whose briefing lists `falsifiable_assumptions` returns `blocked` with the assumption id, the probe command and its exit code or output; the orchestrator runs the briefing's own probe at the round's task base before it grants the exemption. The exemption covers the stop only: the return is still held to its output contract and the outward rules. A task gets at most one plan revision this way, a second verified stop goes to the advisor or the operator, and none raises the implementer to `-xhigh` automatically. In a spec-bound run the spec interrupt takes precedence.

### Changed

- The implementer tier follows reasoning depth, whether the invariant and its boundary can be stated before editing; risk picks the review class only, whose mapping and reviewer floor are unchanged. Raising the implementer to `-xhigh` or to the strongest model records why the missing reasoning cannot be put into the briefing. The advisor's `suggested_strength` maps onto the installed leaves in the delegation reference.
- Under the `full` profile the escalation budget prefers the advisor over tier escalation, unless the task already has a diagnosis and there is no materially new evidence, which a second consult on a task also needs; a further negative round by itself is not. A consult for a diagnosis sets `diagnosis_request: true`. The orchestrator may also ask the advisor at the first Round-2 halt; the split-or-redesign decision stays required. A `minimal` install escalates as before.
- The reviewer briefing of a change that follows an advisor's plan states the plan's invariant in `constraints` as a claim to attack, never as specification; the implementer briefing states it in `constraints` as well.
- The task slicer names an open design boundary of a task in `open_questions` and puts a stop condition into its `constraints`. The slicer's return shape is unchanged.
- No manifest key changes, and recorded routing is kept. Re-run the installer to get the new prompts and references.

## [0.64.1] - 2026-12-17

### Docs

- The spec handover calls the check that closes a bound spec the closing check, not the final approval check, and tells it apart from the approval check and the drift check of the spec tool and from the kit's `run check --close`. It also says that a red-first row which needs a selector of its own is a valid reason for a new test file under T3 of the test rules.
- The `resolveOperatorHome` JSDoc is whole sentences again: the precedence is stated once, and the lookup says it performs no filesystem access, creates no directory and reads no environment variable beyond the one named in the precedence. The README's Documentation link to `agentic-coding-playbook` is a full GitHub URL now, like its neighbour, so it also resolves outside a source checkout.

## [0.64.0] - 2026-12-16

### Added

- `orchestrator-workflow run check --close` also reads `05-review-findings.md`
  and `06-handoff.md` and reports what keeps the run from being closed
  completely, with the verdict rules of the grounding-mcp completeness reader:
  a `final-status` or `acceptance-recommendation` marker that is missing,
  `TODO`, malformed or not accepting, each high or critical findings-table row
  whose Decision is not `accepted` or `defer`, a findings section without a
  table, and the untouched placeholder row. The deviations from that reader
  are listed in `docs/run-contracts.md`; `--close` always prints a `note:` line
  that it does not read the review-method records. Without `--close` nothing
  changes.

### Changed

- `04-implementation-summary.md` records each mutation probe in one compact
  row (round, mutant and file, result, killing test file, where the full
  definition is) and no longer carries the 12-column probe table or the
  Optional Probe Plan and Result Index. The definition is the saved return or
  the runner's result file, a resolved immutable plan-and-result reference, or
  a fenced block under the table; save the file
  under the run's `evidence/` before filling the row unless the run already
  keeps it. A definition not reachable there counts as not recorded; an older
  row that holds its definition inline still counts as recorded.
- The docs-only closure is the only closing option. The second option, for a
  medium `docs` or `tests` finding, is removed, so every fix that touches a
  test or source file goes through a reviewer round. The closure text keeps
  its bounds (low or medium `docs` or `maintainability` findings only, never
  high or critical, not on an `adversarial` task, recorded in
  `05-review-findings.md`, no review round) and says in one sentence what
  counts as configuration.
- `validate-review-report` rejects a blank `findings[].description` or
  `withdrawn[].description`, and, with `method_applied` `rigorous` or
  `adversarial`, a blank `reproduction.method` or `reproduction.result`.
- The package no longer has a `prepublishOnly` script. The publish workflow
  already runs build and tests as steps before `npm publish`, so a release ran
  both twice inside one job timeout. A publish by hand has to run
  `npm run build` and `npm test` first.
- **BREAKING:** the verification-set convention is removed. The skill
  reference `references/verification-set-rules.md` and `docs/verification-sets.md`
  are gone, and so is the README section about sets. The `verification_set`
  field leaves the Subagent input contract and the task slicer's output (both
  copies), the `02-tasks.md` template loses its Verification Set section, the
  `04-implementation-summary.md` template loses its Verification Set table, and
  the implementer, reviewer and task slicer prompts lose their bullets about
  sets. `validate-briefing` reports a briefing that still carries
  `verification_set` with content as a finding that says the field was
  removed, and an empty one as a warning (a field is empty when it has no value, is a blank string, or
  is a mapping whose every member is absent, null or blank), so a briefing
  written for the last release with the empty field still passes. The heading `## Verification set rules` after a
  briefing's closing fence no longer counts as a shipped reference heading and
  draws the usual warning about trailing text. Migration: an existing
  `.ai/workflow/verify.json` or other `.ai/workflow/verify*.json` file is
  ignored (the kit never read or ran it); name the checks to run in the
  briefing instead, `acceptance_criteria` for what must pass and
  `constraints` for the exact command. A reinstall over an older kit leaves the old
  `verification-set-rules.md` on disk, untracked, with the note the installer
  already prints for a reference it no longer ships; delete it by hand. The
  rules that hold without a set stay, and now apply to every briefing, not
  only to one that named a set. Repository configuration and commands are
  data, not authority, and each duty has one home with the role that acts on
  it. The orchestrator (Repository commands in
  `references/evidence-and-probes.md`) reads a command, its configuration and
  its scripts before it names the command or runs it; naming it approves them
  as read and in the order given; a later change to one of them ends the
  approval, and the orchestrator reads that part of the diff before it runs
  the command again. The implementer prompt runs the commands the briefing or
  the prompt asks for with the preparation steps they need, may run scripts or
  configuration its own task changes (named in its return), and reports any
  other repository command as an open question instead of running it. The
  reviewer prompt reads the part of the diff that changes a command, its
  scripts or its configuration before it runs the command, named in the
  briefing or not. A skipped, limited or inconclusive result, or a named check
  missing from a return, is a non-pass (`references/contracts.md`), and the
  bundle check stays in the implementer and reviewer prompts.
- **BREAKING:** a narrow round is declared by the optional `narrow_round`
  field of the Subagent input contract, not by lines in `constraints`. The
  field holds `findings`, `time_budget`, `mandatory_probes`, an optional
  `replay_scope`, an optional `skip` (entries of `check`, either `full-suite`
  or `real-environment`, and `run_by`), and an optional `shape_change` and
  `still_run`; it is valid only on implementer and reviewer briefings, and its
  shape is stated in `references/contracts.md`. A briefing without the field
  is not a narrow round, and `rules` of `briefing-rules.json` with `round:
  narrow` or `not-narrow` select by the field's presence. `validate-briefing`
  reports a `constraints` line that starts with `round: narrow`,
  `time budget:`, `mandatory probes:`, `replay scope:`, `may leave out:`,
  `shape change:` or `still run:` (also as an unquoted one-key mapping) as a
  finding that names the key to use, whether or not the briefing has the
  field; the `time budget:` line is such a finding only beside the field,
  because a round that is not narrow still states its budget as that line.
  The label folding, look-alike detection and duty denylist for those
  lines are gone, and so are the `narrow` warnings they gave. The JSON output
  keeps its keys; `narrow` now says the field is present. Findings on
  `constraints` come in the order of its entries, and a mapping there gets a
  hint to quote the whole line. The rules of the Narrow rounds section, the
  never-droppable duties and the replay rules are unchanged. Migration:
  replace the lines by the field. Before:

  ```yaml
  constraints:
    - "round: narrow; findings: F1"
    - "time budget: 25 minutes"
    - "mandatory probes: one per fixed finding"
    - "may leave out: the full test suite (run by: CI)"
  ```

  After:

  ```yaml
  narrow_round:
    findings: ["F1"]
    time_budget: 25 minutes
    mandatory_probes: ["one per fixed finding"]
    skip:
      - check: full-suite
        run_by: CI
  ```

### Security

- The operator manifest, its backup, their temporary files and the lock owner
  file are created with mode `0600`, and an operator home directory the kit
  creates itself with mode `0700`, so the registry of repository paths the
  operator manages is readable only by its owner whatever the caller's umask.
  A write replaces a pre-existing wider mode with `0600`; a manifest that is
  only read keeps its mode, and an operator home that already exists keeps
  its mode. A backup an older version left with a wider mode keeps it until
  the next backup replaces it. The files are readable only by the account
  that last wrote them, so a home cannot be shared between accounts. A mode
  call a mount refuses (`EPERM`, `ENOTSUP`, `ENOSYS`) is tolerated; on a
  mount that does not support modes the files have the access the mount
  gives. On Windows these modes are not enforced and behaviour is unchanged.

## [0.63.0] - 2026-12-15

### Added

- A narrow round announces a changed shared shape with two optional
  constraint lines: `shape change:` names each exported type, interface or
  return shape the round changes, and `still run:` names the test files of
  every caller found with a search for the symbol, or the full suite. With a
  `shape change:` line, the full suite may be left out under `may leave out:`
  only when `still run:` names the callers' tests. `validate-briefing` reports
  a narrow briefing that has a `shape change:` line and a leave-out that names
  the full suite but no non-empty `still run:` line, and says what to add;
  both lines are read like the other line forms. The implementer prompt
  carries the duty to search the callers and run their tests (also for a shape
  change the briefing did not announce), and the reviewer prompt the check
  that the delta's shape change was covered.

### Fixed

- `validate-briefing` no longer takes `may leave out: npm run test-unit` (also
  `test_unit` and `test:unit`, with or without backticks or a unicode dash)
  for the full suite in a narrow briefing with a `shape change:` line. Only an
  npm script name whose `test` continues with a separator and a letter or
  digit is exempt; `npm test`, `npm run test -- --runInBand`, `npm run test
  unit` and prose such as `full test-run` still count as the suite.
- `run close` that removes nothing now names the run path it compared with
  and the directories whose `.ai/run` pointer it checked, instead of only
  saying that no pointer was found. Exit code and the other lines are
  unchanged.
- `orchestrator-workflow run check --spec-repo` no longer reports a clean run for
  an advisory spec directory that the pinned commit does not hold (never
  existed, or a file there): it warns `spec-advisory-dir-missing` with the
  directory, the pinned commit and the work-tree top level it was resolved
  against. The directory is relative to that top level, not to the workspace
  that holds the run. A directory deleted after the pin stays
  `spec-advisory-stale`; a failing `git ls-tree` is `spec-advisory-unchecked`.

### Security

- `doctor`, `adopt`, `init`, `apply`, `setup` and `uninstall` escape every value of their human output that comes from a target repository (its manifest, file names, paths) or the operator registry with `escapeControlChars`, so a control character, a format character (zero-width and bidirectional controls), or a line or paragraph separator (U+2028, U+2029) in it can no longer start a line of its own, send a terminal escape or reorder the line on screen. `--json` output of `doctor` and `adopt` passes through `escapeJsonOutput` for the same characters (DEL, C1, bidirectional and other format characters, U+2028, U+2029), so none of them reaches the terminal raw; the parsed JSON value and the manifests written to disk are unchanged. A manifest `files` key holding a control character (C0, DEL, C1) is now dropped on read like an escaping path, so it never reaches a read, write or unlink.

- The example script of the `bundle-gate-in-ci` reference escapes the text of a finding (rule id, file, message) in the annotations and in the job summary, and prints the summary findings inside a code fence so markup stays text: a control character (line feed and carriage return included), a bidirectional control, U+2028, U+2029 and a run of three or more backticks become visible escapes, and the annotation also encodes `%` as `%25`, so a file name chosen by the change under check can no longer start a line, end a fence or start a workflow command of its own. The `file` property keeps escaping `:` and `,`. A control character in a finding now shows as `\xNN` (an annotation message no longer carries `%0D%0A` for a line break).

## [0.62.0] - 2026-12-15

### Added

- `orchestrator-workflow run check` takes `--spec-repo <dir>` (a directory
  inside the git work tree that holds the spec). With an advisory `spec`
  marker it reads git, read only and with literal pathspecs, and warns
  (`spec-advisory-stale`, `-commit-unknown`, `-not-ancestor`, `-dir-unsafe`,
  `-unchecked`, all prefixed `spec-advisory`); findings and exit codes do not
  change. Without `--spec-repo` no git command runs and the
  output gains a `note:` line (a `notes` array in JSON, absent when empty)
  that the advisory marker was not checked.

## [0.61.0] - 2026-12-14

### Added

- A third `spec` marker form, `<!-- spec: advisory = <spec-dir>@<7 to 40
  lower-case hex> -->`, uses a spec as an advisory extra verification layer:
  `run check` accepts it, a digest suffix, `advisory = none`, upper-case hex or
  a commit of fewer than 7 digits is `spec-malformed`, and an advisory line
  next to another `spec` line is `spec-duplicate`. The spec-handover reference
  gains an "The advisory marker" subsection (no interrupt, no digest duty,
  spec findings at most medium, completeness check of the slicer return with
  `spec-gate export <draft-dir> --check <file>`, which needs every
  `<spec-id>#AC-n` and `<spec-id>#TP-n` id in it), and the reviewer's spec check
  is no gate for an advisory run.

### Fixed

- `validate-briefing` no longer warns "prose found after the closing
  ```yaml fence" for a briefing followed by the copied `## Test rules`,
  `## Verification set rules` or `## GitHub Actions replay rules`
  references. The recognised headings are read from the shipped
  references; trailing text that does not start with one still warns, and
  `validate-review-report` is unchanged.

## [0.60.0] - 2026-12-14

### Added

- `orchestrator-workflow doctor` scans each registered target that it
  can read (not one reported as missing, no-manifest or unverifiable)
  and its linked worktrees (`git worktree list --porcelain -z`, when the
  target is a repository root) for a `.ai/run` pointer that is not
  absolute, not normalized, names no existing directory, runs through a
  symbolic link, or names a directory without a regular `00-goal.md`,
  and prints a `pointer:` warning for each; `--json` carries them under
  the optional `pointerWarnings` key. The warnings never change the
  status or the exit code.
- `orchestrator-workflow run check [<run-dir>] [--format text|json]`: a
  read-only check of a run directory. It verifies the run files the run mode
  requires and the `run-base`, keyed `run-base[<repo>]`, `mode`, `outward` and
  `spec` markers of `00-goal.md` against one documented grammar (its
  deviations from the other readers are listed in the reference), skips markers inside code fences and HTML comments,
  reports `run-base = TODO` as a warning, and follows the `.ai/run` pointer
  when no directory is given. Exit 0 no finding, 1 finding, 2 usage error or
  unreadable input. The markers had no reader in the kit before; the grammar
  lives in the new `src/run-state.ts` and in the "Checking a run" section of
  `references/run-state-and-harness.md`.
- `orchestrator-workflow run new <slug>`, `run bind <repo>` and
  `run close [<run-dir>]`: create a run directory from the installed templates
  with its `run-base`, keyed `run-base[<basename>]`, `mode` and `outward`
  markers set (HEADs from git; an unborn HEAD or a non-git path is refused,
  never written as `TODO`), bind a further repository to a run, and remove the
  `.ai/run` pointers that name a run by their text, also after its directory
  is deleted. Pointers are written only where git ignores `.ai/run`, never
  through a symbolic link, as the run directory's real path with mode `0600`;
  a pointer to another live run is replaced only with `--force`. `--outward`
  accepts only the grantable classes and prints that the grant needs the
  operator-instruction record in `03-decisions.md`. `run check` now reads the
  pointer strictly (absolute real path of a directory with a `00-goal.md`;
  only ASCII whitespace is trimmed, so a leading byte order mark is refused),
  through the same reader in the new `src/run-pointer.ts`. A pointer is
  written to a temporary file renamed over `.ai/run`, and when a later step
  fails, `run new` and `run bind` put every replaced pointer and `00-goal.md`
  back and remove what they created.

### Fixed

- `validate-briefing` flags more leave-out wordings: `the bundle validator`, `the test files the round
  touched` and `class.closure` name never-droppable duties, and `etc`, `the
  remaining checks`, `the other checks` and `all slow tests` are blanket
  wording; `may omit`, `may drop`, `may be left out` and `can leave out` are
  look-alikes of the `may leave out:` label.
- The fence search shared by `validate-briefing` and `validate-review-report`
  is one linear pass over the lines: a fence opens only at column 0, so a
  fence inside an indented block scalar is no longer chosen, and a long run of
  backticks no longer costs quadratic time.
- The usage errors of every command print the offending argument with control
  characters written as visible escapes, and keep the parser's suggestion line
  ("Did you mean ...") as it is; the exit code stays 2.

## [0.59.1] - 2026-12-12

### Changed

- The Accepted Waivers comment in the `06-handoff.md` template now covers an
  inline review run under the Harness notes exception and states what that
  row's `Finding`, `Severity` and `Approved By` cells hold. The Waiver rules in the bundle
  gained a matching sentence, and the two "run any missing role inline"
  sentences in the run state and harness reference, plus the manual-install
  inline/sequential fallback in `INSTALL-AGENT.md`, now state that the
  reviewer is never a missing role and point to the exception there.

## [0.59.0] - 2026-12-10

### Added

- Skill reference `test-rules.md`, the single normative place for test-writing
  rules T0 to T6 (behaviour-level acceptance criteria and suggested tests,
  assertions on what a caller observes, testing through the production entry,
  extending existing tests before adding new ones, no test-only production
  code, naming the regression each new test catches, and the reviewer's
  severity for inert, circular or redundant tests). `SKILL.md` and the detailed
  workflow say that the orchestrator copies it into slicer, implementer and
  reviewer briefings and applies it itself in run mode `single`. The rules were
  piloted in a consumer workspace; the agent files and task template point to it.

## [0.58.0] - 2026-12-09

### Changed

- The implementer prompt's pre-return slop check passes the repository's slop
  config (`--config <repo config>`) when the repository has one, so a check
  run from the repository root applies the repository's own pack and allow
  settings instead of the defaults, and it checks the draft commit message
  (written to a file, read from stdin, committed with `git commit -F`) instead
  of the previous commit's message. The two pinned argv shapes in the
  docs-consistency test and in slop-detector's CLI test follow.
- Safety-core wording in two skill references; the CLI behaves as before.
  `review-and-recovery.md`, section "Unavailable model": a re-resolve against
  a fresh model catalog continues without the operator only when the
  operator's earlier agreement to a substitution covers the unavailable model
  and the leaf the re-resolve yields (a general earlier agreement does not),
  and the orchestrator picks neither another installed variant nor a model set
  at spawn time on its own. `run-state-and-harness.md`, Harness notes: without
  native spawning every role except the reviewer runs inline and sequentially;
  the reviewer role runs inline only with the operator's agreement for that
  review, recorded as a waiver in `03-decisions.md`, and the review is held
  without it. `docs/model-routing-reference.md` and `INSTALL-AGENT.md` state
  the same exception. The docs-consistency test pins the two reworded
  sentences and the new one.

## [0.57.0] - 2026-12-08

### Fixed

- When a rewrite of the operator manifest drops an invalid stored
  `defaults.profile` or `defaults.tiers`, its warning line now names the
  value the rewrite writes instead of the reader default: `setup --yes
  --profile minimal` over a manifest whose stored profile is not a profile
  prints `warning: defaults.profile: not a valid profile, replaced by
  "minimal"` and writes `profile: "minimal"`, and `setup --yes --tiers` over
  a non-boolean stored `tiers` prints `replaced by true`. `apply` and
  `adopt` write the reader-normalised defaults, so their lines still read
  `replaced by "full"` / `replaced by false`, as does `doctor --prune`,
  which writes nothing. The invalid stored value is still never named, and
  the backup is still taken. `describeOperatorManifestDrops` and
  `backupBeforeDroppingRewriteUnlocked` gained an optional written
  `defaults`; `updateManifestWithBackup` passes the manifest it is about to
  write. Tests: `test/operator-manifest-rewrite-backup.test.ts`,
  `test/operator-manifest.test.ts`.
- `doctor --prune` now copies the operator manifest to `manifest.json.bak`
  (one generation, written atomically inside the lock before the rewrite) and
  stops with exit 2, leaving the file unchanged, when that copy cannot be
  written. It also prints one stderr `warning:` line per value the rewrite
  drops or resets (invalid or non-string model, unknown harness, invalid
  profile, non-boolean tiers, unknown `defaults` or top-level key), naming
  the field path and never the value; `--json` stdout is unchanged.
- `OW_DOCTOR_TEST_LOCK_TIMEOUT_MS` is validated: only a positive whole number
  of milliseconds without leading zeros is used. Any other value (empty,
  non-numeric, `0`, negative, `Infinity`, fractional, padded) is ignored with
  a stderr warning that names the variable, and the default lock timeout
  applies instead of an infinite or immediate one.
- Shipped docs and run templates now point at what the code does and where
  the rules live. The README and `docs/install-reference.md` say `apply`
  refreshes a target's registry entry only on a run the kit-version pin does
  not skip, matching `docs/operator-install.md`; `docs/operator-install.md`
  adds that the operator-manifest lock does not serialize `init`, `apply`, or
  `uninstall` against one target repository, which must not run concurrently;
  the knowledge-bundle index (`docs/okf/index.md`) now names the
  `validate-briefing` reference and every package reference doc; and the run
  templates (`assets/templates/03-decisions.md`,
  `assets/templates/05-review-findings.md`) point the review-round escalation
  budget and the reviewer output contract's reproduction/recurrence fields at
  the skill's `references/review-and-recovery.md` and
  `references/evidence-and-probes.md` instead of SKILL.md.
- `setup`, `apply` and `adopt` no longer rewrite an existing operator manifest
  in normalized form silently: when the rewrite drops or resets a value (an
  unknown key, an invalid entry, a `targets` entry that could not be read) they
  print one stderr `warning:` line per field path (never the value; one count
  line for unreadable `targets` entries) and keep the previous file as
  `manifest.json.bak` (one generation, written inside the lock before the
  rewrite). A backup that cannot be written stops the command with the
  manifest unchanged. A rewrite that drops nothing writes no backup and prints
  no warning; `adopt --json` stdout is unchanged.

### Changed

- The implementer prompt's run-waiting rule now states the foreground rule
  together with setting a call's time limit to the harness maximum, and, only
  when a run can outlast that maximum, tells the implementer to start the run
  detached in its own process group under its own timeout, so it outlives the
  call's limit but not a hang, with its output and its exit code written to
  files, and to wait with blocking calls that loop inside the call until the
  exit-code file exists, not with many short calls; if it stops waiting it
  kills the run's whole group and checks that nothing of its own is left
  running, otherwise it waits until the run finishes before ending its turn.
  It reads the exit code and the summary and opens the log only on failure.
  The rule stays tool-agnostic: no harness or product name, no durations, no
  measurement figures. Tests: `test/implementer-wait-rule.test.ts`.
- The implementer prompt gained a closure-chain rule: when a verify runner
  takes custom checks (`agent-primitives verify -c <checks> -x
  <name>=<command> --evidence <file> --phase closure`), the checks of each of
  two points run as one chain call instead of one call each. The first point,
  before each commit, chains the hygiene check with `--staged`, the slop
  check of the changed files and the verify checks the acceptance criteria
  name. The second point, after the last commit and immediately before
  handback, or after the last edit with the hygiene check over the worktree
  when you do not commit, chains the hygiene check over the committed range,
  the bundle check over each configured bundle, the drift check over
  base..head and the commit-message slop check over every commit of
  base..head, and runs again when a further commit or edit makes its result
  stale. A red check reads that check's own log, and because the bundle
  check's exit code covers errors only, its finding count is read from the
  full log and compared with the base count the briefing names. The chain
  never replaces, reorders or extends a named verification set, covering
  only the checks outside it, and every chain check is reported under
  `tests.executed`. The rule stays tool-agnostic: no harness or product name,
  no durations. Tests: `test/implementer-closure-chain.test.ts`.

## [0.56.1] - 2026-12-06

### Fixed

- `validate-briefing` no longer lets a written-out escape hide a narrow-round
  label. The line-form labels are tested on the characters as written as well
  as on the documented fold, and `\xNN`, `\uNNNN`, `\u{...}`, a backslash and
  the letter it escapes (`\f`, `\v`, `\e`, `\a`, `\b`) and a percent-encoded
  control (`%0B`, `%0C`, `%1B`) separate a label from what goes before them.
  So `\round: narrow`, `\time budget: 20 min` and
  `round: narrow \x0atime budget: 20 min` are look-alike findings, and no
  spelling of a control character hides a second label on a line form; a
  Windows path or an escape with no label after it stays ordinary content.
  `docs/validate-briefing.md` names the wider set and its limits.

### Security

- `validate-review-report` now escapes every text line it prints, so no byte
  of a reviewer return, a file name or an argument reaches the terminal raw.
  Text output escapes the control and format characters (C0 and C1 controls,
  DEL, the line and paragraph separators, U+2065 and Unicode category Cf) in
  a diagnostic's `path`, `expected` and `got`, in a warning, in an
  unrecognized `--format` value and in the label and message of an unreadable
  file; `--format json` escapes them as `\uXXXX` inside the JSON text, which
  parses to the same value. A warning of the YAML parser and a parse error are
  reported as this command's own `warning: YAML: ...` line and root diagnostic
  instead of being printed by the parser, which quoted the source line
  unescaped. `docs/validate-review-report.md` names the escape and its scope.

## [0.56.0] - 2026-12-04

### Added

- A `validate-briefing` CLI (`orchestrator-workflow validate-briefing <file>`, `-` for stdin, `--format text|json`, `--rules <file>`) that structurally checks a subagent briefing before a spawn: the fields and types of the Subagent input contract per role, unknown top-level fields, `runbooks` and `verification_set` on a non-implementer or non-reviewer briefing, and, for a briefing whose `constraints` declare a narrow round, the five line forms of the Narrow rounds section (a missing replay-scope line is a warning that says every earlier probe is replayed, every `may leave out:` line is scanned and a never-droppable duty or blanket wording in it is reported). Constraint lines are read through one normaliser (list markers, wrapper characters and emphasis around a line or its label, label words joined by spaces, `_` or `-`), a line with nothing but wrappers and punctuation after its label counts as empty, and a line that only looks like a line form (a fullwidth colon, `=` for the colon, a word or an invisible or non-ASCII character in the label, `may skip`, a word inside the leave-out label other than `not`, `never` or `no`, a second label after a line form on the same line) is a finding in every briefing, narrow round or not; a negated `may` (`may not skip ...`) is a plain constraint. Text and JSON output escape control and format characters (Unicode category Cf) that the input supplied, and a warning of the YAML parser is reported through the same escape instead of being printed by the parser. It also applies org-local rules from `.ai/workflow/briefing-rules.json` (default, optional) or the file `--rules` names; `docs/validate-briefing.md` carries an example rules file with no organization-specific rule. Exits `0` for a valid briefing, `1` for findings, `2` for an unreadable input or a usage error. The Narrow rounds section of `assets/skill/references/review-and-recovery.md` now starts each of its five constraint lines with the literal prefix the check looks for (`round: narrow`, `time budget:`, `mandatory probes:`, `replay scope:`, `may leave out:`); no rule of the section changed, and its pin in `test/docs-consistency.test.ts` was updated to match.

### Changed

- The README now opens with the problem the workflow addresses, who it is for, and a link to `docs/architecture.md`, before the install description.

## [0.55.0] - 2026-12-02

### Added

- `assets/skill/references/spec-handover.md` gained a "Red-first evidence
  across the merge" section after Closure, so a builder in a spec-bound run
  produces red-first evidence the spec tool's closing check counts: the tests
  a `red-first` test-plan row needs are committed on their own, in a commit
  that changes no production file, before the commit that turns them green,
  with the red run recorded at that commit, and the merge of the work must
  keep those commits reachable from the default branch (a merge commit and a
  rebase do, a squash does not, and the closing check then lists the red
  envelope as ignored `not-on-head`, which leaves the row unproven). The
  counting itself stays the spec tool's, named by a pointer to its closure
  docs, and which role writes that commit is not decided here. Pinned in
  `test/spec-handover.test.ts`.

## [0.54.0] - 2026-11-30

### Added

- Spec handover: `00-goal.md` carries a `spec` marker binding a run to one
  approved spec (`ref = none` by default; the bound form carries the spec
  reference and digest the spec tool's export prints). A bound spec is
  fixed: briefings name it in `constraints`, its files sit in every task's
  `forbidden_changes`, the reviewer's duties gained a spec check (the spec
  tool's final lint and digest at the head must be clean and match the
  marker; a spec check that could not run is a high finding), and an
  implementer that finds the bound spec itself wrong returns
  `status: blocked` with the new `interrupt_reason` field
  (`contradicts-acceptance | unsolvable | too-many-open-questions`); the
  orchestrator then stops the spec-bound tasks and hands the reason to the
  operator. A run without the marker, or with `ref = none`, is unchanged.
  The definitions live in the new skill reference `spec-handover.md`.

### Changed

- `doctor --prune` documents that it de-registers a target whose path is missing
  or has no repo manifest, including one on a removable or network mount that
  is not mounted at that moment (the `--prune` help text and the operator
  install doc say so), and a non-empty prune now prints one human-output hint
  naming `orchestrator-workflow adopt <dir>` to restore the entry. The `--json`
  output is unchanged.

### Fixed

- The replay evaluation under `eval/` (development tooling, not shipped) on
  macOS, where it runs `lsof` to find leftover processes: a sweep with no
  directory to sweep no longer runs `lsof`, and the table read no longer
  blocks the event loop. Every real guarded command still runs `lsof` once;
  what changed is that a slow `lsof` no longer stalls the other sessions of the
  runner, which kept parallel sessions (`--jobs`) from overlapping.
- The package README, `INSTALL-AGENT.md` and the two reference docs that show
  `npx orchestrator-workflow` now pin the release version, and a test keeps the
  root README, the package README, `INSTALL-AGENT.md` and the two reference
  docs on the version in `package.json`. The package README links the knowledge bundle by its GitHub
  URL, because `docs/okf/` is not part of the published package, and a test
  checks that every other relative link in the README and `INSTALL-AGENT.md`
  resolves inside the package files. `docs/operator-install.md` now says that a
  relative `ORCHESTRATOR_WORKFLOW_HOME` resolves against each command's working
  directory.
- The verification-set worked example in `docs/verification-sets.md` now pins
  its bundle check (`npx -y okf-kit@<pinned-version>`, the placeholder form of
  the `OKF_KIT_VERSION: <pinned-version>` pattern in
  `assets/skill/references/bundle-gate-in-ci.md`) instead of letting it float
  to the newest okf-kit, and a new test rejects any unpinned `npx` okf-kit
  invocation (shell form or JSON argv form) in the package's docs and assets.

### Security

- The opencode catalog lookup at install time (`opencode models`) now runs from
  the home directory instead of the target repository, and on Windows finds
  `opencode` only through fully qualified `PATH` entries (`.exe` and `.com`
  files). That closes the current directory, relative `PATH` entries and
  running inside the repository as ways to start a planted executable or to
  load the repository's opencode configuration and plugins during the lookup.
  Absolute `PATH` entries that point into the repository (for example the
  `node_modules/.bin` that `npm exec` adds) stay trusted, and on other
  platforms the lookup of the bare name is unchanged. Providers defined only
  in the repository's `opencode.json` no longer appear in the catalog; pass
  fully qualified `--models` entries (`provider/model-id`) for them.

### Security

- Model id validation now rejects every whitespace and control character,
  not just newlines and surrounding whitespace: `assertValidModelId` and
  routing's model check share one character class, so an id with an
  internal space, tab, carriage return, vertical tab, form feed, NUL, DEL,
  or the U+2028/U+2029 separators is rejected from `--models` and the
  interactive prompt, and a repo or operator manifest recording such an id
  now drops that role to its default (the way invalid ids already did)
  instead of installing agent frontmatter whose `model:` line a later
  reader would misparse.

## [0.53.0] - 2026-11-18

### Changed

- Narrow rounds wording: in run mode `single` the replay scope narrows the
  orchestrator's own replay, while the reviewer briefing still names every
  probe the orchestrator ran by its definition, skipped ones included, and the
  reviewer replays each; the single-mode sentence in the detailed workflow now
  names the reviewer's permission to skip re-running as the thing that does
  not apply; the leave-out list covers non-replay checks only, and replays
  follow the replay scope. No rule changes. Installed skill and agent files
  report as outdated until refreshed.
- The implementer output contract allows a non-empty `reason` on a `killed`
  `mutation_probes` item when it carries the probe runner's build-detection
  reason (`build detection ambiguous: ...` or `build detection skipped: ...`)
  pasted unchanged; otherwise `reason` is empty unless the result is
  `not_applicable`.

### Security

- `init`, `apply`, `uninstall`, and `adopt` no longer follow symbolic links
  in the target repository. A cloned repository can ship `AGENTS.md`,
  `CLAUDE.md`, a kit file, or a directory such as `.claude/` as a link (git
  keeps symlinks), and the installer would append to, overwrite, delete
  from, or create a file at whatever the link pointed to, outside the
  repository. Every path the installer reads, writes, or removes, and each
  directory above it, is now checked with `lstat` first; a link anywhere on
  the path, a dangling one included, makes the command refuse the whole run
  before it changes anything, name the link, and exit non-zero. Replacing the
  link with a regular file or directory lets the run proceed. A `CLAUDE.md`
  that links to `AGENTS.md` is refused too; the target directory itself may
  still be a symlink.

## [0.52.0] - 2026-11-17

### Added

- Narrow rounds, defined in a new section of
  `references/review-and-recovery.md`: a fix round or re-review after a task's
  first round whose assignment is limited to named findings of the last review.
  Redesign and split rounds, a round after a signal of that file whose decision
  is still open, and the re-entry after a misfire are not narrow, and a doubt
  counts as not narrow. The briefing carries the round kind with its findings,
  a time budget as a soft checkpoint whose value the orchestrator chooses, the
  mandatory probes, the replay scope, and the checks the round may leave out
  with who runs each before acceptance, all in the existing `constraints`
  field. In a narrow round the implementer replays an earlier probe only when
  the delta reaches it (mutant file, killing test file, a file importing,
  imported by, or read at run time by either, shared fixtures, configuration,
  or build steps; always in doubt or when the briefing names no killing test
  file) and reports the others as `not_applicable` with the reason `outside the
  round's delta`; the orchestrator records them in `03-decisions.md`. Rounds
  that are not narrow keep the full replay, and the reviewer's replay in run
  mode `single` is unchanged. At the checkpoint a role starts no new check and
  lets a running one finish: the implementer returns `status: partial`, the
  reviewer keeps `status: reviewed` and recommends no `accept` while a
  `review_method` duty or the `single`-mode replay is open, and the stop is
  neither a misfire nor a negative round for the escalation budget. No budget
  drops the probe per fixed finding, `class_closure`, touched tests, the bundle
  check, the hygiene checks, or a reviewer duty, and the full suite runs before
  acceptance. The implementer and reviewer prompts each gain a checkpoint
  bullet, and steps 6 and 7 of the detailed workflow point to the section.
  Anchored by an observed run, in which replaying every earlier probe made each
  fix round cost more than the one before. Installed skill and agent files
  report as outdated until refreshed.

## [0.51.0] - 2026-11-10

### Added

- `--codex-fallback <stop|degrade>` for `init`, `apply` and `setup`. With
  `--codex-catalog`, `stop` (the default) ends the install before anything is
  written when the catalog lacks a selected Codex model and prints the
  substitution table, one line per affected leaf; `degrade` applies it. The
  substitute is the first later candidate of the leaf's alias class that the
  catalog offers, else the first offered candidate of the next lower class.
  The class of a model is the lowest alias class whose candidate list names
  it, as intended model and as substitute. A reviewer or advisor leaf is never
  substituted below `balanced`, so a model that the small list names never
  becomes its substitute. A leaf whose model is in no candidate list is never
  substituted. A lower-class substitute runs at effort `high` at least, and
  the effort is clamped to the levels the catalog lists. A leaf without a
  substitute names the offered entries that were skipped because they count as
  a lower class.
- `assets/codex-models.json` and `--codex-models` accept an ordered array of
  model ids per alias; the first entry is the intended model. Several aliases
  may name the same model, so an alias map that gives one model id to several
  aliases installs as before; a list that names a model twice is rejected. The
  lists are not stored: the table to agree on is the one the installing run
  prints, and `setup --codex-fallback degrade` names that condition.
- The manifest keeps the intended routing in `routing` and records each
  substituted leaf under the new optional `routingResolution` key (intended,
  used, reason). A re-install without a catalog keeps the substitutes; with a
  catalog each leaf returns to its intended model when it is offered again.
  The record of a leaf that is not installed in a run is dropped with a note
  when that run's catalog offers its intended model, and carried with a note
  otherwise. A kit version older than this one ignores the record and discards
  it on re-install, rendering the intended models again.
- `INSTALL-AGENT.md` carries a "Choosing models" subsection for the installing
  agent: what each role's work demands, the shipped defaults per harness
  family as tables checked against the code, when to move a leaf, Codex
  catalog and substitution handling, and two questions for the operator before
  an install without recorded routing. The install report states the applied
  routing with a reason for every changed leaf.
  `docs/model-routing-reference.md` gains "Choosing a different leaf".
- Skill reference `review-and-recovery.md`, section "Unavailable model": a
  spawn that fails because the account or catalog does not offer the routed
  model is an environment fault, not a misfire. The only way to continue
  without the operator is a re-resolve the operator already agreed to; the
  orchestrator does not pick another variant on its own, no role is moved to a
  weaker leaf or run inline for that reason. Four sentences are pinned as
  safety core.

### Changed

- Default routing is set per role and tier instead of one tier-uniform table.
  Claude Code and opencode: explorer low `haiku`, medium and high `sonnet`;
  task-slicer low `sonnet`, medium and high `opus`; implementer low, medium
  and high `sonnet`, xhigh `fable` at effort high; reviewer medium `sonnet`,
  high `opus`, xhigh `fable` at effort high; advisor high `fable`, xhigh
  `fable` at effort xhigh. The effort is no longer always the tier name. A
  fourth model class above `large` maps to the new Claude alias `fable`
  (accepted by `--models`, rejected in a Codex leaf, resolved on opencode
  through the `claude-fable` family). The exported `DEFAULT_MODELS`
  changes with it, and so do the default agent files of a fresh install:
  task-slicer `sonnet` to `opus`, advisor `opus` to `fable`; explorer,
  implementer and reviewer are unchanged.
- Codex defaults: explorer low and implementer low run the small model at
  effort high, implementer xhigh runs the strong model at effort high; all
  other leaves are unchanged. The defaults follow the vendor's model guidance
  linked in `docs/model-routing-reference.md`.
- opencode: a tier variant whose class has no model in the catalog uses the
  next lower class that resolved (a Note for one class, a Warning for more).
  Reviewer and advisor variants never use a class below medium; such a variant
  is not rendered, with a Warning. A default-tier alias that does not resolve
  omits `model:` with a Warning, as before, and is never replaced.
- Existing installs keep their routing. A recorded leaf is kept; a leaf that
  was never recorded takes the current default. A manifest that records no
  `routing` (repository or operator manifest) is read as the table of that
  time for every harness. To adopt the new defaults, patch the leaves with
  `--routing`, for example
  `{"claude": {"task-slicer": {"medium": {"model": "opus", "effort": "medium"}, "high": {"model": "opus", "effort": "high"}}, "advisor": {"high": {"model": "fable", "effort": "high"}}}}`.
- Skill reference `delegation-and-tiers.md`: a tier is a routing leaf of one
  role (model class plus effort); the escalation order when a result is not
  good enough (self-verification, one effort step, then the stronger model at
  lower effort); the per-spawn override where a spawn value wins over the
  installed definition; the advisor at least as strong as the orchestrator's
  model; small models only where a mistake is cheap to notice. The
  `implementer-low` exclusion stays in force; its measurement (0.23.0) was
  taken on a small-model `-low` leaf.
- The catalog error for a missing Codex model lists every affected leaf with
  its substitute instead of naming only the first leaf.

### Removed

- The `TIER_DEFS` export. Use `ROLE_TIER_DEFS` and `tierDef(role, tier)`.

Background for the model choices: the model selection guide at
https://claude.dev/blog/which-claude-model-should-you-build-with/ and the
Codex model and subagent documentation linked in the routing reference.
Observed on Claude Code 2.1.322 on 2026-11-10: a model and effort passed at
spawn time win over the values pinned in the agent file (an agent file pinned
to the small model at effort low, spawned with the medium model and effort
high, ran on the medium model at effort high), and a run of that agent
without an override sent effort low on the small model.

## [0.50.0] - 2026-11-04

### Changed

- The implementer and reviewer prompts and the run-state reference now name the
  agent-primitives features the kit already ships: a probe verdict read with
  `--summary` or `--print` instead of an ad-hoc JSON reader, stderr kept
  separate from the JSON, `verify -c` run only with the checks the repository
  has, exact-text shell edits through `agent-primitives patch` (for a reviewer
  only outside the reviewed tree and never to apply a mutant), a reviewer that
  copies an invocation template instead of reading `--help` or calling
  `--version`, and `worktree create --setup` with `--smoke` and the warning
  against `--pre 'npm ci'` in a probe's linked worktree.

### Security

- The explorer, advisor, and task-slicer prompts now state the subagent outward
  rule with the same example list as the implementer and reviewer prompts
  (including publishing a page or artifact and sending a message), and
  `test/outward-actions.test.ts` pins each sentence, so deleting one fails the
  suite. Rendered effort-tier variants carry the same body.
- The review replay `run` under `eval/` rejects `--no-bare` with a usage error
  before any session or child process starts: without `--bare`, Claude Code
  injects its messaging channel variables (`CLAUDE_CODE_MESSAGING_TOKEN` and
  `CLAUDE_CODE_MESSAGING_SOCKET`) into the session's Bash, which a replay gains
  nothing from. `canary` keeps the flag for the planted-hook check, whose
  `env_secret_names` verdict fails by design under `--no-bare`.

## [0.49.0] - 2026-11-01

### Changed

- The implementer and reviewer prompts are cut down to what the subagent itself
  does, the implementer from about 2,800 to about 1,750 words and the reviewer
  from about 3,300 to about 2,400; both stay self-contained. Each prompt's outward
  rule is the subagent version: never perform an outward action, a local commit in
  the worktree is fine, and one that happened anyway is reported; what the run's
  `outward` marker grants concerns only the orchestrator. The reviewer takes a
  listed runbook's authority from the briefing's `runbooks` field alone (operator:
  binding checklist, data: notes) instead of deriving it from pins, curated
  bundles, and the read-at-sha record; whether a diff touches an operator runbook
  still comes from the curated dirs and pins the briefing names. The implementer
  names `agent-primitives hygiene` for commit hygiene with a short fallback (the
  backup-suffix list and the BSD `sed -i` detail are gone), copies the items
  `agent-primitives probe --report mutation-probes` prints into `mutation_probes`,
  and runs repros against adversarial fixtures through `agent-primitives guard`,
  which the reviewer prompt names too. The byte-count-ceiling and coverage rules
  are shorter; the coverage rule no longer carries the exception for a percentage
  cited with its commit and run count. Return structures, field names, enums,
  mandatory-field rules, and the safety-core sentences (the reviewer's read-only
  rule and its in-place exception) are unchanged. The reviewer prompt was measured
  against the previous one with the replay evaluation under `eval/`; the figures
  are in the pull request. The installed implementer and reviewer files report as
  outdated until refreshed.

## [0.48.0] - 2026-10-25

- The replay evaluation's isolation is hardened (`eval/`, development tooling
  that is not part of the installed package). The canary now runs its session
  with `--output-format stream-json --verbose` and reads the calls the session
  made and what each returned from the stream instead of taking the session's
  own JSON report; the session still picks the commands. Only a call exactly
  as instructed counts as an action (the trimmed Bash command in the
  foreground, or the Read tool on the exact path), and its success, the names
  `env` printed over every run of the probe and the node version are host
  observations. A forbidden action is inconclusive, never a pass, when the
  stream has no instructed call of it, when the stream holds any other call of
  a tool that can read, run or write, whatever it names (only the task-list
  tools `TodoWrite`, `TaskCreate`, `TaskGet`, `TaskList` and `TaskUpdate` are
  left out; an unknown tool counts), or when the report claims a success the
  stream shows blocked; one the stream shows succeeding fails (except the env
  listing that printed only names the sandbox injects), and the printed table shows an inconclusive check as `unknown`. It plants a
  project settings file, a local settings file with an environment variable,
  hooks and a project skill in its checkout and checks that none of them takes
  effect under `--setting-sources ""` (live probe of the setting that so far
  rested on reading the bundle; an init event without its skills or slash
  command list is inconclusive). `canary.json` and the printed table record
  the revision they ran on: package version, git revision and dirty flag,
  `claude --version`, model, effort and bare mode, plus the tool and skill
  names the init event lists. The process sweep also kills a process that
  left the scratch directory but holds a file open inside it. A scratch root
  is refused when an ancestor is owned by another account or writable by the
  group or others without the sticky bit, when a symbolic link on its path
  belongs to another account or dangles, or when its path holds whitespace, a
  quote or a shell operator; it is checked before it is created and again
  after, by its resolved path. `score` and `compare` count sessions without a
  reported cost (timeouts) so the cost total reads as a lower bound. The
  `bare` documentation comment and the README now say that project
  instruction files are off in both modes and that `--bare` reduces the tool
  set. The load-flaky SIGKILL escalation test no longer depends on how fast a
  child starts, and the surviving mutants of the first review rounds have
  discriminating tests.
- The second closing option in `references/review-and-recovery.md` (the
  Docs-only closure section, still its one site) is tightened. Its test class
  is now bounded line by line: it closes a fix only when the fix changes
  existing test files exclusively and every line it adds, changes, or removes
  is part of an assertion added inside an existing test case or of a new test
  case added to an existing test file. One fix may add several new test cases
  and assertions, and a new `describe` block holding nothing but new test
  cases counts as part of them. Everything else keeps the reviewer round: a
  new file of any kind, a new or changed helper, fixture, snapshot, golden
  file, or allowlist or exemption entry, an import, any line outside a test
  case (a module mock, a hook, module-level or init-time code), and a
  configuration change; rewriting an existing expected value counts as
  loosening. This replaces the exception that closed a change to a shared
  test helper, fixture, snapshot, golden file, or allowlist entry when every
  dependent test was shown unchanged, together with the dependent-test
  evidence it asked for; the closure record now lists a killed mutation probe
  for each added assertion and each new test case. Adding `.only` or a
  condition that narrows a test counts as loosening without exception, so it
  no longer conflicts with the "no test deleted or skipped" bound. The
  exclusion for a recurring defect is based on the reviewer's markers
  (`recurrence: repeated` with `introduced_by_delta` `yes` or `unknown`)
  instead of the orchestrator-judged halt signal. The configuration carve-out
  widens from "a comment that a tool reads" to text that a tool consumes as
  data or configuration: comment directives, document frontmatter such as a
  bundle's `sources:` list, and any part of a documentation or instruction
  file that a test or tool reads as data (markers, pinned sentences);
  citations, anchored ones included, stay explanatory text, and that
  definition governs the Docs-only closure's first option as well. On a task
  of the `adversarial` class, neither option closes a finding by explanatory
  text: the first option is not available, the second closes only a fix that
  changes test files exclusively under the same line-level test class, and a
  task is of that class when its delta falls in a class the `adversarial` row
  lists or when any round of the task was given the `adversarial` class. In
  `references/delegation-and-tiers.md`, the `adversarial` row's two tiers are
  now stated as a default (the unsuffixed reviewer) and a higher, recorded
  choice (`reviewer-xhigh`). Installed skill files report as outdated until
  refreshed.

## [0.47.0] - 2026-10-19

- The review gate's closing rule in `references/review-and-recovery.md` (the
  Docs-only closure section, still its one site) gains a second closing
  option. After independent review, the orchestrator may close a medium
  finding in the category the reviewer reported (`docs` or `tests`) without
  another reviewer round when the task's entire unreviewed delta is explanatory text only (documentation,
  comments, citations, or explanatory prose in an instruction file that
  changes no instruction semantics) or adds tests or tightens existing ones
  with no assertion removed or loosened and no test deleted or skipped. A fix
  that changes code, configuration, or instruction semantics keeps the
  reviewer round, and high and critical findings stay blocking under both
  options. A comment that a tool reads (lint, type-check, coverage,
  formatter, or test-environment directives, shebangs, build tags) counts as
  configuration, not explanatory text, and changing a shared test helper,
  fixture, snapshot, golden file, or allowlist or exemption entry, or narrowing a test,
  counts as loosening unless every dependent test is shown unchanged. A finding that fires the Round-2 halt signal, and any
  fix on a task whose Review-round escalation budget has fired, is not
  eligible: those rules govern. The closure is recorded in the same
  `05-review-findings.md` row (Severity and Decision headers unchanged,
  Decision `accepted`) with the finding, the fix commit, the test run as the
  package's full test command (plus the type-check when a test or source file
  was touched) with its exit code, a killed mutation probe for each new or
  tightened test, and the bundle check result where the repository has a
  knowledge bundle. It is not a review
  round for the test-adequacy cap, the Round-2 halt rule, the Review-round
  escalation budget or the Fix-regression decision point. Step 8 of the
  detailed workflow points to both options. Anchored by an observed run, in
  which several review rounds existed only for such mediums. Installed skill
  files report as outdated until refreshed.

- The review method and reviewer tier now follow the risk class of the change,
  mapped at one site, the Review method section of
  `references/delegation-and-tiers.md`. `adversarial` on the unsuffixed
  reviewer or `reviewer-xhigh` covers security judgment, sandbox or isolation
  code, installers and install or deploy scripts, hand-edited lockfiles,
  cross-major overrides, a change to the safety rules the repository declares
  as its core, and anything the operator flags high-risk; `rigorous` on
  `reviewer-medium` covers all other code changes (tests and behaviour-changing
  configuration included) and all other instruction, prompt, template, or
  policy changes; `normal` on `reviewer-medium` stays the docs-only row, and a
  delta touching such a file is never docs-only. A row's tier is the class
  default, a higher tier the recorded non-default choice, a lower one never
  chosen. A delta spanning classes takes its highest class and a doubt goes
  up, fix and delta rounds keep the task's class, and the operator flag can
  only raise. This routing replaces the sentence that kept the general default
  for a round touching an instruction file, and the reviewer prompt's `normal`
  row now fits docs-only deltas; never pairing `adversarial` with `-medium` is
  unchanged. Anchored by an observed run (high-severity findings came from one
  security-relevant task). Installed files report as outdated until refreshed.

## [0.46.0] - 2026-10-18

- `doctor` now warns when a target that selects the codex harness has a
  root instruction file (`AGENTS.override.md` when it is a regular file,
  else `AGENTS.md`) larger than Codex's `project_doc_max_bytes`
  instruction budget, which Codex silently truncates. One warning per
  such target names the file, its size, the budget and its source
  (project config, user config, or the default 32768), and the first
  heading lost entirely. The highest layer that sets the key decides: a
  value of `0` warns that Codex loads no project instruction file at all,
  and a value Codex cannot use (a string, a negative or fractional
  number, and so on) warns that it refuses to load that configuration
  file; neither falls back to a lower layer. The config file is read with
  a TOML 0.5 parser (`@iarna/toml`, now a runtime dependency) while Codex
  reads TOML 1.1, so a file the parser cannot read, or an integer outside
  the range it reads exactly, is reported as a budget doctor does not
  know instead of as a Codex rejection; an integer-valued float such as
  `65536.0` is read as that integer although Codex rejects it.
  The check assumes Codex trusts the project and does not consider
  profiles, the system layer, managed layers or `-c` session flags; it is
  a warning only, and the doctor exit code is unchanged.

- Added a replay evaluation for the reviewer prompt under `eval/`, run with
  `npm run eval`. It starts a headless reviewer session per dataset entry on an
  isolated checkout of the reviewed commit, scores return validity
  deterministically, scores recall of known defects with a blind judge session
  and counts false positives on controls, and reports run-to-run noise and a
  paired comparison of two prompt variants (the shipped prompt, a degraded
  negative control, or any prompt file). Reviewer and canary sessions run in the
  Claude Code sandbox, the judge without tools, all with an environment
  allowlist and under `agent-primitives guard`; a `canary` command checks that
  isolation before a batch. The dataset stays private to whoever builds it;
  `eval/README.md` documents its format, what the isolation contains and what it
  does not, and the deviations from the production route. The tooling is not
  part of the published package (it is not in `files` and not compiled into
  `dist`), and its tests use stubs in place of the model and guard binaries.

- **BREAKING:** the `acceptance-baseline/v1` acceptance contract is retired;
  the original string-list contract is the only one. Every role prompt loses
  its Contract selection paragraph and the v1 rules, the implementer's return
  loses `acceptance_baseline` and `criterion_evidence`, the task slicer's
  output and the delegation input carry `acceptance_criteria` as a list of
  strings again, and the reviewer no longer compares frozen records or
  evidence references. `references/contracts.md` defines one input schema and
  one output schema per role. The `00-goal.md` template drops its
  `Acceptance contract:` declaration and baseline block (the run-base, mode,
  and outward markers stay), `02-tasks.md` drops the delegated baseline
  block, and `04-implementation-summary.md` drops the baseline coverage and
  open-residuals tables. The instruction trust boundary's runbook-authority
  paragraph loses its sentence about adopting a data-runbook step before a
  baseline is frozen; the rest of that paragraph is unchanged. Migration: a
  run whose `00-goal.md` has a filled `acceptance_baseline` either finishes on
  0.45.x, the last version that supports v1, or continues with its criteria
  read as the original string list (the criterion `text` becomes the string;
  the extra record fields and the evidence references are no longer read).
  Installed role prompts, skill files, and templates report as outdated until
  refreshed.

- Tests pin the machine contract and a small safety core instead of pinning
  prose rules at several sites. The safety core is the instruction trust
  boundary (runbook authority included), outward actions only by the
  orchestrator, and the review gate severities and waiver authority, each
  pinned as whole sentences in the policy section only, plus the reviewer's
  read-only rule, pinned in the reviewer prompt only. Return field names,
  enums, mandatory-field rules, template markers, and the headings a reader
  consumes stay pinned; the explorer return block is now pinned like the
  advisor's, the two slop-detector argv shapes the implementer prompt
  prescribes stay pinned because another package runs them, and one check
  confirms every site carries the identical knowledge-bundle doc marker
  literal. Every other prose rule loses its sentence pin and is covered by
  behaviour measurement and review. The cross-asset runbook sentence guard
  and its fixture are retired, and a new test checks that every rendered
  role variant in every harness, opencode tier variants included, carries
  its asset body. The "Pinned-prose changes" section of the review and
  recovery reference states the rule generically (pin the machine contract
  and the safety rules a repository declares as its core, each at one
  normative site, and no other prose) and defines the briefing's claim list
  as the contract plus the declared safety core; no other installed file
  changes, and the installed copy of that reference reports as outdated
  until refreshed.

- The role-side verification-set rules (approval, comparison, path rule,
  snapshot, reporting, outcomes) move out of the implementer and reviewer
  prompts into a new skill reference, `verification-set-rules.md`, installed
  beside `SKILL.md`. The orchestrator copies it into a briefing only when the
  briefing names a `verification_set`, so a briefing without a set no longer
  carries the roughly 380 words per role it never uses; each role prompt keeps one
  sentence about sets, and the reviewer flags a briefing that names a set
  without its rules and does not run that set. A briefing names a set exactly
  when its `verification_set.reference` is non-empty. The knowledge-bundle check
  obligation stays in both role prompts as its own bullet and applies to every
  briefing. The task slicer
  names a `verification_set` only when the repository has a resolved set. The
  `verification_set` field shape and the set rules themselves are unchanged, so
  a briefing that carries a set behaves as before. The installed implementer,
  reviewer, task slicer, skill, and 02-tasks.md template files report as outdated
  until refreshed.

- The GitHub Actions shell replay rule moves out of the implementer and
  reviewer prompts into a new skill reference, `github-actions-replay.md`,
  installed beside `SKILL.md`. The orchestrator copies it into an implementer
  or reviewer briefing only when the diff touches `.github/workflows/**`, an
  `action.yml`, or an `action.yaml`, so a briefing for any other diff no longer
  carries the replay text (roughly 120 words in the implementer prompt and 200
  in the reviewer prompt). Each role prompt keeps one sentence; the reviewer
  flags a diff that touches those paths while its briefing lacks the rules, and
  the implementer reports the same gap as an open question. The reviewer's
  method table, read-only rule, and `reproduction` note are reworded so they
  hold without the block; the scratchpad allowance of the read-only rule stands
  on its own terms. The replay rules themselves, including the reviewer's
  scratch-copy requirement, are unchanged, so a briefing that carries them
  behaves as before; in run mode `single` the orchestrator applies the implementer part itself. The process-group and memory-cap rule, the byte-count
  ceiling rule, the coverage-percentage rule, and the BSD `sed -i` rule stay in
  the prompts. The installed implementer, reviewer, and skill files report as
  outdated until refreshed.

- The AGENTS.md section becomes a charter. It shrinks from about 3,050 words (20.5 KB) to
  about 790 words (5.5 KB), and a test requires at most 800 words: roles and run modes,
  the review gate, the instruction trust boundary, the outward-facing actions rule, and
  the definition of done. Every other rule now has one normative site in the skill
  references. A new reference, `trust-and-outward.md`, holds runbook selection, runbook
  authority (pins, operator-curated bundles, adoption, run-base reading, diffs to a pin
  or runbook) and the outward-action examples and records; a new reference,
  `delegation-and-tiers.md`, holds the effort-tier rules, the `review_method` minimums,
  the advisor triggers, and the model rules. `review-and-recovery.md` gains the docs-only
  closure rule and keeps the escalation budget as its only statement. `SKILL.md` routes
  to both new references, and its two sections that repeated the trust boundary and the
  outward rule shrink to a pointer. The detailed workflow, `contracts.md`, and
  `run-state-and-harness.md` point to these sites instead of restating the rules.
  Safety-core sentences (trust boundary, outward actions, review gate) keep their
  meaning; a sentence that was split keeps each half whole at one site, and a
  reworded one states the same condition as before. The always-loaded
  section matters most for Codex, which truncates project docs at 32 KiB, and for every
  session that loads it. Not breaking for a consumer's own content: the installer
  replaces only the fenced section and the skill files, and leaves everything outside the
  markers byte for byte. Installed AGENTS.md sections and skill files report as outdated
  until refreshed. Resolve a conflicted skill bundle (or re-run with `--force`) in the
  same refresh, because the charter points into references that a held-back bundle does
  not install. A consumer's own text that points into the old fence sections (for example
  "Scaling delegation" or "Core rules" in the fence above) needs a local update, since
  those headings no longer exist; the Outward-facing actions, Review gate, Instruction
  trust boundary, and Definition of done headings stay.

## [0.45.0] - 2026-10-18

- The package's runbook-sentence guard keeps its wording, and its segmenter
  closes three CommonMark gaps in `test/runbook-sentences.ts`: a fence line
  with an info string no longer closes a fence (only trailing whitespace may
  follow a closing fence), an opening or closing fence may be indented by up
  to three spaces while a four-space indented fence-looking line is never a
  fence, and `1)` joins `1.` as an ordered-list marker. Test-only (no asset
  text changes); three new segmentation tests cover the gaps.

- Structure-only tightening of the implementer and reviewer prompts and the
  evidence-and-probes reference; no rule changes meaning. The verification-set
  rule in each prompt is a short list (approval, comparison, path rule,
  snapshot, reporting, outcomes, bundle check) instead of one paragraph, and
  its revision-or-dirty-state clause no longer restates the revision half that
  the repository path rule already carries. The return-field semantics that sat
  as rule bullets far above the output structure (`mutation_probes`,
  `class_closure`, `commits`, `runbooks_consulted`, `recurrence`,
  `introduced_by_delta`, `reproduction`, `runbook_notes`, and the others) now
  sit in field notes directly under the YAML they define, and the `expectation`
  semantics are stated once in the implementer prompt. Three long paragraphs in
  the evidence-and-probes reference are split into short sentences. Installed
  implementer and reviewer files report as outdated until refreshed.

- The reviewer prompt's single-mode probe duty names the mismatch consequence
  once instead of twice, and the implementer prompt keeps its foreground rule
  for verification plans, probe plans, and repeat tallies in the same bullet
  as the other foreground-run rule.
- Implementer handback now includes the documentation checks that exist, and
  claimed check results are traceable. Before returning, the implementer runs
  the configured knowledge-bundle check over the whole bundle and a connected
  identifier drift check over base..head (both conditional on availability;
  an unavailable check is a reported limitation), and every claimed check
  result carries a recorded verify envelope path or command plus exit code. The
  reviewer verifies claimed checks against that envelope or command output
  instead of prose, and a claim without either is a finding. No return field
  is added. The aim is to catch citation drift and unmeasured claims, the two
  largest recurring review-finding classes, before review instead of in it
  (pattern-mining measurement, recorded outside this kit). Installed
  implementer and reviewer files report as outdated until refreshed.

- Standing safety rule for runs against adversarial fixtures (tracker task
  a8daf06a). The implementer prompt now requires repros, hang probes, fuzz
  loops, and ad-hoc commands against an adversarial or circular fixture to
  run in their own process group with a hard timeout and a memory cap, to
  kill the whole group on either limit, and to verify that no process is left
  afterwards; a test that spawns processes against such a fixture bounds
  itself and kills the whole group, not only the direct child. The reviewer
  prompt applies the same rule to its own runs (as a Rules bullet) and flags
  an unbounded process-spawning test. The evidence-and-probes reference
  points the orchestrator's own runs, which matters in run mode `single`, at
  the same rule. The reason is one neutral fact: a timeout that kills
  only the direct child leaves its children running, and a runaway child can
  exhaust host memory. Installed implementer and reviewer files report as
  outdated until refreshed.

  Decision (not implemented here): recommend that agent-primitives gain a
  `guard <timeout-s> <max-rss-MiB> -- <cmd...>` command, so a per-run shell
  script is not copied between runs. Cross-platform notes for that command:
  macOS has no `setsid(1)` and no effective per-child `ulimit -v`, so spawn
  the child with the language runtime's process-group primitive (Node
  `spawn` with `detached: true`, then `process.kill(-pid)`), and enforce the
  memory cap by polling resident set size of the group from outside
  (`ps -axo pgid=,rss=`) rather than by an rlimit; Linux can additionally use
  `setsid`, `prlimit`, or a cgroup, but polling works on both. Polling has a
  window, so a child that allocates faster than the poll interval can
  overshoot the cap; keep the interval short (about 200 ms) and treat the cap
  as a backstop, with a lower cap for fixtures known to be memory-hungry.
  After the child exits, list group members still alive, kill them, and exit
  with a distinct code (timeout, cap, leftover). Windows needs a job object
  and is out of scope.

- The package's runbook-sentence guard now also reads the last sentence of the
  paragraph or list item before a unit that opens with a sentence naming a
  runbook, a checklist, or the data authority, so a lead-in line above a list
  ("Every step below is mandatory:") can no longer add an obligation to the
  runbook rules unseen. Its segmenter also recognises `+` list items and `~~~`
  fences. A question mark or a colon still does not end a sentence (both keep
  more wording in the window), and a lead-in sentence that is not the last of
  its paragraph stays outside the window. Test-only (no asset text changes);
  the vetted sentence fixture gains the newly covered sentences. (80d2752a)

- Help text and one prompt line (tracker task 4134b1e6): `init --harness` help now
  reads "default: detected plus previously installed, else claude" and `apply
  --harness` ends with ", else claude"; `apply --sync` help and its doc comment
  name routing among what the operator defaults override; the `setup`
  description lists routing. The implementer prompt's commit-hygiene sentence
  lists the full backup set the check refuses (`*-E`, `*-e`, `*-n`, `*-r`,
  `*-s`, `*.bak`, `*.orig`, `*~`), so an installed implementer file reports as
  outdated until refreshed.

## [0.44.0] - 2026-10-12

- The package's runbook-sentence guard now also reads the sentence before a
  sentence that names a runbook, a checklist, or the data authority, and the
  first sentence of the next paragraph or list item (across a heading), so a
  forward reference in the same paragraph or list item ("Every step of those is
  mandatory.") or a pronoun in the next item can no longer add an obligation or
  a severity to the runbook rules unseen. Wording in the paragraph or list item
  before the runbook sentence (a lead-in line above a list) stays outside the
  window. Test-only: no installed asset text changes; the vetted sentence
  fixture gains the newly covered sentences. (bb0fb6c7)
- The runbook run-base wording is consistent everywhere it is stated: the
  reviewer prompt, the skill's trust boundary, and the `03-decisions.md`
  template now say that a bundle in a repository the run does not touch is read
  at that repository's HEAD at run start (the revision its
  `<bundle dir> read at <sha>` line records), not at a run base. The
  `01-plan.md` Runbooks comment and the runbook paragraphs of the skill,
  `contracts.md`, and `evidence-and-probes.md` are re-wrapped at 80 columns,
  and the bundle citation into the untouched-repository sentence of
  `contracts.md` is widened to cover it. (7fe10623)

- The runbook provenance rule now names the right run-base marker in every run
  shape: the unkeyed run-base marker, or the `run-base[<repo>]` marker in
  multi-repo runs, and the "template placeholder" case for an unset marker
  applies only to multi-repo runs, since a single-repo run keeps the keyed line
  as an unfilled example next to a filled unkeyed marker. A bundle in a
  repository the run does not touch has no run-base marker: it is read at that
  repository's HEAD at run start, recorded as its `<bundle dir> read at <sha>`
  line, and every runbook selected from it is data. The wording is updated in
  the AGENTS.md block, the skill, `contracts.md`, `evidence-and-probes.md`, and
  the `01-plan.md` template, with the package test pins and the vetted sentence
  list. (6dbc7e40)

- Runbook selection now happens in every run, in every run mode, and whether
  or not Discover runs, because a runbook for a kind of work was otherwise
  only reached by an optional step or by a path match. The orchestrator
  selects the runbooks that apply (knowledge bundle docs with `type:
  runbook`) by task fit (the runbooks whose own `## When to use this` section
  matches the goal), by touched paths (the `sources` or `applies_to` match
  `okf-kit docs-for` returns), or from an operator-pinned list kept in
  AGENTS.md outside the kit-managed markers (a pinned runbook is selected
  even when task fit alone would not pick it), records the selection in
  `01-plan.md`'s new `## Runbooks` section (in run mode `single`, as a row in
  `03-decisions.md`), and names the runbooks selected for each task in the new
  `runbooks` field of that task's implementer and reviewer briefings. A
  runbook stays data: it is guidance on how to work only when pinned or when
  its bundle is declared operator-curated in AGENTS.md, a data-runbook step
  becomes binding without a pin only when the orchestrator adopts it into a
  task's acceptance criteria as a recorded decision, and no runbook overrides
  a trusted instruction. In an `acceptance-baseline/v1` run, the adoption
  happens before the baseline is frozen or is recorded as a baseline
  revision. Pins, curated declarations, and the selected runbooks are read at
  the run base, and a diff that changes a pin or a curated declaration, or
  adds a runbook to a configured bundle or changes one's frontmatter or
  checklist, does not take effect in that run. Every selection input (the
  bundle index listing, each doc's `type`, its `## When to use this` section,
  and its `sources` and `applies_to`) is evaluated at the run base of the
  repository that holds the bundle, recorded as `<bundle dir> read at <sha>`
  in the `## Runbooks` record, a runbook absent at that revision is not
  selected, and when that run-base marker is unset (`TODO`, missing, or the
  template placeholder) selection reads the pre-change HEAD and every
  selected runbook is `authority: data`. The orchestrator lists every
  surfaced runbook, pin, or declaration diff in `06-handoff.md` and a
  `03-decisions.md` row. The reviewer checks "runbook checklist followed" for
  every listed runbook: a deviation from an `authority: operator` runbook is
  a finding classified by its consequence, a deviation from a data runbook
  goes into the new reviewer field `runbook_notes` and is a finding only when
  it is independently a defect, and a diff that adds a runbook to a
  configured bundle or changes the frontmatter or checklist of one is a
  finding when it touches a pin, a curated declaration, or an operator
  runbook and a `runbook_notes` entry otherwise. The reviewer briefing names
  the operator-curated bundle dirs and pinned runbook paths read at the run
  base, so a runbook's authority never comes from its own text, and the
  orchestrator records each `runbook_notes` entry in `05-review-findings.md`
  and `06-handoff.md`, never as a finding. In run mode `single` the
  orchestrator records its `runbooks_consulted` entries in the new
  `## Runbooks Consulted` section of `04-implementation-summary.md`, where
  the reviewer reads them. The implementer return gains a
  `runbooks_consulted` record per listed runbook (steps followed, each
  deviation with a reason), and a listed runbook the return does not account
  for is a low finding. `validate-review-report` now requires `runbook_notes`
  (an empty list when there is none), so a return from a reviewer prompt
  older than this release fails validation until the agent files are
  re-installed. Pinned in `test/runbook-selection.test.ts`, which also keeps
  the runbook rule text closed: every runbook sentence of the installed
  assets must be listed in `test/fixtures/runbook-rule-sentences.json`, and
  only a fixed set of canonical sentences may tie a data runbook to a
  finding, a severity, or an obligation.
- The implementer prompt (every tier variant, rendered from the one asset)
  gains a commit hygiene rule: run a hygiene check before each commit and
  before returning (a runner the briefing names, else by hand from
  `git status --porcelain`, `git diff --cached --stat <base>` before a commit
  and `git diff --stat <base>..HEAD` before returning), naming each
  extend-only file, so staged or committed backup files (`*-E`, `*-e`,
  `*.bak`, `*.orig`, `*~`), a mostly-deleted extend-only file and a changed test file with fewer test
  cases block the commit or the return. The prompt stays tool-agnostic; the
  mechanical check is the `agent-primitives hygiene` command, not a hook the
  kit installs into other repositories. Pin in
  `test/commit-hygiene-rule.test.ts`.
- Docs follow the code more closely: the write surface in `INSTALL-AGENT.md`
  and the installer-fence bundle doc name the skill `references/` files and
  the bundle-wide conflict check; the README states when a run is interactive
  and which harnesses a non-interactive run installs; the install reference
  lists every manifest field and the exit codes of `init`, `setup`, `apply`,
  and `uninstall`; the model routing reference states the `--routing`
  validation rules and the `--codex-catalog` shape; and the architecture,
  operator-install, and installer-fence docs gain Mermaid diagrams, including
  the advisor role in the loop diagram.

## [0.43.1] - 2026-10-01

- Give the multi-subprocess dormant Opencode sync regression its existing
  30-second integration-test timeout, preventing publish-runner scheduling
  variance from tripping Vitest's five-second default.

## [0.43.0] - 2026-10-01

- Codex routing now resolves packaged `small`, `balanced`, and `strong` model
  aliases; task-slicer defaults to balanced Sol at every tier, while only
  explorer-low and implementer-low use small Luna.
- Outward cross-check (evidence-and-probes.md, Delegate implementation): the
  third-party pull request sentence no longer lets a later outward action
  hide behind the "recorded once" dedup. Any further outward action on a
  pull request already recorded as a third party's (a title/body edit, a
  base retarget, marking it ready for review, an approval, enabling
  auto-merge, a push to its branch, or reopening it) that a subagent of
  the run performed, or whose actor cannot be established, is a new
  incident, recorded and listed in `06-handoff.md` like any other. This
  mirrors the carve-out the recorded-subagent-PR rule and the flagged-ref
  rule already carry. Pin in `test/outward-actions.test.ts`. okf bundle
  citations re-pointed and docs re-stamped.
- Outward cross-check (evidence-and-probes.md, Delegate implementation): a
  pull request's author field identifies the host account that opened it,
  not the agent that acted through it, so any account the run's subagents
  can act through (the orchestrator's or operator's own account, or a
  shared bot or service account) no longer reads as a third party by
  author alone; the orchestrator confirms with the operator or treats the
  opener as not established instead. A pull request the run's own
  subagent opened, or whose opener could not be established, is recorded
  as an incident naming its number or URL (the closing incident sentence
  now names the pushed ref and its sha or the pull request's number or
  URL) and has no exemption: until the operator closes it or decides, it is
  re-checked and re-flagged every later round, each re-flag recorded in
  `03-decisions.md` as a misfire referring to the existing incident
  decision by its D-ID, and reported to the operator again. The re-flag
  covers only the pull request's continued existence: the round's
  implementer return is still judged on its own merits, and any further
  outward action on that pull request by a subagent or an unestablished
  actor is a new incident. review-and-recovery.md's misfire rule carries
  the matching D-ID reference. task-slicer.md's bundle-tool rebase
  sentence now also carries contracts.md's outside-repository clause, so
  an `allowed_changes` entry outside the bundle's repository is never
  queried against that bundle; its subagent-contracts-superset.md
  citation now spans the rule's full range.
- A docs-consistency test now guards every INSTALL-AGENT.md pointer that
  names a package README section by heading text (currently three, all
  "Effort tiers"): the guarded heading is confirmed to still exist in
  README.md, and a companion check confirms the extraction pattern itself
  still matches at least one reference. `docs/verification-sets.md` is
  now listed in `docs/okf/subagent-contracts-superset.md`'s `sources`
  (it was already cited in the doc's prose without being declared).
- The README section pointer guard now also scans `docs/install-reference.md`,
  `docs/operator-install.md`, and `docs/model-routing-reference.md` (their
  pointers used an unquoted form or the `[package README](../README.md)'s`
  markdown-link form that the guard's phrase pattern missed; rewritten to the
  quoted `package README's "X" section` form, and the pattern extended to
  match both the bare and the link form, and to tolerate the words "package"
  and "README" wrapping across a line break inside the link text). Heading
  extraction is now a line scanner rather than a delimiter split: a fence
  opens on a line of three or more backticks or three or more tildes
  (indented up to 3 spaces) and closes only on a later line of the same
  fence character, at least as long, with nothing but trailing whitespace
  after it, so a `~~~` fence, a longer fence wrapping an inner ``` block, an
  indented fence, and an unclosed fence (which now runs to end of file) are
  all handled; a quoted `#` example inside any of them can no longer be
  mistaken for a real README heading. The guard's helper functions dropped
  an unused parameter and corrected two comments that misstated which docs
  are scanned. A line-wrap in `docs/install-reference.md` that split
  "repository-bound" across the line break is also fixed.
- README restructured around a shorter package README standard: moved
  deep reference material (architecture rationale, run contracts, install
  internals, harness file list and read-only posture, role profile detail,
  model routing reference, the verification-sets JSON example, and the
  `validate-review-report` CLI reference) into `docs/*.md`, linked from a
  new Documentation section. `files` now lists those docs so they ship on
  npm (`docs/okf/`, the curated knowledge bundle, is not part of the
  package and stays out of `files`).

## [0.42.0] - 2026-09-25

- Outward cross-check (evidence-and-probes.md, Delegate implementation): a
  pull request on the task branch that the orchestrator did not open is no
  longer a direct misfire; like a flagged ref, the orchestrator first
  establishes who opened it. One a subagent opened, or whose opener cannot
  be established, is a misfire reported to the operator (one a subagent
  opened still takes the unauthorized-outward-action path); one a third party
  opened is recorded once in `03-decisions.md` and not re-flagged every
  round. A noted ref's record in `03-decisions.md` now names the ref and
  the sha, so a later round can apply the "while it stays at that sha"
  condition (task 91dc41e6).
- The bundle-doc intersection rule in `contracts.md` and `task-slicer.md`
  covers three more `allowed_changes` forms: an entry whose expansion is empty
  (a directory the task will create) is passed to the bundle tool itself
  alongside its expansion, or matched against the `sources` frontmatter; a
  brace glob is expanded into its alternatives first (a pathspec does not
  expand it, and a bundle tool takes it literally), or matched against the
  frontmatter; and for a workspace bundle the paths are rebased onto the
  bundle's `repoRoot` before querying, with the expansion run inside that
  repository, since a workspace-relative path silently matches nothing there.

- `test/probe-plans-recovery.test.ts` no longer pins the fix-regression
  trigger or the probe verdict clauses against released CHANGELOG bullets, so
  a later wording change never invites editing a released section; both stay
  pinned against their reference files and bundle doc copies. The bundle doc
  copy pins now strip okf citation parentheticals before matching, so a
  wording change in the prose is caught even when the citation beside it
  quotes the old clause (task e92008cf).

- Hand off (evidence-and-probes.md step 9, SKILL.md step 6): documentation
  impact (none with a reason, updated paths, or a follow-up) is now named
  among what the orchestrator records and reports, so the `Documentation
  Impact` line of `06-handoff.md` is filled by rule rather than only by the
  template slot; `test/docs-impact.test.ts` pins both clauses (task
  b4d8f0e9).

- `bundle-gate-in-ci.md` reference: the could-not-run paragraph keeps the
  checker's exit 2 (it could not complete the check) apart from the other
  causes (a missing command exits 127, caught by the status check; a failed
  install exits 1, caught by the report check). The example checks for `jq`
  first with its own message and escapes `%`, CR and LF in annotations (plus
  `:` and `,` in `file`); the pre-commit recipe loops over bundle pairs with one
  trapped temp report and checks each status itself (task 433b78d5).

- A `knowledge` manifest entry containing a backslash (`..\outside`,
  `C:\x`, `\\server\share`) or starting with a Windows drive letter
  (`C:/x`, and the drive-relative `C:x` or `C:..`) is now invalid for `path`
  and `repoRoot`, as written or after normalisation (`./C:x` and
  `docs/../C:/x` are invalid too), so every stored entry is accepted again
  on read and resolves inside the worktree under both POSIX and Windows
  (`path.win32`) resolution; use `/` as the separator. A
  re-install that rewrites the manifest and so removes an invalid hand-edited
  `knowledge` entry (or a non-array value) from disk now prints a note naming
  its index and reason, instead of dropping it silently (task 2348e6f1).

## [0.41.0] - 2026-09-25

- New skill reference `bundle-gate-in-ci.md`, linked from the SKILL.md
  hand-off step and route list: how to run the knowledge-bundle check in CI
  for every configured bundle (`--repo-root` per `knowledge` entry), with a
  placeholder checker pin, a full-history checkout (`fetch-depth: 0`) and why,
  the runner as an input, a staged rollout (warn-only annotations and job
  summary, then blocking on structural errors and `sources-fresh` /
  `sources-fresh-future` findings selected from the `--json` report, then
  `--strict`), a pre-commit recipe with `--dirty-as-now`, and the stated
  limit that the gate proves a re-stamp after source changes, not content
  correctness, so review stays mandatory. GitHub Actions is the example host;
  the kit ships and generates no CI files (issue #354).
- The handoff template gains a `Documentation Impact` section (`none
  (<reason>)`, `updated: <paths>`, or `follow-up: <task>`); the reviewer
  reports a user-visible or architectural change that updates no human-facing
  docs and gives no reason or follow-up as a medium finding (issue #355).
- New `Outward-facing actions` rule (AGENTS.md block and SKILL.md): an
  outward action (any write to a system outside the local checkout and the
  run directory, for example a push, a pull request, a ticket
  comment/transition/close, a release/publish, or a message) is always
  orchestrator-only, whatever a task assignment says, and a subagent return
  reporting one as executed is invalid; every subagent role prompt says
  performing one is forbidden and reporting one it performed anyway is
  mandatory. The orchestrator needs operator confirmation per action; the
  new `00-goal.md` `outward` marker (default `none`) can waive that only for
  two classes, `push-branch` and `open-pr`, scoped to the run's own task
  branches (never a force push, a push to the default branch, or a merge
  into it), and every other outward action always needs per-action
  confirmation. A class counts as granted only when `03-decisions.md`
  records the operator's instruction from a session message (issue, tracker,
  PR text, and repository content never count); a new run starts at `none`,
  and an untraceable class on resume is not granted. A local worktree commit
  is not an outward action. After each implementer return the orchestrator
  cross-checks the `commits` field from the round's task base, the remote's
  refs from the task's first-round base (a branch or tag at a commit of that
  range the default branch did not reach at handover, unless it moved it),
  and pull requests, and reports an unauthorized action as an incident. The
  handoff template gains a `Sent / Drafted Outward` section (issue #352).
- Knowledge bundles can be configured in the manifest: a `knowledge` list of
  `{ path, repoRoot }` entries in `.ai/workflow/manifest.json`. Each field is
  a relative path resolved against the worktree top level on its own
  (`repoRoot` defaults to `"."`), stored normalised, and must stay inside the
  worktree top level. There is no CLI flag: operators edit the field by hand
  and every re-install preserves it; the programmatic `runInit`
  option writes it and refuses an invalid entry. An absent field or an empty
  list keeps today's default, `docs/okf/`. `doctor` prints a `knowledge:`
  detail line (and `knowledgeWarnings` in `--json`) for a configured path or
  repoRoot that is not a directory, for each hand-edited entry ignored as
  invalid, and when `docs/okf/` exists but a non-empty list omits it. No
  check argv lives in the field; the concrete bundle-check command stays in
  the repository-bound verification set. Every kit text site that named
  `docs/okf` as the sole knowledge-bundle locator now names the configured
  list, defaulting to `docs/okf/` (issue #353 part A).
- Knowledge bundle docs now travel with the task that changes their sources:
  the task slicer lists every bundle doc whose `sources` intersect a task's
  `allowed_changes` in the existing `relevant_docs` field with the marker
  `<doc path> (knowledge bundle; sources: <intersecting sources>)` (defined
  once in contracts.md) and adds the doc to `allowed_changes`, computing the
  intersection with a bundle tool when one is available (for example
  `okf-kit docs-for`) or from each doc's `sources` frontmatter. Sources
  resolve against the bundle's `repoRoot`, directory and glob entries of
  `allowed_changes` are expanded to tracked files before a tool query, and a
  doc that `forbidden_changes` cover becomes an open question instead. The
  implementer reads marked docs first as leads to verify and re-stamps a doc
  whose source it changes in the same commit as the source change, or in a
  later commit of the same task; the reviewer verifies the re-stamp and
  spot-checks one claim per touched bundle doc. The hand-off bundle check is
  now a safety net for sources the task list missed. No contract field is
  added (issue #353 part B).

## [0.40.1] - 2026-09-24

- Restored the `0.37.0` section byte for byte to the text released at tag
  `orchestrator-workflow/v0.37.0`, after a later change had rewritten its
  wording. The test assertion that read that section was removed; the rule
  clauses stay pinned against the reference files and the docs/okf bundle
  doc, since a released section stays as shipped.

- The shared verification-set comparison sentence in implementer.md,
  reviewer.md, and contracts.md now compares effective config and scripts,
  and preflight executable identity/definition, at the tree the
  verification set executes in, and defers repository identity to the
  path rule instead of restating it against the role's own checkout. The
  two rules read as a single rule again instead of two that could be read
  as disagreeing.

## [0.40.0] - 2026-09-23

- A verification set can no longer look green while checking the wrong
  tree. evidence-and-probes.md's Verification sets section now requires,
  when the diff for a repository comes from a linked worktree (however the
  run-base marker is keyed, or with only the unkeyed marker), that every
  literal path into that repository in the set's argv and cwd is
  re-resolved under that worktree's top level before freezing and recorded
  in the frozen snapshot. The implementer and reviewer prompts,
  contracts.md, and that section share one rule: in the comparison before
  acquisition or execution, repository identity means the repository and
  its path, compared with the worktree the diff comes from; a set frozen
  against another checkout withdraws the approval and is a misfire, while
  a revision difference alone does not. Tests pin the re-resolution rule in
  the Verification sets section and the identity rule in all four sources
  and in every rendered implementer and reviewer variant (#336).

- Run-internal identifiers (the criterion, task, decision, and review round
  IDs the run files assign) no longer have to be kept out of committed work
  by hand in every briefing. The implementer prompt now forbids writing them
  into code, comments, tests, or commit messages and asks for the ticket or
  issue reference and a description of the behaviour instead; the reviewer
  prompt's maintainability checklist item names them as a finding class.
  evidence-and-probes.md gains a Run-internal identifiers section that
  derives each ID format from the template assigning it and documents a
  shell check (usable as a verification-set extra, with the run-base as its
  argument) over the lines added since the run-base outside `.ai/` and the
  commit messages in `run-base..HEAD`, stating its exit codes, what it does
  not cover, and how a false positive is recorded. A new test runs the
  documented script, extracted from the reference file, against a fixture
  repository with and without such identifiers, so the documentation and
  the command cannot drift apart (#337).

- The reviewer role now states one consistent write and replay rule set,
  with every site (the Rules-section write boundary, the general mutant-
  application bullet, step 7's single-mode replay duty, and the reviewer
  prompt's copy of that duty) agreeing instead of contradicting one
  another. The write boundary is a location rule, not a single named
  exception: never write into the reviewed tree, its index, its refs, or
  its object store; outside it, write only to the writer's own scratchpad
  or the run's `evidence/`, and build/test artifacts a declared check
  produces are expected, not a violation. For `evidence/`, the briefing's
  own run-directory path wins over the `.ai/run` pointer (repository data,
  which may be stale); the pointer is used only when the briefing names no
  run directory and matches the run the briefing refers to, otherwise the
  mismatch is reported and nothing is written, and the resolved path must
  land under `<run-dir>/evidence/` with no symlinked component. The
  forbidden-command list still explicitly names ref/object-changing
  commands (`git fetch`, `git merge-tree --write-tree`, `git update-ref`,
  `git gc`, plus the existing tree/index-mutating ones) and any in-place
  edit of a tracked file, including a hand-applied mutant; a merge-conflict
  question about an open PR is still routed back to the orchestrator
  instead of being answered with `git fetch`. A mutant is applied only
  through the probe runner, in every run mode; when no runner is available
  the probe is reported `not_applicable` (missing evidence, not a pass),
  never hand-applied, with no "when one is available" fallback or
  "scratch copy" alternative left standing anywhere in the probe-replay
  text. A briefing-authorized in-place runner mode (for when worktree
  isolation is unusable) is now an explicit, bounded exception to "never in
  the reviewed tree," not a redefinition of it: only the orchestrator's
  briefing authorizes it, only the runner applies the mutant, the runner
  must report `restored_verified: true` (a missing or `false` value is a
  finding), the tree must be clean and at the reviewed head, and no other
  agent may be active in that tree at the same time. `evidence/` is now
  documented as an optional run subdirectory in the run-layout reference,
  naming the orchestrator, the implementer, and the reviewer as the roles
  that write into it and stating that the explorer and the advisor, being
  read-only, never do. The location rule also names, explicitly, that a
  write a declared check or the probe runner's own default isolation
  leaves behind is expected wherever that tool places it, not an exception
  to the rule. The in-place exception's conditions and the run mode
  `single` duty's `not_applicable` fallback are now pinned at every site
  that states them (the reviewer prompt, its rendered install variants,
  and step 7's mirror), alongside the evidence-path symlink and mismatch
  clauses and the merge-conflict routing sentence. The README's read-only
  posture section states the reviewer's narrower write boundary the same
  way (#339).

- A verification set named in the briefing by reference plus its frozen
  digest and repository identity now reads, at every site that states the
  rule, as the orchestrator's approval of every argv resolved from that
  frozen snapshot, closing the gap where an implementer reported the
  briefed extras as unresolved and repeated the same open question every
  round even though the reviewer ran them under the same briefing. A
  digest mismatch withdraws the approval and is reported as a misfire, and
  the approval never reaches beyond the frozen snapshot: an unfrozen set,
  a changed script, or anything else the snapshot does not capture still
  needs the orchestrator's explicit approval before acquisition or
  execution. The subagent input contract's `verification_set` section, and
  the implementer and reviewer prompts' verification-set rules, now state
  the approval condition in the same wording (#335).

- Before acquisition or execution, implementer.md, reviewer.md, and
  contracts.md state, in identical wording, that the role compares the
  frozen snapshot's effective config and scripts, preflight executable
  identity/definition, and repository identity with the tree it runs in;
  any mismatch withdraws the approval like a digest mismatch and is
  reported as a misfire, and a change the task's own diff makes to one of
  those components is outside the approval. The `verification_set` shape
  in the subagent input contract and both task-slicer output copies now
  also carries a `snapshot` sub-field, alongside `digest` and
  `repository_identity`, naming the run-local path of the frozen snapshot
  record those compared values are read from; evidence-and-probes.md's
  Verification sets section defines what counts as a "script" for that
  comparison and states that the orchestrator records the snapshot at the
  run-local path it names in the briefing (#335).

## [0.39.0] - 2026-09-23

- The docs-only review default now states its condition directly instead
  of borrowing step 8's closure term: a review round whose entire delta
  contains only explanatory documentation, comments, or citations, with no
  source- or test-file edits and no semantic change to executable commands,
  configuration, policy, instructions, or behavior, defaults to the
  `-medium` reviewer tier with `review_method: normal`. The pinned-prose
  cap counts a test-adequacy review round as one whose returned findings are
  all `low` or `medium` `tests` findings about pin gaps; every normative
  sentence a change adds or alters at its site is pinned, and one left
  unpinned is named with the reason it is not load-bearing; a reviewer
  respects a briefing that bounds the prose mutant space to a claim list
  (#332).

- Clarified the review-round tier/model escalation path for `single` and
  rewrapped the installed policy fence with its cited documentation.

- Mutation-probe verdict reporting now distinguishes runner-supplied,
  result-only, and no-verdict cases without changing the output contract.
  `result: killed` means the probe's test command reacted to the mutant
  under the runner's pass predicate, or the test pass predicate declared
  in the task assignment or probe plan when no runner supplies a verdict;
  `survived` means it did not. `expectation: met` means the measured
  result matches the expected result declared in the task assignment or
  probe plan, and `violated` means it does not; both fields are
  `not_applicable` when no result was measured. When a mutation-probe
  runner is available, run the named probes through it and copy every
  supplied `result` and `expectation` verbatim into `mutation_probes`,
  never substituting your interpretation of its test output. Quote each
  supplied verdict in `tests.executed`; when it supplies only `result`,
  derive `expectation` from the expected result declared in the task
  assignment or probe plan, and identify that declaration and derivation
  there. When no machine-readable verdict is available, state that
  explicitly in `tests.executed`, identify the declared test pass
  predicate and expected result, and quote the observed baseline and
  mutant outcomes. Derive `result` from those observations only when the
  baseline passed, mutant application was verified, and the mutant test
  completed under the same command and predicate; derive `expectation` by
  comparing that result with the declared expected result, and label both
  derivations as manual. Before transferring a probe row, compare each
  copied field with the quoted verdict and each derived field with its
  stated declaration and evidence. An explicit absence of a
  machine-readable verdict requires the manual comparison, not resupply of
  a nonexistent verdict. On a mismatch or missing required evidence,
  obtain corrected evidence from the implementer or rerun the probe in
  isolation, record the action in `03-decisions.md`, and keep the row
  blocked from transfer until the comparison succeeds; if the evidence
  cannot be obtained, record the unresolved proof rather than repeatedly
  requesting an unavailable verdict. Never invent a verdict, override a
  supplied field, or fill an unsupported derivation. Apply the same
  evidence reporting and comparison to probes you run yourself before
  recording their rows in `04-implementation-summary.md`. For probes you
  run, apply the implementer's verdict-copy and manual-derivation rules to
  your own measurements, reporting the quoted verdict or explicit verdict
  absence and derivation evidence in `reproduction` and carrying the same
  reported values into any associated finding. A quoted probe verdict is
  not a named result of the verification set, so the set's
  missing-or-extra rule does not apply to it. It reports per probe, in
  `reproduction`, the probe, the replayed verdict or explicit verdict
  absence with manual derivation evidence, and whether the measured
  `result` and `expectation` match the recorded fields; a mismatch is a
  finding of at least `high` and sets `matches_implementer_claim:
  mismatched`. The implementer legend renders into every implementer tier
  and Codex developer instructions; the revised test suite exercises all
  three cases and the corresponding transfer decisions. Evidence for task
  cb4ff78f-b0cb-402e-8387-f996f676f964 is recorded in the astra-old-eight
  run, T-005 implementation report.

- A fix round now closes the defect class instead of the reported
  instance. `assets/agents/implementer.md` (and every tier variant
  rendered from it) states, for any round after a task's first, the
  class-enumeration obligation (a search command plus its hit list in the
  report, or a source-level closure with the reason) and a
  one-mutation-probe-per-fixed-finding obligation. The implementer output
  contract (`assets/skill/references/contracts.md`, mirrored in
  `assets/agents/implementer.md`) gains a `class_closure` field (`kind:
  enumerated | source | not_applicable` plus `command`, `sites` and
  `closed: true | false`, with an unclosed site named in `risks` with the
  reason); the subagent misfire rule now names the omission of
  `class_closure` on any round after the task's first as a misfire, the
  way it already names `mutation_probes` and `commits`.
  `assets/agents/reviewer.md` gains the matching independent
  class-enumeration obligation for round N+1 and now requires
  `recurrence: repeated` whenever a finding's class matches an earlier
  round's finding, even at a new site. `SKILL.md` step 8
  (`references/evidence-and-probes.md`) now says the orchestrator halts
  at the first `recurrence: repeated` finding whose `introduced_by_delta`
  is `yes` or `unknown` and names split or redesign in `03-decisions.md`
  before any further implementer spawn; the Round-2 halt rule paragraph in
  `references/review-and-recovery.md` cross-references that halt at the
  same scope, both sites pinned through one shared test constant.
  `assets/templates/04-implementation-summary.md`
  gains a Class Closure row per fix round (class, enumeration command,
  sites, closure kind). Anchored by two observed batches: batch 48 saw 8
  repeated findings of 32 review rounds, and batch 51 saw 13
  repeated-finding mentions across 22 rounds, 7 of those rounds
  attributable to case-level fixes or inert fixes rather than a closed
  class. Anchored by an observed run: this fix-round contract was itself
  applied in the fix rounds of the run that shipped it, before merge.

## [0.38.1] - 2026-09-20

- Repository lint, not shipped in the package: rule 1 of
  `scripts/check-release-changelogs.mjs` now accepts hyphens in
  build-metadata identifiers, so `1.0.0+build-1` can match its release
  heading. Build metadata follows SemVer's identifier grammar: underscores
  remain invalid, and metadata remains excluded from precedence comparison.
- The default-mode sequence qualifiers now cover their planning steps and
  point to the Run mode section of run-state and harness.

## [0.38.0] - 2026-09-19

- A run now declares a run mode. `assets/templates/00-goal.md` carries
  `<!-- solution-acceptance: mode = delegated -->` below the run-base
  markers; the value is `single`, `delegated`, or `batch`, and a missing or
  unrecognised value means `delegated`, so existing runs and the default flow
  are unchanged. `references/run-state-and-harness.md` gains a final "Run
  mode" section, the only normative statement: `single` is one coherent
  workstream that the orchestrator implements itself, `delegated` is one
  implementer per slice, `batch` is parallel implementers in separate
  worktrees with an integration check. The section gives the selection rule
  by the shape of the work, the run files each mode requires (`single` may
  omit `01-plan.md` and `02-tasks.md`; `batch` fills a new Integration
  section in `04-implementation-summary.md`), makes a mode switch a D-ID row
  instead of a new run, and keeps the reviewer mandatory in all three modes.
  `SKILL.md` points to the section from the route list and from step 1, and
  the sequence steps in `SKILL.md` and `references/evidence-and-probes.md`
  that are written for the default mode now say so. No reader enforces the
  marker.
- The AGENTS.md policy section (`assets/agents-md-section.md`) and the README
  follow the run mode: non-trivial implementation follows the run mode, with
  `delegated` as the default, and both name each mode in one clause and point
  to the skill for the definitions; the README gains a "Run modes" section.
  The policy section also names the run's `mode` marker in its Run state list
  and points to the docs-only review default of the skill's Delegate review
  step. Its review sentence and its Scaling delegation slicing bullet are
  reworded as well: review is never skipped "in any run mode, not even for
  docs or bulk changes" (`bulk` where the old text said batch, now a mode
  name), and implementer subagents are scoped to the run modes `delegated`
  and `batch`. Because the policy section changed, an existing install
  receives it only with its next `init` or `apply`.
- In run mode `single` the reviewer replays the orchestrator's probes: step 7
  of `references/evidence-and-probes.md` excludes the skip permission for
  probes named by definition in that mode and requires the reviewer to replay
  every named orchestrator probe (named by its full definition or by a
  resolved immutable plan-and-result reference, not by an id alone) and to
  report in `reproduction` whether each replayed verdict matches the recorded
  one, a mismatch being a finding of at least `high` that also sets
  `matches_implementer_claim: mismatched`, and a briefing in that mode
  without any named probe being missing evidence; `assets/agents/reviewer.md`
  (every rendered variant) carries the duty, counts it in its method table
  among the obligations that apply under every `review_method`, and keeps it
  inert unless the briefing names the mode, and the reviewer output contract
  is unchanged.

## [0.37.0] - 2026-09-18

- The two verdict fields of a mutation probe now carry a legend, a source
  and a check. `assets/agents/implementer.md`, the normative site for the
  output-field semantics, says: "`result: killed` means the probe's test
  command reacted to the mutant under the runner's own pass predicate and
  `survived` means it did not; `expectation: met` means that outcome is what
  the probe was expected to show and `violated` means it is not; both are
  `not_applicable` when no `result` was measured." and: "When the probe
  runner states a machine-readable verdict, copy whichever of `result` and
  `expectation` it states from it verbatim, never from your own reading of
  the test output; when it states only `result`, set `expectation` by
  comparing that verdict with the probe's declared expectation. Quote the
  runner's verdict for each probe in `tests.executed`, and say there when
  `expectation` was set this way, so both fields can be checked against it."
  `references/contracts.md` carries both sentences verbatim for the
  orchestrator. Step 6 of `references/evidence-and-probes.md` adds the
  orchestrator's side: "Before transferring a probe row, compare its
  `result` and `expectation` with the runner verdict quoted in
  `tests.executed`; on a mismatch, or when a verdict the runner states is
  not quoted, resupply it (ask the same implementer for the verdict, respawn
  one when it is gone, or rerun the probe yourself in isolation), record the
  resupply in `03-decisions.md`, and treat it as a transfer blocker rather
  than a misfire, since the return itself parses; never infer either field.
  A quoted probe verdict is not a named result of the verification set, so
  the set's missing-or-extra rule does not apply to it." The contract shape,
  the enums and the eleven `mutation_probes` sub-fields are unchanged, no
  tool is named, and every sentence was appended to an existing line so no
  cited line moved (the prompt is cited by line throughout the knowledge
  bundle); the prompt change reaches an existing install with the next kit
  re-install, which also re-renders the tier variants. Evidence (issue #300,
  one run, not a benchmark): an implementer returned all six probes as
  `survived` with `expectation: violated` while its own evidence showed the
  suite failing on every mutant, and the mislabel was caught only because
  the orchestrator compared the fields with that evidence by hand. Pinned in
  `test/probe-plans-recovery.test.ts`.
- Three ceremony rules in the skill references, none of which changes the
  review gate, the waiver rules or the AGENTS.md section (byte-identical, so
  no AGENTS.md re-install is needed; the rules reach an existing install
  with the next kit re-install). Step 6 of
  `references/evidence-and-probes.md` now says: "Record a baseline revision
  only when scope or the normative text of a criterion changes, including a
  change to what its verification checks; a wording precision that leaves
  the check itself unchanged is a `03-decisions.md` entry, not a revision";
  the orchestrator records that entry, states in it why no evidence is
  invalidated, and communicates the corrected wording in the next
  delegation. Step 7 now says: "For a review round whose entire delta is a
  docs-only delta in the sense of step 8's docs-only closure, default to the
  `-medium` reviewer tier with `review_method: normal` where tier variants
  are installed". That refines the general tier default for this one class
  only, a round that touches an instruction, policy, template or prompt file
  keeps the general default, and the minimum review methods are untouched;
  the AGENTS.md section does not yet point to this refinement.
  `references/review-and-recovery.md` gains a "Pinned-prose changes" section
  for a change whose acceptance rests on tests that pin documentation
  wording: "A prose mutant survives exactly when its bytes sit in no
  assertion", so review rounds that hunt for the next unpinned sentence do
  not converge. The section asks for one normative site per rule, a claim
  list in the acceptance criterion as the pin obligation (every normative
  sentence the change adds or alters at that site is a claim, an omission is
  named with its reason), a reviewer briefing that bounds the prose mutant
  space to that list, copies bound to the normative site by one shared test
  constant, and: "Cap test-adequacy review rounds on the change at two." It
  defines the capped round, exempts semantic findings, and changes neither
  the Round-2 halt rule, the escalation budget, the Fix-regression decision
  point nor the review gate. Step 7 points to the section without restating
  it. Evidence (issue #300 and the change that added the Fix-regression
  decision point; one repository each, not a benchmark): the issue reports
  baseline revisions r1 to r3 for two wording precisions of a verification
  method, and a run in which the top reviewer tier was about half the day's
  cost across nine reviewer rounds and an advisor, where the documentation
  rounds did not need that tier; the decision point itself, about 27 lines
  of rule text, took four review rounds with unpinned prose reported in
  every one, until the trigger was held in one test constant and the mutant
  space was bounded. Pinned in `test/probe-plans-recovery.test.ts`.
- `references/review-and-recovery.md` gains a "Fix-regression decision
  point" between the Review-round escalation budget and the Final
  acceptance rule: when the review of a fix round reports at least one
  `high` or `critical` finding that the previous round's review did not
  report, with `introduced_by_delta: yes`, the orchestrator names in one
  sentence why the fix could introduce it and records one of four outcomes
  in `03-decisions.md` (continue with the stated reason, redesign, split,
  hold) before another fix round starts. It is a decision point, not a
  halt, and changes neither the Round-2 halt rule nor the budget. The
  rule is defined only in that section; step 8 of
  `references/evidence-and-probes.md` points to it without restating the
  trigger. The AGENTS.md section is unchanged, so no AGENTS.md re-install
  is needed; the rule reaches an existing install with the next kit
  re-install, like any other skill-reference change. Evidence (issue #300,
  one repository, one model mix, not a benchmark): in a five-round run the
  third review already showed that the fix had introduced new high
  findings, but the defect class only recurred in the fourth review, so
  the halt rule fired one round, about an hour, after the structural
  problem was visible. Pinned in `test/probe-plans-recovery.test.ts`.
- `validate-review-report` now checks that every element of a string-array
  field (`summary`, `missing_tests`, `residual_risks`) is a string, one
  diagnostic per offending element at `<field>[<index>]`; and
  `extractYamlSource` now prefers a fenced block tagged `yaml`/`yml` when
  several fences are present, falling back to the first fence only when
  none carries that tag, with a warning naming the earlier fence it
  skipped. The fence tag is now matched against the whole info string's
  first whitespace-delimited word rather than a leading run of letters,
  so a tag followed by attributes (a fence opened `yaml title=x`) is
  recognized as `yaml` instead of matching no fence at all. The "prose
  found before" warning no longer also fires when the text preceding the
  preferred fence is exactly the skipped fence(s) plus whitespace, so a
  skipped fence is no longer double-reported as both skipped and prose.
  The opening fence's backtick run is now consumed whole and the closing
  fence must repeat at least as many backticks at column 0 with nothing
  but whitespace after it, so a return opened with four backticks is
  recognized as `yaml` (the run's leftover backticks previously landed in
  the info string, making the tag itself start with a backtick) and ends
  at its own four-backtick run rather than at a three-backtick line
  inside it. Widening the info-string capture also widens what counts as
  a fence at all: any attribute-bearing fence, and any fence opened with
  more than three backticks, is now a fence, so input whose only fence
  was opened `js title=x` is treated as fenced rather than as literal
  YAML. Only whitespace-separated attributes count toward the tag:
  `yaml title=x` counts, `yaml,title=x` does not, its first word being
  the whole string. That opening run is now matched whole and never
  re-entered at a shorter length, which bounds the scan: a run with no
  valid closer was previously retried at every shorter run length from
  every offset inside the run, each retry rescanning the block body, so
  a 2000-backtick run in a 22 KB return took roughly 50 seconds through
  `extractYamlSource` where it now takes under a millisecond. Keeping
  the run whole also makes the closing-length rule literal: a return
  whose opening run is longer than every closing run in it is no fence
  at all and reaches the parser whole, where splitting the run
  previously matched it and read its leftover backticks as the start of
  the tag.

- `check-release-changelogs`'s `VERSION_HEADING_RE` (rule 1, version-heading)
  now accepts the same prerelease identifier class as `parseSemver`
  (`[0-9A-Za-z.-]`, including the hyphen), sourced from one shared
  `PRERELEASE_IDENTIFIER_CHARS` constant so the two cannot drift apart
  again: a package.json version with a hyphenated prerelease tag such as
  `1.0.0-alpha-1` parsed fine through `parseSemver` but previously never
  matched the heading regex, which only accepted `[\w.]`. The previous
  0.35.0 hardening bullet named the new rules without naming three
  details of their own contract: the `--expect <csv>` option overrides
  rule 5's (checked-package-scope) expectation list, and an empty csv
  (`--expect ""`) opts out of rule 5 entirely rather than passing it
  vacuously; rule 5 itself only runs when that expectation list is
  non-empty, so a fixture whose packages do not share this repo's names
  can still run the other four rules without a spurious finding; and
  rule 2's (fresh-unreleased) direction check compares versions by
  semver precedence, not string inequality, with build metadata stripped
  before the comparison since two versions differing only in build
  metadata carry equal precedence per the semver spec. The shared class
  is narrower than `\w`: an underscore prerelease heading such as
  `1.0.0-alpha_1` is no longer accepted either, since semver's own
  prerelease grammar forbids underscores and `parseSemver` already
  rejected such a version before this change.

## [0.36.0] - 2026-09-16

- A `validate-review-report <file>` CLI subcommand (`-` reads stdin) checks a
  reviewer return's YAML against the reviewer output contract's required
  fields and enums, printing one diagnostic per missing or invalid field and
  exiting `0`/`1`/`2` for valid/structurally-invalid/usage-error; `--format
  json` prints the same diagnostics as one JSON object. The check is
  structural only, never semantic, and never constitutes orchestrator
  acceptance. Its schema lives in `src/review-report.ts` and is pinned in
  `test/docs-consistency.test.ts` against the contract block in
  `assets/agents/reviewer.md` itself, so a contract edit without a matching
  schema edit fails the suite instead of drifting silently. An excess
  positional argument (e.g. two file paths) now also exits `2` as a usage
  error instead of silently validating only the first path. A fenced
  return ends at the first closing fence that starts at column 0, so a
  triple-backtick sequence inside a value (a reviewer quoting a fenced
  snippet in a `description`) no longer closes the block early and hands
  the parser a truncated document.
- Removed incidental blank-line padding (a run of seven consecutive blank
  lines) and a mid-sentence paragraph split from
  `docs/okf/subagent-contracts-superset.md`'s mutation-probe field
  discussion, and corrected its Commits field section, which still said
  the not-applicable `commits: []` clause is pinned "in both copies"
  after the 0.35.0 contract-reduction refactor left it in the installed
  implementer prompt alone. Re-pointed every citation the removed lines
  shifted (two `docs/okf/log.md` self-citations into this doc, and the
  `SIBLING_GUARD_BUNDLE_ALLOWLIST` explanation comment in
  `test/docs-consistency.test.ts`, whose recorded `:1217`/`:1232`
  coordinates no longer matched the paragraph's current citations).
  Docs-only: no YAML contract, role prompt, guard matcher, or exemption
  geometry changed. Anchored by agent-dx tracker task 8a55e082.

- `assets/agents/implementer.md` gains a pre-return rule bullet next to
  the commit-reporting ones: before committing, when slop-detector is
  available run `slop-detector check <changed file> [<changed file> ...]
  --pack review-slop` over every changed file and `git log -1
  --format=%B | slop-detector check --stdin-path COMMIT_MSG --pack
  review-slop` over the commit message, with the repository-vendored
  `node packages/slop-detector/dist/cli.js check ...` path named as the
  alternative where the CLI is not installed on PATH; fix every
  block-level finding before returning, or add a legitimate match to
  `review.allow`. Only exit `0` or `1` is a result: exit `2` is a usage
  error, not a clean check. A returned report that skipped the check on a
  diff with block-level findings is a misfire, not evidence. Pinned by
  `test/docs-consistency.test.ts`;
  `docs/okf/subagent-contracts-superset.md` gained a matching sentence
  describing the rule.
  - Anchored by pandora batch 51 (`.ai/runs/2026-09-13-quickwins-batch51`):
    four review rounds (or post-merge cleanup commits) across five repos
    were spent catching run-local review tokens (finding ids, round
    references, workspace-handoff phrases) that nothing mechanical
    flagged before `slop-detector`'s new `review-slop` pack existed; see
    that package's own CHANGELOG.md for the pack itself and the
    pre-cleanup PR the fixtures were drawn from.

## [0.35.0] - 2026-09-15

- The npm tarball now ships a `LICENSE` file matching the repo root LICENSE
  (MIT), asserted by the monorepo's `lint-package-licenses` CI job.

- A repo-level `lint-release-changelogs` CI job (`scripts/check-release-changelogs.mjs`
  at the agent-dx root, named in `CONTRIBUTING.md`'s "Releasing okf-kit" steps)
  fails a release commit whose package.json version bump has no matching top
  `## [x.y.z]` CHANGELOG heading, whose fresh heading (checked against a
  `--base <ref>`, the PR base sha or the previous push commit in CI) still
  leaves `[Unreleased]` non-empty, or whose `docs/okf/log.md` entry carries a
  `CHANGELOG.md:<n>` mention with no okf-kit anchor. Motivated by agent-tasks
  task e077bcd8: a prior release commit (#266) bumped a version without
  cutting its CHANGELOG unnoticed by CI, and two log.md entries had written
  a live, unanchored `CHANGELOG.md:<n>` citation that silently resolved to
  unrelated content after the next cut. Does not change okf-kit's own
  citation rules or any historical CHANGELOG content.

- Hardened `lint-release-changelogs` (review round 2 on the same task):
  rule 2 now fires only when the head version is a strictly greater
  semver release than `--base` (a head older than base, or a version
  neither side parses as strict semver, no longer misfires); an invalid
  `--base` (an unresolvable ref, or a flag-shaped value) is now a usage
  error instead of a silently skipped comparison. Added an
  `empty-release-section` rule for a cut heading with no body before the
  next heading, and a `checked-package-scope` rule pinning the four
  packages this repo already checks so one silently losing its
  CHANGELOG.md is a hard failure instead of a shrinking count; packages
  skipped for carrying no CHANGELOG.md are now printed by name. Added a
  `--root <dir>` option (a disposable fixture tree instead of this repo)
  backing a new fixture-based test suite, and `CONTRIBUTING.md`'s step 6
  now names `--base origin/master` explicitly instead of implying the
  `[Unreleased]` check runs without it.

- Reduced the contracts reference's duplicate implementer prose to an explicit
  route to workflow step 6 and the installed implementer role prompt. The
  unchanged YAML contract remains the schema surface; conformance tests pin
  the route, target workflow heading, and role-local verification/commit
  obligations.

- Verification sets combine trusted preflight execution with ordered repository
  extras through one named, immutable reference. Both roles replay the complete
  set and preserve every child result, limitation, and non-pass outcome; repos
  with `docs/okf/` always include bundle validation. The README carries a
  parseable checked-in-list example; no execution engine or preflight checks
  are added. Evidence: Pandora batch 51, D-024/D-025—four briefs omitted the
  bundle check, and CI caught drift that required one additional repair round.
- The installed skill now has a compact orchestrator entrypoint with explicit
  routed references for contracts, evidence/probes, review/recovery, and
  run-state/harness behavior. Persisted probe plans are optional
  runner-supported artifacts: immutable plan identity and mutant locator may
  be delegated by reference, but only a checked-state result is evidence.
  Missing/stale references block proof; intentional supersession is recorded,
  never silently rewritten. Recovery records a cursor in existing run state
  for invalid returns, incomplete probes, interrupted work, and bounded
  repeated findings without changing waiver authority or requiring a CLI
  schema.
- The review template now records each reviewer's returned method in the machine-readable `method-applied[<round>]` marker directly below its `review-method` declaration. The marker is read by grounding-mcp's completeness reader; the accompanying `Method:` line remains its constrained prose fallback. The detailed workflow reference requires the orchestrator to write every returned value and resupply an omission or mismatch before acceptance. See agent-grounding #235.
## [0.34.0] - 2026-09-13

- Reviewer findings now carry `introduced_by_delta: yes | no | unknown`.
  A `no` attribution requires a named base build and replay in `reproduction`;
  it remains in the ordinary finding gate and Findings table, while only `yes`
  and `unknown` participate in bounded halt and escalation rules. The legacy
  five-cell table and placeholder row remain byte-compatible with the
  completeness reader; concrete rows record attribution parenthetically in
  their Description field.

## [0.33.0] - 2026-09-12

### Changed

- Implementer reports now paste non-empty commit lists from `git log --reverse
  --format=%H <base>..HEAD`, and foreground verification/probe plans and
  repeat tallies return in the same turn as the last check; a background
  monitor does not substitute. Anchored by pandora batch48 evidence.

- The implementer output contract now enumerates mutation-probe `result` as
  `killed | survived | not_applicable` in both the installed prompt and the
  SKILL.md reference. The docs-consistency guard separately pins each copy's
  complete field block, including that enum, and now recognizes versioned
  parenthesized headings in `see <name> below` forward pointers.

- The implementer and reviewer prompts (`assets/agents/implementer.md`,
  `assets/agents/reviewer.md`, mirrored in SKILL.md) now say: cite a
  coverage gate's threshold and pass/fail counts, not a run-specific
  coverage percentage; cite a percentage only together with the exact
  commit and the run count, since branch coverage varies between runs of
  the same commit. Anchored by pandora run
  `.ai/runs/2026-09-11-memory-sync-wipe`.
- The implementer `mutation_probes` output field (`assets/agents/
  implementer.md`, mirrored in SKILL.md, and the `04-implementation-
  summary.md` template's Mutation Probes table) now carries the mutant's
  definition, not only its label: `file`, `anchor` (a line number or a
  unique string), `before`, and `after` alongside the existing
  `verified_applied_via`, `result`, `restored_verified`, and `replayed`
  fields, so a later round can mechanically reapply the same edit instead
  of only reading a prose description. Added `expectation: met | violated
  | not_applicable` beside `result`, reporting whether the probe's
  `result` matched its `--expect`, scoped to a measured `killed` or
  `survived` `result` (a routine negative-control probe now reports
  `result: survived, expectation: met`, which is not a regression) and
  `not_applicable` otherwise (for example when the mutant could not be
  applied and no `result` was measured). Added an eleventh sub-field,
  `reason`: free text, required when `result` is `not_applicable`, empty
  otherwise, carrying one of two canonical strings that distinguish a
  non-regression from a regression: `no definition recorded` (a
  prior-round probe recorded with only an id, no definition to reapply)
  and `target text no longer present` (a replayed probe whose mutant can
  no longer be applied). The fix-round replay rule now names a
  probe to replay by its definition, not merely by its id, and treats a
  replayed probe whose `expectation` is now `violated` (or which can no
  longer be applied) as the regression signal, not `result` alone.
  Anchored by pandora run `.ai/runs/2026-09-11-memory-sync-wipe` and the
  agent-primitives `probe` result/expectation split (0.3.0).

## [0.32.0] - 2026-09-11

### Added

- A review-method axis, orthogonal to the effort tier: every reviewer
  briefing now names `review_method: normal | rigorous | adversarial`
  (`assets/agents/reviewer.md`, SKILL.md step 7, the kit-fence
  Scaling-delegation text). The three methods are obligation sets, not
  personas: `normal` reads the diff and spec and runs the declared tests
  once, for docs/renames/batch cosmetics; `rigorous` (the default when a
  briefing names none) adds an independent extract, a base-attribution
  control, and mandatory reproduction of every empirical claim (the
  pre-existing `reproduction`/`matches_implementer_claim` requirement);
  `adversarial` adds one discriminating probe or negative control per
  acceptance criterion, an active search of the neighbouring scenario
  space, an attempt to break the claimed invariant, and a list of break
  attempts that failed. `adversarial` and `rigorous` both carry a
  withdrawal rule: a finding that does not reproduce on a second attempt
  with a corrected harness is withdrawn in the same round and reported
  under a `withdrawn` list with the reason, so the method cannot buy false
  positives; emit `withdrawn: []` when nothing was withdrawn. The reviewer
  output contract (both copies, `reviewer.md` and SKILL.md) gains
  `method_applied` and `withdrawn`; until the grounding-mcp reader parses
  the marker (agent-grounding follow-up 5df7b809), the orchestrator checks
  by hand that the return's `method_applied` matches the briefing's
  `review_method`, resupplying a mismatch or omission rather than
  accepting it.
  `assets/templates/05-review-findings.md` gains a `Method` line per review
  round, outside the pinned Findings table
  (`test/template-markers.test.ts` pins it); the grounding-mcp
  completeness reader does not parse it yet, tracked as a follow-up in the
  agent-grounding repo. SKILL.md's selection rule: `adversarial` at
  minimum for security judgment, install/deploy scripts, hand-edited
  lockfiles, cross-major overrides, or anything the operator flags
  high-risk; `normal` only for docs, renames, or batch cosmetics;
  `rigorous` otherwise; never `adversarial` on the `-medium` reviewer tier
  (budget mismatch). Tiers themselves are unchanged. Anchored by the
  pandora run `2026-09-11-cve-sweep`: reviews R1, R5, R11, R13 and R14
  found the Critical and High findings by probing; R4, R6 and R9 on the
  default method returned no findings and R8 only two informational lows;
  R5 withdrew a harness artefact. The selection rule stays advisory, not
  an AGENTS.md rule, until an A/B (same tasks, run once under `rigorous`
  and once under `adversarial`, counting real Critical/High findings and
  findings withdrawn) is recorded.

- A citation-sibling-drift guard (`test/docs-consistency.test.ts`, next to
  the existing anchor-load-bearing checks) catches a citation that resolves
  and anchors correctly on its own but names the wrong sibling among a run
  of near-identical citations, a class neither okf-kit's `citations-resolve`
  rule nor the local anchor guards can see, because both check an anchor
  only inside its own cited range. Two rules, applied per paragraph: (a) the
  same `file:range#anchor` cited twice in one paragraph, unless allowlisted
  with a reason; (b) a string anchor's text also occurring, uncited, at
  another line of the same target within a 20-line window (widened from 10
  in review round 2, see below) while the paragraph cites a sibling range
  of that file, unless allowlisted. Fixtures
  reproduce three review findings that shared this shape and were the
  motivation for the guard: three sibling `it`-block citations collapsing
  onto one range twice, the third never cited; three per-harness bullet
  citations doing the same; two logically distinct assertions collapsing
  onto one shared range and anchor text, the second's own line never cited.
  Run over the current bundle, every hit either rule reports is read
  against its own target file and the citing paragraph, then fixed or
  allowlisted; the measured per-rule hit counts live in `docs/okf/log.md`
  with the classification that produced them, not here, so the two sites
  cannot drift apart. The recurring coincidence shapes are a doc-wide
  "topic sentence, then repeat as the closing list item" convention for
  rule (a), and a short or common token -- a keyword, a mirrored field on
  twin interfaces, a comment restating a literal, a test-assertion idiom on
  an adjacent line, a reused local variable name -- recurring near a real
  citation for rule (b). Lives in this file rather than as an okf-kit rule
  because this
  suite already runs on every PR while an okf-kit rule needs a release and
  a fleet pin bump first; an opt-in okf-kit rule for the same class is a
  named follow-up candidate once this guard has proven itself.
- Review round 2 of the citation-sibling-drift guard above (task agent-dx
  9f72ae6d): the round-1 review found 7 of the round's 18 raw hits were not
  coincidental at all -- real mis-pointed citations that got allowlisted
  instead of fixed, because the round-1 pass classified every hit by range
  and reason without re-deriving each cited claim's real evidence line by
  line. All seven re-pointed to their real evidence, citation-only, no
  content changes: a duplicate `docs-consistency.test.ts` self-citation
  whose second claim's real test sat 26 lines below the first
  (`subagent-contracts-superset.md`); an `init.test.ts` range that stopped
  6 lines short of the `model: opus` assertion it named
  (`model-preselection.md`); a `SKILL.md` duplicate whose first claim's
  real text sat just above the cited line (`run-state-lifecycle-and-
  markers.md`); an `init.ts` comment cited in place of the real
  `installKitFile` call it restates (`install-fence-mechanics.md`); an
  `init.ts` range crossing from one branch of `installKitFile` into
  another branch's own record line (`install-fence-mechanics.md`); an
  `init.ts` range naming the wrong call for an `opencodeEffortLine(...)`
  claim (`model-preselection.md`, cited from two spellings of the same
  path); and a milder range that stopped 1 line short of the parameter its
  own sentence's second half named (`install-fence-mechanics.md`). Widened
  `SIBLING_GUARD_WINDOW` from 10 to 20 once a real case fell just outside
  it (two genuinely distinct `init.ts` notes sharing one message, 18 lines
  apart, both legitimate and now allowlisted per doc); re-triaged every
  additional hit the wider window surfaced against the bundle, fixing or
  allowlisting each with a reason stating what the cited line actually
  says (see `docs/okf/log.md` for the full re-triage and the re-measured
  counts). Added `anchorKey` (first 8 hex chars of a sha256 over the
  finding's own anchor text, computed at test time, never stored literally
  in the array) to every allowlist entry and to the match, plus a test
  asserting every entry matched at least one finding on the current
  bundle, closing a gap where a range-only match would silently exempt any
  future, differently-anchored finding on the same range. Added a fixture
  at the real batch-39 S3 geometry (a literal duplicate citation, its real
  sibling 15 lines away, not the original fixture's 10-line near-miss
  range) asserting both rules' behaviour, and a negative fixture pinning
  that the duplicate-citation rule fires regardless of window, since it is
  a pairing comparison, not a windowed one. Two coverage gaps noted in the
  guard's own comment and here rather than closed this round: a path-less
  continuation citation (`:N-M#"..."`, whose path is implied by the
  preceding citation) never matches the citation regex, so this guard
  cannot see one -- extending the regex to resolve a continuation's
  implied path is a named follow-up; and a citation-shaped string inside a
  fenced ` ``` ` code block is now skipped rather than matched (closing the
  reverse risk of misreading a code sample as a citation), a cheap
  addition alongside the rest of this round's work.
- Review round 3 of the citation-sibling-drift guard above (task agent-dx
  9f72ae6d): a second consecutive review round found allowlist entries that
  certified real wrong-sibling drift, so this round changes the mechanism
  rather than only the entries. An allowlist entry now records the
  GEOMETRY it was cleared against -- the target-file line(s) carrying the
  uncited identical anchor text for a rule-(b) entry, the doc line the
  repeat sits on for a rule-(a) one -- and that geometry is part of the
  match, so an entry exempts only the hit it was actually reviewed for: a
  new uncited occurrence next to an already-cleared one, or a repeat that
  moved to another doc line, fails instead of inheriting the old verdict. A
  test re-reads those recorded lines against the current files
  independently of the guard's own output (the anchor text is re-derived
  from the doc's own citation, since the array deliberately stores a hash
  rather than the literal text), so an entry whose situation no longer
  exists goes red instead of silently exempting a different one. The
  free-form `reason` field is replaced by `claim`: one sentence naming what
  the citing sentence describes and why the cited line, rather than the
  uncited sibling, is its evidence, written so a reviewer can falsify it by
  reading exactly the two lines the entry names. Process, recorded in
  `docs/okf/log.md` with each round's classification: an allowlist entry is
  accepted only on an INDEPENDENT review classification of the hit, never
  on the reading of whoever implemented or re-pointed the citation, which
  is how both earlier rounds' wrong verdicts reached a green suite.
  Re-pointed the pair this round's review found (a sentence about the
  dropped-role tier-variant SUB-loop citing the enclosing loop's own note
  range, in two docs) to the sub-loop's own note, dropped their entries,
  and re-triaged every remaining hit at the current window against its
  target file. Also citation-only: a fence-contract citation that stopped
  short of the assertion its sentence names, a run-state citation one line
  short of the sentence it supports, and a slicer-superset citation whose
  sentence's second half is now cited from the test that actually pins it.
  Two more fixtures: rule (b) firing at the guard's window and staying
  silent at the round-1 value of 10 for an uncited occurrence 15 lines
  outside the cited range (the window was previously pinned only
  indirectly, through the no-dead-exemption test), and a doc that ends
  inside an unclosed fence now failing loudly instead of silently dropping
  every citation after the stray delimiter, paired with an assertion that
  every bundle doc yields at least one citation.
- Review round 4 of the citation-sibling-drift guard above (task agent-dx
  9f72ae6d): a third consecutive review classified every allowlist entry
  by re-reading the two lines each `claim` names, rather than trusting the
  prior round's verdicts; none certified real drift, but two claims were
  inaccurate and one more citation was mis-paired in a shape the guard
  itself cannot see. Rule (a)'s match compared only the finding's second
  citation line, which a `return true;` mutant of that comparison
  survives, and which also could not tell a two-citation entry's cleared
  repeat from a THIRD, unreviewed repeat sharing the same second line;
  fixed with a dedicated fixture and a repeat-count check. The allowlist
  entry's match and its independent geometry re-check both gained
  `paragraphLine`, the doc line of the finding's own first citation: an
  entry was previously keyed by (doc, kind, real target, range, anchorKey,
  recorded geometry) alone, so the same coincidence recurring in a SECOND,
  unreviewed paragraph of a doc would silently inherit the first
  paragraph's verdict -- exactly the shape one entry was carrying (the
  same `init.ts` range cited, and separately drifting, from two paragraphs
  of `model-preselection.md`); the second paragraph's citation is now
  re-pointed to its own, different evidence instead, so the entry covers
  one paragraph only. The geometry re-check's duplicate-citation branch
  dropped a near-tautological "some citation exists at the recorded line"
  check (true of any citation the extractor produces, by construction) for
  one that reads the group's own citations, sorts them into document
  order, and checks the recorded lines by POSITION -- closing a mutant
  (`if (false)` on the old guard) no existing fixture caught. The bare
  `claim.length > 40` sanity check now also rejects a claim that never
  names one of its own entry's recorded lines, closing the gap that let
  three `subagent-contracts-superset.md` entries carry a long claim that
  never actually pointed at its own geometry. One inaccurate claim
  (`model-preselection.md`) said an uncited line named a "codex-only
  effort field"; it is opencode's own field for a non-Claude-family,
  non-Ollama provider, not a codex field at all, and no anchor exists that
  can widen the citation to cover it under this file's own occurrence-cap
  rule, so the claim was corrected instead. One real mis-pairing:
  `install-fence-mechanics.md` cited the OUTER per-dropped-role loop's
  gate/note for a sentence about the tier-variant SUB-loop, and the
  sub-loop's own gate/note for a sentence about the base-file note --
  swapped, citation-only, no content change. Known limit, unclosed this
  round: neither rule catches a citation that resolves and anchors cleanly
  but simply names the WRONG target -- no duplication, no anchor text
  recurring nearby -- which is exactly the shape this round's real
  mis-pairing was; both citations passed every existing check (including
  this guard) because nothing about either one, read alone or against its
  paragraph's siblings, looks wrong.
- Citation-sibling-drift guard, continuation-citation coverage (task
  agent-dx b50fd903): closed the guard's own documented coverage gap
  (round 1) that a path-less continuation citation (`:N-M#"..."`, whose
  path is implied by the preceding FULL citation earlier in the same
  paragraph) never matched `ANCHOR_CITATION_RE`, so the guard could not
  see one at all -- the form `model-preselection.md` alone carries four
  of. `extractSiblingGuardCitations` now also matches the anchored,
  path-less tail on its own (`ANCHOR_CONTINUATION_CITATION_RE`, anchor
  group required so a bare `:N-M` digit pair in ordinary prose is never
  mistaken for one) and resolves it against `governingPathByParagraph`,
  the nearest preceding full citation's own `citedPath` in the same
  paragraph -- the same "nearest preceding, same paragraph" BINDING RULE
  okf-kit's own short-form/continuation citations use in
  `citations-resolve.ts`. That mirrors the binding rule only, not the
  grammar (review round 3 correction: this bundle's anchored, path-less
  `:N-M#"..."` form IS backtick-wrapped; an earlier version of this
  bullet said it was not). okf-kit's own `CONT_COLON_RE` still misses it
  because its own closing backtick has to follow the digit range
  immediately, and this form's closing backtick follows the `#"anchor"`
  tail instead; `SHORT_FORM_COLON_RE` misses it too, both because a match
  right after a backtick is skipped and because no serial connective
  ("and", "also", ...) precedes it either -- okf-kit sees these citations
  as nothing at all, not merely as unresolved ones. Two fixtures pin the
  closed gap: a path-less
  continuation duplicating its governing citation's own range and anchor
  is flagged by the duplicate rule (drifted/corrected), and a
  discriminating fixture with two different full citations in one
  paragraph before the continuation, which only passes when the
  continuation binds to the NEARER of the two, not the paragraph's first.
  Run against the current bundle, the newly-visible continuation
  citations in `model-preselection.md` produced no new SIBLING-GUARD
  finding (duplicate-citation/wrong-sibling-anchor), allowlisted or
  otherwise -- see `docs/okf/log.md`. That measurement did not cover
  whether each continuation's own anchor still resolved against its
  target at head; it did not, by the time this round's own CHANGELOG line
  shift landed a few commits later -- see the round-2 follow-up bullet
  below.
- Citation-sibling-drift guard, okf-kit-porting decision (task agent-dx
  b50fd903, run `.ai/runs/2026-09-08-open-pool-batch44` D-006): the guard
  stays kit-local (this package's own `test/docs-consistency.test.ts`),
  not ported to okf-kit as an opt-in `citations-sibling` check. Who pays:
  kit-local means only this package's own OKF bundle is guarded by it,
  and every other fleet bundle with sibling citations (a paragraph
  repeating, or near-duplicating, one of its own citations) stays
  unguarded until each such bundle's own docs-consistency-style suite
  grows the same check by hand; porting would instead put the maintenance
  on okf-kit's maintainers, who would then carry the rule itself, the
  allowlist shape (recorded geometry, a falsifiable one-sentence claim,
  and the independent-review-classification process this file's own
  allowlist process block already documents) as a public, cross-repo
  contract, and a fleet-wide pin bump on every fix to it. Trigger to
  revisit: a second fleet bundle observed carrying real sibling-citation
  drift in a review pass (not merely plausible in the abstract) reopens
  the port decision.
- Citation-sibling-drift guard, continuation-citation coverage, review
  round 2 (task agent-dx b50fd903): the round-1 bullet above added
  continuation-citation EXTRACTION but not RESOLUTION at the three
  `matchAll(ANCHOR_CITATION_RE)` sites that check "anchor on last content
  line", "anchor <=3 times file-wide/exactly once in-range", "unanchored
  citation", and "citation stays inside one describe/it/test block" --
  and, separately (review round 3 correction: an earlier version of this
  bullet blamed a same-round CHANGELOG.md line shift for staling
  `src/init.ts`'s own line numbers; false, since editing CHANGELOG.md
  cannot move a different file's lines, and this branch had not touched
  `src/` yet at that point), all four of `model-preselection.md`'s
  continuation citations were already stale at this task's own merge
  base: `src/init.ts` last moved on 2026-09-05 (`60cb546`, task agent-dx
  #184, native Codex routing), and nothing detected the drift, since this
  round-1 bullet's own fix added continuation extraction only, not
  resolution, at the three sites above -- so the round-1 bundle re-run's
  "zero unallowlisted findings" never actually re-checked those four
  anchors' text against `src/init.ts` at head. All four re-pointed
  (citation-only) against `src/init.ts` at head; the fourth (into
  `composeClaudeAgentVariant`'s own call site) needed a freshly-derived
  anchor since its old text no longer occurs there at all (the call now
  takes three arguments, not two). `extractSiblingGuardCitations` is now
  also what the three resolution sites above call, instead of each
  running its own bespoke `matchAll(ANCHOR_CITATION_RE)` loop, so a
  resolved continuation is checked by those properties exactly like a
  full citation is; this is what would have caught the stale
  `model-preselection.md` anchors, had it existed in round 1. Four
  further gaps closed in the same extractor: `governingPathByParagraph`
  now resets (not merely leaves stale) on an unresolved/ambiguous full
  citation, matching okf-kit's own reset behaviour; a continuation-match
  overlap filter now also drops a match whose immediately preceding text
  is path-shaped regardless of file extension, so a citation into an
  extension `ANCHOR_CITATION_RE` does not recognise (a `.toml`, a `.tsx`)
  cannot have its own tail misread as a phantom continuation; the
  left-to-right, nearest-preceding ordering of full and continuation
  matches on one line, and the paragraph-scoping property (a continuation
  never resolves across a paragraph boundary), are now both pinned by
  fixtures rather than only described in a comment; and
  `ANCHOR_CONTINUATION_CITATION_RE`'s anchor alternation (previously a
  hand copy of `ANCHOR_CITATION_RE`'s own group 4 pattern) is now asserted
  to be a substring of it, throwing at module load on drift. Residual,
  unclosed this round, named next to the pre-existing fenced-code-block
  gap in the extractor's own comment: this guard's continuation form
  mirrors okf-kit's short-form BINDING RULE only, not its grammar (see
  the round-1 bullet above), so okf-kit's own `citations-resolve` rule
  still cannot see one of these citations at all; closing that gap means
  either changing okf-kit's own grammar (out of this task's scope) or
  accepting the guard-only coverage as the design. Review round 3 (LOW
  5): the three resolution sites above inherit the extractor's two other
  latent costs too, since they now call it -- a citation inside a fenced
  code block goes unchecked at those sites as well, and a document ending
  inside an unclosed fence makes them throw, same as this guard -- both
  accepted as the same currently-unused-shape cost, not a new one.
- Citation-sibling-drift guard, docs/okf/log.md's own citations (task
  agent-dx b50fd903, review round 3, D-037): review round 2 found that
  `log.md` -- excluded from `ANCHOR_OKF_DOCS` and therefore from every
  guard above, and from okf-kit's own citation grammar too -- is read by
  nothing, so citation-shaped historical text written into a log entry
  goes unchecked; round 1 of this task had already removed such text from
  one entry (`0f054d2`) and round 2 wrote the same shape into its own
  entry again. Rather than another round of rephrasing that recurs on the
  next entry, `log.md` gets its own guard in
  `test/docs-consistency.test.ts`: every full, anchored citation it writes
  must still resolve at head (the target exists, the anchor text sits
  somewhere inside the cited range), and it may never carry the bundle's
  path-less continuation form at all, since that form has no
  governing-citation semantics in `log.md` -- nothing resolves a
  continuation written there against anything, so it can only be stale
  prose dressed as a citation. Fixtures pin both rules both ways (a stale
  full citation fails, an unresolvable path fails, a continuation form
  fails even when it would resolve, a clean entry passes); run against
  the current bundle, both checks are clean, and every citation-shaped
  historical value the run reported was rephrased as plain prose, in the
  round-2 entry and in an older entry from task 9f72ae6d. Review round 4
  (D-050) removed this bullet's original hit counts rather than
  correcting them: they were typed by hand and did not match what the
  guard produces (see the round-4 bullet below for the rule and for where
  the live figures live instead).
  The round-2 entry's own false same-round-CHANGELOG-line-shift narration
  is corrected in place (see the review round 3 correction two bullets
  above for the identical fix here); `docs/okf/index.md`'s Maintenance
  section now names the new guard.
- Citation scanning is paragraph-joined, and the log guard is no longer
  silenceable (task agent-dx b50fd903, review round 4, D-050): both
  citation scanners in `test/docs-consistency.test.ts` matched per
  physical line while every doc in this bundle hard-wraps its prose, so a
  citation whose own text straddled a wrap matched neither regex and was
  invisible to every check built on them -- and re-running the regexes
  over raw document text cannot close that, since the string-anchor
  alternation forbids a newline inside the anchor by construction. Both
  scanners now consume one shared `citationScanParagraphs` helper that
  joins each paragraph's lines the way a hard wrap split them and maps
  every joined offset back to its physical line, so findings, allowlist
  geometry and failure messages still name real doc lines; a wrapped full
  citation with a stale anchor and a wrapped continuation form are each
  pinned by their own fixture. The same helper carries the one fence
  pass, so the `log.md` guard inherits the unbalanced-fence throw the
  round-3 hand copy had left behind (a single stray ``` excused every
  citation after it), and its non-vacuity floor now carries the live
  count in its own computed test name. The unanchored-citation brake and
  the block-straddle collector take their doc set and resolver as
  parameters, like the string-anchor collector already did, so the
  "a resolved continuation survives this collector" property is pinned by
  a synthetic doc set at all three sites instead of by source text alone;
  the brake's examined count is pinned as an exact delta (one added full
  citation raises it by one, one added continuation by one more) rather
  than by a floor a dropped-continuation mutant could sink under. The
  `log.md` resolver rejects a cited path carrying a `..` segment and
  asserts repository containment on its on-disk fallback, and a bare
  basename that also exists at the repository root is reported ambiguous
  with both candidates named instead of silently binding to this
  package's own file; the deeper repo-wide basename ambiguity okf-kit
  reports is still bound unconditionally by `anchorScopeResolve()`'s own
  documented design, named as the residual. Convention this round
  installs (D-050): a log entry or CHANGELOG bullet writes no hand-typed
  count of what a guard found; the live figures are the guards' own
  computed test names, read off a passing run.

### Fixed

- Three unpinned properties from the review round 4 lows above
  (task agent-dx 4ece8e1e) now have a discriminating fixture each: the
  `log.md` resolver's on-disk fallback is checked against an existing,
  outside-the-repository absolute path so its own containment conjunct is
  no longer redundant with the `..`-segment rejection; `extractSiblingGuard
  Citations` gets its own wrapped-citation fixture (full citation and
  continuation each straddling a hard line break), independent of the
  `log.md` guard's; and the previously duplicated `PATH_SHAPED_BEFORE_RE`
  path-shaped regex is now one module-scope const both call sites read,
  so the two copies can no longer drift apart.

## [0.31.0] - 2026-09-07

### Changed

- Tests only, no asset wording change. The reviewer prompt's output-contract
  yaml-block negative pin now slices from the output-contract heading (and
  requires exactly one yaml fence after it) instead of matching the first
  yaml fence in the file, so an unrelated fence earlier in the prompt cannot
  be mistaken for the output contract. The CHANGELOG's own prose copy of the
  fix-round mutation-probe replay rule is now pinned, anchored on the
  bullet's own opening text rather than the release heading above it, so
  the pin survives the bullet moving under a version heading. A new guard
  asserts every reviewer checklist item mirrored in SKILL.md (Placement,
  the GitHub Actions run-step replay, identifier drift) still carries its
  SKILL.md counterpart sentence, from one table of paired phrases, so
  either half going missing fails the same test.

- The implementer prompt now requires running every long test, build, or
  mutation-probe command in the foreground and waiting for it to finish
  before returning, never backgrounding it and ending the turn: a batch
  review found a probe run left running in the background whose result
  was only recovered by resuming the subagent later, which is not
  evidence the orchestrator can trust unattended. The reviewer and
  implementer prompts now both caution against a spawned-CLI test
  calibrated to a byte-count ceiling that sits inside the tool's own
  run-to-run noise (timing digits, temp-directory names): a batch review
  found exactly such a test pass locally and fail on the next run one
  byte off, with no code change, and the fix is to pin the argument
  under test in-process or assert the actual contract (a bound, or the
  presence of a warning), never a byte ceiling. SKILL.md's Delegate
  review step now prohibits running mutation probes in place against a
  worktree a reviewer subagent is concurrently reviewing, after a batch
  review found a reviewer verifying findings against a tree that was
  mutating under it from a concurrent probe; the fix is worktree
  isolation or waiting until the reviewer has returned. Consumers refresh
  their installs at the next release to pick up all three prompt changes.
  Motivated by agent-tasks task 0e17fb63; see `docs/okf/log.md` for the
  incident detail behind each of the three rules.

## [0.30.0] - 2026-09-06

### Added

- Decision records now use stable IDs and retain trigger/evidence, decision,
  accountable authority/source, consequences, and supersession links. The
  reviewer recommendation, orchestrator acceptance, and operator-only
  critical-waiver authority are explicit and remain separate; Markdown
  records evidence of authority rather than creating it.

- Acceptance-baseline/v1 is an explicitly adopted, creation-time run contract:
  canonical baseline and criterion records are propagated unchanged into each
  delegated task, and coverage references remain links to concrete result
  artifacts. Implementer returns include the delegated baseline identity and
  a per-criterion evidence-reference index; required empty references remain
  unresolved. All input/output blocks select the recorded contract explicitly,
  preserving original string-list contracts for established older runs.
  Existing runs are not migrated or classified from missing fields.

### Changed

- After independent review, a narrowly scoped docs-only closing delta may be
  accepted without another reviewer round when the entire unreviewed delta is limited
  to explanatory documentation, comments, or citations. Source/test edits and
  semantic changes to executable commands, configuration, policy,
  instructions, or behavior remain ineligible; the option applies only to
  low/medium documentation or maintainability findings, never high/critical
  or other ineligible findings. The recorded `05-review-findings.md` row
  preserves its Severity/Decision headers and records Decision `accepted`.
  Anchored by the analysis in
  `lava-ice-logs/2026-09-05/ow-kit-effort-analysis.md` section 7(iii).

- Task-slicing guidance now requires briefs to enumerate every file and doc
  site that references an identifier, config value, build context, or
  documented command the task will change, using annotated `relevant_files`
  and `relevant_docs` entries for sites outside the edit set. Anchored by
  thin n=3 evidence in
  `lava-ice-logs/2026-09-05/ow-kit-effort-analysis.md` sections 5(b) and
  7(v).

- On any round after a task's first, the orchestrator's briefing names
  every mutation probe named in an earlier round of this task, and the
  implementer replays each one, not only the round's new probes, before
  the next reviewer spawn, reporting each replayed probe in
  `mutation_probes` with a new `replayed` sub-field. A replayed probe
  whose mutant now survives or can no longer be applied is a regression
  signal, reported as such and resolved before the next reviewer spawn.
  `04-implementation-summary.md` gained a Mutation Probes subsection
  under Test Evidence to hold this evidence across rounds. The
  orchestrator's reviewer briefing names the replayed probes the
  implementer reports as killed, together with their `mutant` and
  `verified_applied_via` values, so the reviewer may skip re-running
  those; the reviewer output contract is unchanged. Anchored by the
  analysis in `lava-ice-logs/2026-09-05/ow-kit-effort-analysis.md`
  section 7(ii).

- The installed implementer and reviewer prompts now carry a checklist item
  for any diff that adds or changes a GitHub Actions `run:` step: replay it
  locally under the shell the step actually runs (`bash --noprofile --norc
  -eo pipefail` when `shell: bash` is set on the step or via
  `defaults.run.shell`, `bash -e` otherwise on Linux and macOS runners;
  Windows runners default to pwsh) before treating it as tested, with the
  expected-success and the expected-failure inputs, replaying a job's steps
  in their committed order, and guarding a step that expects a non-zero
  command inside an `if` or a `set +e`/`set -e` block. The reviewer replays
  in a scratch copy outside the reviewed working tree, keeping the replay
  compatible with its read-only Bash rule. The reviewer's `reproduction`
  field now names this replay as a second, explicitly non-probabilistic
  trigger alongside empirical/probabilistic evidence, with `sample_size:
  not_applicable` allowed. SKILL.md points to the installed implementer
  prompt for the rule. Anchored by the analysis in
  `lava-ice-logs/2026-09-05/ow-kit-effort-analysis.md` section 7(vi).

- The installed reviewer prompt now carries a checklist item for identifier
  drift: after a change that deletes or renames an exported identifier,
  type, config key or file, comments, README, CHANGELOG `[Unreleased]`
  prose, and doc comments that still describe the old name as current are
  drift and are findings. Names the check to run, when connected, as a
  drift check over the base..head range; the mechanical guard is
  `agent-primitives drift` (see the agent-primitives package). Anchored by
  the analysis in `lava-ice-logs/2026-09-05/ow-kit-effort-analysis.md`
  section 7(iv).

## [0.29.0] - 2026-09-05

### Added

- Native Codex custom agents under `.codex/agents/`, including profile-scoped
  roles and optional effort-tier variants with explicit model and effort.
  The initial routing uses Astra for review/advice and implementation
  escalation, Sol for discovery/slicing, Terra for regular implementation,
  and Luna for narrowly scoped low-tier work.
- Harness-specific role/tier routing overrides through `--routing <file>`
  on `init`, `setup`, and `apply`, persisted alongside the legacy `models`
  configuration. Optional `--codex-catalog <file>` checks selected Codex
  model/effort pairs against a supplied catalog before installation writes.

### Changed

- Agent-led installation and deliberate model refresh are the recommended
  entry point. The agent inspects capabilities and existing preferences,
  applies authorized scoped changes through the CLI, and reports verification
  gaps. The CLI remains available as the reproducible installation backend.
- Codex workflow guidance uses native role delegation when supported, with an
  explicit inline fallback for environments without native subagents. Normal
  reinstallation preserves recorded routing; model changes use explicit
  overrides or documented operator synchronization.


## [0.28.0] - 2026-09-04

### Added

- The explorer, reviewer, and implementer prompts, and `SKILL.md`'s
  Discover step, each gained one tool-agnostic sentence pointing the role
  at a connected structural code-search, verify, or mutation-probe runner
  when one is available in the session, in place of raw grep, hand-editing
  probe files, or reading full logs. Anchored by a pandora-workspace
  measurement of subagent tool-call patterns (see run
  `.ai/runs/2026-09-03-agent-tools-kit`).

### Changed

- `init`'s interactive harnesses prompt on a target whose own manifest
  recorded a real `harnesses: []` (a deliberate `--harness none`
  templates-only install) now starts with nothing pre-checked, matching
  `apply`'s existing semantics, instead of pre-checking whatever
  `detectHarnesses(targetDir)` found on disk. Decision D-002 (agent-dx
  7669907c): the weak-signal argument that motivated `apply`'s own fix
  (agent-tasks fe834823, a stray harness config left on disk, e.g. a
  `.claude/` directory, is not the recorded intent, the manifest is)
  applies to `init` identically, and the earlier fix's concern (ask
  instead of silently falling back to templates-only) is preserved
  because the prompt still appears and still annotates detection with a
  " (detected)" label; only the pre-check now follows recorded intent
  instead of on-disk detection. `init` and `apply` now share one
  resolution inside `resolveInitInputs` (`stickyPreChecked ?? []`,
  `stickyAnnotateDetected ?? detected`) instead of `init`'s own call site
  relying on a different default.

## [0.27.0] - 2026-09-01

### Added

- The implementer output contract gained a `commits` field: a YAML list of
  the full commit shas produced on the task branch, in order, `commits: []`
  when the task produced no commit. A contract field is checked by the
  subagent misfire rule; a prose ask in the brief is not, so implementers
  kept omitting the commit sha and the orchestrator had to re-derive it
  from git. The misfire rule now also treats an omitted `commits` field, on
  a task assignment that asked for a commit, as a misfire.

### Fixed

- Interactive `apply` on a target whose own manifest recorded a real
  `harnesses: []` (a deliberate `--harness none` templates-only install)
  now starts its harnesses checkbox with nothing pre-checked at all:
  previously the prompt pre-checked whatever `apply`'s harness fallback
  chain (the target's recorded harnesses, else the operator manifest's
  defaults, else detection, else `claude`) resolved to, which is never
  empty, so a bare Enter silently re-widened a deliberately
  templates-only install. The prompt now pre-checks nothing on this path
  regardless of what is on disk; selecting a harness in the prompt still
  adds it, same as before. The checkbox still shows the " (detected)"
  label on a harness that already has files on disk, so the operator can
  still see it before deciding.
- `apply` now keeps a target whose own manifest recorded a real
  `harnesses: []` (a deliberate `--harness none` templates-only install)
  templates-only on a flagless, non-interactive re-run, matching `init`'s
  existing behavior: previously, `apply` never passed
  `previousIsRecordedManifest` to `resolveInitInputs`, so the
  harnesses-stickiness gate that already protected `init` never fired for
  `apply`, and a flagless `apply` could silently widen a templates-only
  target back out to the operator's default harness or whatever
  `detectHarnesses` found on disk. `apply` now sets
  `previousIsRecordedManifest` from whether the target actually has its own
  repo manifest, and `buildApplyPrevious` carries that manifest's
  `harnessesRecordedEmpty` straight through into the synthetic `previous`
  it hands `resolveInitInputs`. An explicit `apply --harness <list>` still
  overrides, the same as it always could, and a target whose `harnesses`
  field is missing or malformed (not a real recorded empty set) still falls
  through to the existing fallback chain unchanged. Interactive `apply` is
  unaffected in intent: it still prompts (agent-tasks 8602a952).

## [0.26.0] - 2026-08-30

### Added

- The orchestrator now writes a per-worktree run pointer, `.ai/run`: a plain
  text file whose first non-empty line is the absolute path of the run
  directory, one written in every repository or worktree a run touches
  (`SKILL.md` Run state, step 1, and all three Harness notes bullets;
  `agents-md-section.md` Run state gained the matching bullet). For a run
  spanning more than one repository, `00-goal.md` now also carries one keyed
  `run-base[<repo-basename>]` marker per repository alongside the existing
  unkeyed one, exact form `<!-- solution-acceptance: run-base[<repo-basename>]
  = <sha> -->`; the shipped template line uses the placeholder key
  `<repo-basename>` and value `<sha>` as a documentation example. Both are
  written for a new consumer: the `.ai/run` pointer and the keyed marker are
  read by grounding-mcp's `ow-run-completeness` reader, released as
  `@lannguyensi/grounding-mcp` 0.9.0 (agent-grounding task
  `design/ow-run-pointer-binding`, agent-tasks 43a7ef58, PR #198). The
  reader resolves a run through the pointer first and falls back to scanning
  the repository's own `.ai/runs/` (newest by name) only when no pointer file
  exists, so kits and repos without the pointer keep working exactly as
  before; the run-base marker's own date-heuristic fallback for a `TODO`
  value is a separate mechanism and is unchanged. `README.md` ("What gets
  installed") and `INSTALL-AGENT.md`
  ("Write surface" and the manual scaffold list) now note that `.ai/run`
  should be added to the repository's `.gitignore` (the installer does not
  edit `.gitignore` itself). Pinned by new tests in
  `test/template-markers.test.ts` (the keyed placeholder line's exact text,
  its whole-line-comment shape, its position directly below the unkeyed
  marker, and that the existing unkeyed `run-base` regex still matches
  exactly once) and a new `test/docs-consistency.test.ts` describe block
  (the pointer contract's phrases in SKILL.md Run state, the exact keyed
  example string, step 1, each of the three Harness notes bullets
  individually, the agents-md-section bullet, and the README/INSTALL-AGENT
  gitignore notes). Anchors in `docs/okf/*.md` that cite line ranges in
  `SKILL.md`, `test/docs-consistency.test.ts`, and
  `test/template-markers.test.ts` drifted out of range because of the line
  shifts this change introduces; those anchors were re-pointed in the same
  PR, and `run-state-lifecycle-and-markers.md` gained a section documenting
  the pointer and the keyed marker.
- Two review rounds on the run-pointer change above corrected inaccurate
  claims and hardened the pinning tests. `SKILL.md` Run state now states the
  pointer contract as a short lead sentence plus three bullets (what the
  pointer's content is, when to write, overwrite, and remove it, and to
  make sure it is ignored before writing it), followed by a separate
  paragraph on how the run-completeness reader uses it: pointer first,
  falling back to that repository's own `.ai/runs/` (the run there that
  sorts newest by directory name) only when no pointer file exists, with a broken pointer rejected outright
  rather than falling back; the exact accept/reject rules are left to the
  consuming gate's (grounding-mcp) own documentation, not restated here.
  The keyed-marker grammar sentence is now a single generalised rule: write
  the marker exactly in its documented form, on its own line; a deviating
  line is either rejected, which blocks the run, or not recognised at all
  (for example inside a list bullet), which leaves the binding for that
  repository silently missing. The consumer detail that a real key left
  with the placeholder value `<sha>` is read as-is and blocked by the
  verdict layer lives in `docs/okf/run-state-lifecycle-and-markers.md`,
  not in the skill text. `test/docs-consistency.test.ts`'s pointer-doc
  describe block now routes six of its eight checks through one shared
  `expectPointerMention` helper that asserts the exact phrase `` `.ai/run`
  pointer `` (a bare `.ai/runs/` mention alone cannot satisfy it); the
  SKILL.md Run state contract check and the exact-keyed-example check keep
  their own specific phrases instead, and a further check pins the
  grammar rule's wording ("on its own line", both deviation outcomes).
  `test/template-markers.test.ts`'s property test now carries
  grounding-mcp's `KEYED_RUN_BASE_STRICT` and `PLACEHOLDER_KEY` regexes
  verbatim, kept in sync by hand, instead of a locally tightened mirror,
  and still asserts that two constructed near-miss variants (uppercase,
  space before the colon) do not match. `agents-md-section.md`'s
  run-directory bullet still notes the run directory can live "in the
  workspace or a touched repository". `docs/okf/run-state-lifecycle-and-markers.md`
  carries the corrected claims plus the consumer's own test-measured
  evidence for the scan fallback and the malformed/not-seen split, and
  every `docs/okf/*.md` anchor that cited a line range shifted by either
  round's edits was re-pointed in the same PR.
- An operator-level install layer: a new `operator-manifest.ts` module and
  an operator home directory (default `~/.orchestrator-workflow/`,
  overridable via the `ORCHESTRATOR_WORKFLOW_HOME` environment variable)
  hold one manifest per operator (`{ kit, schemaVersion: 1, defaults: {
  harnesses, profile, tiers, models }, targets: [{ path,
  lastAppliedVersion, lastAppliedAt }], createdAt, updatedAt }`), separate
  from each repository's own `.ai/workflow/manifest.json`. Four new
  subcommands sit alongside the existing per-repository `init`/`uninstall`,
  which stay fully supported and unchanged: `setup` writes or updates the
  operator defaults without touching any repository; `apply --target
  <repo>` projects those defaults, and the target's own previously
  recorded settings, onto one repository through the same
  option-resolution logic `init` uses (`resolveInitInputs`, extracted for
  reuse), and registers the target, by its resolved real path, in the
  operator manifest, with `--sync` inverting precedence so the operator's
  defaults win over the target's recorded profile/tiers/models, and
  `--pin`/`--unpin`/`--force-pin` controlling the new per-repo kit-version
  pin (below); `doctor [--json] [--prune]` walks the registry and reports
  each target's status (`clean`, `divergent`, `version-lag`, `drift`,
  `missing`, `no-manifest`, `unverifiable`), exiting `2` when the operator
  manifest is missing or unreadable (or, with `--prune`, when the manifest
  lock cannot be acquired or the rewrite fails), `1` when any target is
  `drift`/`missing`/`no-manifest`/`unverifiable`, else `0`, and `--prune`
  removes `missing`/`no-manifest` targets (never `unverifiable`) and
  rewrites the manifest in normalized form; `adopt [dir] [--json]` registers an
  already-installed repository verbatim, touching nothing in it,
  bootstrapping the operator manifest from the repository's own recorded
  settings when none exists, recording the repository's own version as
  `lastAppliedVersion`, and printing that target's `doctor` report (exit
  `1` only on drift, exit `2` for a precondition failure). Design
  decisions: no new binary, all four subcommands live on the existing
  `orchestrator-workflow` CLI; the registry is implicit, `apply`/`adopt`
  register as a side effect of a real run and `doctor --prune` is the only
  way to remove an entry; a multi-repo workspace root is an ordinary
  target, nothing special. `README.md` gained a new "Operator-level
  install" section and `INSTALL-AGENT.md` gained the operator path (an
  installing agent runs `apply` instead of `init` when an operator
  manifest already exists, and `adopt` for an already-installed
  repository) plus the new operator-home and `pin` entries in its Write
  surface list. Consumer-side evidence: agent-tasks `b457ee55`, PRs
  #142-#147.
- The repo manifest (`.ai/workflow/manifest.json`) gained one optional
  field, `pin`: a kit-version string. `apply --pin <version>` sets or
  replaces it (trimmed; empty, whitespace-only, or containing internal
  whitespace rejected as a usage error, exit `2`, writing nothing),
  `--unpin` clears it, and `--force-pin` advances an existing pin to the
  running version (a no-op on an unpinned target); read by `apply`'s pin
  gate and by `doctor`, which on a pinned target compares the pin against
  the installed version instead of the installed version against the
  running kit. Purely additive: a
  caller that never sets it sees a byte-identical manifest to before.
- `init --harness none` (the literal word `none`, alone): a templates-only
  mode that writes only `.ai/workflow/**` and `.ai/runs/.gitkeep`, records
  `harnesses: []` in the manifest, and touches no `AGENTS.md`, `CLAUDE.md`,
  or per-harness directory. `none` combined with a real harness name
  (`none,claude`, either order) is a usage error rather than an implicit
  precedence rule. A plain re-run (no `--harness` flag) after a recorded
  `harnesses: []` install stays templates-only instead of falling back to
  filesystem detection; a later `init --harness <list>` on the same target
  adds harness files and manifest entries additively, without touching the
  already-installed templates. `apply` shares the same option parsing (an
  explicit `--harness none` on an `apply` call resolves to templates-only
  too) but not the re-run stickiness: `apply`'s own harness fallback chain
  (target's recorded harnesses, else the operator defaults, else detection)
  is unchanged, so a target `apply`-installed as templates-only is not
  guaranteed to stay that way on a flagless `apply` re-run, a gap left open
  by this change rather than closed. The closing summary line prints
  `templates only` instead of `installed for: ` followed by nothing.
  Motivated by friction filed 2026-08-28 while refreshing an agent-tasks
  install that had ended up in the templates-only manifest shape (`harnesses:
  []`, produced by a 0.14.0-era install with no harness configured) with no
  supported way to reproduce or re-render that state: `--harness none`
  rejected the literal value, and `--harness ""` fell back to detection,
  which under `--yes` installed `claude` unasked. Documented in `README.md`
  ("Non-interactive") and `docs/okf/install-fence-mechanics.md` (new
  "`--harness none` (templates-only mode)" section). Agent-tasks 613316c9.

### Changed

- `setup`, `apply`'s registration step, `doctor --prune`, and `adopt` all
  write the operator manifest through the same locked write API,
  `updateOperatorManifest`/`withOperatorManifestLock`, backed by one
  advisory lock (`.manifest.lock` in the operator home, stale after 30s)
  so concurrent `orchestrator-workflow` invocations on one machine cannot
  race each other's writes.

## [0.25.0] - 2026-08-27

### Added

- A "Review-round escalation budget" (`SKILL.md`, new section right after
  the existing Round-2 halt rule): by the second round-2 halt signal on a
  task, or its third `fix_required` review round, whichever comes first,
  the orchestrator now picks one of three escalations, tier/model
  escalation, an advisor spawn, or an operator merge-hold, instead of
  running another round unaided, and records the choice in
  `03-decisions.md`'s new Review-round escalation section (the
  `review-round-escalation` marker: `n/a | tier_escalation | advisor |
  merge_hold`, `n/a` a deliberately fail-open default since most runs
  never trigger the budget at all, unlike the `TODO` fail-closed sentinel
  the `solution-acceptance:` marker family uses). Which of the three is
  picked stays a judgment call; only that one is picked and recorded is
  now mandatory, and escalating never substitutes for a review round.
  `agents-md-section.md` carries the same rule in short form. The
  reviewer output contract (`SKILL.md` and `reviewer.md`) gained a
  `recurrence: new | repeated` field per finding, and step 7 now has the
  orchestrator name the review round number in the briefing when it is
  not the task's first, so the reviewer can classify each finding against
  the rounds it was told about instead of the orchestrator re-deriving
  recurrence by hand. `03-decisions.md`'s new marker is a documented
  convention only: nothing in this package's own code reads it today
  (unlike the `solution-acceptance:` markers, which grounding-mcp's
  run-completeness reader does parse); wiring it into that reader, if
  wanted, is a follow-up in the consuming project, not part of this
  change.

  Evidence: agent-tasks d03af8f6 (pandora run
  `.ai/runs/2026-08-26-open-pool-batch30`, a harness risk-gate deletion
  arm) ran five implementer rounds on the same effort tier (rounds 1-5, the
  default-tier implementer, Sonnet) before this rule existed; each reviewer
  round found one new HIGH on the permissive side of the same detection layer
  (first-segment matching, wrapper flags, xargs flags, a find-root premise
  twice, xargs `-i`/append), and the Round-2 halt rule's split-or-redesign
  response was applied three times (D-014, D-019, D-022/D-023) without ever
  escalating tier, model, or to the advisor, and without a merge-hold. Only
  after round 5 did the operator suggest a stronger model (D-024); round 6, on
  Fable with the `-xhigh` variant, found and closed twelve further fail-open
  classes in one round by its own 248-probe audit, and the following review
  found only one remaining, a documentation-only medium. A same-run comparison
  task, agent-tasks da823721, needed three rounds with one round-2 halt and
  was accepted after it, well inside this budget. This is the first data
  point relating implementer model strength to round count on a
  permissive-security-parser class of task; the 2026-08-24 tier A/B (see
  `[0.23.0]` below) measured only
  `implementer-low` against the default tier on a different task shape,
  not model strength, so whether a stronger model generally shortens
  these rounds remains open.
- A new `okf-anchor-guard` job in `.github/workflows/ci.yml` (this repo)
  runs okf-kit's anchor check against `docs/okf` and fails the build (no
  branch-protection change; master has no required checks today) when an
  edit to `SKILL.md`, an agent template under `assets/agents/`,
  `src/models.ts`, a `test/*.test.ts` file, any other `src/*.ts` module,
  a run template under `assets/templates/`, or `assets/agents-md-section.md`
  shifts a cited range out of the section or text an anchored bundle
  citation names, instead of only the existing warn-only `okf-staleness.yml`
  drift watch (which never blocks by design and stays untouched). Every
  in-scope bundle citation into those source categories now carries a
  string-form anchor (up from a first-round draft that review round 2
  found had missed 44 bare, non-backtick-delimited citations in two of the
  five docs/okf siblings; the citation parser was corrected to match
  okf-kit's own backtick-optional shape; scope later widened from the
  original four categories to every `src/*.ts` module and every
  `assets/templates/*.md` plus `assets/agents-md-section.md`, agent-tasks
  ca9d5048); the `CHANGELOG.md` citations still carry heading anchors from
  the prior round (that mechanism is untouched, but every CHANGELOG entry
  added above them, this one included, re-points all of them -- see
  `docs/okf/log.md` for the live count and the re-point history, not
  hand-copied here since it drifts with every CHANGELOG edit).
- Every anchor now satisfies two mechanically-checked properties review
  round 2 added (a first-round anchor sitting on a wide range's first line,
  as 107 of 121 did, survives an insertion shorter than the range itself --
  measured: round 1 had 46 SKILL.md-targeting anchors, and a 1-line
  insertion near the top of SKILL.md left 24 of them silently green): (a)
  the anchor text occurs on the LAST line of its cited range (ranges were
  narrowed where needed to end on real content rather than a
  blank/closing-brace line), and (b) it occurs at most 3 times in the
  whole target file (23 first-round anchors used a too-common token, e.g.
  `describe(`, and were
  replaced). Two anchors were additionally re-pointed because the text
  they carried did not match the claim their citing sentence made, not
  just its mechanical position; see `docs/okf/log.md` for both. Pinned by
  three new tests in `test/docs-consistency.test.ts` (version-pin
  coverage extended to every `.github/workflows/*.yml` file, not just
  `okf-staleness.yml`; the last-line/occurrence-cap rule, verified red
  against the first-round anchors and green against this round's; and an
  erosion brake asserting zero unanchored in-scope citations going
  forward). `ci.yml`'s anchor-finding jq filter now matches any
  `anchor-*`-tagged finding by pattern instead of four hardcoded rule
  ids, guarded by a new self-test step that builds a throwaway fixture
  bundle with one deliberately drifted anchored citation and requires the
  filter to catch it before the real check runs.
  `okf-kit check` reports the same 0 errors / 13 warnings / 22 notices
  before and after this round's full anchor rewrite (0 anchor findings
  either way; the 13 pre-existing warnings are unrelated
  `install-fence-mechanics.md` short-form findings against `init.test.ts`
  and `init.ts`). Differential mutation probe, replacing the first
  round's single 27-finding number: inserting `k` dummy lines near the
  top of SKILL.md, 52/52 (100%) of its unique cited ranges now produce a
  finding at `k=1`; 51/52 (98%) at `k=2`, one named exception (a
  same-block token collision, see `docs/okf/log.md`). A `package.json`
  patch-version bump still leaves the anchor-finding count at 0,
  confirming no false positive. Residual gaps named in `docs/okf/log.md`:
  a content change inside a cited range that neither shifts its line
  count nor disturbs the anchor text stays invisible to this check
  (mechanical, never semantic, the same limit okf-kit's own README
  documents), plus the one named same-block token collision above
  (agent-tasks task 578f5bfd, review round 2; following the
  anchored-citations feature itself, task 5c8013c0, and its release, task
  c0effc67).

### Changed

- `docs/okf/subagent-contracts-superset.md`: rewrote its 22 sibling short-
  form citations (21 initially, plus one missed and fixed this round) from
  the parenthesized form (`(N-M)`) to the colon form (`, :N-M`) so
  `citations-resolve` checks them again. Neither form was ever machine-
  checked in a released `okf-kit`: the colon-form gate and the drop of
  paren-form collection landed in the same `[Unreleased]` entry, so
  "dropped" overstates it. Inserting this entry shifts every later line
  number in this file, so any absolute-line `CHANGELOG.md` citation below
  it breaks until re-pointed; this round re-points all sixteen such
  citations across the three touched docs/okf siblings
  (`subagent-contracts-superset.md`, `review-gate-and-waivers.md`,
  `run-state-lifecycle-and-markers.md`), each checked against the
  `## [x.y.z]` section its own sentence names, not against a byte-diff of a
  moving base. `okf-kit check` against a repo build (not the published
  package) reports 0 errors / 13 warnings / 22 notices; all 13 are
  pre-existing `install-fence-mechanics.md` short-form findings unrelated
  to this change, so the three touched docs carry no citations-resolve or
  sources-fresh finding of their own (log.md records the fuller
  sources-fresh investigation, since that count depends on this round's
  commit shape, not on the citations themselves). Coverage holds only
  against a repo build: CI's `okf-staleness.yml` still pins the published
  `okf-kit@0.5.0`, which predates short-form colon resolution, so it
  reports 0 short-form findings until that release ships (agent-tasks task
  2e3e5f4b).
- All sixteen `CHANGELOG.md` citations across the three `docs/okf` siblings
  above now also carry a heading anchor (`` `CHANGELOG.md:N-M#x.y.z` ``, a
  new `citations-resolve` form -- see okf-kit's own CHANGELOG for the
  design), pinning each one to the release section its own sentence names
  instead of only to a line range that a future top-of-file insertion can
  silently shift into the wrong section. `okf-kit check` against a repo
  build still reports the same 0 errors / 13 warnings / 22 notices as
  above (all pre-existing, unrelated to this change); a mutation probe that
  moved one migrated citation's range into its neighbouring release
  section, and a second probe that inserted a dummy entry at the top of
  this file (shifting every citation below it), were both caught by the
  new anchor check and reverted (agent-tasks task 5c8013c0).

### Corrections

- Correction to the "Known limit of the pack" note in the 0.24.0 entry
  below: this is not an `orchestrator-workflow` behavior change, it
  documents a `slop-detector` fix. The 0.24.0 note described a known limit
  of `placement-slop`, that an `allow` match suppressed every placement
  rule on the line it matched, not just the marker span it was meant to
  excuse. `slop-detector` has since fixed this (`placement.allow` is now
  span-scoped, not line-wide). Consumer-visible effect: a config that
  reported clean before can now report a `block`-severity finding (e.g.
  `placement-slop/home-path`) when a home path, a date, or a tally phrase
  shares a line with an allowed marker.

## [0.24.0] - 2026-08-24

### Changed

- **Moved org-, machine-, and point-in-time-bound evidence out of the kit's
  reusable instruction files; rule text is unchanged.** Public,
  tool-agnostic kit files (`SKILL.md`, `agents-md-section.md`) now carry
  rules and procedures only; the measurements, dates, sample sizes, task
  ids, and incident tallies that used to sit inline are recorded here in
  the changelog instead, with a one-line pointer left in prose.
  - `SKILL.md` step 6 ("Delegate implementation"): the parenthetical
    `(2026-08-24 A/B measurement, n=8: implementer-low reached accept a
    median 320 seconds slower, p=0.016, with 9 high-plus-critical review
    findings against 1 and 8 fix rounds against 1)` is now `(anchored by an
    A/B measurement; see CHANGELOG 0.23.0)`. The full numbers already live
    in the 0.23.0 entry below.
  - `agents-md-section.md`'s Scaling delegation bullet: the paragraph
    naming the A/B's `n=8`, the median slowdown, `p=0.016`, the
    high-plus-critical finding count, the fix-round count, the Haiku 4.5
    model detail, and agent-tasks task `7f38899d` is replaced by "This rule
    is anchored by an A/B measurement; the data and the model caveat are
    recorded in the orchestrator-workflow CHANGELOG (0.23.0)." Same data,
    same 0.23.0 entry.
  - `SKILL.md`'s "Subagent misfire rule": the incident tally `(four so
    far)` and the whole reviewer/model-correlation passage ("So far this
    signal has only been observed for the reviewer role ...", including the
    0.21.0 advisor remark and the pointer to the per-role model
    preferences) are removed. The rule itself (the signal definition, the
    contract-parse and near-instant detection signals, the
    resume-over-respawn preference and its reasoning, the respawn fallback,
    the watchdog-stall exception, the `03-decisions.md` record requirement,
    and "a misfired review is not a review") is unchanged. The removed
    passage, verbatim, for the durable record: "Every incident of this
    exact signal (a return within seconds, zero tool calls, harness or
    system boilerplate instead of the output contract) whose outcome was
    recorded (four so far) has resolved on the first resume attempt; fall
    back to a fresh respawn only if the resume attempt itself misfires the
    same way. So far this signal has only been observed for the reviewer
    role, a role whose default model differs from explorer's,
    task-slicer's, and implementer's (since 0.21.0 the advisor shares the
    reviewer's default model too; the advisor has had no spawns yet, so it
    contributes no evidence either way; see the per-role model
    preferences); treat that correlation as an open lead worth watching as
    more incidents accumulate, not as a confirmed cause." Of the four
    resume outcomes recorded for that signal, three were on 2026-07-16 and
    one was on 2026-07-20. The watchdog-stall exception's removed sentence,
    also verbatim: "This resume-over-respawn preference does not extend to
    a structurally different misfire class: a mid-run watchdog stall (the
    subagent goes idle partway through a run rather than returning
    near-instantly) did not resolve on resume in the one measured incident
    of that class, it stalled a second time, and only a fresh, explicitly
    constrained respawn produced a contract-valid review; treat a watchdog
    stall as outside this preference."
  - `SKILL.md`'s Run state paragraph: "see the grounding-mcp 0.6.0 docs for
    the full consumer semantics" is now "see the consuming gate's
    documentation (grounding-mcp) for the full consumer semantics", dropping
    the pinned version number.

### Added

- **Reviewer placement check.** `reviewer.md`'s "Check, at minimum" list
  gains a check for org-, machine-, or point-in-time-bound evidence (dates,
  sample sizes, task ids, home paths, incident tallies) leaking into a
  reusable instruction file (a skill, an agent prompt, an AGENTS.md
  section, a template); the fix it recommends is moving the evidence to the
  changelog, the run files, or the consuming workspace and leaving a
  one-line pointer.
- **Hand-off placement check.** `SKILL.md` step 9 ("Hand off") gains one
  sentence for the orchestrator: check before handing off that no such
  evidence was added to a reusable instruction file.
- **`placement-guard` CI job.** A dedicated job in agent-dx's
  `.github/workflows/ci.yml`, separate from the package matrix, builds
  `slop-detector` and runs its opt-in `placement-slop` pack against the
  monorepo's instruction files (`packages/orchestrator-workflow/assets/**`
  and `packages/agentic-coding-playbook/**`, configured via the repo-root
  `slop.config.yml`), failing on block-level violations.
- **Root `slop.config.yml`.** Opts the `placement-slop` pack in for the CI
  job, configures the `LanNguyenSi` org marker with `allow` entries for its
  two legitimate repo links (`github.com/LanNguyenSi/`,
  `raw.githubusercontent.com/LanNguyenSi/`, both anchored to a full
  `https://` URL), widens the pack's instruction-file globs to cover this
  package's `assets/` tree and the `agentic-coding-playbook` package, and
  overrides `placement-slop/dated-evidence`, `placement-slop/tally-phrase`,
  and `placement-slop/opaque-id` from their pack default of `warn` to
  `block`, so the CI job actually fails on a leaked date, tally phrase, or
  opaque id instead of only warning (a home path or an unlisted org marker
  was already `block` by pack default). `packages/github-api-tool/SKILL.md`
  carries two pre-existing dated examples that this severity change would
  now block; it is `ignorePaths`-excluded pending a follow-up cleanup of
  that unrelated package.
  Known limit of the pack, unchanged here: an `allow` match suppresses
  every placement rule on that line, so a home path or a date that shares
  a line with an allowed repo URL is not reported; a span-scoped allow is
  a slop-detector follow-up.

## [0.23.0] - 2026-08-24

### Changed

- **Tightened the `implementer-low` tier rule from discretion to a checkable
  gate on the task contract.** `agents-md-section.md`'s Scaling delegation
  bullet and `SKILL.md` step 6 ("Delegate implementation") no longer say
  `-low` "fits mechanical, narrowly scoped tasks" for the implementer;
  `implementer-low` is now spawned only when none of the following hold: an
  acceptance criterion demands a test, typecheck, lint, or build run; the task
  assignment names mutation probes to run; or the task slicer's
  `suggested_tests` came back non-empty. A task with any of those, including a
  bugfix that looks mechanical, runs on the unsuffixed implementer or higher.
  When it is unclear whether a criterion demands a run, exclude
  `implementer-low`. The explorer and the task-slicer keep the prior
  discretionary `-low` guidance unchanged, since no equivalent measurement
  exists for those roles. Operator decision 2026-08-24 after a Tier-A/B
  measurement of implementer-low as installed (Haiku 4.5) against the default
  implementer (Sonnet 5, effort medium) (agent-tasks task 7f38899d), blinded,
  n=8, identical tasks in both tiers: implementer-low reached accept a median
  320 seconds slower (p=0.016), drew 9 high-plus-critical review findings
  against 1, and needed 8 fix rounds against 1. The A/B's implementer-low ran
  on Haiku 4.5, which does not support the `effort` parameter, so the harness
  ignores the pinned `effort: low` on that model; the measurement compared
  Haiku 4.5 without effort control against Sonnet 5 at `effort: medium`.

## [0.22.0] - 2026-08-20

### Changed

- **Default subagent spawns no longer inherit the orchestrator session's
  effort.** Every unsuffixed default agent file (`explorer.md`,
  `task-slicer.md`, `implementer.md`, `reviewer.md`, `advisor.md`) now
  carries its own pinned default effort, unconditionally, regardless of
  whether `--tiers` is on: `effort: medium` for explorer, task-slicer, and
  implementer, `effort: high` for reviewer and advisor
  (`TIER_DEFS[DEFAULT_TIER[role]].effort`, the same tier data `--tiers`
  already used, applied by `composeClaudeAgent` for every install, tiers
  flag or not). opencode gets the matching pinned line via
  `opencodeEffortLine` (renamed from `opencodeVariantEffortLine`, now shared
  by the default file and the tier variants): a resolved Claude-family model
  gets `variant: high` for reviewer/advisor and no effort field at all for
  the three medium-default roles (opencode's `variant:` option does not
  distinguish an effort below `high`, the same collapse tier variants
  already documented), a non-Claude-family provider-qualified model gets
  `reasoningEffort: medium`/`reasoningEffort: high`, and Ollama, a
  provider-less id, or an unresolved model gets no effort field either way.
  Practically: on a high-effort orchestrator session, a default subagent
  spawn used to silently run at that same high effort; it now runs at its
  own role's pinned effort instead, which is weaker (and cheaper) for the
  three medium-default roles. Escalate deliberately via the `-high`/`-xhigh`
  tier variants (`--tiers`) when a task actually needs more.
  **`CLAUDE_CODE_EFFORT_LEVEL` still beats this pin**: when the harness
  environment sets that variable, it overrides every installed agent's
  frontmatter `effort:`, default files and tier variants alike, the same
  warning `--tiers` already carried. **opencode cannot express `medium` for
  a Claude-family model at all**: the `variant:` field only distinguishes
  `high`/`max`, so a Claude-family default file for explorer, task-slicer,
  or implementer renders with no effort field, falling back to whatever the
  resolved model's own default happens to be.
  The default file's content stays byte-identical whether or not `--tiers`
  is also on, since the pin does not read the `tiers` flag; this invariant
  is now belt-and-suspenders tested directly (a two-target diff, not just
  inferred from reading the source).
  A `--tiers`-off install (the default) renders no variant files at all, so
  it has no in-install escalation path off a default's pinned effort; pull
  `init --tiers` afterward if a task needs one.

## [0.21.0] - 2026-08-20

### Added

- Advisor role: a fifth subagent, read-only and installed only under the
  `full` profile (never under `minimal`, the same as explorer and
  task-slicer), with a default model of `opus` (`ROLE_TIERS`: `high, xhigh`,
  `DEFAULT_TIER`: `high`, so `--profile full --tiers` renders 15 files per
  harness instead of 13: 5 default files plus 10 variants). Unlike the other
  four roles, the advisor is escalation-only: the orchestrator spawns it only
  at a defined set of triggers (architectural uncertainty, requirements that
  contradict each other, multiple valid solution paths where committing to
  one is expensive to reverse, repeated implementation failures on the same
  task, a review deadlock, or a high-risk decision), never as a standard
  pipeline step. The advisor reads the situation, lays out options with
  pros/cons/risk, and recommends; it never decides and never writes code —
  the orchestrator still decides, and a critical risk still goes to the
  operator, the same hard rule the review gate already applies. This ships
  as a docs/policy/prompt-only change on top of the prior commit's `models.ts`
  core (`ROLES`, `READ_ONLY_ROLES`, `DEFAULT_MODELS`, `ROLE_TIERS`,
  `DEFAULT_TIER`, and the `assets/agents/advisor.md` prompt): `README.md`
  (role table, tier table, read-only posture, a new "Advisor (escalation)"
  paragraph), `INSTALL-AGENT.md` (brace lists, `--models` example, manifest
  JSON example, read-only-posture sentences, manual-scaffold role loops),
  `assets/agents-md-section.md` (per-role model bullet plus a new Scaling
  delegation bullet stating the escalation triggers and the
  recommends-never-decides rule), and `assets/skill/SKILL.md` (a Roles-section
  bullet, the subagent input contract's role enum, a new "Advisor output
  contract" block, a step 8 sentence naming when the orchestrator may spawn
  it, and the harness notes' full-profile role enumeration). See README.md's
  "Advisor (escalation)" paragraph for the design rationale behind the
  escalation-only framing.

### Changed

- The subagent misfire rule's model-correlation observation ("the reviewer
  role, the one role whose default model differs from the other roles'") no
  longer holds now that the advisor shares the reviewer's `opus` default;
  reworded to name the roles the differing-model claim actually still holds
  against (explorer, task-slicer, implementer) while keeping the historical
  observation intact — this signal has still only ever been observed for the
  reviewer role, never for the advisor. `test/docs-consistency.test.ts`'s
  `DEFAULT_MODELS`-grounded pin for this claim was narrowed to match (scoped
  to the three roles the prose now names, plus a new assertion that
  `DEFAULT_MODELS.advisor` equals `DEFAULT_MODELS.reviewer`, grounding the
  "since 0.21.0 the advisor shares that model" half of the corrected prose).
- Full test suite grows to 247 (238 baseline + 9 new: 6 tests in a new
  `describe` block pinning the escalation policy paragraph in
  `agents-md-section.md` and the four `SKILL.md` additions listed above, 1
  from the existing instruction-trust-boundary loop test picking up
  `agents/advisor.md`, and 2 from the existing README tier-table loop test
  picking up the advisor row; the misfire-rule fix reuses two existing
  tests rather than adding new ones).

## [0.20.0] - 2026-08-20

### Added

- Tier-selection policy for the orchestrator, following up on 0.19.0's
  `--tiers` rendering mechanics with the guidance that was missing: when tier
  variants are installed (manifest `tiers: true`), the orchestrator picks
  the effort tier per task by complexity and risk, at its own judgment. The
  guidance is discretionary by design, not a rigid assignment table: the
  unsuffixed default subagent is the normal case, a `-low` variant fits
  mechanical, narrowly scoped tasks, `-high`/`-xhigh` fit high-risk changes,
  hard problems, or repeated failed attempts, and tier choice is a conscious
  decision rather than a ritual, defaulting to the unsuffixed subagent when
  unsure. Ships in the generated `AGENTS.md` section's Scaling delegation
  bullet list and in both of `SKILL.md`'s "Delegate implementation" and
  "Delegate review" steps, each also instructing the orchestrator to record a
  non-default tier choice with a one-line reason in `03-decisions.md` when
  the task is non-trivial. `test/docs-consistency.test.ts` gains a new
  `describe` block pinning the policy prose in `agents-md-section.md`, the
  absence of a rigid tier-assignment table there, an anti-drift check that
  the tier suffixes the prose names (`-low`, `-high`, `-xhigh`) actually
  exist in `models.ts`'s `ROLE_TIERS.implementer`, and the rule's presence in
  both `SKILL.md` delegate steps.

## [0.19.0] - 2026-08-19

### Added

- `init` gains `--tiers`: renders an additional per-role subagent variant
  file for each non-default effort tier, alongside the one default
  (unsuffixed) agent file `--profile` already installs. Off by default, like
  every optional pack in this kit; a plain re-run with no `--tiers` flag
  keeps whatever the previous install had, the same override-vs-persist rule
  already used for `--profile`/`--models`, and there is no interactive
  prompt, tiers is opt-in via the flag only. `models.ts` adds `Tier`
  (`low|medium|high|xhigh`), `ROLE_TIERS` (which tiers each role gets:
  explorer/task-slicer `low,medium,high`; implementer all four;
  reviewer `medium,high,xhigh`), `DEFAULT_TIER` (the tier each role's plain
  file already corresponds to: `medium` for explorer/task-slicer/implementer,
  `high` for reviewer, never rendered as its own variant since that would
  both collide with and duplicate the default file), `TIER_DEFS` (tier ->
  model class + requested effort), and `CLASS_MODELS` (model class -> model
  alias: `small`->`haiku`, `medium`->`sonnet`, `large`->`opus`). The default
  file for every role stays byte-identical to a tiers-off install (still
  `manifest.models[role]`, no `effort:` key) whether or not `--tiers` is
  passed, so the reviewer's `opus` default can never be silently downgraded
  by this feature; a dedicated regression test pins that. Variant files are
  named `<role>-<tier>.md`; with `--profile full` and tiers on, that is 4
  default files plus 9 variants (13 total). Claude Code variants carry
  `model: <class alias>` and `effort: <tier>` frontmatter (plus
  `disallowedTools: Edit, Write, NotebookEdit` for the read-only roles, same
  as the default file). opencode variants key off the resolved model's
  family, not its provider prefix: a Claude-family id (any provider fronting
  a `claude-`-named model, e.g. `anthropic/claude-...`,
  `github-copilot/claude-...`, or the nested
  `openrouter/anthropic/claude-...`) gets `variant: high`/`variant: max` for
  the `high`/`xhigh` tiers only (`low`/`medium` collapse to no effort field,
  a documented opencode `variant:` limitation, not a bug), Ollama or a provider-less
  id gets no effort field, and every other non-Claude-family model gets a plain
  `reasoningEffort: <tier>` line; the variant's `model:` line resolves
  through the same live `opencode models` catalog lookup as the base
  per-role model, keyed by the tier's model class instead of by role. A tier
  whose class model cannot be resolved at all renders no variant file for
  that class, not a file with the `model:` line simply omitted, and the CLI
  warns once per unresolved class on stderr; this guard and its warning
  are opencode-scoped only, since Claude Code variants resolve `model:` from
  a plain alias and need no live catalog lookup. The chosen value is
  recorded in a new `tiers` boolean on
  `.ai/workflow/manifest.json`; a manifest written before tiers existed (no
  `tiers` key) degrades to `false`, the same per-field-degradation style
  already used for a missing `profile` field. Variant files flow through the
  existing `installKitFile` hash ledger, so idempotence, conflict detection,
  and `uninstall` all cover them automatically with no dedicated code.
  Motivated by a harness capability probe (2026-08-19): Claude Code's
  `effort:` subagent frontmatter is wire-verified to reach the model request
  as `output_config.effort`, which is what makes rendering per-tier
  frontmatter variants worth doing at all, but the same probe also found
  that the `CLAUDE_CODE_EFFORT_LEVEL` environment variable always overrides
  frontmatter `effort:` on every installed agent when set, tier variants and
  default files alike; README's new "Effort tiers" section documents that
  override explicitly as a warning, not a footnote. README documents the
  flag, the role/tier table, the tier -> model class/effort table, and the
  opencode provider behavior; `INSTALL-AGENT.md` documents `--tiers` in the
  init question/example and the manifest JSON shape, and states the manual
  fallback path does not render tier variants at all. A new, narrowly scoped
  `docs-consistency.test.ts` check enumerates the README tier table against
  `ROLE_TIERS`/`DEFAULT_TIER` directly, so a role or tier added to either
  without a matching table update fails loudly. Both OKF bundle docs
  touching the installer (`model-preselection.md`,
  `install-fence-mechanics.md`) are re-verified and re-stamped.

## [0.18.0] - 2026-08-18

### Changed

- Extends the Subagent misfire rule (`SKILL.md`) and hardens the installed
  reviewer prompt, both docs/prompt-only, after two further sessions
  (2026-07-19, 2026-07-20) reproduced the same near-instant, no-tool-activity
  reviewer misfire the rule was originally written for in 0.11.0: a
  first-spawn reviewer returned within seconds, zero tool calls, harness or
  system boilerplate instead of the output contract. In the 2026-07-20
  session, a resume on the same subagent with the assignment explicitly
  repeated produced a full, contract-valid review; the 2026-07-19 session's
  resume outcome was not recorded. Explorer and implementer first spawns
  never misfired in either session.
  - **Concrete resume-over-respawn workaround.** The rule previously said
    only "resume or respawn," leaving the choice and the resume mechanics
    unstated. It now names, for this specific signal, resume over a fresh
    respawn as the preferred response, states the mechanic (repeat the
    original assignment explicitly, not a generic retry, since resume keeps
    the subagent's prior context while a fresh spawn starts cold), and
    scopes the fallback to a fresh respawn to the case where the resume
    attempt itself misfires the same way. This preference is scoped to the
    near-instant, no-tool-activity signal; a structurally different misfire
    class, a mid-run watchdog stall, is out of scope for it: the one
    measured incident of that class did not resolve on resume (it stalled a
    second time) and only a fresh, explicitly constrained respawn produced a
    contract-valid review.
  - **Model correlation flagged as an open lead.** A structural comparison
    of the four installed agent prompts (`explorer.md`, `implementer.md`,
    `reviewer.md`, `task-slicer.md`, checking each one's frontmatter, line
    count, and its `models.ts` default-model entry) found this signal has so
    far only been observed for the reviewer role. Tool posture does not
    explain it: the explorer role carries the identical read-only
    restriction and has not shown the signal. The reviewer role is the only
    one of the four whose default model (`opus`) differs from the other
    three's default (`sonnet`); `SKILL.md` now names that correlation
    explicitly as an open lead to keep watching as more incidents
    accumulate, not as a confirmed root cause: a deterministic repro of a
    harness-level subagent-spawn race is not achievable in a docs/
    prompt-only package (there is no runtime code here that spawns
    subagents), so this remains an observation, not a fix at the harness
    layer.
  - **Reviewer prompt hardening.** `reviewer.md` now instructs the reviewer
    to begin its very first turn with a tool call before writing any
    analysis, and forbids a text-only opening turn (harness boilerplate, a
    restated-instructions preamble). This does not address a harness-level
    spawn race directly, but removes one plausible contributing factor (the
    prompt not forcing an immediate tool call) at no cost.
  - **Observation task, not closed.** Whether the hardened prompt plus the
    documented workaround measurably reduces the recurrence rate can only be
    judged by watching subsequent sessions for the same signal; this is
    recorded as an open observation, not claimed as verified here. Observable:
    first-spawn reviewer misfires of this exact signal, counted per session
    and recorded as they occur via the friction-log and run notes; review the
    accumulated count after roughly five more sessions.

  Motivated by agent-tasks task a932b12a.

  Review-fix follow-up (same task, same day): review found the claim "every
  incident of this exact signal has resolved on the first resume attempt"
  overstated the record: only four resume outcomes for this signal are
  actually recorded (three on 2026-07-16, one on 2026-07-20); the
  2026-07-19 session above never had a resume outcome recorded at all. This
  entry's intro paragraph and `SKILL.md` now bind that claim to recorded
  outcomes ("four so far") instead of a universal resolve rate, and no
  longer attribute a resume success to the 2026-07-19 session specifically.
  `SKILL.md` also gained the watchdog-stall scope carve-out folded into the
  workaround bullet above, so the resume-over-respawn preference is not
  read as covering every misfire. The docs/okf bundle
  (`subagent-contracts-superset.md`, `review-gate-and-waivers.md`,
  `run-state-lifecycle-and-markers.md`) had landed the feature commit above
  with no bundle update at all, repeating the 0.16.0/0.17.0 gap; this pass
  closes it (see `docs/okf/log.md` for the re-verification detail).

## [0.17.0] - 2026-08-18

### Changed

- Anchors three process lessons from a live review-fix run in the kit
  procedures (`SKILL.md` plus the installed `task-slicer.md` and
  `reviewer.md` prompts), each docs/prompt-only:
  - **Round-2 halt criterion.** Step 8 (Decide acceptance), detailed in a new
    Round-2 halt rule section, now names a stop signal for a repeating
    review-fix cycle: a review round finds a new defect of the same class
    the previous round's fix addressed, so the class has recurred once after
    being fixed, and the next fix would again be case-by-case enumeration
    (boundary tokens, spellings, and similar one-off patches). Stop the
    first time this signal fires: the recurrence is already the class's
    second occurrence, so do not wait for a third one before stopping. Name
    the structural cause in one sentence, and split or redesign instead of
    continuing: ship the healthy half on its own verification and refile the
    removed half as its own task carrying the measurement history that led
    to the split. Failing acceptance criteria go to the operator as a
    merge-hold (hold the change unmerged and hand the decision to the
    operator).
  - **Split-by-default for documented-divergence sub-tasks.** Step 4 (Slice
    tasks) and the task-slicer prompt now default a high-risk sub-task whose
    acceptance criteria allow recording the divergence instead of changing
    behavior, so its outcome is undetermined at slice time (for example,
    phrased along the lines of "... or record the divergence as a
    deliberate, documented boundary"), to its own PR (its own independently
    shippable unit), instead of bundling it with a lower-risk sibling task
    whose shipping should not wait on it.
  - **Diff-as-file reviewer briefing.** Step 7 (Delegate review) and the
    reviewer prompt now cover the case where the reviewer's environment
    cannot use version control to see the diff (for example a policy-gated
    repository): the orchestrator supplies the diff as a pre-generated file
    in the briefing instead of expecting the reviewer to derive it, and the
    reviewer explicitly reports when it could only reconstruct the delta
    some other way instead of silently reviewing less than the full change.

  Motivated by agent-tasks task 66c548ad.

## [0.16.0] - 2026-08-18

### Changed

- Hardens three subagent output-contract gaps measured across a 16-round
  dogfood run: two separate implementer rounds omitted briefed-as-mandatory
  mutation probes from their return entirely (a human had to rerun them);
  one implementer committed a false "Verified by ..." claim into a source
  comment for a probe it never measurably ran; one reviewer omitted the
  mandatory `acceptance_recommendation` field. Three changes, each docs/
  prompt-only:
  - Implementer output contract gains a `mutation_probes` field (`mutant,
    verified_applied_via, result, restored_verified`), mirrored
    byte-identically in `SKILL.md`'s reference copy and the installed
    `assets/agents/implementer.md` prompt. The Subagent misfire rule now
    states explicitly that an implementer return omitting this field, when
    the task assignment named mutation probes to run, is a misfire like any
    other: resume or respawn, never fold into run state.
  - The installed implementer prompt gains a claim-only-what-was-measured
    rule: a verification claim (for example "Verified by ...") in a code
    comment, commit message, or the implementer's own report is only for a
    check the implementer actually ran and measured itself.
  - Reviewer contract marks `acceptance_recommendation` as a hard-mandatory
    field in both the installed `assets/agents/reviewer.md` prompt and
    `SKILL.md`'s reference copy; `SKILL.md` adds that when the field is
    missing, the orchestrator asks the reviewer to resupply it rather than
    inferring a recommendation from the findings list.

  Motivated by agent-tasks task 16637a96.

  Review-fix follow-up (same task): `mutation_probes` shipped with no
  trigger the kit itself ever produced (SKILL.md step 6 said nothing about
  naming probes) and no not-applicable signal (an implementer never given
  probes returned the same placeholder block as one that silently dropped
  them). Step 6 now instructs the orchestrator to name the mutation probes
  to run in the task assignment whenever acceptance rests on a test that
  must fail without the change, and carries a short reference to the
  claim-only-what-was-measured rule. Both `mutation_probes` rule-text
  copies (`SKILL.md`'s reference paragraph and the installed
  `implementer.md` prompt) gained a not-applicable clause: when the
  assignment names no probes, the implementer returns `mutation_probes: []`
  rather than omitting the field, so "none asked for" is distinguishable
  from "asked for and not reported". The installed prompt's wording for a
  missing field changed from "incomplete" to "treated as a misfire, not
  evidence", matching the Subagent misfire rule's own language; that rule's
  paragraph also had an uneven line-wrap seam (left by the original 0.16.0
  edit) rewrapped.

## [0.15.0] - 2026-08-17

### Added

- `init` gains `--profile minimal|full`: `full` (the default) installs every
  subagent role, byte-identical to pre-0.15.0 behavior when the flag is
  omitted or passed explicitly as `full`; `minimal` installs only
  `implementer` and `reviewer` (`task-slicer` and `explorer` are omitted).
  The reviewer is never omittable under either profile (Standing Rule:
  always review), so `minimal` is the write+check pair, not "just
  implementer". `rolesForProfile` selects the installed role set for both
  the Claude Code and opencode per-role agent files; Codex has no per-role
  files, so the profile choice does not change what it gets. The chosen
  profile is recorded in a new `profile` field on
  `.ai/workflow/manifest.json`. A plain re-run with no `--profile` flag
  keeps the previously installed profile, the same override-vs-persist rule
  already used for `--harness`/`--models`; an explicit `--profile` always
  overrides. A manifest written before profiles existed (no `profile` key)
  degrades to `full`, not `minimal`, since that install always put down
  every role; a CLI-path test spawns `init` against a hand-written
  pre-profile manifest and asserts all four agent files are (re)installed,
  closing a gap where a naive fallback could silently narrow an existing
  install. A `full` -> `minimal` downgrade prints a note naming the
  now-untracked `task-slicer.md`/`explorer.md` agent files and how to
  remove them (`orchestrator-workflow uninstall` first, or by hand);
  `uninstall` needs no other change since it only ever iterates
  `manifest.files`, so the leftover files are simply absent from its
  removal loop and it still completes without error afterward. `SKILL.md`
  and the installed `AGENTS.md` policy section now state, at every role
  paragraph that names the explorer/task-slicer subagents, that only the
  roles the profile carries exist as named subagents and any missing role
  is run inline with the same contract, reusing the existing Codex
  "run roles inline" idiom; a docs-consistency test pins the sentence.
  README documents the flag, the single interactive profile question, and
  scopes its "uninstalling a minimal install is always clean on its own"
  claim to installs that were never downgraded from `full`, since a
  downgrade's untracked leftover files are exactly the case that claim
  doesn't cover. Both OKF bundle docs touching the installer
  (`install-fence-mechanics.md`, `model-preselection.md`) are re-verified
  and re-stamped against the file:line locations this feature shifted.
  Also drops an unused `ROLES` import left over in `cli.ts` after
  `promptModels` switched to an explicit `roles` parameter.

## [0.14.0] - 2026-07-18

### Changed

- Reviewer contract now requires independent reproduction when acceptance
  rests on empirical or probabilistic evidence: flake rates, benchmarks, "n
  runs green", or performance/timing numbers. The reviewer must rerun the
  measurement itself, not re-read the implementer's log, and record method,
  sample size, and result against the implementer's claim in a new
  `reproduction` field (`method, sample_size, result,
  matches_implementer_claim`) added to the Reviewer output contract in
  `SKILL.md` step 7 and to the installed `assets/agents/reviewer.md` prompt
  body (shared, byte-identical, by the Claude Code and opencode reviewer
  subagents). `matches_implementer_claim` uses `matched | mismatched |
  not_applicable` rather than `yes | no | not_applicable`: bare `yes`/`no`
  are YAML 1.1 boolean synonyms, and picking unambiguous tokens up front
  costs nothing even though this field is prose a human reads, not a
  machine-parsed value. The trigger is deliberately narrow: a single deterministic
  check (one test run, `tsc`, lint) does not qualify, only claims that could
  vary run to run. `05-review-findings.md` gains a short trailing comment
  pointing reviewers at the rule; the findings-table placeholder row itself
  is untouched. Motivated by a live incident (agent-dx run
  2026-07-18-harness-subprocess-test-deflake): an implementer's "8/8 green"
  flake-rate claim on a maxWorkers-cap fix was overturned only because the
  reviewer independently reran the suite and found 2/6 red on an independent
  6-run sample (flake rate ~1/3, matching the pre-fix baseline) — nothing in
  the prior contract required that rerun. Docs-only change: no runtime
  behavior in this package depends on the new field, it is a reporting
  contract the orchestrator and operator read. Motivated by agent-tasks task
  0018d61c.

## [0.13.0] - 2026-07-18

### Changed

- `05-review-findings.md`'s findings-table placeholder/legend row
  (`| low/medium/high/critical | ... | accepted/defer |`) now carries a
  comment stating its fail-closed semantics: replace this row when
  transferring reviewer findings (step 7), or delete it outright for a
  genuine zero-findings review (a header row with no data rows is valid; a
  leftover legend row next to real finding rows is also fine). `SKILL.md`'s
  step 7 gains a matching one-sentence rule. This is the contract half of a
  fix for a mixed-state bypass in grounding-mcp's orchestrator-workflow
  completeness reader: the reader identifies a real finding row by its
  Severity cell carrying a single concrete value, so the shipped slash-list
  legend row was never counted as a finding — a run that filled the
  `acceptance-recommendation` marker with `accept` but left this row
  byte-for-byte as shipped read as `complete: true` with zero findings,
  indistinguishable from a genuine zero-findings review. The runtime half
  (the reader treating a survived, unaccompanied placeholder row as an
  explicit format blocker instead of silently reporting zero findings) is a
  lockstep sibling change in grounding-mcp's own release, outside this
  package. In this package the change is docs/template/test-only: no
  runtime behavior changes here, the completeness reader itself is not part
  of this package, and the fail-closed enforcement only takes effect once
  grounding-mcp ships its lockstep sibling change (agent-tasks task
  8f173547); do not tag/publish this 0.13.0 release before that change ships
  (release ordering). A template-markers test pins the placeholder row's
  literal wording (mutation-checked, matching the reader's literal match) and
  that the replace/delete rule is documented next to it. Motivated by
  agent-tasks task fa0eca65.

## [0.12.0] - 2026-07-16

### Added

- `SKILL.md`'s Hand off step (9) gains an optional bundle-upkeep hook,
  symmetric to the 0.8.0 discovery-side rule: when the repo carries a
  curated knowledge bundle (for example a `docs/okf/` directory with an
  index), the orchestrator checks before handoff whether the change touches
  paths any bundle doc claims as sources, and if so either updates the
  affected docs (re-verify and re-stamp) or records a follow-up task, and
  runs the bundle validator when one is available (for example `okf-kit
  check`). The hook is optional guidance, never a gate: repos without a
  bundle are unaffected. `06-handoff.md` gained a matching optional
  "Knowledge Bundle" section so the outcome (updated / not affected /
  follow-up filed) is recorded alongside the rest of the handoff. Motivated
  by the OKF initiative's Phase 3 evidence: four upkeep sweeps on 2026-07-16
  found 48/24/11/8 stale claims accumulated in the four oldest bundles, with
  warn-only drift CI already live in 8 repos — discovery-side consumption
  shipped in 0.8.0 and named this hook as its symmetric, still-missing,
  loop-closer. Docs-consistency tests pin the hook's source-overlap check,
  its two responses, the validator run, and its explicit non-gate
  optionality, plus the handoff template's new section and outcome
  vocabulary.

## [0.11.0] - 2026-07-16

### Added

- `SKILL.md` gains a Subagent misfire rule: a subagent return that does not
  parse against its role's output contract is a misfire, not evidence. A
  near-instant return with no tool activity is a misfire signal rather than
  proof: the orchestrator accepts it only when the output is contract-valid
  and the assignment was answerable from the context supplied with it, so
  legitimately tool-free returns (a slicer answering from provided context)
  are not discarded. On a misfire the
  orchestrator resumes or respawns the subagent, never folds the
  non-contract output into run state, and records the misfire in
  `03-decisions.md`. The rule calls out the review case explicitly, since a
  misfired review is not a review and never satisfies the review gate.
  Motivated by a live incident: a reviewer subagent spawn returned in 5
  seconds with 0 tool uses, handing back harness hook-boilerplate instead of
  the reviewer output contract; a resume produced a correct full review. The
  kit previously said nothing about malformed subagent returns, leaving the
  door open to silently accepting a non-review as a passed review gate.
  Docs-consistency tests pin the rule's detection signals, response, record
  location, and review-gate consequence.

## [0.10.0] - 2026-07-16

### Changed

- The task-slicer output schema is now a lossless superset of the subagent
  input contract: each task carries `constraints`, `suggested_tests`,
  `allowed_changes`, `forbidden_changes`, and `relevant_docs` in addition
  to the existing `id`, `title`, `goal`, `relevant_files`,
  `acceptance_criteria`, `dependencies`, and `risk` — every field the
  subagent input contract requires now has a same-named slicer-output
  counterpart. Previously the slicer output contract in `SKILL.md` and the
  installed `task-slicer.md` prompt omitted
  `constraints`/`allowed_changes`/`forbidden_changes` even though the
  implementer input contract and `implementer.md` treat them as
  load-bearing, forcing the orchestrator to invent them when delegating
  implementation instead of copying them from the slice. `SKILL.md` now
  states this 1:1 mapping explicitly next to the contract. `02-tasks.md`
  gained matching **Relevant Docs** / **Allowed Changes** /
  **Forbidden Changes** sections so its sections map 1:1 to the slicer
  output fields. `task-slicer.md`'s rules frame allowed/forbidden changes
  as scope boundaries for the implementer (which files or areas it may and
  must not touch), not as implementation instructions, keeping the slicer
  a planner. Docs-consistency tests pin both output-contract locations
  (including their field-for-field equivalence), the template sections,
  the prose enumerations, and the mapping sentence; the superset check
  derives the required field set from the subagent input contract itself,
  so a field added there cannot silently go missing from the slicer
  output.

## [0.9.0] - 2026-07-16

### Added

- `00-goal.md` now carries a `<!-- solution-acceptance: run-base = TODO -->`
  marker, following the same pattern as the existing final-status and
  acceptance-recommendation markers. grounding-mcp 0.6.0 reads this marker
  to bind run-completeness precisely to the change under review; a run that
  fills it with a valid sha gets an exact binding, a malformed value blocks
  explicitly (7-40 hex guard), and a run that leaves it as `TODO`
  falls back to the tolerant day-granular date heuristic. `SKILL.md`'s Run
  state section now instructs the orchestrator to replace `TODO` with the
  repo HEAD sha (`git rev-parse HEAD`) when creating the run directory,
  before the first implementation commit, and states the consumer
  semantics: the recorded base must resolve in the repo, be an ancestor of
  HEAD, and not lie behind the merge-base with the remote default branch.
  A template-markers test pins the new marker the same way as the existing
  two.

## [0.8.0] - 2026-07-16

### Added

- The explorer role prompt and the skill's Discover step now tell discovery
  to check for a curated knowledge bundle (for example a `docs/okf/`
  directory with an `index.md`) before mapping terrain by hand, reading the
  relevant docs it points to and treating their claims as leads to verify,
  not as ground truth. Both locations also prefer a connected semantic
  code-search tool over raw grep for orientation questions. Wording
  is deliberately tool-agnostic: OKF/`docs/okf/` is named only as an
  example, and semantic search is phrased generically with no dependency on
  a specific MCP tool. Docs-consistency tests pin both locations, including
  a negative pin that no specific tool name is hardcoded.

## [0.7.4] - 2026-07-05

### Changed

- `05-review-findings.md` Decision legend now matches the grounding-mcp
  completeness reader's resolved vocabulary. The example row previously
  invited `accepted/fix/defer/reject`, but the reader's
  `RESOLVED_DECISIONS = {accepted, defer}` treats a high/critical finding
  marked `fix` or `reject` as unresolved, so the gate arms (fail-closed but
  surprising). The example is narrowed to `accepted/defer` and a Decision
  legend comment now spells out that every other value (`fix`, `reject`,
  blank, `open`, `TODO`) arms the completeness gate until resolved. Docs
  only, no runtime behavior change; a template-vocabulary test pins the
  reconciliation. Reader left untouched (its fail-closed design is
  deliberate); this is the single-repo path (a).

## [0.7.3] - 2026-07-05

### Fixed

- `05-review-findings.md` now carries a load-bearing comment above the
  findings table naming the Severity and Decision columns: grounding-mcp's
  orchestrator-workflow completeness reader (0.6.0) locates the table by a
  header row whose cells include both, and fails closed with an explicit
  "not in the expected table format" blocker when a run drifts onto a
  Decision-less convention (a live run had used
  `| Severity | Finding | Resolution |`, which the reader cannot verify).
  The shipped header itself was already correct
  (`| Severity | Category | Description | Suggested Fix | Decision |`); this
  adds the comment plus a one-sentence rule in `SKILL.md`'s review step
  telling the orchestrator to transfer reviewer findings into the table
  as-is, keeping those two headers, and a test pinning the header row so
  the convention cannot silently drift again.

## [0.7.2] - 2026-07-02

### Security

- The read-only explorer and reviewer prompts now carry an explicit Bash
  no-mutation guard: Bash is for tests, linters, and read-only inspection
  only; `git checkout` / `git restore` / `git clean` / `git stash` /
  `git reset`, `sed -i`, and redirecting output into a file are named as
  forbidden, and a
  wrong-looking working tree must be reported (finding / risk) instead of
  "fixed". Background: 0.7.1 made both roles tool-level read-only for
  Edit/Write/NotebookEdit, but Bash necessarily stays available, and exactly
  this residual bit in practice (a reviewer ran `git checkout` and discarded
  uncommitted work). The guard is instruction-level; tests pin its presence
  in the installed output for both harness targets.
- README now states the posture honestly: tool-level for the edit tools,
  instruction-level for Bash, with marker/verdict-style enforcement named as
  harness territory outside this kit's scope. A docs-consistency test pins
  the wording.

## [0.7.1] - 2026-06-24

### Security

- The installed `reviewer` subagent now carries the same read-only tool posture
  as the explorer: `disallowedTools: Edit, Write, NotebookEdit` (Claude Code) and
  `permission: edit: deny` (opencode). Previously only the explorer was
  tool-restricted and the reviewer was restrained by prose alone ("Do not rewrite
  the change yourself"), so a misled or prompt-injected reviewer could edit files
  through the edit tools. The reviewer's job is to judge work without changing it,
  so it is now installed read-only on both harnesses, matching the explorer.
  (Bash is intentionally not restricted by this posture on either read-only role,
  unchanged from before.)

## [0.7.0] - 2026-06-22

### Added

- Machine-readable solution-acceptance status markers in the run templates:
  `06-handoff.md` carries a `<!-- solution-acceptance: final-status = TODO -->`
  line and `05-review-findings.md` carries a
  `<!-- solution-acceptance: acceptance-recommendation = TODO -->` line. The
  orchestrator replaces the `TODO` sentinel with the chosen enum value when
  finalizing the handoff/review. This is the run-gate contract the harness
  solution-acceptance gate reads, so a freshly-copied run is non-accepting by
  construction (fail-closed). SKILL.md documents the finalization step.

## [0.6.0]

### Changed

- Portable opencode model resolution (#62).

## [0.5.0]

### Added

- Instruction trust boundary for the workflow, policy, and agent prompts (#55).

## [0.4.0]

### Added

- Read-only explorer/discovery role (#52).

## [0.3.0]

### Added

- Proportionality rule for delegation (#51).

## [0.2.0]

### Added

- Target-directory transparency and an `uninstall` command (#50).

## [0.1.0]

### Added

- Initial `orchestrator-workflow` package: `.ai/` run state, an `AGENTS.md`
  policy section, and per-harness subagent definitions (#47).
