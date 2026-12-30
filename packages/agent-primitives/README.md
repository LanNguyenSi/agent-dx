# agent-primitives

An AI agent that edits code, runs tests and reports back tends to go wrong in
small, repeatable ways: it edits a file to try a mutation and forgets to put it
back, it pastes pages of test output into its context, it guesses which tools
are installed, it leaves a backup file in a commit, or it writes half of a
multi-file edit and stops. `agent-primitives` is a command-line tool that gives
an agent safe, narrow versions of those jobs. Every command prints one short
JSON result and a stable exit code, so the agent reads a verdict instead of a
log. People can read the same output, but the primary caller is another agent.

`agent-primitives` is a command-line tool only: it has no supported library API.

## What it does

The commands, grouped by the job they do:

- **Prove a change is tested.** `probe` breaks the code on purpose (a mutant),
  confirms the tests pass first, reruns them against the mutant, restores the
  file either way, and says whether a test caught it. A test command that
  starts by `cd`-ing into another copy of the project is refused instead of
  measured: it would test a tree the mutant never reaches and report every
  mutant as `survived`.
- **Run checks without the noise.** `verify` runs named checks (`build`,
  `typecheck`, `lint`, `test`, or a repository preset) and reports a bounded
  summary, optionally with one evidence record per check. `guard` runs a
  command under a time limit, a memory cap and a soft limit on the size of its
  log in its own process group and cleans up what it left running.
- **Keep commits clean.** `hygiene` refuses backup files, rewrites of files that
  may only be extended, and dropped test cases. `drift` finds prose and
  comments that still mention an identifier a change deleted or renamed.
- **Edit and inspect safely.** `patch` replaces exact text in one or more files
  all or nothing, with a dry-run diff. `snapshot` and `delta` fingerprint a
  checkout and compare it later.
- **Work in linked worktrees.** `worktree` creates, lists, removes and sweeps
  them without removing or switching the main checkout; `remove --sync-main`
  can fast-forward it. A squash-merged branch whose remote branch is gone
  is removed without `--force` when `gh` reports its merged pull request.
- **Set up.** `doctor` reports which required and optional tools are on `PATH`
  and a few environment signals. `init` installs the package's own skill
  document into a harness's skill directory.

