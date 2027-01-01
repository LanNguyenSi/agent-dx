# git-batch-cli

CLI for running safe batch operations across all Git repositories directly below a folder.

Part of [`agent-dx`](https://github.com/LanNguyenSi/agent-dx). Source: `packages/git-batch-cli`.

## Overview

`git-batch` scans the current level (or a custom root folder) for direct child folders that contain `.git`, checks each repository's local state, and runs safe batch operations across all of them: status reporting, fetching, and fast-forward-only syncing. It skips dirty repositories by default and never force-pushes or rewrites history, which makes it a fit for a shared multi-repo workspace where several checkouts sit side by side.

## Key features

- `sync`: fetch, detect the protected branch, and fast-forward (`git merge --ff-only`) across every repository, skipping dirty ones and a detached HEAD whose commit no local branch contains (the commit is named in the result); the fetches run in parallel, the checkouts and merges follow one repository at a time
- every network fetch and every local git call has a time limit (`--git-timeout`, 120 seconds by default, `0` = off; the time local git calls take does not count against a running fetch): a remote that never answers ends that repository with `reason: "timeout"` and every process git started for it that stayed in its process group is stopped, and the other repositories go on; a limited fetch has no terminal, so ssh cannot prompt (use an ssh agent and known_hosts, or `--git-timeout 0`); a repository whose local git call does not come back (a config that is a FIFO, for example) ends the same way, but a git stuck in uninterruptible I/O (a dead network mount) cannot be ended
- `status`: branch, upstream, ahead/behind distance, and change counters, with `--fetch` for a live refresh; also a fleet snapshot (`--fetch --json`: HEAD and `origin/<default>` SHAs, ahead/behind of the default branch, dirty state, linked-worktree grouping) in one call
- `--json` and `--strict` on every command, for safe use from agents and CI (deterministic ordering, no prompts)
- text output escapes terminal control characters in names, paths, branch and error text, so a value cannot move the cursor, start a new line or reorder the line; escaping does not quote names, so a crafted name can still make its row read like another outcome. `--json` escapes the same characters too (DEL, the C1 controls, the Unicode line/paragraph separators and the bidi controls as `\uNNNN`; the C0 controls are escaped by JSON itself), so none of these characters reaches the terminal raw in either form; it stays the form to parse because it is the only one that quotes a name, and the escapes are ordinary JSON string escapes, so the values you parse are the values that were read
- `--only` / `--exclude` repository filters (substring or regex)
- a symbolic link below the scanned folder is never followed, and neither is a `.git` symlink inside a child or in the scanned root under `--include-current`: a link that names a repository is listed as its own `skipped_symlink` row (name and path of the link, no change to the exit code, with or without `--strict`), and a link to a plain folder, to a file or to nothing adds neither a row nor an error; a `.git` file with `gitdir: <path>`, as in a linked worktree, is followed wherever it points
- `sync` checks out and merges only where no commit can change the git directory or the config: a normal clone, a linked worktree and a submodule (see [Repositories git-batch scans](#repositories-git-batch-scans))
- repository-selecting variables inherited from the environment (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_NAMESPACE`, `GIT_PREFIX`, `GIT_SHALLOW_FILE`, `GIT_GRAFT_FILE`, `GIT_IMPLICIT_WORK_TREE`, `GIT_REF_STORAGE_FORMAT`, `GIT_REFERENCE_BACKEND`, `GIT_CONFIG`) never reach a git process, so an inherited value cannot move a call away from the repository it lists; every other variable, including `GIT_CONFIG_COUNT`, `GIT_CONFIG_GLOBAL`, `GIT_ASKPASS` and `GIT_PROXY_COMMAND`, keeps its effect
- `--root <path>` and a positional root may both be given only when they resolve to the same path; two different paths are a usage error that names both and changes nothing

## Install / quick start

Windows is not supported. Requires Node.js 22 or later and Git 2.43.1 or later. Two things set the git version. `sync` passes `--end-of-options` to `git checkout`, so a remote-provided branch name can never be parsed as an option, and `git checkout` accepts that from Git 2.43.1 on (per its release notes). Measured: on Git 2.39.5 every repository that needs a branch switch ends with an `error` outcome, while a repository already on its target branch syncs; on Git 2.54.0 and 2.56.1 the switch works. Every command except `list` reads `git config --list --show-scope` to find the hooks a repository's config defines, and Git 2.26 is the release that introduced `--show-scope`; a git that rejects the option leaves every repository with an `error` outcome (checked with a stand-in git, not with a real git older than 2.26). Not published to npm; link it from a local checkout:

```bash
cd packages/git-batch-cli
npm ci
npm link
```

After that, the `git-batch` command is available in your shell.

## Usage

```bash
git-batch sync ~/git
git-batch status ~/git --fetch --json
```

Without a command, `git-batch` runs `sync`. The root can be given as a positional argument or as `--root <path>`, but not as two different paths: when both are present they are resolved (`~`, a path relative to the current folder; a symbolic link is not resolved, so it counts as another path) and must be the same, otherwise `git-batch` exits with a usage error naming both values and scans nothing.

## Repositories git-batch scans

A direct child that is a symbolic link is never followed: no git process runs on the other side of one, whatever the flags. A link that reaches a folder with a `.git` is still input that was handed over, so every listing command shows it as one row with `outcome=skipped_symlink`, the name of the link and its path, and the path of the link only, never the target; `--only`, `--exclude` and `--include-hidden` treat it like any other child. A link that reaches a folder without a `.git`, a file, or nothing is no repository on that level and produces neither a row nor an error. Such a row never changes the exit code (with or without `--strict`) and is never the repository a sibling's shared fetch waits for. The same holds for a child whose `.git` entry is a symbolic link, and for the scanned root itself under `--include-current`; a dangling `.git` link adds no row. A folder whose `.git` is a symbolic link, even one pointing at a `.bare` directory in the same folder, is skipped the same way. The limit of the rule is a `.git` file, not a link: a `.git` file with `gitdir: <path>` is followed wherever it points, both in a linked worktree and in a repository with a separate git directory. To keep a folder with a linked `.git` scanned, replace the link with such a file. For every call but `checkout` and `merge`, a `core.worktree` in a repository's config and a `commondir` file inside a real `.git` directory can still point elsewhere. Every git process also gets an environment without the repository-selecting variables listed in Key features above, so an inherited `GIT_DIR`, `GIT_WORK_TREE` or `GIT_CONFIG` cannot move a call to another repository or hide a repository's hooks from the listing.

Every git process `git-batch` starts runs with the programs a repository's config can name switched off, as far as that was measured (git 2.54); git's `core.protectHFS` and `core.protectNTFS` checks are kept on; switched off are `core.fsmonitor`, `core.hooksPath`, the `ext::` transport, bare repositories found by walking up, `core.alternateRefsCommand`, `core.askPass`, `core.gitProxy`, `gpg.program` during the `sync` merge (signature checks a repository asks for are switched off, and the merge is given the commit behind the target ref, so a signed tag the ref points at is not read), automatic maintenance (so `gc.recentObjectsHook` is not started) and recursion into submodules. git is started from the directory of the node binary with `-C <repository>`, so no `git.exe` inside a scanned repository is looked up on Windows. Hooks defined in config (`hook.<name>.*`) are listed right before every `fetch`, `checkout` and `merge` and switched off by name, and `sync` checks out and merges only after every fetch of the run has ended, one repository at a time, so no merge of `git-batch` changes a file that another repository's config reads while that repository is still being fetched. A repository whose hook names cannot be passed back to git unchanged, or whose own config has an `includeIf "onbranch:..."` key, is refused with an `error` outcome. A repository whose own config changes how the server certificate is checked (`http.sslVerify`, `http.sslCAInfo`, `http.sslCAPath`, `http.sslBackend`, `http.schannelCheckRevoke`, `http.schannelUseSSLCAInfo`, `http.pinnedPubkey`, `http.sslVersion`, `http.sslCipherList`, also with a URL) gets an `error` outcome from `fetch`, `sync` and `status --fetch`; `status`, `branches` and `dirty` keep working. So a repository that needs its own CA fails until you move that setting to your global git config, for one folder with `includeIf "gitdir:<folder>/"`. `sync` checks out and merges only in one of three layouts, for full and partial clones alike: a normal clone (`.git` is a folder); a linked worktree whose `.git` file and `gitdir` back pointer name each other and whose common directory is a folder named `.git` or the git directory of a submodule; and a submodule, whose git directory lies below `.git/modules/` (or `.git/worktrees/<name>/modules/`). In each of them no part of the path in the `.git` or `commondir` file is a symbolic link, neither path goes back up with `..` after a folder name, a `.git` file leads to nothing inside the work tree, the work tree is the scanned folder, `config` is a regular file, `config.worktree` is one or absent, and the repository's own config includes no file (includes in your global or system config do not count). Every other repository, among them one with a separate git directory and a worktree of a bare repository not named `.git`, gets an `error` outcome with the reason from every `sync` that would check it out or merge it, also with nothing new to merge, because git could read settings that arrived with the new commit; `fetch`, `status`, `branches` and `dirty` keep working. The [command reference](./docs/commands.md#layouts-sync-checks-out-and-merges) lists each reason with what you can do. Consequently the hooks directory is off, and a config-defined hook is off for every git process whose listing contains it: in the measured cases no hook ran during `sync` and `fetch`, and what stays open is a config that changes after a listing was taken: by something other than `git-batch`, or through an include in your own config that names a file the checkout or merge of `sync` writes, before a process it starts reads the config again (autostash under `sync --include-dirty`). `sync` does not verify signatures, submodules are neither fetched nor updated, and replace refs are ignored. Not switched off: `core.sshCommand`, `credential.helper`, `remote.<name>.uploadpack`, the other network keys of a repository (its proxy keys such as `http.proxy`, its proxy TLS keys `http.proxySSL*` and its client certificate keys such as `http.sslCert`, so a fetch can go through a proxy the repository names, and what is sent for a plain `http` remote can be read there, your credentials included), filter and merge drivers named in gitattributes, remote helpers reached through `alias.remote-<name>`, and `include.path`, so scan only workspaces whose repositories you trust. The procedure, what each rule was measured against and what stays open are in the [command reference](./docs/commands.md#repositories-git-batch-scans). Git's `core.protectHFS` and `core.protectNTFS` checks are kept on, also when a repository's config switches them off.

## Documentation

- [Command reference](./docs/commands.md): every subcommand, option, repository filter, branch-detection order, output model, agent/CI usage, and the open roadmap

## Development

```bash
npm test
```

Built and tested as part of the agent-dx monorepo CI matrix in [`.github/workflows/ci.yml`](https://github.com/LanNguyenSi/agent-dx/blob/master/.github/workflows/ci.yml).

## License

MIT. See [LICENSE](./LICENSE).
