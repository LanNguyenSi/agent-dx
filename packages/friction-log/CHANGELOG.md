# Changelog

All notable changes to `friction-log` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- `import` stores a note that names a session (`session_id`, `sessionId` or `session`), such as a note the `markdown-file` sink wrote, instead of failing it with a foreign key error: a session the store does not have is created with the capture time of its earliest note (a later `log --session` or `scan` of it sets its own start time), and it does not become the session `bilanz` takes by default while the store has a session from `scan` or `log`. The recurrence lookup that every `log`, `scan` and `import` insert runs now uses an index (schema version 3, added the first time an existing database is opened, also when two processes open it at once) instead of reading every open friction, and `digest --include-peers` no longer runs that lookup while it replays peer records. `import` no longer prints YAML parser warnings, which quoted the note. See [Storage](docs/storage.md).

### Security

- `export --out` and the `markdown-file` sink no longer change a regular file through a symbolic link: a link at `--out` or at the note path that points to a regular file, or to nothing, is refused with an error that names the path (exit 1), and the target is left as it was. A link you pass as `--out` on purpose is refused now too; name the file it points to instead. The same holds for `--out /dev/stdin` on a regular file, a `/proc/<pid>/fd/N` of another process and `/proc/thread-self/fd/N`; pass an inherited descriptor as `/dev/fd/N`. A link to a device or pipe, the command's own stdout and stderr, inherited descriptors (`/dev/fd/N`, process substitution) and linked directories work as before. A FIFO at the note path no longer blocks `file`: it takes a note only up to what the pipe holds at once, and a larger one fails with `EAGAIN` and leaves the reader a cut-off note. Not covered: Windows, where such a link is still followed, and hard links.
- `import` no longer stores a tag that starts with `import-hash:` or `imported-from:` when it comes from a note (`tags`, `labels` or any other frontmatter key). These are the tags `import` writes itself, so a note could make a later note count as already imported, or name a file it did not come from. Tags stored by an earlier import are not removed.
- `file --sink linear` and `file --sink agent-tasks` (mode `rest`) now send the friction only to the server the operator configured. A redirect answer (status `300` to `399`) from the configured URL is refused before anything else is looked at, never followed, and no second request goes to any other server: the error names the sink, the URL option (`endpoint` or `apiBase`) and the status, tells you to set the option to the final URL, and prints no part of the redirect target; on the calls that create an issue or a task it also warns that the item may have been created: check the server before filing again. A URL option that carries a user name or a password is refused before any request with an error naming the sink and the option and printing no part of the URL; keep the credential in `apiKey` or `token`. `allowHttp` lifts neither rule; its existing meaning and the existing refusal order (missing fields, then the http rule) are unchanged, and `mode: mcp-emit` still makes no request and applies no URL check. See [Sinks](docs/sinks.md).

## [0.9.0] - 2026-12-24

### Added

- `log`, `scan` (including with `--stdin-payload`), `import`, `update` and `rm` accept `--config <path>`, so their write-through export reads `sync_export` from the file named. The file is chosen in the same order as `file`, `sync-export` and `init`: the flag when given, else `FRICTION_LOG_CONFIG` when set and not blank, else `$XDG_CONFIG_HOME/friction-log/config.yml` (or `~/.config/friction-log/config.yml` when `XDG_CONFIG_HOME` is unset or blank). An empty or whitespace-only `--config` is refused before anything is stored, updated or removed; `scan --silent` keeps its one-line stderr, exit 0 contract. See [Sync-export](docs/sync-export.md) and [Command reference](docs/commands.md).

### Fixed

- An empty or whitespace-only `FRICTION_LOG_SYNC_EXPORT_PATH` or `FRICTION_LOG_SYNC_EXPORT_ORIGIN` now counts as unset, so the config file's `sync_export` value applies instead of writing a file with a blank name or exporting a blank origin. A set value of either still wins over the config file. See [Sync-export](docs/sync-export.md).
- An empty or whitespace-only `CLAUDE_HOME` now counts as unset, so `init` looks for the Claude Code directory at `~/.claude` and installs the Stop-hook there instead of skipping it. A set `CLAUDE_HOME` still wins. See [Command reference](docs/commands.md).
- `init` no longer suggests `friction-log file 1 --sink <name>` while that sink's section in `config.yml` still holds a scaffold placeholder (`owner/repo`, the example `apiBase`, `<uuid>` or `<team-uuid>`): its next steps say to fill in `sinks.<name>` in the config file first. A section already filled in keeps the suggested command, as do `markdown-file` and `stdout-json`. See [Command reference](docs/commands.md).
- `init` refuses (exit 1, no file written) when a `config.yml` it read as absent turns out to exist once the missing directories of its path are created, as for `--config dir/new/../config.yml`. It used to replace that file with a new one. See [Command reference](docs/commands.md).
- `init` prints the path of `config.yml` with control characters escaped.
- `log` prints an error once, as `update`, `rm` and `import` do: the `friction-log:` prefix is no longer doubled, and a message of the database itself (such as `file is not a database`) comes without it. The exit code stays 1.

