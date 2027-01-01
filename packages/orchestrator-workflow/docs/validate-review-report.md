# `validate-review-report` CLI reference

See the [package README](../README.md) for the rest of the CLI surface.

```bash
orchestrator-workflow validate-review-report path/to/return.yaml
orchestrator-workflow validate-review-report - < path/to/return.yaml
orchestrator-workflow validate-review-report path/to/return.yaml --format json
```

Checks a reviewer return's YAML against the reviewer output contract's
required fields and enums (see the "Reviewer output contract" section of
`assets/skill/references/contracts.md`, byte-identical to the contract in
`assets/agents/reviewer.md`), whether the return is fenced in a code
block (any language tag, or none) or given unfenced, and prints one
diagnostic per missing or invalid field. Every element of a string-array
field (`summary`, `missing_tests`, `residual_risks`, `runbook_notes`) must
itself be a string; a non-string element (a number, a mapping, a boolean, or `null`
(written as a bare or `~` bullet)) is its own diagnostic at
`<field>[<index>]`. A fenced return opens at a line that starts at column 0
with three or more backticks, so a fence inside an indented block scalar is
not one, and ends at the first closing fence that
starts at column 0, repeats at least as many backticks as the opening
fence, and carries nothing but whitespace after that run, so neither a
reviewer quoting a fenced snippet inside a value (a `description` block
scalar, which YAML indents) nor one wrapping a return in four backticks
around a snippet fenced at column 0 truncates the return. A return
with no closing fence satisfying all three is not fenced at all, so its
whole text reaches the parser; that includes one whose opener is longer
than every closing run present. When the return carries more than one
fenced block, the first one whose fence tag's first word is `yaml` or
`yml` is validated, case-insensitively and counting whitespace-separated
attributes (`yaml title=x` counts; `yaml,title=x` does not, its first
word being the whole string), falling back to the first fence only when
none carries that word; a warning names any earlier fence skipped this
way. This preference can validate a later worked example instead of an
earlier, real but unfenced return: a reviewer who leaves their own return
unfenced and then quotes a `yaml`-tagged example afterward has that
example validated instead, which the emitted warning also names.
`--format json` prints the same diagnostics as a single JSON object
instead of human-readable text. Every line of text output escapes the
control and format characters the input carried (the controls U+0000 to U+001F and U+0080 to U+009F,
DEL, the line and paragraph separators, U+2065 and every format character,
Unicode category Cf) as visible `\uXXXX` escapes, so no byte of a reviewer
return, a file name or an argument reaches the terminal raw: a diagnostic's
`path`, `expected` and `got`, a warning, an unrecognized `--format` value
and the label and message of an unreadable file all go through the escape.
`--format json` escapes them the same way inside the JSON text, which still
parses to the same value. A warning of the YAML parser and a parse error are
reported as this command's own `warning: YAML: ...` line and root
diagnostic, never printed by the parser itself, whose message quotes the
offending source line. It exits `0` when the return is
structurally valid, `1` when it is structurally invalid (a required field
is missing or its value falls outside its enum, or the input is
unparsable, empty, or not a mapping), and `2` for a usage error (an
unreadable file, a file or stdin over 256 KiB (262144 bytes), an unrecognized `--format` value, a missing `<file>`
argument, an unknown option, or an excess positional argument). The 256 KiB
bound is put on the read of the reviewer return, before any parsing of it, so a
deeply nested return or one with very many keys of several MiB ends the same way
and in bounded time, and the message names the limit that applied.
`--format json` governs the validation verdict only: a commander parsing
error (missing argument, unknown option, excess arguments) or an
unrecognized `--format` value itself still prints plain text to stderr
with nothing on stdout, regardless of `--format`; the one exception is an
unreadable or oversized file or stdin, which does emit the JSON envelope on stdout. A
`findings[].description` (and a `withdrawn[].description`) that is blank is
rejected, and with `method_applied` `rigorous` or `adversarial` so is a blank
`reproduction.method` or `reproduction.result`;
`matches_implementer_claim: not_applicable` stays valid with every method. This
check is structural only: it never judges semantic adequacy, cannot waive a
finding, and passing it is never orchestrator acceptance. The
required-field set it checks is hand-maintained in `src/review-report.ts`
and pinned against the contract block itself by
`test/docs-consistency.test.ts`, so a contract edit without a matching
schema edit fails the suite instead of drifting silently; every field
listed there is dispatched to its own checker, so an entry added to the
list without a checker fails to typecheck rather than passing unchecked.

For a structurally valid return with at least one finding that is
`recurrence: repeated` with `introduced_by_delta` `yes` or `unknown`, the
output carries one notice that names those findings by position
(`findings[0]`) and says the Round-2 halt rule (see
`assets/skill/references/review-and-recovery.md`) may apply: decide split or
redesign in `03-decisions.md` before the next implementer spawn. Text output
prints it as one line on stdout; `--format json` carries it as the `notice`
field, which is absent otherwise. It is a hint, neither a finding nor an
authorization: whether an earlier fix already addressed the class stays the
orchestrator's judgment. It echoes no text of the return and does not change
the exit code.
