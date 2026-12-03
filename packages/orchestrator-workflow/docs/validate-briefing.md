# `validate-briefing` CLI reference

See the [package README](../README.md) for the rest of the CLI surface.

```bash
orchestrator-workflow validate-briefing path/to/briefing.yaml
orchestrator-workflow validate-briefing - < path/to/briefing.yaml
orchestrator-workflow validate-briefing path/to/briefing.yaml --format json
orchestrator-workflow validate-briefing path/to/briefing.yaml --rules path/to/rules.json
```

Checks a subagent briefing before the spawn, so a missing duty is caught by
a command instead of by the subagent's return. The briefing is the YAML of the
Subagent input contract (the "Subagent input contract" section of
`assets/skill/references/contracts.md`), fenced in a code block or given
unfenced; the fence is located with the same rules `validate-review-report`
uses (see its [reference](validate-review-report.md)), including its warnings
about prose around the fence.

This check is structural only. It never reads the files, docs or runbooks the
briefing names, never judges whether the briefing is adequate for its task,
and a passing check authorizes no spawn.

## What it checks

- **The input contract, per role.** `role` is one of `advisor`, `explorer`,
  `implementer`, `reviewer`, `task_slicer`. Every briefing carries `task_id`
  and `goal` (non-empty strings), `acceptance_criteria`, `constraints`,
  `allowed_changes` and `forbidden_changes` (lists of non-empty strings; a
  blank string is the template's unfilled `- ""`), `context` with
  `relevant_files` and `relevant_docs` (lists, empty allowed) and
  `expected_output` with `format: structured`. An implementer or reviewer
  briefing lists at least one acceptance criterion.
- **Unknown top-level fields**, reported by name.
- **`runbooks` and `verification_set` only on an implementer or reviewer
  briefing.** There `runbooks` is required (`[]` when no runbook applies) and
  `verification_set` is optional; when its `reference` is non-empty, its
  `digest`, `repository_identity` and `snapshot` must be non-empty too. On any
  other role either field is reported.
- **A narrow round's constraint lines.** A briefing whose `constraints` carry
  an entry starting with `round: narrow` is checked for all five line forms of
  the Narrow rounds section of `assets/skill/references/review-and-recovery.md`,
  each a `constraints` entry that starts with the prefix. The match is
  case-insensitive, ignores list markers (`-`, `*`, `+`, `1.`) and wrapping
  backticks or quotes, and accepts `round kind: narrow` and a quoted `"narrow"`
  for the round line:

  | Prefix | Content after it |
  |---|---|
  | `round: narrow` | the findings the round is limited to |
  | `time budget:` | the budget |
  | `mandatory probes:` | the mandatory probes |
  | `replay scope:` | the replay scope |
  | `may leave out:` | the checks the round may leave out |

  A missing or empty line is a finding, and so is an empty `replay scope:`
  line. A missing `replay scope:` line is a warning that says so: without it
  the implementer replays every earlier probe, which is the section's own
  default and not an error. If a line form occurs twice, the first one with
  content counts.
  An entry that starts with `round` and mentions `narrow` but is not in the
  round form (a fullwidth colon, `round = narrow`, a stray word before the
  colon) is a finding, since the author meant a narrow round and no line check
  would otherwise run. The prefix is matched as ASCII text: a lookalike
  letter (a Cyrillic `o` in `round`, say) makes an entry a plain constraint,
  and the check can only warn that it mentions `narrow`.
- **The leave-out line, in every briefing.** Every `may leave out:` entry is
  scanned, whether the briefing is a narrow round or not. In a briefing that
  is not a narrow round, a `may leave out:` line with content is a finding. A
  line is reported when it names a duty the section lists as never droppable
  (the mutation probe per fixed finding, `class_closure`, the tests the round
  touched, the bundle check, the hygiene checks, the reviewer's `review_method`
  duties, the reviewer's probe replay in run mode `single`), with words joined
  by spaces, `_` or `-`, and when it uses blanket wording (`all checks`,
  `every check`, `everything`) instead of naming what is left out. The
  patterns are a denylist of names: they say nothing about a line they do not
  flag, and a line that says a duty is kept is flagged too. Word the line
  without the duty names.
- **Constraint lines are YAML strings, so quote them.** A bare
  `- round: narrow F1` is a one-key mapping, not a line. When a `constraints`
  element is a one-key mapping whose key is a line-form label, the finding says
  to quote the line. A narrow briefing, with each line quoted:

  ```yaml
  constraints:
    - "round: narrow; findings: F1, F2"
    - "time budget: 25 minutes"
    - "mandatory probes: one per fixed finding and one per changed branch"
    - "replay scope: replay a probe only when the delta touches its files"
    - "may leave out: the full test suite (run by: CI)"
  ```

## Local rules

A rules file adds checks of the organization's own. The default path is
`.ai/workflow/briefing-rules.json`, read from the working directory when it
exists; with no file there, no rule applies and that is not an error.
`--rules <file>` names another file, which must exist. A file that exists but
cannot be read, is not valid JSON, or does not have the shape below is an
error (exit `2`): a rules file that is there is never skipped, and a mistyped
key is rejected rather than ignored.

The file is a JSON object with a `rules` array. Each rule has:

- `roles`: a non-empty array of the roles above the rule applies to.
- `round` (optional): `narrow` or `not-narrow`; absent, the rule applies to
  both.
- `require`: exactly one of `field`, a dotted path in the briefing
  (`context.relevant_docs`) that must be present and non-empty, or `pattern`,
  a JavaScript regular expression (case-sensitive) that must match at least one
  `constraints` entry.
- `message` (optional): text added to the finding.

An example, with no organization-specific rule:

```json
{
  "rules": [
    {
      "roles": ["implementer"],
      "require": { "pattern": "^verification commands:" },
      "message": "implementer briefings name the commands that verify the task"
    },
    {
      "roles": ["implementer", "reviewer"],
      "round": "narrow",
      "require": { "field": "context.relevant_docs" },
      "message": "a narrow round names the docs its findings cite"
    }
  ]
}
```

The kit ships no rules file and installs none.

## Output and exit codes

Text output prints one line per finding (`path: expected ..., got ...`),
warnings on stderr, and the structural-only note. Control characters, line
breaks and escape sequences in a field name, a rule message or a value are
printed as escapes (`\n`, `\u001b`), so no input can forge a verdict line;
`--format json` escapes them as JSON does. `--format json` prints one
object: `valid`, `role` (left out when the briefing names no known role),
`narrow`, `diagnostics` (each `path`, `expected`, `got`), `warnings` and
`note`.

It exits `0` when the briefing has no finding (warnings do not count), `1`
when it has at least one, and `2` for an input or usage problem: an
unreadable briefing file, a briefing that is empty, not valid YAML or not a
mapping, an unreadable or malformed rules file, an unrecognized `--format`
value, a missing `<file>` argument, an unknown option, or an excess
positional argument. Under `--format json`, an unreadable file, an unparsable
briefing and a bad rules file print the JSON object with `valid: false`; the
other usage errors print plain text to stderr only.

The field list and the narrow-round line forms are hand-maintained in
`src/briefing.ts` and pinned against the contract block and the Narrow rounds
section by `test/docs-consistency.test.ts`, so an edit to either without a
matching edit to the other fails the suite instead of drifting silently.
