## Bundle gate in CI

A knowledge bundle doc rots silently when someone changes one of its
documented sources outside a run: no hand-off step fires, and the doc keeps
describing the old code. Running the bundle check in CI on every change closes
that gap. This reference describes one way to wire it up. GitHub Actions is the
example host; the same steps work on any CI that can check out full history and
run a shell step. The kit ships no CI files and generates none; copy and adapt
the example.

The examples use `okf-kit` as the bundle checker, the validator that
step 9 of the [detailed workflow](evidence-and-probes.md) names. A different
checker works the same way as long as it can report findings per rule in a
machine-readable form.

### Which bundles

Gate every configured bundle, not only the default one. Each entry of
`knowledge` in `.ai/workflow/manifest.json` names a bundle `path` and the
`repoRoot` its sources live in (default `.`); with no `knowledge` list the one
bundle is `docs/okf/` with `repoRoot` `.`. Run one check per bundle and pass
`--repo-root <repoRoot>` explicitly: without it the checker detects the
repository top level from the bundle directory, which is the wrong root for a
workspace bundle whose sources live in a sub-repo.

### Pin the checker

Install the checker at a pinned version, written here as the placeholder
`okf-kit@<pinned-version>`. An unpinned install picks up new rules on their
release day and turns an unrelated change red. Bump the pin deliberately, in a
change of its own, after the new version runs clean against the bundles. The
example carries the pin as an environment value (`OKF_KIT_VERSION`), so a copy
that still holds the placeholder fails the job instead of running something
else.

### Check out the full history

Check out the full history (`fetch-depth: 0` with `actions/checkout`): the
`sources-fresh` rule dates each source by its last commit and asks whether the
doc's own last commit re-stamped the doc, and a shallow clone cannot answer
that, so it reports `staleness not assessable` notices instead of a STALE
verdict. A shallow checkout therefore looks clean while it assessed nothing.

### Runner as an input

Take the runner as an input of the job (for example a reusable workflow input
`runner`) rather than hard-coding a runner label in the example. The label is a
property of the consuming organization, not of the gate.

### Staged rollout

Roll the gate out in three stages and move to the next one only once the
bundles run clean under the current stage:

1. Stage 1, warn-only: run the check on every change, publish every finding as
   an annotation and in the job summary, and never fail the job on a finding.
   This surfaces existing drift without blocking anyone.
2. Stage 2, block on structure and staleness: fail the job on any
   error-severity finding (structure: frontmatter, links, sources shape) and on
   any `sources-fresh` or `sources-fresh-future` warning, selected from the
   `--json` report with a filter; other warnings stay advisory.
3. Stage 3, strict: run the check with `--strict`, which fails on every
   warning from every rule.

The exit code alone is not the signal for stage 1 or stage 2: `okf-kit check`
exits 0 when it finds only warnings (STALE and FUTURE-DATED findings are
warnings) and 1 when it finds an error, so read the JSON report to decide.
Any other outcome means the checker could not run: an exit status other than
0 or 1, or a report that does not parse. It fails the job at every stage,
including stage 1. The checker itself exits 2 whenever it cannot complete the
check, for example on a usage error such as a missing bundle directory. The
other could-not-run causes carry other statuses: a missing command exits 127
and is caught by the exit status check; a failed install exits 1 from the
package runner (`npx`), the same status as a finding, and is caught only
because it leaves no parseable report; a report that does not parse is caught
by the report check when the status is 0 or 1 (any other status already failed
the exit status check).

The stage 2 selection, as a `jq` filter over the `--json` report (any JSON
tool works; the example below uses `jq`, so it needs `jq` on the runner; the
report is `{ "findings": [{ "ruleId", "severity", "file",
"message" }], ... }`):

```sh
jq '[.findings[]
     | select(.severity == "error"
              or (.severity == "warning"
                  and (.ruleId == "sources-fresh"
                       or .ruleId == "sources-fresh-future")))]
    | length' "$report"
```

A result above 0 fails the job.

### Example: GitHub Actions

A reusable workflow with the runner and the stage as inputs and one matrix
entry per configured bundle:

