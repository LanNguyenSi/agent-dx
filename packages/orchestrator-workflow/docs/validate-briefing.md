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
about prose around the fence. One exception: trailing text that starts with
the heading of a shipped reference the kit appends to a briefing (`## Test
rules`, `## GitHub Actions replay rules`, read
from `assets/skill/references/`) draws no warning after the fence, in any
order and with any further sections after it. Text before the first such
heading still warns, and `validate-review-report` has no such exception.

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
- **`runbooks` only on an implementer or reviewer briefing.** There it is
  required (`[]` when no runbook applies). On any other role it is reported.
- **`verification_set` was removed from the contract.** A briefing that still
  carries it with content is a finding that says the field was removed: name
  the checks in the briefing instead (`acceptance_criteria` for what must
  pass, `constraints` for the exact command). An empty one is a warning, so a
  briefing written for the last release with the empty field still passes.
  It is empty when it has no value, is a blank string, or is a mapping whose
  every member, known or unknown, is absent, null or a blank string; any
  other member, a blank `reference` beside a filled one included, is
  content. The field is never reported as an unknown top-level field.
- **A narrow round's constraint lines.** A briefing whose `constraints` carry
  a line starting with `round: narrow` is checked for the line forms of
  the Narrow rounds section of `assets/skill/references/review-and-recovery.md`,
  each a line that starts with the prefix (the first five are required, the
  last two optional):

  | Prefix | Content after it |
  |---|---|
  | `round: narrow` | the findings the round is limited to |
  | `time budget:` | the budget |
  | `mandatory probes:` | the mandatory probes |
  | `replay scope:` | the replay scope |
  | `may leave out:` | the checks the round may leave out |
  | `shape change:` | the exported types, interfaces and return shapes the round changes (optional) |
  | `still run:` | the test files of every caller of those symbols, or the full suite (optional) |

  A missing required line is a finding, and so is a line that states no content. A
  missing `replay scope:` line is a warning that says so: without it the
  implementer replays every earlier probe, which is the section's own default
  and not an error; an empty `replay scope:` line is a finding. If a line form
  occurs twice, the first one with content counts.

  The two optional lines carry one rule, for narrow briefings only: a
  `shape change:` line with content, together with a `may leave out:` line that
  names the full suite (`suite`, `test suites`, `npm test`, `full test`), needs
  a `still run:` line with content; without one the briefing has a finding that
  says to add it. Absent lines are fine. A present `shape change:` or
  `still run:` line with no content is a finding on its own, except an empty
  `still run:` line that the rule above already reports. The rule checks that
  the line has content, not that the content is true: `still run: none`
  passes. Outside a narrow round the rule does not apply.
- **How a constraint line is read.** Every `constraints` entry is normalised
  once, and every check reads only the normalised lines:
  - An entry of several physical lines is read line by line. A line that
    follows a line form in the same entry, and starts no form itself,
    continues that form's content.
  - List markers at the start (`-`, `*`, `+`, `1.`, `1)`, also nested) are
    dropped, and so are wrapper characters at both ends of the line, matched
    or not: backticks, single and double quotes, `*` and `_` (so `**bold**`,
    `__bold__` and `*italic*` too).
  - The label is matched in any case. Its words may be joined by spaces, `_`
    or `-`; wrapper characters may stand around the label, the colon and the
    round value (`` `time budget:` 20 minutes``, `**round:** narrow F1`,
    `round: "narrow" F1`). The round label may be written `round kind`,
    `round_kind`, `round-kind` or `roundkind`. The colon is the ASCII colon.
  - A line states content when a letter or a digit follows the prefix.
    Wrapper characters, punctuation, whitespace and letters that show nothing
    (the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, the tatweel U+0640)
    are not content; a placeholder word such as `TBD` is. So
    `` `replay scope:` ``, `"time budget:"` and `may leave out: ""` are empty
    lines.
