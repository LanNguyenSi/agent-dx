# Sinks

A sink is the thing that receives a rendered friction. Five sinks ship, all behind a lazy-loaded registry (the Linear API client and the agent-tasks REST helper only get imported when those sinks are actually picked):

```ts
interface Sink {
  readonly name: string;
  file(friction: Friction, rendered: RenderedTemplate, opts: FileOptions): Promise<FileResult>;
}

interface FileOptions {
  sinkTarget?: string;                   // markdown-file's target dir for this run
  sinkOpts?: Record<string, unknown>;    // merged config-file defaults + CLI overrides
}
```

Sink-specific configuration lives in `~/.config/friction-log/config.yml` (override with `FRICTION_LOG_CONFIG=/path` or `--config /path`). The config file is chosen in this order: `--config` when given; else `FRICTION_LOG_CONFIG` when set and not blank; else `$XDG_CONFIG_HOME/friction-log/config.yml`, or `~/.config/friction-log/config.yml` when `XDG_CONFIG_HOME` is unset, blank or relative. An unset, empty or whitespace-only `FRICTION_LOG_CONFIG` or `XDG_CONFIG_HOME` counts as unset and the default path is used; so does a relative `XDG_CONFIG_HOME`, because the XDG specification gives every path these variables may hold as absolute, which keeps the config one file per user whatever directory you run `friction-log` from. A relative `FRICTION_LOG_CONFIG` or `--config` is kept as given and so names a file under the working directory. An empty or whitespace-only `--config` is an error that names the empty path. `log`, `scan` (including with `--stdin-payload`), `import`, `update` and `rm` accept `--config` too, for the config their write-through export reads, with the same order and blank rule. CLI overrides via `--sink-opt key=value` (repeatable) win on key collision. Heuristic value coercion: commas split into arrays, `true`/`false`/`null` are literal, integers parse as numbers, prefix `s:` for a literal that would otherwise coerce.

A blank credential is no credential: an empty or whitespace-only `token:` or `apiKey:` in the config, and an empty or whitespace-only `AGENT_TASKS_TOKEN` or `LINEAR_API_KEY`, count as unset. The sink then gives its `requires` error and sends no request; a blank config value falls back to the environment variable, and a non-blank config value wins over it. A value that is not blank is not altered by `friction-log`, though HTTP drops spaces around it, and `init --yes` does not choose the sink behind a blank environment variable.

A `config.yml` that holds a `token` or an `apiKey` is a secret. `init` creates a new `config.yml` as `0600` (and the directories it creates for it as `0700`), but a file an older release created keeps its mode, so run `chmod 600` on it once. A `config.yml` shared through dotfiles shares that secret with everyone who uses the dotfiles, so keep secrets in the environment variables instead when you share the file.

## `markdown-file` (default)

