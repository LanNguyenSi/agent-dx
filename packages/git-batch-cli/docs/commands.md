# Command reference

## `sync`

`sync` is the default command: `git-batch` runs `sync` in the current directory, and `git-batch <root>` runs it in `<root>`. Run `git-batch status <root>` or add `--dry-run` to preview first.

Checks all repositories on one level, skips dirty repositories by default, switches to the protected branch, and fast-forwards it with `git merge --ff-only`. Repositories are processed in parallel (default 8 at a time, see `--concurrency`).

```bash
git-batch sync ~/git
git-batch sync ~/projects
git-batch sync ~/git --only api,worker
git-batch sync --protected main,develop --dry-run
```

Default `sync` flow: read `git status`; a dirty repository is skipped without fetching unless `--include-dirty` is passed; otherwise `git fetch --all --prune`, detect the protected target branch, switch to it, then `git merge --ff-only refs/remotes/origin/<target>` (fully qualified, so a local branch or tag named `origin/<target>` cannot shadow it). The merge uses the refs the fetch just updated, so each repository makes one network roundtrip instead of two (`git pull` would fetch again). Steps within one repository stay sequential; repositories run in a bounded parallel pool and the results keep the sorted repository order, not completion order. If `remote.origin.skipFetchAll` is set, or no `remote.origin.fetch` refspec maps `refs/heads/<target>` to `refs/remotes/origin/<target>`, `git fetch --all` would leave that ref stale; for such repositories `sync` first runs `git fetch origin +refs/heads/<target>:refs/remotes/origin/<target>` (one extra roundtrip, only for these configurations) and records it in `actions`. Linked worktrees of one repository share a ref store, so the network fetch runs once per git common directory: the first worktree in sorted order that is not skipped runs it, the others list the same command in `actions` with `skipped: true` and `sharedWith: <repo>`, wait for it, and then do their own checkout and merge. If the shared fetch fails, its siblings fail with the same message. In text output a shared action is printed with a suffix, for example `git fetch --all --prune (shared with main-wt)`. A sibling cannot check out a branch that another worktree already holds; that git error is reported for it as before. If `--protected` is given, that explicit branch order replaces `origin/HEAD` and the default branch list; explicitly configured protected branches must exist on `origin` (local-only branches are not selected as fast-forward targets).