### Security

- A `config.yml` that `init` creates is now `0600`, and every directory `init` creates for it is `0700`, whatever the umask, so a `token` or `apiKey` in the file is readable by the user only. An existing `config.yml` and existing directories keep their mode, so a file an older release created `0644` needs `chmod 600` once; Claude Code's `settings.json` is decided as before. See [Sinks](docs/sinks.md) and [Command reference](docs/commands.md).
- `file --sink linear` and `file --sink agent-tasks` (mode `rest`) now refuse a configured `http` URL whose host is not loopback, before any request, so the API key or bearer token and the friction text are sent to the configured URL only over `https`, to this machine over `http`, or over `http` when you ask for it. An `http` URL to `localhost`, `127.0.0.0/8` or `[::1]`, `https` URLs, the default Linear endpoint and `mode: mcp-emit` are unchanged. To keep filing to a server you reach over `http` in a private network, set `allowHttp: true` in that sink's config section or pass `--sink-opt allowHttp=true`; a `--sink-opt` value wins over config. An empty, unparseable or non-`http`/`https` URL is still refused. See [Sinks](docs/sinks.md).

## [0.8.2] - 2026-12-23

### Fixed

- `scan` now works through a transcript message by message instead of keeping every parsed message, so a large transcript needs far less heap: one with 127 MiB of ordinary messages passes with 384 MB, where the scan ran out before. Several very dense lines close to the line limit still need more. A single line longer than 16 MiB (16,777,216 characters) is not parsed, since one dense line of that kind could still exhaust the heap: the other lines are scanned and stored as usual, the exit code stays 0, and one line on stderr, also under `--silent`, gives the number of lines passed over and the limit. See [Command reference](docs/commands.md).

## [0.8.1] - 2026-12-23

### Fixed

- `import`, `digest --include-peers` and `scan` no longer load an oversized external file into memory and run out of memory. Each now reads its input only up to a fixed limit and reports what it refused: a markdown file over 5 MiB in `import` is listed as an error for that file naming its size and the 5 MiB limit while every other file in the tree still imports; a peer export over 16 MiB in `digest --include-peers` degrades that one peer section to a warning naming its size and the 16 MiB limit while the local digest and the other peers are unchanged; a session transcript over 128 MiB in `scan` fails with an error naming its size and the 128 MiB limit (exit 1, or under `--silent` one line on stderr and exit 0) and stores no session or friction. The limit holds on the bytes actually read, not only the size a file reports, so a file that grows while it is read or a pipe that reports no size is refused too, without being read whole; its message says "more than" the limit instead of a size. `scan` also now keeps only the transcript entries it reads from (user and assistant messages), so a large transcript no longer needs memory proportional to its line count: a 128 MiB transcript made of lines the scan ignores (bare `{}` lines, say) finishes within a 2 GB heap where it used to crash. A line that holds only `null` is now skipped like a malformed one; it used to end the scan with an error. Otherwise files within the limits give the same result as before. See [Command reference](docs/commands.md) and [sync export](docs/sync-export.md).

## [0.8.0] - 2026-12-15

### Fixed

