# Contributing to agent-dx

Thanks for your interest. This is a TypeScript monorepo of small, independent tools.

## Issues

- Bug reports: include repro steps, expected vs. actual, Node version, package name (`packages/<tool>`).
- Feature requests: describe the use case before the proposed shape.

## Pull Requests

1. Fork, branch off `master` (e.g. `feat/slop-detector-rule-x`, `fix/okf-kit-bug`).
2. Keep changes scoped to one package where possible. Cross-package refactors should be split.
3. Run whatever checks the changed package defines (commonly `npm run build`, `npm test`, plus `npm run format:check` / `npm run typecheck` where present). The `ci` job's Typecheck, Build, and Lint steps use `--if-present` so a missing script there is not a blocker, and its Test step falls back to `npm test --if-present` when `test:ci` is absent; but these checks fail closed instead: the Typecheck (test files) step fails if a package has a `tsconfig.json` but no `typecheck:test` script, the Format check step fails the build if a package ships TypeScript sources under `src/` without a `format:check` script, the `lint-format-matrix` job fails if a `packages/*/package.json` directory is missing from the `ci` job's `matrix.package` list, the `lint-package-licenses` job fails if a non-private package is missing a LICENSE matching the repo root LICENSE or does not pack it into its tarball, the `lint-cli-flag-order` job (`node scripts/check-cli-flag-order.mjs` from the repo root) fails on a commander option declared as `--long, -s` instead of `-s, --long`, and the `lint-release-changelogs` job fails a release commit that bumps a package's version without cutting its CHANGELOG (see "Releasing a published package" below).

   Some repo-root files are tested from package suites. `npm test` in `packages/orchestrator-workflow` reads the workflow files under `.github/workflows/`, `slop.config.yml`, the root README and this file, and runs `scripts/check-release-changelogs.mjs`; `npm test` in `packages/okf-kit` covers `scripts/bump-okf-kit-pin.mjs`; `npm test` in `packages/slop-detector` runs `scripts/check-package-licenses.mjs`, `scripts/check-format-check-matrix.mjs` and `scripts/check-cli-flag-order.mjs` against fixtures with line breaks in names. The other `scripts/*.mjs` checks run directly with `node scripts/<name>.mjs` from the repo root. Run these when a change touches only root files.
4. Open the PR with a clear summary, motivation, and test plan.

## Dev Setup

The monorepo is mixed:

- **npm packages** (`slop-detector`, `friction-log`, `orchestrator-workflow`, `okf-kit`, `agent-primitives`):

  ```bash
  git clone https://github.com/LanNguyenSi/agent-dx
  cd agent-dx/packages/<tool>
  npm install
  npm run build
  npm test
  ```

- **`git-batch-cli`** is plain JavaScript without a build step: `cd agent-dx/packages/git-batch-cli && npm install && npm test`.

- **OKF bundle**: the repository root has no OKF bundle on purpose; the one maintained bundle is `packages/orchestrator-workflow/docs/okf`.