- **Look-alike labels are findings, in every briefing.** A line that starts
  like one of the labels (`round`, `time budget`, `mandatory probes`,
  `replay scope`, `may leave out`, `shape change`, `still run`, and `may skip`, `may omit`, `may drop`,
  `may be left out` and `can leave out` as other wordings of the last) but is not in the form above is a finding, whether the briefing is a
  narrow round or not: read as a plain constraint, it would switch a check off
  without a trace. That covers a colon that is not the ASCII colon (a
  fullwidth colon, say), `=` or nothing in its place, a word between the label
  and the colon, label words joined without a separator, a plural or singular
  of the label, a marker the list above does not name (`a)`, `ii.`), and a
  label that carries an invisible character, an accent, a fullwidth letter or
  a letter of another script, inside it or directly before or after it; a
  digit directly after the label counts as well. One word between `may` and
  the rest of the leave-out label counts too (`may also leave out`,
  `may also skip`); a negated `may` (`may not skip ...`, `may never skip ...`,
  `may no longer leave out ...`) is not a leave-out line and stays a plain
  constraint. A label later in a line
  counts too when a colon or `=` follows it (`note: may leave out: ...`),
  also in a line that starts with a line form
  (`time budget: 20 min; may leave out: ...`): one line holds one line form,
  and a second one goes on a line of its own. A line break or tab written out
  as text (`\n`, `\r`, `\t`, `%0A`, `%0D`) is read as a space, so a label
  behind it counts, and any other written-out escape separates as well:
  `\xNN`, `\uNNNN`, `\u{...}`, a backslash and the letter it escapes (`\f`,
  `\v`, `\e`, `\a`, `\b`), a percent-encoded control (`%0B`, `%0C`, `%1B`) and
  a backslash directly before the label (`\round:`, `\time budget:`) all leave
  the label a label, so no spelling of a control character hides one.
  A round line may name a round again
  (`round: narrow; findings of review round: 3`); only another label makes it
  a second form.
  Start the line with the form, or word it so that it does not start like a
  label. `shape change` and `still run` are also ordinary words: they count
  as look-alikes only with a colon or `=` right after them (`still run = ...`),
  so `Still run the linter before you commit` is a plain constraint.
  The word `round` is also an ordinary word, so it counts as a look-alike
  only when the line says `narrow` somewhere, or when the line starts with it
  and no word or number follows the label (`round = redesign`);
  `round trips stay green` is a plain constraint. A line in the round form with another kind
  (`round: redesign`) is no finding and gets a warning that the narrow-round
  lines were not checked. A constraint that mentions `narrow` without a round
  line gets the same kind of warning.
  The detection has limits: a letter of another script counts only as long as
  most of the label's letters (an inserted word included) are plain or
  well-known homoglyphs, a label
  inside a sentence without a colon or `=` after it is not recognised, and a
  written-out backslash (`\\`) is read as the character it escapes rather than
  as a separator of its own (it hides no label: the characters as written are
  read too).
- **The leave-out line, in every briefing.** Every `may leave out:` line is
  scanned, whether the briefing is a narrow round or not. In a briefing that
  is not a narrow round, a `may leave out:` line with content is a finding. A
  line is reported when it names a duty the section lists as never droppable
  (the mutation probe per fixed finding, `class_closure`, the tests the round
  touched, the bundle check, the hygiene checks, the reviewer's `review_method`
  duties, the reviewer's probe replay in run mode `single`) under one of the
  names the check knows for it (`mandatory probes`, `per-finding probes`,
  `changed tests`, `the test files the round touched`, `bundle validation`,
  `the bundle validator`, `class.closure` and `pre-commit checks` among them,
  singular or plural, with words joined by spaces, `_` or `-`), and when it
  uses blanket wording (`all checks`, `all remaining checks`, `the other checks`, `all slow tests`,
  `etc`, `everything`, `the rest`) instead of naming what is left out.
  This duty check is a denylist of names. It proves nothing about a line it
  does not flag: a duty described in other words passes it. It also flags a
  line that says a duty is kept, so word the line without the duty names.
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
    - "shape change: the Diagnostic type in src/briefing.ts"
    - "still run: test/briefing.test.ts, test/cli.test.ts"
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
warnings on stderr, and the structural-only note. Every string that comes
from the briefing, the rules file, a file name or the `--format` value (a
field name, a rule message, a value, a quoted constraint line, the text of a
read error) is printed with these characters as escapes (`\n`, `\u001b`, `\u202e`): the C0
and C1 control characters, DEL, the line and paragraph separators U+2028 and
U+2029, and every format character (Unicode category Cf, plus the unassigned
U+2065): the soft hyphen, the zero-width characters, the bidirectional
controls (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069), the
interlinear annotation marks and the tag characters. A character beyond
U+FFFF is written as its surrogate pair (`\udb40\udc41`).
No input can then forge a verdict line, send a terminal escape, or
show a line in another order than it is stored.

A warning of the YAML parser (an unresolved tag, say) is reported like any
other warning, with the prefix `YAML:` and through the same escape; the
parser itself prints nothing. Its notice about a mapping key that is a
collection is not reported: such a key is read as a string, and at the top
level it is an unknown field.

`--format json` prints one object on one line: `valid`, `role` (left out
when the briefing names no known role), `narrow`, `diagnostics` (each `path`,
`expected`, `got`), `warnings` and `note`. The same characters are written
as `\uXXXX` inside its strings (JSON itself escapes only the C0 controls), so
the line holds none of them raw and still parses to the original values.

It exits `0` when the briefing has no finding (warnings do not count), `1`
when it has at least one, and `2` for an input or usage problem: an
unreadable briefing file, a briefing that is empty, not valid YAML or not a
mapping, an unreadable or malformed rules file, an unrecognized `--format`
value, a missing `<file>` argument, an unknown option, or an excess
positional argument. Under `--format json`, an unreadable file, an unparsable
briefing and a bad rules file print the JSON object with `valid: false`; the
other usage errors print plain text to stderr only. A message of the option
parser itself (an unknown option, an excess argument), of this command or of
any other command of the CLI, repeats the argument as it was given, with its
control characters written as visible escapes like the other output; the
parser's suggestion line ("Did you mean ...") is kept as it is (the exit
code stays 2).

The field list and the narrow-round line forms are hand-maintained in
`src/briefing.ts` and pinned against the contract block and the Narrow rounds
section by `test/docs-consistency.test.ts`, so an edit to either without a
matching edit to the other fails the suite instead of drifting silently.
