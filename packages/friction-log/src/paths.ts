import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * The one blank check of this package: an empty or whitespace-only value
 * counts as unset, a value that is not blank is returned unchanged (never
 * trimmed). `paths.ts` uses it for env vars that carry a path, the HTTP sinks
 * for their credentials (`token`, `apiKey`, and the two env vars behind
 * them), and `init` for the same env vars when it detects a sink.
 */
export function blankAsUnset(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  return value;
}

/**
 * Read a path-carrying env var. An empty or whitespace-only value counts as
 * unset (SQLite treats `""` as an anonymous temporary database, so a variable
 * that was set empty by accident, e.g. `export X="${UNSET}"` or `X=` in an
 * `.env` file, would silently redirect writes into the system temp directory).
 * A set value is returned unchanged, not trimmed, and may be relative: a
 * relative `FRICTION_LOG_DB` or `FRICTION_LOG_CONFIG` is read as it is, so it
 * resolves against the working directory. The XDG variables are stricter, see
 * `absoluteEnvPath`.
 */
export function envPath(name: string): string | undefined {
  return blankAsUnset(process.env[name]);
}

/**
 * Like `envPath`, but a value that is not an absolute path counts as unset
 * too: the XDG Base Directory Specification gives every path these variables
 * may hold as absolute ("All paths set in these environment variables must be
 * absolute"), so a relative `XDG_DATA_HOME` or `XDG_CONFIG_HOME` is ignored
 * instead of resolved against the working directory, which would give the
 * user one store per directory they happen to run in.
 */
function absoluteEnvPath(name: string): string | undefined {
  const value = envPath(name);
  return value !== undefined && isAbsolute(value) ? value : undefined;
}

function xdgDataHome(): string {
  return absoluteEnvPath("XDG_DATA_HOME") ?? join(homedir(), ".local", "share");
}

function xdgConfigHome(): string {
  return absoluteEnvPath("XDG_CONFIG_HOME") ?? join(homedir(), ".config");
}

export function defaultDbPath(): string {
  return (
    envPath("FRICTION_LOG_DB") ??
    join(xdgDataHome(), "friction-log", "db.sqlite")
  );
}

export function defaultConfigPath(): string {
  return (
    envPath("FRICTION_LOG_CONFIG") ??
    join(xdgConfigHome(), "friction-log", "config.yml")
  );
}

export function defaultMarkdownSinkDir(): string {
  return (
    envPath("FRICTION_LOG_MARKDOWN_DIR") ??
    join(xdgDataHome(), "friction-log", "frictions")
  );
}

/**
 * sync_export has no XDG-style fallback location (it is opt-in only), so
 * unlike the `default*Path` helpers above these return `undefined` when the
 * env var is unset rather than falling back to a computed default. Callers
 * (config.ts) treat `undefined` as "no override" and fall through to the
 * config-file value, if any.
 */
export function syncExportPathOverride(): string | undefined {
  return envPath("FRICTION_LOG_SYNC_EXPORT_PATH");
}

export function syncExportOriginOverride(): string | undefined {
  return envPath("FRICTION_LOG_SYNC_EXPORT_ORIGIN");
}

/**
 * Refuse an explicit blank config path before any change is made. The
 * write-through export loads the config only after the change, inside a
 * warning-only handler, so a blank `--config` checked there would store
 * first and warn instead of refusing. Callers that take an explicit
 * `configPath` call this first; `undefined` (no flag) is not blank and
 * resolves through `defaultConfigPath()`.
 */
export function refuseBlankConfigPath(configPath: string | undefined): void {
  if (configPath !== undefined && configPath.trim() === "") {
    throw new Error(
      "friction-log: config path is empty (an explicit --config must name a path; an empty FRICTION_LOG_CONFIG counts as unset)",
    );
  }
}