- `file --sink github-issues` reports what `gh` said when `gh` exits before it has read the issue body, for example because it is not logged in. Such a run was reported as "gh CLI not runnable: spawnSync gh EPIPE", which hid the message and exit code of `gh`, and even an issue that had been created was reported as a failure. A missing `gh`, a timeout and a `gh` ended by a signal keep their messages.
- `file --sink github-issues` stops `gh` after `timeoutMs` milliseconds (default `30000`, a positive integer of at most 2147483647, settable in config or with `--sink-opt`, the same option and validation as the `linear` and `agent-tasks` sinks); an earlier release waited for `gh` without limit, so a stuck `gh` hung the command. A timeout fails with a message naming it and warning that the issue may have been created, so check github before filing again. Every other failure of `gh` keeps its own message without that warning.
- `init` writes `config.yml` and Claude Code's `settings.json` through a temporary file in the same directory and a rename, so a reader (or a crash) sees the old or the new content, never a truncated file. The mode of an existing file is kept, a symbolic link stays a link and its target gets the new content, and a failed write leaves the old file and no temporary file and fails with an error naming the file (the directory must be writable). The refusal rules are unchanged.
- `init --install-stop-hook` without a Claude Code directory used to do nothing and say nothing. It now says in its output that the hook was not installed because that directory does not exist, naming the looked-up path and `CLAUDE_HOME`; `config.yml` is still written and the exit code stays 0. Without the flag the output is unchanged.
- `init` treats your `sync_export` block as three fields it knows (`path`, `origin`, `peer_paths`) instead of comparing and rewriting the block as a whole. A block whose values already match is left byte-for-byte alone, whatever order the keys are in, whatever comments it carries and whatever extra keys you added yourself; an earlier release compared the block as one value, so a re-ordered or commented block, or one with a key of your own, was rewritten and lost all of that. When a value does change, only that key is written: the block's other comments (including the one on the changed key) and your own keys stay. A `peer_paths` the request does not name is still removed, as before, and a block that is not a mapping is still replaced.
- `file --sink linear` and `file --sink agent-tasks` now say which kind of failure they saw. A request that failed after its deadline had passed (a `4xx` answer whose body was still being read when the timer went off, a body that did not parse) was reported as "timed out ... the issue/task may have been created", which sent you to the remote to look for an issue or task that was never filed there. Only the deadline's own timeout error gets that warning now, at all three request sites: the `linear` create, the `linear` workflow-state lookup and the `agent-tasks` create. A real timeout still aborts at the same deadline with the same message, and a genuine `4xx` still names the status it got.
- `import` reads its dedup set from the tags that start with the exact prefix `import-hash:`. It asked SQLite with `LIKE`, which ignores case, so a hand-written or hand-edited `Import-Hash:some-hash` tag on an import row was sliced and counted as if `import` had written it, which could make a genuinely new note look already imported and skip it. `list`, `search` and `export` never used that tag, so nothing else changed.
- `list`, `search` and `export` now refuse a `--limit` below 1 (zero, a negative, or a fraction): the command prints an error naming `--limit` and the value to stderr, writes nothing to stdout, and exits 2. Earlier such a value was quietly clamped up to a single row. A value from 1 up to the 10000 cap, the default, the over-cap stderr note and a non-numeric `--limit` are unchanged, and the `--limit` help and docs now name the lower bound. Three doc statements were also corrected to match the code, with no behaviour change: `import` dedupes on the title, description and tool only (a later change to any other field is not re-imported); `bilanz` lists the tools that appear in the transcript's friction candidates, not every tool used, and the list is empty when the transcript cannot be read (its section heading now says so); and the schema v2 migration keeps the FTS5 virtual table and rebuilds its rows, recreating only the triggers and indexes.
- `init --install-stop-hook` now says what it already wrote when its second write fails. It writes `config.yml` first and Claude Code's `settings.json` second; when the second write fails (a directory that is not writable, for example), the error keeps naming the file it could not write and the system error code, and adds that `config.yml` was already written, that `settings.json` was not written, and that running `init --install-stop-hook` again completes the install once the cause is fixed. A `config.yml` that already had its final content is named as that instead of as written; a failure of the first write keeps its message unchanged and claims nothing was written. The exit code stays 1.

### Security