```yaml
on:
  workflow_call:
    inputs:
      runner:
        type: string
        required: true
      stage:
        type: string # warn | block | strict
        required: true

jobs:
  bundle-gate:
    runs-on: ${{ inputs.runner }}
    strategy:
      fail-fast: false
      matrix:
        bundle:
          # one entry per `knowledge` entry in .ai/workflow/manifest.json
          - { path: docs/okf, repoRoot: . }
    steps:
      - uses: actions/checkout@<pinned-ref>
        with:
          fetch-depth: 0
      - name: Bundle check
        shell: bash
        env:
          OKF_KIT_VERSION: <pinned-version>
          BUNDLE: ${{ matrix.bundle.path }}
          REPO_ROOT: ${{ matrix.bundle.repoRoot }}
          STAGE: ${{ inputs.stage }}
        run: |
          if ! command -v jq > /dev/null; then
            echo "bundle check could not run (jq not found)"; exit 2
          fi
          report="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/okf-report.json"
          strict=""
          if [ "$STAGE" = "strict" ]; then strict="--strict"; fi
          set +e
          npx -y "okf-kit@$OKF_KIT_VERSION" check "$BUNDLE" \
            --repo-root "$REPO_ROOT" --json $strict > "$report"
          status=$?
          set -e
          if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then
            echo "bundle check could not run (exit $status)"; exit 2
          fi
          if ! jq -e '.findings | type == "array"' "$report" > /dev/null; then
            echo "bundle check could not run (no parseable report)"; exit 2
          fi
          # Finding text is chosen by whoever wrote the change. `san` replaces
          # control characters (line feed and carriage return included), the
          # bidirectional controls, U+2028 and U+2029 with a visible \xNN or
          # \uNNNN escape and every run of three or more backticks with \x60
          # escapes; `ann` also encodes `%` as %25 for a workflow command.
          defs=$(cat <<'JQ'
            def hx: "0123456789abcdef"[.:.+1];
            def esc: if . < 256 then "\\x" + (./16|floor|hx) + (.%16|hx)
              else "\\u" + (./4096|floor|hx) + ((./256|floor)%16|hx) + ((./16|floor)%16|hx) + (.%16|hx) end;
            def ctl: . < 32 or (. >= 127 and . <= 159) or . == 1564
              or . == 8206 or . == 8207 or (. >= 8232 and . <= 8238)
              or (. >= 8294 and . <= 8297);
            def bt(a; n; j): j >= 0 and j < n and a[j] == 96;
            def conv(pct): tostring | explode | . as $a | length as $n
              | [range(0; $n) as $i | $a[$i] as $c
                | if $c == 96 then
                    if (bt($a; $n; $i-2) and bt($a; $n; $i-1))
                      or (bt($a; $n; $i-1) and bt($a; $n; $i+1))
                      or (bt($a; $n; $i+1) and bt($a; $n; $i+2))
                    then [92, 120, 54, 48] else [96] end
                  elif $c == 37 and pct then [37, 50, 53]
                  elif ($c | ctl) then ($c | esc | explode) else [$c] end]
              | add // [] | implode;
            def san: conv(false);
            def ann: conv(true);
            def prop: ann | gsub(":"; "%3A") | gsub(","; "%2C");
          JQ
          )
          jq -r --arg b "$BUNDLE" "$defs"'
            .findings[]
            | "::\(.severity) file=\("\($b)/\(.file)" | prop)::\("\(.ruleId): \(.message)" | ann)"' \
            "$report"
          jq -r --arg b "$BUNDLE" "$defs"'
            def fence: "\u0060\u0060\u0060";
            "### Bundle check: \($b | san)",
            (if (.findings | length) > 0 then fence,
              (.findings[] | "\(.severity | san) \(.ruleId | san) \(.file | san): \(.message | san)"),
              fence else empty end)' \
            "$report" >> "$GITHUB_STEP_SUMMARY"
          case "$STAGE" in
            warn) exit 0 ;;
            block)
              blocking=$(jq '[.findings[]
                | select(.severity == "error"
                         or (.severity == "warning"
                             and (.ruleId == "sources-fresh"
                                  or .ruleId == "sources-fresh-future")))]
                | length' "$report")
              if [ "$blocking" -gt 0 ]; then exit 1; fi ;;
            strict) exit "$status" ;;
            *) echo "unknown stage: $STAGE"; exit 2 ;;
          esac
```