The per-repository path of `sync` (see [Branch detection](#branch-detection) and [Outcomes and exit codes](#outcomes-and-exit-codes)):

```mermaid
flowchart TD
  D["Discover child repos with .git"] --> S["git status --short --branch"]
  S -->|"dirty, no --include-dirty"| SD["skipped_dirty"]
  S -->|"clean, or --include-dirty"| F["git fetch --all --prune"]
  F --> T{"Target branch on origin"}
  T -->|"--protected given"| TP["first listed branch on origin"]
  T -->|"no --protected"| TO["origin/HEAD, else first default branch on origin"]
  T -->|"none found"| SN["skipped_no_protected_branch"]
  TP --> C{"Checkout"}
  TO --> C
  C -->|"already on target"| P["git merge --ff-only<br/>refs/remotes/origin/target"]
  C -->|"local branch exists"| CL["git checkout target"]
  C -->|"remote only"| CR["git checkout -b target<br/>--track origin/target"]
  CL --> P
  CR --> P
  P --> OK["ok"]
  S -.->|"git fails"| E["error"]
  F -.->|"git fails"| E
  CL -.->|"git fails"| E
  CR -.->|"git fails"| E
  P -.->|"git fails"| E
```

With `--dry-run`, fetch, checkout and merge are recorded in `actions` but not run, so detection uses the refs from the last real fetch. The reported current branch (text `current=`, JSON `currentBranch`) is the branch the repository is actually on before the planned actions, not the target branch the planned checkout would switch to.

## `status`

Shows the current branch, detected target branch, upstream tracking branch, ahead/behind distance, and change counters for every repository.

```bash
git-batch status ~/git
git-batch status ~/git --fetch          # fetch first so distances reflect origin now
git-batch status ~/git --fetch --json   # structured output for scripts / agents
```

Per-repo JSON fields added beyond the base shape:

- `upstream`: the tracking branch name (e.g. `origin/master`), or `null` when the current branch has no upstream configured (new local branch, detached HEAD).
- `ahead`: commits on the current branch not yet on the upstream. `null` when there is no upstream.
- `behind`: commits on the upstream not yet on the current branch. `null` when there is no upstream.

Fleet-snapshot fields, one call to see where each repository stands relative to `origin/<default branch>`. They compare `HEAD` with the detected target branch (see Protected branches), never with the upstream, so a feature branch tracking another branch still reports its distance to the default branch:

- `targetRef`: `refs/remotes/origin/<targetBranch>`, or `null` when no target branch is detected or that remote-tracking ref does not exist (for example a local-only `main`).
- `targetSha`: full SHA of `targetRef`. `null` when `targetRef` is `null`.
- `headSha`: full SHA of `HEAD`. Set on a detached HEAD too; `null` only for a repository without commits.
- `aheadOfTarget`: commits on `HEAD` not on `targetRef`. `null` when `targetRef` is `null` or `HEAD` has no commit.
- `behindTarget`: commits on `targetRef` not on `HEAD`. `null` under the same conditions.
- `commonDir`: realpath of the git common directory. Linked worktrees of one repository share the same value, so group by it to find siblings.
- `worktree`: `true` for a linked worktree, `false` for the main checkout.

`targetSha`, `aheadOfTarget` and `behindTarget` (like `ahead`/`behind`) read local remote-tracking refs and reflect the last fetch unless `--fetch` is passed. `headSha`, `commonDir` and `worktree` describe the local checkout and do not depend on a fetch. The existing `upstream`, `ahead` and `behind` keep their meaning (against the branch upstream).

`ahead`/`behind` are computed against the **local** copy of the upstream ref. Without `--fetch` they can be stale, the check is only as fresh as the last `git fetch`. Pass `--fetch` (or run `git-batch fetch ~/git` beforehand) to force a refresh.

### `--fetch` error handling

`--fetch` runs `git fetch --quiet` per repository, then makes sure `refs/remotes/origin/<target branch>` is refreshed so `targetSha`, `aheadOfTarget` and `behindTarget` are not stale. In order: (1) the plain fetch of the branch's own remote; (2) `git fetch --quiet origin` when the current branch tracks any remote other than origin (a fork setup, or `.` for a branch that tracks a local branch), because the plain fetch never touches origin then; (3) the target branch is detected only now, from the refreshed refs, and when origin's configured `remote.origin.fetch` refspec does not map it, `git fetch --quiet origin +refs/heads/<target>:refs/remotes/origin/<target>` runs. A target that does not exist on the remote is not a fetch failure. Linked worktrees of one repository share this whole sequence once per git common directory. If a single repo's fetch fails (network error, unreachable remote, bad credentials), its entry is tagged `outcome: "fetch_failed"` but the batch continues. The remaining status fields still come from whatever refs happen to exist locally, so you get partial information instead of a hard stop.

A repo with no remote configured at all is not a fetch failure: `git fetch --quiet` exits 0 silently, and `outcome` stays `ok`.

### `--fetch` performance

`--fetch` runs repository fetches with a bounded parallel pool of 8 concurrent fetches by default; `--concurrency <n>` changes the pool size. On large trees this keeps status fresh enough for hook-driven workflows without changing the per-repo result shape.

### Text output shape

The plain-text `status` row keeps the existing columns in place and appends the fleet-snapshot columns after them (after `outcome=` when present):

```
<repo>: branch=X target=Y upstream=U ahead=D behind=E clean=Z staged=… unstaged=… untracked=… [outcome=F] target_ref=R target_sha=S head_sha=H ahead_of_target=A behind_target=B worktree=W common_dir=C
```

`target_sha` and `head_sha` are shortened to 7 characters in text; JSON carries the full SHAs. The `-` sentinel is reused for `upstream=-`, `ahead=-`, `behind=-` when the current branch has no upstream, and for the target columns that are `null` in JSON. A value containing whitespace or a double quote (in practice `common_dir`, when the path has a space) is double-quoted with JSON string escaping, for example `common_dir="/srv/my repos/app/.git"`; split on whitespace outside quotes, or use `--json`, which is the safe way to parse. Scripts using `key=value` parsing are unaffected; scripts that index columns positionally should switch to `--json`.

## `dirty`

Shows only repositories that currently have local changes. A repository whose status cannot be read is listed as well, with `outcome=error` and the git message in `error`; any `error` outcome exits 1, with or without `--strict`.

```bash
git-batch dirty ~/git
```

## `fetch`

Runs `git fetch --all --prune` for each repository, in a bounded parallel pool (default 8, see `--concurrency`). Results keep the sorted repository order. Linked worktrees of one repository share their refs, so the fetch runs once per git common directory; the other worktrees show the command in `actions` with `skipped: true` and `sharedWith: <repo>`. `status --fetch` shares fetches the same way.

```bash
git-batch fetch ~/git
```

## `branches`

Shows the current branch and the detected protected branch for each repository.

```bash
git-batch branches ~/git
```

## `list`

Lists all discovered repositories on the current level.

```bash
git-batch list ~/git
```

## Options

The value options `--root`, `--protected`, `--only`, `--exclude` and `--concurrency` also accept the `--option=<value>` form; boolean flags do not.

- `--root <path>`: explicitly set the root folder to scan (defaults to cwd)
- `--protected <a,b,c>`: try only these branches, in order, as the target branch (replaces `origin/HEAD` and the default list, see [Branch detection](#branch-detection))
- `--only <a,b,c>`: include only matching repository names
- `--exclude <a,b,c>`: exclude matching repository names
- `--include-current`: include the current folder if it is a Git repository itself
- `--include-hidden`: scan hidden child directories as well
- `--include-dirty`: allow `sync` to continue even when a repository has local changes
- `--strict`: return a non-zero exit code for actionable problem states
- `--dry-run`: for `sync` and `fetch`, list the Git commands that would change repositories without running them (read-only checks still run). `status --fetch` still fetches.
- `--json`: emit JSON instead of plain text
- `--fetch`: for `status`, run `git fetch --quiet` per repo before computing ahead/behind
- `--concurrency <n>` (also `--concurrency=<n>`): number of repositories processed in parallel by `sync`, `fetch` and `status --fetch`; a positive integer, default 8. A bare `--concurrency` without a value fails with `Missing value for --concurrency`; any other non-positive-integer value fails with `Invalid value for --concurrency`. Very large values are not capped and can hit the open-file limit (each in-flight fetch holds several descriptors), so keep it modest.
- `--help` (also `-h`): show the help text and exit 0; no repository is scanned or changed

## Repository filters

`--only` and `--exclude` apply to all commands.

- plain values are treated as case-insensitive substring matches
- regex literals are supported in JavaScript form, for example `'/^api-/'`
- multiple patterns are comma-separated

Examples:

```bash
git-batch status ~/git --only api,worker
git-batch dirty ~/git --exclude legacy,archive
git-batch sync ~/git --only '/^(api|web)-/' --exclude '/-sandbox$/'
```

## Branch detection

Without `--protected`, the target is `origin/HEAD`, else the first existing branch from `main, master, develop, dev, staging, production, trunk`. With `--protected`, only the given list is tried, in order; `origin/HEAD` and the default list are not consulted. If none of the listed branches exists, no target is detected: `branches` shows `target=-` and `sync` reports `skipped_no_protected_branch`. For `sync` a branch counts only if it exists on `origin`; `status` and `branches` also accept a local branch.

## Output model

The CLI reports, per repository: current branch, detected target branch, whether the worktree is clean, and counts for `staged`, `unstaged`, and `untracked`. This makes it easier to spot repositories that would be skipped by `sync`.

Text output escapes terminal control characters (C0 incl. TAB/LF/CR, DEL, C1, the Unicode line/paragraph separators and the bidi controls) in repository and directory names, paths, branch and ref names, action text and error messages, so an untrusted name or git message cannot move the cursor, start a new line or reorder the line; each value stays on one line as a visible `\xNN`/`\uNNNN` escape. Escaping does not quote field content: fields are separated by spaces and a repository name is never quoted, so a crafted name can still make its row read like another outcome. Only `--json` carries raw values, so it is the form to parse.

## Repositories git-batch scans

`git-batch` runs git inside every direct child folder that has a `.git`, including repositories you did not create. A repository's own config can name a program that git then starts, so every git process `git-batch` starts (all commands, one shared place in the code) carries command-line overrides that outrank any `.git/config`. Each row below was measured against a repository that fires the program under plain git.

| Switched off | What it stops |
|---|---|
| `-c core.fsmonitor=false` | a program named by `core.fsmonitor`, which git runs on every `status` |
| `-c core.hooksPath=<null device>` | the repository's hooks (`post-checkout`, `post-merge`, `reference-transaction`, ...) and any hooks directory its config points at |
| `-c hook.<name>.enabled=false`, one per hook | hooks defined in config (`hook.<name>.command` with `hook.<name>.event`), which ignore `core.hooksPath`; see below |
| `-c protocol.ext.allow=never` | the `ext::<command>` transport, which runs an arbitrary command as a "remote" |
| `-c safe.bareRepository=explicit` | a bare repository git finds by walking up from a folder that only looks like a repository (its config would otherwise be used); git older than 2.38 ignores this setting |
| `-c core.alternateRefsCommand=` | a program git runs during `fetch` when the repository has alternates |
| `-c core.askPass=` | a password-prompt program named by the repository (a `GIT_ASKPASS` set in your own environment still applies) |
| `-c merge.verifySignatures=false` | `gpg.program`, which a repository can name and git starts when the `sync` fast-forward merges a signed commit |
| `GIT_PROXY_COMMAND=` (empty) | a program named by `core.gitProxy` for `git://` remotes; git uses the first `core.gitProxy` it reads, so a later `-c` cannot replace it. A `GIT_PROXY_COMMAND` you set yourself is left alone |

Config-defined hooks: before the first git call for a repository, `git-batch` lists the hooks its config defines (`git config -z --get-regexp '^hook\..*\.(command|event)$'`, any config scope, including `include.path` files and the global config) and adds `-c hook.<name>.enabled=false` for each name, dots in a name included. If the list cannot be read, or a name cannot be passed as a `-c` key (it contains `=` or a line break), `git-batch` starts no further git process for that repository and reports an `error` outcome that says it refused. The list is read once per run. Git older than the version that introduced config-defined hooks does not read these keys and does not run such hooks either.

The environment additions: `GIT_TERMINAL_PROMPT=0` (git itself never asks on the terminal), `GIT_NO_REPLACE_OBJECTS=1` (replace refs cannot swap objects), `GIT_OPTIONAL_LOCKS=0` (`status` does not write the index). Calls that cannot need the network (everything except `fetch`, `merge` and `checkout`) also get `GIT_NO_LAZY_FETCH=1` and an empty `GIT_ALLOW_PROTOCOL`, so they start no transport and ask no promisor remote for objects; `fetch`, `merge` and `checkout` keep both, because a partial clone may fetch a missing object while it checks out or merges. The `GIT_*` additions win over a value of the same name in the calling environment, except `GIT_PROXY_COMMAND`.

Consequences:

- Hooks do not run during `sync` and `fetch`, neither from the repository's hooks directory nor from config, and neither do hooks you configured globally. If you rely on a `post-checkout` or `post-merge` hook (or a hook manager that installs one) to keep a repository usable after an update, run it yourself after `git-batch sync`.
- `sync` no longer verifies signatures, even if a repository sets `merge.verifySignatures`.
- Replace refs are ignored (`GIT_NO_REPLACE_OBJECTS=1`), so `headSha`, `targetSha` and the ahead/behind counts follow the real objects, which can differ from `git log` in a repository that uses `git replace` or grafts.
- A repository that needs `core.fsmonitor` for speed is scanned without it.
- There is no switch to turn the hardening off.
- The command set and the output formats are unchanged.

Not switched off, because repositories legitimately use them: `core.sshCommand`, `credential.helper`, `remote.<name>.uploadpack`, filter drivers named in `.gitattributes` (`filter.<name>.clean`, `smudge`, `process`), and `include.path` / `includeIf` in the repository config (an included file cannot undo the overrides above, but it can set these). A repository whose config sets one of these can still make git start a program when `git-batch` fetches or checks it out. The list names the vectors that were measured; it is not a proof that no other config key names a program. Only scan workspaces whose repositories you cloned yourself or otherwise trust; do not point `git-batch` at a folder of repositories from an untrusted source.

## Agent and automation use

The CLI is safe for non-interactive use and keeps repository ordering deterministic.

For agents and CI jobs, prefer:

```bash
git-batch status /path/to/workspace --json --strict
git-batch dirty /path/to/workspace --json --strict
git-batch sync /path/to/workspace --json --strict --dry-run
```

Why this works well:

- `--json` returns structured output with `command`, `root`, `strict`, `repoCount`, `exitCode`, and `results`
- `--strict` turns actionable states into a non-zero exit code
- no interactive prompts are required
- output order is stable because repositories are sorted by name

Recommended interpretation:

- `status --json --strict`: fail if any repository is dirty
- `dirty --json --strict`: fail if any repository has local changes
- `sync --json --strict`: fail if any repository is skipped or errors
- `branches --json --strict`: fail if any repository has no detected target branch

With `--strict`, an empty result set stays exit code `0`. This keeps filtered runs such as `--only` stable for automation.

### Outcomes and exit codes

Each entry in `results` has an `outcome`:

| `outcome` | Commands | Meaning |
| --- | --- | --- |
| `ok` | all | succeeded |
| `error` | `sync`, `status`, `fetch`, `dirty` | a Git command failed or the repository could not be read; the message is in `error` |
| `fetch_failed` | `status --fetch` | the fetch failed; the other fields come from local refs |
| `skipped_dirty` | `sync` | local changes, nothing run; `reason` is `worktree_dirty` |
| `skipped_no_protected_branch` | `sync` | no target branch on `origin`; `reason` is `no_remote_protected_branch_detected` |

Any `error` outcome exits 1, with or without `--strict`. With `--strict`, `sync` also exits 1 on any skipped repository, `status` on any dirty repository, `dirty` on any listed repository, and `branches` on any repository without a detected target branch. `fetch_failed` does not change the exit code.

## Open source files

This repository includes the usual project governance files: `LICENSE`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`.

## Roadmap

Not yet implemented; no scheduled milestone:

- support for a workspace config file such as `.git-batch.json`
- an optional confirmation prompt before batch `sync` without `--dry-run`
