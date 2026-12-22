## Test rules

These rules apply only to a briefing that carries them. The orchestrator copies
this reference, unedited and with its heading, into every slicer, implementer
and reviewer briefing, after the briefing's YAML block. In run mode `single`
the orchestrator applies T0 to T5 directly to its own slicing and
implementation; the reviewer briefing still carries the block, and T6 is for
the mandatory reviewer. The safety core is the one the repository declares:
the trust boundary including runbook authority, outward actions, the review
gate, the reviewer read-only rule, and whatever else the repository declares.

Slicer and brief (T0): An acceptance criterion names behaviour, not one test
per clause. Write `suggested_tests` as the behaviours to cover. For an
"unchanged" or "still" invariant, name the existing test that covers it and
ask for a new test only if none does. The brief names the test file to extend.
Exempt: an invariant of the safety core keeps its explicit negative test.

Implementer (T1-T5):

- T1 Assert what a caller observes: a return value, a response, output, an exit
  code, or a write at a mocked outer boundary. No assertions on calls of
  internal helpers, and no mock that implements the rule under test.
- T2 Test through the entry a production caller uses: a CLI command, an HTTP
  route, the public package API, or a registered check. A helper gets direct
  tests only when its input space cannot be driven through that entry at
  reasonable cost, and then as one table.
- T3 Before adding a test, name the existing test that fails for the same
  regression. If one exists, add a row to it or add nothing. Extend the
  existing file and harness; a new test file needs a one-line reason. Each
  input combination is one table row, not one test function. A test that pins
  prose follows the Pinned-prose changes section of
  [review and recovery](review-and-recovery.md), not this rule.
- T4 No test-only exports, flags or wrappers in production code. Allowed: a
  documented injection point for an environment dependency (clock,
  environment, platform, file system, process runner, paths), and the test-only
  files the language provides.
- T5 The return states, per new test or table, the regression it catches that
  no existing test catches. A mutation probe may be killed by an existing test.
  Exempt from T0, T3 and T5 pruning: the safety core, authorization and sandbox
  negative controls, tests that prove an assumption about a real external
  program or protocol, and tests that pin a documented contract (schema, CLI
  flags, exit codes, file format, migration, release). In doubt in the safety
  core, write the test.

Reviewer (T6): An inert or circular test, or a mock that implements the rule,
is a finding at ordinary severity, and at least `medium` in the safety core. A
redundant or implementation-coupled test is a `low` finding that never
triggers a round of its own. Do not ask for a test-to-production ratio.