- The `github-issues` sink and the `init` detection of `gh` no longer start their child process in the directory you run `friction-log` from. Both start it from the directory of the running Node binary, so a `gh` or `which` file in the current checkout is never what runs. The sink already names the target with `--repo`, so filing behaves as before, and a missing `gh` gives the same message as before.
- Three hardening changes. `export --format csv` now prefixes a leading `'` to any cell that would otherwise start a spreadsheet formula (leading `=`, `+`, `@`, TAB or CR), so an exported title, description or tag that starts with one of those is read as text by a program that opens the CSV. A leading `-` is deliberately left alone to keep negative numbers and dash-led text verbatim, and spreadsheets can still evaluate such a cell (for example `-1+1`); the next entry extends the same guard to a value the reader splits. The quoting rule is otherwise unchanged, and `json`, `md` and `sync-export` files stay raw data. `import` no longer follows symbolic links inside the tree: a link to a file or to a directory is counted in `skipped` and never imported, so a stray or hostile link cannot pull files in from outside the path, while the root path you name is still resolved and read. The `markdown-file` sink now writes a note file it creates `0600` and every directory level it has to create `0700`; a directory that already existed (including one given by `--sink-target`) and a note that already existed (filing the same friction again) keep the mode they had; notes and directories an earlier release created keep their old `0644`/`0755` modes, so run `chmod 700 <dir>` and `chmod 600 <dir>/*.md` once after upgrading. `import` counts every skipped link in both `scanned` and `skipped`, whatever its extension (entries whose name starts with a dot are ignored entirely). See [Sinks](docs/sinks.md), [Storage](docs/storage.md) and [Command reference](docs/commands.md).
- The CSV formula guard covers a value that the reader splits. A cell that starts with `=`, `+`, `@`, TAB or CR was already prefixed with a leading `'`; the same prefix now also goes in front of every piece that follows an inner `;` and starts with one of those, because a reader whose list separator is `;` splits the cell there and evaluates what follows: `a;=b` used to hand that reader a formula in its second piece and is now exported as `a;'=b`. Two gaps stay open on purpose, and both were open before: a leading `-` is still not neutralised (a spreadsheet can still evaluate `-1+1`), and neither a cell nor a piece that starts with a space is treated as a formula, so `a; =x` is exported as it is. `json`, `md` and `sync-export` files stay raw data. See [Command reference](docs/commands.md) and [sync export](docs/sync-export.md).

## [0.7.1] - 2026-12-09

### Fixed

- Three `--help` texts now describe what the commands actually do. `init --yes` no longer calls `markdown-file` the fallback: without `--sink` it takes the sink the detection suggests (`agent-tasks` when `AGENT_TASKS_TOKEN` is set, else `linear` when `LINEAR_API_KEY` is set, else `github-issues` when `gh` is on PATH, else `markdown-file`). `scan --silent` no longer promises that it never throws and always exits 0: it now says that a scan error prints one line to stderr and exits 0, while an unsupported Node version or an invalid option still exits 1. `update` reads "Update a friction's status." instead of naming a milestone. No behaviour or exit code changed.

## [0.7.0] - 2026-12-06

### Changed

- `init` no longer writes a `default_sink` key to `config.yml`: nothing ever read it back. An existing `default_sink` line in your file is left as it is, and `file` without `--sink` still uses `markdown-file`. The chosen sink is still shown in the next steps.

### Fixed

- Path environment variables and path flags are no longer ambiguous when they are empty. An unset, empty or whitespace-only `FRICTION_LOG_DB`, `FRICTION_LOG_CONFIG`, `FRICTION_LOG_MARKDOWN_DIR`, `XDG_DATA_HOME` or `XDG_CONFIG_HOME` counts as unset and uses the documented default location, so a variable that was set empty by accident (`export FRICTION_LOG_DB="${UNSET}"`, `FRICTION_LOG_DB=` in an `.env` file) no longer redirects the store: SQLite opens an empty or blank file name as an anonymous temporary database, so earlier commands wrote their rows somewhere in the system temp directory and a later `list` showed nothing. An explicit empty or blank path is now an error that names it and creates nothing: `--db`, `--config`, `FrictionDb`, `loadConfig` and the `markdown-file` base directory all refuse it, while `:memory:` still works and an empty `--sink-target` keeps its existing meaning of using the base directory.
- `init` no longer overwrites a `settings.json` or `config.yml` it cannot parse. A `settings.json` with comments or trailing commas (JSONC), a non-object top level, or a `hooks` / `hooks.Stop` of the wrong type, and a `config.yml` that is invalid YAML, not a mapping or has a non-mapping `sinks`, make `init` exit 1 with a message naming the file and the snippet to add by hand. Both files are read before either is written, so a refusal leaves both byte-identical.
- `init` keeps the comments and key order of an existing `config.yml` (including comments under an empty `sinks:` or sink entry) instead of rewriting it from a parsed copy. When it adds a section, formatting such as indentation, line endings and spacing may still be normalised, and a number beyond JavaScript integer precision may change; a re-run that adds nothing leaves the file's bytes unchanged.
- `init` adding the Stop-hook rewrites `settings.json` as 2-space JSON, and leaves a `settings.json` untouched when the hook is already in its Stop group with an empty matcher. A Stop entry that is an array is no longer picked as the hook group, so the hook is no longer silently dropped. The refusal messages report only a position or error code, never the file's text, and escape control bytes.
- `import` now builds its dedup set from every `import-hash:` tag in one uncapped query instead of the most recent rows of a capped read, so re-importing a directory never duplicates a note that was already imported once the store has grown past 10000 import rows. `list`, `search` and `export` print a one-line note to stderr when a `--limit` exceeds the 10000-row cap they clamp to (stdout and `--json`/`--out` content are unchanged), and the `--limit` help text and docs now name the cap and point to `sync-export` for a full dump.
- `file --sink linear` and `file --sink agent-tasks` no longer hang on a remote that never answers. Every HTTP request now carries a per-request timeout, 30 seconds by default, overridable with the `timeoutMs` sink option (milliseconds) via `sinks.<sink>.timeoutMs` in `config.yml` or `--sink-opt timeoutMs=...` (the CLI value wins). The timeout covers the response headers and the body read; a request past it is aborted and never retried. A timed-out create exits with an error naming the sink and warning that the issue or task may already have been created, so check the remote before filing again. A `linear` workflow-state lookup that times out says only that the lookup timed out, since nothing was created yet.