The annotation command names match the checker's severities (`error`,
`warning`, `notice`), so each finding lands on its file in the change view.
The summary prints the findings inside a code fence, so markup in a finding
(HTML, a link, an image) stays text. The annotation line and the summary escape
the text of a finding (rule id, file, message), which comes from the change
under check, and the bundle path, which the workflow's matrix sets and whose
markup still renders in the summary heading: a control character
(line feed and carriage return included), a bidirectional control, U+2028 and
U+2029 become a visible `\xNN` or `\uNNNN` escape, and a run of three or more
backticks becomes `\x60` escapes, so no finding can start a line, end a code
fence or start a workflow command of its own. The annotation additionally
encodes `%` as `%25`, as the workflow command syntax requires, so a file name
holding `%0A` stays text, and the `file` property also escapes `:` and `,`. The
severity is printed as the checker reports it (`okf-kit` emits a fixed set);
another checker needs an allowlist for it. A
runner without `jq` fails the job with its own `jq not found` message instead
of a misleading report error.
The report goes to the runner's temporary directory, outside the checked-out
work tree.

### Pre-commit parity

Run `okf-kit check <bundle> --repo-root <repoRoot> --dirty-as-now` before
committing: it treats every uncommitted change as one virtual commit made now,
so the local run reports the same `sources-fresh` and `sources-fresh-future`
verdict CI will report once the commit lands. Without the flag a pre-commit
run judges an edited source by its last commit and can report clean while CI
reports STALE after the push. A hook loops over the same bundles as CI, with
one `<bundle> <repoRoot>` pair per configured bundle:

```sh
report="$(mktemp)"
trap 'rm -f "$report"' EXIT
set -- docs/okf .
while [ "$#" -ge 2 ]; do
  status=0
  okf-kit check "$1" --repo-root "$2" --dirty-as-now --json > "$report" \
    || status=$?
  if [ "$status" -ne 0 ] && [ "$status" -ne 1 ]; then
    echo "bundle check could not run for $1 (exit $status)" >&2
    exit 2
  fi
  # apply the same stage decision as CI to "$report" and "$status"
  [ "$status" -eq 0 ] || exit 1
  shift 2
done
if [ "$#" -ne 0 ]; then
  echo "bundle list needs <bundle> <repoRoot> pairs" >&2
  exit 2
fi
```

Write the report outside the work tree: under `--dirty-as-now` a report file
inside it is itself an uncommitted change and can mark a doc STALE whose
sources cover that directory. The `trap` removes the temporary report when
the hook exits, also when the check fails. Create the report and set the trap
once, above the loop, and reuse the one file for every bundle: a trap set
inside the loop is re-armed for the latest report only and leaves the earlier
ones behind. The `trap` replaces an EXIT trap the hook already set; a hook
that has one adds the `rm` to that trap instead.

The loop checks each exit status itself, as the CI example does, so the hook
fails with the checker's verdict whether or not it runs under `set -e`: exit 2
when the checker exits with a status other than 0 or 1, exit 1 on a failing
check, exit 2 when the bundle list is not made of whole `<bundle> <repoRoot>`
pairs, and 0 otherwise. Reading the report belongs to the stage decision at
the comment. The `set --` line replaces the hook's positional parameters with
the bundle list; git passes a pre-commit hook none, and a hook that needs its
own arguments saves them before the loop.

Parity covers the verdict of those two rules, not the stage decision: apply
the same stage filter locally, and add `--strict` only when CI runs stage 3.

### What the gate proves

The gate proves that a doc was re-stamped after its sources changed, not that
its content is correct; review of the doc against its sources stays mandatory.
A re-stamp without re-verification passes the gate, and a doc-only prose edit
that leaves the sources untouched gives the staleness rules nothing to compare
against. The gate complements the hand-off check and the reviewer; it replaces
neither.
