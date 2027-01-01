# Command reference

## `sync`

`sync` is the default command: `git-batch` runs `sync` in the current directory, and `git-batch <root>` runs it in `<root>`. Run `git-batch status <root>` or add `--dry-run` to preview first.

Windows is not supported.

Checks all repositories on one level, skips dirty repositories by default, switches to the protected branch, and fast-forwards it with `git merge --ff-only`. The fetches run in parallel (default 8 repositories at a time, see `--concurrency`); the checkouts and merges follow, one repository at a time. A symbolic link that names a repository is listed with `outcome=skipped_symlink` and is never fetched, checked out or merged (see [Symbolic links below the root](#symbolic-links-below-the-root)).

```bash
git-batch sync ~/git
git-batch sync ~/projects
git-batch sync ~/git --only api,worker
git-batch sync --protected main,develop --dry-run
```

Default `sync` flow: read `git status --porcelain --branch` (the porcelain form is never translated or colored, so a non-English locale or `color.ui=always` cannot hide the `HEAD (no branch)` marker that identifies a detached HEAD; the branch name is read from the same line); a dirty repository is skipped without fetching unless `--include-dirty` is passed; otherwise `git fetch --all --prune`, detect the protected target branch, switch to it, then `git merge --ff-only refs/remotes/origin/<target>` (fully qualified, so a local branch or tag named `origin/<target>` cannot shadow it). The merge uses the refs the fetch just updated, so each repository makes one network roundtrip instead of two (`git pull` would fetch again). Before the fetch, a repository on a detached HEAD is asked one read-only question: does any local branch contain the commit its `HEAD` points at (`git for-each-ref --count=1 --contains <sha> --format=%(refname) refs/heads/`)? If no local branch does, it is skipped with `reason` `detached_head` and that commit in `headSha`, because switching to the target branch would leave the commit on no ref; if a local branch does, the sync continues as before. The dirty skip keeps precedence (without `--include-dirty` a dirty repository is skipped before the question is asked; with it, the detached answer still decides), and a failing read-only call gives an `error` outcome with no checkout. Steps within one repository stay sequential. Across repositories `sync` works in two phases: the status read, the fetches and the target detection run in a bounded parallel pool; when every fetch of the run has ended, the checkouts and merges run one repository at a time, in sorted order. The results keep the sorted repository order, not completion order. The two phases are part of how `git-batch` treats the repositories it scans (see [Order of a sync](#order-of-a-sync)). Their cost: the checkouts and merges of different repositories no longer overlap, so a run over many repositories takes longer by roughly the time those checkouts and merges need, and a repository's merge waits for the slowest fetch of the run. A fetch has a time limit, 120 seconds by default (`--git-timeout`): the merge phase waits for the slowest fetch, so a remote that never answers costs the run the limit per fetch call (the extra targeted fetch described below counts as a second call), plus the time local git calls held `git-batch` meanwhile, not the whole run. A fetch that reaches the limit is stopped together with every process git started for it that stayed in its process group, and the repository ends with `outcome: "error"`, `reason: "timeout"` and a message like `<repo>: git fetch did not finish within 120 s and was stopped`; linked worktrees that share that fetch fail the same way, and the other repositories go on. Checkout and merge have no limit. Local git calls (the status read, branch and ref lookups, the config listing) have the same limit: a repository whose local call reaches it ends with `outcome: "error"`, `reason: "timeout"`, and the other repositories go on (see [`--git-timeout`](#options)). A fetch with a limit runs in a process group of its own, so that the limit can stop everything it started; an interrupt (SIGINT, SIGTERM, SIGHUP) of `git-batch` stops those groups and then ends the run by the same signal: the process kills the live groups, removes its handlers and re-raises the signal, so a parent shell sees the signal death (status 130, 143 or 129, that is 128 plus the signal number) and a calling loop stops, instead of an ordinary exit. A process that embeds `git-batch` and has its own listener for that signal is not killed by it: the groups are stopped, the handlers are removed, and the signal is not re-raised. A limited fetch the embedder starts afterwards installs the handlers again, also before the stopped groups have closed. While a limited fetch is live, an interrupt that arrives during a local git call is acted on when that call returns, at the latest at its limit; several repositories that hang in local calls can add one limit each. The time a local git call holds `git-batch` does not count against the limit of a fetch that runs meanwhile, because nothing of that fetch is read during it: when the limit runs out, the fetch first gets that time once more. A fetch that hangs is therefore stopped no earlier than the limit plus that time (later when a local call was still running as the limit ran out). SIGKILL cannot be handled, so it leaves the groups running. A run that is interrupted before the merge phase has merged nothing. If `remote.origin.skipFetchAll` is set, or no `remote.origin.fetch` refspec maps `refs/heads/<target>` to `refs/remotes/origin/<target>`, `git fetch --all` would leave that ref stale; for such repositories `sync` first runs `git fetch origin +refs/heads/<target>:refs/remotes/origin/<target>` (one extra roundtrip, only for these configurations) and records it in `actions`. Linked worktrees of one repository share a ref store, so the network fetch runs once per git common directory: the first worktree in sorted order that is not skipped runs it, the others list the same command in `actions` with `skipped: true` and `sharedWith: <repo>`, wait for it, and then do their own checkout and merge. If the shared fetch fails, its siblings fail with the same message and their error rows do not list the skipped fetch, because no fetch completed for them. In text output a shared action is printed with a suffix, for example `git fetch --all --prune (shared with main-wt)`. A sibling cannot check out a branch that another worktree already holds; that git error is reported for it as before. If `--protected` is given, that explicit branch order replaces `origin/HEAD` and the default branch list; explicitly configured protected branches must exist on `origin` (local-only branches are not selected as fast-forward targets).

The per-repository path of `sync` (see [Branch detection](#branch-detection) and [Outcomes and exit codes](#outcomes-and-exit-codes)):

```mermaid
flowchart TD
  D["Discover child repos with .git"] --> S["git status --porcelain --branch"]
  S -->|"dirty, no --include-dirty"| SD["skipped_dirty"]
  S -->|"detached HEAD, commit on no local branch"| DH["skipped_dirty<br/>reason=detached_head"]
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
  S -.->|"reachability check fails"| E
  F -.->|"git fails or times out"| E
  CL -.->|"git fails"| E
  CR -.->|"git fails"| E
  P -.->|"git fails"| E
```

With `--dry-run`, fetch, checkout and merge are recorded in `actions` but not run, so detection uses the refs from the last real fetch. The reported current branch (text `current=`, JSON `currentBranch`) is the branch the repository is actually on before the planned actions, not the target branch the planned checkout would switch to. Without `--dry-run` a failed repository reports where the run really left it: an `error` row keeps the `actions` that completed and the fields read before the failure, its `currentBranch` is the branch the checkout is really on (the target branch when the switch succeeded and the merge failed), and the command that failed is not listed. A row whose checkout ran also carries `previousBranch` in `--json` (text `previous=`), naming the branch the repository was on before the switch, for a failed and a successful merge alike; a failed row names it in its text output too. If HEAD was detached before the checkout, `previousBranch` is the full SHA of the commit HEAD pointed at, not a branch name: a local branch really called `detached` is reported by its name, because detachment is read from the status marker, not from the name. Rows without a switch (already on the target branch), `--dry-run` rows, and rows that switched away from a branch without any commit (an unborn HEAD, which has no ref to check out) carry no `previousBranch`. `git-batch` does not switch back by itself after a failed merge: to return a repository to the branch it started on, run `git -C <repo> checkout <previousBranch>` yourself (with the SHA, when `previousBranch` is one).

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

`--fetch` runs `git fetch --quiet` per repository, then makes sure `refs/remotes/origin/<target branch>` is refreshed so `targetSha`, `aheadOfTarget` and `behindTarget` are not stale. In order: (1) the plain fetch of the branch's own remote; (2) `git fetch --quiet origin` when the current branch tracks any remote other than origin (a fork setup, or `.` for a branch that tracks a local branch), because the plain fetch never touches origin then; (3) the target branch is detected only now, from the refreshed refs, and when origin's configured `remote.origin.fetch` refspec does not map it, `git fetch --quiet origin +refs/heads/<target>:refs/remotes/origin/<target>` runs. A target that does not exist on the remote is not a fetch failure. Linked worktrees of one repository share this whole sequence once per git common directory. If a single repo's fetch fails (network error, unreachable remote, bad credentials), its entry is tagged `outcome: "fetch_failed"` but the batch continues. The remaining status fields still come from whatever refs happen to exist locally, so you get partial information instead of a hard stop. That data may be stale, so `--strict` treats a `fetch_failed` row as an actionable state and exits 1; without `--strict` the run still exits 0.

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

Shows only repositories that currently have local changes. A repository whose status cannot be read is listed as well, with `outcome=error` and the git message in `error`; any `error` outcome exits 1, with or without `--strict`. A symbolic link that names a repository is listed too, with `outcome=skipped_symlink`: its clean state was never read, so it is reported rather than left out (see [Symbolic links below the root](#symbolic-links-below-the-root)). Under `--strict` only the repositories with local changes and the unreadable ones make the run fail.

When repositories were found and there is no row to list (none has local changes, none is unreadable and no symbolic link was skipped), `dirty` prints `No repositories with local changes found.` and exits 0. The run says `No git repositories found on this level.` only when there is no repository to ask (an empty level, an `--only` that matches none, or an `--exclude` that leaves none), like every other command.

```bash
git-batch dirty ~/git
```

## `fetch`

Runs `git fetch --all --prune` for each repository, in a bounded parallel pool (default 8, see `--concurrency`). Results keep the sorted repository order. Linked worktrees of one repository share their refs, so the fetch runs once per git common directory; the other worktrees show the command in `actions` with `skipped: true` and `sharedWith: <repo>`. `status --fetch` shares fetches the same way. A symbolic link that names a repository gets its `skipped_symlink` row and runs no fetch, so it is never the repository a sibling waits for.

```bash
git-batch fetch ~/git
```

## `branches`

Shows the current branch and the detected protected branch for each repository.

```bash
git-batch branches ~/git
```

## `list`

Lists all discovered repositories on the current level. A symbolic link that reaches a repository is listed too, as `outcome=skipped_symlink`: it is never followed, so the folder it points at is not part of the run (see [Symbolic links below the root](#symbolic-links-below-the-root)).

```bash
git-batch list ~/git
```

## Options

The value options `--root`, `--protected`, `--only`, `--exclude`, `--concurrency` and `--git-timeout` also accept the `--option=<value>` form; boolean flags do not. In the separated form the next token must not be another option: a token that starts with `--`, or exactly `-h`, is not taken as a value but fails with `Missing value for <option>` and exit code 1, and nothing is scanned or changed. A token with a single dash stays a value (`--exclude -old`, `--concurrency -1`), so does a command name (`--only list`), and the `--option=<value>` form takes anything, including `--root=--x`.

- `--root <path>`: explicitly set the root folder to scan (defaults to cwd). A positional root and `--root` may both be given only when they resolve to the same path: both are resolved first (`~`, a path relative to the cwd, a trailing separator; a symbolic link is not resolved and counts as another path), and two different paths are a usage error that names both values and exits 1, in either argument order and in the `--root=<value>` form. Nothing is scanned in that case. An empty `--root=` counts as given and names the cwd
- `--protected <a,b,c>`: try only these branches, in order, as the target branch (replaces `origin/HEAD` and the default list, see [Branch detection](#branch-detection))
- `--only <a,b,c>`: include only matching repository names
- `--exclude <a,b,c>`: exclude matching repository names
- `--include-current`: include the current folder if it is a Git repository itself
- `--include-hidden`: scan hidden child directories as well; this includes a hidden symbolic link
- `--include-dirty`: allow `sync` to continue even when a repository has local changes
- `--strict`: return a non-zero exit code for actionable problem states: a skipped repository (`sync`), a dirty repository or a failed `--fetch` (`status`), any listed repository (`dirty`), a missing target branch (`branches`). A `skipped_symlink` row is never one of them (see [Symbolic links below the root](#symbolic-links-below-the-root))
- `--dry-run`: for `sync` and `fetch`, list the Git commands that would change repositories without running them (read-only checks still run). `status --fetch` still fetches.
- `--json`: emit JSON instead of plain text
- `--fetch`: for `status`, run `git fetch --quiet` per repo before computing ahead/behind
- `--concurrency <n>` (also `--concurrency=<n>`): number of repositories fetched in parallel by `sync`, `fetch` and `status --fetch` (the checkouts and merges of `sync` always run one at a time); a positive integer, default 8. A bare `--concurrency` without a value fails with `Missing value for --concurrency`, as does one whose next token is another option (see [Options](#options)); any other non-positive-integer value fails with `Invalid value for --concurrency`. Very large values are not capped and can hit the open-file limit (each in-flight fetch holds several descriptors), so keep it modest.
- `--git-timeout <s>` (also `--git-timeout=<s>`): seconds one `git fetch` call or one local git call may run before it is stopped; whole seconds, default 120, `0` turns the limit off. The limit applies to each call on its own. For a fetch it counts only the time `git-batch` is free to read it: the time local git calls hold `git-batch` while the fetch runs is added to its limit. A fetch (`sync`, `fetch`, `status --fetch`; `sync` can make a second, targeted one, `status --fetch` up to three) that reaches it has its process group killed, and the repository is reported as `error` with `reason: "timeout"` (`sync`, `fetch`) or `fetch_failed` with `reason: "timeout"` (`status --fetch`). A local call is every other git call except checkout and merge, among them the status read, the branch and ref lookups and the config listing taken before other calls. A local call that reaches the limit is killed (SIGKILL), the repository is reported as `error` with `reason: "timeout"` and a message that names the git subcommand, and no further git call is started for that repository in the run. The repository here is the folder of the row: linked worktrees whose shared config hangs each wait out the limit once. This holds for `sync`, `fetch`, `status`, `branches` and `dirty`; `list` starts no git. A local call that is only slow fails the same way, so a small limit chosen for the remotes also applies to `status` in a large repository. A local call gets no process group of its own, so a program git started for it can survive it. A git process stuck in uninterruptible I/O (a dead network mount, a failing disk) cannot be ended this way: SIGKILL stays pending until the I/O returns. A local call then keeps the run waiting; a fetch is reported at the limit and does not keep `git-batch` running. Checkout and merge never have a time limit. Without a process group (checkout, merge, local calls, and a fetch with `--git-timeout 0`), only git itself is ended at the output limit, not programs it started. A bare `--git-timeout` fails with `Missing value for --git-timeout`, as does one whose next token is another option (see [Options](#options)); negative, non-numeric, fractional and empty values, and values above 2147483 (the most a timer can hold), fail with `Invalid value for --git-timeout`. Every command accepts the option. With a limit, a fetch runs in its own session, and so in its own process group, without a terminal: ssh cannot ask for a passphrase or a host-key confirmation there and fails at once (measured: "Host key verification failed." or "Permission denied"), where without a limit it would prompt on the terminal. Use an ssh agent and a known_hosts entry, or `--git-timeout 0` to keep git on the terminal.
- `--help` (also `-h`): show the help text and exit 0; no repository is scanned or changed
- `--version`: print the package version from `package.json` and exit 0; it names the package version, not the commit of the checkout; no repository is scanned or changed, and the JSON output of the commands is unchanged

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

Text output escapes terminal control characters (C0 incl. TAB/LF/CR, DEL, C1, the Unicode line/paragraph separators and the bidi controls) in repository and directory names, paths, branch and ref names, action text and error messages, so an untrusted name or git message cannot move the cursor, start a new line or reorder the line; each value stays on one line as a visible `\xNN`/`\uNNNN` escape. Escaping does not quote field content: fields are separated by spaces and a repository name is never quoted, so a crafted name can still make its row read like another outcome. `--json` escapes the same classes, so none of these characters reaches the terminal raw in either form: JSON leaves DEL, the C1 controls, the line/paragraph separators and the bidi controls raw inside a string, and `git-batch` writes them as `\uNNNN` instead (the C0 controls are already escaped by JSON itself, and the real newlines of the pretty-printed layout stay as they are). These are ordinary JSON string escapes: `JSON.parse` gives back the values that were read, unchanged, and `--json` remains the form to parse, because it is the only form that quotes a name.

## Repositories git-batch scans

`git-batch` runs git inside every direct child folder that has a `.git`, including repositories you did not create. A repository's own config can name a program that git then starts. Every git process `git-batch` starts (all commands, one shared place in the code) is therefore prepared by the procedure below. git itself is started from the directory of the node binary with `-C <repository>` in front of everything else, so on Windows, which looks for `git.exe` in the child's working directory first, a `git.exe` planted in a scanned repository is not found. It was measured with git 2.54: every row and rule that says a program is stopped was checked against a repository that starts that program under plain git.

### Symbolic links below the root

`git-batch` never runs git through a symbolic link. A direct child of the scanned folder that is a symbolic link is never followed, under any flag or combination of flags: no `status`, no fetch, no checkout, no merge and no config listing happens on the other side of one.

What happens to each kind of link:

- a link that reaches a folder with a `.git` names a repository the caller handed over, so every command that lists repositories adds one row for it with outcome `skipped_symlink`, the name of the link and its path (see [Outcomes and exit codes](#outcomes-and-exit-codes)). `--only`, `--exclude` and `--include-hidden` apply to it as to a real child, and it sorts by name among the other rows
- a link that reaches a folder without a `.git`, a link that reaches a file, and a link that points at nothing are no repository on this level: they add neither a row nor an error. The same holds for a link whose target cannot be read (no permission), because `git-batch` cannot tell whether there is a repository

Why it is never followed: a link can leave the scanned folder, so its target can be a repository nobody listed on this level and nobody chose for this workspace, and it can name a repository that is already there under its own name, which the run would then act on twice. The row is what stops the other half of the problem: an input that was not acted on stays named instead of looking like an empty level.

What such a row takes no part in: it is not a repository the run read, so it is never the owner of a shared fetch and is never named by another row's `sharedWith`, it is never an actionable state under `--strict`, and a level whose only repository is such a link prints that row instead of `No git repositories found on this level.`.

A child that is a real folder whose `.git` entry is a symbolic link is the same case one level down: the link points at a git directory somewhere else, so the child gets a `skipped_symlink` row with its name and path, no git process is started for it, and the repository behind the link is left alone. The same holds for the scanned root itself under `--include-current`. A dangling `.git` link, whose target does not exist, is no repository and adds no row, as before. A folder that deliberately has a linked `.git` (for example `.git -> .bare` in the same folder) is skipped the same way. The limit of the rule is a `.git` file, not a link: a `.git` file with `gitdir: <path>` is followed wherever it points, both in a linked worktree and in a repository with a separate git directory. To keep a folder with a linked `.git` scanned, replace the link with such a file. A folder with a `.git` file is acted on as the repository it names. `sync` checks out and merges only in some of these layouts, see [Layouts `sync` checks out and merges](#layouts-sync-checks-out-and-merges); for every other call, a `core.worktree` in a repository's config and a `commondir` file inside a real `.git` directory can still point elsewhere, see [What stays open](#what-stays-open).

### Fixed overrides

Keys with a fixed name are overridden on the command line, which git reads after every config file, or through an option or the environment where a `-c` pair does not hold.

| Switched off | What it stops |
|---|---|
| `-c core.protectHFS=true`, `-c core.protectNTFS=true` | a commit writing into `.git` under another name that HFS+ or NTFS reads as `.git`; a repository's config can switch these checks of git off, and the [layout rule](#layouts-sync-checks-out-and-merges) relies on them |
| `-c core.fsmonitor=false` | a program named by `core.fsmonitor`, which git runs on every `status` |
| `-c core.hooksPath=<null device>` | the repository's hooks (`post-checkout`, `post-merge`, `reference-transaction`, ...) and any hooks directory its config points at |
| `-c hook.<name>.enabled=false`, one per hook | hooks defined in config (`hook.<name>.command` with `hook.<name>.event`), which ignore `core.hooksPath`; see the next section |
| `-c protocol.ext.allow=never` | the `ext::<command>` transport, which runs an arbitrary command as a "remote" |
| `-c safe.bareRepository=explicit` | a bare repository git finds by walking up from a folder that only looks like a repository (its config would otherwise be used); git older than 2.38 ignores this setting |
| `-c core.alternateRefsCommand=` | a program git runs during `fetch` when the repository has alternates |
| `-c core.askPass=` | a password-prompt program named by the repository (a `GIT_ASKPASS` set in your own environment still applies) |
| `--no-verify-signatures` on the merge of `sync` | `gpg.program`, which git starts when the merge verifies a signed commit. A repository can ask for that with `merge.verifySignatures` or with `--verify-signatures` in `branch.<name>.mergeOptions`; the second is read after the config, so a `-c merge.verifySignatures=false` does not stop it, the option does |
| `--no-stat` on the merge of `sync` | a fetch of a partial clone for the summary git prints after a merge. That fetch is a process of its own that reads the config again, after the merge has written its files. The option stops that one fetch only, see [Layouts `sync` checks out and merges](#layouts-sync-checks-out-and-merges) |
| the merge of `sync` gets `refs/remotes/origin/<target>^{commit}` | `gpg.program`, which git also starts when the ref it merges points at an annotated tag with a signature: git reads the tag for the merge message and checks its signature, and `--no-verify-signatures` does not cover that. The commit the ref peels to has no tag to read, and the fast-forward ends on the same commit. `actions` and the dry-run output name the ref as before; the reflog entry of the merge carries the `^{commit}` suffix |
| `-c fetch.recurseSubmodules=false`, `-c submodule.recurse=false` | git running inside a submodule during `fetch` and `checkout`; see "Submodules" below |
| `-c maintenance.auto=false` | the automatic maintenance git starts after a `fetch` and a `merge`, and with it a program named by `gc.recentObjectsHook` |
| `GIT_PROXY_COMMAND=` (empty) | a program named by `core.gitProxy` for `git://` remotes; git uses the first `core.gitProxy` it reads, so a later `-c` cannot replace it, and it reads the variable before the config, so this also covers a `core.gitProxy` you set in your own global or system file. A `GIT_PROXY_COMMAND` you set yourself is left alone. The other proxy keys of a repository are not covered, see [What stays open](#what-stays-open) |

The environment additions: `GIT_TERMINAL_PROMPT=0` (git itself never asks on the terminal), `GIT_NO_REPLACE_OBJECTS=1` (replace refs cannot swap objects), `GIT_OPTIONAL_LOCKS=0` (`status` does not write the index). Calls that cannot need the network (everything except `fetch`, `merge` and `checkout`) also get `GIT_NO_LAZY_FETCH=1` and an empty `GIT_ALLOW_PROTOCOL`, so they start no transport and ask no promisor remote for objects; `fetch`, `merge` and `checkout` keep both, because a partial clone may fetch a missing object while it checks out or merges. The `GIT_*` additions win over a value of the same name in the calling environment, except `GIT_PROXY_COMMAND`. Every call also sets `GIT_CEILING_DIRECTORIES` to the parent of the repository (its real path, in front of any inherited value), so git does not walk up past the repository to one that contains the scanned folder. A parent whose path contains the delimiter of that variable (`:` on POSIX, `;` on Windows) cannot be expressed in it and gets no added ceiling (see [What stays open](#what-stays-open)).

### Repository-selecting variables

Every git process `git-batch` starts, synchronous or asynchronous and the config listing included, is pointed at one repository by `-C` and receives an environment with these variables removed, whether they came from the calling environment or from a caller's env additions:

`GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE`, `GIT_PREFIX`, `GIT_SHALLOW_FILE`, `GIT_GRAFT_FILE`, `GIT_IMPLICIT_WORK_TREE`, `GIT_REF_STORAGE_FORMAT`, `GIT_REFERENCE_BACKEND`, `GIT_CONFIG`

Each of them chooses which repository, work tree, index, object store or ref store a git process operates on, or which config file it reads, so an inherited value would make the process act on a different repository than the row names. Every other variable keeps its effect, among them `GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_GLOBAL`, `GIT_ASKPASS` and `GIT_PROXY_COMMAND`, and `GIT_ALLOW_PROTOCOL` keeps the handling above: replaced with an empty value for calls that cannot need the network and kept for `fetch`, `merge` and `checkout`. `GIT_CEILING_DIRECTORIES` is not dropped: the parent of the repository is placed in front of an inherited value, as above.

### Hooks defined in config

A hook defined in config has a name the repository chooses, and git 2.54 has no single setting that switches all of them off: a hook is switched off by its name. `git-batch` therefore reads the names and decides per git process:

1. **Listing.** `git config --list -z --name-only --show-scope` prints every key git reads for the repository together with the scope it comes from (measured for the repository config, the worktree config, the global config and a file pulled in by `include.path`). The output is read as bytes. Every key of the section `hook` names a hook, whatever its last part is: the name is the text between the first and the last dot of the key, with its dots and its case as written, and a key without that part (`[hook]` or `[hook ""]` in a config file) is the hook without a name. Git versions read the two forms differently (measured): git 2.54.0 runs a hook defined in either form; git 2.56.1 runs one only for `[hook ""]` and defines none from a `[hook]` section (`git hook list` shows none). `git-batch` switches the empty name off on both versions, and on 2.56.1 a `[hook]` section leaves `sync` and `status --fetch` working with nothing run.
2. **Switching off.** Each name becomes one `-c hook.<name>.enabled=false` on the git process. This includes hooks from your own global config.
3. **Refusing.** `git-batch` starts no further git process in a repository, and reports an `error` outcome that says it is refusing to run git, when
   - the listing cannot be read (git fails or is killed, or the output is not the expected sequence of scope and key),
   - a hook name is not valid UTF-8, or contains `=` or a line break: such a name cannot be passed back to git unchanged, and a changed name would switch off nothing,
   - the repository's own config (repository or worktree scope, files they include counted in) has an `includeIf "onbranch:..."` key.

   Two more cases refuse some calls only: the calls that may use the network, see [Certificate settings of a repository](#certificate-settings-of-a-repository), and `checkout` and `merge`, see [Layouts `sync` checks out and merges](#layouts-sync-checks-out-and-merges).

   Other repositories of the same run are not affected. When the listing itself failed, the message carries what git wrote to its error output, or else how the process ended, cut to 200 characters; it never carries the listing (the names of every config key git read, your global ones included). A listing above 1 MiB is refused as too large to read.
4. **When the listing is taken.** Right before every `fetch`, `checkout` and `merge`, each time anew: these are the calls that can run a hook, move `HEAD` or change the config, and none of them uses a listing taken before an earlier one of them. The read-only calls (`status`, `rev-parse`, `rev-list`, `show-ref`, `symbolic-ref`, `config --get`, `check-ref-format`, `for-each-ref`) share one listing, which is dropped after each of the three calls above and at the start of a run.
5. **What a listing covers.** A listing describes the config as git reads it at that moment. A hook that enters the config after the listing was read is not switched off for the git process the listing was taken for, nor for the child processes that process starts: a `fetch` over several remotes starts one git process per remote, and each of them reads the config again. The next section is about who can change the config in that time.

Why `includeIf "onbranch:..."` is refused: a file included that way applies only while the named branch is checked out, so the hooks it defines are missing from a listing taken on another branch. Measured with git 2.54, the checkout that switches to the branch does not itself run the hooks of such a file, and the git process after it does. `git-batch` takes a new listing before that next process, which was measured to keep the hooks of an `onbranch` include in your own global config from running during `sync`. A repository that carries the key in its own config is refused instead, so that its hooks do not depend on the moment git reads the file. Conditional includes on `gitdir` and on remote URLs depend on where the repository is and what it fetches from, not on the branch, and are not refused.

The listing needs `git config --show-scope`, which Git 2.26 introduced (per its release notes). A git that does not know the option cannot produce the listing, and `git-batch` then refuses every repository, with git's own error in the message. That was checked with a stand-in git that rejects the option the way git rejects an unknown one, not with a real git older than 2.26.

`sync` needs a newer git than the listing does: its branch switch passes `--end-of-options` to `git checkout`, which git accepts there from 2.43.1 on (per its release notes). Measured on Git 2.39.5: a repository that needs a branch switch gets an `error` outcome (`pathspec '--end-of-options' did not match any file(s) known to git` when the target branch exists locally, `'--track' cannot be used with updating paths` when it does not), and a repository already on its target branch syncs. On Git 2.54.0 and 2.56.1 the switch works. `git-batch` does not work around the older behaviour.

### Certificate settings of a repository

A repository's config can switch off the check of the server certificate, or point it at another CA, for its own `https` remotes. `git-batch` reads this from the same listing (step 1 above) and refuses to run `fetch`, `checkout` or `merge`, the calls that may use the network, in a repository whose own config (repository or worktree scope, files they include counted in) has one of these keys, as `http.<setting>` or `http.<url>.<setting>`:

`sslVerify`, `sslCAInfo`, `sslCAPath`, `sslBackend`, `schannelCheckRevoke`, `schannelUseSSLCAInfo`, `pinnedPubkey`, `sslVersion`, `sslCipherList`

The value does not matter (`sslVerify=true` is refused too), nor does the kind of the remote. A `-c` override is not used instead because it does not hold: a key with a URL wins over a `-c` pair with the generic name (measured for `http.sslVerify`), and a CA path has no neutral value.

The row is an `error` that names the setting by its last part only, never the whole key, whose URL part can hold credentials:

```
<repo>: refusing to run git, its own config changes how the server certificate of a fetch is checked (http setting "sslcainfo"); move it to your global git config, for one folder with includeIf "gitdir:<folder>/"
```

- `fetch`, `sync` and `status --fetch` report the repository this way; `status`, `branches` and `dirty` without a fetch work on it as before. A `--dry-run` of `fetch` or `sync` runs none of the three calls, so it does not show the refusal.
- Linked worktrees of one repository share one fetch, run in one of them: a refused fetch is an `error` for each of them. A setting in the worktree config of another one (`extensions.worktreeConfig`) does not apply to that shared fetch, so `fetch` and `status --fetch` report that worktree as usual; `sync` refuses its `checkout` and `merge`.
- The same keys in your system or global config, on the command line or in the environment (`GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS`, `GIT_SSL_*`) are yours and keep their effect.
- A repository whose server needs its own CA therefore fails until you move the setting. Put it in your global config, limited to one folder with `includeIf`, and remove it from the repository's config:

```ini
# ~/.gitconfig
[includeIf "gitdir:~/work/company/"]
	path = ~/.gitconfig-company

# ~/.gitconfig-company
[http]
	sslCAInfo = /etc/ssl/company-ca.pem
```

The listing covers the config as it is before the call; for the cases where the call itself or another process changes it, see "What stays open".

Proxy settings, proxy TLS settings (`http.proxySSL*`), client certificate settings (`http.sslCert`, `http.sslKey` and the keys that go with them) and every other `http.*` key of a repository are not refused and stay in effect, see "What stays open".

### Layouts `sync` checks out and merges

A `checkout` or `merge` writes the files of a commit, and git reads its config again afterwards: in later calls, and in the `fetch` a partial clone starts for a missing object while the files are written. When the commit can change a file the config is read from, settings that arrived with the commit apply, certificate settings included, and no listing has seen them. Measured with git 2.54 in a partial clone: through an `include.path` on a tracked file, `merge` (also with `--no-stat`) and `checkout` reached a server with an untrusted certificate when git had to fetch a `.gitattributes` on the way, and `merge` did the same with a `.git` file that names a folder of the worktree, where the commit replaced the config itself. Lazy fetching stays on for these calls, because turning it off would break `checkout` and `merge` in partial clones.

`git-batch` therefore runs `checkout` and `merge` only in a repository with one of these layouts, for full and partial clones alike:

| Layout | Git directory | Common directory |
|---|---|---|
| normal clone | `.git`, a folder | the same folder |
| linked worktree, beside the clone, inside it or inside another repository | `<common directory>/worktrees/<name>`, named by the `.git` file; its `gitdir` file names that `.git` file back | a folder named `.git` (also a bare repository of that name), or the git directory of a submodule |
| submodule, also one of a linked worktree | below `.git/modules/` (or `.git/worktrees/<name>/modules/`), named by the `.git` file | the same folder |

In each of them:

- no part of the path written in the `.git` file or in a `commondir` file is a symbolic link, and the `commondir` file is none either (the path to the scanned folder itself may pass through a link),
- neither path goes back up with `..` after a folder name (`..` at the start is fine, and git writes it only there),
- a `.git` file leads to no git directory and no common directory inside the work tree,
- the work tree git uses is the scanned folder,
- `config` is a regular file, and `config.worktree` is a regular file or absent (in a linked worktree: the `config` of the common directory and the worktree's own `config.worktree`),
- the repository's own config (repository or worktree scope, files they include counted in) has no `include.path` and no `includeIf "<condition>"` path.

git refuses to write a path with a `.git` component from a commit, in any case of the letters and, with the two `core.protect*` overrides, under the other names HFS+ and NTFS read as `.git`, so no commit can carry a file in the place of one of these config files. An include counts whatever it names, also a file that does not exist or lies outside the repository, and an `includeIf` counts also when its condition does not hold. Includes in your global or system config do not count.

Everything else is refused. The row is an `error` that reads `<repo>: refusing to run git, checkout and merge need a git directory and config that no commit can change, and <reason>; <way out>`, without key names or values of the repository:

| The message says | What you can do |
|---|---|
| `its .git file reaches the git directory through a symbolic link`, or the same for `its commondir file` and the common directory | write the real path into that file |
| `its .git file goes back up with .. after a folder name`, or the same for `its commondir file` | write the real path into that file |
| `its .git file leads to a git directory or common directory inside its work tree` | move the git directory out of the work tree |
| `its .git is a symbolic link` (the listing of the repositories already skips such a child) | put the git directory itself in its place |
| `git uses another work tree than the scanned folder` | remove the setting that names the other work tree (`core.worktree`) |
| `its .git folder has a commondir file that names another folder` | remove that file |
| `its git directory does not lie in the worktrees folder of its common directory` | add the worktree again with `git worktree add` |
| `its common directory is neither a .git folder nor the git directory of a submodule` (a worktree of a bare repository) | add the worktree from a clone with a `.git` folder |
| `its git directory does not name its .git file back` (a worktree that was moved or copied without git) | run `git worktree repair` in it |
| `its git directory is neither its .git folder nor below a .git/modules folder` (`--separate-git-dir`) | move the git directory back to `.git`, in place of the `.git` file |
| `its config is a symbolic link or not a regular file` | replace it with a regular file |
| `its config.worktree is a symbolic link or not a regular file` | replace it with a regular file, or remove it |
| `its own config includes a file` | remove the include, or move it to your global git config, for one folder with `includeIf "gitdir:<folder>/"` |
| `git reads another git directory than its .git and commondir files name` | check those two files |

To keep such a layout as it is, leave the repository to your own `git` for the update.

- `sync` reports such a repository this way every time it would check it out or merge it, so on every run, also when there is nothing new to merge. A repository `sync` skips (local changes without `--include-dirty`, no protected branch on the remote) keeps its skip outcome, and `--dry-run` does not show the refusal.
- `fetch`, `status`, `dirty` and `branches` work on it as before.
- An include you move to your global config should name a file outside the scanned repositories: your own config is not checked.

### Order of a sync

A repository's config can read a file that lies inside another repository of the same workspace: through `include.path`, or because its `.git/config` is a symbolic link to a tracked file there. A merge of that other repository then changes what the first one's config says. Measured with git 2.54 on two such repositories, the reader with several remotes: when the other repository's merge ran while the reader's `fetch --all` was still starting its per-remote processes, a hook that the merge added to the file ran in those processes, although the fetch had been listed right before it started.

`sync` therefore keeps the two kinds of work apart. It finishes every fetch of the run first, child processes included, and only then checks out and merges, one repository at a time, each call with a listing of its own. No checkout or merge of `git-batch`, the calls that write worktree files, runs while a `fetch`, `checkout` or `merge` of another repository is running. With that order the hook of the two repositories above did not run during `sync` (both the `include.path` and the symbolic-link form, and a plain `git fetch` afterwards still ran it). `fetch` and `status --fetch` write no worktree file at all. A fetch that is stopped at the time limit counts as ended once its process group has been killed; a process git started that left the group is not waited for and is not stopped.

`sync` does not check out or merge a repository like that reader (see [Layouts `sync` checks out and merges](#layouts-sync-checks-out-and-merges)), but it still fetches it, so the order matters.

This covers what `git-batch` itself does. It does not cover another process that changes a config or a file a config reads while `git-batch` runs; see "What stays open".

### Submodules

`git-batch` does not recurse into submodules. A submodule has its own config, which the listing of the scanned repository does not cover, and plain git runs inside it during a recursing `fetch` (also by default, when a fetched commit moves the submodule pointer) and a recursing `checkout`. With the two overrides above, `fetch`, `status --fetch` and `sync` do not fetch submodules and `sync` does not update their checkouts, whatever `fetch.recurseSubmodules`, `submodule.recurse` or `submodule.<name>.fetchRecurseSubmodules` say. After a `sync` that moved a submodule pointer, run `git submodule update` yourself.

Git still starts a process inside a submodule to tell whether the submodule is modified: measured for `git status` of the scanned repository, which runs `git status` inside the submodule, under the submodule's config. That process gets the fixed overrides of its parent (measured for `core.fsmonitor` in the submodule's config, which plain git runs and `git-batch` does not). The hooks a submodule's config defines are not in the listing; a plain `git status` of the scanned repository was measured not to run them (`post-checkout` and `reference-transaction`).

### Consequences

- The hooks directory is switched off for every git process, and a hook defined in config is switched off for every git process whose listing contains it, hooks you configured globally included. In the cases measured for this section no hook ran during `sync`, `fetch` and `status --fetch`; a hook that enters the config after a listing was read is the case that stays open (last entry of "What stays open"). If you rely on a `post-checkout` or `post-merge` hook (or a hook manager that installs one) to keep a repository usable after an update, run it yourself after `git-batch sync`.
- `sync` checks out and merges one repository at a time, after every fetch of the run has ended (see "Order of a sync"). The fetches still run in parallel.
- `sync` no longer verifies signatures, even if a repository asks for it.
- Submodules are neither fetched nor updated.
- `git-batch` does not trigger git's automatic maintenance (`gc --auto` and the like).
- A repository with an `includeIf "onbranch:..."` key in its own config, or with a hook name `git-batch` cannot pass back to git, gets an `error` outcome from every command that runs git in it.
- A repository with a certificate setting in its own config, a company CA included, gets an `error` outcome from `fetch`, `sync` and `status --fetch` until the setting is moved to your global config (see [Certificate settings of a repository](#certificate-settings-of-a-repository)).
- A repository without one of the accepted layouts, a separate git directory or a config with an include among them, gets an `error` outcome from every `sync` that would check it out or merge it (see [Layouts `sync` checks out and merges](#layouts-sync-checks-out-and-merges)).
- `git-batch` starts one extra `git config` process before every `fetch`, `checkout` and `merge`, and one before the first read-only call of a run and the first one after each of those three. Before every `checkout` and `merge`, three `git rev-parse` processes, and at most one more `git config` listing for them, answer where git finds the work tree, the git directory and the common directory.
- Replace refs are ignored (`GIT_NO_REPLACE_OBJECTS=1`), so `headSha`, `targetSha` and the ahead/behind counts follow the real objects, which can differ from `git log` in a repository that uses `git replace` or grafts.
- A repository that needs `core.fsmonitor` for speed is scanned without it.
- A symbolic link below the scanned folder is never followed, and neither is a `.git` symlink inside a child or in the scanned root under `--include-current` (see [Symbolic links below the root](#symbolic-links-below-the-root)); a `.git` file is followed wherever it points, and `sync` checks out and merges only in the accepted layouts.
- The repository-selecting variables listed under [Repository-selecting variables](#repository-selecting-variables) never reach a git process, so an inherited `GIT_DIR` or `GIT_CONFIG` cannot move a call to another repository or hide a repository's hooks from the listing.
- There is no switch to turn the hardening off.
- The command set and the output formats are unchanged.

### What stays open

A repository whose config sets one of these can still make git start a program, or (the network keys) change where and how its traffic is sent, when `git-batch` reads, fetches, checks out or merges it:

- `core.sshCommand`, `credential.helper` and `remote.<name>.uploadpack`: not overridden, because repositories legitimately use them.
- The network keys of a repository: `remote.<name>.proxy`, `http.proxy` and `http.<url>.proxy`, the keys for signing in to a proxy (`remote.<name>.proxyAuthMethod`, `http.proxyAuthMethod`, a `user:password` in a proxy URL), the proxy TLS keys (`http.proxySSL*`), the client certificate keys (`http.sslCert`, `http.sslKey` and the keys that go with them), and every other `http.*` key that is not in [Certificate settings of a repository](#certificate-settings-of-a-repository). None of them is overridden. So whoever writes the repository's config can choose the proxy a call goes through, and which client certificate file is offered to a server. No certificate protects a remote whose URL is plain `http`: assume that everything `git-batch` sends for such a repository through a proxy it names, your credentials for the remote included, can be read there. This holds for every call that may use the network (`fetch`, `status --fetch`, the fetch phase of `sync`, and the `merge` and `checkout` of a partial clone). Do not rely on your own proxy settings to prevent it. `core.gitProxy` is the exception: the empty `GIT_PROXY_COMMAND` above covers it in every config file, your own global or system file included (measured with git 2.54), so a `git://` remote is left with no proxy at all unless you set `GIT_PROXY_COMMAND` yourself.
- Filter drivers named in gitattributes (`filter.<name>.clean`, `smudge`, `process`): not overridden, same reason.
- Merge drivers named in gitattributes (`merge.<name>.driver`): measured to start when `sync --include-dirty` merges into a tree with local changes, the repository turns on `merge.autoStash` (or puts `--autostash` into `branch.<name>.mergeOptions`), and a locally changed file also changed upstream. With autostash the merge also starts `git stash apply` as a child, and that child reads the config again, so a hook the merge itself brought into a file the config reads is not in the listing of the merge and runs there (measured with `post-index-change` and `reference-transaction`; nothing ran without autostash, without `--include-dirty`, or on a clean tree). `sync` does not merge a repository whose own config includes a file or can be written by a commit; an include in your global or system config that names a tracked file of a scanned repository is not checked. Autostash is not overridden: switching autostash off would change what `--include-dirty` does for everyone who uses it.
- Remote helpers reached through an alias: a remote URL of the form `<name>::<address>`, or `remote.<name>.vcs`, makes git start `git remote-<name>`, and when no such program is installed git falls back to `alias.remote-<name>`, which the repository's config can set to a shell command. Measured to run under a plain `git fetch`. Not overridden: the closure is a transport allow-list, which would also stop remote helpers you installed on purpose. You can set one yourself: with `GIT_ALLOW_PROTOCOL=file:git:http:https:ssh` in the environment, which `git-batch` keeps for `fetch`, `merge` and `checkout`, the alias was measured not to run.
- `include.path` and `includeIf` on `gitdir` or remote URLs: an included file cannot undo the fixed overrides (measured for `core.fsmonitor` and `core.hooksPath`), and the hooks it defines are in the listing, but it can set any of the keys in this list. `sync` does not check out or merge a repository with such an include; `fetch` and the read-only calls run with it.
- A config that changes between the moment a listing is read and the end of the git process the listing was taken for. For a `fetch` from one remote that is the time from the listing to the moment the git process has read its config; for a `fetch` over several remotes it lasts until the last per-remote process has started, because each of them reads the config again. A `checkout` or `merge` in a partial clone can start a `fetch` for missing objects, which reads the config again too, so for those two it lasts until the last such `fetch` has started. The layout of a repository is checked in that same time, right before each `checkout` and `merge`. `git-batch` itself starts no checkout or merge of another repository in that time (see "Order of a sync"), and those are its only calls that write worktree files. The exception is the autostash case above, with an include of your own. Any other process can: an editor, a script, plain git, or a second `git-batch` run on the same workspace. A hook that such a change adds to the config, or to a file the config reads, is not in the listing and runs; a certificate setting it adds is not refused. Measured for the several-remotes form (the interleaving described under "Order of a sync"); the single-remote form was not measured. A large config file takes git longer to read (measured as read time only), which lengthens the window for the repository that carries it.
- A `core.worktree` in a repository's config, or a `commondir` file inside a real `.git` directory, can still point `fetch` and the read-only calls at a work tree or a git directory other than the one the row names: both are read from inside the repository itself, after the checks above have passed, and only `checkout` and `merge` are checked for the [layout](#layouts-sync-checks-out-and-merges).
- The layout check reads the `.git` and `commondir` files, `config` and `config.worktree`. A symbolic link elsewhere in a git directory (`objects`, `refs`, `info`, the old `remotes` folder) is followed, also one that leads to files a commit can change. Through a linked `remotes` folder a merged commit can change the URL of a remote that has no section in the config, so the next `fetch` goes there.
- A parent path containing the delimiter of `GIT_CEILING_DIRECTORIES` (`:` on POSIX, `;` on Windows) cannot be expressed in that variable, so such a repository gets no added ceiling and git may walk up past it to a repository that contains the scanned folder.
- The `.git` link check runs once, when the repositories are listed. Another process that replaces a `.git` by a symbolic link during the run is not covered: the git process started afterwards follows the link as git does.

Measured as not started by the commands `git-batch` runs: `diff.external`, the pager (`core.pager`, `pager.<command>`), `core.editor`, and aliases named like `fetch`, `status`, `merge` or `checkout`.

Both lists name what was measured; they are not a proof that no other config key names a program. Only scan workspaces whose repositories you cloned yourself or otherwise trust; do not point `git-batch` at a folder of repositories from an untrusted source.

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
- a symbolic link that names a repository appears as its own `skipped_symlink` row and never moves the exit code, so a non-zero code always says something was read and found wrong
- no interactive prompts are required
- output order is stable because repositories are sorted by name

Recommended interpretation:

- `status --json --strict`: fail if any repository is dirty or its `--fetch` failed
- `dirty --json --strict`: fail if any repository has local changes
- `sync --json --strict`: fail if any repository is skipped or errors
- `branches --json --strict`: fail if any repository has no detected target branch

An `error` row from `sync` or `fetch` lists in `actions` the git commands that completed before the failure (the failed command itself is not among them), so a consumer can tell a repository that broke on its first command from one that broke on its merge after a successful fetch and checkout. The JSON `exitCode` always equals the exit code of the process.

With `--strict`, an empty result set stays exit code `0`. This keeps filtered runs such as `--only` stable for automation.

### Outcomes and exit codes

Each entry in `results` has an `outcome`:

| `outcome` | Commands | Meaning |
| --- | --- | --- |
| `ok` | all | succeeded |
| `error` | `sync`, `status`, `fetch`, `branches`, `dirty` | a Git command failed or the repository could not be read; the message is in `error`. `reason` is `timeout` when a git call was stopped at `--git-timeout`. A git call that printed more than 64 MiB (1 MiB for the config listing, see above) fails with a message that says so, whether it ran through the synchronous or the asynchronous runner (each stream is capped separately, in bytes). The `sync` and `fetch` rows also keep what they had collected: the `actions` that completed and, for `sync`, the fields read before the failure. On an error row `actions` are the commands that succeeded before the failure, never the one that failed or was stopped, and `currentBranch` is the branch the checkout is really on, so a repository whose switch to the target succeeded and whose merge failed reports the target branch; when the checkout ran, `previousBranch` names the branch (or, for a detached HEAD, the commit SHA) it switched from (left out when that branch had no commit), and `git-batch` does not switch back by itself (see `sync` above) |
| `fetch_failed` | `status --fetch` | the fetch failed; the other fields come from local refs. `reason` is `timeout` when the fetch was stopped at `--git-timeout`, and absent for any other failure. Under `--strict` such a row exits 1, without `--strict` it does not change the exit code |
| `skipped_dirty` | `sync` | not safely switchable, nothing run: `reason` is `worktree_dirty` for local changes, or `detached_head` for a detached HEAD whose commit no local branch contains (then `headSha` names that commit and text output adds `head_sha=`) |
| `skipped_no_protected_branch` | `sync` | no target branch on `origin`; `reason` is `no_remote_protected_branch_detected` |
| `skipped_symlink` | `list`, `status`, `branches`, `dirty`, `fetch`, `sync` | a direct child of the root is a symbolic link that reaches a repository, or a child (or the root under `--include-current`) whose `.git` entry is a symbolic link (see [Symbolic links below the root](#symbolic-links-below-the-root)). The row is `{repo, path, outcome}` only: `path` is the link itself, or the child's path when its `.git` entry is the link, the target is never read, and no other field exists. Text output prints it as `<name>: outcome=skipped_symlink path=<path>` for every command. It never changes the exit code, with or without `--strict` |

Any `error` outcome exits 1, with or without `--strict`. With `--strict`, `sync` also exits 1 on any skipped repository, `status` on any dirty repository or any failed `--fetch` (`fetch_failed`), `dirty` on any listed repository, and `branches` on any repository without a detected target branch. Without `--strict`, `fetch_failed` does not change the exit code. Neither rule counts a `skipped_symlink` row: `sync` does not treat it as a skipped repository, `dirty` does not treat it as a listed repository, and `branches` does not read a target branch from it. `repoCount` in `--json` counts every repository discovery returned, a `skipped_symlink` row included, so for `list`, `status`, `branches`, `fetch` and `sync` it equals the number of rows in `results`; `dirty` leaves clean repositories out of `results` and `repoCount` still counts them.

A `detached_head` skip names the commit it left in place. That commit exists only in that checkout until a ref points at it, so to keep it, create a branch there before the next sync: `git -C <repo> switch -c keep/<name> <head_sha>`.

## Open source files

This repository includes the usual project governance files: `LICENSE`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`.

## Roadmap

Not yet implemented; no scheduled milestone:

- support for a workspace config file such as `.git-batch.json`
- an optional confirmation prompt before batch `sync` without `--dry-run`