### Security

- The files `sync-export` and `export --out` write are now `0600`, and a destination directory that `sync-export` has to create is `0700`, so the export the docs call "exactly as sensitive as your local db" is never group- or world-readable once `friction-log` wrote it. A new file gets the narrow mode; a rewrite narrows an existing file too, including one a previous release left `0644`, and a stale temp file a crashed run left behind is removed and replaced by a fresh `0600` file (opened exclusively and never through a symlink) before the atomic rename publishes it, so the published file is always `0600`. A `--out` target that is a device or a pipe (`/dev/null`) is written without a mode change, `--out` naming the command's own stdout or stderr in any spelling (also when it is redirected to a file) writes through that stream without a mode change or truncation, and an existing `--out` file is only emptied after its mode was set. An export file written by an older release keeps its mode until its content next changes (an unchanged export is not rewritten): run `chmod 600 <path>` once after upgrading. An existing destination directory is left untouched, so its mode stays the operator's choice. A `db.sqlite` that `friction-log` created is `0600` as well, companions included, and [Storage](docs/storage.md) says how to make a store an earlier release created private. See [sync export](docs/sync-export.md).
- A new local database is private from its first byte: the db file is created `0600`, so the `-wal` and `-shm` companions, which copy the db file's mode, are `0600` too, and every directory that has to be created on the way to the path is `0700`. Before this, both followed the process umask (usually `0644` inside a `0755` directory), so on a machine where other users can read your home the whole store was readable by them. An existing db file and an existing directory keep the mode they have, so a store written by an earlier release is made private once with `chmod 600 <directory>/db.sqlite*` and `chmod 700 <directory>`. A db path that is a dangling symbolic link (one whose target does not exist) is refused with the path named, instead of letting a new file be created wherever the link points; a link whose target already exists is opened through it exactly as before, with no mode change. `:memory:` is unaffected and still creates no file. See [Storage](docs/storage.md).

## [0.6.2] - 2026-12-04

### Fixed

- The README said "Four templates" and listed four; v1 ships seven (`tool-error`, `output-overflow`, `workflow-friction`, `tool-missing-capability`, `auth-expiry`, `schema-drift`, `doc-gap`). The README now names all seven, notes `workflow-friction` as the fallback when no category matches, and links to the `docs/commands.md` template table.
- `file --sink stdout-json` now writes its two status lines to stderr, so stdout carries only the JSON record and `| jq .` parses. Other sinks still print the status lines to stdout.
- The CLI exits 0 without a stack trace when the reader of its stdout closes the pipe early (`EPIPE`), for example `friction-log file 7 --sink stdout-json | head -c 1`.
- The CLI also survives a closed stderr reader, for example `friction-log file 7 --sink stdout-json 2>&1 | head -c 1`: writes to a closed stderr are dropped instead of crashing the process, and the run ends with the exit code it would have had anyway (0 when it succeeded, the error code when it failed).
- `rm` no longer fails with `FOREIGN KEY constraint failed` when other frictions record the removed one as their `recurrence_of_id`. Those frictions are kept and their `recurrence_of_id` is cleared (they become roots) instead of being re-pointed or deleted.

### Security

