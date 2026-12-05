# git-batch-cli

CLI for running safe batch operations across all Git repositories directly below a folder.

Part of [`agent-dx`](https://github.com/LanNguyenSi/agent-dx). Source: `packages/git-batch-cli`.

## Overview

`git-batch` scans the current level (or a custom root folder) for direct child folders that contain `.git`, checks each repository's local state, and runs safe batch operations across all of them: status reporting, fetching, and fast-forward-only syncing. It skips dirty repositories by default and never force-pushes or rewrites history, which makes it a fit for a shared multi-repo workspace where several checkouts sit side by side.

## Key features

- `sync`: fetch, detect the protected branch, and fast-forward (`git merge --ff-only`) across every repository in parallel, skipping dirty ones
- `status`: branch, upstream, ahead/behind distance, and change counters, with `--fetch` for a live refresh; also a fleet snapshot (`--fetch --json`: HEAD and `origin/<default>` SHAs, ahead/behind of the default branch, dirty state, linked-worktree grouping) in one call
- `--json` and `--strict` on every command, for safe use from agents and CI (deterministic ordering, no prompts)
- text output escapes terminal control characters in names, paths, branch and error text, so a value cannot move the cursor, start a new line or reorder the line; escaping does not quote names, so a crafted name can still make its row read like another outcome; only `--json` carries raw values
- `--only` / `--exclude` repository filters (substring or regex)

## Install / quick start

Requires Node.js 20 or later and Git 2.24 or later (the sync checkout commands pass `--end-of-options` so a remote-provided branch name can never be parsed as an option). Not published to npm; link it from a local checkout:

```bash
cd packages/git-batch-cli
npm install
npm link
```

After that, the `git-batch` command is available in your shell.

## Usage

```bash
git-batch sync ~/git
git-batch status ~/git --fetch --json
```

Without a command, `git-batch` runs `sync`.

## Repositories git-batch scans

Every git process `git-batch` starts runs with the programs a repository's config can name switched off, as far as that was measured (git 2.54): `core.fsmonitor`, `core.hooksPath`, the `ext::` transport, bare repositories found by walking up, `core.alternateRefsCommand`, `core.askPass`, `core.gitProxy`, signature verification during the `sync` merge (so `gpg.program` is not started), automatic maintenance (so `gc.recentObjectsHook` is not started) and recursion into submodules. Hooks defined in config (`hook.<name>.*`) are listed right before every `fetch`, `checkout` and `merge` and switched off by name; a repository whose hook names cannot be passed back to git unchanged, or whose own config has an `includeIf "onbranch:..."` key, is refused with an `error` outcome. Consequently hooks do not run during `sync` and `fetch`, `sync` does not verify signatures, submodules are neither fetched nor updated, and replace refs are ignored. Not switched off: `core.sshCommand`, `credential.helper`, `remote.<name>.uploadpack`, filter and merge drivers named in gitattributes, remote helpers reached through `alias.remote-<name>`, and `include.path`, so scan only workspaces whose repositories you trust. The procedure, what each rule was measured against and what stays open are in the [command reference](./docs/commands.md#repositories-git-batch-scans).

## Documentation

- [Command reference](./docs/commands.md): every subcommand, option, repository filter, branch-detection order, output model, agent/CI usage, and the open roadmap

## Development

```bash
npm test
```

Built and tested as part of the agent-dx monorepo CI matrix in [`.github/workflows/ci.yml`](https://github.com/LanNguyenSi/agent-dx/blob/master/.github/workflows/ci.yml).

## License

MIT. See [LICENSE](./LICENSE).
