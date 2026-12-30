# friction-log

Capture, query, and infer agent-workflow frictions. SQLite-backed, sink-pluggable, zero-config default.

> Most agent tooling helps a model *write* the code. `friction-log` keeps a structured record of the moments where the agent's tools, MCP verbs, or harness behave unexpectedly, so the friction doesn't evaporate between sessions and the dogfood loop stays honest.

## Overview

Two recurring patterns in agent-driven development go unaddressed by most tooling: the per-friction reflex (the agent notices a tool acting unexpectedly mid-task, mentally notes it, then moves on and the note evaporates) and the end-of-session bilanz (a retrospective naming the tools that caused friction, the frictions observed and the tasks filed, easy to skip if nothing makes it cheap). `friction-log` lowers the cost of both: a one-line `log` for the per-moment capture, a one-command `file` to push the friction into whatever issue tracker the team uses, and a passive Stop-hook scan plus `bilanz` so missed frictions still get a second chance at the session boundary. The tools `bilanz` lists are those in the transcript's friction candidates, not every tool used, and the list is empty when the transcript cannot be read. The data isn't the goal; the goal is the inferences a few weeks of accumulated data enable (which tools cause the most friction, which categories recur, how long frictions take to become fixes), which is why the schema (SQLite + FTS5) is the foundation everything else builds on.

**Status:** The v1 command surface is complete; [CHANGELOG.md](./CHANGELOG.md) lists what each release added. `init` writes a YAML config and optionally installs the Claude Code Stop-hook in one command (with a `--yes` non-interactive mode for scripted bootstrap, and a `--stop-hook-only` mode that touches nothing else; without `--yes` it asks what no flag answers, the sink when `--sink` is missing and whether to install the Stop-hook, and exits 1 with nothing written when the input ends before an answer comes). `import --format markdown-frontmatter <dir>` bulk-loads existing markdown notes into the database, idempotent on re-run via a dedup hash of the title, description and tool only (a later change to any other field is not re-imported). All seven templates ship in the v1 set (`tool-error`, `output-overflow`, `workflow-friction`, `tool-missing-capability`, `auth-expiry`, `schema-drift`, `doc-gap`), each auto-picked by matching the friction's `category`, with `workflow-friction` as the fallback when no category matches; see [templates](./docs/commands.md#templates).

## Key features

- One-command `init`: detects the local environment to suggest a sink, writes config, and optionally installs the Claude Code Stop-hook
- Structured `log`, `list`, `search` (FTS5), `export`, and `digest` (aggregations) over a local SQLite store
- Five pluggable filing sinks: `markdown-file` (default, zero-dependency), `stdout-json`, `github-issues`, `agent-tasks`, `linear`
- Idempotent `scan` of Claude Code transcripts (deduped on session, tool, and title) and `import` of existing markdown notes (deduped on title, description and tool)
- Optional multi-machine `sync-export`: deterministic, config-gated JSON file dump with read-only peer merge into `digest`
- Auto-linked recurrence detection on repeated (tool, title) matches

## Install / quick start

Install from npm (Node.js 22 or later). Linux and macOS are supported; Windows is not.

```bash
npm i -g friction-log
friction-log --version

# Log a friction you noticed
friction-log log \
  --title "tasks_list returns 149kB blob" \
  --tool "mcp:agent-tasks/tasks_list" \
  --category output-overflow \
  --severity high

# See it in the local database
friction-log list

# Render and file it via the default markdown sink
friction-log file 1
```

The global install puts a `friction-log` command on PATH, which the Stop-hook below needs.

To run from a local build instead (for development on this repository):

```bash
git clone https://github.com/LanNguyenSi/agent-dx && cd agent-dx
cd packages/friction-log && npm install && npm run build
node dist/cli.js --help
```

A markdown record lands under `$XDG_DATA_HOME/friction-log/frictions/` (default `~/.local/share/friction-log/frictions/` when `XDG_DATA_HOME` is unset, blank or relative), or under `FRICTION_LOG_MARKDOWN_DIR` when that is set, with full frontmatter, ready to commit, paste into a chat, or pipe into another tool.

## Usage

Wire automatic capture into every Claude Code session with a Stop-hook, then review with `bilanz`. Add this to `~/.claude/settings.json` (`friction-log init --install-stop-hook` does it for you, but says so and installs nothing when the Claude Code directory (`$CLAUDE_HOME`, default `~/.claude`) does not exist, and refuses a settings file it cannot parse as strict JSON, for example one with comments, and leaves it untouched; `friction-log init --stop-hook-only` installs only that hook, asking nothing and leaving `config.yml` untouched, and exits 0 when the hook is already there):

```json
{
  "hooks": {
    "Stop": [
      {
        "matcher": "",
        "hooks": [{ "type": "command", "command": "friction-log scan --silent --stdin-payload" }]
      }
    ]
  }
}
```

```bash
friction-log bilanz
```

See [Command reference](./docs/commands.md) for every subcommand, including manual transcript scanning; run any command with `--help` for its complete flag list.

## Documentation

- [Command reference](./docs/commands.md): full subcommand table, Stop-hook wiring, manual scan, templates
- [Sinks](./docs/sinks.md): configuration for `markdown-file`, `stdout-json`, `github-issues`, `agent-tasks`, `linear`
- [Sync-export](./docs/sync-export.md): optional multi-machine file merge, format, and write-through semantics
- [Storage](./docs/storage.md): SQLite schema, friction status lifecycle, and the `recurrence_of_id` matching rule
- [Design notes](./docs/design.md): module map and data-flow diagram, ADR for the sink options bag, roadmap, and how this relates to `slop-detector`

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

MIT. See [LICENSE](./LICENSE).