- Values that came from an imported markdown file, a scanned transcript or another machine's sync-export file can no longer spoof the terminal or a written note. Terminal output escapes control characters (`\xNN` for C0 and DEL, `\uNNNN` for C1, U+0085, U+2028/U+2029 and the bidi controls U+061C, U+200E, U+200F, U+202A-U+202E and U+2066-U+2069, which reorder what follows them on a terminal that honours them): table cells in `list`, `search` and `digest`, the `file` status lines, the `digest --include-peers` warnings, the `import` error lines and a scan's summary line, with TAB, LF and CR escaped too wherever a value must stay on one line, so a hostile field cannot move the cursor, reorder or recolour a line or fake a `friction-log` message. That one-line rule now also covers the messages that quote a hostile file back: a `file` or `scan` failure message (an external sink's answer, a path the sink or the scanner failed on), a peer file that is not valid JSON, and the frontmatter line an `import` parse error prints. Each of them escapes its own line breaks as `\x0a` instead of printing them, so a hostile sync-export or import file can no longer pass a line break through such a message and print a `friction-log` line of its own at column 0. The `markdown-file` sink writes every frontmatter string as a double-quoted YAML scalar (with DEL, C1 and the Unicode separators escaped) and folds CR/LF in the body heading to a space, so a hostile title, category or session id cannot add a frontmatter key to a note that `import` reads back; the stored value and the export formats (`json`, `csv`, `md`, sync-export files) are unchanged data output.

## [0.6.1] - 2026-10-10

First release cut for the tag-driven `publish-npm.yml` workflow (npm Trusted Publishing), which publishes with `--provenance`.

### Fixed

- The CLI now refuses to start on a Node version below the `engines.node` range (currently `>=22`), exiting 1 with a stderr message that names the required and the running version. Previously npm only warned, and the first database command crashed with a SIGSEGV. The check runs in a small entry module (`dist/cli.js`) before the real CLI, and thus `better-sqlite3`, is loaded; `--help` and `--version` are refused as well. (11dc376f)

## [0.6.0] - 2026-10-10

First release published to npm (`npm i -g friction-log`). Earlier versions ran from a local build of this repository. The entries below cover everything since the 0.5.0 milestone tag.

0.6.0 was published by hand from a build of commit `48926fca`, because npm accepts a Trusted Publisher entry only for a package that already exists; it therefore has no provenance attestation. There is deliberately no `friction-log/v0.6.0` git tag: pushing it would trigger `publish-npm.yml`, which refuses a registry version without an attestation and would fail red.

### Added

- Opt-in `sync_export` config block and a `sync-export` command: a deterministic, atomic, no-op-skipping export of the local database, written through after each of the six mutating commands (`log`, `update`, `rm`, `file`, `import`, `scan`). Without the config block everything is an exact no-op. See [sync export](docs/sync-export.md).
- `digest --include-peers`: merges the exports of other machines into the digest, with origin-labeled sections, by replaying them into an in-memory database and reusing the regular digest query.
- The npm package ships `LICENSE`, `README.md`, and this changelog next to `dist/` and `templates/`.

### Changed

- `engines.node` is now `>=22`, matching `better-sqlite3` 13 (which declares `>=22` and ships prebuilt binaries inside its own package, so the install needs no compiler and no download step). Node 20 is no longer a supported runtime.

### Fixed

- `log --session <id>` no longer fails with a raw `FOREIGN KEY constraint failed` when the session id is not yet in the `sessions` table: the row is now created before the friction is inserted.
- `better-sqlite3` is bumped to `^13`, so the package installs on Node 26. `^11` has no prebuilt binary for that ABI and its source build fails against Node 26's V8 headers.

### Security

Runtime (shipped):

- The declared `yaml` floor is raised to `^2.8.3` so installs cannot resolve an older release. The lockfile already resolved 2.9.0, so only the declared range changes.
- `better-sqlite3` moves from 11.10.0 to 13.0.1 (see Changed and Fixed). Its install-time download chain (`prebuild-install`, `tar-fs`, `rc`, `minimist`, and related packages) is gone from the lockfile.

Development-only (not shipped, not part of the published package):

- `tsx` to `^4.22.4` (resolved 4.22.4), which pulls `esbuild` 0.28.1.
- `vitest` to `^4.1.6` (resolved 4.1.11) and `vite` to 8.3.0, now built on `rolldown` 1.2.8 instead of `rollup`.
- Lockfile bumps for `nanoid`, `postcss`, `source-map-js`, `picomatch`, and `tinyglobby`.

### Notes

Node 20 is unsupported: `better-sqlite3` 13 requires Node 22 or newer, and on Node 20 the process crashes with SIGSEGV on the first database command.