Part of [agent-dx](https://github.com/LanNguyenSi/agent-dx), playbooks and
tooling for teams shipping with AI agents.

## Install / quick start

```bash
npx agent-primitives doctor
```

For a binary that stays on `PATH`, so a subagent started as an ordinary
child process finds it too:

```bash
npm install -g agent-primitives
agent-primitives doctor
```

These commands take the latest published version. A reproducible
environment pins one release with `@<version>` (`agent-primitives@<version>`
or `npm install -g agent-primitives@<version>`), as
[`docs/init.md`](docs/init.md) does in its upgrade sequence.

Requires Node >= 22 and git (2.35 or newer for `probe`'s default
worktree isolation; `doctor` reports its `git-version` check ok from
2.36).

## Example

Check the last commit of a repository for backup files, extend-only rewrites
and dropped test cases:

```bash
agent-primitives hygiene --base HEAD~1 --head HEAD
```

The command prints one line of JSON and exits `0`. Shown here pretty-printed,
with `cwd` shortened:

```json
{
  "tool": "agent-primitives",
  "version": "0.29.0",
  "command": "hygiene",
  "status": "ok",
  "durationMs": 103,
  "cwd": "/path/to/repo",
  "truncated": false,
  "logs": [],
  "warnings": [],
  "base": "HEAD~1",
  "head": "HEAD",
  "base_sha": "07a3561a687943b26b75cea9e9a7c78af3087dce",
  "head_sha": "9cf1ccc19dd1bedf952bafdc204f97a4dca98d27",
  "merge_base": "07a3561a687943b26b75cea9e9a7c78af3087dce",
  "max_delete_percent": 20,
  "extend_only": [],
  "intended_declarations": [],
  "intended_deletions": [],
  "findings": [],
  "uncommitted_files": [],
  "counts": {
    "files": 2,
    "backupFiles": 0,
    "extendOnlyRewrites": 0,
    "testCaseDrops": 0,
    "intendedDeletions": 0,
    "uncommitted": 0
  }
}
```

An empty `findings` list and exit `0` mean the commit is clean; a finding makes
the status `fail` and the exit code `1`. Exit codes are shared by every
command: `0` ok, `1` finding, `2` cannot conclude, including a usage error
(`guard` differs, see [docs/guard.md](docs/guard.md)). `-f text` prints a
human-readable rendering instead of JSON, and `-m/--max-chars` bounds the
output size; see [Output shape](docs/output-shape.md).

Another call, a mutation probe:

```bash
agent-primitives probe --file src/foo.js -n 12 -r 'return false;' \
  -t 'npm test'
```

It mutates line 12 of `src/foo.js` to `return false;`, confirms `npm test`
passes first (the baseline), reruns it against the mutant, restores the file,
and reports whether the test caught it (`killed`) or missed it (`survived`). A
mutant that broke the build instead of a test is reported `build_failed`
rather than `killed` when the output of the mutant run shows it in go test, tsc
or vitest output. Limits: other toolchains keep `killed`, a vitest command
should be narrowed to the test files that import the mutated module, and a test
command that is itself a compiler or type check needs `--no-build-detect` (see
[`probe`](docs/probe.md)).

## Documentation

- [`doctor`](docs/doctor.md): PATH and environment checks.
- [`verify`](docs/verify.md): run named checks with a bounded summary, from
  the command line or a repository preset; argv-form checks, selectors and
  the evidence envelope.
- [`probe`](docs/probe.md): the mutation-probe runner, `--plan`, and the
  result shape.
- [`init`](docs/init.md): install the package's skill into a harness.
- [`drift`](docs/drift.md): the identifier-drift guard for docs and
  comments.
- [`hygiene`](docs/hygiene.md): the commit-hygiene guard for backup files,
  extend-only rewrites and dropped test cases.
- [`patch`](docs/patch.md): all-or-nothing exact-text edits, the matching
  tiers, refusals, the branch guard and the result shape.
- [`guard`](docs/guard.md): bounded runs for repros, hangs and fuzz loops:
  timeout, memory cap, log limit, leftovers and the exit codes.
- [`snapshot`](docs/snapshot.md): read-only checkout fingerprints.
- [`delta`](docs/delta.md): compare the same checkout with a saved snapshot.
- [`worktree`](docs/worktree.md): create, list, remove and sweep linked worktrees
  for a task branch, with their flags and refusals.
- [Non-JS test runners](docs/non-js-test-runners.md): PHP and other
  non-Node test runner support, including the "Python bytecode cache"
  section a `probe` warning points to.
- [Output shape](docs/output-shape.md): the JSON envelope, global flags,
  and the `-m/--max-chars` reduction algorithm.
- [Architecture](docs/architecture.md): which module implements each command and how `verify`, `probe` and `doctor` share code.

## Development

To work on the package itself, build it from source:

```bash
git clone https://github.com/LanNguyenSi/agent-dx.git
cd agent-dx/packages/agent-primitives
npm install
npm run build
node dist/cli.js doctor
```

`npm test` runs the build first (`pretest`), then the test suite
(vitest). Before pushing, run `npm run typecheck`, `npm run
typecheck:test`, `npm run format:check` and `npm test`; CI runs all of
them for this package (see the repository's
[CONTRIBUTING.md](https://github.com/LanNguyenSi/agent-dx/blob/master/CONTRIBUTING.md)).

Several suites (the guard, process-execution, probe and git-bounds
suites among them) start real processes and deliberately orphan some of
them (a detached grandchild whose parent exits); their teardown kills
every process a case started.
What it cannot do is reap them: a reaped process is reaped by its
parent, and an orphan's parent is PID 1, which node tests are not (and
node has no `waitpid` for foreign pids). In a container run WITHOUT an
init process the killed orphans therefore stay in the process table as
zombies until the container ends; harmless, and gone after it. Run
container test jobs with `docker run --init` (or an equivalent init
reaper) when zombie counts there matter.

## License

MIT