- **Doc-only packages** (`agentic-coding-playbook`, `agent-engineering-playbook`): no install step to edit Markdown. Pull requests that touch them build the playbook site, which fails on a relative link whose target does not exist; to check locally, run `cd site && npm ci && npm run build` (see [Repo layout](docs/repo-layout.md#playbook-site)). The `placement-guard` job also checks Markdown in `agentic-coding-playbook` and every package README (see [CI checks](docs/ci-checks.md)).

Each package is self-contained, no root install.

## Releases and npm credentials

Publishing runs in CI via npm Trusted Publishing (OIDC, `id-token: write`;
see `.github/workflows/publish-npm.yml`) and needs no npm token. The other
npm writes (deprecate, dist-tag) still run via the `NPM_AGENT_DX_TOKEN`
repository secret, a granular automation token whose package scope is
all of the account's packages with read and write access, so it can
write every package on these workflows' allowlist (orchestrator-workflow,
okf-kit, agent-primitives, friction-log, spec-gate) (see `npm-deprecate.yml` and
`npm-dist-tag.yml`), since OIDC only covers `npm publish`. With that
scope, adding a package to the allowlist needs no token change. Only if
the scope is ever narrowed to named packages would a new allowlist entry
need a re-scope by hand on npmjs.com in the same change. Without that
re-scope the workflow accepts the package and then fails at the registry
read-back assertion, whose error/warning message names the token as the
likely cause. The token expires: the tracked expiry and its warning lead
time live in the single data file `.github/npm-agent-dx-token.json`
(`expires`, a `YYYY-MM-DD` date, and `warn_days`, the days before expiry at
which checks start failing). `.github/workflows/npm-token-check.yml` runs
the check weekly and on demand, and the preflight steps of both operator
workflows run the same script (`.github/scripts/check-npm-token.mjs`)
before any registry write, so an expired, revoked or soon-expiring token is
reported weeks before it is needed. To rotate: create the new token on
npmjs.com, update the `NPM_AGENT_DX_TOKEN` repository secret, and update
the date in `.github/npm-agent-dx-token.json` in the same pull request, so
the tracked date never describes an older token than the secret; dispatching
the check job once confirms the new pair. Narrowing the token's package
scope and turning off its 2FA-bypass are operator decisions made on
npmjs.com, not changes this repository can make. There is no working local
npm token; do not debug a local `E401`/`E404`, trigger the workflow
instead.

**What the repository settings enforce:** changes reach master only
through a pull request: the default-branch ruleset requires a pull
request, blocks force pushes and branch deletion, and requires the CI
checks to pass (every `ci (<package>)` matrix job and the repository-wide
guard and lint jobs of `ci.yml`, without requiring the branch to be up to
date); repository admins can bypass it. The warn-only `okf-staleness` check
is deliberately not required. A tag ruleset restricts creating, moving and
deleting tags that match a published package's tag pattern,
`slop-detector/v*` and the moving action tag `v1`, to repository admins, so
a push from an account or token without the admin role cannot start a
publish run. The publish job of `publish-npm.yml` has no protected
environment, so anyone with write access can still start a publish run by
dispatching the workflow for an existing tag, from a branch whose copy of the
workflow they may have edited; the
"Verify tagged commit is on master" step stops a side-branch tag only while
the workflow on that ref is unmodified. An environment with protection
rules (required reviewers or a deployment ref policy), declared by the
publish job and bound in the npm Trusted Publisher entry, would close that
path.

The diagram below shows the tag-driven publish path next to the operator
workflows that write to the registry with the repository token, where each
allowlist check sits, and that the registry read-back decides the operator
workflows' outcome.

```mermaid
flowchart TD
  subgraph PUBWF["publish-npm.yml"]
    TAG["push one tag pkg/vX.Y.Z"] --> PARSE["parse job:<br/>semver, PUBLISHABLE"]
    PARSE -->|"needs: parse"| PUB["publish job:<br/>tag commit on master, version equals tag, build, test"]
    PUB -.->|version already on the registry| ATT["assert dist.attestations"]
    PUB --> OIDC["npm publish --provenance<br/>OIDC, no token"]
    OIDC -.->|non-zero exit but version landed| ATT
  end
  OIDC -->|published| REG[("npm registry")]
  subgraph OPWF["operator workflows, workflow_dispatch"]
    DEP["npm-deprecate.yml:<br/>ALLOWLIST, exact semver, non-empty message"]
    DT["npm-dist-tag.yml:<br/>ALLOWLIST, published version, plain tag"]
    TOK["write with the repository token secret<br/>step is continue-on-error"]
    RB["registry read-back is the verdict"]
    DEP --> TOK
    DT --> TOK
  end
  TOK --> REG
  REG -->|read back| RB
  SYNC["orchestrator-workflow docs-consistency test:<br/>lists stay equal"] -.-> PARSE
  SYNC -.-> DEP
  SYNC -.-> DT
```

### Releasing a published package

Every package that `publish-npm.yml` publishes is released the same way:

1. `npm version --no-git-tag-version <new-version>` in `packages/<package>`.
2. Move the `[Unreleased]` section of its `CHANGELOG.md` under the new
   version heading.
3. `node scripts/check-release-changelogs.mjs --base origin/master` from the
   repo root and confirm it exits 0.
4. Open the PR and squash merge.
5. Push one annotated tag `<package>/v<new-version>` per `git push`, as a
   repository admin (the tag ruleset declines the push otherwise), pointing
   at the squash-merged commit on master; a tag on a commit that is not on
   master fails the publish job before `npm ci`. GitHub
   turns a multi-tag push into one push event, and `publish-npm.yml` then
   publishes only one of the tags.
6. Publishes of one package are serialised in a first-in-first-out queue
   (`queue: max`, shared with the dist-tag and deprecate workflows). A
   stable version is published without a `--tag`; a prerelease (a `-` in the
   part before the first `+`, such as `0.2.0-rc.1`) is published under the
   `next` dist-tag, because npm refuses a prerelease without an explicit
   tag. After the publish the run waits for the registry: it reads the
   version list and the dist-tags (21 reads, 545 seconds of waiting between
   them, each npm call bounded to 10 seconds without internal retries), and
   passes as soon as the version of the run is listed and `latest` is on the
   highest published stable version. It does so also on a re-run of an
   already published version, and for a backport, a listed version below
   `latest`. If the version is still not listed at the end, the run fails
   with an `::error::` naming the package and the version and saying that
   npm may still be processing it: check `npm view <package> versions` and
   re-run the workflow later, not right away, because a re-run while npm is
   still processing the version tries to publish it again. If `latest` is
   not on the highest published stable version after the run, the run fails
   with an `::error::` naming the package, `latest` and the expected
   version. Repair that with the "Move an npm dist-tag" workflow
   (`.github/workflows/npm-dist-tag.yml`); re-running the publish workflow
   does not repair it. A deprecated highest version also trips the check:
   move the tag with the same workflow, or un-deprecate the version. The
   same workflow promotes a prerelease from `next` to `latest`, with a
   price: while the promoted prerelease is `latest`, the check of every
   later publish of that package reports a mismatch with the repair hint,
   until a higher stable version is `latest` again or the tag is moved back
   to the highest stable version. A prerelease does not reach `latest` by
   itself; a possible exception is the first version a package ever has,
   where npm may set `latest` whatever the tag says (not measured; the check
   passes that case). If all three `npm publish` attempts fail, npm may
   still be processing an earlier upload: check `npm view <package>
   versions` before changing anything. Push tags for one package one at a
   time and wait for each run: a lower version published after a higher one
   cannot be re-dispatched onto `latest`.

slop-detector adds one step after its tag: a repository admin moves the
action tag `v1` to the same commit, with a lease against the old tag object
so a concurrent move is not overwritten (replace `<new-version>`):

```sh
git fetch origin --tags --force
OLD=$(git ls-remote origin refs/tags/v1 | cut -f1)
git tag -f -a v1 -m "slop-detector v<new-version>" "slop-detector/v<new-version>^{commit}"
git push --force-with-lease=refs/tags/v1:"$OLD" origin refs/tags/v1
node .github/scripts/check-v1-tag.mjs
```

The lease protects only the time between reading `OLD` and the push; a move
made before `OLD` is read is not noticed. The last command must print that
`v1` and the release tag point at the same commit. The scheduled "v1 tag
check" workflow (`.github/workflows/v1-tag-check.yml`) runs the same script
weekly and fails when a release forgot the move.

okf-kit and agent-primitives add the package-specific steps below;
friction-log needs nothing beyond these steps. spec-gate adds one: the text
`spec-gate init` renders (`assets/skill/SKILL.md`, `assets/agents/*.md`, how
`src/init/plan.ts` composes them, or the `AGENTS.md` section text in
`assets/agents-md/section.md`, which the entry records as `sections`) is recorded in
`packages/spec-gate/assets/init-ledger.json`, so that an unedited file of an
earlier release is reported as `outdated` and not as `conflicted`. A change to
that text updates the ledger in the same PR (a test in the package fails while
the last entry is not the output of the assets): run
`npm run init-ledger -- --version <the release it will ship in>` in
`packages/spec-gate`. At release
time, before step 1, make sure the last entry carries the version you are about
to release: run the same command with that version (it takes the released
version from `package.json`, so it relabels an entry that is still pending even
when the output is unchanged, and refuses to rewrite one that has shipped).
After step 1, run `npm run init-ledger -- --check --release` in
`packages/spec-gate`: it fails when the last entry names a version above the
bumped `package.json`, a label no release carries. It is a step here and not
part of `scripts/check-release-changelogs.mjs`, which only reads changelogs.
Commit the ledger with the release commit. A release that changes no
rendered file and not the section text adds nothing. orchestrator-workflow adds one:
in the release commit, move every `npx orchestrator-workflow@<version>` pin in
the files listed in `PIN_FILES` in
`packages/orchestrator-workflow/test/root-readme-pin.test.ts` (the root
`README.md`, the package `README.md`, `INSTALL-AGENT.md`,
`docs/model-routing-reference.md` and `docs/install-reference.md`) to the new
version. The pin test fails otherwise, and the tag cannot publish.

### Adding a published package

A new package that `publish-npm.yml` should publish needs, in the same
change:

- its tag pattern in `on.push.tags` and its name in `PUBLISHABLE` in
  `.github/workflows/publish-npm.yml`;
- its name in the `ALLOWLIST` of `.github/workflows/npm-deprecate.yml` and
  `.github/workflows/npm-dist-tag.yml`; `orchestrator-workflow`'s
  `test/docs-consistency.test.ts` keeps these lists equal;
- every prose copy of the package list that the same test counts: a
  parenthetical naming the publishable packages in a workflow file, this
  file, or the root README;
- a Trusted Publisher entry for the package on npmjs.com that points at
  `publish-npm.yml`;
- its tag pattern in the repository's release-tag ruleset, and its
  `ci (<package>)` check in the default-branch ruleset's required checks
  (both are repository settings an admin changes; `lint-format-matrix`
  checks the CI matrix, not the ruleset);
- a `LICENSE` byte-equal to the repo root `LICENSE`
  (`scripts/check-package-licenses.mjs`);
- for a package with a `CHANGELOG.md`, its name in
  `EXPECTED_CHECKED_PACKAGES` in `scripts/check-release-changelogs.mjs` and
  in `PINNED_PACKAGES` in
  `packages/orchestrator-workflow/test/check-release-changelogs.test.ts`;
- its row in the root README's package table and its entry in
  [docs/repo-layout.md](docs/repo-layout.md)'s package status.

### Releasing okf-kit

`orchestrator-workflow`'s `test/docs-consistency.test.ts` pins okf-kit's
version against `packages/okf-kit/package.json`'s own version in two
places: every `npm install -g okf-kit@<version>` or `npx
okf-kit@<version>` occurrence under `.github/workflows/` (currently one
`npm install -g` pin in each of `.github/workflows/ci.yml` and
`.github/workflows/okf-staleness.yml`, but the guard globs every
`.yml`/`.yaml` file in that directory, so a new workflow or a second pin
in an existing one is covered automatically too), and, via a separate
assertion, `packages/okf-kit/README.md`'s own `npx okf-kit@<version>
check path/to/bundle` CI example. `publish-npm.yml` runs each package's
tests at the tag tree before publishing. Cutting an okf-kit release
without also bumping both leaves that guard red on master, and since
`publish-npm.yml` runs the tests at the tag tree, the same red suite
then blocks the orchestrator-workflow tag from publishing. Bump both in
the same release commit, in this order:

1. `npm version --no-git-tag-version <new-version>` in `packages/okf-kit`.
2. Move the `[Unreleased]` section of `packages/okf-kit/CHANGELOG.md` under
   the new version heading.
3. Update `packages/okf-kit/README.md`'s own `npx okf-kit@<version> check
   path/to/bundle` CI example to `<new-version>` by hand.
4. `node scripts/bump-okf-kit-pin.mjs` from the repo root (reads the new
   version from `packages/okf-kit/package.json` and rewrites every
   `okf-kit@<version>` pin, in either form, under `.github/workflows/`, plus the
   install pin and the "pinned to okf-kit" header in
   `packages/okf-kit/templates/okf-staleness.yml` (and the same header in
   `.github/workflows/okf-staleness.yml`);
   pass `--dry-run` to preview the rewrite without writing any file, and
   an explicit version argument to target a version other than
   `package.json`'s current one). It rejects an unrecognized flag or a
   non-semver version argument, writing nothing. It exits non-zero,
   naming the file, if `.github/workflows/ci.yml` or
   `.github/workflows/okf-staleness.yml` is missing entirely or has no
   pin line to rewrite, or if zero pins are found anywhere under
   `.github/workflows/`, or if the template is missing or does not carry
   exactly one install pin and exactly one "pinned to okf-kit" header (checked
   before anything is written). This script covers only the workflow and template pins, not
   the README example in step 3: the README pin is a prose example, not
   release-workflow config.
5. `npx vitest run test/docs-consistency.test.ts` in
   `packages/orchestrator-workflow` and confirm it is green with the new
   pins before opening the PR.
6. `node scripts/check-release-changelogs.mjs --base origin/master` from
   the repo root and confirm it exits 0: it fails a release commit that
   bumps `packages/okf-kit/package.json`'s version without step 2's
   CHANGELOG cut. The `--base` comparison is what catches a cut heading
   that still leaves `[Unreleased]` non-empty; without it that check is
   skipped (the CI job's own `lint-release-changelogs` step resolves the
   exact base itself, from the PR's base sha or the previous push
   commit). The script also fails, with no `--base` needed, on any
   `CHANGELOG.md:<n>` mention, anchored or not, inside
   `packages/orchestrator-workflow/docs/okf/log.md`; if this release cut
   adds a log.md entry that mentions a CHANGELOG.md line, write it as
   prose, never a line number. The older entries that cite lines sit in
   `packages/orchestrator-workflow/docs/okf-archive/log.md`, which nobody
   re-points.
7. Open the PR, squash merge, then push an annotated tag
   `okf-kit/v<new-version>` to trigger `publish-npm.yml`.

Between step 1/4 and step 7, this PR's own commit names a pin (step 4)
that is not on npm yet: the tag that publishes it is pushed only in
step 7. `.github/workflows/ci.yml`'s `okf-anchor-guard` job and
`.github/workflows/okf-staleness.yml`'s `okf-staleness` job each probe
that pin with `npm view` before installing and, only when that probe
fails, confirm with a second, package-level probe (`npm view okf-kit
versions --json`) before deciding anything. A pin that list contains is
installed like a published one. When the pin is unpublished and equal to
`packages/okf-kit/package.json`'s version in the PR tree (the normal
state of this PR), each job builds `packages/okf-kit` from the PR tree
instead and installs that build, so both jobs stay green on this PR
without waiting for the tag (see
`packages/orchestrator-workflow/docs/okf-archive/log.md` for the cases that
motivated this). A red job at this point means a real problem: an
unpublished pin that does not equal `packages/okf-kit/package.json`'s
version (a stale bump, a typo) fails the job, and so does a registry or
network error that leaves the second probe unreadable. The install
decision, the same in both jobs:

```mermaid
flowchart TD
  PIN["pin okf-kit@X in install_cmd"] --> V1{"npm view okf-kit@X version"}
  V1 -->|"exit 0, non-empty output"| OK1["install the published pin"]
  V1 -->|otherwise| V2{"npm view okf-kit<br/>versions --json"}
  V2 -->|"non-zero exit, empty, or not a JSON array"| ERR1["registry-error: fail"]
  V2 -->|X listed| OK2["install the published pin"]
  V2 -->|X absent| CMP{"X equals the version in<br/>packages/okf-kit/<br/>package.json?"}
  CMP -->|yes| TREE["build packages/okf-kit from the PR tree<br/>and install it"]
  CMP -->|no| ERR2["unpublished-pin-mismatch: fail"]
```

Releasing orchestrator-workflow follows the same shape (`npm version`,
CHANGELOG cut, tag `orchestrator-workflow/v<new-version>`) but has no pin
of its own to bump; run `node scripts/check-release-changelogs.mjs --base
origin/master` here too before opening the PR, for the same CHANGELOG-cut
and log.md-mention reasons as step 6 above. Releasing agent-primitives
follows the same cut shape too: `npm version` in `packages/agent-primitives`,
a CHANGELOG cut, `node scripts/check-release-changelogs.mjs --base
origin/master`, then a tag `agent-primitives/v<new-version>`; it also has
no pin of its own to bump. The release commit also sets the `"version"`
of the `hygiene` JSON example in `packages/agent-primitives/README.md` to
the new version (`test/readme-hygiene-version.test.ts` fails until it
matches). One more step is its own: when
`assets/skill-ledger.json` ends in a pending entry (its `version` is
above the package's version before the bump), the release commit makes
that entry's `version` equal to the version being released; a release
that did not touch `assets/skill/SKILL.md` leaves the ledger as it is (see
"The skill digest ledger" in
[packages/agent-primitives/docs/init.md](packages/agent-primitives/docs/init.md))
before tagging.

### Comparing a release candidate with a published version

To compare a candidate with the version published to npm, use isolated
directories for both copies:

1. In a scratch directory, run `npm pack <package>@<version>` and compare
   the tarball's SHA-1 with `npm view <package>@<version> dist.shasum`.
2. Create a prefix there with `npm init -y && npm install <tarball>`, then
   confirm `<prefix>/node_modules/<package>` is a real directory, not a
   symlink.
3. Run the published binary from `<prefix>/node_modules/.bin/`.
4. Copy the candidate package outside the working tree, pack it there, and
   install and run it from a separate prefix the same way.

Do not use `npx <package>@<version>` as this control: a global npm link can
shadow the registry package. Use `npm ls -g --depth=0` to find global links.

## Style

Match the surrounding code. Prefer small, reviewable diffs.
