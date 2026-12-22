# agent-dx

AI coding agents write code quickly and are bad at the parts around it: a
ticket never says how anyone will know the work is right, an agent claims a
test passed without a trace, documentation drifts away from the code, and the
same tool frictions are hit again next week because nobody wrote them down.
`agent-dx` is a set of small, separate tools for teams that let agents do real
work in their repositories. Each one covers one step of that work, so you can
adopt one without the others.

## How the packages fit together

The packages follow the path a piece of work takes. The arrows out of
`orchestrator-workflow` show how its agent roles use the others, not a
dependency: every package installs and runs on its own. `friction-log` is fed
by a hook you install in your agent, not by `orchestrator-workflow`.

```mermaid
flowchart TD
  subgraph spec["1. Request to spec"]
    SG["spec-gate<br/>packages/spec-gate"]
  end
  subgraph flow["2. Workflow"]
    OW["orchestrator-workflow<br/>packages/orchestrator-workflow"]
  end
  subgraph check["3. Checking and tooling"]
    AP["agent-primitives<br/>packages/agent-primitives"]
    OKF["okf-kit<br/>packages/okf-kit"]
    SD["slop-detector<br/>packages/slop-detector"]
    GB["git-batch-cli<br/>packages/git-batch-cli"]
  end
  subgraph fb["4. Feedback"]
    FL[("friction-log<br/>packages/friction-log")]
  end
  Sessions["agent session transcripts<br/>(Stop hook you install)"]
  SG -->|approved spec| OW
  OW -->|agents run its commands| AP
  OW -->|agents check bundles with it| OKF
  OW -->|agents lint text with it| SD
  Sessions -.->|frictions captured| FL
```

In words: `spec-gate` turns a request into a checked spec.
`orchestrator-workflow` runs the work with one planning agent and narrow
implementer and reviewer agents, whose instructions name `agent-primitives` and
`slop-detector` and point at a curated knowledge bundle (the format `okf-kit`
checks). `git-batch-cli` keeps many
checkouts current. `friction-log` records what went wrong with the tools, taken
from agent session transcripts through a Stop hook.

## Which package when

| Use this | when | npm |
|---------|------|-----|
| [spec-gate](packages/spec-gate) | a ticket needs to become a spec with a test for every requirement before anyone builds it. | `@lannguyensi/spec-gate` |
| [orchestrator-workflow](packages/orchestrator-workflow) | you want a repository to run agent work through a planner, implementers and a reviewer, with every run kept as files. | `orchestrator-workflow` |
| [agent-primitives](packages/agent-primitives) | an agent should prove its changes: run a test against a deliberately broken copy of the code, run checks and get a short JSON answer, or edit files without half-applied writes. | `agent-primitives` |
| [okf-kit](packages/okf-kit) | you keep short reference docs that cite source code and want to know when the code has moved on. | `okf-kit` |
| [slop-detector](packages/slop-detector) | you want to catch agent-written tells in pull requests and docs, such as leaked tool markup, em dashes and doubled headings. | not published (name taken by an unrelated package; run from a local build) |
| [friction-log](packages/friction-log) | agents keep tripping over the same tool problems and you want them recorded and filed as issues. | `friction-log` |
| [git-batch-cli](packages/git-batch-cli) | you work in many checkouts and want to fetch, report or fast-forward all of them safely. | not published |
| [agent-engineering-playbook](packages/agent-engineering-playbook), [agentic-coding-playbook](packages/agentic-coding-playbook) | you want written guidance on building agent systems and on coding with agents. | documentation |

Both playbooks are also published as one searchable site: <https://lannguyensi.github.io/agent-dx/>.

This is a folder of independent packages, not an npm workspaces, pnpm, or lerna
monorepo: there is no root `package.json` and no shared root `node_modules`.
See [Repo layout and package status](docs/repo-layout.md) for which packages
are published, private or documentation only.

## Quick start

Requires Node.js 22 or newer for every package. CI runs on Node 22.

Try one of the published CLIs directly:

```bash
npx orchestrator-workflow@0.68.0 init
npx okf-kit@0.31.0 check path/to/bundle
```

Both pins are the current releases at the time of writing; each package's changelog or `npm view <package> version` shows newer ones.

For any other package, clone the repo and build that one package locally; the
steps, including the one package without a build step, are in
[Repo layout and package status](docs/repo-layout.md).

## Usage

Example: run the AI-slop linter against a Markdown file from a local build.

```bash
cd packages/slop-detector && npm ci --no-audit --no-fund && npm run build && cd ../..
node packages/slop-detector/dist/cli.js check examples/slop-sample.md --explain
```

## Documentation

- [Repo layout and package status](docs/repo-layout.md): why this is not a workspace monorepo, and which packages are published, private, or doc-only.
- [Where this fits](docs/ecosystem.md): how `slop-detector` and this workshop relate to the sibling Project OS repos.
- [CI checks on this repository](docs/ci-checks.md): what `placement-guard`, `review-guard`, `workflow-guard`, the OKF bundle prose guard, and the `audit-diff` workflow enforce.
- `slop-detector` overview and quick start: [packages/slop-detector/README.md](packages/slop-detector/README.md); full pack reference and the scan pipeline: [packages/slop-detector/docs/rule-packs.md](packages/slop-detector/docs/rule-packs.md) and [packages/slop-detector/docs/integration.md](packages/slop-detector/docs/integration.md).
- Each package's own README covers its full install, usage, and API.

## Development and contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for issue and PR conventions, the dev setup per package (`npm install`, `npm run build`, `npm test`), and the release process.

## License

MIT, see [LICENSE](LICENSE), except for `packages/agentic-coding-playbook`, which is CC BY 4.0, see [its LICENSE](packages/agentic-coding-playbook/LICENSE). Experimental: each code package has its own version and its own entry in the shared CI matrix, and APIs may evolve at minor-version bumps.