Writes a markdown file under `~/.local/share/friction-log/frictions/` (override with `FRICTION_LOG_MARKDOWN_DIR` or `--sink-target /path/to/dir`). The directory comes from `--sink-target` when given, else from that base directory, and from nothing else: a `target:` key in `sinks.markdown-file` in `config.yml`, and a `--sink-opt target=...` that overrides it, have no effect (they stay in the sink's options untouched, like any key no sink reads). An unset, empty or whitespace-only `FRICTION_LOG_MARKDOWN_DIR` or `XDG_DATA_HOME` counts as unset and the default directory is used, and so does a relative `XDG_DATA_HOME` (see [Storage](./storage.md)); a relative `FRICTION_LOG_MARKDOWN_DIR` is kept as given and names a directory under the working directory. An empty or whitespace-only base directory handed to the sink is an error that names it, while an empty `--sink-target` keeps its existing meaning of "no per-run target, use the base directory". A note file that `friction-log` creates is `0600` and every directory level it has to create on the way is `0700`, so a new note is never group- or world-readable. Only what `friction-log` creates gets those modes: a directory that already existed (including one you point at with `--sink-target`) and a note that already existed (filing the same friction again) keep the mode you gave them, exactly as with the local store described in [Storage](./storage.md). Notes and directories that an earlier release created keep their old `0644`/`0755` modes; run `chmod 700 <dir>` and `chmod 600 <dir>/*.md` once after upgrading. YAML frontmatter with `friction_id`, `captured_at`, `priority`, `labels`, plus tool surface, category, severity, session id and source when set. No external dependencies.

A note is never written through a symbolic link: a link at the note path that points to a regular file, or to nothing, is refused with an error that names the path (exit 1), the target is not changed, nothing is created and the friction is not marked filed (remove the link and file again). This does not apply on Windows, where the link is followed. The note directory itself (`--sink-target`, `FRICTION_LOG_MARKDOWN_DIR` or the default) may be a link. A FIFO at the note path does not block the command: with no reader it fails, and with a waiting reader it takes a note only up to what the pipe holds at once. A larger note fails with `EAGAIN` and the reader keeps a cut-off note.

Every frontmatter string value is written as a double-quoted YAML scalar (`captured_at`, `tool_surface`, `category`, `severity`, `session_id`, `source`, and the `labels` entries), so a value copied from a hostile transcript or an imported note cannot open a line of its own or add a frontmatter key: `friction-log import` reads such a note back with each field exactly as stored and only the keys the sink wrote. The `session_id` comes back as the friction's session, which `import` creates when the store does not have it (see [Storage](./storage.md#sessions)); `friction_id`, `priority` and `source` are kept as `key:value` tags. `friction_id` (a SQLite integer) and `priority` (one of `LOW`, `MEDIUM`, `HIGH`, `CRITICAL`, validated when the template loads) are bare because they cannot hold anything else. Inside the quotes, `"` and `\` and the C0 controls use the escapes JSON and YAML share; DEL, the C1 controls (including U+0085) and U+2028/U+2029 also become `\uNNNN`, because some YAML readers treat those as line breaks. The `# ` body heading is the one place the note is lossy on purpose: CR and LF in the rendered title fold to a single space, since a heading may not start a new line. Note bodies are markdown, not frontmatter, so the template's `{{description}}` and friends stay verbatim.

## `stdout-json`

Emits a single-line JSON record to stdout. The `file` command writes its two status lines to stderr for this sink, so stdout carries only the JSON record and can be piped straight into a parser:

```bash
friction-log file 7 --sink stdout-json | jq '.rendered.body'
```

A reader that closes the pipe early, such as `head -n 1` or `head -c 1`, ends the command quietly with exit code 0 instead of an `EPIPE` stack trace. The friction is already recorded as filed at that point.

The schema is stable: any future field is additive.

## `github-issues`

Spawns `gh issue create` under the hood, so authentication, retries, and proxy config stay with the `gh` CLI. Required: `repo` (`owner/name`). Optional: `labels`, `assignee`, `milestone`, `timeoutMs`.

`gh` is stopped after `timeoutMs` milliseconds, default `30000` (a positive integer of at most 2147483647, the limit of a Node timer; set it in config or with `--sink-opt timeoutMs=60000`, where the flag wins). When it runs past that the command exits with an error naming the timeout and warning that the issue may already exist: check github before filing again. Any other failure of `gh` (not installed, non-zero exit, no issue URL) keeps its own message without that warning.

```yaml
# config.yml
sinks:
  github-issues:
    repo: your-org/your-repo
    labels: [bug, friction]
    assignee: octocat
    # timeoutMs: 30000 # how long gh may run, in milliseconds
```

```bash
friction-log file 7 --sink github-issues
# or override per-call:
friction-log file 7 --sink github-issues --sink-opt repo=other/repo --sink-opt labels=quick-fix
```

## `agent-tasks`

Two modes, both honest about what they do:

- **`mode: rest` (default)**: POSTs to `<apiBase>/api/projects/<id>/tasks` with bearer auth. Requires `apiBase`, `projectId`, and a token from `AGENT_TASKS_TOKEN` env or `token:` in config; a blank value of either counts as unset and the sink gives its `requires` error before any request, as above. The token and the friction text are sent to the configured `apiBase` URL.

- **`mode: mcp-emit`**: prints the equivalent `mcp__agent-tasks__task_create` invocation JSON to stdout and returns; no network call is made. This is the version of "the MCP path" that an honest standalone Node CLI can actually offer. An agent-harness wrapper can pick the line up and execute it under its own MCP scope.

In REST mode `apiBase` must be `https`, or `http` to a loopback host (`localhost`, `127.0.0.0/8`, or `[::1]`, judged on the hostname the URL parser returns). Plain `http` to any other host is refused before any request, with an error naming `apiBase`, `https` and `allowHttp`. Set `allowHttp: true` in the `sinks.agent-tasks` config section or pass `--sink-opt allowHttp=true` to allow `http` to a non-loopback host; a `--sink-opt` value wins over config, and the value must be a boolean. An empty `apiBase`, one that does not parse, or a scheme other than `http` or `https` is refused even with `allowHttp: true`. An `apiBase` that carries a user name or a password is refused too, before any request and even with `allowHttp: true`, with an error naming `apiBase` that prints no part of the URL; keep the credential in `token` or `AGENT_TASKS_TOKEN`. With `NODE_USE_ENV_PROXY=1` and `HTTP_PROXY` set, Node sends an `http` request to this machine through that proxy too, unless `NO_PROXY` names the host. `mode: mcp-emit` makes no request and applies no URL check.

The REST request never follows a redirect: a `300`-`399` answer from `apiBase` ends the command with an error naming `apiBase` and the status and telling you to set `apiBase` to the final URL, and the target of the redirect is not printed. No second request goes to any other server, so the token and the friction text reach `apiBase` only. Because the server may have taken the task before answering, the error also warns that the task may have been created: check agent-tasks before filing again.

Optional in both modes: `priority` (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`; overrides the template's priority) and `labels` (merged with the template's labels).

In REST mode every HTTP request carries a per-request timeout, default `30000` ms, overridable with the `timeoutMs` option (a positive integer of milliseconds, at most 2147483647, the limit of a Node timer). A request that runs past it is aborted, never retried, and the command exits with an error naming `agent-tasks` and warning that the task may already exist on the server: check agent-tasks before filing again. The timeout covers both the response headers and the body read.

```yaml
sinks:
  agent-tasks:
    mode: rest
    apiBase: https://agent-tasks.example.com
    projectId: 00000000-0000-0000-0000-000000000000
    # timeoutMs: 30000 # per-request HTTP timeout in milliseconds
    # allowHttp: false # set true only to send to a non-loopback http apiBase
    # token: # set AGENT_TASKS_TOKEN env var instead in production
```

## `linear`

GraphQL `issueCreate` against `api.linear.app/graphql`. Required: `teamId` and an API key (`LINEAR_API_KEY` env or `apiKey:` in config); a blank value of either counts as unset and the sink gives its `requires` error before any request, as above. Optional: `state` (matched case-insensitively against the team's workflow-state names; one extra query resolves it to a state id), `assignee`, and `endpoint` (GraphQL URL, default `https://api.linear.app/graphql`; the API key and the friction text are sent to this URL).

`endpoint` must be `https`, or `http` to a loopback host (`localhost`, `127.0.0.0/8`, or `[::1]`, judged on the hostname the URL parser returns). Plain `http` to any other host is refused before any request, including the workflow-state lookup, with an error naming `endpoint`, `https` and `allowHttp`. Set `allowHttp: true` in the `sinks.linear` config section or pass `--sink-opt allowHttp=true` to allow `http` to a non-loopback host; a `--sink-opt` value wins over config, and the value must be a boolean. An empty `endpoint`, one that does not parse, or a scheme other than `http` or `https` is refused even with `allowHttp: true`. An `endpoint` that carries a user name or a password is refused too, before any request and even with `allowHttp: true`, with an error naming `endpoint` that prints no part of the URL; keep the credential in `apiKey` or `LINEAR_API_KEY`. With `NODE_USE_ENV_PROXY=1` and `HTTP_PROXY` set, Node sends an `http` request to this machine through that proxy too, unless `NO_PROXY` names the host.

Neither the `issueCreate` call nor the workflow-state lookup follows a redirect: a `300`-`399` answer from `endpoint` ends the command with an error naming `endpoint` and the status and telling you to set `endpoint` to the final URL, and the target of the redirect is not printed. No second request goes to any other server, so the API key and the friction text reach `endpoint` only. Because the server may have created the issue before answering, an error from the `issueCreate` call also warns that the issue may have been created: check linear before filing again; a workflow-state lookup that redirects needs no such warning, since no issue was created yet.

Every HTTP request carries a per-request timeout, default `30000` ms, overridable with the `timeoutMs` option (a positive integer of milliseconds, at most 2147483647, the limit of a Node timer). A request that runs past it is aborted, never retried. When the `issueCreate` call times out the command exits with an error naming `linear` and warning that the issue may already exist: check linear before filing again. A workflow-state lookup that times out says only that the lookup timed out, since no issue was created yet. The timeout covers both the response headers and the body read.

```yaml
sinks:
  linear:
    teamId: TEAM-UUID
    state: Backlog
    # endpoint: https://api.linear.app/graphql
    # allowHttp: false # set true only to send to a non-loopback http endpoint
```

> Note: Linear allows duplicate state names across a team's workflow. If two states share a name, the sink picks the first match in the API response and emits no warning. Pass the state's UUID directly via `--sink-opt state=<uuid>` when the name is not unique.
