# Storage

SQLite under `~/.local/share/friction-log/db.sqlite` (XDG-compliant). Override with `FRICTION_LOG_DB=/path/to/db.sqlite` or `--db /path/to/db.sqlite` per command. An unset, empty or whitespace-only `FRICTION_LOG_DB` or `XDG_DATA_HOME` counts as unset, so the default location is used (a variable that was set empty by accident, e.g. `export FRICTION_LOG_DB="${UNSET}"`, never redirects the store). A relative `XDG_DATA_HOME` counts as unset in the same way: the XDG specification gives every path these variables may hold as absolute, so a relative one is ignored instead of resolved against the working directory, and you keep one store per user whatever directory you run `friction-log` from. A relative `FRICTION_LOG_DB` or `--db` is kept as given and so names a file under the working directory. An empty or whitespace-only `--db` is an error that names the empty path, and nothing is created or opened in that case; `:memory:` stays allowed.

A database file that `friction-log` creates is `0600`, and every directory it has to create on the way to it is `0700`, so a new store is never group- or world-readable. The `-wal`/`-shm` companions copy the mode of the db file, so they are `0600` too. A db file or directory that already existed keeps the mode you gave it: nothing is widened and nothing is narrowed. A store written by a release before this one therefore stays as readable as it was until you make it private once, `chmod 600 ~/.local/share/friction-log/db.sqlite*` and `chmod 700 ~/.local/share/friction-log` (or the directory your `FRICTION_LOG_DB` or `--db` names). A db path that is itself a dangling symbolic link (one whose target does not exist) is refused with the path named, since following it would let a new file be created wherever the link points; a link whose target already exists is opened through the link exactly as before, with no mode change. The files `export --out` and `sync-export` write are `0600` regardless, see [Sync-export](./sync-export.md).

Schema (M1): `sessions`, `frictions` (plus FTS5 virtual table), `tasks` (records what was filed to which sink), `tags`, `schema_version`.

Schema v2 (M3): adds `CHECK(severity IN ('low','medium','high','critical') OR severity IS NULL)` to `frictions`. On upgrade the migration normalizes any rogue severity values to `NULL` before swapping the table in, so existing rows survive. The FTS5 virtual table is kept (it lives in its own `sqlite_master` row, so it survives the table swap) and its rows are rebuilt with a `rebuild` command against the new physical table; only the FTS triggers and the plain indexes are dropped with the old table and recreated.

Schema v3: adds an index on `title`, `coalesce(tool_surface, '')` and `captured_at` over the open roots, used by the recurrence lookup below. An existing database gets it the first time it is opened; when two processes open an old database at the same time, one applies the migration and the other finds it applied.

## Sessions

`scan` stores a session with its metadata. `log --session <id>` and `import` (for the session a note names) create a bare row for an id the store does not have, so the friction can reference it. The `log` row starts at the time of the call. The `import` row starts when the earliest note imported for that session was captured; a note without a date gives the time of the import when it creates the row, and never moves the start of an existing one. An `import` row is a stand-in: `log --session` with that id restarts it at the time of the call, and a `scan` of the session takes the start time and the metadata of the transcript. A row from `scan` or `log` keeps its start time.

`bilanz` without `--session` takes the most recent session. A row that `import` created ranks behind every other session whatever its date, so an import never moves `bilanz` off a session that `scan` or `log` stored; once `log --session` or `scan` uses the id, it counts like any other.

## Friction status lifecycle

A friction has one of four statuses: `open`, `filed`, `resolved`, `wontfix`.

- `log`, `scan` and `import` insert new frictions as `open`.
- `file` sets `filed` after the sink call succeeds. It does not check the current status: filing the same friction again records another `tasks` row and leaves it `filed`. An HTTP sink whose request times out raises an error instead, so the friction stays as it was and no `tasks` row is written, even though the remote issue or task may already exist: see [Sinks](./sinks.md) for the timeout and the check-before-filing-again rule.
- `update --status` sets any of the four statuses from any other; there are no transition rules.
- `rm` deletes the friction together with its `tasks` and `tags` rows. Frictions that recorded it as their `recurrence_of_id` are kept and get that reference cleared (set to `NULL`), so they become roots; they are not re-pointed to a grandparent. For a chain A <- B <- C, deleting B leaves A and C, with C's `recurrence_of_id` cleared.

Only an open root collects auto-linked recurrences (see below), so once a root is filed, resolved or wontfix, the next matching friction starts a new chain.

The diagram shows the commands that set each status. `file` sets `filed` from any status, and `update --status` can also move between any two statuses, including moves not drawn here such as `open` to `resolved`.

```mermaid
stateDiagram-v2
    [*] --> open: log / scan / import
    open --> filed: file
    resolved --> filed: file
    wontfix --> filed: file
    filed --> filed: file
    filed --> resolved: update --status
    filed --> wontfix: update --status
    resolved --> open: update --status
    wontfix --> open: update --status
    note right of open: only an open root collects auto-linked recurrences
```

## `recurrence_of_id` semantics

When `log`, `scan` or `import` inserts a new friction without an explicit recurrence id (`log --recurrence-of`), the database looks for an existing friction that is:

1. `status = 'open'`,
2. itself a root (`recurrence_of_id IS NULL`),
3. with the same `tool_surface`,
4. and the same `title` (exact match).

The oldest such match becomes the new friction's `recurrence_of_id`. The chain therefore always points one level deep, at the root; downstream queries can `GROUP BY coalesce(recurrence_of_id, id)` to fold recurrences into their root for free.

This is the cheap, deterministic rule, deliberately small enough to predict by eye. A future milestone may add fuzzier matching (template-aware, vector-based) behind an opt-in flag, but the cheap rule is the default so the database remains explainable from a glance at the source.
