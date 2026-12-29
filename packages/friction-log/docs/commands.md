# Command reference

Reference for every `friction-log` subcommand and its main flags. Run any command with `--help` for the complete flag list.

| Command | What it does |
|---------|--------------|
| `init` | One-command setup: detects the local environment (Claude Code dir, `gh` CLI, Linear key, agent-tasks token) and picks a sink, prompted or with `--sink <name>`. With `--yes` and no `--sink` it takes the one detection suggests: `agent-tasks` when `AGENT_TASKS_TOKEN` is set, else `linear` when `LINEAR_API_KEY` is set, else `github-issues` when `gh` is on PATH, else `markdown-file`. It scaffolds that sink's section under `sinks:` in `~/.config/friction-log/config.yml`. When the section still holds a scaffold placeholder, its next steps say to fill in `sinks.<name>` in the config file first instead of offering `file 1 --sink <name>`; a filled-in section keeps that suggested `--sink` line. `file` still defaults to `markdown-file`; pass `--sink <name>` to use another sink. When Claude Code is present (looked up under `$CLAUDE_HOME`, default `~/.claude`), init offers to install the Stop-hook into its `settings.json`; `--install-stop-hook` installs it without asking, and `--yes` alone skips the offer. When `--install-stop-hook` is given and that directory does not exist, `init` installs nothing, says so in its output (naming the looked-up path and `CLAUDE_HOME`), still writes `config.yml` and exits 0. Non-interactive: `init --sink <name> --yes`. Idempotent. `init` never drops your content: it refuses (exit 1, both files untouched, no backup) to change a `settings.json` that is not strict JSON (comments and trailing commas count as not strict) or whose `hooks` / `hooks.Stop` have an unexpected type, and a `config.yml` that is not valid YAML, is not a mapping or has a `sinks` that is not a mapping; the message names the file and shows what to add by hand, without quoting the file's text. It also refuses (exit 1, no file written) when a `config.yml` it read as absent turns out to exist once the missing directories of its path are created. Both files are read before either is written, and each is written through a temporary file in its own directory and renamed over the original, so a reader sees the old or the new content; the mode of an existing file is kept, a symbolic link stays a link and its target gets the new content, and a failed write leaves the old file in place with no temporary file behind. A `config.yml` that `init` creates is `0600`, and every directory `init` creates for it is `0700`, whatever the umask; an existing `config.yml` and existing directories keep their mode. A new `settings.json` keeps the mode a plain create gives under the umask, and an existing one keeps its mode. The directory of each file must be writable, since the temporary file is created there; the error names the file and the system error code. `config.yml` is written before `settings.json`, so when the second write fails the error also says that `config.yml` was already written (or, when init did not rewrite it, that it already had its final content), that `settings.json` was not written, and that running `init --install-stop-hook` again completes the install once the cause is fixed; the exit code stays 1, and a failure of the first write keeps its message and claims nothing was written. When init adds a section to `config.yml`, comments and key order are kept and values are kept as long as they are within JavaScript number precision (an integer beyond 2^53 may change), while formatting (indentation, line endings, spacing) may be normalised. Adding the Stop-hook rewrites `settings.json` as 2-space JSON; a `settings.json` that already has the hook in its Stop group with an empty matcher is left byte for byte. `init` does not write `default_sink` (nothing reads it); an existing `default_sink` line is left alone. |
| `import <path>` | Bulk-ingest frictions from a directory of markdown files. `--config <path>` selects the config for the write-through export (see below). `--format markdown-frontmatter` (currently the only format) parses YAML frontmatter, falls back to the first `# H1` for the title, preserves unknown frontmatter keys as `key:value` tags, and dedupes on a hash of the title, description and tool only, so re-running the same import is a no-op and a later change to any other field (category, severity, session, capture date or extra tags) is not re-imported. A session named by `session_id` (or `sessionId`, `session`) is kept on the friction and created when the store does not have it (see [Storage](./storage.md#sessions)). A tag value that starts with `import-hash:` or `imported-from:` is not stored, whether it comes from `tags`, `labels` or another key, since `import` writes those tags itself. YAML parser warnings are not printed; a file whose frontmatter fails to parse is reported as an error. It does not follow symbolic links inside the tree: a link (to a file or to a directory) is skipped and counted in `skipped` (and in `scanned`, whatever its extension; entries whose name starts with a dot are ignored entirely) rather than imported, so a stray or hostile link cannot pull files in from outside the path; the path you pass as the root is still resolved, so an explicitly named symlinked directory is read. Each file is read only up to a 5 MiB limit: a larger one is never loaded into memory but is reported as an error for that file naming its size and the 5 MiB limit, and every other file in the tree is still imported. |
| `log` | Manually record a friction. Only `--title <text>` is required; `--tool`, `--category`, `--severity`, `--description <text>`, `--session <id>` and `--recurrence-of <id>` are all optional, as is `--config <path>` to select the config for the write-through export (see below). Returns the new id. `--recurrence-of <id>` explicitly marks a duplicate; otherwise auto-links on matching (tool, title) against an open root, see [recurrence semantics](./storage.md#recurrence_of_id-semantics). |
| `list` | List frictions with filters: `--status`, `--tool`, `--category`, `--source`, `--age 14d`, `--limit` (default 100, from 1 to 10000: a `--limit` below 1 is refused with an error naming `--limit` on stderr and exit 2, a larger `--limit` shows 10000 and prints a note to stderr, and a full dump is `sync-export`; see [Sync-export](./sync-export.md)). Use `--json` for piping. |
| `search <query>` | FTS5 MATCH over title and description, plus the same structured filters as `list` (including the same `--limit` default of 100, the 1-to-10000 range that refuses a value below 1, the cap of 10000 and the over-cap stderr note). Use `--json` for piping. Accepts the full [FTS5 query syntax](https://sqlite.org/fts5.html#full_text_query_syntax). |
| `digest --group-by <field>` | Aggregations over frictions: total, open / filed / resolved / wontfix counts, open percentage, recurrence count, and average hours from `captured_at` to the first `tasks.created_at` (time-to-triage proxy). `--group-by tool\|category\|severity\|source`. Optional `--last <span>` window. `--include-peers` additionally renders one read-only section per `sync_export.peer_paths` entry; see [Sync-export](./sync-export.md). A peer export larger than a 16 MiB limit is not read: that peer's section degrades to a warning naming its size and the 16 MiB limit, and the local digest and every other peer are unaffected. |
| `export` | Render frictions for offline analysis or hand-off. `--format <json\|csv\|md>` is optional and defaults to `json`. Same filter combinators as `list` (including the same `--limit` default of 100, the 1-to-10000 range that refuses a value below 1, the cap of 10000 and the over-cap stderr note), plus `--query <text>` for an FTS pre-filter. `--out <path>` writes to a file (the file is written `0600`, and an existing file at that path is narrowed to `0600`), otherwise stdout. To dump every row past the cap use `sync-export`; see [Sync-export](./sync-export.md). |
| `sync-export` | Write every friction as deterministic, origin-tagged JSON to the configured `sync_export.path`. No-op error unless `sync_export` is configured; see [Sync-export](./sync-export.md). |
| `file <id>` | Push a friction through a sink. Default sink is `markdown-file`, default template matches the friction's category and falls back to `workflow-friction`. See [Sinks](./sinks.md). |
| `scan` | Parse a transcript and extract candidate frictions (tool-call errors, non-zero Bash exits, friction phrases). Flags: `--transcript <path>`, `--session <id>`, `--adapter claude-code`, `--silent`, `--stdin-payload`, `--config <path>` for the write-through export (see below). Idempotent on re-run. A transcript is read only up to a 128 MiB limit; a larger one is never loaded into memory but fails with an error naming its size and the 128 MiB limit (exit 1, or with `--silent` one line on stderr and exit 0), and no session or friction is stored for it. A single line longer than 16 MiB (16,777,216 characters) is not parsed: the other lines are scanned as usual, and one line on stderr, also with `--silent`, gives the number of lines passed over and the limit. |
| `bilanz` | Print a session-boundary summary: the tools that appear in the transcript's friction candidates (not every tool used, and the list is empty when the transcript cannot be read, and a line longer than the limit of `scan` is not read here either), frictions noticed, tasks filed, plus a highlighted list of open frictions that have not been filed yet. `--session <id>` defaults to the most recent session; a session known only from `import` is taken only when the store has no session from `scan` or `log` (see [Storage](./storage.md#sessions)). |
| `rm <id>` | Delete a friction and any task and tag rows pointing at it from the local store. `--config <path>` selects the config for the write-through export (see below). Frictions that record it as their recurrence root are kept and their `recurrence_of_id` is cleared, so they become roots themselves (see [Storage](./storage.md)). |
| `update <id> --status <open\|filed\|resolved\|wontfix>` | Change a friction's status. `--config <path>` selects the config for the write-through export (see below). `list`, `search` and `export` take the same values for `--status`. |

## Config for the write-through export

`log`, `scan` (including with `--stdin-payload`), `import`, `update` and `rm` take `--config <path>` for the config their write-through export reads. The file is chosen in this order: the `--config` flag when given; else `FRICTION_LOG_CONFIG` when it is set and not blank (an empty or whitespace-only value counts as unset); else `$XDG_CONFIG_HOME/friction-log/config.yml`, or `~/.config/friction-log/config.yml` when `XDG_CONFIG_HOME` is unset or blank. An empty or whitespace-only `--config` is refused before anything is stored, updated or removed, with the "config path is empty" message and exit 1, whatever `FRICTION_LOG_CONFIG` says; `scan --silent` keeps its contract instead: one line on stderr, exit 0, nothing stored. A `--config` naming a missing file means no config: the change is made, nothing is exported (unless `FRICTION_LOG_SYNC_EXPORT_PATH` and `FRICTION_LOG_SYNC_EXPORT_ORIGIN` are both set), and `FRICTION_LOG_CONFIG` is not used instead. A file that cannot be read or parsed leaves the change in place, warns on stderr, and exits 0. See [Sync-export](./sync-export.md) for the `FRICTION_LOG_SYNC_EXPORT_PATH` / `FRICTION_LOG_SYNC_EXPORT_ORIGIN` overrides, which win over the chosen file and count blank values as unset.

## Terminal output is escaped

Anything the CLI prints as text to a terminal is escaped first: a value that came from an imported markdown file, a scanned transcript, or another machine's sync-export file cannot move the cursor, recolour the line, or print a line that looks like another `friction-log` message. C0 controls and DEL print as `\xNN`; C1 controls (including U+0085), the U+2028/U+2029 separators and the bidi controls (U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069, which reorder what follows them on a terminal that honours them) as `\uNNNN`. Every such value takes exactly one line: table cells (`list`, `search`, `digest`) and one-line messages (the `file` status lines, the `file` and `scan` failure messages, a peer's `digest --include-peers` section and its stderr warnings, the `import` error lines) also show TAB, LF and CR as escapes. That covers text quoted *inside* a message too, which is where a hostile file is likeliest to be echoed: a sink's failure message, a peer file that is not valid JSON, or an import file whose frontmatter fails to parse. So no value can widen a column, reorder the rest of the line, or start a line of its own, and none of them can print a `friction-log:` line at column 0.

This applies to terminal text only. `export --format json|csv|md`, `sync-export` files, `--json` output and what the `markdown-file` sink writes to a note are data, and stay byte-for-byte unescaped: see [Sinks](./sinks.md) for how the note's frontmatter keeps those values safe and [Sync-export](./sync-export.md) for the export file. The one deliberate exception is the CSV formula guard: a `csv` cell that would start a spreadsheet formula (leading `=`, `+`, `@`, TAB or CR) gets a leading `'` so a spreadsheet reader evaluates it as text, not a formula, and the same prefix goes in front of every piece that follows an inner `;` as well, because a reader whose list separator is `;` splits the value there and evaluates what comes after (`a;=b` is exported as `a;'=b`). Two gaps are left open on purpose: a leading `-` stays verbatim so negative numbers and dash-led text are not touched (a spreadsheet can still evaluate such a cell, for example `-1+1`), and a piece that starts with a space is not treated as a formula, so `a; =x` is exported as it is.

## Auto-capture via Claude Code Stop-hook

To run `friction-log scan` automatically at the end of every Claude Code session, add this entry to your `~/.claude/settings.json` (`friction-log init --install-stop-hook` does this for you, but only when the file is strict JSON; it refuses a file with comments or trailing commas, so add the entry by hand there):

```json
{
  "hooks": {
    "Stop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "friction-log scan --silent --stdin-payload"
          }
        ]
      }
    ]
  }
}
```

The hook passes a JSON payload to stdin with `session_id` and `transcript_path`. `--stdin-payload` reads it and feeds the scan. `--silent` keeps the hook non-blocking: a failure during the scan goes to stderr and the command exits 0, so session shutdown is not delayed. The CLI still exits 1 before scanning when the running Node version is below the supported range. A transcript is read only up to a 128 MiB limit, so an oversized session is refused rather than crashing the hook out of memory: under `--silent` it prints one stderr line naming the transcript's size and the 128 MiB limit and exits 0, and stores no session or friction. A single transcript line longer than 16 MiB (16,777,216 characters) is passed over while the rest is scanned and stored; one stderr line, also under `--silent`, gives the number of such lines and the limit.

After the hook is wired, run `friction-log bilanz` whenever you want a summary of the most recent session.

## Manually scanning a past session

```bash
friction-log scan \
  --transcript ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl

friction-log bilanz --session <sessionId>
```

Re-running `scan` against the same transcript is idempotent, so it is safe to run on every project sync.

## Templates

Seven categories ship in v1:

| Template | When to use |
|----------|-------------|
| `tool-error` | Tool, CLI, or MCP verb behaves differently than its docs claim. |
| `output-overflow` | Tool output overflows the agent's context window or significantly degrades performance. |
| `workflow-friction` | Generic catch-all. Used as the fallback when no category matches. |
| `tool-missing-capability` | Tool lacks a capability the workflow needs; not a defect, a gap. |
| `auth-expiry` | Token, JWT, session, or OAuth refresh lifecycle issue. |
| `schema-drift` | Tool schema contradicts the workflow's expected contract. |
| `doc-gap` | Tool behavior contradicts its documentation; usually a one-line doc PR upstream. |

Each template is a YAML file under `packages/friction-log/templates/`. Mustache-style `{{var}}` substitution: `id`, `title`, `description`, `tool`, `category`, `severity`, `capturedAt`, `sessionId`, `source`.

The `--template <name>` flag on `file` overrides the auto-selection.
