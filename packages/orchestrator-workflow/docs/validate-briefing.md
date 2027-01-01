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
- **`narrow_round` only on an implementer or reviewer briefing, and only
  as the contract states it.** A briefing is a narrow round exactly when it
  carries the field (`narrow` in the JSON output). Its shape is in the
  "Narrow round field" section of `assets/skill/references/contracts.md`
  and what its keys mean is in the Narrow rounds section of
  `assets/skill/references/review-and-recovery.md`. The check reports a field
  that is not a mapping (`null` and an empty mapping included, which are not
  an absent field), an unknown key (in the field or in a `skip` entry), a
  missing or empty `findings`, `time_budget` or `mandatory_probes`, a `skip`
  entry whose `check` is not one of `full-suite` and `real-environment` or
  names the same check twice, a blank `run_by`, and a blank string in any list.
  On any other role it is reported like `runbooks`, and while the role is
  unknown it is not judged.
- **`diagnosis_request` only on an advisor briefing, as a boolean.** `false`
  is valid and means the same as an absent field. Any other value, `null`
  included, is a finding. Its shape is in the "Diagnosis request field"
  section of `assets/skill/references/contracts.md`. On any other role it is
  reported with the role that carries it (advisor), and while the role is
  unknown it is not judged.
- **`falsifiable_assumptions` only on an implementer briefing, as the
  contract states it.** A non-empty list of mappings with exactly the keys
  `id`, `assumption` and `cheap_probe`, each a non-blank string, with ids
  unique after trimming. A value that is not a list, an empty list, `null`, a
  non-mapping entry, a missing or blank key, an unknown key and a repeated id
  are each a finding whose path names the entry. Its shape is in the
  "Falsifiable assumptions field" section of
  `assets/skill/references/contracts.md`. On any other role, the reviewer
  included, it is reported with the role that carries it (implementer), and
  while the role is unknown it is not judged. The check reads the shape, not
  whether an assumption is true or a probe is cheap.
- **Two rules of the section.** A missing `replay_scope` is a warning that
  says the implementer replays every earlier probe, which is the section's own
  default and not an error; a blank one is a finding. With a non-empty
  `shape_change` and `full-suite` in `skip`, `still_run` must be non-empty. The
  check reads that it has entries, not that they are true.
- **A constraints line in a text form of an earlier release.** Narrow rounds
  used to be declared by lines in `constraints`. A line that starts, after
  trimming and an optional list marker (`-`, `*`, `+`, `1.`, `1)`), with
  `round: narrow`, `time budget:`, `mandatory probes:`, `replay scope:`,
  `may leave out:`, `shape change:` or `still run:`, in any case, is a finding
  that names the `narrow_round` key to use, with or without the field. The
  exception is `time budget:`: a round that is not narrow states its budget as
  that line, so it is a finding only beside a `narrow_round`, which holds the
  budget as `time_budget`. An unquoted `- time budget: 20 minutes` is a
  one-key mapping to YAML and gets the same finding beside the field; without
  it, like any other unquoted mapping in `constraints`, it is a wrong element. The check reads only the start of a line: a wrapped label
  (`` `time budget:` ``), another spelling, a label later in a line or the bare
  word `round:` pass as ordinary text, because the orchestrator writes the
  briefing itself and the check catches the old habit, not an evasion.

## Local rules

A rules file adds checks of the organization's own. The default path is
`.ai/workflow/briefing-rules.json`, read from the working directory when it
exists; with no file there, no rule applies and that is not an error.
`--rules <file>` names another file, which must exist. The default file is
refused when it is, or lies behind, a symbolic link; a file named with `--rules` may be a
link. A file that exists but
cannot be read, is over 8 MiB, is not valid JSON, or does not have the shape below is an
error (exit `2`): a rules file that is there is never skipped, and a mistyped
key is rejected rather than ignored.

The file is a JSON object with a `rules` array. Each rule has:

- `roles`: a non-empty array of the roles above the rule applies to.
- `round` (optional): `narrow` or `not-narrow`; absent, the rule applies to
  both. A briefing is narrow exactly when it carries `narrow_round`, whatever
  the field holds.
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
unreadable briefing file, a briefing over 256 KiB (262144 bytes) from a file
or stdin, a briefing that is empty, not valid YAML or not a
mapping, an unreadable or malformed rules file, an unrecognized `--format`
value, a missing `<file>` argument, an unknown option, or an excess
positional argument. The 256 KiB bound is put on the read of the briefing
itself, before any parsing of it, so a deeply nested input or one with very
many keys of several MiB ends the same way and in bounded time; the message
names the limit that applied, and the rules file keeps the kit-wide 8 MiB
(Local rules). Under `--format json`, an unreadable or oversized input, an
unparsable briefing and a bad rules file print the JSON object with
`valid: false`; the other usage errors print plain text to stderr only. A
message of the option parser itself (an unknown option, an excess argument), of
this command or of
any other command of the CLI, repeats the argument as it was given, with its
control characters written as visible escapes like the other output; the
parser's suggestion line ("Did you mean ...") is kept as it is (the exit
code stays 2).

The field list, the `narrow_round` keys, the `diagnosis_request` field name
and the `falsifiable_assumptions` entry keys are hand-maintained in
`src/briefing.ts`. `test/docs-consistency.test.ts` pins them against the
contract blocks and the Narrow rounds section, so an edit to either without a
matching edit to the other fails the suite instead of drifting silently.
