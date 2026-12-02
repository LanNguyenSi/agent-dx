# Architecture

How the `agent-primitives` source is laid out. See the
[package README](../README.md) for what the commands do and how to call them.

`src/cli.ts` registers every command and sends each result through
`buildEnvelope` in `src/envelope.ts`, which applies the `-m` bound and
maps the status to the exit code. Each command lives in its own module:

| Command | Module |
| --- | --- |
| `doctor` | `src/doctor/index.ts` |
| `verify` | `src/verify/index.ts`, output detectors in `src/verify/detectors/`, evidence envelope and selector rules in `src/verify/evidence.ts` (schema: `schemas/evidence-envelope.json`) |
| `probe` | `src/probe/` (`index.ts`, `setup.ts`, `step.ts`, `session.ts`, `isolation.ts` and helpers) |
| `init` | `src/init/index.ts`, digest ledger in `src/init/ledger.ts`; installs `assets/skill/SKILL.md` |
| `drift` | `src/drift/` |
| `hygiene` | `src/hygiene/index.ts`, using `src/drift/git.ts` |
| `patch` | `src/patch/` (`index.ts` plan and write phase, `branch-guard.ts` protected-branch guard, `engine.ts` matching, `hint.ts`, `diff.ts`) |
| `guard` | `src/guard/` (`index.ts` run, limits and sweeps; `ps.ts` the process table), spawning through `src/bounded-spawn.ts` |
| `snapshot`, `delta` | `src/snapshot/` |
| `worktree` | `src/worktree/` (`create.ts`, `remove.ts`, `sweep.ts`, `sync.ts`, `list.ts`; shared git helpers in `git.ts`, the smoke verdict in `readiness.ts`) |

`verify` spawns its checks through `execCommand` in `src/exec.ts`, and reads
its optional check preset from the same repository `.agent-primitives.json`
`probe` reads (`src/probe/defaults-file.ts`, with the name vocabulary both
share in `src/check-names.ts`).
`probe` is split into a setup phase (`src/probe/setup.ts`: containment,
lock, stale-marker recovery, worktree preparation, baseline) and a
per-mutant step (`src/probe/step.ts`: in-flight marker, apply, test,
restore, classify), which `--plan` runs once per mutant; a `--plan`
whose mutants name more than one test command runs each further
command's baseline through the same baseline gate in `setup.ts`
(`runBaselineGate`) before its first mutant;
[docs/probe.md](docs/probe.md) shows the order of its gates. Both phases
go through `src/probe/session.ts`: its `runPreThenTest` starts the
baseline's and each mutant's `--pre` and test command through
`execCommand` (the final `--pre` rebuild under `-i inplace` goes
through `runFinalRebuild` in the same module, which `probe/index.ts`
calls through `finalRebuildOrWarn`), and its
`prepareWorktreeSession` creates the `-i worktree` copy through
`src/probe/isolation.ts`. `doctor` reuses `src/lock.ts` and
`src/probe/isolation.ts` to read the markers and scratch worktrees
`probe` leaves behind. The diagram shows the main imports between the
`verify`, `probe` and `doctor` modules and the shared ones; output
helpers that `setup.ts` and `step.ts` also import from `exec.ts` are
left out.

```mermaid
flowchart TD
  VER["verify/index.ts"] -->|execCommand| EXEC["exec.ts"]
  PRB["probe/index.ts"] --> SET["probe/setup.ts"]
  PRB --> STP["probe/step.ts"]
  SET --> SES["probe/session.ts"]
  STP --> SES
  PRB -->|finalRebuildOrWarn| SES
  SET -->|acquireLock| LCK["lock.ts"]
  STP -->|writeMarker| LCK
  SES -->|execCommand| EXEC
  SES -->|beginWorktree| ISO["probe/isolation.ts"]
  ISO --> CON["probe/containment.ts"]
  ISO --> LP["probe/link-policy.ts"]
  LP --> CON
  DOC["doctor/index.ts"] --> LCK
  DOC --> ISO
```
